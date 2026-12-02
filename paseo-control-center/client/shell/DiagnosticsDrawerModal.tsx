import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native"; // 引入 React Native 基础布局与滚动组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题色板类型
import { Icon, Modal } from "@getpaseo/plugin/client/ui"; // 引入宿主统一 Modal 与 Lucide 图标
import type { RuntimeStatusView, SnapshotSummary, TargetInspection } from "../../shared/types"; // 引入运行态、快照与探测类型
import { shellStyles } from "./styles"; // 引入公共壳层样式
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING, getTargetStatusMeta, resolveThemeToneColor } from "./tokens"; // 引入共享设计 Token 与中文状态映射

// 改动原因：新建安全与运行诊断抽屉弹窗 DiagnosticsDrawerModal；业务背景：按方案 A 移除页面底部常驻折叠诊断栏，将端口状态、Token 轮换、Magpie 退场概览与历史快照还原收敛至顶栏按需抽屉（03 §6.2 / T03）；影响范围：client/shell/

export interface DiagnosticsDrawerModalProps { // 安全与诊断抽屉弹窗入参
  readonly open: boolean; // 弹窗显隐状态
  readonly theme: PluginTheme; // 宿主主题色板
  readonly runtimeStatus: RuntimeStatusView; // 当前运行态视图
  readonly targets: readonly TargetInspection[]; // 当前 6 受管目标探测摘要
  readonly snapshots: readonly SnapshotSummary[]; // 历史不可变快照列表
  readonly busyAction: "restart" | "rotate" | string | null; // 正在执行的诊断动作或快照 ID
  readonly onRestartRuntime: () => void | Promise<void>; // 重启本地网关动作
  readonly onRotateToken: () => void | Promise<void>; // 轮换本地网关 Token 动作
  readonly onRestoreSnapshot: (snapshot: SnapshotSummary) => void | Promise<void>; // 一键还原指定快照
  readonly onClose: () => void; // 关闭诊断抽屉
}

const drawerStyles = StyleSheet.create({ // 诊断抽屉局部样式
  container: {
    gap: PCC_SPACING.md,
  },
  card: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  cardTitle: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  snapshotList: {
    maxHeight: 220,
  },
  snapshotRow: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: 10,
    marginBottom: PCC_SPACING.sm,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  snapshotMeta: {
    flexShrink: 1,
    gap: 2,
  },
});

export function DiagnosticsDrawerModal({ // 安全与运行诊断抽屉弹窗组件
  open,
  theme,
  runtimeStatus,
  targets,
  snapshots,
  busyAction,
  onRestartRuntime,
  onRotateToken,
  onRestoreSnapshot,
  onClose,
}: DiagnosticsDrawerModalProps) {
  const magpieRemainingTargets = targets.filter((t) => t.magpieRefs.length > 0 || t.status === "Magpie-Managed"); // 统计仍含 Magpie 引用的目标数
  const takenOverCount = targets.filter((t) => t.status === "TakenOver").length; // 统计已完整接管目标数
  const isBusy = busyAction !== null; // 任意诊断操作执行中均禁用并发触发

  return (
    <Modal
      title="安全与运行诊断"
      icon={<Icon name="ShieldCheck" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose(); // 关闭抽屉零副作用
      }}
    >
      <Modal.Content>
        <View testID="pcc-diagnostics-modal" style={drawerStyles.container}>
          {/* 1. 本地网关运行态与 Vault Token 管理 */}
          <View
            style={[
              drawerStyles.card,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <View style={shellStyles.targetRowHeader}>
              <Text style={[drawerStyles.cardTitle, { color: theme.colors.foreground }]}>
                本地数据面与凭据保险库
              </Text>
              <View
                style={[
                  shellStyles.badge,
                  {
                    borderColor: runtimeStatus.ready ? theme.colors.statusSuccess : theme.colors.statusDanger,
                    backgroundColor: theme.colors.surface2,
                  },
                ]}
              >
                <Text
                  style={[
                    shellStyles.badgeText,
                    { color: runtimeStatus.ready ? theme.colors.statusSuccess : theme.colors.statusDanger },
                  ]}
                >
                  {runtimeStatus.ready
                    ? `运行中 · ${runtimeStatus.bindHost}:${runtimeStatus.activePort}`
                    : `未就绪 · ${runtimeStatus.bindHost}:${runtimeStatus.configuredPort}`}
                </Text>
              </View>
            </View>

            <View style={shellStyles.metaRow}>
              <View
                style={[
                  shellStyles.badge,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 },
                ]}
              >
                <Text style={[shellStyles.badgeText, { color: theme.colors.foregroundMuted }]}>
                  Vault Token #{runtimeStatus.gatewayTokenEpoch} ({runtimeStatus.gatewayTokenMasked})
                </Text>
              </View>
              <View
                style={[
                  shellStyles.badge,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 },
                ]}
              >
                <Text style={[shellStyles.badgeText, { color: theme.colors.foregroundMuted }]}>
                  配置版本 v{runtimeStatus.configVersion}
                </Text>
              </View>
            </View>

            {runtimeStatus.errorMessage && (
              <View
                style={[
                  shellStyles.errorBox,
                  { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
                ]}
              >
                <Text style={[shellStyles.errorText, { color: theme.colors.statusDanger }]}>
                  [{runtimeStatus.errorCode ?? "ERROR"}] {runtimeStatus.errorMessage}
                </Text>
              </View>
            )}

            <View style={shellStyles.actionRow}>
              <Pressable
                testID="pcc-diag-restart-btn"
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => {
                  void onRestartRuntime(); // 触发重启本地网关
                }}
                style={[
                  shellStyles.button,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                    opacity: isBusy ? 0.5 : 1,
                  },
                ]}
              >
                <Icon name="RotateCw" size={14} color={theme.colors.foreground} />
                <Text style={[shellStyles.buttonText, { color: theme.colors.foreground }]}>
                  {busyAction === "restart" ? "重启中..." : "重启网关"}
                </Text>
              </Pressable>

              <Pressable
                testID="pcc-diag-rotate-token-btn"
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => {
                  void onRotateToken(); // 触发轮换本地网关 Token
                }}
                style={[
                  shellStyles.button,
                  {
                    borderColor: theme.colors.accent,
                    backgroundColor: theme.colors.surface2,
                    opacity: isBusy ? 0.5 : 1,
                  },
                ]}
              >
                <Icon name="KeyRound" size={14} color={theme.colors.accent} />
                <Text style={[shellStyles.buttonText, { color: theme.colors.accent }]}>
                  {busyAction === "rotate" ? "轮换中..." : "轮换 Token"}
                </Text>
              </Pressable>
            </View>
          </View>

          {/* 2. Magpie 退场与接管概览 */}
          <View
            style={[
              drawerStyles.card,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <View style={shellStyles.targetRowHeader}>
              <Text style={[drawerStyles.cardTitle, { color: theme.colors.foreground }]}>
                Magpie 退场与工具接管概览
              </Text>
              <View
                style={[
                  shellStyles.badge,
                  {
                    borderColor: magpieRemainingTargets.length === 0 ? theme.colors.statusSuccess : theme.colors.statusWarning,
                    backgroundColor: theme.colors.surface2,
                  },
                ]}
              >
                <Text
                  style={[
                    shellStyles.badgeText,
                    { color: magpieRemainingTargets.length === 0 ? theme.colors.statusSuccess : theme.colors.statusWarning },
                  ]}
                >
                  {magpieRemainingTargets.length === 0
                    ? `已就绪 · 已接管 ${takenOverCount}/${targets.length || 6}`
                    : `仍有 ${magpieRemainingTargets.length} 个工具含 Magpie 引用`}
                </Text>
              </View>
            </View>
            <View style={shellStyles.metaRow}>
              {targets.map((target) => {
                const meta = getTargetStatusMeta(target.status); // 映射中文接管状态
                const color = resolveThemeToneColor(theme, meta.tone); // 读取语义色
                return (
                  <View
                    key={target.targetId}
                    style={[
                      shellStyles.badge,
                      { borderColor: color, backgroundColor: theme.colors.surface0 },
                    ]}
                  >
                    <Text style={[shellStyles.badgeText, { color }]}>
                      {target.displayName}：{meta.label}
                    </Text>
                  </View>
                );
              })}
            </View>
          </View>

          {/* 3. 快照恢复列表 */}
          <View
            style={[
              drawerStyles.card,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <View style={shellStyles.targetRowHeader}>
              <Text style={[drawerStyles.cardTitle, { color: theme.colors.foreground }]}>
                历史快照恢复列表（{snapshots.length}）
              </Text>
              <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                所有写操作前均自动保留前像
              </Text>
            </View>

            {snapshots.length === 0 ? (
              <Text style={[shellStyles.subtitleText, { color: theme.colors.foregroundMuted }]}>
                暂无可还原快照。执行接管或 Hook 编辑后将在此列出不可变前像快照。
              </Text>
            ) : (
              <ScrollView style={drawerStyles.snapshotList} nestedScrollEnabled>
                {snapshots.slice(0, 12).map((snap) => (
                  <View
                    key={snap.snapshotId}
                    testID={`pcc-diag-snapshot-${snap.snapshotId}`}
                    style={[
                      drawerStyles.snapshotRow,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                    ]}
                  >
                    <View style={drawerStyles.snapshotMeta}>
                      <Text style={[shellStyles.diffPath, { color: theme.colors.foreground }]}>
                        {snap.targetId} · {snap.kind === "takeover" ? "接管前像" : snap.kind === "restore_pre_image" ? "还原前像" : "Hook 编辑前像"}
                      </Text>
                      <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                        {snap.snapshotId} · {snap.fileCount} 个文件 · :{snap.port} · {snap.createdAt}
                      </Text>
                    </View>
                    <Pressable
                      testID={`pcc-diag-restore-${snap.snapshotId}`}
                      accessibilityRole="button"
                      disabled={isBusy}
                      onPress={() => {
                        void onRestoreSnapshot(snap); // 执行一键还原
                      }}
                      style={[
                        shellStyles.button,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                          opacity: isBusy ? 0.5 : 1,
                        },
                      ]}
                    >
                      <Icon name="RotateCcw" size={13} color={theme.colors.foreground} />
                      <Text style={[shellStyles.buttonText, { color: theme.colors.foreground }]}>
                        {busyAction === snap.snapshotId ? "还原中..." : "还原"}
                      </Text>
                    </Pressable>
                  </View>
                ))}
              </ScrollView>
            )}
          </View>

          {/* 4. 安全边界说明 */}
          <Text style={[shellStyles.captionText, { color: theme.colors.foregroundMuted }]}>
            安全说明：所有外部导入来源均按只读方式扫描，绝不改写源工具配置；API Key 与敏感凭据隔离保存于 0600 权限 SecretsVault，新导入 MCP 上游默认保持禁用态。
          </Text>

          <View style={shellStyles.modalFooter}>
            <Pressable
              testID="pcc-diagnostics-close-btn"
              accessibilityRole="button"
              onPress={onClose}
              style={[
                shellStyles.button,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Text style={[shellStyles.buttonText, { color: theme.colors.foreground }]}>关闭</Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
