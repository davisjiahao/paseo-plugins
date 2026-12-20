import { useCallback, useEffect, useMemo, useState } from "react"; // 引入 React 状态、记忆化与同步钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 React Native 交互与布局组件（无 DOM lib）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题色板类型
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui"; // 引入宿主 Modal、ScrollView、Icon 与原生 TextInput
import { LoadingSkeleton, StatusPill } from "../../shell/primitives"; // 引入公共骨架屏与柔和状态胶囊
import { derivePccTheme } from "../../shell/theme-derive"; // 引入亮/暗派生色引擎
import {
  PCC_FONT_SIZE,
  PCC_FONT_WEIGHT,
  PCC_RADIUS,
  PCC_SPACING,
} from "../../shell/tokens"; // 引入全局设计 Token（消除硬编码字号/圆角/间距）

// 改动原因：T03b 升级 SKILL.md 在线编辑器弹窗：全面接入 tokens.ts + theme-derive.ts，采用 Modal.Content scrollable={false} + Flex 单滚动区 + 固定底栏，并新增未保存改动关闭确认保护；影响范围：client/tabs/skills/SkillDocEditorModal.tsx

export interface SkillDocEditorModalProps { // 编辑器弹窗入参
  readonly open: boolean; // 弹窗显隐态
  readonly theme: PluginTheme; // 宿主主题色板
  readonly slug: string | null; // 当前正在编辑的技能 slug
  readonly initialName: string; // 初始解析出的 name 元数据
  readonly initialDescription: string; // 初始解析出的 description 元数据
  readonly initialBody: string; // 初始正文内容
  readonly loading: boolean; // 正在读取磁盘 SKILL.md 标记
  readonly loadFailed?: boolean; // 读取 SKILL.md 失败标记（禁用保存按钮防空草稿误提交）
  readonly saving: boolean; // 正在保存提交标记
  readonly errorMessage: string | null; // 校验失败或保存失败时的错误文案
  readonly onSave: (draft: { slug: string; body: string; name?: string; description?: string }) => void; // 提交保存回调
  readonly onClose: () => void; // 取消关闭回调（零写入）
}

const editorStyles = StyleSheet.create({ // 编辑器专用纯 RN 样式表（零硬编码静态 hex / 零散落圆角字号）
  modalContent: { // Flex 单滚弹窗根容器
    flex: 1,
    minHeight: 0,
  },
  container: { // 固定头 + 单滚主区 + 固定底栏
    flex: 1,
    minHeight: 0,
    flexDirection: "column",
  },
  headerSection: { // 顶部说明条
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    paddingBottom: PCC_SPACING.md,
    borderBottomWidth: 1,
  },
  hint: { // 辅助提示文字
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
    flexShrink: 1,
  },
  scrollArea: { // 独立 Flex 表单滚动区
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    paddingVertical: PCC_SPACING.md,
    gap: PCC_SPACING.md,
  },
  fieldGroup: { // 单个表单字段容器
    gap: PCC_SPACING.xs,
  },
  label: { // 字段标签
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  input: { // 单行输入框样式
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: PCC_SPACING.sm,
    fontSize: PCC_FONT_SIZE.cardTitle,
  },
  textarea: { // 多行正文编辑器样式
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: PCC_SPACING.sm,
    fontSize: PCC_FONT_SIZE.body,
    fontFamily: "monospace",
    minHeight: 200,
    textAlignVertical: "top",
  },
  errorBox: { // 校验失败提示框
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.md,
  },
  errorText: { // 错误文本
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.medium,
    lineHeight: 17,
  },
  discardBanner: { // 未保存改动关闭拦截行内提示条
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: PCC_SPACING.sm,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    marginBottom: PCC_SPACING.sm,
  },
  discardTextGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.sm,
    flexShrink: 1,
  },
  discardText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.medium,
    flexShrink: 1,
  },
  discardActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.xs,
  },
  footerSection: { // 固定底部操作栏
    paddingTop: PCC_SPACING.md,
    borderTopWidth: 1,
  },
  actionRow: { // 底部取消/保存按钮行
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: PCC_SPACING.sm,
  },
  button: { // 通用按钮
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: PCC_SPACING.xs,
    height: 32,
    paddingHorizontal: PCC_SPACING.md,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  compactButton: { // 行内确认条小按钮
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    height: 26,
    paddingHorizontal: PCC_SPACING.sm,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
  },
  buttonText: { // 按钮文字
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  compactButtonText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});

export function SkillDocEditorModal({
  open,
  theme,
  slug,
  initialName,
  initialDescription,
  initialBody,
  loading,
  loadFailed = false,
  saving,
  errorMessage,
  onSave,
  onClose,
}: SkillDocEditorModalProps) {
  const derived = useMemo(() => derivePccTheme(theme), [theme]);
  const [nameDraft, setNameDraft] = useState(initialName); // 本地名称草稿（校验失败保留用户输入）
  const [descDraft, setDescDraft] = useState(initialDescription); // 本地描述草稿（校验失败保留用户输入）
  const [bodyDraft, setBodyDraft] = useState(initialBody); // 本地正文草稿（校验失败保留用户输入）
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false); // 未保存改动关闭二次确认条显隐

  useEffect(() => { // 仅在打开不同技能或初次加载完成时重置草稿，避免保存失败重置用户输入
    if (open && !loading) {
      setNameDraft(initialName);
      setDescDraft(initialDescription);
      setBodyDraft(initialBody);
      setShowDiscardConfirm(false);
    }
  }, [open, loading, slug, initialName, initialDescription, initialBody]);

  useEffect(() => { // 弹窗关闭时清理行内提示状态
    if (!open) {
      setShowDiscardConfirm(false);
    }
  }, [open]);

  const isDirty = // 判断相对初始内容是否存在未保存修改（读取失败态不可保存，不弹误关拦截）
    !loading &&
    !loadFailed &&
    (nameDraft !== initialName || descDraft !== initialDescription || bodyDraft !== initialBody);

  useEffect(() => { // 草稿恢复与初值一致时自动收起放弃确认条
    if (!isDirty && showDiscardConfirm) {
      setShowDiscardConfirm(false);
    }
  }, [isDirty, showDiscardConfirm]);

  const handleRequestClose = useCallback(() => { // 有未保存改动时先展示行内保护提示，避免误关丢失内容
    if (saving) return;
    if (isDirty) {
      setShowDiscardConfirm(true);
      return;
    }
    setShowDiscardConfirm(false);
    onClose();
  }, [isDirty, onClose, saving]);

  const handleConfirmDiscard = useCallback(() => { // 用户显式确认放弃改动后关闭（零写入）
    setShowDiscardConfirm(false);
    onClose();
  }, [onClose]);

  const saveDisabled = loading || saving || loadFailed;

  const handleSubmit = useCallback(() => { // 构造保真保存载荷：未改动的 name/description 不透传以保持原 front matter 逐字节一致
    if (!slug || saveDisabled) return;
    setShowDiscardConfirm(false);
    const payload: { slug: string; body: string; name?: string; description?: string } = {
      slug,
      body: bodyDraft,
    };
    if (nameDraft !== initialName) {
      payload.name = nameDraft;
    }
    if (descDraft !== initialDescription) {
      payload.description = descDraft;
    }
    onSave(payload);
  }, [bodyDraft, descDraft, initialDescription, initialName, nameDraft, onSave, saveDisabled, slug]);

  return (
    <Modal
      title={slug ? `编辑 SKILL.md：${slug}` : "编辑 SKILL.md"}
      icon={<Icon name="FileText" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          handleRequestClose(); // 拦截误关：未保存改动先弹行内确认条
        }
      }}
    >
      <Modal.Content
        scrollable={false}
        style={[editorStyles.modalContent, { backgroundColor: theme.colors.surface0 }]}
      >
        <View testID="pcc-skill-editor-modal" style={editorStyles.container}>
          {/* 固定顶部说明条 */}
          <View style={[editorStyles.headerSection, { borderBottomColor: derived.borderSubtle }]}>
            <Text style={[editorStyles.hint, { color: theme.colors.foregroundMuted }]}>
              保存时将严格校验 YAML front matter（必填 name 与 description），并自动保留所有未知前置元数据字段与注释。
            </Text>
            {isDirty && (
              <StatusPill
                theme={theme}
                label="有未保存改动"
                tone="warning"
                testID="pcc-skill-editor-dirty-pill"
              />
            )}
          </View>

          {/* 单层 Flex 表单滚动区（消除双重滚动） */}
          <ScrollView style={editorStyles.scrollArea} contentContainerStyle={editorStyles.scrollContent}>
            {loading ? (
              <View style={editorStyles.fieldGroup}>
                <Text style={[editorStyles.hint, { color: theme.colors.foregroundMuted }]}>
                  正在读取权威源 SKILL.md...
                </Text>
                <LoadingSkeleton theme={theme} lines={5} testID="pcc-skill-editor-skeleton" />
              </View>
            ) : (
              <>
                <View style={editorStyles.fieldGroup}>
                  <Text style={[editorStyles.label, { color: theme.colors.foreground }]}>
                    name（必填）
                  </Text>
                  <TextInput
                    testID="pcc-skill-editor-name"
                    value={nameDraft}
                    onChangeText={setNameDraft}
                    editable={!saving}
                    placeholder="输入技能名称"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      editorStyles.input,
                      {
                        borderColor: derived.borderStrong,
                        backgroundColor: theme.colors.surface1,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                </View>

                <View style={editorStyles.fieldGroup}>
                  <Text style={[editorStyles.label, { color: theme.colors.foreground }]}>
                    description（必填）
                  </Text>
                  <TextInput
                    testID="pcc-skill-editor-description"
                    value={descDraft}
                    onChangeText={setDescDraft}
                    editable={!saving}
                    placeholder="输入技能简介"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      editorStyles.input,
                      {
                        borderColor: derived.borderStrong,
                        backgroundColor: theme.colors.surface1,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                </View>

                <View style={editorStyles.fieldGroup}>
                  <Text style={[editorStyles.label, { color: theme.colors.foreground }]}>
                    SKILL.md 正文
                  </Text>
                  <TextInput
                    testID="pcc-skill-editor-body"
                    value={bodyDraft}
                    onChangeText={setBodyDraft}
                    editable={!saving}
                    multiline
                    placeholder="输入 Markdown 正文"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      editorStyles.textarea,
                      {
                        borderColor: derived.borderStrong,
                        backgroundColor: theme.colors.surface1,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                </View>
              </>
            )}

            {errorMessage && (
              <View
                testID="pcc-skill-editor-error"
                accessibilityRole="alert"
                style={[
                  editorStyles.errorBox,
                  {
                    borderColor: derived.borderSubtle,
                    backgroundColor: derived.tintDanger,
                  },
                ]}
              >
                <Text style={[editorStyles.errorText, { color: theme.colors.statusDanger }]}>
                  {errorMessage}
                </Text>
              </View>
            )}
          </ScrollView>

          {/* 固定底部操作栏（含未保存改动行内确认保护条） */}
          <View style={[editorStyles.footerSection, { borderTopColor: derived.borderSubtle }]}>
            {showDiscardConfirm && (
              <View
                testID="pcc-skill-editor-discard-banner"
                accessibilityRole="alert"
                style={[
                  editorStyles.discardBanner,
                  {
                    backgroundColor: derived.tintWarning,
                    borderColor: derived.borderSubtle,
                  },
                ]}
              >
                <View style={editorStyles.discardTextGroup}>
                  <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                  <Text style={[editorStyles.discardText, { color: theme.colors.foreground }]}>
                    检测到未保存的编辑内容，确认放弃并关闭吗？
                  </Text>
                </View>
                <View style={editorStyles.discardActions}>
                  <Pressable
                    testID="pcc-skill-editor-keep-editing"
                    accessibilityRole="button"
                    onPress={() => setShowDiscardConfirm(false)}
                    style={({ pressed }) => [
                      editorStyles.compactButton,
                      {
                        borderColor: derived.borderSubtle,
                        backgroundColor: theme.colors.surface1,
                        opacity: pressed ? 0.8 : 1,
                      },
                    ]}
                  >
                    <Text style={[editorStyles.compactButtonText, { color: theme.colors.foreground }]}>
                      继续编辑
                    </Text>
                  </Pressable>
                  <Pressable
                    testID="pcc-skill-editor-confirm-discard"
                    accessibilityRole="button"
                    onPress={handleConfirmDiscard}
                    style={({ pressed }) => [
                      editorStyles.compactButton,
                      {
                        borderColor: theme.colors.statusDanger,
                        backgroundColor: theme.colors.statusDanger,
                        opacity: pressed ? 0.84 : 1,
                      },
                    ]}
                  >
                    <Text style={[editorStyles.compactButtonText, { color: theme.colors.accentForeground }]}>
                      放弃改动
                    </Text>
                  </Pressable>
                </View>
              </View>
            )}

            <View style={editorStyles.actionRow}>
              <Pressable
                testID="pcc-skill-editor-cancel"
                accessibilityRole="button"
                disabled={saving}
                onPress={handleRequestClose}
                style={({ pressed }) => [
                  editorStyles.button,
                  {
                    borderColor: derived.borderSubtle,
                    backgroundColor: theme.colors.surface1,
                    opacity: saving ? 0.5 : pressed ? 0.8 : 1,
                  },
                ]}
              >
                <Text style={[editorStyles.buttonText, { color: theme.colors.foreground }]}>取消</Text>
              </Pressable>

              <Pressable
                testID="pcc-skill-editor-save"
                accessibilityRole="button"
                accessibilityState={{ disabled: saveDisabled }}
                disabled={saveDisabled}
                onPress={handleSubmit}
                style={({ pressed }) => [
                  editorStyles.button,
                  {
                    borderColor: theme.colors.accent,
                    backgroundColor: theme.colors.accent,
                    opacity: saveDisabled ? 0.5 : pressed ? 0.84 : 1,
                  },
                ]}
              >
                <Icon name="Save" size={14} color={theme.colors.accentForeground} />
                <Text style={[editorStyles.buttonText, { color: theme.colors.accentForeground }]}>
                  {saving ? "保存中..." : "保存 SKILL.md"}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
