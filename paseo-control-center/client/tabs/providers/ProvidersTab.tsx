import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、引用与副作用钩子
import { Linking, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native"; // 引入纯 React Native 原生组件与视口尺寸钩子（严格兼容无 DOM lib 环境）
import { useRpc, useSubscription } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 与事件订阅钩子
import { Icon, useToast } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 Lucide 图标与吐司提示组件
import {
  isLoopbackUrl,
  type ProviderCredentialMode,
  type ProviderPathMode,
  type ProviderPresetEntry,
  type ProviderPresetVariant,
} from "../../../shared/provider-presets"; // 引入共享环回校验与预设类型
import {
  type ProviderModelMetadata,
  type UpstreamAccountViewSchema, // 账号视图直接使用共享 RPC Schema
  eventsStreamSubscription,
  oauthCancelRpc,
  oauthStartRpc,
  oauthStatusRpc,
  oauthSubmitCallbackRpc,
  providersDeleteAccountRpc,
  providersDeleteGroupRpc,
  providersDiscoverModelsRpc,
  providersListRpc,
  providersTestAccountRpc,
  providersToggleAccountRpc,
  providersUpsertAccountRpc,
  providersUpsertGroupRpc,
} from "../../../shared/rpc"; // 引入 T0 冻结及 PQS-02 扩展的 Providers/OAuth 管理面 RPC 与实时事件订阅契约
import type { ClientTabProps } from "../../../shared/types"; // 引入 T0 冻结的前端 Tab 入参类型
import { ProviderModelsSection } from "./ProviderModelsSection"; // 引入 PQS-02 模型拉取、手填限制与逐模型元数据分区
import { ProviderPresetPicker } from "./ProviderPresetPicker"; // 引入同页供应商单一选择与变体下钻组件
import {
  applyBaseUrlChangeToEditorState,
  applyCustomModeToDraft,
  applyManualModelMetadataToDraft,
  applyModeChangeToEditorState,
  applyPresetVariantToEditorState,
  buildDiscoverModelsPayload,
  createDiscoveryRequestGuard,
  createEmptyAccountEditorState,
  createEmptyManualModelDraft,
  formatCredentialModeLabel,
  formatModelMetadataSummary,
  formatPathModeLabel,
  formatProtocolLabel,
  hasFormTargetChanged,
  mergeDiscoveredModelsIntoDraft,
  prepareAccountUpsertFromEditorState,
  toggleDiscoveredModelSelection,
  type AccountEditorState,
  type AccountFormDraft,
  type AccountTargetBaseline,
  type TargetTransitionResult,
} from "./providerPresetHelpers"; // 引入纯前端预设状态、模型发现守卫与安全校验辅助（内部含 applyBaseUrlChangeToDraft 目标守卫）

// 改动原因：实现 M1 Providers 前端 RN 交互界面 ProvidersTab；业务背景：在纯 RN 约束下提供 API Key 四协议多账号、路由组与三厂商 OAuth 完整管理闭环且严禁展示明文凭据（03 §2.4/§4.2.2 / TC-013..015 / TC-025）；影响范围：client/tabs/providers/

type ProviderProtocol = "openai_chat" | "openai_responses" | "anthropic_messages" | "gemini"; // 四类受支持上游线协议
type OAuthProvider = "codex" | "claude" | "antigravity"; // 三类受支持 OAuth 厂商

type AccountView = typeof UpstreamAccountViewSchema["_output"]; // 待补凭据状态与服务端契约保持同步

interface RoutingGroupView { // 与 RoutingGroupViewSchema 对齐的路由组视图
  groupId: string; // 路由组 ID
  name: string; // 路由组唯一名称
  modelAlias: string; // 对外暴露别名
  members: Array<{ accountId: string; upstreamModel: string }>; // 按优先级排列的成员列表
}

interface ActiveOAuthSession { // 前端持有的当前在途 OAuth 授权会话状态
  sessionId: string; // 会话 ID
  provider: OAuthProvider; // 厂商标识
  accountLabel: string; // 账号标签
  authorizeUrl: string; // PKCE 授权链接
  callbackMode: "local" | "paste"; // 回调模式（1455 占口时自动为 paste）
  state: string; // 防 CSRF state
  expiresAt: number; // 过期毫秒时间戳
  status: "pending" | "completed" | "cancelled" | "expired" | "failed"; // 会话生命周期状态
  accountId?: string; // 完成后关联账号 ID
  error?: string; // 脱敏错误说明
}

const PROTOCOL_OPTIONS: readonly { value: ProviderProtocol; label: string }[] = [ // 四协议选择项列表
  { value: "openai_chat", label: "OpenAI Chat" }, // /v1/chat/completions
  { value: "openai_responses", label: "OpenAI Responses" }, // /v1/responses
  { value: "anthropic_messages", label: "Anthropic Messages" }, // /v1/messages
  { value: "gemini", label: "Gemini Generate" }, // /v1beta/models
];

const PATH_MODE_OPTIONS: readonly { value: ProviderPathMode; label: string }[] = [ // PQS-01 路径拼接约定选项
  { value: "legacy", label: "标准前缀 (/v1)" },
  { value: "base-relative", label: "完整 API 根" },
];

const CREDENTIAL_MODE_OPTIONS: readonly { value: ProviderCredentialMode; label: string }[] = [ // PQS-01 鉴权约定选项
  { value: "protocol-default", label: "协议默认" },
  { value: "bearer", label: "Bearer Token" },
  { value: "loopback-none", label: "环回免 Key" },
];

const OAUTH_PROVIDERS: readonly { value: OAuthProvider; label: string; hint: string }[] = [ // 三厂商 OAuth 入口描述
  { value: "codex", label: "Codex OAuth", hint: "强制 prompt=login，1455 占口自动降级粘贴" }, // Codex 隔离多号
  { value: "claude", label: "Claude OAuth", hint: "oauth-2025-04-20 PKCE 授权与粘贴回填" }, // Claude 多号
  { value: "antigravity", label: "Antigravity OAuth", hint: "排除 openid scope，自动探测项目 ID" }, // AGY 多号
];

function formatAccountStateLabel(state: AccountView["state"]): string { // 将四态运行态转换为中文状态标签
  if (state === "active") return "Active"; // 健康可用
  if (state === "cooldown") return "Cooldown"; // 限流或 5xx 冷却中
  if (state === "auth_expired") return "AuthExpired"; // 凭据失效待重授权
  return "Disabled"; // 人工禁用
}

function accountStateColor( // 按账号四态映射主题语义色
  state: AccountView["state"],
  theme: ClientTabProps["theme"],
): string {
  if (state === "active") return theme.colors.statusSuccess; // 绿色正常
  if (state === "cooldown") return theme.colors.statusWarning; // 琥珀色冷却
  if (state === "auth_expired") return theme.colors.statusDanger; // 红色失效
  return theme.colors.foregroundMuted; // 灰色禁用
}

export function ProvidersTab({ theme, runtimeStatus, onRefreshRuntime, registerRefresh }: ClientTabProps) { // M1 Providers 管理主面板组件（接入统一刷新注册回调）
  const { width: windowWidth } = useWindowDimensions(); // 监听宿主视口宽度以自适应宽窄双栏与单栏表单
  const isWideForm = windowWidth >= 640; // 宽窗双栏排布标签与 Key，窄窗自动单栏堆叠
  const toast = useToast(); // 宿主提示吐司
  const listProviders = useRpc(providersListRpc); // 1. 列出账号与路由组
  const discoverModels = useRpc(providersDiscoverModelsRpc); // 2. PQS-02 只读模型发现
  const upsertAccount = useRpc(providersUpsertAccountRpc); // 3. 新增/编辑 API Key 账号
  const deleteAccount = useRpc(providersDeleteAccountRpc); // 3. 删除账号
  const toggleAccount = useRpc(providersToggleAccountRpc); // 4. 启停账号
  const testAccount = useRpc(providersTestAccountRpc); // 5. 连通性只读探测
  const upsertGroup = useRpc(providersUpsertGroupRpc); // 6. 新增/编辑路由组
  const deleteGroup = useRpc(providersDeleteGroupRpc); // 7. 删除路由组
  const startOAuth = useRpc(oauthStartRpc); // 8. 发起 OAuth 会话
  const submitOAuthCallback = useRpc(oauthSubmitCallbackRpc); // 9. 提交 OAuth 回调
  const queryOAuthStatus = useRpc(oauthStatusRpc); // 10. 查询 OAuth 会话状态
  const cancelOAuth = useRpc(oauthCancelRpc); // 11. 取消 OAuth 会话

  const loadSeqRef = useRef(0); // 异步列表拉取单调序号（防止旧回包覆盖新状态）
  const [accounts, setAccounts] = useState<AccountView[]>([]); // 当前脱敏账号列表
  const [groups, setGroups] = useState<RoutingGroupView[]>([]); // 当前路由组列表
  const [loading, setLoading] = useState(false); // 列表加载中标记
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; message: string; latencyMs: number }>>({}); // 按 accountId 记录最近连通探测结果

  // API Key / 预设 / 中转账号编辑表单状态
  const [editingAccountId, setEditingAccountId] = useState<string | null>(null); // null 表示新建，非空表示编辑既有账号
  const [editingBaseline, setEditingBaseline] = useState<AccountTargetBaseline | null>(null); // 编辑态初始目标快照（用于跨目标禁复用旧 Key）
  const [editorState, setEditorState] = useState<AccountEditorState>(createEmptyAccountEditorState); // 统一表单草稿与未应用手填模型状态（保证换目标时原子清理）
  const editorStateRef = useRef<AccountEditorState>(editorState); // 同步持有最新编辑器状态供同 tick 回调读取
  editorStateRef.current = editorState;
  const { draft: formDraft, manualOpen, manualDraft, manualError } = editorState;
  const labelAutoFilledRef = useRef(false); // 标记当前标签是否来自预设自动建议
  const apiKeyInputRef = useRef<TextInput>(null); // 补全凭据入口直接聚焦既有密钥表单
  const [editingNeedsCredentials, setEditingNeedsCredentials] = useState(false); // 区分待补凭据与普通编辑
  const [accountFormError, setAccountFormError] = useState<string | null>(null); // 账号表单可读错误提示
  const [accountSubmitting, setAccountSubmitting] = useState(false); // 账号提交中标记
  const discoveryGuardRef = useRef(createDiscoveryRequestGuard()); // 异步拉取旧回包与 abort 守卫
  const [discoveredModels, setDiscoveredModels] = useState<ProviderModelMetadata[] | null>(null); // 最近一次有效拉取返回的模型列表
  const [discoveryTruncated, setDiscoveryTruncated] = useState(false); // 发现结果是否触发上限截断
  const [discovering, setDiscovering] = useState(false); // 模型拉取进行中状态
  const [discoveryError, setDiscoveryError] = useState<string | null>(null); // 拉取错误提示

  // 路由组新增表单状态
  const [groupNameDraft, setGroupNameDraft] = useState(""); // 路由组唯一名称草稿
  const [groupAliasDraft, setGroupAliasDraft] = useState(""); // 模型别名草稿
  const [groupMembersDraft, setGroupMembersDraft] = useState(""); // 成员映射草稿（格式：accountId:upstreamModel, ...）
  const [groupFormError, setGroupFormError] = useState<string | null>(null); // 路由组错误提示（含重名拒绝）
  const [groupSubmitting, setGroupSubmitting] = useState(false); // 路由组提交中标记

  // 三厂商 OAuth 登录会话状态
  const [oauthLabelDraft, setOauthLabelDraft] = useState(""); // OAuth 新账号/重授权标签草稿
  const [activeSession, setActiveSession] = useState<ActiveOAuthSession | null>(null); // 当前在途或刚完成的 OAuth 会话
  const [callbackDraft, setCallbackDraft] = useState(""); // 粘贴回调 URL 或授权码草稿（提交成功后立即清空）
  const [oauthError, setOauthError] = useState<string | null>(null); // OAuth 错误提示
  const [oauthBusy, setOauthBusy] = useState(false); // OAuth 交互进行中标记

  const refreshProviders = useCallback(async () => { // 只读刷新脱敏账号与路由组列表（带过期回包守卫）
    const seq = ++loadSeqRef.current; // 递增单调请求序号
    setLoading(true); // 标记加载中
    try {
      const res = await listProviders({}); // 调用 pcc.providers.list
      if (seq !== loadSeqRef.current) return; // 丢弃过期旧回包
      setAccounts(res.accounts as AccountView[]); // 更新账号列表
      setGroups(res.groups as RoutingGroupView[]); // 更新路由组列表
    } catch (err) {
      if (seq !== loadSeqRef.current) return; // 忽略过期错误
      toast.error(err instanceof Error ? err.message : "加载 Providers 列表失败"); // 展示错误提示
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false); // 结束当前序号的加载状态
      }
    }
  }, [listProviders, toast]);

  useEffect(() => { // 首次挂载拉取 Providers 状态；卸载时作废任何在途模型拉取防止旧回包写状态
    void refreshProviders(); // 执行首屏只读查询
    const guard = discoveryGuardRef.current;
    return () => {
      guard.invalidate();
    };
  }, [refreshProviders]);

  useEffect(() => { // 向壳层统一刷新按钮注册 Providers 只读加载器
    return registerRefresh?.(refreshProviders);
  }, [refreshProviders, registerRefresh]);

  useSubscription(eventsStreamSubscription, {}, (event) => { // 监听服务端 providers_changed 事件实时刷新 UI
    if (event.kind === "providers_changed" || event.kind === "runtime_changed") {
      void refreshProviders(); // 收到变更推送后重新拉取脱敏视图
    }
  });

  const targetChangedWhileEditing = useMemo(
    () => Boolean(editingAccountId && editingBaseline && hasFormTargetChanged(editingBaseline, formDraft)),
    [editingAccountId, editingBaseline, formDraft],
  );

  const invalidateDiscovery = useCallback((clearResults: boolean) => { // 作废在途模型发现请求并按需清理旧目标发现列表
    discoveryGuardRef.current.invalidate();
    setDiscovering(false);
    if (clearResults) {
      setDiscoveredModels(null);
      setDiscoveryTruncated(false);
      setDiscoveryError(null);
    }
  }, []);

  const setFormDraft = useCallback((updater: AccountFormDraft | ((prev: AccountFormDraft) => AccountFormDraft)) => { // 保持局部草稿字段更新不丢失手填状态
    setEditorState((prev) => {
      const nextDraft = typeof updater === "function" ? updater(prev.draft) : updater;
      const nextState = nextDraft === prev.draft ? prev : { ...prev, draft: nextDraft };
      editorStateRef.current = nextState;
      return nextState;
    });
  }, []);

  const commitTargetTransition = useCallback( // 统一提交目标变更结果：仅当有效目标真实变化时作废发现缓存、清理错误并同步清空未应用手填草稿
    (result: TargetTransitionResult) => {
      if (result.labelAutoFilled !== undefined) {
        labelAutoFilledRef.current = result.labelAutoFilled;
      }
      if (result.state !== editorStateRef.current) {
        editorStateRef.current = result.state;
        setEditorState(result.state);
      }
      if (result.targetChanged) {
        invalidateDiscovery(true);
        setAccountFormError(null);
      }
    },
    [invalidateDiscovery],
  );

  const resetAccountForm = useCallback(() => { // 重置 API Key 账号表单并清空任何输入态密钥与在途发现
    invalidateDiscovery(true); // 取消/关闭表单时立即作废旧拉取回包
    setEditingNeedsCredentials(false); // 清除待补凭据提示
    setEditingAccountId(null); // 回到新建态
    setEditingBaseline(null); // 清除编辑基线
    labelAutoFilledRef.current = false; // 清除自动标签标记
    const emptyState = createEmptyAccountEditorState();
    editorStateRef.current = emptyState;
    setEditorState(emptyState); // 清空全部表单草稿、临时密钥与未应用手填模型草稿
    setAccountFormError(null); // 清空错误
  }, [invalidateDiscovery]);

  const handleSelectPresetVariant = useCallback( // 选中预设变体（仅在有效目标变化时同步清空未应用手填草稿、旧密钥与旧拉取结果，同目标保留用户编辑）
    (provider: ProviderPresetEntry, variant: ProviderPresetVariant) => {
      commitTargetTransition(
        applyPresetVariantToEditorState(editorStateRef.current, provider, variant, {
          wasLabelAutoFilled: labelAutoFilledRef.current,
        }),
      );
    },
    [commitTargetTransition],
  );

  const handleSelectRestrictedProvider = useCallback( // 选中仅含受限条目的厂商（仅展示说明/OAuth 引导，不自动填充占位 URL）
    (provider: ProviderPresetEntry) => {
      invalidateDiscovery(true);
      setFormDraft((prev) => ({
        ...applyCustomModeToDraft(prev),
        presetId: provider.id,
        variantId: null,
      }));
      setAccountFormError(null);
    },
    [invalidateDiscovery, setFormDraft],
  );

  const handleSelectCustomMode = useCallback(() => { // 切换为自定义手动模式并清空临时输入密钥与旧拉取结果
    invalidateDiscovery(true);
    setFormDraft((prev) => applyCustomModeToDraft(prev));
    setAccountFormError(null);
  }, [invalidateDiscovery, setFormDraft]);

  const handleTriggerDiscovery = useCallback(async () => { // 手动触发只读模型发现（严格遵循 operationId + AbortSignal 旧回包守卫）
    const built = buildDiscoverModelsPayload({
      editingAccountId,
      editingNeedsCredentials,
      baseline: editingBaseline,
      draft: formDraft,
    });
    if (!built.ok) {
      invalidateDiscovery(false);
      setDiscoveryError(built.message);
      return;
    }

    const op = discoveryGuardRef.current.begin(); // 生成单调 operationId 并中止任何在途旧请求
    setDiscovering(true);
    setDiscoveryError(null);
    try {
      const res = await discoverModels(built.payload);
      if (!discoveryGuardRef.current.isActive(op)) return; // 丢弃因关闭/换目标/改 Key/改鉴权/连续拉取而失效的旧回包
      if (!res.ok) {
        setDiscoveryError(`[${res.code}] ${res.message}`);
        return;
      }
      setDiscoveredModels(res.models);
      setDiscoveryTruncated(res.truncated);
      setFormDraft((prev) => mergeDiscoveredModelsIntoDraft(prev, res.models)); // 仅补齐未知字段，保留已有勾选与手动补充
    } catch (err) {
      if (!discoveryGuardRef.current.isActive(op)) return;
      setDiscoveryError(err instanceof Error ? err.message : "拉取模型列表失败");
    } finally {
      if (discoveryGuardRef.current.isActive(op)) {
        setDiscovering(false);
      }
    }
  }, [discoverModels, editingAccountId, editingBaseline, editingNeedsCredentials, formDraft, invalidateDiscovery]);

  const handleToggleDiscoveredModel = useCallback((model: ProviderModelMetadata, selected: boolean) => { // 勾选或取消勾选发现的模型（不自动提交）
    setFormDraft((prev) => toggleDiscoveredModelSelection(prev, model, selected));
    setAccountFormError(null);
  }, []);

  const handleApplyManualModel = useCallback(() => { // 校验并写入手填模型 ID 及可选限制/能力到当前表单草稿
    const current = editorStateRef.current;
    const applied = applyManualModelMetadataToDraft(current.draft, current.manualDraft);
    if (!applied.ok) {
      const errState: AccountEditorState = { ...current, manualError: applied.message };
      editorStateRef.current = errState;
      setEditorState(errState);
      return;
    }
    const nextState: AccountEditorState = {
      ...current,
      draft: applied.draft,
      manualDraft: createEmptyManualModelDraft(),
      manualError: null,
    };
    editorStateRef.current = nextState;
    setEditorState(nextState);
    setAccountFormError(null);
  }, []);

  const handleEditModelMetadata = useCallback( // 打开手填面板并回填指定模型的既有元数据供局部编辑
    (modelId: string) => {
      const current = editorStateRef.current;
      const existing = current.draft.modelMetadataMap[modelId];
      const nextState: AccountEditorState = {
        ...current,
        manualOpen: true,
        manualError: null,
        manualDraft: {
          id: modelId,
          displayName: existing?.displayName ?? "",
          contextWindowText: existing?.contextWindow !== undefined ? String(existing.contextWindow) : "",
          maxInputTokensText: existing?.maxInputTokens !== undefined ? String(existing.maxInputTokens) : "",
          maxOutputTokensText: existing?.maxOutputTokens !== undefined ? String(existing.maxOutputTokens) : "",
          imageInput: existing?.capabilities?.imageInput,
          reasoning: existing?.capabilities?.reasoning,
          toolCalling: existing?.capabilities?.toolCalling,
          inputModalities: existing?.capabilities?.inputModalities,
          outputModalities: existing?.capabilities?.outputModalities,
        },
      };
      editorStateRef.current = nextState;
      setEditorState(nextState);
    },
    [],
  );

  const handleSaveAccount = useCallback(async () => { // 校验并提交 API Key / 预设账号（绝不在前端持久化明文密钥）
    const current = editorStateRef.current;
    const prepared = prepareAccountUpsertFromEditorState({
      editingAccountId,
      editingNeedsCredentials,
      baseline: editingBaseline,
      editorState: current,
    });
    if (!prepared.ok) {
      if (prepared.manualError || prepared.nextDraft) {
        const nextState: AccountEditorState = {
          ...current,
          ...(prepared.nextDraft ? { draft: prepared.nextDraft } : {}),
          ...(prepared.manualError ? { manualError: prepared.manualError } : {}),
        };
        editorStateRef.current = nextState;
        setEditorState(nextState);
      }
      setAccountFormError(prepared.message);
      return;
    }
    if (prepared.nextDraft !== current.draft) {
      const nextState: AccountEditorState = {
        ...current,
        draft: prepared.nextDraft,
        manualError: null,
      };
      editorStateRef.current = nextState;
      setEditorState(nextState);
    }

    setAccountSubmitting(true); // 锁定提交状态
    setAccountFormError(null); // 清空旧错误
    try {
      const res = await upsertAccount(prepared.payload); // 调用 pcc.providers.upsert_account
      if (!res.ok) { // 服务端结构化业务拒绝
        setAccountFormError(`[${res.code}] ${res.message}`); // 展示拒绝原因
        return;
      }
      toast.show(`已保存账号 ${res.account.label}（${res.account.maskedSecret}）`, { variant: "success" }); // 仅在吐司展示脱敏掩码
      resetAccountForm(); // 清空表单与内存中的密钥输入态
      await refreshProviders(); // 刷新最新账号列表
      onRefreshRuntime(); // 同步更新顶部配置版本号
    } catch (err) {
      setAccountFormError(err instanceof Error ? err.message : "保存账号失败"); // 展示传输或校验错误
    } finally {
      setAccountSubmitting(false); // 释放提交锁
    }
  }, [
    editingAccountId,
    editingBaseline,
    editingNeedsCredentials, // 补配模式校验非空 Key
    onRefreshRuntime,
    refreshProviders,
    resetAccountForm,
    toast,
    upsertAccount,
  ]);

  const handleStartEditAccount = useCallback( // 将已有账号非敏感字段、模式与逐模型元数据回填表单供修改
    (acct: AccountView) => {
      invalidateDiscovery(true); // 切换编辑目标时立即作废并清理旧发现状态
      const pathMode: ProviderPathMode = acct.pathMode ?? "legacy";
      const credentialMode: ProviderCredentialMode = acct.credentialMode ?? "protocol-default";
      const initialMetadataMap: Record<string, ProviderModelMetadata> = {};
      for (const item of acct.modelMetadata ?? []) {
        initialMetadataMap[item.id] = item;
      }
      setEditingNeedsCredentials(Boolean(acct.needsCredentials)); // 同一编辑表单显示补齐提示
      if (acct.needsCredentials) apiKeyInputRef.current?.focus(); // 点击补齐时滚动聚焦安全输入
      setEditingAccountId(acct.accountId); // 记录待编辑账号 ID
      setEditingBaseline({
        protocol: acct.protocol,
        baseUrl: acct.baseUrl,
        pathMode,
        credentialMode,
      }); // 锁定原目标快照用于跨目标改写校验
      labelAutoFilledRef.current = false;
      const editState: AccountEditorState = {
        draft: {
          presetId: null,
          variantId: null,
          label: acct.label,
          protocol: acct.protocol,
          baseUrl: acct.baseUrl,
          pathMode,
          credentialMode,
          apiKey: "", // 密钥始终留空（不回填也不持有明文，同目标留空保持原密钥）
          modelsText: acct.models.join(", "),
          modelMetadataMap: initialMetadataMap,
          baselineMetadataIds: Object.keys(initialMetadataMap),
        },
        manualOpen: false,
        manualDraft: createEmptyManualModelDraft(),
        manualError: null,
      };
      editorStateRef.current = editState;
      setEditorState(editState);
      setAccountFormError(null); // 清理错误提示
    },
    [invalidateDiscovery],
  );

  const handleToggleAccount = useCallback( // 切换单个账号启用/禁用态（走后端 AccountCommitMutex）
    async (acct: AccountView) => {
      try {
        const res = await toggleAccount({ accountId: acct.accountId, disabled: !acct.disabled }); // 调用启停 RPC
        if (!res.ok) {
          toast.error(`[${res.code}] ${res.message}`); // 展示拒绝原因
          return;
        }
        toast.show(`${res.account.label} 已${res.account.disabled ? "禁用" : "启用"}`, { variant: "info" }); // 状态切换提示
        await refreshProviders(); // 刷新列表
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "切换账号状态失败"); // 异常处理
      }
    },
    [refreshProviders, toast, toggleAccount],
  );

  const handleTestAccount = useCallback( // 执行只读连通性探测（严格不修改账号启停态）
    async (acct: AccountView) => {
      try {
        const res = await testAccount({ accountId: acct.accountId }); // 调用只读探测 RPC
        setTestResults((prev) => ({
          ...prev,
          [acct.accountId]: { ok: res.ok, message: res.message, latencyMs: res.latencyMs },
        })); // 记录最近探测结论
        if (res.ok) {
          toast.show(`${acct.label} 连通正常（${res.latencyMs}ms）`, { variant: "success" }); // 探测成功提示
        } else {
          toast.error(`${acct.label} 探测失败：${res.message}`); // 探测失败提示
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "连通探测异常"; // 捕获异常
        setTestResults((prev) => ({
          ...prev,
          [acct.accountId]: { ok: false, message: msg, latencyMs: 0 },
        }));
        toast.error(msg); // 弹出错误
      }
    },
    [testAccount, toast],
  );

  const handleDeleteAccount = useCallback( // 删除指定账号并释放其 Vault 凭据
    async (acct: AccountView) => {
      try {
        const res = await deleteAccount({ accountId: acct.accountId }); // 调用删除 RPC
        if (!res.ok) {
          toast.error(`[${res.code}] ${res.message}`); // 展示拒绝错误
          return;
        }
        if (editingAccountId === acct.accountId) resetAccountForm(); // 若正编辑该账号则清空表单
        toast.show(`已删除账号 ${acct.label}`, { variant: "info" }); // 删除反馈
        await refreshProviders(); // 刷新账号与路由组
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "删除账号失败"); // 异常处理
      }
    },
    [deleteAccount, editingAccountId, refreshProviders, resetAccountForm, toast],
  );

  const handleSaveGroup = useCallback(async () => { // 新增路由组并处理 DUPLICATE_ROUTING_GROUP 拒绝
    const name = groupNameDraft.trim(); // 清理组名
    const modelAlias = groupAliasDraft.trim(); // 清理别名
    if (!name || !modelAlias) {
      setGroupFormError("请填写路由组名称与对外模型别名。"); // 必填校验
      return;
    }
    const members = groupMembersDraft // 解析按优先级排列的 accountId:upstreamModel 条目
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .map((pair) => {
        const sepIdx = pair.indexOf(":"); // 允许模型名自身含冒号，仅按首个冒号拆分
        if (sepIdx <= 0) return { accountId: pair, upstreamModel: modelAlias }; // 省略上游模型时默认与别名同名
        return {
          accountId: pair.slice(0, sepIdx).trim(),
          upstreamModel: pair.slice(sepIdx + 1).trim() || modelAlias,
        };
      });

    setGroupSubmitting(true); // 锁定提交
    setGroupFormError(null); // 清除旧错误
    try {
      const res = await upsertGroup({ name, modelAlias, members }); // 调用 pcc.providers.upsert_group
      if (!res.ok) { // 重名路由组等业务拒绝
        setGroupFormError(`[${res.code}] ${res.message}`); // 展示可读错误
        return;
      }
      toast.show(`已保存路由组 ${res.group.name} (${res.group.modelAlias})`, { variant: "success" }); // 成功提示
      setGroupNameDraft(""); // 清空名称
      setGroupAliasDraft(""); // 清空别名
      setGroupMembersDraft(""); // 清空成员
      await refreshProviders(); // 刷新列表
    } catch (err) {
      setGroupFormError(err instanceof Error ? err.message : "保存路由组失败"); // 异常处理
    } finally {
      setGroupSubmitting(false); // 释放锁
    }
  }, [groupAliasDraft, groupMembersDraft, groupNameDraft, refreshProviders, toast, upsertGroup]);

  const handleDeleteGroup = useCallback( // 删除指定路由组
    async (group: RoutingGroupView) => {
      try {
        const res = await deleteGroup({ groupId: group.groupId }); // 调用删除组 RPC
        if (!res.ok) {
          toast.error(`[${res.code}] ${res.message}`); // 错误提示
          return;
        }
        toast.show(`已删除路由组 ${group.name}`, { variant: "info" }); // 成功反馈
        await refreshProviders(); // 刷新列表
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "删除路由组失败"); // 异常反馈
      }
    },
    [deleteGroup, refreshProviders, toast],
  );

  const handleStartOAuth = useCallback( // 发起指定厂商的 OAuth 授权会话
    async (provider: OAuthProvider) => {
      const label = oauthLabelDraft.trim() || `${provider}-account-${accounts.filter((a) => a.oauthProvider === provider).length + 1}`; // 缺省自动生成独立多号标签
      setOauthBusy(true); // 锁定 OAuth 按钮
      setOauthError(null); // 清空旧错误
      try {
        const res = await startOAuth({ provider, accountLabel: label }); // 调用 pcc.oauth.start
        if (!res.ok) {
          setOauthError(`[${res.code}] ${res.message}`); // 展示配置无效原因
          return;
        }
        setActiveSession({
          sessionId: res.sessionId,
          provider,
          accountLabel: label,
          authorizeUrl: res.authorizeUrl,
          callbackMode: res.callbackMode,
          state: res.state,
          expiresAt: res.expiresAt,
          status: "pending",
        }); // 记录活跃 OAuth 会话
        setCallbackDraft(""); // 清空旧回调输入
        toast.show(
          `${provider} OAuth 已发起（模式：${res.callbackMode === "local" ? "本地回环回调" : "粘贴回调 URL"}）`,
          { variant: "info" },
        ); // 反馈回调模式
      } catch (err) {
        setOauthError(err instanceof Error ? err.message : "发起 OAuth 授权失败"); // 展示异常
      } finally {
        setOauthBusy(false); // 释放锁
      }
    },
    [accounts, oauthLabelDraft, startOAuth, toast],
  );

  const handleSubmitOAuthCallback = useCallback(async () => { // 提交粘贴的回调 URL 或授权码完成令牌交换
    if (!activeSession) return; // 无活跃会话忽略
    const rawCallback = callbackDraft.trim(); // 读取回调文本
    if (!rawCallback) {
      setOauthError("请粘贴回调完整 URL 或授权码。"); // 必填校验
      return;
    }
    setOauthBusy(true); // 锁定提交
    setOauthError(null); // 清空旧错误
    try {
      const res = await submitOAuthCallback({ // 调用 pcc.oauth.submit_callback
        sessionId: activeSession.sessionId,
        callbackUrlOrCode: rawCallback,
        state: activeSession.state,
      });
      if (!res.ok) { // state 失配、过期或重放等业务拒绝
        setOauthError(`[${res.code}] ${res.message}`); // 展示错误码与说明
        return;
      }
      setCallbackDraft(""); // 立即清空回调原文防止残留于输入状态
      setActiveSession((prev) =>
        prev ? { ...prev, status: "completed", accountId: res.accountId, error: undefined } : null,
      ); // 标记会话完成
      toast.show(`OAuth 授权完成（账号 ${res.accountId} · epoch #${res.credentialEpoch}）`, { variant: "success" }); // 成功提示
      await refreshProviders(); // 刷新账号列表
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : "提交 OAuth 回调失败"); // 异常处理
    } finally {
      setOauthBusy(false); // 释放锁
    }
  }, [activeSession, callbackDraft, refreshProviders, submitOAuthCallback, toast]);

  const handleRefreshOAuthStatus = useCallback(async () => { // 主动查询 OAuth 会话最新状态（本地自动回调后同步）
    if (!activeSession) return; // 无会话忽略
    setOauthBusy(true); // 锁定操作
    try {
      const res = await queryOAuthStatus({ sessionId: activeSession.sessionId }); // 调用 pcc.oauth.status
      setActiveSession((prev) =>
        prev ? { ...prev, status: res.status, accountId: res.accountId, error: res.error } : null,
      ); // 更新会话状态
      if (res.status === "completed") { // 若本地回调已完成，刷新账号列表
        toast.show(`OAuth 会话已完成（${res.accountId ?? ""}）`, { variant: "success" });
        await refreshProviders();
      }
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : "查询 OAuth 状态失败"); // 异常处理
    } finally {
      setOauthBusy(false); // 释放锁
    }
  }, [activeSession, queryOAuthStatus, refreshProviders, toast]);

  const handleCancelOAuth = useCallback(async () => { // 取消在途 OAuth 会话并关闭本地回调监听
    if (!activeSession) return; // 无会话忽略
    setOauthBusy(true); // 锁定操作
    try {
      const res = await cancelOAuth({ sessionId: activeSession.sessionId }); // 调用 pcc.oauth.cancel
      if (!res.ok) {
        setOauthError(`取消失败 [${res.code}]`); // 展示拒绝原因
        return;
      }
      setCallbackDraft(""); // 清空回调草稿
      setActiveSession((prev) => (prev ? { ...prev, status: "cancelled" } : null)); // 标记已取消
      toast.show("已取消当前 OAuth 会话", { variant: "info" }); // 反馈提示
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : "取消 OAuth 会话失败"); // 异常提示
    } finally {
      setOauthBusy(false); // 释放锁
    }
  }, [activeSession, cancelOAuth, toast]);

  return (
    <View testID="pcc-tab-panel-providers" style={styles.container}>
      {/* 1. 网关数据面与上游账号列表区块 */}
      <View style={[styles.card, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
        <View style={styles.rowBetween}>
          <View style={styles.titleRow}>
            <Icon name="KeyRound" size={16} color={theme.colors.accent} />
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              上游账号池（{accounts.length}）
            </Text>
          </View>
          <Pressable
            testID="pcc-providers-refresh-btn"
            accessibilityRole="button"
            onPress={() => {
              void refreshProviders(); // 手动刷新脱敏账号视图
            }}
            style={[styles.btn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }]}
          >
            <Icon name="RefreshCw" size={13} color={theme.colors.foreground} />
            <Text style={[styles.btnText, { color: theme.colors.foreground }]}>
              {loading ? "加载中..." : "刷新"}
            </Text>
          </Pressable>
        </View>

        <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
          数据面端点：{runtimeStatus.bindHost}:{runtimeStatus.activePort ?? runtimeStatus.configuredPort}（支持
          /v1/chat/completions · /v1/responses · /v1/messages · /v1beta/models；凭据仅存 Vault，页面仅显示掩码）
        </Text>

        {accounts.length === 0 ? (
          <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
            暂未配置上游账号，可在下方添加四协议 API Key / 中转账号或发起三厂商 OAuth 登录。
          </Text>
        ) : (
          accounts.map((acct) => {
            const stateTone = accountStateColor(acct.state, theme); // 计算状态徽章语义色
            const probe = testResults[acct.accountId]; // 读取最近一次连通探测结论
            return (
              <View
                key={acct.accountId}
                testID={`pcc-account-row-${acct.accountId}`}
                style={[styles.itemBox, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
              >
                <View style={styles.rowBetween}>
                  <View style={styles.titleRow}>
                    <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>{acct.label}</Text>
                    <View
                      testID={`pcc-account-status-${acct.accountId}`}
                      style={[styles.badge, { borderColor: stateTone, backgroundColor: theme.colors.surface1 }]}
                    >
                      <Text style={[styles.badgeText, { color: stateTone }]}>
                        {formatAccountStateLabel(acct.state)}
                      </Text>
                    </View>
                    <View style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }]}>
                      <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                        {acct.authType === "oauth" ? `OAuth:${acct.oauthProvider}` : acct.protocol}
                      </Text>
                    </View>
                    {acct.pathMode === "base-relative" && (
                      <View
                        testID={`pcc-account-pathmode-${acct.accountId}`}
                        style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
                      >
                        <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                          {formatPathModeLabel(acct.pathMode)}
                        </Text>
                      </View>
                    )}
                    {acct.credentialMode && acct.credentialMode !== "protocol-default" && (
                      <View
                        testID={`pcc-account-credmode-${acct.accountId}`}
                        style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
                      >
                        <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                          {formatCredentialModeLabel(acct.credentialMode)}
                        </Text>
                      </View>
                    )}
                    {/* 待补凭据账号保存后仍显示为可编辑的独立状态。 */}
                    {acct.needsCredentials && (
                      <View testID={`pcc-account-needs-credentials-${acct.accountId}`} style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
                        <Text style={[styles.badgeText, { color: theme.colors.foreground }]}>待补凭据</Text>
                      </View>
                    )}
                  </View>

                  <View style={styles.actionRow}>
                    <Pressable
                      testID={`pcc-account-toggle-${acct.accountId}`}
                      disabled={acct.needsCredentials} // 完成密钥配置前不可启用
                      accessibilityRole="button"
                      onPress={() => {
                        void handleToggleAccount(acct); // 切换启用/禁用
                      }}
                      style={[styles.btn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }]}
                    >
                      <Text style={[styles.btnText, { color: theme.colors.foreground }]}>
                        {acct.disabled ? "启用" : "禁用"}
                      </Text>
                    </Pressable>

                    <Pressable
                      testID={`pcc-account-test-${acct.accountId}`}
                      accessibilityRole="button"
                      onPress={() => {
                        void handleTestAccount(acct); // 只读连通探测
                      }}
                      style={[styles.btn, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 }]}
                    >
                      <Text style={[styles.btnText, { color: theme.colors.accent }]}>探测</Text>
                    </Pressable>

                    {acct.authType === "api_key" && (
                      <Pressable
                        testID={`pcc-account-edit-${acct.accountId}`}
                        accessibilityRole="button"
                        onPress={() => handleStartEditAccount(acct)}
                        style={[styles.btn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
                      >
                        <Text style={[styles.btnText, { color: theme.colors.foreground }]}>{acct.needsCredentials ? "补全凭据" : "编辑"}</Text>
                      </Pressable>
                    )}

                    <Pressable
                      testID={`pcc-account-delete-${acct.accountId}`}
                      accessibilityRole="button"
                      onPress={() => {
                        void handleDeleteAccount(acct); // 删除账号及 Vault 凭据
                      }}
                      style={[styles.btn, { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 }]}
                    >
                      <Text style={[styles.btnText, { color: theme.colors.statusDanger }]}>删除</Text>
                    </Pressable>
                  </View>
                </View>

                <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
                  ID: {acct.accountId} · Base URL: {acct.baseUrl} · 掩码: {acct.maskedSecret} · Epoch #{acct.credentialEpoch}
                  {acct.models.length > 0 ? ` · 模型: ${acct.models.join(", ")}` : ""}
                </Text>

                {acct.modelMetadata && acct.modelMetadata.length > 0 && (
                  <Text
                    testID={`pcc-account-metadata-${acct.accountId}`}
                    style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}
                  >
                    模型元数据：{formatModelMetadataSummary(acct.modelMetadata)}
                  </Text>
                )}

                {probe && (
                  <Text
                    testID={`pcc-account-probe-${acct.accountId}`}
                    style={[
                      styles.mutedText,
                      { color: probe.ok ? theme.colors.statusSuccess : theme.colors.statusDanger },
                    ]}
                  >
                    最近探测：{probe.ok ? "成功" : "失败"}（{probe.latencyMs}ms）· {probe.message}
                  </Text>
                )}
              </View>
            );
          })
        )}
      </View>

      {/* 2. 四协议 API Key / 供应商快配与编辑表单（纯 RN + Paseo 主题） */}
      <View style={[styles.card, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
        <View style={styles.rowBetween}>
          <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
            {editingAccountId ? `编辑上游账号 (${editingAccountId})` : "新增上游账号 / Provider"}
          </Text>
          {editingAccountId && (
            <Pressable
              testID="pcc-account-form-cancel-btn"
              accessibilityRole="button"
              onPress={resetAccountForm}
              style={[styles.btn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }]}
            >
              <Text style={[styles.btnText, { color: theme.colors.foreground }]}>取消编辑</Text>
            </Pressable>
          )}
        </View>

        <ProviderPresetPicker
          theme={theme}
          selectedPresetId={formDraft.presetId}
          selectedVariantId={formDraft.variantId}
          onSelectVariant={handleSelectPresetVariant}
          onSelectRestrictedOnly={handleSelectRestrictedProvider}
          onSelectCustom={handleSelectCustomMode}
          onStartOAuth={(oauthProvider) => {
            void handleStartOAuth(oauthProvider);
          }}
        />

        <View style={isWideForm ? styles.twoColRow : styles.stackCol}>
          <View style={isWideForm ? styles.colFlex : styles.colFull}>
            <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>账号名称</Text>
            <TextInput
              testID="pcc-account-label-input"
              value={formDraft.label}
              onChangeText={(text) => {
                labelAutoFilledRef.current = false;
                setFormDraft((prev) => ({ ...prev, label: text }));
              }}
              placeholder="账号名称（如 openrouter-primary）"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface0 },
              ]}
            />
          </View>

          <View style={isWideForm ? styles.colFlex : styles.colFull}>
            <View style={styles.rowBetween}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>API Key</Text>
              <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>
                {formDraft.credentialMode === "loopback-none" ? "环回免 Key" : "Vault 托管"}
              </Text>
            </View>
            <TextInput
              testID="pcc-account-apikey-input"
              ref={apiKeyInputRef} // 复用当前密钥输入焦点
              value={formDraft.credentialMode === "loopback-none" ? "" : formDraft.apiKey}
              editable={formDraft.credentialMode !== "loopback-none"}
              onChangeText={(text) => {
                invalidateDiscovery(false); // 改 Key 后立即作废在途模型发现旧回包
                setFormDraft((prev) => ({ ...prev, apiKey: text }));
              }}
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
                styles.input,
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

        <View style={styles.fieldGroup}>
          <View style={styles.rowBetween}>
            <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>API URL</Text>
            <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>可编辑</Text>
          </View>
          <TextInput
            testID="pcc-account-baseurl-input"
            value={formDraft.baseUrl}
            onChangeText={(text) => {
              // 改动原因：通过统一目标切换入口同步处理 URL 变更、清旧 Key/元数据与丢弃未应用手填草稿；影响范围：client/tabs/providers/ProvidersTab.tsx
              commitTargetTransition(applyBaseUrlChangeToEditorState(editorStateRef.current, text));
            }}
            placeholder="上游 Base URL（如 https://openrouter.ai/api/v1 或 http://127.0.0.1:11434/v1）"
            placeholderTextColor={theme.colors.foregroundMuted}
            autoCapitalize="none"
            style={[
              styles.input,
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
          onChangeModelsText={(text) => setFormDraft((prev) => ({ ...prev, modelsText: text }))}
          onTriggerDiscovery={() => {
            void handleTriggerDiscovery();
          }}
          onToggleModel={handleToggleDiscoveredModel}
          onToggleManualOpen={(open) => {
            setEditorState((prev) => {
              const nextState: AccountEditorState = {
                ...prev,
                manualOpen: open !== undefined ? open : !prev.manualOpen,
                manualError: null,
              };
              editorStateRef.current = nextState;
              return nextState;
            });
          }}
          onChangeManualDraft={(next) => {
            setEditorState((prev) => {
              const nextState: AccountEditorState = {
                ...prev,
                manualDraft: next,
                manualError: prev.manualError ? null : prev.manualError,
              };
              editorStateRef.current = nextState;
              return nextState;
            });
          }}
          onApplyManualDraft={handleApplyManualModel}
          onEditModelMetadata={handleEditModelMetadata}
        />

        {/* 协议与路径/鉴权模式微调区（选中预设后仍可自由改写） */}
        <View style={[styles.modeBox, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}>
          <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>协议（可手动改写）</Text>
          <View style={styles.actionRow}>
            {PROTOCOL_OPTIONS.map((opt) => {
              const active = formDraft.protocol === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  testID={`pcc-protocol-opt-${opt.value}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => {
                    commitTargetTransition(applyModeChangeToEditorState(editorStateRef.current, { protocol: opt.value }));
                  }}
                  style={[
                    styles.btn,
                    {
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                    },
                  ]}
                >
                  <Text style={[styles.btnText, { color: active ? theme.colors.accent : theme.colors.foreground }]}>
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View style={isWideForm ? styles.twoColRow : styles.stackCol}>
            <View style={isWideForm ? styles.colFlex : styles.colFull}>
              <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>API 路径约定</Text>
              <View style={styles.actionRow}>
                {PATH_MODE_OPTIONS.map((opt) => {
                  const active = formDraft.pathMode === opt.value;
                  return (
                    <Pressable
                      key={opt.value}
                      testID={`pcc-pathmode-opt-${opt.value}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => {
                        commitTargetTransition(applyModeChangeToEditorState(editorStateRef.current, { pathMode: opt.value }));
                      }}
                      style={[
                        styles.btn,
                        {
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                        },
                      ]}
                    >
                      <Text style={[styles.btnText, { color: active ? theme.colors.accent : theme.colors.foreground }]}>
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={isWideForm ? styles.colFlex : styles.colFull}>
              <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>鉴权模式</Text>
              <View style={styles.actionRow}>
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
                      onPress={() => {
                        commitTargetTransition(
                          applyModeChangeToEditorState(editorStateRef.current, { credentialMode: opt.value }),
                        );
                      }}
                      style={[
                        styles.btn,
                        {
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                        },
                      ]}
                    >
                      <Text style={[styles.btnText, { color: active ? theme.colors.accent : theme.colors.foreground }]}>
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
              styles.noticeBox,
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
                styles.mutedText,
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
            style={[styles.noticeBox, { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 }]}
          >
            <Text style={[styles.mutedText, { color: theme.colors.statusWarning }]}>
              已修改上游目标（URL / 协议 / 路径或鉴权模式），保存前须重新输入 API Key，不会复用原 Vault 密钥。
            </Text>
          </View>
        )}

        {accountFormError && (
          <View testID="pcc-account-form-error" accessibilityRole="alert" style={[styles.errorBox, { borderColor: theme.colors.statusDanger }]}>
            <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>{accountFormError}</Text>
          </View>
        )}

        <View style={styles.rowBetween}>
          <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
            {formatProtocolLabel(formDraft.protocol)} · {formatPathModeLabel(formDraft.pathMode)} ·{" "}
            {formatCredentialModeLabel(formDraft.credentialMode)}
          </Text>
          <Pressable
            testID="pcc-account-save-btn"
            accessibilityRole="button"
            disabled={accountSubmitting}
            onPress={() => {
              void handleSaveAccount(); // 提交 API Key / 预设账号
            }}
            style={[styles.btn, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 }]}
          >
            <Text style={[styles.btnText, { color: theme.colors.accent }]}>
              {accountSubmitting ? "保存中..." : editingAccountId ? "更新账号" : "保存账号"}
            </Text>
          </Pressable>
        </View>
      </View>

      {/* 3. 三厂商 OAuth 多账号登录与回调控制区块 */}
      <View style={[styles.card, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
        <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
          三厂商 OAuth 多账号授权（Codex / Claude / Antigravity）
        </Text>

        <TextInput
          testID="pcc-oauth-label-input"
          value={oauthLabelDraft}
          onChangeText={setOauthLabelDraft}
          placeholder="OAuth 账号标签（留空自动编号；填同名标签执行重授权 epoch+1）"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[styles.input, { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface0 }]}
        />

        <View style={styles.actionRow}>
          {OAUTH_PROVIDERS.map((item) => (
            <Pressable
              key={item.value}
              testID={`pcc-oauth-start-${item.value}`}
              accessibilityRole="button"
              disabled={oauthBusy}
              onPress={() => {
                void handleStartOAuth(item.value); // 发起对应厂商 OAuth 会话
              }}
              style={[styles.btn, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 }]}
            >
              <Text style={[styles.btnText, { color: theme.colors.accent }]}>{item.label}</Text>
            </Pressable>
          ))}
        </View>

        {activeSession && (
          <View
            testID="pcc-oauth-session-card"
            style={[styles.itemBox, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 }]}
          >
            <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>
              会话 {activeSession.sessionId} · {activeSession.provider} ({activeSession.accountLabel}) · 状态：
              {activeSession.status}
            </Text>
            <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
              回调模式：{activeSession.callbackMode}
              {activeSession.accountId ? ` · 已绑定账号：${activeSession.accountId}` : ""}
            </Text>

            <View style={styles.actionRow}>
              <Pressable
                testID="pcc-oauth-open-url-btn"
                accessibilityRole="button"
                onPress={() => {
                  void Linking.openURL(activeSession.authorizeUrl); // 拉起系统浏览器执行授权
                }}
                style={[styles.btn, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 }]}
              >
                <Text style={[styles.btnText, { color: theme.colors.accent }]}>打开授权页</Text>
              </Pressable>

              <Pressable
                testID="pcc-oauth-status-btn"
                accessibilityRole="button"
                disabled={oauthBusy}
                onPress={() => {
                  void handleRefreshOAuthStatus(); // 查询回调状态
                }}
                style={[styles.btn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
              >
                <Text style={[styles.btnText, { color: theme.colors.foreground }]}>检查状态</Text>
              </Pressable>

              {activeSession.status === "pending" && (
                <Pressable
                  testID="pcc-oauth-cancel-btn"
                  accessibilityRole="button"
                  disabled={oauthBusy}
                  onPress={() => {
                    void handleCancelOAuth(); // 取消会话并释放本地回调端口
                  }}
                  style={[styles.btn, { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 }]}
                >
                  <Text style={[styles.btnText, { color: theme.colors.statusDanger }]}>取消会话</Text>
                </Pressable>
              )}
            </View>

            {activeSession.status === "pending" && (
              <>
                <TextInput
                  testID="pcc-oauth-callback-input"
                  value={callbackDraft}
                  onChangeText={setCallbackDraft}
                  placeholder="粘贴完整回调 URL 或授权码（提交后立即清理）"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  style={[styles.input, { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface1 }]}
                />
                <View style={styles.actionRow}>
                  <Pressable
                    testID="pcc-oauth-submit-btn"
                    accessibilityRole="button"
                    disabled={oauthBusy}
                    onPress={() => {
                      void handleSubmitOAuthCallback(); // 提交回调换取凭据
                    }}
                    style={[styles.btn, { borderColor: theme.colors.statusSuccess, backgroundColor: theme.colors.surface2 }]}
                  >
                    <Text style={[styles.btnText, { color: theme.colors.statusSuccess }]}>提交回调完成授权</Text>
                  </Pressable>
                </View>
              </>
            )}
          </View>
        )}

        {oauthError && (
          <View testID="pcc-oauth-error" accessibilityRole="alert" style={[styles.errorBox, { borderColor: theme.colors.statusDanger }]}>
            <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>{oauthError}</Text>
          </View>
        )}
      </View>

      {/* 4. 路由组与 Failover 优先级编排区块 */}
      <View style={[styles.card, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
        <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
          路由组与 Failover 策略（{groups.length}）
        </Text>

        {groups.map((group) => (
          <View
            key={group.groupId}
            testID={`pcc-group-row-${group.groupId}`}
            style={[styles.itemBox, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
          >
            <View style={styles.rowBetween}>
              <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>
                {group.name} → 别名 {group.modelAlias}
              </Text>
              <Pressable
                testID={`pcc-group-delete-${group.groupId}`}
                accessibilityRole="button"
                onPress={() => {
                  void handleDeleteGroup(group); // 删除路由组
                }}
                style={[styles.btn, { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 }]}
              >
                <Text style={[styles.btnText, { color: theme.colors.statusDanger }]}>删除</Text>
              </Pressable>
            </View>
            <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
              优先级成员：{group.members.length > 0 ? group.members.map((m) => `${m.accountId}:${m.upstreamModel}`).join(" → ") : "（空组 · 不可路由）"}
            </Text>
          </View>
        ))}

        <TextInput
          testID="pcc-group-name-input"
          value={groupNameDraft}
          onChangeText={setGroupNameDraft}
          placeholder="路由组名称（重名拒绝，如 default-code）"
          placeholderTextColor={theme.colors.foregroundMuted}
          autoCapitalize="none"
          style={[styles.input, { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface0 }]}
        />
        <TextInput
          testID="pcc-group-alias-input"
          value={groupAliasDraft}
          onChangeText={setGroupAliasDraft}
          placeholder="对外模型别名（如 qa-model）"
          placeholderTextColor={theme.colors.foregroundMuted}
          autoCapitalize="none"
          style={[styles.input, { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface0 }]}
        />
        <TextInput
          testID="pcc-group-members-input"
          value={groupMembersDraft}
          onChangeText={setGroupMembersDraft}
          placeholder="成员列表（逗号分隔 accountId:upstreamModel）"
          placeholderTextColor={theme.colors.foregroundMuted}
          autoCapitalize="none"
          style={[styles.input, { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface0 }]}
        />

        {groupFormError && (
          <View testID="pcc-group-form-error" accessibilityRole="alert" style={[styles.errorBox, { borderColor: theme.colors.statusDanger }]}>
            <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>{groupFormError}</Text>
          </View>
        )}

        <View style={styles.actionRow}>
          <Pressable
            testID="pcc-group-save-btn"
            accessibilityRole="button"
            disabled={groupSubmitting}
            onPress={() => {
              void handleSaveGroup(); // 保存路由组
            }}
            style={[styles.btn, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 }]}
          >
            <Text style={[styles.btnText, { color: theme.colors.accent }]}>
              {groupSubmitting ? "保存中..." : "创建路由组"}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({ // 纯 RN 局部样式表（不依赖 client/shell/ 保持 M1 目录独立）
  container: { gap: 12 }, // 区块垂直间距
  card: { borderRadius: 12, borderWidth: 1, padding: 14, gap: 10 }, // 分区卡片
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }, // 左右两端对齐行
  titleRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }, // 标题与徽章组合行
  sectionTitle: { fontSize: 14, fontWeight: "700" }, // 区块标题字体
  itemTitle: { fontSize: 13, fontWeight: "600" }, // 条目标题字体
  mutedText: { fontSize: 12 }, // 辅助说明字体
  itemBox: { borderRadius: 10, borderWidth: 1, padding: 10, gap: 6 }, // 单个账号/路由组/会话条目容器
  badge: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, borderWidth: 1 }, // 状态圆角徽章
  badgeText: { fontSize: 11, fontWeight: "600" }, // 状态徽章字体
  actionRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }, // 横向按钮组
  btn: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1 }, // 标准交互按钮
  btnText: { fontSize: 12, fontWeight: "600" }, // 按钮字体
  input: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 7, fontSize: 13 }, // 标准文本输入框
  twoColRow: { flexDirection: "row", alignItems: "flex-start", gap: 10 }, // 宽屏双栏输入行
  stackCol: { flexDirection: "column", gap: 10 }, // 窄屏单栏堆叠
  colFlex: { flex: 1, minWidth: 200, gap: 4 }, // 宽屏自适应等宽列
  colFull: { width: "100%", gap: 4 }, // 窄屏全宽列
  fieldGroup: { gap: 4 }, // 单字段标签与输入容器
  fieldLabel: { fontSize: 12, fontWeight: "600" }, // 字段标题
  hintTag: { fontSize: 11 }, // 字段右侧轻量提示
  modeBox: { borderRadius: 10, borderWidth: 1, padding: 10, gap: 8 }, // 协议与路径/鉴权模式容器
  noticeBox: { borderRadius: 8, borderWidth: 1, padding: 8 }, // 环回免 Key 或重输密钥提示盒
  errorBox: { borderWidth: 1, borderRadius: 8, padding: 8 }, // 可访问性错误提示盒
  errorText: { fontSize: 12, fontWeight: "500" }, // 错误提示文本
});
