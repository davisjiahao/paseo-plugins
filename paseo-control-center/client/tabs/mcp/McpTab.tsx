import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、引用与生命周期钩子
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native"; // 引入纯 React Native 布局与视口尺寸钩子（严禁 DOM 标签）
import { useRpc, useSubscription } from "@getpaseo/plugin/client"; // 引入 Paseo 客户端 RPC 与事件订阅钩子
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui"; // 引入宿主 Lucide 图标、统一 TextInput 与吐司提示
import { META_TOOL_MAX_UTF8_BYTES, TRANSPARENT_WARN_UTF8_BYTES } from "../../../shared/constants"; // 引入 6144B / 16384B 预算阈值常量
import {
  eventsStreamSubscription,
  mcpDeleteServerRpc,
  mcpGetServerRpc,
  mcpImportMagpieApplyRpc,
  mcpImportMagpiePreviewRpc,
  mcpListRpc,
  mcpProbeDraftRpc,
  mcpRestartServerRpc,
  mcpSetEndpointModeRpc,
  mcpSetServerEnabledRpc,
  mcpSetToolPolicyRpc,
  mcpUpsertServerRpc,
} from "../../../shared/rpc"; // 引入全部 MCP RPC（含 B1a get_server / probe_draft）与事件流契约
import type { ClientTabProps } from "../../../shared/types"; // 引入 T0 冻结的 Tab 属性契约（含 T01 layout 透传）
import { ConfirmModal } from "../../shell/ConfirmModal"; // 引入全站可复用破坏性操作二次确认弹窗
import {
  CopyableBadge,
  EmptyState,
  IconActionButton,
  LoadingSkeleton,
  ProgressBar,
  StatusPill,
} from "../../shell/primitives"; // 引入 T01 公共无重描边 UI 原语
import { derivePccTheme } from "../../shell/theme-derive"; // 引入 T01 亮/暗派生色引擎（零静态 hex）
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  isCompactViewport,
} from "../../shell/tokens"; // 引入共享设计 Token 与紧凑视口断点
import { MagpieImportModal, type MagpiePreviewStateView } from "./MagpieImportModal"; // 引入 P2b 升级后的 Magpie 搜索+复选弹窗
import { McpEndpointPolicySection } from "./McpEndpointPolicySection"; // 引入拆分后的端点工具授权策略区块
import {
  McpServerModal,
  type McpProbeDraftPayload,
  type McpServerModalMode,
  type McpServerModalSubmitPayload,
} from "./McpServerModal"; // 引入 P2b 新增/编辑+JSON/测连弹窗
import { McpToolTesterModal } from "./McpToolTesterModal"; // 引入 P4-B 内嵌 MCP 工具试调弹窗
import { McpUpstreamCard, type McpCredentialDraftState } from "./McpUpstreamCard"; // 引入拆分后的单张上游服务卡片（含编辑与试调入口）
import {
  MCP_SERVER_FILTER_OPTIONS,
  computeMcpBudgetVisual,
  computeMcpServerFilterCounts,
  createInitialExpandedMcpPolicies,
  filterAndSortMcpServers,
  findAffectedMcpEndpoints,
  toggleMcpPolicyExpanded,
  type McpServerFilterKey,
} from "./mcp-tab-helpers"; // 引入 MCP 搜索筛选置顶与预算可视化纯逻辑
import {
  createInitialMcpTabState,
  makeMcpPolicyDraftKey,
  mountMcpTabController,
  type McpServerItemView,
  type McpTabState,
  type McpTabStateController,
} from "./mcp-tab-state"; // 引入带 operationId 守卫、草稿保护与串行保存锁的纯状态控制器

// 改动原因：P2b 接通新增/编辑 MCP（get_server + probe_draft + 全量字段）、Magpie 逐条勾选（selectedServerIds），并拆出 McpUpstreamCard 与 McpEndpointPolicySection 完成 McpTab 瘦身，100% 零破坏既有 testID 与导出签名；影响范围：client/tabs/mcp/

export function McpTab({ theme, layout, runtimeStatus, onRefreshRuntime, registerRefresh }: ClientTabProps) { // 渲染 MCP Hub 主控面板
  const { width: windowWidth } = useWindowDimensions(); // 监听宿主窗口宽度以响应紧凑视图断点
  const isCompact = isCompactViewport(layout, windowWidth); // 接入真实宿主 layout 与窗口宽度双重断点
  const derived = useMemo(() => derivePccTheme(theme), [theme]); // 派生亮/暗柔和主题色板（零静态 hex）
  const toast = useToast(); // 宿主吐司提示工具

  const fetchMcpList = useRpc(mcpListRpc); // 查询上游与端点列表 RPC
  const getServerDetail = useRpc(mcpGetServerRpc); // 只读拉取单上游脱敏完整配置 RPC（编辑回填）
  const probeDraft = useRpc(mcpProbeDraftRpc); // 零落盘握手探测与工具预算预估 RPC
  const upsertServer = useRpc(mcpUpsertServerRpc); // 新增或更新上游 RPC
  const setServerEnabled = useRpc(mcpSetServerEnabledRpc); // 仅切换单上游全局启停态 RPC
  const deleteServer = useRpc(mcpDeleteServerRpc); // 删除上游 RPC
  const restartServer = useRpc(mcpRestartServerRpc); // 重启故障上游 RPC
  const setEndpointMode = useRpc(mcpSetEndpointModeRpc); // 切换端点模式 RPC
  const setToolPolicy = useRpc(mcpSetToolPolicyRpc); // 更新端点工具策略 RPC
  const previewMagpie = useRpc(mcpImportMagpiePreviewRpc); // 只读预览 Magpie 导入 RPC
  const applyMagpie = useRpc(mcpImportMagpieApplyRpc); // 应用 Magpie 导入 RPC（支持 selectedServerIds）

  const unmountedRef = useRef(false); // 组件卸载守卫（阻止卸载后异步回包写 React 状态）
  const fetchMcpListRef = useRef(fetchMcpList);
  fetchMcpListRef.current = fetchMcpList;
  const setToolPolicyRef = useRef(setToolPolicy);
  setToolPolicyRef.current = setToolPolicy;
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const controllerRef = useRef<McpTabStateController | null>(null);
  const [tabState, setTabState] = useState<McpTabState>(() => createInitialMcpTabState());
  const { servers, endpoints, selectedAgentId, loading, savingPolicy, disabledInputs } = tabState;

  const [restartingId, setRestartingId] = useState<string | null>(null);
  const [expandedPolicies, setExpandedPolicies] = useState<ReadonlySet<string>>(() =>
    createInitialExpandedMcpPolicies(),
  );
  const [toolSearchByPolicy, setToolSearchByPolicy] = useState<Record<string, string>>({});
  const [manualToolInputs, setManualToolInputs] = useState<Record<string, string>>({});
  const [pendingDeleteServer, setPendingDeleteServer] = useState<McpServerItemView | null>(null);
  const [deletingServer, setDeletingServer] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // 上游列表搜索与筛选态
  const [serverQuery, setServerQuery] = useState("");
  const [serverFilter, setServerFilter] = useState<McpServerFilterKey>("all");

  // 新增 / 编辑上游弹窗状态
  const [serverModalOpen, setServerModalOpen] = useState(false);
  const [serverModalMode, setServerModalMode] = useState<McpServerModalMode>("create");
  const [editingServerId, setEditingServerId] = useState<string | null>(null);
  const [savingServer, setSavingServer] = useState(false);
  const [serverModalError, setServerModalError] = useState<string | null>(null);

  // P4-B 内嵌 MCP 工具试调弹窗状态
  const [testingServer, setTestingServer] = useState<McpServerItemView | null>(null);

  // 凭据补配行内草稿
  const [credentialDraft, setCredentialDraft] = useState<McpCredentialDraftState | null>(null);
  const [savingCredentials, setSavingCredentials] = useState(false);
  const savingCredentialsRef = useRef(false);

  // Magpie 只读导入弹窗状态
  const [magpieModalOpen, setMagpieModalOpen] = useState(false);
  const [magpieLoading, setMagpieLoading] = useState(false);
  const [magpiePreview, setMagpiePreview] = useState<MagpiePreviewStateView | null>(null);
  const [magpieStrategy, setMagpieStrategy] = useState<"skip" | "overwrite">("skip");
  const [magpieError, setMagpieError] = useState<string | null>(null);
  const magpieOpRef = useRef(0);

  const loadList = useCallback(async () => {
    await controllerRef.current?.refresh();
  }, []);

  useEffect(() => {
    return registerRefresh?.(loadList);
  }, [loadList, registerRefresh]);

  useEffect(() => {
    unmountedRef.current = false;
    const mounted = mountMcpTabController(
      controllerRef,
      {
        fetchList: () => fetchMcpListRef.current({}),
        setToolPolicy: (input) => setToolPolicyRef.current(input),
        onRefreshError: (err) => {
          toastRef.current.error(err instanceof Error ? err.message : "加载 MCP Hub 列表失败");
        },
      },
      (next) => {
        if (!unmountedRef.current) {
          setTabState(next);
        }
      },
    );
    void mounted.initialRefresh;
    return () => {
      unmountedRef.current = true;
      mounted.cleanup();
    };
  }, []);

  useSubscription(eventsStreamSubscription, {}, (event) => {
    if (event.kind === "mcp_changed" || event.kind === "runtime_changed") {
      void loadList();
    }
  });

  const activeEndpoint = useMemo(() => {
    return endpoints.find((ep) => ep.agentId === selectedAgentId) ?? endpoints[0] ?? null;
  }, [endpoints, selectedAgentId]);

  const filterCounts = useMemo(() => computeMcpServerFilterCounts(servers), [servers]);
  const visibleServers = useMemo(
    () => filterAndSortMcpServers(servers, { query: serverQuery, filter: serverFilter }),
    [serverFilter, serverQuery, servers],
  );

  const openCreateModal = useCallback(() => {
    setServerModalError(null);
    setServerModalMode("create");
    setEditingServerId(null);
    setServerModalOpen(true);
  }, []);

  const openEditModal = useCallback((server: McpServerItemView) => {
    setServerModalError(null);
    setServerModalMode("edit");
    setEditingServerId(server.serverId);
    setServerModalOpen(true);
  }, []);

  const handleLoadServerForEdit = useCallback(
    (serverId: string) => getServerDetail({ serverId }),
    [getServerDetail],
  );

  const handleProbeServerDraft = useCallback(
    (payload: McpProbeDraftPayload) => probeDraft(payload),
    [probeDraft],
  );

  const handleRestartServer = useCallback(
    async (serverId: string) => {
      setRestartingId(serverId);
      try {
        const res = await restartServer({ serverId });
        if (unmountedRef.current) return;
        if (res.ok) {
          toast.show(`已重启上游 ${serverId}（rev ${res.configRevision}）`, { variant: "success" });
        } else {
          toast.error(`重启上游 ${serverId} 失败：[${res.code}] ${res.message}`);
        }
        await loadList();
      } catch (err) {
        if (!unmountedRef.current) {
          toast.error(err instanceof Error ? err.message : "重启上游失败");
        }
      } finally {
        if (!unmountedRef.current) {
          setRestartingId(null);
        }
      }
    },
    [loadList, restartServer, toast],
  );

  const handleConfirmDeleteServer = useCallback(async () => {
    if (!pendingDeleteServer) return;
    const targetId = pendingDeleteServer.serverId;
    setDeletingServer(true);
    setDeleteError(null);
    try {
      const res = await deleteServer({ serverId: targetId });
      if (unmountedRef.current) return;
      if (res.ok) {
        setPendingDeleteServer(null);
        setTestingServer((prev) => (prev?.serverId === targetId ? null : prev));
        toast.show(`已删除上游 ${targetId}`, { variant: "success" });
        await loadList();
        onRefreshRuntime();
      } else {
        setDeleteError(`[${res.code}] ${res.message}`);
      }
    } catch (err) {
      if (!unmountedRef.current) {
        setDeleteError(err instanceof Error ? err.message : "删除上游失败");
      }
    } finally {
      if (!unmountedRef.current) {
        setDeletingServer(false);
      }
    }
  }, [deleteServer, loadList, onRefreshRuntime, pendingDeleteServer, toast]);

  const handleToggleGlobalEnabled = useCallback(
    async (server: McpServerItemView) => {
      const nextEnabled = !server.enabled;
      try {
        const res = await setServerEnabled({
          serverId: server.serverId,
          enabled: nextEnabled,
        });
        if (unmountedRef.current) return;
        if (res.ok) {
          toast.show(`${server.serverId} 已${nextEnabled ? "启用" : "停用"}（rev ${res.configRevision}）`, {
            variant: "success",
          });
          await loadList();
        } else {
          toast.error(`[${res.code}] ${res.message}`);
        }
      } catch (err) {
        if (!unmountedRef.current) {
          toast.error(err instanceof Error ? err.message : "更新上游启停态失败");
        }
      }
    },
    [loadList, setServerEnabled, toast],
  );

  const handleSubmitServer = useCallback( // 承接 McpServerModal 新增/编辑结构化载荷并提交 pcc.mcp.upsert_server
    async (payload: McpServerModalSubmitPayload): Promise<boolean> => {
      setSavingServer(true);
      setServerModalError(null);
      try {
        const res = await upsertServer(payload);
        if (unmountedRef.current) return false;
        if (res.ok) {
          toast.show(`已保存上游 ${res.serverId}（rev ${res.configRevision}）`, { variant: "success" });
          setServerModalOpen(false);
          setEditingServerId(null);
          await loadList();
          return true;
        }
        const msg = `[${res.code}] ${res.message}`;
        setServerModalError(msg);
        toast.error(msg);
        return false;
      } catch (err) {
        if (!unmountedRef.current) {
          const msg = err instanceof Error ? err.message : "保存上游失败";
          setServerModalError(msg);
          toast.error(msg);
        }
        return false;
      } finally {
        if (!unmountedRef.current) {
          setSavingServer(false);
        }
      }
    },
    [loadList, toast, upsertServer],
  );

  const handleSwitchMode = useCallback(
    async (agentId: string, mode: "transparent" | "meta-tool") => {
      try {
        const res = await setEndpointMode({ agentId, mode });
        if (unmountedRef.current) return;
        if (res.ok) {
          toast.show(`端点 ${agentId} 已切换至 ${mode}（${res.utf8Bytes} B）`, { variant: "success" });
          await loadList();
        } else {
          toast.error(`[${res.code}] ${res.message}`);
        }
      } catch (err) {
        if (!unmountedRef.current) {
          toast.error(err instanceof Error ? err.message : "切换暴露模式失败");
        }
      }
    },
    [loadList, setEndpointMode, toast],
  );

  const handleSaveToolPolicy = useCallback(
    async (agentId: string, serverId: string, enabled: boolean, disabledRawText: string) => {
      try {
        const res = await controllerRef.current?.saveToolPolicy({
          agentId,
          serverId,
          enabled,
          disabledRawText,
        });
        if (!res || unmountedRef.current) return;
        if (res.ok) {
          const draftKey = makeMcpPolicyDraftKey(agentId, serverId);
          setManualToolInputs((prev) => {
            if (!Object.prototype.hasOwnProperty.call(prev, draftKey)) return prev;
            const next = { ...prev };
            delete next[draftKey];
            return next;
          });
          toast.show(`已更新 ${agentId}/${serverId} 策略（${res.utf8Bytes} B）`, { variant: "success" });
        } else {
          toast.error(`[${res.code}] ${res.message}`);
        }
      } catch (err) {
        if (!unmountedRef.current) {
          toast.error(err instanceof Error ? err.message : "更新工具策略失败");
        }
      }
    },
    [toast],
  );

  const handleOpenMagpieModal = useCallback(async () => {
    const opId = (magpieOpRef.current += 1);
    setMagpieModalOpen(true);
    setMagpieLoading(true);
    setMagpiePreview(null);
    setMagpieError(null);
    setMagpieStrategy("skip");
    try {
      const res = await previewMagpie({});
      if (unmountedRef.current || opId !== magpieOpRef.current) return;
      if (res.ok) {
        setMagpiePreview({
          totalCount: res.totalCount,
          items: res.items,
          unmanagedClients: res.unmanagedClients,
        });
      } else {
        setMagpieError(`[${res.code}] ${res.message}`);
      }
    } catch (err) {
      if (!unmountedRef.current && opId === magpieOpRef.current) {
        setMagpieError(err instanceof Error ? err.message : "预览 Magpie 配置失败");
      }
    } finally {
      if (!unmountedRef.current && opId === magpieOpRef.current) {
        setMagpieLoading(false);
      }
    }
  }, [previewMagpie]);

  const handleConfirmMagpieImport = useCallback(
    async (selectedServerIds: string[]) => {
      if (selectedServerIds.length === 0) return;
      const opId = (magpieOpRef.current += 1);
      setMagpieLoading(true);
      setMagpieError(null);
      try {
        const res = await applyMagpie({
          conflictStrategy: magpieStrategy,
          selectedServerIds,
        });
        if (unmountedRef.current || opId !== magpieOpRef.current) return;
        if (res.ok) {
          toast.show(
            `Magpie 导入完成：成功 ${res.imported.length}、跳过 ${res.skipped.length}、坏项 ${res.invalid.length}`,
            { variant: "success" },
          );
          setMagpieModalOpen(false);
          setMagpiePreview(null);
          await loadList();
          onRefreshRuntime();
        } else {
          setMagpieError(`[${res.code}] ${res.message}`);
        }
      } catch (err) {
        if (!unmountedRef.current && opId === magpieOpRef.current) {
          setMagpieError(err instanceof Error ? err.message : "执行 Magpie 导入失败");
        }
      } finally {
        if (!unmountedRef.current && opId === magpieOpRef.current) {
          setMagpieLoading(false);
        }
      }
    },
    [applyMagpie, loadList, magpieStrategy, onRefreshRuntime, toast],
  );

  const saveCredentials = useCallback(
    async (server: McpServerItemView) => {
      if (savingCredentialsRef.current || credentialDraft?.serverId !== server.serverId) return;
      const credentials = {
        env: Object.create(null) as Record<string, string>,
        headers: Object.create(null) as Record<string, string>,
      };
      for (const field of server.missingCredentials ?? []) {
        const value = credentialDraft.values[`${field.scope}:${field.key}`];
        if (value?.trim()) {
          credentials[field.scope === "env" ? "env" : "headers"][field.key] = value;
        }
      }
      if (!Object.keys(credentials.env).length && !Object.keys(credentials.headers).length) return;
      savingCredentialsRef.current = true;
      setSavingCredentials(true);
      try {
        const result = await upsertServer({ serverId: server.serverId, credentials });
        if (unmountedRef.current) return;
        if (!result.ok) {
          toast.error(result.message);
          return;
        }
        setCredentialDraft(null);
        toast.show("已保存 MCP 凭据", { variant: "success" });
        void loadList();
      } catch {
        if (!unmountedRef.current) toast.error("保存 MCP 凭据失败，请重试");
      } finally {
        savingCredentialsRef.current = false;
        if (!unmountedRef.current) setSavingCredentials(false);
      }
    },
    [credentialDraft, loadList, toast, upsertServer],
  );

  const budgetLimitBytes =
    activeEndpoint?.mode === "meta-tool" ? META_TOOL_MAX_UTF8_BYTES : TRANSPARENT_WARN_UTF8_BYTES;
  const isOverTransparentWarn = Boolean(
    activeEndpoint &&
      activeEndpoint.mode === "transparent" &&
      activeEndpoint.utf8Bytes > TRANSPARENT_WARN_UTF8_BYTES,
  );
  const budgetVisual = useMemo(
    () =>
      computeMcpBudgetVisual(
        activeEndpoint?.utf8Bytes ?? 0,
        budgetLimitBytes,
        Boolean(activeEndpoint?.overBudget),
      ),
    [activeEndpoint?.overBudget, activeEndpoint?.utf8Bytes, budgetLimitBytes],
  );
  const endpointUrl = runtimeStatus.ready
    ? `http://${runtimeStatus.bindHost}:${runtimeStatus.activePort}/mcp/${activeEndpoint?.agentId ?? "agy"}`
    : null;

  return (
    <View testID="pcc-tab-panel-mcp" style={styles.root}>
      {/* 1. 顶部上下文预算进度条、统一聚合端点复制与弹窗操作入口 */}
      <View
        style={[
          styles.topCard,
          { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={styles.headerRow}>
          <View style={styles.budgetTitleRow}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>上下文预算</Text>
            {activeEndpoint ? (
              <StatusPill
                theme={theme}
                testID="pcc-mcp-budget-badge"
                tone={budgetVisual.tone}
                label={`${activeEndpoint.mode === "meta-tool" ? "Meta-Tool" : "Transparent"} · ${activeEndpoint.toolCount} 工具 · ${activeEndpoint.utf8Bytes} B / ${budgetLimitBytes} B${activeEndpoint.overBudget ? "（超预算）" : ""}`}
              />
            ) : (
              <StatusPill
                theme={theme}
                tone="muted"
                label={loading ? "同步预算中..." : "待同步端点"}
              />
            )}
          </View>

          <View style={styles.rowWrap}>
            <Pressable
              testID="pcc-mcp-import-magpie-btn"
              accessibilityRole="button"
              onPress={() => {
                void handleOpenMagpieModal();
              }}
              style={({ pressed }) => [
                styles.softBtn,
                {
                  borderColor: derived.borderSubtle,
                  backgroundColor: theme.colors.surface2,
                  opacity: pressed ? 0.8 : 1,
                },
              ]}
            >
              <Icon name="Download" size={13} color={theme.colors.accent} />
              <Text style={[styles.btnText, { color: theme.colors.foreground }]}>导入 Magpie MCP</Text>
            </Pressable>

            <Pressable
              testID="pcc-mcp-add-server-btn"
              accessibilityRole="button"
              onPress={openCreateModal}
              style={({ pressed }) => [
                styles.primaryBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: pressed ? 0.84 : 1,
                },
              ]}
            >
              <Icon name="Plus" size={13} color={theme.colors.accentForeground} />
              <Text style={[styles.btnText, { color: theme.colors.accentForeground }]}>新增上游</Text>
            </Pressable>
          </View>
        </View>

        <ProgressBar
          theme={theme}
          ratio={budgetVisual.ratio}
          tone={budgetVisual.tone}
          height={6}
          testID="pcc-mcp-budget-progress"
        />

        <View style={styles.endpointStrip}>
          <View style={styles.rowWrap}>
            <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>统一聚合端点</Text>
            {endpointUrl ? (
              <CopyableBadge
                theme={theme}
                text={endpointUrl}
                copyValue={endpointUrl}
                toastMessage={`已复制端点 ${endpointUrl}`}
                testID="pcc-mcp-endpoint-copy"
              />
            ) : (
              <StatusPill theme={theme} label="数据面未就绪" tone="muted" />
            )}
          </View>
          <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
            {servers.length} 个托管上游 · 异常置顶{loading ? " · 正在同步..." : ""}
          </Text>
        </View>

        {endpoints.length > 0 && (
          <View style={[styles.endpointControlBar, { borderTopColor: derived.borderSubtle }]}>
            <View style={styles.rowWrap}>
              {endpoints.map((ep) => {
                const selected = ep.agentId === activeEndpoint?.agentId;
                return (
                  <Pressable
                    key={ep.agentId}
                    testID={`pcc-mcp-endpoint-${ep.agentId}`}
                    accessibilityRole="tab"
                    accessibilityState={{ selected }}
                    onPress={() => controllerRef.current?.setSelectedAgentId(ep.agentId)}
                    style={({ pressed }) => [
                      styles.endpointPill,
                      {
                        backgroundColor: selected ? derived.tintAccent : theme.colors.surface2,
                        borderColor: selected ? theme.colors.accent : "transparent",
                        opacity: pressed ? 0.82 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.endpointPillText,
                        { color: selected ? theme.colors.accent : theme.colors.foregroundMuted },
                      ]}
                    >
                      /mcp/{ep.agentId} ({ep.mode})
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {activeEndpoint && (
              <View style={styles.rowWrap}>
                <Pressable
                  testID="pcc-mcp-mode-transparent"
                  accessibilityRole="radio"
                  accessibilityState={{ checked: activeEndpoint.mode === "transparent" }}
                  onPress={() => {
                    void handleSwitchMode(activeEndpoint.agentId, "transparent");
                  }}
                  style={({ pressed }) => [
                    styles.modeChip,
                    {
                      borderColor:
                        activeEndpoint.mode === "transparent"
                          ? theme.colors.accent
                          : derived.borderSubtle,
                      backgroundColor:
                        activeEndpoint.mode === "transparent"
                          ? derived.tintAccent
                          : theme.colors.surface0,
                      opacity: pressed ? 0.82 : 1,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.captionStrong,
                      {
                        color:
                          activeEndpoint.mode === "transparent"
                            ? theme.colors.accent
                            : theme.colors.foreground,
                      },
                    ]}
                  >
                    Transparent 透明聚合
                  </Text>
                </Pressable>

                <Pressable
                  testID="pcc-mcp-mode-meta-tool"
                  accessibilityRole="radio"
                  accessibilityState={{ checked: activeEndpoint.mode === "meta-tool" }}
                  onPress={() => {
                    void handleSwitchMode(activeEndpoint.agentId, "meta-tool");
                  }}
                  style={({ pressed }) => [
                    styles.modeChip,
                    {
                      borderColor:
                        activeEndpoint.mode === "meta-tool"
                          ? theme.colors.accent
                          : derived.borderSubtle,
                      backgroundColor:
                        activeEndpoint.mode === "meta-tool"
                          ? derived.tintAccent
                          : theme.colors.surface0,
                      opacity: pressed ? 0.82 : 1,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.captionStrong,
                      {
                        color:
                          activeEndpoint.mode === "meta-tool"
                            ? theme.colors.accent
                            : theme.colors.foreground,
                      },
                    ]}
                  >
                    Meta-Tool 预算保护（≤6144 B）
                  </Text>
                </Pressable>
              </View>
            )}
          </View>
        )}

        {isOverTransparentWarn && activeEndpoint && (
          <View
            testID="pcc-mcp-budget-warning"
            accessibilityRole="alert"
            style={[
              styles.alertBanner,
              { backgroundColor: derived.tintDanger, borderColor: derived.borderSubtle },
            ]}
          >
            <View style={styles.headerRow}>
              <Text style={[styles.subTitle, { color: theme.colors.statusDanger, flex: 1 }]}>
                当前端点 {activeEndpoint.agentId} 透明工具集已达 {activeEndpoint.utf8Bytes} B（超过{" "}
                {TRANSPARENT_WARN_UTF8_BYTES} B 警戒线），建议切换至 Meta-Tool 模式保护宿主上下文预算。
              </Text>
              <Pressable
                testID="pcc-mcp-switch-meta-btn"
                accessibilityRole="button"
                onPress={() => {
                  void handleSwitchMode(activeEndpoint.agentId, "meta-tool");
                }}
                style={({ pressed }) => [
                  styles.softBtn,
                  {
                    borderColor: theme.colors.statusDanger,
                    backgroundColor: theme.colors.surface1,
                    opacity: pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Text style={[styles.btnText, { color: theme.colors.statusDanger }]}>
                  一键切至 Meta-Tool
                </Text>
              </Pressable>
            </View>
          </View>
        )}
      </View>

      {/* 2. 托管上游 MCP 服务列表：搜索框 + 筛选胶囊 + 独立上游卡片 */}
      <View style={styles.sectionBlock}>
        <View style={styles.toolbarRow}>
          <View
            style={[
              styles.searchWrap,
              isCompact ? styles.searchWrapCompact : null,
              { backgroundColor: theme.colors.surface2, borderColor: derived.borderSubtle },
            ]}
          >
            <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
            <TextInput
              testID="pcc-mcp-server-search"
              value={serverQuery}
              onChangeText={setServerQuery}
              placeholder="搜索上游名称、URL、命令或工具…"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[styles.searchInput, { color: theme.colors.foreground }]}
            />
            {serverQuery.length > 0 && (
              <IconActionButton
                theme={theme}
                icon="X"
                size={12}
                accessibilityLabel="清空搜索"
                onPress={() => setServerQuery("")}
                style={styles.clearSearchBtn}
              />
            )}
          </View>

          <View style={styles.filterPillsRow} testID="pcc-mcp-filter-bar">
            {MCP_SERVER_FILTER_OPTIONS.map((opt) => {
              const active = serverFilter === opt.key;
              const count = filterCounts[opt.key];
              const hideZeroMinor =
                !active &&
                count === 0 &&
                (opt.key === "magpie3425" || opt.key === "needsCredentials" || opt.key === "disabled");
              if (hideZeroMinor) return null;

              return (
                <Pressable
                  key={opt.key}
                  testID={`pcc-mcp-filter-${opt.key}`}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  onPress={() => setServerFilter(opt.key)}
                  style={({ pressed }) => [
                    styles.filterChip,
                    {
                      backgroundColor: active ? derived.tintAccent : "transparent",
                      opacity: pressed ? 0.78 : 1,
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
                    {opt.label} {count}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {loading && servers.length === 0 ? (
          <LoadingSkeleton theme={theme} lines={4} testID="pcc-mcp-loading-skeleton" />
        ) : servers.length === 0 ? (
          <EmptyState
            theme={theme}
            icon="Plug"
            title="暂无已配置的托管 MCP 上游"
            description="可点击右上角「新增上游」手动添加 stdio / HTTP / SSE 服务，或从 Magpie 只读导入。"
            actionLabel="新增上游"
            actionTestID="pcc-mcp-empty-add-btn"
            onAction={openCreateModal}
            testID="pcc-mcp-empty"
          />
        ) : visibleServers.length === 0 ? (
          <EmptyState
            theme={theme}
            icon="Search"
            title="未找到匹配的 MCP 上游"
            description="当前搜索词或筛选条件下无命中结果。"
            actionLabel="重置筛选"
            actionTestID="pcc-mcp-reset-filter-btn"
            onAction={() => {
              setServerQuery("");
              setServerFilter("all");
            }}
            testID="pcc-mcp-filter-empty"
          />
        ) : (
          <View style={styles.serverList}>
            {visibleServers.map((server) => (
              <McpUpstreamCard
                key={server.serverId}
                theme={theme}
                derived={derived}
                server={server}
                isRestarting={restartingId === server.serverId}
                credentialDraft={credentialDraft}
                savingCredentials={savingCredentials}
                onToggleEnabled={(srv) => {
                  void handleToggleGlobalEnabled(srv);
                }}
                onTestTools={(srv) => setTestingServer(srv)}
                onEdit={openEditModal}
                onRestart={(id) => {
                  void handleRestartServer(id);
                }}
                onRequestDelete={(srv) => {
                  setPendingDeleteServer(srv);
                  setDeleteError(null);
                }}
                onToggleCredentialDraft={(srv) => {
                  setCredentialDraft((draft) =>
                    draft?.serverId === srv.serverId ? null : { serverId: srv.serverId, values: {} },
                  );
                }}
                onChangeCredentialValue={(sid, fieldKey, value) => {
                  setCredentialDraft((draft) =>
                    draft?.serverId === sid
                      ? { ...draft, values: { ...draft.values, [fieldKey]: value } }
                      : draft,
                  );
                }}
                onSaveCredentials={(srv) => {
                  void saveCredentials(srv);
                }}
              />
            ))}
          </View>
        )}
      </View>

      {/* 3. 当前端点授权策略与工具级细粒度开关矩阵（独立子组件） */}
      {activeEndpoint && (
        <McpEndpointPolicySection
          theme={theme}
          derived={derived}
          isCompact={isCompact}
          activeEndpoint={activeEndpoint}
          servers={servers}
          disabledInputs={disabledInputs}
          dirtyDraftKeys={tabState.dirtyDraftKeys}
          savingPolicy={savingPolicy}
          expandedPolicies={expandedPolicies}
          toolSearchByPolicy={toolSearchByPolicy}
          manualToolInputs={manualToolInputs}
          onToggleExpand={(agentId, serverId) => {
            setExpandedPolicies((prev) => toggleMcpPolicyExpanded(prev, agentId, serverId));
          }}
          onChangeToolSearch={(draftKey, text) => {
            setToolSearchByPolicy((prev) => ({ ...prev, [draftKey]: text }));
          }}
          onChangeManualToolInput={(draftKey, text) => {
            setManualToolInputs((prev) => ({ ...prev, [draftKey]: text }));
          }}
          onEditDisabledToolsDraft={(agentId, serverId, rawText) => {
            controllerRef.current?.editDisabledToolsDraft(agentId, serverId, rawText);
          }}
          onSaveToolPolicy={(agentId, serverId, enabled, rawText) => {
            void handleSaveToolPolicy(agentId, serverId, enabled, rawText);
          }}
        />
      )}

      {/* 4. 新增 / 编辑上游弹窗 */}
      <McpServerModal
        open={serverModalOpen}
        mode={serverModalMode}
        editingServerId={editingServerId}
        theme={theme}
        saving={savingServer}
        errorMessage={serverModalError}
        onLoadServer={handleLoadServerForEdit}
        onProbeDraft={handleProbeServerDraft}
        onSubmit={handleSubmitServer}
        onClose={() => {
          setServerModalOpen(false);
          setEditingServerId(null);
          setServerModalError(null);
        }}
      />

      {/* 5. Magpie 只读预览与逐条复选导入弹窗 */}
      <MagpieImportModal
        open={magpieModalOpen}
        theme={theme}
        loading={magpieLoading}
        preview={magpiePreview}
        conflictStrategy={magpieStrategy}
        errorMessage={magpieError}
        onChangeStrategy={setMagpieStrategy}
        onConfirm={(selectedIds) => {
          void handleConfirmMagpieImport(selectedIds);
        }}
        onClose={() => {
          magpieOpRef.current += 1;
          setMagpieModalOpen(false);
          setMagpiePreview(null);
          setMagpieError(null);
        }}
      />

      {/* 6. P4-B 内嵌 MCP 工具试调弹窗 */}
      <McpToolTesterModal
        open={testingServer !== null}
        theme={theme}
        server={testingServer}
        onClose={() => setTestingServer(null)}
      />

      {/* 7. 删除 MCP 上游二次确认弹窗（取消零副作用） */}
      <ConfirmModal
        open={pendingDeleteServer !== null}
        theme={theme}
        title={
          pendingDeleteServer
            ? `确认删除 MCP 上游「${pendingDeleteServer.name}」？`
            : "确认删除"
        }
        description={
          pendingDeleteServer
            ? `删除 ${pendingDeleteServer.serverId} 后，各端点的对应工具授权策略与进程缓存将被移除且不可撤销。`
            : ""
        }
        affectedItems={
          pendingDeleteServer
            ? findAffectedMcpEndpoints(pendingDeleteServer.serverId, endpoints)
            : undefined
        }
        affectedLabel="以下端点当前已分配启用该上游，删除后将同步失效："
        confirmLabel="确认删除"
        cancelLabel="取消"
        destructive
        loading={deletingServer}
        errorMessage={deleteError}
        testIDPrefix="pcc-confirm-delete-mcp"
        onConfirm={handleConfirmDeleteServer}
        onCancel={() => {
          setPendingDeleteServer(null);
          setDeleteError(null);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: PCC_SPACING.md,
  },
  topCard: {
    padding: 14,
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  budgetTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    flexShrink: 1,
  },
  sectionTitle: {
    fontSize: PCC_FONT_SIZE.section,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  subTitle: {
    fontSize: PCC_FONT_SIZE.body,
    lineHeight: 17,
  },
  captionText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 15,
  },
  captionStrong: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  rowWrap: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    height: 30,
    paddingHorizontal: 12,
    borderRadius: PCC_RADIUS.control,
  },
  softBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    height: 30,
    paddingHorizontal: 11,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  btnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  endpointStrip: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  endpointControlBar: {
    paddingTop: 10,
    borderTopWidth: 1,
    gap: PCC_SPACING.sm,
  },
  endpointPill: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 7,
    borderWidth: 1,
  },
  endpointPillText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    fontFamily: "monospace",
  },
  modeChip: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: 1,
  },
  alertBanner: {
    padding: PCC_SPACING.md,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
  },
  sectionBlock: {
    gap: 10,
  },
  toolbarRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    maxWidth: "100%",
    minWidth: 0,
  },
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 32,
    minWidth: 220,
    maxWidth: 320,
    flexGrow: 1,
    paddingHorizontal: 10,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  searchWrapCompact: {
    maxWidth: "100%",
    width: "100%",
    minWidth: 0,
  },
  searchInput: {
    flex: 1,
    fontSize: PCC_FONT_SIZE.body,
    paddingVertical: 0,
    minWidth: 0,
  },
  clearSearchBtn: {
    width: 20,
    height: 20,
  },
  filterPillsRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
    flexShrink: 1,
    maxWidth: "100%",
    minWidth: 0,
  },
  filterChip: {
    height: 26,
    paddingHorizontal: 9,
    borderRadius: PCC_RADIUS.badge,
    alignItems: "center",
    justifyContent: "center",
  },
  filterChipText: {
    fontSize: PCC_FONT_SIZE.caption,
  },
  serverList: {
    gap: 8,
  },
});
