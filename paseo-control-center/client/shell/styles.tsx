import { StyleSheet } from "react-native"; // 引入 React Native 样式表构造器（严格兼容无 DOM lib 环境）
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "./tokens"; // 引入共享设计 Token 收敛圆角、字号与间距

// 改动原因：基于 tokens.ts 重构 Control Center 壳层公共样式表；业务背景：消除多份样式圆角/字号混用，对齐方案 A 5-Tab 壳层与弹窗规范（03 §6.1-§6.2）；影响范围：client/shell/、client/tabs/takeover/

export const shellStyles = StyleSheet.create({ // 共享壳层样式集合
  root: { // 页面根容器
    flex: 1,
  },
  scrollContent: { // 滚动容器内边距与区块间距
    padding: PCC_SPACING.lg,
    gap: PCC_SPACING.lg,
  },
  headerCard: { // 顶部方案 A 精简概览卡片
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  headerRow: { // 顶部标题与操作按钮行
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 10,
  },
  titleGroup: { // 左侧图标、标题与精简状态胶囊组合
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    flexShrink: 1,
  },
  titleText: { // 主标题文字
    fontSize: PCC_FONT_SIZE.title,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  subtitleText: { // 副标题及说明文字
    fontSize: PCC_FONT_SIZE.body,
    lineHeight: 17,
  },
  captionText: { // 次要元数据辅助文本
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 15,
  },
  primaryCtaButton: { // 顶部「导入配置」主 CTA 按钮
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: PCC_SPACING.sm,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  primaryCtaButtonCompact: { // 窄窗全宽主 CTA 按钮
    width: "100%",
    paddingVertical: 10,
  },
  statusDot: { // 运行态指示圆点
    width: 7,
    height: 7,
    borderRadius: PCC_RADIUS.badge,
  },
  targetGrid: { // 方案 A 工具接管响应式多列容器
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
  },
  targetCardWide: { // 宽窗 3 列自适应工具卡片
    flexGrow: 1,
    flexBasis: "31%",
    minWidth: 220,
  },
  targetCardCompact: { // 窄窗 2 列或单列自适应工具卡片
    flexGrow: 1,
    flexBasis: "47%",
    minWidth: 150,
  },
  metaRow: { // 元数据徽章横向排列行
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  badge: { // 通用圆角状态徽章
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 3,
    borderRadius: PCC_RADIUS.badge,
    borderWidth: 1,
  },
  badgeText: { // 状态徽章字体
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  banner: { // 端口冲突或结果提示横幅
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  bannerRow: { // 横幅标题与右侧按钮行
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  tabBar: { // 5-Tab 顶部分段导航栏
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    padding: 6,
  },
  tabButton: { // 单个 Tab 按钮样式
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: PCC_SPACING.sm,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  tabLabel: { // Tab 文案样式
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  sectionCard: { // 受管目标矩阵与内容区块卡片
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  sectionTitle: { // 区块小标题
    fontSize: PCC_FONT_SIZE.section,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  targetRow: { // 单个受管目标卡片容器
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  targetRowHeader: { // 目标行首部：名称、状态徽章与操作区
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  actionRow: { // 操作按钮横向容器
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  modalFooter: { // 弹窗底部左右对齐操作栏
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  button: { // 通用操作按钮
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  buttonText: { // 按钮文案
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  diffBox: { // 预览脱敏 Diff 等宽展示块
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: 10,
    gap: 6,
  },
  diffPath: { // 预览文件路径标题
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  diffCode: { // 预览 Diff 文本
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
  },
  errorBox: { // 表单与事务错误摘要框
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: 10,
    gap: PCC_SPACING.xs,
  },
  errorText: { // 错误提示文本
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
});
