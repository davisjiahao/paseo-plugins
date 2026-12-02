import { useEffect, type RefObject } from "react"; // 引入副作用与引用类型以支持补全凭据自动聚焦
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native"; // 引入纯 RN 组件确保跨端兼容
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题色板类型
import { Icon, Modal } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 Modal 与 Lucide 图标
import {
  isLoopbackUrl,
  type ProviderCredentialMode,
  type ProviderOAuthId,
  type ProviderPathMode,
  type ProviderPresetEntry,
  type ProviderPresetVariant,
} from "../../../shared/provider-presets"; // 引入环回判断与预设目录类型
import type { ProviderModelMetadata } from "../../../shared/rpc"; // 引入逐模型元数据契约
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "../../shell/tokens"; // 引入全局统一设计 Token
import { ProviderModelsSection } from "./ProviderModelsSection"; // 复用模型发现与手填元数据组件
import { ProviderPresetPicker } from "./ProviderPresetPicker"; // 复用同页预设选择器与下钻组件
import {
  formatCredentialModeLabel,
  formatPathModeLabel,
  formatProtocolLabel,
  type AccountEditorState,
  type AccountFormDraft,
  type ManualModelMetadataInput,
} from "./providerPresetHelpers"; // 复用纯前端格式化与状态类型

// 改动原因：新建账号新增/编辑弹窗 AccountFormModal；业务背景：将原 ProvidersTab 常驻大长条表单收拢至按需弹窗（关闭占 0 高度），完整保留预设选型、模型发现、跨目标清 Key 与编辑回填能力（03 §6.3 / T04）；影响范围：client/tabs/providers/

type ProviderProtocol = "openai_chat" | "openai_responses" | "anthropic_messages" | "gemini"; // 四类受支持上游线协议

const PROTOCOL_OPTIONS: readonly { value: ProviderProtocol; label: string }[] = [ // 四协议选项列表
  { value: "openai_chat", label: "OpenAI Chat" },
  { value: "openai_responses", label: "OpenAI Responses" },
  { value: "anthropic_messages", label: "Anthropic Messages" },
  { value: "gemini", label: "Gemini Generate" },
];

const PATH_MODE_OPTIONS: readonly { value: ProviderPathMode; label: string }[] = [ // 路径拼接模式选项
  { value: "legacy", label: "标准前缀 (/v1)" },
  { value: "base-relative", label: "完整 API 根" },
];

const CREDENTIAL_MODE_OPTIONS: readonly { value: ProviderCredentialMode; label: string }[] = [ // 鉴权模式选项
  { value: "protocol-default", label: "协议默认" },
  { value: "bearer", label: "Bearer Token" },
  { value: "loopback-none", label: "环回免 Key" },
];

export interface AccountFormModalProps { // 账号新增/编辑弹窗外部属性
  readonly open: boolean; // 弹窗显隐状态（关闭时零高度）
  readonly theme: PluginTheme; // 宿主主题色板
  readonly isWideForm: boolean; // 是否使用宽屏双栏输入
  readonly editingAccountId: string | null; // null 为新增，非空为编辑指定账号
  readonly editingNeedsCredentials: boolean; // 是否从「补全凭据」入口打开
  readonly targetChangedWhileEditing: boolean; // 编辑态是否修改了上游目标（触发强制重输 Key）
  readonly editorState: AccountEditorState; // 统一账号编辑器草稿与手填状态
  readonly apiKeyInputRef: RefObject<TextInput | null>; // 密钥输入框引用（用于待补凭据自动聚焦）
  readonly discoveredModels: ProviderModelMetadata[] | null; // 模型发现结果
  readonly discoveryTruncated: boolean; // 模型发现是否超限截断
  readonly discovering: boolean; // 模型发现请求中标记
  readonly discoveryError: string | null; // 模型发现脱敏错误
  readonly accountFormError: string | null; // 表单校验或提交拒绝错误
  readonly accountSubmitting: boolean; // 正在提交保存标记
  readonly oauthBusy?: boolean; // OAuth 双入口共享忙态锁（同步禁用预设 OAuth 按钮）
  readonly onSelectVariant: (provider: ProviderPresetEntry, variant: ProviderPresetVariant) => void; // 切换预设变体
  readonly onSelectRestrictedOnly: (provider: ProviderPresetEntry) => void; // 选中仅受限预设
  readonly onSelectCustom: () => void; // 切为自定义手填模式
  readonly onStartOAuth: (oauthProvider: ProviderOAuthId) => void; // 从预设启动 OAuth 并切至授权分段
  readonly onChangeLabel: (label: string) => void; // 修改账号名称
  readonly onChangeApiKey: (apiKey: string) => void; // 修改临时 API Key
  readonly onChangeBaseUrl: (baseUrl: string) => void; // 修改 API Base URL
  readonly onChangeProtocol: (protocol: ProviderProtocol) => void; // 切换上游线协议
  readonly onChangePathMode: (pathMode: ProviderPathMode) => void; // 切换路径约定
  readonly onChangeCredentialMode: (credentialMode: ProviderCredentialMode) => void; // 切换鉴权模式
  readonly onChangeModelsText: (modelsText: string) => void; // 修改已选模型文本
  readonly onTriggerDiscovery: () => void; // 触发只读模型发现
  readonly onToggleModel: (model: ProviderModelMetadata, selected: boolean) => void; // 勾选或取消模型
  readonly onToggleManualOpen: (open?: boolean) => void; // 展开/收起手填模型限制面板
  readonly onChangeManualDraft: (next: ManualModelMetadataInput) => void; // 更新手填模型限制草稿
  readonly onApplyManualDraft: () => void; // 应用手填模型限制
  readonly onEditModelMetadata: (modelId: string) => void; // 编辑单个模型元数据
  readonly onSave: () => void; // 提交保存账号
  readonly onClose: () => void; // 关闭并重置弹窗草稿
}

export function AccountFormModal({ // 账号新增/编辑弹窗组件
  open,
  theme,
  isWideForm,
  editingAccountId,
  editingNeedsCredentials,
  targetChangedWhileEditing,
  editorState,
  apiKeyInputRef,
  discoveredModels,
  discoveryTruncated,
  discovering,
  discoveryError,
  accountFormError,
  accountSubmitting,
  oauthBusy = false,
  onSelectVariant,
  onSelectRestrictedOnly,
  onSelectCustom,
  onStartOAuth,
  onChangeLabel,
  onChangeApiKey,
  onChangeBaseUrl,
  onChangeProtocol,
  onChangePathMode,
  onChangeCredentialMode,
  onChangeModelsText,
  onTriggerDiscovery,
  onToggleModel,
  onToggleManualOpen,
  onChangeManualDraft,
  onApplyManualDraft,
  onEditModelMetadata,
  onSave,
  onClose,
}: AccountFormModalProps) {
  const { draft: formDraft, manualOpen, manualDraft, manualError } = editorState; // 解构统一表单状态

  useEffect(() => { // 当以待补凭据模式打开弹窗时自动将焦点定位到 API Key 输入框
    if (!open || !editingNeedsCredentials) return;
    const timer = globalThis.setTimeout(() => {
      apiKeyInputRef.current?.focus(); // 待 Modal 内容挂载后聚焦安全密钥输入框
    }, 30);
    return () => {
      globalThis.clearTimeout(timer); // 关闭时清理短暂聚焦延时器
    };
  }, [apiKeyInputRef, editingNeedsCredentials, open]);

  if (!open) return null; // 关闭时零占位渲染，彻底消除大长条常驻负担

  return (
    <Modal
      title={editingAccountId ? `编辑上游账号 (${editingAccountId})` : "新增上游账号 / Provider"}
      icon={<Icon name="KeyRound" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !accountSubmitting) {
          onClose(); // Escape 或点击遮罩关闭且非提交中时重置退出
        }
      }}
    >
      <Modal.Content>
        <ScrollView testID="pcc-account-modal" style={modalStyles.scrollBody} contentContainerStyle={modalStyles.contentGap}>
          <ProviderPresetPicker
            theme={theme}
            selectedPresetId={formDraft.presetId}
            selectedVariantId={formDraft.variantId}
            onSelectVariant={onSelectVariant}
            onSelectRestrictedOnly={onSelectRestrictedOnly}
            onSelectCustom={onSelectCustom}
            onStartOAuth={onStartOAuth}
            oauthBusy={oauthBusy}
          />

          <View style={isWideForm ? modalStyles.twoColRow : modalStyles.stackCol}>
            <View style={isWideForm ? modalStyles.colFlex : modalStyles.colFull}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>账号名称</Text>
              <TextInput
                testID="pcc-account-label-input"
                value={formDraft.label}
                onChangeText={onChangeLabel}
                placeholder="账号名称（如 openrouter-primary）"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  modalStyles.input,
                  { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface0 },
                ]}
              />
            </View>

            <View style={isWideForm ? modalStyles.colFlex : modalStyles.colFull}>
              <View style={modalStyles.rowBetween}>
                <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>API Key</Text>
                <Text style={[modalStyles.hintTag, { color: theme.colors.foregroundMuted }]}>
                  {formDraft.credentialMode === "loopback-none" ? "环回免 Key" : "Vault 托管"}
                </Text>
              </View>
              <TextInput
                testID="pcc-account-apikey-input"
                ref={apiKeyInputRef}
                value={formDraft.credentialMode === "loopback-none" ? "" : formDraft.apiKey}
                editable={formDraft.credentialMode !== "loopback-none"}
                onChangeText={onChangeApiKey}
                secureTextEntry
                placeholder={
                  formDraft.credentialMode === "loopback-none"
                    ? "本机环回无凭据模式（无需 API Key）"
                    : editingNeedsCredentials
                      ? "填写 API Key"
                      : editingAccountId && !targetChangedWhileEditing
                        ? "更换 API Key（同目标留空保持既有密钥）"
                        : "API Key（仅写入 0600 SecretsVault，界面不留存）"
                }
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                style={[
                  modalStyles.input,
                  {
                    borderColor: theme.colors.border,
                    color: theme.colors.foreground,
                    backgroundColor: formDraft.credentialMode === "loopback-none" ? theme.colors.surface2 : theme.colors.surface0,
                    opacity: formDraft.credentialMode === "loopback-none" ? 0.7 : 1,
                  },
                ]}
              />
            </View>
          </View>

          <View style={modalStyles.fieldGroup}>
            <View style={modalStyles.rowBetween}>
              <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>API URL</Text>
              <Text style={[modalStyles.hintTag, { color: theme.colors.foregroundMuted }]}>可编辑</Text>
            </View>
            <TextInput
              testID="pcc-account-baseurl-input"
              value={formDraft.baseUrl}
              onChangeText={onChangeBaseUrl}
              placeholder="上游 Base URL（如 https://openrouter.ai/api/v1 或 http://127.0.0.1:11434/v1）"
              placeholderTextColor={theme.colors.foregroundMuted}
              autoCapitalize="none"
              style={[
                modalStyles.input,
                { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface0 },
              ]}
            />
          </View>

          <ProviderModelsSection
            theme={theme}
            isWideForm={isWideForm}
            modelsText={formDraft.modelsText}
            modelMetadataMap={formDraft.modelMetadataMap}
            discoveredModels={discoveredModels}
            discoveryTruncated={discoveryTruncated}
            discovering={discovering}
            discoveryError={discoveryError}
            manualOpen={manualOpen}
            manualDraft={manualDraft}
            manualError={manualError}
            onChangeModelsText={onChangeModelsText}
            onTriggerDiscovery={onTriggerDiscovery}
            onToggleModel={onToggleModel}
            onToggleManualOpen={onToggleManualOpen}
            onChangeManualDraft={onChangeManualDraft}
            onApplyManualDraft={onApplyManualDraft}
            onEditModelMetadata={onEditModelMetadata}
          />

          <View style={[modalStyles.modeBox, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}>
            <Text style={[modalStyles.hintTag, { color: theme.colors.foregroundMuted }]}>协议（可手动改写）</Text>
            <View style={modalStyles.actionRow}>
              {PROTOCOL_OPTIONS.map((opt) => {
                const active = formDraft.protocol === opt.value;
                return (
                  <Pressable
                    key={opt.value}
                    testID={`pcc-protocol-opt-${opt.value}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => onChangeProtocol(opt.value)}
                    style={[
                      modalStyles.btn,
                      {
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      },
                    ]}
                  >
                    <Text style={[modalStyles.btnText, { color: active ? theme.colors.accent : theme.colors.foreground }]}>
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View style={isWideForm ? modalStyles.twoColRow : modalStyles.stackCol}>
              <View style={isWideForm ? modalStyles.colFlex : modalStyles.colFull}>
                <Text style={[modalStyles.hintTag, { color: theme.colors.foregroundMuted }]}>API 路径约定</Text>
                <View style={modalStyles.actionRow}>
                  {PATH_MODE_OPTIONS.map((opt) => {
                    const active = formDraft.pathMode === opt.value;
                    return (
                      <Pressable
                        key={opt.value}
                        testID={`pcc-pathmode-opt-${opt.value}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => onChangePathMode(opt.value)}
                        style={[
                          modalStyles.btn,
                          {
                            borderColor: active ? theme.colors.accent : theme.colors.border,
                            backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                          },
                        ]}
                      >
                        <Text style={[modalStyles.btnText, { color: active ? theme.colors.accent : theme.colors.foreground }]}>
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <View style={isWideForm ? modalStyles.colFlex : modalStyles.colFull}>
                <Text style={[modalStyles.hintTag, { color: theme.colors.foregroundMuted }]}>鉴权模式</Text>
                <View style={modalStyles.actionRow}>
                  {CREDENTIAL_MODE_OPTIONS.filter(
                    (opt) => opt.value !== "bearer" || formDraft.protocol === "anthropic_messages",
                  ).map((opt) => {
                    const active = formDraft.credentialMode === opt.value;
                    return (
                      <Pressable
                        key={opt.value}
                        testID={`pcc-credentialmode-opt-${opt.value}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => onChangeCredentialMode(opt.value)}
                        style={[
                          modalStyles.btn,
                          {
                            borderColor: active ? theme.colors.accent : theme.colors.border,
                            backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                          },
                        ]}
                      >
                        <Text style={[modalStyles.btnText, { color: active ? theme.colors.accent : theme.colors.foreground }]}>
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </View>
          </View>

          {formDraft.credentialMode === "loopback-none" && (
            <View
              testID="pcc-account-loopback-notice"
              style={[
                modalStyles.noticeBox,
                {
                  borderColor:
                    !formDraft.baseUrl.trim() || isLoopbackUrl(formDraft.baseUrl)
                      ? theme.colors.border
                      : theme.colors.statusWarning,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            >
              <Text
                style={[
                  modalStyles.mutedText,
                  {
                    color:
                      !formDraft.baseUrl.trim() || isLoopbackUrl(formDraft.baseUrl)
                        ? theme.colors.foregroundMuted
                        : theme.colors.statusWarning,
                  },
                ]}
              >
                {!formDraft.baseUrl.trim() || isLoopbackUrl(formDraft.baseUrl)
                  ? "环回无凭据直连：保存、探测与推理均不读写 Vault，也不发送任何认证头。"
                  : "警告：环回无凭据模式仅支持 localhost / 127.0.0.1 / ::1 地址，请修改地址或改用凭据模式。"}
              </Text>
            </View>
          )}

          {targetChangedWhileEditing && formDraft.credentialMode !== "loopback-none" && (
            <View
              testID="pcc-account-rekey-warning"
              style={[modalStyles.noticeBox, { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 }]}
            >
              <Text style={[modalStyles.mutedText, { color: theme.colors.statusWarning }]}>
                已修改上游目标（URL / 协议 / 路径或鉴权模式），保存前须重新输入 API Key，不会复用原 Vault 密钥。
              </Text>
            </View>
          )}

          {accountFormError && (
            <View
              testID="pcc-account-form-error"
              accessibilityRole="alert"
              style={[modalStyles.errorBox, { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 }]}
            >
              <Text style={[modalStyles.errorText, { color: theme.colors.statusDanger }]}>{accountFormError}</Text>
            </View>
          )}

          <View style={modalStyles.footerRow}>
            <Text style={[modalStyles.mutedText, { color: theme.colors.foregroundMuted }]}>
              {formatProtocolLabel(formDraft.protocol)} · {formatPathModeLabel(formDraft.pathMode)} ·{" "}
              {formatCredentialModeLabel(formDraft.credentialMode)}
            </Text>
            <View style={modalStyles.actionRow}>
              <Pressable
                testID="pcc-account-form-cancel-btn"
                accessibilityRole="button"
                disabled={accountSubmitting}
                onPress={onClose}
                style={[modalStyles.btn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
              >
                <Text style={[modalStyles.btnText, { color: theme.colors.foreground }]}>取消</Text>
              </Pressable>

              <Pressable
                testID="pcc-account-save-btn"
                accessibilityRole="button"
                disabled={accountSubmitting}
                onPress={onSave}
                style={[
                  modalStyles.btn,
                  {
                    borderColor: theme.colors.accent,
                    backgroundColor: theme.colors.accent,
                    opacity: accountSubmitting ? 0.6 : 1,
                  },
                ]}
              >
                <Icon name="Check" size={14} color={theme.colors.accentForeground} />
                <Text style={[modalStyles.btnText, { color: theme.colors.accentForeground }]}>
                  {accountSubmitting ? "保存中..." : editingAccountId ? "更新账号" : "保存账号"}
                </Text>
              </Pressable>
            </View>
          </View>
        </ScrollView>
      </Modal.Content>
    </Modal>
  );
}

const modalStyles = StyleSheet.create({ // 纯 RN 弹窗局部样式（全部引用 tokens.ts 常量，零硬编码 hex）
  scrollBody: {
    maxHeight: 560,
  },
  contentGap: {
    gap: PCC_SPACING.md,
    paddingBottom: PCC_SPACING.xs,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.xs,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  btn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  btnText: {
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
  twoColRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  stackCol: {
    flexDirection: "column",
    gap: 10,
  },
  colFlex: {
    flex: 1,
    minWidth: 200,
    gap: PCC_SPACING.xs,
  },
  colFull: {
    width: "100%",
    gap: PCC_SPACING.xs,
  },
  fieldGroup: {
    gap: PCC_SPACING.xs,
  },
  fieldLabel: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  hintTag: {
    fontSize: PCC_FONT_SIZE.caption,
  },
  mutedText: {
    fontSize: PCC_FONT_SIZE.body,
  },
  modeBox: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: 10,
    gap: PCC_SPACING.sm,
  },
  noticeBox: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.sm,
  },
  errorBox: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    padding: PCC_SPACING.sm,
  },
  errorText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
});
