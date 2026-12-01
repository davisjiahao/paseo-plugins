import { useEffect, useState } from "react"; // 引入 React 状态与同步钩子
import { Pressable, StyleSheet, Text, View } from "react-native"; // 引入纯 React Native 交互与布局组件（无 DOM lib）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题色板类型
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui"; // 引入宿主 Modal、Icon 与原生 TextInput

// 改动原因：实现纯 RN SKILL.md 在线查看与安全编辑弹窗；业务背景：满足 AC-PCC-pcc-013（保留原前置元数据、取消编辑零修改、校验失败保留非敏感输入并清晰提示错误）；影响范围：client/tabs/skills/SkillDocEditorModal.tsx

export interface SkillDocEditorModalProps { // 编辑器弹窗入参
  readonly open: boolean; // 弹窗显隐态
  readonly theme: PluginTheme; // 宿主主题色板
  readonly slug: string | null; // 当前正在编辑的技能 slug
  readonly initialName: string; // 初始解析出的 name 元数据
  readonly initialDescription: string; // 初始解析出的 description 元数据
  readonly initialBody: string; // 初始正文内容
  readonly loading: boolean; // 正在读取磁盘 SKILL.md 标记
  readonly saving: boolean; // 正在保存提交标记
  readonly errorMessage: string | null; // 校验失败或保存失败时的错误文案
  readonly onSave: (draft: { slug: string; body: string; name?: string; description?: string }) => void; // 提交保存回调
  readonly onClose: () => void; // 取消关闭回调（零写入）
}

const editorStyles = StyleSheet.create({ // 编辑器专用纯 RN 样式表
  container: { // 弹窗主纵向布局
    gap: 12,
  },
  fieldGroup: { // 单个表单字段容器
    gap: 4,
  },
  label: { // 字段标签
    fontSize: 12,
    fontWeight: "600",
  },
  hint: { // 辅助提示文字
    fontSize: 11,
  },
  input: { // 单行输入框样式
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  },
  textarea: { // 多行正文编辑器样式
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 12,
    fontFamily: "monospace",
    minHeight: 180,
    textAlignVertical: "top",
  },
  errorBox: { // 校验失败提示框
    borderRadius: 8,
    borderWidth: 1,
    padding: 10,
  },
  errorText: { // 错误文本
    fontSize: 12,
    fontWeight: "500",
  },
  actionRow: { // 底部取消/保存按钮行
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
  },
  button: { // 通用按钮
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  buttonText: { // 按钮文字
    fontSize: 12,
    fontWeight: "600",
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
  saving,
  errorMessage,
  onSave,
  onClose,
}: SkillDocEditorModalProps) {
  const [nameDraft, setNameDraft] = useState(initialName); // 本地名称草稿（校验失败保留用户输入）
  const [descDraft, setDescDraft] = useState(initialDescription); // 本地描述草稿（校验失败保留用户输入）
  const [bodyDraft, setBodyDraft] = useState(initialBody); // 本地正文草稿（校验失败保留用户输入）

  useEffect(() => { // 仅在打开不同技能或初次加载完成时重置草稿，避免保存失败重置用户输入
    if (open && !loading) {
      setNameDraft(initialName); // 同步初始名称
      setDescDraft(initialDescription); // 同步初始描述
      setBodyDraft(initialBody); // 同步初始正文
    }
  }, [open, loading, slug, initialName, initialDescription, initialBody]);

  const handleSubmit = () => { // 构造保真保存载荷：未改动的 name/description 不透传以保持原 front matter 逐字节一致
    if (!slug || saving || loading) return; // 防重复提交
    const payload: { slug: string; body: string; name?: string; description?: string } = {
      slug,
      body: bodyDraft,
    };
    if (nameDraft !== initialName) { // 仅当用户显式改动 name 时传递（含清空触发服务端拒绝校验）
      payload.name = nameDraft;
    }
    if (descDraft !== initialDescription) { // 仅当用户显式改动 description 时传递
      payload.description = descDraft;
    }
    onSave(payload); // 触发服务端原子校验写盘
  };

  return (
    <Modal
      title={slug ? `编辑 SKILL.md：${slug}` : "编辑 SKILL.md"}
      icon={<Icon name="FileText" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose(); // 关闭弹窗即取消编辑（零写入）
      }}
    >
      <Modal.Content>
        <View testID="pcc-skill-editor-modal" style={editorStyles.container}>
          <Text style={[editorStyles.hint, { color: theme.colors.foregroundMuted }]}>
            保存时将严格校验 YAML front matter（必填 name 与 description），并自动保留所有未知前置元数据字段与注释。
          </Text>

          {loading ? (
            <Text style={[editorStyles.hint, { color: theme.colors.foregroundMuted }]}>
              正在读取权威源 SKILL.md...
            </Text>
          ) : (
            <>
              <View style={editorStyles.fieldGroup}>
                <Text style={[editorStyles.label, { color: theme.colors.foreground }]}>name（必填）</Text>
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
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                      color: theme.colors.foreground,
                    },
                  ]}
                />
              </View>

              <View style={editorStyles.fieldGroup}>
                <Text style={[editorStyles.label, { color: theme.colors.foreground }]}>description（必填）</Text>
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
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                      color: theme.colors.foreground,
                    },
                  ]}
                />
              </View>

              <View style={editorStyles.fieldGroup}>
                <Text style={[editorStyles.label, { color: theme.colors.foreground }]}>SKILL.md 正文</Text>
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
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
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
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
              ]}
            >
              <Text style={[editorStyles.errorText, { color: theme.colors.statusDanger }]}>
                {errorMessage}
              </Text>
            </View>
          )}

          <View style={editorStyles.actionRow}>
            <Pressable
              testID="pcc-skill-editor-cancel"
              accessibilityRole="button"
              disabled={saving}
              onPress={onClose}
              style={[
                editorStyles.button,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Text style={[editorStyles.buttonText, { color: theme.colors.foreground }]}>取消</Text>
            </Pressable>

            <Pressable
              testID="pcc-skill-editor-save"
              accessibilityRole="button"
              disabled={loading || saving}
              onPress={handleSubmit}
              style={[
                editorStyles.button,
                {
                  borderColor: theme.colors.accent,
                  backgroundColor: theme.colors.accent,
                  opacity: loading || saving ? 0.5 : 1,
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
      </Modal.Content>
    </Modal>
  );
}
