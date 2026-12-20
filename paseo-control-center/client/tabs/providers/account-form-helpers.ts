import {
  isLoopbackUrl,
  validateProviderBaseUrl,
  type ProviderCredentialMode,
  type ProviderPathMode,
  type ProviderPresetProtocol,
} from "../../../shared/provider-presets"; // 引入共享 URL/环回校验与协议模式类型
import type { FieldValidator } from "../../shell/FormField"; // 引入统一表单域失焦校验器类型
import type { ParsedProviderPasteResult, ParsedProviderProtocol } from "../../shell/smart-paste-parsers"; // 引入供应商智能粘贴解析类型
import {
  formatSelectedModelIds,
  hasFormTargetChanged,
  parseSelectedModelIds,
  type AccountFormDraft,
  type AccountTargetBaseline,
} from "./providerPresetHelpers"; // 复用账号草稿与目标变更检测纯函数

// 改动原因：P2a 抽离新增/编辑供应商弹窗纯辅助逻辑（智能粘贴回填与撤销、FormField 失焦校验、probe_draft 安全入参、脏态判定与高级区展开策略）；影响范围：client/tabs/providers/

export interface ProbeDraftPayload { // 对齐 pcc.providers.probe_draft RPC 入参结构
  readonly protocol: ProviderPresetProtocol;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly accountId?: string;
  readonly pathMode: ProviderPathMode;
  readonly credentialMode: ProviderCredentialMode;
  readonly models?: string[];
}

export interface AccountPasteApplyResult { // 智能粘贴应用结果（含撤销快照与目标变化标志）
  readonly nextDraft: AccountFormDraft;
  readonly undoSnapshot: AccountFormDraft;
  readonly targetChanged: boolean;
  readonly filledFields: readonly string[];
  readonly warnings: readonly string[];
}

export function mapParsedPasteProtocol(
  protocol: ParsedProviderProtocol | undefined,
): ProviderPresetProtocol | undefined { // 将智能粘贴协议标识映射至表单内部 ProviderPresetProtocol 枚举
  switch (protocol) {
    case "openai-chat":
      return "openai_chat";
    case "openai-responses":
      return "openai_responses";
    case "anthropic":
      return "anthropic_messages";
    case "gemini":
      return "gemini";
    default:
      return undefined;
  }
}

export function formatPasteFieldLabel(field: string): string { // 将解析回填字段键映射为简明中文标签
  switch (field) {
    case "baseUrl":
      return "API URL";
    case "apiKey":
      return "API Key";
    case "protocol":
      return "协议";
    case "models":
      return "模型";
    default:
      return field;
  }
}

export function cloneAccountFormDraft(draft: AccountFormDraft): AccountFormDraft { // 深拷贝账号草稿以便粘贴撤销精确恢复
  return {
    ...draft,
    modelMetadataMap: { ...draft.modelMetadataMap },
    baselineMetadataIds: [...draft.baselineMetadataIds],
  };
}

export function applyParsedPasteToDraft(
  prevDraft: AccountFormDraft,
  parsed: ParsedProviderPasteResult,
): AccountPasteApplyResult { // 将 parseProviderPaste 结果合并回填至表单草稿并保留撤销快照
  const undoSnapshot = cloneAccountFormDraft(prevDraft);
  const mappedProtocol = mapParsedPasteProtocol(parsed.protocol);
  const nextProtocol = mappedProtocol ?? prevDraft.protocol;
  const nextBaseUrl = parsed.baseUrl ?? prevDraft.baseUrl;
  let nextCredentialMode = prevDraft.credentialMode;
  if (nextProtocol !== "anthropic_messages" && nextCredentialMode === "bearer") {
    nextCredentialMode = "protocol-default";
  }
  if (parsed.apiKey && nextCredentialMode === "loopback-none") {
    nextCredentialMode = "protocol-default";
  }

  const targetChanged =
    nextProtocol !== prevDraft.protocol ||
    nextBaseUrl.trim() !== prevDraft.baseUrl.trim() ||
    nextCredentialMode !== prevDraft.credentialMode;

  const existingModels = parseSelectedModelIds(prevDraft.modelsText);
  const incomingModels = parsed.models ?? [];
  const nextModelsText =
    incomingModels.length > 0
      ? formatSelectedModelIds([...incomingModels, ...existingModels])
      : prevDraft.modelsText;

  // 若目标变化且粘贴未包含新 Key，强制清空旧输入 Key 防止跨目标误提交
  const nextApiKey = parsed.apiKey ?? (targetChanged ? "" : prevDraft.apiKey);

  const nextDraft: AccountFormDraft = {
    ...prevDraft,
    presetId: targetChanged ? null : prevDraft.presetId,
    variantId: targetChanged ? null : prevDraft.variantId,
    protocol: nextProtocol,
    baseUrl: nextBaseUrl,
    credentialMode: nextCredentialMode,
    apiKey: nextApiKey,
    modelsText: nextModelsText,
    modelMetadataMap: targetChanged ? {} : prevDraft.modelMetadataMap,
    baselineMetadataIds: targetChanged ? [] : prevDraft.baselineMetadataIds,
  };

  return {
    nextDraft,
    undoSnapshot,
    targetChanged,
    filledFields: [...parsed.filledFields],
    warnings: [...parsed.warnings],
  };
}

export function mergeSampleModelsIntoDraft(
  draft: AccountFormDraft,
  sampleModels: readonly string[],
): AccountFormDraft { // 将探测返回的示例模型合入 modelsText（去重保序）
  if (sampleModels.length === 0) return draft;
  const current = parseSelectedModelIds(draft.modelsText);
  const merged = formatSelectedModelIds([...current, ...sampleModels]);
  if (merged === draft.modelsText) return draft;
  return {
    ...draft,
    modelsText: merged,
  };
}

export function isAccountFormDirty(
  draft: AccountFormDraft,
  initialDraft: AccountFormDraft,
): boolean { // 比较当前草稿与开窗基线是否产生未保存变更（驱动 DirtyCloseGuard）
  if (draft.label !== initialDraft.label) return true;
  if (draft.baseUrl !== initialDraft.baseUrl) return true;
  if (draft.apiKey !== initialDraft.apiKey) return true;
  if (draft.protocol !== initialDraft.protocol) return true;
  if (draft.pathMode !== initialDraft.pathMode) return true;
  if (draft.credentialMode !== initialDraft.credentialMode) return true;
  if (draft.modelsText !== initialDraft.modelsText) return true;
  if (draft.presetId !== initialDraft.presetId || draft.variantId !== initialDraft.variantId) return true;

  const curKeys = Object.keys(draft.modelMetadataMap);
  const initKeys = Object.keys(initialDraft.modelMetadataMap);
  if (curKeys.length !== initKeys.length) return true;
  for (const key of curKeys) {
    if (JSON.stringify(draft.modelMetadataMap[key]) !== JSON.stringify(initialDraft.modelMetadataMap[key])) {
      return true;
    }
  }
  return false;
}

export function hasManualDraftForOAuthSwitch(
  draft: AccountFormDraft,
  initialDraft: AccountFormDraft,
): boolean { // 判断用户是否已手填内容或修改表单，切入 OAuth 前需先经 DirtyGuardBanner 确认
  if (
    draft.apiKey.trim().length > 0 ||
    draft.label.trim() !== initialDraft.label.trim() ||
    draft.baseUrl.trim() !== initialDraft.baseUrl.trim() ||
    draft.modelsText.trim() !== initialDraft.modelsText.trim()
  ) {
    return true;
  }
  return isAccountFormDirty(draft, initialDraft);
}

export function createAccountLabelValidator(): FieldValidator<string> { // 账号名称失焦校验器
  return (value) => {
    const trimmed = value.trim();
    if (!trimmed) {
      return { status: "error", message: "请填写账号名称（如 openrouter-primary）。" };
    }
    if (trimmed.length > 80) {
      return { status: "warning", message: "账号名称较长，建议控制在 80 字符以内。" };
    }
    return { status: "valid" };
  };
}

export function createAccountBaseUrlValidator(
  credentialMode: ProviderCredentialMode,
): FieldValidator<string> { // Base URL 失焦校验器（复用共享 validateProviderBaseUrl 与环回约束）
  return (value) => {
    const trimmed = value.trim();
    if (!trimmed) {
      return { status: "error", message: "请填写上游 API Base URL。" };
    }
    const checked = validateProviderBaseUrl(trimmed);
    if (!checked.ok) {
      return { status: "error", message: checked.message };
    }
    if (credentialMode === "loopback-none" && !isLoopbackUrl(trimmed)) {
      return {
        status: "error",
        message: "环回免 Key 模式仅支持 localhost / 127.0.0.1 / ::1 地址。",
      };
    }
    return { status: "valid" };
  };
}

export function createAccountApiKeyValidator(params: {
  readonly editingAccountId: string | null;
  readonly editingNeedsCredentials: boolean;
  readonly targetChangedWhileEditing: boolean;
  readonly credentialMode: ProviderCredentialMode;
}): FieldValidator<string> { // API Key 失焦校验器（严格区分新增、待补凭据、换目标重填与同目标留空）
  return (value) => {
    if (params.credentialMode === "loopback-none") {
      return { status: "idle" };
    }
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      return { status: "valid" };
    }
    if (!params.editingAccountId) {
      return { status: "error", message: "新增账号须填写 API Key。" };
    }
    if (params.editingNeedsCredentials) {
      return { status: "error", message: "当前账号待补凭据，请填写 API Key。" };
    }
    if (params.targetChangedWhileEditing) {
      return { status: "error", message: "已更改上游目标，须重新输入 API Key。" };
    }
    return { status: "idle" };
  };
}

export function resolveInitialAdvancedExpanded(params: {
  readonly editingAccountId: string | null;
  readonly draft: AccountFormDraft;
}): boolean { // 开窗时决定高级连接设置默认折叠态：非默认路径/鉴权模式时自动展开，否则折叠保持界面清爽
  const { draft } = params;
  return draft.pathMode !== "legacy" || draft.credentialMode !== "protocol-default";
}

export function buildProbeDraftPayload(params: {
  readonly editingAccountId: string | null;
  readonly editingNeedsCredentials: boolean;
  readonly baseline: AccountTargetBaseline | null;
  readonly draft: AccountFormDraft;
}): { ok: true; payload: ProbeDraftPayload } | { ok: false; message: string } { // 校验并构建 pcc.providers.probe_draft 安全载荷（零落盘、同目标才传 accountId）
  const { editingAccountId, editingNeedsCredentials, baseline, draft } = params;
  const baseUrl = draft.baseUrl.trim();
  const apiKey = draft.apiKey.trim();

  if (!baseUrl) {
    return { ok: false, message: "请先填写上游 Base URL 再测试连接。" };
  }
  const urlCheck = validateProviderBaseUrl(baseUrl);
  if (!urlCheck.ok) {
    return { ok: false, message: urlCheck.message };
  }
  if (draft.credentialMode === "bearer" && draft.protocol !== "anthropic_messages") {
    return { ok: false, message: "Bearer 鉴权模式仅支持 Anthropic Messages 协议。" };
  }
  if (draft.credentialMode === "loopback-none" && !isLoopbackUrl(baseUrl)) {
    return {
      ok: false,
      message: "无凭据环回模式仅支持 localhost、127.0.0.1 或 ::1 地址。",
    };
  }

  const targetChanged = Boolean(editingAccountId && baseline && hasFormTargetChanged(baseline, draft));
  if (draft.credentialMode !== "loopback-none") {
    if (!editingAccountId && !apiKey) {
      return { ok: false, message: "请先填写 API Key 再测试连接。" };
    }
    if (editingAccountId && editingNeedsCredentials && !apiKey) {
      return { ok: false, message: "当前账号待补凭据，请先填写 API Key 再测试连接。" };
    }
    if (targetChanged && !apiKey) {
      return { ok: false, message: "已修改上游目标，测试连接前须重新输入 API Key。" };
    }
  }

  const models = parseSelectedModelIds(draft.modelsText);
  // 仅编辑态且未改目标、未改密钥时透传 accountId 遵循后端同目标安全复用
  const reuseAccountId =
    editingAccountId && !editingNeedsCredentials && !targetChanged && !apiKey ? editingAccountId : undefined;

  return {
    ok: true,
    payload: {
      protocol: draft.protocol,
      baseUrl,
      pathMode: draft.pathMode,
      credentialMode: draft.credentialMode,
      ...(reuseAccountId ? { accountId: reuseAccountId } : {}),
      ...(draft.credentialMode !== "loopback-none" && apiKey ? { apiKey } : {}),
      ...(models.length > 0 ? { models } : {}),
    },
  };
}
