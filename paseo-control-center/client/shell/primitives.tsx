import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"; // 引入 React 状态与副作用钩子
import { Platform, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native"; // 引入跨端 RN 基础组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 宿主主题色板类型
import { Icon, copyText, useToast } from "@getpaseo/plugin/client/ui"; // 引入宿主 Lucide 图标、剪贴板与吐司能力
import { derivePccTheme, getToneTint } from "./theme-derive"; // 引入亮/暗派生色引擎
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  resolveThemeToneColor,
  type SemanticTone,
} from "./tokens"; // 引入全局设计 Token 与语义色调映射

// 改动原因：T01 新建全局可复用无重描边 UI 原语，供壳层与 T02/T03/T04 全部 Tab 与弹窗共享；影响范围：client/shell/、client/tabs/

function buildWebTitleProp(title?: string): Record<string, unknown> | undefined { // 仅在 Web 端透传原生 title 悬停提示，避免原生 RN 警告
  return Platform.OS === "web" && title ? { title } : undefined;
}

export interface StatusPillProps { // 柔和 tint 状态胶囊入参
  readonly theme: PluginTheme;
  readonly label: string;
  readonly tone: SemanticTone;
  readonly showDot?: boolean;
  readonly size?: "sm" | "md";
  readonly trailing?: ReactNode;
  readonly testID?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * 柔和半透明状态胶囊：无重描边、可选 6px 状态圆点与精简中文文案。
 */
export function StatusPill({
  theme,
  label,
  tone,
  showDot = true,
  size = "sm",
  trailing,
  testID,
  style,
}: StatusPillProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const palette = getToneTint(derived, tone);

  return (
    <View
      testID={testID}
      style={[
        primitiveStyles.statusPill,
        size === "md" ? primitiveStyles.statusPillMd : primitiveStyles.statusPillSm,
        { backgroundColor: palette.bg },
        style,
      ]}
    >
      {showDot && <View style={[primitiveStyles.statusDot, { backgroundColor: palette.dot }]} />}
      <Text
        numberOfLines={1}
        style={[
          primitiveStyles.statusPillText,
          size === "md" && primitiveStyles.statusPillTextMd,
          { color: palette.fg },
        ]}
      >
        {label}
      </Text>
      {trailing}
    </View>
  );
}

export interface ToggleSwitchProps { // 紧凑开关组件入参
  readonly theme: PluginTheme;
  readonly checked: boolean;
  readonly onChange: (next: boolean) => void;
  readonly disabled?: boolean;
  readonly testID?: string;
  readonly accessibilityLabel: string;
}

/**
 * 紧凑开关组件：对齐无障碍 switch 语义，替代等宽线框启用/停用按钮。
 */
export function ToggleSwitch({
  theme,
  checked,
  onChange,
  disabled = false,
  testID,
  accessibilityLabel,
}: ToggleSwitchProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const [hovered, setHovered] = useState(false);

  return (
    <Pressable
      testID={testID}
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={() => {
        if (disabled) return;
        onChange(!checked);
      }}
      {...buildWebTitleProp(accessibilityLabel)}
      style={({ pressed }) => [
        primitiveStyles.toggleTrack,
        {
          backgroundColor: checked ? theme.colors.accent : derived.borderStrong,
          justifyContent: checked ? "flex-end" : "flex-start",
          opacity: disabled ? 0.45 : pressed ? 0.82 : hovered ? 0.92 : 1,
        },
      ]}
    >
      <View
        style={[
          primitiveStyles.toggleThumb,
          {
            backgroundColor: checked ? theme.colors.accentForeground : theme.colors.surface1,
          },
        ]}
      />
    </Pressable>
  );
}

export type IconActionTone = "default" | "danger" | "accent";

export interface IconActionButtonProps { // Quiet Ghost 图标按钮入参
  readonly theme: PluginTheme;
  readonly icon: string;
  readonly label?: string;
  readonly tone?: IconActionTone;
  readonly size?: number;
  readonly title?: string;
  readonly accessibilityLabel: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
  readonly testID?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * Quiet Ghost 图标按钮：默认静谧无框，danger 态仅在 hover / press 时呈现警示色。
 */
export function IconActionButton({
  theme,
  icon,
  label,
  tone = "default",
  size = 14,
  title,
  accessibilityLabel,
  disabled = false,
  onPress,
  testID,
  style,
}: IconActionButtonProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const [hovered, setHovered] = useState(false);

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={() => {
        if (disabled) return;
        onPress();
      }}
      {...buildWebTitleProp(title ?? accessibilityLabel)}
      style={({ pressed }) => {
        const active = !disabled && (hovered || pressed);
        const bg = !active
          ? "transparent"
          : tone === "danger"
            ? derived.tintDanger
            : tone === "accent"
              ? derived.tintAccent
              : derived.surfaceHover;
        return [
          primitiveStyles.iconActionBtn,
          label ? primitiveStyles.iconActionBtnWithLabel : primitiveStyles.iconActionBtnIconOnly,
          {
            backgroundColor: bg,
            opacity: disabled ? 0.42 : pressed ? 0.78 : 1,
          },
          style,
        ];
      }}
    >
      {({ pressed }) => {
        const active = !disabled && (hovered || pressed);
        const fg =
          tone === "danger"
            ? active
              ? theme.colors.statusDanger
              : theme.colors.foregroundMuted
            : tone === "accent"
              ? theme.colors.accent
              : active
                ? theme.colors.foreground
                : label
                  ? theme.colors.foreground
                  : theme.colors.foregroundMuted;
        return (
          <>
            <Icon name={icon} size={size} color={fg} />
            {label ? (
              <Text numberOfLines={1} style={[primitiveStyles.iconActionLabel, { color: fg }]}>
                {label}
              </Text>
            ) : null}
          </>
        );
      }}
    </Pressable>
  );
}

export interface SegmentedControlItem<T extends string> { // 分段控制器单个选项定义
  readonly value: T;
  readonly label: string;
  readonly count?: number;
  readonly icon?: string;
  readonly testID?: string;
  readonly disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> { // 无框凹槽分段控制器入参
  readonly theme: PluginTheme;
  readonly items: readonly SegmentedControlItem<T>[];
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly compact?: boolean;
  readonly testID?: string;
  readonly style?: StyleProp<ViewStyle>;
}

interface SegmentedItemButtonProps<T extends string> {
  readonly theme: PluginTheme;
  readonly item: SegmentedControlItem<T>;
  readonly selected: boolean;
  readonly compact: boolean;
  readonly borderSubtle: string;
  readonly surfaceHover: string;
  readonly onSelect: (value: T) => void;
}

function SegmentedItemButton<T extends string>({
  theme,
  item,
  selected,
  compact,
  borderSubtle,
  surfaceHover,
  onSelect,
}: SegmentedItemButtonProps<T>) {
  const [hovered, setHovered] = useState(false);

  return (
    <Pressable
      testID={item.testID}
      accessibilityRole="tab"
      accessibilityState={{ selected, disabled: Boolean(item.disabled) }}
      disabled={item.disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={() => {
        if (item.disabled) return;
        onSelect(item.value);
      }}
      style={({ pressed }) => [
        primitiveStyles.segmentItem,
        compact && primitiveStyles.segmentItemCompact,
        selected
          ? {
              backgroundColor: theme.colors.surface1,
              borderColor: borderSubtle,
              borderWidth: 1,
            }
          : {
              backgroundColor: hovered || pressed ? surfaceHover : "transparent",
              borderColor: "transparent",
              borderWidth: 1,
            },
        item.disabled && { opacity: 0.45 },
      ]}
    >
      {item.icon ? (
        <Icon
          name={item.icon}
          size={13}
          color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
        />
      ) : null}
      <Text
        numberOfLines={1}
        style={[
          primitiveStyles.segmentLabel,
          {
            color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
            fontWeight: selected ? PCC_FONT_WEIGHT.semibold : PCC_FONT_WEIGHT.medium,
          },
        ]}
      >
        {item.label}
      </Text>
      {typeof item.count === "number" ? (
        <Text
          style={[
            primitiveStyles.segmentCount,
            { color: selected ? theme.colors.accent : theme.colors.foregroundMuted },
          ]}
        >
          {item.count}
        </Text>
      ) : null}
    </Pressable>
  );
}

/**
 * 无框凹槽分段控制器：surface2 柔和轨道 + 亮起激活胶囊 + 可选计数徽标。
 */
export function SegmentedControl<T extends string>({
  theme,
  items,
  value,
  onChange,
  compact = false,
  testID,
  style,
}: SegmentedControlProps<T>) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);

  return (
    <View
      testID={testID}
      accessibilityRole="tablist"
      style={[
        primitiveStyles.segmentedTrack,
        { backgroundColor: theme.colors.surface2 },
        style,
      ]}
    >
      {items.map((item) => (
        <SegmentedItemButton
          key={item.value}
          theme={theme}
          item={item}
          selected={item.value === value}
          compact={compact}
          borderSubtle={derived.borderSubtle}
          surfaceHover={derived.surfaceHover}
          onSelect={onChange}
        />
      ))}
    </View>
  );
}

export interface ProgressBarProps { // 6px 水平进度条入参
  readonly theme: PluginTheme;
  readonly ratio: number;
  readonly tone?: SemanticTone;
  readonly height?: number;
  readonly testID?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * 6px 圆角水平进度条，自动将 ratio 钳位在 [0, 1]。
 */
export function ProgressBar({
  theme,
  ratio,
  tone = "accent",
  height = 6,
  testID,
  style,
}: ProgressBarProps) {
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  const percent = Math.round(clamped * 100);
  const fillColor = resolveThemeToneColor(theme, tone);

  return (
    <View
      testID={testID}
      accessibilityRole="progressbar"
      accessibilityValue={{ min: 0, max: 100, now: percent }}
      style={[
        primitiveStyles.progressTrack,
        { height, backgroundColor: theme.colors.surface2 },
        style,
      ]}
    >
      <View
        style={[
          primitiveStyles.progressFill,
          {
            width: `${percent}%`,
            backgroundColor: fillColor,
          },
        ]}
      />
    </View>
  );
}

export interface EmptyStateProps { // 柔和空态占位入参
  readonly theme: PluginTheme;
  readonly icon?: string;
  readonly title: string;
  readonly description?: string;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
  readonly actionTestID?: string;
  readonly testID?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * 统一空态区块：柔和圆形图标 + 标题 + 补充说明 + 可选主引导按钮。
 */
export function EmptyState({
  theme,
  icon = "Inbox",
  title,
  description,
  actionLabel,
  onAction,
  actionTestID,
  testID,
  style,
}: EmptyStateProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);

  return (
    <View
      testID={testID}
      style={[
        primitiveStyles.emptyWrap,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: derived.borderSubtle,
        },
        style,
      ]}
    >
      <View style={[primitiveStyles.emptyIconCircle, { backgroundColor: derived.tintMuted }]}>
        <Icon name={icon} size={20} color={theme.colors.foregroundMuted} />
      </View>
      <Text style={[primitiveStyles.emptyTitle, { color: theme.colors.foreground }]}>{title}</Text>
      {description ? (
        <Text style={[primitiveStyles.emptyDesc, { color: theme.colors.foregroundMuted }]}>
          {description}
        </Text>
      ) : null}
      {actionLabel && onAction ? (
        <Pressable
          testID={actionTestID}
          accessibilityRole="button"
          onPress={onAction}
          style={({ pressed }) => [
            primitiveStyles.emptyActionBtn,
            {
              backgroundColor: theme.colors.accent,
              opacity: pressed ? 0.84 : 1,
            },
          ]}
        >
          <Text style={[primitiveStyles.emptyActionText, { color: theme.colors.accentForeground }]}>
            {actionLabel}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export interface LoadingSkeletonProps { // 柔和骨架屏入参
  readonly theme: PluginTheme;
  readonly lines?: number;
  readonly cardCount?: number;
  readonly compact?: boolean;
  readonly testID?: string;
  readonly style?: StyleProp<ViewStyle>;
}

const SKELETON_LINE_WIDTHS: readonly `${number}%`[] = ["58%", "92%", "76%", "84%", "66%"];

/**
 * 柔和区块骨架占位：用于首屏或切换加载期间消除闪烁与空白跃迁。
 */
export function LoadingSkeleton({
  theme,
  lines = 3,
  cardCount = 0,
  compact = false,
  testID,
  style,
}: LoadingSkeletonProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const safeLines = Math.max(1, Math.min(8, Math.floor(lines)));
  const safeCards = Math.max(0, Math.min(6, Math.floor(cardCount)));

  if (safeCards > 0) {
    return (
      <View testID={testID} style={[primitiveStyles.skeletonGrid, style]}>
        {Array.from({ length: safeCards }).map((_, idx) => (
          <View
            key={idx}
            style={[
              primitiveStyles.skeletonCard,
              compact ? primitiveStyles.skeletonCardCompact : primitiveStyles.skeletonCardWide,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: derived.borderSubtle,
              },
            ]}
          >
            <View style={[primitiveStyles.skeletonBarLg, { width: "48%", backgroundColor: theme.colors.surface2 }]} />
            <View style={[primitiveStyles.skeletonBarSm, { width: "86%", backgroundColor: derived.tintMuted }]} />
            <View style={[primitiveStyles.skeletonBarSm, { width: "64%", backgroundColor: derived.tintMuted }]} />
          </View>
        ))}
      </View>
    );
  }

  return (
    <View
      testID={testID}
      style={[
        primitiveStyles.skeletonWrap,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: derived.borderSubtle,
        },
        style,
      ]}
    >
      {Array.from({ length: safeLines }).map((_, idx) => (
        <View
          key={idx}
          style={[
            idx === 0 ? primitiveStyles.skeletonBarLg : primitiveStyles.skeletonBarSm,
            {
              width: SKELETON_LINE_WIDTHS[idx % SKELETON_LINE_WIDTHS.length],
              backgroundColor: idx === 0 ? theme.colors.surface2 : derived.tintMuted,
            },
          ]}
        />
      ))}
    </View>
  );
}

export interface CopyableBadgeProps { // 等宽一键复制徽标入参
  readonly theme: PluginTheme;
  readonly text: string;
  readonly copyValue?: string;
  readonly toastMessage?: string;
  readonly tone?: SemanticTone;
  readonly prefix?: ReactNode;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * 等宽一键复制徽标：点击调用宿主 copyText 并给出 toast 与勾选瞬态反馈。
 */
export function CopyableBadge({
  theme,
  text,
  copyValue,
  toastMessage,
  tone = "muted",
  prefix,
  accessibilityLabel,
  testID,
  style,
}: CopyableBadgeProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const toast = useToast();
  const [hovered, setHovered] = useState(false);
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const targetValue = copyValue ?? text;
  const effectiveLabel = accessibilityLabel ?? `复制 ${targetValue}`;
  const palette = getToneTint(derived, tone);

  const handleCopy = useCallback(() => {
    void copyText(targetValue)
      .then(() => {
        if (!mountedRef.current) return;
        setCopied(true);
        toast.show(toastMessage ?? `已复制 ${targetValue}`, { variant: "success" });
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
        }
        timerRef.current = setTimeout(() => {
          if (!mountedRef.current) return;
          setCopied(false);
          timerRef.current = null;
        }, 1500);
      })
      .catch(() => {
        if (!mountedRef.current) return;
        toast.error("复制失败，请手动复制");
      });
  }, [targetValue, toast, toastMessage]);

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={effectiveLabel}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={handleCopy}
      {...buildWebTitleProp(effectiveLabel)}
      style={({ pressed }) => [
        primitiveStyles.copyBadge,
        {
          backgroundColor: tone === "muted" ? theme.colors.surface2 : palette.bg,
          opacity: pressed ? 0.76 : hovered ? 0.92 : 1,
        },
        style,
      ]}
    >
      {prefix}
      <Text
        numberOfLines={1}
        style={[
          primitiveStyles.copyBadgeText,
          { color: tone === "muted" ? theme.colors.foreground : palette.fg },
        ]}
      >
        {text}
      </Text>
      <Icon
        name={copied ? "Check" : "Copy"}
        size={11}
        color={copied ? theme.colors.statusSuccess : tone === "muted" ? theme.colors.foregroundMuted : palette.fg}
      />
    </Pressable>
  );
}

const primitiveStyles = StyleSheet.create({
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: PCC_RADIUS.badge,
    alignSelf: "flex-start",
  },
  statusPillSm: {
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  statusPillMd: {
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: PCC_RADIUS.badge,
    flexShrink: 0,
  },
  statusPillText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  statusPillTextMd: {
    fontSize: PCC_FONT_SIZE.body,
  },
  toggleTrack: {
    width: 30,
    height: 17,
    borderRadius: PCC_RADIUS.badge,
    padding: 2,
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
  },
  toggleThumb: {
    width: 13,
    height: 13,
    borderRadius: PCC_RADIUS.badge,
  },
  iconActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 7,
  },
  iconActionBtnIconOnly: {
    width: 28,
    height: 28,
  },
  iconActionBtnWithLabel: {
    height: 30,
    paddingHorizontal: 10,
    gap: 6,
  },
  iconActionLabel: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  segmentedTrack: {
    flexDirection: "row",
    alignItems: "center",
    padding: 3,
    borderRadius: PCC_RADIUS.control + 1,
    gap: 2,
    alignSelf: "flex-start",
  },
  segmentItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 26,
    paddingHorizontal: 10,
    borderRadius: 6,
  },
  segmentItemCompact: {
    paddingHorizontal: 8,
  },
  segmentLabel: {
    fontSize: PCC_FONT_SIZE.body,
  },
  segmentCount: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  progressTrack: {
    width: "100%",
    borderRadius: PCC_RADIUS.badge,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: PCC_RADIUS.badge,
  },
  emptyWrap: {
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 28,
    paddingHorizontal: PCC_SPACING.lg,
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    gap: PCC_SPACING.sm,
  },
  emptyIconCircle: {
    width: 40,
    height: 40,
    borderRadius: PCC_RADIUS.badge,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyTitle: {
    fontSize: PCC_FONT_SIZE.section,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    textAlign: "center",
  },
  emptyDesc: {
    fontSize: PCC_FONT_SIZE.body,
    lineHeight: 18,
    textAlign: "center",
    maxWidth: 420,
  },
  emptyActionBtn: {
    marginTop: PCC_SPACING.xs,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: PCC_RADIUS.control,
  },
  emptyActionText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  skeletonWrap: {
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    padding: PCC_SPACING.lg,
    gap: 10,
  },
  skeletonGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.md,
  },
  skeletonCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  skeletonCardWide: {
    flexGrow: 1,
    flexBasis: "47%",
    minWidth: 240,
  },
  skeletonCardCompact: {
    width: "100%",
  },
  skeletonBarLg: {
    height: 14,
    borderRadius: 6,
  },
  skeletonBarSm: {
    height: 10,
    borderRadius: 5,
  },
  copyBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 5,
    alignSelf: "flex-start",
  },
  copyBadgeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
});
