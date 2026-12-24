import { useMemo } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ProviderQuotaView } from "../../../shared/rpc";
import { derivePccTheme } from "../../shell/theme-derive";
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS } from "../../shell/tokens";

// 改动原因：抽离账号主卡剩余额度/余额展示区组件；业务背景：诚实展示剩余百分比窗口、多币种独立余额、重置时间、读数时间/过期旧值、鉴权失败、需本机授权与不支持态，严禁硬编码色板或伪造读数；影响范围：client/tabs/providers/

const MONO_FONT_FAMILY = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

export function formatQuotaReadTime(iso: string | undefined, nowMs: number = Date.now()): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 45) return "刚刚更新";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前更新`;
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm} 更新`;
}

export function formatQuotaResetTime(iso: string | undefined, nowMs: number = Date.now()): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const now = new Date(nowMs);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm} 重置`;
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${hh}:${mm} 重置`;
}

export { getUnsupportedQuotaTagText } from "./providers-grouping";

export interface AccountQuotaSectionProps {
  readonly theme: PluginTheme;
  readonly accountId: string;
  readonly accountLabel: string;
  readonly quota?: ProviderQuotaView;
  readonly loading?: boolean;
  readonly variant?: "card" | "strip";
  readonly onRefresh: () => void;
}

export function AccountQuotaSection({
  theme,
  accountId,
  accountLabel,
  quota,
  loading = false,
  variant = "strip",
  onRefresh,
}: AccountQuotaSectionProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);

  if (!quota && !loading) {
    return null;
  }

  if (!quota && loading) {
    return (
      <View
        testID={`pcc-account-quota-${accountId}`}
        style={[styles.infoBox, { backgroundColor: theme.colors.surface2 }]}
      >
        <Icon name="RefreshCw" size={12} color={theme.colors.foregroundMuted} />
        <Text style={[styles.infoText, { color: theme.colors.foregroundMuted }]}>正在查询剩余额度…</Text>
      </View>
    );
  }

  if (!quota) return null;

  if (quota.status === "unsupported") {
    if (variant === "strip") return null; // 方案 A 详情页由账号头展示轻量小标签，不再堆叠大块灰框
    return (
      <View
        testID={`pcc-account-quota-${accountId}`}
        style={[styles.infoBox, { backgroundColor: theme.colors.surface2 }]}
      >
        <Icon name="Info" size={13} color={theme.colors.foregroundMuted} />
        <Text style={[styles.infoText, { color: theme.colors.foregroundMuted }]}>
          <Text style={[styles.infoStrong, { color: theme.colors.foreground }]}>剩余额度不可查询</Text>
          {quota.message ? ` · ${quota.message}` : ""}
        </Text>
      </View>
    );
  }

  if (quota.status === "local_auth_required") {
    if (variant === "strip") return null; // 方案 A 详情页由账号头展示轻量小标签
    return (
      <View
        testID={`pcc-account-quota-${accountId}`}
        style={[styles.infoBox, { backgroundColor: theme.colors.surface2 }]}
      >
        <Icon name="ShieldAlert" size={13} color={theme.colors.foregroundMuted} />
        <Text style={[styles.infoText, { color: theme.colors.foregroundMuted }]}>
          <Text style={[styles.infoStrong, { color: theme.colors.foreground }]}>需本机授权查询</Text>
          {quota.message ? ` · ${quota.message}` : ""}
        </Text>
      </View>
    );
  }

  const hasWindows = quota.windows.length > 0;
  const hasBalances = quota.balances.length > 0;
  const isBalanceOnly = hasBalances && !hasWindows;
  const sectionTitle = isBalanceOnly ? "账户余额" : "剩余额度";
  const refreshLabel = isBalanceOnly ? "刷新余额" : "刷新额度";
  const readTimeText = formatQuotaReadTime(quota.asOf ?? quota.readAt);

  // 方案 A 余额横幅（单币种或多币种独立陈列，绝不求和）
  if (variant === "strip" && isBalanceOnly && quota.status !== "auth_error" && quota.status !== "temporary_error") {
    const primaryBalance = quota.balances[0]!;
    return (
      <View
        testID={`pcc-account-quota-${accountId}`}
        style={[
          styles.stripCard,
          {
            backgroundColor: derived.tintSuccess,
            borderColor: derived.borderStrong,
          },
        ]}
      >
        <View style={styles.stripMain}>
          <View style={styles.stripLeft}>
            <Text style={[styles.stripAmount, { color: theme.colors.foreground }]}>{primaryBalance.formatted}</Text>
            <View style={styles.stripMetaCol}>
              <View style={styles.titleRow}>
                <Icon name="Wallet" size={13} color={theme.colors.statusSuccess} />
                <Text style={[styles.title, { color: theme.colors.statusSuccess }]}>{sectionTitle}</Text>
                {quota.plan ? (
                  <View style={[styles.planBadge, { backgroundColor: derived.tintAccent }]}>
                    <Text numberOfLines={1} style={[styles.planBadgeText, { color: theme.colors.accent }]}>
                      {quota.plan}
                    </Text>
                  </View>
                ) : null}
                {readTimeText && quota.status === "ok" ? (
                  <View style={[styles.planBadge, { backgroundColor: theme.colors.surface1 }]}>
                    <Text style={[styles.noteText, { color: theme.colors.statusSuccess }]}>{readTimeText}</Text>
                  </View>
                ) : null}
                {quota.status === "stale" ? (
                  <View style={[styles.staleBadge, { backgroundColor: derived.tintWarning }]}>
                    <Text style={[styles.staleBadgeText, { color: theme.colors.statusWarning }]}>
                      旧读数{readTimeText ? ` · ${readTimeText}` : ""}
                    </Text>
                  </View>
                ) : null}
              </View>
              {primaryBalance.caption || primaryBalance.note ? (
                <Text style={[styles.balanceCaption, { color: theme.colors.foregroundMuted }]}>
                  {[primaryBalance.caption, primaryBalance.note].filter(Boolean).join(" · ")}
                </Text>
              ) : null}
            </View>
          </View>

          <Pressable
            testID={`pcc-account-quota-refresh-${accountId}`}
            accessibilityRole="button"
            accessibilityLabel={`刷新 ${accountLabel} ${sectionTitle}`}
            disabled={loading}
            onPress={onRefresh}
            style={({ pressed }) => [
              styles.stripRefreshBtn,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: derived.borderStrong,
                opacity: loading ? 0.55 : pressed ? 0.8 : 1,
              },
            ]}
          >
            <Icon name="RefreshCw" size={12} color={theme.colors.foreground} />
            <Text style={[styles.refreshText, { color: theme.colors.foreground }]}>
              {loading ? "读取中…" : refreshLabel}
            </Text>
          </Pressable>
        </View>

        {quota.balances.length > 1 ? (
          <View style={[styles.extraBalancesRow, { borderTopColor: derived.borderSubtle }]}>
            {quota.balances.slice(1).map((item, idx) => (
              <View key={`${item.currency}-${idx}`} style={styles.extraBalanceItem}>
                <Text style={[styles.currencyTag, { color: theme.colors.foregroundMuted }]}>{item.currency}</Text>
                <Text style={[styles.extraBalanceAmount, { color: theme.colors.foreground }]}>{item.formatted}</Text>
                {item.caption ? (
                  <Text style={[styles.balanceCaption, { color: theme.colors.foregroundMuted }]}>{item.caption}</Text>
                ) : null}
              </View>
            ))}
          </View>
        ) : null}

        {quota.status === "stale" && quota.staleError ? (
          <View
            testID={`pcc-account-quota-stale-${accountId}`}
            style={[styles.alertBox, { backgroundColor: derived.tintWarning }]}
          >
            <Icon name="Clock" size={12} color={theme.colors.statusWarning} />
            <Text numberOfLines={2} style={[styles.alertText, { color: theme.colors.statusWarning }]}>
              最新刷新失败，暂保留上次成功读数：{quota.staleError}
            </Text>
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <View
      testID={`pcc-account-quota-${accountId}`}
      style={[
        styles.wrap,
        variant === "strip" && [
          styles.stripFallbackCard,
          { backgroundColor: derived.surfaceCard, borderColor: derived.borderSubtle },
        ],
      ]}
    >
      <View style={styles.topline}>
        <View style={styles.titleRow}>
          <Icon name="Wallet" size={13} color={theme.colors.foregroundMuted} />
          <Text style={[styles.title, { color: theme.colors.foreground }]}>{sectionTitle}</Text>
          {quota.plan ? (
            <View style={[styles.planBadge, { backgroundColor: derived.tintAccent }]}>
              <Text numberOfLines={1} style={[styles.planBadgeText, { color: theme.colors.accent }]}>
                {quota.plan}
              </Text>
            </View>
          ) : null}
          {readTimeText && quota.status === "ok" ? (
            <Text style={[styles.noteText, { color: theme.colors.foregroundMuted }]}>{readTimeText}</Text>
          ) : null}
          {quota.status === "stale" ? (
            <View style={[styles.staleBadge, { backgroundColor: derived.tintWarning }]}>
              <Text style={[styles.staleBadgeText, { color: theme.colors.statusWarning }]}>
                旧读数{readTimeText ? ` · ${readTimeText}` : ""}
              </Text>
            </View>
          ) : null}
        </View>

        <Pressable
          testID={`pcc-account-quota-refresh-${accountId}`}
          accessibilityRole="button"
          accessibilityLabel={`刷新 ${accountLabel} ${sectionTitle}`}
          disabled={loading}
          onPress={onRefresh}
          style={({ pressed }) => [
            styles.refreshBtn,
            {
              backgroundColor: pressed ? derived.surfaceHover : "transparent",
              opacity: loading ? 0.55 : 1,
            },
          ]}
        >
          <Icon name="RefreshCw" size={12} color={theme.colors.foregroundMuted} />
          <Text style={[styles.refreshText, { color: theme.colors.foregroundMuted }]}>
            {loading ? "读取中…" : refreshLabel}
          </Text>
        </Pressable>
      </View>

      {quota.status === "auth_error" ? (
        <View
          testID={`pcc-account-quota-error-${accountId}`}
          style={[styles.alertBox, { backgroundColor: derived.tintDanger }]}
        >
          <Icon name="AlertCircle" size={13} color={theme.colors.statusDanger} />
          <Text style={[styles.alertText, { color: theme.colors.statusDanger }]}>
            {quota.message || "凭据鉴权失败，请检查密钥或重新授权"}
          </Text>
        </View>
      ) : null}

      {quota.status === "temporary_error" ? (
        <View
          testID={`pcc-account-quota-error-${accountId}`}
          style={[styles.alertBox, { backgroundColor: derived.tintWarning }]}
        >
          <Icon name="AlertTriangle" size={13} color={theme.colors.statusWarning} />
          <Text style={[styles.alertText, { color: theme.colors.statusWarning }]}>
            {quota.message || "临时查询失败，请稍后重试"}
          </Text>
        </View>
      ) : null}

      {quota.status === "stale" && quota.staleError ? (
        <View
          testID={`pcc-account-quota-stale-${accountId}`}
          style={[styles.alertBox, { backgroundColor: derived.tintWarning }]}
        >
          <Icon name="Clock" size={12} color={theme.colors.statusWarning} />
          <Text numberOfLines={2} style={[styles.alertText, { color: theme.colors.statusWarning }]}>
            最新刷新失败，暂保留上次成功读数：{quota.staleError}
          </Text>
        </View>
      ) : null}

      {hasWindows ? (
        <View style={styles.windowsGrid}>
          {quota.windows.map((win) => {
            const pct = Math.max(0, Math.min(100, win.remainingPercent));
            const barColor =
              pct <= 15
                ? theme.colors.statusDanger
                : pct <= 35
                  ? theme.colors.statusWarning
                  : theme.colors.statusSuccess;
            const resetLabel = formatQuotaResetTime(win.resetAt);
            const pctDisplay = Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;

            return (
              <View key={win.id} style={styles.windowItem}>
                <View style={styles.windowHeader}>
                  <Text numberOfLines={1} style={[styles.windowLabel, { color: theme.colors.foregroundMuted }]}>
                    {win.label}
                  </Text>
                  <Text style={[styles.windowPct, { color: barColor }]}>{pctDisplay}</Text>
                </View>
                <View style={[styles.meterTrack, { backgroundColor: theme.colors.surface2 }]}>
                  <View
                    style={[
                      styles.meterFill,
                      { width: `${pct}%`, backgroundColor: barColor },
                    ]}
                  />
                </View>
                {resetLabel ? (
                  <Text numberOfLines={1} style={[styles.windowReset, { color: theme.colors.foregroundMuted }]}>
                    {resetLabel}
                  </Text>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      {hasBalances ? (
        <View
          style={[
            styles.balanceBox,
            { backgroundColor: theme.colors.surface0, borderColor: derived.borderSubtle },
          ]}
        >
          <View style={styles.balanceList}>
            {quota.balances.map((item, idx) => (
              <View
                key={`${item.currency}-${idx}`}
                style={[
                  styles.balanceItem,
                  idx > 0 && { borderTopWidth: 1, borderTopColor: derived.borderSubtle, paddingTop: 7 },
                ]}
              >
                <View style={styles.balanceMain}>
                  <Text style={[styles.balanceAmount, { color: theme.colors.accent }]}>{item.formatted}</Text>
                  {item.caption ? (
                    <Text style={[styles.balanceCaption, { color: theme.colors.foregroundMuted }]}>
                      {item.caption}
                    </Text>
                  ) : null}
                </View>
                <View style={styles.balanceMeta}>
                  {quota.balances.length > 1 ? (
                    <Text style={[styles.currencyTag, { color: theme.colors.foregroundMuted }]}>
                      {item.currency}
                    </Text>
                  ) : null}
                  {item.note ? (
                    <Text style={[styles.balanceNote, { color: theme.colors.foregroundMuted }]}>
                      {item.note}
                    </Text>
                  ) : null}
                </View>
              </View>
            ))}
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    gap: 8,
  },
  stripFallbackCard: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.card - 1,
    paddingHorizontal: 15,
    paddingVertical: 11,
  },
  stripCard: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.card - 1,
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 8,
  },
  stripMain: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 12,
  },
  stripLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 12,
    flex: 1,
    minWidth: 0,
  },
  stripAmount: {
    fontSize: 22,
    fontWeight: PCC_FONT_WEIGHT.bold,
    fontFamily: MONO_FONT_FAMILY,
  },
  stripMetaCol: {
    gap: 2,
    flex: 1,
    minWidth: 140,
  },
  stripRefreshBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
    flexShrink: 0,
  },
  extraBalancesRow: {
    borderTopWidth: 1,
    paddingTop: 7,
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 12,
  },
  extraBalanceItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  extraBalanceAmount: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    fontFamily: MONO_FONT_FAMILY,
  },
  topline: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap",
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  planBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    maxWidth: 120,
  },
  planBadgeText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  noteText: {
    fontSize: PCC_FONT_SIZE.micro,
  },
  staleBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
  },
  staleBadgeText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  refreshBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: 5,
    flexShrink: 0,
  },
  refreshText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  windowsGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 12,
  },
  windowItem: {
    flex: 1,
    minWidth: 120,
    gap: 4,
  },
  windowHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  windowLabel: {
    fontSize: PCC_FONT_SIZE.micro,
    flexShrink: 1,
  },
  windowPct: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    fontFamily: MONO_FONT_FAMILY,
  },
  meterTrack: {
    height: 5,
    borderRadius: PCC_RADIUS.badge,
    overflow: "hidden",
  },
  meterFill: {
    height: "100%",
    borderRadius: PCC_RADIUS.badge,
  },
  windowReset: {
    fontSize: PCC_FONT_SIZE.micro,
  },
  balanceBox: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 11,
    paddingVertical: 9,
  },
  balanceList: {
    gap: 7,
  },
  balanceItem: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    flexWrap: "wrap",
  },
  balanceMain: {
    gap: 2,
    flexShrink: 1,
    minWidth: 0,
  },
  balanceAmount: {
    fontSize: 17,
    fontWeight: PCC_FONT_WEIGHT.bold,
    fontFamily: MONO_FONT_FAMILY,
  },
  balanceCaption: {
    fontSize: PCC_FONT_SIZE.micro,
  },
  balanceMeta: {
    alignItems: "flex-end",
    gap: 2,
  },
  currencyTag: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    fontFamily: MONO_FONT_FAMILY,
  },
  balanceNote: {
    fontSize: PCC_FONT_SIZE.micro,
  },
  infoBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  infoText: {
    fontSize: PCC_FONT_SIZE.micro,
    flex: 1,
    lineHeight: 15,
  },
  infoStrong: {
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  alertBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  alertText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.medium,
    flex: 1,
    lineHeight: 15,
  },
});
