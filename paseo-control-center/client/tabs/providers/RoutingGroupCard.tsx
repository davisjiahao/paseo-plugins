import { Fragment, useMemo, useState } from "react"; // 引入卡片悬停与记忆化派生主题钩子
import { Platform, Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 RN 布局与交互组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 宿主主题类型
import { Icon } from "@getpaseo/plugin/client/ui"; // 引入宿主 Lucide 图标
import type { RoutingGroupViewSchema, providersTestGroupRpc } from "../../../shared/rpc"; // 引入路由组视图与试跑结果契约
import { CopyableBadge, IconActionButton, StatusPill, ToggleSwitch } from "../../shell/primitives"; // 复用 T01 无重描边全局原语
import { derivePccTheme } from "../../shell/theme-derive"; // 复用 T01 亮/暗派生色引擎
import {
  getAccountStateMeta,
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  resolveThemeToneColor,
} from "../../shell/tokens"; // 复用全站设计 Token 与中文状态映射
import type { AccountView } from "./providers-grouping";
import { resolveMemberAccountInfo } from "./providers-helpers"; // 复用成员可读解析函数

// 改动原因：T02 抽离路由组卡片 RoutingGroupCard；业务背景：可视化 Failover 链路（序号胶囊 + → 连接符 + 首顺位高亮 + 故障提示点）、一键复制别名、ToggleSwitch 开关与层次分明的底栏动作；影响范围：client/tabs/providers/

const MONO_FONT_FAMILY = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

export type RoutingGroupView = typeof RoutingGroupViewSchema["_output"];
export type TestGroupResult = Extract<typeof providersTestGroupRpc.output["_output"], { ok: true }>;
export type GroupTestCacheEntry = { ok: true; data: TestGroupResult } | { ok: false; message: string };

export interface RoutingGroupCardProps { // 路由组卡片外部属性
  readonly theme: PluginTheme;
  readonly group: RoutingGroupView;
  readonly accountsById: ReadonlyMap<string, AccountView>;
  readonly aliasCollisions: readonly string[];
  readonly testResult?: GroupTestCacheEntry;
  readonly isTesting: boolean;
  readonly onTestDryRun: (group: RoutingGroupView) => void;
  readonly onProbeFirst: (group: RoutingGroupView) => void;
  readonly onOpenPlayground?: (group: RoutingGroupView) => void;
  readonly onEdit: (group: RoutingGroupView) => void;
  readonly onToggleDisabled: (group: RoutingGroupView) => void;
  readonly onDelete: (group: RoutingGroupView) => void;
}

function formatTestGroupStatusReason(reason: TestGroupResult["statusReason"]): string { // 试跑外层就绪状态中文解释
  switch (reason) {
    case "ready":
      return "路由组就绪";
    case "group_disabled":
      return "路由组已停用";
    case "empty_group":
      return "路由组无成员";
    default:
      return "暂无可用候选成员";
  }
}

function formatSkippedReason(reason: string): string { // 试跑跳过成员原因中文映射
  switch (reason) {
    case "missing_account":
      return "账号已被删除";
    case "cooldown":
      return "账号冷却中";
    case "auth_expired":
      return "凭据已过期";
    case "disabled":
      return "账号已禁用";
    case "invalid_target":
      return "目标地址无效";
    case "api_key_required":
      return "缺少 Vault 凭据";
    default:
      return reason;
  }
}

export function RoutingGroupCard({
  theme,
  group,
  accountsById,
  aliasCollisions,
  testResult,
  isTesting,
  onTestDryRun,
  onProbeFirst,
  onOpenPlayground,
  onEdit,
  onToggleDisabled,
  onDelete,
}: RoutingGroupCardProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const [hovered, setHovered] = useState(false);
  const isDisabled = Boolean(group.disabled);

  return (
    <Pressable
      testID={`pcc-group-row-${group.groupId}`}
      accessible={false}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={[
        groupCardStyles.card,
        {
          backgroundColor: derived.surfaceCard,
          borderColor: hovered ? derived.borderStrong : derived.borderSubtle,
        },
      ]}
    >
      <View style={groupCardStyles.body}>
        {/* 头部：组名 + 可复制模型别名 + 状态胶囊 + 右上角 ToggleSwitch */}
        <View style={groupCardStyles.headerRow}>
          <View style={groupCardStyles.headerLeft}>
            <Text style={[groupCardStyles.groupName, { color: theme.colors.foreground }]}>
              {group.name}
            </Text>
            <CopyableBadge
              testID={`pcc-group-alias-copy-${group.groupId}`}
              theme={theme}
              text={group.modelAlias}
              tone="accent"
              toastMessage={`已复制模型别名 ${group.modelAlias}`}
              accessibilityLabel={`复制路由组模型别名 ${group.modelAlias}`}
            />
            <StatusPill
              testID={`pcc-group-status-${group.groupId}`}
              theme={theme}
              label={isDisabled ? "已停用" : "已启用"}
              tone={isDisabled ? "muted" : "success"}
              showDot
              size="sm"
            />
          </View>

          <ToggleSwitch
            testID={`pcc-group-toggle-${group.groupId}`}
            theme={theme}
            checked={!isDisabled}
            onChange={() => onToggleDisabled(group)}
            accessibilityLabel={isDisabled ? `启用路由组 ${group.name}` : `停用路由组 ${group.name}`}
          />
        </View>

        {/* 可视化顺序 Failover 链路：带序号胶囊 + → 连接符，首顺位高亮，缺失/禁用带醒目提示点 */}
        {group.members.length === 0 ? (
          <View
            testID={`pcc-group-empty-${group.groupId}`}
            style={[groupCardStyles.emptyNotice, { backgroundColor: derived.tintWarning }]}
          >
            <Icon name="AlertTriangle" size={13} color={theme.colors.statusWarning} />
            <Text style={[groupCardStyles.captionText, { color: theme.colors.statusWarning }]}>
              暂无成员，请点击编辑补充至少 1 个备选上游
            </Text>
          </View>
        ) : (
          <View style={groupCardStyles.chainRow}>
            {group.members.map((member, idx) => {
              const info = resolveMemberAccountInfo(member, accountsById);
              const memberMeta = info.state
                ? getAccountStateMeta(info.state, info.cooldownRemainingSec, info.needsCredentials)
                : { label: "账号已删除", tone: "danger" as const };
              const memberColor = resolveThemeToneColor(theme, memberMeta.tone);
              const isPrimary = idx === 0 && !isDisabled;
              const hasIssue = info.missing || memberMeta.tone !== "success";

              return (
                <Fragment key={`${group.groupId}-${idx}-${member.accountId}`}>
                  {idx > 0 ? (
                    <Text style={[groupCardStyles.arrow, { color: theme.colors.foregroundMuted }]}>→</Text>
                  ) : null}
                  <View
                    style={[
                      groupCardStyles.memberNode,
                      {
                        backgroundColor: isPrimary ? derived.surfaceSelected : theme.colors.surface0,
                        borderColor: hasIssue
                          ? memberColor
                          : isPrimary
                            ? derived.borderStrong
                            : derived.borderSubtle,
                      },
                    ]}
                  >
                    <View
                      style={[
                        groupCardStyles.rankPill,
                        {
                          backgroundColor: isPrimary ? theme.colors.accent : theme.colors.surface2,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          groupCardStyles.rankText,
                          { color: isPrimary ? theme.colors.accentForeground : theme.colors.foregroundMuted },
                        ]}
                      >
                        {idx + 1}
                      </Text>
                    </View>
                    <Text numberOfLines={1} style={[groupCardStyles.memberLabel, { color: theme.colors.foreground }]}>
                      {info.label}
                    </Text>
                    <Text numberOfLines={1} style={[groupCardStyles.memberModel, { color: theme.colors.accent }]}>
                      {member.upstreamModel}
                    </Text>
                    <View style={[groupCardStyles.statusDot, { backgroundColor: memberColor }]} />
                    {hasIssue ? (
                      <Text style={[groupCardStyles.issueText, { color: memberColor }]}>
                        {memberMeta.label}
                      </Text>
                    ) : null}
                  </View>
                </Fragment>
              );
            })}
          </View>
        )}

        {/* 别名与账号模型重名提示 */}
        {aliasCollisions.length > 0 ? (
          <View style={[groupCardStyles.collisionBanner, { backgroundColor: derived.tintWarning }]}>
            <Icon name="Info" size={12} color={theme.colors.statusWarning} />
            <Text style={[groupCardStyles.captionText, { color: theme.colors.statusWarning, flex: 1 }]}>
              别名 {group.modelAlias} 与可用账号（{aliasCollisions.join("、")}）的声明模型重名，网关将优先命中本组。
            </Text>
          </View>
        ) : null}

        {/* 内联试跑 / 首候选实探结果 */}
        {testResult ? (
          <View
            testID={`pcc-group-test-result-${group.groupId}`}
            style={[
              groupCardStyles.resultBanner,
              {
                backgroundColor: testResult.ok
                  ? testResult.data.probe
                    ? testResult.data.probe.ok
                      ? derived.tintSuccess
                      : derived.tintDanger
                    : testResult.data.statusReason === "ready"
                      ? derived.tintSuccess
                      : derived.tintWarning
                  : derived.tintDanger,
              },
            ]}
          >
            {!testResult.ok ? (
              <Text style={[groupCardStyles.captionText, { color: theme.colors.statusDanger }]}>
                {testResult.message}
              </Text>
            ) : (
              <View style={groupCardStyles.resultLines}>
                <Text style={[groupCardStyles.resultTitle, { color: theme.colors.foreground }]}>
                  校验结论：{formatTestGroupStatusReason(testResult.data.statusReason)} · 可用候选{" "}
                  {testResult.data.candidates.length} 个
                  {testResult.data.skipped.length > 0 ? ` · 跳过 ${testResult.data.skipped.length} 个` : ""}
                </Text>
                {testResult.data.candidates.length > 0 ? (
                  <Text style={[groupCardStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                    候选链路：
                    {testResult.data.candidates
                      .map((c, idx) => `${idx + 1}. ${c.label} (${c.upstreamModel})`)
                      .join(" → ")}
                  </Text>
                ) : null}
                {testResult.data.skipped.length > 0 ? (
                  <Text style={[groupCardStyles.captionText, { color: theme.colors.statusWarning }]}>
                    已跳过：
                    {testResult.data.skipped
                      .map((s) => `${s.label ?? s.accountId} (${formatSkippedReason(s.reason)})`)
                      .join("、")}
                  </Text>
                ) : null}
                {testResult.data.probe ? (
                  <Text
                    style={[
                      groupCardStyles.captionText,
                      {
                        color: testResult.data.probe.ok ? theme.colors.statusSuccess : theme.colors.statusDanger,
                      },
                    ]}
                  >
                    首候选实探（
                    {accountsById.get(testResult.data.probe.attemptedAccountId)?.label ??
                      testResult.data.probe.attemptedAccountId}{" "}
                    · {testResult.data.probe.upstreamModel}）：
                    {testResult.data.probe.ok ? "成功" : "失败"} · {testResult.data.probe.latencyMs}ms
                    {testResult.data.probe.statusCode ? ` · HTTP ${testResult.data.probe.statusCode}` : ""} ·{" "}
                    {testResult.data.probe.message}
                  </Text>
                ) : null}
              </View>
            )}
          </View>
        ) : null}
      </View>

      {/* 底部动作栏：左试跑验证 + 轻次按钮实探首候选；右安静编辑与删除图标按钮 */}
      <View
        style={[
          groupCardStyles.footer,
          {
            borderTopColor: derived.borderSubtle,
            backgroundColor: hovered ? derived.surfaceHover : "transparent",
          },
        ]}
      >
        <View style={groupCardStyles.footerLeft}>
          <Pressable
            testID={`pcc-group-test-${group.groupId}`}
            accessibilityRole="button"
            disabled={isTesting}
            onPress={() => onTestDryRun(group)}
            style={({ pressed }) => [
              groupCardStyles.primarySoftBtn,
              {
                backgroundColor: derived.tintAccent,
                opacity: isTesting ? 0.55 : pressed ? 0.8 : 1,
              },
            ]}
          >
            <Icon name="Play" size={12} color={theme.colors.accent} />
            <Text style={[groupCardStyles.btnText, { color: theme.colors.accent }]}>
              {isTesting ? "试跑中..." : "试跑验证"}
            </Text>
          </Pressable>

          <Pressable
            testID={`pcc-group-probe-${group.groupId}`}
            accessibilityRole="button"
            disabled={isTesting}
            onPress={() => onProbeFirst(group)}
            style={({ pressed }) => [
              groupCardStyles.secondarySoftBtn,
              {
                backgroundColor: theme.colors.surface2,
                opacity: isTesting ? 0.55 : pressed ? 0.8 : 1,
              },
            ]}
          >
            <Icon name="Activity" size={12} color={theme.colors.foregroundMuted} />
            <Text style={[groupCardStyles.btnText, { color: theme.colors.foreground }]}>实探首候选</Text>
          </Pressable>

          {onOpenPlayground ? (
            <Pressable
              testID={`pcc-group-playground-${group.groupId}`}
              accessibilityRole="button"
              onPress={() => onOpenPlayground(group)}
              style={({ pressed }) => [
                groupCardStyles.secondarySoftBtn,
                {
                  backgroundColor: theme.colors.surface2,
                  opacity: pressed ? 0.8 : 1,
                },
              ]}
            >
              <Icon name="Terminal" size={12} color={theme.colors.accent} />
              <Text style={[groupCardStyles.btnText, { color: theme.colors.foreground }]}>协议调试</Text>
            </Pressable>
          ) : null}
        </View>

        <View style={groupCardStyles.footerRight}>
          <IconActionButton
            testID={`pcc-group-edit-${group.groupId}`}
            theme={theme}
            icon="Pencil"
            size={13}
            title="编辑路由组"
            accessibilityLabel={`编辑路由组 ${group.name}`}
            onPress={() => onEdit(group)}
          />
          <IconActionButton
            testID={`pcc-group-delete-${group.groupId}`}
            theme={theme}
            icon="Trash2"
            tone="danger"
            size={13}
            title="删除路由组"
            accessibilityLabel={`删除路由组 ${group.name}`}
            onPress={() => onDelete(group)}
          />
        </View>
      </View>
    </Pressable>
  );
}

const groupCardStyles = StyleSheet.create({
  card: {
    borderRadius: PCC_RADIUS.card - 1,
    borderWidth: 1,
    overflow: "hidden",
  },
  body: {
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 11,
    gap: 9,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 7,
    flex: 1,
    minWidth: 0,
  },
  groupName: {
    fontSize: PCC_FONT_SIZE.section,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  chainRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  arrow: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  memberNode: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 8,
    paddingVertical: 5,
    maxWidth: "100%",
  },
  rankPill: {
    width: 17,
    height: 17,
    borderRadius: PCC_RADIUS.badge,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  rankText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  memberLabel: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
    flexShrink: 1,
  },
  memberModel: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: MONO_FONT_FAMILY,
    flexShrink: 1,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: PCC_RADIUS.badge,
    flexShrink: 0,
  },
  issueText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  emptyNotice: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  collisionBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  resultBanner: {
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  resultLines: {
    gap: 3,
  },
  resultTitle: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  captionText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderTopWidth: 1,
  },
  footerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  footerRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  primarySoftBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 26,
    paddingHorizontal: 10,
    borderRadius: 6,
  },
  secondarySoftBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 26,
    paddingHorizontal: 10,
    borderRadius: 6,
  },
  btnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});
