import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、引用与副作用钩子
import {
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type TextInput as NativeTextInput,
} from "react-native"; // 引入纯 RN 布局与原生兜底能力
import { openExternalUrl, useRpc, useSubscription } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC、事件订阅与外部链接能力
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 Lucide 图标、宿主输入框与吐司
import type {
  ProviderCredentialMode,
  ProviderPathMode,
  ProviderPresetEntry,
  ProviderPresetVariant,
} from "../../../shared/provider-presets"; // 引入共享预设与路径/鉴权模式类型
import {
  type ProviderModelMetadata,
  type ProviderQuotaView,
  eventsStreamSubscription,
  oauthCancelRpc,
  oauthStartRpc,
  oauthStatusRpc,
  oauthSubmitCallbackRpc,
  providersDeleteAccountRpc,
  providersDeleteGroupRpc,
  providersDiscoverModelsRpc,
  providersGetQuotasRpc,
  providersListRpc,
  providersPreviewGroupRpc,
  providersProbeDraftRpc,
  providersTestAccountRpc,
  providersTestGroupRpc,
  providersToggleAccountRpc,
  providersToggleGroupRpc,
  providersUpsertAccountRpc,
  providersUpsertGroupRpc,
} from "../../../shared/rpc"; // 引入 Providers、路由组、剩余额度与 OAuth RPC 契约
import type { ClientTabProps } from "../../../shared/types"; // 引入统一前端 Tab 入参类型（含 layout）
import { ConfirmModal } from "../../shell/ConfirmModal"; // 复用全站破坏性操作二次确认弹窗
import {
  CopyableBadge,
  EmptyState,
  LoadingSkeleton,
  SegmentedControl,
  StatusPill,
} from "../../shell/primitives"; // 复用 T01 无重描边全局原语
import { derivePccTheme, getProtocolAccent, getToneTint } from "../../shell/theme-derive"; // 复用 T01 亮/暗派生色引擎
import {
  getAccountStateMeta,
  isCompactViewport,
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  type SemanticTone,
} from "../../shell/tokens"; // 复用全局设计 Token 与全中文状态映射
import { AccountCard, type AccountProbeResult } from "./AccountCard"; // 引入去噪上游账号卡片组件
import { AccountFormModal } from "./AccountFormModal"; // 引入去双滚账号新增/编辑弹窗
import { mergeSampleModelsIntoDraft, type ProbeDraftPayload } from "./account-form-helpers"; // 引入 P2a 探测模型合并与探针入参类型
import { BridgePlaygroundModal } from "./BridgePlaygroundModal"; // 引入 P4-B 内嵌协议转换调试弹窗
import {
  createOAuthLaunchCoordinator,
  createOAuthLaunchGateState,
  type OAuthLaunchSource,
} from "./oauth-launch-gate"; // 引入 OAuth 双入口共享同步门禁与代际控制器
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
  discardUnappliedManualDraft,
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
  aggregateAccountsIntoCards,
  beginQuotaRequest,
  buildSiblingSyncPayloads,
  canApplyQuotaResult,
  chunkAccountIds,
  createQuotaRequestGuardState,
  deleteAggregatedCardMembers,
  filterAccountsByCategory,
  filterAggregatedCards,
  filterVendorGroupsByCardPredicate,
  finishQuotaRequest,
  groupAccountsByVendor,
  isAccountHealthy,
  isAccountNeedsAttention,
  MAX_QUOTA_BATCH_SIZE,
  resolveAggregatedCardQuota,
  type AccountFilterCategory,
  type AccountView,
  type AggregatedAccountCard,
} from "./providers-grouping"; // 引入厂商归组、账号主卡聚合、额度保护与同步/删号纯函数
import {
  createEditRouteGroupDraft,
  createEmptyRouteGroupDraft,
  filterAccountsBySearch,
  filterRoutingGroupsBySearch,
  findAffectedRoutingGroups,
  findGroupAliasModelCollision,
  validateAndBuildGroupPayload,
  type RouteGroupDraft,
} from "./providers-helpers"; // 引入搜索与路由组可视化编排辅助函数
import { type PreviewGroupRpcInput } from "./route-group-helpers"; // 引入 P2a 路由组实时干跑预览入参类型
import { RouteGroupModal } from "./RouteGroupModal"; // 引入去双滚路由组可视化编排器弹窗
import {
  RoutingGroupCard,
  type GroupTestCacheEntry,
  type RoutingGroupView,
} from "./RoutingGroupCard"; // 引入可视化 Failover 路由组卡片组件

// 改动原因：T02 重构 ProvidersTab 为「无外框二级工具栏 + 默认按厂商折叠分组 + 去噪 AccountCard/RoutingGroupCard + 加载骨架与错误重试」；业务背景：对照批准原型收敛信息噪音、给超大单文件瘦身并保持全部 E2E 与静态契约；影响范围：client/tabs/providers/

const MONO_FONT_FAMILY = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

type ProvidersSubTab = "accounts" | "groups" | "oauth";
type AccountsViewMode = "grouped" | "flat";
type ProviderProtocol = "openai_chat" | "openai_responses" | "anthropic_messages" | "gemini";
type OAuthProvider = "codex" | "claude" | "antigravity";

interface ActiveOAuthSession { // 当前活跃或刚结束的 OAuth 会话展示状态
  sessionId: string;
  provider: OAuthProvider;
  accountLabel: string;
  authorizeUrl: string;
  callbackMode: "local" | "paste";
  state: string;
  expiresAt: number;
  status: "pending" | "completed" | "cancelled" | "expired" | "failed";
  accountId?: string;
  error?: string;
}

type ConfirmDeleteTarget =
  | { kind: "account_group"; card: AggregatedAccountCard; affectedGroups: string[] }
  | { kind: "group"; group: RoutingGroupView };

const OAUTH_PROVIDERS: readonly { value: OAuthProvider; label: string; hint: string }[] = [
  { value: "codex", label: "Codex OAuth", hint: "强制 prompt=login，1455 占口自动降级粘贴回调" },
  { value: "claude", label: "Claude OAuth", hint: "PKCE 授权流，支持自动检测或粘贴回调码" },
  { value: "antigravity", label: "Antigravity OAuth", hint: "独立多号授权，自动探测关联项目 ID" },
];

function formatOAuthPhaseLabel(
  phase: OAuthPollerSnapshot["phase"],
  remainingSec: number,
): { label: string; tone: SemanticTone } {
  switch (phase) {
    case "polling":
      return { label: `自动轮询中 · 剩余 ${remainingSec}s`, tone: "accent" };
    case "completed":
      return { label: "授权已完成", tone: "success" };
    case "timeout":
      return { label: "轮询超时 (90s)", tone: "warning" };
    case "failed":
      return { label: "授权失败", tone: "danger" };
    case "expired":
      return { label: "会话已过期", tone: "danger" };
    case "cancelled":
      return { label: "已取消", tone: "muted" };
    default:
      return { label: "等待授权", tone: "muted" };
  }
}

function formatTestGroupToastReason(reason: string): string {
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

function chunkItems<T>(items: readonly T[], cols: number): T[][] { // 将列表按列数切分为规整行，确保末行不拉伸走形
  if (cols <= 1) return items.map((item) => [item]);
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += cols) {
    rows.push(items.slice(i, i + cols));
  }
  return rows;
}

export function ProvidersTab({
  theme,
  layout,
  runtimeStatus,
  onRefreshRuntime,
  registerRefresh,
  onOpenQuickImport,
}: ClientTabProps) {
  const { width: windowWidth } = useWindowDimensions();
  const isCompact = isCompactViewport(layout, windowWidth);
  const isWideDesktop = !isCompact && windowWidth >= 1050; // 宽>=1050 时聚合卡双列，窄屏单列
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const toast = useToast();

  const listProviders = useRpc(providersListRpc);
  const getQuotas = useRpc(providersGetQuotasRpc);
  const discoverModels = useRpc(providersDiscoverModelsRpc);
  const probeDraft = useRpc(providersProbeDraftRpc);
  const upsertAccount = useRpc(providersUpsertAccountRpc);
  const deleteAccount = useRpc(providersDeleteAccountRpc);
  const toggleAccount = useRpc(providersToggleAccountRpc);
  const testAccount = useRpc(providersTestAccountRpc);
  const upsertGroup = useRpc(providersUpsertGroupRpc);
  const toggleGroup = useRpc(providersToggleGroupRpc);
  const previewGroup = useRpc(providersPreviewGroupRpc);
  const testGroup = useRpc(providersTestGroupRpc);
  const deleteGroup = useRpc(providersDeleteGroupRpc);
  const startOAuth = useRpc(oauthStartRpc);
  const submitOAuthCallback = useRpc(oauthSubmitCallbackRpc);
  const queryOAuthStatus = useRpc(oauthStatusRpc);
  const cancelOAuth = useRpc(oauthCancelRpc);

  const [activeSubTab, setActiveSubTab] = useState<ProvidersSubTab>("accounts");
  const [searchQuery, setSearchQuery] = useState("");
  const [accountCategory, setAccountCategory] = useState<AccountFilterCategory>("all");
  const [viewMode, setViewMode] = useState<AccountsViewMode>("grouped"); // 默认开启按厂商分组视图
  const [collapsedVendors, setCollapsedVendors] = useState<ReadonlySet<string>>(() => new Set());

  const loadSeqRef = useRef(0);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<AccountView[]>([]);
  const accountsRef = useRef<AccountView[]>(accounts);
  accountsRef.current = accounts;
  const [groups, setGroups] = useState<RoutingGroupView[]>([]);
  const [testResults, setTestResults] = useState<Record<string, AccountProbeResult>>({});
  const [quotasByAccountId, setQuotasByAccountId] = useState<Record<string, ProviderQuotaView>>({});
  const [loadingQuotaCardKeys, setLoadingQuotaCardKeys] = useState<ReadonlySet<string>>(() => new Set());
  const quotaGuardRef = useRef(createQuotaRequestGuardState());
  const [groupTestResults, setGroupTestResults] = useState<Record<string, GroupTestCacheEntry>>({});
  const [testingGroupId, setTestingGroupId] = useState<string | null>(null);

  // 账号新增/编辑弹窗状态（刷新列表时绝不覆盖未关闭草稿）
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [editingAccountId, setEditingAccountId] = useState<string | null>(null);
  const editingSiblingIdsRef = useRef<string[]>([]);
  const accountSubmittingRef = useRef(false);
  const deleteSubmittingRef = useRef(false);
  const [editingBaseline, setEditingBaseline] = useState<AccountTargetBaseline | null>(null);
  const [editorState, setEditorState] = useState<AccountEditorState>(createEmptyAccountEditorState);
  const editorStateRef = useRef<AccountEditorState>(editorState);
  editorStateRef.current = editorState;
  const { draft: formDraft } = editorState;
  const labelAutoFilledRef = useRef(false);
  const apiKeyInputRef = useRef<NativeTextInput>(null);
  const [editingNeedsCredentials, setEditingNeedsCredentials] = useState(false);
  const [accountFormError, setAccountFormError] = useState<string | null>(null);
  const [accountSubmitting, setAccountSubmitting] = useState(false);
  const discoveryGuardRef = useRef(createDiscoveryRequestGuard());
  const [discoveredModels, setDiscoveredModels] = useState<ProviderModelMetadata[] | null>(null);
  const [discoveryTruncated, setDiscoveryTruncated] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);

  // 路由组可视化编排弹窗状态
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [groupDraft, setGroupDraft] = useState<RouteGroupDraft>(() => createEmptyRouteGroupDraft([]));
  const [groupFormError, setGroupFormError] = useState<string | null>(null);
  const [groupSubmitting, setGroupSubmitting] = useState(false);

  // P4-B 协议转换调试台弹窗状态
  const [playgroundOpen, setPlaygroundOpen] = useState(false);
  const [playgroundGroupId, setPlaygroundGroupId] = useState<string | null>(null);

  const handleOpenPlayground = useCallback((groupId?: string | null) => {
    setPlaygroundGroupId(groupId ?? null);
    setPlaygroundOpen(true);
  }, []);

  // ConfirmModal 二次确认删除状态
  const [deleteTarget, setDeleteTarget] = useState<ConfirmDeleteTarget | null>(null);
  const [deleteSubmitting, setDeleteSubmitting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // OAuth 授权与代际有界轮询状态
  const [oauthLabelDraft, setOauthLabelDraft] = useState("");
  const [activeSession, setActiveSession] = useState<ActiveOAuthSession | null>(null);
  const [pollerSnapshot, setPollerSnapshot] = useState<OAuthPollerSnapshot | null>(null);
  const [callbackDraft, setCallbackDraft] = useState("");
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [oauthBusy, setOauthBusy] = useState(false);
  const oauthStartingRef = useRef(false);
  const oauthLaunchOpIdRef = useRef(0);
  const oauthLaunchGateRef = useRef(createOAuthLaunchGateState());

  const fetchQuotasForAccounts = useCallback(
    async (accountIds: readonly string[], forceRefresh: boolean, cardKey?: string) => {
      if (accountIds.length === 0) return;
      const guard = quotaGuardRef.current;
      const { reqSeq, targetIds } = beginQuotaRequest(guard, accountIds, forceRefresh);
      if (targetIds.length === 0) return;
      const targetIdSet = new Set(targetIds);
      if (cardKey) {
        setLoadingQuotaCardKeys((prev) => {
          const next = new Set(prev);
          next.add(cardKey);
          return next;
        });
      }
      try {
        // 按单批上限 <=100 分片并发查询，避免超出 RPC Zod .max(100)
        const batches = chunkAccountIds(targetIds, MAX_QUOTA_BATCH_SIZE);
        const settled = await Promise.allSettled(
          batches.map((batch) => getQuotas({ accountIds: batch, forceRefresh })),
        );
        const mergedQuotas: Record<string, ProviderQuotaView> = {};
        let firstError: unknown;
        let hasError = false;
        for (const entry of settled) {
          if (entry.status === "fulfilled") {
            Object.assign(mergedQuotas, entry.value.quotas);
          } else if (!hasError) {
            hasError = true;
            firstError = entry.reason;
          }
        }
        if (Object.keys(mergedQuotas).length > 0) {
          setQuotasByAccountId((prev) => {
            const next = { ...prev };
            for (const [acctId, view] of Object.entries(mergedQuotas)) {
              if (!targetIdSet.has(acctId)) continue;
              // 防旧异步响应或在途 forceRefresh 期间的后台读数覆盖新值
              if (canApplyQuotaResult(guard, acctId, reqSeq, forceRefresh)) {
                next[acctId] = view;
              }
            }
            return next;
          });
        }
        if (hasError && forceRefresh) {
          toast.error(firstError instanceof Error ? firstError.message : "刷新剩余额度失败");
        }
      } finally {
        finishQuotaRequest(guard, targetIds, forceRefresh);
        if (cardKey) {
          setLoadingQuotaCardKeys((prev) => {
            if (!prev.has(cardKey)) return prev;
            const next = new Set(prev);
            next.delete(cardKey);
            return next;
          });
        }
      }
    },
    [getQuotas, toast],
  );

  const handleRefreshCardQuota = useCallback(
    (card: AggregatedAccountCard) => {
      if (loadingQuotaCardKeys.has(card.cardKey)) return;
      void fetchQuotasForAccounts(
        card.members.map((m) => m.accountId),
        true,
        card.cardKey,
      );
    },
    [fetchQuotasForAccounts, loadingQuotaCardKeys],
  );

  const refreshProviders = useCallback(async () => { // 只读刷新列表并严格保护未关闭弹窗草稿
    const seq = ++loadSeqRef.current;
    try {
      const res = await listProviders({});
      if (seq !== loadSeqRef.current) return;
      const nextAccounts = res.accounts as AccountView[];
      accountsRef.current = nextAccounts;
      setAccounts(nextAccounts);
      setGroups(res.groups as RoutingGroupView[]);
      setLoadError(null);
      if (nextAccounts.length > 0) {
        void fetchQuotasForAccounts(
          nextAccounts.map((a) => a.accountId),
          false,
        );
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      const msg = err instanceof Error ? err.message : "加载模型与路由列表失败";
      setLoadError(msg);
      toast.error(msg);
    } finally {
      if (seq === loadSeqRef.current) {
        setInitialLoading(false);
      }
    }
  }, [fetchQuotasForAccounts, listProviders, toast]);

  useEffect(() => {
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

  useEffect(() => {
    return registerRefresh?.(refreshProviders);
  }, [refreshProviders, registerRefresh]);

  useSubscription(eventsStreamSubscription, {}, (event) => {
    if (event.kind === "providers_changed" || event.kind === "runtime_changed") {
      void refreshProviders();
    }
  });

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
        queryStatus: ({ sessionId }) => oauthCallbackRefs.current.queryOAuthStatus({ sessionId }),
        onStateChange: (snap) => setPollerSnapshot(snap),
        onCompleted: (res) => {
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
          void oauthCallbackRefs.current.refreshProviders();
          oauthCallbackRefs.current.onRefreshRuntime();
        },
        onTerminal: (res) => {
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

  useEffect(() => () => oauthPoller.dispose(), [oauthPoller]);

  // 统计与过滤派生数据
  const accountsById = useMemo(() => new Map(accounts.map((a) => [a.accountId, a])), [accounts]);
  const healthyTotal = useMemo(() => accounts.filter(isAccountHealthy).length, [accounts]);
  const attentionTotal = useMemo(() => accounts.filter(isAccountNeedsAttention).length, [accounts]);
  const oauthAccountCount = useMemo(() => accounts.filter((a) => a.authType === "oauth").length, [accounts]);

  // 先基于全量 accounts 聚合完整主卡，再按搜索/筛选条件过滤整张主卡，确保编辑/删除始终包含完整 members
  const allVendorGroups = useMemo(() => groupAccountsByVendor(accounts), [accounts]);
  const allFlatAggregatedCards = useMemo(() => aggregateAccountsIntoCards(accounts), [accounts]);
  const searchedAccountIds = useMemo(
    () => new Set(filterAccountsBySearch(accounts, searchQuery).map((a) => a.accountId)),
    [accounts, searchQuery],
  );
  const categoryAccountIds = useMemo(
    () => new Set(filterAccountsByCategory(accounts, accountCategory).map((a) => a.accountId)),
    [accountCategory, accounts],
  );
  const matchesFilteredMember = useCallback(
    (member: AccountView) =>
      searchedAccountIds.has(member.accountId) && categoryAccountIds.has(member.accountId),
    [categoryAccountIds, searchedAccountIds],
  );
  const vendorGroups = useMemo(
    () => filterVendorGroupsByCardPredicate(allVendorGroups, matchesFilteredMember),
    [allVendorGroups, matchesFilteredMember],
  );
  const flatAggregatedCards = useMemo(
    () => filterAggregatedCards(allFlatAggregatedCards, matchesFilteredMember),
    [allFlatAggregatedCards, matchesFilteredMember],
  );

  const filteredGroups = useMemo(
    () => filterRoutingGroupsBySearch(groups, accountsById, searchQuery),
    [accountsById, groups, searchQuery],
  );

  const allGroupsCollapsed = useMemo(
    () => vendorGroups.length > 0 && vendorGroups.every((g) => collapsedVendors.has(g.vendorKey)),
    [collapsedVendors, vendorGroups],
  );

  const toggleVendorCollapsed = useCallback((vendorKey: string) => {
    setCollapsedVendors((prev) => {
      const next = new Set(prev);
      if (next.has(vendorKey)) {
        next.delete(vendorKey);
      } else {
        next.add(vendorKey);
      }
      return next;
    });
  }, []);

  const handleToggleCollapseAll = useCallback(() => {
    if (allGroupsCollapsed) {
      setCollapsedVendors(new Set());
    } else {
      setCollapsedVendors(new Set(vendorGroups.map((g) => g.vendorKey)));
    }
  }, [allGroupsCollapsed, vendorGroups]);

  const targetChangedWhileEditing = useMemo(
    () => Boolean(editingAccountId && editingBaseline && hasFormTargetChanged(editingBaseline, formDraft)),
    [editingAccountId, editingBaseline, formDraft],
  );

  const invalidateDiscovery = useCallback((clearResults: boolean) => {
    discoveryGuardRef.current.invalidate();
    setDiscovering(false);
    if (clearResults) {
      setDiscoveredModels(null);
      setDiscoveryTruncated(false);
      setDiscoveryError(null);
    }
  }, []);

  const setFormDraft = useCallback((updater: AccountFormDraft | ((prev: AccountFormDraft) => AccountFormDraft)) => {
    setEditorState((prev) => {
      const nextDraft = typeof updater === "function" ? updater(prev.draft) : updater;
      const nextState = nextDraft === prev.draft ? prev : { ...prev, draft: nextDraft };
      editorStateRef.current = nextState;
      return nextState;
    });
  }, []);

  const commitTargetTransition = useCallback(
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

  const resetAccountForm = useCallback(() => {
    invalidateDiscovery(true);
    setEditingNeedsCredentials(false);
    setEditingAccountId(null);
    editingSiblingIdsRef.current = [];
    setEditingBaseline(null);
    labelAutoFilledRef.current = false;
    const emptyState = createEmptyAccountEditorState();
    editorStateRef.current = emptyState;
    setEditorState(emptyState);
    setAccountFormError(null);
  }, [invalidateDiscovery]);

  const handleOpenAddAccount = useCallback(() => {
    resetAccountForm();
    setAccountModalOpen(true);
  }, [resetAccountForm]);

  const handleCloseAccountModal = useCallback(() => {
    setAccountModalOpen(false);
    resetAccountForm();
  }, [resetAccountForm]);

  const handleSelectPresetVariant = useCallback(
    (provider: ProviderPresetEntry, variant: ProviderPresetVariant) => {
      commitTargetTransition(
        applyPresetVariantToEditorState(editorStateRef.current, provider, variant, {
          wasLabelAutoFilled: labelAutoFilledRef.current,
        }),
      );
    },
    [commitTargetTransition],
  );

  const handleSelectRestrictedProvider = useCallback(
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

  const handleSelectCustomMode = useCallback(() => {
    invalidateDiscovery(true);
    setFormDraft((prev) => applyCustomModeToDraft(prev));
    setAccountFormError(null);
  }, [invalidateDiscovery, setFormDraft]);

  const handleApplyParsedPaste = useCallback(
    (nextDraft: AccountFormDraft, targetChanged: boolean) => {
      if (targetChanged) {
        invalidateDiscovery(true);
      }
      setEditorState((prev) => {
        const base = targetChanged ? discardUnappliedManualDraft(prev) : prev;
        const nextState: AccountEditorState = { ...base, draft: nextDraft };
        editorStateRef.current = nextState;
        return nextState;
      });
      setAccountFormError(null);
    },
    [invalidateDiscovery],
  );

  const handleRestoreDraftSnapshot = useCallback(
    (snapshot: AccountFormDraft) => {
      invalidateDiscovery(true);
      setFormDraft(snapshot);
      setAccountFormError(null);
    },
    [invalidateDiscovery, setFormDraft],
  );

  const handleApplySampleModels = useCallback(
    (sampleModels: readonly string[]) => {
      setFormDraft((prev) => mergeSampleModelsIntoDraft(prev, sampleModels));
    },
    [setFormDraft],
  );

  const handleProbeDraft = useCallback(
    async (payload: ProbeDraftPayload) => {
      return probeDraft(payload);
    },
    [probeDraft],
  );

  const handleTriggerDiscovery = useCallback(async () => {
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
  }, [
    discoverModels,
    editingAccountId,
    editingBaseline,
    editingNeedsCredentials,
    formDraft,
    invalidateDiscovery,
    setFormDraft,
  ]);

  const handleToggleDiscoveredModel = useCallback(
    (model: ProviderModelMetadata, selected: boolean) => {
      setFormDraft((prev) => toggleDiscoveredModelSelection(prev, model, selected));
      setAccountFormError(null);
    },
    [setFormDraft],
  );

  const handleApplyManualModel = useCallback(() => {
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

  const handleEditModelMetadata = useCallback((modelId: string) => {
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
        reasoningEffortsText: existing?.capabilities?.reasoningEfforts?.join(", ") ?? "",
        toolCalling: existing?.capabilities?.toolCalling,
        inputModalities: existing?.capabilities?.inputModalities,
        outputModalities: existing?.capabilities?.outputModalities,
      },
    };
    editorStateRef.current = nextState;
    setEditorState(nextState);
  }, []);

  const handleSaveAccount = useCallback(async () => {
    if (accountSubmittingRef.current) return;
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

    const targetChanged = Boolean(editingBaseline && hasFormTargetChanged(editingBaseline, current.draft));
    accountSubmittingRef.current = true;
    setAccountSubmitting(true);
    setAccountFormError(null);
    try {
      const res = await upsertAccount(prepared.payload);
      if (!res.ok) {
        setAccountFormError(`[${res.code}] ${res.message}`);
        return;
      }

      // 聚合账号编辑一致性：换目标时禁同步旧目标兄弟通道；未换目标时仅按 ID 从最新 accounts 读取现状并同步 label/新 apiKey
      const siblingIds = editingSiblingIdsRef.current;
      const siblingPayloads = buildSiblingSyncPayloads({
        siblingIds,
        latestAccounts: accountsRef.current,
        targetChanged,
        nextLabel: prepared.payload.label,
        nextApiKey: prepared.payload.apiKey,
      });
      const siblingFailedLabels: string[] = [];
      for (const payload of siblingPayloads) {
        const sibRes = await upsertAccount(payload);
        if (!sibRes.ok) {
          siblingFailedLabels.push(`${payload.protocol}: ${sibRes.message}`);
        }
      }

      if (siblingFailedLabels.length > 0) {
        toast.error(`主通道已保存，但部分协议通道同步失败：${siblingFailedLabels.join("；")}`);
      } else if (targetChanged && siblingIds.length > 0) {
        toast.show(`已保存账号 ${res.account.label}（${res.account.maskedSecret}），已切换目标未同步旧协议通道`, {
          variant: "success",
        });
      } else {
        toast.show(`已保存账号 ${res.account.label}（${res.account.maskedSecret}）`, { variant: "success" });
      }
      handleCloseAccountModal();
      await refreshProviders();
      onRefreshRuntime();
    } catch (err) {
      setAccountFormError(err instanceof Error ? err.message : "保存账号失败");
    } finally {
      accountSubmittingRef.current = false;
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

  const handleStartEditAccount = useCallback(
    (card: AggregatedAccountCard, specificMember?: AccountView) => {
      const acct = specificMember ?? card.primary;
      invalidateDiscovery(true);
      const pathMode: ProviderPathMode = acct.pathMode ?? "legacy";
      const credentialMode: ProviderCredentialMode = acct.credentialMode ?? "protocol-default";
      const initialMetadataMap: Record<string, ProviderModelMetadata> = {};
      for (const item of acct.modelMetadata ?? []) {
        initialMetadataMap[item.id] = item;
      }
      setEditingNeedsCredentials(Boolean(acct.needsCredentials));
      setEditingAccountId(acct.accountId);
      editingSiblingIdsRef.current = specificMember
        ? []
        : card.members.filter((m) => m.accountId !== acct.accountId).map((m) => m.accountId);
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
      setAccountModalOpen(true);
    },
    [invalidateDiscovery],
  );

  const handleToggleAccount = useCallback(
    async (acct: AccountView) => {
      try {
        const res = await toggleAccount({ accountId: acct.accountId, disabled: !acct.disabled });
        if (!res.ok) {
          toast.error(`[${res.code}] ${res.message}`);
          return;
        }
        const nextMeta = getAccountStateMeta(res.account.state, undefined, res.account.needsCredentials);
        toast.show(`${res.account.label} 状态已切换为「${nextMeta.label}」`, { variant: "info" });
        await refreshProviders();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "切换账号状态失败");
      }
    },
    [refreshProviders, toast, toggleAccount],
  );

  const handleTestAccount = useCallback(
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

  const handleRequestDeleteAccount = useCallback(
    (card: AggregatedAccountCard) => {
      setDeleteError(null);
      const affectedSet = new Set<string>();
      for (const member of card.members) {
        for (const item of findAffectedRoutingGroups(member.accountId, groups)) {
          affectedSet.add(item);
        }
      }
      setDeleteTarget({ kind: "account_group", card, affectedGroups: [...affectedSet] });
    },
    [groups],
  );

  // 路由组操作回调
  const handleOpenCreateGroup = useCallback(() => {
    setGroupDraft(createEmptyRouteGroupDraft(accounts));
    setGroupFormError(null);
    setGroupModalOpen(true);
  }, [accounts]);

  const handleOpenEditGroup = useCallback((group: RoutingGroupView) => {
    setGroupDraft(createEditRouteGroupDraft(group));
    setGroupFormError(null);
    setGroupModalOpen(true);
  }, []);

  const handleSaveGroup = useCallback(async () => {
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

  const handleToggleGroupDisabled = useCallback(
    async (group: RoutingGroupView) => {
      try {
        // 改动原因：P2a 改调轻量 pcc.providers.toggle_group，跳过成员全量校验以修复坏组/空组无法停用 Bug；影响范围：client/tabs/providers/ProvidersTab.tsx
        const res = await toggleGroup({
          name: group.name,
          disabled: !group.disabled,
        });
        toast.show(`路由组 ${res.name} 已${res.disabled ? "停用" : "启用"}`, { variant: "info" });
        await refreshProviders();
        onRefreshRuntime();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "切换路由组状态失败");
      }
    },
    [onRefreshRuntime, refreshProviders, toast, toggleGroup],
  );

  const handlePreviewGroup = useCallback(
    async (input: PreviewGroupRpcInput) => {
      return previewGroup(input);
    },
    [previewGroup],
  );

  const handleTestGroup = useCallback(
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
          toast.show(`${group.name}：${formatTestGroupToastReason(res.statusReason)}`, {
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

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget || deleteSubmittingRef.current) return;
    deleteSubmittingRef.current = true;
    setDeleteSubmitting(true);
    setDeleteError(null);
    try {
      if (deleteTarget.kind === "account_group") {
        const outcome = await deleteAggregatedCardMembers(
          deleteTarget.card.members,
          (accountId) => deleteAccount({ accountId }),
          (accountId) => {
            if (editingAccountId === accountId) {
              handleCloseAccountModal();
            }
          },
        );
        if (outcome.remainingMembers.length > 0) {
          const nextCard = aggregateAccountsIntoCards(outcome.remainingMembers)[0]!;
          const remainingAffectedSet = new Set<string>();
          for (const member of outcome.remainingMembers) {
            for (const item of findAffectedRoutingGroups(member.accountId, groups)) {
              remainingAffectedSet.add(item);
            }
          }
          setDeleteTarget({
            kind: "account_group",
            card: nextCard,
            affectedGroups: [...remainingAffectedSet],
          });
          const prefix =
            outcome.deletedIds.length > 0
              ? `已删除 ${outcome.deletedIds.length} 个协议通道，剩余 ${outcome.remainingMembers.length} 个通道删除失败：`
              : "";
          setDeleteError(`${prefix}${outcome.errors.join("；")}`);
          if (outcome.deletedIds.length > 0) {
            await refreshProviders();
            onRefreshRuntime();
          }
          return;
        }
        const suffix =
          deleteTarget.card.members.length > 1
            ? `（共 ${deleteTarget.card.members.length} 个协议通道）`
            : "";
        toast.show(`已删除账号 ${deleteTarget.card.label}${suffix}`, { variant: "info" });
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
      deleteSubmittingRef.current = false;
      setDeleteSubmitting(false);
    }
  }, [
    deleteAccount,
    deleteGroup,
    deleteTarget,
    editingAccountId,
    groupDraft.groupId,
    groups,
    handleCloseAccountModal,
    onRefreshRuntime,
    refreshProviders,
    toast,
  ]);

  // OAuth 双入口共享同步门禁启动
  const launchOAuthWithSource = useCallback(
    async (provider: OAuthProvider, source: OAuthLaunchSource, labelOverride?: string) => {
      const gate = oauthLaunchGateRef.current;
      const coordinator = createOAuthLaunchCoordinator({
        gate,
        startOAuth: (input) => startOAuth(input),
        resolveLabel: (targetProvider) =>
          labelOverride?.trim() ||
          oauthLabelDraft.trim() ||
          `${targetProvider}-account-${accounts.filter((a) => a.oauthProvider === targetProvider).length + 1}`,
        onBusyChange: (busy) => {
          oauthStartingRef.current = gate.starting;
          oauthLaunchOpIdRef.current = gate.currentOpId;
          setOauthBusy(busy);
        },
        onSessionStarted: ({ provider: startedProvider, accountLabel, response: res }) => {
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
          oauthPoller.startSession({ sessionId: res.sessionId, callbackMode: res.callbackMode });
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

  const handleStartOAuth = useCallback(
    async (provider: OAuthProvider) => {
      await launchOAuthWithSource(provider, "panel");
    },
    [launchOAuthWithSource],
  );

  const handleStartOAuthFromPreset = useCallback(
    (provider: OAuthProvider, suggestedLabel?: string) => {
      if (oauthStartingRef.current || oauthLaunchGateRef.current.starting) {
        return;
      }
      const normalizedLabel = suggestedLabel?.trim();
      if (normalizedLabel) {
        setOauthLabelDraft(normalizedLabel);
      }
      handleCloseAccountModal();
      setActiveSubTab("oauth");
      void launchOAuthWithSource(provider, "preset", normalizedLabel);
    },
    [handleCloseAccountModal, launchOAuthWithSource],
  );

  const handleOpenOAuthUrl = useCallback(
    (url: string) => {
      void openExternalUrl(url).catch(() => {
        void Linking.openURL(url).catch(() => {
          toast.error("无法自动打开授权链接，请手动复制访问");
        });
      });
    },
    [toast],
  );

  const handleSubmitOAuthCallback = useCallback(async () => {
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
      oauthPoller.markTerminal("completed", { accountId: res.accountId });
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

  const handleManualOAuthCheck = useCallback(() => {
    if (!activeSession) return;
    setOauthError(null);
    oauthPoller.manualCheck();
  }, [activeSession, oauthPoller]);

  const handleCancelOAuth = useCallback(async () => {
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

  const subTabItems = useMemo(
    () => [
      { value: "accounts" as const, label: "上游账号", count: accounts.length, testID: "pcc-providers-subtab-accounts" },
      { value: "groups" as const, label: "路由组", count: groups.length, testID: "pcc-providers-subtab-groups" },
      { value: "oauth" as const, label: "OAuth 授权", count: oauthAccountCount, testID: "pcc-providers-subtab-oauth" },
    ],
    [accounts.length, groups.length, oauthAccountCount],
  );

  const endpointText = `${runtimeStatus.bindHost}:${runtimeStatus.activePort ?? runtimeStatus.configuredPort}`;
  const phaseMeta = pollerSnapshot
    ? formatOAuthPhaseLabel(pollerSnapshot.phase, pollerSnapshot.remainingSeconds)
    : null;
  const hasActiveFilter = searchQuery.trim().length > 0 || accountCategory !== "all";

  return (
    <View testID="pcc-tab-panel-providers" style={styles.container}>
      {/* 1. 无外框二级工具栏：无框凹槽 SegmentedControl + 状态筛选 + 视图切换 + 搜索框 + 唯一实心主 CTA */}
      <View style={styles.toolbarWrap}>
        <View style={styles.toolbarRow}>
          <View style={[styles.toolbarLeft, isCompact && styles.toolbarLeftCompact]}>
            <SegmentedControl
              theme={theme}
              items={subTabItems}
              value={activeSubTab}
              onChange={setActiveSubTab}
              compact={isCompact}
            />

            {activeSubTab === "accounts" ? (
              <View style={[styles.filterCluster, isCompact && styles.filterClusterCompact]}>
                <View style={styles.filterChipsGroup}>
                  {(
                    [
                      { key: "all" as const, label: "全部", count: undefined },
                      { key: "healthy" as const, label: "正常", count: healthyTotal },
                      { key: "attention" as const, label: "待补与异常", count: attentionTotal },
                    ] as const
                  ).map((chip) => {
                    const active = accountCategory === chip.key;
                    return (
                      <Pressable
                        key={chip.key}
                        testID={`pcc-providers-filter-${chip.key}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => setAccountCategory(chip.key)}
                        style={({ pressed }) => [
                          styles.filterChip,
                          {
                            backgroundColor: active
                              ? derived.tintAccent
                              : pressed
                                ? derived.surfaceHover
                                : "transparent",
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.filterChipText,
                            {
                              color: active ? theme.colors.accent : theme.colors.foregroundMuted,
                              fontWeight: active ? PCC_FONT_WEIGHT.semibold : PCC_FONT_WEIGHT.medium,
                            },
                          ]}
                        >
                          {chip.label}
                        </Text>
                        {typeof chip.count === "number" ? (
                          <Text
                            style={[
                              styles.filterChipNum,
                              { color: active ? theme.colors.accent : theme.colors.foregroundMuted },
                            ]}
                          >
                            {chip.count}
                          </Text>
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>

                {!isCompact ? <View style={[styles.vSep, { backgroundColor: derived.borderSubtle }]} /> : null}

                <View style={[styles.viewToggle, { backgroundColor: theme.colors.surface2 }]}>
                  <Pressable
                    testID="pcc-providers-view-grouped"
                    accessibilityRole="button"
                    accessibilityLabel="按厂商分组视图"
                    accessibilityState={{ selected: viewMode === "grouped" }}
                    onPress={() => setViewMode("grouped")}
                    style={[
                      styles.viewBtn,
                      viewMode === "grouped" && {
                        backgroundColor: theme.colors.surface1,
                        borderColor: derived.borderSubtle,
                        borderWidth: 1,
                      },
                    ]}
                  >
                    <Icon
                      name="Layers"
                      size={13}
                      color={viewMode === "grouped" ? theme.colors.foreground : theme.colors.foregroundMuted}
                    />
                  </Pressable>
                  <Pressable
                    testID="pcc-providers-view-flat"
                    accessibilityRole="button"
                    accessibilityLabel="平铺网格视图"
                    accessibilityState={{ selected: viewMode === "flat" }}
                    onPress={() => setViewMode("flat")}
                    style={[
                      styles.viewBtn,
                      viewMode === "flat" && {
                        backgroundColor: theme.colors.surface1,
                        borderColor: derived.borderSubtle,
                        borderWidth: 1,
                      },
                    ]}
                  >
                    <Icon
                      name="LayoutGrid"
                      size={13}
                      color={viewMode === "flat" ? theme.colors.foreground : theme.colors.foregroundMuted}
                    />
                  </Pressable>
                </View>
              </View>
            ) : null}
          </View>

          <View style={[styles.toolbarRight, isCompact && styles.toolbarRightCompact]}>
            {activeSubTab !== "oauth" ? (
              <View
                style={[
                  styles.searchWrap,
                  isCompact && styles.searchWrapCompact,
                  {
                    backgroundColor: theme.colors.surface2,
                    borderColor: derived.borderSubtle,
                  },
                ]}
              >
                <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
                <TextInput
                  testID="pcc-providers-search-input"
                  value={searchQuery}
                  onChangeText={setSearchQuery}
                  placeholder={activeSubTab === "accounts" ? "搜索账号 / 域名 / 模型…" : "搜索路由组 / 别名 / 成员…"}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  style={[styles.searchInput, { color: theme.colors.foreground }]}
                />
                {searchQuery.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="清空搜索"
                    onPress={() => setSearchQuery("")}
                    style={styles.clearSearchBtn}
                  >
                    <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                  </Pressable>
                ) : null}
              </View>
            ) : null}

            <Pressable
              testID="pcc-providers-playground-btn"
              accessibilityRole="button"
              onPress={() => handleOpenPlayground(null)}
              style={({ pressed }) => [
                styles.secondaryBtn,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: derived.borderStrong,
                  opacity: pressed ? 0.82 : 1,
                },
              ]}
            >
              <Icon name="Terminal" size={13} color={theme.colors.accent} />
              <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>协议调试</Text>
            </Pressable>

            {activeSubTab === "accounts" ? (
              <Pressable
                testID="pcc-providers-add-account-btn"
                accessibilityRole="button"
                onPress={handleOpenAddAccount}
                style={({ pressed }) => [
                  styles.primaryCta,
                  {
                    backgroundColor: theme.colors.accent,
                    opacity: pressed ? 0.85 : 1,
                  },
                ]}
              >
                <Icon name="Plus" size={14} color={theme.colors.accentForeground} />
                <Text style={[styles.primaryCtaText, { color: theme.colors.accentForeground }]}>新增账号</Text>
              </Pressable>
            ) : null}

            {activeSubTab === "groups" ? (
              <View style={styles.actionRow}>
                {onOpenQuickImport ? (
                  <Pressable
                    testID="pcc-providers-import-groups-btn"
                    accessibilityRole="button"
                    onPress={onOpenQuickImport}
                    style={({ pressed }) => [
                      styles.secondaryBtn,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: derived.borderStrong,
                        opacity: pressed ? 0.82 : 1,
                      },
                    ]}
                  >
                    <Icon name="Download" size={13} color={theme.colors.foreground} />
                    <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>
                      从 Magpie 导入路由组
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  testID="pcc-providers-add-group-btn"
                  accessibilityRole="button"
                  onPress={handleOpenCreateGroup}
                  style={({ pressed }) => [
                    styles.primaryCta,
                    {
                      backgroundColor: theme.colors.accent,
                      opacity: pressed ? 0.85 : 1,
                    },
                  ]}
                >
                  <Icon name="Plus" size={14} color={theme.colors.accentForeground} />
                  <Text style={[styles.primaryCtaText, { color: theme.colors.accentForeground }]}>新建路由组</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        </View>

        {/* 精简一行数据面提示 + 分组折叠总控 */}
        <View style={styles.subMetaRow}>
          <View style={styles.subMetaLeft}>
            <Text style={[styles.metaCaption, { color: theme.colors.foregroundMuted }]}>数据面端点</Text>
            <CopyableBadge
              testID="pcc-providers-endpoint-copy"
              theme={theme}
              text={endpointText}
              toastMessage={`已复制网关地址 ${endpointText}`}
              accessibilityLabel={`复制数据面端点 ${endpointText}`}
            />
            {!isCompact ? (
              <>
                <Text style={[styles.metaCaption, { color: theme.colors.foregroundMuted }]}>·</Text>
                <Text style={[styles.metaCaption, { color: theme.colors.foregroundMuted }]}>
                  凭据托管于 0600 Vault，界面仅显示脱敏掩码
                </Text>
              </>
            ) : null}
          </View>

          {activeSubTab === "accounts" && viewMode === "grouped" && vendorGroups.length > 0 ? (
            <View style={styles.subMetaRight}>
              <Text style={[styles.metaCaption, { color: theme.colors.foregroundMuted }]}>
                按厂商分组 · {vendorGroups.length} 组
              </Text>
              <Pressable
                testID="pcc-providers-collapse-all-btn"
                accessibilityRole="button"
                onPress={handleToggleCollapseAll}
                style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}
              >
                <Text style={[styles.collapseLink, { color: theme.colors.foreground }]}>
                  {allGroupsCollapsed ? "全部展开" : "全部收起"}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      </View>

      {/* 错误重试横幅 */}
      {loadError ? (
        <View
          testID="pcc-providers-load-error"
          accessibilityRole="alert"
          style={[styles.errorBanner, { backgroundColor: derived.tintDanger }]}
        >
          <View style={styles.errorBannerLeft}>
            <Icon name="AlertCircle" size={14} color={theme.colors.statusDanger} />
            <Text style={[styles.errorBannerText, { color: theme.colors.statusDanger }]}>{loadError}</Text>
          </View>
          <Pressable
            testID="pcc-providers-retry-btn"
            accessibilityRole="button"
            onPress={() => {
              void refreshProviders();
            }}
            style={[styles.retryBtn, { backgroundColor: theme.colors.surface1, borderColor: derived.borderSubtle }]}
          >
            <Icon name="RefreshCw" size={12} color={theme.colors.foreground} />
            <Text style={[styles.retryBtnText, { color: theme.colors.foreground }]}>重试</Text>
          </Pressable>
        </View>
      ) : null}

      {/* 首屏加载骨架 */}
      {initialLoading && accounts.length === 0 && groups.length === 0 ? (
        <LoadingSkeleton
          testID="pcc-providers-loading"
          theme={theme}
          cardCount={isCompact ? 2 : 4}
          compact={isCompact}
        />
      ) : null}

      {/* 2. 分段一：上游账号（默认按厂商折叠分组，支持一键切回平铺） */}
      {!initialLoading && activeSubTab === "accounts" ? (
        <View testID="pcc-providers-accounts-section" style={styles.sectionWrap}>
          {flatAggregatedCards.length === 0 ? (
            <EmptyState
              theme={theme}
              icon={accounts.length === 0 ? "KeyRound" : "SearchX"}
              title={accounts.length === 0 ? "暂未配置上游账号" : "未找到匹配的上游账号"}
              description={
                accounts.length === 0
                  ? "点击「新增账号」添加 API Key 或中转账号，或切换至「OAuth 授权」免密钥登录。"
                  : "尝试调整搜索关键词或清空当前状态筛选。"
              }
              actionLabel={accounts.length === 0 ? "新增账号" : hasActiveFilter ? "重置筛选" : undefined}
              onAction={
                accounts.length === 0
                  ? handleOpenAddAccount
                  : hasActiveFilter
                    ? () => {
                        setSearchQuery("");
                        setAccountCategory("all");
                      }
                    : undefined
              }
            />
          ) : viewMode === "grouped" ? (
            <View style={styles.vendorGroupsList}>
              {vendorGroups.map((vendor) => {
                const isCollapsed = collapsedVendors.has(vendor.vendorKey);
                const cols = isWideDesktop ? 2 : 1;
                const rows = chunkItems(vendor.aggregatedAccounts, cols);
                const firstProto = vendor.accounts[0]?.protocol;
                const monogramAccent = getProtocolAccent(
                  derived,
                  firstProto === "gemini" ? "gemini_native" : firstProto,
                );
                const healthTone: SemanticTone = vendor.attentionCount === 0 ? "success" : "warning";
                const healthTint = getToneTint(derived, healthTone);

                return (
                  <View
                    key={vendor.vendorKey}
                    testID={`pcc-vendor-group-${vendor.vendorKey}`}
                    style={styles.vendorGroup}
                  >
                    <Pressable
                      testID={`pcc-vendor-group-header-${vendor.vendorKey}`}
                      accessibilityRole="button"
                      accessibilityState={{ expanded: !isCollapsed }}
                      onPress={() => toggleVendorCollapsed(vendor.vendorKey)}
                      style={({ pressed }) => [
                        styles.groupHeader,
                        { opacity: pressed ? 0.78 : 1 },
                      ]}
                    >
                      <View style={styles.groupHeaderLeft}>
                        <Icon
                          name={isCollapsed ? "ChevronRight" : "ChevronDown"}
                          size={14}
                          color={theme.colors.foregroundMuted}
                        />
                        <View style={[styles.monogram, { backgroundColor: monogramAccent.bg }]}>
                          <Text style={[styles.monogramText, { color: monogramAccent.fg }]}>
                            {vendor.monogram}
                          </Text>
                        </View>
                        <Text numberOfLines={1} style={[styles.groupName, { color: theme.colors.foreground }]}>
                          {vendor.displayName}
                        </Text>
                        {vendor.host ? (
                          <Text numberOfLines={1} style={[styles.groupDomain, { color: theme.colors.foregroundMuted }]}>
                            {vendor.host}
                          </Text>
                        ) : null}
                        <View style={[styles.groupCountPill, { backgroundColor: theme.colors.surface2 }]}>
                          <Text style={[styles.groupCountText, { color: theme.colors.foregroundMuted }]}>
                            {vendor.aggregatedAccounts.length} 个账号 · {vendor.accounts.length} 个协议
                            {vendor.isInternalGateway ? " · 内部网关" : ""}
                          </Text>
                        </View>
                      </View>

                      <View style={styles.groupHeaderRight}>
                        <View style={[styles.healthDot, { backgroundColor: healthTint.dot }]} />
                        <Text style={[styles.groupHealthText, { color: theme.colors.foregroundMuted }]}>
                          {vendor.attentionCount === 0
                            ? vendor.accounts.length > 1
                              ? "全部正常"
                              : "正常"
                            : `${vendor.healthyCount} 正常 · ${vendor.attentionCount} 待关注`}
                        </Text>
                      </View>
                    </Pressable>

                    {!isCollapsed ? (
                      <View style={styles.gridRows}>
                        {rows.map((row, rowIdx) => (
                          <View key={`${vendor.vendorKey}-row-${rowIdx}`} style={styles.gridRow}>
                            {row.map((card) => (
                              <AccountCard
                                key={card.cardKey}
                                theme={theme}
                                card={card}
                                grouped
                                probeResults={testResults}
                                quota={resolveAggregatedCardQuota(card, quotasByAccountId)}
                                quotaLoading={loadingQuotaCardKeys.has(card.cardKey)}
                                style={styles.gridCell}
                                onRefreshQuota={handleRefreshCardQuota}
                                onToggleEnabled={(item) => {
                                  void handleToggleAccount(item);
                                }}
                                onProbe={(item) => {
                                  void handleTestAccount(item);
                                }}
                                onEdit={handleStartEditAccount}
                                onDelete={handleRequestDeleteAccount}
                              />
                            ))}
                            {row.length < cols
                              ? Array.from({ length: cols - row.length }).map((_, spacerIdx) => (
                                  <View key={`spacer-${spacerIdx}`} style={styles.gridCell} />
                                ))
                              : null}
                          </View>
                        ))}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : (
            <View style={styles.gridRows}>
              {chunkItems(flatAggregatedCards, isWideDesktop ? 2 : 1).map((row, rowIdx) => (
                <View key={`flat-row-${rowIdx}`} style={styles.gridRow}>
                  {row.map((card) => (
                    <AccountCard
                      key={card.cardKey}
                      theme={theme}
                      card={card}
                      grouped={false}
                      probeResults={testResults}
                      quota={resolveAggregatedCardQuota(card, quotasByAccountId)}
                      quotaLoading={loadingQuotaCardKeys.has(card.cardKey)}
                      style={styles.gridCell}
                      onRefreshQuota={handleRefreshCardQuota}
                      onToggleEnabled={(item) => {
                        void handleToggleAccount(item);
                      }}
                      onProbe={(item) => {
                        void handleTestAccount(item);
                      }}
                      onEdit={handleStartEditAccount}
                      onDelete={handleRequestDeleteAccount}
                    />
                  ))}
                  {isWideDesktop && row.length < 2 ? <View style={styles.gridCell} /> : null}
                </View>
              ))}
            </View>
          )}
        </View>
      ) : null}

      {/* 3. 分段二：路由组与 Failover 编排列表 */}
      {!initialLoading && activeSubTab === "groups" ? (
        <View testID="pcc-providers-groups-section" style={styles.sectionWrap}>
          {filteredGroups.length === 0 ? (
            <EmptyState
              theme={theme}
              icon="GitBranch"
              title={groups.length === 0 ? "暂未创建路由组" : "未找到匹配的路由组"}
              description={
                groups.length === 0
                  ? "创建路由组可将多个上游账号编排为顺序 Failover 链路，并暴露统一模型别名。"
                  : "尝试调整搜索关键词以查看全部路由组。"
              }
              actionLabel={groups.length === 0 ? "新建路由组" : "清空搜索"}
              onAction={groups.length === 0 ? handleOpenCreateGroup : () => setSearchQuery("")}
            />
          ) : (
            filteredGroups.map((group) => (
              <RoutingGroupCard
                key={group.groupId}
                theme={theme}
                group={group}
                accountsById={accountsById}
                aliasCollisions={findGroupAliasModelCollision(group, accounts)}
                testResult={groupTestResults[group.groupId]}
                isTesting={testingGroupId === group.groupId}
                onTestDryRun={(g) => {
                  void handleTestGroup(g, "dry_run");
                }}
                onProbeFirst={(g) => {
                  void handleTestGroup(g, "probe");
                }}
                onOpenPlayground={(g) => {
                  handleOpenPlayground(g.groupId);
                }}
                onEdit={handleOpenEditGroup}
                onToggleDisabled={(g) => {
                  void handleToggleGroupDisabled(g);
                }}
                onDelete={(g) => {
                  setDeleteError(null);
                  setDeleteTarget({ kind: "group", group: g });
                }}
              />
            ))
          )}
        </View>
      ) : null}

      {/* 4. 分段三：OAuth 授权（三厂商发起 + 有界代际轮询进度卡） */}
      {!initialLoading && activeSubTab === "oauth" ? (
        <View testID="pcc-providers-oauth-section" style={styles.sectionWrap}>
          <View
            style={[
              styles.oauthCard,
              {
                backgroundColor: derived.surfaceCard,
                borderColor: derived.borderSubtle,
              },
            ]}
          >
            <View style={styles.oauthHeader}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                三厂商 OAuth 多账号授权（Codex / Claude / Antigravity）
              </Text>
              <Text style={[styles.metaCaption, { color: theme.colors.foregroundMuted }]}>
                授权凭据自动加密落盘 0600 Vault，支持自动本地回调或粘贴回调 URL 完成绑定。
              </Text>
            </View>

            <TextInput
              testID="pcc-oauth-label-input"
              value={oauthLabelDraft}
              onChangeText={setOauthLabelDraft}
              placeholder="OAuth 账号标签（留空自动编号；填同名标签执行重授权）"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.oauthInput,
                {
                  borderColor: derived.borderSubtle,
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface0,
                },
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
                  style={({ pressed }) => [
                    styles.oauthProviderBtn,
                    {
                      backgroundColor: derived.tintAccent,
                      opacity: oauthBusy ? 0.55 : pressed ? 0.8 : 1,
                    },
                  ]}
                >
                  <Icon name="LogIn" size={13} color={theme.colors.accent} />
                  <Text style={[styles.oauthBtnText, { color: theme.colors.accent }]}>{item.label}</Text>
                </Pressable>
              ))}
            </View>

            {activeSession ? (
              <View
                testID="pcc-oauth-session-card"
                style={[
                  styles.sessionCard,
                  {
                    borderColor: derived.borderStrong,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <View style={styles.rowBetween}>
                  <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>
                    {activeSession.provider} ({activeSession.accountLabel}) · 会话 {activeSession.sessionId}
                  </Text>
                  {phaseMeta ? (
                    <StatusPill
                      testID="pcc-oauth-poller-phase"
                      theme={theme}
                      label={phaseMeta.label}
                      tone={phaseMeta.tone}
                      showDot
                      size="sm"
                    />
                  ) : null}
                </View>

                <Text style={[styles.metaCaption, { color: theme.colors.foregroundMuted }]}>
                  回调模式：{activeSession.callbackMode === "local" ? "本地回环自动接收" : "手动粘贴回调码"}
                  {activeSession.accountId ? ` · 已绑定账号：${activeSession.accountId}` : ""}
                </Text>

                {pollerSnapshot?.lastError ? (
                  <Text style={[styles.metaCaption, { color: theme.colors.statusWarning }]}>
                    {pollerSnapshot.lastError}
                  </Text>
                ) : null}

                <View style={styles.actionRow}>
                  <Pressable
                    testID="pcc-oauth-open-url-btn"
                    accessibilityRole="button"
                    onPress={() => handleOpenOAuthUrl(activeSession.authorizeUrl)}
                    style={({ pressed }) => [
                      styles.oauthProviderBtn,
                      { backgroundColor: derived.tintAccent, opacity: pressed ? 0.8 : 1 },
                    ]}
                  >
                    <Icon name="ExternalLink" size={13} color={theme.colors.accent} />
                    <Text style={[styles.oauthBtnText, { color: theme.colors.accent }]}>打开授权页</Text>
                  </Pressable>

                  <CopyableBadge
                    testID="pcc-oauth-authorize-url-copy"
                    theme={theme}
                    text="复制授权链接"
                    copyValue={activeSession.authorizeUrl}
                    toastMessage="已复制 OAuth 授权链接"
                    accessibilityLabel="复制 OAuth 授权链接"
                  />

                  <Pressable
                    testID="pcc-oauth-status-btn"
                    accessibilityRole="button"
                    disabled={oauthBusy || !pollerSnapshot?.canManualCheck}
                    onPress={handleManualOAuthCheck}
                    style={[
                      styles.secondaryBtn,
                      {
                        borderColor:
                          pollerSnapshot?.phase === "timeout" ? theme.colors.statusWarning : derived.borderSubtle,
                        backgroundColor: theme.colors.surface1,
                        opacity: oauthBusy || !pollerSnapshot?.canManualCheck ? 0.5 : 1,
                      },
                    ]}
                  >
                    <Icon name="RefreshCw" size={12} color={theme.colors.foreground} />
                    <Text style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}>手动检查状态</Text>
                  </Pressable>

                  {activeSession.status === "pending" ? (
                    <Pressable
                      testID="pcc-oauth-cancel-btn"
                      accessibilityRole="button"
                      disabled={oauthBusy}
                      onPress={() => {
                        void handleCancelOAuth();
                      }}
                      style={[
                        styles.oauthProviderBtn,
                        { backgroundColor: derived.tintDanger, opacity: oauthBusy ? 0.5 : 1 },
                      ]}
                    >
                      <Text style={[styles.oauthBtnText, { color: theme.colors.statusDanger }]}>取消会话</Text>
                    </Pressable>
                  ) : null}
                </View>

                {activeSession.status === "pending" ? (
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
                        styles.oauthInput,
                        {
                          borderColor: derived.borderSubtle,
                          color: theme.colors.foreground,
                          backgroundColor: theme.colors.surface1,
                        },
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
                        style={[
                          styles.oauthProviderBtn,
                          { backgroundColor: derived.tintSuccess, opacity: oauthBusy ? 0.5 : 1 },
                        ]}
                      >
                        <Text style={[styles.oauthBtnText, { color: theme.colors.statusSuccess }]}>
                          提交回调完成授权
                        </Text>
                      </Pressable>
                    </View>
                  </>
                ) : null}
              </View>
            ) : null}

            {oauthError ? (
              <View
                testID="pcc-oauth-error"
                accessibilityRole="alert"
                style={[styles.errorBanner, { backgroundColor: derived.tintDanger }]}
              >
                <Text style={[styles.errorBannerText, { color: theme.colors.statusDanger }]}>{oauthError}</Text>
              </View>
            ) : null}
          </View>
        </View>
      ) : null}

      {/* 5. 账号新增/编辑弹窗 */}
      <AccountFormModal
        open={accountModalOpen}
        theme={theme}
        isWideForm={!isCompact}
        editingAccountId={editingAccountId}
        editingBaseline={editingBaseline}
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
        onApplyParsedPaste={handleApplyParsedPaste}
        onRestoreDraftSnapshot={handleRestoreDraftSnapshot}
        onApplySampleModels={handleApplySampleModels}
        onProbeDraft={handleProbeDraft}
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

      {/* 6. 路由组可视化编排弹窗 */}
      <RouteGroupModal
        open={groupModalOpen}
        theme={theme}
        draft={groupDraft}
        accounts={accounts}
        existingGroups={groups}
        submitting={groupSubmitting}
        errorMessage={groupFormError}
        onPreviewGroup={handlePreviewGroup}
        onChangeDraft={setGroupDraft}
        onSave={() => {
          void handleSaveGroup();
        }}
        onClose={() => {
          setGroupModalOpen(false);
          setGroupFormError(null);
        }}
      />

      {/* 7. P4-B 内嵌协议转换调试台弹窗 */}
      <BridgePlaygroundModal
        open={playgroundOpen}
        theme={theme}
        groups={groups}
        initialGroupId={playgroundGroupId}
        onClose={() => setPlaygroundOpen(false)}
      />

      {/* 8. 删除二次确认弹窗（取消严格零写零事件） */}
      <ConfirmModal
        open={deleteTarget !== null}
        theme={theme}
        title={
          deleteTarget?.kind === "account_group"
            ? `确认删除账号「${deleteTarget.card.label}」？`
            : deleteTarget?.kind === "group"
              ? `确认删除路由组「${deleteTarget.group.name}」？`
              : "确认删除"
        }
        description={
          deleteTarget?.kind === "account_group"
            ? deleteTarget.card.members.length > 1
              ? `删除后将同步删除该账号下全部 ${deleteTarget.card.members.length} 个协议通道及其保存在 Vault 中的凭据且不可撤销。`
              : "删除后将同步销毁该账号保存在 Vault 中的凭据且不可撤销。"
            : "删除路由组后，指向该模型别名的网关请求将无法继续路由。"
        }
        affectedItems={deleteTarget?.kind === "account_group" ? deleteTarget.affectedGroups : undefined}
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

const styles = StyleSheet.create({
  container: {
    gap: PCC_SPACING.md,
  },
  toolbarWrap: {
    gap: PCC_SPACING.sm,
  },
  toolbarRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 10,
    maxWidth: "100%",
    minWidth: 0,
  },
  toolbarLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 10,
    flexShrink: 1,
    maxWidth: "100%",
    minWidth: 0,
  },
  toolbarLeftCompact: {
    width: "100%",
    flexDirection: "column",
    alignItems: "stretch",
    gap: PCC_SPACING.sm,
  },
  filterCluster: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
    flexShrink: 1,
    maxWidth: "100%",
    minWidth: 0,
  },
  filterClusterCompact: {
    width: "100%",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
  },
  filterChipsGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
    flexShrink: 1,
    minWidth: 0,
  },
  filterChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 26,
    paddingHorizontal: 9,
    borderRadius: PCC_RADIUS.badge,
  },
  filterChipText: {
    fontSize: PCC_FONT_SIZE.caption,
  },
  filterChipNum: {
    fontSize: PCC_FONT_SIZE.caption,
    opacity: 0.8,
  },
  vSep: {
    width: 1,
    height: 16,
    marginHorizontal: 3,
  },
  viewToggle: {
    flexDirection: "row",
    alignItems: "center",
    padding: 2,
    borderRadius: 7,
    gap: 2,
    flexShrink: 0,
  },
  viewBtn: {
    width: 26,
    height: 24,
    borderRadius: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  toolbarRight: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    flexShrink: 1,
    maxWidth: "100%",
    minWidth: 0,
  },
  toolbarRightCompact: {
    width: "100%",
  },
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 30,
    paddingHorizontal: 9,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    minWidth: 205,
  },
  searchWrapCompact: {
    flex: 1,
    minWidth: 150,
  },
  searchInput: {
    flex: 1,
    fontSize: PCC_FONT_SIZE.body,
    paddingVertical: 0,
    minWidth: 0,
  },
  clearSearchBtn: {
    padding: 2,
  },
  primaryCta: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 30,
    paddingHorizontal: 12,
    borderRadius: PCC_RADIUS.control,
  },
  primaryCtaText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  secondaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 30,
    paddingHorizontal: 11,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  secondaryBtnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  subMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  subMetaLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  subMetaRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  metaCaption: {
    fontSize: PCC_FONT_SIZE.caption,
  },
  collapseLink: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  errorBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
    borderRadius: PCC_RADIUS.item,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  errorBannerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
  },
  errorBannerText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.medium,
    flex: 1,
  },
  retryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
  },
  retryBtnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  sectionWrap: {
    gap: PCC_SPACING.md,
  },
  vendorGroupsList: {
    gap: 16,
  },
  vendorGroup: {
    gap: 8,
  },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
    minHeight: 24,
  },
  groupHeaderLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 7,
    flex: 1,
    minWidth: 0,
  },
  monogram: {
    width: 20,
    height: 20,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  monogramText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  groupName: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  groupDomain: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: MONO_FONT_FAMILY,
  },
  groupCountPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: PCC_RADIUS.badge,
  },
  groupCountText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  groupHeaderRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
  healthDot: {
    width: 6,
    height: 6,
    borderRadius: PCC_RADIUS.badge,
  },
  groupHealthText: {
    fontSize: PCC_FONT_SIZE.caption,
  },
  gridRows: {
    gap: PCC_SPACING.md,
  },
  gridRow: {
    flexDirection: "row",
    alignItems: "stretch",
    gap: PCC_SPACING.md,
  },
  gridCell: {
    flex: 1,
    minWidth: 0,
  },
  oauthCard: {
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.md,
  },
  oauthHeader: {
    gap: 3,
  },
  sectionTitle: {
    fontSize: PCC_FONT_SIZE.section,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  itemTitle: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  oauthInput: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: PCC_FONT_SIZE.body,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  oauthProviderBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 30,
    paddingHorizontal: 11,
    borderRadius: PCC_RADIUS.control,
  },
  oauthBtnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  sessionCard: {
    borderRadius: PCC_RADIUS.item,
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
});
