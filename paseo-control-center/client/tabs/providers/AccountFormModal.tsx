import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react"; // 引入副作用、记忆化、引用与状态钩子
import { Pressable, StyleSheet, Text, View, type TextInput as NativeTextInput } from "react-native"; // 仅引入纯 RN 布局与原生输入框类型标注
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题色板类型
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui"; // 严格使用宿主 UI 套件组件
import {
  isLoopbackUrl,
  type ProviderCredentialMode,
  type ProviderOAuthId,
  type ProviderPathMode,
  type ProviderPresetEntry,
  type ProviderPresetVariant,
} from "../../../shared/provider-presets"; // 引入环回判断与预设目录类型
import type { ProviderModelMetadata } from "../../../shared/rpc"; // 引入逐模型元数据契约
import { FormField, SecretTextInput, useBlurThenLiveValidation } from "../../shell/FormField"; // 接入全站统一表单域、失焦即时校验与保险库安全密钥输入
import { parseProviderPaste } from "../../shell/smart-paste-parsers"; // 接入 cURL / JSON / .env 智能粘贴解析器
import { derivePccTheme } from "../../shell/theme-derive"; // 引入亮/暗派生色引擎（零静态 hex）
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "../../shell/tokens"; // 引入全局设计 Token
import { DirtyGuardBanner, useDirtyCloseGuard } from "../../shell/useDirtyCloseGuard"; // 接入统一未保存草稿关闭拦截器与行内横幅
import {
  applyParsedPasteToDraft,
  buildProbeDraftPayload,
  cloneAccountFormDraft,
  createAccountApiKeyValidator,
  createAccountBaseUrlValidator,
  createAccountLabelValidator,
  formatPasteFieldLabel,
  hasManualDraftForOAuthSwitch,
  isAccountFormDirty,
  resolveInitialAdvancedExpanded,
  type ProbeDraftPayload,
} from "./account-form-helpers"; // 引入 P2a 供应商弹窗纯辅助逻辑
import { ProviderModelsSection } from "./ProviderModelsSection"; // 复用模型发现与手填元数据组件
import { ProviderPresetPicker } from "./ProviderPresetPicker"; // 复用同页预设选择器与下钻组件
import {
  formatCredentialModeLabel,
  formatPathModeLabel,
  formatProtocolLabel,
  parseSelectedModelIds,
  type AccountEditorState,
  type AccountFormDraft,
  type AccountTargetBaseline,
  type ManualModelMetadataInput,
} from "./providerPresetHelpers"; // 复用纯前端格式化与状态类型

// 改动原因：P2a 深度升级 AccountFormModal，新增顶部智能粘贴自动填表与一键撤销、统一 FormField/SecretTextInput 失焦即时校验、可折叠高级连接设置摘要、底栏零落盘测试连接探针及 DirtyGuardBanner 关闭/切 OAuth 保护；影响范围：client/tabs/providers/

type ProviderProtocol = "openai_chat" | "openai_responses" | "anthropic_messages" | "gemini";

export interface AccountDraftProbeResult { // pcc.providers.probe_draft 返回结构
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly discoveredCount: number;
  readonly sampleModels: readonly string[];
  readonly errorCode?: string;
  readonly message?: string;
}

interface PasteFeedbackState { // 智能粘贴成功反馈（已填充字段与 URL 清洗告警）
  readonly format: string;
  readonly filledFields: readonly string[];
  readonly warnings: readonly string[];
}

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
  readonly editingBaseline: AccountTargetBaseline | null;
  readonly editingNeedsCredentials: boolean;
  readonly targetChangedWhileEditing: boolean;
  readonly editorState: AccountEditorState;
  readonly apiKeyInputRef: RefObject<NativeTextInput | null>;
  readonly discoveredModels: ProviderModelMetadata[] | null;
  readonly discoveredDisplayModels?: ProviderModelMetadata[] | null;
  readonly discoveryTruncated: boolean;
  readonly discovering: boolean;
  readonly discoveryError: string | null;
  readonly accountFormError: string | null;
  readonly accountSubmitting: boolean;
  readonly oauthBusy?: boolean;
  readonly onSelectVariant: (provider: ProviderPresetEntry, variant: ProviderPresetVariant) => void;
  readonly onSelectRestrictedOnly: (provider: ProviderPresetEntry) => void;
  readonly onSelectCustom: () => void;
  readonly onStartOAuth: (oauthProvider: ProviderOAuthId, suggestedLabel?: string) => void;
  readonly onApplyParsedPaste: (nextDraft: AccountFormDraft, targetChanged: boolean) => void;
  readonly onRestoreDraftSnapshot: (snapshot: AccountFormDraft) => void;
  readonly onApplySampleModels: (sampleModels: readonly string[]) => void;
  readonly onProbeDraft: (payload: ProbeDraftPayload) => Promise<AccountDraftProbeResult>;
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
  editingBaseline,
  editingNeedsCredentials,
  targetChangedWhileEditing,
  editorState,
  apiKeyInputRef,
  discoveredModels,
  discoveredDisplayModels,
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
  onApplyParsedPaste,
  onRestoreDraftSnapshot,
  onApplySampleModels,
  onProbeDraft,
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

  // 开窗基线与本地交互状态（严格经 prevOpenRef 仅在开窗跃迁重置，绝不在重渲染/输入/后台刷新时清草稿）
  const prevOpenRef = useRef(false);
  const [initialDraft, setInitialDraft] = useState<AccountFormDraft>(() => cloneAccountFormDraft(formDraft));
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteRaw, setPasteRaw] = useState("");
  const [pasteFeedback, setPasteFeedback] = useState<PasteFeedbackState | null>(null);
  const [pasteUndoSnapshot, setPasteUndoSnapshot] = useState<AccountFormDraft | null>(null);
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [advancedExpanded, setAdvancedExpanded] = useState(false);

  // 零落盘测试连接探针状态（带单调序号防乱序与跨目标陈旧回写）
  const probeSeqRef = useRef(0);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<AccountDraftProbeResult | null>(null);

  const labelValidator = useMemo(() => createAccountLabelValidator(), []);
  const baseUrlValidator = useMemo(
    () => createAccountBaseUrlValidator(formDraft.credentialMode),
    [formDraft.credentialMode],
  );
  const apiKeyValidator = useMemo(
    () =>
      createAccountApiKeyValidator({
        editingAccountId,
        editingNeedsCredentials,
        targetChangedWhileEditing,
        credentialMode: formDraft.credentialMode,
      }),
    [editingAccountId, editingNeedsCredentials, formDraft.credentialMode, targetChangedWhileEditing],
  );

  const labelValidation = useBlurThenLiveValidation(formDraft.label, labelValidator);
  const baseUrlValidation = useBlurThenLiveValidation(formDraft.baseUrl, baseUrlValidator);
  const apiKeyValidation = useBlurThenLiveValidation(formDraft.apiKey, apiKeyValidator);

  const isDirty = useMemo(() => isAccountFormDirty(formDraft, initialDraft), [formDraft, initialDraft]);
  const dirtyGuard = useDirtyCloseGuard({
    isDirty,
    onConfirmClose: onClose,
  });

  // 严格仅在 !prevOpen && open 开窗跃迁时初始化局部状态，重渲染/后台刷新/输入期间绝不重置草稿
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!wasOpen && open) {
      setInitialDraft(cloneAccountFormDraft(formDraft));
      setPasteOpen(false);
      setPasteRaw("");
      setPasteFeedback(null);
      setPasteUndoSnapshot(null);
      setPasteError(null);
      probeSeqRef.current += 1;
      setProbing(false);
      setProbeResult(null);
      setAdvancedExpanded(resolveInitialAdvancedExpanded({ editingAccountId, draft: formDraft }));
      labelValidation.reset();
      baseUrlValidation.reset();
      apiKeyValidation.reset();
      dirtyGuard.resetGuard();
    } else if (wasOpen && !open) {
      probeSeqRef.current += 1;
      setProbing(false);
    }
    // 仅追踪 open 跃迁；开窗瞬间读取最新 formDraft/editingAccountId 并保持校验/护栏引用稳定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 关键目标字段或密钥变动时作废旧探测结果，避免旧结果误导当前草稿
  useEffect(() => {
    if (!open) return;
    probeSeqRef.current += 1;
    setProbing(false);
    setProbeResult(null);
  }, [
    open,
    formDraft.baseUrl,
    formDraft.protocol,
    formDraft.pathMode,
    formDraft.credentialMode,
    formDraft.apiKey,
  ]);

  const loopbackInvalid =
    formDraft.credentialMode === "loopback-none" &&
    Boolean(formDraft.baseUrl.trim()) &&
    !isLoopbackUrl(formDraft.baseUrl);

  // 出现环回配置冲突或换目标重输提示时自动展开高级连接设置，避免遮挡排障
  useEffect(() => {
    if (open && (loopbackInvalid || targetChangedWhileEditing)) {
      setAdvancedExpanded(true);
    }
  }, [loopbackInvalid, open, targetChangedWhileEditing]);

  useEffect(() => { // 待补凭据模式打开弹窗时自动将焦点定位到 API Key 输入框
    if (!open || !editingNeedsCredentials) return;
    const timer = globalThis.setTimeout(() => {
      apiKeyInputRef.current?.focus();
    }, 30);
    return () => {
      globalThis.clearTimeout(timer);
    };
  }, [apiKeyInputRef, editingNeedsCredentials, open]);

  const handleApplyPaste = useCallback(() => {
    const trimmed = pasteRaw.trim();
    if (!trimmed) {
      setPasteError("请先粘贴 cURL 命令、JSON 配置或 .env 片段。");
      return;
    }
    const parsed = parseProviderPaste(trimmed);
    if (!parsed.detected) {
      setPasteError(
        parsed.warnings.length > 0
          ? parsed.warnings.join("；")
          : "未识别出有效的 Base URL、API Key、协议或模型，请检查粘贴格式（支持 cURL / JSON / .env）。",
      );
      return;
    }
    const applied = applyParsedPasteToDraft(formDraft, parsed);
    setPasteUndoSnapshot(applied.undoSnapshot);
    setPasteFeedback({
      format: parsed.format.toUpperCase(),
      filledFields: applied.filledFields,
      warnings: applied.warnings,
    });
    setPasteError(null);
    onApplyParsedPaste(applied.nextDraft, applied.targetChanged);
    if (applied.nextDraft.baseUrl) {
      baseUrlValidation.handleChange(applied.nextDraft.baseUrl);
    }
    if (applied.nextDraft.apiKey) {
      apiKeyValidation.handleChange(applied.nextDraft.apiKey);
    }
  }, [apiKeyValidation, baseUrlValidation, formDraft, onApplyParsedPaste, pasteRaw]);

  const handleUndoPaste = useCallback(() => {
    if (!pasteUndoSnapshot) return;
    onRestoreDraftSnapshot(pasteUndoSnapshot);
    setPasteUndoSnapshot(null);
    setPasteFeedback(null);
    setPasteError(null);
  }, [onRestoreDraftSnapshot, pasteUndoSnapshot]);

  const handleProbeConnection = useCallback(async () => {
    const built = buildProbeDraftPayload({
      editingAccountId,
      editingNeedsCredentials,
      baseline: editingBaseline,
      draft: formDraft,
    });
    if (!built.ok) {
      baseUrlValidation.validateNow(formDraft.baseUrl);
      apiKeyValidation.validateNow(formDraft.apiKey);
      setProbeResult({
        ok: false,
        latencyMs: 0,
        discoveredCount: 0,
        sampleModels: [],
        errorCode: "INVALID_DRAFT",
        message: built.message,
      });
      return;
    }

    const seq = ++probeSeqRef.current;
    setProbing(true);
    setProbeResult(null);
    try {
      const res = await onProbeDraft(built.payload);
      if (probeSeqRef.current !== seq) return;
      setProbeResult(res);
    } catch (err) {
      if (probeSeqRef.current !== seq) return;
      setProbeResult({
        ok: false,
        latencyMs: 0,
        discoveredCount: 0,
        sampleModels: [],
        errorCode: "PROBE_ERROR",
        message: err instanceof Error ? err.message : "连通性探测失败",
      });
    } finally {
      if (probeSeqRef.current === seq) {
        setProbing(false);
      }
    }
  }, [
    apiKeyValidation,
    baseUrlValidation,
    editingAccountId,
    editingBaseline,
    editingNeedsCredentials,
    formDraft,
    onProbeDraft,
  ]);

  const handleRequestStartOAuth = useCallback(
    (oauthProvider: ProviderOAuthId) => {
      const suggestedLabel = formDraft.label.trim() || undefined;
      if (hasManualDraftForOAuthSwitch(formDraft, initialDraft)) {
        dirtyGuard.requestClose({
          prompt: "切换 OAuth 将清空当前表单，确认放弃未保存改动并继续授权吗？",
          onConfirm: () => onStartOAuth(oauthProvider, suggestedLabel),
        });
        return;
      }
      onStartOAuth(oauthProvider, suggestedLabel);
    },
    [dirtyGuard, formDraft, initialDraft, onStartOAuth],
  );

  const handleSaveWithValidation = useCallback(() => {
    labelValidation.validateNow(formDraft.label);
    baseUrlValidation.validateNow(formDraft.baseUrl);
    apiKeyValidation.validateNow(formDraft.apiKey);
    onSave();
  }, [apiKeyValidation, baseUrlValidation, formDraft.apiKey, formDraft.baseUrl, formDraft.label, labelValidation, onSave]);

  if (!open) return null;

  const isVaultPlaceholder = Boolean(
    editingAccountId &&
      !editingNeedsCredentials &&
      !targetChangedWhileEditing &&
      formDraft.credentialMode !== "loopback-none",
  );
  const apiKeyRequired =
    formDraft.credentialMode !== "loopback-none" &&
    (!editingAccountId || editingNeedsCredentials || targetChangedWhileEditing);

  const currentModelIds = parseSelectedModelIds(formDraft.modelsText);
  const newProbeSampleModels =
    probeResult?.ok && probeResult.sampleModels.length > 0
      ? probeResult.sampleModels.filter((m) => !currentModelIds.includes(m))
      : [];

  const advancedSummary = `${formatProtocolLabel(formDraft.protocol)} · ${formatPathModeLabel(formDraft.pathMode)} · ${formatCredentialModeLabel(formDraft.credentialMode)}`;

  return (
    <Modal
      title={editingAccountId ? `编辑上游账号 (${editingAccountId})` : "新增上游账号 / Provider"}
      icon={<Icon name="KeyRound" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !accountSubmitting) {
          dirtyGuard.requestClose();
        }
      }}
    >
      <Modal.Content
        scrollable={false}
        style={[modalStyles.modalContent, { backgroundColor: theme.colors.surface0 }]}
      >
        <View testID="pcc-account-modal" style={modalStyles.flexBody}>
          <ScrollView style={modalStyles.scrollArea} contentContainerStyle={modalStyles.contentGap}>
            {/* 1. 顶部智能粘贴自动填表条（cURL / JSON / .env + 撤销） */}
            <View
              style={[
                modalStyles.pasteCard,
                { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
              ]}
            >
              <View style={modalStyles.rowBetween}>
                <Pressable
                  testID="pcc-account-paste-toggle-btn"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: pasteOpen }}
                  onPress={() => setPasteOpen((prev) => !prev)}
                  style={modalStyles.pasteToggleTrigger}
                >
                  <Icon name="ClipboardPaste" size={14} color={theme.colors.accent} />
                  <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                    粘贴 cURL / JSON / .env 自动填表
                  </Text>
                  <Icon
                    name={pasteOpen ? "ChevronUp" : "ChevronDown"}
                    size={13}
                    color={theme.colors.foregroundMuted}
                  />
                </Pressable>

                {pasteUndoSnapshot ? (
                  <Pressable
                    testID="pcc-account-paste-undo-btn"
                    accessibilityRole="button"
                    onPress={handleUndoPaste}
                    style={({ pressed }) => [
                      modalStyles.miniPillBtn,
                      {
                        borderColor: derived.borderStrong,
                        backgroundColor: theme.colors.surface0,
                        opacity: pressed ? 0.78 : 1,
                      },
                    ]}
                  >
                    <Icon name="Undo2" size={12} color={theme.colors.foreground} />
                    <Text style={[modalStyles.miniBtnText, { color: theme.colors.foreground }]}>撤销粘贴</Text>
                  </Pressable>
                ) : null}
              </View>

              {pasteOpen ? (
                <View style={modalStyles.pasteBody}>
                  <TextInput
                    testID="pcc-account-paste-input"
                    value={pasteRaw}
                    onChangeText={(text) => {
                      setPasteRaw(text);
                      if (pasteError) setPasteError(null);
                    }}
                    multiline
                    numberOfLines={3}
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder={'粘贴 cURL 命令、{"baseUrl","apiKey","model"} JSON 或 OPENAI_BASE_URL=... .env 片段'}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      modalStyles.pasteInput,
                      {
                        borderColor: derived.borderSubtle,
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface0,
                      },
                    ]}
                  />
                  <View style={modalStyles.rowBetween}>
                    <Text style={[modalStyles.hintTag, { color: theme.colors.foregroundMuted }]}>
                      纯本地解析，自动剥离 URL 中的 ?query 与 #fragment
                    </Text>
                    <View style={modalStyles.actionRow}>
                      {pasteRaw.length > 0 ? (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => {
                            setPasteRaw("");
                            setPasteError(null);
                          }}
                          style={[
                            modalStyles.miniPillBtn,
                            { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
                          ]}
                        >
                          <Text style={[modalStyles.miniBtnText, { color: theme.colors.foregroundMuted }]}>清空</Text>
                        </Pressable>
                      ) : null}
                      <Pressable
                        testID="pcc-account-paste-apply-btn"
                        accessibilityRole="button"
                        onPress={handleApplyPaste}
                        style={({ pressed }) => [
                          modalStyles.miniAccentBtn,
                          { backgroundColor: derived.tintAccent, opacity: pressed ? 0.8 : 1 },
                        ]}
                      >
                        <Icon name="Sparkles" size={12} color={theme.colors.accent} />
                        <Text style={[modalStyles.miniBtnText, { color: theme.colors.accent }]}>解析并回填</Text>
                      </Pressable>
                    </View>
                  </View>
                </View>
              ) : null}

              {pasteError ? (
                <View
                  testID="pcc-account-paste-error"
                  accessibilityRole="alert"
                  style={[modalStyles.inlineBanner, { backgroundColor: derived.tintDanger }]}
                >
                  <Text style={[modalStyles.hintTag, { color: theme.colors.statusDanger }]}>{pasteError}</Text>
                </View>
              ) : null}

              {pasteFeedback ? (
                <View testID="pcc-account-paste-feedback" style={modalStyles.pasteFeedbackWrap}>
                  <View style={modalStyles.actionRow}>
                    <View style={[modalStyles.pillBadge, { backgroundColor: derived.tintSuccess }]}>
                      <Text style={[modalStyles.pillBadgeText, { color: theme.colors.statusSuccess }]}>
                        已识别 {pasteFeedback.format}
                      </Text>
                    </View>
                    {pasteFeedback.filledFields.map((field) => (
                      <View
                        key={field}
                        style={[modalStyles.pillBadge, { backgroundColor: derived.tintAccent }]}
                      >
                        <Text style={[modalStyles.pillBadgeText, { color: theme.colors.accent }]}>
                          已填 {formatPasteFieldLabel(field)}
                        </Text>
                      </View>
                    ))}
                  </View>
                  {pasteFeedback.warnings.length > 0 ? (
                    <View style={[modalStyles.inlineBanner, { backgroundColor: derived.tintWarning }]}>
                      <Text style={[modalStyles.hintTag, { color: theme.colors.statusWarning }]}>
                        {pasteFeedback.warnings.join("；")}
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>

            {/* 2. 供应商预设选择器（切入 OAuth 时走未保存草稿确认拦截） */}
            <ProviderPresetPicker
              theme={theme}
              selectedPresetId={formDraft.presetId}
              selectedVariantId={formDraft.variantId}
              onSelectVariant={onSelectVariant}
              onSelectRestrictedOnly={onSelectRestrictedOnly}
              onSelectCustom={onSelectCustom}
              onStartOAuth={handleRequestStartOAuth}
              oauthBusy={oauthBusy}
            />

            {/* 3. 核心表单字段：统一 FormField + SecretTextInput + 失焦即时校验 */}
            <View style={isWideForm ? modalStyles.twoColRow : modalStyles.stackCol}>
              <View style={isWideForm ? modalStyles.colFlex : modalStyles.colFull}>
                <FormField
                  testID="pcc-account-label-field"
                  theme={theme}
                  label="账号名称"
                  required
                  status={labelValidation.status}
                  message={labelValidation.message}
                >
                  <TextInput
                    testID="pcc-account-label-input"
                    value={formDraft.label}
                    onChangeText={(text) => {
                      onChangeLabel(text);
                      labelValidation.handleChange(text);
                    }}
                    onBlur={() => labelValidation.handleBlur(formDraft.label)}
                    placeholder="账号名称（如 openrouter-primary）"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      modalStyles.input,
                      {
                        borderColor:
                          labelValidation.status === "error"
                            ? theme.colors.statusDanger
                            : labelValidation.status === "valid"
                              ? theme.colors.statusSuccess
                              : derived.borderSubtle,
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  />
                </FormField>
              </View>

              <View style={isWideForm ? modalStyles.colFlex : modalStyles.colFull}>
                <FormField
                  testID="pcc-account-apikey-field"
                  theme={theme}
                  label="API Key"
                  required={apiKeyRequired}
                  status={apiKeyValidation.status}
                  message={apiKeyValidation.message}
                  rightAccessory={
                    <Text style={[modalStyles.hintTag, { color: theme.colors.foregroundMuted }]}>
                      {formDraft.credentialMode === "loopback-none" ? "环回免 Key" : "Vault 托管"}
                    </Text>
                  }
                >
                  <SecretTextInput
                    testID="pcc-account-apikey-input"
                    theme={theme}
                    inputRef={apiKeyInputRef}
                    value={formDraft.credentialMode === "loopback-none" ? "" : formDraft.apiKey}
                    editable={formDraft.credentialMode !== "loopback-none" && !accountSubmitting}
                    vaultPlaceholder={isVaultPlaceholder}
                    status={apiKeyValidation.status}
                    onChangeText={(text) => {
                      onChangeApiKey(text);
                      apiKeyValidation.handleChange(text);
                    }}
                    onBlur={() => apiKeyValidation.handleBlur(formDraft.apiKey)}
                    placeholder={
                      formDraft.credentialMode === "loopback-none"
                        ? "本机环回无凭据模式（无需 API Key）"
                        : editingNeedsCredentials
                          ? "填写 API Key"
                          : isVaultPlaceholder
                            ? "已存保险库 · 留空保持不变"
                            : "API Key（仅写入 0600 SecretsVault，界面不留存）"
                    }
                  />
                </FormField>
              </View>
            </View>

            <FormField
              testID="pcc-account-baseurl-field"
              theme={theme}
              label="API URL"
              required
              status={baseUrlValidation.status}
              message={baseUrlValidation.message}
              rightAccessory={<Text style={[modalStyles.hintTag, { color: theme.colors.foregroundMuted }]}>可编辑</Text>}
            >
              <TextInput
                testID="pcc-account-baseurl-input"
                value={formDraft.baseUrl}
                onChangeText={(text) => {
                  onChangeBaseUrl(text);
                  baseUrlValidation.handleChange(text);
                }}
                onBlur={() => baseUrlValidation.handleBlur(formDraft.baseUrl)}
                placeholder="上游 Base URL（如 https://openrouter.ai/api/v1 或 http://127.0.0.1:11434/v1）"
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                style={[
                  modalStyles.input,
                  {
                    borderColor:
                      baseUrlValidation.status === "error"
                        ? theme.colors.statusDanger
                        : baseUrlValidation.status === "valid"
                          ? theme.colors.statusSuccess
                          : derived.borderSubtle,
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              />
            </FormField>

            {/* 4. 模型列表、发现与逐模型元数据手填 */}
            <ProviderModelsSection
              theme={theme}
              isWideForm={isWideForm}
              modelsText={formDraft.modelsText}
              modelMetadataMap={formDraft.modelMetadataMap}
              discoveredModels={discoveredModels}
              discoveredDisplayModels={discoveredDisplayModels}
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

            {/* 5. 低频高级连接设置可折叠分区（带实时摘要胶囊） */}
            <View
              style={[
                modalStyles.modeBox,
                { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
              ]}
            >
              <Pressable
                testID="pcc-account-advanced-toggle-btn"
                accessibilityRole="button"
                accessibilityState={{ expanded: advancedExpanded }}
                onPress={() => setAdvancedExpanded((prev) => !prev)}
                style={modalStyles.rowBetween}
              >
                <View style={modalStyles.actionRow}>
                  <Icon name="SlidersHorizontal" size={14} color={theme.colors.foregroundMuted} />
                  <Text style={[modalStyles.fieldLabel, { color: theme.colors.foreground }]}>高级连接设置</Text>
                  <View style={[modalStyles.pillBadge, { backgroundColor: theme.colors.surface2 }]}>
                    <Text
                      testID="pcc-account-advanced-summary"
                      numberOfLines={1}
                      style={[modalStyles.pillBadgeText, { color: theme.colors.foregroundMuted }]}
                    >
                      {advancedSummary}
                    </Text>
                  </View>
                </View>
                <Icon
                  name={advancedExpanded ? "ChevronUp" : "ChevronDown"}
                  size={14}
                  color={theme.colors.foregroundMuted}
                />
              </Pressable>

              {advancedExpanded ? (
                <View testID="pcc-account-advanced-body" style={modalStyles.advancedBody}>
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
                          <Text
                            style={[modalStyles.btnText, { color: active ? theme.colors.accent : theme.colors.foreground }]}
                          >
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
                                style={[
                                  modalStyles.btnText,
                                  { color: active ? theme.colors.accent : theme.colors.foreground },
                                ]}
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
                                style={[
                                  modalStyles.btnText,
                                  { color: active ? theme.colors.accent : theme.colors.foreground },
                                ]}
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
              ) : null}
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

            {/* 6. 零落盘探针实时结果内联胶囊（可一键带入示例模型） */}
            {probeResult ? (
              <View
                testID="pcc-account-probe-result"
                accessibilityRole={probeResult.ok ? "text" : "alert"}
                style={[
                  modalStyles.probeResultBox,
                  {
                    backgroundColor: probeResult.ok ? derived.tintSuccess : derived.tintDanger,
                  },
                ]}
              >
                <View style={modalStyles.rowBetween}>
                  <View style={modalStyles.probeTextRow}>
                    <Icon
                      name={probeResult.ok ? "CheckCircle2" : "XCircle"}
                      size={14}
                      color={probeResult.ok ? theme.colors.statusSuccess : theme.colors.statusDanger}
                    />
                    <Text
                      style={[
                        modalStyles.mutedText,
                        {
                          color: probeResult.ok ? theme.colors.statusSuccess : theme.colors.statusDanger,
                          fontWeight: PCC_FONT_WEIGHT.medium,
                          flexShrink: 1,
                        },
                      ]}
                    >
                      {probeResult.ok
                        ? `连通 · ${probeResult.latencyMs}ms · 检测到 ${probeResult.discoveredCount} 个模型`
                        : `${probeResult.errorCode ? `[${probeResult.errorCode}] ` : ""}${probeResult.message ?? "连接探测失败"}`}
                    </Text>
                  </View>

                  {probeResult.ok && newProbeSampleModels.length > 0 ? (
                    <Pressable
                      testID="pcc-account-probe-apply-models-btn"
                      accessibilityRole="button"
                      onPress={() => onApplySampleModels(newProbeSampleModels)}
                      style={({ pressed }) => [
                        modalStyles.miniPillBtn,
                        {
                          borderColor: theme.colors.statusSuccess,
                          backgroundColor: theme.colors.surface0,
                          opacity: pressed ? 0.8 : 1,
                        },
                      ]}
                    >
                      <Icon name="Plus" size={12} color={theme.colors.statusSuccess} />
                      <Text style={[modalStyles.miniBtnText, { color: theme.colors.statusSuccess }]}>
                        带入 {newProbeSampleModels.length} 个模型
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                {probeResult.ok && probeResult.sampleModels.length > 0 ? (
                  <Text numberOfLines={2} style={[modalStyles.hintTag, { color: theme.colors.foregroundMuted }]}>
                    示例模型：{probeResult.sampleModels.slice(0, 6).join(", ")}
                  </Text>
                ) : null}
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

          {/* 脏态关闭 / 切 OAuth 行内确认横幅（置于底栏上方，始终立即可见） */}
          {dirtyGuard.guardVisible ? (
            <View style={modalStyles.dirtyBannerWrap}>
              <DirtyGuardBanner
                testID="pcc-account-dirty-guard"
                theme={theme}
                visible={dirtyGuard.guardVisible}
                message={dirtyGuard.promptMessage}
                onContinue={dirtyGuard.continueEditing}
                onDiscard={dirtyGuard.discardAndClose}
              />
            </View>
          ) : null}

          {/* 固定底栏：左侧零落盘测试连接，右侧取消与保存 */}
          <View
            style={[
              modalStyles.footerRow,
              {
                borderTopColor: derived.borderSubtle,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          >
            <View style={modalStyles.actionRow}>
              <Pressable
                testID="pcc-account-probe-btn"
                accessibilityRole="button"
                disabled={probing || accountSubmitting}
                onPress={() => {
                  void handleProbeConnection();
                }}
                style={({ pressed }) => [
                  modalStyles.btn,
                  {
                    borderColor: theme.colors.accent,
                    backgroundColor: derived.tintAccent,
                    opacity: probing || accountSubmitting ? 0.55 : pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Icon name="Activity" size={13} color={theme.colors.accent} />
                <Text style={[modalStyles.btnText, { color: theme.colors.accent }]}>
                  {probing ? "探测中..." : "测试连接"}
                </Text>
              </Pressable>
            </View>

            <View style={modalStyles.actionRow}>
              <Pressable
                testID="pcc-account-form-cancel-btn"
                accessibilityRole="button"
                disabled={accountSubmitting}
                onPress={() => dirtyGuard.requestClose()}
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
                onPress={handleSaveWithValidation}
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
  pasteCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  pasteToggleTrigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  pasteBody: {
    gap: PCC_SPACING.sm,
  },
  pasteInput: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
    minHeight: 72,
    fontSize: PCC_FONT_SIZE.body,
    textAlignVertical: "top",
  },
  pasteFeedbackWrap: {
    gap: 6,
  },
  inlineBanner: {
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  pillBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: PCC_RADIUS.badge,
  },
  pillBadgeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  miniPillBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  miniAccentBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: PCC_RADIUS.control,
  },
  miniBtnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  dirtyBannerWrap: {
    paddingTop: PCC_SPACING.sm,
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
  advancedBody: {
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.xs,
  },
  noticeBox: {
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  probeResultBox: {
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4,
  },
  probeTextRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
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
