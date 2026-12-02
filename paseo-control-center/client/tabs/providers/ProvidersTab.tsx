import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、引用与副作用钩子
import { Linking, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from "react-native"; // 引入纯 React Native 原生组件与视口尺寸钩子
import { useRpc, useSubscription } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 与事件订阅钩子
import { Icon, useToast } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 Lucide 图标与吐司提示组件
import type {
  ProviderCredentialMode,
  ProviderPathMode,
  ProviderPresetEntry,
  ProviderPresetVariant,
} from "../../../shared/provider-presets"; // 引入共享预设与路径/鉴权模式类型
import {
  type ProviderModelMetadata,
  type RoutingGroupViewSchema,
  type UpstreamAccountViewSchema,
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
  providersTestGroupRpc,
  providersToggleAccountRpc,
  providersUpsertAccountRpc,
  providersUpsertGroupRpc,
} from "../../../shared/rpc"; // 引入 Providers、路由组与 OAuth RPC 契约
import type { ClientTabProps } from "../../../shared/types"; // 引入统一前端 Tab 入参类型
import { ConfirmModal } from "../../shell/ConfirmModal"; // 复用 T03 全站破坏性操作二次确认弹窗
import {
  getAccountStateMeta,
  isCompactViewport,
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  resolveThemeToneColor,
} from "../../shell/tokens"; // 复用 T03 全局设计 Token 与全中文状态映射
import { AccountFormModal } from "./AccountFormModal"; // 引入按需弹窗化的账号新增/编辑表单
import {
  createOAuthLaunchCoordinator,
  createOAuthLaunchGateState,
  type OAuthLaunchSource,
} from "./oauth-launch-gate"; // 引入覆盖 OAuth 面板与账号预设双入口的共享同步门禁与单调代际控制器
import { createOAuthPoller, type OAuthPollerSnapshot } from "./oauth-poller"; // 引入代际防线 OAuth 有界轮询器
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
} from "./providerPresetHelpers"; // 复用既有预设与模型元数据纯状态路径（applyBaseUrlChangeToEditorState 内部委托 applyBaseUrlChangeToDraft 目标守卫）
import {
  createEditRouteGroupDraft,
  createEmptyRouteGroupDraft,
  extractDomainLabel,
  filterAccountsBySearch,
  filterRoutingGroupsBySearch,
  findAffectedRoutingGroups,
  findGroupAliasModelCollision,
  resolveMemberAccountInfo,
  validateAndBuildGroupPayload,
  type RouteGroupDraft,
} from "./providers-helpers"; // 引入搜索、成员解析与路由组可视化编排辅助函数
import { RouteGroupModal } from "./RouteGroupModal"; // 引入路由组可视化编排器弹窗

// 改动原因：按方案 A 重构 ProvidersTab 为「三胶囊子分段 + 搜索栏 + 2 列账号卡 + 账号弹窗 + 路由组可视化编排弹窗 + OAuth 有界轮询 + ConfirmModal 二次确认」；业务背景：彻底消除大长条平铺表单、接入壳层统一刷新并保护未关闭弹窗草稿（03 §3.2, §6.3 / T04）；影响范围：client/tabs/providers/

type ProvidersSubTab = "accounts" | "groups" | "oauth"; // 三大二级胶囊子分段枚举
type ProviderProtocol = "openai_chat" | "openai_responses" | "anthropic_messages" | "gemini"; // 四类受支持上游线协议
type OAuthProvider = "codex" | "claude" | "antigravity"; // 三类受支持 OAuth 厂商
type AccountView = typeof UpstreamAccountViewSchema["_output"]; // 脱敏上游账号只读视图类型
type RoutingGroupView = typeof RoutingGroupViewSchema["_output"]; // 路由组只读视图类型
type TestGroupResult = Extract<typeof providersTestGroupRpc.output["_output"], { ok: true }>; // 改动原因：通过 RPC 契约 output 属性推导路由组试跑成功返回结构；影响范围：client/tabs/providers/ProvidersTab.tsx

interface ActiveOAuthSession { // 当前活跃或刚结束的 OAuth 会话展示状态
  sessionId: string; // 会话 ID
  provider: OAuthProvider; // 厂商标识
  accountLabel: string; // 账号标签
  authorizeUrl: string; // PKCE 授权页 URL
  callbackMode: "local" | "paste"; // 回调模式
  state: string; // 防 CSRF state
  expiresAt: number; // 会话过期时间
  status: "pending" | "completed" | "cancelled" | "expired" | "failed"; // 服务端最新状态
  accountId?: string; // 完成后绑定账号 ID
  error?: string; // 脱敏错误文案
}

type ConfirmDeleteTarget =
  | { kind: "account"; account: AccountView; affectedGroups: string[] } // 待确认删除的上游账号及受影响路由组
  | { kind: "group"; group: RoutingGroupView }; // 待确认删除的路由组

const OAUTH_PROVIDERS: readonly { value: OAuthProvider; label: string; hint: string }[] = [ // 三厂商 OAuth 授权入口配置
  { value: "codex", label: "Codex OAuth", hint: "强制 prompt=login，1455 占口自动降级粘贴回调" },
  { value: "claude", label: "Claude OAuth", hint: "PKCE 授权流，支持自动检测或粘贴回调码" },
  { value: "antigravity", label: "Antigravity OAuth", hint: "独立多号授权，自动探测关联项目 ID" },
];

function formatOAuthPhaseLabel(phase: OAuthPollerSnapshot["phase"], remainingSec: number): { label: string; tone: "accent" | "success" | "danger" | "warning" | "muted" } { // 将 OAuth 轮询阶段转换为全中文状态徽标
  switch (phase) {
    case "polling":
      return { label: `自动轮询中 · 剩余 ${remainingSec}s`, tone: "accent" }; // 自动轮询倒计时
    case "completed":
      return { label: "授权已完成", tone: "success" }; // 授权完成
    case "timeout":
      return { label: "轮询超时 (90s)", tone: "warning" }; // 达到 90s 硬截止
    case "failed":
      return { label: "授权失败", tone: "danger" }; // 失败终态
    case "expired":
      return { label: "会话已过期", tone: "danger" }; // 过期终态
    case "cancelled":
      return { label: "已取消", tone: "muted" }; // 取消终态
    default:
      return { label: "等待授权", tone: "muted" }; // 空闲占位
  }
}

function formatTestGroupStatusReason(reason: TestGroupResult["statusReason"]): string { // 试跑外层就绪状态中文解释
  switch (reason) {
    case "ready":
      return "路由组就绪";
    case "group_disabled":
      return "路由组已停用";
    case "empty_group":
      return "路由组无成员";
    default:
      return "暂无可用候选成员";
  }
}

function formatSkippedReason(reason: string): string { // 试跑跳过成员原因中文映射
  switch (reason) {
    case "missing_account":
      return "账号已被删除";
    case "cooldown":
      return "账号冷却中";
    case "auth_expired":
      return "凭据已过期";
    case "disabled":
      return "账号已禁用";
    case "invalid_target":
      return "目标地址无效";
    case "api_key_required":
      return "缺少 Vault 凭据";
    default:
      return reason;
  }
}

export function ProvidersTab({
  theme,
  runtimeStatus,
  onRefreshRuntime,
  registerRefresh,
  onOpenQuickImport,
}: ClientTabProps) { // 方案 A 模型与路由主面板（三胶囊分段 + 弹窗化表单 + 统一刷新护草稿）
  const { width: windowWidth } = useWindowDimensions(); // 监听窗口宽度响应紧凑/双列断点
  const isCompact = isCompactViewport(undefined, windowWidth); // 复用 tokens.ts 统一窄屏断点判断
  const toast = useToast(); // 宿主提示吐司

  const listProviders = useRpc(providersListRpc); // 拉取账号与路由组列表
  const discoverModels = useRpc(providersDiscoverModelsRpc); // 只读模型发现
  const upsertAccount = useRpc(providersUpsertAccountRpc); // 新增/编辑账号
  const deleteAccount = useRpc(providersDeleteAccountRpc); // 删除账号
  const toggleAccount = useRpc(providersToggleAccountRpc); // 启停账号
  const testAccount = useRpc(providersTestAccountRpc); // 单账号连通探测
  const upsertGroup = useRpc(providersUpsertGroupRpc); // 新增/编辑路由组
  const testGroup = useRpc(providersTestGroupRpc); // 路由组干跑/首候选探测
  const deleteGroup = useRpc(providersDeleteGroupRpc); // 删除路由组
  const startOAuth = useRpc(oauthStartRpc); // 发起 OAuth 会话
  const submitOAuthCallback = useRpc(oauthSubmitCallbackRpc); // 提交粘贴回调码
  const queryOAuthStatus = useRpc(oauthStatusRpc); // 查询 OAuth 状态
  const cancelOAuth = useRpc(oauthCancelRpc); // 取消 OAuth 会话

  const [activeSubTab, setActiveSubTab] = useState<ProvidersSubTab>("accounts"); // 当前二级胶囊子分段
  const [searchQuery, setSearchQuery] = useState(""); // 账号/路由组共享检索关键词

  const loadSeqRef = useRef(0); // 只读列表拉取单调序号（防旧回包覆盖新态）
  const [accounts, setAccounts] = useState<AccountView[]>([]); // 上游账号列表
  const [groups, setGroups] = useState<RoutingGroupView[]>([]); // 路由组列表
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; message: string; latencyMs: number }>>({}); // 账号探测缓存
  const [groupTestResults, setGroupTestResults] = useState<Record<string, { ok: true; data: TestGroupResult } | { ok: false; message: string }>>({}); // 路由组试跑结果缓存
  const [testingGroupId, setTestingGroupId] = useState<string | null>(null); // 正在试跑中的路由组 ID

  // 账号弹窗独立状态（关闭时零渲染占位；列表刷新时绝不重置已打开弹窗草稿）
  const [accountModalOpen, setAccountModalOpen] = useState(false); // 账号新增/编辑弹窗显隐
  const [editingAccountId, setEditingAccountId] = useState<string | null>(null); // null 为新建，非空为编辑
  const [editingBaseline, setEditingBaseline] = useState<AccountTargetBaseline | null>(null); // 编辑目标基线
  const [editorState, setEditorState] = useState<AccountEditorState>(createEmptyAccountEditorState); // 统一编辑器状态
  const editorStateRef = useRef<AccountEditorState>(editorState);
  editorStateRef.current = editorState;
  const { draft: formDraft } = editorState;
  const labelAutoFilledRef = useRef(false); // 标记标签是否来自预设自动建议
  const apiKeyInputRef = useRef<TextInput>(null); // 补全凭据聚焦引用
  const [editingNeedsCredentials, setEditingNeedsCredentials] = useState(false); // 是否待补凭据编辑
  const [accountFormError, setAccountFormError] = useState<string | null>(null); // 账号弹窗错误提示
  const [accountSubmitting, setAccountSubmitting] = useState(false); // 账号提交锁
  const discoveryGuardRef = useRef(createDiscoveryRequestGuard()); // 模型发现竞态守卫
  const [discoveredModels, setDiscoveredModels] = useState<ProviderModelMetadata[] | null>(null);
  const [discoveryTruncated, setDiscoveryTruncated] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);

  // 路由组可视化编排弹窗状态
  const [groupModalOpen, setGroupModalOpen] = useState(false); // 路由组弹窗显隐
  const [groupDraft, setGroupDraft] = useState<RouteGroupDraft>(() => createEmptyRouteGroupDraft([])); // 路由组编排草稿
  const [groupFormError, setGroupFormError] = useState<string | null>(null); // 路由组错误提示
  const [groupSubmitting, setGroupSubmitting] = useState(false); // 路由组提交锁

  // 删除二次确认弹窗状态
  const [deleteTarget, setDeleteTarget] = useState<ConfirmDeleteTarget | null>(null); // 待二次确认删除对象
  const [deleteSubmitting, setDeleteSubmitting] = useState(false); // 删除确认提交中锁定
  const [deleteError, setDeleteError] = useState<string | null>(null); // 删除失败内联错误

  // OAuth 授权与代际有界轮询状态
  const [oauthLabelDraft, setOauthLabelDraft] = useState(""); // OAuth 账号标签输入
  const [activeSession, setActiveSession] = useState<ActiveOAuthSession | null>(null); // 当前活跃会话元数据
  const [pollerSnapshot, setPollerSnapshot] = useState<OAuthPollerSnapshot | null>(null); // 轮询器只读快照
  const [callbackDraft, setCallbackDraft] = useState(""); // 粘贴回调码输入
  const [oauthError, setOauthError] = useState<string | null>(null); // OAuth 错误提示
  const [oauthBusy, setOauthBusy] = useState(false); // OAuth 提交按钮锁
  const oauthStartingRef = useRef(false); // 同步门禁镜像标记（防止 React 批处理窗口双入口并发重入）
  const oauthLaunchOpIdRef = useRef(0); // 单调递增 OAuth 启动代际序号（与共享门禁同步推进）
  const oauthLaunchGateRef = useRef(createOAuthLaunchGateState()); // 面板与预设共用的底层同步门禁状态

  const refreshProviders = useCallback(async () => { // 只读刷新列表（严禁覆盖任何弹窗草稿或 OAuth 输入状态）
    const seq = ++loadSeqRef.current;
    try {
      const res = await listProviders({});
      if (seq !== loadSeqRef.current) return; // 丢弃过期回包
      setAccounts(res.accounts as AccountView[]);
      setGroups(res.groups as RoutingGroupView[]);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      toast.error(err instanceof Error ? err.message : "加载模型与路由列表失败");
    }
  }, [listProviders, toast]);

  useEffect(() => { // 首次挂载拉取列表并在卸载时作废模型发现守卫与 OAuth 启动门禁
    void refreshProviders();
    const guard = discoveryGuardRef.current;
    const gate = oauthLaunchGateRef.current;
    return () => {
      guard.invalidate();
      gate.currentOpId += 1;
      gate.activeOwnerOpId = null;
      gate.starting = false;
      oauthStartingRef.current = false;
      oauthLaunchOpIdRef.current = gate.currentOpId;
    };
  }, [refreshProviders]);

  useEffect(() => { // 注册到 ControlCenterScreen 顶栏唯一刷新入口
    return registerRefresh?.(refreshProviders);
  }, [refreshProviders, registerRefresh]);

  useSubscription(eventsStreamSubscription, {}, (event) => { // 监听服务端变更事件自动只读更新列表（保留未关闭弹窗草稿）
    if (event.kind === "providers_changed" || event.kind === "runtime_changed") {
      void refreshProviders();
    }
  });

  // 使用 refs 持有最新 OAuth RPC 与刷新回调，确保单一 OAuthPoller 实例跨渲染生命周期稳定
  const oauthCallbackRefs = useRef({
    queryOAuthStatus,
    refreshProviders,
    onRefreshRuntime,
    toast,
  });
  oauthCallbackRefs.current = { queryOAuthStatus, refreshProviders, onRefreshRuntime, toast };

  const oauthPoller = useMemo(
    () =>
      createOAuthPoller({
        queryStatus: ({ sessionId }) => oauthCallbackRefs.current.queryOAuthStatus({ sessionId }), // 经当前最新 RPC 句柄查询状态
        onStateChange: (snap) => {
          setPollerSnapshot(snap); // 同步驱动倒计时与手动检查按钮状态
        },
        onCompleted: (res) => { // 授权完成时刷新 1 次账号列表并同步更新会话卡片
          setActiveSession((prev) =>
            prev && prev.sessionId === res.sessionId
              ? { ...prev, status: "completed", accountId: res.accountId, error: undefined }
              : prev,
          );
          setCallbackDraft("");
          oauthCallbackRefs.current.toast.show(
            `OAuth 授权完成${res.accountId ? `（${res.accountId}）` : ""}`,
            { variant: "success" },
          );
          void oauthCallbackRefs.current.refreshProviders(); // 仅触发 1 次列表刷新
          oauthCallbackRefs.current.onRefreshRuntime();
        },
        onTerminal: (res) => { // 失败/取消/过期终态停止轮询并展示脱敏提示
          const message = res.error ?? `OAuth 会话已结束 (${res.status})`;
          setActiveSession((prev) =>
            prev && prev.sessionId === res.sessionId
              ? { ...prev, status: res.status, error: message }
              : prev,
          );
          setOauthError(message);
        },
      }),
    [],
  );

  useEffect(() => { // 组件卸载时清理全部 OAuth 定时器与在途 AbortController
    return () => {
      oauthPoller.dispose();
    };
  }, [oauthPoller]);

  const accountsById = useMemo(() => new Map(accounts.map((a) => [a.accountId, a])), [accounts]); // 账号 ID 映射表
  const filteredAccounts = useMemo(() => filterAccountsBySearch(accounts, searchQuery), [accounts, searchQuery]); // 搜索过滤后的账号列表
  const filteredGroups = useMemo(
    () => filterRoutingGroupsBySearch(groups, accountsById, searchQuery),
    [accountsById, groups, searchQuery],
  ); // 搜索过滤后的路由组列表
  const oauthAccountCount = useMemo(() => accounts.filter((a) => a.authType === "oauth").length, [accounts]); // 已绑定 OAuth 账号数量

  const targetChangedWhileEditing = useMemo(
    () => Boolean(editingAccountId && editingBaseline && hasFormTargetChanged(editingBaseline, formDraft)),
    [editingAccountId, editingBaseline, formDraft],
  );

  const invalidateDiscovery = useCallback((clearResults: boolean) => { // 作废在途模型发现请求并按需清理发现列表
    discoveryGuardRef.current.invalidate();
    setDiscovering(false);
    if (clearResults) {
      setDiscoveredModels(null);
      setDiscoveryTruncated(false);
      setDiscoveryError(null);
    }
  }, []);

  const setFormDraft = useCallback((updater: AccountFormDraft | ((prev: AccountFormDraft) => AccountFormDraft)) => { // 局部更新草稿且保留手填状态
    setEditorState((prev) => {
      const nextDraft = typeof updater === "function" ? updater(prev.draft) : updater;
      const nextState = nextDraft === prev.draft ? prev : { ...prev, draft: nextDraft };
      editorStateRef.current = nextState;
      return nextState;
    });
  }, []);

  const commitTargetTransition = useCallback( // 仅在有效目标真实变化时作废发现缓存、清理错误并丢弃未应用手填草稿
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

  const resetAccountForm = useCallback(() => { // 重置账号弹窗草稿并清空临时密钥
    invalidateDiscovery(true);
    setEditingNeedsCredentials(false);
    setEditingAccountId(null);
    setEditingBaseline(null);
    labelAutoFilledRef.current = false;
    const emptyState = createEmptyAccountEditorState();
    editorStateRef.current = emptyState;
    setEditorState(emptyState);
    setAccountFormError(null);
  }, [invalidateDiscovery]);

  const handleOpenAddAccount = useCallback(() => { // 打开「+ 新增账号」弹窗
    resetAccountForm();
    setAccountModalOpen(true);
  }, [resetAccountForm]);

  const handleCloseAccountModal = useCallback(() => { // 关闭账号弹窗并清理临时草稿
    setAccountModalOpen(false);
    resetAccountForm();
  }, [resetAccountForm]);

  const handleSelectPresetVariant = useCallback( // 统一经过 applyPresetVariantToEditorState 切换预设变体
    (provider: ProviderPresetEntry, variant: ProviderPresetVariant) => {
      commitTargetTransition(
        applyPresetVariantToEditorState(editorStateRef.current, provider, variant, {
          wasLabelAutoFilled: labelAutoFilledRef.current,
        }),
      );
    },
    [commitTargetTransition],
  );

  const handleSelectRestrictedProvider = useCallback( // 选中仅含受限条目的厂商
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

  const handleSelectCustomMode = useCallback(() => { // 切至自定义手填模式
    invalidateDiscovery(true);
    setFormDraft((prev) => applyCustomModeToDraft(prev));
    setAccountFormError(null);
  }, [invalidateDiscovery, setFormDraft]);

  const handleTriggerDiscovery = useCallback(async () => { // 触发只读模型发现并防并发乱序回包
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

    const op = discoveryGuardRef.current.begin();
    setDiscovering(true);
    setDiscoveryError(null);
    try {
      const res = await discoverModels(built.payload);
      if (!discoveryGuardRef.current.isActive(op)) return;
      if (!res.ok) {
        setDiscoveryError(`[${res.code}] ${res.message}`);
        return;
      }
      setDiscoveredModels(res.models);
      setDiscoveryTruncated(res.truncated);
      setFormDraft((prev) => mergeDiscoveredModelsIntoDraft(prev, res.models));
    } catch (err) {
      if (!discoveryGuardRef.current.isActive(op)) return;
      setDiscoveryError(err instanceof Error ? err.message : "拉取模型列表失败");
    } finally {
      if (discoveryGuardRef.current.isActive(op)) {
        setDiscovering(false);
      }
    }
  }, [discoverModels, editingAccountId, editingBaseline, editingNeedsCredentials, formDraft, invalidateDiscovery, setFormDraft]);

  const handleToggleDiscoveredModel = useCallback( // 勾选或取消模型选项
    (model: ProviderModelMetadata, selected: boolean) => {
      setFormDraft((prev) => toggleDiscoveredModelSelection(prev, model, selected));
      setAccountFormError(null);
    },
    [setFormDraft],
  );

  const handleApplyManualModel = useCallback(() => { // 写入手填模型元数据到当前草稿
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

  const handleEditModelMetadata = useCallback((modelId: string) => { // 回填单个模型元数据以局部编辑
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
  }, []);

  const handleSaveAccount = useCallback(async () => { // 经统一 prepareAccountUpsertFromEditorState 校验并提交账号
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

    setAccountSubmitting(true);
    setAccountFormError(null);
    try {
      const res = await upsertAccount(prepared.payload);
      if (!res.ok) {
        setAccountFormError(`[${res.code}] ${res.message}`);
        return;
      }
      toast.show(`已保存账号 ${res.account.label}（${res.account.maskedSecret}）`, { variant: "success" });
      handleCloseAccountModal();
      await refreshProviders();
      onRefreshRuntime();
    } catch (err) {
      setAccountFormError(err instanceof Error ? err.message : "保存账号失败");
    } finally {
      setAccountSubmitting(false);
    }
  }, [
    editingAccountId,
    editingBaseline,
    editingNeedsCredentials,
    handleCloseAccountModal,
    onRefreshRuntime,
    refreshProviders,
    toast,
    upsertAccount,
  ]);

  const handleStartEditAccount = useCallback( // 打开账号弹窗并回填既有非敏感配置
    (acct: AccountView) => {
      invalidateDiscovery(true);
      const pathMode: ProviderPathMode = acct.pathMode ?? "legacy";
      const credentialMode: ProviderCredentialMode = acct.credentialMode ?? "protocol-default";
      const initialMetadataMap: Record<string, ProviderModelMetadata> = {};
      for (const item of acct.modelMetadata ?? []) {
        initialMetadataMap[item.id] = item;
      }
      setEditingNeedsCredentials(Boolean(acct.needsCredentials));
      setEditingAccountId(acct.accountId);
      setEditingBaseline({
        protocol: acct.protocol,
        baseUrl: acct.baseUrl,
        pathMode,
        credentialMode,
      });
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
          apiKey: "",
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
      setAccountFormError(null);
      setAccountModalOpen(true); // 打开弹窗承载编辑表单
    },
    [invalidateDiscovery],
  );

  const handleToggleAccount = useCallback( // 切换账号启停状态
    async (acct: AccountView) => {
      try {
        const res = await toggleAccount({ accountId: acct.accountId, disabled: !acct.disabled });
        if (!res.ok) {
          toast.error(`[${res.code}] ${res.message}`);
          return;
        }
        toast.show(`${res.account.label} 已${res.account.disabled ? "禁用" : "启用"}`, { variant: "info" });
        await refreshProviders();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "切换账号状态失败");
      }
    },
    [refreshProviders, toast, toggleAccount],
  );

  const handleTestAccount = useCallback( // 单账号只读连通性探测
    async (acct: AccountView) => {
      try {
        const res = await testAccount({ accountId: acct.accountId });
        setTestResults((prev) => ({
          ...prev,
          [acct.accountId]: { ok: res.ok, message: res.message, latencyMs: res.latencyMs },
        }));
        if (res.ok) {
          toast.show(`${acct.label} 连通正常（${res.latencyMs}ms）`, { variant: "success" });
        } else {
          toast.error(`${acct.label} 探测失败：${res.message}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "连通探测异常";
        setTestResults((prev) => ({
          ...prev,
          [acct.accountId]: { ok: false, message: msg, latencyMs: 0 },
        }));
        toast.error(msg);
      }
    },
    [testAccount, toast],
  );

  // 路由组可视化弹窗与操作回调
  const handleOpenCreateGroup = useCallback(() => { // 打开「+ 新建路由组」可视化编排弹窗
    setGroupDraft(createEmptyRouteGroupDraft(accounts));
    setGroupFormError(null);
    setGroupModalOpen(true);
  }, [accounts]);

  const handleOpenEditGroup = useCallback((group: RoutingGroupView) => { // 打开路由组编辑弹窗并传入 groupId 原地更新
    setGroupDraft(createEditRouteGroupDraft(group));
    setGroupFormError(null);
    setGroupModalOpen(true);
  }, []);

  const handleSaveGroup = useCallback(async () => { // 校验并保存路由组（原地编辑或新建）
    const built = validateAndBuildGroupPayload(groupDraft);
    if (!built.ok) {
      setGroupFormError(built.message);
      return;
    }
    setGroupSubmitting(true);
    setGroupFormError(null);
    try {
      const res = await upsertGroup(built.payload);
      if (!res.ok) {
        setGroupFormError(`[${res.code}] ${res.message}`);
        return;
      }
      toast.show(`已保存路由组 ${res.group.name} (${res.group.modelAlias})`, { variant: "success" });
      setGroupModalOpen(false);
      await refreshProviders();
      onRefreshRuntime();
    } catch (err) {
      setGroupFormError(err instanceof Error ? err.message : "保存路由组失败");
    } finally {
      setGroupSubmitting(false);
    }
  }, [groupDraft, onRefreshRuntime, refreshProviders, toast, upsertGroup]);

  const handleToggleGroupDisabled = useCallback( // 显式传 disabled: true/false 切换路由组启停
    async (group: RoutingGroupView) => {
      if (group.members.length === 0 && group.disabled) {
        toast.error("空路由组请先点击「编辑」补充成员后再启用"); // 空组无法直接启用
        return;
      }
      try {
        const res = await upsertGroup({
          groupId: group.groupId,
          name: group.name,
          modelAlias: group.modelAlias,
          disabled: !group.disabled,
          members: group.members,
        });
        if (!res.ok) {
          toast.error(`[${res.code}] ${res.message}`);
          return;
        }
        toast.show(`路由组 ${res.group.name} 已${res.group.disabled ? "停用" : "启用"}`, { variant: "info" });
        await refreshProviders();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "切换路由组状态失败");
      }
    },
    [refreshProviders, toast, upsertGroup],
  );

  const handleTestGroup = useCallback( // 试跑验证路由组（区分 dry_run 与 probe，并明确分离外层 ok 与内层 probe?.ok）
    async (group: RoutingGroupView, mode: "dry_run" | "probe") => {
      setTestingGroupId(group.groupId);
      try {
        const res = await testGroup({ groupId: group.groupId, mode });
        if (!res.ok) {
          setGroupTestResults((prev) => ({
            ...prev,
            [group.groupId]: { ok: false, message: `[${res.code}] ${res.message}` },
          }));
          toast.error(`[${res.code}] ${res.message}`);
          return;
        }
        setGroupTestResults((prev) => ({
          ...prev,
          [group.groupId]: { ok: true, data: res },
        }));
        if (mode === "probe" && res.probe) {
          if (res.probe.ok) {
            toast.show(`${group.name} 首选探测成功（${res.probe.latencyMs}ms）`, { variant: "success" });
          } else {
            toast.error(`${group.name} 首选探测失败：${res.probe.message}`);
          }
        } else {
          toast.show(`${group.name}：${formatTestGroupStatusReason(res.statusReason)}`, {
            variant: res.statusReason === "ready" ? "success" : "info",
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "试跑路由组失败";
        setGroupTestResults((prev) => ({
          ...prev,
          [group.groupId]: { ok: false, message: msg },
        }));
        toast.error(msg);
      } finally {
        setTestingGroupId((prev) => (prev === group.groupId ? null : prev));
      }
    },
    [testGroup, toast],
  );

  // ConfirmModal 二次确认删除提交回调（取消时零 RPC 零副作用）
  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    setDeleteSubmitting(true);
    setDeleteError(null);
    try {
      if (deleteTarget.kind === "account") {
        const res = await deleteAccount({ accountId: deleteTarget.account.accountId });
        if (!res.ok) {
          setDeleteError(`[${res.code}] ${res.message}`);
          return;
        }
        if (editingAccountId === deleteTarget.account.accountId) {
          handleCloseAccountModal();
        }
        toast.show(`已删除账号 ${deleteTarget.account.label}`, { variant: "info" });
      } else {
        const res = await deleteGroup({ groupId: deleteTarget.group.groupId });
        if (!res.ok) {
          setDeleteError(`[${res.code}] ${res.message}`);
          return;
        }
        if (groupDraft.groupId === deleteTarget.group.groupId) {
          setGroupModalOpen(false);
        }
        toast.show(`已删除路由组 ${deleteTarget.group.name}`, { variant: "info" });
      }
      setDeleteTarget(null);
      await refreshProviders();
      onRefreshRuntime();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "删除失败");
    } finally {
      setDeleteSubmitting(false);
    }
  }, [
    deleteAccount,
    deleteGroup,
    deleteTarget,
    editingAccountId,
    groupDraft.groupId,
    handleCloseAccountModal,
    onRefreshRuntime,
    refreshProviders,
    toast,
  ]);

  // OAuth 授权发起（双入口共享同步门禁）、手动检查、提交回调与取消操作
  const launchOAuthWithSource = useCallback( // 由「面板按钮」与「账号预设 ProviderPresetPicker」共用的同步门禁启动入口
    async (provider: OAuthProvider, source: OAuthLaunchSource) => {
      const gate = oauthLaunchGateRef.current;
      // 同步同步门禁状态：任一入口已在启动中（oauthStartingRef.current === true）时直接拒绝第二个入口，确保唯一启动写入权
      const coordinator = createOAuthLaunchCoordinator({
        gate,
        startOAuth: (input) => startOAuth(input),
        resolveLabel: (targetProvider) =>
          oauthLabelDraft.trim() ||
          `${targetProvider}-account-${accounts.filter((a) => a.oauthProvider === targetProvider).length + 1}`,
        onBusyChange: (busy) => {
          // 仅当前持有 activeOwnerOpId 写入权的票据或显式 invalidate() 允许切换忙态，防止旧请求 finally 错乱解锁
          oauthStartingRef.current = gate.starting;
          oauthLaunchOpIdRef.current = gate.currentOpId;
          setOauthBusy(busy);
        },
        onSessionStarted: ({ provider: startedProvider, accountLabel, response: res }) => {
          // 仅当 ticket.opId === gate.currentOpId 时才会到达此处：安全写入活跃会话、清空草稿并启动新轮询
          setActiveSession({
            sessionId: res.sessionId,
            provider: startedProvider,
            accountLabel,
            authorizeUrl: res.authorizeUrl,
            callbackMode: res.callbackMode,
            state: res.state,
            expiresAt: res.expiresAt,
            status: "pending",
          });
          setCallbackDraft("");
          oauthPoller.startSession({ sessionId: res.sessionId, callbackMode: res.callbackMode }); // 启动 90s 有界代际轮询
          toast.show(
            `${startedProvider} OAuth 已发起（${res.callbackMode === "local" ? "自动本地回调 + 轮询" : "粘贴回调 URL"}）`,
            { variant: "info" },
          );
        },
        onError: (msg) => setOauthError(msg),
      });
      await coordinator.launch({ provider, source });
    },
    [accounts, oauthLabelDraft, oauthPoller, startOAuth, toast],
  );

  const handleStartOAuth = useCallback( // 从 OAuth 授权分段按钮启动授权（走共享门禁）
    async (provider: OAuthProvider) => {
      await launchOAuthWithSource(provider, "panel");
    },
    [launchOAuthWithSource],
  );

  const handleStartOAuthFromPreset = useCallback( // 从账号弹窗预设点击 OAuth 登录时：受共享门禁约束后关窗切分段并启动
    (provider: OAuthProvider) => {
      if (oauthStartingRef.current || oauthLaunchGateRef.current.starting) {
        return; // 已有面板或预设入口在途启动，禁止绕过忙态重复发起
      }
      handleCloseAccountModal(); // 关闭账号弹窗释放遮罩
      setActiveSubTab("oauth"); // 自动切至 OAuth 授权子分段
      void launchOAuthWithSource(provider, "preset"); // 启动并聚焦活跃 OAuth 会话卡
    },
    [handleCloseAccountModal, launchOAuthWithSource],
  );

  const handleSubmitOAuthCallback = useCallback(async () => { // 提交手动粘贴回调 URL/授权码完成换绑
    if (!activeSession) return;
    const rawCallback = callbackDraft.trim();
    if (!rawCallback) {
      setOauthError("请粘贴完整回调 URL 或授权码。");
      return;
    }
    setOauthBusy(true);
    setOauthError(null);
    try {
      const res = await submitOAuthCallback({
        sessionId: activeSession.sessionId,
        callbackUrlOrCode: rawCallback,
        state: activeSession.state,
      });
      if (!res.ok) {
        setOauthError(`[${res.code}] ${res.message}`);
        return;
      }
      setCallbackDraft("");
      oauthPoller.markTerminal("completed", { accountId: res.accountId }); // 立即停止轮询并收敛完成态
      setActiveSession((prev) =>
        prev ? { ...prev, status: "completed", accountId: res.accountId, error: undefined } : null,
      );
      toast.show(`OAuth 授权完成（账号 ${res.accountId} · epoch ${res.credentialEpoch}）`, { variant: "success" });
      await refreshProviders();
      onRefreshRuntime();
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : "提交 OAuth 回调失败");
    } finally {
      setOauthBusy(false);
    }
  }, [activeSession, callbackDraft, oauthPoller, onRefreshRuntime, refreshProviders, submitOAuthCallback, toast]);

  const handleManualOAuthCheck = useCallback(() => { // 点击「手动检查状态」立即走 poller.manualCheck() 释放新代际请求
    if (!activeSession) return;
    setOauthError(null);
    oauthPoller.manualCheck();
  }, [activeSession, oauthPoller]);

  const handleCancelOAuth = useCallback(async () => { // 取消在途 OAuth 会话并清理轮询定时器
    if (!activeSession) return;
    setOauthBusy(true);
    try {
      const res = await cancelOAuth({ sessionId: activeSession.sessionId });
      if (!res.ok) {
        setOauthError(`取消失败 [${res.code}]`);
        return;
      }
      setCallbackDraft("");
      oauthPoller.markTerminal("cancelled");
      setActiveSession((prev) => (prev ? { ...prev, status: "cancelled" } : null));
      toast.show("已取消当前 OAuth 会话", { variant: "info" });
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : "取消 OAuth 会话失败");
    } finally {
      setOauthBusy(false);
    }
  }, [activeSession, cancelOAuth, oauthPoller, toast]);

  const phaseMeta = pollerSnapshot ? formatOAuthPhaseLabel(pollerSnapshot.phase, pollerSnapshot.remainingSeconds) : null;
  const phaseColor = phaseMeta ? resolveThemeToneColor(theme, phaseMeta.tone) : theme.colors.foregroundMuted;

  return (
    <View testID="pcc-tab-panel-providers" style={styles.container}>
      {/* 1. 顶部紧凑工具栏：三胶囊子分段 + 搜索框 + 对应分段主操作按钮（已移除内部重复刷新按钮） */}
      <View style={[styles.toolbarCard, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
        <View style={styles.toolbarRow}>
          <View accessibilityRole="tablist" style={styles.subTabRow}>
            <Pressable
              testID="pcc-providers-subtab-accounts"
              accessibilityRole="tab"
              accessibilityState={{ selected: activeSubTab === "accounts" }}
              onPress={() => setActiveSubTab("accounts")}
              style={[
                styles.pillBtn,
                {
                  borderColor: activeSubTab === "accounts" ? theme.colors.accent : theme.colors.border,
                  backgroundColor: activeSubTab === "accounts" ? theme.colors.surface2 : theme.colors.surface0,
                },
              ]}
            >
              <Icon
                name="KeyRound"
                size={13}
                color={activeSubTab === "accounts" ? theme.colors.accent : theme.colors.foregroundMuted}
              />
              <Text
                style={[
                  styles.pillText,
                  { color: activeSubTab === "accounts" ? theme.colors.accent : theme.colors.foreground },
                ]}
              >
                上游账号 ({accounts.length})
              </Text>
            </Pressable>

            <Pressable
              testID="pcc-providers-subtab-groups"
              accessibilityRole="tab"
              accessibilityState={{ selected: activeSubTab === "groups" }}
              onPress={() => setActiveSubTab("groups")}
              style={[
                styles.pillBtn,
                {
                  borderColor: activeSubTab === "groups" ? theme.colors.accent : theme.colors.border,
                  backgroundColor: activeSubTab === "groups" ? theme.colors.surface2 : theme.colors.surface0,
                },
              ]}
            >
              <Icon
                name="GitBranch"
                size={13}
                color={activeSubTab === "groups" ? theme.colors.accent : theme.colors.foregroundMuted}
              />
              <Text
                style={[
                  styles.pillText,
                  { color: activeSubTab === "groups" ? theme.colors.accent : theme.colors.foreground },
                ]}
              >
                路由组 ({groups.length})
              </Text>
            </Pressable>

            <Pressable
              testID="pcc-providers-subtab-oauth"
              accessibilityRole="tab"
              accessibilityState={{ selected: activeSubTab === "oauth" }}
              onPress={() => setActiveSubTab("oauth")}
              style={[
                styles.pillBtn,
                {
                  borderColor: activeSubTab === "oauth" ? theme.colors.accent : theme.colors.border,
                  backgroundColor: activeSubTab === "oauth" ? theme.colors.surface2 : theme.colors.surface0,
                },
              ]}
            >
              <Icon
                name="ShieldCheck"
                size={13}
                color={activeSubTab === "oauth" ? theme.colors.accent : theme.colors.foregroundMuted}
              />
              <Text
                style={[
                  styles.pillText,
                  { color: activeSubTab === "oauth" ? theme.colors.accent : theme.colors.foreground },
                ]}
              >
                OAuth 授权 ({oauthAccountCount})
              </Text>
            </Pressable>
          </View>

          <View style={[styles.rightTools, isCompact && styles.rightToolsCompact]}>
            {activeSubTab !== "oauth" && (
              <TextInput
                testID="pcc-providers-search-input"
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder={activeSubTab === "accounts" ? "搜索账号 / 域名 / 模型..." : "搜索路由组 / 别名 / 成员..."}
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                style={[
                  styles.searchInput,
                  isCompact && styles.searchInputCompact,
                  { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface0 },
                ]}
              />
            )}

            {activeSubTab === "accounts" && (
              <Pressable
                testID="pcc-providers-add-account-btn"
                accessibilityRole="button"
                onPress={handleOpenAddAccount}
                style={[styles.primaryBtn, { borderColor: theme.colors.accent, backgroundColor: theme.colors.accent }]}
              >
                <Icon name="Plus" size={14} color={theme.colors.accentForeground} />
                <Text style={[styles.btnText, { color: theme.colors.accentForeground }]}>新增账号</Text>
              </Pressable>
            )}

            {activeSubTab === "groups" && (
              <View style={styles.actionRow}>
                {onOpenQuickImport && (
                  <Pressable
                    testID="pcc-providers-import-groups-btn"
                    accessibilityRole="button"
                    onPress={onOpenQuickImport}
                    style={[styles.btn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }]}
                  >
                    <Icon name="Download" size={13} color={theme.colors.foreground} />
                    <Text style={[styles.btnText, { color: theme.colors.foreground }]}>从 Magpie 导入路由组</Text>
                  </Pressable>
                )}
                <Pressable
                  testID="pcc-providers-add-group-btn"
                  accessibilityRole="button"
                  onPress={handleOpenCreateGroup}
                  style={[styles.primaryBtn, { borderColor: theme.colors.accent, backgroundColor: theme.colors.accent }]}
                >
                  <Icon name="Plus" size={14} color={theme.colors.accentForeground} />
                  <Text style={[styles.btnText, { color: theme.colors.accentForeground }]}>新建路由组</Text>
                </Pressable>
              </View>
            )}
          </View>
        </View>

        <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
          数据面端点：{runtimeStatus.bindHost}:{runtimeStatus.activePort ?? runtimeStatus.configuredPort}（凭据托管于 0600 Vault，界面仅显示脱敏掩码）
        </Text>
      </View>

      {/* 2. 分段一：上游账号（紧凑 2 列卡片网格，窄屏单列） */}
      {activeSubTab === "accounts" && (
        <View testID="pcc-providers-accounts-section" style={styles.sectionWrap}>
          {filteredAccounts.length === 0 ? (
            <View style={[styles.card, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
              <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
                {accounts.length === 0
                  ? "暂未配置上游账号，点击右上角「新增账号」添加 API Key / 中转账号，或切换至「OAuth 授权」登录。"
                  : "未找到匹配的账号，请调整搜索关键词。"}
              </Text>
            </View>
          ) : (
            <View style={isCompact ? styles.gridSingle : styles.gridTwoCol}>
              {filteredAccounts.map((acct) => {
                const cooldownSec =
                  acct.state === "cooldown" && typeof acct.cooldownUntil === "number" && acct.cooldownUntil > Date.now()
                    ? Math.ceil((acct.cooldownUntil - Date.now()) / 1_000)
                    : undefined;
                const stateMeta = getAccountStateMeta(acct.state, cooldownSec, acct.needsCredentials); // 复用 tokens.ts 全中文状态映射
                const stateTone = resolveThemeToneColor(theme, stateMeta.tone); // 解析宿主语义色
                const probe = testResults[acct.accountId];
                const domain = extractDomainLabel(acct.baseUrl);
                const affectedGroups = findAffectedRoutingGroups(acct.accountId, groups);

                return (
                  <View
                    key={acct.accountId}
                    testID={`pcc-account-row-${acct.accountId}`}
                    style={[
                      styles.accountCard,
                      isCompact ? styles.gridItemFull : styles.gridItemHalf,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                    ]}
                  >
                    <View style={styles.rowBetween}>
                      <View style={styles.titleRow}>
                        <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>{acct.label}</Text>
                        <View
                          testID={`pcc-account-status-${acct.accountId}`}
                          style={[styles.badge, { borderColor: stateTone, backgroundColor: theme.colors.surface2 }]}
                        >
                          <Text style={[styles.badgeText, { color: stateTone }]}>{stateMeta.label}</Text>
                        </View>
                        {acct.needsCredentials && (
                          <View
                            testID={`pcc-account-needs-credentials-${acct.accountId}`}
                            style={[styles.badge, { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 }]}
                          >
                            <Text style={[styles.badgeText, { color: theme.colors.statusWarning }]}>待补凭据</Text>
                          </View>
                        )}
                      </View>
                    </View>

                    <View style={styles.titleRow}>
                      <View style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}>
                        <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                          {acct.authType === "oauth" ? `OAuth:${acct.oauthProvider}` : formatProtocolLabel(acct.protocol)}
                        </Text>
                      </View>
                      <View style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}>
                        <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>{domain}</Text>
                      </View>
                      <View style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}>
                        <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                          {acct.models.length} 个模型
                        </Text>
                      </View>
                      {acct.pathMode === "base-relative" && (
                        <View
                          testID={`pcc-account-pathmode-${acct.accountId}`}
                          style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
                        >
                          <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                            {formatPathModeLabel(acct.pathMode)}
                          </Text>
                        </View>
                      )}
                      {acct.credentialMode && acct.credentialMode !== "protocol-default" && (
                        <View
                          testID={`pcc-account-credmode-${acct.accountId}`}
                          style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
                        >
                          <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                            {formatCredentialModeLabel(acct.credentialMode)}
                          </Text>
                        </View>
                      )}
                    </View>

                    <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                      掩码：{acct.maskedSecret} · Epoch {acct.credentialEpoch}
                      {acct.models.length > 0 ? ` · ${acct.models.join(", ")}` : ""}
                    </Text>

                    {acct.modelMetadata && acct.modelMetadata.length > 0 && (
                      <Text
                        testID={`pcc-account-metadata-${acct.accountId}`}
                        style={[styles.captionText, { color: theme.colors.foregroundMuted }]}
                      >
                        模型元数据：{formatModelMetadataSummary(acct.modelMetadata)}
                      </Text>
                    )}

                    {probe && (
                      <Text
                        testID={`pcc-account-probe-${acct.accountId}`}
                        style={[
                          styles.captionText,
                          { color: probe.ok ? theme.colors.statusSuccess : theme.colors.statusDanger },
                        ]}
                      >
                        最近探测：{probe.ok ? "成功" : "失败"}（{probe.latencyMs}ms）· {probe.message}
                      </Text>
                    )}

                    <View style={styles.actionRow}>
                      <Pressable
                        testID={`pcc-account-toggle-${acct.accountId}`}
                        disabled={acct.needsCredentials}
                        accessibilityRole="button"
                        onPress={() => {
                          void handleToggleAccount(acct);
                        }}
                        style={[
                          styles.btn,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface0,
                            opacity: acct.needsCredentials ? 0.45 : 1,
                          },
                        ]}
                      >
                        <Text style={[styles.btnText, { color: theme.colors.foreground }]}>
                          {acct.disabled ? "启用" : "禁用"}
                        </Text>
                      </Pressable>

                      <Pressable
                        testID={`pcc-account-test-${acct.accountId}`}
                        accessibilityRole="button"
                        onPress={() => {
                          void handleTestAccount(acct);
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
                          style={[styles.btn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
                        >
                          <Text style={[styles.btnText, { color: theme.colors.foreground }]}>
                            {acct.needsCredentials ? "补全凭据" : "编辑"}
                          </Text>
                        </Pressable>
                      )}

                      <Pressable
                        testID={`pcc-account-delete-${acct.accountId}`}
                        accessibilityRole="button"
                        onPress={() => {
                          setDeleteError(null);
                          setDeleteTarget({ kind: "account", account: acct, affectedGroups }); // 走 ConfirmModal 二次确认
                        }}
                        style={[styles.btn, { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 }]}
                      >
                        <Text style={[styles.btnText, { color: theme.colors.statusDanger }]}>删除</Text>
                      </Pressable>
                    </View>
                  </View>
                );
              })}
            </View>
          )}
        </View>
      )}

      {/* 3. 分段二：路由组与 Failover 编排列表 */}
      {activeSubTab === "groups" && (
        <View testID="pcc-providers-groups-section" style={styles.sectionWrap}>
          {filteredGroups.length === 0 ? (
            <View style={[styles.card, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
              <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
                {groups.length === 0
                  ? "暂未创建路由组，可点击「+ 新建路由组」可视化编排顺序 Failover，或点击「从 Magpie 导入路由组」。"
                  : "未找到匹配的路由组，请调整搜索关键词。"}
              </Text>
            </View>
          ) : (
            filteredGroups.map((group) => {
              const isDisabled = Boolean(group.disabled);
              const aliasCollisions = findGroupAliasModelCollision(group, accounts);
              const testRes = groupTestResults[group.groupId];
              const isTesting = testingGroupId === group.groupId;

              return (
                <View
                  key={group.groupId}
                  testID={`pcc-group-row-${group.groupId}`}
                  style={[styles.card, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
                >
                  <View style={styles.rowBetween}>
                    <View style={styles.titleRow}>
                      <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>{group.name}</Text>
                      <View style={[styles.badge, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 }]}>
                        <Text style={[styles.badgeText, { color: theme.colors.accent }]}>{group.modelAlias}</Text>
                      </View>
                      <View
                        testID={`pcc-group-status-${group.groupId}`}
                        style={[
                          styles.badge,
                          {
                            borderColor: isDisabled ? theme.colors.border : theme.colors.statusSuccess,
                            backgroundColor: theme.colors.surface0,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.badgeText,
                            { color: isDisabled ? theme.colors.foregroundMuted : theme.colors.statusSuccess },
                          ]}
                        >
                          {isDisabled ? "已停用" : "已启用"}
                        </Text>
                      </View>
                    </View>

                    <View style={styles.actionRow}>
                      <Pressable
                        testID={`pcc-group-test-${group.groupId}`}
                        accessibilityRole="button"
                        disabled={isTesting}
                        onPress={() => {
                          void handleTestGroup(group, "dry_run"); // 默认零发网干跑试跑验证
                        }}
                        style={[styles.btn, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 }]}
                      >
                        <Icon name="Play" size={12} color={theme.colors.accent} />
                        <Text style={[styles.btnText, { color: theme.colors.accent }]}>
                          {isTesting ? "试跑中..." : "试跑验证"}
                        </Text>
                      </Pressable>

                      <Pressable
                        testID={`pcc-group-probe-${group.groupId}`}
                        accessibilityRole="button"
                        disabled={isTesting}
                        onPress={() => {
                          void handleTestGroup(group, "probe"); // 可选探测第 1 位首选候选
                        }}
                        style={[styles.btn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
                      >
                        <Text style={[styles.btnText, { color: theme.colors.foreground }]}>实探首候选</Text>
                      </Pressable>

                      <Pressable
                        testID={`pcc-group-edit-${group.groupId}`}
                        accessibilityRole="button"
                        onPress={() => handleOpenEditGroup(group)}
                        style={[styles.btn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
                      >
                        <Text style={[styles.btnText, { color: theme.colors.foreground }]}>编辑</Text>
                      </Pressable>

                      <Pressable
                        testID={`pcc-group-toggle-${group.groupId}`}
                        accessibilityRole="button"
                        onPress={() => {
                          void handleToggleGroupDisabled(group); // 显式传 disabled: true/false
                        }}
                        style={[styles.btn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
                      >
                        <Text style={[styles.btnText, { color: theme.colors.foreground }]}>
                          {isDisabled ? "启用" : "停用"}
                        </Text>
                      </Pressable>

                      <Pressable
                        testID={`pcc-group-delete-${group.groupId}`}
                        accessibilityRole="button"
                        onPress={() => {
                          setDeleteError(null);
                          setDeleteTarget({ kind: "group", group }); // 经 ConfirmModal 二次确认删除路由组
                        }}
                        style={[styles.btn, { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 }]}
                      >
                        <Text style={[styles.btnText, { color: theme.colors.statusDanger }]}>删除</Text>
                      </Pressable>
                    </View>
                  </View>

                  {/* 顺序 Failover 成员链（展示可读账号名称 + 上游模型 + 中文健康徽标） */}
                  {group.members.length === 0 ? (
                    <View
                      testID={`pcc-group-empty-${group.groupId}`}
                      style={[
                        styles.noticeBox,
                        { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 },
                      ]}
                    >
                      <Text style={[styles.captionText, { color: theme.colors.statusWarning }]}>
                        暂无成员，请点击编辑补充
                      </Text>
                    </View>
                  ) : (
                    <View style={styles.memberChainRow}>
                      {group.members.map((member, idx) => {
                        const info = resolveMemberAccountInfo(member, accountsById);
                        const memberMeta = info.state
                          ? getAccountStateMeta(info.state, info.cooldownRemainingSec, info.needsCredentials)
                          : { label: "账号已删除", tone: "danger" as const };
                        const memberColor = resolveThemeToneColor(theme, memberMeta.tone);
                        return (
                          <View
                            key={`${group.groupId}-${idx}-${member.accountId}`}
                            style={[
                              styles.memberPill,
                              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                            ]}
                          >
                            <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                              {idx + 1}.
                            </Text>
                            <Text style={[styles.btnText, { color: theme.colors.foreground }]}>{info.label}</Text>
                            <Text style={[styles.captionText, { color: theme.colors.accent }]}>
                              {member.upstreamModel}
                            </Text>
                            <View style={[styles.badge, { borderColor: memberColor, backgroundColor: theme.colors.surface2 }]}>
                              <Text style={[styles.badgeText, { color: memberColor }]}>{memberMeta.label}</Text>
                            </View>
                          </View>
                        );
                      })}
                    </View>
                  )}

                  {aliasCollisions.length > 0 && (
                    <Text style={[styles.captionText, { color: theme.colors.statusWarning }]}>
                      提示：别名 {group.modelAlias} 与可用账号（{aliasCollisions.join("、")}）的声明模型重名，按路由优先级将优先命中本组。
                    </Text>
                  )}

                  {testRes && (
                    <View
                      testID={`pcc-group-test-result-${group.groupId}`}
                      style={[
                        styles.noticeBox,
                        {
                          borderColor: testRes.ok
                            ? testRes.data.probe
                              ? testRes.data.probe.ok
                                ? theme.colors.statusSuccess
                                : theme.colors.statusDanger
                              : testRes.data.statusReason === "ready"
                                ? theme.colors.statusSuccess
                                : theme.colors.statusWarning
                            : theme.colors.statusDanger,
                          backgroundColor: theme.colors.surface0,
                        },
                      ]}
                    >
                      {!testRes.ok ? (
                        <Text style={[styles.captionText, { color: theme.colors.statusDanger }]}>{testRes.message}</Text>
                      ) : (
                        <View style={{ gap: 4 }}>
                          <Text style={[styles.captionText, { color: theme.colors.foreground }]}>
                            校验结论：{formatTestGroupStatusReason(testRes.data.statusReason)} · 可用候选{" "}
                            {testRes.data.candidates.length} 个
                            {testRes.data.skipped.length > 0 ? ` · 跳过 ${testRes.data.skipped.length} 个` : ""}
                          </Text>
                          {testRes.data.candidates.length > 0 && (
                            <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                              候选链路：
                              {testRes.data.candidates
                                .map((c, idx) => `${idx + 1}. ${c.label} (${c.upstreamModel})`)
                                .join(" → ")}
                            </Text>
                          )}
                          {testRes.data.skipped.length > 0 && (
                            <Text style={[styles.captionText, { color: theme.colors.statusWarning }]}>
                              已跳过：
                              {testRes.data.skipped
                                .map((s) => `${s.label ?? s.accountId} (${formatSkippedReason(s.reason)})`)
                                .join("、")}
                            </Text>
                          )}
                          {testRes.data.probe && (
                            <Text
                              style={[
                                styles.captionText,
                                {
                                  color: testRes.data.probe.ok ? theme.colors.statusSuccess : theme.colors.statusDanger,
                                },
                              ]}
                            >
                              首候选实探（{accountsById.get(testRes.data.probe.attemptedAccountId)?.label ?? testRes.data.probe.attemptedAccountId} ·{" "}
                              {testRes.data.probe.upstreamModel}）：
                              {testRes.data.probe.ok ? "成功" : "失败"} · {testRes.data.probe.latencyMs}ms
                              {testRes.data.probe.statusCode ? ` · HTTP ${testRes.data.probe.statusCode}` : ""} ·{" "}
                              {testRes.data.probe.message}
                            </Text>
                          )}
                        </View>
                      )}
                    </View>
                  )}
                </View>
              );
            })
          )}
        </View>
      )}

      {/* 4. 分段三：OAuth 授权（三厂商发起 + 有界代际轮询进度卡） */}
      {activeSubTab === "oauth" && (
        <View testID="pcc-providers-oauth-section" style={styles.sectionWrap}>
          <View style={[styles.card, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              三厂商 OAuth 多账号授权（Codex / Claude / Antigravity）
            </Text>

            <TextInput
              testID="pcc-oauth-label-input"
              value={oauthLabelDraft}
              onChangeText={setOauthLabelDraft}
              placeholder="OAuth 账号标签（留空自动编号；填同名标签执行重授权）"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface0 },
              ]}
            />

            <View style={styles.actionRow}>
              {OAUTH_PROVIDERS.map((item) => (
                <Pressable
                  key={item.value}
                  testID={`pcc-oauth-start-${item.value}`}
                  accessibilityRole="button"
                  disabled={oauthBusy}
                  onPress={() => {
                    void handleStartOAuth(item.value);
                  }}
                  style={[styles.btn, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 }]}
                >
                  <Icon name="LogIn" size={13} color={theme.colors.accent} />
                  <Text style={[styles.btnText, { color: theme.colors.accent }]}>{item.label}</Text>
                </Pressable>
              ))}
            </View>

            {activeSession && (
              <View
                testID="pcc-oauth-session-card"
                style={[styles.itemBox, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 }]}
              >
                <View style={styles.rowBetween}>
                  <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>
                    {activeSession.provider} ({activeSession.accountLabel}) · 会话 {activeSession.sessionId}
                  </Text>
                  {phaseMeta && (
                    <View
                      testID="pcc-oauth-poller-phase"
                      style={[styles.badge, { borderColor: phaseColor, backgroundColor: theme.colors.surface2 }]}
                    >
                      <Text style={[styles.badgeText, { color: phaseColor }]}>{phaseMeta.label}</Text>
                    </View>
                  )}
                </View>

                <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                  回调模式：{activeSession.callbackMode === "local" ? "本地回环自动接收" : "手动粘贴回调码"}
                  {activeSession.accountId ? ` · 已绑定账号：${activeSession.accountId}` : ""}
                </Text>

                {pollerSnapshot?.lastError && (
                  <Text style={[styles.captionText, { color: theme.colors.statusWarning }]}>
                    {pollerSnapshot.lastError}
                  </Text>
                )}

                <View style={styles.actionRow}>
                  <Pressable
                    testID="pcc-oauth-open-url-btn"
                    accessibilityRole="button"
                    onPress={() => {
                      void Linking.openURL(activeSession.authorizeUrl);
                    }}
                    style={[styles.btn, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 }]}
                  >
                    <Icon name="ExternalLink" size={13} color={theme.colors.accent} />
                    <Text style={[styles.btnText, { color: theme.colors.accent }]}>打开授权页</Text>
                  </Pressable>

                  <Pressable
                    testID="pcc-oauth-status-btn"
                    accessibilityRole="button"
                    disabled={oauthBusy || !pollerSnapshot?.canManualCheck}
                    onPress={handleManualOAuthCheck}
                    style={[
                      styles.btn,
                      {
                        borderColor:
                          pollerSnapshot?.phase === "timeout" ? theme.colors.statusWarning : theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                        opacity: oauthBusy || !pollerSnapshot?.canManualCheck ? 0.5 : 1,
                      },
                    ]}
                  >
                    <Icon name="RefreshCw" size={13} color={theme.colors.foreground} />
                    <Text style={[styles.btnText, { color: theme.colors.foreground }]}>手动检查状态</Text>
                  </Pressable>

                  {activeSession.status === "pending" && (
                    <Pressable
                      testID="pcc-oauth-cancel-btn"
                      accessibilityRole="button"
                      disabled={oauthBusy}
                      onPress={() => {
                        void handleCancelOAuth();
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
                      placeholder={
                        activeSession.callbackMode === "paste"
                          ? "请粘贴浏览器跳转后的完整回调 URL 或授权码"
                          : "如本地回调未自动完成，也可直接在此粘贴回调 URL 或授权码"
                      }
                      placeholderTextColor={theme.colors.foregroundMuted}
                      autoCapitalize="none"
                      style={[
                        styles.input,
                        { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface1 },
                      ]}
                    />
                    <View style={styles.actionRow}>
                      <Pressable
                        testID="pcc-oauth-submit-btn"
                        accessibilityRole="button"
                        disabled={oauthBusy}
                        onPress={() => {
                          void handleSubmitOAuthCallback();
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
              <View
                testID="pcc-oauth-error"
                accessibilityRole="alert"
                style={[styles.errorBox, { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 }]}
              >
                <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>{oauthError}</Text>
              </View>
            )}
          </View>
        </View>
      )}

      {/* 5. 账号新增/编辑弹窗（关闭时零占位） */}
      <AccountFormModal
        open={accountModalOpen}
        theme={theme}
        isWideForm={!isCompact}
        editingAccountId={editingAccountId}
        editingNeedsCredentials={editingNeedsCredentials}
        targetChangedWhileEditing={targetChangedWhileEditing}
        editorState={editorState}
        apiKeyInputRef={apiKeyInputRef}
        discoveredModels={discoveredModels}
        discoveryTruncated={discoveryTruncated}
        discovering={discovering}
        discoveryError={discoveryError}
        accountFormError={accountFormError}
        accountSubmitting={accountSubmitting}
        oauthBusy={oauthBusy}
        onSelectVariant={handleSelectPresetVariant}
        onSelectRestrictedOnly={handleSelectRestrictedProvider}
        onSelectCustom={handleSelectCustomMode}
        onStartOAuth={handleStartOAuthFromPreset}
        onChangeLabel={(text) => {
          labelAutoFilledRef.current = false;
          setFormDraft((prev) => ({ ...prev, label: text }));
        }}
        onChangeApiKey={(text) => {
          invalidateDiscovery(false);
          setFormDraft((prev) => ({ ...prev, apiKey: text }));
        }}
        onChangeBaseUrl={(text) => {
          commitTargetTransition(applyBaseUrlChangeToEditorState(editorStateRef.current, text));
        }}
        onChangeProtocol={(protocol: ProviderProtocol) => {
          commitTargetTransition(applyModeChangeToEditorState(editorStateRef.current, { protocol }));
        }}
        onChangePathMode={(pathMode: ProviderPathMode) => {
          commitTargetTransition(applyModeChangeToEditorState(editorStateRef.current, { pathMode }));
        }}
        onChangeCredentialMode={(credentialMode: ProviderCredentialMode) => {
          commitTargetTransition(applyModeChangeToEditorState(editorStateRef.current, { credentialMode }));
        }}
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
        onSave={() => {
          void handleSaveAccount();
        }}
        onClose={handleCloseAccountModal}
      />

      {/* 6. 路由组可视化编排器弹窗（关闭时零占位） */}
      <RouteGroupModal
        open={groupModalOpen}
        theme={theme}
        draft={groupDraft}
        accounts={accounts}
        submitting={groupSubmitting}
        errorMessage={groupFormError}
        onChangeDraft={setGroupDraft}
        onSave={() => {
          void handleSaveGroup();
        }}
        onClose={() => {
          setGroupModalOpen(false);
          setGroupFormError(null);
        }}
      />

      {/* 7. 删除账号/路由组二次确认弹窗（取消严格零写零事件） */}
      <ConfirmModal
        open={deleteTarget !== null}
        theme={theme}
        title={
          deleteTarget?.kind === "account"
            ? `确认删除账号「${deleteTarget.account.label}」？`
            : deleteTarget?.kind === "group"
              ? `确认删除路由组「${deleteTarget.group.name}」？`
              : "确认删除"
        }
        description={
          deleteTarget?.kind === "account"
            ? "删除后将同步销毁该账号保存在 Vault 中的凭据且不可撤销。"
            : "删除路由组后，指向该模型别名的网关请求将无法继续路由。"
        }
        affectedItems={deleteTarget?.kind === "account" ? deleteTarget.affectedGroups : undefined}
        affectedLabel="以下路由组引用了该账号，删除后将失去此备选成员："
        confirmLabel="确认删除"
        cancelLabel="取消"
        destructive
        loading={deleteSubmitting}
        errorMessage={deleteError}
        testIDPrefix={deleteTarget?.kind === "group" ? "pcc-confirm-delete-group" : "pcc-confirm-delete-account"}
        onConfirm={handleConfirmDelete}
        onCancel={() => {
          setDeleteTarget(null);
          setDeleteError(null);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({ // 纯 RN 布局与样式（全部引用 tokens.ts 常量，零静态 hex 硬编码）
  container: {
    gap: PCC_SPACING.md,
  },
  toolbarCard: {
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  toolbarRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  subTabRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  pillBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: PCC_RADIUS.badge,
    borderWidth: 1,
  },
  pillText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  rightTools: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  rightToolsCompact: {
    width: "100%",
  },
  searchInput: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: PCC_FONT_SIZE.body,
    minWidth: 200,
  },
  searchInputCompact: {
    flex: 1,
    minWidth: 140,
  },
  sectionWrap: {
    gap: PCC_SPACING.md,
  },
  gridTwoCol: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.md,
  },
  gridSingle: {
    flexDirection: "column",
    gap: PCC_SPACING.md,
  },
  gridItemHalf: {
    flexBasis: "48%",
    flexGrow: 1,
    minWidth: 280,
  },
  gridItemFull: {
    width: "100%",
  },
  accountCard: {
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  card: {
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  sectionTitle: {
    fontSize: PCC_FONT_SIZE.section,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  itemTitle: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  mutedText: {
    fontSize: PCC_FONT_SIZE.body,
  },
  captionText: {
    fontSize: PCC_FONT_SIZE.caption,
  },
  itemBox: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: 10,
    gap: PCC_SPACING.sm,
  },
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: PCC_RADIUS.badge,
    borderWidth: 1,
  },
  badgeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  memberChainRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  memberPill: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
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
