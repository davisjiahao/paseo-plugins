import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、记忆化与引用钩子
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native"; // 仅引入纯 RN 布局与文本原语（严禁导入裸 TextInput）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 宿主主题色板类型
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 钩子
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui"; // 严格使用宿主 UI 套件 Modal、TextInput、Icon 与 Toast
import {
  hooksCreateCliGroupRpc,
  hooksPreviewCliGroupRpc,
  hooksValidateEntryRpc,
} from "../../../shared/rpc"; // 引入新建 Hook 组、保存前 Diff 预览与只读规则校验 RPC
import type { PreviewFileDiff } from "../../../shared/types"; // 引入脱敏单文件结构化 Diff 类型
import { DiffPreviewContent } from "../../shell/DiffPreviewContent"; // 复用结构化红绿 Diff 预览组件
import { FormField } from "../../shell/FormField"; // 复用 B2a 统一表单域容器
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "../../shell/tokens"; // 引入共享尺寸 Token（零硬编码静态 hex）
import { DirtyGuardBanner, useDirtyCloseGuard } from "../../shell/useDirtyCloseGuard"; // 复用 B2a 未保存关闭守卫与行内确认横幅
import {
  HOOK_BUILDER_EVENTS_BY_TARGET,
  HOOK_BUILDER_TEMPLATES,
  buildDefaultHookGroupId,
  builderRulesToCliEntries,
  createEmptyHookBuilderRule,
  createRuleFromHookTemplate,
  formatBuilderRulesJson,
  parseBuilderJsonWithLocation,
  resolveEventForTarget,
  resolveHookBuilderTargetStates,
  testHookMatcherSample,
  type HookBuilderRuleDraft,
  type HookBuilderTargetMode,
  type HookBuilderTemplate,
} from "./hook-builder-helpers"; // 引入 Hook 构建器模板、动态事件表、ReDoS 安全正则试匹配与双向转换辅助函数
import type { CliHookGroupItem, CliHookTargetId } from "./hooks-tab-helpers"; // 复用既有分组视图与目标枚举类型

// 改动原因：落地 B2b Hook 可视化新建构建器弹窗；业务背景：支持可写 CLI 选择（灰显已存在用户组与只读 Pi）、4 套场景模板、可视化/JSON 双向切换、动态事件胶囊、正则试匹配沙盒、只读路径校验及两步 Diff 预览写盘；影响范围：client/tabs/hooks/HookGroupBuilderModal.tsx

interface EntryValidationFeedback { // 单条规则只读校验回执（pcc.hooks.validate_entry）
  readonly loading: boolean;
  readonly valid?: boolean;
  readonly commandExists?: boolean;
  readonly executable?: boolean;
  readonly commandExecutable?: string;
  readonly regexValid?: boolean;
  readonly regexError?: string;
  readonly warnings: string[];
  readonly errorMessage?: string;
}

interface CreatePreviewPayload { // 第二步 Diff 预览快照与防漂移锚点
  readonly targetId: CliHookTargetId;
  readonly groupId: string;
  readonly entries: Array<Record<string, unknown>>;
  readonly file: PreviewFileDiff;
  readonly expectedFileSha256: string;
  readonly previewDigest: string;
}

export interface HookGroupBuilderModalProps { // Hook 新建构建器弹窗入参
  readonly open: boolean;
  readonly theme: PluginTheme;
  readonly existingGroups: readonly CliHookGroupItem[];
  readonly onCreated: () => void | Promise<void>;
  readonly onClose: () => void;
}

const builderStyles = StyleSheet.create({ // Flex 单滚区 + 固定底栏布局（零硬编码静态 hex）
  shell: {
    flex: 1,
    minHeight: 0,
    maxHeight: 640,
    gap: PCC_SPACING.md,
  },
  scrollArea: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    gap: PCC_SPACING.md,
    paddingBottom: PCC_SPACING.sm,
  },
  stepRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  stepBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: PCC_RADIUS.badge,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 3,
  },
  stepBadgeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  sectionBlock: {
    gap: PCC_SPACING.xs,
  },
  sectionTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  hintText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.xs,
  },
  targetCard: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 6,
    gap: 2,
    minWidth: 135,
  },
  targetTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  targetTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  targetSub: {
    fontSize: PCC_FONT_SIZE.micro,
  },
  templateChip: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 6,
    gap: 2,
  },
  templateTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  modeBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  modeGroup: {
    flexDirection: "row",
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: 2,
    gap: 2,
  },
  modePill: {
    borderRadius: 6,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 5,
  },
  modePillText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  ruleCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  ruleHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
  },
  eventChip: {
    borderRadius: PCC_RADIUS.badge,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 3,
  },
  eventChipText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  input: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: PCC_FONT_SIZE.body,
  },
  monoInput: {
    fontFamily: "monospace",
  },
  jsonTextarea: {
    minHeight: 200,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.sm,
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
    textAlignVertical: "top",
  },
  inlineRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  sandboxBox: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.sm,
    gap: PCC_SPACING.xs,
  },
  feedbackBox: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.sm,
    gap: 4,
  },
  feedbackText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 15,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    borderTopWidth: 1,
    paddingTop: PCC_SPACING.md,
  },
  footerActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  button: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 7,
  },
  compactButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 5,
  },
  buttonText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});

export function HookGroupBuilderModal({
  open,
  theme,
  existingGroups,
  onCreated,
  onClose,
}: HookGroupBuilderModalProps) {
  const toast = useToast();
  const previewCliGroup = useRpc(hooksPreviewCliGroupRpc);
  const createCliGroup = useRpc(hooksCreateCliGroupRpc);
  const validateEntry = useRpc(hooksValidateEntryRpc);

  const targetStates = useMemo(
    () => resolveHookBuilderTargetStates(existingGroups),
    [existingGroups],
  );
  const firstCreatableTarget = useMemo(
    () => targetStates.find((item) => item.creatable)?.targetId ?? null,
    [targetStates],
  );

  const [step, setStep] = useState<"compose" | "preview">("compose");
  const [selectedTarget, setSelectedTarget] = useState<CliHookTargetId | null>(firstCreatableTarget);
  const [mode, setMode] = useState<HookBuilderTargetMode>("visual");
  const [rules, setRules] = useState<HookBuilderRuleDraft[]>([]);
  const [jsonDraft, setJsonDraft] = useState("[]");
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [activeTemplateId, setActiveTemplateId] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);

  const [validationByRuleId, setValidationByRuleId] = useState<Record<string, EntryValidationFeedback>>({});
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewData, setPreviewData] = useState<CreatePreviewPayload | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [staleDetected, setStaleDetected] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const previewSeqRef = useRef(0);
  const prevOpenRef = useRef(false);

  const resetBuilderState = useCallback(
    (initialTarget: CliHookTargetId | null) => {
      previewSeqRef.current += 1;
      setStep("compose");
      setSelectedTarget(initialTarget);
      setMode("visual");
      const initialRules = initialTarget ? [createEmptyHookBuilderRule(initialTarget, 0)] : [];
      setRules(initialRules);
      setJsonDraft(initialTarget ? formatBuilderRulesJson(initialTarget, initialRules) : "[]");
      setJsonError(null);
      setActiveTemplateId(null);
      setDirty(false);
      setValidationByRuleId({});
      setPreviewLoading(false);
      setPreviewData(null);
      setPreviewError(null);
      setStaleDetected(false);
      setSubmitting(false);
    },
    [],
  );

  // 仅在弹窗由关闭 -> 打开跃迁时重置状态，防止后台 pcc.events.stream 列表刷新清空未保存草稿
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!wasOpen && open) {
      resetBuilderState(firstCreatableTarget);
    }
  }, [open, firstCreatableTarget, resetBuilderState]);

  const dirtyGuard = useDirtyCloseGuard({
    isDirty: dirty,
    defaultPrompt: "存在未保存的 Hook 规则草稿，确认放弃改动并关闭构建器吗？",
    onConfirmClose: () => {
      onClose();
    },
  });

  const handleSelectTarget = useCallback(
    (targetId: CliHookTargetId) => {
      const targetInfo = targetStates.find((t) => t.targetId === targetId);
      if (!targetInfo || !targetInfo.creatable) return;
      setSelectedTarget(targetId);
      setRules((prev) => {
        const nextRules =
          prev.length > 0
            ? prev.map((rule) => ({
                ...rule,
                event: resolveEventForTarget(targetId, rule.event),
              }))
            : [createEmptyHookBuilderRule(targetId, 0)];
        setJsonDraft(formatBuilderRulesJson(targetId, nextRules));
        return nextRules;
      });
      setValidationByRuleId({});
      setJsonError(null);
      setPreviewError(null);
    },
    [targetStates],
  );

  const handleApplyTemplate = useCallback(
    (template: HookBuilderTemplate) => {
      if (!selectedTarget) return;
      const templatedRule = createRuleFromHookTemplate(template, selectedTarget);
      const nextRules = [templatedRule];
      setRules(nextRules);
      setJsonDraft(formatBuilderRulesJson(selectedTarget, nextRules));
      setActiveTemplateId(template.id);
      setMode("visual");
      setJsonError(null);
      setPreviewError(null);
      setValidationByRuleId({});
      setDirty(true);
    },
    [selectedTarget],
  );

  const handleSwitchMode = useCallback(
    (nextMode: HookBuilderTargetMode) => {
      if (!selectedTarget || nextMode === mode) return;
      if (nextMode === "json") {
        setJsonDraft(formatBuilderRulesJson(selectedTarget, rules));
        setJsonError(null);
        setMode("json");
        return;
      }
      const parsed = parseBuilderJsonWithLocation(jsonDraft, selectedTarget);
      if (!parsed.ok) {
        setJsonError(parsed.error);
        return;
      }
      setRules(parsed.rules);
      setJsonError(null);
      setMode("visual");
    },
    [jsonDraft, mode, rules, selectedTarget],
  );

  const handleUpdateRule = useCallback(
    (ruleId: string, patch: Partial<HookBuilderRuleDraft>) => {
      setRules((prev) => prev.map((item) => (item.id === ruleId ? { ...item, ...patch } : item)));
      setDirty(true);
      setPreviewError(null);
      if (patch.event !== undefined || patch.matcher !== undefined || patch.command !== undefined) {
        setValidationByRuleId((prev) => {
          if (!prev[ruleId]) return prev;
          const next = { ...prev };
          delete next[ruleId];
          return next;
        });
      }
    },
    [],
  );

  const handleAddRule = useCallback(() => {
    if (!selectedTarget) return;
    setRules((prev) => [...prev, createEmptyHookBuilderRule(selectedTarget, prev.length)]);
    setDirty(true);
  }, [selectedTarget]);

  const handleRemoveRule = useCallback((ruleId: string) => {
    setRules((prev) => prev.filter((item) => item.id !== ruleId));
    setDirty(true);
  }, []);

  const handleValidateRuleCommand = useCallback(
    async (rule: HookBuilderRuleDraft) => {
      if (!selectedTarget) return;
      setValidationByRuleId((prev) => ({
        ...prev,
        [rule.id]: { loading: true, warnings: [] },
      }));
      try {
        const res = await validateEntry({
          target: selectedTarget,
          event: rule.event,
          matcher: rule.matcher.trim() || undefined,
          command: rule.command,
        });
        setValidationByRuleId((prev) => ({
          ...prev,
          [rule.id]: {
            loading: false,
            valid: res.valid,
            commandExists: res.commandExists,
            executable: res.executable,
            commandExecutable: res.commandExecutable,
            regexValid: res.regexValid,
            regexError: res.regexError,
            warnings: res.warnings,
          },
        }));
      } catch (err) {
        setValidationByRuleId((prev) => ({
          ...prev,
          [rule.id]: {
            loading: false,
            valid: false,
            warnings: [],
            errorMessage: err instanceof Error ? err.message : "只读路径校验调用失败",
          },
        }));
      }
    },
    [selectedTarget, validateEntry],
  );

  const runPreview = useCallback(
    async (targetId: CliHookTargetId, entries: Array<Record<string, unknown>>) => {
      const groupId = buildDefaultHookGroupId(targetId);
      const seq = previewSeqRef.current + 1;
      previewSeqRef.current = seq;
      setPreviewLoading(true);
      setPreviewError(null);
      setStaleDetected(false);

      try {
        const res = await previewCliGroup({
          targetId,
          groupId,
          action: "create",
          entries,
        });
        if (previewSeqRef.current !== seq) return;
        if (!res.ok) {
          setPreviewError(`[${res.code}] ${res.message}`);
          setPreviewLoading(false);
          return;
        }
        setPreviewData({
          targetId,
          groupId,
          entries,
          file: res.file,
          expectedFileSha256: res.expectedFileSha256,
          previewDigest: res.previewDigest,
        });
        setPreviewLoading(false);
        setStep("preview");
      } catch (err) {
        if (previewSeqRef.current !== seq) return;
        setPreviewError(err instanceof Error ? err.message : "计算新建 Hook Diff 预览失败");
        setPreviewLoading(false);
      }
    },
    [previewCliGroup],
  );

  const handleRequestPreview = useCallback(async () => {
    if (!selectedTarget) {
      setPreviewError("当前没有可新建用户组的目标 CLI（所有可写 CLI 均已存在 user 组，Pi 为物理只读）");
      return;
    }

    let entries: Array<Record<string, unknown>>;
    if (mode === "json") {
      const parsed = parseBuilderJsonWithLocation(jsonDraft, selectedTarget);
      if (!parsed.ok) {
        setJsonError(parsed.error);
        return;
      }
      if (parsed.entries.length === 0) {
        const emptyMsg = "请至少保留 1 条 Hook 规则后再预览 Diff";
        setJsonError(emptyMsg);
        setPreviewError(emptyMsg);
        return;
      }
      entries = parsed.entries;
      setRules(parsed.rules);
    } else {
      if (rules.length === 0) {
        setPreviewError("请至少保留 1 条 Hook 规则后再预览 Diff");
        return;
      }
      for (let i = 0; i < rules.length; i += 1) {
        const rule = rules[i]!;
        if (!rule.command.trim()) {
          setPreviewError(`规则 #${i + 1} 缺少执行命令（command），请填写后重试`);
          return;
        }
        const matcherCheck = testHookMatcherSample(rule.matcher, rule.sampleInput);
        if (matcherCheck.status === "invalid") {
          setPreviewError(`规则 #${i + 1} 的 matcher 正则不合法：${matcherCheck.detail}`);
          return;
        }
      }
      entries = builderRulesToCliEntries(selectedTarget, rules);
    }

    setJsonError(null);
    await runPreview(selectedTarget, entries);
  }, [jsonDraft, mode, rules, runPreview, selectedTarget]);

  const handleConfirmCreate = useCallback(async () => {
    if (!previewData || submitting || previewLoading || staleDetected) return;
    setSubmitting(true);
    setPreviewError(null);
    try {
      const res = await createCliGroup({
        targetId: previewData.targetId,
        groupId: previewData.groupId,
        entries: previewData.entries,
        expectedFileSha256: previewData.expectedFileSha256.length > 0 ? previewData.expectedFileSha256 : null,
        previewDigest: previewData.previewDigest,
      });
      if (res.ok) {
        toast.show(`已新建 Hook 规则组 ${previewData.groupId}（写前快照 ${res.snapshotId}）`, {
          variant: "success",
        });
        setDirty(false);
        await onCreated();
        onClose();
      } else {
        const isStale = res.code === "PREVIEW_STALE" || res.code === "PREVIEW_PAYLOAD_MISMATCH";
        setStaleDetected(isStale);
        setPreviewError(`[${res.code}] ${res.message}`);
        toast.error(res.message);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "新建 Hook 规则组失败";
      setPreviewError(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  }, [createCliGroup, onClose, onCreated, previewData, previewLoading, staleDetected, submitting, toast]);

  const supportedEvents = selectedTarget ? HOOK_BUILDER_EVENTS_BY_TARGET[selectedTarget] : [];
  const activeGroupId = selectedTarget ? buildDefaultHookGroupId(selectedTarget) : null;

  return (
    <Modal
      title={step === "preview" && activeGroupId ? `新建 Hook 预览 Diff · ${activeGroupId}` : "新建 Hook 规则组"}
      icon={<Icon name="Webhook" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          dirtyGuard.requestClose();
        }
      }}
    >
      <Modal.Content scrollable={false}>
        <View testID="pcc-hook-builder-modal" style={builderStyles.shell}>
          {/* 顶部步骤指示与未保存拦截横幅 */}
          <View style={builderStyles.stepRow}>
            <View
              style={[
                builderStyles.stepBadge,
                {
                  borderColor: step === "compose" ? theme.colors.accent : theme.colors.statusSuccess,
                  backgroundColor: theme.colors.surface2,
                },
              ]}
            >
              <Text
                style={[
                  builderStyles.stepBadgeText,
                  { color: step === "compose" ? theme.colors.accent : theme.colors.statusSuccess },
                ]}
              >
                {step === "compose" ? "第 1/2 步 · 可视化规则构建" : "第 2/2 步 · 审阅脱敏 Diff 并落盘"}
              </Text>
            </View>
            {activeGroupId ? (
              <Text style={[builderStyles.hintText, { color: theme.colors.foregroundMuted }]}>
                将创建受管分组：{activeGroupId}（100% 保留既有受保护组）
              </Text>
            ) : null}
          </View>

          <DirtyGuardBanner
            theme={theme}
            visible={dirtyGuard.guardVisible}
            message={dirtyGuard.promptMessage}
            onContinue={dirtyGuard.continueEditing}
            onDiscard={dirtyGuard.discardAndClose}
            testID="pcc-hook-builder-dirty-guard"
          />

          {/* 单滚区正文 */}
          <ScrollView style={builderStyles.scrollArea} contentContainerStyle={builderStyles.scrollContent}>
            {step === "compose" ? (
              <>
                {/* 1. 目标 CLI 选择 */}
                <View style={builderStyles.sectionBlock}>
                  <Text style={[builderStyles.sectionTitle, { color: theme.colors.foreground }]}>
                    1. 选择目标 CLI（仅允许新建受管 user 分组）
                  </Text>
                  <View style={builderStyles.chipRow}>
                    {targetStates.map((target) => {
                      const selected = selectedTarget === target.targetId;
                      return (
                        <Pressable
                          key={target.targetId}
                          testID={`pcc-hook-builder-target-${target.targetId}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected, disabled: !target.creatable }}
                          disabled={!target.creatable}
                          onPress={() => handleSelectTarget(target.targetId)}
                          style={[
                            builderStyles.targetCard,
                            {
                              borderColor: selected ? theme.colors.accent : theme.colors.border,
                              backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                              opacity: target.creatable ? 1 : 0.48,
                            },
                          ]}
                        >
                          <View style={builderStyles.targetTitleRow}>
                            {target.readonly ? (
                              <Icon name="Lock" size={12} color={theme.colors.statusDanger} />
                            ) : null}
                            <Text
                              style={[
                                builderStyles.targetTitle,
                                {
                                  color: selected
                                    ? theme.colors.accent
                                    : target.creatable
                                      ? theme.colors.foreground
                                      : theme.colors.foregroundMuted,
                                },
                              ]}
                            >
                              {target.label}
                            </Text>
                          </View>
                          <Text style={[builderStyles.targetSub, { color: theme.colors.foregroundMuted }]}>
                            {target.disabledReason
                              ? target.readonly
                                ? "物理只读 · 禁止新建"
                                : "已存在 user 组"
                              : target.hasProtectedGroups
                                ? `${target.configPathHint} · 与受保护组共存`
                                : target.configPathHint}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>

                  {targetStates.some((t) => !t.creatable) ? (
                    <Text style={[builderStyles.hintText, { color: theme.colors.foregroundMuted }]}>
                      灰显说明：已存在用户组的 CLI 请直接在列表卡片点击「编辑」；Pi 独立扩展脚本为物理只读受保护资源，不支持声明式新建。
                    </Text>
                  ) : null}
                </View>

                {/* 2. 4 套高频场景模板胶囊 */}
                <View style={builderStyles.sectionBlock}>
                  <Text style={[builderStyles.sectionTitle, { color: theme.colors.foreground }]}>
                    2. 一键套用场景模板（可选）
                  </Text>
                  <View style={builderStyles.chipRow}>
                    {HOOK_BUILDER_TEMPLATES.map((tpl) => {
                      const active = activeTemplateId === tpl.id;
                      return (
                        <Pressable
                          key={tpl.id}
                          testID={`pcc-hook-builder-template-${tpl.id}`}
                          accessibilityRole="button"
                          disabled={!selectedTarget}
                          onPress={() => handleApplyTemplate(tpl)}
                          style={[
                            builderStyles.templateChip,
                            {
                              borderColor: active ? theme.colors.accent : theme.colors.border,
                              backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                              opacity: selectedTarget ? 1 : 0.45,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              builderStyles.templateTitle,
                              { color: active ? theme.colors.accent : theme.colors.foreground },
                            ]}
                          >
                            {tpl.title} · {tpl.badge}
                          </Text>
                          <Text style={[builderStyles.targetSub, { color: theme.colors.foregroundMuted }]}>
                            {tpl.description}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                {/* 3. 可视化构建器 / JSON 双向切换 */}
                <View style={builderStyles.modeBar}>
                  <View
                    style={[
                      builderStyles.modeGroup,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                    ]}
                  >
                    <Pressable
                      testID="pcc-hook-builder-mode-visual"
                      accessibilityRole="tab"
                      accessibilityState={{ selected: mode === "visual" }}
                      onPress={() => handleSwitchMode("visual")}
                      style={[
                        builderStyles.modePill,
                        { backgroundColor: mode === "visual" ? theme.colors.surface2 : "transparent" },
                      ]}
                    >
                      <Text
                        style={[
                          builderStyles.modePillText,
                          { color: mode === "visual" ? theme.colors.accent : theme.colors.foregroundMuted },
                        ]}
                      >
                        可视化构建器
                      </Text>
                    </Pressable>
                    <Pressable
                      testID="pcc-hook-builder-mode-json"
                      accessibilityRole="tab"
                      accessibilityState={{ selected: mode === "json" }}
                      onPress={() => handleSwitchMode("json")}
                      style={[
                        builderStyles.modePill,
                        { backgroundColor: mode === "json" ? theme.colors.surface2 : "transparent" },
                      ]}
                    >
                      <Text
                        style={[
                          builderStyles.modePillText,
                          { color: mode === "json" ? theme.colors.accent : theme.colors.foregroundMuted },
                        ]}
                      >
                        JSON 模式
                      </Text>
                    </Pressable>
                  </View>

                  {mode === "visual" && selectedTarget ? (
                    <Pressable
                      testID="pcc-hook-builder-add-rule-btn"
                      accessibilityRole="button"
                      onPress={handleAddRule}
                      style={[
                        builderStyles.compactButton,
                        { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface1 },
                      ]}
                    >
                      <Icon name="Plus" size={12} color={theme.colors.accent} />
                      <Text style={[builderStyles.stepBadgeText, { color: theme.colors.accent }]}>
                        新增规则条目
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                {mode === "visual" ? (
                  <View style={{ gap: PCC_SPACING.sm }}>
                    {rules.map((rule, idx) => {
                      const matchResult = testHookMatcherSample(rule.matcher, rule.sampleInput);
                      const validation = validationByRuleId[rule.id];
                      const matchStatusColor =
                        matchResult.status === "match"
                          ? theme.colors.statusSuccess
                          : matchResult.status === "invalid"
                            ? theme.colors.statusDanger
                            : matchResult.status === "no_match"
                              ? theme.colors.statusWarning
                              : theme.colors.foregroundMuted;

                      return (
                        <View
                          key={rule.id}
                          testID={`pcc-hook-builder-rule-${idx}`}
                          style={[
                            builderStyles.ruleCard,
                            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                          ]}
                        >
                          <View style={builderStyles.ruleHeader}>
                            <Text style={[builderStyles.sectionTitle, { color: theme.colors.foreground }]}>
                              规则 #{idx + 1}
                            </Text>
                            {rules.length > 1 ? (
                              <Pressable
                                testID={`pcc-hook-builder-remove-rule-${idx}`}
                                accessibilityRole="button"
                                onPress={() => handleRemoveRule(rule.id)}
                                style={[
                                  builderStyles.compactButton,
                                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                                ]}
                              >
                                <Icon name="Trash2" size={12} color={theme.colors.statusDanger} />
                                <Text style={[builderStyles.stepBadgeText, { color: theme.colors.statusDanger }]}>
                                  移除
                                </Text>
                              </Pressable>
                            ) : null}
                          </View>

                          {/* 动态事件胶囊 */}
                          <FormField
                            theme={theme}
                            label="触发事件（event）"
                            required
                            hint={selectedTarget ? `当前 ${selectedTarget} 合法事件白名单` : undefined}
                          >
                            <View style={builderStyles.chipRow}>
                              {supportedEvents.map((ev) => {
                                const active = rule.event === ev;
                                return (
                                  <Pressable
                                    key={ev}
                                    testID={`pcc-hook-builder-event-${idx}-${ev}`}
                                    accessibilityRole="button"
                                    accessibilityState={{ selected: active }}
                                    onPress={() => handleUpdateRule(rule.id, { event: ev })}
                                    style={[
                                      builderStyles.eventChip,
                                      {
                                        borderColor: active ? theme.colors.accent : theme.colors.border,
                                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                                      },
                                    ]}
                                  >
                                    <Text
                                      style={[
                                        builderStyles.eventChipText,
                                        { color: active ? theme.colors.accent : theme.colors.foregroundMuted },
                                      ]}
                                    >
                                      {ev}
                                    </Text>
                                  </Pressable>
                                );
                              })}
                            </View>
                          </FormField>

                          {/* matcher 正则 + 实时试匹配沙盒 */}
                          <FormField
                            theme={theme}
                            label="匹配器正则（matcher，可选）"
                            status={matchResult.status === "invalid" ? "error" : matchResult.status === "match" ? "valid" : "idle"}
                            message={matchResult.status === "invalid" ? matchResult.detail : null}
                          >
                            <TextInput
                              testID={`pcc-hook-builder-matcher-${idx}`}
                              value={rule.matcher}
                              onChangeText={(text) => handleUpdateRule(rule.id, { matcher: text })}
                              autoCapitalize="none"
                              autoCorrect={false}
                              placeholder="如 ^(Bash|Write)$（留空匹配全部，长度 <= 256）"
                              placeholderTextColor={theme.colors.foregroundMuted}
                              style={[
                                builderStyles.input,
                                builderStyles.monoInput,
                                {
                                  borderColor:
                                    matchResult.status === "invalid"
                                      ? theme.colors.statusDanger
                                      : theme.colors.border,
                                  backgroundColor: theme.colors.surface1,
                                  color: theme.colors.foreground,
                                },
                              ]}
                            />
                          </FormField>

                          <View
                            testID={`pcc-hook-builder-sandbox-${idx}`}
                            style={[
                              builderStyles.sandboxBox,
                              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                            ]}
                          >
                            <Text style={[builderStyles.hintText, { color: theme.colors.foregroundMuted }]}>
                              正则试匹配沙盒（纯前端实时验证，内置 ReDoS 防护）
                            </Text>
                            <TextInput
                              testID={`pcc-hook-builder-sample-${idx}`}
                              value={rule.sampleInput}
                              onChangeText={(text) => handleUpdateRule(rule.id, { sampleInput: text })}
                              autoCapitalize="none"
                              autoCorrect={false}
                              placeholder="输入样本文本测试命中，如 Bash / Write / Edit"
                              placeholderTextColor={theme.colors.foregroundMuted}
                              style={[
                                builderStyles.input,
                                {
                                  borderColor: theme.colors.border,
                                  backgroundColor: theme.colors.surface0,
                                  color: theme.colors.foreground,
                                },
                              ]}
                            />
                            <Text
                              testID={`pcc-hook-builder-sample-result-${idx}`}
                              style={[builderStyles.feedbackText, { color: matchStatusColor }]}
                            >
                              {matchResult.detail}
                            </Text>
                          </View>

                          {/* 命令输入 + 只读路径校验按钮 */}
                          <FormField
                            theme={theme}
                            label="执行命令（command）"
                            required
                            rightAccessory={
                              <Pressable
                                testID={`pcc-hook-builder-validate-btn-${idx}`}
                                accessibilityRole="button"
                                disabled={!selectedTarget || !rule.command.trim() || validation?.loading}
                                onPress={() => {
                                  void handleValidateRuleCommand(rule);
                                }}
                                style={[
                                  builderStyles.compactButton,
                                  {
                                    borderColor: theme.colors.accent,
                                    backgroundColor: theme.colors.surface1,
                                    opacity: !selectedTarget || !rule.command.trim() || validation?.loading ? 0.45 : 1,
                                  },
                                ]}
                              >
                                <Icon name="ShieldCheck" size={12} color={theme.colors.accent} />
                                <Text style={[builderStyles.stepBadgeText, { color: theme.colors.accent }]}>
                                  {validation?.loading ? "校验中..." : "校验路径"}
                                </Text>
                              </Pressable>
                            }
                          >
                            <TextInput
                              testID={`pcc-hook-builder-command-${idx}`}
                              value={rule.command}
                              onChangeText={(text) => handleUpdateRule(rule.id, { command: text })}
                              autoCapitalize="none"
                              autoCorrect={false}
                              placeholder="输入可执行命令或脚本绝对路径（校验路径仅只读探测，绝不执行命令）"
                              placeholderTextColor={theme.colors.foregroundMuted}
                              style={[
                                builderStyles.input,
                                builderStyles.monoInput,
                                {
                                  borderColor: theme.colors.border,
                                  backgroundColor: theme.colors.surface1,
                                  color: theme.colors.foreground,
                                },
                              ]}
                            />
                          </FormField>

                          {validation && !validation.loading ? (
                            <View
                              testID={`pcc-hook-builder-validate-result-${idx}`}
                              style={[
                                builderStyles.feedbackBox,
                                {
                                  borderColor: validation.valid
                                    ? theme.colors.statusSuccess
                                    : theme.colors.statusWarning,
                                  backgroundColor: theme.colors.surface2,
                                },
                              ]}
                            >
                              {validation.errorMessage ? (
                                <Text style={[builderStyles.feedbackText, { color: theme.colors.statusDanger }]}>
                                  {validation.errorMessage}
                                </Text>
                              ) : (
                                <>
                                  <Text
                                    style={[
                                      builderStyles.feedbackText,
                                      {
                                        color: validation.valid
                                          ? theme.colors.statusSuccess
                                          : theme.colors.statusWarning,
                                      },
                                    ]}
                                  >
                                    {validation.valid
                                      ? `只读路径校验通过：${validation.commandExecutable ?? "可执行文件就绪"}`
                                      : `只读校验提醒（存在：${validation.commandExists ? "是" : "否"} · 可执行：${validation.executable ? "是" : "否"}）`}
                                  </Text>
                                  {validation.warnings.map((w, wIdx) => (
                                    <Text
                                      key={`${wIdx}-${w}`}
                                      style={[builderStyles.feedbackText, { color: theme.colors.foreground }]}
                                    >
                                      • {w}
                                    </Text>
                                  ))}
                                </>
                              )}
                            </View>
                          ) : null}

                          {/* 超时秒数 */}
                          <FormField theme={theme} label="超时时间（秒，可选）">
                            <TextInput
                              testID={`pcc-hook-builder-timeout-${idx}`}
                              value={rule.timeoutSec}
                              onChangeText={(text) => handleUpdateRule(rule.id, { timeoutSec: text })}
                              keyboardType="numeric"
                              placeholder="如 10"
                              placeholderTextColor={theme.colors.foregroundMuted}
                              style={[
                                builderStyles.input,
                                {
                                  borderColor: theme.colors.border,
                                  backgroundColor: theme.colors.surface1,
                                  color: theme.colors.foreground,
                                },
                              ]}
                            />
                          </FormField>
                        </View>
                      );
                    })}
                  </View>
                ) : (
                  <FormField
                    theme={theme}
                    label="Hook 规则 JSON 数组"
                    hint="切换回可视化构建器或预览 Diff 时自动校验语法与结构"
                    status={jsonError ? "error" : "idle"}
                    message={jsonError}
                  >
                    <TextInput
                      testID="pcc-hook-builder-json-input"
                      multiline
                      value={jsonDraft}
                      onChangeText={(text) => {
                        setJsonDraft(text);
                        setJsonError(null);
                        setDirty(true);
                      }}
                      autoCapitalize="none"
                      autoCorrect={false}
                      style={[
                        builderStyles.jsonTextarea,
                        {
                          borderColor: jsonError ? theme.colors.statusDanger : theme.colors.border,
                          backgroundColor: theme.colors.surface0,
                          color: theme.colors.foreground,
                        },
                      ]}
                    />
                  </FormField>
                )}

                {previewError ? (
                  <View
                    testID="pcc-hook-builder-error"
                    accessibilityRole="alert"
                    style={[
                      builderStyles.feedbackBox,
                      { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
                    ]}
                  >
                    <Text style={[builderStyles.feedbackText, { color: theme.colors.statusDanger }]}>
                      {previewError}
                    </Text>
                  </View>
                ) : null}
              </>
            ) : (
              /* 第 2 步：变更 Diff 预览与锚点确认 */
              <>
                <Text style={[builderStyles.hintText, { color: theme.colors.foregroundMuted }]}>
                  确认写入时将自动创建写前快照，并校验文件 SHA-256 与预览摘要（防并发漂移）；受保护组与非 hooks 顶层配置 100% 原样保留。
                </Text>

                {previewData ? (
                  <DiffPreviewContent
                    theme={theme}
                    files={[previewData.file]}
                    testIDPrefix="pcc-hook-builder-diff"
                  />
                ) : null}

                {previewError ? (
                  <View
                    testID="pcc-hook-builder-preview-error"
                    accessibilityRole="alert"
                    style={[
                      builderStyles.feedbackBox,
                      { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
                    ]}
                  >
                    <View style={builderStyles.inlineRow}>
                      <Text style={[builderStyles.feedbackText, { color: theme.colors.statusDanger, flex: 1 }]}>
                        {previewError}
                      </Text>
                      {staleDetected && previewData ? (
                        <Pressable
                          testID="pcc-hook-builder-repreview-btn"
                          accessibilityRole="button"
                          disabled={previewLoading || submitting}
                          onPress={() => {
                            void runPreview(previewData.targetId, previewData.entries);
                          }}
                          style={[
                            builderStyles.compactButton,
                            { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 },
                          ]}
                        >
                          <Icon name="RefreshCw" size={12} color={theme.colors.accent} />
                          <Text style={[builderStyles.stepBadgeText, { color: theme.colors.accent }]}>
                            {previewLoading ? "重算中..." : "重新预览"}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  </View>
                ) : null}
              </>
            )}
          </ScrollView>

          {/* 固定底栏 */}
          <View style={[builderStyles.footer, { borderTopColor: theme.colors.border }]}>
            {step === "preview" ? (
              <Pressable
                testID="pcc-hook-builder-back-btn"
                accessibilityRole="button"
                disabled={submitting}
                onPress={() => {
                  setStep("compose");
                  setPreviewError(null);
                  setStaleDetected(false);
                }}
                style={[
                  builderStyles.button,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    opacity: submitting ? 0.5 : 1,
                  },
                ]}
              >
                <Icon name="ArrowLeft" size={14} color={theme.colors.foreground} />
                <Text style={[builderStyles.buttonText, { color: theme.colors.foreground }]}>返回编辑</Text>
              </Pressable>
            ) : (
              <Text style={[builderStyles.hintText, { color: theme.colors.foregroundMuted }]}>
                写前自动快照 · 零触碰受保护组
              </Text>
            )}

            <View style={builderStyles.footerActions}>
              <Pressable
                testID="pcc-hook-builder-cancel-btn"
                accessibilityRole="button"
                disabled={submitting}
                onPress={() => dirtyGuard.requestClose()}
                style={[
                  builderStyles.button,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    opacity: submitting ? 0.5 : 1,
                  },
                ]}
              >
                <Text style={[builderStyles.buttonText, { color: theme.colors.foreground }]}>取消</Text>
              </Pressable>

              {step === "compose" ? (
                <Pressable
                  testID="pcc-hook-builder-preview-btn"
                  accessibilityRole="button"
                  disabled={!selectedTarget || previewLoading}
                  onPress={() => {
                    void handleRequestPreview();
                  }}
                  style={[
                    builderStyles.button,
                    {
                      borderColor: selectedTarget ? theme.colors.accent : theme.colors.border,
                      backgroundColor: selectedTarget ? theme.colors.accent : theme.colors.surface2,
                      opacity: !selectedTarget || previewLoading ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon
                    name="Eye"
                    size={14}
                    color={selectedTarget ? theme.colors.accentForeground : theme.colors.foregroundMuted}
                  />
                  <Text
                    style={[
                      builderStyles.buttonText,
                      {
                        color: selectedTarget ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {previewLoading ? "生成预览中..." : "预览变更 Diff →"}
                  </Text>
                </Pressable>
              ) : (
                <Pressable
                  testID="pcc-hook-builder-confirm-btn"
                  accessibilityRole="button"
                  disabled={!previewData || previewLoading || submitting || staleDetected}
                  onPress={() => {
                    void handleConfirmCreate();
                  }}
                  style={[
                    builderStyles.button,
                    {
                      borderColor:
                        previewData && !staleDetected ? theme.colors.accent : theme.colors.border,
                      backgroundColor:
                        previewData && !staleDetected ? theme.colors.accent : theme.colors.surface2,
                      opacity: !previewData || previewLoading || submitting || staleDetected ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon
                    name="Check"
                    size={14}
                    color={
                      previewData && !staleDetected
                        ? theme.colors.accentForeground
                        : theme.colors.foregroundMuted
                    }
                  />
                  <Text
                    style={[
                      builderStyles.buttonText,
                      {
                        color:
                          previewData && !staleDetected
                            ? theme.colors.accentForeground
                            : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {submitting ? "保存中..." : "确认新建并保存"}
                  </Text>
                </Pressable>
              )}
            </View>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
