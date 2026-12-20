import { useMemo, type ReactNode } from "react"; // 引入记忆化钩子派生亮/暗柔和主题及可选自定义内容槽位类型
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入 React Native 基础布局与文本组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题类型
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui"; // 引入宿主统一 Modal、ScrollView 与 Lucide 图标
import { StatusPill } from "./primitives"; // 引入 T01 无重描边状态胶囊
import { shellStyles } from "./styles"; // 引入公共壳层样式
import { derivePccTheme } from "./theme-derive"; // 引入亮/暗派生色引擎
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "./tokens"; // 引入共享设计 Token

// 改动原因：T04 升级 ConfirmModal：改为 Modal.Content scrollable={false} + Flex 单滚动区 + 固定底栏，接入 derivePccTheme / StatusPill 去套娃边框并强化危险操作与次要取消按钮的层级区分；影响范围：client/shell/、client/tabs/

export interface ConfirmModalProps { // 通用二次确认弹窗属性
  readonly open: boolean; // 弹窗显隐状态
  readonly theme: PluginTheme; // 宿主主题色板
  readonly title: string; // 弹窗标题
  readonly description: string; // 操作影响说明文案
  readonly affectedItems?: readonly string[]; // 受影响关联项列表（如受影响的路由组名称）
  readonly affectedLabel?: string; // 受影响列表引导标题
  readonly confirmLabel?: string; // 确认按钮文案
  readonly cancelLabel?: string; // 取消按钮文案
  readonly destructive?: boolean; // 是否使用危险红色语义强调确认按钮
  readonly loading?: boolean; // 提交中加载态（禁用双方按钮防止重复点击）
  readonly confirmDisabled?: boolean; // 额外禁用确认按钮（如尚未选择目标快照）
  readonly errorMessage?: string | null; // 失败时内联展示错误信息
  readonly testIDPrefix?: string; // 测试标识前缀，默认 pcc-confirm
  readonly children?: ReactNode; // 可选内嵌交互区（如还原确认弹窗的历史快照选择器）
  readonly onConfirm: () => void | Promise<void>; // 点击确认回调
  readonly onCancel: () => void; // 取消或 Escape/遮罩关闭回调（零副作用）
}

const confirmStyles = StyleSheet.create({ // 确认弹窗三段式 Flex 单滚样式
  modalContent: {
    flex: 1,
    minHeight: 0,
  },
  flexRoot: {
    flex: 1,
    minHeight: 0,
    flexDirection: "column",
  },
  scrollArea: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    gap: PCC_SPACING.md,
    paddingBottom: PCC_SPACING.md,
  },
  descriptionText: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    lineHeight: 20,
  },
  affectedBox: {
    borderRadius: PCC_RADIUS.item,
    borderLeftWidth: 3,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  affectedHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
  },
  affectedTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  affectedList: {
    gap: PCC_SPACING.xs,
  },
  affectedItemRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  affectedItemText: {
    fontSize: PCC_FONT_SIZE.body,
  },
  errorBanner: {
    borderRadius: PCC_RADIUS.control,
    padding: 10,
  },
  footerBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.md,
    borderTopWidth: 1,
    flexShrink: 0,
  },
  secondaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    height: 32,
    paddingHorizontal: 12,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  confirmBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    height: 32,
    paddingHorizontal: 14,
    borderRadius: PCC_RADIUS.control,
  },
  btnLabel: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});

export function ConfirmModal({ // 全站复用二次确认弹窗组件
  open,
  theme,
  title,
  description,
  affectedItems,
  affectedLabel = "受影响关联项：",
  confirmLabel = "确认执行",
  cancelLabel = "取消",
  destructive = true,
  loading = false,
  confirmDisabled = false,
  errorMessage = null,
  testIDPrefix = "pcc-confirm",
  children,
  onConfirm,
  onCancel,
}: ConfirmModalProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]); // 派生亮/暗柔和色板
  const accentColor = destructive ? theme.colors.statusDanger : theme.colors.accent; // 按危险级别选取宿主语义色
  const hasAffected = Boolean(affectedItems && affectedItems.length > 0); // 判断是否存在受影响项列表
  const isConfirmDisabled = loading || confirmDisabled; // 综合加载态与额外前置禁用态

  return (
    <Modal
      title={title}
      icon={<Icon name={destructive ? "AlertTriangle" : "HelpCircle"} size={18} color={accentColor} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !loading) {
          onCancel(); // Escape 或点击遮罩关闭且未在提交中时触发零副作用取消
        }
      }}
    >
      <Modal.Content
        scrollable={false}
        style={[confirmStyles.modalContent, { backgroundColor: theme.colors.surface0 }]}
      >
        <View
          testID={`${testIDPrefix}-modal`}
          style={[confirmStyles.flexRoot, { backgroundColor: theme.colors.surface0 }]}
        >
          {/* 单层 Flex 滚动主体 */}
          <ScrollView
            style={confirmStyles.scrollArea}
            contentContainerStyle={confirmStyles.scrollContent}
          >
            <Text style={[confirmStyles.descriptionText, { color: theme.colors.foreground }]}>
              {description}
            </Text>

            {hasAffected && affectedItems && (
              <View
                testID={`${testIDPrefix}-affected-list`}
                style={[
                  confirmStyles.affectedBox,
                  {
                    borderLeftColor: theme.colors.statusWarning,
                    backgroundColor: derived.tintWarning,
                  },
                ]}
              >
                <View style={confirmStyles.affectedHeader}>
                  <Text style={[confirmStyles.affectedTitle, { color: theme.colors.statusWarning }]}>
                    {affectedLabel}
                  </Text>
                  <StatusPill
                    theme={theme}
                    label={`${affectedItems.length} 项`}
                    tone="warning"
                    showDot={false}
                  />
                </View>
                <View style={confirmStyles.affectedList}>
                  {affectedItems.map((item) => (
                    <View key={item} style={confirmStyles.affectedItemRow}>
                      <Icon name="ChevronRight" size={12} color={theme.colors.statusWarning} />
                      <Text style={[confirmStyles.affectedItemText, { color: theme.colors.foreground }]}>
                        {item}
                      </Text>
                    </View>
                  ))}
                </View>
              </View>
            )}

            {children}

            {errorMessage && (
              <View
                testID={`${testIDPrefix}-error`}
                accessibilityRole="alert"
                style={[confirmStyles.errorBanner, { backgroundColor: derived.tintDanger }]}
              >
                <Text style={[shellStyles.errorText, { color: theme.colors.statusDanger }]}>
                  {errorMessage}
                </Text>
              </View>
            )}
          </ScrollView>

          {/* 固定底部操作栏：描边次要取消 vs 实心危险/强调确认 */}
          <View style={[confirmStyles.footerBar, { borderTopColor: derived.borderSubtle }]}>
            <Pressable
              testID={`${testIDPrefix}-cancel`}
              accessibilityRole="button"
              disabled={loading}
              onPress={onCancel}
              style={({ pressed }) => [
                confirmStyles.secondaryBtn,
                {
                  borderColor: derived.borderStrong,
                  backgroundColor: derived.surfaceCard,
                  opacity: loading ? 0.5 : pressed ? 0.8 : 1,
                },
              ]}
            >
              <Text style={[confirmStyles.btnLabel, { color: theme.colors.foreground }]}>{cancelLabel}</Text>
            </Pressable>

            <Pressable
              testID={`${testIDPrefix}-ok`}
              accessibilityRole="button"
              accessibilityState={{ disabled: isConfirmDisabled }}
              disabled={isConfirmDisabled}
              onPress={() => {
                if (!isConfirmDisabled) {
                  void onConfirm(); // 触发已确认的破坏性操作
                }
              }}
              style={({ pressed }) => [
                confirmStyles.confirmBtn,
                {
                  backgroundColor: accentColor,
                  opacity: isConfirmDisabled ? 0.5 : pressed ? 0.84 : 1,
                },
              ]}
            >
              <Icon
                name={destructive ? "Trash2" : "Check"}
                size={14}
                color={theme.colors.accentForeground}
              />
              <Text style={[confirmStyles.btnLabel, { color: theme.colors.accentForeground }]}>
                {loading ? "处理中..." : confirmLabel}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
