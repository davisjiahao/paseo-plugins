import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入 React Native 基础交互与布局组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题类型
import { Icon, Modal } from "@getpaseo/plugin/client/ui"; // 引入宿主 Modal 与 Lucide 图标组件

// 改动原因：新增 Magpie 24 MCP 只读预览与确认导入弹窗组件；业务背景：让用户在写入 ConfigStore/Vault 前清晰核对新增、同名冲突（skip/overwrite）、坏项跳过与 3425 依赖默认禁用提示（REQ-009/AC-012/TC-020）；影响范围：client/tabs/mcp/

export interface MagpiePreviewItemView { // 预览接口返回的单条 Magpie MCP 分类视图
  readonly serverId: string; // 上游唯一标识
  readonly name: string; // 上游名称
  readonly transport?: "stdio" | "http" | "sse"; // 解析得到的传输协议
  readonly valid: boolean; // 是否为合法可导入条目
  readonly conflict: boolean; // 是否与已有上游存在同名或同 ID 冲突
  readonly dependsOnMagpie: boolean; // 是否指向本机 Magpie 3425 端口
  readonly warning?: string; // 面向用户的中文警示说明
}

export interface MagpiePreviewStateView { // 完整 Magpie 只读预览状态
  readonly totalCount: number; // 源文件 MCP 总条数
  readonly items: readonly MagpiePreviewItemView[]; // 逐项分类列表
  readonly unmanagedClients: readonly string[]; // 未纳管外部客户端清单
}

export interface MagpieImportModalProps { // Magpie 导入弹窗属性契约
  readonly open: boolean; // 弹窗显隐状态
  readonly theme: PluginTheme; // 宿主主题色板
  readonly loading: boolean; // 预览加载或应用导入中状态
  readonly preview: MagpiePreviewStateView | null; // 只读预览结果
  readonly conflictStrategy: "skip" | "overwrite"; // 当前选中的冲突处置策略
  readonly errorMessage: string | null; // 预览或应用阶段错误消息
  readonly onChangeStrategy: (strategy: "skip" | "overwrite") => void; // 切换冲突策略回调
  readonly onConfirm: () => void; // 显式确认调用 import_magpie_apply 回调
  readonly onClose: () => void; // 取消并关闭弹窗（保证零写入）
}

const modalStyles = StyleSheet.create({ // 弹窗内纯 RN 样式定义
  container: { // 主垂直容器
    gap: 12, // 子区块统一间距
  },
  summaryRow: { // 分类统计横排栏
    flexDirection: "row", // 水平排列
    flexWrap: "wrap", // 窄屏自动换行
    gap: 8, // 徽标间距
  },
  badge: { // 统计或状态小徽标
    paddingHorizontal: 8, // 水平内边距
    paddingVertical: 3, // 垂直内边距
    borderRadius: 6, // 圆角半径
    borderWidth: 1, // 细边框
  },
  badgeText: { // 徽标文字样式
    fontSize: 11, // 紧凑字号
    fontWeight: "600", // 半粗体
  },
  strategyRow: { // 冲突策略选择行
    flexDirection: "row", // 水平排列
    flexWrap: "wrap", // 允许换行
    gap: 8, // 按钮间距
  },
  button: { // 通用操作按钮样式
    flexDirection: "row", // 图标与文字同行
    alignItems: "center", // 垂直居中
    gap: 6, // 图标文字间距
    paddingHorizontal: 10, // 水平内边距
    paddingVertical: 6, // 垂直内边距
    borderRadius: 8, // 圆角
    borderWidth: 1, // 细边框
  },
  buttonText: { // 按钮文字
    fontSize: 12, // 标准按钮字号
    fontWeight: "600", // 半粗体
  },
  itemList: { // 预览条目列表容器
    gap: 6, // 条目间距
  },
  itemRow: { // 单条 MCP 预览行
    padding: 8, // 卡片内边距
    borderRadius: 8, // 圆角
    borderWidth: 1, // 边框
    gap: 4, // 内部行距
  },
  itemHeader: { // 单条标题与标签行
    flexDirection: "row", // 水平排列
    alignItems: "center", // 垂直居中
    justifyContent: "space-between", // 左右两端对齐
    gap: 8, // 间距
  },
  itemTitle: { // 条目主标题
    fontSize: 13, // 中号字
    fontWeight: "600", // 半粗体
  },
  hintText: { // 说明与警告辅助文案
    fontSize: 12, // 小号字
    lineHeight: 17, // 舒适行高
  },
  errorBox: { // 错误提示盒
    padding: 10, // 内边距
    borderRadius: 8, // 圆角
    borderWidth: 1, // 边框
  },
  footerRow: { // 底部取消/确认操作栏
    flexDirection: "row", // 水平排列
    justifyContent: "flex-end", // 右对齐
    gap: 8, // 按钮间距
  },
});

export function MagpieImportModal({ // 渲染 Magpie 只读预览与确认导入弹窗
  open, // 是否打开
  theme, // 主题色
  loading, // 加载态
  preview, // 预览结果
  conflictStrategy, // 冲突策略
  errorMessage, // 错误文本
  onChangeStrategy, // 策略变更回调
  onConfirm, // 确认回调
  onClose, // 取消关闭回调
}: MagpieImportModalProps) {
  const validNewCount = preview ? preview.items.filter((it) => it.valid && !it.conflict).length : 0; // 统计全新有效条目数
  const conflictCount = preview ? preview.items.filter((it) => it.valid && it.conflict).length : 0; // 统计同名/同 ID 冲突数
  const invalidCount = preview ? preview.items.filter((it) => !it.valid).length : 0; // 统计不兼容坏格式数
  const magpieDepCount = preview ? preview.items.filter((it) => it.dependsOnMagpie).length : 0; // 统计指向 3425 的依赖项数
  const canConfirm = Boolean(!loading && preview && preview.items.some((it) => it.valid)); // 至少存在有效项且非加载中才可确认

  return (
    <Modal // 使用 Paseo 宿主统一弹窗容器
      title="从 Magpie 只读导入 MCP" // 弹窗标题
      icon={<Icon name="Download" size={18} color={theme.colors.accent} />} // PascalCase 图标
      open={open} // 受控显隐
      onOpenChange={(nextOpen) => { // 监听遮罩或 Esc 关闭
        if (!nextOpen) onClose(); // 关闭即取消，确保零写入
      }}
    >
      <Modal.Content>
        <View testID="pcc-mcp-magpie-modal" style={modalStyles.container}>
          <Text style={[modalStyles.hintText, { color: theme.colors.foregroundMuted }]}>
            严格只读扫描 ~/.config/magpie/library.json（绝不修改源目录）；敏感 env/headers 将隔离存入 SecretsVault，指向 3425 的条目导入后默认禁用。
          </Text>

          {loading && !preview && ( // 首次拉取只读预览提示
            <Text style={[modalStyles.hintText, { color: theme.colors.foregroundMuted }]}>正在只读解析 Magpie 配置清单...</Text>
          )}

          {preview && ( // 展示全部分类统计与条目清单
            <View style={modalStyles.container}>
              <View style={modalStyles.summaryRow}>
                <View style={[modalStyles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }]}>
                  <Text style={[modalStyles.badgeText, { color: theme.colors.foreground }]}>总计 {preview.totalCount} 项</Text>
                </View>
                <View style={[modalStyles.badge, { borderColor: theme.colors.statusSuccess, backgroundColor: theme.colors.surface2 }]}>
                  <Text style={[modalStyles.badgeText, { color: theme.colors.statusSuccess }]}>新增 {validNewCount}</Text>
                </View>
                <View style={[modalStyles.badge, { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 }]}>
                  <Text style={[modalStyles.badgeText, { color: theme.colors.statusWarning }]}>冲突 {conflictCount}</Text>
                </View>
                <View style={[modalStyles.badge, { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 }]}>
                  <Text style={[modalStyles.badgeText, { color: theme.colors.statusDanger }]}>坏项跳过 {invalidCount}</Text>
                </View>
                <View style={[modalStyles.badge, { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 }]}>
                  <Text style={[modalStyles.badgeText, { color: theme.colors.statusWarning }]}>3425 依赖(默认禁用) {magpieDepCount}</Text>
                </View>
              </View>

              {preview.unmanagedClients.length > 0 && ( // 提示未纳管外部客户端仅作展示不改写
                <Text style={[modalStyles.hintText, { color: theme.colors.foregroundMuted }]}>
                  检测到未纳管客户端（仅展示，不改写）：{preview.unmanagedClients.join(", ")}
                </Text>
              )}

              <View style={modalStyles.strategyRow}>
                <Pressable // 同名冲突默认跳过策略按钮
                  testID="pcc-mcp-magpie-strategy-skip" // 供 E2E 精确点击
                  accessibilityRole="radio" // 无障碍单选角色
                  accessibilityState={{ checked: conflictStrategy === "skip" }} // 选中态
                  disabled={loading} // 提交中禁用
                  onPress={() => onChangeStrategy("skip")} // 切换为跳过冲突
                  style={[
                    modalStyles.button,
                    {
                      borderColor: conflictStrategy === "skip" ? theme.colors.accent : theme.colors.border,
                      backgroundColor: conflictStrategy === "skip" ? theme.colors.surface2 : theme.colors.surface1,
                    },
                  ]}
                >
                  <Text style={[modalStyles.buttonText, { color: theme.colors.foreground }]}>冲突策略：跳过保留原值（默认）</Text>
                </Pressable>

                <Pressable // 同名冲突显式覆盖复用原 ID 策略按钮
                  testID="pcc-mcp-magpie-strategy-overwrite" // 供 E2E 精确点击
                  accessibilityRole="radio" // 无障碍单选角色
                  accessibilityState={{ checked: conflictStrategy === "overwrite" }} // 选中态
                  disabled={loading} // 提交中禁用
                  onPress={() => onChangeStrategy("overwrite")} // 切换为覆盖复用原 ID
                  style={[
                    modalStyles.button,
                    {
                      borderColor: conflictStrategy === "overwrite" ? theme.colors.statusWarning : theme.colors.border,
                      backgroundColor: conflictStrategy === "overwrite" ? theme.colors.surface2 : theme.colors.surface1,
                    },
                  ]}
                >
                  <Text style={[modalStyles.buttonText, { color: theme.colors.foreground }]}>冲突策略：覆盖并复用原 ID</Text>
                </Pressable>
              </View>

              <View style={modalStyles.itemList}>
                {preview.items.map((item) => { // 逐项渲染预览状态与警告
                  const tone = !item.valid // 按合法性/冲突/依赖映射语义色
                    ? theme.colors.statusDanger
                    : item.dependsOnMagpie || item.conflict
                      ? theme.colors.statusWarning
                      : theme.colors.statusSuccess;
                  const statusLabel = !item.valid // 构造中文状态标签
                    ? "坏项跳过"
                    : item.conflict
                      ? conflictStrategy === "skip"
                        ? "冲突·跳过"
                        : "冲突·覆盖"
                      : item.dependsOnMagpie
                        ? "3425 依赖·默认禁用"
                        : "可导入";

                  return (
                    <View // 单条预览条目卡片
                      key={`${item.serverId}-${item.name}`} // 稳定键
                      testID={`pcc-mcp-magpie-item-${item.serverId}`} // 条目测试标识
                      style={[
                        modalStyles.itemRow,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                      ]}
                    >
                      <View style={modalStyles.itemHeader}>
                        <Text style={[modalStyles.itemTitle, { color: theme.colors.foreground }]}>
                          {item.name} ({item.serverId}){item.transport ? ` · ${item.transport}` : ""}
                        </Text>
                        <View style={[modalStyles.badge, { borderColor: tone, backgroundColor: theme.colors.surface2 }]}>
                          <Text style={[modalStyles.badgeText, { color: tone }]}>{statusLabel}</Text>
                        </View>
                      </View>
                      {item.warning && ( // 有警告时展示详细说明
                        <Text style={[modalStyles.hintText, { color: tone }]}>{item.warning}</Text>
                      )}
                    </View>
                  );
                })}
              </View>
            </View>
          )}

          {errorMessage && ( // 展示预览或导入错误
            <View
              testID="pcc-mcp-magpie-error" // 错误容器测试标识
              style={[modalStyles.errorBox, { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 }]}
            >
              <Text style={[modalStyles.hintText, { color: theme.colors.statusDanger }]}>{errorMessage}</Text>
            </View>
          )}

          <View style={modalStyles.footerRow}>
            <Pressable // 取消按钮（保证零写盘）
              testID="pcc-mcp-magpie-cancel-btn" // 供测试点击取消
              accessibilityRole="button" // 按钮角色
              onPress={onClose} // 关闭弹窗不做任何写操作
              style={[modalStyles.button, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
            >
              <Text style={[modalStyles.buttonText, { color: theme.colors.foreground }]}>取消（0 写入）</Text>
            </Pressable>

            <Pressable // 确认导入按钮
              testID="pcc-mcp-magpie-confirm-btn" // 供测试点击确认
              accessibilityRole="button" // 按钮角色
              disabled={!canConfirm} // 不可确认时禁用
              onPress={onConfirm} // 执行 import_magpie_apply
              style={[
                modalStyles.button,
                {
                  borderColor: canConfirm ? theme.colors.accent : theme.colors.border,
                  backgroundColor: canConfirm ? theme.colors.accent : theme.colors.surface2,
                  opacity: canConfirm ? 1 : 0.5,
                },
              ]}
            >
              <Icon
                name="CheckCircle2" // PascalCase 图标
                size={14} // 图标尺寸
                color={canConfirm ? theme.colors.accentForeground : theme.colors.foregroundMuted} // 前景色
              />
              <Text
                style={[
                  modalStyles.buttonText,
                  { color: canConfirm ? theme.colors.accentForeground : theme.colors.foregroundMuted },
                ]}
              >
                {loading ? "导入中..." : "确认导入"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
