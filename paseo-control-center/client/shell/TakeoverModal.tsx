import { Pressable, Text, View } from "react-native"; // 引入 React Native 基础交互组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题类型
import { Icon, Modal } from "@getpaseo/plugin/client/ui"; // 引入宿主 Modal 与 Lucide Icon
import type { PreviewTakeoverResult, TakeoverDimension, TargetInspection } from "../../shared/types"; // 引入预览与维度共享类型
import { shellStyles } from "./styles"; // 引入公共壳层样式

// 改动原因：实现显式接管预览与二次确认弹窗 TakeoverModal；业务背景：展示经 Redactor 脱敏的逐文件 Diff、支持双维度切换与显式确认/取消并携带稳定 data-testid（03 §8.2 / TC-002 / TC-025）；影响范围：client/shell/

export interface TakeoverModalProps { // 接管预览弹窗组件属性
  readonly open: boolean; // 弹窗显隐状态
  readonly theme: PluginTheme; // 宿主主题色板
  readonly target: TargetInspection | null; // 当前待接管目标
  readonly selectedDimensions: readonly TakeoverDimension[]; // 当前勾选接管维度
  readonly preview: PreviewTakeoverResult | null; // 服务端返回的脱敏预览结果
  readonly loading: boolean; // 正在拉取预览或提交接管标记
  readonly errorMessage: string | null; // 接管拒绝或失败错误摘要
  readonly onToggleDimension: (dimension: TakeoverDimension) => void; // 切换接管维度并重新拉取预览
  readonly onConfirm: () => void; // 显式点击确认触发 pcc.cli.takeover
  readonly onClose: () => void; // 取消并关闭弹窗（零写入）
}

export function TakeoverModal({
  open,
  theme,
  target,
  selectedDimensions,
  preview,
  loading,
  errorMessage,
  onToggleDimension,
  onConfirm,
  onClose,
}: TakeoverModalProps) {
  const canConfirm = Boolean(!loading && preview && preview.allowed && selectedDimensions.length > 0); // 仅当预览允许且非提交中可确认

  return (
    <Modal // 复用 Paseo 宿主 Modal 容器保证桌面/移动端键盘与安全区体验一致
      title={target ? `预览接管：${target.displayName}` : "预览接管"}
      icon={<Icon name="ShieldAlert" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose(); // 关闭弹窗即取消接管
      }}
    >
      <Modal.Content>
        <View testID="pcc-takeover-preview-modal" style={{ gap: 12 }}>
          {target && (
            <View style={{ gap: 6 }}>
              <Text style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted }]}>
                目标标识：{target.targetId} · 当前状态：{target.status}（确认前将自动创建不可变 Takeover Snapshot）
              </Text>
              <View style={shellStyles.actionRow}>
                {target.applicableDimensions.map((dim) => {
                  const selected = selectedDimensions.includes(dim); // 判断该维度是否被勾选
                  return (
                    <Pressable
                      key={dim}
                      testID={`pcc-takeover-dim-${dim}`}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: selected }}
                      disabled={loading}
                      onPress={() => onToggleDimension(dim)}
                      style={[
                        shellStyles.button,
                        {
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                        },
                      ]}
                    >
                      <Icon
                        name={selected ? "CheckSquare" : "Square"}
                        size={14}
                        color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <Text style={[shellStyles.buttonText, { color: theme.colors.foreground }]}>
                        {dim === "providers" ? "Providers 路由" : "MCP 端点"}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          )}

          {loading && (
            <Text style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted }]}>
              正在计算脱敏差异或执行接管事务...
            </Text>
          )}

          {preview && !preview.allowed && (
            <View
              testID="pcc-takeover-preview-rejected"
              style={[
                shellStyles.errorBox,
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
              ]}
            >
              <Text style={[shellStyles.errorText, { color: theme.colors.statusDanger }]}>
                拒绝接管 [{preview.code}]：{preview.message}
              </Text>
            </View>
          )}

          {preview && preview.allowed && (
            <View style={{ gap: 8 }}>
              {preview.files.map((file) => (
                <View
                  key={file.path}
                  style={[
                    shellStyles.diffBox,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <Text style={[shellStyles.diffPath, { color: theme.colors.foreground }]}>
                    {file.path} {file.willCreate ? "（新建）" : "（变更）"}
                  </Text>
                  <Text style={[shellStyles.diffCode, { color: theme.colors.foregroundMuted }]}>
                    {file.redactedDiff}
                  </Text>
                </View>
              ))}
            </View>
          )}

          {errorMessage && (
            <View
              testID="pcc-takeover-error"
              style={[
                shellStyles.errorBox,
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
              ]}
            >
              <Text style={[shellStyles.errorText, { color: theme.colors.statusDanger }]}>{errorMessage}</Text>
            </View>
          )}

          <View style={shellStyles.actionRow}>
            <Pressable
              testID="pcc-cancel-btn"
              accessibilityRole="button"
              onPress={onClose}
              style={[
                shellStyles.button,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Text style={[shellStyles.buttonText, { color: theme.colors.foreground }]}>取消</Text>
            </Pressable>
            <Pressable
              testID="pcc-confirm-btn"
              accessibilityRole="button"
              disabled={!canConfirm}
              onPress={onConfirm}
              style={[
                shellStyles.button,
                {
                  borderColor: canConfirm ? theme.colors.accent : theme.colors.border,
                  backgroundColor: canConfirm ? theme.colors.accent : theme.colors.surface2,
                  opacity: canConfirm ? 1 : 0.5,
                },
              ]}
            >
              <Icon
                name="CheckCircle2"
                size={14}
                color={canConfirm ? theme.colors.accentForeground : theme.colors.foregroundMuted}
              />
              <Text
                style={[
                  shellStyles.buttonText,
                  { color: canConfirm ? theme.colors.accentForeground : theme.colors.foregroundMuted },
                ]}
              >
                确认接管并创建快照
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
