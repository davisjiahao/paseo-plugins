import { useMemo, useState } from "react"; // 引入 React 状态与记忆化钩子
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native"; // 引入纯 React Native 原生组件
import { Icon } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 Lucide 图标组件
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

// 改动原因：新增纯 RN 同页供应商单一选择与下钻组件 ProviderPresetPicker；业务背景：对照 compare-wide@2x.png 简洁风格提供中英文/别名/域名搜索、地区/套餐/协议按需展开、自定义回退与受限/OAuth 入口引导且保持零自动上游请求（PQS-01 / AC-PQS-01）；影响范围：client/tabs/providers/

export interface ProviderPresetPickerProps { // 预设选择器组件属性定义
  theme: ClientTabProps["theme"];
  selectedPresetId: string | null;
  selectedVariantId: string | null;
  onSelectVariant: (provider: ProviderPresetEntry, variant: ProviderPresetVariant) => void;
  onSelectRestrictedOnly: (provider: ProviderPresetEntry) => void;
  onSelectCustom: () => void;
  onStartOAuth: (oauthProvider: ProviderOAuthId) => void;
  oauthBusy?: boolean; // OAuth 启动或提交期间同步禁用预设入口，防止绕过面板忙态
}

const MAX_VISIBLE_SEARCH_RESULTS = 18; // 限制单次展开渲染上限以保证宽窄视口滚动流畅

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
  const [searchQuery, setSearchQuery] = useState(""); // 本地搜索词（纯前端零网络过滤）
  const [dropdownOpen, setDropdownOpen] = useState(false); // 全部结果列表展开开关
  const [filterState, setFilterState] = useState<VariantFilterState>({}); // 当前选中供应商的下钻过滤维度
  const [expandedRestrictedPresetId, setExpandedRestrictedPresetId] = useState<string | null>(null); // 有可用变体时按预设 ID 记忆受限区点开态（切预设自动折叠）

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

  const handleChooseProvider = (provider: ProviderPresetEntry) => { // 选中单一供应商预设（绝不触发上游网络请求）
    setFilterState({}); // 切换供应商时重置地区/套餐/协议下钻筛选
    setDropdownOpen(false);
    setSearchQuery("");
    if (provider.variants.length > 0) {
      onSelectVariant(provider, provider.variants[0]!);
    } else {
      onSelectRestrictedOnly(provider);
    }
  };

  const handleApplyFilter = (patch: Partial<VariantFilterState>) => { // 切换地区/套餐/协议维度后自动对齐首个匹配变体
    if (!selectedPreset) return;
    const nextFilter: VariantFilterState = {
      region: patch.region === filterState.region && patch.region !== undefined ? undefined : (patch.region ?? filterState.region),
      plan: patch.plan === filterState.plan && patch.plan !== undefined ? undefined : (patch.plan ?? filterState.plan),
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
      style={[styles.wrapper, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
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
              style={[styles.badge, { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 }]}
            >
              <Text style={[styles.badgeText, { color: theme.colors.accent }]}>
                {selectedPreset.name}
                {activeVariant ? ` · ${formatProtocolLabel(activeVariant.protocol)}` : ""}
              </Text>
            </View>
          ) : (
            <View
              testID="pcc-preset-custom-badge"
              style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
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
                borderColor: selectedPreset === null ? theme.colors.accent : theme.colors.border,
                backgroundColor: selectedPreset === null ? theme.colors.surface2 : theme.colors.surface1,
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
            style={[styles.chip, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
          >
            <Text style={[styles.chipText, { color: theme.colors.foreground }]}>
              {dropdownOpen ? "收起列表" : "浏览全部"}
            </Text>
            <Icon name={dropdownOpen ? "ChevronUp" : "ChevronDown"} size={12} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      </View>

      {/* 2. 单一搜索输入（支持中英文、别名与域名片段，零网络） */}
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
              borderColor: theme.colors.border,
              color: theme.colors.foreground,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        />
        {searchQuery.length > 0 && (
          <Pressable
            testID="pcc-preset-search-clear"
            accessibilityRole="button"
            onPress={() => {
              setSearchQuery("");
              setDropdownOpen(false);
            }}
            style={[styles.chip, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
          >
            <Text style={[styles.chipText, { color: theme.colors.foregroundMuted }]}>清除</Text>
          </Pressable>
        )}
      </View>

      {/* 3. 高频常用快捷芯片（未展开搜索时提供一键选型） */}
      {!showResultsList && (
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
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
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
      )}

      {/* 4. 搜索命中或全部供应商列表（受限高度滚动，避免撑爆窄屏） */}
      {showResultsList && (
        <View
          testID="pcc-preset-results-box"
          style={[styles.resultsBox, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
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
                        borderBottomColor: theme.colors.border,
                        backgroundColor: active ? theme.colors.surface2 : "transparent",
                      },
                    ]}
                  >
                    <View style={styles.rowBetween}>
                      <Text style={[styles.itemTitle, { color: active ? theme.colors.accent : theme.colors.foreground }]}>
                        {entry.name}
                      </Text>
                      <View style={styles.actionRow}>
                        {entry.variants.length > 0 && (
                          <View style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}>
                            <Text style={[styles.badgeText, { color: theme.colors.foreground }]}>
                              {entry.variants.length} 变体
                            </Text>
                          </View>
                        )}
                        {entry.restrictedEntries.length > 0 && (
                          <View style={[styles.badge, { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 }]}>
                            <Text style={[styles.badgeText, { color: theme.colors.statusWarning }]}>
                              {entry.restrictedEntries.length} 受限
                            </Text>
                          </View>
                        )}
                      </View>
                    </View>
                    {aliasSummary.length > 0 && (
                      <Text numberOfLines={1} style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
                        {aliasSummary}
                      </Text>
                    )}
                  </Pressable>
                );
              })}
              {searchResults.length > visibleResults.length && (
                <Text style={[styles.moreHint, { color: theme.colors.foregroundMuted }]}>
                  仅显示前 {visibleResults.length} / {searchResults.length} 项，请继续输入关键词精确筛选
                </Text>
              )}
            </ScrollView>
          )}
        </View>
      )}

      {/* 5. 按需展开选中供应商的地区 / 套餐 / 协议与变体下钻 */}
      {selectedPreset && selectedPreset.variants.length > 0 && drilldown && (
        <View
          testID="pcc-preset-drilldown"
          style={[styles.drilldownBox, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}
        >
          {drilldown.regions.length > 0 && (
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
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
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
          )}

          {drilldown.plans.length > 0 && (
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
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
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
          )}

          {drilldown.protocols.length > 1 && (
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
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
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
          )}

          {filteredVariants.length > 1 && (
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
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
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
          )}

          {activeVariant && (
            <View style={styles.chipsWrap}>
              <View style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}>
                <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                  路径：{formatPathModeLabel(activeVariant.pathMode)}
                </Text>
              </View>
              <View style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}>
                <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                  鉴权：{formatCredentialModeLabel(activeVariant.credentialMode)}
                </Text>
              </View>
              {activeVariant.defaultModel && (
                <View style={[styles.badge, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}>
                  <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                    默认模型：{activeVariant.defaultModel}
                  </Text>
                </View>
              )}
            </View>
          )}
        </View>
      )}

      {/* 6. 受限条目提示与既有 OAuth 入口引导（有可用变体时默认折叠以免挤占填写区，仅受限条目时直接展开） */}
      {selectedPreset && selectedPreset.restrictedEntries.length > 0 && (() => {
        const collapseByDefault = shouldCollapseRestrictedByDefault(selectedPreset);
        const restrictedExpanded = !collapseByDefault || expandedRestrictedPresetId === selectedPreset.id;
        return (
          <View
            testID="pcc-preset-restricted-box"
            style={[styles.restrictedBox, { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface1 }]}
          >
            <View style={styles.rowBetween}>
              <Text style={[styles.filterLabel, { color: theme.colors.statusWarning }]}>
                受限 / 需独立能力条目（{selectedPreset.restrictedEntries.length}）
              </Text>
              {collapseByDefault && (
                <Pressable
                  testID="pcc-preset-restricted-toggle"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: restrictedExpanded }}
                  onPress={() =>
                    setExpandedRestrictedPresetId((prev) => (prev === selectedPreset.id ? null : selectedPreset.id))
                  }
                  style={[styles.chip, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }]}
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
              )}
            </View>
            {restrictedExpanded && (
              <View testID="pcc-preset-restricted-list" style={styles.restrictedList}>
                {selectedPreset.restrictedEntries.map((item) => (
                  <View key={item.id} style={styles.restrictedItem}>
                    <View style={styles.rowBetween}>
                      <View style={styles.titleRow}>
                        <Text style={[styles.itemTitle, { color: theme.colors.foreground }]}>{item.label}</Text>
                        <View style={[styles.badge, { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 }]}>
                          <Text style={[styles.badgeText, { color: theme.colors.statusWarning }]}>
                            {resolveRestrictedCategoryLabel(item.category)}
                          </Text>
                        </View>
                      </View>
                      {item.category === "oauth" && item.oauthProvider && (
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
                              backgroundColor: theme.colors.surface2,
                              opacity: oauthBusy ? 0.5 : 1,
                            },
                          ]}
                        >
                          <Text style={[styles.chipText, { color: theme.colors.accent }]}>
                            使用 {item.oauthProvider} OAuth 登录
                          </Text>
                        </Pressable>
                      )}
                    </View>
                    <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>{item.reason}</Text>
                    {item.endpointTemplate && (
                      <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
                        模板参考：{item.endpointTemplate}
                      </Text>
                    )}
                  </View>
                ))}
              </View>
            )}
          </View>
        );
      })()}
    </View>
  );
}

const styles = StyleSheet.create({ // 纯 RN 样式表（严禁 DOM 依赖）
  wrapper: { borderRadius: 10, borderWidth: 1, padding: 10, gap: 8 },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 },
  titleRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, flexShrink: 1 },
  actionRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
  labelText: { fontSize: 13, fontWeight: "600" },
  itemTitle: { fontSize: 12, fontWeight: "600" },
  mutedText: { fontSize: 11, lineHeight: 16 },
  searchRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  searchInput: { flex: 1, borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6, fontSize: 12 },
  chipsWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chip: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 9, paddingVertical: 5, borderRadius: 7, borderWidth: 1 },
  chipText: { fontSize: 11, fontWeight: "600" },
  badge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, borderWidth: 1 },
  badgeText: { fontSize: 10, fontWeight: "600" },
  resultsBox: { borderRadius: 8, borderWidth: 1, overflow: "hidden" },
  resultsScroll: { maxHeight: 210 },
  resultRow: { paddingHorizontal: 10, paddingVertical: 8, borderBottomWidth: 1, gap: 2 },
  emptyBox: { padding: 10 },
  moreHint: { fontSize: 11, paddingHorizontal: 10, paddingVertical: 6 },
  drilldownBox: { borderRadius: 8, borderWidth: 1, padding: 9, gap: 8 },
  filterGroup: { gap: 4 },
  filterLabel: { fontSize: 11, fontWeight: "600" },
  restrictedBox: { borderRadius: 8, borderWidth: 1, padding: 9, gap: 6 },
  restrictedList: { gap: 8, paddingTop: 2 },
  restrictedItem: { gap: 3 },
});
