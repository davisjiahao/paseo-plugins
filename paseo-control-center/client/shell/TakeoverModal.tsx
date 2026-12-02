import { Pressable, Text, View } from "react-native"; // 引入 React Native 基础交互与布局组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题类型
import { Icon, Modal } from "@getpaseo/plugin/client/ui"; // 引入宿主 Modal 与 Lucide Icon
import type { PreviewTakeoverResult, TakeoverDimension, TargetInspection } from "../../shared/types"; // 引入预览与维度共享类型
import { DiffPreviewContent } from "./DiffPreviewContent"; // 引入共享结构化 Diff 预览组件
import { shellStyles } from "./styles"; // 引入公共壳层样式
import { getTargetStatusMeta, resolveThemeToneColor } from "./tokens"; // 引入共享中文状态映射与主题语义色解析

// 改动原因：升级 TakeoverModal 接入 DiffPreviewContent、warnings 提示、快照路径指引与 PREVIEW_STALE 原地重预览闭环；业务背景：对齐方案 A 预览样式（05b-preview-after）并防止旧预览回包误解锁确认按钮（03 §6.3, §7.1 / TC-011）；影响范围：client/shell/

export interface TakeoverModalProps { // 接管预览弹窗组件属性
  readonly open: boolean; // 弹窗显隐状态
  readonly theme: PluginTheme; // 宿主主题色板
  readonly target: TargetInspection | null; // 当前待接管目标
  readonly selectedDimensions: readonly TakeoverDimension[]; // 当前勾选接管维度
  readonly preview: PreviewTakeoverResult | null; // 服务端返回的脱敏预览结果
  readonly loading: boolean; // 正在拉取预览或提交接管标记
  readonly staleDetected?: boolean; // 是否命中 PREVIEW_STALE（锁定确认直到最新重新预览返回）
  readonly errorMessage: string | null; // 接管拒绝或失败错误摘要
  readonly onToggleDimension: (dimension: TakeoverDimension) => void; // 切换接管维度并重新拉取预览
  readonly onRetryPreview?: () => void; // PREVIEW_STALE 时弹窗内点击「重新预览」
  readonly onConfirm: () => void; // 显式点击确认触发 pcc.cli.takeover
  readonly onClose: () => void; // 取消并关闭弹窗（零写入）
}

export function TakeoverModal({ // 升级版接管预览与二次确认弹窗
  open,
  theme,
  target,
  selectedDimensions,
  preview,
  loading,
  staleDetected = false,
  errorMessage,
  onToggleDimension,
  onRetryPreview,
  onConfirm,
  onClose,
}: TakeoverModalProps) {
  const canConfirm = Boolean(!loading && !staleDetected && preview && preview.allowed && selectedDimensions.length > 0); // 仅当最新预览有效且未处于 stale 锁定态时允许确认
  const targetStatusMeta = target ? getTargetStatusMeta(target.status) : null; // 映射中文状态标签
  const targetStatusColor = targetStatusMeta ? resolveThemeToneColor(theme, targetStatusMeta.tone) : theme.colors.foregroundMuted; // 解析主题语义色

  return (
    <Modal // 复用 Paseo 宿主 Modal 容器保证桌面/移动端键盘与安全区体验一致
      title={target ? `接管预览 · ${target.displayName}` : "接管预览"}
      icon={<Icon name="ShieldAlert" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose(); // 关闭弹窗即取消接管（零写入）
      }}
    >
      <Modal.Content>
        <View testID="pcc-takeover-preview-modal" style={{ gap: 12 }}>
          {target && (
            <View style={{ gap: 8 }}>
              <View style={shellStyles.targetRowHeader}>
                <View style={shellStyles.titleGroup}>
                  <Text style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted }]}>
                    目标：{target.targetId}
                  </Text>
                  {targetStatusMeta && (
                    <View
                      style={[
                        shellStyles.badge,
                        { borderColor: targetStatusColor, backgroundColor: theme.colors.surface2 },
                      ]}
                    >
                      <Text style={[shellStyles.badgeText, { color: targetStatusColor }]}>
                        {targetStatusMeta.label}
                      </Text>
                    </View>
                  )}
                </View>
                <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                  确认前自动备份至 ~/.paseo/control-center/snapshots/
                </Text>
              </View>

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

          {/* 集成通用结构化 Diff 预览组件（含摘要头、三视图、文件折叠卡与旧服务端自动降级） */}
          {preview && preview.allowed && (
            <DiffPreviewContent
              theme={theme}
              files={preview.files}
              warnings={preview.warnings}
              testIDPrefix="pcc-takeover-diff"
            />
          )}

          {/* 错误提示区 + PREVIEW_STALE 弹窗内联「重新预览」引导 */}
          {errorMessage && (
            <View
              testID="pcc-takeover-error"
              style={[
                shellStyles.errorBox,
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
              ]}
            >
              <View style={shellStyles.bannerRow}>
                <Text style={[shellStyles.errorText, { color: theme.colors.statusDanger, flex: 1 }]}>
                  {errorMessage}
                </Text>
                {staleDetected && onRetryPreview && (
                  <Pressable
                    testID="pcc-repreview-btn"
                    accessibilityRole="button"
                    disabled={loading}
                    onPress={onRetryPreview}
                    style={[
                      shellStyles.button,
                      {
                        borderColor: theme.colors.accent,
                        backgroundColor: theme.colors.surface1,
                        opacity: loading ? 0.5 : 1,
                      },
                    ]}
                  >
                    <Icon name="RefreshCw" size={13} color={theme.colors.accent} />
                    <Text style={[shellStyles.buttonText, { color: theme.colors.accent }]}>
                      {loading ? "重预览中..." : "重新预览"}
                    </Text>
                  </Pressable>
                )}
              </View>
            </View>
          )}

          <View style={shellStyles.modalFooter}>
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
                {preview && preview.allowed
                  ? `确认应用 ${preview.files.length} 个文件变更`
                  : "确认接管并创建快照"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
