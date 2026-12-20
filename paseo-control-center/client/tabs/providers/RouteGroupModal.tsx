import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入本地状态、引用、副作用与记忆化钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 仅引入纯 RN 布局与交互组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题色板类型
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui"; // 严格使用宿主 UI 套件组件
import type { RoutingGroupViewSchema, UpstreamAccountViewSchema } from "../../../shared/rpc"; // 引入脱敏账号与路由组只读视图类型
import { FormField, useBlurThenLiveValidation } from "../../shell/FormField"; // 接入统一表单域与失焦即时校验
import { StatusPill } from "../../shell/primitives"; // 复用柔和状态胶囊
import { derivePccTheme } from "../../shell/theme-derive"; // 引入亮/暗派生色引擎（零静态 hex）
import {
  getAccountStateMeta,
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  resolveThemeToneColor,
  type SemanticTone,
} from "../../shell/tokens"; // 引入全局设计 Token 与状态色映射
import { DirtyGuardBanner, useDirtyCloseGuard } from "../../shell/useDirtyCloseGuard"; // 接入统一未保存草稿关闭拦截器
import {
  addModelRewriteRule,
  createDefaultOutboundPolicyDraft,
  removeModelRewriteRule,
  summarizeGroupAdvancedConfig,
  summarizeMemberAdvancedConfig,
  updateModelRewriteRule,
  type OutboundRedactionMode,
  type ReasoningEffortLevel,
  type RouteGroupDraft,
  type RoutingStrategy,
} from "./providers-helpers"; // 引入路由组高级策略/限流/脱敏纯辅助函数与草稿类型
import {
  addKeyedGroupMember,
  attachStableRowKeys,
  buildPreviewGroupInput,
  buildSameModelRouteCandidates,
  createGroupAliasValidator,
  createGroupNameValidator,
  filterAccountsForPicker,
  findDraftAliasCollisions,
  findDuplicateGroupMemberIndices,
  formatPreviewRoleLabel,
  isRouteGroupDraftDirty,
  moveKeyedGroupMember,
  removeKeyedGroupMember,
  ROUTE_GROUP_ALIAS_PRESETS,
  stripMemberRowKeys,
  updateKeyedGroupMemberAccount,
  updateKeyedGroupMemberAdvanced,
  updateKeyedGroupMemberModel,
  type KeyedGroupMemberDraft,
  type PreviewGroupRpcInput,
  type SameModelRouteCandidate,
} from "./route-group-helpers"; // 引入 P2a 路由组弹窗纯辅助逻辑

// 改动原因：融合 P2-B 智能路由/限流/出站脱敏默认折叠高级区与 P2a 同名模型聚合、FormField 失焦校验、单调稳定 rowKey、可搜索账号下拉、250ms 防抖 preview_group 干跑预览卡、DirtyGuardBanner 与 prevOpenRef 开窗跃迁守卫；影响范围：client/tabs/providers/

type AccountView = typeof UpstreamAccountViewSchema["_output"];
type RoutingGroupView = typeof RoutingGroupViewSchema["_output"];

const STRATEGY_OPTIONS: readonly { readonly value: RoutingStrategy; readonly label: string; readonly hint: string }[] = [
  { value: "priority", label: "顺序优先", hint: "按上方顺位依次 Failover（默认）" },
  { value: "weighted", label: "加权分流", hint: "按成员权重平滑加权轮询（SWRR）" },
  { value: "round_robin", label: "轮询", hint: "在可用成员间均分请求" },
  { value: "lowest_latency", label: "最低延迟", hint: "优先路由至近期响应最快的成员（自动探测防饥饿）" },
];

const REDACTION_MODE_OPTIONS: readonly { readonly value: OutboundRedactionMode; readonly label: string }[] = [
  { value: "off", label: "关闭（默认）" },
  { value: "redact", label: "脱敏密钥/Token" },
  { value: "block", label: "命中拦截 (400)" },
];

const REASONING_EFFORT_OPTIONS: readonly { readonly value: ReasoningEffortLevel | ""; readonly label: string }[] = [
  { value: "", label: "不覆写" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
];

export interface RouteGroupPreviewChainItem { // 单条干跑链路预览状态
  readonly index: number;
  readonly accountId: string;
  readonly accountLabel?: string;
  readonly upstreamModel: string;
  readonly status: "ready" | "cooldown" | "disabled" | "missing_cred" | "not_found";
  readonly cooldownSec?: number;
  readonly willSkip: boolean;
  readonly reason?: string;
}

export interface RouteGroupPreviewResult { // pcc.providers.preview_group 返回结构
  readonly resolvedChain: readonly RouteGroupPreviewChainItem[];
  readonly usableCount: number;
  readonly hasAliasCollision: boolean;
  readonly collisionModel?: string;
  readonly duplicateIndices: readonly number[];
}

export interface RouteGroupModalProps {
  readonly open: boolean;
  readonly theme: PluginTheme;
  readonly draft: RouteGroupDraft;
  readonly accounts: readonly AccountView[];
  readonly existingGroups: readonly RoutingGroupView[];
  readonly submitting: boolean;
  readonly errorMessage: string | null;
  readonly onPreviewGroup: (input: PreviewGroupRpcInput) => Promise<RouteGroupPreviewResult>;
  readonly onChangeDraft: (updater: (prev: RouteGroupDraft) => RouteGroupDraft) => void;
  readonly onSave: () => void;
  readonly onClose: () => void;
}

const PREVIEW_DEBOUNCE_MS = 250;

function formatPreviewStatusMeta(item: RouteGroupPreviewChainItem): { label: string; tone: SemanticTone } {
  switch (item.status) {
    case "ready":
      return { label: "就绪", tone: "success" };
    case "cooldown":
      return {
        label: item.cooldownSec !== undefined ? `冷却中剩 ${item.cooldownSec}s · 将跳过` : "冷却中 · 将跳过",
        tone: "warning",
      };
    case "disabled":
      return { label: "已禁用 · 将跳过", tone: "muted" };
    case "missing_cred":
      return { label: "缺凭据 · 将跳过", tone: "danger" };
    default:
      return { label: "账号缺失 · 将跳过", tone: "danger" };
  }
}

function cloneRouteGroupDraft(draft: RouteGroupDraft): RouteGroupDraft { // 深拷贝路由组草稿作为开窗脏检查基线
  return {
    ...draft,
    members: draft.members.map((m) => ({ ...m })),
    modelRewriteRules: (draft.modelRewriteRules ?? []).map((r) => ({ ...r })),
    outboundPolicy: draft.outboundPolicy ? { ...draft.outboundPolicy } : createDefaultOutboundPolicyDraft(),
    _baseline: draft._baseline ? { ...draft._baseline } : undefined,
  };
}

export function RouteGroupModal({
  open,
  theme,
  draft,
  accounts,
  existingGroups,
  submitting,
  errorMessage,
  onPreviewGroup,
  onChangeDraft,
  onSave,
  onClose,
}: RouteGroupModalProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const prevOpenRef = useRef(false);

  const [initialDraft, setInitialDraft] = useState<RouteGroupDraft>(() => cloneRouteGroupDraft(draft));
  const [keyedMembers, setKeyedMembers] = useState<KeyedGroupMemberDraft[]>(() => attachStableRowKeys(draft.members));
  const keyedMembersRef = useRef<KeyedGroupMemberDraft[]>(keyedMembers);
  keyedMembersRef.current = keyedMembers;
  const [expandedAccountPickerRowKey, setExpandedAccountPickerRowKey] = useState<string | null>(null);
  const [accountPickerSearch, setAccountPickerSearch] = useState("");
  const [advancedExpanded, setAdvancedExpanded] = useState(false); // 组级高级路由/限流/脱敏折叠区默认折叠
  const [expandedMemberAdvanced, setExpandedMemberAdvanced] = useState<Record<string, boolean>>({}); // 成员级高级参数默认折叠（按稳定 rowKey 跟踪）

  // 实时只读干跑预览状态（防抖 + 单调序号防乱序覆盖）
  const previewSeqRef = useRef(0);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewResult, setPreviewResult] = useState<RouteGroupPreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const accountsById = useMemo(() => new Map(accounts.map((a) => [a.accountId, a])), [accounts]);
  const sameModelCandidates = useMemo(() => buildSameModelRouteCandidates(accounts), [accounts]);
  const isEditing = Boolean(draft.groupId);

  const activeStrategy: RoutingStrategy = draft.strategy ?? "priority";
  const activeStrategyMeta = useMemo(
    () => STRATEGY_OPTIONS.find((opt) => opt.value === activeStrategy) ?? STRATEGY_OPTIONS[0]!,
    [activeStrategy],
  );
  const rewriteRules = draft.modelRewriteRules ?? [];
  const outboundPolicy = draft.outboundPolicy ?? createDefaultOutboundPolicyDraft();
  const groupAdvancedSummary = useMemo(() => summarizeGroupAdvancedConfig(draft), [draft]);

  const updateOutboundPolicy = useCallback(
    (
      updater: (
        prev: ReturnType<typeof createDefaultOutboundPolicyDraft>,
      ) => ReturnType<typeof createDefaultOutboundPolicyDraft>,
    ) => {
      onChangeDraft((prev) => ({
        ...prev,
        outboundPolicy: updater(prev.outboundPolicy ?? createDefaultOutboundPolicyDraft()),
      }));
    },
    [onChangeDraft],
  );

  const nameValidator = useMemo(() => createGroupNameValidator(), []);
  const aliasValidator = useMemo(() => createGroupAliasValidator(), []);
  const nameValidation = useBlurThenLiveValidation(draft.name, nameValidator);
  const aliasValidation = useBlurThenLiveValidation(draft.modelAlias, aliasValidator);

  const isDirty = useMemo(() => isRouteGroupDraftDirty(draft, initialDraft), [draft, initialDraft]);
  const dirtyGuard = useDirtyCloseGuard({
    isDirty,
    onConfirmClose: () => {
      setExpandedAccountPickerRowKey(null);
      setAccountPickerSearch("");
      onClose();
    },
  });

  // 严格仅在 !wasOpen && open 开窗跃迁时重置基线、分配稳定 rowKey、收起高级折叠区与清空局部状态
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!wasOpen && open) {
      setInitialDraft(cloneRouteGroupDraft(draft));
      const nextKeyed = attachStableRowKeys(draft.members);
      keyedMembersRef.current = nextKeyed;
      setKeyedMembers(nextKeyed);
      setExpandedAccountPickerRowKey(null);
      setAccountPickerSearch("");
      setAdvancedExpanded(false);
      setExpandedMemberAdvanced({});
      previewSeqRef.current += 1;
      setPreviewLoading(false);
      setPreviewResult(null);
      setPreviewError(null);
      nameValidation.reset();
      aliasValidation.reset();
      dirtyGuard.resetGuard();
    } else if (wasOpen && !open) {
      previewSeqRef.current += 1;
      setPreviewLoading(false);
    }
    // 仅追踪 open 跃迁，避免后台刷新/重渲染或输入时清空用户草稿与 rowKey
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 同步更新 keyedMembers 与父级 draft.members（基于 ref 在 updater 外计算 next，避免渲染期更新父组件与 StrictMode 双倍分配 rowKey）
  const commitKeyedMembers = useCallback(
    (updater: (prev: readonly KeyedGroupMemberDraft[]) => KeyedGroupMemberDraft[]) => {
      const next = updater(keyedMembersRef.current);
      keyedMembersRef.current = next;
      setKeyedMembers(next);
      onChangeDraft((prevDraft) => ({ ...prevDraft, members: stripMemberRowKeys(next) }));
    },
    [onChangeDraft],
  );

  // 本地即时重复成员与全局别名碰撞检测（无延迟预警）
  const duplicateIndices = useMemo(() => findDuplicateGroupMemberIndices(draft.members), [draft.members]);
  const duplicateIndexSet = useMemo(() => new Set(duplicateIndices), [duplicateIndices]);
  const aliasCollision = useMemo(
    () => findDraftAliasCollisions(draft, accounts, existingGroups),
    [accounts, draft, existingGroups],
  );

  // 防抖只读干跑预览：成员/别名/组名变化时自动调用 pcc.providers.preview_group
  const previewInput = useMemo(() => buildPreviewGroupInput(draft), [draft]);
  const previewSignature = useMemo(() => JSON.stringify(previewInput), [previewInput]);

  useEffect(() => {
    if (!open) return;
    if (previewInput.members.length === 0) {
      previewSeqRef.current += 1;
      setPreviewLoading(false);
      setPreviewResult(null);
      setPreviewError(null);
      return;
    }

    const seq = ++previewSeqRef.current;
    setPreviewLoading(true);
    setPreviewError(null);
    const timer = globalThis.setTimeout(() => {
      void onPreviewGroup(previewInput)
        .then((res) => {
          if (previewSeqRef.current !== seq) return;
          setPreviewResult(res);
          setPreviewError(null);
        })
        .catch((err) => {
          if (previewSeqRef.current !== seq) return;
          setPreviewError(err instanceof Error ? err.message : "实时链路预览失败");
        })
        .finally(() => {
          if (previewSeqRef.current === seq) {
            setPreviewLoading(false);
          }
        });
    }, PREVIEW_DEBOUNCE_MS);

    return () => {
      globalThis.clearTimeout(timer);
    };
  }, [onPreviewGroup, open, previewInput, previewSignature]);

  const handleApplySameModelCandidate = useCallback(
    (candidate: SameModelRouteCandidate) => {
      const nextKeyed = attachStableRowKeys(candidate.members);
      keyedMembersRef.current = nextKeyed;
      setKeyedMembers(nextKeyed);
      setExpandedAccountPickerRowKey(null);
      setAccountPickerSearch("");
      setExpandedMemberAdvanced({});
      onChangeDraft((prev) => ({
        ...prev,
        name: prev.name.trim() ? prev.name : candidate.suggestedName,
        modelAlias: candidate.suggestedAlias,
        members: stripMemberRowKeys(nextKeyed),
      }));
      nameValidation.handleChange(draft.name.trim() ? draft.name : candidate.suggestedName);
      aliasValidation.handleChange(candidate.suggestedAlias);
    },
    [aliasValidation, draft.name, nameValidation, onChangeDraft],
  );

  const handleApplyAliasPreset = useCallback(
    (presetName: string, presetAlias: string) => {
      onChangeDraft((prev) => ({
        ...prev,
        name: prev.name.trim() ? prev.name : presetName,
        modelAlias: presetAlias,
      }));
      nameValidation.handleChange(draft.name.trim() ? draft.name : presetName);
      aliasValidation.handleChange(presetAlias);
    },
    [aliasValidation, draft.name, nameValidation, onChangeDraft],
  );

  const handleSaveWithValidation = useCallback(() => {
    nameValidation.validateNow(draft.name);
    aliasValidation.validateNow(draft.modelAlias);
    onSave();
  }, [aliasValidation, draft.modelAlias, draft.name, nameValidation, onSave]);

  if (!open) return null;

  return (
    <Modal
      title={isEditing ? `编辑路由组 (${draft.name})` : "新建路由组"}
      icon={<Icon name="GitBranch" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          dirtyGuard.requestClose();
        }
      }}
    >
      <Modal.Content
        scrollable={false}
        style={[groupModalStyles.modalContent, { backgroundColor: theme.colors.surface0 }]}
      >
        <View testID="pcc-group-modal" style={groupModalStyles.flexBody}>
          <ScrollView style={groupModalStyles.scrollArea} contentContainerStyle={groupModalStyles.contentGap}>
            {/* 0. 顶部快捷模板条：同名模型一键聚合 + 常用档位别名预设 */}
            <View
              testID="pcc-group-quick-templates"
              style={[
                groupModalStyles.quickCard,
                { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
              ]}
            >
              {sameModelCandidates.length > 0 ? (
                <View style={groupModalStyles.quickSection}>
                  <View style={groupModalStyles.rankGroup}>
                    <Icon name="Sparkles" size={13} color={theme.colors.accent} />
                    <Text style={[groupModalStyles.captionStrong, { color: theme.colors.foreground }]}>
                      一键按同名模型聚合（自动排主备链）
                    </Text>
                  </View>
                  <View style={groupModalStyles.actionRow}>
                    {sameModelCandidates.slice(0, 6).map((cand) => (
                      <Pressable
                        key={cand.modelId}
                        testID={`pcc-group-same-model-chip-${cand.modelId}`}
                        accessibilityRole="button"
                        onPress={() => handleApplySameModelCandidate(cand)}
                        style={({ pressed }) => [
                          groupModalStyles.templateChip,
                          {
                            borderColor: theme.colors.accent,
                            backgroundColor: derived.tintAccent,
                            opacity: pressed ? 0.78 : 1,
                          },
                        ]}
                      >
                        <Text style={[groupModalStyles.captionStrong, { color: theme.colors.accent }]}>
                          {cand.modelId}
                        </Text>
                        <Text style={[groupModalStyles.captionText, { color: theme.colors.accent }]}>
                          · {cand.members.length} 账号
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              ) : null}

              <View style={groupModalStyles.quickSection}>
                <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                  常用档位别名预设
                </Text>
                <View style={groupModalStyles.actionRow}>
                  {ROUTE_GROUP_ALIAS_PRESETS.map((preset) => {
                    const active = draft.modelAlias.trim() === preset.alias;
                    return (
                      <Pressable
                        key={preset.slug}
                        testID={`pcc-group-alias-preset-${preset.slug}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => handleApplyAliasPreset(preset.name, preset.alias)}
                        style={({ pressed }) => [
                          groupModalStyles.templateChip,
                          {
                            borderColor: active ? theme.colors.accent : derived.borderSubtle,
                            backgroundColor: active ? derived.tintAccent : theme.colors.surface0,
                            opacity: pressed ? 0.8 : 1,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            groupModalStyles.captionText,
                            { color: active ? theme.colors.accent : theme.colors.foreground },
                          ]}
                        >
                          {preset.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </View>

            {/* 1. 基础信息：统一 FormField 失焦校验与启停开关 */}
            <FormField
              testID="pcc-group-name-field"
              theme={theme}
              label="路由组名称"
              required
              status={nameValidation.status}
              message={nameValidation.message}
            >
              <TextInput
                testID="pcc-group-name-input"
                value={draft.name}
                onChangeText={(text) => {
                  onChangeDraft((prev) => ({ ...prev, name: text }));
                  nameValidation.handleChange(text);
                }}
                onBlur={() => nameValidation.handleBlur(draft.name)}
                placeholder="路由组名称（唯一，如 normal 或 coding）"
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                style={[
                  groupModalStyles.input,
                  {
                    borderColor:
                      nameValidation.status === "error"
                        ? theme.colors.statusDanger
                        : nameValidation.status === "valid"
                          ? theme.colors.statusSuccess
                          : derived.borderSubtle,
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              />
            </FormField>

            <FormField
              testID="pcc-group-alias-field"
              theme={theme}
              label="对外模型别名"
              required
              status={aliasValidation.status}
              message={aliasValidation.message}
            >
              <TextInput
                testID="pcc-group-alias-input"
                value={draft.modelAlias}
                onChangeText={(text) => {
                  onChangeDraft((prev) => ({ ...prev, modelAlias: text }));
                  aliasValidation.handleChange(text);
                }}
                onBlur={() => aliasValidation.handleBlur(draft.modelAlias)}
                placeholder="CLI 调用模型别名（如 group/coding）"
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                style={[
                  groupModalStyles.input,
                  {
                    borderColor:
                      aliasValidation.status === "error"
                        ? theme.colors.statusDanger
                        : aliasCollision.hasCollision
                          ? theme.colors.statusWarning
                          : aliasValidation.status === "valid"
                            ? theme.colors.statusSuccess
                            : derived.borderSubtle,
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              />
            </FormField>

            {/* 实时别名碰撞预警条 */}
            {aliasCollision.hasCollision || previewResult?.hasAliasCollision ? (
              <View
                testID="pcc-group-alias-collision-warning"
                accessibilityRole="alert"
                style={[groupModalStyles.noticeBox, { backgroundColor: derived.tintWarning }]}
              >
                <View style={groupModalStyles.rankGroup}>
                  <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                  <Text style={[groupModalStyles.captionText, { color: theme.colors.statusWarning, flex: 1 }]}>
                    全局模型别名碰撞提醒：
                    {aliasCollision.groupNames.length > 0
                      ? `与已有路由组（${aliasCollision.groupNames.join("、")}）别名冲突；`
                      : ""}
                    {aliasCollision.accountLabels.length > 0
                      ? `与已启用账号（${aliasCollision.accountLabels.join("、")}）声明模型重名（网关将优先匹配路由组）。`
                      : previewResult?.collisionModel
                        ? `别名 ${previewResult.collisionModel} 与现有模型/路由组重名。`
                        : ""}
                  </Text>
                </View>
              </View>
            ) : null}

            <View
              style={[
                groupModalStyles.switchRow,
                { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
              ]}
            >
              <View style={groupModalStyles.switchTextCol}>
                <Text style={[groupModalStyles.fieldLabel, { color: theme.colors.foreground }]}>路由组状态</Text>
                <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                  {draft.disabled
                    ? "已停用：网关跳过该组且不暴露于 /v1/models"
                    : "已启用：按下方成员顺序依次 Failover"}
                </Text>
              </View>
              <Pressable
                testID="pcc-group-disabled-toggle"
                accessibilityRole="switch"
                accessibilityState={{ checked: !draft.disabled }}
                onPress={() => onChangeDraft((prev) => ({ ...prev, disabled: !prev.disabled }))}
                style={({ pressed }) => [
                  groupModalStyles.stateBtn,
                  {
                    backgroundColor: draft.disabled ? theme.colors.surface2 : derived.tintSuccess,
                    opacity: pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Icon
                  name={draft.disabled ? "PauseCircle" : "CheckCircle2"}
                  size={14}
                  color={draft.disabled ? theme.colors.foregroundMuted : theme.colors.statusSuccess}
                />
                <Text
                  style={[
                    groupModalStyles.btnText,
                    { color: draft.disabled ? theme.colors.foregroundMuted : theme.colors.statusSuccess },
                  ]}
                >
                  {draft.disabled ? "已停用" : "已启用"}
                </Text>
              </Pressable>
            </View>

            {/* 2. 可视化顺序 Failover 成员编排器（稳定单调 rowKey + 成员级轻量高级参数折叠） */}
            <View style={groupModalStyles.sectionHeader}>
              <View style={groupModalStyles.switchTextCol}>
                <Text style={[groupModalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                  Failover 成员优先级链（{keyedMembers.length}）
                </Text>
                <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                  按从上到下顺序路由，限流或故障时自动降级至下一顺位成员
                </Text>
              </View>
              <Pressable
                testID="pcc-group-add-member-btn"
                accessibilityRole="button"
                onPress={() => {
                  setExpandedAccountPickerRowKey(null);
                  setAccountPickerSearch("");
                  commitKeyedMembers((prev) => addKeyedGroupMember(prev, accounts));
                }}
                style={({ pressed }) => [
                  groupModalStyles.softAccentBtn,
                  { backgroundColor: derived.tintAccent, opacity: pressed ? 0.8 : 1 },
                ]}
              >
                <Icon name="Plus" size={13} color={theme.colors.accent} />
                <Text style={[groupModalStyles.btnText, { color: theme.colors.accent }]}>添加备选成员</Text>
              </Pressable>
            </View>

            {/* 重复 (accountId, upstreamModel) 预警条 */}
            {duplicateIndices.length > 0 ? (
              <View
                testID="pcc-group-duplicate-warning"
                accessibilityRole="alert"
                style={[groupModalStyles.noticeBox, { backgroundColor: derived.tintWarning }]}
              >
                <View style={groupModalStyles.rankGroup}>
                  <Icon name="Copy" size={14} color={theme.colors.statusWarning} />
                  <Text style={[groupModalStyles.captionText, { color: theme.colors.statusWarning, flex: 1 }]}>
                    检测到重复成员（相同账号与模型）：顺位{" "}
                    {duplicateIndices.map((idx) => `#${idx + 1}`).join("、")}，建议去重避免无效重试。
                  </Text>
                </View>
              </View>
            ) : null}

            {keyedMembers.length === 0 ? (
              <View
                testID="pcc-group-empty-members-notice"
                style={[groupModalStyles.noticeBox, { backgroundColor: derived.tintWarning }]}
              >
                <Text style={[groupModalStyles.captionText, { color: theme.colors.statusWarning }]}>
                  当前暂无成员，请点击上方「添加备选成员」补充至少 1 个上游账号与模型后再保存。
                </Text>
              </View>
            ) : (
              keyedMembers.map((member, index) => {
                const selectedAcct = accountsById.get(member.accountId);
                const declaredModels = selectedAcct?.models ?? [];
                const pickerOpen = expandedAccountPickerRowKey === member.rowKey;
                const filteredPickerAccounts = pickerOpen ? filterAccountsForPicker(accounts, accountPickerSearch) : [];
                const isDuplicate = duplicateIndexSet.has(index);
                const memberAdvOpen = Boolean(expandedMemberAdvanced[member.rowKey]);
                const memberAdvSummary = summarizeMemberAdvancedConfig(member);
                const visionUnsupported = member.vision === false;
                const statusMeta = selectedAcct
                  ? getAccountStateMeta(
                      selectedAcct.state,
                      selectedAcct.state === "cooldown" && typeof selectedAcct.cooldownUntil === "number"
                        ? Math.max(0, Math.ceil((selectedAcct.cooldownUntil - Date.now()) / 1_000))
                        : undefined,
                      selectedAcct.needsCredentials,
                    )
                  : { label: "账号缺失", tone: "danger" as const };
                const protocolLabel = selectedAcct
                  ? selectedAcct.authType === "oauth"
                    ? `OAuth:${selectedAcct.oauthProvider}`
                    : selectedAcct.protocol
                  : "未知";

                return (
                  <View
                    key={member.rowKey}
                    testID={`pcc-group-member-row-${index}`}
                    style={[
                      groupModalStyles.memberCard,
                      {
                        borderColor: isDuplicate ? theme.colors.statusWarning : derived.borderSubtle,
                        backgroundColor: derived.surfaceCard,
                      },
                    ]}
                  >
                    {/* 行头：顺位胶囊 + 健康态 + 重复告警胶囊 + 上移/下移/移除 */}
                    <View style={groupModalStyles.rowBetween}>
                      <View style={groupModalStyles.rankGroup}>
                        <View
                          style={[
                            groupModalStyles.rankBadge,
                            {
                              backgroundColor: index === 0 ? theme.colors.accent : derived.tintAccent,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              groupModalStyles.rankText,
                              { color: index === 0 ? theme.colors.accentForeground : theme.colors.accent },
                            ]}
                          >
                            顺位 {index + 1}
                          </Text>
                        </View>
                        <StatusPill theme={theme} label={statusMeta.label} tone={statusMeta.tone} showDot size="sm" />
                        {isDuplicate ? (
                          <StatusPill theme={theme} label="重复成员" tone="warning" showDot={false} size="sm" />
                        ) : null}
                      </View>

                      <View style={groupModalStyles.actionRow}>
                        <Pressable
                          testID={`pcc-group-member-up-${index}`}
                          accessibilityRole="button"
                          disabled={index === 0}
                          onPress={() => {
                            setExpandedAccountPickerRowKey(null);
                            commitKeyedMembers((prev) => moveKeyedGroupMember(prev, index, "up"));
                          }}
                          style={[
                            groupModalStyles.miniBtn,
                            {
                              backgroundColor: theme.colors.surface2,
                              opacity: index === 0 ? 0.4 : 1,
                            },
                          ]}
                        >
                          <Icon name="ArrowUp" size={12} color={theme.colors.foreground} />
                          <Text style={[groupModalStyles.miniBtnText, { color: theme.colors.foreground }]}>上移</Text>
                        </Pressable>

                        <Pressable
                          testID={`pcc-group-member-down-${index}`}
                          accessibilityRole="button"
                          disabled={index === keyedMembers.length - 1}
                          onPress={() => {
                            setExpandedAccountPickerRowKey(null);
                            commitKeyedMembers((prev) => moveKeyedGroupMember(prev, index, "down"));
                          }}
                          style={[
                            groupModalStyles.miniBtn,
                            {
                              backgroundColor: theme.colors.surface2,
                              opacity: index === keyedMembers.length - 1 ? 0.4 : 1,
                            },
                          ]}
                        >
                          <Icon name="ArrowDown" size={12} color={theme.colors.foreground} />
                          <Text style={[groupModalStyles.miniBtnText, { color: theme.colors.foreground }]}>下移</Text>
                        </Pressable>

                        <Pressable
                          testID={`pcc-group-member-remove-${index}`}
                          accessibilityRole="button"
                          onPress={() => {
                            if (expandedAccountPickerRowKey === member.rowKey) {
                              setExpandedAccountPickerRowKey(null);
                              setAccountPickerSearch("");
                            }
                            setExpandedMemberAdvanced((prev) => {
                              if (!(member.rowKey in prev)) return prev;
                              const next = { ...prev };
                              delete next[member.rowKey];
                              return next;
                            });
                            commitKeyedMembers((prev) => removeKeyedGroupMember(prev, index));
                          }}
                          style={[groupModalStyles.miniBtn, { backgroundColor: derived.tintDanger }]}
                        >
                          <Icon name="Trash2" size={12} color={theme.colors.statusDanger} />
                          <Text style={[groupModalStyles.miniBtnText, { color: theme.colors.statusDanger }]}>移除</Text>
                        </Pressable>
                      </View>
                    </View>

                    {/* 上游账号选择（带关键词搜索、健康圆点与有界滚动 maxHeight: 240） */}
                    <View style={groupModalStyles.fieldGroup}>
                      <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                        上游账号
                      </Text>
                      <Pressable
                        testID={`pcc-group-member-account-btn-${index}`}
                        accessibilityRole="button"
                        onPress={() => {
                          if (pickerOpen) {
                            setExpandedAccountPickerRowKey(null);
                            setAccountPickerSearch("");
                          } else {
                            setExpandedAccountPickerRowKey(member.rowKey);
                            setAccountPickerSearch("");
                          }
                        }}
                        style={[
                          groupModalStyles.selectorBtn,
                          {
                            borderColor: pickerOpen ? theme.colors.accent : derived.borderSubtle,
                            backgroundColor: theme.colors.surface0,
                          },
                        ]}
                      >
                        <Text style={[groupModalStyles.selectorText, { color: theme.colors.foreground }]}>
                          {member.accountId
                            ? `${selectedAcct ? selectedAcct.label : `缺失账号 (${member.accountId})`} (${protocolLabel})`
                            : "请选择上游账号..."}
                        </Text>
                        <Icon
                          name={pickerOpen ? "ChevronUp" : "ChevronDown"}
                          size={14}
                          color={theme.colors.foregroundMuted}
                        />
                      </Pressable>

                      {pickerOpen ? (
                        <View
                          testID={`pcc-group-member-account-list-${index}`}
                          style={[
                            groupModalStyles.dropdownBox,
                            { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
                          ]}
                        >
                          <View
                            style={[
                              groupModalStyles.dropdownSearchWrap,
                              { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface1 },
                            ]}
                          >
                            <Icon name="Search" size={12} color={theme.colors.foregroundMuted} />
                            <TextInput
                              testID={`pcc-group-member-account-search-${index}`}
                              value={accountPickerSearch}
                              onChangeText={setAccountPickerSearch}
                              placeholder="搜索账号名、协议或模型..."
                              placeholderTextColor={theme.colors.foregroundMuted}
                              autoCapitalize="none"
                              style={[groupModalStyles.dropdownSearchInput, { color: theme.colors.foreground }]}
                            />
                            {accountPickerSearch.length > 0 ? (
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel="清空账号搜索"
                                onPress={() => setAccountPickerSearch("")}
                              >
                                <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                              </Pressable>
                            ) : null}
                          </View>

                          {filteredPickerAccounts.length === 0 ? (
                            <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                              {accounts.length === 0
                                ? "暂无上游账号，请先在「上游账号」分段添加账号。"
                                : "未匹配到符合关键词的上游账号。"}
                            </Text>
                          ) : (
                            <ScrollView
                              style={groupModalStyles.dropdownScroll}
                              contentContainerStyle={groupModalStyles.dropdownScrollContent}
                              nestedScrollEnabled
                            >
                              {filteredPickerAccounts.map((acct) => {
                                const selected = acct.accountId === member.accountId;
                                const acctMeta = getAccountStateMeta(acct.state, undefined, acct.needsCredentials);
                                const acctTone = resolveThemeToneColor(theme, acctMeta.tone);
                                return (
                                  <Pressable
                                    key={acct.accountId}
                                    testID={`pcc-group-member-account-opt-${index}-${acct.accountId}`}
                                    accessibilityRole="button"
                                    onPress={() => {
                                      commitKeyedMembers((prev) =>
                                        updateKeyedGroupMemberAccount(prev, index, acct.accountId, accountsById),
                                      );
                                      setExpandedAccountPickerRowKey(null);
                                      setAccountPickerSearch("");
                                    }}
                                    style={[
                                      groupModalStyles.dropdownItem,
                                      {
                                        borderColor: selected ? theme.colors.accent : derived.borderSubtle,
                                        backgroundColor: selected ? derived.surfaceSelected : theme.colors.surface1,
                                      },
                                    ]}
                                  >
                                    <View style={groupModalStyles.rankGroup}>
                                      <View style={[groupModalStyles.healthDot, { backgroundColor: acctTone }]} />
                                      <Text style={[groupModalStyles.btnText, { color: theme.colors.foreground }]}>
                                        {acct.label}
                                      </Text>
                                      <Text
                                        style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}
                                      >
                                        {acct.authType === "oauth" ? `OAuth:${acct.oauthProvider}` : acct.protocol}
                                      </Text>
                                    </View>
                                    <Text style={[groupModalStyles.captionText, { color: acctTone }]}>
                                      {acctMeta.label}
                                    </Text>
                                  </Pressable>
                                );
                              })}
                            </ScrollView>
                          )}
                        </View>
                      ) : null}
                    </View>

                    {/* 上游模型选择器 */}
                    <View style={groupModalStyles.fieldGroup}>
                      <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                        上游模型（可从该账号已声明模型点选或手输补充）
                      </Text>
                      {declaredModels.length > 0 ? (
                        <View style={groupModalStyles.actionRow}>
                          {declaredModels.map((modelId) => {
                            const active = member.upstreamModel === modelId;
                            return (
                              <Pressable
                                key={modelId}
                                testID={`pcc-group-member-model-opt-${index}-${modelId}`}
                                accessibilityRole="button"
                                onPress={() =>
                                  commitKeyedMembers((prev) => updateKeyedGroupMemberModel(prev, index, modelId))
                                }
                                style={[
                                  groupModalStyles.modelChip,
                                  {
                                    borderColor: active ? theme.colors.accent : derived.borderSubtle,
                                    backgroundColor: active ? derived.tintAccent : theme.colors.surface0,
                                  },
                                ]}
                              >
                                <Text
                                  style={[
                                    groupModalStyles.captionText,
                                    { color: active ? theme.colors.accent : theme.colors.foreground },
                                  ]}
                                >
                                  {modelId}
                                </Text>
                              </Pressable>
                            );
                          })}
                        </View>
                      ) : null}
                      <TextInput
                        testID={`pcc-group-member-model-input-${index}`}
                        value={member.upstreamModel}
                        onChangeText={(text) =>
                          commitKeyedMembers((prev) => updateKeyedGroupMemberModel(prev, index, text))
                        }
                        placeholder={
                          declaredModels.length > 0
                            ? `输入或微调模型 ID（已选账号支持 ${declaredModels.slice(0, 3).join(", ")}）`
                            : "手输上游模型 ID（如 GLM-5.4 或 gpt-4.1）"
                        }
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        style={[
                          groupModalStyles.input,
                          {
                            borderColor: derived.borderSubtle,
                            color: theme.colors.foreground,
                            backgroundColor: theme.colors.surface0,
                          },
                        ]}
                      />
                    </View>

                    {/* 成员级轻量折叠：权重、RPM/TPM/并发限流与多模态/上下文能力 */}
                    <View
                      style={[
                        groupModalStyles.memberAdvBox,
                        { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
                      ]}
                    >
                      <Pressable
                        testID={`pcc-group-member-advanced-toggle-${index}`}
                        accessibilityRole="button"
                        accessibilityState={{ expanded: memberAdvOpen }}
                        onPress={() =>
                          setExpandedMemberAdvanced((prev) => ({ ...prev, [member.rowKey]: !prev[member.rowKey] }))
                        }
                        style={groupModalStyles.collapsibleHeader}
                      >
                        <View style={groupModalStyles.collapsibleTitleGroup}>
                          <Icon
                            name={memberAdvOpen ? "ChevronDown" : "ChevronRight"}
                            size={13}
                            color={theme.colors.foregroundMuted}
                          />
                          <Text style={[groupModalStyles.captionText, { color: theme.colors.foreground }]}>
                            成员权重、限流与能力
                          </Text>
                          {memberAdvSummary ? (
                            <StatusPill
                              theme={theme}
                              label={memberAdvSummary}
                              tone="accent"
                              showDot={false}
                              size="sm"
                            />
                          ) : null}
                        </View>
                        <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                          {memberAdvOpen ? "收起" : "展开"}
                        </Text>
                      </Pressable>

                      {memberAdvOpen ? (
                        <View
                          testID={`pcc-group-member-advanced-panel-${index}`}
                          style={groupModalStyles.memberAdvBody}
                        >
                          <View style={groupModalStyles.gridRow}>
                            <View style={groupModalStyles.gridCell}>
                              <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                                权重（1–100）
                              </Text>
                              <TextInput
                                testID={`pcc-group-member-weight-${index}`}
                                value={member.weightText ?? ""}
                                onChangeText={(text) =>
                                  commitKeyedMembers((prev) =>
                                    updateKeyedGroupMemberAdvanced(prev, index, { weightText: text }),
                                  )
                                }
                                placeholder="默认 1"
                                placeholderTextColor={theme.colors.foregroundMuted}
                                keyboardType="numeric"
                                style={[
                                  groupModalStyles.compactInput,
                                  {
                                    borderColor: derived.borderSubtle,
                                    color: theme.colors.foreground,
                                    backgroundColor: theme.colors.surface1,
                                  },
                                ]}
                              />
                            </View>

                            <View style={groupModalStyles.gridCell}>
                              <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                                RPM 上限（次/分）
                              </Text>
                              <TextInput
                                testID={`pcc-group-member-rpm-${index}`}
                                value={member.rpmLimitText ?? ""}
                                onChangeText={(text) =>
                                  commitKeyedMembers((prev) =>
                                    updateKeyedGroupMemberAdvanced(prev, index, { rpmLimitText: text }),
                                  )
                                }
                                placeholder="不限"
                                placeholderTextColor={theme.colors.foregroundMuted}
                                keyboardType="numeric"
                                style={[
                                  groupModalStyles.compactInput,
                                  {
                                    borderColor: derived.borderSubtle,
                                    color: theme.colors.foreground,
                                    backgroundColor: theme.colors.surface1,
                                  },
                                ]}
                              />
                            </View>
                          </View>

                          <View style={groupModalStyles.gridRow}>
                            <View style={groupModalStyles.gridCell}>
                              <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                                TPM 上限（估算 Token/分）
                              </Text>
                              <TextInput
                                testID={`pcc-group-member-tpm-${index}`}
                                value={member.tpmLimitText ?? ""}
                                onChangeText={(text) =>
                                  commitKeyedMembers((prev) =>
                                    updateKeyedGroupMemberAdvanced(prev, index, { tpmLimitText: text }),
                                  )
                                }
                                placeholder="不限"
                                placeholderTextColor={theme.colors.foregroundMuted}
                                keyboardType="numeric"
                                style={[
                                  groupModalStyles.compactInput,
                                  {
                                    borderColor: derived.borderSubtle,
                                    color: theme.colors.foreground,
                                    backgroundColor: theme.colors.surface1,
                                  },
                                ]}
                              />
                            </View>

                            <View style={groupModalStyles.gridCell}>
                              <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                                最大并发数
                              </Text>
                              <TextInput
                                testID={`pcc-group-member-concurrency-${index}`}
                                value={member.maxConcurrencyText ?? ""}
                                onChangeText={(text) =>
                                  commitKeyedMembers((prev) =>
                                    updateKeyedGroupMemberAdvanced(prev, index, { maxConcurrencyText: text }),
                                  )
                                }
                                placeholder="不限"
                                placeholderTextColor={theme.colors.foregroundMuted}
                                keyboardType="numeric"
                                style={[
                                  groupModalStyles.compactInput,
                                  {
                                    borderColor: derived.borderSubtle,
                                    color: theme.colors.foreground,
                                    backgroundColor: theme.colors.surface1,
                                  },
                                ]}
                              />
                            </View>
                          </View>

                          <View style={groupModalStyles.gridRow}>
                            <View style={groupModalStyles.gridCell}>
                              <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                                视觉输入能力
                              </Text>
                              <View style={groupModalStyles.actionRow}>
                                <Pressable
                                  testID={`pcc-group-member-vision-default-${index}`}
                                  accessibilityRole="button"
                                  accessibilityState={{ selected: !visionUnsupported }}
                                  onPress={() =>
                                    commitKeyedMembers((prev) =>
                                      updateKeyedGroupMemberAdvanced(prev, index, { vision: undefined }),
                                    )
                                  }
                                  style={[
                                    groupModalStyles.choiceChip,
                                    {
                                      borderColor: !visionUnsupported ? theme.colors.accent : derived.borderSubtle,
                                      backgroundColor: !visionUnsupported ? derived.tintAccent : theme.colors.surface1,
                                    },
                                  ]}
                                >
                                  <Text
                                    style={[
                                      groupModalStyles.captionText,
                                      { color: !visionUnsupported ? theme.colors.accent : theme.colors.foreground },
                                    ]}
                                  >
                                    默认支持
                                  </Text>
                                </Pressable>

                                <Pressable
                                  testID={`pcc-group-member-vision-false-${index}`}
                                  accessibilityRole="button"
                                  accessibilityState={{ selected: visionUnsupported }}
                                  onPress={() =>
                                    commitKeyedMembers((prev) =>
                                      updateKeyedGroupMemberAdvanced(prev, index, { vision: false }),
                                    )
                                  }
                                  style={[
                                    groupModalStyles.choiceChip,
                                    {
                                      borderColor: visionUnsupported
                                        ? theme.colors.statusWarning
                                        : derived.borderSubtle,
                                      backgroundColor: visionUnsupported
                                        ? derived.tintWarning
                                        : theme.colors.surface1,
                                    },
                                  ]}
                                >
                                  <Text
                                    style={[
                                      groupModalStyles.captionText,
                                      {
                                        color: visionUnsupported
                                          ? theme.colors.statusWarning
                                          : theme.colors.foreground,
                                      },
                                    ]}
                                  >
                                    声明不支持视觉
                                  </Text>
                                </Pressable>
                              </View>
                            </View>

                            <View style={groupModalStyles.gridCell}>
                              <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                                最大上下文 Token
                              </Text>
                              <TextInput
                                testID={`pcc-group-member-max-context-${index}`}
                                value={member.maxContextTokensText ?? ""}
                                onChangeText={(text) =>
                                  commitKeyedMembers((prev) =>
                                    updateKeyedGroupMemberAdvanced(prev, index, { maxContextTokensText: text }),
                                  )
                                }
                                placeholder="如 128000"
                                placeholderTextColor={theme.colors.foregroundMuted}
                                keyboardType="numeric"
                                style={[
                                  groupModalStyles.compactInput,
                                  {
                                    borderColor: derived.borderSubtle,
                                    color: theme.colors.foreground,
                                    backgroundColor: theme.colors.surface1,
                                  },
                                ]}
                              />
                            </View>
                          </View>
                        </View>
                      ) : null}
                    </View>
                  </View>
                );
              })
            )}

            {/* 3. 默认折叠：高级路由、限流与出站保护 */}
            <View
              style={[
                groupModalStyles.advancedCard,
                { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
              ]}
            >
              <Pressable
                testID="pcc-group-advanced-toggle"
                accessibilityRole="button"
                accessibilityState={{ expanded: advancedExpanded }}
                onPress={() => setAdvancedExpanded((prev) => !prev)}
                style={groupModalStyles.collapsibleHeader}
              >
                <View style={groupModalStyles.collapsibleTitleGroup}>
                  <Icon
                    name={advancedExpanded ? "ChevronDown" : "ChevronRight"}
                    size={15}
                    color={theme.colors.accent}
                  />
                  <Text style={[groupModalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                    高级路由、限流与出站保护
                  </Text>
                  {groupAdvancedSummary ? (
                    <StatusPill
                      theme={theme}
                      label={groupAdvancedSummary}
                      tone="accent"
                      showDot={false}
                      size="sm"
                    />
                  ) : null}
                </View>
                <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                  {advancedExpanded ? "收起" : "展开配置"}
                </Text>
              </Pressable>

              {advancedExpanded ? (
                <View testID="pcc-group-advanced-panel" style={groupModalStyles.advancedBody}>
                  {/* 3.1 路由策略 */}
                  <View style={groupModalStyles.fieldGroup}>
                    <Text style={[groupModalStyles.fieldLabel, { color: theme.colors.foreground }]}>路由策略</Text>
                    <View style={groupModalStyles.actionRow}>
                      {STRATEGY_OPTIONS.map((opt) => {
                        const selected = activeStrategy === opt.value;
                        return (
                          <Pressable
                            key={opt.value}
                            testID={`pcc-group-strategy-${opt.value}`}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            onPress={() => onChangeDraft((prev) => ({ ...prev, strategy: opt.value }))}
                            style={[
                              groupModalStyles.choiceChip,
                              {
                                borderColor: selected ? theme.colors.accent : derived.borderSubtle,
                                backgroundColor: selected ? derived.tintAccent : theme.colors.surface0,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                groupModalStyles.captionText,
                                {
                                  color: selected ? theme.colors.accent : theme.colors.foreground,
                                  fontWeight: selected ? PCC_FONT_WEIGHT.semibold : PCC_FONT_WEIGHT.medium,
                                },
                              ]}
                            >
                              {opt.label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                    <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                      {activeStrategyMeta.hint}
                    </Text>
                  </View>

                  {/* 3.2 最大尝试次数 */}
                  <View style={groupModalStyles.fieldGroup}>
                    <Text style={[groupModalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                      最大尝试次数（maxAttempts）
                    </Text>
                    <TextInput
                      testID="pcc-group-max-attempts-input"
                      value={draft.maxAttemptsText ?? ""}
                      onChangeText={(text) => onChangeDraft((prev) => ({ ...prev, maxAttemptsText: text }))}
                      placeholder="留空默认 2（合法范围 1–10 整数）"
                      placeholderTextColor={theme.colors.foregroundMuted}
                      keyboardType="numeric"
                      style={[
                        groupModalStyles.input,
                        {
                          borderColor: derived.borderSubtle,
                          color: theme.colors.foreground,
                          backgroundColor: theme.colors.surface0,
                        },
                      ]}
                    />
                  </View>

                  {/* 3.3 模型名改写规则 */}
                  <View style={groupModalStyles.fieldGroup}>
                    <View style={groupModalStyles.sectionHeader}>
                      <View style={groupModalStyles.switchTextCol}>
                        <Text style={[groupModalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                          模型名改写规则（{rewriteRules.length}）
                        </Text>
                        <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                          按顺序用正则改写发往上游的模型名（支持 $1 捕获组；保存时校验防 ReDoS）
                        </Text>
                      </View>
                      <Pressable
                        testID="pcc-group-add-rewrite-rule-btn"
                        accessibilityRole="button"
                        onPress={() =>
                          onChangeDraft((prev) => ({
                            ...prev,
                            modelRewriteRules: addModelRewriteRule(prev.modelRewriteRules),
                          }))
                        }
                        style={({ pressed }) => [
                          groupModalStyles.softAccentBtn,
                          { backgroundColor: derived.tintAccent, opacity: pressed ? 0.8 : 1 },
                        ]}
                      >
                        <Icon name="Plus" size={12} color={theme.colors.accent} />
                        <Text style={[groupModalStyles.captionText, { color: theme.colors.accent }]}>添加规则</Text>
                      </Pressable>
                    </View>

                    {rewriteRules.map((rule, ruleIdx) => (
                      <View
                        key={`rewrite-${ruleIdx}`}
                        testID={`pcc-group-rewrite-row-${ruleIdx}`}
                        style={[
                          groupModalStyles.rewriteRow,
                          { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
                        ]}
                      >
                        <TextInput
                          testID={`pcc-group-rewrite-pattern-${ruleIdx}`}
                          value={rule.pattern}
                          onChangeText={(text) =>
                            onChangeDraft((prev) => ({
                              ...prev,
                              modelRewriteRules: updateModelRewriteRule(prev.modelRewriteRules, ruleIdx, {
                                pattern: text,
                              }),
                            }))
                          }
                          placeholder="匹配正则（如 ^gpt-4o$）"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          autoCapitalize="none"
                          style={[
                            groupModalStyles.rewriteInput,
                            {
                              borderColor: derived.borderSubtle,
                              color: theme.colors.foreground,
                              backgroundColor: theme.colors.surface1,
                            },
                          ]}
                        />
                        <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>→</Text>
                        <TextInput
                          testID={`pcc-group-rewrite-replacement-${ruleIdx}`}
                          value={rule.replacement}
                          onChangeText={(text) =>
                            onChangeDraft((prev) => ({
                              ...prev,
                              modelRewriteRules: updateModelRewriteRule(prev.modelRewriteRules, ruleIdx, {
                                replacement: text,
                              }),
                            }))
                          }
                          placeholder="目标模型名"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          autoCapitalize="none"
                          style={[
                            groupModalStyles.rewriteInput,
                            {
                              borderColor: derived.borderSubtle,
                              color: theme.colors.foreground,
                              backgroundColor: theme.colors.surface1,
                            },
                          ]}
                        />
                        <Pressable
                          testID={`pcc-group-rewrite-remove-${ruleIdx}`}
                          accessibilityRole="button"
                          onPress={() =>
                            onChangeDraft((prev) => ({
                              ...prev,
                              modelRewriteRules: removeModelRewriteRule(prev.modelRewriteRules, ruleIdx),
                            }))
                          }
                          style={[groupModalStyles.miniBtn, { backgroundColor: derived.tintDanger }]}
                        >
                          <Icon name="Trash2" size={12} color={theme.colors.statusDanger} />
                        </Pressable>
                      </View>
                    ))}
                  </View>

                  {/* 3.4 出站脱敏与参数覆写 */}
                  <View
                    style={[
                      groupModalStyles.outboundBox,
                      { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
                    ]}
                  >
                    <Text style={[groupModalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                      出站脱敏与参数覆写
                    </Text>

                    <View style={groupModalStyles.fieldGroup}>
                      <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                        脱敏模式（仅扫描纯文本内容块，保留思考签名/工具参数结构与图像）
                      </Text>
                      <View style={groupModalStyles.actionRow}>
                        {REDACTION_MODE_OPTIONS.map((opt) => {
                          const selected = outboundPolicy.redactionMode === opt.value;
                          const accentColor =
                            opt.value === "block"
                              ? theme.colors.statusDanger
                              : opt.value === "redact"
                                ? theme.colors.statusWarning
                                : theme.colors.accent;
                          const accentBg =
                            opt.value === "block"
                              ? derived.tintDanger
                              : opt.value === "redact"
                                ? derived.tintWarning
                                : derived.tintAccent;
                          return (
                            <Pressable
                              key={opt.value}
                              testID={`pcc-group-redaction-mode-${opt.value}`}
                              accessibilityRole="button"
                              accessibilityState={{ selected }}
                              onPress={() =>
                                updateOutboundPolicy((prev) => ({ ...prev, redactionMode: opt.value }))
                              }
                              style={[
                                groupModalStyles.choiceChip,
                                {
                                  borderColor: selected ? accentColor : derived.borderSubtle,
                                  backgroundColor: selected ? accentBg : theme.colors.surface1,
                                },
                              ]}
                            >
                              <Text
                                style={[
                                  groupModalStyles.captionText,
                                  {
                                    color: selected ? accentColor : theme.colors.foreground,
                                    fontWeight: selected ? PCC_FONT_WEIGHT.semibold : PCC_FONT_WEIGHT.medium,
                                  },
                                ]}
                              >
                                {opt.label}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    </View>

                    <View style={groupModalStyles.fieldGroup}>
                      <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                        自定义脱敏正则（每行一条，空行自动忽略）
                      </Text>
                      <TextInput
                        testID="pcc-group-custom-patterns-input"
                        value={outboundPolicy.customPatternsText}
                        onChangeText={(text) =>
                          updateOutboundPolicy((prev) => ({ ...prev, customPatternsText: text }))
                        }
                        placeholder={"例如：\nINTERNAL_SECRET_[A-Z0-9]+\ncorp-token-[a-f0-9]{16}"}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        multiline
                        numberOfLines={3}
                        style={[
                          groupModalStyles.multilineInput,
                          {
                            borderColor: derived.borderSubtle,
                            color: theme.colors.foreground,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      />
                    </View>

                    <View style={groupModalStyles.fieldGroup}>
                      <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                        系统提示词前缀（systemPromptPrefix，留空不覆写）
                      </Text>
                      <TextInput
                        testID="pcc-group-system-prefix-input"
                        value={outboundPolicy.systemPromptPrefix}
                        onChangeText={(text) =>
                          updateOutboundPolicy((prev) => ({ ...prev, systemPromptPrefix: text }))
                        }
                        placeholder="留空不注入系统提示词前缀"
                        placeholderTextColor={theme.colors.foregroundMuted}
                        multiline
                        numberOfLines={2}
                        style={[
                          groupModalStyles.multilineInput,
                          {
                            borderColor: derived.borderSubtle,
                            color: theme.colors.foreground,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      />
                    </View>

                    <View style={groupModalStyles.fieldGroup}>
                      <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                        系统提示词后缀（systemPromptSuffix，留空不覆写）
                      </Text>
                      <TextInput
                        testID="pcc-group-system-suffix-input"
                        value={outboundPolicy.systemPromptSuffix}
                        onChangeText={(text) =>
                          updateOutboundPolicy((prev) => ({ ...prev, systemPromptSuffix: text }))
                        }
                        placeholder="留空不注入系统提示词后缀"
                        placeholderTextColor={theme.colors.foregroundMuted}
                        multiline
                        numberOfLines={2}
                        style={[
                          groupModalStyles.multilineInput,
                          {
                            borderColor: derived.borderSubtle,
                            color: theme.colors.foreground,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      />
                    </View>

                    <View style={groupModalStyles.gridRow}>
                      <View style={groupModalStyles.gridCell}>
                        <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                          默认温度（0–2，留空不覆写）
                        </Text>
                        <TextInput
                          testID="pcc-group-temperature-input"
                          value={outboundPolicy.defaultTemperatureText}
                          onChangeText={(text) =>
                            updateOutboundPolicy((prev) => ({ ...prev, defaultTemperatureText: text }))
                          }
                          placeholder="留空不覆写（如 0.7）"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          keyboardType="decimal-pad"
                          style={[
                            groupModalStyles.compactInput,
                            {
                              borderColor: derived.borderSubtle,
                              color: theme.colors.foreground,
                              backgroundColor: theme.colors.surface1,
                            },
                          ]}
                        />
                      </View>

                      <View style={groupModalStyles.gridCell}>
                        <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                          默认推理强度（defaultReasoningEffort）
                        </Text>
                        <View style={groupModalStyles.actionRow}>
                          {REASONING_EFFORT_OPTIONS.map((opt) => {
                            const selected = outboundPolicy.defaultReasoningEffort === opt.value;
                            return (
                              <Pressable
                                key={opt.value || "none"}
                                testID={`pcc-group-reasoning-effort-${opt.value || "none"}`}
                                accessibilityRole="button"
                                accessibilityState={{ selected }}
                                onPress={() =>
                                  updateOutboundPolicy((prev) => ({ ...prev, defaultReasoningEffort: opt.value }))
                                }
                                style={[
                                  groupModalStyles.choiceChip,
                                  {
                                    borderColor: selected ? theme.colors.accent : derived.borderSubtle,
                                    backgroundColor: selected ? derived.tintAccent : theme.colors.surface1,
                                  },
                                ]}
                              >
                                <Text
                                  style={[
                                    groupModalStyles.captionText,
                                    { color: selected ? theme.colors.accent : theme.colors.foreground },
                                  ]}
                                >
                                  {opt.label}
                                </Text>
                              </Pressable>
                            );
                          })}
                        </View>
                      </View>
                    </View>
                  </View>
                </View>
              ) : null}
            </View>

            {/* 4. 内嵌实时干跑生效链路预览卡（零保存透视网关真实调度结果） */}
            <View
              testID="pcc-group-live-preview"
              style={[
                groupModalStyles.previewCard,
                { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
              ]}
            >
              <View style={groupModalStyles.rowBetween}>
                <View style={groupModalStyles.rankGroup}>
                  <Icon name="Workflow" size={14} color={theme.colors.accent} />
                  <Text style={[groupModalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                    实时生效链路预览（干跑）
                  </Text>
                </View>

                {previewLoading ? (
                  <StatusPill theme={theme} label="演练中..." tone="accent" showDot size="sm" />
                ) : previewResult ? (
                  <StatusPill
                    testID="pcc-group-live-preview-summary"
                    theme={theme}
                    label={`可用 ${previewResult.usableCount} / ${previewResult.resolvedChain.length}`}
                    tone={previewResult.usableCount > 0 ? "success" : "warning"}
                    showDot
                    size="sm"
                  />
                ) : (
                  <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                    填写完整成员后自动预览
                  </Text>
                )}
              </View>

              {previewError ? (
                <Text style={[groupModalStyles.captionText, { color: theme.colors.statusDanger }]}>{previewError}</Text>
              ) : previewResult && previewResult.resolvedChain.length > 0 ? (
                <View style={groupModalStyles.previewList}>
                  {previewResult.resolvedChain.map((item, idx) => {
                    const meta = formatPreviewStatusMeta(item);
                    const roleText = formatPreviewRoleLabel(idx, previewResult.resolvedChain.length);
                    return (
                      <View
                        key={`preview-${idx}-${item.accountId}-${item.upstreamModel}`}
                        testID={`pcc-group-preview-item-${idx}`}
                        style={[
                          groupModalStyles.previewRow,
                          {
                            borderColor: derived.borderSubtle,
                            backgroundColor: theme.colors.surface0,
                            opacity: item.willSkip ? 0.72 : 1,
                          },
                        ]}
                      >
                        <View style={groupModalStyles.previewRowLeft}>
                          <Text style={[groupModalStyles.captionStrong, { color: theme.colors.accent }]}>
                            {roleText}
                          </Text>
                          <Text
                            numberOfLines={1}
                            style={[groupModalStyles.captionStrong, { color: theme.colors.foreground }]}
                          >
                            {item.accountLabel ?? item.accountId}
                          </Text>
                          <Text
                            numberOfLines={1}
                            style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}
                          >
                            / {item.upstreamModel}
                          </Text>
                        </View>
                        <StatusPill theme={theme} label={meta.label} tone={meta.tone} showDot size="sm" />
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>

            {errorMessage ? (
              <View
                testID="pcc-group-form-error"
                accessibilityRole="alert"
                style={[groupModalStyles.errorBox, { backgroundColor: derived.tintDanger }]}
              >
                <Text style={[groupModalStyles.errorText, { color: theme.colors.statusDanger }]}>{errorMessage}</Text>
              </View>
            ) : null}
          </ScrollView>

          {/* 脏态关闭行内确认横幅 */}
          {dirtyGuard.guardVisible ? (
            <View style={groupModalStyles.dirtyBannerWrap}>
              <DirtyGuardBanner
                testID="pcc-group-dirty-guard"
                theme={theme}
                visible={dirtyGuard.guardVisible}
                message={dirtyGuard.promptMessage}
                onContinue={dirtyGuard.continueEditing}
                onDiscard={dirtyGuard.discardAndClose}
              />
            </View>
          ) : null}

          {/* 固定底栏：取消与保存 */}
          <View
            style={[
              groupModalStyles.footerRow,
              {
                borderTopColor: derived.borderSubtle,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          >
            <Pressable
              testID="pcc-group-modal-cancel-btn"
              accessibilityRole="button"
              disabled={submitting}
              onPress={() => dirtyGuard.requestClose()}
              style={({ pressed }) => [
                groupModalStyles.btn,
                {
                  borderColor: derived.borderStrong,
                  backgroundColor: theme.colors.surface1,
                  opacity: submitting ? 0.5 : pressed ? 0.8 : 1,
                },
              ]}
            >
              <Text style={[groupModalStyles.btnText, { color: theme.colors.foreground }]}>取消</Text>
            </Pressable>

            <Pressable
              testID="pcc-group-save-btn"
              accessibilityRole="button"
              disabled={submitting}
              onPress={handleSaveWithValidation}
              style={({ pressed }) => [
                groupModalStyles.primaryBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: submitting ? 0.6 : pressed ? 0.85 : 1,
                },
              ]}
            >
              <Icon name="Check" size={14} color={theme.colors.accentForeground} />
              <Text style={[groupModalStyles.btnText, { color: theme.colors.accentForeground }]}>
                {submitting ? "保存中..." : isEditing ? "保存修改" : "创建路由组"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

const groupModalStyles = StyleSheet.create({
  modalContent: {
    flex: 1,
    minHeight: 0,
  },
  flexBody: {
    flex: 1,
    minHeight: 0,
    flexDirection: "column",
  },
  scrollArea: {
    flex: 1,
    minHeight: 0,
  },
  contentGap: {
    gap: PCC_SPACING.md,
    paddingBottom: PCC_SPACING.md,
  },
  quickCard: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.item,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  quickSection: {
    gap: 6,
  },
  templateChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.badge,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  fieldGroup: {
    gap: PCC_SPACING.xs,
  },
  fieldLabel: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  captionText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  captionStrong: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    lineHeight: 16,
  },
  input: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: PCC_FONT_SIZE.cardTitle,
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.item,
    padding: PCC_SPACING.md,
  },
  switchTextCol: {
    flex: 1,
    gap: 2,
  },
  stateBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
  },
  softAccentBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  memberCard: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.item,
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
  rankGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  rankBadge: {
    borderRadius: PCC_RADIUS.badge,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  rankText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  healthDot: {
    width: 7,
    height: 7,
    borderRadius: PCC_RADIUS.badge,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  btn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 32,
    paddingHorizontal: 12,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 32,
    paddingHorizontal: 14,
    borderRadius: PCC_RADIUS.control,
  },
  btnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  miniBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  miniBtnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  selectorBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  selectorText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  dropdownBox: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    padding: 6,
    gap: 6,
  },
  dropdownSearchWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 8,
    height: 30,
  },
  dropdownSearchInput: {
    flex: 1,
    fontSize: PCC_FONT_SIZE.caption,
    paddingVertical: 0,
    minWidth: 0,
  },
  dropdownScroll: {
    maxHeight: 240,
  },
  dropdownScrollContent: {
    gap: 6,
  },
  dropdownItem: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  modelChip: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.badge,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  advancedCard: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.item,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.md,
  },
  collapsibleHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  collapsibleTitleGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  advancedBody: {
    gap: PCC_SPACING.md,
    paddingTop: PCC_SPACING.xs,
  },
  memberAdvBox: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: PCC_SPACING.sm,
  },
  memberAdvBody: {
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.xs,
  },
  gridRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  gridCell: {
    flexGrow: 1,
    flexBasis: 160,
    minWidth: 140,
    gap: PCC_SPACING.xs,
  },
  compactInput: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 9,
    paddingVertical: 6,
    fontSize: PCC_FONT_SIZE.body,
  },
  multilineInput: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: PCC_FONT_SIZE.body,
    minHeight: 54,
    textAlignVertical: "top",
  },
  choiceChip: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.badge,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  rewriteRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    padding: 8,
  },
  rewriteInput: {
    flexGrow: 1,
    flexBasis: 120,
    minWidth: 100,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 8,
    paddingVertical: 5,
    fontSize: PCC_FONT_SIZE.body,
  },
  outboundBox: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  previewCard: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.item,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  previewList: {
    gap: 6,
  },
  previewRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  previewRowLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    flexShrink: 1,
    minWidth: 0,
  },
  noticeBox: {
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  errorBox: {
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  errorText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  dirtyBannerWrap: {
    paddingTop: PCC_SPACING.sm,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.md,
    borderTopWidth: 1,
  },
});
