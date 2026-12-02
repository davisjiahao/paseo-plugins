import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入 React Native 基础布局与文本组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题类型
import { Icon, Modal } from "@getpaseo/plugin/client/ui"; // 引入宿主统一 Modal 与 Lucide 图标
import { shellStyles } from "./styles"; // 引入公共壳层样式
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "./tokens"; // 引入共享设计 Token

// 改动原因：新建全站可复用破坏性操作二次确认弹窗 ConfirmModal；业务背景：统一承载删除账号（含受影响路由组列表）、删除路由组、删除 MCP 上游与清空 Hooks 确认交互，取消严格零副作用（03 §6.1）；影响范围：client/shell/、client/tabs/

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
  readonly errorMessage?: string | null; // 失败时内联展示错误信息
  readonly testIDPrefix?: string; // 测试标识前缀，默认 pcc-confirm
  readonly onConfirm: () => void | Promise<void>; // 点击确认回调
  readonly onCancel: () => void; // 取消或 Escape/遮罩关闭回调（零副作用）
}

const confirmStyles = StyleSheet.create({ // 确认弹窗局部结构样式（全部引用共享 Token）
  body: {
    gap: PCC_SPACING.md,
  },
  affectedBox: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: 6,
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
  errorMessage = null,
  testIDPrefix = "pcc-confirm",
  onConfirm,
  onCancel,
}: ConfirmModalProps) {
  const accentColor = destructive ? theme.colors.statusDanger : theme.colors.accent; // 按危险级别选取宿主语义色
  const hasAffected = Boolean(affectedItems && affectedItems.length > 0); // 判断是否存在受影响项列表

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
      <Modal.Content>
        <View testID={`${testIDPrefix}-modal`} style={confirmStyles.body}>
          <Text style={[shellStyles.subtitleText, { color: theme.colors.foreground }]}>{description}</Text>

          {hasAffected && affectedItems && (
            <View
              testID={`${testIDPrefix}-affected-list`}
              style={[
                confirmStyles.affectedBox,
                { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 },
              ]}
            >
              <Text style={[confirmStyles.affectedTitle, { color: theme.colors.statusWarning }]}>
                {affectedLabel}
              </Text>
              <View style={confirmStyles.affectedList}>
                {affectedItems.map((item) => (
                  <View key={item} style={confirmStyles.affectedItemRow}>
                    <Icon name="ChevronRight" size={12} color={theme.colors.foregroundMuted} />
                    <Text style={[confirmStyles.affectedItemText, { color: theme.colors.foreground }]}>
                      {item}
                    </Text>
                  </View>
                ))}
              </View>
            </View>
          )}

          {errorMessage && (
            <View
              testID={`${testIDPrefix}-error`}
              accessibilityRole="alert"
              style={[
                shellStyles.errorBox,
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
              ]}
            >
              <Text style={[shellStyles.errorText, { color: theme.colors.statusDanger }]}>{errorMessage}</Text>
            </View>
          )}

          <View style={shellStyles.modalFooter}>
            <Pressable
              testID={`${testIDPrefix}-cancel`}
              accessibilityRole="button"
              disabled={loading}
              onPress={onCancel}
              style={[
                shellStyles.button,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  opacity: loading ? 0.5 : 1,
                },
              ]}
            >
              <Text style={[shellStyles.buttonText, { color: theme.colors.foreground }]}>{cancelLabel}</Text>
            </Pressable>

            <Pressable
              testID={`${testIDPrefix}-ok`}
              accessibilityRole="button"
              disabled={loading}
              onPress={() => {
                void onConfirm(); // 触发已确认的破坏性操作
              }}
              style={[
                shellStyles.button,
                {
                  borderColor: accentColor,
                  backgroundColor: destructive ? theme.colors.surface2 : theme.colors.accent,
                  opacity: loading ? 0.6 : 1,
                },
              ]}
            >
              <Icon
                name={destructive ? "Trash2" : "Check"}
                size={14}
                color={destructive ? accentColor : theme.colors.accentForeground}
              />
              <Text
                style={[
                  shellStyles.buttonText,
                  { color: destructive ? accentColor : theme.colors.accentForeground },
                ]}
              >
                {loading ? "处理中..." : confirmLabel}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
