import { useMemo, useState } from "react"; // 引入 React 状态与过滤缓存 Hook
import { Pressable, StyleSheet, Text, View } from "react-native"; // 沿用 RN 原语保证跨端一致渲染
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题类型
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui"; // 引入 Paseo UI 图标、滚动与输入框组件
import {
  filterBranchOptions, // 复用纯函数过滤本地/远端全量分支并标记占用态
  pickDefaultCheckoutBranch, // 原样 re-export 供 T3 CreateWorkspaceScreen 统一导入
  type BranchOptionItem, // 引入标准化分支选项类型
  type BranchPickerMode, // 引入选择器工作模式类型
} from "./branch-picker-model"; // 从零 RN 依赖纯模型导入核心逻辑

export {
  filterBranchOptions, // 导出分支搜索过滤纯函数便于单测与 T3 复用
  pickDefaultCheckoutBranch, // 导出默认检出分支预选纯函数便于 T3 复用
  type BranchOptionItem, // 导出分支选项类型
  type BranchPickerMode, // 导出工作模式类型
}; // 结束纯辅助函数 re-export

/**
 * 未显式传入 `theme` 时的默认安全深色色板，保证最小 Props 即可正常渲染。
 */
const FALLBACK_THEME_COLORS: PluginTheme["colors"] = { // 定义兜底主题色板
  surface0: "#111318", // 输入框背景色
  surface1: "#181B22", // 选项容器背景色
  surface2: "#222631", // 选中态高亮背景色
  border: "#2E3442", // 边框色
  foreground: "#F3F4F6", // 主文字颜色
  foregroundMuted: "#9CA3AF", // 次级说明文字颜色
  accent: "#3B82F6", // 强调高亮色
  accentForeground: "#FFFFFF", // 强调前景色
  statusSuccess: "#22C55E", // 成功绿色
  statusWarning: "#F59E0B", // 警告橙黄色
  statusDanger: "#EF4444", // 危险红色
}; // 结束兜底色板

/**
 * 公共可搜索分支选择器 Props（用于基准分支选择与单仓检出已有分支，突破旧版 4 个 chip 限制）。
 */
export interface BranchPickerProps { // 导出 BranchPicker 公开 Props 契约
  readonly label?: string; // 可选字段标题
  readonly mode: BranchPickerMode; // 工作模式：base（基准分支）或 checkout（检出已有分支，禁选已占用分支）
  readonly value: string; // 当前选中的分支名
  readonly defaultBranch?: string | null; // 仓库默认分支名（用于标注「默认」徽标与置顶）
  readonly localBranches: readonly string[]; // 全部本地分支列表
  readonly remoteBranches: readonly string[]; // 全部远端分支列表
  readonly occupiedByWorktrees?: Readonly<Record<string, string>>; // 分支占用映射（branch -> worktreePath）
  readonly disabled?: boolean; // 整体禁用态
  readonly loading?: boolean; // 分支加载中状态
  readonly placeholder?: string; // 搜索框自定义占位文案
  readonly theme?: PluginTheme; // 可选传入宿主主题（不传时回退安全深色板）
  readonly onChange: (branch: string) => void; // 分支选中回调
} // 结束 BranchPickerProps 定义

/**
 * MRW-001 公共可搜索分支选择器组件（AC-MRW001-05 / TC-MRW001-17）：
 * 支持实时关键词搜索全部本地与远端分支，标注远端/默认徽标；在 `mode === "checkout"` 下将被 worktree 占用的分支标灰禁用并展示占用路径。
 */
export function BranchPicker({ // 导出公共分支选择器组件
  label, // 字段标题
  mode, // 工作模式
  value, // 当前值
  defaultBranch, // 默认分支
  localBranches, // 本地分支全集
  remoteBranches, // 远端分支全集
  occupiedByWorktrees, // 占用映射
  disabled = false, // 整体禁用开关
  loading = false, // 加载中开关
  placeholder = "搜索本地或远端分支...", // 搜索框默认占位文案
  theme, // 主题色板
  onChange, // 选中回调
}: BranchPickerProps) { // 组件主体开始
  const colors = theme?.colors ?? FALLBACK_THEME_COLORS; // 优先使用宿主主题色板
  const [query, setQuery] = useState(""); // 实时搜索关键词受控状态

  const filteredOptions = useMemo( // 计算过滤与占用态标记后的全部分支列表
    () =>
      filterBranchOptions({ // 调用零依赖纯过滤函数
        mode, // 当前工作模式
        query, // 搜索关键词
        defaultBranch, // 默认分支
        localBranches, // 本地分支全集
        remoteBranches, // 远端分支全集
        occupiedByWorktrees, // 占用映射
      }),
    [defaultBranch, localBranches, mode, occupiedByWorktrees, query, remoteBranches], // 依赖输入数据变化
  ); // 结束过滤结果缓存

  const totalCount = localBranches.length + remoteBranches.length; // 统计原始总分支数用于空态文案区分

  return ( // 渲染可搜索分支选择器
    <View style={styles.container}>
      {label ? ( // 存在字段标题时展示标题与当前选中摘要
        <View style={styles.headerRow}>
          <Text style={[styles.label, { color: colors.foreground }]}>{label}</Text>
          {value.trim() ? ( // 展示当前已选分支摘要便于快速确认
            <View
              style={[
                styles.selectedPill, // 选中胶囊样式
                { borderColor: colors.accent, backgroundColor: colors.surface2 }, // 强调底色
              ]}
            >
              <Icon name="GitBranch" size={12} color={colors.accent} />
              <Text style={[styles.selectedPillText, { color: colors.accent }]} numberOfLines={1}>
                {value.trim()}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* 关键词实时搜索输入框 */}
      <View
        style={[
          styles.searchBox, // 搜索框外层容器
          {
            borderColor: colors.border, // 边框色
            backgroundColor: colors.surface0, // 输入底色
            opacity: disabled ? 0.6 : 1, // 禁用态降透明
          },
        ]}
      >
        <Icon name="Search" size={14} color={colors.foregroundMuted} />
        <TextInput
          value={query} // 受控搜索词
          onChangeText={setQuery} // 实时更新过滤词
          editable={!disabled} // 遵循整体禁用态
          placeholder={placeholder} // 搜索占位提示
          placeholderTextColor={colors.foregroundMuted} // 占位色
          autoCapitalize="none" // 分支名区分大小写，禁止自动大写
          autoCorrect={false} // 禁止拼写纠错
          accessibilityLabel={label ? `搜索${label}` : "搜索分支"} // 清晰无障碍标签供 E2E 定位
          style={[styles.searchInput, { color: colors.foreground }]} // 输入文字色
        />
        {query && !disabled ? ( // 有输入内容时显示一键清空图标按钮
          <Pressable
            onPress={() => setQuery("")} // 清空关键词
            hitSlop={6} // 扩大点击热区
            accessibilityRole="button" // 按钮角色
            accessibilityLabel="清空分支搜索" // 无障碍名称
          >
            <Icon name="X" size={13} color={colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>

      {/* 分支候选列表（不截断 4 项，带独立滚动高度） */}
      <View
        style={[
          styles.listBox, // 列表外框
          { borderColor: colors.border, backgroundColor: colors.surface1 }, // 主题表面色
        ]}
      >
        {loading ? ( // 加载中状态
          <Text style={[styles.emptyHint, { color: colors.foregroundMuted }]}>正在加载分支列表...</Text>
        ) : filteredOptions.length === 0 ? ( // 空匹配或无分支状态
          <Text style={[styles.emptyHint, { color: colors.foregroundMuted }]}>
            {totalCount === 0 ? "当前仓库暂无可选分支。" : `未找到包含「${query.trim()}」的分支。`}
          </Text>
        ) : (
          <ScrollView style={styles.listScroll} contentContainerStyle={styles.listContent} nestedScrollEnabled>
            {filteredOptions.map((item) => { // 逐项渲染过滤后的全部本地/远端分支
              const isSelected = value.trim() === item.name; // 判断当前项是否已选中
              const rowDisabled = disabled || item.disabled; // 整体禁用或 checkout 占用禁用均阻止点击
              return ( // 单条分支选项行
                <Pressable
                  key={`${item.source}:${item.name}`} // 来源+名称稳定唯一键
                  disabled={rowDisabled} // 占用分支在 checkout 模式严格禁点
                  onPress={() => { // 点击选中合法分支
                    if (!rowDisabled) onChange(item.name); // 触发外部选中回调
                  }}
                  accessibilityRole="button" // 无障碍按钮角色
                  accessibilityState={{ disabled: rowDisabled, selected: isSelected }} // 透传禁用与选中态供 RN 端校验
                  aria-selected={isSelected} // RNW 0.19+ 显式输出 DOM aria-selected 标识当前选中分支
                  aria-disabled={rowDisabled} // RNW 0.19+ 显式输出 DOM aria-disabled 标识禁用或被占用分支
                  accessibilityLabel={
                    item.occupiedPath
                      ? `${item.name} 已被占用 ${item.occupiedPath}` // 含占用路径的无障碍描述
                      : item.source === "remote"
                        ? `${item.name} 远端分支` // 含远端标识的无障碍描述
                        : item.name // 本地分支名称
                  }
                  style={[
                    styles.optionRow, // 选项行样式
                    {
                      borderColor: isSelected ? colors.accent : colors.border, // 选中态强调边框
                      backgroundColor: isSelected ? colors.surface2 : colors.surface0, // 选中态高亮背景
                      opacity: rowDisabled ? 0.55 : 1, // 占用禁用行标灰弱化
                    },
                  ]}
                >
                  <Icon
                    name={
                      rowDisabled && item.occupiedPath
                        ? "AlertCircle" // checkout 模式占用禁选时展示警示图标（白名单已核验）
                        : isSelected
                          ? "CheckCircle2" // 选中圆勾图标（白名单已核验）
                          : "Circle" // 未选中圆环图标（白名单已核验）
                    }
                    size={14} // 图标尺寸
                    color={
                      rowDisabled && item.occupiedPath
                        ? colors.statusWarning // 占用警告色
                        : isSelected
                          ? colors.accent // 选中强调色
                          : colors.foregroundMuted // 未选中中性色
                    }
                  />
                  <View style={styles.optionBody}>
                    <View style={styles.optionTopRow}>
                      <Text
                        style={[
                          styles.branchName, // 分支名文本样式
                          {
                            color: rowDisabled ? colors.foregroundMuted : colors.foreground, // 禁选态灰显
                          },
                        ]}
                        numberOfLines={1} // 超长分支名省略
                      >
                        {item.name}
                      </Text>
                      <View style={styles.badgeRow}>
                        {item.isDefault ? ( // 默认分支徽标
                          <View
                            style={[
                              styles.badge, // 小徽标样式
                              { borderColor: colors.accent, backgroundColor: colors.surface1 }, // 强调边框
                            ]}
                          >
                            <Text style={[styles.badgeText, { color: colors.accent }]}>默认</Text>
                          </View>
                        ) : null}
                        {item.source === "remote" ? ( // 远端分支显式标出「远端」标签
                          <View
                            style={[
                              styles.badge, // 小徽标样式
                              { borderColor: colors.border, backgroundColor: colors.surface2 }, // 远端中性区分色
                            ]}
                          >
                            <Text style={[styles.badgeText, { color: colors.foregroundMuted }]}>远端</Text>
                          </View>
                        ) : null}
                        {item.occupiedPath ? ( // 被现有 worktree 占用时展示「已占用」徽标
                          <View
                            style={[
                              styles.badge, // 小徽标样式
                              {
                                borderColor: mode === "checkout" ? colors.statusDanger : colors.statusWarning, // checkout 模式红色阻断提示
                                backgroundColor: colors.surface1, // 底色
                              },
                            ]}
                          >
                            <Text
                              style={[
                                styles.badgeText, // 徽标文案
                                { color: mode === "checkout" ? colors.statusDanger : colors.statusWarning }, // 对应警告/错误色
                              ]}
                            >
                              {mode === "checkout" ? "已占用（不可选）" : "已占用"}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                    </View>
                    {item.occupiedPath ? ( // 展示具体占用的 worktree 目录路径，帮助开发者快速定位冲突来源
                      <Text style={[styles.occupiedPathText, { color: colors.foregroundMuted }]} numberOfLines={1}>
                        占用路径：{item.occupiedPath}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
              ); // 结束选项行渲染
            })}
          </ScrollView>
        )}
      </View>
    </View>
  ); // 结束 JSX 返回
} // 结束 BranchPicker 组件

const styles = StyleSheet.create({ // 定义 BranchPicker 样式表
  container: { // 组件主容器
    gap: 6, // 标题、搜索栏与列表间距
  },
  headerRow: { // 标题与当前选中胶囊横排
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 左右分散对齐
    gap: 8, // 间距
  },
  label: { // 字段标题文字
    fontSize: 12, // 字号
    fontWeight: "600", // 半粗体
  },
  selectedPill: { // 当前已选分支胶囊
    flexDirection: "row", // 图标+分支名横排
    alignItems: "center", // 垂直居中
    gap: 4, // 间距
    borderWidth: 1, // 边框
    borderRadius: 999, // 胶囊圆角
    paddingHorizontal: 8, // 左右内边距
    paddingVertical: 2, // 上下内边距
    maxWidth: 220, // 避免长分支名挤掉标题
  },
  selectedPillText: { // 选中胶囊文字
    fontSize: 11, // 小字号
    fontWeight: "600", // 半粗体
  },
  searchBox: { // 搜索输入框外框
    flexDirection: "row", // 搜索图标+输入框+清空按钮横排
    alignItems: "center", // 垂直居中
    gap: 6, // 内部间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 9, // 左右内边距
    paddingVertical: 6, // 上下内边距
  },
  searchInput: { // 原生文本输入框
    flex: 1, // 撑满剩余宽度
    minWidth: 0, // 窄屏可收缩
    fontSize: 13, // 字号
    padding: 0, // 清除默认内边距
  },
  listBox: { // 选项列表外框
    borderWidth: 1, // 边框
    borderRadius: 8, // 圆角
    padding: 6, // 内边距
  },
  listScroll: { // 滚动容器最大高度
    maxHeight: 200, // 保证可滚动浏览全量分支且不撑爆弹窗
  },
  listContent: { // 列表内容间距
    gap: 5, // 选项行间距
  },
  optionRow: { // 单条分支选项行
    flexDirection: "row", // 左侧图标+右侧分支信息横排
    alignItems: "center", // 垂直居中
    gap: 8, // 间距
    borderWidth: 1, // 边框
    borderRadius: 6, // 圆角
    paddingHorizontal: 9, // 左右内边距
    paddingVertical: 7, // 上下内边距
  },
  optionBody: { // 分支名与占用路径纵向容器
    flex: 1, // 撑满剩余宽度
    minWidth: 0, // 允许子文本省略截断
    gap: 2, // 两行间距
  },
  optionTopRow: { // 分支名与右侧徽标行
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 名称靠左、徽标靠右
    gap: 6, // 间距
  },
  branchName: { // 分支名称文本
    flex: 1, // 占据剩余宽度
    minWidth: 0, // 允许省略
    fontSize: 13, // 字号
    fontWeight: "500", // 中等字重
  },
  badgeRow: { // 徽标横排组
    flexDirection: "row", // 横排
    alignItems: "center", // 垂直居中
    gap: 4, // 徽标间距
  },
  badge: { // 单个状态徽标
    borderWidth: 1, // 边框
    borderRadius: 4, // 圆角
    paddingHorizontal: 5, // 左右内边距
    paddingVertical: 1, // 上下内边距
  },
  badgeText: { // 徽标文字
    fontSize: 10, // 紧凑小字号
    fontWeight: "600", // 半粗体
  },
  occupiedPathText: { // 占用 worktree 路径小字说明
    fontSize: 11, // 小字号
  },
  emptyHint: { // 空列表或加载中提示
    fontSize: 12, // 字号
    paddingVertical: 10, // 留白
    textAlign: "center", // 居中
  },
}); // 结束样式表定义
