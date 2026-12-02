import { createQuickImportOperations } from "./quick-import-operations"; // 用同步操作锁隔离旧回包与新会话
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态与异步竞态守卫钩子
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native"; // 引入纯 React Native 组件（兼容无 DOM 环境）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题类型
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 钩子
import { Icon, Modal } from "@getpaseo/plugin/client/ui"; // 引入宿主统一 Modal 与 Lucide 图标
import {
  importApplyRpc,
  importPreviewRpc,
  type ImportItemKind, // 分类筛选沿用 RPC 类型
  type ImportPreviewItem,
  type ImportPreviewStatus,
  type ImportSourceId,
  type ImportSourcePreview,
} from "../../shared/rpc"; // 引入快速导入共享 RPC 契约
import { formatModelMetadataSummary } from "../tabs/providers/providerPresetHelpers"; // 复用行式逐模型元数据摘要格式化

// 改动原因：实现跨工具快速导入弹窗 QuickImportModal；业务背景：按方案 A 视觉样例（import.png）支持自动只读扫描、来源筛选、多选批量提交、防连点、失败保留勾选重试与 opSeq 过期回包丢弃（03 CONTRACT1/CONTRACT4 / TC-QI-03/08/09/10）；影响范围：client/shell/

export interface QuickImportModalProps { // 快速导入弹窗外部属性
  readonly open: boolean; // 弹窗显隐状态
  readonly theme: PluginTheme; // 宿主主题色板
  readonly compact: boolean; // 是否处于窄屏紧凑模式
  readonly onImported: () => void; // 成功写入后通知壳层及各 Tab 刷新
  readonly onClose: () => void; // 取消或关闭弹窗（保证零写入）
}

interface ApplyOutcomeSummary { // 提交后返回的脱敏汇总与分来源明细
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
}

const modalStyles = StyleSheet.create({ // 纯 RN 弹窗样式表（严格适配宽/窄窗与深浅主题）
  container: {
    gap: 12,
  },
  subTitle: {
    fontSize: 12,
    lineHeight: 17,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: "700",
  },
  sourceGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  sourceCard: {
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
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
    fontSize: 12,
    fontWeight: "700",
  },
  sourceMeta: {
    fontSize: 11,
  },
  filterRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  chipButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: 1,
  },
  chipText: {
    fontSize: 11,
    fontWeight: "600",
  },
  listBox: {
    maxHeight: 280,
    borderRadius: 10,
    borderWidth: 1,
  },
  itemRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  itemBody: {
    flex: 1,
    gap: 3,
    minWidth: 0,
  },
  itemHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
  },
  itemTitle: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  noticeBox: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    borderRadius: 8,
    borderWidth: 1,
    padding: 10,
  },
  noticeText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
    paddingTop: 4,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  btn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
  },
  btnText: {
    fontSize: 12,
    fontWeight: "600",
  },
});

function statusMeta(
  status: ImportPreviewStatus,
  theme: PluginTheme,
): { label: string; color: string } { // 映射五态预览状态到中文标签与主题语义色
  switch (status) {
    case "new":
      return { label: "将新增", color: theme.colors.statusSuccess };
    case "needs_credentials":
      return { label: "待补凭据", color: theme.colors.statusWarning }; // 与导入规格和账号列表统一
    case "existing":
      return { label: "已存在·跳过", color: theme.colors.foregroundMuted };
    case "conflict":
      return { label: "冲突·跳过", color: theme.colors.statusWarning };
    case "unsupported":
      return { label: "不支持", color: theme.colors.statusDanger };
  }
}

type WebImportDialog = { // 仅在 Web 路径使用浏览器原生弹窗，原生构建无需 DOM typings
  showModal(): void; // 进入顶层并把焦点交给弹窗
  close(): void; // 退出顶层并恢复原先的焦点
  ownerDocument: { // 通过渲染节点定位实际打开入口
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
  closeRef.current = onClose; // 避免外壳刷新时重新安装监听
  const isWeb = Platform.OS === "web"; // 浏览器使用顶层 dialog，移动端仍走宿主弹窗
  const webDialogRef = useRef(null); // 保存原生浏览器弹窗节点
  const requestClose = useCallback(() => { // 各关闭入口立即作废当前操作
    operations.setOpen(false); // 在外壳状态更新前先使在途请求失效
    const dialog = webDialogRef.current as WebImportDialog | null; // 原生路径无需处理 DOM
    dialog?.close(); // 在 React 移除已聚焦的子节点前先退出顶层
    dialog?.ownerDocument.querySelector('[data-testid="pcc-quick-import-btn"]')?.focus({ preventScroll: true }); // 窄窗和响应式换布局后也将焦点还给当前入口
    closeRef.current(); // 交给外壳控制弹窗显隐
  }, [operations]); // 同一关闭函数用于原生与 Web

  const [previewing, setPreviewing] = useState(false); // 正在扫描来源
  const [applying, setApplying] = useState(false); // 正在提交导入（防连点）
  const [previewToken, setPreviewToken] = useState<string | null>(null); // 当前预览令牌
  const [sources, setSources] = useState<ImportSourcePreview[]>([]); // 来源分组预览列表
  const [activeSourceId, setActiveSourceId] = useState<ImportSourceId | "all">("all"); // 当前筛选来源（支持单源或全部）
  const [activeKind, setActiveKind] = useState<ImportItemKind | "all">("all"); // 分类视图不改变跨源勾选
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set()); // 跨来源勾选的条目 ID 集合
  const [errorMessage, setErrorMessage] = useState<string | null>(null); // 错误或过期提示
  const [needsRescan, setNeedsRescan] = useState(false); // 是否命中过期或漂移提示
  const [applySummary, setApplySummary] = useState<ApplyOutcomeSummary | null>(null); // 最近一次提交结果汇总

  const runPreview = useCallback(async () => { // 发起严格只读预览并携带 opSeq 竞态守卫
    const operation = operations.begin("preview"); // 在任何状态写入前取得当前操作身份
    if (!operation) return; // 正在提交或弹窗已关闭
    setPreviewing(true);
    setErrorMessage(null);
    setNeedsRescan(false);
    setApplySummary(null);
    setPreviewToken(null); // 新预览成功前不能提交上一次扫描结果

    try {
      const res = await fetchPreview({});
      if (!operations.isCurrent(operation)) return; // 丢弃过期或关闭后到达的旧回包

      setPreviewToken(res.previewToken);
      setSources(res.sources);

      const initialChecked = new Set<string>();
      for (const src of res.sources) {
        for (const item of src.items) {
          if (item.defaultSelected && item.selectable) {
            initialChecked.add(item.itemId);
          }
        }
      }
      setSelectedIds(initialChecked);
    } catch (err) {
      if (!operations.isCurrent(operation)) return;
      setErrorMessage(err instanceof Error ? err.message : "扫描本机配置失败，请重试");
    } finally {
      if (operations.isCurrent(operation)) { // 旧扫描不改写当前加载状态
        operations.finish(operation); // 释放本次扫描门禁
        setPreviewing(false);
      }
    }
  }, [fetchPreview, operations]); // 只在依赖发生变化时更新扫描入口

  const runPreviewRef = useRef(runPreview); // 扫描引用变化时不重置已打开的会话
  runPreviewRef.current = runPreview; // 打开时调用最新 RPC
  useLayoutEffect(() => { // 与显隐提交同步切换会话，卸载立即作废回包
    operations.setOpen(open); // 打开期间的新请求获得独立身份
    if (!open) return; // 关闭状态下无需启动预览
    setActiveSourceId("all"); // 新会话恢复全部来源
    setActiveKind("all"); // 新会话恢复全部类型
    setApplying(false); // 清除上一轮提交 UI 状态
    setSources([]); // 立即丢弃上一轮的列表和勾选
    setSelectedIds(new Set()); // 旧预览不能被新会话提交
    void runPreviewRef.current(); // 自动扫描本次会话的来源
    return () => operations.setOpen(false); // 关闭或卸载时取消本轮视图写入
  }, [open, operations]); // 只由弹窗生命周期决定初始化

  useLayoutEffect(() => { // 浏览器负责遮罩、模态焦点和关闭后恢复
    const dialog = webDialogRef.current as WebImportDialog | null; // 名义类型只描述本弹窗用到的 DOM API
    if (!open || !dialog) return; // 原生弹窗与关闭状态无需浏览器 API
    dialog.ownerDocument.querySelector('[data-testid="pcc-quick-import-btn"]')?.focus({ preventScroll: true }); // 指针与键盘打开时都记录同一实际入口
    dialog.showModal(); // 浏览器将焦点转给弹窗首个操作，并把背景切为不可交互
    return () => dialog.close(); // 关闭时浏览器同步归还入口焦点
  }, [open]); // 预览刷新、提交和重绘不改变焦点所有权

  const visibleItems = useMemo(() => { // 根据来源筛选提取当前展示条目列表
    const out: ImportPreviewItem[] = [];
    for (const src of sources) {
      if (activeSourceId !== "all" && src.sourceId !== activeSourceId) continue;
      for (const item of src.items) {
        if (activeKind === "all" || item.kind === activeKind) out.push(item); // 分类筛选仅影响可见和批量选择范围
      }
    }
    return out;
  }, [activeKind, activeSourceId, sources]); // 切换类别时立即更新可见内容

  const selectableItemIds = useMemo(() => { // 计算全部可选条目 ID 集合
    const ids: string[] = [];
    for (const src of sources) {
      for (const item of src.items) {
        if (item.selectable) ids.push(item.itemId);
      }
    }
    return ids;
  }, [sources]);

  const activeSourceError = useMemo(() => { // 获取当前选中来源或全部来源中的报错提示
    if (activeSourceId === "all") {
      const errSources = sources.filter((s) => s.status === "error" || s.errorMessage); // 同源另一类就绪时也保留错误
      if (errSources.length === 0) return null;
      return errSources.map((s) => `${s.displayName}：${s.errorMessage ?? "读取失败"}`).join("；");
    }
    const found = sources.find((s) => s.sourceId === activeSourceId);
    if (found && (found.status === "error" || found.errorMessage)) { // Magpie 两类资产独立展示读取结果
      return `${found.displayName}：${found.errorMessage ?? "读取失败"}`;
    }
    return null;
  }, [activeSourceId, sources]);

  const toggleItem = useCallback((item: ImportPreviewItem) => { // 切换单个条目的勾选状态
    if (!item.selectable || applying) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(item.itemId)) {
        next.delete(item.itemId);
      } else {
        next.add(item.itemId);
      }
      return next;
    });
  }, [applying]);

  const handleSelectAllVisible = useCallback(() => { // 全选当前可见范围的可导入条目
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const item of visibleItems) {
        if (item.selectable) next.add(item.itemId);
      }
      return next;
    });
  }, [visibleItems]);

  const handleClearVisible = useCallback(() => { // 取消当前可见范围的勾选
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const item of visibleItems) {
        next.delete(item.itemId);
      }
      return next;
    });
  }, [visibleItems]);

  const handleConfirmApply = useCallback(async () => { // 显式确认提交所选条目（提交中禁连点，失败保留勾选）
    if (!previewToken || selectedIds.size === 0) return;
    const operation = operations.begin("apply"); // React 状态尚未更新时同步防双提交
    if (!operation) return; // 扫描、提交或关闭期间不能再次请求
    setApplying(true);
    setErrorMessage(null);
    setNeedsRescan(false);

    try {
      const res = await applyImport({
        previewToken,
        itemIds: [...selectedIds],
      });
      if (res.ok && res.summary.imported > 0) onImported(); // 即使弹窗已重开，仍刷新已成功写入的外部数据
      if (!operations.isCurrent(operation)) return; // 旧结果不改写新弹窗

      if (!res.ok) {
        setErrorMessage(res.message);
        if (res.code === "PREVIEW_EXPIRED" || res.code === "PREVIEW_NOT_FOUND") {
          setNeedsRescan(true); // 提示重新扫描
        }
        return; // 失败严格保留当前 selectedIds 勾选，便于用户重试或重扫
      }

      setApplySummary({ summary: res.summary, bySource: res.bySource });
      if (res.summary.stale > 0) {
        setNeedsRescan(true);
        setErrorMessage(`有 ${res.summary.stale} 项源配置在预览后发生变化，请点击「重新扫描」后再次提交。`);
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
      if (!operations.isCurrent(operation)) return; // 过期失败不写入新会话
      setErrorMessage(err instanceof Error ? err.message : "提交导入请求失败，已保留当前勾选，可重试。");
    } finally {
      if (operations.isCurrent(operation)) { // 旧请求的 finally 不可解锁新提交
        operations.finish(operation); // 释放本次同步提交锁
        setApplying(false);
      }
    }
  }, [applyImport, onImported, operations, previewToken, selectedIds]); // 回包守卫不依赖渲染中的 loading 布尔值

  const selectedCount = selectedIds.size;
  const canSubmit = !applying && !previewing && Boolean(previewToken) && selectedCount > 0;

  const PreviewList = isWeb ? View : ScrollView; // Web 预览由正文统一滚动，原生保留现有列表
  const title = "从本地工具导入配置"; // 两端保持一致的视觉与无障碍标题
  const content = ( // 两端共用预览、筛选和结果
        <View style={modalStyles.container}>
          <Text style={[modalStyles.subTitle, { color: theme.colors.foregroundMuted }]}>
            只读扫描本机配置文件，确认后写入 Paseo 控制中心（新导入 MCP 默认保存为禁用态）。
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

          {/* 单源读取失败提示（不阻塞其余可用来源） */}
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

          {/* 2. 检出内容预览 */}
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

          {/* 三种分类仅切换当前列表，跨类勾选保留。 */}
          <View style={modalStyles.actionRow}>
            {([["all", "全部"], ["mcp", "MCP"], ["provider", "Provider"]] as const).map(([kind, label]) => ( // 在现有预览工具栏内使用同款筛选样式
              <Pressable
                key={kind} // 类别标识稳定
                testID={`pcc-import-kind-${kind}`} // 隔离 E2E 使用确定性定位
                accessibilityRole="button" // 保持与来源筛选控件一致
                accessibilityState={{ selected: activeKind === kind }} // 反馈当前分类
                onPress={() => setActiveKind(kind)} // 不重扫来源或清除选择
                style={[modalStyles.chipButton, { borderColor: activeKind === kind ? theme.colors.accent : theme.colors.border, backgroundColor: theme.colors.surface1 }]} // 沿用已批准的主题样式
              >
                <Text style={[modalStyles.chipText, { color: theme.colors.foreground }]}>{label}</Text>
              </Pressable>
            ))}
          </View>

          <PreviewList
            style={[
              modalStyles.listBox,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0, ...(isWeb ? { maxHeight: undefined } : {}) }, // Web 列表不截断长内容
            ]}
          >
            {previewing && sources.length === 0 ? (
              <View style={{ padding: 14 }}>
                <Text style={[modalStyles.subTitle, { color: theme.colors.foregroundMuted }]}>
                  正在只读扫描本机各工具配置...
                </Text>
              </View>
            ) : visibleItems.length === 0 ? (
              <View style={{ padding: 14 }}>
                <Text style={[modalStyles.subTitle, { color: theme.colors.foregroundMuted }]}>
                  当前筛选条件下未检出可预览的条目。
                </Text>
              </View>
            ) : (
              visibleItems.map((item) => {
                const checked = selectedIds.has(item.itemId);
                const meta = statusMeta(item.status, theme);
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
                        borderBottomColor: theme.colors.border,
                        backgroundColor: checked ? theme.colors.surface1 : theme.colors.surface0,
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
                        {/* 来源内同时列出 MCP、Provider 与路由组，分类徽章说明条目类别。 */}
                        <View testID={`pcc-import-item-kind-${item.kind}`} style={[modalStyles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
                          <Text style={[modalStyles.badgeText, { color: theme.colors.foregroundMuted }]}>{item.kind === "mcp" ? "MCP" : item.kind === "routing_group" ? "路由组" : "Provider"}</Text>
                        </View>
                        <View style={[modalStyles.badge, { borderColor: meta.color, backgroundColor: theme.colors.surface2 }]}>
                          <Text style={[modalStyles.badgeText, { color: meta.color }]}>{meta.label}</Text>
                        </View>
                      </View>
                      <Text style={[modalStyles.sourceMeta, { color: theme.colors.foregroundMuted }]}>
                        来源：{item.sourceId}
                        {item.endpointHint ? ` · ${item.endpointHint}` : ""}
                        {item.detailNote ? ` · ${item.detailNote}` : ""}
                      </Text>
                      {/* 改动原因：在现有行式样式内安全回显规范化的逐模型元数据摘要；影响范围：QuickImportModal */}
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

          {/* 错误 / 过期提示与重扫操作 */}
          {errorMessage && (
            <View
              testID="pcc-import-error-banner"
              accessibilityRole="alert"
              style={[
                modalStyles.noticeBox,
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
              ]}
            >
              <Icon name="AlertCircle" size={15} color={theme.colors.statusDanger} />
              <Text style={[modalStyles.noticeText, { color: theme.colors.statusDanger }]}>
                {errorMessage}
              </Text>
              {needsRescan && (
                <Pressable
                  testID="pcc-import-stale-rescan-btn"
                  accessibilityRole="button"
                  onPress={() => {
                    void runPreview();
                  }}
                  style={[
                    modalStyles.chipButton,
                    { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <Text style={[modalStyles.chipText, { color: theme.colors.statusDanger }]}>重新扫描</Text>
                </Pressable>
              )}
            </View>
          )}

          {/* 提交结果按来源汇总横幅 */}
          {applySummary && (
            <View
              testID="pcc-import-result-banner"
              style={[
                modalStyles.noticeBox,
                { borderColor: theme.colors.statusSuccess, backgroundColor: theme.colors.surface2 },
              ]}
            >
              <Icon name="CheckCircle2" size={15} color={theme.colors.statusSuccess} />
              <Text style={[modalStyles.noticeText, { color: theme.colors.foreground }]}>
                导入完成：新增 {applySummary.summary.imported} 项，已存在 {applySummary.summary.existing} 项，冲突跳过 {applySummary.summary.conflict} 项
                {applySummary.summary.stale > 0 ? `，过期 ${applySummary.summary.stale} 项` : ""}
                {/* 单项 Vault 落盘失败在汇总中可见。 */}
                {applySummary.summary.failed > 0 ? `，失败 ${applySummary.summary.failed} 项` : ""}
                {applySummary.bySource.length > 0
                  ? `（${applySummary.bySource.map((b) => `${b.displayName}: +${b.imported}`).join(" / ")}）`
                  : ""}
              </Text>
            </View>
          )}

        </View>
  ); // 正文可独立滚动，Web 操作栏始终可及
  const footer = ( // 两端共用取消和提交操作
          <View style={modalStyles.footerRow}>
            <Text style={[modalStyles.subTitle, { color: theme.colors.foregroundMuted }]}>
              已选 {selectedCount} 项
            </Text>
            <View style={modalStyles.actionRow}>
              <Pressable
                testID="pcc-import-cancel-btn"
                accessibilityRole="button"
                onPress={requestClose} // 取消前同步废弃在途预览与提交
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
  ); // 避免重复实现导入动作

  if (isWeb) { // Web 宽窗居中，窄窗贴底，均由浏览器遮罩隔离背景
    return (
      <dialog
        ref={webDialogRef}
        data-pcc-quick-import-dialog=""
        aria-labelledby="pcc-quick-import-title"
        onCancel={(event) => { // 原生 Escape 与底部取消走同一状态和作废入口
          event.preventDefault(); // React 状态提交后统一关闭
          requestClose();
        }}
        onClick={(event) => { // 顶层遮罩点击关闭
          if (event.target === event.currentTarget) requestClose(); // 内容区交互不触发遮罩关闭
        }}
        style={{ // 主题面和几何在同一顶层内绘制，避免继承宿主抽屉转场
          position: "fixed", inset: 0, margin: compact ? "auto auto 0" : "auto",
          width: compact ? "100%" : "520px", maxWidth: "100%", maxHeight: "80dvh",
          boxSizing: "border-box", padding: 0, overflow: "hidden",
          border: `1px solid ${theme.colors.border}`, borderRadius: compact ? "16px 16px 0 0" : 12,
          backgroundColor: theme.colors.surface0, color: theme.colors.foreground,
        }}
      >
        <style>{`dialog[data-pcc-quick-import-dialog]::backdrop { background: rgba(0, 0, 0, 0.55); }`}</style>
        {open && (
          <div data-testid="pcc-quick-import-modal" style={{ display: "flex", flexDirection: "column", maxHeight: "inherit", backgroundColor: theme.colors.surface0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "16px 24px", borderBottom: `1px solid ${theme.colors.border}` }}>
              <Icon name="Download" size={18} color={theme.colors.accent} />
              <h2 id="pcc-quick-import-title" style={{ margin: 0, flex: 1, fontSize: 14 }}>{title}</h2>
              <button type="button" aria-label="关闭" onClick={requestClose} style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 32, height: 32, padding: 0, border: 0, background: "transparent", color: theme.colors.foregroundMuted, cursor: "pointer" }}>
                <Icon name="X" size={16} color={theme.colors.foregroundMuted} />
              </button>
            </div>
            {/* 只有正文滚动；小视口也保留标题和确认栏。 */}
            <div data-testid="pcc-import-scroll" style={{ overflowY: "auto", overscrollBehaviorY: "contain", minHeight: 0, padding: compact ? 16 : 24 }}>
              {content}
            </div>
            <div style={{ padding: compact ? "8px 16px 16px" : "8px 24px 16px", borderTop: `1px solid ${theme.colors.border}` }}>
              {footer}
            </div>
          </div>
        )}
      </dialog>
    );
  }

  return ( // 移动端继续使用宿主弹窗、滚动与关闭事件
    <Modal title={title} icon={<Icon name="Download" size={18} color={theme.colors.accent} />} open={open} onOpenChange={(nextOpen) => {
      if (!nextOpen) requestClose(); // 保持宿主手势与关闭按钮
    }}>
      <Modal.Content style={{ backgroundColor: theme.colors.surface0 }}>
        <View testID="pcc-quick-import-modal" style={[modalStyles.container, { backgroundColor: theme.colors.surface0 }]}>
          {content}
          {footer}
        </View>
      </Modal.Content>
    </Modal>
  );
}
