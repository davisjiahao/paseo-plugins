import { useEffect, useMemo, type RefObject } from "react"; // 引入副作用、记忆化与引用类型以支持补全凭据自动聚焦
import { Pressable, StyleSheet, Text, View, type TextInput as NativeTextInput } from "react-native"; // 引入纯 RN 布局与原生输入框引用类型
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题色板类型
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 Modal、ScrollView、TextInput 与 Lucide 图标
import {
  isLoopbackUrl,
  type ProviderCredentialMode,
  type ProviderOAuthId,
  type ProviderPathMode,
  type ProviderPresetEntry,
  type ProviderPresetVariant,
} from "../../../shared/provider-presets"; // 引入环回判断与预设目录类型
import type { ProviderModelMetadata } from "../../../shared/rpc"; // 引入逐模型元数据契约
import { derivePccTheme } from "../../shell/theme-derive"; // 引入 T01 亮/暗派生色引擎
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "../../shell/tokens"; // 引入全局统一设计 Token
import { ProviderModelsSection } from "./ProviderModelsSection"; // 复用模型发现与手填元数据组件
import { ProviderPresetPicker } from "./ProviderPresetPicker"; // 复用同页预设选择器与下钻组件
import {
  formatCredentialModeLabel,
  formatPathModeLabel,
  formatProtocolLabel,
  type AccountEditorState,
  type ManualModelMetadataInput,
} from "./providerPresetHelpers"; // 复用纯前端格式化与状态类型

// 改动原因：T02 升级 AccountFormModal，使用 Modal.Content scrollable={false} + Flex 单滚体与固定底栏彻底消除双重滚动与固定高度截断，接入 theme-derive.ts 与宿主 TextInput；影响范围：client/tabs/providers/

type ProviderProtocol = "openai_chat" | "openai_responses" | "anthropic_messages" | "gemini";

const PROTOCOL_OPTIONS: readonly { value: ProviderProtocol; label: string }[] = [
  { value: "openai_chat", label: "OpenAI Chat" },
  { value: "openai_responses", label: "OpenAI Responses" },
  { value: "anthropic_messages", label: "Anthropic Messages" },
  { value: "gemini", label: "Gemini Generate" },
];

const PATH_MODE_OPTIONS: readonly { value: ProviderPathMode; label: string }[] = [
  { value: "legacy", label: "标准前缀 (/v1)" },
  { value: "base-relative", label: "完整 API 根" },
];

const CREDENTIAL_MODE_OPTIONS: readonly { value: ProviderCredentialMode; label: string }[] = [
  { value: "protocol-default", label: "协议默认" },
  { value: "bearer", label: "Bearer Token" },
  { value: "loopback-none", label: "环回免 Key" },
];

export interface AccountFormModalProps {
  readonly open: boolean;
  readonly theme: PluginTheme;
  readonly isWideForm: boolean;
  readonly editingAccountId: string | null;
  readonly editingNeedsCredentials: boolean;
  readonly targetChangedWhileEditing: boolean;
  readonly editorState: AccountEditorState;
  readonly apiKeyInputRef: RefObject<NativeTextInput | null>;
  readonly discoveredModels: ProviderModelMetadata[] | null;
  readonly discoveryTruncated: boolean;
  readonly discovering: boolean;
  readonly discoveryError: string | null;
  readonly accountFormError: string | null;
  readonly accountSubmitting: boolean;
  readonly oauthBusy?: boolean;
  readonly onSelectVariant: (provider: ProviderPresetEntry, variant: ProviderPresetVariant) => void;
  readonly onSelectRestrictedOnly: (provider: ProviderPresetEntry) => void;
  readonly onSelectCustom: () => void;
  readonly onStartOAuth: (oauthProvider: ProviderOAuthId) => void;
  readonly onChangeLabel: (label: string) => void;
  readonly onChangeApiKey: (apiKey: string) => void;
  readonly onChangeBaseUrl: (baseUrl: string) => void;
  readonly onChangeProtocol: (protocol: ProviderProtocol) => void;
  readonly onChangePathMode: (pathMode: ProviderPathMode) => void;
  readonly onChangeCredentialMode: (credentialMode: ProviderCredentialMode) => void;
  readonly onChangeModelsText: (modelsText: string) => void;
  readonly onTriggerDiscovery: () => void;
  readonly onToggleModel: (model: ProviderModelMetadata, selected: boolean) => void;
  readonly onToggleManualOpen: (open?: boolean) => void;
  readonly onChangeManualDraft: (next: ManualModelMetadataInput) => void;
  readonly onApplyManualDraft: () => void;
  readonly onEditModelMetadata: (modelId: string) => void;
  readonly onSave: () => void;
  readonly onClose: () => void;
}

export function AccountFormModal({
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
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const { draft: formDraft, manualOpen, manualDraft, manualError } = editorState;

  useEffect(() => { // 待补凭据模式打开弹窗时自动将焦点定位到 API Key 输入框
    if (!open || !editingNeedsCredentials) return;
    const timer = globalThis.setTimeout(() => {
      apiKeyInputRef.current?.focus();
    }, 30);
    return () => {
      globalThis.clearTimeout(timer);
    };
  }, [apiKeyInputRef, editingNeedsCredentials, open]);

  if (!open) return null;

  const loopbackInvalid =
    formDraft.credentialMode === "loopback-none" &&
    Boolean(formDraft.baseUrl.trim()) &&
    !isLoopbackUrl(formDraft.baseUrl);

  return (
    <Modal
      title={editingAccountId ? `编辑上游账号 (${editingAccountId})` : "新增上游账号 / Provider"}
      icon={<Icon name="KeyRound" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !accountSubmitting) {
          onClose();
        }
      }}
    >
      <Modal.Content
        scrollable={false}
        style={[modalStyles.modalContent, { backgroundColor: theme.colors.surface0 }]}
      >
        <View testID="pcc-account-modal" style={modalStyles.flexBody}>
          <ScrollView style={modalStyles.scrollArea} contentContainerStyle={modalStyles.contentGap}>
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
                    {
                      borderColor: derived.borderSubtle,
                      color: theme.colors.foreground,
                      backgroundColor: theme.colors.surface1,
                    },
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
                      borderColor: derived.borderSubtle,
                      color: theme.colors.foreground,
                      backgroundColor:
                        formDraft.credentialMode === "loopback-none"
                          ? theme.colors.surface2
                          : theme.colors.surface1,
                      opacity: formDraft.credentialMode === "loopback-none" ? 0.68 : 1,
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
                  {
                    borderColor: derived.borderSubtle,
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                  },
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

            <View
              style={[
                modalStyles.modeBox,
                { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
              ]}
            >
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
                      style={({ pressed }) => [
                        modalStyles.optionChip,
                        {
                          borderColor: active ? theme.colors.accent : derived.borderSubtle,
                          backgroundColor: active
                            ? derived.tintAccent
                            : pressed
                              ? derived.surfaceHover
                              : theme.colors.surface0,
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
                          style={({ pressed }) => [
                            modalStyles.optionChip,
                            {
                              borderColor: active ? theme.colors.accent : derived.borderSubtle,
                              backgroundColor: active
                                ? derived.tintAccent
                                : pressed
                                  ? derived.surfaceHover
                                  : theme.colors.surface0,
                            },
                          ]}
                        >
                          <Text
                            style={[modalStyles.btnText, { color: active ? theme.colors.accent : theme.colors.foreground }]}
                          >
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
                          style={({ pressed }) => [
                            modalStyles.optionChip,
                            {
                              borderColor: active ? theme.colors.accent : derived.borderSubtle,
                              backgroundColor: active
                                ? derived.tintAccent
                                : pressed
                                  ? derived.surfaceHover
                                  : theme.colors.surface0,
                            },
                          ]}
                        >
                          <Text
                            style={[modalStyles.btnText, { color: active ? theme.colors.accent : theme.colors.foreground }]}
                          >
                            {opt.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              </View>
            </View>

            {formDraft.credentialMode === "loopback-none" ? (
              <View
                testID="pcc-account-loopback-notice"
                style={[
                  modalStyles.noticeBox,
                  {
                    backgroundColor: loopbackInvalid ? derived.tintWarning : theme.colors.surface2,
                  },
                ]}
              >
                <Text
                  style={[
                    modalStyles.mutedText,
                    {
                      color: loopbackInvalid ? theme.colors.statusWarning : theme.colors.foregroundMuted,
                    },
                  ]}
                >
                  {!loopbackInvalid
                    ? "环回无凭据直连：保存、探测与推理均不读写 Vault，也不发送任何认证头。"
                    : "警告：环回无凭据模式仅支持 localhost / 127.0.0.1 / ::1 地址，请修改地址或改用凭据模式。"}
                </Text>
              </View>
            ) : null}

            {targetChangedWhileEditing && formDraft.credentialMode !== "loopback-none" ? (
              <View
                testID="pcc-account-rekey-warning"
                style={[modalStyles.noticeBox, { backgroundColor: derived.tintWarning }]}
              >
                <Text style={[modalStyles.mutedText, { color: theme.colors.statusWarning }]}>
                  已修改上游目标（URL / 协议 / 路径或鉴权模式），保存前须重新输入 API Key，不会复用原 Vault 密钥。
                </Text>
              </View>
            ) : null}

            {accountFormError ? (
              <View
                testID="pcc-account-form-error"
                accessibilityRole="alert"
                style={[modalStyles.errorBox, { backgroundColor: derived.tintDanger }]}
              >
                <Text style={[modalStyles.errorText, { color: theme.colors.statusDanger }]}>{accountFormError}</Text>
              </View>
            ) : null}
          </ScrollView>

          {/* 固定底栏：单滚动体之外稳定可见 */}
          <View
            style={[
              modalStyles.footerRow,
              {
                borderTopColor: derived.borderSubtle,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          >
            <Text numberOfLines={1} style={[modalStyles.footerMeta, { color: theme.colors.foregroundMuted }]}>
              {formatProtocolLabel(formDraft.protocol)} · {formatPathModeLabel(formDraft.pathMode)} ·{" "}
              {formatCredentialModeLabel(formDraft.credentialMode)}
            </Text>
            <View style={modalStyles.actionRow}>
              <Pressable
                testID="pcc-account-form-cancel-btn"
                accessibilityRole="button"
                disabled={accountSubmitting}
                onPress={onClose}
                style={({ pressed }) => [
                  modalStyles.btn,
                  {
                    borderColor: derived.borderStrong,
                    backgroundColor: theme.colors.surface1,
                    opacity: accountSubmitting ? 0.5 : pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Text style={[modalStyles.btnText, { color: theme.colors.foreground }]}>取消</Text>
              </Pressable>

              <Pressable
                testID="pcc-account-save-btn"
                accessibilityRole="button"
                disabled={accountSubmitting}
                onPress={onSave}
                style={({ pressed }) => [
                  modalStyles.primaryBtn,
                  {
                    backgroundColor: theme.colors.accent,
                    opacity: accountSubmitting ? 0.6 : pressed ? 0.85 : 1,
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
  contentGap: {
    gap: PCC_SPACING.md,
    paddingBottom: PCC_SPACING.md,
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
    paddingTop: PCC_SPACING.md,
    borderTopWidth: 1,
  },
  footerMeta: {
    fontSize: PCC_FONT_SIZE.caption,
    flexShrink: 1,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  optionChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  btn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 32,
    paddingHorizontal: 12,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 32,
    paddingHorizontal: 14,
    borderRadius: PCC_RADIUS.control,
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
    lineHeight: 17,
  },
  modeBox: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  noticeBox: {
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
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
});
