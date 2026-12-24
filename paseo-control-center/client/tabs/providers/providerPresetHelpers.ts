import {
  isLoopbackUrl,
  normalizeProviderBaseUrl,
  validateProviderBaseUrl,
  type ProviderCredentialMode,
  type ProviderPathMode,
  type ProviderPresetEntry,
  type ProviderPresetProtocol,
  type ProviderPresetVariant,
  type ProviderRestrictedCategory,
} from "../../../shared/provider-presets"; // 引入共享预设类型与纯校验函数（零 RN/DOM 依赖）
import type {
  ProviderModelCapabilities,
  ProviderModelMetadata,
  ProviderModelModality,
  ProviderModelReasoningEffort,
} from "../../../shared/rpc"; // 引入 PQS-02 逐模型元数据与推理档位共享契约类型

export const REASONING_EFFORT_ORDER: readonly ProviderModelReasoningEffort[] = [ // 统一 7 档思考强度规范序
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function normalizeReasoningEfforts( // 去重并按 canonical 顺序归一化推理档位列表；保留显式 []（已知无可选档位）与 undefined（未知）
  efforts: readonly ProviderModelReasoningEffort[] | undefined,
): ProviderModelReasoningEffort[] | undefined {
  if (efforts === undefined) return undefined;
  if (efforts.length === 0) return [];
  const present = new Set(efforts);
  const ordered = REASONING_EFFORT_ORDER.filter((level) => present.has(level));
  return ordered.length > 0 ? ordered : undefined;
}

const REASONING_EFFORT_SET = new Set<string>(REASONING_EFFORT_ORDER);

export function parseReasoningEffortsText( // 解析逗号/空白分隔的推理档位输入，显式保留非法 token 不吞错
  rawText: string,
):
  | { ok: true; efforts: ProviderModelReasoningEffort[] | undefined }
  | {
      ok: false;
      message: string;
      invalidTokens: string[];
      validEfforts: ProviderModelReasoningEffort[] | undefined;
    } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: true, efforts: undefined };
  const tokens = trimmed
    .split(/[\s,，]+/)
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  const validSet = new Set<ProviderModelReasoningEffort>();
  const invalidTokens: string[] = [];
  for (const token of tokens) {
    if (REASONING_EFFORT_SET.has(token)) {
      validSet.add(token as ProviderModelReasoningEffort);
    } else if (!invalidTokens.includes(token)) {
      invalidTokens.push(token);
    }
  }
  const validEfforts =
    validSet.size > 0
      ? REASONING_EFFORT_ORDER.filter((level) => validSet.has(level))
      : undefined;
  if (invalidTokens.length > 0) {
    return {
      ok: false,
      message: "推理档位仅支持 none/minimal/low/medium/high/xhigh/max，以逗号分隔。",
      invalidTokens,
      validEfforts,
    };
  }
  return { ok: true, efforts: validEfforts };
}

export function updateManualReasoningEffortsText( // 文本输入与勾选态单源同步：保留输入原串与非法 token，空串清空为 undefined
  draft: ManualModelMetadataInput,
  reasoningEffortsText: string,
): ManualModelMetadataInput {
  const parsed = parseReasoningEffortsText(reasoningEffortsText);
  return {
    ...draft,
    reasoningEffortsText,
    reasoningEfforts: parsed.ok ? parsed.efforts : parsed.validEfforts,
  };
}

export function toggleManualReasoningEffort( // 勾选档位与文本单源同步：若文本含非法 token 则原样保留在末尾等待校验报错
  draft: ManualModelMetadataInput,
  effort: ProviderModelReasoningEffort,
): ManualModelMetadataInput {
  const parsed = parseReasoningEffortsText(draft.reasoningEffortsText);
  const baseList = draft.reasoningEffortsText.trim()
    ? ((parsed.ok ? parsed.efforts : parsed.validEfforts) ?? [])
    : (draft.reasoningEfforts ?? []);
  const nextSet = new Set<ProviderModelReasoningEffort>(baseList);
  if (nextSet.has(effort)) nextSet.delete(effort);
  else nextSet.add(effort);
  const nextEfforts =
    nextSet.size > 0
      ? REASONING_EFFORT_ORDER.filter((level) => nextSet.has(level))
      : undefined;
  const validText = nextEfforts ? nextEfforts.join(", ") : "";
  if (!parsed.ok) {
    return {
      ...draft,
      reasoningEfforts: nextEfforts,
      reasoningEffortsText: [validText, ...parsed.invalidTokens].filter(Boolean).join(", "),
    };
  }
  return {
    ...draft,
    reasoningEfforts: nextEfforts,
    reasoningEffortsText: validText,
  };
}

// 改动原因：抽离 Providers 快配与 PQS-02 模型发现/元数据编辑的纯状态转换、异步旧回包守卫与安全校验逻辑；业务背景：支撑 PQS-01/02 同页预设、手动模型拉取、手填元数据限制、跨目标清空密钥与旧回包拦截并支持 Node TDD 单测；影响范围：client/tabs/providers/

export const POPULAR_PRESET_IDS: readonly string[] = [ // 常用高频供应商快捷入口（零网络纯本地常量）
  "openai",
  "anthropic",
  "google-gemini",
  "deepseek",
  "openrouter",
  "kimi",
  "zhipu-glm",
  "ollama",
  "lm-studio",
];

export interface AccountTargetBaseline { // 编辑已有账号时记录原始目标快照用于检测跨目标修改
  protocol: ProviderPresetProtocol;
  baseUrl: string;
  pathMode: ProviderPathMode;
  credentialMode: ProviderCredentialMode;
}

export interface AccountFormDraft { // Providers API Key / 预设账号统一表单草稿态
  presetId: string | null;
  variantId: string | null;
  label: string;
  protocol: ProviderPresetProtocol;
  baseUrl: string;
  pathMode: ProviderPathMode;
  credentialMode: ProviderCredentialMode;
  apiKey: string;
  modelsText: string;
  modelMetadataMap: Record<string, ProviderModelMetadata>; // 按模型 ID 索引的逐模型元数据（保留未改字段与手动补充）
  baselineMetadataIds: string[]; // 记录从既有账号加载的基线元数据 ID，切换协议/目标时自动清理未重填的旧基线
}

export interface VariantFilterState { // 多变体供应商按需下钻过滤维度
  region?: string;
  plan?: string;
  protocol?: ProviderPresetProtocol;
}

export interface AccountUpsertPayload { // 匹配 pcc.providers.upsert_account RPC 入参结构
  accountId?: string;
  label: string;
  protocol: ProviderPresetProtocol;
  baseUrl: string;
  pathMode: ProviderPathMode;
  credentialMode: ProviderCredentialMode;
  apiKey?: string;
  models: string[];
  modelMetadata: ProviderModelMetadata[];
}

export interface DiscoverModelsPayload { // 匹配 pcc.providers.discover_models RPC 入参结构
  protocol: ProviderPresetProtocol;
  baseUrl: string;
  pathMode: ProviderPathMode;
  credentialMode: ProviderCredentialMode;
  accountId?: string;
  apiKey?: string;
}

export interface ManualModelMetadataInput { // 手填模型与逐模型限制表单输入
  id: string;
  displayName: string;
  contextWindowText: string;
  maxInputTokensText: string;
  maxOutputTokensText: string;
  imageInput?: boolean;
  reasoning?: boolean;
  reasoningEffortsText: string;
  toolCalling?: boolean;
  inputModalities?: ProviderModelModality[];
  outputModalities?: ProviderModelModality[];
  reasoningEfforts?: ProviderModelReasoningEffort[];
}

export interface DiscoveryOperationHandle { // 异步模型拉取操作句柄（operationId + AbortSignal）
  id: number;
  signal: AbortSignal;
}

export interface DiscoveryRequestGuard { // 遵循 async-ui-stale-write-guard 的可取消/防旧回包控制器
  begin(): DiscoveryOperationHandle;
  invalidate(): void;
  isActive(handle: DiscoveryOperationHandle): boolean;
}

export function createDiscoveryRequestGuard(): DiscoveryRequestGuard { // 创建独立异步拉取请求守卫（每次恢复后校验 operationId 与 aborted）
  let currentId = 0;
  let activeController: AbortController | null = null;

  const abortCurrent = () => {
    if (activeController && !activeController.signal.aborted) {
      activeController.abort();
    }
    activeController = null;
  };

  return {
    begin(): DiscoveryOperationHandle {
      abortCurrent();
      currentId += 1;
      const controller = new AbortController();
      activeController = controller;
      return { id: currentId, signal: controller.signal };
    },
    invalidate(): void {
      currentId += 1;
      abortCurrent();
    },
    isActive(handle: DiscoveryOperationHandle): boolean {
      return handle.id === currentId && !handle.signal.aborted;
    },
  };
}

export function shouldCollapseRestrictedByDefault(provider: ProviderPresetEntry): boolean { // 有可用变体时默认折叠受限区避免挤走填写区，仅受限条目时直接展开
  return provider.variants.length > 0 && provider.restrictedEntries.length > 0;
}

export function createEmptyManualModelDraft(): ManualModelMetadataInput { // 生成空白手填模型限制表单草稿
  return {
    id: "",
    displayName: "",
    contextWindowText: "",
    maxInputTokensText: "",
    maxOutputTokensText: "",
    imageInput: undefined,
    reasoning: undefined,
    reasoningEffortsText: "",
    toolCalling: undefined,
    reasoningEfforts: undefined,
  };
}

export function createManualModelDraftFromMetadata( // 从原始已配置元数据回填手填模型草稿（严禁接收目录推断值）
  modelId: string,
  existing?: ProviderModelMetadata,
): ManualModelMetadataInput {
  const reasoningEfforts = normalizeReasoningEfforts(existing?.capabilities?.reasoningEfforts);
  return {
    id: modelId,
    displayName: existing?.displayName ?? "",
    contextWindowText: existing?.contextWindow !== undefined ? String(existing.contextWindow) : "",
    maxInputTokensText: existing?.maxInputTokens !== undefined ? String(existing.maxInputTokens) : "",
    maxOutputTokensText: existing?.maxOutputTokens !== undefined ? String(existing.maxOutputTokens) : "",
    imageInput: existing?.capabilities?.imageInput,
    reasoning: existing?.capabilities?.reasoning,
    reasoningEffortsText: reasoningEfforts ? reasoningEfforts.join(", ") : "",
    toolCalling: existing?.capabilities?.toolCalling,
    inputModalities: existing?.capabilities?.inputModalities
      ? [...existing.capabilities.inputModalities]
      : undefined,
    outputModalities: existing?.capabilities?.outputModalities
      ? [...existing.capabilities.outputModalities]
      : undefined,
    reasoningEfforts,
  };
}

export interface AccountEditorState { // 统一封装账号表单草稿与未应用手填模型面板状态（确保换目标时原子清理）
  draft: AccountFormDraft;
  manualOpen: boolean;
  manualDraft: ManualModelMetadataInput;
  manualError: string | null;
  manualPrefill?: ManualModelMetadataInput; // 保留打开时的原值，编辑过程中可能重新拉取到更完整的模型信息
  manualPrefilledUnmodified?: boolean; // 区分行/弹窗自动预填未修改态与用户真实手填态，避免未改动预填在保存时误提交
}

export function createEmptyAccountEditorState(): AccountEditorState { // 生成新建态空白账号编辑器状态
  return {
    draft: createEmptyAccountFormDraft(),
    manualOpen: false,
    manualDraft: createEmptyManualModelDraft(),
    manualError: null,
    manualPrefilledUnmodified: false,
  };
}

function areStringArraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const arrA = a ?? [];
  const arrB = b ?? [];
  if (arrA.length !== arrB.length) return false;
  for (let i = 0; i < arrA.length; i += 1) {
    if (arrA[i] !== arrB[i]) return false;
  }
  return true;
}

function areOptionalStringArraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameModelFieldsExceptEfforts(a: ManualModelMetadataInput, b: ManualModelMetadataInput): boolean {
  return (
    a.id === b.id &&
    a.displayName === b.displayName &&
    a.contextWindowText === b.contextWindowText &&
    a.maxInputTokensText === b.maxInputTokensText &&
    a.maxOutputTokensText === b.maxOutputTokensText &&
    a.imageInput === b.imageInput &&
    a.reasoning === b.reasoning &&
    a.toolCalling === b.toolCalling &&
    areStringArraysEqual(a.inputModalities, b.inputModalities) &&
    areStringArraysEqual(a.outputModalities, b.outputModalities)
  );
}

export function openManualModelEditorState( // 从行编辑或弹窗编辑自动打开并预填手填模型区，初始标为未修改态
  state: AccountEditorState,
  modelId: string,
  existing?: ProviderModelMetadata,
): AccountEditorState {
  const manualDraft = createManualModelDraftFromMetadata(modelId, existing);
  return {
    ...state,
    manualOpen: true,
    manualError: null,
    manualDraft,
    manualPrefill: manualDraft,
    manualPrefilledUnmodified: true,
  };
}

export function updateManualModelDraftInEditorState( // 更新手填模型输入：单源联动文本与勾选态，仅实质变化时解除未修改预填标记
  state: AccountEditorState,
  nextDraft: ManualModelMetadataInput,
): AccountEditorState {
  let syncedDraft = nextDraft;
  const textChanged = nextDraft.reasoningEffortsText !== state.manualDraft.reasoningEffortsText;
  const effortsChanged = !areOptionalStringArraysEqual(
    normalizeReasoningEfforts(nextDraft.reasoningEfforts),
    normalizeReasoningEfforts(state.manualDraft.reasoningEfforts),
  );
  if (textChanged && !effortsChanged) {
    syncedDraft = updateManualReasoningEffortsText(nextDraft, nextDraft.reasoningEffortsText);
  } else if (effortsChanged && !textChanged) {
    const normalized = normalizeReasoningEfforts(nextDraft.reasoningEfforts);
    syncedDraft = {
      ...nextDraft,
      reasoningEfforts: normalized,
      reasoningEffortsText: normalized ? normalized.join(", ") : "",
    };
  }
  // 仅比较合法输入的实际档位。非法文本即使合法子集未变也必须进入保存校验。
  const original = state.manualPrefill;
  const unchanged = original !== undefined &&
    sameModelFieldsExceptEfforts(original, syncedDraft) &&
    parseReasoningEffortsText(syncedDraft.reasoningEffortsText).ok &&
    areOptionalStringArraysEqual(original.reasoningEfforts, normalizeReasoningEfforts(syncedDraft.reasoningEfforts));
  return {
    ...state,
    manualDraft: syncedDraft,
    manualError: state.manualError ? null : state.manualError,
    manualPrefilledUnmodified: unchanged,
  };
}

export function toggleDiscoveredModelInEditorState( // 勾选/取消发现模型：取消当前手填同 ID 时同步清理其待应用态，避免误清其他 ID
  state: AccountEditorState,
  model: ProviderModelMetadata,
  selected: boolean,
): AccountEditorState {
  const nextDraft = toggleDiscoveredModelSelection(state.draft, model, selected);
  const shouldClearManual = !selected && state.manualDraft.id.trim() === model.id.trim();
  if (shouldClearManual) {
    return {
      ...state,
      draft: nextDraft,
      manualOpen: false,
      manualDraft: createEmptyManualModelDraft(),
      manualPrefill: undefined,
      manualError: null,
      manualPrefilledUnmodified: false,
    };
  }
  return nextDraft === state.draft ? state : { ...state, draft: nextDraft };
}

export function discardUnappliedManualDraft(state: AccountEditorState): AccountEditorState { // 丢弃未应用的手填模型面板状态与错误信息
  if (
    !state.manualOpen &&
    !state.manualPrefill &&
    !state.manualError &&
    !state.manualPrefilledUnmodified &&
    !hasPendingManualModelDraft(true, state.manualDraft)
  ) {
    return state;
  }
  return {
    ...state,
    manualOpen: false,
    manualDraft: createEmptyManualModelDraft(),
    manualPrefill: undefined,
    manualError: null,
    manualPrefilledUnmodified: false,
  };
}

export function hasPendingManualModelDraft( // 判断手填模型区是否有未点击「应用」的输入草稿
  manualOpen: boolean,
  manualDraft: ManualModelMetadataInput,
): boolean {
  return (
    manualOpen &&
    Boolean(
      manualDraft.id.trim() ||
        manualDraft.displayName.trim() ||
        manualDraft.contextWindowText.trim() ||
        manualDraft.maxInputTokensText.trim() ||
        manualDraft.maxOutputTokensText.trim() ||
        manualDraft.imageInput !== undefined ||
        manualDraft.reasoning !== undefined ||
        manualDraft.reasoningEffortsText.trim() ||
        manualDraft.toolCalling !== undefined ||
        (manualDraft.inputModalities && manualDraft.inputModalities.length > 0) ||
        (manualDraft.outputModalities && manualDraft.outputModalities.length > 0) ||
        manualDraft.reasoningEfforts !== undefined,
    )
  );
}

export function createEmptyAccountFormDraft(): AccountFormDraft { // 生成新建态默认表单草稿
  return {
    presetId: null,
    variantId: null,
    label: "",
    protocol: "openai_chat",
    baseUrl: "",
    pathMode: "legacy",
    credentialMode: "protocol-default",
    apiKey: "",
    modelsText: "",
    modelMetadataMap: {},
    baselineMetadataIds: [],
  };
}

export function suggestPresetAccountLabel(providerId: string): string { // 为选定供应商生成简洁默认账号标识
  return `${providerId}-primary`;
}

export function parseSelectedModelIds(modelsText: string): string[] { // 从逗号/换行分隔文本解析去重后的有序模型 ID 列表
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of modelsText.split(/[,\n]/)) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function formatSelectedModelIds(ids: readonly string[]): string { // 格式化模型 ID 列表为单行展示字符串
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const raw of ids) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    ordered.push(trimmed);
  }
  return ordered.join(", ");
}

export function filterProviderVariants( // 按选定地区/套餐/协议维度过滤同一厂商下钻变体
  variants: readonly ProviderPresetVariant[],
  filter: VariantFilterState,
): ProviderPresetVariant[] {
  return variants.filter((v) => {
    if (filter.region && v.region !== filter.region) return false;
    if (filter.plan && v.plan !== filter.plan) return false;
    if (filter.protocol && v.protocol !== filter.protocol) return false;
    return true;
  });
}

export function applyPresetVariantToDraft( // 选中预设变体后预填可编辑字段、清空未保存密钥并清理旧目标元数据
  prev: AccountFormDraft,
  provider: ProviderPresetEntry,
  variant: ProviderPresetVariant,
  opts: { wasLabelAutoFilled: boolean },
): AccountFormDraft {
  const shouldOverwriteLabel = !prev.label.trim() || opts.wasLabelAutoFilled; // 仅在空值或此前为自动填充时更新标签，保留用户手写命名
  return {
    presetId: provider.id,
    variantId: variant.id,
    label: shouldOverwriteLabel ? suggestPresetAccountLabel(provider.id) : prev.label,
    protocol: variant.protocol,
    baseUrl: variant.baseUrl,
    pathMode: variant.pathMode,
    credentialMode: variant.credentialMode,
    apiKey: "", // 切换预设或变体时强制清空输入态 Key，严禁把旧目标密钥带入新预设
    modelsText: variant.defaultModel ?? "",
    modelMetadataMap: {}, // 切换预设变体后清空旧目标元数据
    baselineMetadataIds: [],
  };
}

export function applyCustomModeToDraft(prev: AccountFormDraft): AccountFormDraft { // 切换为自定义模式并清空临时输入密钥与旧目标元数据
  // 改动原因：切换自定义模式等同放弃原预设目标，须同步清除目标专属模型元数据与基线标记；影响范围：client/tabs/providers/
  return {
    ...prev,
    presetId: null,
    variantId: null,
    apiKey: "", // 切换至自定义目标时清空已输入 Key，防止旧目标密钥误提交
    modelMetadataMap: {}, // 切换自定义目标后清空旧目标元数据，防止同名模型串元数据
    baselineMetadataIds: [], // 清除旧目标基线标记
  };
}

export function applyModeChangeToDraft( // 更改协议、路径模式或鉴权模式时同步约束、清空已输入 Key 并清理全部旧目标模型元数据
  prev: AccountFormDraft,
  patch: Partial<Pick<AccountFormDraft, "protocol" | "pathMode" | "credentialMode">>,
): AccountFormDraft {
  const nextProtocol = patch.protocol ?? prev.protocol;
  const nextPathMode = patch.pathMode ?? prev.pathMode;
  let nextCredentialMode = patch.credentialMode ?? prev.credentialMode;
  if (nextProtocol !== "anthropic_messages" && nextCredentialMode === "bearer") {
    nextCredentialMode = "protocol-default"; // Bearer 模式仅适用于 Anthropic Messages 协议
  }
  const modeChanged =
    nextProtocol !== prev.protocol ||
    nextPathMode !== prev.pathMode ||
    nextCredentialMode !== prev.credentialMode;

  // 改动原因：模式/协议切换后清空全部旧目标模型元数据（含非基线发现缓存）与基线标记，确保同 ID 新发现可保存且不串旧值；影响范围：client/tabs/providers/
  const nextMetadataMap = modeChanged ? {} : prev.modelMetadataMap;
  const nextBaselineIds = modeChanged ? [] : prev.baselineMetadataIds;

  return {
    ...prev,
    protocol: nextProtocol,
    pathMode: nextPathMode,
    credentialMode: nextCredentialMode,
    apiKey: modeChanged ? "" : prev.apiKey, // 切换协议或鉴权/路径模式时禁止保留原密钥继续提交
    modelMetadataMap: nextMetadataMap,
    baselineMetadataIds: nextBaselineIds,
  };
}

function safeNormalizeBaseUrl(rawUrl: string): string | null { // 安全规范化 URL，输入不完整时返回 null 触发重检
  try {
    return normalizeProviderBaseUrl(rawUrl);
  } catch {
    return null;
  }
}

export function hasProviderBaseUrlTargetChanged(prevUrl: string, nextUrl: string): boolean {
  // 改动原因：判断表单 Base URL 是否发生实质目标变更（忽略尾部斜杠与主机大小写）；影响范围：client/tabs/providers/
  if (prevUrl === nextUrl) return false;
  const prevNorm = safeNormalizeBaseUrl(prevUrl);
  const nextNorm = safeNormalizeBaseUrl(nextUrl);
  if (!prevNorm || !nextNorm) {
    return prevUrl.trim() !== nextUrl.trim();
  }
  return prevNorm !== nextNorm;
}

export function applyBaseUrlChangeToDraft(prev: AccountFormDraft, nextBaseUrl: string): AccountFormDraft {
  // 改动原因：修改非空 Base URL 且规范化目标变化时清空旧输入 Key、旧模型元数据与基线标记，防止旧凭据和元数据发往新目标；影响范围：client/tabs/providers/
  if (prev.baseUrl === nextBaseUrl) return prev;
  const targetChanged = hasProviderBaseUrlTargetChanged(prev.baseUrl, nextBaseUrl);
  const hadPreviousTarget =
    prev.baseUrl.trim().length > 0 ||
    prev.presetId !== null ||
    Object.keys(prev.modelMetadataMap).length > 0 ||
    prev.baselineMetadataIds.length > 0;
  if (!targetChanged || !hadPreviousTarget) {
    return {
      ...prev,
      baseUrl: nextBaseUrl,
    };
  }
  return {
    ...prev,
    baseUrl: nextBaseUrl,
    apiKey: "", // 变更既有目标地址时强制失效旧输入 Key
    modelMetadataMap: {}, // 清空旧目标模型元数据避免同 ID 覆盖新发现
    baselineMetadataIds: [], // 清空基线标记使新目标同 ID 发现结果可正常保存
  };
}

export function hasFormTargetChanged( // 判断编辑态是否修改了协议、规范化 URL、路径模式或鉴权模式
  baseline: AccountTargetBaseline,
  draft: Pick<AccountFormDraft, "protocol" | "baseUrl" | "pathMode" | "credentialMode">,
): boolean {
  if (baseline.protocol !== draft.protocol) return true;
  if (baseline.pathMode !== draft.pathMode) return true;
  if (baseline.credentialMode !== draft.credentialMode) return true;
  const prevNorm = safeNormalizeBaseUrl(baseline.baseUrl);
  const nextNorm = safeNormalizeBaseUrl(draft.baseUrl);
  if (!prevNorm || !nextNorm) return true;
  return prevNorm !== nextNorm;
}

export interface TargetTransitionResult { // 统一描述目标切换后的编辑器状态、是否真实改变目标及自动标签状态
  state: AccountEditorState;
  targetChanged: boolean;
  labelAutoFilled?: boolean;
}

export function applyPresetVariantToEditorState( // 预设按钮统一入口：仅当有效目标真实变化时应用新预设并丢弃未应用手填草稿；同目标保留用户当前编辑
  prev: AccountEditorState,
  provider: ProviderPresetEntry,
  variant: ProviderPresetVariant,
  opts: { wasLabelAutoFilled: boolean },
): TargetTransitionResult {
  // 改动原因：预设按钮改目标时经统一路径同步丢弃未应用 manualOpen/manualDraft，避免旧目标草稿在保存时覆盖同 ID 新发现；同目标点击保留当前编辑；影响范围：client/tabs/providers/
  const targetChanged = hasFormTargetChanged(prev.draft, variant);
  if (!targetChanged) {
    const nextDraft =
      prev.draft.presetId === provider.id && prev.draft.variantId === variant.id
        ? prev.draft
        : { ...prev.draft, presetId: provider.id, variantId: variant.id };
    return {
      state: nextDraft === prev.draft ? prev : { ...prev, draft: nextDraft },
      targetChanged: false,
      labelAutoFilled: opts.wasLabelAutoFilled,
    };
  }
  const nextDraft = applyPresetVariantToDraft(prev.draft, provider, variant, opts);
  return {
    state: {
      ...discardUnappliedManualDraft(prev),
      draft: nextDraft,
    },
    targetChanged: true,
    labelAutoFilled: !prev.draft.label.trim() || opts.wasLabelAutoFilled,
  };
}

export function applyBaseUrlChangeToEditorState( // Base URL 变更统一入口：仅当既有目标发生实质变更时清理旧 Key、元数据与未应用手填草稿
  prev: AccountEditorState,
  nextBaseUrl: string,
): TargetTransitionResult {
  // 改动原因：与预设/模式切换共用同一 targetChanged 语义与手填草稿清理策略；影响范围：client/tabs/providers/
  const nextDraft = applyBaseUrlChangeToDraft(prev.draft, nextBaseUrl);
  const hadPreviousTarget =
    prev.draft.baseUrl.trim().length > 0 ||
    prev.draft.presetId !== null ||
    Object.keys(prev.draft.modelMetadataMap).length > 0 ||
    prev.draft.baselineMetadataIds.length > 0;
  const targetChanged = hadPreviousTarget && hasProviderBaseUrlTargetChanged(prev.draft.baseUrl, nextBaseUrl);
  return {
    state: targetChanged
      ? {
          ...discardUnappliedManualDraft(prev),
          draft: nextDraft,
        }
      : {
          ...prev,
          draft: nextDraft,
        },
    targetChanged,
  };
}

export function applyModeChangeToEditorState( // 协议/路径/鉴权模式变更统一入口：模式实质变化时丢弃未应用手填草稿，重复点击当前模式保留编辑
  prev: AccountEditorState,
  patch: Partial<Pick<AccountFormDraft, "protocol" | "pathMode" | "credentialMode">>,
): TargetTransitionResult {
  // 改动原因：统一协议/路径/鉴权切换与预设换目标的清理边界；影响范围：client/tabs/providers/
  const nextDraft = applyModeChangeToDraft(prev.draft, patch);
  const targetChanged =
    nextDraft.protocol !== prev.draft.protocol ||
    nextDraft.pathMode !== prev.draft.pathMode ||
    nextDraft.credentialMode !== prev.draft.credentialMode;
  return {
    state: targetChanged
      ? {
          ...discardUnappliedManualDraft(prev),
          draft: nextDraft,
        }
      : {
          ...prev,
          draft: nextDraft,
        },
    targetChanged,
  };
}

// 点「应用」和直接保存都以最新的原始发现数据为准，仅改档位时避免整条覆盖新上限。
export function applyManualEditorDraft(state: AccountEditorState) {
  const { draft, manualDraft, manualPrefill } = state;
  if (manualPrefill && sameModelFieldsExceptEfforts(manualPrefill, manualDraft)) {
    const latest = draft.modelMetadataMap[manualDraft.id];
    if (latest) {
      const current = createManualModelDraftFromMetadata(manualDraft.id, latest);
      if (!state.manualPrefilledUnmodified) {
        current.reasoningEfforts = manualDraft.reasoningEfforts;
        current.reasoningEffortsText = manualDraft.reasoningEffortsText;
      }
      return applyManualModelMetadataToDraft(draft, current);
    }
  }
  return applyManualModelMetadataToDraft(draft, manualDraft);
}

export function prepareAccountUpsertFromEditorState(params: { // 保存前统一合并当前目标仍打开的未应用手填草稿并校验构建 upsert 入参
  editingAccountId: string | null;
  editingNeedsCredentials: boolean;
  baseline: AccountTargetBaseline | null;
  editorState: AccountEditorState;
}):
  | { ok: true; payload: AccountUpsertPayload }
  | { ok: false; message: string; manualError: string | null } {
  const { editingAccountId, editingNeedsCredentials, baseline, editorState } = params;
  let effectiveDraft = editorState.draft;
  if (!editorState.manualPrefilledUnmodified && hasPendingManualModelDraft(editorState.manualOpen, editorState.manualDraft)) {
    const applied = applyManualEditorDraft(editorState);
    if (!applied.ok) {
      return { ok: false, message: applied.message, manualError: applied.message };
    }
    effectiveDraft = applied.draft;
  }
  const built = buildAccountUpsertPayload({
    editingAccountId,
    editingNeedsCredentials,
    baseline,
    draft: effectiveDraft,
  });
  if (!built.ok) {
    return {
      ok: false,
      message: built.message,
      manualError: null,
    };
  }
  // 自动合并只生成本次请求。失败时仍以原草稿为准，避免重试提交已撤销的档位。
  return { ok: true, payload: built.payload };
}

function mergeCapabilities( // 合并能力标记，保留已有显式 true/false 与已存在模态，仅补充未知字段
  existing: ProviderModelCapabilities | undefined,
  incoming: ProviderModelCapabilities | undefined,
): ProviderModelCapabilities | undefined {
  if (!existing && !incoming) return undefined;
  const merged: ProviderModelCapabilities = {};
  const imageInput = existing?.imageInput !== undefined ? existing.imageInput : incoming?.imageInput;
  if (imageInput !== undefined) merged.imageInput = imageInput;
  const reasoning = existing?.reasoning !== undefined ? existing.reasoning : incoming?.reasoning;
  if (reasoning !== undefined) merged.reasoning = reasoning;
  const toolCalling = existing?.toolCalling !== undefined ? existing.toolCalling : incoming?.toolCalling;
  if (toolCalling !== undefined) merged.toolCalling = toolCalling;
  const inputModalities =
    existing?.inputModalities && existing.inputModalities.length > 0
      ? existing.inputModalities
      : incoming?.inputModalities;
  if (inputModalities && inputModalities.length > 0) merged.inputModalities = [...inputModalities];
  const outputModalities =
    existing?.outputModalities && existing.outputModalities.length > 0
      ? existing.outputModalities
      : incoming?.outputModalities;
  if (outputModalities && outputModalities.length > 0) merged.outputModalities = [...outputModalities];
  const reasoningEfforts = normalizeReasoningEfforts(
    existing?.reasoningEfforts !== undefined
      ? existing.reasoningEfforts
      : incoming?.reasoningEfforts,
  );
  if (reasoningEfforts !== undefined) merged.reasoningEfforts = reasoningEfforts;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function mergeModelMetadataEntry( // 合并单条原始元数据（不搬运只读目录来源标记，绝不覆盖用户已手工编辑或既有未改字段）
  existing: ProviderModelMetadata | undefined,
  incoming: ProviderModelMetadata,
): ProviderModelMetadata {
  const out: ProviderModelMetadata = { id: incoming.id };
  const displayName = existing?.displayName ?? incoming.displayName;
  if (displayName) out.displayName = displayName;
  const contextWindow = existing?.contextWindow ?? incoming.contextWindow;
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  const maxInputTokens = existing?.maxInputTokens ?? incoming.maxInputTokens;
  if (maxInputTokens !== undefined) out.maxInputTokens = maxInputTokens;
  const maxOutputTokens = existing?.maxOutputTokens ?? incoming.maxOutputTokens;
  if (maxOutputTokens !== undefined) out.maxOutputTokens = maxOutputTokens;
  const capabilities = mergeCapabilities(existing?.capabilities, incoming.capabilities);
  if (capabilities) out.capabilities = capabilities;
  return out;
}

export function resolveDisplayModelMetadata( // 仅展示侧合并：原始手填/已保存值优先，缺失字段由只读目录补全填充并保留来源标记
  raw: ProviderModelMetadata | undefined,
  resolved: ProviderModelMetadata | undefined,
): ProviderModelMetadata | undefined {
  if (!raw && !resolved) return undefined;
  if (!resolved) return raw;
  const merged = mergeModelMetadataEntry(raw, resolved);
  if (resolved.metadataSource && (resolved.metadataSource === "catalog" || resolved.metadataSource === "alias")) {
    merged.metadataSource = resolved.metadataSource;
    if (resolved.resolvedFromModelId) {
      merged.resolvedFromModelId = resolved.resolvedFromModelId;
    }
  } else if (raw?.metadataSource) {
    merged.metadataSource = raw.metadataSource;
  }
  return merged;
}

export function mergeDiscoveredModelsIntoDraft( // 将发现结果合并进表单元数据字典（不自动勾选模型，保留已有选择与手填字段）
  draft: AccountFormDraft,
  discovered: readonly ProviderModelMetadata[],
): AccountFormDraft {
  if (discovered.length === 0) return draft;
  const nextMap: Record<string, ProviderModelMetadata> = { ...draft.modelMetadataMap };
  for (const item of discovered) {
    nextMap[item.id] = mergeModelMetadataEntry(nextMap[item.id], item);
  }
  return {
    ...draft,
    modelMetadataMap: nextMap,
  };
}

export function toggleDiscoveredModelSelection( // 按模型 ID 手动勾选或取消勾选模型，勾选时同步合入已知元数据
  draft: AccountFormDraft,
  model: ProviderModelMetadata,
  selected: boolean,
): AccountFormDraft {
  const currentIds = parseSelectedModelIds(draft.modelsText);
  const nextIds = selected
    ? currentIds.includes(model.id)
      ? currentIds
      : [...currentIds, model.id]
    : currentIds.filter((id) => id !== model.id);

  const nextMap = selected
    ? {
        ...draft.modelMetadataMap,
        [model.id]: mergeModelMetadataEntry(draft.modelMetadataMap[model.id], model),
      }
    : draft.modelMetadataMap;

  return {
    ...draft,
    modelsText: formatSelectedModelIds(nextIds),
    modelMetadataMap: nextMap,
  };
}

function parseOptionalPositiveSafeIntText(
  rawText: string,
  fieldLabel: string,
): { ok: true; value: number | undefined } | { ok: false; message: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, message: `${fieldLabel}必须为正整数。` };
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return { ok: false, message: `${fieldLabel}必须为正安全整数（1 ~ ${Number.MAX_SAFE_INTEGER}）。` };
  }
  return { ok: true, value: num };
}

export function applyManualModelMetadataToDraft( // 校验并写入单个手填模型 ID 及可选限制/能力到表单草稿
  draft: AccountFormDraft,
  input: ManualModelMetadataInput,
): { ok: true; draft: AccountFormDraft } | { ok: false; message: string } {
  const id = input.id.trim();
  if (!id) {
    return { ok: false, message: "请输入手填模型 ID。" };
  }

  const contextCheck = parseOptionalPositiveSafeIntText(input.contextWindowText, "上下文窗口");
  if (!contextCheck.ok) return contextCheck;
  const maxInputCheck = parseOptionalPositiveSafeIntText(input.maxInputTokensText, "最大输入 Token");
  if (!maxInputCheck.ok) return maxInputCheck;
  const maxOutputCheck = parseOptionalPositiveSafeIntText(input.maxOutputTokensText, "最大输出 Token");
  if (!maxOutputCheck.ok) return maxOutputCheck;

  const caps: ProviderModelCapabilities = {};
  if (input.imageInput !== undefined) caps.imageInput = input.imageInput;
  if (input.reasoning !== undefined) caps.reasoning = input.reasoning;
  if (input.toolCalling !== undefined) caps.toolCalling = input.toolCalling;
  if (input.inputModalities && input.inputModalities.length > 0) {
    caps.inputModalities = [...input.inputModalities];
  }
  if (input.outputModalities && input.outputModalities.length > 0) {
    caps.outputModalities = [...input.outputModalities];
  }
  if (input.reasoningEffortsText.trim()) {
    const parsedEfforts = parseReasoningEffortsText(input.reasoningEffortsText);
    if (!parsedEfforts.ok) {
      return { ok: false, message: parsedEfforts.message };
    }
    if (parsedEfforts.efforts !== undefined) {
      caps.reasoningEfforts = parsedEfforts.efforts;
    }
  } else {
    const normalizedEfforts = normalizeReasoningEfforts(input.reasoningEfforts);
    if (normalizedEfforts !== undefined) {
      caps.reasoningEfforts = normalizedEfforts;
    }
  }

  const entry: ProviderModelMetadata = { id };
  const displayName = input.displayName.trim();
  if (displayName) entry.displayName = displayName;
  if (contextCheck.value !== undefined) entry.contextWindow = contextCheck.value;
  if (maxInputCheck.value !== undefined) entry.maxInputTokens = maxInputCheck.value;
  if (maxOutputCheck.value !== undefined) entry.maxOutputTokens = maxOutputCheck.value;
  if (Object.keys(caps).length > 0) entry.capabilities = caps;

  const currentIds = parseSelectedModelIds(draft.modelsText);
  const nextIds = currentIds.includes(id) ? currentIds : [...currentIds, id];
  const nextMap = { ...draft.modelMetadataMap };
  if (hasAnyMetadataFields(entry)) {
    nextMap[id] = entry;
  } else {
    delete nextMap[id];
  }

  return {
    ok: true,
    draft: {
      ...draft,
      modelsText: formatSelectedModelIds(nextIds),
      modelMetadataMap: nextMap,
      baselineMetadataIds: draft.baselineMetadataIds.filter((item) => item !== id), // 手填覆盖后不再视作未改基线
    },
  };
}

export function hasAnyMetadataFields(meta: ProviderModelMetadata): boolean { // 判断元数据除 id 外是否至少包含一项有效属性
  if (meta.displayName && meta.displayName.trim().length > 0) return true;
  if (meta.contextWindow !== undefined || meta.maxInputTokens !== undefined || meta.maxOutputTokens !== undefined) {
    return true;
  }
  if (meta.capabilities) {
    const c = meta.capabilities;
    if (
      c.imageInput !== undefined ||
      c.reasoning !== undefined ||
      c.toolCalling !== undefined ||
      (c.inputModalities && c.inputModalities.length > 0) ||
      (c.outputModalities && c.outputModalities.length > 0) ||
      c.reasoningEfforts !== undefined
    ) {
      return true;
    }
  }
  return false;
}

function validateUrlForTarget(baseUrl: string): { ok: true } | { ok: false; message: string } {
  // 改动原因：前端表单与服务端保存/发现共用共享 validateProviderBaseUrl 校验，拒绝 userinfo/query/fragment/port=0；影响范围：client/tabs/providers/
  const checked = validateProviderBaseUrl(baseUrl);
  if (!checked.ok) {
    return { ok: false, message: checked.message };
  }
  return { ok: true };
}

export function buildDiscoverModelsPayload(params: { // 校验并构建 pcc.providers.discover_models 安全入参（沿用跨目标重输 Key 守卫）
  editingAccountId: string | null;
  editingNeedsCredentials: boolean;
  baseline: AccountTargetBaseline | null;
  draft: AccountFormDraft;
}): { ok: true; payload: DiscoverModelsPayload } | { ok: false; message: string } {
  const { editingAccountId, editingNeedsCredentials, baseline, draft } = params;
  const baseUrl = draft.baseUrl.trim();
  const apiKey = draft.apiKey.trim();

  if (!baseUrl) {
    return { ok: false, message: "请先填写合法的上游 Base URL 再拉取模型。" };
  }
  const urlCheck = validateUrlForTarget(baseUrl);
  if (!urlCheck.ok) return urlCheck;

  if (draft.credentialMode === "bearer" && draft.protocol !== "anthropic_messages") {
    return { ok: false, message: "Bearer 鉴权模式仅支持 Anthropic Messages 协议。" };
  }
  if (draft.credentialMode === "loopback-none" && !isLoopbackUrl(baseUrl)) {
    return {
      ok: false,
      message: "无凭据环回模式仅支持 localhost、127.0.0.1 或 ::1 地址，请修改 URL 或切换鉴权模式。",
    };
  }

  const targetChanged = Boolean(editingAccountId && baseline && hasFormTargetChanged(baseline, draft));
  if (draft.credentialMode !== "loopback-none") {
    if (!editingAccountId && !apiKey) {
      return { ok: false, message: "请先填写 API Key 再拉取模型。" };
    }
    if (editingAccountId && editingNeedsCredentials && !apiKey) {
      return { ok: false, message: "该账号待补凭据，请先填写 API Key 再拉取模型。" };
    }
    if (targetChanged && !apiKey) {
      return {
        ok: false,
        message: "修改上游地址、协议、路径模式或鉴权模式后必须重新输入 API Key 再拉取模型，不可复用原密钥。",
      };
    }
  }

  return {
    ok: true,
    payload: {
      protocol: draft.protocol,
      baseUrl,
      pathMode: draft.pathMode,
      credentialMode: draft.credentialMode,
      ...(editingAccountId ? { accountId: editingAccountId } : {}),
      ...(draft.credentialMode !== "loopback-none" && apiKey ? { apiKey } : {}),
    },
  };
}

export function buildAccountUpsertPayload(params: { // 校验并构建 upsert_account RPC 安全入参（含已选模型对应 modelMetadata）
  editingAccountId: string | null;
  editingNeedsCredentials: boolean;
  baseline: AccountTargetBaseline | null;
  draft: AccountFormDraft;
}): { ok: true; payload: AccountUpsertPayload } | { ok: false; message: string } {
  const { editingAccountId, editingNeedsCredentials, baseline, draft } = params;
  const label = draft.label.trim();
  const baseUrl = draft.baseUrl.trim();
  const apiKey = draft.apiKey.trim();

  if (!label || !baseUrl) {
    return { ok: false, message: "请填写账号标签与合法的上游 Base URL。" };
  }

  const urlCheck = validateUrlForTarget(baseUrl);
  if (!urlCheck.ok) return urlCheck;

  if (draft.credentialMode === "bearer" && draft.protocol !== "anthropic_messages") {
    return { ok: false, message: "Bearer 鉴权模式仅支持 Anthropic Messages 协议。" };
  }
  if (draft.credentialMode === "loopback-none" && !isLoopbackUrl(baseUrl)) {
    return {
      ok: false,
      message: "无凭据环回模式仅支持 localhost、127.0.0.1 或 ::1 地址，请修改 URL 或切换鉴权模式。",
    };
  }

  const targetChanged = Boolean(editingAccountId && baseline && hasFormTargetChanged(baseline, draft));
  if (draft.credentialMode !== "loopback-none") {
    if (!editingAccountId && !apiKey) {
      return { ok: false, message: "新增 API Key 账号必须填写 API Key。" };
    }
    if (editingAccountId && editingNeedsCredentials && !apiKey) {
      return { ok: false, message: "请填写 API Key。" };
    }
    if (targetChanged && !apiKey) {
      return {
        ok: false,
        message: "修改上游地址、协议、路径模式或鉴权模式后必须重新输入 API Key，不可复用原密钥。",
      };
    }
  }

  const models = parseSelectedModelIds(draft.modelsText);
  const baselineDropSet = targetChanged ? new Set(draft.baselineMetadataIds) : null;
  const modelMetadata: ProviderModelMetadata[] = [];
  for (const id of models) {
    if (baselineDropSet?.has(id)) continue; // 换目标编辑且未重填时自动清除旧目标基线元数据
    const meta = draft.modelMetadataMap[id];
    if (!meta || !hasAnyMetadataFields(meta)) continue;
    for (const [fieldName, limit] of [
      ["上下文窗口", meta.contextWindow],
      ["最大输入 Token", meta.maxInputTokens],
      ["最大输出 Token", meta.maxOutputTokens],
    ] as const) {
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) {
        return { ok: false, message: `模型 ${id} 的${fieldName}必须为正安全整数。` };
      }
    }
    const cleanCapabilities = meta.capabilities
      ? mergeCapabilities(meta.capabilities, undefined)
      : undefined;
    modelMetadata.push({
      id,
      ...(meta.displayName ? { displayName: meta.displayName } : {}),
      ...(meta.contextWindow !== undefined ? { contextWindow: meta.contextWindow } : {}),
      ...(meta.maxInputTokens !== undefined ? { maxInputTokens: meta.maxInputTokens } : {}),
      ...(meta.maxOutputTokens !== undefined ? { maxOutputTokens: meta.maxOutputTokens } : {}),
      ...(cleanCapabilities ? { capabilities: cleanCapabilities } : {}),
    });
  }

  return {
    ok: true,
    payload: {
      ...(editingAccountId ? { accountId: editingAccountId } : {}),
      label,
      protocol: draft.protocol,
      baseUrl,
      pathMode: draft.pathMode,
      credentialMode: draft.credentialMode,
      ...(draft.credentialMode !== "loopback-none" && apiKey ? { apiKey } : {}), // 环回免 Key 绝不发送任何 apiKey
      models,
      modelMetadata,
    },
  };
}

export function formatTokenLimit(value?: number): string { // 格式化 Token 数值为简洁可读单位（优先十进制千/兆以防 128000 误算为 125K），未知返回「未提供」
  if (value === undefined || value === null || !Number.isSafeInteger(value) || value <= 0) {
    return "未提供";
  }
  if (value % 1_000_000 === 0) return `${value / 1_000_000}M`;
  if (value % 1_048_576 === 0) return `${value / 1_048_576}M`;
  if (value % 1000 === 0) return `${value / 1000}K`;
  if (value % 1024 === 0) return `${value / 1024}K`;
  return String(value);
}

export function formatModelCapabilities(cap?: ProviderModelCapabilities): string { // 格式化已知能力标记（缺省不推断为 false，完全未知显示「未提供」）
  if (!cap) return "未提供";
  const parts: string[] = [];
  if (cap.imageInput === true) parts.push("图像输入");
  else if (cap.imageInput === false) parts.push("图像: 否");
  if (cap.reasoning === true) parts.push("推理");
  else if (cap.reasoning === false) parts.push("推理: 否");
  if (cap.toolCalling === true) parts.push("工具调用");
  else if (cap.toolCalling === false) parts.push("工具: 否");
  if (cap.inputModalities && cap.inputModalities.length > 0) {
    parts.push(`输入模态: ${cap.inputModalities.join("/")}`);
  }
  if (cap.outputModalities && cap.outputModalities.length > 0) {
    parts.push(`输出模态: ${cap.outputModalities.join("/")}`);
  }
  const efforts = normalizeReasoningEfforts(cap.reasoningEfforts);
  if (efforts !== undefined) {
    parts.push(efforts.length > 0 ? `支持档位: ${efforts.join("/")}` : "推理档位: 无");
  }
  return parts.length > 0 ? parts.join(" · ") : "未提供";
}

/** 格式化逐模型元数据行式摘要（供 Providers 账号列表与快速导入预览共用） */
export function formatModelMetadataSummary(entries: readonly ProviderModelMetadata[]): string {
  // 改动原因：抽出共享行式元数据摘要格式化，避免 ProvidersTab 与 QuickImportModal 重复拼接；影响范围：client/tabs/providers/ 与 client/shell/
  return entries
    .map(
      (m) =>
        `${m.id}（${m.displayName ?? "未提供"} · 上下文 ${formatTokenLimit(m.contextWindow)} / 输入 ${formatTokenLimit(m.maxInputTokens)} / 输出 ${formatTokenLimit(m.maxOutputTokens)} · ${formatModelCapabilities(m.capabilities)}）`,
    )
    .join("；");
}

export function formatProtocolLabel(protocol: ProviderPresetProtocol): string { // 协议标识转界面可读短标签
  switch (protocol) {
    case "openai_chat":
      return "OpenAI Chat";
    case "openai_responses":
      return "OpenAI Responses";
    case "anthropic_messages":
      return "Anthropic Messages";
    case "gemini":
      return "Gemini Generate";
  }
}

export function formatPathModeLabel(pathMode: ProviderPathMode): string { // 路径模式转界面可读标签
  return pathMode === "base-relative" ? "完整 API 根" : "标准前缀 (/v1)";
}

export function formatCredentialModeLabel(credentialMode: ProviderCredentialMode): string { // 鉴权模式转界面可读标签
  if (credentialMode === "bearer") return "Bearer Token";
  if (credentialMode === "loopback-none") return "环回免 Key";
  return "协议默认";
}

export function formatRegionLabel(region: string): string { // 地区代号转中文展示文案
  if (region === "cn") return "国内";
  if (region === "intl") return "国际";
  return region;
}

export function formatPlanLabel(plan: string): string { // 套餐代号转简洁可读标签
  if (plan === "payg") return "按量 (PAYG)";
  if (plan === "coding" || plan === "codingPlan") return "Coding Plan";
  if (plan === "tokenPlan") return "Token Plan";
  return plan;
}

export function resolveRestrictedCategoryLabel(category: ProviderRestrictedCategory): string { // 受限条目分类转中文标签
  switch (category) {
    case "oauth":
      return "OAuth 登录";
    case "cloud_signature":
      return "云签名认证";
    case "needs_parameters":
      return "需手动补参数";
    case "adapter_required":
      return "待适配协议";
  }
}
