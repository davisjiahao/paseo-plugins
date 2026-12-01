// MR-01：引入 useEffect/useRef/useState 支撑窄栏内联 Diff 有界分页状态与切页回顶（不影响宽屏 FlatList）
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
// MR-01：引入 ScrollView 类型注解用于 inlineScrollRef.scrollTo 回顶调用
import {
  Platform,
  Pressable,
  type ScrollView as NativeScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { FlatList, Icon, Loading, ScrollView, TextInput } from "@getpaseo/plugin/client/ui"; // 改动原因：引入 Paseo 纯 RN TextInput 组件；业务背景：Phase 2 行级批注内联新增与编辑框；影响范围：DiffViewer 批注输入
import type { FileDiff } from "../../shared/schema";
import {
  MAX_REVIEW_COMMENT_LENGTH, // 改动原因：引入 4000 字批注长度上限常量；业务背景：内联实时字数提示与超限保留原文校验（TC-MRP2001-21）；影响范围：DiffViewer 批注编辑器
  type DiffReviewComment, // 引入行级批注持久化类型
  type DiffReviewCommentSide, // 引入旧/新侧锚点类型
  type ReviewCommentMutationResult, // 引入结构化增改结果类型以在拒绝保存时保留输入原文
} from "../store/ui-store";
import {
  extractContextLines, // 改动原因：引入目标行前后最多 3 行上下文摘录纯函数；业务背景：保存批注时附带精确代码上下文（CONTRACT-MRP2001-06）；影响范围：DiffViewer 新增批注回调
  resolveSplitCellAnchor, // 引入 Split 视图左右单元格行锚点解析函数
  resolveUnifiedLineAnchor, // 引入 Unified 视图行锚点解析函数
  type ReviewLineAnchor, // 引入行锚点坐标类型
} from "./review-comments-model";
import {
  // MR-01：引入窄栏分页每页上限常量与纯分页函数
  INLINE_DIFF_PAGE_SIZE,
  NARROW_TOUCH_TARGET_SIZE, // 改动原因：引入 44px 窄屏触控热区常量；业务背景：Phase 2 窄屏 Hunk 按钮触控达标（NFR-MRP2001-03）；影响范围：DiffViewer Hunk 操作按钮
  countRenderedDiffLines,
  evaluateHunkWriteEligibility, // 改动原因：引入 Hunk 写操作资格评估纯函数；业务背景：二进制/截断/无 Hunk/Untracked/Commit 自动禁用 Hunk 写并提示原因；影响范围：DiffViewer 头部与 Hunk 渲染
  flattenSplitHunks,
  flattenUnifiedHunks,
  paginateDiffRows,
  resolveMonospaceFontFamily,
  shouldUseHorizontalDiffScroll,
  type HunkWriteEligibility, // 改动原因：引入 Hunk 资格结果类型；业务背景：透传给 UnifiedHunkRow/SplitHunkRow 渲染按钮；影响范围：DiffViewer 内部 Props
  type SplitRenderRow,
  type UnifiedRenderRow,
} from "./diff-model";

// iOS 原生不识别 "monospace" 字体族，统一经 helper 按平台解析（影响 DiffViewer 等宽代码/行号显示）
const MONOSPACE_FONT_FAMILY = resolveMonospaceFontFamily(Platform.OS);

/** Hunk 级写操作触发参数（携带 diffHash 与 hunkIndex 供服务端校验防过期误写）。 */
export interface DiffHunkActionPayload { // 导出 Hunk 写操作回调入参契约（AC-MRP2001-02/03）
  readonly action: "stageHunk" | "unstageHunk" | "discardHunk"; // 具体 Hunk 写动作类型
  readonly hunkIndex: number; // 0-based Hunk 下标
  readonly hunkHeader: string; // Hunk 头文本（用于 Discard 二次确认弹窗展示）
  readonly expectedDiffHash: string; // 当前 Diff 原始 16 位 diffHash
} // 结束 DiffHunkActionPayload 定义

/** Phase 2（MRP2-001）：在 Diff 指定代码行提交新批注时的载荷结构。 */
export interface DiffAddReviewCommentPayload { // 改动原因：导出行级新增批注回调入参契约；业务背景：DiffViewer 将锚点、上下文与正文回传至 MultiRepoChangesPanel 写入 ui-store；影响范围：DiffViewer 与 MultiRepoChangesPanel
  readonly side: DiffReviewCommentSide; // 锚点侧（old | new）
  readonly lineNumber: number; // 1-based 行号
  readonly contextLines: readonly string[]; // 目标行及前后最多各 3 行代码上下文
  readonly body: string; // 用户输入的批注正文
} // 结束 DiffAddReviewCommentPayload

export interface DiffViewerProps {
  readonly diff: FileDiff | null | undefined;
  readonly isLoading?: boolean;
  readonly isFetching?: boolean;
  readonly errorMessage?: string | null;
  readonly viewMode: "unified" | "split";
  readonly wrapLines: boolean;
  readonly maxLines: number;
  readonly onLoadFullDiff?: (nextMaxLines: number) => void;
  readonly theme: PluginTheme;
  /** 窄栏内嵌预览时略微收紧内边距。 */
  readonly compact?: boolean;
  /** 是否嵌入外层垂直 ScrollView 内（为 true 时改用 nestedScrollEnabled ScrollView 渲染，避免 RN 嵌套虚拟列表警告）。 */
  readonly nestedInScrollView?: boolean;
  /** Phase 2：当前子仓写操作执行中标志（禁用 Hunk 按钮防止快速连点触发重复写 RPC）。 */
  readonly hunkActionsDisabled?: boolean; // 改动原因：新增执行态防连点禁用开关；业务背景：同仓写锁期间禁用 Hunk 按钮；影响范围：DiffViewer Hunk 按钮
  /** Phase 2：点击 Hunk 头部 Stage/Unstage/Discard 按钮时的回调。 */
  readonly onHunkAction?: (payload: DiffHunkActionPayload) => void; // 改动原因：新增 Hunk 写操作回调；业务背景：接入 CONTRACT-MRP2001-01 Hunk 级动作；影响范围：DiffViewer 与 MultiRepoChangesPanel
  /** Phase 2（MRP2-001）：当前文件作用域下已有的行级 Review 批注列表。 */
  readonly reviewComments?: readonly DiffReviewComment[]; // 改动原因：接入当前文件行级批注列表；业务背景：在 Unified/Split 代码行下方展示 draft/sent 批注卡片；影响范围：DiffViewer
  /** Phase 2（MRP2-001）：提交新增行级批注回调（返回失败时 DiffViewer 完整保留输入框原文并展示错误）。 */
  readonly onAddReviewComment?: (payload: DiffAddReviewCommentPayload) => ReviewCommentMutationResult; // 改动原因：接入新增行级批注回调；业务背景：实现 TC-MRP2001-20/21/24；影响范围：DiffViewer
  /** Phase 2（MRP2-001）：保存编辑后的已有批注回调（返回失败时完整保留编辑框原文）。 */
  readonly onUpdateReviewComment?: (commentId: string, body: string) => ReviewCommentMutationResult; // 改动原因：接入编辑已有批注回调；业务背景：支持草稿正文二次修改与超限校验；影响范围：DiffViewer
  /** Phase 2（MRP2-001）：删除单条批注回调。 */
  readonly onDeleteReviewComment?: (commentId: string) => void; // 改动原因：接入删除单条批注回调；业务背景：支持草稿/已发单条删除；影响范围：DiffViewer
  /** Phase 2（MRP2-001）：将已发批注重开为草稿回调（sent -> draft）。 */
  readonly onReopenReviewComment?: (commentId: string) => void; // 改动原因：接入已发批注重开回调；业务背景：允许已派修批注重新纳入下一次 Fix comments；影响范围：DiffViewer
}

const MAX_ALLOWED_DIFF_LINES = 20_000;

function formatLineNumber(num: number | null | undefined): string {
  if (num === null || num === undefined) return "";
  return String(num);
}

/** 构造行锚点映射键（`${side}:${lineNumber}`），用于在 Unified/Split 中精确挂载批注。 */
function toAnchorKey(side: DiffReviewCommentSide, lineNumber: number): string { // 改动原因：统一行级批注锚点键构造规则；业务背景：区分同一行的旧侧与新侧批注；影响范围：DiffViewer 行渲染
  return `${side}:${lineNumber}`; // 返回确定性键值
} // 结束 toAnchorKey

/** 格式化行锚点中文标牌（如「旧行 L12」/「新行 L18」）。 */
function formatAnchorLabel(side: DiffReviewCommentSide, lineNumber: number): string { // 改动原因：面向用户清晰标注批注锚定侧与行号；业务背景：Unified/Split 卡片与编辑框统一展示；影响范围：ReviewCommentThread
  return `${side === "old" ? "旧行" : "新行"} L${lineNumber}`; // 返回中文行标牌
} // 结束 formatAnchorLabel

/** 行内批注交互状态与回调束（统一透传至 UnifiedLineRow 与 SplitPairRow，避免散落十余个零碎 Props）。 */
interface DiffLineCommentContext { // 改动原因：收敛行级批注状态与回调至结构化对象；业务背景：简化 UnifiedLineRow / SplitPairRow 传参并保持 memo 清晰；影响范围：DiffViewer 内部行组件
  readonly enabled: boolean; // 是否启用行级批注新增能力
  readonly compact: boolean; // 是否处于窄屏模式（按钮热区 >=44px）
  readonly activeComposer: {
    readonly side: DiffReviewCommentSide;
    readonly lineNumber: number;
    readonly hunkIndex: number;
  } | null; // 当前打开的新增批注行锚点
  readonly composerDraft: string; // 新增批注框受控正文（超限拒保存时保留原文）
  readonly composerError: string | null; // 新增批注校验报错
  readonly editingCommentId: string | null; // 当前正在编辑的批注 ID
  readonly editingDraft: string; // 编辑批注框受控正文（超限拒保存时保留原文）
  readonly editingError: string | null; // 编辑批注校验报错
  readonly onOpenComposer: (anchor: ReviewLineAnchor, hunkIndex: number) => void; // 打开/切换某行新增编辑框
  readonly onChangeComposerDraft: (text: string) => void; // 更新新增输入正文
  readonly onSubmitComposer: () => void; // 保存新增批注
  readonly onCancelComposer: () => void; // 取消新增批注
  readonly onStartEdit: (comment: DiffReviewComment) => void; // 进入单条批注编辑态
  readonly onChangeEditingDraft: (text: string) => void; // 更新编辑输入正文
  readonly onSubmitEdit: (commentId: string) => void; // 保存编辑后的批注
  readonly onCancelEdit: () => void; // 取消编辑
  readonly onDeleteComment?: (commentId: string) => void; // 删除单条批注
  readonly onReopenComment?: (commentId: string) => void; // 已发批注重开为草稿
} // 结束 DiffLineCommentContext

interface ReviewCommentThreadProps { // 改动原因：抽取行下方批注卡片列表与内联新增编辑框子组件；业务背景：Unified 与 Split 共用一套纯 RN 批注交互 UI；影响范围：DiffViewer
  readonly comments: readonly DiffReviewComment[]; // 当前行命中的已有批注
  readonly activeComposerAnchor: ReviewLineAnchor | null; // 若当前行打开了新增编辑框则为非空锚点
  readonly ctx: DiffLineCommentContext; // 行级批注状态与动作回调束
  readonly theme: PluginTheme; // Paseo 宿主主题色板
} // 结束 ReviewCommentThreadProps

/** 渲染单个代码行下方的已有批注卡片（draft/sent）与纯 RN 内联新增编辑框。 */
const ReviewCommentThread = memo(function ReviewCommentThread({ // 改动原因：实现行级批注卡片、行内编辑、删除、已发重开与内联新增框；业务背景：REQ-MRP2001-07 / TC-MRP2001-20,21；影响范围：DiffViewer Unified/Split 行
  comments, // 已有批注列表
  activeComposerAnchor, // 新增编辑框锚点
  ctx, // 批注上下文
  theme, // 主题令牌
}: ReviewCommentThreadProps) { // 组件主体开始
  if (comments.length === 0 && !activeComposerAnchor) return null; // 无批注且未打开编辑框时不占布局空间
  const composerOverLimit = ctx.composerDraft.length > MAX_REVIEW_COMMENT_LENGTH; // 判定新增框是否超 4000 字
  const editingOverLimit = ctx.editingDraft.length > MAX_REVIEW_COMMENT_LENGTH; // 判定编辑框是否超 4000 字

  return ( // 渲染批注线程容器
    <View
      style={[
        styles.commentThreadContainer, // 线程外框样式
        {
          borderTopColor: theme.colors.border, // 主题分隔边
          borderBottomColor: theme.colors.border, // 主题分隔边
          backgroundColor: theme.colors.surface1, // 次级表面底色区分代码区
        },
      ]}
    >
      {comments.map((comment) => { // 遍历展示本行已有批注卡片
        const isEditing = ctx.editingCommentId === comment.id; // 是否处于行内编辑态
        const isSent = comment.status === "sent"; // 是否已派修
        return ( // 渲染单条批注卡片
          <View
            key={comment.id} // 稳定批注键
            style={[
              styles.commentCard, // 卡片样式
              {
                borderColor: isSent ? theme.colors.border : theme.colors.accent, // 草稿高亮强调边框，已发中性边框
                backgroundColor: theme.colors.surface0, // 主表面底色
              },
            ]}
          >
            {/* 卡片顶栏：行号标牌 + draft/sent 徽标 + 操作按钮 */}
            <View style={styles.commentCardHeader}>
              <View style={styles.commentMetaRow}>
                <Icon
                  name="MessageSquareText" // 白名单批注图标
                  size={12} // 紧凑尺寸
                  color={isSent ? theme.colors.foregroundMuted : theme.colors.accent} // 按状态区分色值
                />
                <Text style={[styles.commentAnchorText, { color: theme.colors.foregroundMuted }]}>
                  {formatAnchorLabel(comment.side, comment.lineNumber)}
                </Text>
                <View
                  style={[
                    styles.commentStatusBadge, // 状态徽标容器
                    {
                      borderColor: isSent ? theme.colors.statusSuccess : theme.colors.accent, // 已发绿边 / 草稿强调边
                      backgroundColor: isSent
                        ? `${theme.colors.statusSuccess}18` // 已发浅绿底
                        : `${theme.colors.accent}18`, // 草稿强调浅底
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.commentStatusBadgeText, // 状态文字
                      { color: isSent ? theme.colors.statusSuccess : theme.colors.accent }, // 主题文字色
                    ]}
                  >
                    {isSent ? "已派修" : "草稿"}
                  </Text>
                </View>
                {isSent && comment.sentToAgentId ? ( // 已派修时展示目标会话短 ID 便于回溯
                  <Text
                    numberOfLines={1}
                    style={[styles.commentAgentHint, { color: theme.colors.foregroundMuted }]}
                  >
                    → {comment.sentToAgentId.slice(0, 12)}
                  </Text>
                ) : null}
              </View>

              {!isEditing ? ( // 非编辑态展示编辑/重开/删除按钮
                <View style={styles.commentCardActions}>
                  {!isSent ? ( // 草稿态支持编辑正文
                    <Pressable
                      accessibilityRole="button" // 无障碍角色
                      accessibilityLabel={`编辑第 ${comment.lineNumber} 行批注`} // 清晰标签
                      onPress={() => ctx.onStartEdit(comment)} // 进入行内编辑
                      style={({ pressed }) => [
                        styles.commentActionBtn, // 基础样式
                        ctx.compact ? styles.commentActionBtnCompact : null, // 窄屏 >=44px 热区
                        {
                          borderColor: theme.colors.border, // 主题边
                          backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1, // 按压态
                        },
                      ]}
                    >
                      <Icon name="Pencil" size={12} color={theme.colors.foreground} />
                      <Text style={[styles.commentActionText, { color: theme.colors.foreground }]}>
                        编辑
                      </Text>
                    </Pressable>
                  ) : ctx.onReopenComment ? ( // 已发态支持一键重开为草稿
                    <Pressable
                      accessibilityRole="button" // 无障碍角色
                      accessibilityLabel={`重开第 ${comment.lineNumber} 行已发批注`} // 清晰标签
                      onPress={() => ctx.onReopenComment?.(comment.id)} // 触发 sent -> draft 重开
                      style={({ pressed }) => [
                        styles.commentActionBtn, // 基础样式
                        ctx.compact ? styles.commentActionBtnCompact : null, // 窄屏 >=44px 热区
                        {
                          borderColor: theme.colors.accent, // 强调边
                          backgroundColor: pressed
                            ? theme.colors.surface2
                            : `${theme.colors.accent}14`, // 强调浅底
                        },
                      ]}
                    >
                      <Icon name="Undo2" size={12} color={theme.colors.accent} />
                      <Text style={[styles.commentActionText, { color: theme.colors.accent }]}>
                        重开
                      </Text>
                    </Pressable>
                  ) : null}

                  {ctx.onDeleteComment ? ( // 草稿与已发态均支持删除单条批注
                    <Pressable
                      accessibilityRole="button" // 无障碍角色
                      accessibilityLabel={`删除第 ${comment.lineNumber} 行批注`} // 清晰标签
                      onPress={() => ctx.onDeleteComment?.(comment.id)} // 触发删除
                      style={({ pressed }) => [
                        styles.commentActionBtn, // 基础样式
                        ctx.compact ? styles.commentActionBtnCompact : null, // 窄屏 >=44px 热区
                        {
                          borderColor: theme.colors.statusDanger, // 危险边
                          backgroundColor: pressed
                            ? theme.colors.surface2
                            : `${theme.colors.statusDanger}14`, // 浅红底
                        },
                      ]}
                    >
                      <Icon name="Trash2" size={12} color={theme.colors.statusDanger} />
                      <Text style={[styles.commentActionText, { color: theme.colors.statusDanger }]}>
                        删除
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
            </View>

            {/* 正文或纯 RN 行内编辑表单（超 4000 字拒绝保存且完整保留用户输入原文） */}
            {isEditing ? (
              <View style={styles.commentEditorBox}>
                <TextInput
                  value={ctx.editingDraft} // 受控编辑正文
                  onChangeText={ctx.onChangeEditingDraft} // 实时同步输入
                  multiline // 多行批注输入
                  placeholder="修改该行 Code Review 批注..." // 中文占位引导
                  placeholderTextColor={theme.colors.foregroundMuted} // 主题占位色
                  accessibilityLabel={`编辑第 ${comment.lineNumber} 行批注输入框`} // 无障碍定位
                  style={[
                    styles.commentTextInput, // 输入框样式
                    {
                      borderColor:
                        editingOverLimit || ctx.editingError
                          ? theme.colors.statusDanger // 超限或校验错红框
                          : theme.colors.border, // 正常边框
                      backgroundColor: theme.colors.surface1, // 输入底色
                      color: theme.colors.foreground, // 主前景色
                    },
                  ]}
                />
                <View style={styles.commentEditorFooter}>
                  <Text
                    style={[
                      styles.commentCounterText, // 实时字数计数
                      {
                        color: editingOverLimit
                          ? theme.colors.statusDanger // 超限变红
                          : theme.colors.foregroundMuted, // 正常次级色
                      },
                    ]}
                  >
                    {ctx.editingDraft.length}/{MAX_REVIEW_COMMENT_LENGTH}
                  </Text>
                  <View style={styles.commentCardActions}>
                    <Pressable
                      accessibilityRole="button" // 无障碍角色
                      accessibilityLabel="取消编辑批注" // 标签
                      onPress={ctx.onCancelEdit} // 取消恢复展示态
                      style={({ pressed }) => [
                        styles.commentActionBtn, // 基础样式
                        ctx.compact ? styles.commentActionBtnCompact : null, // 窄屏 >=44px 热区
                        {
                          borderColor: theme.colors.border, // 边框
                          backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1, // 底色
                        },
                      ]}
                    >
                      <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                      <Text
                        style={[styles.commentActionText, { color: theme.colors.foregroundMuted }]}
                      >
                        取消
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button" // 无障碍角色
                      accessibilityLabel="保存批注修改" // 标签
                      onPress={() => ctx.onSubmitEdit(comment.id)} // 保存修改（校验失败不清空草稿）
                      style={({ pressed }) => [
                        styles.commentActionBtn, // 基础样式
                        ctx.compact ? styles.commentActionBtnCompact : null, // 窄屏 >=44px 热区
                        {
                          borderColor: theme.colors.accent, // 强调边
                          backgroundColor: pressed ? theme.colors.surface2 : theme.colors.accent, // 强调底
                        },
                      ]}
                    >
                      <Icon name="Check" size={12} color={theme.colors.accentForeground} />
                      <Text
                        style={[
                          styles.commentActionText,
                          { color: theme.colors.accentForeground },
                        ]}
                      >
                        保存
                      </Text>
                    </Pressable>
                  </View>
                </View>
                {ctx.editingError || editingOverLimit ? ( // 校验失败或超限时展示明确中文报错并保留原文
                  <Text style={[styles.commentErrorText, { color: theme.colors.statusDanger }]}>
                    {ctx.editingError ??
                      `批注正文不能超过 ${MAX_REVIEW_COMMENT_LENGTH} 字，请精简后再保存（当前内容已保留）`}
                  </Text>
                ) : null}
              </View>
            ) : (
              <Text style={[styles.commentBodyText, { color: theme.colors.foreground }]}>
                {comment.body}
              </Text>
            )}
          </View>
        );
      })}

      {/* 纯 RN 内联新增批注框（点击代码行或行内 MessageSquarePlus 按钮展开） */}
      {activeComposerAnchor ? (
        <View
          style={[
            styles.commentCard, // 复用卡片容器样式
            {
              borderColor: theme.colors.accent, // 强调边提示正在撰写新批注
              backgroundColor: theme.colors.surface0, // 主表面底色
            },
          ]}
        >
          <View style={styles.commentCardHeader}>
            <View style={styles.commentMetaRow}>
              <Icon name="MessageSquarePlus" size={12} color={theme.colors.accent} />
              <Text style={[styles.commentAnchorText, { color: theme.colors.accent }]}>
                新增批注 · {formatAnchorLabel(activeComposerAnchor.side, activeComposerAnchor.lineNumber)}
              </Text>
            </View>
          </View>
          <View style={styles.commentEditorBox}>
            <TextInput
              value={ctx.composerDraft} // 受控新增正文
              onChangeText={ctx.onChangeComposerDraft} // 实时更新
              multiline // 支持多行审阅意见
              placeholder="输入针对该代码行的 Code Review 意见（可批量派给 Agent 修复）..." // 引导占位文案
              placeholderTextColor={theme.colors.foregroundMuted} // 主题占位色
              accessibilityLabel={`第 ${activeComposerAnchor.lineNumber} 行新增批注输入框`} // 无障碍定位
              style={[
                styles.commentTextInput, // 输入框样式
                {
                  borderColor:
                    composerOverLimit || ctx.composerError
                      ? theme.colors.statusDanger // 超限或校验错红框
                      : theme.colors.border, // 主题边
                  backgroundColor: theme.colors.surface1, // 输入底色
                  color: theme.colors.foreground, // 主前景色
                },
              ]}
            />
            <View style={styles.commentEditorFooter}>
              <Text
                style={[
                  styles.commentCounterText, // 实时字数计数
                  {
                    color: composerOverLimit
                      ? theme.colors.statusDanger // 超 4000 字标红
                      : theme.colors.foregroundMuted, // 正常次级色
                  },
                ]}
              >
                {ctx.composerDraft.length}/{MAX_REVIEW_COMMENT_LENGTH}
              </Text>
              <View style={styles.commentCardActions}>
                <Pressable
                  accessibilityRole="button" // 无障碍角色
                  accessibilityLabel="取消新增批注" // 标签
                  onPress={ctx.onCancelComposer} // 关闭编辑框
                  style={({ pressed }) => [
                    styles.commentActionBtn, // 基础样式
                    ctx.compact ? styles.commentActionBtnCompact : null, // 窄屏 >=44px 热区
                    {
                      borderColor: theme.colors.border, // 主题边
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1, // 按压态
                    },
                  ]}
                >
                  <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                  <Text style={[styles.commentActionText, { color: theme.colors.foregroundMuted }]}>
                    取消
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button" // 无障碍角色
                  accessibilityLabel="保存新增批注" // 标签
                  onPress={ctx.onSubmitComposer} // 提交新增（校验 >4000 失败完整保留原文）
                  style={({ pressed }) => [
                    styles.commentActionBtn, // 基础样式
                    ctx.compact ? styles.commentActionBtnCompact : null, // 窄屏 >=44px 热区
                    {
                      borderColor: theme.colors.accent, // 强调边
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.accent, // 强调底
                    },
                  ]}
                >
                  <Icon name="Check" size={12} color={theme.colors.accentForeground} />
                  <Text style={[styles.commentActionText, { color: theme.colors.accentForeground }]}>
                    保存批注
                  </Text>
                </Pressable>
              </View>
            </View>
            {ctx.composerError || composerOverLimit ? ( // 校验失败或超 4000 字内联提示且保留原文
              <Text style={[styles.commentErrorText, { color: theme.colors.statusDanger }]}>
                {ctx.composerError ??
                  `批注正文不能超过 ${MAX_REVIEW_COMMENT_LENGTH} 字，请精简后再保存（当前内容已保留）`}
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  ); // 结束返回
}); // 结束 ReviewCommentThread

interface HunkHeaderActionsProps { // 改动原因：抽取 Unified 与 Split 共用的 Hunk 头写操作按钮组；业务背景：消除重复渲染逻辑并统一宽窄屏热区；影响范围：UnifiedHunkRow 与 SplitHunkRow
  readonly hunkIndex: number; // 0-based Hunk 下标
  readonly hunkHeader: string; // Hunk 头文本
  readonly diffHash: string; // 原始 16 位 diffHash
  readonly eligibility: HunkWriteEligibility; // Hunk 写操作资格
  readonly disabled: boolean; // 执行中禁用态
  readonly compact: boolean; // 窄屏触控热区标志
  readonly theme: PluginTheme; // 宿主主题色板
  readonly onHunkAction?: (payload: DiffHunkActionPayload) => void; // Hunk 写动作回调
} // 结束 HunkHeaderActionsProps

const HunkHeaderActions = memo(function HunkHeaderActions({ // 改动原因：渲染单个 Hunk 头部的 Stage/Unstage/Discard 按钮；业务背景：落实 REQ-MRP2001-01/02；影响范围：DiffViewer Hunk 头
  hunkIndex, // 0-based 下标
  hunkHeader, // Hunk 头文本
  diffHash, // 原始指纹
  eligibility, // 资格判定结果
  disabled, // 是否忙碌禁用
  compact, // 是否窄屏模式
  theme, // 主题
  onHunkAction, // 回调
}: HunkHeaderActionsProps) { // 组件开始
  if (!eligibility.allowed || !onHunkAction) return null; // 不具备写资格或未接入回调时不渲染操作按钮
  const displayIndex = hunkIndex + 1; // 面向用户的 1-based Hunk 序号

  return ( // 渲染 Hunk 操作按钮组
    <View style={styles.hunkActionsGroup}>
      {eligibility.canStage ? ( // Unstaged 视图提供 Stage Hunk 按钮
        <Pressable
          accessibilityRole="button" // 无障碍按钮角色
          accessibilityLabel={`暂存 Hunk ${displayIndex}`} // 清晰无障碍标签供 E2E 定位
          disabled={disabled} // 执行中防连点
          onPress={() =>
            onHunkAction({ action: "stageHunk", hunkIndex, hunkHeader, expectedDiffHash: diffHash })
          } // 派发 stageHunk 载荷
          style={({ pressed }) => [
            styles.hunkActionBtn, // 基础按钮样式
            compact ? styles.hunkActionBtnCompact : null, // 窄屏满足 >=44px 热区
            {
              borderColor: theme.colors.statusSuccess, // 主题成功边框色
              backgroundColor: pressed ? theme.colors.surface2 : `${theme.colors.statusSuccess}18`, // 浅绿底色
              opacity: disabled ? 0.5 : 1, // 禁用淡化
            },
          ]}
        >
          <Icon name="Plus" size={12} color={theme.colors.statusSuccess} />
          <Text style={[styles.hunkActionText, { color: theme.colors.statusSuccess }]}>
            Stage Hunk
          </Text>
        </Pressable>
      ) : null}

      {eligibility.canUnstage ? ( // Staged 视图提供 Unstage Hunk 按钮
        <Pressable
          accessibilityRole="button" // 无障碍按钮角色
          accessibilityLabel={`取消暂存 Hunk ${displayIndex}`} // 清晰无障碍标签供 E2E 定位
          disabled={disabled} // 执行中防连点
          onPress={() =>
            onHunkAction({ action: "unstageHunk", hunkIndex, hunkHeader, expectedDiffHash: diffHash })
          } // 派发 unstageHunk 载荷
          style={({ pressed }) => [
            styles.hunkActionBtn, // 基础按钮样式
            compact ? styles.hunkActionBtnCompact : null, // 窄屏满足 >=44px 热区
            {
              borderColor: theme.colors.statusWarning, // 主题警告边框色
              backgroundColor: pressed ? theme.colors.surface2 : `${theme.colors.statusWarning}18`, // 浅橙底色
              opacity: disabled ? 0.5 : 1, // 禁用淡化
            },
          ]}
        >
          <Icon name="Minus" size={12} color={theme.colors.statusWarning} />
          <Text style={[styles.hunkActionText, { color: theme.colors.statusWarning }]}>
            Unstage Hunk
          </Text>
        </Pressable>
      ) : null}

      {eligibility.canDiscard ? ( // Unstaged 视图提供 Discard Hunk 按钮（外层经 ConfirmDiscardModal 二次确认）
        <Pressable
          accessibilityRole="button" // 无障碍按钮角色
          accessibilityLabel={`丢弃 Hunk ${displayIndex}`} // 清晰无障碍标签供 E2E 定位
          disabled={disabled} // 执行中防连点
          onPress={() =>
            onHunkAction({ action: "discardHunk", hunkIndex, hunkHeader, expectedDiffHash: diffHash })
          } // 派发 discardHunk 载荷
          style={({ pressed }) => [
            styles.hunkActionBtn, // 基础按钮样式
            compact ? styles.hunkActionBtnCompact : null, // 窄屏满足 >=44px 热区
            {
              borderColor: theme.colors.statusDanger, // 主题危险边框色
              backgroundColor: pressed ? theme.colors.surface2 : `${theme.colors.statusDanger}18`, // 浅红底色
              opacity: disabled ? 0.5 : 1, // 禁用淡化
            },
          ]}
        >
          <Icon name="Undo2" size={12} color={theme.colors.statusDanger} />
          <Text style={[styles.hunkActionText, { color: theme.colors.statusDanger }]}>
            Discard Hunk
          </Text>
        </Pressable>
      ) : null}
    </View>
  ); // 结束返回
}); // 结束 HunkHeaderActions

interface UnifiedHunkRowProps {
  readonly row: Extract<UnifiedRenderRow, { kind: "hunk" }>;
  readonly theme: PluginTheme;
  readonly wrapLines: boolean;
  readonly diffHash: string; // 改动原因：透传当前文件原始 diffHash；业务背景：Hunk 写操作防过期校验；影响范围：UnifiedHunkRow
  readonly eligibility: HunkWriteEligibility; // 改动原因：透传 Hunk 写操作资格；业务背景：按作用域与文件状态显隐按钮；影响范围：UnifiedHunkRow
  readonly hunkActionsDisabled: boolean; // 改动原因：透传写操作锁态；业务背景：执行中禁连点；影响范围：UnifiedHunkRow
  readonly compact: boolean; // 改动原因：透传窄屏模式标志；业务背景：确保窄屏 Hunk 按钮 >=44px；影响范围：UnifiedHunkRow
  readonly onHunkAction?: (payload: DiffHunkActionPayload) => void; // 改动原因：透传 Hunk 动作回调；业务背景：触发 Stage/Unstage/Discard Hunk；影响范围：UnifiedHunkRow
}

const UnifiedHunkRow = memo(function UnifiedHunkRow({
  row,
  theme,
  wrapLines,
  diffHash, // 原始 diffHash
  eligibility, // Hunk 写资格
  hunkActionsDisabled, // 忙碌禁用态
  compact, // 窄屏模式
  onHunkAction, // Hunk 回调
}: UnifiedHunkRowProps) {
  return (
    <View
      style={[
        styles.hunkRow,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Text
        numberOfLines={wrapLines ? undefined : 1}
        style={[styles.hunkText, { color: theme.colors.accent }]}
      >
        {row.header}
      </Text>
      <HunkHeaderActions
        hunkIndex={row.hunkIndex} // 传递 0-based Hunk 下标
        hunkHeader={row.header} // 传递 Hunk 头部文案
        diffHash={diffHash} // 传递原始 diffHash
        eligibility={eligibility} // 传递资格判定
        disabled={hunkActionsDisabled} // 传递忙碌态
        compact={compact} // 传递窄屏热区开关
        theme={theme} // 传递主题
        onHunkAction={onHunkAction} // 传递动作回调
      />
    </View>
  );
});

interface UnifiedLineRowProps {
  readonly row: Extract<UnifiedRenderRow, { kind: "line" }>;
  readonly theme: PluginTheme;
  readonly wrapLines: boolean;
  readonly lineComments: readonly DiffReviewComment[]; // 改动原因：透传当前行关联的已有批注；业务背景：Unified 视图行内展示批注卡片；影响范围：UnifiedLineRow
  readonly commentCtx: DiffLineCommentContext; // 改动原因：透传行级批注交互上下文；业务背景：支持行内触发与编辑；影响范围：UnifiedLineRow
}

const UnifiedLineRow = memo(function UnifiedLineRow({
  row,
  theme,
  wrapLines,
  lineComments, // 当前行已有批注
  commentCtx, // 批注状态与回调束
}: UnifiedLineRowProps) {
  const { line } = row;
  const isAdd = line.kind === "add";
  const isRemove = line.kind === "remove";
  const anchor = resolveUnifiedLineAnchor(line); // 改动原因：统一经 review-comments-model 解析 Unified 行锚点；业务背景：TC-MRP2001-24 保证增删/上下文行锚点精确一致；影响范围：UnifiedLineRow
  const isComposerActive = Boolean(
    anchor &&
      commentCtx.activeComposer &&
      commentCtx.activeComposer.side === anchor.side &&
      commentCtx.activeComposer.lineNumber === anchor.lineNumber &&
      commentCtx.activeComposer.hunkIndex === row.hunkIndex,
  ); // 判定本行是否已展开新增批注框

  // 复用实证安全的 8 位 hex 透明叠加配色（+18），保证暗/亮主题对比度稳定
  const backgroundColor = isAdd
    ? `${theme.colors.statusSuccess}18`
    : isRemove
      ? `${theme.colors.statusDanger}18`
      : theme.colors.surface0;
  const signColor = isAdd
    ? theme.colors.statusSuccess
    : isRemove
      ? theme.colors.statusDanger
      : theme.colors.foregroundMuted;
  const sign = isAdd ? "+" : isRemove ? "-" : " ";

  return (
    <View>
      <View style={[styles.lineRow, { backgroundColor }]}>
        <View
          style={[
            styles.unifiedGutter,
            { borderRightColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Text style={[styles.lineNumText, { color: theme.colors.foregroundMuted }]}>
            {formatLineNumber(line.oldLineNumber)}
          </Text>
          <Text style={[styles.lineNumText, { color: theme.colors.foregroundMuted }]}>
            {formatLineNumber(line.newLineNumber)}
          </Text>
        </View>
        <Text style={[styles.signCell, { color: signColor }]}>{sign}</Text>
        <Pressable
          disabled={!commentCtx.enabled || !anchor} // 无批注回调或无效行号时禁用点击
          onPress={() => {
            if (anchor) commentCtx.onOpenComposer(anchor, row.hunkIndex); // 点击代码行快捷展开/收起批注框
          }}
          style={styles.codePressArea}
        >
          <Text
            style={[
              styles.codeText,
              wrapLines ? styles.codeTextWrap : styles.codeTextNoWrap,
              { color: isAdd || isRemove ? theme.colors.foreground : theme.colors.foregroundMuted },
            ]}
          >
            {line.content.length > 0 ? line.content : " "}
          </Text>
        </Pressable>
        {commentCtx.enabled && anchor ? ( // 改动原因：提供显式行内批注触发按钮；业务背景：桌面与移动端均可直观触达并满足窄屏 >=44px 热区；影响范围：UnifiedLineRow
          <Pressable
            accessibilityRole="button" // 无障碍角色
            accessibilityLabel={`在${formatAnchorLabel(anchor.side, anchor.lineNumber)}添加批注`} // 清晰定位标签
            hitSlop={commentCtx.compact ? 0 : 4} // 宽屏补足触控容差
            onPress={() => commentCtx.onOpenComposer(anchor, row.hunkIndex)} // 展开/切换内联新增批注框
            style={({ pressed }) => [
              styles.lineCommentTriggerBtn, // 基础按钮样式
              commentCtx.compact ? styles.lineCommentTriggerBtnCompact : null, // 窄屏 >=44px 热区
              {
                borderColor:
                  isComposerActive || lineComments.length > 0
                    ? theme.colors.accent // 有批注或展开态高亮边框
                    : "transparent", // 默认无框减少视觉噪点
                backgroundColor: pressed
                  ? theme.colors.surface2 // 按压态
                  : isComposerActive || lineComments.length > 0
                    ? `${theme.colors.accent}18` // 强调浅底
                    : "transparent", // 平时透明
              },
            ]}
          >
            <Icon
              name={lineComments.length > 0 ? "MessageSquareText" : "MessageSquarePlus"} // 有批注显示文本图标，无批注显示加号图标
              size={12} // 紧凑尺寸
              color={
                isComposerActive || lineComments.length > 0
                  ? theme.colors.accent // 有批注强调色
                  : theme.colors.foregroundMuted // 默认柔和次级色
              }
            />
            {lineComments.length > 0 ? ( // 已有批注时显示条数角标
              <Text style={[styles.lineCommentCountText, { color: theme.colors.accent }]}>
                {lineComments.length}
              </Text>
            ) : null}
          </Pressable>
        ) : null}
      </View>

      <ReviewCommentThread
        comments={lineComments} // 展示该行已有批注卡片
        activeComposerAnchor={isComposerActive ? anchor : null} // 命中本行时展开新增框
        ctx={commentCtx} // 传入交互上下文
        theme={theme} // 传入主题色板
      />
    </View>
  );
});

interface SplitHunkRowProps {
  readonly row: Extract<SplitRenderRow, { kind: "hunk" }>;
  readonly theme: PluginTheme;
  readonly wrapLines: boolean;
  readonly diffHash: string; // 改动原因：透传当前文件原始 diffHash；业务背景：Split 视图同步支持 Hunk 级写操作；影响范围：SplitHunkRow
  readonly eligibility: HunkWriteEligibility; // 改动原因：透传 Hunk 写资格；业务背景：与 Unified 视图规则一致；影响范围：SplitHunkRow
  readonly hunkActionsDisabled: boolean; // 改动原因：透传忙碌禁用态；业务背景：防连点；影响范围：SplitHunkRow
  readonly compact: boolean; // 改动原因：透传窄屏标志；业务背景：窄屏热区 >=44px；影响范围：SplitHunkRow
  readonly onHunkAction?: (payload: DiffHunkActionPayload) => void; // 改动原因：透传 Hunk 写回调；业务背景：触发 Hunk 动作；影响范围：SplitHunkRow
}

const SplitHunkRow = memo(function SplitHunkRow({
  row,
  theme,
  wrapLines,
  diffHash, // 原始 diffHash
  eligibility, // Hunk 资格
  hunkActionsDisabled, // 忙碌禁用
  compact, // 窄屏标志
  onHunkAction, // Hunk 回调
}: SplitHunkRowProps) {
  return (
    <View
      style={[
        styles.hunkRow,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Text
        numberOfLines={wrapLines ? undefined : 1}
        style={[styles.hunkText, { color: theme.colors.accent }]}
      >
        {row.header}
      </Text>
      <HunkHeaderActions
        hunkIndex={row.hunkIndex} // 传递 0-based Hunk 下标
        hunkHeader={row.header} // 传递 Hunk 头文本
        diffHash={diffHash} // 传递原始 diffHash
        eligibility={eligibility} // 传递资格判定
        disabled={hunkActionsDisabled} // 传递忙碌禁用
        compact={compact} // 传递窄屏热区开关
        theme={theme} // 传递主题
        onHunkAction={onHunkAction} // 传递动作回调
      />
    </View>
  );
});

interface SplitPairRowProps {
  readonly row: Extract<SplitRenderRow, { kind: "pair" }>;
  readonly theme: PluginTheme;
  readonly wrapLines: boolean;
  readonly oldLineComments: readonly DiffReviewComment[]; // 改动原因：透传左栏旧行关联批注；业务背景：Split 视图支持分别锚定 old/new 侧；影响范围：SplitPairRow
  readonly newLineComments: readonly DiffReviewComment[]; // 改动原因：透传右栏新行关联批注；业务背景：Split 视图支持分别锚定 old/new 侧；影响范围：SplitPairRow
  readonly commentCtx: DiffLineCommentContext; // 改动原因：透传行级批注状态与回调；业务背景：Split 左右栏均可新增与管理批注；影响范围：SplitPairRow
}

const SplitPairRow = memo(function SplitPairRow({
  row,
  theme,
  wrapLines,
  oldLineComments, // 左栏旧行批注
  newLineComments, // 右栏新行批注
  commentCtx, // 批注上下文
}: SplitPairRowProps) {
  const { old: oldCell, new: newCell } = row.pair;
  const oldAnchor = resolveSplitCellAnchor("old", oldCell); // 改动原因：统一经 review-comments-model 解析 Split 左栏旧行锚点；业务背景：TC-MRP2001-24；影响范围：SplitPairRow
  const newAnchor = resolveSplitCellAnchor("new", newCell); // 改动原因：统一经 review-comments-model 解析 Split 右栏新行锚点；业务背景：TC-MRP2001-24；影响范围：SplitPairRow

  const isOldComposerActive = Boolean(
    oldAnchor &&
      commentCtx.activeComposer &&
      commentCtx.activeComposer.side === "old" &&
      commentCtx.activeComposer.lineNumber === oldAnchor.lineNumber &&
      commentCtx.activeComposer.hunkIndex === row.hunkIndex,
  ); // 判定左栏是否展开新增框
  const isNewComposerActive = Boolean(
    newAnchor &&
      commentCtx.activeComposer &&
      commentCtx.activeComposer.side === "new" &&
      commentCtx.activeComposer.lineNumber === newAnchor.lineNumber &&
      commentCtx.activeComposer.hunkIndex === row.hunkIndex,
  ); // 判定右栏是否展开新增框
  const mergedComments = useMemo(
    () =>
      oldLineComments.length === 0
        ? newLineComments // 仅右侧有批注时零分配复用
        : newLineComments.length === 0
          ? oldLineComments // 仅左侧有批注时零分配复用
          : [...oldLineComments, ...newLineComments], // 双侧均有批注时合并渲染
    [newLineComments, oldLineComments],
  ); // 合并该对行左右双侧已有批注供下方线程展示
  const activeComposerAnchor = isOldComposerActive
    ? oldAnchor
    : isNewComposerActive
      ? newAnchor
      : null; // 当前行命中的新增框锚点

  const oldBg = oldCell
    ? oldCell.kind === "remove"
      ? `${theme.colors.statusDanger}18`
      : theme.colors.surface0
    : theme.colors.surface1;
  const newBg = newCell
    ? newCell.kind === "add"
      ? `${theme.colors.statusSuccess}18`
      : theme.colors.surface0
    : theme.colors.surface1;

  const oldSign = oldCell ? (oldCell.kind === "remove" ? "-" : " ") : " ";
  const newSign = newCell ? (newCell.kind === "add" ? "+" : " ") : " ";

  return (
    <View>
      <View style={styles.splitRow}>
        {/* 左栏：旧版本行 */}
        <View
          style={[
            styles.splitHalf,
            { backgroundColor: oldBg, borderRightColor: theme.colors.border },
          ]}
        >
          <View
            style={[
              styles.splitGutter,
              { borderRightColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Text style={[styles.lineNumText, { color: theme.colors.foregroundMuted }]}>
              {formatLineNumber(oldCell?.lineNumber)}
            </Text>
          </View>
          <Text
            style={[
              styles.signCell,
              {
                color:
                  oldCell?.kind === "remove"
                    ? theme.colors.statusDanger
                    : theme.colors.foregroundMuted,
              },
            ]}
          >
            {oldSign}
          </Text>
          <Pressable
            disabled={!commentCtx.enabled || !oldAnchor} // 空占位单元格不可批注
            onPress={() => {
              if (oldAnchor) commentCtx.onOpenComposer(oldAnchor, row.hunkIndex); // 点击左栏旧行打开批注框
            }}
            style={styles.codePressArea}
          >
            <Text
              style={[
                styles.codeText,
                wrapLines ? styles.codeTextWrap : styles.codeTextNoWrap,
                {
                  color:
                    oldCell?.kind === "remove"
                      ? theme.colors.foreground
                      : theme.colors.foregroundMuted,
                },
              ]}
            >
              {oldCell ? (oldCell.content.length > 0 ? oldCell.content : " ") : " "}
            </Text>
          </Pressable>
          {commentCtx.enabled && oldAnchor ? ( // 左栏旧行批注入口按钮
            <Pressable
              accessibilityRole="button" // 无障碍角色
              accessibilityLabel={`在${formatAnchorLabel("old", oldAnchor.lineNumber)}添加批注`} // 明确区分旧行
              hitSlop={commentCtx.compact ? 0 : 4} // 宽屏补足触控容差
              onPress={() => commentCtx.onOpenComposer(oldAnchor, row.hunkIndex)} // 展开旧侧新增框
              style={({ pressed }) => [
                styles.lineCommentTriggerBtn, // 基础样式
                commentCtx.compact ? styles.lineCommentTriggerBtnCompact : null, // 窄屏 >=44px 热区
                {
                  borderColor:
                    isOldComposerActive || oldLineComments.length > 0
                      ? theme.colors.accent
                      : "transparent",
                  backgroundColor: pressed
                    ? theme.colors.surface2
                    : isOldComposerActive || oldLineComments.length > 0
                      ? `${theme.colors.accent}18`
                      : "transparent",
                },
              ]}
            >
              <Icon
                name={oldLineComments.length > 0 ? "MessageSquareText" : "MessageSquarePlus"} // 白名单图标
                size={12}
                color={
                  isOldComposerActive || oldLineComments.length > 0
                    ? theme.colors.accent
                    : theme.colors.foregroundMuted
                }
              />
              {oldLineComments.length > 0 ? (
                <Text style={[styles.lineCommentCountText, { color: theme.colors.accent }]}>
                  {oldLineComments.length}
                </Text>
              ) : null}
            </Pressable>
          ) : null}
        </View>

        {/* 右栏：新版本行 */}
        <View style={[styles.splitHalf, { backgroundColor: newBg }]}>
          <View
            style={[
              styles.splitGutter,
              { borderRightColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Text style={[styles.lineNumText, { color: theme.colors.foregroundMuted }]}>
              {formatLineNumber(newCell?.lineNumber)}
            </Text>
          </View>
          <Text
            style={[
              styles.signCell,
              {
                color:
                  newCell?.kind === "add"
                    ? theme.colors.statusSuccess
                    : theme.colors.foregroundMuted,
              },
            ]}
          >
            {newSign}
          </Text>
          <Pressable
            disabled={!commentCtx.enabled || !newAnchor} // 空占位单元格不可批注
            onPress={() => {
              if (newAnchor) commentCtx.onOpenComposer(newAnchor, row.hunkIndex); // 点击右栏新行打开批注框
            }}
            style={styles.codePressArea}
          >
            <Text
              style={[
                styles.codeText,
                wrapLines ? styles.codeTextWrap : styles.codeTextNoWrap,
                {
                  color:
                    newCell?.kind === "add" ? theme.colors.foreground : theme.colors.foregroundMuted,
                },
              ]}
            >
              {newCell ? (newCell.content.length > 0 ? newCell.content : " ") : " "}
            </Text>
          </Pressable>
          {commentCtx.enabled && newAnchor ? ( // 右栏新行批注入口按钮
            <Pressable
              accessibilityRole="button" // 无障碍角色
              accessibilityLabel={`在${formatAnchorLabel("new", newAnchor.lineNumber)}添加批注`} // 明确区分新行
              hitSlop={commentCtx.compact ? 0 : 4} // 宽屏补足触控容差
              onPress={() => commentCtx.onOpenComposer(newAnchor, row.hunkIndex)} // 展开新侧新增框
              style={({ pressed }) => [
                styles.lineCommentTriggerBtn, // 基础样式
                commentCtx.compact ? styles.lineCommentTriggerBtnCompact : null, // 窄屏 >=44px 热区
                {
                  borderColor:
                    isNewComposerActive || newLineComments.length > 0
                      ? theme.colors.accent
                      : "transparent",
                  backgroundColor: pressed
                    ? theme.colors.surface2
                    : isNewComposerActive || newLineComments.length > 0
                      ? `${theme.colors.accent}18`
                      : "transparent",
                },
              ]}
            >
              <Icon
                name={newLineComments.length > 0 ? "MessageSquareText" : "MessageSquarePlus"} // 白名单图标
                size={12}
                color={
                  isNewComposerActive || newLineComments.length > 0
                    ? theme.colors.accent
                    : theme.colors.foregroundMuted
                }
              />
              {newLineComments.length > 0 ? (
                <Text style={[styles.lineCommentCountText, { color: theme.colors.accent }]}>
                  {newLineComments.length}
                </Text>
              ) : null}
            </Pressable>
          ) : null}
        </View>
      </View>

      <ReviewCommentThread
        comments={mergedComments} // 展示左右双侧已有批注卡片
        activeComposerAnchor={activeComposerAnchor} // 命中旧/新任意一侧时展开新增框
        ctx={commentCtx} // 传入交互上下文
        theme={theme} // 传入主题色板
      />
    </View>
  );
});

const EMPTY_LINE_COMMENTS: readonly DiffReviewComment[] = []; // 改动原因：复用不可变空数组避免无批注行破坏 memo 引用相等；业务背景：保证长 Diff 滚动性能；影响范围：renderUnifiedItem / renderSplitItem

/**
 * 基于单层 `FlatList` 虚拟化的 Unified / Split Diff 渲染器（Phase 2 支持 Hunk 级写操作与行级 Review 批注）。
 * 替代 `git-tree` 嵌套 `ScrollView.map`，支持长文件截断提示与按需全量加载。
 */
export function DiffViewer({
  diff,
  isLoading = false,
  isFetching = false,
  errorMessage,
  viewMode,
  wrapLines,
  maxLines,
  onLoadFullDiff,
  theme,
  compact = false,
  nestedInScrollView = false,
  hunkActionsDisabled = false, // 改动原因：接收同仓写锁状态；业务背景：执行中禁用 Hunk 按钮；影响范围：DiffViewer
  onHunkAction, // 改动原因：接收 Hunk 写操作回调；业务背景：接入 Hunk 级 Stage/Unstage/Discard；影响范围：DiffViewer
  reviewComments = EMPTY_LINE_COMMENTS, // 改动原因：接收当前文件行级批注列表；业务背景：REQ-MRP2001-07；影响范围：DiffViewer
  onAddReviewComment, // 改动原因：接收新增行级批注回调；业务背景：REQ-MRP2001-07；影响范围：DiffViewer
  onUpdateReviewComment, // 改动原因：接收编辑批注回调；业务背景：REQ-MRP2001-07；影响范围：DiffViewer
  onDeleteReviewComment, // 改动原因：接收删除批注回调；业务背景：REQ-MRP2001-07；影响范围：DiffViewer
  onReopenReviewComment, // 改动原因：接收已发重开回调；业务背景：REQ-MRP2001-07；影响范围：DiffViewer
}: DiffViewerProps) {
  const hunkEligibility = useMemo(() => evaluateHunkWriteEligibility(diff), [diff]); // 改动原因：缓存当前 Diff 的 Hunk 写操作资格；业务背景：在二进制/截断/无 Hunk 等场景安全禁用并解释原因；影响范围：DiffViewer 渲染
  const currentDiffHash = diff?.diffHash ?? ""; // 改动原因：提取原始 diffHash；业务背景：透传给 Hunk 按钮防过期补丁误写；影响范围：UnifiedHunkRow/SplitHunkRow
  // 改动原因：维护纯 RN 行内新增与编辑批注状态（校验超 4000 字拒绝保存时完整保留草稿原文）；业务背景：REQ-MRP2001-07 / TC-MRP2001-21；影响范围：DiffViewer
  const [activeComposer, setActiveComposer] = useState<{
    readonly side: DiffReviewCommentSide;
    readonly lineNumber: number;
    readonly hunkIndex: number;
  } | null>(null); // 当前打开新增批注框的锚点
  const [composerDraft, setComposerDraft] = useState(""); // 新增批注输入框正文
  const [composerError, setComposerError] = useState<string | null>(null); // 新增批注受控报错信息
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null); // 当前正在行内编辑的批注 ID
  const [editingDraft, setEditingDraft] = useState(""); // 编辑批注输入框正文
  const [editingError, setEditingError] = useState<string | null>(null); // 编辑批注受控报错信息

  // 按 `${side}:${lineNumber}` 索引当前文件的行级批注，避免单行渲染 O(N) 扫描
  const commentsByAnchor = useMemo(() => { // 改动原因：构建 O(1) 行锚点到批注数组映射；业务背景：确保虚拟化列表滚动流畅；影响范围：DiffViewer
    const map = new Map<string, DiffReviewComment[]>(); // 映射表
    for (const item of reviewComments) { // 遍历当前文件批注
      const key = toAnchorKey(item.side, item.lineNumber); // 构造规范键
      const list = map.get(key); // 读取已有桶
      if (list) list.push(item); // 追加至同锚点桶
      else map.set(key, [item]); // 初始化桶
    } // 结束循环
    return map; // 返回只读映射
  }, [reviewComments]); // 仅在当前文件批注列表变化时重建
  const unifiedRows = useMemo(
    () => (viewMode === "unified" && diff ? flattenUnifiedHunks(diff.hunks) : []),
    [diff, viewMode],
  );
  const splitRows = useMemo(
    () => (viewMode === "split" && diff ? flattenSplitHunks(diff.hunks) : []),
    [diff, viewMode],
  );

  const renderedLines = useMemo(
    () => (diff ? countRenderedDiffLines(diff.hunks) : 0),
    [diff],
  );

  // MR-01：窄栏内联分页当前页码状态（1-based）；须声明在全部条件 return 之前遵守 Rules of Hooks
  const [inlinePage, setInlinePage] = useState(1);
  // MR-01：窄栏内联纵向 ScrollView 引用，切页后立即回顶防止停留在旧偏移
  const inlineScrollRef = useRef<NativeScrollView | null>(null);

  // MR-01 + MRP2-001：切换文件、仓库、diff 范围或视图模式时复位第 1 页并关闭未提交的行内批注编辑态
  useEffect(() => {
    setInlinePage(1);
    // 切换文件或视图时同步复位内联滚动位置到顶部
    inlineScrollRef.current?.scrollTo({ y: 0, animated: false });
    setActiveComposer(null); // 改动原因：切换文件/视图时关闭旧行新增框防止错挂到其他文件；业务背景：防止串文件误存；影响范围：DiffViewer
    setComposerDraft(""); // 清空已关闭的新增草稿
    setComposerError(null); // 清空旧错误
    setEditingCommentId(null); // 退出旧文件行内编辑态
    setEditingDraft(""); // 清空编辑草稿
    setEditingError(null); // 清空编辑错误
  }, [diff?.repoId, diff?.path, diff?.scope, diff?.commitSha, viewMode]);

  // MR-01：仅在窄栏 nestedInScrollView 且 Unified 模式下做有界切片（单页最多挂载 200 行）
  const unifiedInlinePage = useMemo(
    () =>
      nestedInScrollView && viewMode === "unified"
        ? paginateDiffRows(unifiedRows, inlinePage, INLINE_DIFF_PAGE_SIZE)
        : null,
    [nestedInScrollView, viewMode, unifiedRows, inlinePage],
  );
  // MR-01：仅在窄栏 nestedInScrollView 且 Split 模式下做有界切片（单页最多挂载 200 行）
  const splitInlinePage = useMemo(
    () =>
      nestedInScrollView && viewMode === "split"
        ? paginateDiffRows(splitRows, inlinePage, INLINE_DIFF_PAGE_SIZE)
        : null,
    [nestedInScrollView, viewMode, splitRows, inlinePage],
  );
  // MR-01：汇总当前生效的窄栏分页切片结果，供分页条展示与翻页边界判定使用
  const activeInlinePage = viewMode === "unified" ? unifiedInlinePage : splitInlinePage;

  // MR-01：当 Diff 行数缩减导致历史页码越界时同步钳制 inlinePage，避免状态与实际页码漂移
  useEffect(() => {
    if (activeInlinePage && inlinePage !== activeInlinePage.page) {
      setInlinePage(activeInlinePage.page);
    }
  }, [activeInlinePage, inlinePage]);

  // MR-01：统一处理窄栏翻页动作并在切换后复位滚动条至该页顶部
  const handleSelectInlinePage = useCallback((targetPage: number) => {
    setInlinePage(targetPage);
    inlineScrollRef.current?.scrollTo({ y: 0, animated: false });
  }, []);

  // 改动原因：实现行内批注新增/编辑/校验/保留原文交互回调；业务背景：REQ-MRP2001-07 / TC-MRP2001-20,21,24；影响范围：DiffViewer
  const handleOpenComposer = useCallback((anchor: ReviewLineAnchor, hunkIndex: number) => { // 点击行或加号按钮展开/切换新增框
    setActiveComposer((prev) => { // 再次点击同一行且草稿为空时可收起
      if (
        prev &&
        prev.side === anchor.side &&
        prev.lineNumber === anchor.lineNumber &&
        prev.hunkIndex === hunkIndex
      ) {
        return null; // 收起当前新增框
      } // 结束同锚点切换
      return { side: anchor.side, lineNumber: anchor.lineNumber, hunkIndex }; // 切换至目标行
    }); // 结束状态更新
    setComposerError(null); // 打开或切换行时清空上一次报错
  }, []); // 无外部依赖

  const handleChangeComposerDraft = useCallback((text: string) => { // 受控更新新增批注正文
    setComposerDraft(text); // 保留完整输入（含超长输入）
    setComposerError(null); // 用户修改后清除旧提交报错
  }, []); // 无外部依赖

  const handleCancelComposer = useCallback(() => { // 取消新增批注
    setActiveComposer(null); // 关闭编辑框
    setComposerDraft(""); // 清空草稿
    setComposerError(null); // 清空报错
  }, []); // 无外部依赖

  const handleSubmitComposer = useCallback(() => { // 提交新增行级批注（>4000 字拒绝保存时完整保留原文）
    if (!activeComposer || !onAddReviewComment) return; // 防御无锚点或未接入回调
    if (composerDraft.length > MAX_REVIEW_COMMENT_LENGTH) { // 前置拦截 >4000 字，完整保留 composerDraft 原文
      setComposerError(
        `批注正文不能超过 ${MAX_REVIEW_COMMENT_LENGTH} 字（当前 ${composerDraft.length} 字），已保留当前输入`,
      ); // 内联提示用户精简
      return; // 严禁清空输入
    } // 结束超限校验
    const targetHunk = diff?.hunks[activeComposer.hunkIndex]; // 定位所属 Hunk 摘录前后最多 3 行代码上下文
    const contextLines = targetHunk
      ? extractContextLines(targetHunk, activeComposer.side, activeComposer.lineNumber, 3) // 复用纯函数提取 <=7 行上下文
      : []; // 无 Hunk 安全回退空上下文
    const result = onAddReviewComment({ // 交给上层写入 ui-store
      side: activeComposer.side, // 行锚点侧
      lineNumber: activeComposer.lineNumber, // 1-based 行号
      contextLines, // 目标行前后上下文
      body: composerDraft, // 批注正文
    }); // 获取结构化结果
    if (!result.ok) { // 拒绝保存（空正文 / >4000 字 / 超 200 条上限）时严禁清空输入原文
      setComposerError(result.error ?? "保存批注失败，请检查输入后重试"); // 展示精确中文原因
      return; // 保留 composerDraft 原文供用户修改
    } // 结束失败保留分支
    setActiveComposer(null); // 仅保存成功时关闭编辑框
    setComposerDraft(""); // 清空输入
    setComposerError(null); // 清空报错
  }, [activeComposer, composerDraft, diff?.hunks, onAddReviewComment]); // 依赖锚点、草稿、Hunk 与回调

  const handleStartEdit = useCallback((comment: DiffReviewComment) => { // 进入单条批注编辑态
    setEditingCommentId(comment.id); // 锁定编辑批注 ID
    setEditingDraft(comment.body); // 预填当前批注原文
    setEditingError(null); // 清空旧错
  }, []); // 无外部依赖

  const handleChangeEditingDraft = useCallback((text: string) => { // 受控更新编辑正文
    setEditingDraft(text); // 保留完整输入
    setEditingError(null); // 清除旧提交报错
  }, []); // 无外部依赖

  const handleCancelEdit = useCallback(() => { // 取消行内编辑
    setEditingCommentId(null); // 退出编辑态
    setEditingDraft(""); // 清空暂存正文
    setEditingError(null); // 清空报错
  }, []); // 无外部依赖

  const handleSubmitEdit = useCallback( // 保存单条批注编辑（校验失败完整保留 editingDraft 原文）
    (commentId: string) => {
      if (!onUpdateReviewComment) return; // 未接入回调安全返回
      if (editingDraft.length > MAX_REVIEW_COMMENT_LENGTH) { // 前置拦截 >4000 字，完整保留原文
        setEditingError(
          `批注正文不能超过 ${MAX_REVIEW_COMMENT_LENGTH} 字（当前 ${editingDraft.length} 字），已保留当前输入`,
        ); // 提示精简
        return; // 严禁清空原文
      } // 结束超限检查
      const result = onUpdateReviewComment(commentId, editingDraft); // 调用上层更新 store
      if (!result.ok) { // 校验失败保留编辑态与原文
        setEditingError(result.error ?? "保存修改失败，请检查输入后重试"); // 展示报错
        return; // 保留原文
      } // 结束失败处理
      setEditingCommentId(null); // 保存成功退出编辑态
      setEditingDraft(""); // 清空暂存
      setEditingError(null); // 清空报错
    },
    [editingDraft, onUpdateReviewComment], // 依赖编辑正文与回调
  ); // 结束 handleSubmitEdit

  const commentCtx = useMemo<DiffLineCommentContext>( // 汇总行级批注交互上下文供 Unified/Split 行组件复用
    () => ({
      enabled: Boolean(onAddReviewComment), // 仅当上层接入新增回调时开放行内批注入口
      compact, // 透传窄屏热区标志
      activeComposer, // 当前打开的新增锚点
      composerDraft, // 新增草稿正文
      composerError, // 新增报错
      editingCommentId, // 编辑中的批注 ID
      editingDraft, // 编辑草稿正文
      editingError, // 编辑报错
      onOpenComposer: handleOpenComposer, // 展开新增框回调
      onChangeComposerDraft: handleChangeComposerDraft, // 新增输入回调
      onSubmitComposer: handleSubmitComposer, // 保存新增回调
      onCancelComposer: handleCancelComposer, // 取消新增回调
      onStartEdit: handleStartEdit, // 开始编辑回调
      onChangeEditingDraft: handleChangeEditingDraft, // 编辑输入回调
      onSubmitEdit: handleSubmitEdit, // 保存编辑回调
      onCancelEdit: handleCancelEdit, // 取消编辑回调
      onDeleteComment: onDeleteReviewComment, // 删除回调
      onReopenComment: onReopenReviewComment, // 已发重开回调
    }),
    [
      activeComposer,
      compact,
      composerDraft,
      composerError,
      editingCommentId,
      editingDraft,
      editingError,
      handleCancelComposer,
      handleCancelEdit,
      handleChangeComposerDraft,
      handleChangeEditingDraft,
      handleOpenComposer,
      handleStartEdit,
      handleSubmitComposer,
      handleSubmitEdit,
      onAddReviewComment,
      onDeleteReviewComment,
      onReopenReviewComment,
    ],
  ); // 结束 commentCtx 缓存

  const renderUnifiedItem = useCallback(
    ({ item }: { readonly item: UnifiedRenderRow }) => {
      if (item.kind === "hunk") {
        return (
          <UnifiedHunkRow
            row={item}
            theme={theme}
            wrapLines={wrapLines}
            diffHash={currentDiffHash} // 透传原始 diffHash 供 Hunk 写操作校验
            eligibility={hunkEligibility} // 透传 Hunk 写资格
            hunkActionsDisabled={hunkActionsDisabled} // 透传忙碌禁用态
            compact={compact} // 透传窄屏热区标志
            onHunkAction={onHunkAction} // 透传 Hunk 写回调
          />
        );
      }
      const anchor = resolveUnifiedLineAnchor(item.line); // 解析当前行锚点定位批注桶
      const lineComments = anchor
        ? (commentsByAnchor.get(toAnchorKey(anchor.side, anchor.lineNumber)) ?? EMPTY_LINE_COMMENTS) // O(1) 取出本行批注
        : EMPTY_LINE_COMMENTS; // 无有效行号返回空数组
      return (
        <UnifiedLineRow
          row={item}
          theme={theme}
          wrapLines={wrapLines}
          lineComments={lineComments} // 透传当前行已有批注
          commentCtx={commentCtx} // 透传行级批注交互上下文
        />
      );
    },
    [
      commentCtx,
      commentsByAnchor,
      compact,
      currentDiffHash,
      hunkActionsDisabled,
      hunkEligibility,
      onHunkAction,
      theme,
      wrapLines,
    ], // 补齐批注与 Hunk 状态依赖
  );

  const renderSplitItem = useCallback(
    ({ item }: { readonly item: SplitRenderRow }) => {
      if (item.kind === "hunk") {
        return (
          <SplitHunkRow
            row={item}
            theme={theme}
            wrapLines={wrapLines}
            diffHash={currentDiffHash} // 透传原始 diffHash 供 Hunk 写操作校验
            eligibility={hunkEligibility} // 透传 Hunk 写资格
            hunkActionsDisabled={hunkActionsDisabled} // 透传忙碌禁用态
            compact={compact} // 透传窄屏热区标志
            onHunkAction={onHunkAction} // 透传 Hunk 写回调
          />
        );
      }
      const oldAnchor = resolveSplitCellAnchor("old", item.pair.old); // 解析左栏旧行锚点
      const newAnchor = resolveSplitCellAnchor("new", item.pair.new); // 解析右栏新行锚点
      const oldLineComments = oldAnchor
        ? (commentsByAnchor.get(toAnchorKey("old", oldAnchor.lineNumber)) ?? EMPTY_LINE_COMMENTS) // O(1) 读取旧侧批注
        : EMPTY_LINE_COMMENTS;
      const newLineComments = newAnchor
        ? (commentsByAnchor.get(toAnchorKey("new", newAnchor.lineNumber)) ?? EMPTY_LINE_COMMENTS) // O(1) 读取新侧批注
        : EMPTY_LINE_COMMENTS;
      return (
        <SplitPairRow
          row={item}
          theme={theme}
          wrapLines={wrapLines}
          oldLineComments={oldLineComments} // 透传左栏旧行批注
          newLineComments={newLineComments} // 透传右栏新行批注
          commentCtx={commentCtx} // 透传批注交互上下文
        />
      );
    },
    [
      commentCtx,
      commentsByAnchor,
      compact,
      currentDiffHash,
      hunkActionsDisabled,
      hunkEligibility,
      onHunkAction,
      theme,
      wrapLines,
    ], // 补齐批注与 Hunk 状态依赖
  );

  const renderFooter = useCallback(() => {
    if (!diff?.truncated) return null;
    const canExpandMore = Boolean(onLoadFullDiff) && maxLines < MAX_ALLOWED_DIFF_LINES;
    const nextMaxLines = Math.min(
      MAX_ALLOWED_DIFF_LINES,
      Math.max(diff.totalLines + 100, maxLines * 4),
    );

    return (
      <View
        style={[
          styles.truncatedFooter,
          // MR-01：窄栏内联模式下略微收紧截断栏内边距，减少 280px 视口纵向占用
          nestedInScrollView ? styles.truncatedFooterCompact : null,
          {
            borderTopColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        <View style={styles.truncatedInfo}>
          <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
          <Text style={[styles.truncatedText, { color: theme.colors.foregroundMuted }]}>
            {diff.totalLines > 0
              ? `已截断：前 ${renderedLines} / 共 ${diff.totalLines} 行`
              : "Diff 内容超出单次预览阈值，已安全截断"}
          </Text>
        </View>
        {canExpandMore ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="加载完整 Diff"
            onPress={() => onLoadFullDiff?.(nextMaxLines)}
            disabled={isFetching}
            style={({ pressed }) => [
              styles.loadFullBtn,
              {
                borderColor: theme.colors.accent,
                backgroundColor: pressed ? theme.colors.surface2 : `${theme.colors.accent}18`,
                opacity: isFetching ? 0.6 : 1,
              },
            ]}
          >
            <Text style={[styles.loadFullBtnText, { color: theme.colors.accent }]}>
              {isFetching ? "加载中…" : "加载完整 Diff"}
            </Text>
          </Pressable>
        ) : (
          <Text style={[styles.truncatedLimitHint, { color: theme.colors.foregroundMuted }]}>
            已达单文件预览上限（{MAX_ALLOWED_DIFF_LINES.toLocaleString()} 行）
          </Text>
        )}
      </View>
    );
  }, [diff, isFetching, maxLines, nestedInScrollView, onLoadFullDiff, renderedLines, theme]);

  if (isLoading && !diff) {
    return (
      <View style={[styles.stateCenter, { backgroundColor: theme.colors.surface0 }]}>
        <Loading />
      </View>
    );
  }

  const resolvedError = errorMessage || diff?.error;
  if (resolvedError) {
    return (
      <View
        style={[
          styles.stateCard,
          {
            borderColor: theme.colors.statusDanger,
            backgroundColor: `${theme.colors.statusDanger}14`,
          },
        ]}
      >
        <Icon name="AlertCircle" size={18} color={theme.colors.statusDanger} />
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <Text style={[styles.stateTitle, { color: theme.colors.statusDanger }]}>
            无法读取文件 Diff
          </Text>
          <Text style={[styles.stateDetail, { color: theme.colors.foregroundMuted }]}>
            {resolvedError}
          </Text>
        </View>
      </View>
    );
  }

  if (!diff) {
    return (
      <View
        style={[
          styles.stateCard,
          {
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        <Icon name="FileDiff" size={18} color={theme.colors.foregroundMuted} />
        <Text style={[styles.stateDetail, { color: theme.colors.foregroundMuted }]}>
          请选择左侧变更文件以审阅 Diff、暂存或还原改动
        </Text>
      </View>
    );
  }

  if (diff.isBinary) {
    return (
      <View
        style={[
          styles.stateCard,
          {
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        <Icon name="FileCode" size={18} color={theme.colors.foregroundMuted} />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={[styles.stateTitle, { color: theme.colors.foreground }]}>
            二进制文件或超大非文本文件
          </Text>
          <Text style={[styles.stateDetail, { color: theme.colors.foregroundMuted }]}>
            {diff.path} 为二进制文件（或超过 512KB 未跟踪文件预览阈值），跳过文本 Diff 渲染。{hunkEligibility.disabledReason ?? ""}
          </Text>
        </View>
      </View>
    );
  }

  if (diff.hunks.length === 0) {
    return (
      <View
        style={[
          styles.stateCard,
          {
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        <Icon name="CheckCircle2" size={18} color={theme.colors.foregroundMuted} />
        <Text style={[styles.stateDetail, { color: theme.colors.foregroundMuted }]}>
          {diff.path} 当前无文本行级差异（可能为纯重命名、空文件或仅权限变更）。{hunkEligibility.disabledReason ?? ""}
        </Text>
      </View>
    );
  }

  const listContentStyle = compact ? styles.compactContent : styles.fullContent;
  const listStyle = [styles.flatList, { backgroundColor: theme.colors.surface0 }];

  // MR-01：窄屏内联预览嵌套在外层垂直 ScrollView 内，仅挂载当前有界分页切片（<= 200 行）并配合 nestedScrollEnabled 避免全量挂载与嵌套虚拟列表告警
  const listNode = nestedInScrollView ? (
    <ScrollView
      ref={inlineScrollRef}
      nestedScrollEnabled
      style={listStyle}
      contentContainerStyle={listContentStyle}
    >
      {viewMode === "unified"
        ? (unifiedInlinePage?.items ?? []).map((item) => (
            // MR-01：为内联挂载行标记 testID，便于移动端 QA 实测核验单页 DOM 行数 <= 200
            <View key={item.key} testID="inline-diff-row">
              {renderUnifiedItem({ item })}
            </View>
          ))
        : (splitInlinePage?.items ?? []).map((item) => (
            // MR-01：Split 内联分页同样仅挂载当前页切片，切换模式不触发全量节点重建
            <View key={item.key} testID="inline-diff-row">
              {renderSplitItem({ item })}
            </View>
          ))}
    </ScrollView>
  ) : viewMode === "unified" ? (
    <FlatList<UnifiedRenderRow>
      data={unifiedRows}
      extraData={commentCtx} // 改动原因：透传批注交互态作为 FlatList extraData；业务背景：确保行内展开编辑框、输入与保存即时重绘虚拟化行；影响范围：Unified FlatList
      keyExtractor={(item) => item.key}
      renderItem={renderUnifiedItem}
      ListFooterComponent={renderFooter}
      windowSize={7}
      initialNumToRender={40}
      maxToRenderPerBatch={40}
      removeClippedSubviews={Platform.OS !== "web"}
      style={listStyle}
      contentContainerStyle={listContentStyle}
    />
  ) : (
    <FlatList<SplitRenderRow>
      data={splitRows}
      extraData={commentCtx} // 改动原因：透传批注交互态作为 FlatList extraData；业务背景：确保 Split 虚拟化行内批注编辑即时重绘；影响范围：Split FlatList
      keyExtractor={(item) => item.key}
      renderItem={renderSplitItem}
      ListFooterComponent={renderFooter}
      windowSize={7}
      initialNumToRender={40}
      maxToRenderPerBatch={40}
      removeClippedSubviews={Platform.OS !== "web"}
      style={listStyle}
      contentContainerStyle={listContentStyle}
    />
  );

  // MR-01：窄栏分页控制条固定在 viewerFrame 底部、horizontalScroll 外层，避免 Split 横向滚动带出视口；仅超过 1 页时展示
  const inlinePaginationBar =
    nestedInScrollView && activeInlinePage && activeInlinePage.totalPages > 1 ? (
      <View
        testID="inline-diff-pagination"
        style={[
          styles.paginationBar,
          {
            borderTopColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        {/* 展示当前页码与 1-based 行区间，便于确认可访问至末行 */}
        <Text style={[styles.paginationInfo, { color: theme.colors.foregroundMuted }]}>
          {`第 ${activeInlinePage.page}/${activeInlinePage.totalPages} 页 · ${activeInlinePage.startRow}-${activeInlinePage.endRow} / ${activeInlinePage.totalItems} 行`}
        </Text>
        {/* 首页/上一页/下一页/末页按钮组：支持换行防 390px 宽度溢出，统一提供 32px 最小高度与 hitSlop 触控热区 */}
        <View style={styles.paginationActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="首页"
            hitSlop={6}
            disabled={!activeInlinePage.hasPrev}
            onPress={() => handleSelectInlinePage(1)}
            style={({ pressed }) => [
              styles.paginationBtn,
              {
                borderColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                opacity: activeInlinePage.hasPrev ? 1 : 0.45,
              },
            ]}
          >
            <Text style={[styles.paginationBtnText, { color: theme.colors.foreground }]}>首页</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="上一页"
            hitSlop={6}
            disabled={!activeInlinePage.hasPrev}
            onPress={() => handleSelectInlinePage(activeInlinePage.page - 1)}
            style={({ pressed }) => [
              styles.paginationBtn,
              {
                borderColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                opacity: activeInlinePage.hasPrev ? 1 : 0.45,
              },
            ]}
          >
            <Text style={[styles.paginationBtnText, { color: theme.colors.foreground }]}>
              上一页
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="下一页"
            hitSlop={6}
            disabled={!activeInlinePage.hasNext}
            onPress={() => handleSelectInlinePage(activeInlinePage.page + 1)}
            style={({ pressed }) => [
              styles.paginationBtn,
              {
                borderColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                opacity: activeInlinePage.hasNext ? 1 : 0.45,
              },
            ]}
          >
            <Text style={[styles.paginationBtnText, { color: theme.colors.foreground }]}>
              下一页
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="末页"
            hitSlop={6}
            disabled={!activeInlinePage.hasNext}
            onPress={() => handleSelectInlinePage(activeInlinePage.totalPages)}
            style={({ pressed }) => [
              styles.paginationBtn,
              {
                borderColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                opacity: activeInlinePage.hasNext ? 1 : 0.45,
              },
            ]}
          >
            <Text style={[styles.paginationBtnText, { color: theme.colors.foreground }]}>末页</Text>
          </Pressable>
        </View>
      </View>
    ) : null;

  // 关闭自动折行，或 compact 窄屏处于 Split 模式（2*260px=520px）时，启用外层横向滚动防止窄屏溢出
  const viewportNode = shouldUseHorizontalDiffScroll({ wrapLines, viewMode, compact }) ? (
    <ScrollView
      horizontal
      style={styles.horizontalScroll}
      contentContainerStyle={styles.horizontalScrollContent}
    >
      {listNode}
    </ScrollView>
  ) : (
    listNode
  );

  // 改动原因：在截断或不可执行 Hunk 写操作的可渲染 Diff 顶部展示明确禁用原因横幅；业务背景：让用户清晰知晓为何不显示 Hunk 按钮（AC-MRP2001-02）；影响范围：DiffViewer 顶部区域
  const hunkDisabledBanner =
    onHunkAction && !hunkEligibility.allowed && hunkEligibility.disabledReason && diff.scope !== "commit" ? ( // 仅对工作区文件（如截断或未跟踪）展示 Hunk 禁用提示
      <View
        style={[
          styles.hunkDisabledBanner, // 顶部横幅样式
          {
            borderBottomColor: theme.colors.border, // 主题分隔边
            backgroundColor: `${theme.colors.statusWarning}12`, // 柔和警告浅底
          },
        ]}
      >
        <Icon name="AlertTriangle" size={13} color={theme.colors.statusWarning} />
        <Text style={[styles.hunkDisabledBannerText, { color: theme.colors.foregroundMuted }]}>
          {hunkEligibility.disabledReason}
        </Text>
      </View>
    ) : null; // 允许 Hunk 写或历史提交时不展示

  // MR-01：窄栏内联模式将分页栏与「加载完整 Diff」截断提示置于横滚外层，任意页均可单一入口触发且不随 Split 横滚漂移
  return (
    <View style={[styles.viewerFrame, { backgroundColor: theme.colors.surface0 }]}>
      {hunkDisabledBanner}
      {viewportNode}
      {inlinePaginationBar}
      {nestedInScrollView ? renderFooter() : null}
    </View>
  );
}

const styles = StyleSheet.create({
  viewerFrame: {
    flex: 1,
    minHeight: 0,
  },
  flatList: {
    flex: 1,
    minWidth: "100%",
  },
  compactContent: {
    paddingBottom: 6,
  },
  fullContent: {
    paddingBottom: 16,
  },
  horizontalScroll: {
    flex: 1,
  },
  horizontalScrollContent: {
    flexGrow: 1,
    minWidth: "100%",
  },
  hunkRow: {
    flexDirection: "row", // 改动原因：改为横排以在右侧容纳 Hunk 级写操作按钮；业务背景：支持 Stage/Unstage/Discard Hunk；影响范围：Unified/Split Hunk 头
    alignItems: "center", // 垂直居中对齐头文案与按钮
    justifyContent: "space-between", // 左文右按钮两端对齐
    flexWrap: "wrap", // 窄屏允许按钮自动折行防止溢出
    gap: 8, // 头部文本与按钮组间距
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderTopWidth: 1,
    borderBottomWidth: 1,
  },
  hunkText: {
    flexShrink: 1, // 允许头文案在窄屏收缩不挤压操作按钮
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 11,
    lineHeight: 16,
  },
  hunkActionsGroup: { // 改动原因：新增 Hunk 操作按钮横排容器样式；业务背景：容纳 Stage/Unstage/Discard Hunk 按钮；影响范围：HunkHeaderActions
    flexDirection: "row", // 横排按钮
    alignItems: "center", // 垂直居中
    flexWrap: "wrap", // 窄屏折行
    gap: 6, // 按钮间距
    flexShrink: 0, // 按钮组不被压扁
  }, // 结束 hunkActionsGroup
  hunkActionBtn: { // 改动原因：新增宽屏紧凑 Hunk 写操作按钮样式；业务背景：在 Hunk 头直接触发写动作；影响范围：HunkHeaderActions
    flexDirection: "row", // 图标与文案横排
    alignItems: "center", // 居中
    justifyContent: "center", // 水平居中
    gap: 4, // 图标文字间距
    borderWidth: 1, // 边框
    borderRadius: 5, // 圆角
    paddingHorizontal: 7, // 左右内边距
    paddingVertical: 3, // 上下内边距
    minHeight: 24, // 宽屏紧凑高度
  }, // 结束 hunkActionBtn
  hunkActionBtnCompact: { // 改动原因：新增窄屏 Hunk 按钮触控热区样式；业务背景：满足 NFR-MRP2001-03 窄屏 >=44px；影响范围：HunkHeaderActions 窄屏模式
    minHeight: NARROW_TOUCH_TARGET_SIZE, // 最小高度 44px
    minWidth: NARROW_TOUCH_TARGET_SIZE, // 最小宽度 44px
    paddingHorizontal: 10, // 窄屏内边距
  }, // 结束 hunkActionBtnCompact
  hunkActionText: { // 改动原因：新增 Hunk 按钮文字样式；业务背景：保证清晰易读；影响范围：HunkHeaderActions
    fontSize: 11, // 小字号
    fontWeight: "600", // 半粗体
  }, // 结束 hunkActionText
  hunkDisabledBanner: { // 改动原因：新增 Hunk 写操作禁用原因提示条样式；业务背景：截断/未跟踪文件清晰告知不可 Hunk 写原因；影响范围：DiffViewer 顶部提示条
    flexDirection: "row", // 图标与文案横排
    alignItems: "center", // 垂直居中
    gap: 6, // 间距
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 6, // 上下内边距
    borderBottomWidth: 1, // 底部分隔边
  }, // 结束 hunkDisabledBanner
  hunkDisabledBannerText: { // 改动原因：禁用原因提示文字样式；业务背景：柔和提示原因不干扰代码阅读；影响范围：DiffViewer 顶部提示条
    flex: 1, // 撑满剩余宽度
    fontSize: 11, // 小字号
    lineHeight: 15, // 行高
  }, // 结束 hunkDisabledBannerText
  lineRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    minHeight: 20,
  },
  unifiedGutter: {
    flexDirection: "row",
    width: 84,
    flexShrink: 0,
    borderRightWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
    gap: 6,
  },
  splitRow: {
    flexDirection: "row",
    alignItems: "stretch",
    minHeight: 20,
  },
  splitHalf: {
    flex: 1,
    minWidth: 260,
    flexDirection: "row",
    alignItems: "flex-start",
    borderRightWidth: 1,
  },
  splitGutter: {
    width: 44,
    flexShrink: 0,
    borderRightWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  lineNumText: {
    flex: 1,
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 11,
    lineHeight: 16,
    textAlign: "right",
    fontVariant: ["tabular-nums"],
  },
  signCell: {
    width: 16,
    flexShrink: 0,
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 12,
    lineHeight: 16,
    textAlign: "center",
    paddingVertical: 2,
  },
  codeText: {
    flex: 1,
    // 使用跨端解析后的等宽字体族，兼容 iOS Menlo 与 Android/Web monospace
    fontFamily: MONOSPACE_FONT_FAMILY,
    fontSize: 12,
    lineHeight: 16,
    paddingVertical: 2,
    paddingRight: 10,
  },
  codeTextWrap: {
    flexShrink: 1,
    minWidth: 0,
  },
  codeTextNoWrap: {
    flexShrink: 0,
  },
  truncatedFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderTopWidth: 1,
    flexWrap: "wrap",
  },
  // MR-01：窄栏内联模式截断提示采用更紧凑间距，兼顾按钮可点性与代码视口高度
  truncatedFooterCompact: {
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  // MR-01：窄栏内联分页条容器（支持 390px 窄屏自动换行，固定在代码视口下方）
  paginationBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderTopWidth: 1,
  },
  // MR-01：分页页码与行范围文案（等宽数字防翻页时布局抖动）
  paginationInfo: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
    flexShrink: 1,
  },
  // MR-01：分页操作按钮组（窄屏下允许换行不溢出）
  paginationActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  // MR-01：分页按钮移动端触控热区（minHeight 32 + hitSlop 6，便于手指稳定点按）
  paginationBtn: {
    minHeight: 32,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderWidth: 1,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  // MR-01：分页按钮文案样式
  paginationBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  truncatedInfo: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  truncatedText: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  truncatedLimitHint: {
    fontSize: 11,
  },
  loadFullBtn: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  loadFullBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  stateCenter: {
    flex: 1,
    minHeight: 140,
    alignItems: "center",
    justifyContent: "center",
  },
  stateCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 12,
    margin: 12,
  },
  stateTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  stateDetail: {
    fontSize: 12,
    lineHeight: 17,
  },
  codePressArea: { // 改动原因：包裹代码文本的可点击容器使点击行内容可快捷唤起批注框；业务背景：REQ-MRP2001-07；影响范围：UnifiedLineRow / SplitPairRow
    flex: 1, // 撑满代码区宽度
    minWidth: 0, // 允许自动折行时不撑破容器
  }, // 结束 codePressArea
  lineCommentTriggerBtn: { // 改动原因：行内右侧批注图标按钮样式；业务背景：宽屏紧凑不抢占代码空间；影响范围：UnifiedLineRow / SplitPairRow
    flexDirection: "row", // 图标与计数横排
    alignItems: "center", // 垂直居中
    justifyContent: "center", // 水平居中
    gap: 3, // 间距
    borderWidth: 1, // 主题边框
    borderRadius: 5, // 圆角
    paddingHorizontal: 5, // 水平内边距
    paddingVertical: 2, // 垂直内边距
    marginRight: 4, // 右侧留白
    minHeight: 20, // 与代码行高对齐
    minWidth: 22, // 紧凑按钮宽度
    flexShrink: 0, // 不被代码文本挤压
  }, // 结束 lineCommentTriggerBtn
  lineCommentTriggerBtnCompact: { // 改动原因：窄屏行内批注按钮满足 >=44px 触控热区；业务背景：NFR-MRP2001-03；影响范围：窄屏 DiffViewer
    minHeight: NARROW_TOUCH_TARGET_SIZE, // 最小高度 44px
    minWidth: NARROW_TOUCH_TARGET_SIZE, // 最小宽度 44px
    paddingHorizontal: 8, // 窄屏内边距
  }, // 结束 lineCommentTriggerBtnCompact
  lineCommentCountText: { // 改动原因：行内已有批注条数角标文字样式；业务背景：直观显示当前行批注数；影响范围：UnifiedLineRow / SplitPairRow
    fontSize: 10, // 紧凑字号
    fontWeight: "600", // 半粗
    fontVariant: ["tabular-nums"], // 等宽数字防抖动
  }, // 结束 lineCommentCountText
  commentThreadContainer: { // 改动原因：行下方批注卡片与内联编辑器容器样式；业务背景：与代码行形成清晰层次；影响范围：ReviewCommentThread
    borderTopWidth: 1, // 顶分隔线
    borderBottomWidth: 1, // 底分隔线
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 8, // 上下内边距
    gap: 8, // 卡片间距
  }, // 结束 commentThreadContainer
  commentCard: { // 改动原因：单条批注卡片与新增框样式；业务背景：区分草稿与已派修批注；影响范围：ReviewCommentThread
    borderWidth: 1, // 主题边框
    borderRadius: 7, // 圆角
    paddingHorizontal: 10, // 左右内边距
    paddingVertical: 8, // 上下内边距
    gap: 6, // 内部间距
  }, // 结束 commentCard
  commentCardHeader: { // 改动原因：批注卡片顶栏样式；业务背景：左元信息右操作按钮；影响范围：ReviewCommentThread
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 两端对齐
    flexWrap: "wrap", // 窄屏折行不溢出
    gap: 6, // 间距
  }, // 结束 commentCardHeader
  commentMetaRow: { // 改动原因：批注元信息横排样式；业务背景：图标、行标牌、状态徽标与目标会话短 ID；影响范围：ReviewCommentThread
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    flexWrap: "wrap", // 窄屏折行
    gap: 6, // 间距
    flexShrink: 1, // 允许收缩
  }, // 结束 commentMetaRow
  commentAnchorText: { // 改动原因：行号锚点标牌文字样式；业务背景：明确旧行/新行与行号；影响范围：ReviewCommentThread
    fontSize: 11, // 小字号
    fontWeight: "600", // 半粗
    fontVariant: ["tabular-nums"], // 等宽数字
  }, // 结束 commentAnchorText
  commentStatusBadge: { // 改动原因：draft/sent 状态徽标样式；业务背景：一眼识别待发草稿与已派修记录；影响范围：ReviewCommentThread
    borderWidth: 1, // 主题边框
    borderRadius: 4, // 胶囊圆角
    paddingHorizontal: 5, // 水平内边距
    paddingVertical: 1, // 垂直内边距
  }, // 结束 commentStatusBadge
  commentStatusBadgeText: { // 改动原因：状态徽标文字样式；业务背景：清晰易读；影响范围：ReviewCommentThread
    fontSize: 10, // 紧凑字号
    fontWeight: "600", // 半粗
  }, // 结束 commentStatusBadgeText
  commentAgentHint: { // 改动原因：已发目标会话短 ID 提示文字样式；业务背景：追溯投递记录；影响范围：ReviewCommentThread
    fontSize: 11, // 紧凑字号
    fontFamily: MONOSPACE_FONT_FAMILY, // 等宽字体
  }, // 结束 commentAgentHint
  commentCardActions: { // 改动原因：卡片操作按钮组样式；业务背景：编辑/保存/取消/删除/重开横排；影响范围：ReviewCommentThread
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    flexWrap: "wrap", // 窄屏折行
    gap: 6, // 按钮间距
  }, // 结束 commentCardActions
  commentActionBtn: { // 改动原因：批注卡片操作按钮基础样式；业务背景：宽屏紧凑操作；影响范围：ReviewCommentThread
    flexDirection: "row", // 图标与文字横排
    alignItems: "center", // 垂直居中
    justifyContent: "center", // 水平居中
    gap: 4, // 间距
    borderWidth: 1, // 主题边框
    borderRadius: 5, // 圆角
    paddingHorizontal: 8, // 水平内边距
    paddingVertical: 3, // 垂直内边距
    minHeight: 26, // 宽屏紧凑高度
  }, // 结束 commentActionBtn
  commentActionBtnCompact: { // 改动原因：窄屏批注卡片操作按钮满足 >=44px 触控热区；业务背景：NFR-MRP2001-03；影响范围：ReviewCommentThread
    minHeight: NARROW_TOUCH_TARGET_SIZE, // 最小高度 44px
    minWidth: NARROW_TOUCH_TARGET_SIZE, // 最小宽度 44px
    paddingHorizontal: 10, // 窄屏内边距
  }, // 结束 commentActionBtnCompact
  commentActionText: { // 改动原因：操作按钮文字样式；业务背景：清晰可读；影响范围：ReviewCommentThread
    fontSize: 11, // 小字号
    fontWeight: "600", // 半粗
  }, // 结束 commentActionText
  commentBodyText: { // 改动原因：批注正文展示样式；业务背景：保留清晰行高阅读体验；影响范围：ReviewCommentThread
    fontSize: 12, // 正文字号
    lineHeight: 18, // 舒适行高
  }, // 结束 commentBodyText
  commentEditorBox: { // 改动原因：纯 RN 内联编辑框容器样式；业务背景：容纳 TextInput、底栏与错误提示；影响范围：ReviewCommentThread
    gap: 6, // 纵向间距
  }, // 结束 commentEditorBox
  commentTextInput: { // 改动原因：纯 RN 多行批注输入框样式；业务背景：零 HTML textarea，全走 theme.colors.*；影响范围：ReviewCommentThread
    borderWidth: 1, // 主题边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 9, // 水平内边距
    paddingVertical: 7, // 垂直内边距
    minHeight: 68, // 多行默认舒适高度
    fontSize: 12, // 正文字号
    lineHeight: 17, // 行高
    textAlignVertical: "top", // Android 多行顶对齐
  }, // 结束 commentTextInput
  commentEditorFooter: { // 改动原因：编辑器底栏样式（左字数计数、右取消/保存按钮）；业务背景：实时反馈 4000 字上限；影响范围：ReviewCommentThread
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 两端对齐
    flexWrap: "wrap", // 窄屏折行
    gap: 6, // 间距
  }, // 结束 commentEditorFooter
  commentCounterText: { // 改动原因：批注字数计数样式；业务背景：4000 字上限实时反馈；影响范围：ReviewCommentThread
    fontSize: 11, // 小字号
    fontVariant: ["tabular-nums"], // 等宽数字防跳动
  }, // 结束 commentCounterText
  commentErrorText: { // 改动原因：校验错误提示文字样式；业务背景：>4000 字或超 200 条上限时明确报错并告知已保留原文；影响范围：ReviewCommentThread
    fontSize: 11, // 小字号
    lineHeight: 16, // 行高
  }, // 结束 commentErrorText
});
