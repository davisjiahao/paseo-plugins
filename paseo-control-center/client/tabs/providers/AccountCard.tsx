import { useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ProviderQuotaView } from "../../../shared/rpc";
import { IconActionButton, StatusPill } from "../../shell/primitives";
import { derivePccTheme, getProtocolAccent, getToneTint } from "../../shell/theme-derive";
import {
  getAccountStateMeta,
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  type SemanticTone,
} from "../../shell/tokens";
import { AccountQuotaSection } from "./AccountQuotaSection";
import {
  formatCredentialModeLabel,
  formatModelMetadataSummary,
  formatPathModeLabel,
  formatProtocolLabel,
} from "./providerPresetHelpers";
import {
  formatCompactModelMetadata,
  type AccountView,
  type AggregatedAccountCard,
} from "./providers-grouping";
import { extractDomainLabel } from "./providers-helpers";

// 改动原因：重构 AccountCard 为「账号主卡 + 剩余额度区 + 独立协议通道行 + 渐进展开模型详情」；业务背景：消除同账号多协议重复大卡，严格保留 pcc-account-* testID 与协议通道独立启停/探测/补全凭据契约；影响范围：client/tabs/providers/

const MONO_FONT_FAMILY = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

export interface AccountProbeResult {
  readonly ok: boolean;
  readonly message: string;
  readonly latencyMs: number;
}

export interface AccountCardProps {
  readonly theme: PluginTheme;
  readonly card: AggregatedAccountCard;
  readonly grouped?: boolean;
  readonly probeResults: Readonly<Record<string, AccountProbeResult>>;
  readonly quota?: ProviderQuotaView;
  readonly quotaLoading?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly onRefreshQuota: (card: AggregatedAccountCard) => void;
  readonly onToggleEnabled: (account: AccountView) => void;
  readonly onProbe: (account: AccountView) => void;
  readonly onEdit: (card: AggregatedAccountCard, member?: AccountView) => void;
  readonly onDelete: (card: AggregatedAccountCard) => void;
}

function resolveAggregatedHeaderStatus(card: AggregatedAccountCard): { label: string; tone: SemanticTone } {
  if (card.members.length === 1) {
    const only = card.primary;
    const cooldownSec =
      only.state === "cooldown" && typeof only.cooldownUntil === "number" && only.cooldownUntil > Date.now()
        ? Math.ceil((only.cooldownUntil - Date.now()) / 1_000)
        : undefined;
    return getAccountStateMeta(only.state, cooldownSec, only.needsCredentials);
  }
  if (card.attentionCount === 0) return { label: "正常", tone: "success" };
  if (card.healthyCount === 0) {
    const hasMissingCred = card.members.some((m) => m.needsCredentials);
    if (hasMissingCred) return { label: "待补凭据", tone: "warning" };
    const hasExpired = card.members.some((m) => m.state === "auth_expired");
    if (hasExpired) return { label: "凭据过期", tone: "danger" };
    const hasCooldown = card.members.some((m) => m.state === "cooldown");
    if (hasCooldown) return { label: "冷却中", tone: "warning" };
    return { label: "已禁用", tone: "muted" };
  }
  return { label: `${card.healthyCount}/${card.members.length} 正常`, tone: "warning" };
}

function formatChannelModelsSummary(member: AccountView): string {
  if (member.models.length === 0) return "0 个显式模型 · 按需透传";
  const shown = member.models.slice(0, 2).join(" · ");
  const rest = member.models.length - 2;
  return rest > 0 ? `${shown} +${rest}` : shown;
}

export function AccountCard({
  theme,
  card,
  grouped = true,
  probeResults,
  quota,
  quotaLoading = false,
  style,
  onRefreshQuota,
  onToggleEnabled,
  onProbe,
  onEdit,
  onDelete,
}: AccountCardProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const [hovered, setHovered] = useState(false);
  const [detailsExpanded, setDetailsExpanded] = useState(false);

  const primary = card.primary;
  const headerStatus = useMemo(() => resolveAggregatedHeaderStatus(card), [card]);
  const domain = useMemo(() => extractDomainLabel(card.baseUrl), [card.baseUrl]);
  const visibleModels = useMemo(() => card.models.slice(0, 2), [card.models]);
  const overflowModelCount = Math.max(0, card.models.length - visibleModels.length);
  const compactMeta = useMemo(
    () => formatCompactModelMetadata(card.modelMetadata),
    [card.modelMetadata],
  );
  const hasMetadataEntries = card.modelMetadata.length > 0;
  const fullMetaSummary = useMemo(
    () => (detailsExpanded && hasMetadataEntries ? formatModelMetadataSummary(card.modelMetadata) : ""),
    [card.modelMetadata, detailsExpanded, hasMetadataEntries],
  );
  const showCardBottom = card.models.length > 0 || hasMetadataEntries || card.members.length > 1;
  const authLabel =
    card.authType === "oauth" ? `OAuth · ${card.oauthProvider ?? "OAuth"}` : "API Key";

  const activeProbes = useMemo(
    () =>
      card.members
        .map((member) => ({ member, result: probeResults[member.accountId] }))
        .filter((entry): entry is { member: AccountView; result: AccountProbeResult } => Boolean(entry.result)),
    [card.members, probeResults],
  );

  return (
    <Pressable
      testID={`pcc-account-row-${primary.accountId}`}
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
      {/* 1. 账号头部：主名、状态胶囊、脱敏密钥/鉴权摘要、右上角统一编辑与删除 */}
      <View style={cardStyles.head}>
        <View style={cardStyles.headMain}>
          <View style={cardStyles.titleRow}>
            <Text numberOfLines={1} style={[cardStyles.accountLabel, { color: theme.colors.foreground }]}>
              {card.label}
            </Text>
            <StatusPill
              testID={`pcc-account-status-${primary.accountId}`}
              theme={theme}
              label={headerStatus.label}
              tone={headerStatus.tone}
              showDot
              size="sm"
            />
          </View>

          <View style={cardStyles.metaRow}>
            <Text numberOfLines={1} style={[cardStyles.credSecret, { color: theme.colors.foreground }]}>
              {card.maskedSecret}
            </Text>
            <Text style={[cardStyles.sepDot, { color: theme.colors.foregroundMuted }]}>·</Text>
            <Text style={[cardStyles.metaText, { color: theme.colors.foregroundMuted }]}>{authLabel}</Text>
            <Text style={[cardStyles.sepDot, { color: theme.colors.foregroundMuted }]}>·</Text>
            <Text style={[cardStyles.metaText, { color: theme.colors.foregroundMuted }]}>
              {card.models.length > 0 ? `${card.models.length} 个模型` : "按需透传模型"}
            </Text>
            {!grouped && domain ? (
              <>
                <Text style={[cardStyles.sepDot, { color: theme.colors.foregroundMuted }]}>·</Text>
                <Text numberOfLines={1} style={[cardStyles.domainText, { color: theme.colors.foregroundMuted }]}>
                  {domain}
                </Text>
              </>
            ) : null}
            {primary.pathMode === "base-relative" ? (
              <View
                testID={`pcc-account-pathmode-${primary.accountId}`}
                style={[cardStyles.miniTag, { backgroundColor: theme.colors.surface2 }]}
              >
                <Text style={[cardStyles.miniTagText, { color: theme.colors.foregroundMuted }]}>
                  {formatPathModeLabel(primary.pathMode)}
                </Text>
              </View>
            ) : null}
            {primary.credentialMode && primary.credentialMode !== "protocol-default" ? (
              <View
                testID={`pcc-account-credmode-${primary.accountId}`}
                style={[cardStyles.miniTag, { backgroundColor: theme.colors.surface2 }]}
              >
                <Text style={[cardStyles.miniTagText, { color: theme.colors.foregroundMuted }]}>
                  {formatCredentialModeLabel(primary.credentialMode)}
                </Text>
              </View>
            ) : null}
          </View>
        </View>

        <View style={cardStyles.headActions}>
          {card.authType === "api_key" ? (
            <IconActionButton
              testID={`pcc-account-edit-${primary.accountId}`}
              theme={theme}
              icon="Pencil"
              size={13}
              title="编辑账号"
              accessibilityLabel={`编辑账号 ${card.label}`}
              onPress={() => onEdit(card)}
            />
          ) : null}
          <IconActionButton
            testID={`pcc-account-delete-${primary.accountId}`}
            theme={theme}
            icon="Trash2"
            tone="danger"
            size={13}
            title="删除账号"
            accessibilityLabel={`删除账号 ${card.label}`}
            onPress={() => onDelete(card)}
          />
        </View>
      </View>

      {/* 2. 剩余额度 / 账户余额区 */}
      <View style={cardStyles.quotaWrap}>
        <AccountQuotaSection
          theme={theme}
          accountId={primary.accountId}
          accountLabel={card.label}
          quota={quota}
          loading={quotaLoading}
          onRefresh={() => onRefreshQuota(card)}
        />
      </View>

      {/* 3. 内联探测反馈条（按通道分别展示） */}
      {activeProbes.map(({ member, result }) => (
        <View
          key={`probe-${member.accountId}`}
          testID={`pcc-account-probe-${member.accountId}`}
          style={[
            cardStyles.probeBanner,
            { backgroundColor: result.ok ? derived.tintSuccess : derived.tintDanger },
          ]}
        >
          <Icon
            name={result.ok ? "CheckCircle2" : "AlertCircle"}
            size={12}
            color={result.ok ? theme.colors.statusSuccess : theme.colors.statusDanger}
          />
          <Text
            numberOfLines={2}
            style={[
              cardStyles.probeText,
              { color: result.ok ? theme.colors.statusSuccess : theme.colors.statusDanger },
            ]}
          >
            {formatProtocolLabel(member.protocol)} {result.ok ? "探测正常" : "探测失败"}（{result.latencyMs}ms）·{" "}
            {result.message}
          </Text>
        </View>
      ))}

      {/* 4. 协议通道行：每条底层账号独立探测/补全凭据/启停，长协议名可换行不溢出 */}
      <View style={[cardStyles.protocolsSection, { borderTopColor: derived.borderSubtle }]}>
        {card.members.map((member, idx) => {
          const protocolAccent = getProtocolAccent(
            derived,
            member.protocol === "gemini" ? "gemini_native" : member.protocol,
          );
          const protoLabel =
            member.authType === "oauth"
              ? `${formatProtocolLabel(member.protocol)} · OAuth`
              : formatProtocolLabel(member.protocol);
          const cooldownSec =
            member.state === "cooldown" && typeof member.cooldownUntil === "number" && member.cooldownUntil > Date.now()
              ? Math.ceil((member.cooldownUntil - Date.now()) / 1_000)
              : undefined;
          const memberStateMeta = getAccountStateMeta(member.state, cooldownSec, member.needsCredentials);
          const memberTint = getToneTint(derived, memberStateMeta.tone);
          const toggleDisabled = Boolean(member.needsCredentials);
          const isEnabled = !member.disabled;
          // 协议作用域已由 testID 提供；无障碍名称保持旧版精确“启用/禁用”E2E 契约（RNW Pressable 不输出 raw title）
          const toggleActionLabel = member.disabled ? "启用" : "禁用";

          return (
            <View
              key={member.accountId}
              testID={`pcc-account-protocol-${member.accountId}`}
              style={[
                cardStyles.protocolRow,
                idx > 0 && { borderTopWidth: 1, borderTopColor: derived.borderSubtle },
                member.disabled && cardStyles.protocolRowDisabled,
              ]}
            >
              <View style={cardStyles.protocolMain}>
                <View style={cardStyles.protocolIdentity}>
                  <View style={[cardStyles.protocolDot, { backgroundColor: protocolAccent.bar }]} />
                  <Text style={[cardStyles.protocolName, { color: theme.colors.foreground }]}>
                    {protoLabel}
                  </Text>
                  <View style={cardStyles.protocolStatusWrap}>
                    <View style={[cardStyles.statusDot, { backgroundColor: memberTint.dot }]} />
                    <Text style={[cardStyles.protocolStatusText, { color: memberTint.fg }]}>
                      {memberStateMeta.label}
                    </Text>
                  </View>
                </View>

                <Text
                  numberOfLines={1}
                  style={[cardStyles.protocolModels, { color: theme.colors.foregroundMuted }]}
                >
                  {formatChannelModelsSummary(member)}
                </Text>
              </View>

              <View style={cardStyles.protocolActions}>
                {member.needsCredentials && member.authType === "api_key" ? (
                  <Pressable
                    testID={`pcc-account-complete-cred-${member.accountId}`}
                    accessibilityRole="button"
                    accessibilityLabel="补全凭据"
                    onPress={() => onEdit(card, member)}
                    style={({ pressed }) => [
                      cardStyles.channelActionBtn,
                      { backgroundColor: derived.tintWarning, opacity: pressed ? 0.8 : 1 },
                    ]}
                  >
                    <Icon name="KeyRound" size={11} color={theme.colors.statusWarning} />
                    <Text style={[cardStyles.channelActionText, { color: theme.colors.statusWarning }]}>
                      补全凭据
                    </Text>
                  </Pressable>
                ) : (
                  <Pressable
                    testID={`pcc-account-test-${member.accountId}`}
                    accessibilityRole="button"
                    accessibilityLabel={`探测 ${card.label} ${protoLabel}`}
                    onPress={() => onProbe(member)}
                    style={({ pressed }) => [
                      cardStyles.channelActionBtn,
                      {
                        backgroundColor: pressed ? derived.tintAccent : "transparent",
                        opacity: pressed ? 0.8 : 1,
                      },
                    ]}
                  >
                    <Icon name="Activity" size={12} color={theme.colors.foregroundMuted} />
                    <Text style={[cardStyles.channelActionText, { color: theme.colors.foregroundMuted }]}>
                      探测
                    </Text>
                  </Pressable>
                )}

                <Pressable
                  testID={`pcc-account-toggle-${member.accountId}`}
                  accessibilityRole="button"
                  accessibilityLabel={toggleActionLabel}
                  accessibilityState={{ disabled: toggleDisabled, checked: isEnabled }}
                  disabled={toggleDisabled}
                  onPress={() => {
                    if (toggleDisabled) return;
                    onToggleEnabled(member);
                  }}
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
            </View>
          );
        })}
      </View>

      {/* 5. 底部模型芯片 + 渐进展开模型/通道详情 */}
      {showCardBottom ? (
        <View
          style={[
            cardStyles.bottomSection,
            { borderTopColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
          ]}
        >
          <View style={cardStyles.bottomBar}>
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
              {hasMetadataEntries ? (
                <Text
                  testID={`pcc-account-metadata-${primary.accountId}`}
                  numberOfLines={1}
                  style={[cardStyles.metaInlineText, { color: theme.colors.foregroundMuted }]}
                >
                  {compactMeta ?? "已记录模型元数据"}
                </Text>
              ) : null}
            </View>

            <Pressable
              testID={`pcc-account-meta-toggle-${primary.accountId}`}
              accessibilityRole="button"
              accessibilityLabel={`${detailsExpanded ? "收起" : "展开"} ${card.label} 模型与通道详情`}
              accessibilityState={{ expanded: detailsExpanded }}
              onPress={() => setDetailsExpanded((prev) => !prev)}
              style={cardStyles.detailsTrigger}
            >
              <Text style={[cardStyles.detailsTriggerText, { color: theme.colors.foregroundMuted }]}>
                {detailsExpanded ? "收起详情" : "模型详情"}
              </Text>
              <Icon
                name={detailsExpanded ? "ChevronUp" : "ChevronDown"}
                size={12}
                color={theme.colors.foregroundMuted}
              />
            </Pressable>
          </View>

          {detailsExpanded ? (
            <View
              testID={`pcc-account-details-${primary.accountId}`}
              style={[cardStyles.detailsPanel, { borderTopColor: derived.borderSubtle }]}
            >
              {hasMetadataEntries ? (
                <Text style={[cardStyles.detailsText, { color: theme.colors.foregroundMuted }]}>
                  {fullMetaSummary}
                </Text>
              ) : null}
              {card.models.length > 2 ? (
                <Text style={[cardStyles.detailsText, { color: theme.colors.foregroundMuted }]}>
                  全部模型：{card.models.join(", ")}
                </Text>
              ) : null}
              <Text style={[cardStyles.detailsMono, { color: theme.colors.foregroundMuted }]}>
                底层协议账号 ID：{card.members.map((m) => `${formatProtocolLabel(m.protocol)}=${m.accountId}`).join(" · ")}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </Pressable>
  );
}

const cardStyles = StyleSheet.create({
  card: {
    borderRadius: PCC_RADIUS.card - 1,
    borderWidth: 1,
    overflow: "hidden",
    flexDirection: "column",
  },
  head: {
    paddingTop: 13,
    paddingRight: 13,
    paddingBottom: 10,
    paddingLeft: 15,
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
  },
  headMain: {
    flex: 1,
    minWidth: 0,
    gap: 5,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexWrap: "wrap",
    minWidth: 0,
  },
  accountLabel: {
    fontSize: PCC_FONT_SIZE.section,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    flexShrink: 1,
  },
  metaRow: {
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
  metaText: {
    fontSize: PCC_FONT_SIZE.caption,
  },
  domainText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: MONO_FONT_FAMILY,
    flexShrink: 1,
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
  headActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    flexShrink: 0,
  },
  quotaWrap: {
    paddingHorizontal: 15,
    paddingBottom: 11,
  },
  probeBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 15,
    paddingVertical: 7,
  },
  probeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.medium,
    flex: 1,
  },
  protocolsSection: {
    borderTopWidth: 1,
    paddingHorizontal: 15,
  },
  protocolRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingVertical: 9,
    minHeight: 40,
  },
  protocolRowDisabled: {
    opacity: 0.62,
  },
  protocolMain: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  protocolIdentity: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    minWidth: 0,
  },
  protocolDot: {
    width: 6,
    height: 6,
    borderRadius: 2,
    flexShrink: 0,
  },
  protocolName: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.medium,
    flexShrink: 1,
  },
  protocolStatusWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  statusDot: {
    width: 5,
    height: 5,
    borderRadius: PCC_RADIUS.badge,
  },
  protocolStatusText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  protocolModels: {
    fontSize: PCC_FONT_SIZE.micro,
    fontFamily: MONO_FONT_FAMILY,
    paddingLeft: 12,
  },
  protocolActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  channelActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 4,
    borderRadius: 5,
  },
  channelActionText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  toggleTrack: {
    width: 28,
    height: 16,
    borderRadius: PCC_RADIUS.badge,
    padding: 2,
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
  },
  toggleThumb: {
    width: 12,
    height: 12,
    borderRadius: PCC_RADIUS.badge,
  },
  bottomSection: {
    borderTopWidth: 1,
  },
  bottomBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 15,
    paddingVertical: 9,
  },
  modelsRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 5,
    flex: 1,
    minWidth: 0,
  },
  modelChip: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
    maxWidth: 150,
    flexShrink: 1,
  },
  modelChipText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.medium,
    fontFamily: MONO_FONT_FAMILY,
  },
  modelMoreChip: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
    flexShrink: 0,
  },
  modelMoreText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  metaInlineText: {
    fontSize: PCC_FONT_SIZE.micro,
    flexShrink: 1,
  },
  detailsTrigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingVertical: 2,
    flexShrink: 0,
  },
  detailsTriggerText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  detailsPanel: {
    borderTopWidth: 1,
    paddingHorizontal: 15,
    paddingVertical: 9,
    gap: 4,
  },
  detailsText: {
    fontSize: PCC_FONT_SIZE.micro,
    lineHeight: 16,
  },
  detailsMono: {
    fontSize: PCC_FONT_SIZE.micro,
    fontFamily: MONO_FONT_FAMILY,
    lineHeight: 15,
  },
});
