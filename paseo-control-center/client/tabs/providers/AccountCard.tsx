import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import type { ProviderQuotaView } from "../../../shared/rpc";
import { CopyableBadge, IconActionButton, StatusPill } from "../../shell/primitives";
import { derivePccTheme, getProtocolAccent, getToneTint } from "../../shell/theme-derive";
import {
  getAccountStateMeta,
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  type SemanticTone,
} from "../../shell/tokens";
import { AccountQuotaSection, getUnsupportedQuotaTagText } from "./AccountQuotaSection";
import {
  formatCredentialModeLabel,
  formatPathModeLabel,
  formatProtocolLabel,
  formatTokenLimit,
} from "./providerPresetHelpers";
import {
  buildAccountModelDisplayRows,
  formatMetadataSourceBadge,
  formatReasoningEffortsDisplay,
  formatShortProtocolTag,
  truncateInternalAccountId,
  type AccountModelDisplayRow,
  type AccountView,
  type AggregatedAccountCard,
} from "./providers-grouping";
import { extractDomainLabel } from "./providers-helpers";

// 改动原因：落地用户确认的方案 A（Magpie 主从双栏）右侧详情工作区组件，包含账号头操作、按需余额横幅、逐通道独立探测/开关/编辑、全量逐模型密排能力表与折叠底层 ID 复制区，完整保留 pcc-account-* 交互契约；影响范围：client/tabs/providers/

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
  readonly isInternalGateway?: boolean;
  readonly isNarrow?: boolean;
  readonly probeResults: Readonly<Record<string, AccountProbeResult>>;
  readonly quota?: ProviderQuotaView;
  readonly quotaLoading?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly onBack?: () => void;
  readonly onRefreshQuota: (card: AggregatedAccountCard) => void;
  readonly onToggleEnabled: (account: AccountView) => void;
  readonly onProbe: (account: AccountView) => void;
  readonly onProbeAll?: (card: AggregatedAccountCard) => void;
  readonly onEdit: (card: AggregatedAccountCard, member?: AccountView, editModelId?: string) => void;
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

function formatChannelMetaText(member: AccountView): string {
  const pathText = member.pathMode === "base-relative" ? "完整 API 根" : "路径默认";
  if (member.models.length === 0) {
    return `按需透传 · ${pathText}`;
  }
  if (member.models.length <= 2) {
    return member.models.join(" · ");
  }
  return `已挂载 ${member.models.length} 个模型 · ${pathText}`;
}

export function AccountCard({
  theme,
  card,
  isInternalGateway = false,
  isNarrow = false,
  probeResults,
  quota,
  quotaLoading = false,
  style,
  onBack,
  onRefreshQuota,
  onToggleEnabled,
  onProbe,
  onProbeAll,
  onEdit,
  onDelete,
}: AccountCardProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const toast = useToast();
  const [modelFilter, setModelFilter] = useState("");
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [copiedModelKey, setCopiedModelKey] = useState<string | null>(null);
  const [channelPickerRowKey, setChannelPickerRowKey] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 切换选中账号时重置筛选词、折叠面板与多通道选择器，防止跨账号状态串扰
  useEffect(() => {
    setModelFilter("");
    setDetailsExpanded(false);
    setChannelPickerRowKey(null);
  }, [card.cardKey]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const primary = card.primary;
  const headerStatus = useMemo(() => resolveAggregatedHeaderStatus(card), [card]);
  const domain = useMemo(() => extractDomainLabel(card.baseUrl), [card.baseUrl]);
  const unsupportedQuotaTag = useMemo(
    () => getUnsupportedQuotaTagText(quota, isInternalGateway),
    [isInternalGateway, quota],
  );
  const showQuotaStrip = Boolean(
    quotaLoading ||
      (quota && quota.status !== "unsupported" && quota.status !== "local_auth_required"),
  );
  const authLabel =
    card.authType === "oauth" ? `OAuth · ${card.oauthProvider ?? "OAuth"}` : "API Key";
  const canProbeAny = useMemo(() => card.members.some((m) => !m.needsCredentials), [card.members]);

  // 逐模型密排表严格遍历实际 models 全集，展示字段来自 resolvedModelMetadata ?? modelMetadata
  const allModelRows = useMemo(() => buildAccountModelDisplayRows(card), [card]);
  const filteredModelRows = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    if (!q) return allModelRows;
    return allModelRows.filter((row) => {
      if (row.modelId.toLowerCase().includes(q)) return true;
      return row.ownerMetadataList.some((meta) => {
        const displayName = meta.displayName?.toLowerCase() ?? "";
        const resolvedFrom = meta.resolvedFromModelId?.toLowerCase() ?? "";
        return displayName.includes(q) || resolvedFrom.includes(q);
      });
    });
  }, [allModelRows, modelFilter]);

  const handleCopyModelId = useCallback(
    (row: AccountModelDisplayRow) => {
      void copyText(row.modelId)
        .then(() => {
          setCopiedModelKey(row.rowKey);
          toast.show(`已复制模型 ID：${row.modelId}`, { variant: "success" });
          if (copyTimerRef.current !== null) {
            clearTimeout(copyTimerRef.current);
          }
          copyTimerRef.current = setTimeout(() => {
            setCopiedModelKey(null);
            copyTimerRef.current = null;
          }, 1500);
        })
        .catch(() => {
          toast.error("复制失败，请手动复制");
        });
    },
    [toast],
  );

  const handlePressEditModel = useCallback(
    (row: AccountModelDisplayRow) => {
      const apiKeyOwners = row.owners.filter((m) => m.authType === "api_key");
      if (apiKeyOwners.length === 0) return;
      if (apiKeyOwners.length === 1) {
        setChannelPickerRowKey(null);
        onEdit(card, apiKeyOwners[0]!, row.modelId);
        return;
      }
      // 多通道共享同 ID 时展开就地通道选择条，绝不静默改错账号
      setChannelPickerRowKey((prev) => (prev === row.rowKey ? null : row.rowKey));
    },
    [card, onEdit],
  );

  const collapsedIdsPreview = useMemo(
    () =>
      card.members.length === 1
        ? truncateInternalAccountId(primary.accountId)
        : card.members
            .map((m) => `${formatShortProtocolTag(m.protocol)}=${truncateInternalAccountId(m.accountId)}`)
            .join(" · "),
    [card.members, primary.accountId],
  );

  const renderContextOutputCell = (row: AccountModelDisplayRow) => {
    const ctxConflict = row.conflicts.find((c) => c.field === "context");
    const outConflict = row.conflicts.find((c) => c.field === "maxOutputTokens");
    const hasCtx = row.contextValue !== undefined;
    const hasOut = row.maxOutputTokens !== undefined;
    if (!hasCtx && !hasOut && !ctxConflict && !outConflict) {
      return <Text style={[styles.emptyDash, { color: theme.colors.foregroundMuted }]}>—</Text>;
    }
    const ctxText = hasCtx ? formatTokenLimit(row.contextValue) : "—";
    const outText = hasOut ? formatTokenLimit(row.maxOutputTokens) : "—";
    return (
      <View style={styles.contextOutRow}>
        {ctxConflict ? (
          <View
            accessibilityLabel={ctxConflict.summary}
            style={[styles.microTag, { backgroundColor: derived.tintWarning }]}
          >
            <Text style={[styles.microTagText, { color: theme.colors.statusWarning }]}>差异</Text>
          </View>
        ) : (
          <>
            <Text style={[styles.numText, { color: hasCtx ? theme.colors.foreground : theme.colors.foregroundMuted }]}>
              {ctxText}
            </Text>
            {row.contextIsMaxInputFallback ? (
              <View style={[styles.microTag, { backgroundColor: theme.colors.surface2 }]}>
                <Text style={[styles.microTagText, { color: theme.colors.foregroundMuted }]}>输入</Text>
              </View>
            ) : null}
          </>
        )}
        <Text style={[styles.emptyDash, { color: theme.colors.foregroundMuted }]}>/</Text>
        {outConflict ? (
          <View
            accessibilityLabel={outConflict.summary}
            style={[styles.microTag, { backgroundColor: derived.tintWarning }]}
          >
            <Text style={[styles.microTagText, { color: theme.colors.statusWarning }]}>差异</Text>
          </View>
        ) : (
          <Text
            style={[
              styles.numText,
              { color: hasOut ? theme.colors.foreground : theme.colors.foregroundMuted },
            ]}
          >
            {outText}
          </Text>
        )}
      </View>
    );
  };

  const renderCapabilitiesCell = (row: AccountModelDisplayRow) => {
    const caps = row.metadata?.capabilities;
    const chips: Array<{ key: string; icon?: "Eye" | "Sparkles" | "Wrench"; label: string; bg: string; fg: string; a11y?: string }> = [];
    if (caps?.imageInput === true) {
      chips.push({
        key: "vision",
        icon: "Eye",
        label: "图像",
        bg: derived.tintSuccess,
        fg: theme.colors.statusSuccess,
      });
    }
    if (caps?.inputModalities?.includes("video")) {
      chips.push({
        key: "video",
        label: "视频",
        bg: derived.tintSuccess,
        fg: theme.colors.statusSuccess,
      });
    }
    if (caps?.reasoning === true) {
      chips.push({
        key: "reasoning",
        icon: "Sparkles",
        label: "推理",
        bg: derived.tintAccent,
        fg: theme.colors.accent,
      });
    }
    if (caps?.toolCalling === true) {
      chips.push({
        key: "tools",
        icon: "Wrench",
        label: "工具",
        bg: getProtocolAccent(derived, "openai_chat").bg,
        fg: getProtocolAccent(derived, "openai_chat").fg,
      });
    }
    const conflictLabels: Readonly<Record<string, string>> = {
      imageInput: "图像差异",
      reasoning: "推理差异",
      toolCalling: "工具差异",
      inputModalities: "模态差异",
      outputModalities: "输出模态差异",
    };
    for (const conflict of row.conflicts) {
      const label = conflictLabels[conflict.field];
      if (!label) continue;
      chips.push({
        key: `conflict-${conflict.field}`,
        label,
        bg: derived.tintWarning,
        fg: theme.colors.statusWarning,
        a11y: conflict.summary,
      });
    }
    if (chips.length === 0) {
      return <Text style={[styles.emptyDash, { color: theme.colors.foregroundMuted }]}>—</Text>;
    }
    return (
      <View style={styles.capsWrap}>
        {chips.map((chip) => (
          <View
            key={chip.key}
            accessibilityLabel={chip.a11y}
            style={[styles.capChip, { backgroundColor: chip.bg }]}
          >
            {chip.icon ? <Icon name={chip.icon} size={11} color={chip.fg} /> : null}
            <Text style={[styles.capChipText, { color: chip.fg }]}>{chip.label}</Text>
          </View>
        ))}
      </View>
    );
  };

  const renderEffortsCell = (row: AccountModelDisplayRow) => {
    const rawEfforts = row.metadata?.capabilities?.reasoningEfforts;
    const effortsConflict = row.conflicts.find((c) => c.field === "reasoningEfforts");
    const formatted = formatReasoningEffortsDisplay(
      rawEfforts,
      row.metadata?.metadataSource,
    );
    if (!formatted) {
      if (effortsConflict) {
        return (
          <View
            accessibilityLabel={effortsConflict.summary}
            style={[
              styles.effortPill,
              {
                backgroundColor: derived.tintWarning,
                borderColor: derived.borderSubtle,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[styles.effortPillText, { color: theme.colors.statusWarning }]}
            >
              档位差异
            </Text>
          </View>
        );
      }
      if (rawEfforts !== undefined && rawEfforts.length === 0) {
        return (
          <View
            accessibilityLabel="已明确无可选推理档位（仅开关或不支持档位选择）"
            style={[
              styles.effortPill,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: derived.borderSubtle,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[styles.effortPillText, { color: theme.colors.foregroundMuted }]}
            >
              无可选档位
            </Text>
          </View>
        );
      }
      return <Text style={[styles.emptyDash, { color: theme.colors.foregroundMuted }]}>—</Text>;
    }
    return (
      <View style={styles.capsWrap}>
        <View
          accessibilityLabel={effortsConflict ? `${formatted.detail}；${effortsConflict.summary}` : formatted.detail}
          style={[
            styles.effortPill,
            {
              backgroundColor: formatted.isPlaceholder ? theme.colors.surface2 : derived.tintMuted,
              borderColor: formatted.isPlaceholder ? derived.borderSubtle : derived.borderStrong,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[
              styles.effortPillText,
              {
                color: formatted.isPlaceholder ? theme.colors.foregroundMuted : theme.colors.foreground,
              },
            ]}
          >
            {formatted.label}
          </Text>
        </View>
        {effortsConflict ? (
          <View
            accessibilityLabel={effortsConflict.summary}
            style={[styles.microTag, { backgroundColor: derived.tintWarning }]}
          >
            <Text style={[styles.microTagText, { color: theme.colors.statusWarning }]}>差异</Text>
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <View testID={`pcc-account-row-${primary.accountId}`} style={[styles.detailStack, style]}>
      {/* 窄屏返回导航栏 */}
      {isNarrow && onBack ? (
        <Pressable
          testID="pcc-account-back-btn"
          accessibilityRole="button"
          onPress={onBack}
          style={({ pressed }) => [
            styles.backBar,
            {
              backgroundColor: derived.surfaceCard,
              borderColor: derived.borderSubtle,
              opacity: pressed ? 0.78 : 1,
            },
          ]}
        >
          <Icon name="ArrowLeft" size={14} color={theme.colors.foreground} />
          <Text style={[styles.backBarText, { color: theme.colors.foreground }]}>返回账号列表</Text>
        </Pressable>
      ) : null}

      {/* 1. 账号头部卡片 */}
      <View
        style={[
          styles.detailCard,
          styles.headerCard,
          { backgroundColor: derived.surfaceCard, borderColor: derived.borderSubtle },
        ]}
      >
        <View style={styles.headerMain}>
          <View style={styles.titleRow}>
            <Text numberOfLines={1} style={[styles.accountTitle, { color: theme.colors.foreground }]}>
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
            {unsupportedQuotaTag ? (
              <View
                testID={`pcc-account-quota-${primary.accountId}`}
                style={[styles.subtleTag, { backgroundColor: theme.colors.surface2 }]}
              >
                <Text numberOfLines={1} style={[styles.subtleTagText, { color: theme.colors.foregroundMuted }]}>
                  {unsupportedQuotaTag}
                </Text>
              </View>
            ) : domain && !isInternalGateway ? (
              <View style={[styles.subtleTag, { backgroundColor: theme.colors.surface2 }]}>
                <Text numberOfLines={1} style={[styles.subtleTagText, { color: theme.colors.foregroundMuted }]}>
                  {domain}
                </Text>
              </View>
            ) : null}
          </View>

          <View style={styles.metaRow}>
            <Text numberOfLines={1} style={[styles.credSecret, { color: theme.colors.foreground }]}>
              {card.maskedSecret}
            </Text>
            <Text style={[styles.sepDot, { color: theme.colors.foregroundMuted }]}>·</Text>
            <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>{authLabel}</Text>
            <Text style={[styles.sepDot, { color: theme.colors.foregroundMuted }]}>·</Text>
            <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
              {card.members.length} 个协议通道
            </Text>
            <Text style={[styles.sepDot, { color: theme.colors.foregroundMuted }]}>·</Text>
            <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
              {card.models.length > 0 ? `${card.models.length} 个显式模型` : "按需透传模型"}
            </Text>
            {primary.pathMode === "base-relative" ? (
              <View
                testID={`pcc-account-pathmode-${primary.accountId}`}
                style={[styles.microTag, { backgroundColor: theme.colors.surface2 }]}
              >
                <Text style={[styles.microTagText, { color: theme.colors.foregroundMuted }]}>
                  {formatPathModeLabel(primary.pathMode)}
                </Text>
              </View>
            ) : null}
            {primary.credentialMode && primary.credentialMode !== "protocol-default" ? (
              <View
                testID={`pcc-account-credmode-${primary.accountId}`}
                style={[styles.microTag, { backgroundColor: theme.colors.surface2 }]}
              >
                <Text style={[styles.microTagText, { color: theme.colors.foregroundMuted }]}>
                  {formatCredentialModeLabel(primary.credentialMode)}
                </Text>
              </View>
            ) : null}
          </View>
        </View>

        <View style={styles.headerActions}>
          {canProbeAny ? (
            <Pressable
              testID={`pcc-account-probe-all-${primary.accountId}`}
              accessibilityRole="button"
              accessibilityLabel={`探测 ${card.label} 全部协议通道`}
              onPress={() => {
                if (onProbeAll) {
                  onProbeAll(card);
                } else {
                  for (const m of card.members) {
                    if (!m.needsCredentials) onProbe(m);
                  }
                }
              }}
              style={({ pressed }) => [
                styles.outlineBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: derived.borderStrong,
                  opacity: pressed ? 0.8 : 1,
                },
              ]}
            >
              <Icon name="Activity" size={12} color={theme.colors.foreground} />
              <Text style={[styles.outlineBtnText, { color: theme.colors.foreground }]}>
                {card.members.length > 1 ? "探测全部" : "探测"}
              </Text>
            </Pressable>
          ) : null}

          {card.authType === "api_key" ? (
            <Pressable
              testID={`pcc-account-edit-${primary.accountId}`}
              accessibilityRole="button"
              accessibilityLabel={`编辑账号 ${card.label}`}
              onPress={() => onEdit(card)}
              style={({ pressed }) => [
                styles.outlineBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: derived.borderStrong,
                  opacity: pressed ? 0.8 : 1,
                },
              ]}
            >
              <Icon name="Pencil" size={12} color={theme.colors.foreground} />
              <Text style={[styles.outlineBtnText, { color: theme.colors.foreground }]}>编辑账号</Text>
            </Pressable>
          ) : null}

          <View style={[styles.deleteBtnBox, { borderColor: derived.borderStrong, backgroundColor: theme.colors.surface0 }]}>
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
      </View>

      {/* 2. 账户余额 / 剩余额度横幅（仅支持的厂商、加载态或错误态展示） */}
      {showQuotaStrip ? (
        <AccountQuotaSection
          theme={theme}
          accountId={primary.accountId}
          accountLabel={card.label}
          quota={quota}
          loading={quotaLoading}
          variant="strip"
          onRefresh={() => onRefreshQuota(card)}
        />
      ) : null}

      {/* 3. 协议通道区：逐通道独立探测/开关/编辑 */}
      <View
        style={[
          styles.detailCard,
          { backgroundColor: derived.surfaceCard, borderColor: derived.borderSubtle },
        ]}
      >
        <View
          style={[
            styles.sectionHead,
            { backgroundColor: theme.colors.surface0, borderBottomColor: derived.borderSubtle },
          ]}
        >
          <View style={styles.sectionTitleWrap}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>协议通道</Text>
            <View style={[styles.countBadge, { backgroundColor: theme.colors.surface2 }]}>
              <Text style={[styles.countBadgeText, { color: theme.colors.foregroundMuted }]}>
                {card.members.length}
              </Text>
            </View>
          </View>
          {!isNarrow ? (
            <Text style={[styles.sectionHint, { color: theme.colors.foregroundMuted }]}>
              {card.members.length > 1
                ? "同密钥多协议已自动聚合，通道仍支持独立启停、编辑与探测"
                : "每个协议通道支持独立启停、编辑与连通性探测"}
            </Text>
          ) : null}
        </View>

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
          const toggleActionLabel = member.disabled ? "启用" : "禁用";
          const probe = probeResults[member.accountId];

          return (
            <View
              key={member.accountId}
              testID={`pcc-account-protocol-${member.accountId}`}
              style={[
                styles.channelBlock,
                idx > 0 && { borderTopWidth: 1, borderTopColor: derived.borderSubtle },
                member.disabled && styles.channelRowDisabled,
              ]}
            >
              <View style={styles.channelRow}>
                <View style={styles.channelLeft}>
                  <View style={[styles.protocolDot, { backgroundColor: protocolAccent.bar }]} />
                  <Text style={[styles.channelName, { color: theme.colors.foreground }]}>{protoLabel}</Text>
                  <View style={[styles.channelStatusPill, { backgroundColor: memberTint.bg }]}>
                    <View style={[styles.statusDot, { backgroundColor: memberTint.dot }]} />
                    <Text style={[styles.channelStatusText, { color: memberTint.fg }]}>
                      {memberStateMeta.label}
                    </Text>
                  </View>
                  <Text numberOfLines={1} style={[styles.channelMeta, { color: theme.colors.foregroundMuted }]}>
                    {formatChannelMetaText(member)}
                  </Text>
                </View>

                <View style={styles.channelRight}>
                  {probe?.ok ? (
                    <View style={[styles.latencyTag, { backgroundColor: derived.tintSuccess }]}>
                      <Text style={[styles.latencyTagText, { color: theme.colors.statusSuccess }]}>
                        {probe.latencyMs}ms
                      </Text>
                    </View>
                  ) : null}

                  {member.authType === "api_key" && card.members.length > 1 ? (
                    <IconActionButton
                      testID={`pcc-account-channel-edit-${member.accountId}`}
                      theme={theme}
                      icon="Pencil"
                      size={12}
                      title={`编辑 ${protoLabel} 通道`}
                      accessibilityLabel={`编辑 ${card.label} ${protoLabel} 通道`}
                      onPress={() => onEdit(card, member)}
                    />
                  ) : null}

                  {member.needsCredentials && member.authType === "api_key" ? (
                    <Pressable
                      testID={`pcc-account-complete-cred-${member.accountId}`}
                      accessibilityRole="button"
                      accessibilityLabel="补全凭据"
                      onPress={() => onEdit(card, member)}
                      style={({ pressed }) => [
                        styles.channelBtn,
                        {
                          backgroundColor: derived.tintWarning,
                          borderColor: derived.borderSubtle,
                          opacity: pressed ? 0.8 : 1,
                        },
                      ]}
                    >
                      <Icon name="KeyRound" size={11} color={theme.colors.statusWarning} />
                      <Text style={[styles.channelBtnText, { color: theme.colors.statusWarning }]}>补全凭据</Text>
                    </Pressable>
                  ) : (
                    <Pressable
                      testID={`pcc-account-test-${member.accountId}`}
                      accessibilityRole="button"
                      accessibilityLabel={`探测 ${card.label} ${protoLabel}`}
                      onPress={() => onProbe(member)}
                      style={({ pressed }) => [
                        styles.channelBtn,
                        {
                          backgroundColor: pressed ? derived.tintAccent : theme.colors.surface0,
                          borderColor: derived.borderStrong,
                          opacity: pressed ? 0.8 : 1,
                        },
                      ]}
                    >
                      <Icon name="Activity" size={12} color={theme.colors.foreground} />
                      <Text style={[styles.channelBtnText, { color: theme.colors.foreground }]}>探测</Text>
                    </Pressable>
                  )}

                  <Pressable
                    testID={`pcc-account-toggle-${member.accountId}`}
                    accessibilityRole="switch"
                    accessibilityLabel={toggleActionLabel}
                    accessibilityState={{ disabled: toggleDisabled, checked: isEnabled }}
                    aria-checked={isEnabled}
                    aria-disabled={toggleDisabled}
                    disabled={toggleDisabled}
                    onPress={() => {
                      if (toggleDisabled) return;
                      onToggleEnabled(member);
                    }}
                    style={({ pressed }) => [
                      styles.toggleTrack,
                      {
                        backgroundColor: isEnabled ? theme.colors.accent : derived.borderStrong,
                        justifyContent: isEnabled ? "flex-end" : "flex-start",
                        opacity: toggleDisabled ? 0.42 : pressed ? 0.8 : 1,
                      },
                    ]}
                  >
                    <View
                      style={[
                        styles.toggleThumb,
                        {
                          backgroundColor: isEnabled ? theme.colors.accentForeground : theme.colors.surface1,
                        },
                      ]}
                    />
                  </Pressable>
                </View>
              </View>

              {probe ? (
                <View
                  testID={`pcc-account-probe-${member.accountId}`}
                  style={[
                    styles.probeBanner,
                    { backgroundColor: probe.ok ? derived.tintSuccess : derived.tintDanger },
                  ]}
                >
                  <Icon
                    name={probe.ok ? "CheckCircle2" : "AlertCircle"}
                    size={12}
                    color={probe.ok ? theme.colors.statusSuccess : theme.colors.statusDanger}
                  />
                  <Text
                    numberOfLines={2}
                    style={[
                      styles.probeText,
                      { color: probe.ok ? theme.colors.statusSuccess : theme.colors.statusDanger },
                    ]}
                  >
                    {formatProtocolLabel(member.protocol)} {probe.ok ? "探测正常" : "探测失败"}（{probe.latencyMs}ms）·{" "}
                    {probe.message}
                  </Text>
                </View>
              ) : null}
            </View>
          );
        })}
      </View>

      {/* 4. 逐模型密排能力表 + 折叠底层内部 ID */}
      <View
        testID={`pcc-account-metadata-${primary.accountId}`}
        style={[
          styles.detailCard,
          { backgroundColor: derived.surfaceCard, borderColor: derived.borderSubtle },
        ]}
      >
        <View
          style={[
            styles.sectionHead,
            { backgroundColor: theme.colors.surface0, borderBottomColor: derived.borderSubtle },
          ]}
        >
          <View style={styles.sectionTitleWrap}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>模型列表与能力</Text>
            <View style={[styles.countBadge, { backgroundColor: theme.colors.surface2 }]}>
              <Text style={[styles.countBadgeText, { color: theme.colors.foregroundMuted }]}>
                {allModelRows.length}
              </Text>
            </View>
          </View>

          <View style={styles.modelsToolbarRight}>
            {allModelRows.length > 0 ? (
              <View
                style={[
                  styles.modelSearchBox,
                  isNarrow && styles.modelSearchBoxNarrow,
                  { backgroundColor: derived.surfaceCard, borderColor: derived.borderSubtle },
                ]}
              >
                <Icon name="Search" size={12} color={theme.colors.foregroundMuted} />
                <TextInput
                  testID={`pcc-account-models-filter-${primary.accountId}`}
                  value={modelFilter}
                  onChangeText={setModelFilter}
                  placeholder="筛选当前账号模型…"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  style={[styles.modelSearchInput, { color: theme.colors.foreground }]}
                />
                {modelFilter.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="清空模型筛选"
                    onPress={() => setModelFilter("")}
                    style={styles.clearFilterBtn}
                  >
                    <Icon name="X" size={11} color={theme.colors.foregroundMuted} />
                  </Pressable>
                ) : null}
              </View>
            ) : null}

            {card.authType === "api_key" ? (
              <Pressable
                testID={`pcc-account-manage-models-${primary.accountId}`}
                accessibilityRole="button"
                onPress={() => onEdit(card)}
                style={({ pressed }) => [
                  styles.outlineBtn,
                  {
                    backgroundColor: derived.surfaceCard,
                    borderColor: derived.borderStrong,
                    opacity: pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Icon name="Plus" size={12} color={theme.colors.foreground} />
                <Text style={[styles.outlineBtnText, { color: theme.colors.foreground }]}>管理模型</Text>
              </Pressable>
            ) : null}
          </View>
        </View>

        {allModelRows.length === 0 ? (
          <View style={styles.emptyModelsBox}>
            <Text style={[styles.emptyModelsText, { color: theme.colors.foregroundMuted }]}>
              未声明显式模型（网关按需透传）。{card.authType === "api_key" ? "点击「管理模型」可拉取或添加模型。" : ""}
            </Text>
          </View>
        ) : filteredModelRows.length === 0 ? (
          <View style={styles.emptyModelsBox}>
            <Text style={[styles.emptyModelsText, { color: theme.colors.foregroundMuted }]}>
              未找到匹配「{modelFilter.trim()}」的模型
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => setModelFilter("")}
              style={[styles.microTag, { backgroundColor: derived.tintAccent }]}
            >
              <Text style={[styles.microTagText, { color: theme.colors.accent }]}>清空筛选</Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.modelsTableWrap}>
            {!isNarrow ? (
              <View style={[styles.tableHeaderRow, { borderBottomColor: derived.borderSubtle }]}>
                <Text style={[styles.thText, styles.colModel, { color: theme.colors.foregroundMuted }]}>模型 ID</Text>
                <Text style={[styles.thText, styles.colContext, { color: theme.colors.foregroundMuted }]}>
                  上下文 / 输出
                </Text>
                <Text style={[styles.thText, styles.colCaps, { color: theme.colors.foregroundMuted }]}>能力支持</Text>
                <Text style={[styles.thText, styles.colEfforts, { color: theme.colors.foregroundMuted }]}>
                  支持推理档位
                </Text>
                <Text style={[styles.thText, styles.colOps, { color: theme.colors.foregroundMuted }]}>操作</Text>
              </View>
            ) : null}

            {filteredModelRows.map((row, idx) => {
              const sourceBadge = formatMetadataSourceBadge(row.metadata);
              const isCopied = copiedModelKey === row.rowKey;
              const apiKeyOwners = row.owners.filter((m) => m.authType === "api_key");
              const showChannelPicker = channelPickerRowKey === row.rowKey && apiKeyOwners.length > 1;
              const conflictSummary =
                row.conflicts.length > 0 ? row.conflicts.map((c) => c.summary).join("；") : null;

              return (
                <View
                  key={row.rowKey}
                  testID={`pcc-account-model-row-${row.rowKey}`}
                  style={[
                    styles.modelRowOuter,
                    idx > 0 && { borderTopWidth: 1, borderTopColor: derived.borderSubtle },
                  ]}
                >
                  {isNarrow ? (
                    <View style={styles.narrowModelRow}>
                      <View style={styles.narrowModelTop}>
                        <View style={styles.modelIdCol}>
                          <Text style={[styles.modelIdText, { color: theme.colors.foreground }]}>{row.modelId}</Text>
                          {sourceBadge || conflictSummary ? (
                            <View style={styles.modelSubBadges}>
                              {sourceBadge ? (
                                <View style={[styles.microTag, { backgroundColor: theme.colors.surface2 }]}>
                                  <Text style={[styles.microTagText, { color: theme.colors.foregroundMuted }]}>
                                    {sourceBadge}
                                  </Text>
                                </View>
                              ) : null}
                              {conflictSummary ? (
                                <View
                                  testID={`pcc-account-model-conflict-${row.rowKey}`}
                                  style={[styles.microTag, { backgroundColor: derived.tintWarning }]}
                                >
                                  <Text style={[styles.microTagText, { color: theme.colors.statusWarning }]}>
                                    {conflictSummary}
                                  </Text>
                                </View>
                              ) : null}
                            </View>
                          ) : null}
                        </View>
                        <View style={styles.rowOps}>
                          <IconActionButton
                            testID={`pcc-account-model-copy-${row.rowKey}`}
                            theme={theme}
                            icon={isCopied ? "Check" : "Copy"}
                            tone={isCopied ? "accent" : "default"}
                            size={12}
                            title="复制模型 ID"
                            accessibilityLabel={`复制模型 ${row.modelId}`}
                            onPress={() => handleCopyModelId(row)}
                          />
                          {apiKeyOwners.length > 0 ? (
                            <IconActionButton
                              testID={`pcc-account-model-edit-${row.rowKey}`}
                              theme={theme}
                              icon="Pencil"
                              size={12}
                              title="编辑模型元数据"
                              accessibilityLabel={`编辑模型 ${row.modelId}`}
                              onPress={() => handlePressEditModel(row)}
                            />
                          ) : null}
                        </View>
                      </View>
                      <View style={styles.narrowModelMeta}>
                        {renderContextOutputCell(row)}
                        {renderCapabilitiesCell(row)}
                        {renderEffortsCell(row)}
                      </View>
                    </View>
                  ) : (
                    <View style={styles.tableBodyRow}>
                      <View style={[styles.colModel, styles.modelIdCol]}>
                        <Text numberOfLines={1} style={[styles.modelIdText, { color: theme.colors.foreground }]}>
                          {row.modelId}
                        </Text>
                        {sourceBadge || conflictSummary ? (
                          <View style={styles.modelSubBadges}>
                            {sourceBadge ? (
                              <View style={[styles.microTag, { backgroundColor: theme.colors.surface2 }]}>
                                <Text numberOfLines={1} style={[styles.microTagText, { color: theme.colors.foregroundMuted }]}>
                                  {sourceBadge}
                                </Text>
                              </View>
                            ) : null}
                            {conflictSummary ? (
                              <View
                                testID={`pcc-account-model-conflict-${row.rowKey}`}
                                style={[styles.microTag, { backgroundColor: derived.tintWarning }]}
                              >
                                <Text style={[styles.microTagText, { color: theme.colors.statusWarning }]}>
                                  {conflictSummary}
                                </Text>
                              </View>
                            ) : null}
                          </View>
                        ) : null}
                      </View>

                      <View style={styles.colContext}>{renderContextOutputCell(row)}</View>
                      <View style={styles.colCaps}>{renderCapabilitiesCell(row)}</View>
                      <View style={styles.colEfforts}>{renderEffortsCell(row)}</View>
                      <View style={[styles.colOps, styles.rowOps]}>
                        <IconActionButton
                          testID={`pcc-account-model-copy-${row.rowKey}`}
                          theme={theme}
                          icon={isCopied ? "Check" : "Copy"}
                          tone={isCopied ? "accent" : "default"}
                          size={12}
                          title="复制模型 ID"
                          accessibilityLabel={`复制模型 ${row.modelId}`}
                          onPress={() => handleCopyModelId(row)}
                        />
                        {apiKeyOwners.length > 0 ? (
                          <IconActionButton
                            testID={`pcc-account-model-edit-${row.rowKey}`}
                            theme={theme}
                            icon="Pencil"
                            size={12}
                            title="编辑模型元数据"
                            accessibilityLabel={`编辑模型 ${row.modelId}`}
                            onPress={() => handlePressEditModel(row)}
                          />
                        ) : null}
                      </View>
                    </View>
                  )}

                  {/* 多通道共享同模型 ID 时，就地显式选择目标通道避免改错账号 */}
                  {showChannelPicker ? (
                    <View
                      testID={`pcc-account-model-channel-picker-${row.rowKey}`}
                      style={[
                        styles.channelPickerStrip,
                        { backgroundColor: theme.colors.surface0, borderTopColor: derived.borderSubtle },
                      ]}
                    >
                      <Text style={[styles.microTagText, { color: theme.colors.foregroundMuted }]}>
                        该模型归属多个通道，请选择要编辑的账号通道：
                      </Text>
                      <View style={styles.channelPickerBtns}>
                        {apiKeyOwners.map((owner) => (
                          <Pressable
                            key={owner.accountId}
                            testID={`pcc-account-model-pick-owner-${owner.accountId}-${row.modelId}`}
                            accessibilityRole="button"
                            onPress={() => {
                              setChannelPickerRowKey(null);
                              onEdit(card, owner, row.modelId);
                            }}
                            style={({ pressed }) => [
                              styles.microTag,
                              {
                                backgroundColor: derived.tintAccent,
                                opacity: pressed ? 0.78 : 1,
                              },
                            ]}
                          >
                            <Text style={[styles.microTagText, { color: theme.colors.accent }]}>
                              编辑 {formatProtocolLabel(owner.protocol)}
                            </Text>
                          </Pressable>
                        ))}
                      </View>
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        )}

        {/* 5. 折叠高级信息栏：收纳底层协议账号 ID 与一键复制 */}
        <View
          style={[
            styles.advancedFooter,
            { backgroundColor: theme.colors.surface0, borderTopColor: derived.borderSubtle },
          ]}
        >
          <Pressable
            testID={`pcc-account-meta-toggle-${primary.accountId}`}
            accessibilityRole="button"
            accessibilityLabel={`${detailsExpanded ? "收起" : "展开"} ${card.label} 底层协议账号 ID`}
            accessibilityState={{ expanded: detailsExpanded }}
            onPress={() => setDetailsExpanded((prev) => !prev)}
            style={styles.advancedToggle}
          >
            <Icon
              name={detailsExpanded ? "ChevronDown" : "ChevronRight"}
              size={12}
              color={theme.colors.foregroundMuted}
            />
            <Text style={[styles.advancedToggleText, { color: theme.colors.foregroundMuted }]}>
              高级信息 · 底层协议账号 ID ({card.members.length})
            </Text>
            {!detailsExpanded ? (
              <Text numberOfLines={1} style={[styles.advancedPreviewMono, { color: theme.colors.foregroundMuted }]}>
                {collapsedIdsPreview}
              </Text>
            ) : null}
          </Pressable>

          {!isNarrow ? (
            <Text style={[styles.advancedHint, { color: theme.colors.foregroundMuted }]}>
              {detailsExpanded ? "点击徽标一键复制完整 ID" : "点击展开完整 ID 并一键复制"}
            </Text>
          ) : null}
        </View>

        {detailsExpanded ? (
          <View
            testID={`pcc-account-details-${primary.accountId}`}
            style={[styles.detailsPanel, { borderTopColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 }]}
          >
            {card.members.map((member) => (
              <View key={member.accountId} style={styles.detailIdRow}>
                <Text style={[styles.detailIdLabel, { color: theme.colors.foreground }]}>
                  {formatProtocolLabel(member.protocol)}
                </Text>
                <CopyableBadge
                  testID={`pcc-account-copy-id-${member.accountId}`}
                  theme={theme}
                  text={member.accountId}
                  toastMessage={`已复制账号 ID ${member.accountId}`}
                  accessibilityLabel={`复制 ${formatProtocolLabel(member.protocol)} 账号 ID`}
                />
                <Text numberOfLines={1} style={[styles.detailUrlMono, { color: theme.colors.foregroundMuted }]}>
                  {member.baseUrl}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  detailStack: {
    gap: 12,
    minWidth: 0,
  },
  backBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    alignSelf: "flex-start",
  },
  backBarText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  detailCard: {
    borderRadius: PCC_RADIUS.card - 1,
    borderWidth: 1,
    overflow: "hidden",
  },
  headerCard: {
    paddingHorizontal: 16,
    paddingVertical: 13,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  headerMain: {
    flex: 1,
    minWidth: 200,
    gap: 4,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    minWidth: 0,
  },
  accountTitle: {
    fontSize: 15,
    fontWeight: PCC_FONT_WEIGHT.bold,
    flexShrink: 1,
  },
  subtleTag: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 5,
    maxWidth: 240,
  },
  subtleTagText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  credSecret: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    fontFamily: MONO_FONT_FAMILY,
  },
  sepDot: {
    fontSize: PCC_FONT_SIZE.caption,
  },
  metaText: {
    fontSize: PCC_FONT_SIZE.body,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    flexShrink: 0,
  },
  outlineBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 28,
    paddingHorizontal: 10,
    borderRadius: 6,
    borderWidth: 1,
  },
  outlineBtnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  deleteBtnBox: {
    borderWidth: 1,
    borderRadius: 6,
    height: 28,
    width: 28,
    alignItems: "center",
    justifyContent: "center",
  },
  sectionHead: {
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderBottomWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  sectionTitleWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  sectionTitle: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  countBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: PCC_RADIUS.badge,
  },
  countBadgeText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  sectionHint: {
    fontSize: PCC_FONT_SIZE.caption,
  },
  channelBlock: {
    flexDirection: "column",
  },
  channelRow: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 10,
    minHeight: 42,
  },
  channelRowDisabled: {
    opacity: 0.64,
  },
  channelLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    flex: 1,
    minWidth: 180,
  },
  protocolDot: {
    width: 7,
    height: 7,
    borderRadius: PCC_RADIUS.badge,
    flexShrink: 0,
  },
  channelName: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  channelStatusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: PCC_RADIUS.badge,
  },
  statusDot: {
    width: 5,
    height: 5,
    borderRadius: PCC_RADIUS.badge,
  },
  channelStatusText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  channelMeta: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: MONO_FONT_FAMILY,
    flexShrink: 1,
  },
  channelRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 0,
  },
  latencyTag: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 5,
  },
  latencyTagText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    fontFamily: MONO_FONT_FAMILY,
  },
  channelBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    height: 26,
    paddingHorizontal: 9,
    borderRadius: 6,
    borderWidth: 1,
  },
  channelBtnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  toggleTrack: {
    width: 32,
    height: 18,
    borderRadius: PCC_RADIUS.badge,
    padding: 2,
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
  },
  toggleThumb: {
    width: 14,
    height: 14,
    borderRadius: PCC_RADIUS.badge,
  },
  probeBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 16,
    paddingVertical: 7,
  },
  probeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.medium,
    flex: 1,
  },
  modelsToolbarRight: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    flexShrink: 1,
  },
  modelSearchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 28,
    paddingHorizontal: 8,
    borderRadius: 6,
    borderWidth: 1,
    width: 205,
  },
  modelSearchBoxNarrow: {
    width: 150,
    flexShrink: 1,
  },
  modelSearchInput: {
    flex: 1,
    fontSize: PCC_FONT_SIZE.caption,
    paddingVertical: 0,
    minWidth: 0,
  },
  clearFilterBtn: {
    padding: 2,
  },
  emptyModelsBox: {
    paddingHorizontal: 16,
    paddingVertical: 18,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  emptyModelsText: {
    fontSize: PCC_FONT_SIZE.body,
  },
  modelsTableWrap: {
    width: "100%",
  },
  tableHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 7,
    borderBottomWidth: 1,
    gap: 10,
  },
  thText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  modelRowOuter: {
    width: "100%",
  },
  tableBodyRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 8,
    gap: 10,
    minHeight: 38,
  },
  colModel: {
    flex: 3,
    minWidth: 0,
  },
  colContext: {
    flex: 1.7,
    minWidth: 0,
  },
  colCaps: {
    flex: 2.2,
    minWidth: 0,
  },
  colEfforts: {
    flex: 2,
    minWidth: 0,
  },
  colOps: {
    width: 58,
    flexShrink: 0,
    textAlign: "right",
  },
  modelIdCol: {
    gap: 3,
    minWidth: 0,
    flexShrink: 1,
  },
  modelIdText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    fontFamily: MONO_FONT_FAMILY,
  },
  modelSubBadges: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
  },
  contextOutRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 4,
  },
  numText: {
    fontSize: PCC_FONT_SIZE.body,
    fontFamily: MONO_FONT_FAMILY,
  },
  emptyDash: {
    fontSize: PCC_FONT_SIZE.body,
    opacity: 0.65,
  },
  capsWrap: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 5,
  },
  capChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  capChipText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  effortPill: {
    alignSelf: "flex-start",
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 5,
    borderWidth: 1,
    maxWidth: "100%",
  },
  effortPillText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: MONO_FONT_FAMILY,
  },
  rowOps: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 2,
  },
  microTag: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 4,
  },
  microTagText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  narrowModelRow: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    gap: 6,
  },
  narrowModelTop: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 8,
  },
  narrowModelMeta: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  channelPickerStrip: {
    borderTopWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 7,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  channelPickerBtns: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  advancedFooter: {
    borderTopWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  advancedToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flex: 1,
    minWidth: 0,
  },
  advancedToggleText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.medium,
    flexShrink: 0,
  },
  advancedPreviewMono: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: MONO_FONT_FAMILY,
    flexShrink: 1,
    marginLeft: 4,
  },
  advancedHint: {
    fontSize: PCC_FONT_SIZE.micro,
  },
  detailsPanel: {
    borderTopWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 8,
  },
  detailIdRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  detailIdLabel: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    minWidth: 115,
  },
  detailUrlMono: {
    fontSize: PCC_FONT_SIZE.micro,
    fontFamily: MONO_FONT_FAMILY,
    flexShrink: 1,
  },
});
