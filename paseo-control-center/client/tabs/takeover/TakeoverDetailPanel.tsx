import { useCallback, useMemo, useState, type ReactNode } from "react"; // 引入 React 状态与记忆化钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 仅使用跨端 RN 基础布局原语
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 宿主主题类型
import { Icon, copyText, useToast } from "@getpaseo/plugin/client/ui"; // 引入宿主 Lucide 图标、剪贴板与提示能力
import { formatAgyUnroutableModelMessage, resolveAgyRequestModel } from "../../../shared/agy-routing";
import type { CliBinaryStatus } from "../../../shared/rpc"; // 引入本机 CLI 二进制探测类型
import type { RuntimeStatusView, TakeoverDimension } from "../../../shared/types"; // 引入运行态与维度类型
import { StatusPill, ToggleSwitch } from "../../shell/primitives"; // 引入无重描边公共原语
import { derivePccTheme } from "../../shell/theme-derive"; // 引入亮/暗派生色引擎（零静态 hex）
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  getMcpStatusMeta,
} from "../../shell/tokens"; // 引入设计 Token 与全中文状态映射
import { classifyTakeoverBinaryState, formatTakeoverDisplayPath } from "./takeover-helpers"; // 复用只读探测分类与路径缩短助手
import {
  AGY_PROFILE_NAME,
  TAKEOVER_PROTOCOL_OPTIONS,
  buildAgyLauncherCommand,
  computeEffortIntersection,
  findModelOptionById,
  formatCompactTokenCount,
  getTakeoverToolSpec,
  listHermesProfileNames,
  resolveRealTakeoverStatusBadge,
  type ExtendedTargetInspection,
  type McpServerView,
  type TakeoverDraft,
  type TakeoverFieldChange,
  type TakeoverModelOption,
} from "./takeover-settings"; // 引入接管配置元数据、交集计算与命令构造

// 改动原因：落地右侧主从详情编辑面板（覆盖 6+1 工具主模型、角色模型、工具×模型档位交集、Pi/OpenCode 独立协议、AGY 独立启动器、Hermes Profile 切换与 MCP 独立应用）；影响范围：client/tabs/takeover/

export interface TakeoverDetailPanelProps {
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly runtimeStatus: RuntimeStatusView;
  readonly target: ExtendedTargetInspection;
  readonly binaryStatus: CliBinaryStatus | null;
  readonly committed: TakeoverDraft;
  readonly draft: TakeoverDraft;
  readonly changes: readonly TakeoverFieldChange[];
  readonly activeHermesProfile: string;
  readonly modelCatalog: readonly TakeoverModelOption[];
  readonly mcpServers: readonly McpServerView[]; // 仅包含已对 Hermes 显式授权且已启用不缺凭据的 MCP 服务
  readonly unauthorizedMcpCount?: number; // 全局存在但未授权给 Hermes（未启用/缺凭据/未分配）的服务计数
  readonly headerActions: ReactNode;
  readonly onMobileBack?: () => void;
  readonly onOpenModelPicker: (roleKey: string | null) => void;
  readonly onSetPrimaryEffort: (effort: string) => void;
  readonly onSetRoleEffort: (roleKey: string, effort: string) => void;
  readonly onSetProtocol: (protocol: string) => void;
  readonly onToggleIsolatedLaunch: (next: boolean) => void;
  readonly onSelectHermesProfile: (profileName: string) => void;
  readonly onChangeHermesMcpIds: (ids: string[]) => void;
  readonly onApplyHermesMcpOnly: () => void;
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minWidth: 0,
    gap: PCC_SPACING.md,
  },
  mobileBackBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: PCC_SPACING.sm,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
  },
  backBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 2,
  },
  backBtnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  card: {
    borderRadius: PCC_RADIUS.card,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.md,
    minWidth: 0,
    maxWidth: "100%",
  },
  headerTop: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    flex: 1,
    minWidth: 0,
  },
  iconLg: {
    width: 34,
    height: 34,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  titleMeta: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  nameRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  detailName: {
    fontSize: 15,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  monoTag: {
    fontFamily: "monospace",
    fontSize: PCC_FONT_SIZE.caption,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 5,
    overflow: "hidden",
  },
  scopeLine: {
    fontSize: PCC_FONT_SIZE.caption,
    flexShrink: 1,
  },
  dirtyStrip: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.sm,
    gap: 6,
  },
  dirtyChipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  dirtyChip: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
    maxWidth: "100%",
  },
  noticeBox: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  noticeText: {
    flex: 1,
    minWidth: 0,
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 17,
  },
  sectionHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
  },
  sectionTitle: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  sectionSub: {
    fontSize: PCC_FONT_SIZE.caption,
    flexShrink: 1,
  },
  pickerTrigger: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    padding: 11,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    minWidth: 0,
  },
  pickerMain: {
    flex: 1,
    minWidth: 0,
    gap: 5,
  },
  pickerIdRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  modelIdLarge: {
    fontFamily: "monospace",
    fontSize: PCC_FONT_SIZE.section,
    fontWeight: PCC_FONT_WEIGHT.bold,
    flexShrink: 1,
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  metaText: {
    fontSize: PCC_FONT_SIZE.caption,
    flexShrink: 1,
  },
  pickerActionPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: PCC_RADIUS.control,
    flexShrink: 0,
  },
  pickerActionText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  effortRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  effortSeg: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 3,
    padding: 3,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    maxWidth: "100%",
  },
  effortBtn: {
    height: 25,
    paddingHorizontal: 9,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  effortBtnCompact: {
    height: 22,
    paddingHorizontal: 7,
  },
  effortBtnText: {
    fontFamily: "monospace",
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  effortUnknownBox: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    borderStyle: "dashed",
    maxWidth: "100%",
  },
  dividerRow: {
    borderTopWidth: 1,
    paddingTop: PCC_SPACING.sm,
  },
  roleList: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    overflow: "hidden",
  },
  roleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingHorizontal: 11,
    paddingVertical: 9,
    borderBottomWidth: 1,
  },
  roleRowCompact: {
    flexDirection: "column",
    alignItems: "stretch",
  },
  roleLabelCol: {
    width: 150,
    minWidth: 0,
    gap: 2,
  },
  roleLabelColCompact: {
    width: "100%",
  },
  roleName: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  roleKey: {
    fontFamily: "monospace",
    fontSize: PCC_FONT_SIZE.micro,
  },
  roleModelBtn: {
    flex: 1,
    minWidth: 140,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  roleModelMain: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  roleModelId: {
    fontFamily: "monospace",
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  roleEffortCol: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: 4,
    maxWidth: "100%",
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.md,
  },
  switchInfo: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  cmdBox: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  cmdText: {
    fontFamily: "monospace",
    fontSize: PCC_FONT_SIZE.caption,
    flex: 1,
    minWidth: 0,
  },
  smallBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 27,
    paddingHorizontal: 10,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  smallBtnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  profileBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    padding: 10,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
  },
  profileChipRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  profileChip: {
    height: 27,
    paddingHorizontal: 10,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  mcpRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  mcpLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  advHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
    padding: PCC_SPACING.md,
  },
  advBody: {
    paddingHorizontal: PCC_SPACING.md,
    paddingBottom: PCC_SPACING.md,
    paddingTop: PCC_SPACING.sm,
    borderTopWidth: 1,
    gap: PCC_SPACING.sm,
  },
  kvGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  kvItem: {
    flexGrow: 1,
    flexBasis: 220,
    minWidth: 0,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    gap: 2,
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
});

export function TakeoverDetailPanel({
  theme,
  compact,
  runtimeStatus,
  target,
  binaryStatus,
  committed,
  draft,
  changes,
  activeHermesProfile,
  modelCatalog,
  mcpServers,
  unauthorizedMcpCount = 0,
  headerActions,
  onMobileBack,
  onOpenModelPicker,
  onSetPrimaryEffort,
  onSetRoleEffort,
  onSetProtocol,
  onToggleIsolatedLaunch,
  onSelectHermesProfile,
  onChangeHermesMcpIds,
  onApplyHermesMcpOnly,
}: TakeoverDetailPanelProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const toast = useToast();
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const spec = useMemo(() => getTakeoverToolSpec(target.targetId), [target.targetId]);
  const statusBadge = useMemo(() => resolveRealTakeoverStatusBadge(target), [target]);
  const binaryView = useMemo(() => classifyTakeoverBinaryState(target, binaryStatus), [binaryStatus, target]);
  const primaryModelOption = useMemo(
    () => findModelOptionById(modelCatalog, draft.primaryModel),
    [draft.primaryModel, modelCatalog],
  );
  const hermesProfiles = useMemo(
    () => (spec.supportsProfiles ? listHermesProfileNames(target) : []),
    [spec.supportsProfiles, target],
  );

  const eligibleMcpIdSet = useMemo(() => new Set(mcpServers.map((s) => s.serverId)), [mcpServers]);
  const selectedMcpSet = useMemo(
    () => new Set((draft.selectedMcpIds ?? []).filter((id) => eligibleMcpIdSet.has(id))),
    [draft.selectedMcpIds, eligibleMcpIdSet],
  );
  const hasMcpDelta = useMemo(() => changes.some((c) => c.dimension === "mcp"), [changes]);
  const unavailableMcpCount = (draft.selectedMcpIds ?? []).filter((id) => !eligibleMcpIdSet.has(id)).length;
  const canApplyHermesMcp = !unavailableMcpCount && (mcpServers.length > 0 || hasMcpDelta);
  const agyCommand = useMemo(() => buildAgyLauncherCommand(draft.isolatedLaunch), [draft.isolatedLaunch]);

  const handleCopyAgyCommand = useCallback(() => {
    void copyText(agyCommand)
      .then(() => toast.show("已复制 AGY 启动命令", { variant: "success" }))
      .catch(() => toast.error("复制失败，请手动复制命令"));
  }, [agyCommand, toast]);

  const scopeDisplay = useMemo(() => {
    if (target.files.length > 0) {
      return target.files.map((f) => f.path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~")).join(" + ");
    }
    return formatTakeoverDisplayPath(target as Parameters<typeof formatTakeoverDisplayPath>[0]);
  }, [target]);

  const renderEffortControl = (
    modelId: string | undefined,
    currentEffort: string | undefined,
    onChange: (next: string) => void,
    compactButtons: boolean,
    testIdPrefix: string,
  ) => {
    const opt = findModelOptionById(modelCatalog, modelId);
    const result = computeEffortIntersection(target.targetId, opt);
    const hasConfiguredEffort = Boolean(currentEffort && currentEffort.length > 0);

    if (result.kind === "unknown") {
      return (
        <View
          testID={`${testIdPrefix}-unknown`}
          style={[
            styles.effortUnknownBox,
            { borderColor: derived.borderStrong, backgroundColor: theme.colors.surface2 },
          ]}
        >
          <Icon name="HelpCircle" size={12} color={theme.colors.statusWarning} />
          <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
            {modelId ? "未知档位 · 不推断、不写入" : "请先选择模型"}
          </Text>
          {hasConfiguredEffort && (
            <Pressable
              testID={`${testIdPrefix}-clear`}
              accessibilityRole="button"
              onPress={() => onChange("")}
              style={[
                styles.effortBtn,
                styles.effortBtnCompact,
                { backgroundColor: derived.tintDanger },
              ]}
            >
              <Text style={[styles.effortBtnText, { color: theme.colors.statusDanger }]}>清除原档位</Text>
            </Pressable>
          )}
        </View>
      );
    }

    if (result.kind === "none_supported") {
      return (
        <View
          testID={`${testIdPrefix}-none`}
          style={[
            styles.effortUnknownBox,
            { borderColor: derived.borderStrong, backgroundColor: theme.colors.surface2 },
          ]}
        >
          <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
            该模型明确无推理强度档位
          </Text>
          {hasConfiguredEffort && (
            <Pressable
              testID={`${testIdPrefix}-clear`}
              accessibilityRole="button"
              onPress={() => onChange("")}
              style={[
                styles.effortBtn,
                styles.effortBtnCompact,
                { backgroundColor: derived.tintDanger },
              ]}
            >
              <Text style={[styles.effortBtnText, { color: theme.colors.statusDanger }]}>清除</Text>
            </Pressable>
          )}
        </View>
      );
    }

    if (result.kind === "unroutable" || result.kind === "unsupported_protocol") {
      const boxTestId = result.kind === "unroutable" ? `${testIdPrefix}-unroutable` : `${testIdPrefix}-unsupported-protocol`;
      return (
        <View
          testID={boxTestId}
          style={[
            styles.effortUnknownBox,
            { borderColor: derived.borderStrong, backgroundColor: theme.colors.surface2 },
          ]}
        >
          <Icon name="AlertTriangle" size={12} color={theme.colors.statusWarning} />
          <Text style={[styles.metaText, { flex: 1, color: theme.colors.foregroundMuted }]}>
            {result.reason ?? (result.kind === "unroutable" ? "实际请求型号不可路由，暂禁止设置档位" : "当前实际路由协议无法可靠透传 AGY thinkingBudget，已禁止设置档位")}
          </Text>
          {hasConfiguredEffort && (
            <Pressable
              testID={`${testIdPrefix}-clear`}
              accessibilityRole="button"
              onPress={() => onChange("")}
              style={[
                styles.effortBtn,
                styles.effortBtnCompact,
                { backgroundColor: derived.tintDanger },
              ]}
            >
              <Text style={[styles.effortBtnText, { color: theme.colors.statusDanger }]}>清除原档位</Text>
            </Pressable>
          )}
        </View>
      );
    }

    if (result.kind === "no_intersection") {
      return (
        <View
          testID={`${testIdPrefix}-no-intersection`}
          style={[
            styles.effortUnknownBox,
            { borderColor: derived.borderStrong, backgroundColor: theme.colors.surface2 },
          ]}
        >
          <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
            工具与模型无交集档位
          </Text>
        </View>
      );
    }

    return (
      <View
        testID={`${testIdPrefix}-seg`}
        style={[
          styles.effortSeg,
          { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface2 },
        ]}
      >
        {result.levels.map((lv) => {
          const active = currentEffort === lv;
          return (
            <Pressable
              key={lv}
              testID={`${testIdPrefix}-${lv}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => onChange(lv)}
              style={({ pressed }) => [
                styles.effortBtn,
                compactButtons && styles.effortBtnCompact,
                {
                  backgroundColor: active ? theme.colors.accent : "transparent",
                  opacity: pressed ? 0.78 : 1,
                },
              ]}
            >
              <Text
                style={[
                  styles.effortBtnText,
                  { color: active ? theme.colors.accentForeground : theme.colors.foregroundMuted },
                ]}
              >
                {lv}
              </Text>
            </Pressable>
          );
        })}
        {hasConfiguredEffort && (
          <Pressable
            testID={`${testIdPrefix}-clear`}
            accessibilityRole="button"
            onPress={() => onChange("")}
            style={({ pressed }) => [
              styles.effortBtn,
              compactButtons && styles.effortBtnCompact,
              { backgroundColor: "transparent", opacity: pressed ? 0.7 : 0.85 },
            ]}
          >
            <Text style={[styles.effortBtnText, { color: theme.colors.foregroundMuted }]}>清除</Text>
          </Pressable>
        )}
      </View>
    );
  };

  const canConfigureProviders = spec.id !== "paseo" &&
    (target.applicableDimensions.includes("providers" as TakeoverDimension) || spec.supportsIsolatedLaunch);
  const agyRouteWarning = useMemo(() => {
    if (target.targetId !== "agy" || draft.isolatedLaunch === false || !draft.primaryModel) return null;
    if (primaryModelOption?.agyTarget) {
      return primaryModelOption.agyTarget.routable ? null : primaryModelOption.agyTarget.unsupportedReason ?? null;
    }
    const requestModel = resolveAgyRequestModel(draft.primaryModel);
    if (requestModel !== draft.primaryModel && !findModelOptionById(modelCatalog, requestModel)) {
      return formatAgyUnroutableModelMessage(draft.primaryModel, requestModel);
    }
    return null;
  }, [draft.isolatedLaunch, draft.primaryModel, modelCatalog, primaryModelOption, target.targetId]);
  const gatewayUrl = `http://${runtimeStatus.bindHost}:${runtimeStatus.activePort ?? runtimeStatus.configuredPort}`;
  const primaryChanged = (draft.primaryModel ?? "") !== (committed.primaryModel ?? "");

  return (
    <View testID={`pcc-takeover-detail-${target.targetId}`} style={styles.root}>
      {/* 窄屏返回工具列表栏 */}
      {compact && onMobileBack && (
        <View
          testID="pcc-takeover-mobile-back-bar"
          style={[
            styles.mobileBackBar,
            { backgroundColor: theme.colors.surface1, borderColor: derived.borderSubtle },
          ]}
        >
          <Pressable
            testID="pcc-takeover-mobile-back-btn"
            accessibilityRole="button"
            onPress={onMobileBack}
            style={({ pressed }) => [styles.backBtn, { opacity: pressed ? 0.7 : 1 }]}
          >
            <Icon name="ChevronLeft" size={15} color={theme.colors.accent} />
            <Text style={[styles.backBtnText, { color: theme.colors.accent }]}>返回工具列表</Text>
          </Pressable>
          <Text style={[styles.metaText, { fontFamily: "monospace", color: theme.colors.foregroundMuted }]}>
            {spec.shortName} · {statusBadge.label}
          </Text>
        </View>
      )}

      {/* 1. 详情头卡：标题、真实状态、版本、作用域路径、操作按钮与差异条 */}
      <View
        style={[
          styles.card,
          { backgroundColor: theme.colors.surface1, borderColor: derived.borderSubtle },
        ]}
      >
        <View style={styles.headerTop}>
          <View style={styles.titleGroup}>
            <View
              style={[
                styles.iconLg,
                { backgroundColor: theme.colors.surface2, borderColor: derived.borderSubtle },
              ]}
            >
              <Icon name={spec.icon} size={17} color={theme.colors.accent} />
            </View>
            <View style={styles.titleMeta}>
              <View style={styles.nameRow}>
                <Text style={[styles.detailName, { color: theme.colors.foreground }]}>
                  {target.displayName || spec.fullName}
                </Text>
                {binaryStatus?.installed && binaryStatus.version ? (
                  <Text
                    style={[
                      styles.monoTag,
                      { backgroundColor: theme.colors.surface2, color: theme.colors.foregroundMuted },
                    ]}
                  >
                    {binaryStatus.binaryName} {binaryStatus.version}
                  </Text>
                ) : null}
                <StatusPill
                  theme={theme}
                  label={statusBadge.label}
                  tone={statusBadge.tone}
                  testID={`pcc-detail-status-${target.targetId}`}
                />
                {changes.length > 0 && (
                  <StatusPill
                    theme={theme}
                    label={`已修改 ${changes.length}`}
                    tone="accent"
                    testID={`pcc-detail-dirty-${target.targetId}`}
                  />
                )}
              </View>
              <Text numberOfLines={2} style={[styles.scopeLine, { color: theme.colors.foregroundMuted }]}>
                作用域：{scopeDisplay}
              </Text>
            </View>
          </View>

          {headerActions}
        </View>

        {/* 未应用草稿差异条 */}
        {changes.length > 0 && (
          <View
            testID="pcc-takeover-dirty-summary"
            style={[
              styles.dirtyStrip,
              { backgroundColor: derived.tintAccent, borderColor: derived.borderStrong },
            ]}
          >
            <View style={styles.dirtyChipRow}>
              <Text style={[styles.metaText, { fontWeight: PCC_FONT_WEIGHT.bold, color: theme.colors.accent }]}>
                待应用改动 ({changes.length})：
              </Text>
              {changes.map((item) => (
                <View
                  key={item.path}
                  style={[
                    styles.dirtyChip,
                    { backgroundColor: theme.colors.surface1, borderColor: derived.borderSubtle },
                  ]}
                >
                  <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>{item.label}</Text>
                  <Text
                    style={[
                      styles.metaText,
                      {
                        fontFamily: "monospace",
                        color: theme.colors.statusDanger,
                        textDecorationLine: "line-through",
                      },
                    ]}
                  >
                    {item.before}
                  </Text>
                  <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>→</Text>
                  <Text
                    style={[
                      styles.metaText,
                      {
                        fontFamily: "monospace",
                        fontWeight: PCC_FONT_WEIGHT.semibold,
                        color: theme.colors.statusSuccess,
                      },
                    ]}
                  >
                    {item.after}
                  </Text>
                </View>
              ))}
            </View>
          </View>
        )}

        {/* AGY 保留登录态安全提示 */}
        {spec.supportsIsolatedLaunch && (
          <View
            style={[
              styles.noticeBox,
              { backgroundColor: derived.tintAccent, borderColor: derived.borderSubtle },
            ]}
          >
            <Icon name="ShieldCheck" size={14} color={theme.colors.accent} />
            <Text style={[styles.noticeText, { color: theme.colors.foreground }]}>
              独立启动配置位于 ~/.paseo/agy-profiles/{AGY_PROFILE_NAME}/，不改变原 Google 登录态、全局设置或终端环境。
            </Text>
          </View>
        )}

        {/* Hermes Profile 切换条（按真实探测到的 profiles 目录隔离草稿） */}
        {spec.supportsProfiles && (
          <View
            testID="pcc-hermes-profile-bar"
            style={[
              styles.profileBar,
              { backgroundColor: theme.colors.surface2, borderColor: derived.borderSubtle },
            ]}
          >
            <View style={styles.profileChipRow}>
              <Text style={[styles.roleName, { color: theme.colors.foreground }]}>Hermes Profile</Text>
              {hermesProfiles.map((profileName) => {
                const active = activeHermesProfile === profileName;
                return (
                  <Pressable
                    key={profileName}
                    testID={`pcc-hermes-profile-${profileName}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => onSelectHermesProfile(profileName)}
                    style={({ pressed }) => [
                      styles.profileChip,
                      {
                        borderColor: active ? theme.colors.accent : derived.borderSubtle,
                        backgroundColor: active ? derived.surfaceSelected : theme.colors.surface1,
                        opacity: pressed ? 0.8 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.effortBtnText,
                        { color: active ? theme.colors.accent : theme.colors.foregroundMuted },
                      ]}
                    >
                      {profileName}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <StatusPill theme={theme} label="按 Profile 隔离草稿" tone="success" showDot={false} />
          </View>
        )}
      </View>

      {/* 2. AGY 独立启动器卡片 */}
      {spec.supportsIsolatedLaunch && (
        <View
          testID="pcc-agy-launcher-card"
          style={[
            styles.card,
            { backgroundColor: theme.colors.surface1, borderColor: derived.borderSubtle },
          ]}
        >
          <View style={styles.sectionHead}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              独立启动配置与统一命令
            </Text>
            <Text style={[styles.sectionSub, { color: theme.colors.foregroundMuted }]}>
              ~/.paseo/agy-profiles/{AGY_PROFILE_NAME}/
            </Text>
          </View>

          <View style={styles.switchRow}>
            <View style={styles.switchInfo}>
              <Text style={[styles.roleName, { color: theme.colors.foreground }]}>
                启用独立启动器（{AGY_PROFILE_NAME}）
              </Text>
              <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
                通过独立启动脚本注入本地网关与模型设置，直接运行 agy 仍使用原生环境。
              </Text>
            </View>
            <ToggleSwitch
              theme={theme}
              testID="pcc-agy-isolated-toggle"
              checked={draft.isolatedLaunch !== false}
              onChange={onToggleIsolatedLaunch}
              accessibilityLabel="启用 AGY 独立启动器"
            />
          </View>

          <View
            style={[
              styles.cmdBox,
              { backgroundColor: theme.colors.surface2, borderColor: derived.borderSubtle },
            ]}
          >
            <Text selectable testID="pcc-agy-launcher-cmd" style={[styles.cmdText, { color: theme.colors.foreground }]}>
              {agyCommand}
            </Text>
            <Pressable
              testID="pcc-agy-copy-cmd-btn"
              accessibilityRole="button"
              onPress={handleCopyAgyCommand}
              style={({ pressed }) => [
                styles.smallBtn,
                {
                  borderColor: derived.borderStrong,
                  backgroundColor: theme.colors.surface1,
                  opacity: pressed ? 0.78 : 1,
                },
              ]}
            >
              <Icon name="Copy" size={12} color={theme.colors.foreground} />
              <Text style={[styles.smallBtnText, { color: theme.colors.foreground }]}>复制命令</Text>
            </Pressable>
          </View>
        </View>
      )}

      {/* 3. 主模型、推理强度与 Pi/OpenCode 独立协议卡片 */}
      {spec.id === "paseo" && (
        <View testID="pcc-paseo-provider-notice" style={[styles.noticeBox, { backgroundColor: theme.colors.surface2, borderColor: derived.borderSubtle }]}>
          <Icon name="Info" size={14} color={theme.colors.foregroundMuted} />
          <Text style={[styles.noticeText, { color: theme.colors.foregroundMuted }]}>{spec.effortHint}</Text>
        </View>
      )}
      {canConfigureProviders && (
        <View
          testID="pcc-takeover-primary-model-card"
          style={[
            styles.card,
            { backgroundColor: theme.colors.surface1, borderColor: derived.borderSubtle },
          ]}
        >
          <View style={styles.sectionHead}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              {target.targetId === "pi" || target.targetId === "hermes" ? "默认主模型" : "主模型"}
            </Text>
            <Text style={[styles.sectionSub, { color: theme.colors.foregroundMuted }]}>
              {spec.effortHint}
            </Text>
          </View>

          <Pressable
            testID="pcc-takeover-primary-model-btn"
            accessibilityRole="button"
            onPress={() => onOpenModelPicker(null)}
            style={({ pressed }) => [
              styles.pickerTrigger,
              {
                borderColor: primaryChanged ? theme.colors.accent : derived.borderStrong,
                backgroundColor: theme.colors.surface0,
                opacity: pressed ? 0.84 : 1,
              },
            ]}
          >
            <View style={styles.pickerMain}>
              <View style={styles.pickerIdRow}>
                <Text numberOfLines={1} style={[styles.modelIdLarge, { color: theme.colors.foreground }]}>
                  {draft.primaryModel || "未指定主模型（保留原配置）"}
                </Text>
                {/* 严格不挂协议标签；仅当已修改时提示原值 */}
                {primaryChanged && committed.primaryModel ? (
                  <StatusPill
                    theme={theme}
                    label={`原：${committed.primaryModel}`}
                    tone="accent"
                    showDot={false}
                  />
                ) : null}
              </View>

              <View style={styles.metaRow}>
                <Text numberOfLines={1} style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
                  {primaryModelOption
                    ? `来自${primaryModelOption.sourceType === "route" ? "路由组" : "账号"}：${primaryModelOption.sourceLabel}`
                    : draft.primaryModel
                      ? "当前工具已配置模型（不在已启用目录中，保留原值）"
                      : "点击右侧从已启用账号与路由组中选择"}
                </Text>
                {primaryModelOption && (primaryModelOption.contextTokens || primaryModelOption.outputTokens) && (
                  <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
                    · 上下文 {formatCompactTokenCount(primaryModelOption.contextTokens)} / 输出{" "}
                    {formatCompactTokenCount(primaryModelOption.outputTokens)}
                  </Text>
                )}
                {primaryModelOption?.caps.map((cap) => (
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
              </View>
            </View>

            <View style={[styles.pickerActionPill, { backgroundColor: derived.tintAccent }]}>
              <Text style={[styles.pickerActionText, { color: theme.colors.accent }]}>切换模型</Text>
              <Icon name="ChevronDown" size={13} color={theme.colors.accent} />
            </View>
          </Pressable>

          {agyRouteWarning && (
            <View
              testID="pcc-agy-route-warning"
              style={[
                styles.noticeBox,
                { backgroundColor: derived.tintWarning, borderColor: derived.borderStrong },
              ]}
            >
              <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
              <Text style={[styles.noticeText, { color: theme.colors.foreground }]}>
                {agyRouteWarning}
              </Text>
            </View>
          )}

          <View style={styles.effortRow}>
            <View style={styles.nameRow}>
              <Text style={[styles.roleName, { color: theme.colors.foreground }]}>
                {target.targetId === "opencode" ? "推理强度 (variants)" : "推理强度"}
              </Text>
              {target.targetId === "hermes" && (
                <StatusPill theme={theme} label="原生 6 档 · 无 max" tone="muted" showDot={false} />
              )}
            </View>
            {renderEffortControl(
              draft.primaryModel,
              draft.primaryEffort,
              onSetPrimaryEffort,
              false,
              "pcc-primary-effort",
            )}
          </View>

          {/* Pi / OpenCode 独立上游接入协议配置 */}
          {spec.supportsProtocol && (
            <View
              testID={`pcc-protocol-selector-${target.targetId}`}
              style={[styles.effortRow, styles.dividerRow, { borderTopColor: derived.borderSubtle }]}
            >
              <View style={styles.switchInfo}>
                <Text style={[styles.roleName, { color: theme.colors.foreground }]}>独立接入协议</Text>
                <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
                  仅对 {spec.shortName} 写入所选本地网关协议
                </Text>
              </View>
              <View
                style={[
                  styles.effortSeg,
                  { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface2 },
                ]}
              >
                {TAKEOVER_PROTOCOL_OPTIONS.map((proto) => {
                  const active = draft.protocol === proto.id;
                  return (
                    <Pressable
                      key={proto.id}
                      testID={`pcc-protocol-opt-${proto.id}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => onSetProtocol(proto.id)}
                      style={({ pressed }) => [
                        styles.effortBtn,
                        {
                          backgroundColor: active ? theme.colors.accent : "transparent",
                          opacity: pressed ? 0.78 : 1,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.effortBtnText,
                          {
                            color: active
                              ? theme.colors.accentForeground
                              : theme.colors.foregroundMuted,
                          },
                        ]}
                      >
                        {proto.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          )}
        </View>
      )}

      {/* 4. 角色模型分配卡片 */}
      {spec.roles.length > 0 && (
        <View
          testID="pcc-takeover-roles-card"
          style={[
            styles.card,
            { backgroundColor: theme.colors.surface1, borderColor: derived.borderSubtle },
          ]}
        >
          <View style={styles.sectionHead}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              {spec.roleSectionTitle}
            </Text>
            <Text style={[styles.sectionSub, { color: theme.colors.foregroundMuted }]}>
              仅显示工具与模型共同支持的档位，未改动的角色保持原配置
            </Text>
          </View>

          <View style={[styles.roleList, { borderColor: derived.borderSubtle }]}>
            {spec.roles.map((roleSpec, idx) => {
              const curRole = draft.roles[roleSpec.key];
              const baseRole = committed.roles[roleSpec.key];
              const roleModelOpt = findModelOptionById(modelCatalog, curRole?.model);
              const rowModified =
                roleSpec.nativeSupported &&
                ((curRole?.model ?? "") !== (baseRole?.model ?? "") ||
                  (roleSpec.supportsEffort && curRole?.effort !== baseRole?.effort));
              const isLast = idx === spec.roles.length - 1;

              return (
                <View
                  key={roleSpec.key}
                  testID={`pcc-role-row-${target.targetId}-${roleSpec.key}`}
                  style={[
                    styles.roleRow,
                    compact && styles.roleRowCompact,
                    {
                      backgroundColor: !roleSpec.nativeSupported
                        ? theme.colors.surface2
                        : rowModified
                          ? derived.tintAccent
                          : theme.colors.surface1,
                      borderBottomColor: derived.borderSubtle,
                      borderBottomWidth: isLast ? 0 : 1,
                    },
                  ]}
                >
                  <View style={[styles.roleLabelCol, compact && styles.roleLabelColCompact]}>
                    <View style={styles.nameRow}>
                      <Text style={[styles.roleName, { color: theme.colors.foreground }]}>
                        {roleSpec.label}
                      </Text>
                      {!roleSpec.nativeSupported && (
                        <StatusPill
                          theme={theme}
                          label="无原生支持"
                          tone="muted"
                          showDot={false}
                          testID={`pcc-role-unsupported-${target.targetId}-${roleSpec.key}`}
                        />
                      )}
                    </View>
                    <Text numberOfLines={1} style={[styles.roleKey, { color: theme.colors.foregroundMuted }]}>
                      {roleSpec.configPathHint}
                    </Text>
                  </View>

                  {!roleSpec.nativeSupported ? (
                    <View
                      style={[
                        styles.effortUnknownBox,
                        {
                          flex: 1,
                          minWidth: 160,
                          borderColor: derived.borderSubtle,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Icon name="Info" size={12} color={theme.colors.foregroundMuted} />
                      <Text style={[styles.metaText, { flex: 1, color: theme.colors.foregroundMuted }]}>
                        {roleSpec.unsupportedReason ?? "该工具原生配置不支持此角色槽位，无法保存写入"}
                      </Text>
                    </View>
                  ) : (
                    <>
                      <Pressable
                        testID={`pcc-role-model-btn-${roleSpec.key}`}
                        accessibilityRole="button"
                        onPress={() => onOpenModelPicker(roleSpec.key)}
                        style={({ pressed }) => [
                          styles.roleModelBtn,
                          {
                            borderColor: derived.borderStrong,
                            backgroundColor: theme.colors.surface0,
                            opacity: pressed ? 0.82 : 1,
                          },
                        ]}
                      >
                        <View style={styles.roleModelMain}>
                          <Text numberOfLines={1} style={[styles.roleModelId, { color: theme.colors.foreground }]}>
                            {curRole?.model || "未设置"}
                          </Text>
                          <Text numberOfLines={1} style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
                            {roleModelOpt
                              ? roleModelOpt.sourceLabel
                              : curRole?.model
                                ? "保留当前已配置模型"
                                : "点击选择模型"}
                          </Text>
                        </View>
                        <Icon name="ChevronDown" size={13} color={theme.colors.foregroundMuted} />
                      </Pressable>

                      <View style={styles.roleEffortCol}>
                        {roleSpec.supportsEffort ? (
                          renderEffortControl(
                            curRole?.model,
                            curRole?.effort,
                            (lv) => onSetRoleEffort(roleSpec.key, lv),
                            true,
                            `pcc-role-effort-${roleSpec.key}`,
                          )
                        ) : (
                          <View
                            testID={`pcc-role-effort-unsupported-${target.targetId}-${roleSpec.key}`}
                            style={[
                              styles.effortUnknownBox,
                              { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface2 },
                            ]}
                          >
                            <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
                              {roleSpec.effortUnsupportedReason ?? "原生无独立强度档位"}
                            </Text>
                          </View>
                        )}
                      </View>
                    </>
                  )}
                </View>
              );
            })}
          </View>
        </View>
      )}

      {/* 5. Hermes MCP 独立选择与单独应用卡片 */}
      {spec.supportsMcpSelection && (
        <View
          testID="pcc-hermes-mcp-card"
          style={[
            styles.card,
            { backgroundColor: theme.colors.surface1, borderColor: derived.borderSubtle },
          ]}
        >
          <View style={styles.sectionHead}>
            <View style={styles.nameRow}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                MCP 服务选择（可独立应用）
              </Text>
              <StatusPill
                theme={theme}
                label={`已选 ${selectedMcpSet.size}/${mcpServers.length}`}
                tone={selectedMcpSet.size > 0 ? "accent" : "muted"}
                showDot={false}
              />
            </View>
            <Pressable
              testID="pcc-hermes-apply-mcp-btn"
              accessibilityRole="button"
              accessibilityState={{ disabled: !canApplyHermesMcp }}
              disabled={!canApplyHermesMcp}
              onPress={onApplyHermesMcpOnly}
              style={({ pressed }) => [
                styles.smallBtn,
                {
                  borderColor: canApplyHermesMcp ? theme.colors.accent : derived.borderSubtle,
                  backgroundColor: !canApplyHermesMcp
                    ? theme.colors.surface2
                    : hasMcpDelta
                      ? theme.colors.accent
                      : derived.tintAccent,
                  opacity: !canApplyHermesMcp ? 0.5 : pressed ? 0.82 : 1,
                },
              ]}
            >
              <Icon
                name="Plug"
                size={12}
                color={
                  !canApplyHermesMcp
                    ? theme.colors.foregroundMuted
                    : hasMcpDelta
                      ? theme.colors.accentForeground
                      : theme.colors.accent
                }
              />
              <Text
                style={[
                  styles.smallBtnText,
                  {
                    color: !canApplyHermesMcp
                      ? theme.colors.foregroundMuted
                      : hasMcpDelta
                        ? theme.colors.accentForeground
                        : theme.colors.accent,
                  },
                ]}
              >
                预览并仅应用 MCP
              </Text>
            </Pressable>
          </View>

          <View
            style={[
              styles.noticeBox,
              { backgroundColor: theme.colors.surface2, borderColor: derived.borderSubtle },
            ]}
          >
            <Icon name="Info" size={14} color={theme.colors.foregroundMuted} />
            <Text style={[styles.noticeText, { color: theme.colors.foregroundMuted }]}>
              仅显示已启用、凭据完整且已在「MCP 服务」中显式分配给 Hermes 端点的服务；点击「预览并仅应用 MCP」仅作用于当前 Profile（{activeHermesProfile}）的 MCP 维度。
            </Text>
          </View>

          {unavailableMcpCount > 0 && (
            <Text testID="pcc-hermes-mcp-unavailable" style={[styles.metaText, { color: theme.colors.statusWarning }]}>
              当前配置中有 {unavailableMcpCount} 个服务已不可用。重新选择服务或点击「全不选」，预览后可移除这些关联。
            </Text>
          )}
          {mcpServers.length === 0 && (
            <View
              testID="pcc-hermes-mcp-unassigned-notice"
              style={[
                styles.noticeBox,
                { backgroundColor: derived.tintWarning, borderColor: theme.colors.statusWarning },
              ]}
            >
              <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
              <Text style={[styles.noticeText, { color: theme.colors.foreground }]}>
                暂无已分配给 Hermes 的可用 MCP 服务{unauthorizedMcpCount > 0 ? `（另有 ${unauthorizedMcpCount} 个服务未分配、未启用或待补凭据）` : ""}。请先到「MCP 服务」中启用服务并显式分配给 Hermes 端点后再选择。
              </Text>
            </View>
          )}
          {(mcpServers.length > 0 || unavailableMcpCount > 0) && (
            <View style={styles.profileChipRow}>
              {mcpServers.length > 0 && <>
                <Pressable
                  testID="pcc-hermes-mcp-bulk-all"
                  accessibilityRole="button"
                  onPress={() => onChangeHermesMcpIds(mcpServers.map((s) => s.serverId))}
                  style={[
                    styles.smallBtn,
                    { borderColor: derived.borderStrong, backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <Text style={[styles.smallBtnText, { color: theme.colors.foreground }]}>全选已授权</Text>
                </Pressable>
                <Pressable
                  testID="pcc-hermes-mcp-bulk-ready"
                  accessibilityRole="button"
                  onPress={() =>
                    onChangeHermesMcpIds(
                      mcpServers.filter((s) => s.status === "ready").map((s) => s.serverId),
                    )
                  }
                  style={[
                    styles.smallBtn,
                    { borderColor: derived.borderStrong, backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <Text style={[styles.smallBtnText, { color: theme.colors.foreground }]}>仅健康服务</Text>
                </Pressable>
              </>}
              <Pressable
                testID="pcc-hermes-mcp-bulk-none"
                accessibilityRole="button"
                onPress={() => onChangeHermesMcpIds([])}
                style={[
                  styles.smallBtn,
                  { borderColor: derived.borderStrong, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Text style={[styles.smallBtnText, { color: theme.colors.foreground }]}>全不选</Text>
              </Pressable>
            </View>
          )}
          {mcpServers.length > 0 && (
            <>
              <View style={[styles.roleList, { borderColor: derived.borderSubtle }]}>
                {mcpServers.map((srv, idx) => {
                  const checked = selectedMcpSet.has(srv.serverId);
                  const mcpStatusMeta = getMcpStatusMeta(srv.status);
                  const isLast = idx === mcpServers.length - 1;
                  return (
                    <Pressable
                      key={srv.serverId}
                      testID={`pcc-hermes-mcp-row-${srv.serverId}`}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked }}
                      onPress={() => {
                        const next = new Set(selectedMcpSet);
                        if (checked) next.delete(srv.serverId);
                        else next.add(srv.serverId);
                        onChangeHermesMcpIds(Array.from(next));
                      }}
                      style={({ pressed }) => [
                        styles.mcpRow,
                        {
                          backgroundColor: checked ? derived.surfaceSelected : theme.colors.surface1,
                          borderBottomColor: derived.borderSubtle,
                          borderBottomWidth: isLast ? 0 : 1,
                          opacity: pressed ? 0.82 : 1,
                        },
                      ]}
                    >
                      <View style={styles.mcpLeft}>
                        <Icon
                          name={checked ? "CheckSquare" : "Square"}
                          size={15}
                          color={checked ? theme.colors.accent : theme.colors.foregroundMuted}
                        />
                        <View style={styles.roleModelMain}>
                          <View style={styles.nameRow}>
                            <Text numberOfLines={1} style={[styles.roleModelId, { color: theme.colors.foreground }]}>
                              {srv.name}
                            </Text>
                            <Text
                              style={[
                                styles.monoTag,
                                { backgroundColor: theme.colors.surface2, color: theme.colors.foregroundMuted },
                              ]}
                            >
                              {srv.transport}
                            </Text>
                          </View>
                          <Text numberOfLines={1} style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
                            {srv.url || srv.command || `${srv.toolCount} 个工具`}
                          </Text>
                        </View>
                      </View>
                      <StatusPill theme={theme} label={mcpStatusMeta.label} tone={mcpStatusMeta.tone} />
                    </Pressable>
                  );
                })}
              </View>

              {unauthorizedMcpCount > 0 && (
                <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
                  另有 {unauthorizedMcpCount} 个 MCP 服务未启用、待补凭据或未分配给 Hermes 端点；如需使用请先前往「MCP 服务」分配授权。
                </Text>
              )}
            </>
          )}
        </View>
      )}

      {/* 6. 高级配置与只读受管目录（可折叠，纯只读展示绝不写入） */}
      <View
        style={[
          styles.card,
          {
            padding: 0,
            gap: 0,
            backgroundColor: theme.colors.surface1,
            borderColor: derived.borderSubtle,
            overflow: "hidden",
          },
        ]}
      >
        <Pressable
          testID={`pcc-takeover-adv-toggle-${target.targetId}`}
          accessibilityRole="button"
          accessibilityState={{ expanded: advancedOpen }}
          onPress={() => setAdvancedOpen((prev) => !prev)}
          style={styles.advHeader}
        >
          <View style={styles.nameRow}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              高级信息与受管文件（只读）
            </Text>
            <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
              {target.files.length} 个文件
            </Text>
          </View>
          <Icon
            name={advancedOpen ? "ChevronUp" : "ChevronDown"}
            size={14}
            color={theme.colors.foregroundMuted}
          />
        </Pressable>

        {advancedOpen && (
          <View style={[styles.advBody, { borderTopColor: derived.borderSubtle }]}>
            <View style={styles.kvGrid}>
              <View
                style={[
                  styles.kvItem,
                  { backgroundColor: theme.colors.surface2, borderColor: derived.borderSubtle },
                ]}
              >
                <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>本地网关端点</Text>
                <Text selectable style={[styles.roleModelId, { color: theme.colors.foreground }]}>
                  {gatewayUrl}
                </Text>
              </View>
              <View
                style={[
                  styles.kvItem,
                  { backgroundColor: theme.colors.surface2, borderColor: derived.borderSubtle },
                ]}
              >
                <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>本机 CLI 探测</Text>
                <Text numberOfLines={2} style={[styles.metaText, { color: theme.colors.foreground }]}>
                  {binaryView.detail}
                  {binaryView.installHint ? `（${binaryView.installHint}）` : ""}
                </Text>
              </View>
              {target.files.map((file, idx) => (
                <View
                  key={file.path}
                  style={[
                    styles.kvItem,
                    { backgroundColor: theme.colors.surface2, borderColor: derived.borderSubtle },
                  ]}
                >
                  <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
                    受管文件 {idx + 1}（{file.existed ? "已存在" : "接管时按需创建"}）
                  </Text>
                  <Text selectable style={[styles.roleKey, { color: theme.colors.foreground }]}>
                    {file.path}
                  </Text>
                </View>
              ))}
            </View>

            {target.parseErrors.length > 0 && (
              <View
                style={[
                  styles.noticeBox,
                  { backgroundColor: derived.tintDanger, borderColor: theme.colors.statusDanger },
                ]}
              >
                <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
                <Text style={[styles.noticeText, { color: theme.colors.statusDanger }]}>
                  解析错误：{target.parseErrors.map((e) => `${e.filePath}: ${e.message}`).join("；")}
                </Text>
              </View>
            )}

            {target.magpieRefs.length > 0 && (
              <View
                style={[
                  styles.noticeBox,
                  { backgroundColor: derived.tintWarning, borderColor: theme.colors.statusWarning },
                ]}
              >
                <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                <Text style={[styles.noticeText, { color: theme.colors.statusWarning }]}>
                  检测到 {target.magpieRefs.length} 处 Magpie 引用（
                  {target.magpieRefs.map((r) => `${r.dimension}:${r.location}`).join("、")}）
                </Text>
              </View>
            )}

            {target.notes.length > 0 && (
              <View style={{ gap: 4 }}>
                {target.notes.map((note, idx) => (
                  <Text key={idx} style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
                    • {note}
                  </Text>
                ))}
              </View>
            )}
          </View>
        )}
      </View>
    </View>
  );
}
