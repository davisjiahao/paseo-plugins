import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态与异步竞态守卫钩子
import { Platform, Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 React Native 布局与文本组件（零裸 RN TextInput）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题类型
import { useRpc, type PluginHostProps } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 钩子与布局类型
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui"; // 引入宿主统一 Modal、ScrollView、TextInput 与 Lucide 图标
import {
  importApplyRpc,
  importPreviewRpc,
  type ImportApplyItemCode,
  type ImportApplyOutcome,
  type ImportItemKind,
  type ImportPreviewItem,
  type ImportSourceId,
  type ImportSourcePreview,
} from "../../shared/rpc"; // 引入快速导入共享 RPC 契约
import {
  scheduleFocusQuickImportDialogOnWeb,
  scheduleFocusQuickImportTriggerOnWeb,
} from "../web"; // 引入 Web 端弹窗打开移焦与关闭下一帧还焦辅助
import { EmptyState, IconActionButton, LoadingSkeleton, SegmentedControl, StatusPill } from "./primitives"; // 引入 T01 公共无重描边原语
import {
  IMPORT_KIND_FILTER_OPTIONS,
  areAllSourceGroupsCollapsed,
  collectAllImportItems,
  computeRoutingGroupDependencyHints,
  filterQuickImportItems,
  formatImportApplyBatchError,
  formatImportApplyItemCode,
  formatImportSecretStatusMeta,
  formatImportSkipCodeLabel,
  formatImportSourceError,
  formatQuickImportModelMetadata,
  formatRollbackWarnings,
  getImportItemKindLabel,
  getImportPreviewStatusMeta,
  groupQuickImportItemsBySource,
  selectAllVisibleImportItems,
  toggleAllSourceGroupsCollapsed,
  toggleCollapsedSourceGroup,
  toggleDisabledImportSource,
  toggleImportItemSelection,
  type QuickImportWizardStep,
} from "./quick-import-helpers"; // 引入 QuickImportModal 纯逻辑辅助函数（含关键词筛选、来源分组折叠与去噪元数据）
import { createQuickImportOperations } from "./quick-import-operations"; // 用同步操作锁隔离旧回包与新会话
import {
  QuickImportSourceGroupHeader,
  QuickImportSourceStepPanel,
  QuickImportStepper,
} from "./QuickImportSteps"; // 引入拆分出的 3 步向导条、Step 1 来源总览面板与 Step 2 来源分组折叠头
import { derivePccTheme } from "./theme-derive"; // 引入亮/暗柔和派生色引擎
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  type SemanticTone,
  resolveThemeToneColor,
} from "./tokens"; // 引入全站共享设计 Token 与语义色解析器（零硬编码静态 hex）

// 改动原因：T04 全面升级 QuickImportModal：移除旧 Web 原生弹窗分支与固定像素高度双滚，统一走宿主 Modal.Content scrollable={false} + Flex 三段式单滚布局并接入 scheduleFocusQuickImportTriggerOnWeb 还焦修复；新增关键词搜索框、SegmentedControl / StatusPill / LoadingSkeleton / EmptyState 视觉降噪与去「未提供」模型元数据摘要；影响范围：client/shell/QuickImportModal.tsx

export interface QuickImportModalProps { // 快速导入弹窗外部属性
  readonly open: boolean; // 弹窗显隐状态
  readonly theme: PluginTheme; // 宿主主题色板
  readonly compact: boolean; // 是否处于窄屏紧凑模式
  readonly layout?: PluginHostProps["layout"]; // 可选宿主布局信号，用于严格 Web 门控
  readonly onImported: () => void; // 成功写入后通知壳层及各 Tab 刷新
  readonly onClose: () => void; // 取消或关闭弹窗（保证零写入）
}

interface ApplyItemOutcomeEntry { // 单条目提交结果展示结构
  readonly itemId: string;
  readonly safeName: string;
  readonly kind: ImportItemKind;
  readonly outcome: ImportApplyOutcome;
  readonly code?: ImportApplyItemCode;
  readonly message?: string;
}

interface ApplyOutcomeSummary { // 提交后返回的脱敏汇总、分来源明细与单条目结果
  readonly summary: {
    imported: number;
    existing: number;
    conflict: number;
    stale: number;
    unsupported: number;
    failed: number;
  };
  readonly bySource: ReadonlyArray<{
    sourceId: ImportSourceId;
    displayName: string;
    imported: number;
    existing: number;
    conflict: number;
    stale: number;
    unsupported: number;
    failed: number;
  }>;
  readonly results: ReadonlyArray<ApplyItemOutcomeEntry>;
}

function getApplyOutcomeLabel(outcome: ImportApplyOutcome): string { // 映射单条目提交结果态为全中文标签
  switch (outcome) {
    case "imported":
      return "已导入";
    case "existing":
      return "已存在";
    case "conflict":
      return "冲突跳过";
    case "stale":
      return "源已漂移";
    case "unsupported":
      return "不支持";
    case "failed":
      return "失败";
  }
}

const modalStyles = StyleSheet.create({ // 纯 RN 三段式 Flex 单滚弹窗样式表（全量引用 tokens.ts）
  modalContent: {
    flex: 1,
    minHeight: 0,
  },
  flexRoot: {
    flex: 1,
    minHeight: 0,
    flexDirection: "column",
  },
  headerFixed: {
    gap: PCC_SPACING.sm,
    paddingBottom: PCC_SPACING.md,
    borderBottomWidth: 1,
    flexShrink: 0,
  },
  subTitle: {
    fontSize: PCC_FONT_SIZE.body,
    lineHeight: 17,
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
  toolbarFilter: {
    maxWidth: "100%",
    flexShrink: 1,
    minWidth: 0,
    flexWrap: "wrap",
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.sm,
    height: 34,
    paddingHorizontal: 10,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  searchInput: {
    flex: 1,
    fontSize: PCC_FONT_SIZE.body,
    paddingVertical: 0,
    minWidth: 0,
  },
  scrollArea: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    paddingVertical: PCC_SPACING.md,
    gap: PCC_SPACING.md,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  sectionTitle: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  sourceGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  sourceCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: PCC_SPACING.sm,
    gap: 3,
    minWidth: 132,
    flexGrow: 1,
    flexBasis: "30%",
  },
  sourceCardCompact: {
    flexBasis: "46%",
    minWidth: 116,
  },
  sourceName: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  sourceMeta: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 15,
  },
  softChipBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.xs,
    height: 26,
    paddingHorizontal: 9,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  chipText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  listCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    overflow: "hidden",
  },
  itemRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  itemBody: {
    flex: 1,
    gap: PCC_SPACING.xs,
    minWidth: 0,
  },
  itemHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
  },
  itemBadgeRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.xs,
    maxWidth: "100%",
    flexShrink: 1,
    minWidth: 0,
  },
  itemTitle: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    flexShrink: 1,
  },
  kindTag: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  kindTagText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  noticeBox: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: PCC_SPACING.sm,
    borderRadius: PCC_RADIUS.item,
    borderLeftWidth: 3,
    padding: 10,
  },
  noticeBody: {
    flex: 1,
    minWidth: 0,
    gap: PCC_SPACING.xs,
  },
  noticeText: {
    flex: 1,
    fontSize: PCC_FONT_SIZE.body,
    lineHeight: 17,
  },
  resultList: {
    gap: PCC_SPACING.xs,
    marginTop: PCC_SPACING.xs,
  },
  footerFixed: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.md,
    borderTopWidth: 1,
    flexShrink: 0,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    maxWidth: "100%",
    flexShrink: 1,
    minWidth: 0,
  },
  secondaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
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
  btnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});

export function QuickImportModal({
  open,
  theme,
  compact,
  layout,
  onImported,
  onClose,
}: QuickImportModalProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]); // 派生亮/暗柔和色板
  const fetchPreview = useRpc(importPreviewRpc); // 调用只读预览 RPC
  const applyImport = useRpc(importApplyRpc); // 调用写入确认 RPC

  const [operations] = useState(createQuickImportOperations); // 在同一组件生命周期复用同步门禁
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const layoutRef = useRef(layout); // 持有最新宿主布局对象，避免跨断点重渲染触发弹窗会话重置
  layoutRef.current = layout;
  const cancelTriggerFocusRef = useRef<(() => void) | null>(null); // 记录关闭后下一帧还焦句柄，防同帧重开抢焦

  useEffect(() => { // 组件卸载时取消挂起的关闭还焦调度
    return () => {
      cancelTriggerFocusRef.current?.();
      cancelTriggerFocusRef.current = null;
    };
  }, []);

  // 各关闭入口立即作废在途操作，并在下一帧将 Web 焦点归还至快速导入触发按钮（避免被宿主 Modal inert 吞焦）
  const requestClose = useCallback(() => {
    operations.setOpen(false);
    closeRef.current();
    cancelTriggerFocusRef.current?.();
    cancelTriggerFocusRef.current = scheduleFocusQuickImportTriggerOnWeb(layoutRef.current);
  }, [operations]);

  const [previewing, setPreviewing] = useState(false); // 正在扫描来源
  const [applying, setApplying] = useState(false); // 正在提交导入（防连点）
  const [wizardStep, setWizardStep] = useState<QuickImportWizardStep>(2); // P3 三步向导状态（开窗默认停留可立即勾选提交的 Step 2）
  const [groupBySource, setGroupBySource] = useState(true); // Step 2 按来源分组折叠开关（默认分组且全部展开）
  const [collapsedSourceIds, setCollapsedSourceIds] = useState<Set<ImportSourceId>>(new Set()); // 已折叠的来源分组集合
  const [disabledSourceIds, setDisabledSourceIds] = useState<Set<ImportSourceId>>(new Set()); // Step 1 隐藏的来源集合
  const [previewToken, setPreviewToken] = useState<string | null>(null); // 当前预览令牌
  const [sources, setSources] = useState<ImportSourcePreview[]>([]); // 来源分组预览列表
  const [activeSourceId, setActiveSourceId] = useState<ImportSourceId | "all">("all"); // 当前筛选来源
  const [activeKind, setActiveKind] = useState<ImportItemKind | "all">("all"); // 分类视图筛选（含 routing_group）
  const [searchQuery, setSearchQuery] = useState(""); // 关键词检索输入
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set()); // 跨来源勾选的条目 ID 集合
  const [dependencyNotice, setDependencyNotice] = useState<string | null>(null); // 路由组依赖联动操作提示
  const [errorMessage, setErrorMessage] = useState<string | null>(null); // 错误或过期提示
  const [errorTone, setErrorTone] = useState<SemanticTone>("danger"); // 错误横幅语义色调
  const [needsRescan, setNeedsRescan] = useState(false); // 是否命中过期或漂移提示
  const [rollbackWarnings, setRollbackWarnings] = useState<string[]>([]); // 失败补偿或回滚告警列表
  const [applySummary, setApplySummary] = useState<ApplyOutcomeSummary | null>(null); // 最近一次提交结果汇总
  const prevOpenRef = useRef(false); // 仅在 !wasOpen && open 开窗跃迁时重置向导与筛选状态

  const runPreview = useCallback(async () => { // 发起严格只读预览并携带 opSeq 竞态守卫
    const operation = operations.begin("preview");
    if (!operation) return;
    setPreviewing(true);
    setErrorMessage(null);
    setErrorTone("danger");
    setNeedsRescan(false);
    setDependencyNotice(null);
    setRollbackWarnings([]);
    setApplySummary(null);
    setPreviewToken(null);

    try {
      const res = await fetchPreview({});
      if (!operations.isCurrent(operation)) return;

      setPreviewToken(res.previewToken);
      setSources(res.sources);

      const allScanned = collectAllImportItems(res.sources);
      let initialChecked = new Set<string>();
      for (const item of allScanned) {
        if (item.defaultSelected && item.selectable) {
          if (item.kind === "routing_group") {
            const linked = toggleImportItemSelection({
              item,
              selectedIds: initialChecked,
              allItems: allScanned,
            });
            initialChecked = linked.nextSelectedIds;
          } else {
            initialChecked.add(item.itemId);
          }
        }
      }
      setSelectedIds(initialChecked);
    } catch (err) {
      if (!operations.isCurrent(operation)) return;
      setErrorTone("danger");
      setErrorMessage(err instanceof Error ? err.message : "扫描本机配置失败，请重试");
    } finally {
      if (operations.isCurrent(operation)) {
        operations.finish(operation);
        setPreviewing(false);
      }
    }
  }, [fetchPreview, operations]);

  const runPreviewRef = useRef(runPreview);
  runPreviewRef.current = runPreview;
  useLayoutEffect(() => { // 与显隐同步切换会话，卸载立即作废在途回包；Web 打开时确保焦点安全进入弹窗（适配窄屏底抽屉）
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    operations.setOpen(open);
    if (!open) return;
    cancelTriggerFocusRef.current?.();
    cancelTriggerFocusRef.current = null;
    if (!wasOpen) {
      setWizardStep(2);
      setGroupBySource(true);
      setCollapsedSourceIds(new Set());
      setDisabledSourceIds(new Set());
      setActiveSourceId("all");
      setActiveKind("all");
      setSearchQuery("");
      setApplying(false);
      setSources([]);
      setSelectedIds(new Set());
      setDependencyNotice(null);
      setErrorMessage(null);
      setNeedsRescan(false);
      setRollbackWarnings([]);
      setApplySummary(null);
    }
    const cancelDialogFocus = scheduleFocusQuickImportDialogOnWeb(layoutRef.current);
    void runPreviewRef.current();
    return () => {
      cancelDialogFocus();
      operations.setOpen(false);
    };
  }, [open, operations]);

  const enabledSources = useMemo( // 仅纳入 Step 1 未被用户关闭的来源
    () => sources.filter((src) => !disabledSourceIds.has(src.sourceId)),
    [disabledSourceIds, sources],
  );
  const allItems = useMemo(() => collectAllImportItems(sources), [sources]); // 展平全部来源下条目供依赖联动检索

  // 先按 Step 1 启用来源、当前来源过滤与关键词过滤，以便为分类 SegmentedControl 计算实时准确计数
  const sourceAndSearchItems = useMemo(() => {
    const bySource: ImportPreviewItem[] = [];
    for (const src of enabledSources) {
      if (activeSourceId !== "all" && src.sourceId !== activeSourceId) continue;
      bySource.push(...src.items);
    }
    return filterQuickImportItems(bySource, searchQuery);
  }, [activeSourceId, enabledSources, searchQuery]);

  const visibleItems = useMemo(() => { // 叠加分类筛选得到当前展示条目
    if (activeKind === "all") return sourceAndSearchItems;
    return sourceAndSearchItems.filter((item) => item.kind === activeKind);
  }, [activeKind, sourceAndSearchItems]);

  const sourceGroups = useMemo( // 将当前可见条目按来源工具分组供 Step 2 折叠视图渲染
    () => groupQuickImportItemsBySource(visibleItems, enabledSources, selectedIds),
    [enabledSources, selectedIds, visibleItems],
  );

  const allGroupsCollapsed = useMemo(
    () => areAllSourceGroupsCollapsed(sourceGroups, collapsedSourceIds),
    [collapsedSourceIds, sourceGroups],
  );

  const kindCounts = useMemo(() => { // 统计各分类在当前来源与搜索条件下的条目数
    const counts: Record<ImportItemKind | "all", number> = {
      all: sourceAndSearchItems.length,
      mcp: 0,
      provider: 0,
      routing_group: 0,
    };
    for (const item of sourceAndSearchItems) {
      counts[item.kind] += 1;
    }
    return counts;
  }, [sourceAndSearchItems]);

  const selectableItemIds = useMemo(() => { // 仅统计 Step 1 启用来源中的可选条目 ID 集合，保持与隐藏来源过滤一致
    return enabledSources.flatMap((src) => src.items).filter((item) => item.selectable).map((item) => item.itemId);
  }, [enabledSources]);

  const dependencySummary = useMemo( // 实时分析已选路由组的依赖账号完整性与高亮集合
    () => computeRoutingGroupDependencyHints(selectedIds, allItems),
    [allItems, selectedIds],
  );

  const activeSourceError = useMemo(() => { // 获取当前选中来源或全部来源中的格式化报错提示（含 INVALID_SOURCE_PATH）
    if (activeSourceId === "all") {
      const errSources = sources.filter((s) => s.status === "error" || s.errorMessage || s.errorCode);
      if (errSources.length === 0) return null;
      return errSources.map((s) => formatImportSourceError(s)).join("；");
    }
    const found = sources.find((s) => s.sourceId === activeSourceId);
    if (found && (found.status === "error" || found.errorMessage || found.errorCode)) {
      return formatImportSourceError(found);
    }
    return null;
  }, [activeSourceId, sources]);

  const toggleItem = useCallback( // 切换单个条目的勾选状态（自动处理 routing_group 依赖联动与取消依赖冲突提示）
    (item: ImportPreviewItem) => {
      if (!item.selectable || applying) return;
      const outcome = toggleImportItemSelection({
        item,
        selectedIds,
        allItems,
      });
      setSelectedIds(outcome.nextSelectedIds);

      if (outcome.dependentGroupConflictNotice) {
        setDependencyNotice(outcome.dependentGroupConflictNotice);
        return;
      }

      const hints: string[] = [];
      if (outcome.autoSelectedDependencies.length > 0) {
        hints.push(
          `已为路由组「${item.safeName}」自动勾选同批依赖账号：${outcome.autoSelectedDependencies
            .map((d) => d.safeName)
            .join("、")}`,
        );
      }
      if (outcome.ambiguousCandidateGroups.length > 0) {
        for (const group of outcome.ambiguousCandidateGroups) {
          hints.push(
            `路由组「${item.safeName}」存在多个候选账号（${group.map((d) => d.safeName).join("、")}），未自动全勾，请仅勾选 1 个目标账号`,
          );
        }
      }
      if (outcome.missingOrUnselectableDependencies.length > 0) {
        hints.push(
          `存在冲突或不可选依赖账号：${outcome.missingOrUnselectableDependencies
            .map((d) => d.safeName)
            .join("、")}`,
        );
      }
      if (outcome.missingUnknownDepIds.length > 0) {
        hints.push(`扫描列表未检出依赖：${outcome.missingUnknownDepIds.join("、")}`);
      }
      setDependencyNotice(hints.length > 0 ? hints.join("；") : null);
    },
    [allItems, applying, selectedIds],
  );

  const handleSelectAllVisible = useCallback(() => { // 全选当前可见范围的可导入条目并自动补齐选中路由组依赖
    setSelectedIds((prev) =>
      selectAllVisibleImportItems({
        visibleItems,
        selectedIds: prev,
        allItems,
      }),
    );
    setDependencyNotice(null);
  }, [allItems, visibleItems]);

  const handleClearVisible = useCallback(() => { // 取消当前可见范围的勾选
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const item of visibleItems) {
        next.delete(item.itemId);
      }
      return next;
    });
    setDependencyNotice(null);
  }, [visibleItems]);

  const handleSyncMissingDependencies = useCallback(() => { // 一键补选所有已选路由组缺失的同批可选依赖账号
    if (applying) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const alert of dependencySummary.alerts) {
        for (const dep of alert.unselectedSelectableDeps) {
          if (dep.selectable && dep.status !== "existing") {
            next.add(dep.itemId);
          }
        }
      }
      return next;
    });
    setDependencyNotice(null);
  }, [applying, dependencySummary.alerts]);

  const handleConfirmApply = useCallback(async () => { // 显式确认提交所选条目（提交中禁连点，完整展示新返回码与回滚告警）
    if (!previewToken || selectedIds.size === 0) return;
    const operation = operations.begin("apply");
    if (!operation) return;
    setApplying(true);
    setErrorMessage(null);
    setErrorTone("danger");
    setNeedsRescan(false);
    setRollbackWarnings([]);

    try {
      const res = await applyImport({
        previewToken,
        itemIds: [...selectedIds],
      });
      if (res.ok && res.summary.imported > 0) onImported();
      if (!operations.isCurrent(operation)) return;

      if (!res.ok) {
        const formatted = formatImportApplyBatchError({
          code: res.code,
          message: res.message,
          invalidItemIds: res.invalidItemIds,
        });
        setErrorTone(formatted.tone);
        setErrorMessage(formatted.bannerMessage);
        setNeedsRescan(formatted.requiresRescan);
        setRollbackWarnings(formatRollbackWarnings(res.rollbackWarnings));
        return; // 失败保留当前 selectedIds 勾选，便于重试或重新扫描
      }

      setApplySummary({
        summary: res.summary,
        bySource: res.bySource,
        results: res.results,
      });
      setWizardStep(3); // 导入完成后自动高亮 Step 3 结果报告视图
      setRollbackWarnings(formatRollbackWarnings(res.rollbackWarnings));

      if (res.summary.stale > 0) {
        setNeedsRescan(true);
        setErrorTone("danger");
        setErrorMessage(
          `有 ${res.summary.stale} 项源配置在预览后发生漂移（SOURCE_DRIFT），请点击「重新扫描」后再次提交。`,
        );
      }

      // 仅取消已处理（imported/existing/conflict/unsupported）的条目，保留 stale/failed 项方便重试
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const itemRes of res.results) {
          if (itemRes.outcome !== "stale" && itemRes.outcome !== "failed") {
            next.delete(itemRes.itemId);
          }
        }
        return next;
      });
    } catch (err) {
      if (!operations.isCurrent(operation)) return;
      setErrorTone("danger");
      setErrorMessage(err instanceof Error ? err.message : "提交导入请求失败，已保留当前勾选，可重试。");
    } finally {
      if (operations.isCurrent(operation)) {
        operations.finish(operation);
        setApplying(false);
      }
    }
  }, [applyImport, onImported, operations, previewToken, selectedIds]);

  const selectedCount = selectedIds.size;
  const canSubmit = !applying && !previewing && Boolean(previewToken) && selectedCount > 0;
  const errorColor = resolveThemeToneColor(theme, errorTone);
  const hasActiveFilter =
    activeSourceId !== "all" || activeKind !== "all" || searchQuery.trim().length > 0 || disabledSourceIds.size > 0;

  const renderImportItemRow = (item: ImportPreviewItem, isLast: boolean) => { // 统一渲染单条导入候选项（兼容按来源分组与平铺模式）
    const checked = selectedIds.has(item.itemId);
    const statusMeta = getImportPreviewStatusMeta(item.status);
    const secretMeta = formatImportSecretStatusMeta(item.secretStatus);
    const skipLabel = formatImportSkipCodeLabel(item.skipCode);
    const isHighlightedDep = dependencySummary.highlightedMissingDepIds.has(item.itemId);
    const isAmbiguousDep = dependencySummary.ambiguousCandidateIds.has(item.itemId);
    const isUnresolvedGroup = dependencySummary.unresolvedGroupIds.has(item.itemId);
    const compactMetadata =
      item.kind === "provider" ? formatQuickImportModelMetadata(item.modelMetadata) : null;

    return (
      <Pressable
        key={item.itemId}
        testID={`pcc-import-item-${item.itemId}`}
        accessibilityRole="checkbox"
        accessibilityState={{ checked, disabled: !item.selectable || applying }}
        disabled={!item.selectable || applying}
        onPress={() => toggleItem(item)}
        style={({ pressed }) => [
          modalStyles.itemRow,
          {
            borderBottomWidth: isLast ? 0 : 1,
            borderBottomColor: derived.borderSubtle,
            borderLeftWidth: isHighlightedDep ? 3 : 0,
            borderLeftColor: isHighlightedDep ? theme.colors.statusWarning : "transparent",
            backgroundColor: isHighlightedDep
              ? derived.tintWarning
              : pressed && item.selectable
                ? derived.surfaceHover
                : checked
                  ? derived.surfaceSelected
                  : derived.surfaceCard,
            opacity: item.selectable ? 1 : 0.72,
          },
        ]}
      >
        <Icon
          name={checked ? "CheckSquare" : "Square"}
          size={16}
          color={
            !item.selectable
              ? theme.colors.foregroundMuted
              : checked
                ? theme.colors.accent
                : theme.colors.foregroundMuted
          }
        />
        <View style={modalStyles.itemBody}>
          <View style={modalStyles.itemHeader}>
            <Text style={[modalStyles.itemTitle, { color: theme.colors.foreground }]}>
              {item.safeName} · {item.transportOrProtocol.toUpperCase()}
            </Text>

            <View style={modalStyles.itemBadgeRow}>
              <View
                testID={`pcc-import-item-kind-${item.kind}`}
                style={[modalStyles.kindTag, { backgroundColor: theme.colors.surface2 }]}
              >
                <Text style={[modalStyles.kindTagText, { color: theme.colors.foregroundMuted }]}>
                  {getImportItemKindLabel(item.kind)}
                </Text>
              </View>

              {secretMeta && (
                <StatusPill
                  theme={theme}
                  testID={`pcc-import-item-secret-${item.itemId}`}
                  label={secretMeta.label}
                  tone={secretMeta.tone}
                  showDot={false}
                />
              )}

              {isHighlightedDep && (
                <StatusPill
                  theme={theme}
                  testID={`pcc-import-item-dep-highlight-${item.itemId}`}
                  label={isAmbiguousDep ? "候选多选一（仅勾 1 项）" : "路由组依赖"}
                  tone="warning"
                  showDot={false}
                />
              )}

              {isUnresolvedGroup && (
                <StatusPill
                  theme={theme}
                  testID={`pcc-import-item-dep-unresolved-${item.itemId}`}
                  label="依赖未就绪"
                  tone="warning"
                  showDot={false}
                />
              )}

              <StatusPill
                theme={theme}
                label={statusMeta.label}
                tone={statusMeta.tone}
                showDot={false}
              />
            </View>
          </View>

          <Text style={[modalStyles.sourceMeta, { color: theme.colors.foregroundMuted }]}>
            来源：{item.sourceId}
            {item.endpointHint ? ` · ${item.endpointHint}` : ""}
            {item.detailNote ? ` · ${item.detailNote}` : ""}
            {item.kind === "routing_group" && item.dependencyIds?.length
              ? ` · 依赖账号 ${item.dependencyIds.length} 项`
              : ""}
          </Text>

          {skipLabel && (
            <Text
              testID={`pcc-import-item-skip-${item.itemId}`}
              style={[modalStyles.sourceMeta, { color: theme.colors.statusWarning }]}
            >
              跳过原因：{skipLabel}
            </Text>
          )}

          {compactMetadata && (
            <Text
              testID={`pcc-import-item-metadata-${item.itemId}`}
              style={[modalStyles.sourceMeta, { color: theme.colors.foregroundMuted }]}
            >
              模型元数据：{compactMetadata}
            </Text>
          )}
        </View>
      </Pressable>
    );
  };

  return (
    <Modal
      title="从本地工具导入配置"
      icon={<Icon name="Download" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) requestClose();
      }}
    >
      <Modal.Content
        scrollable={false}
        style={[modalStyles.modalContent, { backgroundColor: theme.colors.surface0 }]}
      >
        <View
          testID="pcc-quick-import-modal"
          {...(Platform.OS === "web"
            ? ((compact
                ? { role: "dialog", "aria-modal": true, tabIndex: -1 }
                : { tabIndex: -1 }) as Record<string, unknown>)
            : undefined)}
          style={[modalStyles.flexRoot, { backgroundColor: theme.colors.surface0 }]}
        >
          {/* 1. 固定顶部：3 步状态向导条 + Step 2 搜索框与分类分段器 */}
          <View style={[modalStyles.headerFixed, { borderBottomColor: derived.borderSubtle }]}>
            <QuickImportStepper
              theme={theme}
              activeStep={wizardStep}
              hasResult={Boolean(applySummary)}
              enabledSourceCount={enabledSources.length}
              totalSourceCount={sources.length}
              selectedItemCount={selectedCount}
              onSelectStep={(nextStep) => setWizardStep(nextStep)}
            />

            <Text style={[modalStyles.subTitle, { color: theme.colors.foregroundMuted }]}>
              只读扫描本机配置文件，确认后写入控制中心（新导入 MCP 默认禁用，静态凭据不回传明文或掩码）。
            </Text>

            {/* Step 2 快捷检索与分类筛选栏（默认打开即展示，保障 E2E 零破坏） */}
            {wizardStep === 2 && (
              <>
                <View
                  style={[
                    modalStyles.searchBox,
                    {
                      borderColor: derived.borderSubtle,
                      backgroundColor: derived.surfaceCard,
                    },
                  ]}
                >
                  <Icon name="Search" size={14} color={theme.colors.foregroundMuted} />
                  <TextInput
                    testID="pcc-import-search-input"
                    value={searchQuery}
                    onChangeText={setSearchQuery}
                    placeholder="搜索名称、来源、协议、模型、命令或 URL…"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[modalStyles.searchInput, { color: theme.colors.foreground }]}
                  />
                  {searchQuery.length > 0 && (
                    <IconActionButton
                      theme={theme}
                      icon="X"
                      size={13}
                      accessibilityLabel="清空搜索"
                      onPress={() => setSearchQuery("")}
                      testID="pcc-import-search-clear-btn"
                    />
                  )}
                </View>

                <View style={modalStyles.toolbarRow}>
                  <SegmentedControl
                    theme={theme}
                    compact={compact}
                    testID="pcc-import-kind-filter"
                    style={modalStyles.toolbarFilter}
                    value={activeKind}
                    onChange={setActiveKind}
                    items={IMPORT_KIND_FILTER_OPTIONS.map(([kind, label]) => ({
                      value: kind,
                      label,
                      count: kindCounts[kind],
                      testID: `pcc-import-kind-${kind}`,
                    }))}
                  />

                  <View style={modalStyles.actionRow}>
                    <Pressable
                      testID="pcc-import-group-by-source-toggle"
                      accessibilityRole="switch"
                      accessibilityState={{ checked: groupBySource }}
                      onPress={() => setGroupBySource((prev) => !prev)}
                      style={({ pressed }) => [
                        modalStyles.softChipBtn,
                        {
                          borderColor: groupBySource ? theme.colors.accent : derived.borderSubtle,
                          backgroundColor: groupBySource ? derived.tintAccent : derived.surfaceCard,
                          opacity: pressed ? 0.8 : 1,
                        },
                      ]}
                    >
                      <Icon
                        name="Layers"
                        size={12}
                        color={groupBySource ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <Text
                        style={[
                          modalStyles.chipText,
                          { color: groupBySource ? theme.colors.accent : theme.colors.foreground },
                        ]}
                      >
                        按来源分组
                      </Text>
                    </Pressable>
                    {groupBySource && sourceGroups.length > 0 && (
                      <Pressable
                        testID="pcc-import-toggle-all-groups-btn"
                        accessibilityRole="button"
                        onPress={() =>
                          setCollapsedSourceIds((prev) => toggleAllSourceGroupsCollapsed(sourceGroups, prev))
                        }
                        style={({ pressed }) => [
                          modalStyles.softChipBtn,
                          {
                            borderColor: derived.borderSubtle,
                            backgroundColor: derived.surfaceCard,
                            opacity: pressed ? 0.8 : 1,
                          },
                        ]}
                      >
                        <Text style={[modalStyles.chipText, { color: theme.colors.foregroundMuted }]}>
                          {allGroupsCollapsed ? "全部展开" : "全部折叠"}
                        </Text>
                      </Pressable>
                    )}
                    <Pressable
                      testID="pcc-import-select-all-btn"
                      accessibilityRole="button"
                      disabled={previewing || applying}
                      onPress={handleSelectAllVisible}
                      style={({ pressed }) => [
                        modalStyles.softChipBtn,
                        {
                          borderColor: derived.borderSubtle,
                          backgroundColor: derived.surfaceCard,
                          opacity: previewing || applying ? 0.5 : pressed ? 0.8 : 1,
                        },
                      ]}
                    >
                      <Text style={[modalStyles.chipText, { color: theme.colors.foreground }]}>全选可导入</Text>
                    </Pressable>
                    <Pressable
                      testID="pcc-import-clear-all-btn"
                      accessibilityRole="button"
                      disabled={previewing || applying}
                      onPress={handleClearVisible}
                      style={({ pressed }) => [
                        modalStyles.softChipBtn,
                        {
                          borderColor: derived.borderSubtle,
                          backgroundColor: derived.surfaceCard,
                          opacity: previewing || applying ? 0.5 : pressed ? 0.8 : 1,
                        },
                      ]}
                    >
                      <Text style={[modalStyles.chipText, { color: theme.colors.foregroundMuted }]}>清空</Text>
                    </Pressable>
                    <Pressable
                      testID="pcc-import-rescan-btn"
                      accessibilityRole="button"
                      disabled={previewing || applying}
                      onPress={() => {
                        void runPreview();
                      }}
                      style={({ pressed }) => [
                        modalStyles.softChipBtn,
                        {
                          borderColor: derived.borderSubtle,
                          backgroundColor: derived.surfaceCard,
                          opacity: previewing || applying ? 0.5 : pressed ? 0.8 : 1,
                        },
                      ]}
                    >
                      <Icon name="RefreshCw" size={12} color={theme.colors.foreground} />
                      <Text style={[modalStyles.chipText, { color: theme.colors.foreground }]}>
                        {previewing ? "扫描中..." : "重新扫描"}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              </>
            )}
          </View>

          {/* 2. 唯一 Flex 滚动主体（无固定 maxHeight 双滚） */}
          <ScrollView
            testID="pcc-import-scroll"
            style={modalStyles.scrollArea}
            contentContainerStyle={modalStyles.scrollContent}
          >
            {/* Step 1：8 来源卡片开关与发现计数总览 */}
            {wizardStep === 1 && (
              previewing && sources.length === 0 ? (
                <View style={{ gap: PCC_SPACING.sm }}>
                  <Text style={[modalStyles.subTitle, { color: theme.colors.foregroundMuted }]}>
                    正在只读扫描本机各工具配置...
                  </Text>
                  <LoadingSkeleton theme={theme} cardCount={3} compact={compact} />
                </View>
              ) : (
                <QuickImportSourceStepPanel
                  theme={theme}
                  compact={compact}
                  sources={sources}
                  disabledSourceIds={disabledSourceIds}
                  selectedIds={selectedIds}
                  onToggleSourceEnabled={(sourceId) => {
                    const isDisabling = !disabledSourceIds.has(sourceId);
                    setDisabledSourceIds((prev) => toggleDisabledImportSource(prev, sourceId));
                    if (isDisabling) {
                      const src = sources.find((s) => s.sourceId === sourceId);
                      if (src && src.items.length > 0) {
                        const removedIds = new Set(src.items.map((it) => it.itemId));
                        setSelectedIds((prev) => {
                          let changed = false;
                          const next = new Set(prev);
                          for (const id of removedIds) {
                            if (next.delete(id)) changed = true;
                          }
                          return changed ? next : prev;
                        });
                        setDependencyNotice(null);
                      }
                      if (activeSourceId === sourceId) {
                        setActiveSourceId("all");
                      }
                    }
                  }}
                  onEnableAllSources={() => setDisabledSourceIds(new Set())}
                  onFocusSourceInStep2={(sourceId) => {
                    setActiveSourceId(sourceId);
                    setWizardStep(2);
                  }}
                  onProceedToStep2={() => setWizardStep(2)}
                />
              )
            )}

            {/* Step 2：快捷来源筛选 + 依赖联动告警 + 按来源分组折叠候选列表 */}
            {wizardStep === 2 && (
              <>
                <View style={{ gap: PCC_SPACING.sm }}>
                  <View style={modalStyles.sectionHeader}>
                    <Text style={[modalStyles.sectionTitle, { color: theme.colors.foreground }]}>
                      来源工具
                    </Text>
                    <View style={modalStyles.actionRow}>
                      <Pressable
                        testID="pcc-import-source-all"
                        accessibilityRole="button"
                        accessibilityState={{ selected: activeSourceId === "all" }}
                        onPress={() => setActiveSourceId("all")}
                        style={({ pressed }) => [
                          modalStyles.softChipBtn,
                          {
                            borderColor: activeSourceId === "all" ? theme.colors.accent : derived.borderSubtle,
                            backgroundColor: activeSourceId === "all" ? derived.tintAccent : derived.surfaceCard,
                            opacity: pressed ? 0.8 : 1,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            modalStyles.chipText,
                            { color: activeSourceId === "all" ? theme.colors.accent : theme.colors.foreground },
                          ]}
                        >
                          全部来源 ({selectableItemIds.length} 可选)
                        </Text>
                      </Pressable>
                      <Pressable
                        testID="pcc-import-open-step1-btn"
                        accessibilityRole="button"
                        onPress={() => setWizardStep(1)}
                        style={({ pressed }) => [
                          modalStyles.softChipBtn,
                          {
                            borderColor: derived.borderSubtle,
                            backgroundColor: derived.surfaceCard,
                            opacity: pressed ? 0.8 : 1,
                          },
                        ]}
                      >
                        <Text style={[modalStyles.chipText, { color: theme.colors.accent }]}>
                          管理来源 ({enabledSources.length}/{sources.length})
                        </Text>
                      </Pressable>
                    </View>
                  </View>

                  {enabledSources.length > 0 && (
                    <View style={modalStyles.sourceGrid}>
                      {enabledSources.map((src) => {
                        const selected = activeSourceId === src.sourceId;
                        const checkedInSrc = src.items.filter((it) => selectedIds.has(it.itemId)).length;
                        const countLabel =
                          src.status === "error"
                            ? "读取失败"
                            : src.status === "missing"
                              ? "未检测到"
                              : `${src.items.length} 项${checkedInSrc > 0 ? ` · 已选 ${checkedInSrc}` : ""}`;
                        const statusColor =
                          src.status === "error"
                            ? theme.colors.statusDanger
                            : theme.colors.foregroundMuted;

                        return (
                          <Pressable
                            key={src.sourceId}
                            testID={`pcc-import-source-${src.sourceId}`}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            onPress={() => setActiveSourceId((prev) => (prev === src.sourceId ? "all" : src.sourceId))}
                            style={({ pressed }) => [
                              modalStyles.sourceCard,
                              compact ? modalStyles.sourceCardCompact : null,
                              {
                                borderColor: selected
                                  ? theme.colors.accent
                                  : src.status === "error"
                                    ? theme.colors.statusDanger
                                    : derived.borderSubtle,
                                backgroundColor: selected ? derived.tintAccent : derived.surfaceCard,
                                opacity: pressed ? 0.84 : 1,
                              },
                            ]}
                          >
                            <Text
                              numberOfLines={1}
                              style={[
                                modalStyles.sourceName,
                                { color: selected ? theme.colors.accent : theme.colors.foreground },
                              ]}
                            >
                              {src.displayName}
                            </Text>
                            <Text numberOfLines={1} style={[modalStyles.sourceMeta, { color: statusColor }]}>
                              {src.fileDisplayHint} · {countLabel}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  )}
                </View>

                {/* 单源读取失败提示（含 INVALID_SOURCE_PATH，不阻塞其余可用来源） */}
                {activeSourceError && (
                  <View
                    testID="pcc-import-source-error"
                    accessibilityRole="alert"
                    style={[
                      modalStyles.noticeBox,
                      { borderLeftColor: theme.colors.statusDanger, backgroundColor: derived.tintDanger },
                    ]}
                  >
                    <Icon name="AlertTriangle" size={15} color={theme.colors.statusDanger} />
                    <Text style={[modalStyles.noticeText, { color: theme.colors.statusDanger }]}>
                      {activeSourceError}（其他可用来源仍可正常勾选导入）
                    </Text>
                  </View>
                )}

                {/* 路由组依赖联动与缺失告警条 */}
                {(dependencyNotice || dependencySummary.alerts.length > 0) && (
                  <View
                    testID="pcc-import-dependency-banner"
                    style={[
                      modalStyles.noticeBox,
                      {
                        borderLeftColor:
                          dependencySummary.alerts.length > 0 ? theme.colors.statusWarning : theme.colors.accent,
                        backgroundColor:
                          dependencySummary.alerts.length > 0 ? derived.tintWarning : derived.tintAccent,
                      },
                    ]}
                  >
                    <Icon
                      name={dependencySummary.alerts.length > 0 ? "AlertTriangle" : "Link"}
                      size={15}
                      color={dependencySummary.alerts.length > 0 ? theme.colors.statusWarning : theme.colors.accent}
                    />
                    <View style={modalStyles.noticeBody}>
                      {dependencyNotice && (
                        <Text
                          testID="pcc-import-dependency-notice"
                          style={[modalStyles.noticeText, { color: theme.colors.foreground }]}
                        >
                          {dependencyNotice}
                        </Text>
                      )}
                      {dependencySummary.alerts.map((alert) => (
                        <Text
                          key={alert.groupItemId}
                          testID={`pcc-import-dependency-alert-${alert.groupItemId}`}
                          style={[modalStyles.sourceMeta, { color: theme.colors.statusWarning }]}
                        >
                          • {alert.message}
                        </Text>
                      ))}
                      {dependencySummary.canAutoSyncCount > 0 && (
                        <View style={modalStyles.actionRow}>
                          <Pressable
                            testID="pcc-import-sync-deps-btn"
                            accessibilityRole="button"
                            disabled={applying}
                            onPress={handleSyncMissingDependencies}
                            style={({ pressed }) => [
                              modalStyles.softChipBtn,
                              {
                                borderColor: theme.colors.statusWarning,
                                backgroundColor: derived.surfaceCard,
                                opacity: applying ? 0.5 : pressed ? 0.8 : 1,
                              },
                            ]}
                          >
                            <Text style={[modalStyles.chipText, { color: theme.colors.statusWarning }]}>
                              一键同步勾选依赖 ({dependencySummary.canAutoSyncCount})
                            </Text>
                          </Pressable>
                        </View>
                      )}
                    </View>
                  </View>
                )}

                {/* 候选条目列表主体（支持按来源分组折叠或平铺展示） */}
                {previewing && sources.length === 0 ? (
                  <View style={{ gap: PCC_SPACING.sm }}>
                    <Text style={[modalStyles.subTitle, { color: theme.colors.foregroundMuted }]}>
                      正在只读扫描本机各工具配置...
                    </Text>
                    <LoadingSkeleton theme={theme} cardCount={3} compact={compact} />
                  </View>
                ) : visibleItems.length === 0 ? (
                  <EmptyState
                    theme={theme}
                    icon={hasActiveFilter ? "SearchX" : "Inbox"}
                    title={hasActiveFilter ? "未匹配到符合条件的条目" : "未检出可导入配置"}
                    description={
                      hasActiveFilter
                        ? "请调整关键词、来源工具或分类筛选后重试。"
                        : "当前未在本机受支持工具中发现可导入的 Provider、MCP 或路由组条目。"
                    }
                    actionLabel={hasActiveFilter ? "重置筛选" : undefined}
                    onAction={
                      hasActiveFilter
                        ? () => {
                            setDisabledSourceIds(new Set());
                            setActiveSourceId("all");
                            setActiveKind("all");
                            setSearchQuery("");
                          }
                        : undefined
                    }
                  />
                ) : groupBySource ? (
                  <View style={{ gap: PCC_SPACING.sm }}>
                    {sourceGroups.map((group) => {
                      const isCollapsed = collapsedSourceIds.has(group.sourceId);
                      return (
                        <View
                          key={group.sourceId}
                          testID={`pcc-import-group-${group.sourceId}`}
                          style={[
                            modalStyles.listCard,
                            {
                              borderColor: derived.borderSubtle,
                              backgroundColor: derived.surfaceCard,
                            },
                          ]}
                        >
                          <QuickImportSourceGroupHeader
                            theme={theme}
                            group={group}
                            collapsed={isCollapsed}
                            onToggleCollapse={(sid) =>
                              setCollapsedSourceIds((prev) => toggleCollapsedSourceGroup(prev, sid))
                            }
                          />
                          {!isCollapsed &&
                            group.items.map((item, idx) =>
                              renderImportItemRow(item, idx === group.items.length - 1),
                            )}
                        </View>
                      );
                    })}
                  </View>
                ) : (
                  <View
                    style={[
                      modalStyles.listCard,
                      {
                        borderColor: derived.borderSubtle,
                        backgroundColor: derived.surfaceCard,
                      },
                    ]}
                  >
                    {visibleItems.map((item, idx) =>
                      renderImportItemRow(item, idx === visibleItems.length - 1),
                    )}
                  </View>
                )}

                {/* 只读安全提示 */}
                <View
                  style={[
                    modalStyles.noticeBox,
                    { borderLeftColor: theme.colors.accent, backgroundColor: derived.tintAccent },
                  ]}
                >
                  <Icon name="ShieldCheck" size={15} color={theme.colors.accent} />
                  <Text style={[modalStyles.noticeText, { color: theme.colors.foregroundMuted }]}>
                    当前为只读预览，尚未修改任何文件。确认后仅写入控制中心，源工具配置文件保持零修改。
                  </Text>
                </View>
              </>
            )}

            {/* 批级错误 / 过期 / 漂移 / UNKNOWN_ITEM_ID / APPLY_WRITE_FAILED 提示与重扫操作 */}
            {errorMessage && (
              <View
                testID="pcc-import-error-banner"
                accessibilityRole="alert"
                style={[
                  modalStyles.noticeBox,
                  {
                    borderLeftColor: errorColor,
                    backgroundColor: errorTone === "warning" ? derived.tintWarning : derived.tintDanger,
                  },
                ]}
              >
                <Icon name="AlertCircle" size={15} color={errorColor} />
                <Text style={[modalStyles.noticeText, { color: errorColor }]}>{errorMessage}</Text>
                {needsRescan && (
                  <Pressable
                    testID="pcc-import-stale-rescan-btn"
                    accessibilityRole="button"
                    onPress={() => {
                      setWizardStep(2);
                      void runPreview();
                    }}
                    style={({ pressed }) => [
                      modalStyles.softChipBtn,
                      {
                        borderColor: errorColor,
                        backgroundColor: derived.surfaceCard,
                        opacity: pressed ? 0.8 : 1,
                      },
                    ]}
                  >
                    <Text style={[modalStyles.chipText, { color: errorColor }]}>重新扫描</Text>
                  </Pressable>
                )}
              </View>
            )}

            {/* rollbackWarnings 补偿清理残余告警展示 */}
            {rollbackWarnings.length > 0 && (
              <View
                testID="pcc-import-rollback-warnings"
                accessibilityRole="alert"
                style={[
                  modalStyles.noticeBox,
                  { borderLeftColor: theme.colors.statusWarning, backgroundColor: derived.tintWarning },
                ]}
              >
                <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
                <View style={modalStyles.noticeBody}>
                  {rollbackWarnings.map((warning, idx) => (
                    <Text
                      key={`${idx}-${warning}`}
                      style={[modalStyles.noticeText, { color: theme.colors.statusWarning }]}
                    >
                      {warning}
                    </Text>
                  ))}
                </View>
              </View>
            )}

            {/* Step 3：提交结果按来源汇总及单条目新错误码报告区 */}
            {applySummary && (
              <View
                testID="pcc-import-result-banner"
                style={[
                  modalStyles.noticeBox,
                  {
                    borderLeftColor:
                      applySummary.summary.failed > 0 || applySummary.summary.stale > 0
                        ? theme.colors.statusWarning
                        : theme.colors.statusSuccess,
                    backgroundColor:
                      applySummary.summary.failed > 0 || applySummary.summary.stale > 0
                        ? derived.tintWarning
                        : derived.tintSuccess,
                  },
                ]}
              >
                <Icon
                  name={
                    applySummary.summary.failed > 0 || applySummary.summary.stale > 0
                      ? "AlertTriangle"
                      : "CheckCircle2"
                  }
                  size={15}
                  color={
                    applySummary.summary.failed > 0 || applySummary.summary.stale > 0
                      ? theme.colors.statusWarning
                      : theme.colors.statusSuccess
                  }
                />
                <View style={modalStyles.noticeBody}>
                  <Text style={[modalStyles.noticeText, { color: theme.colors.foreground }]}>
                    导入完成：新增 {applySummary.summary.imported} 项，已存在 {applySummary.summary.existing} 项，冲突跳过{" "}
                    {applySummary.summary.conflict} 项
                    {applySummary.summary.stale > 0 ? `，过期 ${applySummary.summary.stale} 项` : ""}
                    {applySummary.summary.failed > 0 ? `，失败 ${applySummary.summary.failed} 项` : ""}
                    {applySummary.bySource.length > 0
                      ? `（${applySummary.bySource.map((b) => `${b.displayName}: +${b.imported}`).join(" / ")}）`
                      : ""}
                  </Text>

                  {applySummary.results.some((r) => r.code || r.outcome !== "imported") && (
                    <View testID="pcc-import-item-results" style={modalStyles.resultList}>
                      {applySummary.results
                        .filter((r) => Boolean(r.code) || r.outcome !== "imported")
                        .map((r) => {
                          const codeLabel = formatImportApplyItemCode(r.code);
                          return (
                            <Text
                              key={r.itemId}
                              testID={`pcc-import-item-result-${r.itemId}`}
                              style={[
                                modalStyles.sourceMeta,
                                {
                                  color:
                                    r.outcome === "failed" || r.outcome === "stale"
                                      ? theme.colors.statusDanger
                                      : theme.colors.statusWarning,
                                },
                              ]}
                            >
                              • [{getApplyOutcomeLabel(r.outcome)}] {r.safeName}
                              {codeLabel ? `：${codeLabel}` : ""}
                              {r.message ? `（${r.message}）` : ""}
                            </Text>
                          );
                        })}
                    </View>
                  )}

                  {wizardStep === 3 && (
                    <View style={modalStyles.actionRow}>
                      <Pressable
                        testID="pcc-import-back-step2-btn"
                        accessibilityRole="button"
                        onPress={() => setWizardStep(2)}
                        style={({ pressed }) => [
                          modalStyles.softChipBtn,
                          {
                            borderColor: derived.borderStrong,
                            backgroundColor: derived.surfaceCard,
                            opacity: pressed ? 0.8 : 1,
                          },
                        ]}
                      >
                        <Text style={[modalStyles.chipText, { color: theme.colors.foreground }]}>
                          返回 ② 继续筛选或重试
                        </Text>
                      </Pressable>
                    </View>
                  )}
                </View>
              </View>
            )}
          </ScrollView>

          {/* 3. 固定底部操作栏 */}
          <View style={[modalStyles.footerFixed, { borderTopColor: derived.borderSubtle }]}>
            <Text style={[modalStyles.subTitle, { color: theme.colors.foregroundMuted }]}>
              已选 {selectedCount} 项
            </Text>
            <View style={modalStyles.actionRow}>
              <Pressable
                testID="pcc-import-cancel-btn"
                accessibilityRole="button"
                onPress={requestClose}
                style={({ pressed }) => [
                  modalStyles.secondaryBtn,
                  {
                    borderColor: derived.borderStrong,
                    backgroundColor: derived.surfaceCard,
                    opacity: pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Text style={[modalStyles.btnText, { color: theme.colors.foreground }]}>
                  {applySummary && selectedCount === 0 ? "完成" : "取消"}
                </Text>
              </Pressable>
              <Pressable
                testID="pcc-import-confirm-btn"
                accessibilityRole="button"
                accessibilityState={{ disabled: !canSubmit }}
                disabled={!canSubmit}
                onPress={() => {
                  void handleConfirmApply();
                }}
                style={({ pressed }) => [
                  modalStyles.primaryBtn,
                  {
                    backgroundColor: canSubmit ? theme.colors.accent : theme.colors.surface2,
                    opacity: !canSubmit ? 0.5 : pressed ? 0.84 : 1,
                  },
                ]}
              >
                <Icon
                  name="Check"
                  size={14}
                  color={canSubmit ? theme.colors.accentForeground : theme.colors.foregroundMuted}
                />
                <Text
                  style={[
                    modalStyles.btnText,
                    { color: canSubmit ? theme.colors.accentForeground : theme.colors.foregroundMuted },
                  ]}
                >
                  {applying ? "导入中..." : `确认导入 (${selectedCount} 项)`}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
