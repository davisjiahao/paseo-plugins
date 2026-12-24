import { useMemo, useState } from "react"; // 引入 React 状态与记忆化钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 RN 布局与交互组件
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 Lucide 图标、ScrollView 与 TextInput
import type { ProviderModelMetadata, ProviderModelReasoningEffort } from "../../../shared/rpc"; // 引入 PQS-02 逐模型元数据与推理档位契约
import type { ClientTabProps } from "../../../shared/types"; // 引入 Paseo 主题类型
import { derivePccTheme } from "../../shell/theme-derive"; // 引入 T01 亮/暗派生色引擎
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "../../shell/tokens"; // 引入全站统一设计 Token
import {
  formatModelCapabilities,
  formatTokenLimit,
  hasAnyMetadataFields,
  parseSelectedModelIds,
  REASONING_EFFORT_ORDER,
  resolveDisplayModelMetadata,
  toggleManualReasoningEffort,
  updateManualReasoningEffortsText,
  type ManualModelMetadataInput,
} from "./providerPresetHelpers"; // 引入纯前端模型元数据辅助函数
import { formatMetadataSourceBadge } from "./providers-grouping"; // 引入目录/别名轻量来源标签格式化

// 改动原因：T02 升级 ProviderModelsSection 全量接入 tokens.ts + theme-derive.ts 与宿主 TextInput，完整保留详情页逐字段展示与全部 pcc-discover-* / pcc-discovered-* / pcc-selected-model-meta-* / pcc-manual-* testID 契约；影响范围：client/tabs/providers/

export interface ProviderModelsSectionProps {
  theme: ClientTabProps["theme"];
  isWideForm: boolean;
  modelsText: string;
  modelMetadataMap: Record<string, ProviderModelMetadata>;
  discoveredModels: ProviderModelMetadata[] | null;
  discoveredDisplayModels?: ProviderModelMetadata[] | null;
  discoveryTruncated: boolean;
  discovering: boolean;
  discoveryError: string | null;
  manualOpen: boolean;
  manualDraft: ManualModelMetadataInput;
  manualError: string | null;
  onChangeModelsText: (text: string) => void;
  onTriggerDiscovery: () => void;
  onToggleModel: (model: ProviderModelMetadata, selected: boolean) => void;
  onToggleManualOpen: (open?: boolean) => void;
  onChangeManualDraft: (next: ManualModelMetadataInput) => void;
  onApplyManualDraft: () => void;
  onEditModelMetadata: (modelId: string) => void;
}

function nextTriState(current: boolean | undefined): boolean | undefined { // 三态能力切换：未提供 -> 支持 -> 不支持 -> 未提供
  if (current === undefined) return true;
  if (current === true) return false;
  return undefined;
}

function formatTriStateLabel(label: string, value: boolean | undefined): string { // 能力三态按钮文案
  if (value === true) return `${label}: 支持`;
  if (value === false) return `${label}: 不支持`;
  return `${label}: 未提供`;
}

export function ProviderModelsSection({
  theme,
  isWideForm,
  modelsText,
  modelMetadataMap,
  discoveredModels,
  discoveredDisplayModels,
  discoveryTruncated,
  discovering,
  discoveryError,
  manualOpen,
  manualDraft,
  manualError,
  onChangeModelsText,
  onTriggerDiscovery,
  onToggleModel,
  onToggleManualOpen,
  onChangeManualDraft,
  onApplyManualDraft,
  onEditModelMetadata,
}: ProviderModelsSectionProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const [discoveredFilter, setDiscoveredFilter] = useState("");

  const selectedIds = useMemo(() => parseSelectedModelIds(modelsText), [modelsText]);
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const selectedWithMetadata = useMemo(
    () =>
      selectedIds.map((id) => ({
        id,
        meta: modelMetadataMap[id] ?? { id },
      })),
    [modelMetadataMap, selectedIds],
  );

  const hasSavedOrManualMetadata = useMemo(
    () => selectedWithMetadata.some((item) => hasAnyMetadataFields(item.meta)),
    [selectedWithMetadata],
  );

  const discoveredDisplayById = useMemo(() => {
    const map = new Map<string, ProviderModelMetadata>();
    for (const item of discoveredDisplayModels ?? []) {
      if (!map.has(item.id)) map.set(item.id, item);
    }
    return map;
  }, [discoveredDisplayModels]);

  const filteredDiscovered = useMemo(() => {
    if (!discoveredModels) return [];
    const q = discoveredFilter.trim().toLowerCase();
    if (!q) return discoveredModels;
    return discoveredModels.filter((item) => {
      const displayItem = discoveredDisplayById.get(item.id) ?? item;
      return (
        item.id.toLowerCase().includes(q) ||
        Boolean(displayItem.displayName && displayItem.displayName.toLowerCase().includes(q))
      );
    });
  }, [discoveredDisplayById, discoveredFilter, discoveredModels]);

  const toggleManualEffort = (effort: ProviderModelReasoningEffort) => {
    onChangeManualDraft(toggleManualReasoningEffort(manualDraft, effort));
  };

  return (
    <View testID="pcc-models-section" style={styles.section}>
      {/* 1. 标题与手动操作按钮（严禁自动拉取） */}
      <View style={styles.rowBetween}>
        <View style={styles.titleRow}>
          <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>模型 ID 与元数据</Text>
          <View style={[styles.badge, { backgroundColor: theme.colors.surface2 }]}>
            <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
              已选 {selectedIds.length}
            </Text>
          </View>
        </View>

        <View style={styles.actionRow}>
          <Pressable
            testID="pcc-discover-models-btn"
            accessibilityRole="button"
            disabled={discovering}
            onPress={onTriggerDiscovery}
            style={({ pressed }) => [
              styles.softBtn,
              {
                backgroundColor: derived.tintAccent,
                opacity: discovering ? 0.65 : pressed ? 0.8 : 1,
              },
            ]}
          >
            <Icon name="RefreshCw" size={12} color={theme.colors.accent} />
            <Text style={[styles.btnText, { color: theme.colors.accent }]}>
              {discovering ? "拉取中..." : "拉取模型"}
            </Text>
          </Pressable>

          <Pressable
            testID="pcc-manual-models-toggle"
            accessibilityRole="button"
            accessibilityState={{ expanded: manualOpen }}
            onPress={() => onToggleManualOpen()}
            style={({ pressed }) => [
              styles.softBtn,
              {
                backgroundColor: manualOpen
                  ? derived.tintAccent
                  : pressed
                    ? derived.surfaceHover
                    : theme.colors.surface2,
              },
            ]}
          >
            <Text style={[styles.btnText, { color: manualOpen ? theme.colors.accent : theme.colors.foreground }]}>
              {manualOpen ? "收起手填" : "手填限制"}
            </Text>
          </Pressable>
        </View>
      </View>

      {/* 2. 单行逗号分隔模型 ID 输入 */}
      <TextInput
        testID="pcc-account-models-input"
        value={modelsText}
        onChangeText={onChangeModelsText}
        placeholder="模型列表（逗号分隔，如 gpt-4.1, claude-sonnet-4）"
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        style={[
          styles.input,
          {
            borderColor: derived.borderSubtle,
            color: theme.colors.foreground,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      />

      {/* 3. 模型拉取错误提示与降级入口 */}
      {discoveryError ? (
        <View
          testID="pcc-discover-error"
          accessibilityRole="alert"
          style={[styles.noticeBox, { backgroundColor: derived.tintDanger }]}
        >
          <View style={styles.rowBetween}>
            <Text style={[styles.errorText, { color: theme.colors.statusDanger, flexShrink: 1 }]}>
              {discoveryError}
            </Text>
            <View style={styles.actionRow}>
              <Pressable
                testID="pcc-discover-retry-btn"
                accessibilityRole="button"
                disabled={discovering}
                onPress={onTriggerDiscovery}
                style={[styles.chip, { backgroundColor: derived.tintAccent }]}
              >
                <Text style={[styles.chipText, { color: theme.colors.accent }]}>重试</Text>
              </Pressable>
              <Pressable
                testID="pcc-discover-manual-btn"
                accessibilityRole="button"
                onPress={() => onToggleManualOpen(true)}
                style={[styles.chip, { backgroundColor: theme.colors.surface1, borderColor: derived.borderSubtle, borderWidth: 1 }]}
              >
                <Text style={[styles.chipText, { color: theme.colors.foreground }]}>手填模型</Text>
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}

      {/* 4. 发现列表展示区（完整保留语义明确的各字段展示） */}
      {discoveredModels !== null ? (
        <View
          testID="pcc-discovered-models-list"
          style={[
            styles.panelBox,
            { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
          ]}
        >
          <View style={styles.rowBetween}>
            <Text style={[styles.subLabel, { color: theme.colors.foreground }]}>
              上游返回模型（{discoveredModels.length}）· 勾选纳入账号
            </Text>
            {discoveryTruncated ? (
              <Text
                testID="pcc-discover-truncated-notice"
                style={[styles.hintTag, { color: theme.colors.statusWarning }]}
              >
                已按上限截断
              </Text>
            ) : null}
          </View>

          {discoveredModels.length > 5 ? (
            <TextInput
              testID="pcc-discovered-filter-input"
              value={discoveredFilter}
              onChangeText={setDiscoveredFilter}
              placeholder="按模型 ID 或显示名筛选..."
              placeholderTextColor={theme.colors.foregroundMuted}
              autoCapitalize="none"
              style={[
                styles.compactInput,
                {
                  borderColor: derived.borderSubtle,
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
          ) : null}

          {discoveredModels.length === 0 ? (
            <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
              上游返回空模型列表，请使用上方「手填限制」或模型输入框手动维护。
            </Text>
          ) : (
            <ScrollView style={styles.discoveredScroll} nestedScrollEnabled>
              {filteredDiscovered.map((item) => {
                const isSelected = selectedIdSet.has(item.id);
                // 展示侧优先 res.resolvedModelMetadata ?? res.models；勾选操作严格回传原始 item（res.models），避免固化推断
                const displaySource = discoveredDisplayById.get(item.id) ?? item;
                const effective = resolveDisplayModelMetadata(modelMetadataMap[item.id], displaySource) ?? item;
                const sourceBadge = formatMetadataSourceBadge(effective);
                return (
                  <View
                    key={item.id}
                    style={[
                      styles.modelRow,
                      {
                        borderBottomColor: derived.borderSubtle,
                        backgroundColor: isSelected ? derived.surfaceSelected : "transparent",
                      },
                    ]}
                  >
                    <View style={styles.rowBetween}>
                      <Pressable
                        testID={`pcc-discovered-model-${item.id}`}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: isSelected }}
                        onPress={() => onToggleModel(item, !isSelected)}
                        style={styles.checkboxPressable}
                      >
                        <View
                          style={[
                            styles.checkboxBox,
                            {
                              borderColor: isSelected ? theme.colors.accent : derived.borderStrong,
                              backgroundColor: isSelected ? theme.colors.accent : theme.colors.surface0,
                            },
                          ]}
                        >
                          {isSelected ? <Icon name="Check" size={11} color={theme.colors.accentForeground} /> : null}
                        </View>
                        <View style={styles.modelMainCol}>
                          <View style={styles.titleRow}>
                            <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>{item.id}</Text>
                            <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>
                              显示名：{effective.displayName ?? "未提供"}
                            </Text>
                            {sourceBadge ? (
                              <View style={[styles.badge, { backgroundColor: theme.colors.surface2 }]}>
                                <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                                  {sourceBadge}
                                </Text>
                              </View>
                            ) : null}
                          </View>
                          <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
                            上下文：{formatTokenLimit(effective.contextWindow)} · 最大输入：
                            {formatTokenLimit(effective.maxInputTokens)} · 最大输出：
                            {formatTokenLimit(effective.maxOutputTokens)}
                          </Text>
                          <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
                            能力：{formatModelCapabilities(effective.capabilities)}
                          </Text>
                        </View>
                      </Pressable>

                      <Pressable
                        testID={`pcc-discovered-edit-${item.id}`}
                        accessibilityRole="button"
                        onPress={() => onEditModelMetadata(item.id)}
                        style={[styles.chip, { backgroundColor: theme.colors.surface2 }]}
                      >
                        <Text style={[styles.chipText, { color: theme.colors.foregroundMuted }]}>补充限制</Text>
                      </Pressable>
                    </View>
                  </View>
                );
              })}
            </ScrollView>
          )}
        </View>
      ) : null}

      {/* 5. 已保存或已补充元数据的已选模型明细卡片 */}
      {hasSavedOrManualMetadata ? (
        <View
          testID="pcc-selected-models-list"
          style={[
            styles.panelBox,
            { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
          ]}
        >
          <Text style={[styles.subLabel, { color: theme.colors.foreground }]}>
            已配置逐模型元数据（{selectedWithMetadata.filter((m) => hasAnyMetadataFields(m.meta)).length}）
          </Text>
          {selectedWithMetadata
            .filter((item) => hasAnyMetadataFields(item.meta))
            .map(({ id, meta }) => (
              <View
                key={id}
                testID={`pcc-selected-model-meta-${id}`}
                style={[
                  styles.selectedMetaRow,
                  { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <View style={styles.rowBetween}>
                  <View style={styles.titleRow}>
                    <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>{id}</Text>
                    <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>
                      显示名：{meta.displayName ?? "未提供"}
                    </Text>
                  </View>
                  <Pressable
                    testID={`pcc-model-edit-meta-${id}`}
                    accessibilityRole="button"
                    onPress={() => onEditModelMetadata(id)}
                    style={[styles.chip, { backgroundColor: theme.colors.surface2 }]}
                  >
                    <Text style={[styles.chipText, { color: theme.colors.foreground }]}>编辑参数</Text>
                  </Pressable>
                </View>
                <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
                  上下文：{formatTokenLimit(meta.contextWindow)} · 最大输入：
                  {formatTokenLimit(meta.maxInputTokens)} · 最大输出：
                  {formatTokenLimit(meta.maxOutputTokens)}
                </Text>
                <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
                  能力：{formatModelCapabilities(meta.capabilities)}
                </Text>
              </View>
            ))}
        </View>
      ) : null}

      {/* 6. 按需展开的手填模型 ID 与限制/能力面板 */}
      {manualOpen ? (
        <View
          testID="pcc-manual-model-panel"
          style={[
            styles.panelBox,
            { borderColor: theme.colors.accent, backgroundColor: derived.surfaceCard },
          ]}
        >
          <Text style={[styles.subLabel, { color: theme.colors.foreground }]}>手填模型 ID 与逐模型限制</Text>

          <View style={isWideForm ? styles.twoColRow : styles.stackCol}>
            <View style={isWideForm ? styles.colFlex : styles.colFull}>
              <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>模型 ID</Text>
              <TextInput
                testID="pcc-manual-model-id-input"
                value={manualDraft.id}
                onChangeText={(text) => onChangeManualDraft({ ...manualDraft, id: text })}
                placeholder="如 manual-model-1"
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                style={[
                  styles.compactInput,
                  {
                    borderColor: derived.borderSubtle,
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              />
            </View>

            <View style={isWideForm ? styles.colFlex : styles.colFull}>
              <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>显示名（可选）</Text>
              <TextInput
                testID="pcc-manual-display-name-input"
                value={manualDraft.displayName}
                onChangeText={(text) => onChangeManualDraft({ ...manualDraft, displayName: text })}
                placeholder="未提供"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[
                  styles.compactInput,
                  {
                    borderColor: derived.borderSubtle,
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              />
            </View>
          </View>

          <View style={isWideForm ? styles.threeColRow : styles.stackCol}>
            <View style={isWideForm ? styles.colThird : styles.colFull}>
              <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>上下文窗口 (Tokens)</Text>
              <TextInput
                testID="pcc-manual-context-window-input"
                value={manualDraft.contextWindowText}
                onChangeText={(text) => onChangeManualDraft({ ...manualDraft, contextWindowText: text })}
                placeholder="未提供"
                placeholderTextColor={theme.colors.foregroundMuted}
                keyboardType="number-pad"
                style={[
                  styles.compactInput,
                  {
                    borderColor: derived.borderSubtle,
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              />
            </View>

            <View style={isWideForm ? styles.colThird : styles.colFull}>
              <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>最大输入 (Tokens)</Text>
              <TextInput
                testID="pcc-manual-max-input-tokens-input"
                value={manualDraft.maxInputTokensText}
                onChangeText={(text) => onChangeManualDraft({ ...manualDraft, maxInputTokensText: text })}
                placeholder="未提供"
                placeholderTextColor={theme.colors.foregroundMuted}
                keyboardType="number-pad"
                style={[
                  styles.compactInput,
                  {
                    borderColor: derived.borderSubtle,
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              />
            </View>

            <View style={isWideForm ? styles.colThird : styles.colFull}>
              <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>最大输出 (Tokens)</Text>
              <TextInput
                testID="pcc-manual-max-output-tokens-input"
                value={manualDraft.maxOutputTokensText}
                onChangeText={(text) => onChangeManualDraft({ ...manualDraft, maxOutputTokensText: text })}
                placeholder="未提供"
                placeholderTextColor={theme.colors.foregroundMuted}
                keyboardType="number-pad"
                style={[
                  styles.compactInput,
                  {
                    borderColor: derived.borderSubtle,
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              />
            </View>
          </View>

          <View style={styles.actionRow}>
            <Pressable
              testID="pcc-manual-cap-imageInput"
              accessibilityRole="button"
              onPress={() =>
                onChangeManualDraft({ ...manualDraft, imageInput: nextTriState(manualDraft.imageInput) })
              }
              style={[
                styles.chip,
                {
                  backgroundColor: manualDraft.imageInput !== undefined ? derived.tintAccent : theme.colors.surface2,
                },
              ]}
            >
              <Text
                style={[
                  styles.chipText,
                  { color: manualDraft.imageInput !== undefined ? theme.colors.accent : theme.colors.foregroundMuted },
                ]}
              >
                {formatTriStateLabel("图像输入", manualDraft.imageInput)}
              </Text>
            </Pressable>

            <Pressable
              testID="pcc-manual-cap-reasoning"
              accessibilityRole="button"
              onPress={() =>
                onChangeManualDraft({ ...manualDraft, reasoning: nextTriState(manualDraft.reasoning) })
              }
              style={[
                styles.chip,
                {
                  backgroundColor: manualDraft.reasoning !== undefined ? derived.tintAccent : theme.colors.surface2,
                },
              ]}
            >
              <Text
                style={[
                  styles.chipText,
                  { color: manualDraft.reasoning !== undefined ? theme.colors.accent : theme.colors.foregroundMuted },
                ]}
              >
                {formatTriStateLabel("推理", manualDraft.reasoning)}
              </Text>
            </Pressable>

            <Pressable
              testID="pcc-manual-cap-toolCalling"
              accessibilityRole="button"
              onPress={() =>
                onChangeManualDraft({ ...manualDraft, toolCalling: nextTriState(manualDraft.toolCalling) })
              }
              style={[
                styles.chip,
                {
                  backgroundColor: manualDraft.toolCalling !== undefined ? derived.tintAccent : theme.colors.surface2,
                },
              ]}
            >
              <Text
                style={[
                  styles.chipText,
                  { color: manualDraft.toolCalling !== undefined ? theme.colors.accent : theme.colors.foregroundMuted },
                ]}
              >
                {formatTriStateLabel("工具调用", manualDraft.toolCalling)}
              </Text>
            </Pressable>
          </View>

          <View style={styles.effortsBlock}>
            <View style={styles.rowBetween}>
              <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>
                支持推理档位（可选，可点选或逗号手填/粘贴；留空为未知）
              </Text>
              {manualDraft.reasoningEfforts !== undefined &&
              manualDraft.reasoningEfforts.length === 0 &&
              !manualDraft.reasoningEffortsText.trim() ? (
                <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>
                  已明确无可选档位
                </Text>
              ) : null}
              {manualDraft.reasoningEfforts !== undefined ||
              manualDraft.reasoningEffortsText.trim().length > 0 ? (
                <Pressable
                  testID="pcc-manual-efforts-clear"
                  accessibilityRole="button"
                  onPress={() =>
                    onChangeManualDraft({
                      ...manualDraft,
                      reasoningEfforts: undefined,
                      reasoningEffortsText: "",
                    })
                  }
                  style={[styles.chip, { backgroundColor: theme.colors.surface2 }]}
                >
                  <Text style={[styles.chipText, { color: theme.colors.foregroundMuted }]}>清空档位</Text>
                </Pressable>
              ) : null}
            </View>
            <View style={styles.actionRow}>
              {REASONING_EFFORT_ORDER.map((effort) => {
                const active = Boolean(manualDraft.reasoningEfforts?.includes(effort));
                return (
                  <Pressable
                    key={effort}
                    testID={`pcc-manual-effort-${effort}`}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: active }}
                    aria-checked={active}
                    onPress={() => toggleManualEffort(effort)}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: active ? derived.tintAccent : theme.colors.surface2,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.chipText,
                        { color: active ? theme.colors.accent : theme.colors.foregroundMuted },
                      ]}
                    >
                      {effort}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <TextInput
              testID="pcc-manual-reasoning-efforts-input"
              value={manualDraft.reasoningEffortsText}
              onChangeText={(text) =>
                onChangeManualDraft(updateManualReasoningEffortsText(manualDraft, text))
              }
              placeholder="未知；例如 low, medium, high, xhigh"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.compactInput,
                {
                  borderColor: derived.borderSubtle,
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
          </View>

          {manualError ? (
            <View testID="pcc-manual-model-error" accessibilityRole="alert">
              <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>{manualError}</Text>
            </View>
          ) : null}

          <View style={styles.rowBetween}>
            <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>
              点击「应用模型参数」加入或更新已选模型（保存账号时随表单一并提交）
            </Text>
            <Pressable
              testID="pcc-manual-model-apply-btn"
              accessibilityRole="button"
              onPress={onApplyManualDraft}
              style={[styles.softBtn, { backgroundColor: derived.tintAccent }]}
            >
              <Text style={[styles.btnText, { color: theme.colors.accent }]}>应用模型参数</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 6 },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    flexShrink: 1,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  fieldLabel: { fontSize: PCC_FONT_SIZE.body, fontWeight: PCC_FONT_WEIGHT.semibold },
  subLabel: { fontSize: PCC_FONT_SIZE.body, fontWeight: PCC_FONT_WEIGHT.semibold },
  itemTitle: { fontSize: PCC_FONT_SIZE.body, fontWeight: PCC_FONT_WEIGHT.semibold },
  hintTag: { fontSize: PCC_FONT_SIZE.caption },
  mutedText: { fontSize: PCC_FONT_SIZE.caption, lineHeight: 16 },
  errorText: { fontSize: PCC_FONT_SIZE.body, fontWeight: PCC_FONT_WEIGHT.medium },
  input: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: PCC_FONT_SIZE.cardTitle,
  },
  compactInput: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 9,
    paddingVertical: 5,
    fontSize: PCC_FONT_SIZE.body,
  },
  softBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: PCC_RADIUS.control,
  },
  btnText: { fontSize: PCC_FONT_SIZE.body, fontWeight: PCC_FONT_WEIGHT.semibold },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  chipText: { fontSize: PCC_FONT_SIZE.caption, fontWeight: PCC_FONT_WEIGHT.semibold },
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: PCC_RADIUS.badge,
  },
  badgeText: { fontSize: PCC_FONT_SIZE.micro, fontWeight: PCC_FONT_WEIGHT.semibold },
  noticeBox: {
    borderRadius: PCC_RADIUS.control,
    padding: PCC_SPACING.sm,
  },
  panelBox: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: 10,
    gap: PCC_SPACING.sm,
  },
  discoveredScroll: { maxHeight: 220 },
  modelRow: {
    paddingHorizontal: 8,
    paddingVertical: 7,
    borderBottomWidth: 1,
  },
  checkboxPressable: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    flex: 1,
    minWidth: 180,
  },
  checkboxBox: {
    width: 16,
    height: 16,
    borderRadius: 4,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 2,
  },
  modelMainCol: { flex: 1, gap: 2 },
  selectedMetaRow: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.sm,
    gap: 3,
  },
  effortsBlock: {
    gap: 5,
  },
  twoColRow: { flexDirection: "row", alignItems: "flex-start", gap: PCC_SPACING.sm },
  threeColRow: { flexDirection: "row", alignItems: "flex-start", gap: PCC_SPACING.sm },
  stackCol: { flexDirection: "column", gap: PCC_SPACING.sm },
  colFlex: { flex: 1, minWidth: 180, gap: PCC_SPACING.xs },
  colThird: { flex: 1, minWidth: 140, gap: PCC_SPACING.xs },
  colFull: { width: "100%", gap: PCC_SPACING.xs },
});
