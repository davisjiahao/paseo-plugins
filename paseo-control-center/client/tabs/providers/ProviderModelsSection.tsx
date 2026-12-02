import { useMemo, useState } from "react"; // 引入 React 状态与记忆化钩子
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native"; // 引入纯 React Native 原生组件
import { Icon } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 Lucide 图标组件
import type { ProviderModelMetadata } from "../../../shared/rpc"; // 引入 PQS-02 逐模型元数据契约
import type { ClientTabProps } from "../../../shared/types"; // 引入 Paseo 主题类型
import {
  formatModelCapabilities,
  formatTokenLimit,
  hasAnyMetadataFields,
  mergeModelMetadataEntry,
  parseSelectedModelIds,
  type ManualModelMetadataInput,
} from "./providerPresetHelpers"; // 引入纯前端模型元数据辅助函数

// 改动原因：新增 Providers 表单的模型发现、手动勾选、元数据展示与手填限制纯 RN 子组件；业务背景：支撑 PQS-02 同页手动拉取模型、未知字段展示「未提供」、保留已有选择与手填限制且避免常态展开过多字段；影响范围：client/tabs/providers/

export interface ProviderModelsSectionProps { // 模型发现与手填元数据分区属性定义
  theme: ClientTabProps["theme"];
  isWideForm: boolean;
  modelsText: string;
  modelMetadataMap: Record<string, ProviderModelMetadata>;
  discoveredModels: ProviderModelMetadata[] | null;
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
  const [discoveredFilter, setDiscoveredFilter] = useState(""); // 发现列表本地关键词过滤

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

  const filteredDiscovered = useMemo(() => {
    if (!discoveredModels) return [];
    const q = discoveredFilter.trim().toLowerCase();
    if (!q) return discoveredModels;
    return discoveredModels.filter(
      (item) =>
        item.id.toLowerCase().includes(q) ||
        (item.displayName && item.displayName.toLowerCase().includes(q)),
    );
  }, [discoveredFilter, discoveredModels]);

  return (
    <View testID="pcc-models-section" style={styles.section}>
      {/* 1. 标题与手动操作按钮（严禁自动拉取） */}
      <View style={styles.rowBetween}>
        <View style={styles.titleRow}>
          <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>模型 ID 与元数据</Text>
          <View style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}>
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
            style={[
              styles.btn,
              {
                borderColor: theme.colors.accent,
                backgroundColor: theme.colors.surface2,
                opacity: discovering ? 0.7 : 1,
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
            style={[
              styles.btn,
              {
                borderColor: manualOpen ? theme.colors.accent : theme.colors.border,
                backgroundColor: manualOpen ? theme.colors.surface2 : theme.colors.surface0,
              },
            ]}
          >
            <Text style={[styles.btnText, { color: manualOpen ? theme.colors.accent : theme.colors.foreground }]}>
              {manualOpen ? "收起手填" : "手填限制"}
            </Text>
          </Pressable>
        </View>
      </View>

      {/* 2. 单行逗号分隔模型 ID 输入（保持已有快捷输入与兼容测试路径） */}
      <TextInput
        testID="pcc-account-models-input"
        value={modelsText}
        onChangeText={onChangeModelsText}
        placeholder="模型列表（逗号分隔，如 gpt-4.1, claude-sonnet-4）"
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        style={[
          styles.input,
          { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface0 },
        ]}
      />

      {/* 3. 模型拉取错误提示与降级入口（失败后不清空表单，提供重试或手填） */}
      {discoveryError && (
        <View
          testID="pcc-discover-error"
          accessibilityRole="alert"
          style={[styles.noticeBox, { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 }]}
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
                style={[styles.chip, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 }]}
              >
                <Text style={[styles.chipText, { color: theme.colors.accent }]}>重试</Text>
              </Pressable>
              <Pressable
                testID="pcc-discover-manual-btn"
                accessibilityRole="button"
                onPress={() => onToggleManualOpen(true)}
                style={[styles.chip, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
              >
                <Text style={[styles.chipText, { color: theme.colors.foreground }]}>手填模型</Text>
              </Pressable>
            </View>
          </View>
        </View>
      )}

      {/* 4. 发现列表展示区（手动拉取成功后出现，不自动提交，按模型 ID 勾选） */}
      {discoveredModels !== null && (
        <View
          testID="pcc-discovered-models-list"
          style={[styles.panelBox, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
        >
          <View style={styles.rowBetween}>
            <Text style={[styles.subLabel, { color: theme.colors.foreground }]}>
              上游返回模型（{discoveredModels.length}）· 勾选纳入账号
            </Text>
            {discoveryTruncated && (
              <Text
                testID="pcc-discover-truncated-notice"
                style={[styles.hintTag, { color: theme.colors.statusWarning }]}
              >
                已按上限截断
              </Text>
            )}
          </View>

          {discoveredModels.length > 5 && (
            <TextInput
              testID="pcc-discovered-filter-input"
              value={discoveredFilter}
              onChangeText={setDiscoveredFilter}
              placeholder="按模型 ID 或显示名筛选..."
              placeholderTextColor={theme.colors.foregroundMuted}
              autoCapitalize="none"
              style={[
                styles.compactInput,
                { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface1 },
              ]}
            />
          )}

          {discoveredModels.length === 0 ? (
            <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
              上游返回空模型列表，请使用上方「手填限制」或模型输入框手动维护。
            </Text>
          ) : (
            <ScrollView style={styles.discoveredScroll} nestedScrollEnabled>
              {filteredDiscovered.map((item) => {
                const isSelected = selectedIdSet.has(item.id);
                const effective = mergeModelMetadataEntry(modelMetadataMap[item.id], item);
                return (
                  <View
                    key={item.id}
                    style={[
                      styles.modelRow,
                      {
                        borderBottomColor: theme.colors.border,
                        backgroundColor: isSelected ? theme.colors.surface2 : "transparent",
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
                              borderColor: isSelected ? theme.colors.accent : theme.colors.border,
                              backgroundColor: isSelected ? theme.colors.accent : theme.colors.surface1,
                            },
                          ]}
                        >
                          {isSelected && <Icon name="Check" size={11} color={theme.colors.surface0} />}
                        </View>
                        <View style={styles.modelMainCol}>
                          <View style={styles.titleRow}>
                            <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>{item.id}</Text>
                            <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>
                              显示名：{effective.displayName ?? "未提供"}
                            </Text>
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
                        style={[styles.chip, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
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
      )}

      {/* 5. 已保存或已补充元数据的已选模型明细卡片（编辑重开立即可读） */}
      {hasSavedOrManualMetadata && (
        <View
          testID="pcc-selected-models-list"
          style={[styles.panelBox, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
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
                style={[styles.selectedMetaRow, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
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
                    style={[styles.chip, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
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
      )}

      {/* 6. 按需展开的手填模型 ID 与限制/能力面板（常态折叠保持单表简洁） */}
      {manualOpen && (
        <View
          testID="pcc-manual-model-panel"
          style={[styles.panelBox, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 }]}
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
                  { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface1 },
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
                  { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface1 },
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
                  { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface1 },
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
                  { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface1 },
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
                  { borderColor: theme.colors.border, color: theme.colors.foreground, backgroundColor: theme.colors.surface1 },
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
                  borderColor: manualDraft.imageInput !== undefined ? theme.colors.accent : theme.colors.border,
                  backgroundColor: manualDraft.imageInput !== undefined ? theme.colors.surface2 : theme.colors.surface1,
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
                  borderColor: manualDraft.reasoning !== undefined ? theme.colors.accent : theme.colors.border,
                  backgroundColor: manualDraft.reasoning !== undefined ? theme.colors.surface2 : theme.colors.surface1,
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
                  borderColor: manualDraft.toolCalling !== undefined ? theme.colors.accent : theme.colors.border,
                  backgroundColor: manualDraft.toolCalling !== undefined ? theme.colors.surface2 : theme.colors.surface1,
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

          {manualError && (
            <View testID="pcc-manual-model-error" accessibilityRole="alert">
              <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>{manualError}</Text>
            </View>
          )}

          <View style={styles.rowBetween}>
            <Text style={[styles.hintTag, { color: theme.colors.foregroundMuted }]}>
              点击「应用模型参数」加入或更新已选模型（保存账号时随表单一并提交）
            </Text>
            <Pressable
              testID="pcc-manual-model-apply-btn"
              accessibilityRole="button"
              onPress={onApplyManualDraft}
              style={[styles.btn, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 }]}
            >
              <Text style={[styles.btnText, { color: theme.colors.accent }]}>应用模型参数</Text>
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({ // 纯 RN 局部样式表（严禁 DOM 依赖）
  section: { gap: 6 },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 },
  titleRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, flexShrink: 1 },
  actionRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
  fieldLabel: { fontSize: 12, fontWeight: "600" },
  subLabel: { fontSize: 12, fontWeight: "600" },
  itemTitle: { fontSize: 12, fontWeight: "600" },
  hintTag: { fontSize: 11 },
  mutedText: { fontSize: 11, lineHeight: 16 },
  errorText: { fontSize: 12, fontWeight: "500" },
  input: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 7, fontSize: 13 },
  compactInput: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 5, fontSize: 12 },
  btn: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8, borderWidth: 1 },
  btnText: { fontSize: 12, fontWeight: "600" },
  chip: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 7, borderWidth: 1 },
  chipText: { fontSize: 11, fontWeight: "600" },
  badge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, borderWidth: 1 },
  badgeText: { fontSize: 10, fontWeight: "600" },
  noticeBox: { borderRadius: 8, borderWidth: 1, padding: 8 },
  panelBox: { borderRadius: 8, borderWidth: 1, padding: 9, gap: 8 },
  discoveredScroll: { maxHeight: 220 },
  modelRow: { paddingHorizontal: 8, paddingVertical: 7, borderBottomWidth: 1 },
  checkboxPressable: { flexDirection: "row", alignItems: "flex-start", gap: 8, flex: 1, minWidth: 180 },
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
  selectedMetaRow: { borderRadius: 7, borderWidth: 1, padding: 8, gap: 3 },
  twoColRow: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  threeColRow: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  stackCol: { flexDirection: "column", gap: 8 },
  colFlex: { flex: 1, minWidth: 180, gap: 4 },
  colThird: { flex: 1, minWidth: 140, gap: 4 },
  colFull: { width: "100%", gap: 4 },
});
