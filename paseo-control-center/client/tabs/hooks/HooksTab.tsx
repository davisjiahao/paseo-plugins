import { useCallback, useEffect, useReducer, useRef, useState } from "react"; // 引入 React 状态、Reducer、引用与副作用钩子
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native"; // 引入纯 React Native 基础组件与视口尺寸钩子（无 DOM lib）
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 钩子
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui"; // 引入宿主统一 Modal、输入框、图标与吐司组件
import {
  hooksListRpc,
  hooksPreviewCliGroupRpc,
  hooksTogglePaseoRuleRpc,
  hooksUpdateCliGroupRpc,
} from "../../../shared/rpc"; // 引入 Hooks 列表、保存前 Diff 预览、受控写入与规则启停 RPC 契约
import type { ClientTabProps } from "../../../shared/types"; // 引入 Tab 统一属性契约
import { ConfirmModal } from "../../shell/ConfirmModal"; // 引入可复用破坏性操作二次确认弹窗
import { DiffPreviewContent } from "../../shell/DiffPreviewContent"; // 引入可复用脱敏结构化 Diff 预览组件
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  isCompactViewport,
  resolveThemeToneColor,
} from "../../shell/tokens"; // 引入全站共享设计 Token、紧凑视口判断与语义色解析器（零硬编码静态 hex）
import {
  HOOK_EVENT_PRESETS,
  buildHookUpdateSubmitPayload,
  canConfirmHookPreviewSave,
  createEmptyStructuredHookEntryDraft,
  createInitialHookPreviewModalState,
  formDraftsToHookEntries,
  formatHookEntriesJson,
  getHookGroupOwnerMeta,
  getPaseoLogStatusMeta,
  getPaseoRuleToggleMeta,
  hookEntriesToFormDrafts,
  hookPreviewModalReducer,
  parseHookEntriesJson,
  switchHookEditorMode,
  type CliHookGroupItem,
  type HookEditorMode,
  type HookPreviewActionKind,
  type PaseoLogItem,
  type PaseoRuleItem,
  type StructuredHookEntryDraft,
} from "./hooks-tab-helpers"; // 引入 HooksTab 纯 TS 状态机与表单转换辅助函数
import { RetirementPanel } from "./RetirementPanel"; // 引入 Magpie 安全退场清单面板

// 改动原因：升级 HooksTab（T05b）：接入 tokens.ts 统一样式/断点与全中文标签、移除重复刷新按钮挂接 registerRefresh、CLI 用户组升级结构化条目表单+高级 JSON 切换、保存/清空走 preview_cli_group + DiffPreviewContent + 锚点防漂移重预览、清空经 ConfirmModal 二次确认；影响范围：client/tabs/hooks/HooksTab.tsx

export function HooksTab({ theme, runtimeStatus, onRefreshRuntime, registerRefresh }: ClientTabProps) { // Hooks & Magpie Retirement Tab 主组件
  const toast = useToast(); // 宿主提示吐司
  const { width: windowWidth } = useWindowDimensions(); // 监听当前视口宽度
  const isCompact = isCompactViewport(undefined, windowWidth); // 统一响应式紧凑视口判断

  const fetchHooksList = useRpc(hooksListRpc); // 绑定 pcc.hooks.list 只读拉取 RPC
  const fetchHookPreview = useRpc(hooksPreviewCliGroupRpc); // 绑定 pcc.hooks.preview_cli_group 保存前 Diff 预览 RPC
  const updateCliGroup = useRpc(hooksUpdateCliGroupRpc); // 绑定 pcc.hooks.update_cli_group 受控写入 RPC
  const togglePaseoRule = useRpc(hooksTogglePaseoRuleRpc); // 绑定 pcc.hooks.toggle_paseo_rule 启停 RPC

  const [cliGroups, setCliGroups] = useState<CliHookGroupItem[]>([]); // 5 CLI 本地 Hooks 分组列表
  const [paseoRules, setPaseoRules] = useState<PaseoRuleItem[]>([]); // Paseo 生命周期规则列表
  const [recentLogs, setRecentLogs] = useState<PaseoLogItem[]>([]); // Paseo 环状脱敏执行日志

  const [editingGroupId, setEditingGroupId] = useState<string | null>(null); // 当前处于编辑态的用户组 ID
  const [editorMode, setEditorMode] = useState<HookEditorMode>("structured"); // 当前编辑模式（默认结构化表单，可切高级 JSON）
  const [structuredDrafts, setStructuredDrafts] = useState<StructuredHookEntryDraft[]>([]); // 结构化表单草稿列表
  const [draftJson, setDraftJson] = useState(""); // 高级 JSON 草稿文本
  const [editError, setEditError] = useState<string | null>(null); // 表单校验或模式切换错误提示

  const [confirmClearGroup, setConfirmClearGroup] = useState<CliHookGroupItem | null>(null); // 待二次确认清空的用户组
  const [previewState, dispatchPreview] = useReducer(
    hookPreviewModalReducer,
    undefined,
    createInitialHookPreviewModalState,
  ); // 保存前 Diff 预览弹窗状态机
  const previewOpIdRef = useRef(0); // 同步持有单调递增预览代际号，防 React 批处理窗口内旧回包解锁确认按钮
  const previewOpenRef = useRef(false); // 同步持有预览弹窗打开态，关闭后立即拦截一切在途预览回包
  const previewGroupRef = useRef<CliHookGroupItem | null>(null); // 记录当前预览关联的用户组元数据

  const [retirementRefreshToken, setRetirementRefreshToken] = useState(0); // 联动 Magpie 退场面板刷新序号

  const loadHooks = useCallback(async () => { // 只读刷新双层 Hooks 与退场清单（挂接顶栏统一刷新入口）
    try {
      const res = await fetchHooksList({});
      setCliGroups(res.cliGroups);
      setPaseoRules(res.paseoRules);
      setRecentLogs(res.recentLogs);
      setRetirementRefreshToken((n) => n + 1); // 同步刷新下方 Magpie 退场清单
      setEditingGroupId((prevId) => {
        if (!prevId) return null;
        const matched = res.cliGroups.find((g) => g.groupId === prevId);
        // 若当前编辑组消失或变为只读锁定，立即退出编辑态防止越权修改
        return matched && !matched.locked ? prevId : null;
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "加载 Hooks 列表失败");
    }
  }, [fetchHooksList, toast]);

  useEffect(() => { // 首次进入 Hooks Tab 时只读拉取双层 Hooks 状态
    void loadHooks();
  }, [loadHooks]);

  useEffect(() => { // 向壳层顶栏单一刷新按钮注册 Hooks 只读加载器
    return registerRefresh?.(loadHooks);
  }, [loadHooks, registerRefresh]);

  const handleStartEdit = useCallback((group: CliHookGroupItem) => { // 打开非锁定用户组的结构化编辑器（锁定组绝不响应）
    if (group.locked) return; // UI 层第一道硬锁守卫
    setEditingGroupId(group.groupId);
    setEditorMode("structured"); // 默认进入结构化条目表单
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

  const handleUpdateDraftField = useCallback( // 更新单条结构化 Hook 草稿字段（保留全部未知扩展字段）
    (entryId: string, patch: Partial<Pick<StructuredHookEntryDraft, "event" | "matcher" | "command">>) => {
      setStructuredDrafts((prev) =>
        prev.map((item) => (item.id === entryId ? { ...item, ...patch } : item)),
      );
      setEditError(null);
    },
    [],
  );

  const handleAddDraftEntry = useCallback((targetId?: CliHookGroupItem["targetId"]) => { // 在结构化表单末尾追加一条对齐当前 CLI 格式的空白 Hook 条目
    setStructuredDrafts((prev) => [...prev, createEmptyStructuredHookEntryDraft(prev.length, targetId)]);
    setEditError(null);
  }, []);

  const handleRemoveDraftEntry = useCallback((entryId: string) => { // 从结构化表单移除指定条目
    setStructuredDrafts((prev) => prev.filter((item) => item.id !== entryId));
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
          return; // 同步 ref 丢弃过期或弹窗已关闭后到达的旧预览回包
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

  const openHookPreview = useCallback( // 打开保存/清空前 Diff 预览弹窗并触发 pcc.hooks.preview_cli_group
    async (params: {
      readonly group: CliHookGroupItem;
      readonly action: HookPreviewActionKind;
      readonly entries: Array<Record<string, unknown>>;
    }) => {
      if (params.group.locked) return; // 硬锁组严禁进入预览与写入链路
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

  const handleRepreview = useCallback(async () => { // 遇到 PREVIEW_STALE / PREVIEW_PAYLOAD_MISMATCH 时弹窗内原地重新预览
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
  }, [executePreviewRequest, previewState.action, previewState.entries, previewState.groupId, previewState.targetId]);

  const handleClosePreviewModal = useCallback(() => { // 关闭 Diff 预览弹窗并立即作废在途请求（零写入）
    previewOpIdRef.current += 1;
    previewOpenRef.current = false;
    previewGroupRef.current = null;
    dispatchPreview({ type: "CLOSE" });
  }, []);

  const handleRequestPreviewSave = useCallback( // 点击编辑区「保存」：校验草稿并强制先走 Diff 预览（不直接落盘）
    (group: CliHookGroupItem) => {
      if (group.locked) return; // 二次前端硬锁守卫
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

  const handleConfirmPreviewSave = useCallback(async () => { // 确认 Diff 预览后透传 expectedFileSha256 与 expectedPreviewDigest 执行写盘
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
        toast.show(`已${actionVerb}用户组 ${payload.groupId}（写前快照 ${res.snapshotId}）`, { variant: "success" });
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

  const handleTogglePaseoRule = useCallback( // 切换 Paseo 生命周期规则启停状态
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

  const previewCanConfirm = canConfirmHookPreviewSave(previewState);
  const previewIsDelete = previewState.action === "delete";

  return (
    <View testID="pcc-tab-panel-hooks" style={styles.root}>
      {/* ==================== 1. CLI 本地 Hooks 层（结构化编辑 + herdr/external-unknown/Pi 硬锁） ==================== */}
      <View
        style={[
          styles.sectionCard,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={styles.headerRow}>
          <View style={styles.titleGroup}>
            <Icon name="Webhook" size={18} color={theme.colors.accent} />
            <View style={{ flexShrink: 1 }}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                CLI 本地 Hooks（受管保护组默认只读硬锁）
              </Text>
              <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
                编辑或清空用户组均须先预览 Diff 并自动拍摄写前快照；herdr、未知外部组与 Pi 独立扩展文件 100% 原样保留
              </Text>
            </View>
          </View>
        </View>

        {cliGroups.length === 0 ? (
          <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
            当前沙箱或本机 5 CLI 路径下未发现本地 Hooks 配置。
          </Text>
        ) : (
          cliGroups.map((group) => {
            const isEditing = editingGroupId === group.groupId && !group.locked;
            const ownerMeta = getHookGroupOwnerMeta(group.owner);
            const ownerColor = resolveThemeToneColor(theme, ownerMeta.tone);
            return (
              <View
                key={group.groupId}
                testID={`pcc-hook-group-${group.groupId}`}
                style={[
                  styles.groupCard,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <View style={styles.headerRow}>
                  <View style={styles.titleGroup}>
                    <Text style={[styles.groupTitle, { color: theme.colors.foreground }]}>
                      {group.groupId}
                    </Text>
                    <View
                      testID={`pcc-hook-owner-badge-${group.groupId}`}
                      style={[
                        styles.badge,
                        { borderColor: ownerColor, backgroundColor: theme.colors.surface2 },
                      ]}
                    >
                      <Text style={[styles.badgeText, { color: ownerColor }]}>{ownerMeta.label}</Text>
                    </View>

                    {group.locked && (
                      <View
                        testID={`pcc-hook-lock-badge-${group.groupId}`}
                        style={[
                          styles.badge,
                          styles.lockBadge,
                          { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
                        ]}
                      >
                        <Icon name="Lock" size={11} color={theme.colors.statusDanger} />
                        <Text style={[styles.badgeText, { color: theme.colors.statusDanger }]}>
                          只读硬锁
                        </Text>
                      </View>
                    )}
                  </View>

                  <View style={styles.actionRow}>
                    <Pressable
                      testID={`pcc-hook-edit-btn-${group.groupId}`}
                      accessibilityRole="button"
                      accessibilityState={{ disabled: group.locked }}
                      disabled={group.locked}
                      onPress={() => handleStartEdit(group)}
                      style={[
                        styles.button,
                        {
                          borderColor: group.locked ? theme.colors.border : theme.colors.accent,
                          backgroundColor: theme.colors.surface2,
                          opacity: group.locked ? 0.45 : 1,
                        },
                      ]}
                    >
                      <Icon
                        name="Edit"
                        size={13}
                        color={group.locked ? theme.colors.foregroundMuted : theme.colors.accent}
                      />
                      <Text
                        style={[
                          styles.buttonText,
                          { color: group.locked ? theme.colors.foregroundMuted : theme.colors.accent },
                        ]}
                      >
                        编辑
                      </Text>
                    </Pressable>

                    <Pressable
                      testID={`pcc-hook-delete-btn-${group.groupId}`}
                      accessibilityRole="button"
                      accessibilityState={{ disabled: group.locked || previewState.submitting }}
                      disabled={group.locked || previewState.submitting}
                      onPress={() => {
                        if (group.locked) return; // 受保护组与 Pi 硬锁禁止触发清空弹窗
                        setConfirmClearGroup(group);
                      }}
                      style={[
                        styles.button,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface2,
                          opacity: group.locked ? 0.45 : 1,
                        },
                      ]}
                    >
                      <Icon
                        name="Trash2"
                        size={13}
                        color={group.locked ? theme.colors.foregroundMuted : theme.colors.statusDanger}
                      />
                      <Text
                        style={[
                          styles.buttonText,
                          { color: group.locked ? theme.colors.foregroundMuted : theme.colors.statusDanger },
                        ]}
                      >
                        清空用户组
                      </Text>
                    </Pressable>
                  </View>
                </View>

                <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
                  文件：{group.filePath} · 条目数：{group.entries.length}
                </Text>
                {group.reason && (
                  <Text
                    style={[
                      styles.subText,
                      { color: group.locked ? theme.colors.statusWarning : theme.colors.foregroundMuted },
                    ]}
                  >
                    {group.reason}
                  </Text>
                )}

                {isEditing && (
                  <View
                    style={[
                      styles.editorBox,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                    ]}
                  >
                    {/* 结构化条目表单 / 高级 JSON 切换开关 */}
                    <View style={styles.headerRow}>
                      <View
                        style={[
                          styles.modeGroup,
                          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                        ]}
                      >
                        <Pressable
                          testID={`pcc-hook-mode-structured-${group.groupId}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected: editorMode === "structured" }}
                          onPress={() => handleSwitchEditorMode("structured")}
                          style={[
                            styles.modePill,
                            {
                              backgroundColor:
                                editorMode === "structured" ? theme.colors.surface2 : theme.colors.surface0,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.modePillText,
                              {
                                color:
                                  editorMode === "structured"
                                    ? theme.colors.accent
                                    : theme.colors.foregroundMuted,
                              },
                            ]}
                          >
                            结构化表单
                          </Text>
                        </Pressable>

                        <Pressable
                          testID={`pcc-hook-mode-json-${group.groupId}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected: editorMode === "json" }}
                          onPress={() => handleSwitchEditorMode("json")}
                          style={[
                            styles.modePill,
                            {
                              backgroundColor:
                                editorMode === "json" ? theme.colors.surface2 : theme.colors.surface0,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.modePillText,
                              {
                                color:
                                  editorMode === "json" ? theme.colors.accent : theme.colors.foregroundMuted,
                              },
                            ]}
                          >
                            高级 JSON
                          </Text>
                        </Pressable>
                      </View>

                      {editorMode === "structured" && (
                        <Pressable
                          testID={`pcc-hook-entry-add-${group.groupId}`}
                          accessibilityRole="button"
                          onPress={() => handleAddDraftEntry(group.targetId)}
                          style={[
                            styles.button,
                            { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 },
                          ]}
                        >
                          <Icon name="Plus" size={13} color={theme.colors.accent} />
                          <Text style={[styles.buttonText, { color: theme.colors.accent }]}>新增条目</Text>
                        </Pressable>
                      )}
                    </View>

                    {editorMode === "structured" ? (
                      <View testID={`pcc-hook-structured-editor-${group.groupId}`} style={styles.draftList}>
                        {structuredDrafts.length === 0 ? (
                          <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
                            当前用户组暂无条目；点击「新增条目」添加，或直接点击「预览并保存」清空。
                          </Text>
                        ) : (
                          structuredDrafts.map((draft, idx) => {
                            const extraCount = Object.keys(draft.extraFields).length;
                            return (
                              <View
                                key={draft.id}
                                testID={`pcc-hook-entry-card-${group.groupId}-${idx}`}
                                style={[
                                  styles.entryCard,
                                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                                ]}
                              >
                                <View style={styles.headerRow}>
                                  <View style={styles.titleGroup}>
                                    <Text style={[styles.entryTitle, { color: theme.colors.foreground }]}>
                                      条目 #{idx + 1}
                                    </Text>
                                    {extraCount > 0 && (
                                      <View
                                        style={[
                                          styles.badge,
                                          {
                                            borderColor: theme.colors.border,
                                            backgroundColor: theme.colors.surface2,
                                          },
                                        ]}
                                      >
                                        <Text
                                          style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}
                                        >
                                          含 {extraCount} 个扩展字段（自动保留）
                                        </Text>
                                      </View>
                                    )}
                                  </View>

                                  <Pressable
                                    testID={`pcc-hook-entry-remove-${group.groupId}-${idx}`}
                                    accessibilityRole="button"
                                    onPress={() => handleRemoveDraftEntry(draft.id)}
                                    style={[
                                      styles.compactButton,
                                      {
                                        borderColor: theme.colors.border,
                                        backgroundColor: theme.colors.surface2,
                                      },
                                    ]}
                                  >
                                    <Icon name="Trash2" size={12} color={theme.colors.statusDanger} />
                                    <Text style={[styles.captionText, { color: theme.colors.statusDanger }]}>
                                      移除
                                    </Text>
                                  </Pressable>
                                </View>

                                {/* 1. 事件名（支持手动输入及快捷候选） */}
                                <View style={styles.fieldBlock}>
                                  <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                                    触发事件（event）
                                  </Text>
                                  <TextInput
                                    testID={`pcc-hook-entry-event-${group.groupId}-${idx}`}
                                    value={draft.event}
                                    onChangeText={(text) => handleUpdateDraftField(draft.id, { event: text })}
                                    placeholder="如 PreToolUse / PostToolUse / Stop"
                                    placeholderTextColor={theme.colors.foregroundMuted}
                                    style={[
                                      styles.singleInput,
                                      {
                                        borderColor: theme.colors.border,
                                        backgroundColor: theme.colors.surface1,
                                        color: theme.colors.foreground,
                                      },
                                    ]}
                                  />
                                  <View style={styles.presetRow}>
                                    {HOOK_EVENT_PRESETS.map((preset) => {
                                      const active = draft.event === preset;
                                      return (
                                        <Pressable
                                          key={preset}
                                          accessibilityRole="button"
                                          onPress={() => handleUpdateDraftField(draft.id, { event: preset })}
                                          style={[
                                            styles.presetChip,
                                            {
                                              borderColor: active
                                                ? theme.colors.accent
                                                : theme.colors.border,
                                              backgroundColor: active
                                                ? theme.colors.surface2
                                                : theme.colors.surface1,
                                            },
                                          ]}
                                        >
                                          <Text
                                            style={[
                                              styles.captionText,
                                              {
                                                color: active
                                                  ? theme.colors.accent
                                                  : theme.colors.foregroundMuted,
                                              },
                                            ]}
                                          >
                                            {preset}
                                          </Text>
                                        </Pressable>
                                      );
                                    })}
                                  </View>
                                </View>

                                {/* 2. Matcher 与 Command 行 */}
                                <View style={[styles.fieldsRow, isCompact ? styles.fieldsColumn : null]}>
                                  <View style={[styles.fieldBlock, { flex: 1, minWidth: isCompact ? undefined : 160 }]}>
                                    <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                                      匹配器（matcher）
                                    </Text>
                                    <TextInput
                                      testID={`pcc-hook-entry-matcher-${group.groupId}-${idx}`}
                                      value={draft.matcher}
                                      onChangeText={(text) =>
                                        handleUpdateDraftField(draft.id, { matcher: text })
                                      }
                                      placeholder="如 * / Bash / Edit|Write"
                                      placeholderTextColor={theme.colors.foregroundMuted}
                                      style={[
                                        styles.singleInput,
                                        {
                                          borderColor: theme.colors.border,
                                          backgroundColor: theme.colors.surface1,
                                          color: theme.colors.foreground,
                                        },
                                      ]}
                                    />
                                  </View>

                                  <View style={[styles.fieldBlock, { flex: 2, minWidth: isCompact ? undefined : 220 }]}>
                                    <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                                      执行命令（{draft.commandSource === "nested_hooks_first" ? "hooks[0].command" : "command"}）
                                    </Text>
                                    {draft.structuredUnsupportedReason ? (
                                      <View
                                        testID={`pcc-hook-entry-unsupported-${group.groupId}-${idx}`}
                                        style={{ gap: PCC_SPACING.xs }}
                                      >
                                        <Text style={[styles.captionText, { color: theme.colors.statusWarning }]}>
                                          {draft.structuredUnsupportedReason}
                                        </Text>
                                        <Pressable
                                          accessibilityRole="button"
                                          onPress={() => handleSwitchEditorMode("json")}
                                          style={[
                                            styles.compactButton,
                                            {
                                              alignSelf: "flex-start",
                                              borderColor: theme.colors.statusWarning,
                                              backgroundColor: theme.colors.surface1,
                                            },
                                          ]}
                                        >
                                          <Text style={[styles.captionText, { color: theme.colors.statusWarning }]}>
                                            切换高级 JSON 编辑
                                          </Text>
                                        </Pressable>
                                      </View>
                                    ) : (
                                      <TextInput
                                        testID={`pcc-hook-entry-command-${group.groupId}-${idx}`}
                                        value={draft.command}
                                        onChangeText={(text) =>
                                          handleUpdateDraftField(draft.id, { command: text })
                                        }
                                        placeholder="输入 Hook 执行命令"
                                        placeholderTextColor={theme.colors.foregroundMuted}
                                        style={[
                                          styles.singleInput,
                                          styles.monoInput,
                                          {
                                            borderColor: theme.colors.border,
                                            backgroundColor: theme.colors.surface1,
                                            color: theme.colors.foreground,
                                          },
                                        ]}
                                      />
                                    )}
                                  </View>
                                </View>
                              </View>
                            );
                          })
                        )}
                      </View>
                    ) : (
                      <TextInput
                        testID={`pcc-hook-editor-${group.groupId}`}
                        multiline
                        value={draftJson}
                        onChangeText={(text) => {
                          setDraftJson(text);
                          setEditError(null);
                        }}
                        style={[
                          styles.codeInput,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface0,
                            color: theme.colors.foreground,
                          },
                        ]}
                      />
                    )}

                    {editError && (
                      <Text
                        testID={`pcc-hook-edit-error-${group.groupId}`}
                        style={[styles.subText, { color: theme.colors.statusDanger }]}
                      >
                        {editError}
                      </Text>
                    )}

                    <View style={styles.actionRow}>
                      <Pressable
                        testID={`pcc-hook-save-btn-${group.groupId}`}
                        accessibilityRole="button"
                        disabled={previewState.previewLoading || previewState.submitting}
                        onPress={() => handleRequestPreviewSave(group)}
                        style={[
                          styles.button,
                          {
                            borderColor: theme.colors.accent,
                            backgroundColor: theme.colors.accent,
                            opacity: previewState.previewLoading || previewState.submitting ? 0.6 : 1,
                          },
                        ]}
                      >
                        <Icon name="Eye" size={13} color={theme.colors.accentForeground} />
                        <Text style={[styles.buttonText, { color: theme.colors.accentForeground }]}>
                          保存（预览 Diff）
                        </Text>
                      </Pressable>

                      <Pressable
                        testID={`pcc-hook-cancel-edit-btn-${group.groupId}`}
                        accessibilityRole="button"
                        onPress={() => {
                          setEditingGroupId(null);
                          setEditError(null);
                        }}
                        style={[
                          styles.button,
                          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 },
                        ]}
                      >
                        <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>取消</Text>
                      </Pressable>
                    </View>
                  </View>
                )}
              </View>
            );
          })
        )}
      </View>

      {/* ==================== 2. Paseo 生命周期 Hooks 层（全中文状态 + 脱敏环状日志） ==================== */}
      <View
        style={[
          styles.sectionCard,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={styles.titleGroup}>
          <Icon name="Zap" size={18} color={theme.colors.accent} />
          <View style={{ flexShrink: 1 }}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              Paseo 生命周期规则（server.addHook 探针与脱敏日志）
            </Text>
            <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
              关闭时彻底注销 addHook 零执行，开启时按事件单次触发并输出 Redactor 脱敏环状日志
            </Text>
          </View>
        </View>

        {paseoRules.map((rule) => {
          const ruleMeta = getPaseoRuleToggleMeta(rule.enabled);
          const ruleColor = resolveThemeToneColor(theme, ruleMeta.tone);
          return (
            <View
              key={rule.ruleId}
              testID={`pcc-paseo-rule-${rule.ruleId}`}
              style={[
                styles.groupCard,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <View style={styles.headerRow}>
                <View style={{ flexShrink: 1, gap: 2 }}>
                  <Text style={[styles.groupTitle, { color: theme.colors.foreground }]}>
                    {rule.ruleId}（{rule.event}）
                  </Text>
                  <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
                    {rule.description}
                  </Text>
                </View>

                <Pressable
                  testID={`pcc-paseo-rule-toggle-${rule.ruleId}`}
                  accessibilityRole="switch"
                  accessibilityState={{ checked: rule.enabled }}
                  onPress={() => {
                    void handleTogglePaseoRule(rule);
                  }}
                  style={[
                    styles.button,
                    { borderColor: ruleColor, backgroundColor: theme.colors.surface2 },
                  ]}
                >
                  <Text style={[styles.buttonText, { color: ruleColor }]}>{ruleMeta.label}</Text>
                </Pressable>
              </View>
            </View>
          );
        })}

        <View
          testID="pcc-paseo-hook-logs"
          style={[
            styles.logBox,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
          ]}
        >
          <Text style={[styles.groupTitle, { color: theme.colors.foreground }]}>
            最近脱敏执行日志（{recentLogs.length} 条）
          </Text>
          {recentLogs.length === 0 ? (
            <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
              暂无生命周期规则执行记录。
            </Text>
          ) : (
            recentLogs
              .slice(-20)
              .reverse()
              .map((log, idx) => {
                const logMeta = getPaseoLogStatusMeta(log.status);
                const logColor = resolveThemeToneColor(theme, logMeta.tone);
                return (
                  <View key={`${log.ts}-${log.ruleId}-${idx}`} style={styles.logLine}>
                    <View style={styles.titleGroup}>
                      <View
                        style={[
                          styles.badge,
                          { borderColor: logColor, backgroundColor: theme.colors.surface2 },
                        ]}
                      >
                        <Text style={[styles.badgeText, { color: logColor }]}>{logMeta.label}</Text>
                      </View>
                      <Text style={[styles.codeText, { color: theme.colors.foreground }]}>
                        [{log.ts}] {log.ruleId} · {log.event} · {log.durationMs}ms
                      </Text>
                    </View>
                    {log.detail && (
                      <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
                        {log.detail}
                      </Text>
                    )}
                  </View>
                );
              })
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

      {/* ==================== 5. 保存/清空前 Diff 预览与锚点防漂移弹窗 ==================== */}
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
        <Modal.Content>
          <View testID="pcc-hook-preview-modal" style={styles.previewModalBody}>
            <Text style={[styles.subText, { color: theme.colors.foregroundMuted }]}>
              确认写入时将自动创建写前快照，并校验文件 SHA-256 与预览载荷摘要（防并发漂移）。
            </Text>

            {previewState.previewLoading && (
              <Text
                testID="pcc-hook-preview-loading"
                style={[styles.subText, { color: theme.colors.foregroundMuted }]}
              >
                正在计算脱敏 Diff 与校验锚点...
              </Text>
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
                  { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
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
                      disabled={previewState.previewLoading || previewState.submitting}
                      onPress={() => {
                        void handleRepreview();
                      }}
                      style={[
                        styles.button,
                        {
                          borderColor: theme.colors.accent,
                          backgroundColor: theme.colors.surface0,
                          opacity: previewState.previewLoading || previewState.submitting ? 0.5 : 1,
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

            <View style={styles.modalFooter}>
              <Pressable
                testID="pcc-hook-preview-cancel-btn"
                accessibilityRole="button"
                disabled={previewState.submitting}
                onPress={handleClosePreviewModal}
                style={[
                  styles.button,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    opacity: previewState.submitting ? 0.5 : 1,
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
                style={[
                  styles.button,
                  {
                    borderColor: previewCanConfirm
                      ? previewIsDelete
                        ? theme.colors.statusDanger
                        : theme.colors.accent
                      : theme.colors.border,
                    backgroundColor: previewCanConfirm
                      ? previewIsDelete
                        ? theme.colors.statusDanger
                        : theme.colors.accent
                      : theme.colors.surface2,
                    opacity: previewCanConfirm ? 1 : 0.5,
                  },
                ]}
              >
                <Icon
                  name={previewIsDelete ? "Trash2" : "Check"}
                  size={14}
                  color={previewCanConfirm ? theme.colors.accentForeground : theme.colors.foregroundMuted}
                />
                <Text
                  style={[
                    styles.buttonText,
                    {
                      color: previewCanConfirm ? theme.colors.accentForeground : theme.colors.foregroundMuted,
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
    </View>
  );
}

const styles = StyleSheet.create({ // 纯 React Native 样式表（全量采用 tokens.ts 统一圆角/间距/字号/字重）
  root: {
    gap: PCC_SPACING.lg,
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
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    flexShrink: 1,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.sm,
    flexWrap: "wrap",
  },
  sectionTitle: {
    fontSize: PCC_FONT_SIZE.section,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  groupCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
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
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  badge: {
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 2,
    borderRadius: PCC_RADIUS.badge,
    borderWidth: 1,
  },
  lockBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.xs,
  },
  badgeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  button: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  compactButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.xs,
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: PCC_SPACING.xs,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  buttonText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  editorBox: {
    marginTop: PCC_SPACING.xs,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  modeGroup: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: 2,
    gap: 2,
  },
  modePill: {
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  modePillText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  draftList: {
    gap: PCC_SPACING.sm,
  },
  entryCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  entryTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  fieldBlock: {
    gap: PCC_SPACING.xs,
  },
  fieldLabel: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  fieldsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  fieldsColumn: {
    flexDirection: "column",
  },
  singleInput: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: PCC_FONT_SIZE.body,
  },
  monoInput: {
    fontFamily: "monospace",
  },
  presetRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.xs,
  },
  presetChip: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.badge,
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 2,
  },
  codeInput: {
    minHeight: 130,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    padding: PCC_SPACING.sm,
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
  },
  logBox: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: 6,
  },
  logLine: {
    gap: PCC_SPACING.xs,
  },
  codeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
  },
  previewModalBody: {
    gap: PCC_SPACING.md,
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
  },
});
