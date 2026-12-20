import { useMemo } from "react"; // 引入记忆化钩子派生亮/暗柔和色板
import { Pressable, StyleSheet, Text, View } from "react-native"; // 仅引入纯 RN 布局与文本原语（零裸 TextInput）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题类型
import { Icon } from "@getpaseo/plugin/client/ui"; // 引入宿主 Lucide 图标组件
import type { ImportSourceId, ImportSourcePreview } from "../../shared/rpc"; // 引入快速导入来源预览类型
import { StatusPill } from "./primitives"; // 引入公共无重描边状态胶囊
import {
  QUICK_IMPORT_WIZARD_STEPS,
  type QuickImportSourceGroup,
  type QuickImportWizardStep,
} from "./quick-import-helpers"; // 引入三步向导元数据与来源分组类型
import { derivePccTheme } from "./theme-derive"; // 引入亮/暗派生色引擎（零静态 hex）
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "./tokens"; // 引入全站共享设计 Token

// 改动原因：P3 从 QuickImportModal 拆分出独立向导子视图（QuickImportStepper、Step 1 8 来源卡片开关与计数面板、Step 2 来源分组折叠头），降低主弹窗单文件复杂度并保持零静态 hex / 零裸 TextInput 守卫合规；影响范围：client/shell/

export interface QuickImportStepperProps { // 顶部 3 步状态向导条属性
  readonly theme: PluginTheme;
  readonly activeStep: QuickImportWizardStep;
  readonly hasResult: boolean;
  readonly enabledSourceCount: number;
  readonly totalSourceCount: number;
  readonly selectedItemCount: number;
  readonly onSelectStep: (step: QuickImportWizardStep) => void;
}

export function QuickImportStepper({ // 顶部 3 步状态向导条（支持 Step 1 <-> Step 2 自由切换，导入完成后高亮 Step 3）
  theme,
  activeStep,
  hasResult,
  enabledSourceCount,
  totalSourceCount,
  selectedItemCount,
  onSelectStep,
}: QuickImportStepperProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);

  return (
    <View testID="pcc-import-stepper" style={stepStyles.stepperRow}>
      {QUICK_IMPORT_WIZARD_STEPS.map((meta) => {
        const isActive = activeStep === meta.step;
        const isStep3Locked = meta.step === 3 && !hasResult;
        const isCompleted =
          (meta.step === 1 && activeStep > 1) ||
          (meta.step === 2 && activeStep === 3) ||
          (meta.step === 3 && hasResult);

        const suffix =
          meta.step === 1 && totalSourceCount > 0
            ? ` (${enabledSourceCount}/${totalSourceCount})`
            : meta.step === 2 && selectedItemCount > 0
              ? ` (${selectedItemCount})`
              : "";

        return (
          <Pressable
            key={meta.step}
            testID={`pcc-import-step-${meta.step}`}
            accessibilityRole="tab"
            accessibilityState={{ selected: isActive, disabled: isStep3Locked }}
            disabled={isStep3Locked}
            onPress={() => onSelectStep(meta.step)}
            style={({ pressed }) => [
              stepStyles.stepPill,
              {
                borderColor: isActive
                  ? theme.colors.accent
                  : isCompleted
                    ? theme.colors.statusSuccess
                    : derived.borderSubtle,
                backgroundColor: isActive
                  ? derived.tintAccent
                  : isCompleted
                    ? derived.tintSuccess
                    : derived.surfaceCard,
                opacity: isStep3Locked ? 0.5 : pressed ? 0.8 : 1,
              },
            ]}
          >
            {isCompleted && !isActive && (
              <Icon name="Check" size={11} color={theme.colors.statusSuccess} />
            )}
            <Text
              numberOfLines={1}
              style={[
                stepStyles.stepPillText,
                {
                  color: isActive
                    ? theme.colors.accent
                    : isCompleted
                      ? theme.colors.statusSuccess
                      : theme.colors.foregroundMuted,
                },
              ]}
            >
              {meta.shortLabel}
              {suffix}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export interface QuickImportSourceStepPanelProps { // Step 1：8 来源卡片开关与发现计数总览面板属性
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly sources: readonly ImportSourcePreview[];
  readonly disabledSourceIds: ReadonlySet<ImportSourceId>;
  readonly selectedIds: ReadonlySet<string>;
  readonly onToggleSourceEnabled: (sourceId: ImportSourceId) => void;
  readonly onEnableAllSources: () => void;
  readonly onFocusSourceInStep2: (sourceId: ImportSourceId) => void;
  readonly onProceedToStep2: () => void;
}

export function QuickImportSourceStepPanel({ // Step 1 视图：展示 8 个来源发现计数、路径提示、启用开关与一键切入 Step 2
  theme,
  compact,
  sources,
  disabledSourceIds,
  selectedIds,
  onToggleSourceEnabled,
  onEnableAllSources,
  onFocusSourceInStep2,
  onProceedToStep2,
}: QuickImportSourceStepPanelProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const enabledCount = sources.filter((src) => !disabledSourceIds.has(src.sourceId)).length;

  return (
    <View testID="pcc-import-step1-panel" style={stepStyles.step1Container}>
      <View style={stepStyles.sectionHeader}>
        <View style={stepStyles.titleGroup}>
          <Text style={[stepStyles.sectionTitle, { color: theme.colors.foreground }]}>
            已探测本机工具来源（已启用 {enabledCount}/{sources.length}）
          </Text>
          <Text style={[stepStyles.metaText, { color: theme.colors.foregroundMuted }]}>
            关闭某个来源卡片会将其从 Step 2 隐藏并取消该来源已勾选项，不会修改本机任何源文件
          </Text>
        </View>

        <View style={stepStyles.actionRow}>
          {disabledSourceIds.size > 0 && (
            <Pressable
              testID="pcc-import-enable-all-sources-btn"
              accessibilityRole="button"
              onPress={onEnableAllSources}
              style={({ pressed }) => [
                stepStyles.chipBtn,
                {
                  borderColor: derived.borderSubtle,
                  backgroundColor: derived.surfaceCard,
                  opacity: pressed ? 0.8 : 1,
                },
              ]}
            >
              <Text style={[stepStyles.chipBtnText, { color: theme.colors.foreground }]}>全部启用</Text>
            </Pressable>
          )}
          <Pressable
            testID="pcc-import-go-step2-btn"
            accessibilityRole="button"
            onPress={onProceedToStep2}
            style={({ pressed }) => [
              stepStyles.primaryChipBtn,
              {
                backgroundColor: theme.colors.accent,
                opacity: pressed ? 0.84 : 1,
              },
            ]}
          >
            <Text style={[stepStyles.chipBtnText, { color: theme.colors.accentForeground }]}>
              进入 ② 筛选与勾选
            </Text>
            <Icon name="ArrowRight" size={12} color={theme.colors.accentForeground} />
          </Pressable>
        </View>
      </View>

      <View style={stepStyles.sourceGrid}>
        {sources.map((src) => {
          const isEnabled = !disabledSourceIds.has(src.sourceId);
          const checkedInSrc = src.items.filter((it) => selectedIds.has(it.itemId)).length;
          const selectableInSrc = src.items.filter((it) => it.selectable).length;
          const statusLabel =
            src.status === "error"
              ? "读取失败"
              : src.status === "missing"
                ? "未检测到"
                : `发现 ${src.items.length} 项`;
          const statusTone =
            src.status === "error" ? "danger" : src.status === "missing" ? "muted" : "success";

          return (
            <View
              key={src.sourceId}
              testID={`pcc-import-step1-source-${src.sourceId}`}
              style={[
                stepStyles.sourceCard,
                compact ? stepStyles.sourceCardCompact : null,
                {
                  borderColor: !isEnabled
                    ? derived.borderSubtle
                    : src.status === "error"
                      ? theme.colors.statusDanger
                      : derived.borderStrong,
                  backgroundColor: isEnabled ? derived.surfaceCard : theme.colors.surface1,
                  opacity: isEnabled ? 1 : 0.62,
                },
              ]}
            >
              <View style={stepStyles.sourceCardTop}>
                <Pressable
                  testID={`pcc-import-source-toggle-${src.sourceId}`}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: isEnabled }}
                  onPress={() => onToggleSourceEnabled(src.sourceId)}
                  style={stepStyles.sourceToggleHit}
                >
                  <Icon
                    name={isEnabled ? "CheckSquare" : "Square"}
                    size={15}
                    color={isEnabled ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                  <Text
                    numberOfLines={1}
                    style={[stepStyles.sourceName, { color: theme.colors.foreground }]}
                  >
                    {src.displayName}
                  </Text>
                </Pressable>

                <StatusPill theme={theme} label={statusLabel} tone={statusTone} showDot={false} />
              </View>

              <Text numberOfLines={1} style={[stepStyles.metaText, { color: theme.colors.foregroundMuted }]}>
                {src.fileDisplayHint}
              </Text>

              <View style={stepStyles.sourceCardFoot}>
                <Text style={[stepStyles.metaText, { color: theme.colors.foregroundMuted }]}>
                  可选 {selectableInSrc} · 已选 {checkedInSrc}
                </Text>
                {src.items.length > 0 && isEnabled && (
                  <Pressable
                    testID={`pcc-import-source-inspect-${src.sourceId}`}
                    accessibilityRole="button"
                    onPress={() => onFocusSourceInStep2(src.sourceId)}
                  >
                    <Text style={[stepStyles.chipBtnText, { color: theme.colors.accent }]}>
                      查看条目 →
                    </Text>
                  </Pressable>
                )}
              </View>
            </View>
          );
        })}
      </View>
    </View>
  );
}

export interface QuickImportSourceGroupHeaderProps { // Step 2 来源分组可折叠组头属性
  readonly theme: PluginTheme;
  readonly group: QuickImportSourceGroup;
  readonly collapsed: boolean;
  readonly onToggleCollapse: (sourceId: ImportSourceId) => void;
}

export function QuickImportSourceGroupHeader({ // Step 2 来源分组折叠头
  theme,
  group,
  collapsed,
  onToggleCollapse,
}: QuickImportSourceGroupHeaderProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);

  return (
    <Pressable
      testID={`pcc-import-group-header-${group.sourceId}`}
      accessibilityRole="button"
      accessibilityState={{ expanded: !collapsed }}
      onPress={() => onToggleCollapse(group.sourceId)}
      style={({ pressed }) => [
        stepStyles.groupHeader,
        {
          backgroundColor: theme.colors.surface1,
          borderBottomColor: collapsed ? "transparent" : derived.borderSubtle,
          borderBottomWidth: collapsed ? 0 : 1,
          opacity: pressed ? 0.82 : 1,
        },
      ]}
    >
      <View style={stepStyles.groupHeaderLeft}>
        <Icon
          name={collapsed ? "ChevronRight" : "ChevronDown"}
          size={14}
          color={theme.colors.foregroundMuted}
        />
        <Text numberOfLines={1} style={[stepStyles.groupTitle, { color: theme.colors.foreground }]}>
          {group.displayName}
        </Text>
        {group.fileDisplayHint ? (
          <Text numberOfLines={1} style={[stepStyles.metaText, { color: theme.colors.foregroundMuted }]}>
            {group.fileDisplayHint}
          </Text>
        ) : null}
      </View>

      <View style={stepStyles.groupHeaderRight}>
        <StatusPill
          theme={theme}
          label={`${group.items.length} 项`}
          tone="muted"
          showDot={false}
        />
        {group.selectedCount > 0 && (
          <StatusPill
            theme={theme}
            label={`已选 ${group.selectedCount}`}
            tone="accent"
            showDot={false}
          />
        )}
      </View>
    </Pressable>
  );
}

const stepStyles = StyleSheet.create({
  stepperRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    maxWidth: "100%",
    flexShrink: 1,
    minWidth: 0,
  },
  stepPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    maxWidth: "100%",
    flexShrink: 1,
    minWidth: 0,
  },
  stepPillText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    flexShrink: 1,
  },
  step1Container: {
    gap: PCC_SPACING.md,
    minWidth: 0,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    maxWidth: "100%",
    minWidth: 0,
  },
  titleGroup: {
    gap: 2,
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
  },
  sectionTitle: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  metaText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 15,
    flexShrink: 1,
    minWidth: 0,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: PCC_SPACING.xs,
    maxWidth: "100%",
    flexShrink: 1,
    minWidth: 0,
  },
  chipBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 28,
    paddingHorizontal: 10,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  primaryChipBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 28,
    paddingHorizontal: 11,
    borderRadius: PCC_RADIUS.control,
  },
  chipBtnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  sourceGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  sourceCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: 10,
    gap: 6,
    minWidth: 170,
    flexGrow: 1,
    flexBasis: "45%",
  },
  sourceCardCompact: {
    flexBasis: "100%",
    minWidth: 150,
  },
  sourceCardTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.xs,
  },
  sourceToggleHit: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  sourceName: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    flexShrink: 1,
  },
  sourceCardFoot: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.xs,
  },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 8,
    maxWidth: "100%",
    minWidth: 0,
  },
  groupHeaderLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    flexShrink: 1,
    minWidth: 0,
  },
  groupHeaderRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  groupTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.bold,
    flexShrink: 1,
  },
});
