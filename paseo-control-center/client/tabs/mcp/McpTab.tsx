import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、引用与生命周期钩子
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native"; // 引入纯 React Native 布局与视口尺寸钩子（严禁 DOM 标签）
import { useRpc, useSubscription } from "@getpaseo/plugin/client"; // 引入 Paseo 客户端 RPC 与事件订阅钩子
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui"; // 引入宿主 Lucide 图标、统一 TextInput 与吐司提示
import { META_TOOL_MAX_UTF8_BYTES, TRANSPARENT_WARN_UTF8_BYTES } from "../../../shared/constants"; // 引入 6144B / 16384B 预算阈值常量
import {
  eventsStreamSubscription,
  mcpDeleteServerRpc,
  mcpImportMagpieApplyRpc,
  mcpImportMagpiePreviewRpc,
  mcpListRpc,
  mcpRestartServerRpc,
  mcpSetEndpointModeRpc,
  mcpSetServerEnabledRpc,
  mcpSetToolPolicyRpc,
  mcpUpsertServerRpc,
} from "../../../shared/rpc"; // 引入全部 MCP RPC（含仅切启停的 set_server_enabled，修复 S01）与事件流契约
import type { ClientTabProps } from "../../../shared/types"; // 引入 T0 冻结的 Tab 属性契约（含 T01 layout 透传）
import { ConfirmModal } from "../../shell/ConfirmModal"; // 引入全站可复用破坏性操作二次确认弹窗
import {
  CopyableBadge,
  EmptyState,
  IconActionButton,
  LoadingSkeleton,
  ProgressBar,
  StatusPill,
  ToggleSwitch,
} from "../../shell/primitives"; // 引入 T01 公共无重描边 UI 原语
import { derivePccTheme } from "../../shell/theme-derive"; // 引入 T01 亮/暗派生色引擎
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  isCompactViewport,
} from "../../shell/tokens"; // 引入共享设计 Token 与紧凑视口断点
import { MagpieImportModal, type MagpiePreviewStateView } from "./MagpieImportModal"; // 引入升级后的 Magpie 只读预览确认弹窗
import { McpServerModal, type McpServerModalSubmitPayload } from "./McpServerModal"; // 引入弹窗化的新增上游表单组件
import { McpToolTesterModal } from "./McpToolTesterModal"; // 引入 P4-B 内嵌 MCP 工具试调弹窗
import { canTestMcpServer } from "./mcp-tool-tester-helpers"; // 引入 MCP 服务试调资格判定纯函数
import {
  MCP_SERVER_FILTER_OPTIONS,
  buildMcpToolMatrixModel,
  computeMcpBudgetVisual,
  computeMcpServerFilterCounts,
  createInitialExpandedMcpPolicies,
  filterAndSortMcpServers,
  findAffectedMcpEndpoints,
  getMcpServerStatusBadge,
  isMcpPolicyExpanded,
  isMcpServerIssue,
  mergeMcpDisabledTools,
  stripToolFromManualText,
  toggleMcpPolicyExpanded,
  toggleMcpToolEnabledInDraft,
  type McpServerFilterKey,
} from "./mcp-tab-helpers"; // 引入 MCP 搜索筛选置顶、预算可视化与策略折叠矩阵纯逻辑
import {
  createInitialMcpTabState,
  makeMcpPolicyDraftKey,
  mountMcpTabController,
  type McpServerItemView,
  type McpTabState,
  type McpTabStateController,
} from "./mcp-tab-state"; // 引入带 operationId 守卫、草稿保护、串行保存锁与 effect 生命周期挂载的纯状态控制器

// 改动原因：T03a 升级 MCP 服务 Tab：接入 layout 断点与 theme-derive.ts 零嵌套轻卡、可视化上下文预算 ProgressBar + 端点 URL CopyableBadge、将新增上游表单迁出为 McpServerModal、新增上游搜索/多态筛选与异常置顶，并收束行内操作同时 100% 兼容 E2E 文本与 testID 契约；影响范围：client/tabs/mcp/

export function McpTab({ theme, layout, runtimeStatus, onRefreshRuntime, registerRefresh }: ClientTabProps) { // 渲染 MCP Hub 主控面板
  const { width: windowWidth } = useWindowDimensions(); // 监听宿主窗口宽度以响应紧凑视图断点
  const isCompact = isCompactViewport(layout, windowWidth); // 接入真实宿主 layout 与窗口宽度双重断点
  const derived = useMemo(() => derivePccTheme(theme), [theme]); // 派生亮/暗柔和主题色板（零静态 hex）
  const toast = useToast(); // 宿主吐司提示工具

  const fetchMcpList = useRpc(mcpListRpc); // 查询上游与端点列表 RPC
  const upsertServer = useRpc(mcpUpsertServerRpc); // 新增或更新上游 RPC
  const setServerEnabled = useRpc(mcpSetServerEnabledRpc); // 仅切换单上游全局启停态 RPC（保留原字段与 Vault 引用，修复 S01）
  const deleteServer = useRpc(mcpDeleteServerRpc); // 删除上游 RPC
  const restartServer = useRpc(mcpRestartServerRpc); // 重启故障上游 RPC
  const setEndpointMode = useRpc(mcpSetEndpointModeRpc); // 切换端点模式 RPC
  const setToolPolicy = useRpc(mcpSetToolPolicyRpc); // 更新端点工具策略 RPC
  const previewMagpie = useRpc(mcpImportMagpiePreviewRpc); // 只读预览 Magpie 导入 RPC
  const applyMagpie = useRpc(mcpImportMagpieApplyRpc); // 应用 Magpie 导入 RPC

  const unmountedRef = useRef(false); // 组件卸载守卫（阻止卸载后异步回包写 React 状态）
  const fetchMcpListRef = useRef(fetchMcpList);
  fetchMcpListRef.current = fetchMcpList;
  const setToolPolicyRef = useRef(setToolPolicy);
  setToolPolicyRef.current = setToolPolicy;
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const controllerRef = useRef<McpTabStateController | null>(null); // 持有当前活跃 effect 创建的控制器引用
  const [tabState, setTabState] = useState<McpTabState>(() => createInitialMcpTabState());
  const { servers, endpoints, selectedAgentId, loading, savingPolicy, disabledInputs } = tabState;

  const [restartingId, setRestartingId] = useState<string | null>(null); // 正在重启的上游 ID
  const [expandedPolicies, setExpandedPolicies] = useState<ReadonlySet<string>>(() => createInitialExpandedMcpPolicies()); // 端点策略默认全部折叠
  const [toolSearchByPolicy, setToolSearchByPolicy] = useState<Record<string, string>>({}); // 每行策略的工具矩阵关键词过滤词
  const [manualToolInputs, setManualToolInputs] = useState<Record<string, string>>({}); // 有工具缓存时保留手动补充原始输入串
  const [pendingDeleteServer, setPendingDeleteServer] = useState<McpServerItemView | null>(null); // 待确认删除上游
  const [deletingServer, setDeletingServer] = useState(false); // 删除确认提交中
  const [deleteError, setDeleteError] = useState<string | null>(null); // 删除确认弹窗内联错误

  // 上游列表搜索与筛选态
  const [serverQuery, setServerQuery] = useState(""); // 上游搜索词
  const [serverFilter, setServerFilter] = useState<McpServerFilterKey>("all"); // 上游状态/依赖筛选胶囊

  // 新增上游弹窗状态（从顶部概览卡迁出释放首屏空间）
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [savingServer, setSavingServer] = useState(false);
  const [addModalError, setAddModalError] = useState<string | null>(null);

  // P4-B 内嵌 MCP 工具试调弹窗状态
  const [testingServer, setTestingServer] = useState<McpServerItemView | null>(null);

  // 凭据补配行内草稿
  const [credentialDraft, setCredentialDraft] = useState<{ serverId: string; values: Record<string, string> } | null>(null);
  const [savingCredentials, setSavingCredentials] = useState(false);
  const savingCredentialsRef = useRef(false);

  // Magpie 只读导入弹窗状态
  const [magpieModalOpen, setMagpieModalOpen] = useState(false);
  const [magpieLoading, setMagpieLoading] = useState(false);
  const [magpiePreview, setMagpiePreview] = useState<MagpiePreviewStateView | null>(null);
  const [magpieStrategy, setMagpieStrategy] = useState<"skip" | "overwrite">("skip");
  const [magpieError, setMagpieError] = useState<string | null>(null);
  const magpieOpRef = useRef(0); // Magpie 预览弹窗操作序号守卫

  const loadList = useCallback(async () => { // 只读刷新上游状态与各端点预算
    await controllerRef.current?.refresh();
  }, []);

  useEffect(() => { // 向壳层统一刷新按钮注册 MCP 只读加载器
    return registerRefresh?.(loadList);
  }, [loadList, registerRefresh]);

  useEffect(() => { // 每次 effect setup 新建并发布独立控制器，兼容 StrictMode 重连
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

  useSubscription(eventsStreamSubscription, {}, (event) => { // 监听后端变更事件即时刷新
    if (event.kind === "mcp_changed" || event.kind === "runtime_changed") {
      void loadList();
    }
  });

  const activeEndpoint = useMemo(() => { // 查找当前选中的端点配置与预算视图
    return endpoints.find((ep) => ep.agentId === selectedAgentId) ?? endpoints[0] ?? null;
  }, [endpoints, selectedAgentId]);

  const filterCounts = useMemo(() => computeMcpServerFilterCounts(servers), [servers]); // 统计各筛选胶囊计数
  const visibleServers = useMemo( // 按搜索词与状态筛选并稳定置顶异常/待补凭据/依赖 3425 上游
    () => filterAndSortMcpServers(servers, { query: serverQuery, filter: serverFilter }),
    [serverFilter, serverQuery, servers],
  );

  const handleRestartServer = useCallback( // 执行单上游行内重启并刷新运行态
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

  const handleConfirmDeleteServer = useCallback(async () => { // 仅在 ConfirmModal 确认后执行删除（取消零副作用）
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

  const handleToggleGlobalEnabled = useCallback( // 切换单上游全局启停开关（调用专用 set_server_enabled 保护私有字段与 Vault 引用）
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

  const handleSubmitNewServer = useCallback( // 承接 McpServerModal 表单提交并保存上游
    async (payload: McpServerModalSubmitPayload): Promise<boolean> => {
      setSavingServer(true);
      setAddModalError(null);
      try {
        const args =
          payload.transport === "stdio" && payload.argsText.trim()
            ? payload.argsText.trim().split(/\s+/)
            : undefined;
        const res = await upsertServer({
          serverId: payload.serverId,
          name: payload.name,
          transport: payload.transport,
          enabled: true,
          ...(payload.transport === "stdio"
            ? { command: payload.endpointVal, ...(args ? { args } : {}) }
            : { url: payload.endpointVal }),
        });
        if (unmountedRef.current) return false;
        if (res.ok) {
          toast.show(`已保存上游 ${res.serverId}（rev ${res.configRevision}）`, { variant: "success" });
          setAddModalOpen(false);
          await loadList();
          return true;
        }
        const msg = `[${res.code}] ${res.message}`;
        setAddModalError(msg);
        toast.error(msg);
        return false;
      } catch (err) {
        if (!unmountedRef.current) {
          const msg = err instanceof Error ? err.message : "保存上游失败";
          setAddModalError(msg);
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

  const handleSwitchMode = useCallback( // 切换当前端点的 transparent / meta-tool 暴露模式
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

  const handleSaveToolPolicy = useCallback( // 通过纯控制器串行队列保存单端点策略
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

  const handleOpenMagpieModal = useCallback(async () => { // 打开 Magpie 只读预览弹窗并触发零写入扫描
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

  const handleConfirmMagpieImport = useCallback(async () => { // 确认执行 Magpie 导入并刷新视图
    const opId = (magpieOpRef.current += 1);
    setMagpieLoading(true);
    setMagpieError(null);
    try {
      const res = await applyMagpie({ conflictStrategy: magpieStrategy });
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
  }, [applyMagpie, loadList, magpieStrategy, onRefreshRuntime, toast]);

  const saveCredentials = async (server: McpServerItemView) => { // 仅提交明确填写的缺失凭据字段入 Vault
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
  };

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
              onPress={() => {
                setAddModalError(null);
                setAddModalOpen(true);
              }}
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

        {/* 端点切换与暴露模式控制条 */}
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

      {/* 2. 托管上游 MCP 服务列表：搜索框 + 紧凑筛选胶囊 + 异常置顶单层卡 */}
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
              // 非选中且计数为 0 的细分异常胶囊在窄屏或无数据时淡化展示，保留「全部」「健康」「异常」常显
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
            onAction={() => {
              setAddModalError(null);
              setAddModalOpen(true);
            }}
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
            {visibleServers.map((server) => {
              const statusMeta = getMcpServerStatusBadge(server.status);
              const isFaulty = isMcpServerIssue(server);
              const isWarnPinned = !isFaulty && (Boolean(server.needsCredentials) || server.dependsOnMagpie);
              const leftBarColor = isFaulty
                ? theme.colors.statusDanger
                : isWarnPinned
                  ? theme.colors.statusWarning
                  : null;
              const isRestarting = restartingId === server.serverId;
              const toggleDisabled = !server.enabled && Boolean(server.needsCredentials);
              const testEligibility = canTestMcpServer(server);

              return (
                <View
                  key={server.serverId}
                  testID={`pcc-mcp-server-row-${server.serverId}`}
                  style={[
                    styles.serverCard,
                    {
                      borderColor: isFaulty ? derived.borderStrong : derived.borderSubtle,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                >
                  {leftBarColor && (
                    <View style={[styles.cardAccentBar, { backgroundColor: leftBarColor }]} />
                  )}

                  <View style={[styles.serverCardBody, leftBarColor ? styles.serverCardBodyWithBar : null]}>
                    <View style={styles.serverTopRow}>
                      <View style={styles.serverMainCol}>
                        <View style={styles.serverHeadRow}>
                          <Text
                            numberOfLines={1}
                            style={[styles.serverName, { color: theme.colors.foreground }]}
                          >
                            {server.name}
                          </Text>
                          {server.name !== server.serverId && (
                            <Text
                              numberOfLines={1}
                              style={[styles.monoCaption, { color: theme.colors.foregroundMuted }]}
                            >
                              ({server.serverId})
                            </Text>
                          )}
                          <StatusPill
                            theme={theme}
                            label={statusMeta.label}
                            tone={statusMeta.tone}
                            testID={`pcc-mcp-status-${server.serverId}`}
                          />
                          <View
                            style={[styles.microTag, { backgroundColor: theme.colors.surface2 }]}
                          >
                            <Text style={[styles.microTagText, { color: theme.colors.foregroundMuted }]}>
                              {server.transport}
                            </Text>
                          </View>
                          {server.dependsOnMagpie && (
                            <StatusPill
                              theme={theme}
                              label="依赖 Magpie 3425"
                              tone="warning"
                              showDot={false}
                              testID={`pcc-mcp-magpie-dep-${server.serverId}`}
                            />
                          )}
                          {server.needsCredentials && (
                            <Pressable
                              testID={`pcc-mcp-credentials-btn-${server.serverId}`}
                              accessibilityRole="button"
                              accessibilityState={{
                                expanded: credentialDraft?.serverId === server.serverId,
                              }}
                              disabled={savingCredentials}
                              onPress={() =>
                                setCredentialDraft((draft) =>
                                  draft?.serverId === server.serverId
                                    ? null
                                    : { serverId: server.serverId, values: {} },
                                )
                              }
                              style={({ pressed }) => [
                                styles.credPill,
                                {
                                  backgroundColor: derived.tintWarning,
                                  opacity: pressed ? 0.8 : 1,
                                },
                              ]}
                            >
                              <Icon name="KeyRound" size={11} color={theme.colors.statusWarning} />
                              <Text
                                style={[
                                  styles.captionStrong,
                                  { color: theme.colors.statusWarning },
                                ]}
                              >
                                待补凭据
                              </Text>
                            </Pressable>
                          )}
                        </View>

                        <View style={styles.serverMetaRow}>
                          <Text
                            numberOfLines={1}
                            style={[styles.monoCaption, { color: theme.colors.foregroundMuted, flexShrink: 1 }]}
                          >
                            {server.url ?? server.command ?? "-"}
                          </Text>
                          <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                            · 工具 {server.toolCount} · rev {server.configRevision}
                          </Text>
                        </View>
                      </View>

                      {/* 右侧精简操作组：工具试调入口 + 紧凑启停开关胶囊（兼容 E2E 文案断言）+ Quiet Ghost 图标按钮 */}
                      <View style={styles.serverActions}>
                        <Pressable
                          testID={`pcc-mcp-test-btn-${server.serverId}`}
                          accessibilityRole="button"
                          accessibilityLabel={
                            testEligibility.allowed
                              ? `试调 ${server.name} 工具`
                              : `${server.name} 不可试调：${testEligibility.reason ?? "需先启用"}`
                          }
                          accessibilityHint={testEligibility.reason}
                          accessibilityState={{ disabled: !testEligibility.allowed }}
                          disabled={!testEligibility.allowed}
                          onPress={() => {
                            if (testEligibility.allowed) {
                              setTestingServer(server);
                            }
                          }}
                          style={({ pressed }) => [
                            styles.testToolBtn,
                            {
                              backgroundColor: testEligibility.allowed
                                ? derived.tintAccent
                                : theme.colors.surface2,
                              opacity: !testEligibility.allowed ? 0.45 : pressed ? 0.78 : 1,
                            },
                          ]}
                        >
                          <Icon
                            name="Wrench"
                            size={12}
                            color={
                              testEligibility.allowed
                                ? theme.colors.accent
                                : theme.colors.foregroundMuted
                            }
                          />
                          <Text
                            style={[
                              styles.compactToggleText,
                              {
                                color: testEligibility.allowed
                                  ? theme.colors.accent
                                  : theme.colors.foregroundMuted,
                              },
                            ]}
                          >
                            {server.enabled ? "试调" : "需先启用"}
                          </Text>
                        </Pressable>

                        <Pressable
                          testID={`pcc-mcp-toggle-btn-${server.serverId}`}
                          accessibilityRole="switch"
                          accessibilityLabel={`${server.enabled ? "停用" : "启用"} ${server.name}`}
                          accessibilityState={{ checked: server.enabled, disabled: toggleDisabled }}
                          disabled={toggleDisabled}
                          onPress={() => {
                            void handleToggleGlobalEnabled(server);
                          }}
                          style={({ pressed }) => [
                            styles.compactToggleBtn,
                            {
                              backgroundColor: theme.colors.surface2,
                              opacity: toggleDisabled ? 0.45 : pressed ? 0.78 : 1,
                            },
                          ]}
                        >
                          <View
                            style={[
                              styles.miniSwitchTrack,
                              {
                                backgroundColor: server.enabled
                                  ? theme.colors.accent
                                  : derived.borderStrong,
                                justifyContent: server.enabled ? "flex-end" : "flex-start",
                              },
                            ]}
                          >
                            <View
                              style={[
                                styles.miniSwitchThumb,
                                {
                                  backgroundColor: server.enabled
                                    ? theme.colors.accentForeground
                                    : theme.colors.surface1,
                                },
                              ]}
                            />
                          </View>
                          <Text
                            style={[
                              styles.compactToggleText,
                              {
                                color: server.enabled
                                  ? theme.colors.foregroundMuted
                                  : theme.colors.accent,
                              },
                            ]}
                          >
                            {server.enabled ? "停用" : "启用"}
                          </Text>
                        </Pressable>

                        <IconActionButton
                          theme={theme}
                          icon="RotateCw"
                          tone={isFaulty ? "danger" : "default"}
                          size={14}
                          title={isRestarting ? "重启中..." : "重启上游"}
                          accessibilityLabel={isRestarting ? "重启中..." : "重启"}
                          disabled={isRestarting}
                          testID={`pcc-mcp-restart-btn-${server.serverId}`}
                          onPress={() => {
                            void handleRestartServer(server.serverId);
                          }}
                        />

                        <IconActionButton
                          theme={theme}
                          icon="Trash2"
                          tone="danger"
                          size={14}
                          title="删除上游"
                          accessibilityLabel="删除"
                          testID={`pcc-mcp-delete-btn-${server.serverId}`}
                          onPress={() => {
                            setPendingDeleteServer(server);
                            setDeleteError(null);
                          }}
                        />
                      </View>
                    </View>

                    {credentialDraft?.serverId === server.serverId && server.needsCredentials && (
                      <View
                        style={[
                          styles.credFormRow,
                          { borderTopColor: derived.borderSubtle },
                        ]}
                      >
                        {(server.missingCredentials ?? []).map((field) => {
                          const id = `${field.scope}:${field.key}`;
                          return (
                            <TextInput
                              key={id}
                              accessibilityLabel={`MCP 凭据 ${field.key}`}
                              placeholder={field.key}
                              placeholderTextColor={theme.colors.foregroundMuted}
                              style={[
                                styles.inlineInput,
                                {
                                  color: theme.colors.foreground,
                                  borderColor: derived.borderStrong,
                                  backgroundColor: theme.colors.surface0,
                                },
                              ]}
                              secureTextEntry
                              autoComplete="off"
                              autoCapitalize="none"
                              autoCorrect={false}
                              editable={!savingCredentials}
                              value={credentialDraft.values[id] ?? ""}
                              onChangeText={(value) =>
                                setCredentialDraft((draft) =>
                                  draft?.serverId === server.serverId
                                    ? { ...draft, values: { ...draft.values, [id]: value } }
                                    : draft,
                                )
                              }
                            />
                          );
                        })}
                        <Pressable
                          accessibilityRole="button"
                          testID={`pcc-mcp-credentials-save-${server.serverId}`}
                          disabled={
                            savingCredentials ||
                            !Object.values(credentialDraft.values).some((value) => value.trim())
                          }
                          onPress={() => {
                            void saveCredentials(server);
                          }}
                          style={({ pressed }) => [
                            styles.primaryBtn,
                            {
                              backgroundColor: theme.colors.accent,
                              opacity:
                                savingCredentials ||
                                !Object.values(credentialDraft.values).some((v) => v.trim())
                                  ? 0.5
                                  : pressed
                                    ? 0.84
                                    : 1,
                            },
                          ]}
                        >
                          <Text style={[styles.btnText, { color: theme.colors.accentForeground }]}>
                            {savingCredentials ? "保存中…" : "保存凭据"}
                          </Text>
                        </Pressable>
                      </View>
                    )}

                    {server.lastError && (
                      <Text
                        testID={`pcc-mcp-error-${server.serverId}`}
                        style={[styles.captionText, { color: theme.colors.statusDanger }]}
                      >
                        最近故障：{server.lastError}
                      </Text>
                    )}
                  </View>
                </View>
              );
            })}
          </View>
        )}
      </View>

      {/* 3. 当前端点授权策略与工具级细粒度开关矩阵（默认折叠） */}
      {activeEndpoint && activeEndpoint.serverPolicies.length > 0 && (
        <View
          style={[
            styles.policySectionCard,
            { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <View style={styles.policySectionHead}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              端点 /{activeEndpoint.agentId} 工具授权策略
            </Text>
            <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
              点击单行展开工具矩阵，修改即时生效并推送 notifications/tools/list_changed
            </Text>
          </View>

          <View style={styles.policyList}>
            {activeEndpoint.serverPolicies.map((pol) => {
              const draftKey = makeMcpPolicyDraftKey(activeEndpoint.agentId, pol.serverId);
              const draftVal = disabledInputs[draftKey] ?? pol.disabledTools.join(", ");
              const serverForPolicy = servers.find((item) => item.serverId === pol.serverId);
              const toolSearch = toolSearchByPolicy[draftKey] ?? "";
              const matrix = buildMcpToolMatrixModel({
                toolNames: serverForPolicy?.toolNames,
                disabledRawText: draftVal,
                searchQuery: toolSearch,
              });
              const isExpanded = isMcpPolicyExpanded(
                expandedPolicies,
                activeEndpoint.agentId,
                pol.serverId,
              );
              const isDirty = tabState.dirtyDraftKeys.includes(draftKey);
              const manualVal =
                manualToolInputs[draftKey] ?? matrix.preservedUnknownTools.join(", ");

              return (
                <View
                  key={draftKey}
                  testID={`pcc-mcp-policy-row-${activeEndpoint.agentId}-${pol.serverId}`}
                  style={[
                    styles.policyRow,
                    { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <View style={styles.headerRow}>
                    <Pressable
                      testID={`pcc-mcp-policy-expand-${activeEndpoint.agentId}-${pol.serverId}`}
                      accessibilityRole="button"
                      accessibilityState={{ expanded: isExpanded }}
                      onPress={() => {
                        setExpandedPolicies((prev) =>
                          toggleMcpPolicyExpanded(prev, activeEndpoint.agentId, pol.serverId),
                        );
                      }}
                      style={styles.policyExpandTrigger}
                    >
                      <Icon
                        name={isExpanded ? "ChevronDown" : "ChevronRight"}
                        size={14}
                        color={theme.colors.foregroundMuted}
                      />
                      <Text style={[styles.policyName, { color: theme.colors.foreground }]}>
                        {serverForPolicy ? `${serverForPolicy.name} (${pol.serverId})` : pol.serverId}
                      </Text>
                      <StatusPill
                        theme={theme}
                        tone="muted"
                        showDot={false}
                        label={
                          matrix.hasCachedTools
                            ? `启用 ${matrix.enabledKnownTools.length}/${matrix.allKnownTools.length}`
                            : `已禁用 ${matrix.totalDisabledCount} 项`
                        }
                      />
                      {matrix.preservedUnknownTools.length > 0 && (
                        <StatusPill
                          theme={theme}
                          tone="warning"
                          showDot={false}
                          label={`含 ${matrix.preservedUnknownTools.length} 项历史/手动禁用`}
                        />
                      )}
                      {isDirty && (
                        <StatusPill theme={theme} tone="accent" showDot={false} label="待保存" />
                      )}
                    </Pressable>

                    <View style={styles.policyToggleWrap}>
                      <Text
                        style={[
                          styles.captionText,
                          {
                            color: pol.enabled
                              ? theme.colors.statusSuccess
                              : theme.colors.foregroundMuted,
                          },
                        ]}
                      >
                        {pol.enabled ? "已分配" : "未分配"}
                      </Text>
                      <ToggleSwitch
                        theme={theme}
                        checked={pol.enabled}
                        disabled={savingPolicy}
                        testID={`pcc-mcp-policy-toggle-${activeEndpoint.agentId}-${pol.serverId}`}
                        accessibilityLabel={`${pol.enabled ? "取消分配" : "分配"} ${pol.serverId}`}
                        onChange={(nextEnabled) => {
                          void handleSaveToolPolicy(
                            activeEndpoint.agentId,
                            pol.serverId,
                            nextEnabled,
                            draftVal,
                          );
                        }}
                      />
                    </View>
                  </View>

                  {isExpanded && (
                    <View
                      testID={`pcc-mcp-policy-body-${activeEndpoint.agentId}-${pol.serverId}`}
                      style={[styles.policyBody, { borderTopColor: derived.borderSubtle }]}
                    >
                      {matrix.hasCachedTools ? (
                        <>
                          <TextInput
                            testID={`pcc-mcp-tool-search-${activeEndpoint.agentId}-${pol.serverId}`}
                            value={toolSearch}
                            onChangeText={(text) =>
                              setToolSearchByPolicy((prev) => ({ ...prev, [draftKey]: text }))
                            }
                            placeholder={`搜索 ${matrix.allKnownTools.length} 个缓存工具名...`}
                            placeholderTextColor={theme.colors.foregroundMuted}
                            style={[
                              styles.inlineInput,
                              {
                                minWidth: isCompact ? "100%" : 180,
                                borderColor: derived.borderStrong,
                                color: theme.colors.foreground,
                                backgroundColor: theme.colors.surface1,
                              },
                            ]}
                          />

                          <View
                            testID={`pcc-mcp-tool-matrix-${activeEndpoint.agentId}-${pol.serverId}`}
                            style={styles.toolChipGrid}
                          >
                            {matrix.filteredKnownTools.map((toolName) => {
                              const toolEnabled = !matrix.disabledSet.has(toolName);
                              return (
                                <Pressable
                                  key={toolName}
                                  testID={`pcc-mcp-tool-chip-${activeEndpoint.agentId}-${pol.serverId}-${toolName}`}
                                  accessibilityRole="checkbox"
                                  accessibilityState={{ checked: toolEnabled }}
                                  onPress={() => {
                                    const nextDraft = toggleMcpToolEnabledInDraft({
                                      knownToolNames: matrix.allKnownTools,
                                      currentDisabledRawText: draftVal,
                                      toolName,
                                      enabled: !toolEnabled,
                                    });
                                    if (
                                      !toolEnabled &&
                                      Object.prototype.hasOwnProperty.call(
                                        manualToolInputs,
                                        draftKey,
                                      )
                                    ) {
                                      setManualToolInputs((prev) => ({
                                        ...prev,
                                        [draftKey]: stripToolFromManualText(
                                          prev[draftKey] ?? "",
                                          toolName,
                                        ),
                                      }));
                                    }
                                    controllerRef.current?.editDisabledToolsDraft(
                                      activeEndpoint.agentId,
                                      pol.serverId,
                                      nextDraft,
                                    );
                                  }}
                                  style={({ pressed }) => [
                                    styles.toolChip,
                                    {
                                      borderColor: toolEnabled
                                        ? theme.colors.statusSuccess
                                        : theme.colors.statusDanger,
                                      backgroundColor: toolEnabled
                                        ? theme.colors.surface1
                                        : derived.tintDanger,
                                      opacity: pressed ? 0.8 : 1,
                                    },
                                  ]}
                                >
                                  <Icon
                                    name={toolEnabled ? "CheckSquare" : "Square"}
                                    size={13}
                                    color={
                                      toolEnabled
                                        ? theme.colors.statusSuccess
                                        : theme.colors.statusDanger
                                    }
                                  />
                                  <Text
                                    style={[
                                      styles.toolChipText,
                                      {
                                        color: toolEnabled
                                          ? theme.colors.foreground
                                          : theme.colors.statusDanger,
                                      },
                                    ]}
                                  >
                                    {toolName}
                                  </Text>
                                </Pressable>
                              );
                            })}
                            {matrix.filteredKnownTools.length === 0 && (
                              <Text
                                style={[
                                  styles.captionText,
                                  { color: theme.colors.foregroundMuted },
                                ]}
                              >
                                未匹配到包含「{toolSearch}」的缓存工具
                              </Text>
                            )}
                          </View>

                          {matrix.preservedUnknownTools.length > 0 && (
                            <Text
                              testID={`pcc-mcp-preserved-unknown-${activeEndpoint.agentId}-${pol.serverId}`}
                              style={[styles.captionText, { color: theme.colors.statusWarning }]}
                            >
                              已保留历史/未知禁用工具（不在当前工具缓存内）：
                              {matrix.preservedUnknownTools.join(", ")}
                            </Text>
                          )}

                          <Text
                            style={[styles.captionText, { color: theme.colors.foregroundMuted }]}
                          >
                            手动补充禁用工具（逗号分隔，自动与上方勾选合并去重）：
                          </Text>
                          <View style={styles.rowWrap}>
                            <TextInput
                              testID={`pcc-mcp-disabled-tools-input-${activeEndpoint.agentId}-${pol.serverId}`}
                              value={manualVal}
                              onChangeText={(text) => {
                                setManualToolInputs((prev) => ({ ...prev, [draftKey]: text }));
                                const merged = mergeMcpDisabledTools({
                                  knownDisabledTools: matrix.disabledKnownTools,
                                  manualRawText: text,
                                });
                                controllerRef.current?.editDisabledToolsDraft(
                                  activeEndpoint.agentId,
                                  pol.serverId,
                                  merged.join(", "),
                                );
                              }}
                              placeholder="手动补充禁用工具（逗号分隔，如 legacy_tool, custom_op）"
                              placeholderTextColor={theme.colors.foregroundMuted}
                              style={[
                                styles.inlineInput,
                                {
                                  minWidth: isCompact ? "100%" : 180,
                                  borderColor: derived.borderStrong,
                                  color: theme.colors.foreground,
                                  backgroundColor: theme.colors.surface1,
                                },
                              ]}
                            />
                            <Pressable
                              testID={`pcc-mcp-policy-save-${activeEndpoint.agentId}-${pol.serverId}`}
                              accessibilityRole="button"
                              disabled={savingPolicy}
                              onPress={() => {
                                void handleSaveToolPolicy(
                                  activeEndpoint.agentId,
                                  pol.serverId,
                                  pol.enabled,
                                  draftVal,
                                );
                              }}
                              style={({ pressed }) => [
                                styles.softBtn,
                                {
                                  borderColor: derived.borderSubtle,
                                  backgroundColor: theme.colors.surface2,
                                  opacity: savingPolicy ? 0.5 : pressed ? 0.8 : 1,
                                },
                              ]}
                            >
                              <Text style={[styles.btnText, { color: theme.colors.foreground }]}>
                                {savingPolicy ? "保存中..." : "应用工具策略"}
                              </Text>
                            </Pressable>
                          </View>
                        </>
                      ) : (
                        <>
                          <Text
                            testID={`pcc-mcp-tool-degraded-${activeEndpoint.agentId}-${pol.serverId}`}
                            style={[styles.captionText, { color: theme.colors.foregroundMuted }]}
                          >
                            当前上游暂未命中工具名缓存，已自动降级为手动输入模式。
                          </Text>
                          <View style={styles.rowWrap}>
                            <TextInput
                              testID={`pcc-mcp-disabled-tools-input-${activeEndpoint.agentId}-${pol.serverId}`}
                              value={draftVal}
                              onChangeText={(text) =>
                                controllerRef.current?.editDisabledToolsDraft(
                                  activeEndpoint.agentId,
                                  pol.serverId,
                                  text,
                                )
                              }
                              placeholder="禁用工具名（逗号分隔，如 echo, danger_op）"
                              placeholderTextColor={theme.colors.foregroundMuted}
                              style={[
                                styles.inlineInput,
                                {
                                  minWidth: isCompact ? "100%" : 180,
                                  borderColor: derived.borderStrong,
                                  color: theme.colors.foreground,
                                  backgroundColor: theme.colors.surface1,
                                },
                              ]}
                            />
                            <Pressable
                              testID={`pcc-mcp-policy-save-${activeEndpoint.agentId}-${pol.serverId}`}
                              accessibilityRole="button"
                              disabled={savingPolicy}
                              onPress={() => {
                                void handleSaveToolPolicy(
                                  activeEndpoint.agentId,
                                  pol.serverId,
                                  pol.enabled,
                                  draftVal,
                                );
                              }}
                              style={({ pressed }) => [
                                styles.softBtn,
                                {
                                  borderColor: derived.borderSubtle,
                                  backgroundColor: theme.colors.surface2,
                                  opacity: savingPolicy ? 0.5 : pressed ? 0.8 : 1,
                                },
                              ]}
                            >
                              <Text style={[styles.btnText, { color: theme.colors.foreground }]}>
                                {savingPolicy ? "保存中..." : "应用工具策略"}
                              </Text>
                            </Pressable>
                          </View>
                        </>
                      )}
                    </View>
                  )}
                </View>
              );
            })}
          </View>
        </View>
      )}

      {/* 4. 新增上游弹窗 */}
      <McpServerModal
        open={addModalOpen}
        theme={theme}
        saving={savingServer}
        errorMessage={addModalError}
        onSubmit={handleSubmitNewServer}
        onClose={() => {
          setAddModalOpen(false);
          setAddModalError(null);
        }}
      />

      {/* 5. Magpie 只读预览与确认导入弹窗 */}
      <MagpieImportModal
        open={magpieModalOpen}
        theme={theme}
        loading={magpieLoading}
        preview={magpiePreview}
        conflictStrategy={magpieStrategy}
        errorMessage={magpieError}
        onChangeStrategy={setMagpieStrategy}
        onConfirm={() => {
          void handleConfirmMagpieImport();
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
  monoCaption: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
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
  serverCard: {
    position: "relative",
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    overflow: "hidden",
  },
  cardAccentBar: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 3,
  },
  serverCardBody: {
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 10,
    gap: 6,
  },
  serverCardBodyWithBar: {
    paddingLeft: 14,
  },
  serverTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 10,
  },
  serverMainCol: {
    flex: 1,
    minWidth: 200,
    gap: 4,
  },
  serverHeadRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  serverName: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.bold,
    flexShrink: 1,
  },
  microTag: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  microTagText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    fontFamily: "monospace",
  },
  credPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: PCC_RADIUS.badge,
  },
  serverMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  serverActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  testToolBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 28,
    paddingHorizontal: 9,
    borderRadius: PCC_RADIUS.badge,
  },
  compactToggleBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 28,
    paddingHorizontal: 8,
    borderRadius: PCC_RADIUS.badge,
  },
  miniSwitchTrack: {
    width: 24,
    height: 14,
    borderRadius: PCC_RADIUS.badge,
    padding: 2,
    flexDirection: "row",
    alignItems: "center",
  },
  miniSwitchThumb: {
    width: 10,
    height: 10,
    borderRadius: PCC_RADIUS.badge,
  },
  compactToggleText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  credFormRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.sm,
    borderTopWidth: 1,
  },
  inlineInput: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    fontSize: PCC_FONT_SIZE.body,
    minWidth: 160,
    flexGrow: 1,
  },
  policySectionCard: {
    padding: 14,
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    gap: 10,
  },
  policySectionHead: {
    gap: 2,
  },
  policyList: {
    gap: PCC_SPACING.sm,
  },
  policyRow: {
    padding: PCC_SPACING.md,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    gap: PCC_SPACING.sm,
  },
  policyExpandTrigger: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    flex: 1,
  },
  policyName: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  policyToggleWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  policyBody: {
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.sm,
    borderTopWidth: 1,
  },
  toolChipGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  toolChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 5,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  toolChipText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});
