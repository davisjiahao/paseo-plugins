import { useMemo, useState } from "react"; // 引入卡片悬停与元数据明细展开本地状态
import { Platform, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native"; // 引入纯 RN 布局与交互原语
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 宿主主题类型
import { Icon } from "@getpaseo/plugin/client/ui"; // 引入宿主 Lucide 图标组件
import { IconActionButton, StatusPill } from "../../shell/primitives"; // 复用 T01 无重描边状态胶囊与安静图标按钮
import { derivePccTheme, getProtocolAccent } from "../../shell/theme-derive"; // 复用 T01 亮/暗派生引擎与协议 3px 色条
import {
  getAccountStateMeta,
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
} from "../../shell/tokens"; // 复用全站设计 Token 与中文状态字典
import {
  formatCredentialModeLabel,
  formatModelMetadataSummary,
  formatPathModeLabel,
  formatProtocolLabel,
} from "./providerPresetHelpers"; // 复用协议/路径/鉴权及完整元数据明细格式化
import { formatCompactModelMetadata, type AccountView } from "./providers-grouping"; // 引入去噪紧凑元数据摘要
import { extractDomainLabel } from "./providers-helpers"; // 复用安全域名提取

// 改动原因：T02 抽离去噪上游账号卡片 AccountCard；业务背景：左侧 3px 协议色条 + 极淡边线 + 单行模型芯片 + 去「未提供」噪音摘要 + 轻底栏操作（严格保留 pcc-account-* testID 与 E2E 启停/补全凭据契约）；影响范围：client/tabs/providers/

const MONO_FONT_FAMILY = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

export interface AccountProbeResult { // 最近一次单账号探测缓存
  readonly ok: boolean;
  readonly message: string;
  readonly latencyMs: number;
}

export interface AccountCardProps { // 去噪账号卡外部属性
  readonly theme: PluginTheme;
  readonly account: AccountView;
  readonly grouped?: boolean; // 是否处于厂商分组视图（平铺视图会展示域名标签）
  readonly vendorDisplayName?: string; // 所属厂商组显示名
  readonly probeResult?: AccountProbeResult; // 最近一次探测结果
  readonly compactDensity?: boolean; // 3 列宽屏高密度微调内边距
  readonly style?: StyleProp<ViewStyle>;
  readonly onToggleEnabled: (account: AccountView) => void;
  readonly onProbe: (account: AccountView) => void;
  readonly onEdit: (account: AccountView) => void;
  readonly onDelete: (account: AccountView) => void;
}

export function AccountCard({
  theme,
  account,
  grouped = true,
  probeResult,
  compactDensity = false,
  style,
  onToggleEnabled,
  onProbe,
  onEdit,
  onDelete,
}: AccountCardProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const [hovered, setHovered] = useState(false);
  const [detailsExpanded, setDetailsExpanded] = useState(false);

  const cooldownSec =
    account.state === "cooldown" && typeof account.cooldownUntil === "number" && account.cooldownUntil > Date.now()
      ? Math.ceil((account.cooldownUntil - Date.now()) / 1_000)
      : undefined;
  const stateMeta = getAccountStateMeta(account.state, cooldownSec, account.needsCredentials);
  const protocolAccent = getProtocolAccent(
    derived,
    account.protocol === "gemini" ? "gemini_native" : account.protocol,
  );
  const protocolBadgeText =
    account.authType === "oauth"
      ? `OAuth · ${account.oauthProvider ?? "OAuth"}`
      : formatProtocolLabel(account.protocol);

  const domain = useMemo(() => extractDomainLabel(account.baseUrl), [account.baseUrl]);
  const visibleModels = useMemo(() => account.models.slice(0, 2), [account.models]);
  const overflowModelCount = Math.max(0, account.models.length - visibleModels.length);
  const compactMeta = useMemo(
    () => formatCompactModelMetadata(account.modelMetadata),
    [account.modelMetadata],
  );
  const hasMetadataEntries = Boolean(account.modelMetadata && account.modelMetadata.length > 0);
  const fullMetaSummary = useMemo(
    () => (detailsExpanded && hasMetadataEntries ? formatModelMetadataSummary(account.modelMetadata!) : ""),
    [account.modelMetadata, detailsExpanded, hasMetadataEntries],
  );

  const toggleDisabled = Boolean(account.needsCredentials);
  const isEnabled = !account.disabled;
  const toggleActionLabel = account.disabled ? "启用" : "禁用";
  const webToggleTitleProp = Platform.OS === "web" ? { title: toggleActionLabel } : undefined;

  return (
    <Pressable
      testID={`pcc-account-row-${account.accountId}`}
      accessible={false}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={[
        cardStyles.card,
        {
          backgroundColor: derived.surfaceCard,
          borderColor: hovered ? derived.borderStrong : derived.borderSubtle,
        },
        style,
      ]}
    >
      {/* 左侧 3px 协议色条 */}
      <View style={[cardStyles.protocolStrip, { backgroundColor: protocolAccent.bar }]} />

      {/* 卡片主体 */}
      <View style={[cardStyles.body, compactDensity && cardStyles.bodyCompact]}>
        {/* 顶部行：协议柔和胶囊 + 状态胶囊 + 右上角紧凑开关（兼容 E2E button name="启用"/"禁用"） */}
        <View style={cardStyles.topRow}>
          <View style={cardStyles.topLeft}>
            <View style={[cardStyles.protoBadge, { backgroundColor: protocolAccent.bg }]}>
              <Text numberOfLines={1} style={[cardStyles.protoBadgeText, { color: protocolAccent.fg }]}>
                {protocolBadgeText}
              </Text>
            </View>
            <StatusPill
              testID={`pcc-account-status-${account.accountId}`}
              theme={theme}
              label={stateMeta.label}
              tone={stateMeta.tone}
              showDot
              size="sm"
            />
          </View>

          <Pressable
            testID={`pcc-account-toggle-${account.accountId}`}
            accessibilityRole="button"
            accessibilityLabel={toggleActionLabel}
            accessibilityState={{ disabled: toggleDisabled, checked: isEnabled }}
            disabled={toggleDisabled}
            onPress={() => {
              if (toggleDisabled) return;
              onToggleEnabled(account);
            }}
            {...webToggleTitleProp}
            style={({ pressed }) => [
              cardStyles.toggleTrack,
              {
                backgroundColor: isEnabled ? theme.colors.accent : derived.borderStrong,
                justifyContent: isEnabled ? "flex-end" : "flex-start",
                opacity: toggleDisabled ? 0.42 : pressed ? 0.8 : 1,
              },
            ]}
          >
            <View
              style={[
                cardStyles.toggleThumb,
                {
                  backgroundColor: isEnabled ? theme.colors.accentForeground : theme.colors.surface1,
                },
              ]}
            />
          </Pressable>
        </View>

        {/* 账号名称与脱敏凭据行：始终保留独立 acct.label 文本节点以稳定支撑识别与 E2E 检索 */}
        <View style={cardStyles.identityRow}>
          <Text numberOfLines={1} style={[cardStyles.accountLabel, { color: theme.colors.foreground }]}>
            {account.label}
          </Text>
          {!grouped && domain ? (
            <Text numberOfLines={1} style={[cardStyles.domainText, { color: theme.colors.foregroundMuted }]}>
              {domain}
            </Text>
          ) : null}
        </View>

        <View style={cardStyles.credRow}>
          <Text numberOfLines={1} style={[cardStyles.credSecret, { color: theme.colors.foreground }]}>
            {account.maskedSecret}
          </Text>
          <Text style={[cardStyles.sepDot, { color: theme.colors.foregroundMuted }]}>·</Text>
          <Text style={[cardStyles.credMeta, { color: theme.colors.foregroundMuted }]}>
            Epoch {account.credentialEpoch}
          </Text>
          {account.models.length > 0 ? (
            <>
              <Text style={[cardStyles.sepDot, { color: theme.colors.foregroundMuted }]}>·</Text>
              <Text style={[cardStyles.credMeta, { color: theme.colors.foregroundMuted }]}>
                {account.models.length} 个模型
              </Text>
            </>
          ) : null}
          {account.pathMode === "base-relative" ? (
            <View
              testID={`pcc-account-pathmode-${account.accountId}`}
              style={[cardStyles.miniTag, { backgroundColor: theme.colors.surface2 }]}
            >
              <Text style={[cardStyles.miniTagText, { color: theme.colors.foregroundMuted }]}>
                {formatPathModeLabel(account.pathMode)}
              </Text>
            </View>
          ) : null}
          {account.credentialMode && account.credentialMode !== "protocol-default" ? (
            <View
              testID={`pcc-account-credmode-${account.accountId}`}
              style={[cardStyles.miniTag, { backgroundColor: theme.colors.surface2 }]}
            >
              <Text style={[cardStyles.miniTagText, { color: theme.colors.foregroundMuted }]}>
                {formatCredentialModeLabel(account.credentialMode)}
              </Text>
            </View>
          ) : null}
        </View>

        {/* 模型芯片行：最多 2 个芯片 + +N 溢出徽标，单行截断保齐平 */}
        {account.models.length > 0 ? (
          <View style={cardStyles.modelsRow}>
            {visibleModels.map((modelId) => (
              <View
                key={modelId}
                style={[cardStyles.modelChip, { backgroundColor: theme.colors.surface2 }]}
              >
                <Text numberOfLines={1} style={[cardStyles.modelChipText, { color: theme.colors.foreground }]}>
                  {modelId}
                </Text>
              </View>
            ))}
            {overflowModelCount > 0 ? (
              <View style={[cardStyles.modelMoreChip, { backgroundColor: derived.tintAccent }]}>
                <Text style={[cardStyles.modelMoreText, { color: theme.colors.accent }]}>
                  +{overflowModelCount}
                </Text>
              </View>
            ) : null}
          </View>
        ) : (
          <Text numberOfLines={1} style={[cardStyles.emptyModelsText, { color: theme.colors.foregroundMuted }]}>
            0 个显式模型 · 按需透传
          </Text>
        )}

        {/* 去噪元数据摘要 + 可展开完整明细 */}
        {hasMetadataEntries ? (
          <View testID={`pcc-account-metadata-${account.accountId}`} style={cardStyles.metaBlock}>
            <View style={cardStyles.metaSummaryRow}>
              <Text
                numberOfLines={1}
                style={[cardStyles.metaSummaryText, { color: theme.colors.foregroundMuted }]}
              >
                {compactMeta ?? "已记录模型元数据"}
              </Text>
              <Pressable
                testID={`pcc-account-meta-toggle-${account.accountId}`}
                accessibilityRole="button"
                accessibilityState={{ expanded: detailsExpanded }}
                onPress={() => setDetailsExpanded((prev) => !prev)}
                style={cardStyles.metaTrigger}
              >
                <Text style={[cardStyles.metaTriggerText, { color: theme.colors.foregroundMuted }]}>
                  {detailsExpanded ? "收起 ▴" : "详情 ▾"}
                </Text>
              </Pressable>
            </View>
            {detailsExpanded ? (
              <View
                style={[
                  cardStyles.metaDetailBox,
                  { backgroundColor: theme.colors.surface0, borderColor: derived.borderSubtle },
                ]}
              >
                <Text style={[cardStyles.metaDetailText, { color: theme.colors.foregroundMuted }]}>
                  {fullMetaSummary}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* 内联探测结果柔和 tint 条 */}
        {probeResult ? (
          <View
            testID={`pcc-account-probe-${account.accountId}`}
            style={[
              cardStyles.probeBanner,
              { backgroundColor: probeResult.ok ? derived.tintSuccess : derived.tintDanger },
            ]}
          >
            <Icon
              name={probeResult.ok ? "CheckCircle2" : "AlertCircle"}
              size={12}
              color={probeResult.ok ? theme.colors.statusSuccess : theme.colors.statusDanger}
            />
            <Text
              numberOfLines={2}
              style={[
                cardStyles.probeText,
                { color: probeResult.ok ? theme.colors.statusSuccess : theme.colors.statusDanger },
              ]}
            >
              {probeResult.ok ? "探测正常" : "探测失败"}（{probeResult.latencyMs}ms）· {probeResult.message}
            </Text>
          </View>
        ) : null}
      </View>

      {/* 底部动作栏：轻顶分隔线，左主/次动作（探测或补全凭据）+ 右安静图标动作（编辑/删除） */}
      <View
        style={[
          cardStyles.footer,
          compactDensity && cardStyles.footerCompact,
          {
            borderTopColor: derived.borderSubtle,
            backgroundColor: hovered ? derived.surfaceHover : "transparent",
          },
        ]}
      >
        <View style={cardStyles.footerLeft}>
          {account.needsCredentials && account.authType === "api_key" ? (
            <Pressable
              testID={`pcc-account-complete-cred-${account.accountId}`}
              accessibilityRole="button"
              onPress={() => onEdit(account)}
              style={({ pressed }) => [
                cardStyles.probeBtn,
                {
                  backgroundColor: derived.tintWarning,
                  opacity: pressed ? 0.8 : 1,
                },
              ]}
            >
              <Icon name="KeyRound" size={12} color={theme.colors.statusWarning} />
              <Text style={[cardStyles.probeBtnText, { color: theme.colors.statusWarning }]}>补全凭据</Text>
            </Pressable>
          ) : (
            <Pressable
              testID={`pcc-account-test-${account.accountId}`}
              accessibilityRole="button"
              onPress={() => onProbe(account)}
              style={({ pressed }) => [
                cardStyles.probeBtn,
                {
                  backgroundColor: hovered ? derived.tintAccent : theme.colors.surface2,
                  opacity: pressed ? 0.8 : 1,
                },
              ]}
            >
              <Icon
                name="Activity"
                size={12}
                color={hovered ? theme.colors.accent : theme.colors.foregroundMuted}
              />
              <Text
                style={[
                  cardStyles.probeBtnText,
                  { color: hovered ? theme.colors.accent : theme.colors.foreground },
                ]}
              >
                探测
              </Text>
            </Pressable>
          )}
        </View>

        <View style={cardStyles.footerIcons}>
          {account.authType === "api_key" ? (
            <IconActionButton
              testID={`pcc-account-edit-${account.accountId}`}
              theme={theme}
              icon="Pencil"
              size={13}
              title="编辑账号"
              accessibilityLabel={`编辑账号 ${account.label}`}
              onPress={() => onEdit(account)}
            />
          ) : null}
          <IconActionButton
            testID={`pcc-account-delete-${account.accountId}`}
            theme={theme}
            icon="Trash2"
            tone="danger"
            size={13}
            title="删除账号"
            accessibilityLabel={`删除账号 ${account.label}`}
            onPress={() => onDelete(account)}
          />
        </View>
      </View>
    </Pressable>
  );
}

const cardStyles = StyleSheet.create({
  card: {
    position: "relative",
    borderRadius: PCC_RADIUS.card - 1,
    borderWidth: 1,
    overflow: "hidden",
    flexDirection: "column",
  },
  protocolStrip: {
    position: "absolute",
    left: 0,
    top: 0,
    bottom: 0,
    width: 3,
  },
  body: {
    paddingTop: 11,
    paddingRight: 13,
    paddingBottom: 10,
    paddingLeft: 15,
    gap: 6,
    flex: 1,
  },
  bodyCompact: {
    paddingTop: 10,
    paddingRight: 11,
    paddingBottom: 9,
    paddingLeft: 13,
    gap: 5,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
  },
  topLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
    minWidth: 0,
  },
  protoBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    maxWidth: 160,
  },
  protoBadgeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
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
  identityRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    minWidth: 0,
  },
  accountLabel: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    flexShrink: 1,
  },
  domainText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: MONO_FONT_FAMILY,
    flexShrink: 1,
  },
  credRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 5,
  },
  credSecret: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.medium,
    fontFamily: MONO_FONT_FAMILY,
  },
  sepDot: {
    fontSize: PCC_FONT_SIZE.caption,
  },
  credMeta: {
    fontSize: PCC_FONT_SIZE.caption,
  },
  miniTag: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
  },
  miniTagText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  modelsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    overflow: "hidden",
  },
  modelChip: {
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 5,
    maxWidth: 160,
    flexShrink: 1,
  },
  modelChipText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.medium,
    fontFamily: MONO_FONT_FAMILY,
  },
  modelMoreChip: {
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: 5,
    flexShrink: 0,
  },
  modelMoreText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  emptyModelsText: {
    fontSize: PCC_FONT_SIZE.caption,
  },
  metaBlock: {
    gap: 5,
  },
  metaSummaryRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  metaSummaryText: {
    fontSize: PCC_FONT_SIZE.caption,
    flex: 1,
  },
  metaTrigger: {
    paddingHorizontal: 4,
    paddingVertical: 1,
    flexShrink: 0,
  },
  metaTriggerText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  metaDetailBox: {
    borderRadius: 6,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  metaDetailText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  probeBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  probeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.medium,
    flex: 1,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingLeft: 14,
    paddingVertical: 6,
    borderTopWidth: 1,
  },
  footerCompact: {
    paddingHorizontal: 8,
    paddingLeft: 12,
    paddingVertical: 5,
  },
  footerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  probeBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 24,
    paddingHorizontal: 9,
    borderRadius: 6,
  },
  probeBtnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  footerIcons: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
});
