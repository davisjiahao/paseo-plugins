import { StyleSheet } from "react-native"; // 引入 React Native 样式表构造器（严格兼容无 DOM lib 环境）

// 改动原因：沉淀 Control Center 壳层公共 RN 样式表；业务背景：统一 Desktop/Web/Mobile 间距、卡片、徽章、弹窗与错误提示视觉规范（03 §2.4/§8.2）；影响范围：client/shell/

export const shellStyles = StyleSheet.create({ // 共享壳层样式集合
  root: { // 页面根容器
    flex: 1,
  },
  scrollContent: { // 滚动容器内边距与区块间距
    padding: 16,
    gap: 16,
  },
  headerCard: { // 顶部单栏概览头部卡片
    borderRadius: 12,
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
    gap: 8,
    flexShrink: 1,
  },
  titleText: { // 主标题文字
    fontSize: 18,
    fontWeight: "700",
  },
  subtitleText: { // 副标题及说明文字
    fontSize: 12,
    lineHeight: 17,
  },
  primaryCtaButton: { // 顶部「导入配置」主 CTA 按钮
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 9,
    borderWidth: 1,
  },
  primaryCtaButtonCompact: { // 窄窗全宽主 CTA 按钮
    width: "100%",
    paddingVertical: 10,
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
  diagnosticsToggle: { // 底部折叠「安全与运行诊断」栏
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  diagnosticsPanel: { // 展开后的运行与安全诊断详情面板
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  metaRow: { // 元数据徽章横向排列行
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  badge: { // 通用圆角状态徽章
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
  },
  badgeText: { // 状态徽章字体
    fontSize: 11,
    fontWeight: "600",
  },
  banner: { // 端口冲突或结果提示横幅
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  bannerRow: { // 横幅标题与右侧按钮行
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  tabBar: { // 4-Tab 顶部分段栏
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  tabButton: { // 单个 Tab 按钮样式
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  tabLabel: { // Tab 文案样式
    fontSize: 13,
    fontWeight: "600",
  },
  sectionCard: { // 受管目标矩阵与内容区块卡片
    borderRadius: 12,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  sectionTitle: { // 区块小标题
    fontSize: 14,
    fontWeight: "700",
  },
  targetRow: { // 单个受管目标列表行
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  targetRowHeader: { // 目标行首部：名称、状态徽章与操作区
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  actionRow: { // 操作按钮横向容器
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  button: { // 通用操作按钮
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
  },
  buttonText: { // 按钮文案
    fontSize: 12,
    fontWeight: "600",
  },
  diffBox: { // 预览脱敏 Diff 等宽展示块
    borderRadius: 8,
    borderWidth: 1,
    padding: 10,
    gap: 6,
  },
  diffPath: { // 预览文件路径标题
    fontSize: 12,
    fontWeight: "600",
  },
  diffCode: { // 预览 Diff 文本
    fontSize: 11,
    fontFamily: "monospace",
  },
  errorBox: { // 表单与事务错误摘要框
    borderRadius: 8,
    borderWidth: 1,
    padding: 10,
    gap: 4,
  },
  errorText: { // 错误提示文本
    fontSize: 12,
    fontWeight: "500",
  },
});
