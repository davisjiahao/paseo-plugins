import { useMemo, useState } from "react"; // 引入本地下拉展开控制与记忆化钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 RN 布局与交互组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入宿主主题色板类型
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui"; // 引入 Paseo 统一 Modal、ScrollView、TextInput 与 Lucide 图标
import type { UpstreamAccountViewSchema } from "../../../shared/rpc"; // 引入脱敏账号只读视图类型
import { StatusPill } from "../../shell/primitives"; // 复用 T01 柔和状态胶囊
import { derivePccTheme } from "../../shell/theme-derive"; // 引入 T01 亮/暗派生色引擎
import {
  getAccountStateMeta,
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
  resolveThemeToneColor,
} from "../../shell/tokens"; // 引入全局设计 Token 与全中文状态色映射
import {
  addGroupMember,
  moveGroupMember,
  removeGroupMember,
  resolveMemberAccountInfo,
  updateGroupMemberAccount,
  updateGroupMemberModel,
  type RouteGroupDraft,
} from "./providers-helpers"; // 引入可视化成员编排纯辅助函数

// 改动原因：T02 升级 RouteGroupModal，使用 Modal.Content scrollable={false} + Flex 单滚体与固定底栏彻底移除固定高度截断与双滚，接入 theme-derive.ts 与宿主 TextInput；影响范围：client/tabs/providers/

type AccountView = typeof UpstreamAccountViewSchema["_output"];

export interface RouteGroupModalProps {
  readonly open: boolean;
  readonly theme: PluginTheme;
  readonly draft: RouteGroupDraft;
  readonly accounts: readonly AccountView[];
  readonly submitting: boolean;
  readonly errorMessage: string | null;
  readonly onChangeDraft: (updater: (prev: RouteGroupDraft) => RouteGroupDraft) => void;
  readonly onSave: () => void;
  readonly onClose: () => void;
}

export function RouteGroupModal({
  open,
  theme,
  draft,
  accounts,
  submitting,
  errorMessage,
  onChangeDraft,
  onSave,
  onClose,
}: RouteGroupModalProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const [expandedAccountPickerIdx, setExpandedAccountPickerIdx] = useState<number | null>(null);
  const accountsById = useMemo(() => new Map(accounts.map((a) => [a.accountId, a])), [accounts]);
  const isEditing = Boolean(draft.groupId);

  if (!open) return null;

  return (
    <Modal
      title={isEditing ? `编辑路由组 (${draft.name})` : "新建路由组"}
      icon={<Icon name="GitBranch" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          setExpandedAccountPickerIdx(null);
          onClose();
        }
      }}
    >
      <Modal.Content
        scrollable={false}
        style={[groupModalStyles.modalContent, { backgroundColor: theme.colors.surface0 }]}
      >
        <View testID="pcc-group-modal" style={groupModalStyles.flexBody}>
          <ScrollView style={groupModalStyles.scrollArea} contentContainerStyle={groupModalStyles.contentGap}>
            {/* 1. 基础信息：组名、别名与启停开关 */}
            <View style={groupModalStyles.fieldGroup}>
              <Text style={[groupModalStyles.fieldLabel, { color: theme.colors.foreground }]}>路由组名称</Text>
              <TextInput
                testID="pcc-group-name-input"
                value={draft.name}
                onChangeText={(text) => onChangeDraft((prev) => ({ ...prev, name: text }))}
                placeholder="路由组名称（唯一，如 normal 或 simple）"
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                style={[
                  groupModalStyles.input,
                  {
                    borderColor: derived.borderSubtle,
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              />
            </View>

            <View style={groupModalStyles.fieldGroup}>
              <Text style={[groupModalStyles.fieldLabel, { color: theme.colors.foreground }]}>对外模型别名</Text>
              <TextInput
                testID="pcc-group-alias-input"
                value={draft.modelAlias}
                onChangeText={(text) => onChangeDraft((prev) => ({ ...prev, modelAlias: text }))}
                placeholder="CLI 调用模型别名（如 group/normal）"
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                style={[
                  groupModalStyles.input,
                  {
                    borderColor: derived.borderSubtle,
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              />
            </View>

            <View
              style={[
                groupModalStyles.switchRow,
                { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
              ]}
            >
              <View style={groupModalStyles.switchTextCol}>
                <Text style={[groupModalStyles.fieldLabel, { color: theme.colors.foreground }]}>路由组状态</Text>
                <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                  {draft.disabled
                    ? "已停用：网关跳过该组且不暴露于 /v1/models"
                    : "已启用：按下方成员顺序依次 Failover"}
                </Text>
              </View>
              <Pressable
                testID="pcc-group-disabled-toggle"
                accessibilityRole="switch"
                accessibilityState={{ checked: !draft.disabled }}
                onPress={() => onChangeDraft((prev) => ({ ...prev, disabled: !prev.disabled }))}
                style={({ pressed }) => [
                  groupModalStyles.stateBtn,
                  {
                    backgroundColor: draft.disabled ? theme.colors.surface2 : derived.tintSuccess,
                    opacity: pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Icon
                  name={draft.disabled ? "PauseCircle" : "CheckCircle2"}
                  size={14}
                  color={draft.disabled ? theme.colors.foregroundMuted : theme.colors.statusSuccess}
                />
                <Text
                  style={[
                    groupModalStyles.btnText,
                    { color: draft.disabled ? theme.colors.foregroundMuted : theme.colors.statusSuccess },
                  ]}
                >
                  {draft.disabled ? "已停用" : "已启用"}
                </Text>
              </Pressable>
            </View>

            {/* 2. 可视化顺序 Failover 成员编排器 */}
            <View style={groupModalStyles.sectionHeader}>
              <View style={groupModalStyles.switchTextCol}>
                <Text style={[groupModalStyles.fieldLabel, { color: theme.colors.foreground }]}>
                  Failover 成员优先级链（{draft.members.length}）
                </Text>
                <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                  按从上到下顺序路由，限流或故障时自动降级至下一顺位成员
                </Text>
              </View>
              <Pressable
                testID="pcc-group-add-member-btn"
                accessibilityRole="button"
                onPress={() => {
                  setExpandedAccountPickerIdx(null);
                  onChangeDraft((prev) => ({ ...prev, members: addGroupMember(prev.members, accounts) }));
                }}
                style={({ pressed }) => [
                  groupModalStyles.softAccentBtn,
                  { backgroundColor: derived.tintAccent, opacity: pressed ? 0.8 : 1 },
                ]}
              >
                <Icon name="Plus" size={13} color={theme.colors.accent} />
                <Text style={[groupModalStyles.btnText, { color: theme.colors.accent }]}>添加备选成员</Text>
              </Pressable>
            </View>

            {draft.members.length === 0 ? (
              <View
                testID="pcc-group-empty-members-notice"
                style={[groupModalStyles.noticeBox, { backgroundColor: derived.tintWarning }]}
              >
                <Text style={[groupModalStyles.captionText, { color: theme.colors.statusWarning }]}>
                  当前暂无成员，请点击上方「添加备选成员」补充至少 1 个上游账号与模型后再保存。
                </Text>
              </View>
            ) : (
              draft.members.map((member, index) => {
                const memberInfo = resolveMemberAccountInfo(member, accountsById);
                const selectedAcct = accountsById.get(member.accountId);
                const declaredModels = selectedAcct?.models ?? [];
                const pickerOpen = expandedAccountPickerIdx === index;
                const statusMeta = memberInfo.state
                  ? getAccountStateMeta(memberInfo.state, memberInfo.cooldownRemainingSec, memberInfo.needsCredentials)
                  : { label: "账号缺失", tone: "danger" as const };

                return (
                  <View
                    key={`${index}-${member.accountId}`}
                    testID={`pcc-group-member-row-${index}`}
                    style={[
                      groupModalStyles.memberCard,
                      { borderColor: derived.borderSubtle, backgroundColor: derived.surfaceCard },
                    ]}
                  >
                    {/* 行头：顺位胶囊 + 柔和状态胶囊 + 上移/下移/移除 */}
                    <View style={groupModalStyles.rowBetween}>
                      <View style={groupModalStyles.rankGroup}>
                        <View
                          style={[
                            groupModalStyles.rankBadge,
                            {
                              backgroundColor: index === 0 ? theme.colors.accent : derived.tintAccent,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              groupModalStyles.rankText,
                              { color: index === 0 ? theme.colors.accentForeground : theme.colors.accent },
                            ]}
                          >
                            顺位 {index + 1}
                          </Text>
                        </View>
                        <StatusPill theme={theme} label={statusMeta.label} tone={statusMeta.tone} showDot size="sm" />
                      </View>

                      <View style={groupModalStyles.actionRow}>
                        <Pressable
                          testID={`pcc-group-member-up-${index}`}
                          accessibilityRole="button"
                          disabled={index === 0}
                          onPress={() => {
                            setExpandedAccountPickerIdx(null);
                            onChangeDraft((prev) => ({ ...prev, members: moveGroupMember(prev.members, index, "up") }));
                          }}
                          style={[
                            groupModalStyles.miniBtn,
                            {
                              backgroundColor: theme.colors.surface2,
                              opacity: index === 0 ? 0.4 : 1,
                            },
                          ]}
                        >
                          <Icon name="ArrowUp" size={12} color={theme.colors.foreground} />
                          <Text style={[groupModalStyles.miniBtnText, { color: theme.colors.foreground }]}>上移</Text>
                        </Pressable>

                        <Pressable
                          testID={`pcc-group-member-down-${index}`}
                          accessibilityRole="button"
                          disabled={index === draft.members.length - 1}
                          onPress={() => {
                            setExpandedAccountPickerIdx(null);
                            onChangeDraft((prev) => ({
                              ...prev,
                              members: moveGroupMember(prev.members, index, "down"),
                            }));
                          }}
                          style={[
                            groupModalStyles.miniBtn,
                            {
                              backgroundColor: theme.colors.surface2,
                              opacity: index === draft.members.length - 1 ? 0.4 : 1,
                            },
                          ]}
                        >
                          <Icon name="ArrowDown" size={12} color={theme.colors.foreground} />
                          <Text style={[groupModalStyles.miniBtnText, { color: theme.colors.foreground }]}>下移</Text>
                        </Pressable>

                        <Pressable
                          testID={`pcc-group-member-remove-${index}`}
                          accessibilityRole="button"
                          onPress={() => {
                            setExpandedAccountPickerIdx(null);
                            onChangeDraft((prev) => ({ ...prev, members: removeGroupMember(prev.members, index) }));
                          }}
                          style={[groupModalStyles.miniBtn, { backgroundColor: derived.tintDanger }]}
                        >
                          <Icon name="Trash2" size={12} color={theme.colors.statusDanger} />
                          <Text style={[groupModalStyles.miniBtnText, { color: theme.colors.statusDanger }]}>移除</Text>
                        </Pressable>
                      </View>
                    </View>

                    {/* 上游账号选择 */}
                    <View style={groupModalStyles.fieldGroup}>
                      <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                        上游账号
                      </Text>
                      <Pressable
                        testID={`pcc-group-member-account-btn-${index}`}
                        accessibilityRole="button"
                        onPress={() => setExpandedAccountPickerIdx(pickerOpen ? null : index)}
                        style={[
                          groupModalStyles.selectorBtn,
                          {
                            borderColor: pickerOpen ? theme.colors.accent : derived.borderSubtle,
                            backgroundColor: theme.colors.surface0,
                          },
                        ]}
                      >
                        <Text style={[groupModalStyles.selectorText, { color: theme.colors.foreground }]}>
                          {member.accountId
                            ? `${memberInfo.label} (${memberInfo.protocolLabel})`
                            : "请选择上游账号..."}
                        </Text>
                        <Icon
                          name={pickerOpen ? "ChevronUp" : "ChevronDown"}
                          size={14}
                          color={theme.colors.foregroundMuted}
                        />
                      </Pressable>

                      {pickerOpen ? (
                        <View
                          testID={`pcc-group-member-account-list-${index}`}
                          style={[
                            groupModalStyles.dropdownBox,
                            { borderColor: derived.borderSubtle, backgroundColor: theme.colors.surface0 },
                          ]}
                        >
                          {accounts.length === 0 ? (
                            <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                              暂无上游账号，请先在「上游账号」分段添加账号。
                            </Text>
                          ) : (
                            accounts.map((acct) => {
                              const selected = acct.accountId === member.accountId;
                              const acctMeta = getAccountStateMeta(acct.state, undefined, acct.needsCredentials);
                              const acctTone = resolveThemeToneColor(theme, acctMeta.tone);
                              return (
                                <Pressable
                                  key={acct.accountId}
                                  testID={`pcc-group-member-account-opt-${index}-${acct.accountId}`}
                                  accessibilityRole="button"
                                  onPress={() => {
                                    onChangeDraft((prev) => ({
                                      ...prev,
                                      members: updateGroupMemberAccount(
                                        prev.members,
                                        index,
                                        acct.accountId,
                                        accountsById,
                                      ),
                                    }));
                                    setExpandedAccountPickerIdx(null);
                                  }}
                                  style={[
                                    groupModalStyles.dropdownItem,
                                    {
                                      borderColor: selected ? theme.colors.accent : derived.borderSubtle,
                                      backgroundColor: selected ? derived.surfaceSelected : theme.colors.surface1,
                                    },
                                  ]}
                                >
                                  <View style={groupModalStyles.rankGroup}>
                                    <View style={[groupModalStyles.healthDot, { backgroundColor: acctTone }]} />
                                    <Text style={[groupModalStyles.btnText, { color: theme.colors.foreground }]}>
                                      {acct.label}
                                    </Text>
                                    <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                                      {acct.authType === "oauth" ? `OAuth:${acct.oauthProvider}` : acct.protocol}
                                    </Text>
                                  </View>
                                  <Text style={[groupModalStyles.captionText, { color: acctTone }]}>
                                    {acctMeta.label}
                                  </Text>
                                </Pressable>
                              );
                            })
                          )}
                        </View>
                      ) : null}
                    </View>

                    {/* 上游模型选择器 */}
                    <View style={groupModalStyles.fieldGroup}>
                      <Text style={[groupModalStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                        上游模型（可从该账号已声明模型点选或手输补充）
                      </Text>
                      {declaredModels.length > 0 ? (
                        <View style={groupModalStyles.actionRow}>
                          {declaredModels.map((modelId) => {
                            const active = member.upstreamModel === modelId;
                            return (
                              <Pressable
                                key={modelId}
                                testID={`pcc-group-member-model-opt-${index}-${modelId}`}
                                accessibilityRole="button"
                                onPress={() =>
                                  onChangeDraft((prev) => ({
                                    ...prev,
                                    members: updateGroupMemberModel(prev.members, index, modelId),
                                  }))
                                }
                                style={[
                                  groupModalStyles.modelChip,
                                  {
                                    borderColor: active ? theme.colors.accent : derived.borderSubtle,
                                    backgroundColor: active ? derived.tintAccent : theme.colors.surface0,
                                  },
                                ]}
                              >
                                <Text
                                  style={[
                                    groupModalStyles.captionText,
                                    { color: active ? theme.colors.accent : theme.colors.foreground },
                                  ]}
                                >
                                  {modelId}
                                </Text>
                              </Pressable>
                            );
                          })}
                        </View>
                      ) : null}
                      <TextInput
                        testID={`pcc-group-member-model-input-${index}`}
                        value={member.upstreamModel}
                        onChangeText={(text) =>
                          onChangeDraft((prev) => ({
                            ...prev,
                            members: updateGroupMemberModel(prev.members, index, text),
                          }))
                        }
                        placeholder={
                          declaredModels.length > 0
                            ? `输入或微调模型 ID（已选账号支持 ${declaredModels.slice(0, 3).join(", ")}）`
                            : "手输上游模型 ID（如 GLM-5.4 或 gpt-4.1）"
                        }
                        placeholderTextColor={theme.colors.foregroundMuted}
                        autoCapitalize="none"
                        style={[
                          groupModalStyles.input,
                          {
                            borderColor: derived.borderSubtle,
                            color: theme.colors.foreground,
                            backgroundColor: theme.colors.surface0,
                          },
                        ]}
                      />
                    </View>
                  </View>
                );
              })
            )}

            {errorMessage ? (
              <View
                testID="pcc-group-form-error"
                accessibilityRole="alert"
                style={[groupModalStyles.errorBox, { backgroundColor: derived.tintDanger }]}
              >
                <Text style={[groupModalStyles.errorText, { color: theme.colors.statusDanger }]}>{errorMessage}</Text>
              </View>
            ) : null}
          </ScrollView>

          {/* 固定底栏：取消与保存 */}
          <View
            style={[
              groupModalStyles.footerRow,
              {
                borderTopColor: derived.borderSubtle,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          >
            <Pressable
              testID="pcc-group-modal-cancel-btn"
              accessibilityRole="button"
              disabled={submitting}
              onPress={() => {
                setExpandedAccountPickerIdx(null);
                onClose();
              }}
              style={({ pressed }) => [
                groupModalStyles.btn,
                {
                  borderColor: derived.borderStrong,
                  backgroundColor: theme.colors.surface1,
                  opacity: submitting ? 0.5 : pressed ? 0.8 : 1,
                },
              ]}
            >
              <Text style={[groupModalStyles.btnText, { color: theme.colors.foreground }]}>取消</Text>
            </Pressable>

            <Pressable
              testID="pcc-group-save-btn"
              accessibilityRole="button"
              disabled={submitting}
              onPress={onSave}
              style={({ pressed }) => [
                groupModalStyles.primaryBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: submitting ? 0.6 : pressed ? 0.85 : 1,
                },
              ]}
            >
              <Icon name="Check" size={14} color={theme.colors.accentForeground} />
              <Text style={[groupModalStyles.btnText, { color: theme.colors.accentForeground }]}>
                {submitting ? "保存中..." : isEditing ? "保存修改" : "创建路由组"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

const groupModalStyles = StyleSheet.create({
  modalContent: {
    flex: 1,
    minHeight: 0,
  },
  flexBody: {
    flex: 1,
    minHeight: 0,
    flexDirection: "column",
  },
  scrollArea: {
    flex: 1,
    minHeight: 0,
  },
  contentGap: {
    gap: PCC_SPACING.md,
    paddingBottom: PCC_SPACING.md,
  },
  fieldGroup: {
    gap: PCC_SPACING.xs,
  },
  fieldLabel: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  captionText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  input: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: PCC_FONT_SIZE.cardTitle,
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: PCC_SPACING.sm,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.item,
    padding: PCC_SPACING.md,
  },
  switchTextCol: {
    flex: 1,
    gap: 2,
  },
  stateBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
  },
  softAccentBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: PCC_RADIUS.control,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  memberCard: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.item,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  rankGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  rankBadge: {
    borderRadius: PCC_RADIUS.badge,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  rankText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  healthDot: {
    width: 7,
    height: 7,
    borderRadius: PCC_RADIUS.badge,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  btn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 32,
    paddingHorizontal: 12,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 32,
    paddingHorizontal: 14,
    borderRadius: PCC_RADIUS.control,
  },
  btnText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  miniBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
  },
  miniBtnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  selectorBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  selectorText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  dropdownBox: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    padding: 6,
    gap: 6,
  },
  dropdownItem: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  modelChip: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.badge,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  noticeBox: {
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  errorBox: {
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  errorText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.md,
    borderTopWidth: 1,
  },
});
