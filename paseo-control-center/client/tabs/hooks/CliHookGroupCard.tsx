import { useMemo, useState } from "react"; // 引入 React 状态与记忆化钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 React Native 布局与交互组件
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题色板类型
import { Icon, TextInput } from "@getpaseo/plugin/client/ui"; // 引入宿主统一 TextInput 与图标组件
import { IconActionButton, SegmentedControl, StatusPill } from "../../shell/primitives"; // 引入 T01 无重描边 UI 原语
import { derivePccTheme } from "../../shell/theme-derive"; // 引入亮/暗派生色引擎
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
} from "../../shell/tokens"; // 引入全站共享设计 Token
import {
  HOOK_EVENT_PRESETS,
  getHookGroupOwnerMeta,
  type CliHookGroupItem,
  type HookEditorMode,
  type StructuredHookEntryDraft,
} from "./hooks-tab-helpers"; // 引入 Hook 分组与结构化草稿类型

// 改动原因：T03b 抽离 CliHookGroupCard 子卡组件以瘦身 HooksTab.tsx：硬锁组降权去噪（隐藏无意义置灰大按钮，仅保留柔和锁徽标与可展开只读说明），用户组使用柔和操作按钮与 SegmentedControl 双模式编辑器，完整保留全部 pcc-hook-* testID 契约；影响范围：client/tabs/hooks/

export interface CliHookGroupCardProps { // 单个 CLI Hook 分组卡片入参
  readonly theme: PluginTheme;
  readonly group: CliHookGroupItem;
  readonly isCompact: boolean;
  readonly isEditing: boolean;
  readonly editorMode: HookEditorMode;
  readonly structuredDrafts: readonly StructuredHookEntryDraft[];
  readonly draftJson: string;
  readonly editError: string | null;
  readonly previewBusy: boolean;
  readonly onStartEdit: (group: CliHookGroupItem) => void;
  readonly onRequestClear: (group: CliHookGroupItem) => void;
  readonly onSwitchEditorMode: (mode: HookEditorMode) => void;
  readonly onUpdateDraftField: (
    entryId: string,
    patch: Partial<Pick<StructuredHookEntryDraft, "event" | "matcher" | "command">>,
  ) => void;
  readonly onAddDraftEntry: (targetId: CliHookGroupItem["targetId"]) => void;
  readonly onRemoveDraftEntry: (entryId: string) => void;
  readonly onChangeDraftJson: (text: string) => void;
  readonly onRequestPreviewSave: (group: CliHookGroupItem) => void;
  readonly onCancelEdit: () => void;
}

export function CliHookGroupCard({
  theme,
  group,
  isCompact,
  isEditing,
  editorMode,
  structuredDrafts,
  draftJson,
  editError,
  previewBusy,
  onStartEdit,
  onRequestClear,
  onSwitchEditorMode,
  onUpdateDraftField,
  onAddDraftEntry,
  onRemoveDraftEntry,
  onChangeDraftJson,
  onRequestPreviewSave,
  onCancelEdit,
}: CliHookGroupCardProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const [lockedReasonExpanded, setLockedReasonExpanded] = useState(false); // 硬锁组只读说明折叠态
  const ownerMeta = getHookGroupOwnerMeta(group.owner);

  const editorModeItems = useMemo(
    () => [
      {
        value: "structured" as const,
        label: "结构化表单",
        testID: `pcc-hook-mode-structured-${group.groupId}`,
      },
      {
        value: "json" as const,
        label: "高级 JSON",
        testID: `pcc-hook-mode-json-${group.groupId}`,
      },
    ],
    [group.groupId],
  );

  // ==================== 1. 硬锁分组：降权静谧呈现，无置灰大按钮 ====================
  if (group.locked) {
    return (
      <View
        testID={`pcc-hook-group-${group.groupId}`}
        style={[
          cardStyles.lockedCard,
          {
            backgroundColor: derived.surfaceHover,
            borderColor: derived.borderSubtle,
          },
        ]}
      >
        <Pressable
          testID={`pcc-hook-locked-toggle-${group.groupId}`}
          accessibilityRole="button"
          accessibilityState={{ expanded: lockedReasonExpanded }}
          onPress={() => setLockedReasonExpanded((prev) => !prev)}
          style={({ pressed }) => [cardStyles.lockedHeader, { opacity: pressed ? 0.82 : 1 }]}
        >
          <View style={cardStyles.titleGroup}>
            <Icon
              name={lockedReasonExpanded ? "ChevronDown" : "ChevronRight"}
              size={13}
              color={theme.colors.foregroundMuted}
            />
            <Text style={[cardStyles.lockedTitle, { color: theme.colors.foreground }]}>
              {group.groupId}
            </Text>
            <StatusPill
              theme={theme}
              label={ownerMeta.label}
              tone={ownerMeta.tone}
              showDot={false}
              testID={`pcc-hook-owner-badge-${group.groupId}`}
            />
            <View style={[cardStyles.countChip, { backgroundColor: theme.colors.surface2 }]}>
              <Text style={[cardStyles.countChipText, { color: theme.colors.foregroundMuted }]}>
                {group.entries.length} 条系统钩子
              </Text>
            </View>
          </View>

          <View
            testID={`pcc-hook-lock-badge-${group.groupId}`}
            style={[cardStyles.lockBadge, { backgroundColor: theme.colors.surface2 }]}
          >
            <Icon name="Lock" size={11} color={theme.colors.foregroundMuted} />
            <Text style={[cardStyles.lockBadgeText, { color: theme.colors.foregroundMuted }]}>
              只读硬锁{group.owner === "herdr" ? " · 由 herdr 管理" : ""}
            </Text>
          </View>
        </Pressable>

        {lockedReasonExpanded && (
          <View
            testID={`pcc-hook-locked-detail-${group.groupId}`}
            style={[cardStyles.lockedDetail, { borderTopColor: derived.borderSubtle }]}
          >
            <Text style={[cardStyles.monoMeta, { color: theme.colors.foregroundMuted }]}>
              文件：{group.filePath} · 条目数：{group.entries.length}
            </Text>
            <Text style={[cardStyles.captionText, { color: theme.colors.foregroundMuted }]}>
              {group.reason ??
                "该分组受系统只读硬锁保护，PCC 仅展示只读状态，严禁覆写或清空。"}
            </Text>
          </View>
        )}
      </View>
    );
  }

  // ==================== 2. 可编辑用户分组 ====================
  return (
    <View
      testID={`pcc-hook-group-${group.groupId}`}
      style={[
        cardStyles.userCard,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: isEditing ? theme.colors.accent : derived.borderSubtle,
        },
      ]}
    >
      <View style={cardStyles.headerRow}>
        <View style={cardStyles.titleGroup}>
          <Text style={[cardStyles.groupTitle, { color: theme.colors.foreground }]}>
            {group.groupId}
          </Text>
          <StatusPill
            theme={theme}
            label={ownerMeta.label}
            tone={ownerMeta.tone}
            testID={`pcc-hook-owner-badge-${group.groupId}`}
          />
          <View style={[cardStyles.countChip, { backgroundColor: theme.colors.surface2 }]}>
            <Text style={[cardStyles.countChipText, { color: theme.colors.foregroundMuted }]}>
              {group.entries.length} 条规则
            </Text>
          </View>
        </View>

        <View style={cardStyles.actionRow}>
          <Pressable
            testID={`pcc-hook-edit-btn-${group.groupId}`}
            accessibilityRole="button"
            onPress={() => onStartEdit(group)}
            style={({ pressed }) => [
              cardStyles.softBtn,
              {
                backgroundColor: isEditing ? derived.tintAccent : theme.colors.surface2,
                opacity: pressed ? 0.78 : 1,
              },
            ]}
          >
            <Icon
              name="Edit3"
              size={12}
              color={isEditing ? theme.colors.accent : theme.colors.foreground}
            />
            <Text
              style={[
                cardStyles.softBtnText,
                { color: isEditing ? theme.colors.accent : theme.colors.foreground },
              ]}
            >
              {isEditing ? "编辑中" : "编辑"}
            </Text>
          </Pressable>

          <IconActionButton
            theme={theme}
            icon="Trash2"
            label={isCompact ? undefined : "清空"}
            tone="danger"
            size={13}
            disabled={previewBusy}
            title={`清空用户组 ${group.groupId}`}
            accessibilityLabel={`清空用户组 ${group.groupId}`}
            testID={`pcc-hook-delete-btn-${group.groupId}`}
            onPress={() => onRequestClear(group)}
          />
        </View>
      </View>

      <Text numberOfLines={1} style={[cardStyles.monoMeta, { color: theme.colors.foregroundMuted }]}>
        {group.filePath}
      </Text>
      {group.reason && (
        <Text style={[cardStyles.captionText, { color: theme.colors.foregroundMuted }]}>
          {group.reason}
        </Text>
      )}

      {isEditing && (
        <View
          style={[
            cardStyles.editorBox,
            {
              borderColor: derived.borderSubtle,
              backgroundColor: theme.colors.surface0,
            },
          ]}
        >
          {/* 结构化表单 / 高级 JSON 切换分段器 */}
          <View style={cardStyles.headerRow}>
            <SegmentedControl
              theme={theme}
              items={editorModeItems}
              value={editorMode}
              onChange={onSwitchEditorMode}
              compact={isCompact}
            />

            {editorMode === "structured" && (
              <Pressable
                testID={`pcc-hook-entry-add-${group.groupId}`}
                accessibilityRole="button"
                onPress={() => onAddDraftEntry(group.targetId)}
                style={({ pressed }) => [
                  cardStyles.softBtn,
                  {
                    backgroundColor: derived.tintAccent,
                    opacity: pressed ? 0.78 : 1,
                  },
                ]}
              >
                <Icon name="Plus" size={12} color={theme.colors.accent} />
                <Text style={[cardStyles.softBtnText, { color: theme.colors.accent }]}>新增条目</Text>
              </Pressable>
            )}
          </View>

          {editorMode === "structured" ? (
            <View testID={`pcc-hook-structured-editor-${group.groupId}`} style={cardStyles.draftList}>
              {structuredDrafts.length === 0 ? (
                <Text style={[cardStyles.captionText, { color: theme.colors.foregroundMuted }]}>
                  当前用户组暂无条目；点击「新增条目」添加，或直接点击「保存（预览 Diff）」清空。
                </Text>
              ) : (
                structuredDrafts.map((draft, idx) => {
                  const extraCount = Object.keys(draft.extraFields).length;
                  return (
                    <View
                      key={draft.id}
                      testID={`pcc-hook-entry-card-${group.groupId}-${idx}`}
                      style={[
                        cardStyles.entryCard,
                        {
                          borderColor: derived.borderSubtle,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <View style={cardStyles.headerRow}>
                        <View style={cardStyles.titleGroup}>
                          <Text style={[cardStyles.entryTitle, { color: theme.colors.foreground }]}>
                            条目 #{idx + 1}
                          </Text>
                          {extraCount > 0 && (
                            <StatusPill
                              theme={theme}
                              label={`含 ${extraCount} 个扩展字段（自动保留）`}
                              tone="muted"
                              showDot={false}
                            />
                          )}
                        </View>

                        <IconActionButton
                          theme={theme}
                          icon="Trash2"
                          label="移除"
                          tone="danger"
                          size={12}
                          accessibilityLabel={`移除条目 ${idx + 1}`}
                          testID={`pcc-hook-entry-remove-${group.groupId}-${idx}`}
                          onPress={() => onRemoveDraftEntry(draft.id)}
                        />
                      </View>

                      {/* 触发事件 + 快捷候选胶囊 */}
                      <View style={cardStyles.fieldBlock}>
                        <Text style={[cardStyles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          触发事件（event）
                        </Text>
                        <TextInput
                          testID={`pcc-hook-entry-event-${group.groupId}-${idx}`}
                          value={draft.event}
                          onChangeText={(text) => onUpdateDraftField(draft.id, { event: text })}
                          placeholder="如 PreToolUse / PostToolUse / Stop"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          style={[
                            cardStyles.singleInput,
                            {
                              borderColor: derived.borderStrong,
                              backgroundColor: theme.colors.surface0,
                              color: theme.colors.foreground,
                            },
                          ]}
                        />
                        <View style={cardStyles.presetRow}>
                          {HOOK_EVENT_PRESETS.map((preset) => {
                            const active = draft.event === preset;
                            return (
                              <Pressable
                                key={preset}
                                accessibilityRole="button"
                                onPress={() => onUpdateDraftField(draft.id, { event: preset })}
                                style={({ pressed }) => [
                                  cardStyles.presetChip,
                                  {
                                    backgroundColor: active
                                      ? derived.tintAccent
                                      : theme.colors.surface2,
                                    opacity: pressed ? 0.78 : 1,
                                  },
                                ]}
                              >
                                <Text
                                  style={[
                                    cardStyles.presetChipText,
                                    {
                                      color: active
                                        ? theme.colors.accent
                                        : theme.colors.foregroundMuted,
                                    },
                                  ]}
                                >
                                  {preset}
                                </Text>
                              </Pressable>
                            );
                          })}
                        </View>
                      </View>

                      {/* Matcher 与 Command 行 */}
                      <View style={[cardStyles.fieldsRow, isCompact && cardStyles.fieldsColumn]}>
                        <View
                          style={[
                            cardStyles.fieldBlock,
                            { flex: 1, minWidth: isCompact ? undefined : 160 },
                          ]}
                        >
                          <Text style={[cardStyles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                            匹配器（matcher）
                          </Text>
                          <TextInput
                            testID={`pcc-hook-entry-matcher-${group.groupId}-${idx}`}
                            value={draft.matcher}
                            onChangeText={(text) => onUpdateDraftField(draft.id, { matcher: text })}
                            placeholder="如 * / Bash / Edit|Write"
                            placeholderTextColor={theme.colors.foregroundMuted}
                            style={[
                              cardStyles.singleInput,
                              {
                                borderColor: derived.borderStrong,
                                backgroundColor: theme.colors.surface0,
                                color: theme.colors.foreground,
                              },
                            ]}
                          />
                        </View>

                        <View
                          style={[
                            cardStyles.fieldBlock,
                            { flex: 2, minWidth: isCompact ? undefined : 220 },
                          ]}
                        >
                          <Text style={[cardStyles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                            执行命令（
                            {draft.commandSource === "nested_hooks_first"
                              ? "hooks[0].command"
                              : "command"}
                            ）
                          </Text>
                          {draft.structuredUnsupportedReason ? (
                            <View
                              testID={`pcc-hook-entry-unsupported-${group.groupId}-${idx}`}
                              style={{ gap: PCC_SPACING.xs }}
                            >
                              <Text
                                style={[
                                  cardStyles.captionText,
                                  { color: theme.colors.statusWarning },
                                ]}
                              >
                                {draft.structuredUnsupportedReason}
                              </Text>
                              <Pressable
                                accessibilityRole="button"
                                onPress={() => onSwitchEditorMode("json")}
                                style={({ pressed }) => [
                                  cardStyles.softBtn,
                                  {
                                    alignSelf: "flex-start",
                                    backgroundColor: derived.tintWarning,
                                    opacity: pressed ? 0.78 : 1,
                                  },
                                ]}
                              >
                                <Text
                                  style={[
                                    cardStyles.softBtnText,
                                    { color: theme.colors.statusWarning },
                                  ]}
                                >
                                  切换高级 JSON 编辑
                                </Text>
                              </Pressable>
                            </View>
                          ) : (
                            <TextInput
                              testID={`pcc-hook-entry-command-${group.groupId}-${idx}`}
                              value={draft.command}
                              onChangeText={(text) =>
                                onUpdateDraftField(draft.id, { command: text })
                              }
                              placeholder="输入 Hook 执行命令"
                              placeholderTextColor={theme.colors.foregroundMuted}
                              style={[
                                cardStyles.singleInput,
                                cardStyles.monoInput,
                                {
                                  borderColor: derived.borderStrong,
                                  backgroundColor: theme.colors.surface0,
                                  color: theme.colors.foreground,
                                },
                              ]}
                            />
                          )}
                        </View>
                      </View>
                    </View>
                  );
                })
              )}
            </View>
          ) : (
            <TextInput
              testID={`pcc-hook-editor-${group.groupId}`}
              multiline
              value={draftJson}
              onChangeText={onChangeDraftJson}
              style={[
                cardStyles.codeInput,
                {
                  borderColor: derived.borderStrong,
                  backgroundColor: theme.colors.surface1,
                  color: theme.colors.foreground,
                },
              ]}
            />
          )}

          {editError && (
            <View
              style={[
                cardStyles.errorStrip,
                {
                  backgroundColor: derived.tintDanger,
                  borderColor: derived.borderSubtle,
                },
              ]}
            >
              <Text
                testID={`pcc-hook-edit-error-${group.groupId}`}
                style={[cardStyles.captionText, { color: theme.colors.statusDanger }]}
              >
                {editError}
              </Text>
            </View>
          )}

          <View style={cardStyles.editorFooter}>
            <Pressable
              testID={`pcc-hook-cancel-edit-btn-${group.groupId}`}
              accessibilityRole="button"
              onPress={onCancelEdit}
              style={({ pressed }) => [
                cardStyles.softBtn,
                {
                  backgroundColor: theme.colors.surface2,
                  opacity: pressed ? 0.78 : 1,
                },
              ]}
            >
              <Text style={[cardStyles.softBtnText, { color: theme.colors.foreground }]}>取消</Text>
            </Pressable>

            <Pressable
              testID={`pcc-hook-save-btn-${group.groupId}`}
              accessibilityRole="button"
              disabled={previewBusy}
              onPress={() => onRequestPreviewSave(group)}
              style={({ pressed }) => [
                cardStyles.primaryBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: previewBusy ? 0.55 : pressed ? 0.84 : 1,
                },
              ]}
            >
              <Icon name="Eye" size={13} color={theme.colors.accentForeground} />
              <Text style={[cardStyles.softBtnText, { color: theme.colors.accentForeground }]}>
                保存（预览 Diff）
              </Text>
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
}

const cardStyles = StyleSheet.create({
  lockedCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    overflow: "hidden",
  },
  lockedHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 9,
  },
  lockedTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  lockedDetail: {
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: PCC_SPACING.sm,
    borderTopWidth: 1,
    gap: 4,
  },
  lockBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: PCC_RADIUS.badge,
  },
  lockBadgeText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.medium,
  },
  userCard: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: 6,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 7,
    flexShrink: 1,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap",
  },
  groupTitle: {
    fontSize: PCC_FONT_SIZE.cardTitle,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  countChip: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  countChipText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  monoMeta: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
  },
  captionText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  softBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    height: 28,
    paddingHorizontal: 10,
    borderRadius: 7,
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    height: 28,
    paddingHorizontal: 12,
    borderRadius: 7,
  },
  softBtnText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  editorBox: {
    marginTop: PCC_SPACING.xs,
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  draftList: {
    gap: PCC_SPACING.sm,
  },
  entryCard: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: PCC_SPACING.sm,
  },
  entryTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  fieldBlock: {
    gap: PCC_SPACING.xs,
  },
  fieldLabel: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  fieldsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  fieldsColumn: {
    flexDirection: "column",
  },
  singleInput: {
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: PCC_FONT_SIZE.body,
  },
  monoInput: {
    fontFamily: "monospace",
  },
  presetRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 5,
  },
  presetChip: {
    borderRadius: PCC_RADIUS.badge,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  presetChipText: {
    fontSize: PCC_FONT_SIZE.micro,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  codeInput: {
    minHeight: 140,
    borderWidth: 1,
    borderRadius: PCC_RADIUS.control,
    padding: PCC_SPACING.sm,
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
    textAlignVertical: "top",
  },
  errorStrip: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 6,
  },
  editorFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: PCC_SPACING.sm,
    paddingTop: PCC_SPACING.xs,
  },
});
