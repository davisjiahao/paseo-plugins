import type { PluginTheme } from "@getpaseo/plugin";
import { FlatList, Icon, Modal, SettingsRow, TextInput } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
// 导入移动端触控与紧凑布局参数计算函数，确保 compact 下选择器热区 >=44px；影响范围：OptionPicker 样式与 Pressable 热区
import { getOptionPickerMetrics } from "./layout-metrics";

export interface PickerOption {
  label: string;
  value: string;
  detail?: string;
}

export interface OptionPickerProps {
  label: string;
  hint?: string;
  title: string;
  value: string;
  options: readonly PickerOption[];
  disabled?: boolean;
  searchPlaceholder?: string;
  onSelect(value: string): void;
  theme: PluginTheme;
  compact: boolean;
  /** 移动端（compact=true）是否改为标题在上、全宽触发按钮在下的上下堆叠排版，默认 true；影响范围：OptionPicker。 */
  stackedOnCompact?: boolean;
}

function withAlpha(color: string, alpha: string): string {
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alpha}` : color;
}

/**
 * 基于 Paseo 原生 Modal 与 FlatList 的可搜索下拉选择器。
 * 严格使用 React Native 原语，兼容桌面端、Web 与移动端，不使用任何 DOM/HTML 元素。
 */
export function OptionPicker(props: OptionPickerProps) {
  const { theme, compact, options, value, onSelect } = props;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const current = options.find((option) => option.value === value) ?? null;
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return options;
    return options.filter((option) =>
      `${option.label} ${option.detail ?? ""} ${option.value}`.toLowerCase().includes(needle),
    );
  }, [options, query]);

  // 根据 compact 状态计算移动端最小触控高度与内边距；影响范围：OptionPicker trigger 与列表项
  const metrics = useMemo(() => getOptionPickerMetrics(compact), [compact]);
  // 移动端默认启用上下堆叠全宽排布（stackedOnCompact 默认 true），彻底避免 <=185px 左右挤压截断；桌面端保持 SettingsRow 左右排布
  const isStacked = compact && props.stackedOnCompact !== false;

  const styles = useMemo(() => {
    const { colors } = theme;
    const separator = withAlpha(colors.foregroundMuted, "33");
    return {
      stackedContainer: {
        width: "100%" as const,
        paddingHorizontal: 14,
        paddingVertical: 12,
        gap: 6,
      },
      stackedHeader: {
        gap: 2,
      },
      stackedLabel: {
        color: colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      stackedHint: {
        color: colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 17,
      },
      trigger: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        // 堆叠态全宽两端对齐；行内态保持居中并受 triggerMaxWidth 约束（桌面端 380px）；影响范围：OptionPicker 触发按钮
        justifyContent: isStacked ? ("space-between" as const) : ("center" as const),
        gap: isStacked ? 8 : 6,
        ...(isStacked ? { width: "100%" as const } : { maxWidth: metrics.triggerMaxWidth }),
        // compact 下保障 >=44px 触控高度；业务背景：移动端触控友好性；影响范围：OptionPicker trigger
        ...(metrics.triggerMinHeight === undefined ? {} : { minHeight: metrics.triggerMinHeight }),
        paddingHorizontal: isStacked ? 12 : 10,
        paddingVertical: metrics.triggerPaddingVertical,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: separator,
        backgroundColor: colors.surface1,
      },
      triggerText: {
        color: colors.foreground,
        fontSize: 13,
        flexShrink: 1,
        ...(isStacked ? { flex: 1 } : {}),
      },
      triggerDisabled: { opacity: 0.5 },
      body: { flex: 1 },
      content: { flex: 1, padding: metrics.contentPadding, gap: 10 },
      search: {
        color: colors.foreground,
        fontSize: 14,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: separator,
        backgroundColor: colors.surface1,
      },
      count: { color: colors.foregroundMuted, fontSize: 12 },
      list: { flex: 1 },
      row: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
        // compact 下为无 detail 的单行选项补齐 >=44px 触控高度；影响范围：Modal 内 FlatList 选项行
        ...(metrics.rowMinHeight === undefined ? {} : { minHeight: metrics.rowMinHeight }),
        paddingVertical: 10,
        paddingHorizontal: 8,
        borderBottomWidth: 1,
        borderBottomColor: separator,
      },
      rowSelected: { backgroundColor: withAlpha(colors.accent, "1a"), borderRadius: 8 },
      rowText: { flex: 1, gap: 2 },
      rowLabel: { color: colors.foreground, fontSize: 14 },
      rowDetail: { color: colors.foregroundMuted, fontSize: 12 },
      empty: { color: colors.foregroundMuted, fontSize: 13, padding: 16, textAlign: "center" as const },
    };
  }, [theme, metrics, isStacked]);

  const muted = theme.colors.foregroundMuted;
  // compact 下为 trigger 额外附加 hitSlop，扩大边缘点击容错；影响范围：OptionPicker trigger Pressable
  const triggerHitSlop = metrics.triggerHitSlop > 0 ? metrics.triggerHitSlop : undefined;

  const triggerButton = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${props.label}: ${current?.label ?? (value === "" ? "inherit" : value)}`}
      disabled={props.disabled === true}
      hitSlop={triggerHitSlop}
      onPress={() => {
        setQuery("");
        setOpen(true);
      }}
      style={[styles.trigger, props.disabled === true ? styles.triggerDisabled : null]}
    >
      <Text style={styles.triggerText} numberOfLines={1}>
        {current?.label ?? (value === "" ? "inherit / 沿用原会话" : value)}
      </Text>
      <Icon name="ChevronDown" size={14} color={muted} />
    </Pressable>
  );

  return (
    <>
      {isStacked ? (
        <View style={styles.stackedContainer}>
          <View style={styles.stackedHeader}>
            <Text style={styles.stackedLabel}>{props.label}</Text>
            {props.hint === undefined ? null : <Text style={styles.stackedHint}>{props.hint}</Text>}
          </View>
          {triggerButton}
        </View>
      ) : (
        <SettingsRow label={props.label} {...(props.hint === undefined ? {} : { hint: props.hint })}>
          {triggerButton}
        </SettingsRow>
      )}
      <Modal title={props.title} open={open} onOpenChange={setOpen}>
        <Modal.Content scrollable={false} style={styles.body} contentContainerStyle={styles.content}>
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={props.searchPlaceholder ?? "搜索模型或模式..."}
            placeholderTextColor={muted}
            autoCorrect={false}
            autoCapitalize="none"
            autoFocus={!compact}
            style={styles.search}
          />
          <Text style={styles.count}>
            {filtered.length === options.length
              ? `共 ${options.length} 项`
              : `匹配 ${filtered.length} / ${options.length} 项`}
          </Text>
          <FlatList
            data={filtered}
            keyExtractor={(option) => option.value}
            style={styles.list}
            keyboardShouldPersistTaps="handled"
            ListEmptyComponent={<Text style={styles.empty}>无匹配项</Text>}
            renderItem={({ item }) => (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={item.detail === undefined ? item.label : `${item.label}, ${item.detail}`}
                onPress={() => {
                  onSelect(item.value);
                  setOpen(false);
                }}
                style={[styles.row, item.value === value ? styles.rowSelected : null]}
              >
                <View style={styles.rowText}>
                  <Text style={styles.rowLabel}>{item.label}</Text>
                  {item.detail === undefined ? null : <Text style={styles.rowDetail}>{item.detail}</Text>}
                </View>
                {item.value === value ? <Icon name="Check" size={16} color={theme.colors.accent} /> : null}
              </Pressable>
            )}
          />
        </Modal.Content>
      </Modal>
    </>
  );
}
