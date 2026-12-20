import { useMemo, useState } from "react"; // 引入 React 状态与记忆化钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 RN 布局与交互组件
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 Lucide 图标、ScrollView 与 TextInput
import {
  PROVIDER_PRESET_CATALOG,
  getProviderPresetById,
  getProviderVariantDrilldown,
  searchProviderPresets,
  type ProviderOAuthId,
  type ProviderPresetEntry,
  type ProviderPresetProtocol,
  type ProviderPresetVariant,
} from "../../../shared/provider-presets"; // 引入版本化供应商预设目录与纯检索下钻函数
import type { ClientTabProps } from "../../../shared/types"; // 引入 Paseo 主题类型
import { derivePccTheme } from "../../shell/theme-derive"; // 引入 T01 亮/暗派生色引擎
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "../../shell/tokens"; // 引入全站统一设计 Token
import {
  POPULAR_PRESET_IDS,
  filterProviderVariants,
  formatCredentialModeLabel,
  formatPathModeLabel,
  formatPlanLabel,
  formatProtocolLabel,
  formatRegionLabel,
  resolveRestrictedCategoryLabel,
  shouldCollapseRestrictedByDefault,
  type VariantFilterState,
} from "./providerPresetHelpers"; // 引入纯前端预设辅助函数

// 改动原因：T02 升级 ProviderPresetPicker 全量接入 tokens.ts + theme-derive.ts 与宿主 TextInput，去重描边并完整保留全部 pcc-preset-* 与 pcc-restricted-oauth-* testID 契约；影响范围：client/tabs/providers/

export interface ProviderPresetPickerProps {
  theme: ClientTabProps["theme"];
  selectedPresetId: string | null;
  selectedVariantId: string | null;
  onSelectVariant: (provider: ProviderPresetEntry, variant: ProviderPresetVariant) => void;
  onSelectRestrictedOnly: (provider: ProviderPresetEntry) => void;
  onSelectCustom: () => void;
  onStartOAuth: (oauthProvider: ProviderOAuthId) => void;
  oauthBusy?: boolean;
}

const MAX_VISIBLE_SEARCH_RESULTS = 18;

export function ProviderPresetPicker({
  theme,
  selectedPresetId,
  selectedVariantId,
  onSelectVariant,
  onSelectRestrictedOnly,
  onSelectCustom,
  onStartOAuth,
  oauthBusy = false,
}: ProviderPresetPickerProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const [searchQuery, setSearchQuery] = useState("");
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [filterState, setFilterState] = useState<VariantFilterState>({});
  const [expandedRestrictedPresetId, setExpandedRestrictedPresetId] = useState<string | null>(null);

  const selectedPreset = useMemo(
    () => (selectedPresetId ? getProviderPresetById(selectedPresetId) ?? null : null),
    [selectedPresetId],
  );

  const popularPresets = useMemo(
    () =>
      POPULAR_PRESET_IDS.map((id) => getProviderPresetById(id)).filter(
        (item): item is ProviderPresetEntry => Boolean(item),
      ),
    [],
  );

  const searchResults = useMemo(() => searchProviderPresets(searchQuery), [searchQuery]);
  const visibleResults = useMemo(
    () => searchResults.slice(0, MAX_VISIBLE_SEARCH_RESULTS),
    [searchResults],
  );
  const showResultsList = dropdownOpen || searchQuery.trim().length > 0;

  const drilldown = useMemo(
    () => (selectedPreset ? getProviderVariantDrilldown(selectedPreset) : null),
    [selectedPreset],
  );

  const filteredVariants = useMemo(() => {
    if (!selectedPreset) return [];
    const matched = filterProviderVariants(selectedPreset.variants, filterState);
    return matched.length > 0 ? matched : selectedPreset.variants;
  }, [filterState, selectedPreset]);

  const activeVariant = useMemo(() => {
    if (!selectedPreset) return null;
    return (
      selectedPreset.variants.find((v) => v.id === selectedVariantId) ??
      filteredVariants[0] ??
      null
    );
  }, [filteredVariants, selectedPreset, selectedVariantId]);

  const handleChooseProvider = (provider: ProviderPresetEntry) => {
    setFilterState({});
    setDropdownOpen(false);
    setSearchQuery("");
    if (provider.variants.length > 0) {
      onSelectVariant(provider, provider.variants[0]!);
    } else {
      onSelectRestrictedOnly(provider);
    }
  };

  const handleApplyFilter = (patch: Partial<VariantFilterState>) => {
    if (!selectedPreset) return;
    const nextFilter: VariantFilterState = {
      region:
        patch.region === filterState.region && patch.region !== undefined
          ? undefined
          : (patch.region ?? filterState.region),
      plan:
        patch.plan === filterState.plan && patch.plan !== undefined
          ? undefined
          : (patch.plan ?? filterState.plan),
      protocol:
        patch.protocol === filterState.protocol && patch.protocol !== undefined
          ? undefined
          : (patch.protocol ?? filterState.protocol),
    };
    setFilterState(nextFilter);
    const candidates = filterProviderVariants(selectedPreset.variants, nextFilter);
    const nextVariant = candidates[0] ?? selectedPreset.variants[0];
    if (nextVariant) {
      onSelectVariant(selectedPreset, nextVariant);
    }
  };

  return (
    <View
      testID="pcc-preset-picker"
      style={[
        styles.wrapper,
        { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
      ]}
    >
      {/* 1. 头部：单一供应商选择标题与自定义/全部列表开关 */}
      <View style={styles.rowBetween}>
        <View style={styles.titleRow}>
          <Icon name="Layers" size={14} color={theme.colors.accent} />
          <Text style={[styles.labelText, { color: theme.colors.foreground }]}>
            供应商预设（{PROVIDER_PRESET_CATALOG.providers.length} 组）
          </Text>
          {selectedPreset ? (
            <View
              testID="pcc-preset-selected-badge"
              style={[styles.badge, { backgroundColor: derived.tintAccent }]}
            >
              <Text style={[styles.badgeText, { color: theme.colors.accent }]}>
                {selectedPreset.name}
                {activeVariant ? ` · ${formatProtocolLabel(activeVariant.protocol)}` : ""}
              </Text>
            </View>
          ) : (
            <View
              testID="pcc-preset-custom-badge"
              style={[styles.badge, { backgroundColor: theme.colors.surface2 }]}
            >
              <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>自定义模式</Text>
            </View>
          )}
        </View>

        <View style={styles.actionRow}>
          <Pressable
            testID="pcc-preset-custom-btn"
            accessibilityRole="button"
            accessibilityState={{ selected: selectedPreset === null }}
            onPress={() => {
              setFilterState({});
              setDropdownOpen(false);
              onSelectCustom();
            }}
            style={[
              styles.chip,
              {
                borderColor: selectedPreset === null ? theme.colors.accent : derived.borderSubtle,
                backgroundColor: selectedPreset === null ? derived.tintAccent : theme.colors.surface0,
              },
            ]}
          >
            <Text
              style={[
                styles.chipText,
                { color: selectedPreset === null ? theme.colors.accent : theme.colors.foreground },
              ]}
            >
              自定义
            </Text>
          </Pressable>

          <Pressable
            testID="pcc-preset-picker-toggle"
            accessibilityRole="button"
            onPress={() => setDropdownOpen((open) => !open)}
            style={[
              styles.chip,
              { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Text style={[styles.chipText, { color: theme.colors.foreground }]}>
              {dropdownOpen ? "收起列表" : "浏览全部"}
            </Text>
            <Icon name={dropdownOpen ? "ChevronUp" : "ChevronDown"} size={12} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      </View>

      {/* 2. 单一搜索输入 */}
      <View style={styles.searchRow}>
        <TextInput
          testID="pcc-preset-search-input"
          value={searchQuery}
          onChangeText={(text) => {
            setSearchQuery(text);
            if (text.trim().length > 0) setDropdownOpen(true);
          }}
          placeholder="搜索供应商（如 OpenRouter、智谱、月之暗面、openrouter.ai、Ollama）"
          placeholderTextColor={theme.colors.foregroundMuted}
          autoCapitalize="none"
          style={[
            styles.searchInput,
            {
              borderColor: derived.borderSubtle,
              color: theme.colors.foreground,
              backgroundColor: theme.colors.surface0,
            },
          ]}
        />
        {searchQuery.length > 0 ? (
          <Pressable
            testID="pcc-preset-search-clear"
            accessibilityRole="button"
            onPress={() => {
              setSearchQuery("");
              setDropdownOpen(false);
            }}
            style={[
              styles.chip,
              { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Text style={[styles.chipText, { color: theme.colors.foregroundMuted }]}>清除</Text>
          </Pressable>
        ) : null}
      </View>

      {/* 3. 高频常用快捷芯片 */}
      {!showResultsList ? (
        <View style={styles.chipsWrap}>
          {popularPresets.map((preset) => {
            const active = selectedPreset?.id === preset.id;
            return (
              <Pressable
                key={preset.id}
                testID={`pcc-preset-quick-${preset.id}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => handleChooseProvider(preset)}
                style={[
                  styles.chip,
                  {
                    borderColor: active ? theme.colors.accent : derived.borderSubtle,
                    backgroundColor: active ? derived.tintAccent : theme.colors.surface0,
                  },
                ]}
              >
                <Text style={[styles.chipText, { color: active ? theme.colors.accent : theme.colors.foreground }]}>
                  {preset.name}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {/* 4. 搜索命中或全部供应商列表 */}
      {showResultsList ? (
        <View
          testID="pcc-preset-results-box"
          style={[
            styles.resultsBox,
            { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
          ]}
        >
          {visibleResults.length === 0 ? (
            <View style={styles.emptyBox}>
              <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
                未匹配到预设供应商，可点击上方「自定义」手动填写协议与地址。
              </Text>
            </View>
          ) : (
            <ScrollView style={styles.resultsScroll} nestedScrollEnabled>
              {visibleResults.map((entry) => {
                const active = selectedPreset?.id === entry.id;
                const aliasSummary = entry.aliases.slice(0, 3).join(" · ");
                return (
                  <Pressable
                    key={entry.id}
                    testID={`pcc-preset-item-${entry.id}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => handleChooseProvider(entry)}
                    style={[
                      styles.resultRow,
                      {
                        borderBottomColor: derived.borderSubtle,
                        backgroundColor: active ? derived.surfaceSelected : "transparent",
                      },
                    ]}
                  >
                    <View style={styles.rowBetween}>
                      <Text style={[styles.itemTitle, { color: active ? theme.colors.accent : theme.colors.foreground }]}>
                        {entry.name}
                      </Text>
                      <View style={styles.actionRow}>
                        {entry.variants.length > 0 ? (
                          <View style={[styles.badge, { backgroundColor: theme.colors.surface2 }]}>
                            <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                              {entry.variants.length} 变体
                            </Text>
                          </View>
                        ) : null}
                        {entry.restrictedEntries.length > 0 ? (
                          <View style={[styles.badge, { backgroundColor: derived.tintWarning }]}>
                            <Text style={[styles.badgeText, { color: theme.colors.statusWarning }]}>
                              {entry.restrictedEntries.length} 受限
                            </Text>
                          </View>
                        ) : null}
                      </View>
                    </View>
                    {aliasSummary.length > 0 ? (
                      <Text numberOfLines={1} style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
                        {aliasSummary}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
              {searchResults.length > visibleResults.length ? (
                <Text style={[styles.moreHint, { color: theme.colors.foregroundMuted }]}>
                  仅显示前 {visibleResults.length} / {searchResults.length} 项，请继续输入关键词精确筛选
                </Text>
              ) : null}
            </ScrollView>
          )}
        </View>
      ) : null}

      {/* 5. 地区 / 套餐 / 协议与变体下钻 */}
      {selectedPreset && selectedPreset.variants.length > 0 && drilldown ? (
        <View
          testID="pcc-preset-drilldown"
          style={[
            styles.drilldownBox,
            { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
          ]}
        >
          {drilldown.regions.length > 0 ? (
            <View style={styles.filterGroup}>
              <Text style={[styles.filterLabel, { color: theme.colors.foregroundMuted }]}>地区</Text>
              <View style={styles.chipsWrap}>
                {drilldown.regions.map((region) => {
                  const active = filterState.region === region;
                  return (
                    <Pressable
                      key={region}
                      testID={`pcc-preset-region-${region}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => handleApplyFilter({ region })}
                      style={[
                        styles.chip,
                        {
                          borderColor: active ? theme.colors.accent : derived.borderSubtle,
                          backgroundColor: active ? derived.tintAccent : theme.colors.surface1,
                        },
                      ]}
                    >
                      <Text style={[styles.chipText, { color: active ? theme.colors.accent : theme.colors.foreground }]}>
                        {formatRegionLabel(region)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {drilldown.plans.length > 0 ? (
            <View style={styles.filterGroup}>
              <Text style={[styles.filterLabel, { color: theme.colors.foregroundMuted }]}>套餐</Text>
              <View style={styles.chipsWrap}>
                {drilldown.plans.map((plan) => {
                  const active = filterState.plan === plan;
                  return (
                    <Pressable
                      key={plan}
                      testID={`pcc-preset-plan-${plan}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => handleApplyFilter({ plan })}
                      style={[
                        styles.chip,
                        {
                          borderColor: active ? theme.colors.accent : derived.borderSubtle,
                          backgroundColor: active ? derived.tintAccent : theme.colors.surface1,
                        },
                      ]}
                    >
                      <Text style={[styles.chipText, { color: active ? theme.colors.accent : theme.colors.foreground }]}>
                        {formatPlanLabel(plan)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {drilldown.protocols.length > 1 ? (
            <View style={styles.filterGroup}>
              <Text style={[styles.filterLabel, { color: theme.colors.foregroundMuted }]}>预设协议</Text>
              <View style={styles.chipsWrap}>
                {drilldown.protocols.map((proto: ProviderPresetProtocol) => {
                  const active = filterState.protocol === proto;
                  return (
                    <Pressable
                      key={proto}
                      testID={`pcc-preset-proto-filter-${proto}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => handleApplyFilter({ protocol: proto })}
                      style={[
                        styles.chip,
                        {
                          borderColor: active ? theme.colors.accent : derived.borderSubtle,
                          backgroundColor: active ? derived.tintAccent : theme.colors.surface1,
                        },
                      ]}
                    >
                      <Text style={[styles.chipText, { color: active ? theme.colors.accent : theme.colors.foreground }]}>
                        {formatProtocolLabel(proto)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {filteredVariants.length > 1 ? (
            <View style={styles.filterGroup}>
              <Text style={[styles.filterLabel, { color: theme.colors.foregroundMuted }]}>端点变体</Text>
              <View style={styles.chipsWrap}>
                {filteredVariants.map((variant) => {
                  const active = activeVariant?.id === variant.id;
                  return (
                    <Pressable
                      key={variant.id}
                      testID={`pcc-preset-variant-${variant.id}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => onSelectVariant(selectedPreset, variant)}
                      style={[
                        styles.chip,
                        {
                          borderColor: active ? theme.colors.accent : derived.borderSubtle,
                          backgroundColor: active ? derived.tintAccent : theme.colors.surface1,
                        },
                      ]}
                    >
                      <Text style={[styles.chipText, { color: active ? theme.colors.accent : theme.colors.foreground }]}>
                        {variant.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {activeVariant ? (
            <View style={styles.chipsWrap}>
              <View style={[styles.badge, { backgroundColor: theme.colors.surface2 }]}>
                <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                  路径：{formatPathModeLabel(activeVariant.pathMode)}
                </Text>
              </View>
              <View style={[styles.badge, { backgroundColor: theme.colors.surface2 }]}>
                <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                  鉴权：{formatCredentialModeLabel(activeVariant.credentialMode)}
                </Text>
              </View>
              {activeVariant.defaultModel ? (
                <View style={[styles.badge, { backgroundColor: theme.colors.surface2 }]}>
                  <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                    默认模型：{activeVariant.defaultModel}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      {/* 6. 受限条目提示与 OAuth 入口引导 */}
      {selectedPreset && selectedPreset.restrictedEntries.length > 0
        ? (() => {
            const collapseByDefault = shouldCollapseRestrictedByDefault(selectedPreset);
            const restrictedExpanded = !collapseByDefault || expandedRestrictedPresetId === selectedPreset.id;
            return (
              <View
                testID="pcc-preset-restricted-box"
                style={[styles.restrictedBox, { backgroundColor: derived.tintWarning }]}
              >
                <View style={styles.rowBetween}>
                  <Text style={[styles.filterLabel, { color: theme.colors.statusWarning }]}>
                    受限 / 需独立能力条目（{selectedPreset.restrictedEntries.length}）
                  </Text>
                  {collapseByDefault ? (
                    <Pressable
                      testID="pcc-preset-restricted-toggle"
                      accessibilityRole="button"
                      accessibilityState={{ expanded: restrictedExpanded }}
                      onPress={() =>
                        setExpandedRestrictedPresetId((prev) =>
                          prev === selectedPreset.id ? null : selectedPreset.id,
                        )
                      }
                      style={[
                        styles.chip,
                        { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface1 },
                      ]}
                    >
                      <Text style={[styles.chipText, { color: theme.colors.foregroundMuted }]}>
                        {restrictedExpanded ? "收起" : "查看受限条目"}
                      </Text>
                      <Icon
                        name={restrictedExpanded ? "ChevronUp" : "ChevronDown"}
                        size={12}
                        color={theme.colors.foregroundMuted}
                      />
                    </Pressable>
                  ) : null}
                </View>
                {restrictedExpanded ? (
                  <View testID="pcc-preset-restricted-list" style={styles.restrictedList}>
                    {selectedPreset.restrictedEntries.map((item) => (
                      <View key={item.id} style={styles.restrictedItem}>
                        <View style={styles.rowBetween}>
                          <View style={styles.titleRow}>
                            <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>{item.label}</Text>
                            <View style={[styles.badge, { backgroundColor: theme.colors.surface1 }]}>
                              <Text style={[styles.badgeText, { color: theme.colors.statusWarning }]}>
                                {resolveRestrictedCategoryLabel(item.category)}
                              </Text>
                            </View>
                          </View>
                          {item.category === "oauth" && item.oauthProvider ? (
                            <Pressable
                              testID={`pcc-restricted-oauth-${item.oauthProvider}-${item.id}`}
                              accessibilityRole="button"
                              accessibilityState={{ disabled: oauthBusy }}
                              disabled={oauthBusy}
                              onPress={() => onStartOAuth(item.oauthProvider!)}
                              style={[
                                styles.chip,
                                {
                                  borderColor: theme.colors.accent,
                                  backgroundColor: derived.tintAccent,
                                  opacity: oauthBusy ? 0.5 : 1,
                                },
                              ]}
                            >
                              <Text style={[styles.chipText, { color: theme.colors.accent }]}>
                                使用 {item.oauthProvider} OAuth 登录
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                        <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>{item.reason}</Text>
                        {item.endpointTemplate ? (
                          <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
                            模板参考：{item.endpointTemplate}
                          </Text>
                        ) : null}
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>
            );
          })()
        : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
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
  labelText: { fontSize: PCC_FONT_SIZE.cardTitle, fontWeight: PCC_FONT_WEIGHT.semibold },
  itemTitle: { fontSize: PCC_FONT_SIZE.body, fontWeight: PCC_FONT_WEIGHT.semibold },
  mutedText: { fontSize: PCC_FONT_SIZE.caption, lineHeight: 16 },
  searchRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  searchInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: PCC_FONT_SIZE.body,
  },
  chipsWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: PCC_RADIUS.control - 1,
    borderWidth: 1,
  },
  chipText: { fontSize: PCC_FONT_SIZE.caption, fontWeight: PCC_FONT_WEIGHT.semibold },
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: PCC_RADIUS.badge,
  },
  badgeText: { fontSize: PCC_FONT_SIZE.micro, fontWeight: PCC_FONT_WEIGHT.semibold },
  resultsBox: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    overflow: "hidden",
  },
  resultsScroll: { maxHeight: 210 },
  resultRow: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: 1,
    gap: 2,
  },
  emptyBox: { padding: 10 },
  moreHint: { fontSize: PCC_FONT_SIZE.caption, paddingHorizontal: 10, paddingVertical: 6 },
  drilldownBox: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: 9,
    gap: PCC_SPACING.sm,
  },
  filterGroup: { gap: PCC_SPACING.xs },
  filterLabel: { fontSize: PCC_FONT_SIZE.caption, fontWeight: PCC_FONT_WEIGHT.semibold },
  restrictedBox: {
    borderRadius: PCC_RADIUS.control,
    padding: 9,
    gap: 6,
  },
  restrictedList: { gap: PCC_SPACING.sm, paddingTop: 2 },
  restrictedItem: { gap: 3 },
});
