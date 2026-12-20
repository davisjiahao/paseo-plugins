import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"; // 引入 React 状态、Reducer、引用、记忆化与副作用钩子
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native"; // 引入纯 React Native 基础组件与视口尺寸钩子（无 DOM lib）
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 钩子
import { Icon, Modal, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui"; // 引入宿主统一 Modal、ScrollView、复制、图标与吐司组件
import {
  hooksListRpc,
  hooksPreviewCliGroupRpc,
  hooksTogglePaseoRuleRpc,
  hooksUpdateCliGroupRpc,
} from "../../../shared/rpc"; // 引入 Hooks 列表、保存前 Diff 预览、受控写入与规则启停 RPC 契约
import type { ClientTabProps } from "../../../shared/types"; // 引入 Tab 统一属性契约（含真实 layout）
import { ConfirmModal } from "../../shell/ConfirmModal"; // 引入可复用破坏性操作二次确认弹窗
import { DiffPreviewContent } from "../../shell/DiffPreviewContent"; // 引入可复用脱敏结构化 Diff 预览组件
import {
  EmptyState,
  IconActionButton,
  LoadingSkeleton,
  SegmentedControl,
  StatusPill,
  ToggleSwitch,
} from "../../shell/primitives"; // 引入 T01 公共无重描边 UI 原语
import { derivePccTheme } from "../../shell/theme-derive"; // 引入亮/暗派生色引擎
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  isCompactViewport,
} from "../../shell/tokens"; // 引入全站共享设计 Token 与响应式紧凑断点判断
import { CliHookGroupCard } from "./CliHookGroupCard"; // 引入抽离后的 CLI Hook 单组子卡组件
import {
  HOOK_LOG_LEVEL_OPTIONS,
  buildHookUpdateSubmitPayload,
  canConfirmHookPreviewSave,
  classifyHookLogLevel,
  computeHookLogLevelCounts,
  createEmptyStructuredHookEntryDraft,
  createInitialHookPreviewModalState,
  filterHookLogs,
  formDraftsToHookEntries,
  formatHookEntriesJson,
  formatHookLogCopyText,
  getPaseoLogStatusMeta,
  getPaseoRuleToggleMeta,
  groupCliHookGroupsByTarget,
  hookEntriesToFormDrafts,
  hookPreviewModalReducer,
  parseHookEntriesJson,
  switchHookEditorMode,
  type CliHookGroupItem,
  type CliHookTargetId,
  type HookEditorMode,
  type HookLogLevelFilter,
  type HookPreviewActionKind,
  type PaseoLogItem,
  type PaseoRuleItem,
  type StructuredHookEntryDraft,
} from "./hooks-tab-helpers"; // 引入 HooksTab 纯 TS 状态机、按 CLI 归组、日志分级筛选与表单转换助手
import { HookGroupBuilderModal } from "./HookGroupBuilderModal"; // 引入 B2b 可视化新建 Hook 规则组弹窗
import { RetirementPanel } from "./RetirementPanel"; // 引入 Magpie 安全退场清单面板

// 改动原因：T03b 全面升级 HooksTab：接入真实 layout 与 derivePccTheme、补齐首屏 LoadingSkeleton 与错误重试横幅、CLI Hooks 按目标 CLI 归组可折叠并抽离 CliHookGroupCard 降权硬锁组、Paseo 规则接入 ToggleSwitch、执行日志默认折叠并支持级别筛选与一键复制、预览弹窗改为 Modal.Content scrollable={false} 单滚布局；影响范围：client/tabs/hooks/HooksTab.tsx

export function HooksTab({
  theme,
  layout,
  runtimeStatus,
  onRefreshRuntime,
  registerRefresh,
}: ClientTabProps) { // Hooks & Magpie Retirement Tab 主组件
  const toast = useToast();
  const { width: windowWidth } = useWindowDimensions();
  const isCompact = isCompactViewport(layout, windowWidth); // 接入真实宿主 layout 与窗口宽度双重断点
  const derived = useMemo(() => derivePccTheme(theme), [theme]);

  const fetchHooksList = useRpc(hooksListRpc);
  const fetchHookPreview = useRpc(hooksPreviewCliGroupRpc);
  const updateCliGroup = useRpc(hooksUpdateCliGroupRpc);
  const togglePaseoRule = useRpc(hooksTogglePaseoRuleRpc);

  const [cliGroups, setCliGroups] = useState<CliHookGroupItem[]>([]);
  const [paseoRules, setPaseoRules] = useState<PaseoRuleItem[]>([]);
  const [recentLogs, setRecentLogs] = useState<PaseoLogItem[]>([]);
  const [loading, setLoading] = useState(true); // 首屏加载态（驱动骨架屏）
  const [initialLoaded, setInitialLoaded] = useState(false); // 标记首屏是否完成过一次加载
  const [loadError, setLoadError] = useState<string | null>(null); // 加载失败横幅错误文案

  // 按目标 CLI 归组折叠态（默认全展，保障首次进入即可直接可见用户组编辑按钮与 herdr 硬锁徽标）
  const [collapsedTargets, setCollapsedTargets] = useState<ReadonlySet<CliHookTargetId>>(
    () => new Set<CliHookTargetId>(),
  );
  // Paseo 执行日志默认折叠，展开后支持按级别筛选与单条复制
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [logLevelFilter, setLogLevelFilter] = useState<HookLogLevelFilter>("all");

  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [editorMode, setEditorMode] = useState<HookEditorMode>("structured");
  const [structuredDrafts, setStructuredDrafts] = useState<StructuredHookEntryDraft[]>([]);
  const [draftJson, setDraftJson] = useState("");
  const [editError, setEditError] = useState<string | null>(null);

  const [confirmClearGroup, setConfirmClearGroup] = useState<CliHookGroupItem | null>(null);
  const [previewState, dispatchPreview] = useReducer(
    hookPreviewModalReducer,
    undefined,
    createInitialHookPreviewModalState,
  );
  const previewOpIdRef = useRef(0);
  const previewOpenRef = useRef(false);
  const previewGroupRef = useRef<CliHookGroupItem | null>(null);

  const [retirementRefreshToken, setRetirementRefreshToken] = useState(0); // 联动 Magpie 退场面板刷新序号
  const [builderOpen, setBuilderOpen] = useState(false); // B2b 新建 Hook 规则组构建器弹窗开关

  const loadHooks = useCallback(async () => { // 只读刷新双层 Hooks 与退场清单（挂接顶栏统一刷新入口）
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetchHooksList({});
      setCliGroups(res.cliGroups);
      setPaseoRules(res.paseoRules);
      setRecentLogs(res.recentLogs);
      setRetirementRefreshToken((n) => n + 1);
      setEditingGroupId((prevId) => {
        if (!prevId) return null;
        const matched = res.cliGroups.find((g) => g.groupId === prevId);
        // 若当前编辑组消失或变为只读锁定，立即退出编辑态防止越权修改
        return matched && !matched.locked ? prevId : null;
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "加载 Hooks 列表失败";
      setLoadError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
      setInitialLoaded(true);
    }
  }, [fetchHooksList, toast]);

  useEffect(() => { // 首次进入 Hooks Tab 时只读拉取双层 Hooks 状态
    void loadHooks();
  }, [loadHooks]);

  useEffect(() => { // 向壳层顶栏单一刷新按钮注册 Hooks 只读加载器
    return registerRefresh?.(loadHooks);
  }, [loadHooks, registerRefresh]);

  const toggleTargetCollapsed = useCallback((targetId: CliHookTargetId) => { // 切换单个 CLI 归组折叠态
    setCollapsedTargets((prev) => {
      const next = new Set(prev);
      if (next.has(targetId)) {
        next.delete(targetId);
      } else {
        next.add(targetId);
      }
      return next;
    });
  }, []);

  const handleStartEdit = useCallback((group: CliHookGroupItem) => { // 打开非锁定用户组的结构化编辑器（锁定组绝不响应）
    if (group.locked) return;
    setEditingGroupId(group.groupId);
    setEditorMode("structured");
    setStructuredDrafts(hookEntriesToFormDrafts(group.entries));
    setDraftJson(formatHookEntriesJson(group.entries));
    setEditError(null);
  }, []);

  const handleSwitchEditorMode = useCallback( // 安全切换「结构化表单 <-> 高级 JSON」（非法 JSON 时拦截并保留现场）
    (targetMode: HookEditorMode) => {
      if (targetMode === editorMode) return;
      const result = switchHookEditorMode({
        targetMode,
        drafts: structuredDrafts,
        draftJson,
      });
      if (!result.ok) {
        setEditError(result.error);
        return;
      }
      setEditError(null);
      setEditorMode(result.mode);
      if (result.mode === "json") {
        setDraftJson(result.draftJson);
      } else {
        setStructuredDrafts(result.drafts);
      }
    },
    [draftJson, editorMode, structuredDrafts],
  );

  const handleUpdateDraftField = useCallback(
    (
      entryId: string,
      patch: Partial<Pick<StructuredHookEntryDraft, "event" | "matcher" | "command">>,
    ) => {
      setStructuredDrafts((prev) =>
        prev.map((item) => (item.id === entryId ? { ...item, ...patch } : item)),
      );
      setEditError(null);
    },
    [],
  );

  const handleAddDraftEntry = useCallback((targetId?: CliHookGroupItem["targetId"]) => {
    setStructuredDrafts((prev) => [...prev, createEmptyStructuredHookEntryDraft(prev.length, targetId)]);
    setEditError(null);
  }, []);

  const handleRemoveDraftEntry = useCallback((entryId: string) => {
    setStructuredDrafts((prev) => prev.filter((item) => item.id !== entryId));
    setEditError(null);
  }, []);

  const handleChangeDraftJson = useCallback((text: string) => {
    setDraftJson(text);
    setEditError(null);
  }, []);

  const handleCancelEdit = useCallback(() => {
    setEditingGroupId(null);
    setEditError(null);
  }, []);

  const executePreviewRequest = useCallback( // 发起保存前 Diff 预览请求并执行单调 opId 回包守卫
    async (params: {
      readonly opId: number;
      readonly groupId: string;
      readonly targetId: CliHookGroupItem["targetId"];
      readonly action: HookPreviewActionKind;
      readonly entries: Array<Record<string, unknown>>;
    }) => {
      try {
        const res = await fetchHookPreview({
          groupId: params.groupId,
          targetId: params.targetId,
          action: params.action,
          entries: params.entries,
        });
        if (previewOpIdRef.current !== params.opId || !previewOpenRef.current) {
          return;
        }
        if (!res.ok) {
          dispatchPreview({
            type: "PREVIEW_FAILED",
            opId: params.opId,
            message: `[${res.code}] ${res.message}`,
          });
          return;
        }
        dispatchPreview({
          type: "PREVIEW_SUCCEEDED",
          opId: params.opId,
          preview: {
            groupId: params.groupId,
            targetId: params.targetId,
            action: params.action,
            entries: params.entries,
            file: res.file,
            expectedFileSha256: res.expectedFileSha256,
            previewDigest: res.previewDigest,
          },
        });
      } catch (err) {
        if (previewOpIdRef.current !== params.opId || !previewOpenRef.current) {
          return;
        }
        dispatchPreview({
          type: "PREVIEW_FAILED",
          opId: params.opId,
          message: err instanceof Error ? err.message : "计算保存前 Diff 预览失败",
        });
      }
    },
    [fetchHookPreview],
  );

  const openHookPreview = useCallback(
    async (params: {
      readonly group: CliHookGroupItem;
      readonly action: HookPreviewActionKind;
      readonly entries: Array<Record<string, unknown>>;
    }) => {
      if (params.group.locked) return;
      const nextOpId = previewOpIdRef.current + 1;
      previewOpIdRef.current = nextOpId;
      previewOpenRef.current = true;
      previewGroupRef.current = params.group;

      dispatchPreview({
        type: "OPEN_AND_BEGIN_PREVIEW",
        groupId: params.group.groupId,
        targetId: params.group.targetId,
        action: params.action,
        entries: params.entries,
      });

      await executePreviewRequest({
        opId: nextOpId,
        groupId: params.group.groupId,
        targetId: params.group.targetId,
        action: params.action,
        entries: params.entries,
      });
    },
    [executePreviewRequest],
  );

  const handleRepreview = useCallback(async () => {
    if (!previewOpenRef.current || !previewState.groupId || !previewState.targetId) return;
    const nextOpId = previewOpIdRef.current + 1;
    previewOpIdRef.current = nextOpId;

    dispatchPreview({ type: "BEGIN_REPREVIEW" });

    await executePreviewRequest({
      opId: nextOpId,
      groupId: previewState.groupId,
      targetId: previewState.targetId,
      action: previewState.action,
      entries: previewState.entries,
    });
  }, [
    executePreviewRequest,
    previewState.action,
    previewState.entries,
    previewState.groupId,
    previewState.targetId,
  ]);

  const handleClosePreviewModal = useCallback(() => {
    previewOpIdRef.current += 1;
    previewOpenRef.current = false;
    previewGroupRef.current = null;
    dispatchPreview({ type: "CLOSE" });
  }, []);

  const handleRequestPreviewSave = useCallback(
    (group: CliHookGroupItem) => {
      if (group.locked) return;
      let entriesToSave: Array<Record<string, unknown>>;
      if (editorMode === "structured") {
        entriesToSave = formDraftsToHookEntries(structuredDrafts);
      } else {
        const parsed = parseHookEntriesJson(draftJson);
        if (!parsed.ok) {
          setEditError(parsed.error);
          return;
        }
        entriesToSave = parsed.entries;
      }
      setEditError(null);
      void openHookPreview({
        group,
        action: "update",
        entries: entriesToSave,
      });
    },
    [draftJson, editorMode, openHookPreview, structuredDrafts],
  );

  const handleConfirmPreviewSave = useCallback(async () => {
    const payload = buildHookUpdateSubmitPayload(previewState);
    if (!payload) return;
    if (previewGroupRef.current?.locked) return;

    dispatchPreview({ type: "BEGIN_SUBMIT" });
    try {
      const res = await updateCliGroup({
        groupId: payload.groupId,
        targetId: payload.targetId,
        action: payload.action,
        entries: payload.entries,
        expectedFileSha256: payload.expectedFileSha256,
        expectedPreviewDigest: payload.expectedPreviewDigest,
      });
      if (res.ok) {
        previewOpIdRef.current += 1;
        previewOpenRef.current = false;
        previewGroupRef.current = null;
        dispatchPreview({ type: "SUBMIT_SUCCEEDED" });

        const actionVerb = payload.action === "delete" ? "清空" : "保存";
        toast.show(`已${actionVerb}用户组 ${payload.groupId}（写前快照 ${res.snapshotId}）`, {
          variant: "success",
        });
        if (editingGroupId === payload.groupId) {
          setEditingGroupId(null);
          setEditError(null);
        }
        await loadHooks();
        onRefreshRuntime();
      } else {
        dispatchPreview({
          type: "SUBMIT_FAILED",
          code: res.code,
          message: `[${res.code}] ${res.message}`,
        });
        toast.error(res.message);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "提交 Hook 变更失败";
      dispatchPreview({
        type: "SUBMIT_FAILED",
        message: msg,
      });
      toast.error(msg);
    }
  }, [editingGroupId, loadHooks, onRefreshRuntime, previewState, toast, updateCliGroup]);

  const handleTogglePaseoRule = useCallback(
    async (rule: PaseoRuleItem) => {
      try {
        const nextEnabled = !rule.enabled;
        const res = await togglePaseoRule({ ruleId: rule.ruleId, enabled: nextEnabled });
        if (res.ok) {
          toast.show(`${rule.ruleId} 已${res.enabled ? "开启" : "关闭"}`, { variant: "info" });
          await loadHooks();
        } else {
          toast.error(res.message);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "切换 Paseo 规则失败");
      }
    },
    [loadHooks, toast, togglePaseoRule],
  );

  const handleCopyLog = useCallback(
    (log: PaseoLogItem) => {
      const text = formatHookLogCopyText(log);
      void copyText(text)
        .then(() => {
          toast.show(`已复制 ${log.ruleId} 执行日志`, { variant: "success" });
        })
        .catch(() => {
          toast.error("复制日志失败，请手动复制");
        });
    },
    [toast],
  );

  const targetGroups = useMemo(() => groupCliHookGroupsByTarget(cliGroups), [cliGroups]);
  const logLevelCounts = useMemo(() => computeHookLogLevelCounts(recentLogs), [recentLogs]);
  const visibleLogs = useMemo(
    () => filterHookLogs(recentLogs, logLevelFilter).slice(-20).reverse(),
    [logLevelFilter, recentLogs],
  );
  const logFilterItems = useMemo(
    () =>
      HOOK_LOG_LEVEL_OPTIONS.map((opt) => ({
        value: opt.id,
        label: opt.label,
        count: logLevelCounts[opt.id],
        testID: `pcc-paseo-logs-filter-${opt.id}`,
      })),
    [logLevelCounts],
  );

  const previewCanConfirm = canConfirmHookPreviewSave(previewState);
  const previewIsDelete = previewState.action === "delete";
  const previewBusy = previewState.previewLoading || previewState.submitting;

  return (
    <View testID="pcc-tab-panel-hooks" style={styles.root}>
      {/* ==================== 0. 首屏错误重试横幅 ==================== */}
      {loadError && (
        <View
          testID="pcc-hooks-load-error-banner"
          accessibilityRole="alert"
          style={[
            styles.errorRetryBanner,
            {
              backgroundColor: derived.tintDanger,
              borderColor: derived.borderSubtle,
            },
          ]}
        >
          <View style={styles.errorRetryText}>
            <Text style={[styles.groupTitle, { color: theme.colors.statusDanger }]}>
              加载 Hooks 配置失败
            </Text>
            <Text style={[styles.captionText, { color: theme.colors.foreground }]}>
              {loadError}
            </Text>
          </View>
          <Pressable
            testID="pcc-hooks-retry-btn"
            accessibilityRole="button"
            onPress={() => {
              void loadHooks();
            }}
            style={({ pressed }) => [
              styles.softBtn,
              { backgroundColor: theme.colors.surface1, opacity: pressed ? 0.8 : 1 },
            ]}
          >
            <Icon name="RefreshCw" size={13} color={theme.colors.foreground} />
            <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>重试</Text>
          </Pressable>
        </View>
      )}

      {/* ==================== 1. CLI 本地 Hooks 层（按 CLI 归组可折叠 + 硬锁降权） ==================== */}
      <View
        style={[
          styles.sectionCard,
          {
            borderColor: derived.borderSubtle,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        <View style={styles.headerRow}>
          <View style={styles.titleGroup}>
            <Icon name="Webhook" size={17} color={theme.colors.accent} />
            <View style={{ flexShrink: 1 }}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                CLI 本地 Hooks
              </Text>
              <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                按 CLI 归组管理；保存或清空用户组均先预览 Diff 并自动拍摄写前快照，herdr / 外部未知 / Pi 扩展文件只读硬锁保护
              </Text>
            </View>
          </View>

          <Pressable
            testID="pcc-hook-create-group-btn"
            accessibilityRole="button"
            onPress={() => setBuilderOpen(true)}
            style={({ pressed }) => [
              styles.primaryBtn,
              {
                backgroundColor: theme.colors.accent,
                opacity: pressed ? 0.84 : 1,
              },
            ]}
          >
            <Icon name="Plus" size={13} color={theme.colors.accentForeground} />
            <Text style={[styles.buttonText, { color: theme.colors.accentForeground }]}>
              + 新建 Hook 规则组
            </Text>
          </Pressable>
        </View>

        {loading && !initialLoaded ? (
          <LoadingSkeleton
            theme={theme}
            cardCount={3}
            compact={isCompact}
            testID="pcc-hooks-loading-skeleton"
          />
        ) : targetGroups.length === 0 ? (
          <EmptyState
            theme={theme}
            icon="Webhook"
            title="未发现本地 CLI Hooks 配置"
            description="当前沙箱或本机 5 CLI 路径下暂未检测到本地 Hooks 分组。"
            actionLabel="重新扫描"
            actionTestID="pcc-hooks-empty-rescan-btn"
            onAction={() => {
              void loadHooks();
            }}
            testID="pcc-hooks-empty"
          />
        ) : (
          <View style={styles.targetList}>
            {targetGroups.map((targetGroup) => {
              const isCollapsed = collapsedTargets.has(targetGroup.targetId);
              return (
                <View
                  key={targetGroup.targetId}
                  testID={`pcc-hook-target-section-${targetGroup.targetId}`}
                  style={[
                    styles.targetSection,
                    {
                      borderColor: derived.borderSubtle,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                >
                  <Pressable
                    testID={`pcc-hook-target-toggle-${targetGroup.targetId}`}
                    accessibilityRole="button"
                    accessibilityState={{ expanded: !isCollapsed }}
                    onPress={() => toggleTargetCollapsed(targetGroup.targetId)}
                    style={({ pressed }) => [
                      styles.targetHeader,
                      { opacity: pressed ? 0.82 : 1 },
                    ]}
                  >
                    <View style={styles.titleGroup}>
                      <Icon
                        name={isCollapsed ? "ChevronRight" : "ChevronDown"}
                        size={14}
                        color={theme.colors.foregroundMuted}
                      />
                      <Text style={[styles.targetTitle, { color: theme.colors.foreground }]}>
                        {targetGroup.displayName}
                      </Text>
                      <StatusPill
                        theme={theme}
                        label={`${targetGroup.totalCount} 组 · ${targetGroup.entryCount} 条`}
                        tone="muted"
                        showDot={false}
                      />
                      {targetGroup.editableCount > 0 && (
                        <StatusPill
                          theme={theme}
                          label={`${targetGroup.editableCount} 可编辑`}
                          tone="success"
                        />
                      )}
                      {targetGroup.lockedCount > 0 && (
                        <StatusPill
                          theme={theme}
                          label={`${targetGroup.lockedCount} 只读硬锁`}
                          tone="muted"
                          showDot={false}
                        />
                      )}
                    </View>
                  </Pressable>

                  {!isCollapsed && (
                    <View
                      style={[styles.targetBody, { borderTopColor: derived.borderSubtle }]}
                    >
                      {targetGroup.groups.map((group) => (
                        <CliHookGroupCard
                          key={group.groupId}
                          theme={theme}
                          group={group}
                          isCompact={isCompact}
                          isEditing={editingGroupId === group.groupId && !group.locked}
                          editorMode={editorMode}
                          structuredDrafts={structuredDrafts}
                          draftJson={draftJson}
                          editError={editError}
                          previewBusy={previewBusy}
                          onStartEdit={handleStartEdit}
                          onRequestClear={(g) => {
                            if (!g.locked) setConfirmClearGroup(g);
                          }}
                          onSwitchEditorMode={handleSwitchEditorMode}
                          onUpdateDraftField={handleUpdateDraftField}
                          onAddDraftEntry={handleAddDraftEntry}
                          onRemoveDraftEntry={handleRemoveDraftEntry}
                          onChangeDraftJson={handleChangeDraftJson}
                          onRequestPreviewSave={handleRequestPreviewSave}
                          onCancelEdit={handleCancelEdit}
                        />
                      ))}
                    </View>
                  )}
                </View>
              );
            })}
          </View>
        )}
      </View>

      {/* ==================== 2. Paseo 生命周期规则 & 可折叠执行日志 ==================== */}
      <View
        style={[
          styles.sectionCard,
          {
            borderColor: derived.borderSubtle,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        <View style={styles.titleGroup}>
          <Icon name="Zap" size={17} color={theme.colors.accent} />
          <View style={{ flexShrink: 1 }}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              Paseo 生命周期规则
            </Text>
            <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
              关闭时彻底注销 addHook 零执行，开启时按事件触发并输出 Redactor 脱敏环状日志
            </Text>
          </View>
        </View>

        {loading && !initialLoaded ? (
          <LoadingSkeleton theme={theme} lines={3} />
        ) : paseoRules.length === 0 ? (
          <EmptyState
            theme={theme}
            icon="Zap"
            title="暂无 Paseo 生命周期规则"
            description="当前尚未注册内置 Paseo Hook 探针规则。"
          />
        ) : (
          <View style={styles.ruleList}>
            {paseoRules.map((rule) => {
              const ruleMeta = getPaseoRuleToggleMeta(rule.enabled);
              return (
                <View
                  key={rule.ruleId}
                  testID={`pcc-paseo-rule-${rule.ruleId}`}
                  style={[
                    styles.ruleCard,
                    {
                      borderColor: derived.borderSubtle,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                >
                  <View style={styles.ruleInfo}>
                    <View style={styles.titleGroup}>
                      <Text style={[styles.groupTitle, { color: theme.colors.foreground }]}>
                        {rule.ruleId}
                      </Text>
                      <View style={[styles.eventChip, { backgroundColor: theme.colors.surface2 }]}>
                        <Text style={[styles.eventChipText, { color: theme.colors.foregroundMuted }]}>
                          {rule.event}
                        </Text>
                      </View>
                      <StatusPill theme={theme} label={ruleMeta.label} tone={ruleMeta.tone} />
                    </View>
                    <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                      {rule.description}
                    </Text>
                  </View>

                  <ToggleSwitch
                    theme={theme}
                    checked={rule.enabled}
                    onChange={() => {
                      void handleTogglePaseoRule(rule);
                    }}
                    testID={`pcc-paseo-rule-toggle-${rule.ruleId}`}
                    accessibilityLabel={`切换 Paseo 规则 ${rule.ruleId}`}
                  />
                </View>
              );
            })}
          </View>
        )}

        {/* 默认折叠的脱敏执行日志区 */}
        <View
          testID="pcc-paseo-hook-logs"
          style={[
            styles.logCard,
            {
              borderColor: derived.borderSubtle,
              backgroundColor: theme.colors.surface0,
            },
          ]}
        >
          <Pressable
            testID="pcc-paseo-logs-toggle-btn"
            accessibilityRole="button"
            accessibilityState={{ expanded: logsExpanded }}
            onPress={() => setLogsExpanded((prev) => !prev)}
            style={({ pressed }) => [styles.logHeader, { opacity: pressed ? 0.82 : 1 }]}
          >
            <View style={styles.titleGroup}>
              <Icon
                name={logsExpanded ? "ChevronDown" : "ChevronRight"}
                size={14}
                color={theme.colors.foregroundMuted}
              />
              <Text style={[styles.groupTitle, { color: theme.colors.foreground }]}>
                最近脱敏执行日志
              </Text>
              <StatusPill
                theme={theme}
                label={`${recentLogs.length} 条`}
                tone="muted"
                showDot={false}
              />
              {logLevelCounts.error > 0 && (
                <StatusPill
                  theme={theme}
                  label={`${logLevelCounts.error} 异常`}
                  tone="danger"
                />
              )}
              {logLevelCounts.blocked > 0 && (
                <StatusPill
                  theme={theme}
                  label={`${logLevelCounts.blocked} 阻断`}
                  tone="warning"
                />
              )}
            </View>

            <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
              {logsExpanded ? "收起日志" : "展开查看"}
            </Text>
          </Pressable>

          {logsExpanded && (
            <View style={[styles.logBody, { borderTopColor: derived.borderSubtle }]}>
              <SegmentedControl
                theme={theme}
                items={logFilterItems}
                value={logLevelFilter}
                onChange={setLogLevelFilter}
                compact={isCompact}
                testID="pcc-paseo-logs-filter"
              />

              {visibleLogs.length === 0 ? (
                <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                  {recentLogs.length === 0
                    ? "暂无生命周期规则执行记录。"
                    : "当前日志级别筛选下暂无匹配记录。"}
                </Text>
              ) : (
                <View style={styles.logEntries}>
                  {visibleLogs.map((log, idx) => {
                    const logLevel = classifyHookLogLevel(log);
                    const baseMeta = getPaseoLogStatusMeta(log.status);
                    const pillLabel =
                      logLevel === "error"
                        ? baseMeta.label
                        : logLevel === "blocked"
                          ? "阻断"
                          : "放行";
                    const pillTone =
                      logLevel === "error"
                        ? "danger"
                        : logLevel === "blocked"
                          ? "warning"
                          : "success";

                    return (
                      <View
                        key={`${log.ts}-${log.ruleId}-${idx}`}
                        style={[
                          styles.logItem,
                          {
                            borderColor: derived.borderSubtle,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      >
                        <View style={styles.headerRow}>
                          <View style={styles.titleGroup}>
                            <StatusPill theme={theme} label={pillLabel} tone={pillTone} />
                            <Text style={[styles.codeText, { color: theme.colors.foreground }]}>
                              [{log.ts}] {log.ruleId} · {log.event} · {log.durationMs}ms
                            </Text>
                          </View>

                          <IconActionButton
                            theme={theme}
                            icon="Copy"
                            size={12}
                            title="复制脱敏日志详情"
                            accessibilityLabel={`复制 ${log.ruleId} 日志`}
                            testID={`pcc-paseo-log-copy-${idx}`}
                            onPress={() => handleCopyLog(log)}
                          />
                        </View>
                        {log.detail && (
                          <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                            {log.detail}
                          </Text>
                        )}
                      </View>
                    );
                  })}
                </View>
              )}
            </View>
          )}
        </View>
      </View>

      {/* ==================== 3. Magpie 安全退场清单面板 ==================== */}
      <RetirementPanel
        theme={theme}
        runtimeStatus={runtimeStatus}
        refreshToken={retirementRefreshToken}
      />

      {/* ==================== 4. 清空用户组二次确认弹窗（取消严格零写入） ==================== */}
      <ConfirmModal
        open={Boolean(confirmClearGroup)}
        theme={theme}
        title="确认清空 CLI Hook 用户组"
        description="清空操作仅移除该用户组内的普通条目；下一步将展示保存前脱敏 Diff 预览并拍摄写前快照。受保护组（herdr / external-unknown）与 Pi 独立扩展文件绝不受影响。"
        affectedLabel="即将清空的 Hook 分组："
        affectedItems={
          confirmClearGroup
            ? [
                `${confirmClearGroup.groupId}（当前 ${confirmClearGroup.entries.length} 条）`,
                confirmClearGroup.filePath,
              ]
            : undefined
        }
        confirmLabel="进入 Diff 预览"
        cancelLabel="取消"
        destructive
        testIDPrefix="pcc-hook-clear-confirm"
        onCancel={() => setConfirmClearGroup(null)}
        onConfirm={() => {
          const target = confirmClearGroup;
          setConfirmClearGroup(null);
          if (target && !target.locked) {
            void openHookPreview({ group: target, action: "delete", entries: [] });
          }
        }}
      />

      {/* ==================== 5. 保存/清空前 Diff 预览与锚点防漂移弹窗（Flex 单滚去双滚） ==================== */}
      <Modal
        title={
          previewState.groupId
            ? `${previewIsDelete ? "清空预览" : "保存前 Diff 预览"} · ${previewState.groupId}`
            : "Hooks 变更预览"
        }
        icon={
          <Icon
            name={previewIsDelete ? "Trash2" : "FileDiff"}
            size={18}
            color={previewIsDelete ? theme.colors.statusDanger : theme.colors.accent}
          />
        }
        open={previewState.open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !previewState.submitting) {
            handleClosePreviewModal();
          }
        }}
      >
        <Modal.Content
          scrollable={false}
          style={[styles.previewModalContent, { backgroundColor: theme.colors.surface0 }]}
        >
          <View testID="pcc-hook-preview-modal" style={styles.previewModalBody}>
            {/* 固定顶部说明 */}
            <View style={[styles.previewHeader, { borderBottomColor: derived.borderSubtle }]}>
              <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                确认写入时将自动创建写前快照，并校验文件 SHA-256 与预览载荷摘要（防并发漂移）。
              </Text>
            </View>

            {/* 单层 Flex 滚动主体 */}
            <ScrollView
              style={styles.previewScrollArea}
              contentContainerStyle={styles.previewScrollContent}
            >
              {previewState.previewLoading && (
                <View testID="pcc-hook-preview-loading" style={styles.loadingWrap}>
                  <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
                    正在计算脱敏 Diff 与校验锚点...
                  </Text>
                  <LoadingSkeleton theme={theme} lines={4} />
                </View>
              )}

              {previewState.preview && (
                <DiffPreviewContent
                  theme={theme}
                  files={[previewState.preview.file]}
                  testIDPrefix="pcc-hook-diff"
                />
              )}

              {previewState.errorMessage && (
                <View
                  testID="pcc-hook-preview-error"
                  accessibilityRole="alert"
                  style={[
                    styles.errorBanner,
                    {
                      borderColor: derived.borderSubtle,
                      backgroundColor: derived.tintDanger,
                    },
                  ]}
                >
                  <View style={styles.headerRow}>
                    <Text style={[styles.subText, { color: theme.colors.statusDanger, flex: 1 }]}>
                      {previewState.errorMessage}
                    </Text>
                    {previewState.staleDetected && (
                      <Pressable
                        testID="pcc-hook-repreview-btn"
                        accessibilityRole="button"
                        disabled={previewBusy}
                        onPress={() => {
                          void handleRepreview();
                        }}
                        style={({ pressed }) => [
                          styles.softBtn,
                          {
                            backgroundColor: theme.colors.surface1,
                            opacity: previewBusy ? 0.5 : pressed ? 0.78 : 1,
                          },
                        ]}
                      >
                        <Icon name="RefreshCw" size={13} color={theme.colors.accent} />
                        <Text style={[styles.buttonText, { color: theme.colors.accent }]}>
                          {previewState.previewLoading ? "重新预览中..." : "重新预览"}
                        </Text>
                      </Pressable>
                    )}
                  </View>
                </View>
              )}
            </ScrollView>

            {/* 固定底部操作栏 */}
            <View style={[styles.modalFooter, { borderTopColor: derived.borderSubtle }]}>
              <Pressable
                testID="pcc-hook-preview-cancel-btn"
                accessibilityRole="button"
                disabled={previewState.submitting}
                onPress={handleClosePreviewModal}
                style={({ pressed }) => [
                  styles.cancelBtn,
                  {
                    borderColor: derived.borderSubtle,
                    backgroundColor: theme.colors.surface1,
                    opacity: previewState.submitting ? 0.5 : pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>取消</Text>
              </Pressable>

              <Pressable
                testID="pcc-hook-preview-confirm-btn"
                accessibilityRole="button"
                accessibilityState={{ disabled: !previewCanConfirm }}
                disabled={!previewCanConfirm}
                onPress={() => {
                  void handleConfirmPreviewSave();
                }}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  {
                    backgroundColor: previewCanConfirm
                      ? previewIsDelete
                        ? theme.colors.statusDanger
                        : theme.colors.accent
                      : theme.colors.surface2,
                    opacity: previewCanConfirm ? (pressed ? 0.84 : 1) : 0.5,
                  },
                ]}
              >
                <Icon
                  name={previewIsDelete ? "Trash2" : "Check"}
                  size={14}
                  color={
                    previewCanConfirm
                      ? theme.colors.accentForeground
                      : theme.colors.foregroundMuted
                  }
                />
                <Text
                  style={[
                    styles.buttonText,
                    {
                      color: previewCanConfirm
                        ? theme.colors.accentForeground
                        : theme.colors.foregroundMuted,
                    },
                  ]}
                >
                  {previewState.submitting
                    ? "写入中..."
                    : previewIsDelete
                      ? "确认清空并创建快照"
                      : "确认保存并创建快照"}
                </Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* ==================== 6. B2b 可视化新建 Hook 规则组弹窗 ==================== */}
      <HookGroupBuilderModal
        open={builderOpen}
        theme={theme}
        existingGroups={cliGroups}
        onCreated={async () => {
          await loadHooks();
          onRefreshRuntime();
        }}
        onClose={() => setBuilderOpen(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({ // 纯 React Native 样式表（全量采用 tokens.ts，零硬编码静态 hex）
  root: {
    gap: PCC_SPACING.md,
  },
  errorRetryBanner: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  errorRetryText: {
    flex: 1,
    gap: 2,
    minWidth: 180,
  },
  sectionCard: {
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    padding: PCC_SPACING.lg,
    gap: PCC_SPACING.md,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    maxWidth: "100%",
    minWidth: 0,
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    flexShrink: 1,
    maxWidth: "100%",
    minWidth: 0,
  },
  sectionTitle: {
    fontSize: PCC_FONT_SIZE.section,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  groupTitle: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  subText: {
    fontSize: PCC_FONT_SIZE.body,
    lineHeight: 17,
  },
  captionText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  targetList: {
    gap: 10,
  },
  targetSection: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    overflow: "hidden",
  },
  targetHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 10,
  },
  targetTitle: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  targetBody: {
    padding: PCC_SPACING.sm,
    gap: PCC_SPACING.sm,
    borderTopWidth: 1,
  },
  ruleList: {
    gap: PCC_SPACING.sm,
  },
  ruleCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.md,
  },
  ruleInfo: {
    flex: 1,
    gap: 4,
    minWidth: 0,
  },
  eventChip: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  eventChipText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    fontFamily: "monospace",
  },
  logCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    overflow: "hidden",
  },
  logHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 10,
  },
  logBody: {
    borderTopWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  logEntries: {
    gap: 6,
  },
  logItem: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4,
  },
  codeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
  },
  softBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    height: 30,
    paddingHorizontal: 10,
    borderRadius: PCC_RADIUS.control,
  },
  cancelBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    height: 32,
    paddingHorizontal: PCC_SPACING.md,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    height: 32,
    paddingHorizontal: 14,
    borderRadius: PCC_RADIUS.control,
  },
  buttonText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  previewModalContent: {
    flex: 1,
    minHeight: 0,
  },
  previewModalBody: {
    flex: 1,
    minHeight: 0,
    flexDirection: "column",
  },
  previewHeader: {
    paddingBottom: PCC_SPACING.sm,
    borderBottomWidth: 1,
  },
  previewScrollArea: {
    flex: 1,
    minHeight: 0,
  },
  previewScrollContent: {
    paddingVertical: PCC_SPACING.md,
    gap: PCC_SPACING.md,
  },
  loadingWrap: {
    gap: PCC_SPACING.sm,
  },
  errorBanner: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.md,
  },
  modalFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.md,
    borderTopWidth: 1,
  },
});
