import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态与异步竞态守卫钩子
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native"; // 引入纯 React Native 组件（兼容无 DOM 环境）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题类型
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 钩子
import { Icon, Modal } from "@getpaseo/plugin/client/ui"; // 引入宿主统一 Modal 与 Lucide 图标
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
import { formatModelMetadataSummary } from "../tabs/providers/providerPresetHelpers"; // 复用行式逐模型元数据摘要格式化
import {
  IMPORT_KIND_FILTER_OPTIONS,
  collectAllImportItems,
  computeRoutingGroupDependencyHints,
  formatImportApplyBatchError,
  formatImportApplyItemCode,
  formatImportSecretStatusMeta,
  formatImportSkipCodeLabel,
  formatImportSourceError,
  formatRollbackWarnings,
  getImportItemKindLabel,
  getImportPreviewStatusMeta,
  selectAllVisibleImportItems,
  toggleImportItemSelection,
} from "./quick-import-helpers"; // 引入 QuickImportModal 纯逻辑辅助函数（路由组联动、凭据状态、跳过原因与新错误码）
import { createQuickImportOperations } from "./quick-import-operations"; // 用同步操作锁隔离旧回包与新会话
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_MODAL_BACKDROP_COLOR,
  PCC_RADIUS,
  PCC_SPACING,
  type SemanticTone,
  resolveThemeToneColor,
} from "./tokens"; // 引入全站共享设计 Token 与语义色解析器（零硬编码静态 hex）

// 改动原因：升级 QuickImportModal（T05b）：接入 tokens.ts 统一样式与全中文状态、扩展支持 routing_group（路由组）与 zcode 静态 Key 展示、secretStatus 零明文/零掩码指示、skipCode 中文说明、dependencyIds 依赖联动勾选/告警，以及 pcc.import.apply 新错误码与 rollbackWarnings 展示；影响范围：client/shell/QuickImportModal.tsx

export interface QuickImportModalProps { // 快速导入弹窗外部属性
  readonly open: boolean; // 弹窗显隐状态
  readonly theme: PluginTheme; // 宿主主题色板
  readonly compact: boolean; // 是否处于窄屏紧凑模式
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

const modalStyles = StyleSheet.create({ // 纯 RN 弹窗样式表（全量引用 tokens.ts 统一圆角/字号/间距）
  container: {
    gap: PCC_SPACING.md,
  },
  subTitle: {
    fontSize: PCC_FONT_SIZE.body,
    lineHeight: 17,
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
    minWidth: 136,
    flexGrow: 1,
    flexBasis: "30%",
  },
  sourceCardCompact: {
    flexBasis: "47%",
    minWidth: 120,
  },
  sourceName: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  sourceMeta: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 15,
  },
  chipButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.xs,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  chipText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  listBox: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
  },
  listBoxNativeScroll: {
    maxHeight: 280,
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
  },
  itemTitle: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    flexShrink: 1,
  },
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: PCC_RADIUS.badge,
    borderWidth: 1,
  },
  badgeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  noticeBox: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: PCC_SPACING.sm,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: 10,
  },
  noticeBody: {
    flex: 1,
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
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.xs,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  btn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 7,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  btnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});

type WebImportDialog = { // 仅在 Web 路径使用浏览器原生弹窗，原生构建无需 DOM typings
  showModal(): void;
  close(): void;
  ownerDocument: {
    querySelector(selector: string): { focus(options: { preventScroll: boolean }): void } | null;
  };
};

export function QuickImportModal({
  open,
  theme,
  compact,
  onImported,
  onClose,
}: QuickImportModalProps) {
  const fetchPreview = useRpc(importPreviewRpc); // 调用只读预览 RPC
  const applyImport = useRpc(importApplyRpc); // 调用写入确认 RPC

  const [operations] = useState(createQuickImportOperations); // 在同一组件生命周期复用同步门禁
  const closeRef = useRef(onClose); // 键盘监听通过引用调用最新的关闭回调
  closeRef.current = onClose;
  const isWeb = Platform.OS === "web"; // 浏览器使用顶层 dialog，移动端仍走宿主弹窗
  const webDialogRef = useRef(null);
  const requestClose = useCallback(() => { // 各关闭入口立即作废当前操作
    operations.setOpen(false);
    const dialog = webDialogRef.current as WebImportDialog | null;
    dialog?.close();
    dialog?.ownerDocument
      .querySelector('[data-testid="pcc-quick-import-btn"]')
      ?.focus({ preventScroll: true });
    closeRef.current();
  }, [operations]);

  const [previewing, setPreviewing] = useState(false); // 正在扫描来源
  const [applying, setApplying] = useState(false); // 正在提交导入（防连点）
  const [previewToken, setPreviewToken] = useState<string | null>(null); // 当前预览令牌
  const [sources, setSources] = useState<ImportSourcePreview[]>([]); // 来源分组预览列表
  const [activeSourceId, setActiveSourceId] = useState<ImportSourceId | "all">("all"); // 当前筛选来源
  const [activeKind, setActiveKind] = useState<ImportItemKind | "all">("all"); // 分类视图筛选（含 routing_group）
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set()); // 跨来源勾选的条目 ID 集合
  const [dependencyNotice, setDependencyNotice] = useState<string | null>(null); // 路由组依赖联动操作提示
  const [errorMessage, setErrorMessage] = useState<string | null>(null); // 错误或过期提示
  const [errorTone, setErrorTone] = useState<SemanticTone>("danger"); // 错误横幅语义色调
  const [needsRescan, setNeedsRescan] = useState(false); // 是否命中过期或漂移提示
  const [rollbackWarnings, setRollbackWarnings] = useState<string[]>([]); // 失败补偿或回滚告警列表
  const [applySummary, setApplySummary] = useState<ApplyOutcomeSummary | null>(null); // 最近一次提交结果汇总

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
  useLayoutEffect(() => { // 与显隐同步切换会话，卸载立即作废在途回包
    operations.setOpen(open);
    if (!open) return;
    setActiveSourceId("all");
    setActiveKind("all");
    setApplying(false);
    setSources([]);
    setSelectedIds(new Set());
    setDependencyNotice(null);
    setErrorMessage(null);
    setNeedsRescan(false);
    setRollbackWarnings([]);
    setApplySummary(null);
    void runPreviewRef.current();
    return () => operations.setOpen(false);
  }, [open, operations]);

  useLayoutEffect(() => { // 浏览器顶层 dialog 负责遮罩、焦点转移与关闭还焦
    const dialog = webDialogRef.current as WebImportDialog | null;
    if (!open || !dialog) return;
    dialog.ownerDocument
      .querySelector('[data-testid="pcc-quick-import-btn"]')
      ?.focus({ preventScroll: true });
    dialog.showModal();
    return () => dialog.close();
  }, [open]);

  const allItems = useMemo(() => collectAllImportItems(sources), [sources]); // 展平全部来源下条目供依赖联动检索

  const visibleItems = useMemo(() => { // 根据来源与分类筛选提取当前展示条目列表
    const out: ImportPreviewItem[] = [];
    for (const src of sources) {
      if (activeSourceId !== "all" && src.sourceId !== activeSourceId) continue;
      for (const item of src.items) {
        if (activeKind === "all" || item.kind === activeKind) out.push(item);
      }
    }
    return out;
  }, [activeKind, activeSourceId, sources]);

  const selectableItemIds = useMemo(() => { // 计算全部可选条目 ID 集合
    return allItems.filter((item) => item.selectable).map((item) => item.itemId);
  }, [allItems]);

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

  const PreviewList = isWeb ? View : ScrollView;
  const title = "从本地工具导入配置";
  const content = (
    <View style={modalStyles.container}>
      <Text style={[modalStyles.subTitle, { color: theme.colors.foregroundMuted }]}>
        只读扫描本机配置文件，确认后写入 Paseo 控制中心（新导入 MCP 默认保存为禁用态，静态凭据不回传明文或掩码）。
      </Text>

      {/* 1. 选择来源工具 */}
      <View style={modalStyles.sectionHeader}>
        <Text style={[modalStyles.sectionTitle, { color: theme.colors.foreground }]}>
          1. 选择来源工具
        </Text>
        <View style={modalStyles.actionRow}>
          <Pressable
            testID="pcc-import-source-all"
            accessibilityRole="button"
            accessibilityState={{ selected: activeSourceId === "all" }}
            onPress={() => setActiveSourceId("all")}
            style={[
              modalStyles.chipButton,
              {
                borderColor: activeSourceId === "all" ? theme.colors.accent : theme.colors.border,
                backgroundColor: activeSourceId === "all" ? theme.colors.surface2 : theme.colors.surface1,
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
            testID="pcc-import-rescan-btn"
            accessibilityRole="button"
            disabled={previewing || applying}
            onPress={() => {
              void runPreview();
            }}
            style={[
              modalStyles.chipButton,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Icon name="RefreshCw" size={12} color={theme.colors.foreground} />
            <Text style={[modalStyles.chipText, { color: theme.colors.foreground }]}>
              {previewing ? "扫描中..." : "重新扫描"}
            </Text>
          </Pressable>
        </View>
      </View>

      <View style={modalStyles.sourceGrid}>
        {sources.map((src) => {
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
              : src.status === "missing"
                ? theme.colors.foregroundMuted
                : theme.colors.foreground;

          return (
            <Pressable
              key={src.sourceId}
              testID={`pcc-import-source-${src.sourceId}`}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              onPress={() => setActiveSourceId((prev) => (prev === src.sourceId ? "all" : src.sourceId))}
              style={[
                modalStyles.sourceCard,
                compact ? modalStyles.sourceCardCompact : null,
                {
                  borderColor: selected
                    ? theme.colors.accent
                    : src.status === "error"
                      ? theme.colors.statusDanger
                      : theme.colors.border,
                  backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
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

      {/* 单源读取失败提示（含 INVALID_SOURCE_PATH，不阻塞其余可用来源） */}
      {activeSourceError && (
        <View
          testID="pcc-import-source-error"
          accessibilityRole="alert"
          style={[
            modalStyles.noticeBox,
            { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
          ]}
        >
          <Icon name="AlertTriangle" size={15} color={theme.colors.statusDanger} />
          <Text style={[modalStyles.noticeText, { color: theme.colors.statusDanger }]}>
            {activeSourceError}（其他可用来源仍可正常勾选导入）
          </Text>
        </View>
      )}

      {/* 2. 检出内容预览与四类筛选胶囊（全部 / MCP / Provider / 路由组） */}
      <View style={modalStyles.sectionHeader}>
        <Text style={[modalStyles.sectionTitle, { color: theme.colors.foreground }]}>
          2. 检出内容预览
        </Text>
        <View style={modalStyles.actionRow}>
          <Pressable
            testID="pcc-import-select-all-btn"
            accessibilityRole="button"
            disabled={previewing || applying}
            onPress={handleSelectAllVisible}
            style={[
              modalStyles.chipButton,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Text style={[modalStyles.chipText, { color: theme.colors.foreground }]}>全选可导入</Text>
          </Pressable>
          <Pressable
            testID="pcc-import-clear-all-btn"
            accessibilityRole="button"
            disabled={previewing || applying}
            onPress={handleClearVisible}
            style={[
              modalStyles.chipButton,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Text style={[modalStyles.chipText, { color: theme.colors.foregroundMuted }]}>清空</Text>
          </Pressable>
        </View>
      </View>

      <View style={modalStyles.actionRow}>
        {IMPORT_KIND_FILTER_OPTIONS.map(([kind, label]) => (
          <Pressable
            key={kind}
            testID={`pcc-import-kind-${kind}`}
            accessibilityRole="button"
            accessibilityState={{ selected: activeKind === kind }}
            onPress={() => setActiveKind(kind)}
            style={[
              modalStyles.chipButton,
              {
                borderColor: activeKind === kind ? theme.colors.accent : theme.colors.border,
                backgroundColor: activeKind === kind ? theme.colors.surface2 : theme.colors.surface1,
              },
            ]}
          >
            <Text
              style={[
                modalStyles.chipText,
                { color: activeKind === kind ? theme.colors.accent : theme.colors.foreground },
              ]}
            >
              {label}
            </Text>
          </Pressable>
        ))}
      </View>

      {/* 路由组依赖联动与缺失告警条 */}
      {(dependencyNotice || dependencySummary.alerts.length > 0) && (
        <View
          testID="pcc-import-dependency-banner"
          style={[
            modalStyles.noticeBox,
            {
              borderColor:
                dependencySummary.alerts.length > 0 ? theme.colors.statusWarning : theme.colors.accent,
              backgroundColor: theme.colors.surface2,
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
                  style={[
                    modalStyles.chipButton,
                    { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface1 },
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

      <PreviewList
        style={[
          modalStyles.listBox,
          isWeb ? { overflow: "hidden" } : modalStyles.listBoxNativeScroll,
          {
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          },
        ]}
      >
        {previewing && sources.length === 0 ? (
          <View style={{ padding: PCC_SPACING.lg }}>
            <Text style={[modalStyles.subTitle, { color: theme.colors.foregroundMuted }]}>
              正在只读扫描本机各工具配置...
            </Text>
          </View>
        ) : visibleItems.length === 0 ? (
          <View style={{ padding: PCC_SPACING.lg }}>
            <Text style={[modalStyles.subTitle, { color: theme.colors.foregroundMuted }]}>
              当前筛选条件下未检出可预览的条目。
            </Text>
          </View>
        ) : (
          visibleItems.map((item) => {
            const checked = selectedIds.has(item.itemId);
            const statusMeta = getImportPreviewStatusMeta(item.status);
            const statusColor = resolveThemeToneColor(theme, statusMeta.tone);
            const secretMeta = formatImportSecretStatusMeta(item.secretStatus);
            const secretColor = secretMeta ? resolveThemeToneColor(theme, secretMeta.tone) : null;
            const skipLabel = formatImportSkipCodeLabel(item.skipCode);
            const isHighlightedDep = dependencySummary.highlightedMissingDepIds.has(item.itemId);
            const isAmbiguousDep = dependencySummary.ambiguousCandidateIds.has(item.itemId);
            const isUnresolvedGroup = dependencySummary.unresolvedGroupIds.has(item.itemId);

            return (
              <Pressable
                key={item.itemId}
                testID={`pcc-import-item-${item.itemId}`}
                accessibilityRole="checkbox"
                accessibilityState={{ checked, disabled: !item.selectable || applying }}
                disabled={!item.selectable || applying}
                onPress={() => toggleItem(item)}
                style={[
                  modalStyles.itemRow,
                  {
                    borderBottomColor: isHighlightedDep ? theme.colors.statusWarning : theme.colors.border,
                    borderLeftWidth: isHighlightedDep ? 3 : 0,
                    borderLeftColor: isHighlightedDep ? theme.colors.statusWarning : theme.colors.border,
                    backgroundColor: isHighlightedDep
                      ? theme.colors.surface2
                      : checked
                        ? theme.colors.surface1
                        : theme.colors.surface0,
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
                        style={[
                          modalStyles.badge,
                          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                        ]}
                      >
                        <Text style={[modalStyles.badgeText, { color: theme.colors.foregroundMuted }]}>
                          {getImportItemKindLabel(item.kind)}
                        </Text>
                      </View>

                      {secretMeta && secretColor && (
                        <View
                          testID={`pcc-import-item-secret-${item.itemId}`}
                          style={[
                            modalStyles.badge,
                            { borderColor: secretColor, backgroundColor: theme.colors.surface2 },
                          ]}
                        >
                          <Text style={[modalStyles.badgeText, { color: secretColor }]}>
                            {secretMeta.label}
                          </Text>
                        </View>
                      )}

                      {isHighlightedDep && (
                        <View
                          testID={`pcc-import-item-dep-highlight-${item.itemId}`}
                          style={[
                            modalStyles.badge,
                            {
                              borderColor: theme.colors.statusWarning,
                              backgroundColor: theme.colors.surface1,
                            },
                          ]}
                        >
                          <Text style={[modalStyles.badgeText, { color: theme.colors.statusWarning }]}>
                            {isAmbiguousDep ? "候选多选一（仅勾 1 项）" : "路由组依赖"}
                          </Text>
                        </View>
                      )}

                      {isUnresolvedGroup && (
                        <View
                          testID={`pcc-import-item-dep-unresolved-${item.itemId}`}
                          style={[
                            modalStyles.badge,
                            {
                              borderColor: theme.colors.statusWarning,
                              backgroundColor: theme.colors.surface1,
                            },
                          ]}
                        >
                          <Text style={[modalStyles.badgeText, { color: theme.colors.statusWarning }]}>
                            依赖未就绪
                          </Text>
                        </View>
                      )}

                      <View
                        style={[
                          modalStyles.badge,
                          { borderColor: statusColor, backgroundColor: theme.colors.surface2 },
                        ]}
                      >
                        <Text style={[modalStyles.badgeText, { color: statusColor }]}>
                          {statusMeta.label}
                        </Text>
                      </View>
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

                  {item.kind === "provider" && item.modelMetadata && item.modelMetadata.length > 0 && (
                    <Text
                      testID={`pcc-import-item-metadata-${item.itemId}`}
                      style={[modalStyles.sourceMeta, { color: theme.colors.foregroundMuted }]}
                    >
                      模型元数据：{formatModelMetadataSummary(item.modelMetadata)}
                    </Text>
                  )}
                </View>
              </Pressable>
            );
          })
        )}
      </PreviewList>

      {/* 只读安全提示 */}
      <View
        style={[
          modalStyles.noticeBox,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <Icon name="ShieldCheck" size={15} color={theme.colors.accent} />
        <Text style={[modalStyles.noticeText, { color: theme.colors.foregroundMuted }]}>
          当前为只读预览，尚未修改任何文件。确认后仅写入控制中心，源工具配置文件保持零修改。
        </Text>
      </View>

      {/* 批级错误 / 过期 / 漂移 / UNKNOWN_ITEM_ID / APPLY_WRITE_FAILED 提示与重扫操作 */}
      {errorMessage && (
        <View
          testID="pcc-import-error-banner"
          accessibilityRole="alert"
          style={[
            modalStyles.noticeBox,
            { borderColor: errorColor, backgroundColor: theme.colors.surface2 },
          ]}
        >
          <Icon name="AlertCircle" size={15} color={errorColor} />
          <Text style={[modalStyles.noticeText, { color: errorColor }]}>{errorMessage}</Text>
          {needsRescan && (
            <Pressable
              testID="pcc-import-stale-rescan-btn"
              accessibilityRole="button"
              onPress={() => {
                void runPreview();
              }}
              style={[
                modalStyles.chipButton,
                { borderColor: errorColor, backgroundColor: theme.colors.surface1 },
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
            { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 },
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

      {/* 提交结果按来源汇总及单条目新错误码（CONFLICT_SKIPPED / DEPENDENCY_MISSING / SOURCE_DRIFT 等）展示 */}
      {applySummary && (
        <View
          testID="pcc-import-result-banner"
          style={[
            modalStyles.noticeBox,
            {
              borderColor:
                applySummary.summary.failed > 0 || applySummary.summary.stale > 0
                  ? theme.colors.statusWarning
                  : theme.colors.statusSuccess,
              backgroundColor: theme.colors.surface2,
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
          </View>
        </View>
      )}
    </View>
  );

  const footer = (
    <View style={modalStyles.footerRow}>
      <Text style={[modalStyles.subTitle, { color: theme.colors.foregroundMuted }]}>
        已选 {selectedCount} 项
      </Text>
      <View style={modalStyles.actionRow}>
        <Pressable
          testID="pcc-import-cancel-btn"
          accessibilityRole="button"
          onPress={requestClose}
          style={[
            modalStyles.btn,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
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
          style={[
            modalStyles.btn,
            {
              borderColor: canSubmit ? theme.colors.accent : theme.colors.border,
              backgroundColor: canSubmit ? theme.colors.accent : theme.colors.surface2,
              opacity: canSubmit ? 1 : 0.5,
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
  );

  if (isWeb) {
    return (
      <dialog
        ref={webDialogRef}
        data-pcc-quick-import-dialog=""
        aria-labelledby="pcc-quick-import-title"
        onCancel={(event) => {
          event.preventDefault();
          requestClose();
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget) requestClose();
        }}
        style={{
          position: "fixed",
          inset: 0,
          margin: compact ? "auto auto 0" : "auto",
          width: compact ? "100%" : "560px",
          maxWidth: "100%",
          maxHeight: "80dvh",
          boxSizing: "border-box",
          padding: 0,
          overflow: "hidden",
          border: `1px solid ${theme.colors.border}`,
          borderRadius: compact ? "16px 16px 0 0" : PCC_RADIUS.card,
          backgroundColor: theme.colors.surface0,
          color: theme.colors.foreground,
        }}
      >
        <style>{`dialog[data-pcc-quick-import-dialog]::backdrop { background: ${PCC_MODAL_BACKDROP_COLOR}; }`}</style>
        {open && (
          <div
            data-testid="pcc-quick-import-modal"
            style={{
              display: "flex",
              flexDirection: "column",
              maxHeight: "inherit",
              backgroundColor: theme.colors.surface0,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: PCC_SPACING.sm,
                padding: `${PCC_SPACING.lg}px 24px`,
                borderBottom: `1px solid ${theme.colors.border}`,
                flexShrink: 0,
              }}
            >
              <Icon name="Download" size={18} color={theme.colors.accent} />
              <h2
                id="pcc-quick-import-title"
                style={{ margin: 0, flex: 1, fontSize: PCC_FONT_SIZE.section }}
              >
                {title}
              </h2>
              <button
                type="button"
                aria-label="关闭"
                onClick={requestClose}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 32,
                  height: 32,
                  padding: 0,
                  border: 0,
                  background: "transparent",
                  color: theme.colors.foregroundMuted,
                  cursor: "pointer",
                }}
              >
                <Icon name="X" size={16} color={theme.colors.foregroundMuted} />
              </button>
            </div>
            <div
              data-testid="pcc-import-scroll"
              style={{
                flex: 1,
                overflowY: "auto",
                overscrollBehaviorY: "contain",
                minHeight: 0,
                padding: compact ? PCC_SPACING.lg : 24,
              }}
            >
              {content}
            </div>
            <div
              style={{
                padding: compact
                  ? `${PCC_SPACING.sm}px ${PCC_SPACING.lg}px ${PCC_SPACING.lg}px`
                  : `${PCC_SPACING.sm}px 24px ${PCC_SPACING.lg}px`,
                borderTop: `1px solid ${theme.colors.border}`,
                flexShrink: 0,
              }}
            >
              {footer}
            </div>
          </div>
        )}
      </dialog>
    );
  }

  return (
    <Modal
      title={title}
      icon={<Icon name="Download" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) requestClose();
      }}
    >
      <Modal.Content style={{ backgroundColor: theme.colors.surface0 }}>
        <View
          testID="pcc-quick-import-modal"
          style={[modalStyles.container, { backgroundColor: theme.colors.surface0 }]}
        >
          {content}
          {footer}
        </View>
      </Modal.Content>
    </Modal>
  );
}
