import { useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态与开窗重置引用
import { Pressable, StyleSheet, Text, View } from "react-native"; // 仅引入纯 RN 布局与文本原语（禁裸 TextInput）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 宿主主题类型
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui"; // 使用宿主 UI 套件原语
import { EmptyState, StatusPill } from "../../shell/primitives"; // 引入无重描边公共原语
import { derivePccTheme } from "../../shell/theme-derive"; // 引入亮/暗派生色引擎（零静态 hex）
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "../../shell/tokens"; // 引入全局设计 Token
import {
  computeEffortIntersection,
  filterModelCatalog,
  formatCompactTokenCount,
  formatEffortSummaryText,
  type ModelPickerChipKey,
  type TakeoverModelOption,
} from "./takeover-settings"; // 引入真实目录过滤与档位交集纯函数

// 改动原因：新增工具接管真实模型搜索与选择弹窗（支持路由组与已启用账号分组、能力筛选、档位交集预览；严格不挂协议标签、不推断未知档位、零静态 hex）；影响范围：client/tabs/takeover/

export interface TakeoverModelPickerModalProps {
  readonly open: boolean;
  readonly theme: PluginTheme;
  readonly targetId: string;
  readonly title: string;
  readonly currentModelId?: string;
  readonly catalog: readonly TakeoverModelOption[];
  readonly onSelect: (option: TakeoverModelOption) => void;
  readonly onClose: () => void;
}

const styles = StyleSheet.create({
  modalContent: {
    flex: 1,
    minHeight: 0,
  },
  root: {
    flex: 1,
    minHeight: 0,
    gap: PCC_SPACING.sm,
  },
  searchBar: {
    gap: PCC_SPACING.sm,
    paddingBottom: PCC_SPACING.sm,
    borderBottomWidth: 1,
    flexShrink: 0,
  },
  searchInputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.xs,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    minHeight: 36,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    fontSize: PCC_FONT_SIZE.body,
    paddingVertical: 6,
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    maxWidth: "100%",
  },
  chipBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  chipText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  scrollArea: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    gap: PCC_SPACING.md,
    paddingVertical: PCC_SPACING.xs,
  },
  groupBlock: {
    gap: 6,
  },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 2,
  },
  groupTitle: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  optionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
    paddingHorizontal: 11,
    paddingVertical: 9,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
  },
  optionBody: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  optionTop: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  modelId: {
    fontFamily: "monospace",
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.bold,
    flexShrink: 1,
  },
  optionMeta: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  metaText: {
    fontSize: PCC_FONT_SIZE.caption,
    flexShrink: 1,
  },
  capRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
  },
  capTag: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 5,
  },
  capTagText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.sm,
    borderTopWidth: 1,
    flexShrink: 0,
  },
  closeBtn: {
    height: 30,
    paddingHorizontal: 12,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  closeBtnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});

export function TakeoverModelPickerModal({
  open,
  theme,
  targetId,
  title,
  currentModelId,
  catalog,
  onSelect,
  onClose,
}: TakeoverModelPickerModalProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const [search, setSearch] = useState("");
  const [chip, setChip] = useState<ModelPickerChipKey>("all");
  const prevOpenRef = useRef(false);

  // 严格仅在开窗跃迁时重置搜索与筛选状态
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!wasOpen && open) {
      setSearch("");
      setChip("all");
    }
  }, [open]);

  const chipItems = useMemo(
    () => [
      { key: "all" as const, label: `全部 (${catalog.length})` },
      { key: "route" as const, label: `路由组 (${catalog.filter((m) => m.sourceType === "route").length})` },
      { key: "reasoning" as const, label: `支持推理 (${catalog.filter((m) => m.caps.includes("推理")).length})` },
      { key: "vision" as const, label: `支持图像 (${catalog.filter((m) => m.caps.includes("图像")).length})` },
      { key: "unknown" as const, label: `未知档位 (${catalog.filter((m) => m.reasoningEfforts === undefined).length})` },
    ],
    [catalog],
  );

  const filtered = useMemo(() => filterModelCatalog(catalog, search, chip), [catalog, chip, search]);

  const grouped = useMemo(() => {
    const map = new Map<string, { label: string; items: TakeoverModelOption[] }>();
    for (const item of filtered) {
      const existing = map.get(item.groupKey);
      if (existing) {
        existing.items.push(item);
      } else {
        map.set(item.groupKey, { label: item.groupLabel, items: [item] });
      }
    }
    return Array.from(map.entries());
  }, [filtered]);

  return (
    <Modal
      title={title}
      icon={<Icon name="Sparkles" size={16} color={theme.colors.accent} />}
      open={open && targetId !== "paseo"}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content
        scrollable={false}
        style={[styles.modalContent, { backgroundColor: theme.colors.surface0 }]}
      >
        <View testID="pcc-takeover-model-picker-modal" style={styles.root}>
          <View style={[styles.searchBar, { borderBottomColor: derived.borderSubtle }]}>
            <View
              style={[
                styles.searchInputRow,
                { borderColor: derived.borderStrong, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Icon name="Search" size={14} color={theme.colors.foregroundMuted} />
              <TextInput
                testID="pcc-takeover-model-search-input"
                value={search}
                onChangeText={setSearch}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="搜索模型 ID、账号、路由组或能力（如 opus / 图像 / 未知）..."
                placeholderTextColor={theme.colors.foregroundMuted}
                style={[styles.searchInput, { color: theme.colors.foreground }]}
              />
              {search.length > 0 && (
                <Pressable
                  testID="pcc-takeover-model-search-clear"
                  accessibilityRole="button"
                  accessibilityLabel="清空搜索"
                  onPress={() => setSearch("")}
                >
                  <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
                </Pressable>
              )}
            </View>

            <View style={styles.chipRow}>
              {chipItems.map((item) => {
                const active = chip === item.key;
                return (
                  <Pressable
                    key={item.key}
                    testID={`pcc-takeover-model-chip-${item.key}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => setChip(item.key)}
                    style={({ pressed }) => [
                      styles.chipBtn,
                      {
                        borderColor: active ? theme.colors.accent : derived.borderSubtle,
                        backgroundColor: active ? derived.tintAccent : theme.colors.surface1,
                        opacity: pressed ? 0.8 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.chipText,
                        { color: active ? theme.colors.accent : theme.colors.foregroundMuted },
                      ]}
                    >
                      {item.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <ScrollView style={styles.scrollArea} contentContainerStyle={styles.scrollContent}>
            {catalog.length === 0 ? (
              <EmptyState
                theme={theme}
                icon="KeyRound"
                title="暂无可选模型"
                description="请先在「模型与路由」中启用上游账号并发现或添加模型，再回到此处为工具指定模型。"
                testID="pcc-takeover-model-catalog-empty"
              />
            ) : grouped.length === 0 ? (
              <EmptyState
                theme={theme}
                icon="Search"
                title={`未找到匹配「${search || chip}」的模型`}
                description="可更换关键词或重置筛选胶囊查看全部可用模型。"
                actionLabel="重置搜索与筛选"
                actionTestID="pcc-takeover-model-reset-btn"
                onAction={() => {
                  setSearch("");
                  setChip("all");
                }}
                testID="pcc-takeover-model-filter-empty"
              />
            ) : (
              grouped.map(([groupKey, group]) => (
                <View key={groupKey} style={styles.groupBlock}>
                  <View style={styles.groupHeader}>
                    <Text style={[styles.groupTitle, { color: theme.colors.foregroundMuted }]}>
                      {group.label}
                    </Text>
                    <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
                      {group.items.length} 个模型
                    </Text>
                  </View>

                  {group.items.map((option) => {
                    const selected = option.id === currentModelId;
                    const intersection = computeEffortIntersection(targetId, option);
                    const effortSummary = formatEffortSummaryText(intersection);
                    const contextText = formatCompactTokenCount(option.contextTokens);
                    const outputText = formatCompactTokenCount(option.outputTokens);
                    const agyUnroutable = targetId === "agy" && option.agyTarget?.routable === false;

                    return (
                      <Pressable
                        key={option.key}
                        testID={`pcc-takeover-model-opt-${option.id}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected, disabled: agyUnroutable }}
                        disabled={agyUnroutable}
                        onPress={() => {
                          if (!agyUnroutable) onSelect(option);
                        }}
                        style={({ pressed }) => [
                          styles.optionRow,
                          {
                            borderColor: selected ? theme.colors.accent : derived.borderSubtle,
                            backgroundColor: selected ? derived.surfaceSelected : theme.colors.surface1,
                            opacity: agyUnroutable ? 0.58 : pressed ? 0.82 : 1,
                          },
                        ]}
                      >
                        <View style={styles.optionBody}>
                          <View style={styles.optionTop}>
                            <Text numberOfLines={1} style={[styles.modelId, { color: theme.colors.foreground }]}>
                              {option.id}
                            </Text>
                            {/* 严格不挂协议标签，仅展示真实声明的能力与未知档位提示 */}
                            <View style={styles.capRow}>
                              {option.caps.map((cap) => (
                                <View
                                  key={cap}
                                  style={[
                                    styles.capTag,
                                    {
                                      backgroundColor:
                                        cap === "推理"
                                          ? derived.tintAccent
                                          : cap === "图像"
                                            ? derived.tintSuccess
                                            : derived.tintMuted,
                                    },
                                  ]}
                                >
                                  <Text
                                    style={[
                                      styles.capTagText,
                                      {
                                        color:
                                          cap === "推理"
                                            ? theme.colors.accent
                                            : cap === "图像"
                                              ? theme.colors.statusSuccess
                                              : theme.colors.foregroundMuted,
                                      },
                                    ]}
                                  >
                                    {cap}
                                  </Text>
                                </View>
                              ))}
                              {option.reasoningEfforts === undefined && (
                                <StatusPill
                                  theme={theme}
                                  label="档位未知"
                                  tone="warning"
                                  showDot={false}
                                />
                              )}
                            </View>
                          </View>

                          <View style={styles.optionMeta}>
                            <Text numberOfLines={1} style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
                              {option.sourceLabel}
                            </Text>
                            {(option.contextTokens || option.outputTokens) && (
                              <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
                                · 上下文 {contextText} / 输出 {outputText}
                              </Text>
                            )}
                            <Text
                              style={[
                                styles.metaText,
                                {
                                  fontFamily: "monospace",
                                  color:
                                    intersection.kind === "unknown" ||
                                    intersection.kind === "unroutable" ||
                                    intersection.kind === "unsupported_protocol"
                                      ? theme.colors.statusWarning
                                      : theme.colors.foregroundMuted,
                                },
                              ]}
                            >
                              · {effortSummary}
                            </Text>
                          </View>
                        </View>

                        {selected && <Icon name="Check" size={16} color={theme.colors.accent} />}
                      </Pressable>
                    );
                  })}
                </View>
              ))
            )}
          </ScrollView>

          <View style={[styles.footer, { borderTopColor: derived.borderSubtle }]}>
            <Text style={[styles.metaText, { color: theme.colors.foregroundMuted, flex: 1 }]}>
              同名模型仅可选各通道共同支持的档位。目录推断仅供参考，未核实的档位显示为「未知」。
            </Text>
            <Pressable
              testID="pcc-takeover-model-picker-close"
              accessibilityRole="button"
              onPress={onClose}
              style={({ pressed }) => [
                styles.closeBtn,
                {
                  borderColor: derived.borderStrong,
                  backgroundColor: theme.colors.surface1,
                  opacity: pressed ? 0.78 : 1,
                },
              ]}
            >
              <Text style={[styles.closeBtnText, { color: theme.colors.foreground }]}>取消</Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
