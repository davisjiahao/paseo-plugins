import { useEffect, useMemo, useState } from "react"; // 引入 React 状态与生命周期钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 RN 布局组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题色板类型
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui"; // 引入宿主统一 Modal、ScrollView、TextInput 与图标
import { derivePccTheme } from "../../shell/theme-derive"; // 引入 T01 亮/暗派生色引擎
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "../../shell/tokens"; // 引入全局设计 Token

// 改动原因：T03a 新建独立「新增上游 MCP」弹窗组件，将原内联表单从 McpTab 概览卡迁出释放首屏空间，采用 Modal.Content scrollable={false} + Flex 单滚区 + 固定底栏并迁移至宿主 TextInput；影响范围：client/tabs/mcp/

export type McpTransportKind = "http" | "sse" | "stdio";

export interface McpServerModalSubmitPayload { // 提交给 pcc.mcp.upsert_server 的表单载荷
  readonly serverId: string;
  readonly name: string;
  readonly transport: McpTransportKind;
  readonly endpointVal: string;
  readonly argsText: string;
}

export interface McpServerModalProps { // 新增上游弹窗属性契约
  readonly open: boolean;
  readonly theme: PluginTheme;
  readonly saving: boolean;
  readonly errorMessage?: string | null;
  readonly onSubmit: (payload: McpServerModalSubmitPayload) => Promise<boolean> | boolean;
  readonly onClose: () => void;
}

const TRANSPORT_OPTIONS: readonly { value: McpTransportKind; label: string; hint: string }[] = [
  { value: "http", label: "http", hint: "Streamable HTTP" },
  { value: "sse", label: "sse", hint: "Legacy SSE" },
  { value: "stdio", label: "stdio", hint: "本地命令行进程" },
];

export function McpServerModal({
  open,
  theme,
  saving,
  errorMessage = null,
  onSubmit,
  onClose,
}: McpServerModalProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const [serverId, setServerId] = useState("");
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<McpTransportKind>("http");
  const [endpointVal, setEndpointVal] = useState("");
  const [argsText, setArgsText] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => { // 每次打开弹窗清理旧局部校验错误
    if (open) {
      setLocalError(null);
    }
  }, [open]);

  if (!open) return null;

  const displayError = localError ?? errorMessage;

  const handleSave = async () => { // 校验必填项并委托 McpTab 提交 RPC，成功后重置表单
    const sid = serverId.trim();
    const target = endpointVal.trim();
    if (!sid || !target) {
      setLocalError("请填写 serverId 及 URL / command");
      return;
    }
    setLocalError(null);
    const ok = await onSubmit({
      serverId: sid,
      name: name.trim() || sid,
      transport,
      endpointVal: target,
      argsText,
    });
    if (ok) {
      setServerId("");
      setName("");
      setTransport("http");
      setEndpointVal("");
      setArgsText("");
      setLocalError(null);
    }
  };

  return (
    <Modal
      title="新增 / 更新 MCP 上游"
      icon={<Icon name="Plug" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) {
          onClose();
        }
      }}
    >
      <Modal.Content
        scrollable={false}
        style={[modalStyles.modalContent, { backgroundColor: theme.colors.surface0 }]}
      >
        <View testID="pcc-mcp-server-modal" style={modalStyles.flexBody}>
          <ScrollView style={modalStyles.scrollArea} contentContainerStyle={modalStyles.scrollContent}>
            <Text style={[modalStyles.introText, { color: theme.colors.foregroundMuted }]}>
              自动隔离敏感凭据并递增配置修订号（configRevision）；保存后立即同步至当前各端点。
            </Text>

            <View style={modalStyles.fieldGroup}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>上游标识 (serverId)</Text>
              <TextInput
                testID="pcc-mcp-form-id"
                value={serverId}
                onChangeText={setServerId}
                editable={!saving}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="例如 my-mcp（仅字母、数字与短横线）"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  modalStyles.input,
                  {
                    borderColor: derived.borderStrong,
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              />
            </View>

            <View style={modalStyles.fieldGroup}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>展示名称（可选）</Text>
              <TextInput
                testID="pcc-mcp-form-name"
                value={name}
                onChangeText={setName}
                editable={!saving}
                placeholder="留空默认与 serverId 一致"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  modalStyles.input,
                  {
                    borderColor: derived.borderStrong,
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              />
            </View>

            <View style={modalStyles.fieldGroup}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>传输协议</Text>
              <View style={modalStyles.transportRow}>
                {TRANSPORT_OPTIONS.map((opt) => {
                  const active = transport === opt.value;
                  return (
                    <Pressable
                      key={opt.value}
                      testID={`pcc-mcp-form-transport-${opt.value}`}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: active, disabled: saving }}
                      disabled={saving}
                      onPress={() => setTransport(opt.value)}
                      style={({ pressed }) => [
                        modalStyles.transportOption,
                        {
                          borderColor: active ? theme.colors.accent : derived.borderSubtle,
                          backgroundColor: active ? derived.tintAccent : theme.colors.surface1,
                          opacity: pressed ? 0.8 : 1,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          modalStyles.transportName,
                          { color: active ? theme.colors.accent : theme.colors.foreground },
                        ]}
                      >
                        {opt.label}
                      </Text>
                      <Text style={[modalStyles.transportHint, { color: theme.colors.foregroundMuted }]}>
                        {opt.hint}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={modalStyles.fieldGroup}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                {transport === "stdio" ? "启动命令 (command)" : "服务端点 URL"}
              </Text>
              <TextInput
                testID="pcc-mcp-form-target"
                value={endpointVal}
                onChangeText={setEndpointVal}
                editable={!saving}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={transport === "stdio" ? "例如 npx 或 node" : "例如 http://127.0.0.1:8120/mcp"}
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  modalStyles.input,
                  {
                    borderColor: derived.borderStrong,
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              />
            </View>

            {transport === "stdio" && (
              <View style={modalStyles.fieldGroup}>
                <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                  命令参数 (args，空格分隔)
                </Text>
                <TextInput
                  testID="pcc-mcp-form-args"
                  value={argsText}
                  onChangeText={setArgsText}
                  editable={!saving}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder="例如 -y @modelcontextprotocol/server-filesystem /path"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    modalStyles.input,
                    {
                      borderColor: derived.borderStrong,
                      color: theme.colors.foreground,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                />
              </View>
            )}

            {displayError && (
              <View
                testID="pcc-mcp-form-error"
                style={[modalStyles.errorBox, { backgroundColor: derived.tintDanger }]}
              >
                <Text style={[modalStyles.errorText, { color: theme.colors.statusDanger }]}>
                  {displayError}
                </Text>
              </View>
            )}
          </ScrollView>

          <View style={[modalStyles.footerRow, { borderTopColor: derived.borderSubtle }]}>
            <Pressable
              testID="pcc-mcp-form-cancel-btn"
              accessibilityRole="button"
              disabled={saving}
              onPress={onClose}
              style={({ pressed }) => [
                modalStyles.cancelBtn,
                {
                  borderColor: derived.borderSubtle,
                  backgroundColor: theme.colors.surface1,
                  opacity: saving ? 0.5 : pressed ? 0.8 : 1,
                },
              ]}
            >
              <Text style={[modalStyles.btnText, { color: theme.colors.foreground }]}>取消</Text>
            </Pressable>

            <Pressable
              testID="pcc-mcp-form-save-btn"
              accessibilityRole="button"
              disabled={saving}
              onPress={() => {
                void handleSave();
              }}
              style={({ pressed }) => [
                modalStyles.primaryBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: saving ? 0.6 : pressed ? 0.85 : 1,
                },
              ]}
            >
              <Icon name="Check" size={14} color={theme.colors.accentForeground} />
              <Text style={[modalStyles.btnText, { color: theme.colors.accentForeground }]}>
                {saving ? "保存中..." : "保存上游"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

const modalStyles = StyleSheet.create({
  modalContent: {
    flex: 1,
    minHeight: 0,
  },
  flexBody: {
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
  introText: {
    fontSize: PCC_FONT_SIZE.body,
    lineHeight: 17,
  },
  fieldGroup: {
    gap: 5,
  },
  fieldLabel: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  input: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: PCC_FONT_SIZE.cardTitle,
  },
  transportRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  transportOption: {
    flexGrow: 1,
    minWidth: 100,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 2,
  },
  transportName: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.bold,
    fontFamily: "monospace",
  },
  transportHint: {
    fontSize: PCC_FONT_SIZE.caption,
  },
  errorBox: {
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  errorText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.md,
    borderTopWidth: 1,
  },
  cancelBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    height: 32,
    paddingHorizontal: 12,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    height: 32,
    paddingHorizontal: 14,
    borderRadius: PCC_RADIUS.control,
  },
  btnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});
