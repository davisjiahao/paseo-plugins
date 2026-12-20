import { useCallback, useEffect, useMemo, useRef, useState } from "react"; // 引入 React 状态、引用与记忆化钩子
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native"; // 仅引入纯 RN 布局与文本原语（严禁导入裸 TextInput）
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 宿主主题色板类型
import { useRpc } from "@getpaseo/plugin/client"; // 引入 Paseo 强类型 RPC 钩子
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui"; // 严格使用宿主 UI 套件 Modal、TextInput、Icon 与 Toast
import { skillsCreateDocRpc } from "../../../shared/rpc"; // 引入新建 Skill 文档与可选软链 RPC
import { FormField, useBlurThenLiveValidation } from "../../shell/FormField"; // 复用 B2a 统一表单域与失焦即时校验状态机
import { PCC_FONT_SIZE, PCC_FONT_WEIGHT, PCC_RADIUS, PCC_SPACING } from "../../shell/tokens"; // 引入共享尺寸 Token（零硬编码静态 hex）
import { DirtyGuardBanner, useDirtyCloseGuard } from "../../shell/useDirtyCloseGuard"; // 复用 B2a 未保存关闭拦截与行内横幅
import type { ClientSkillCliTargetId } from "./rpc"; // 复用 5-CLI 目标枚举
import {
  SKILL_CREATE_LINK_TARGETS,
  SKILL_CREATE_TEMPLATES,
  renderSkillPreviewMarkdown,
  sanitizeSkillLinkTargets,
  suggestSkillSlug,
  validateSkillDescriptionInput,
  validateSkillNameInput,
  validateSkillSlugInput,
  type SkillCreateTemplate,
} from "./skill-create-helpers"; // 引入 Skill 模板、slug 校验、Markdown 预览与 AGY 只读过滤辅助函数

// 改动原因：落地 B2b Skill 模板新建脚手架弹窗；业务背景：提供 3 套场景模板、slug/name/description 失焦即时校验、正文编辑/Markdown 预览双模式及可写 CLI 软链多选（AGY 显式只读禁勾选）；影响范围：client/tabs/skills/SkillCreateModal.tsx

interface SkillCreateOutcomeView { // 创建成功后的落盘与各 CLI 软链回执展示
  readonly skillId: string;
  readonly path: string;
  readonly linkResults: ReadonlyArray<{
    readonly target: ClientSkillCliTargetId;
    readonly ok: boolean;
    readonly error?: string;
  }>;
}

export interface SkillCreateModalProps { // Skill 新建弹窗入参
  readonly open: boolean;
  readonly theme: PluginTheme;
  readonly onCreated: () => void | Promise<void>;
  readonly onClose: () => void;
}

const createStyles = StyleSheet.create({ // Flex 单滚区 + 固定底栏布局（零硬编码静态 hex）
  shell: {
    flex: 1,
    minHeight: 0,
    maxHeight: 640,
    gap: PCC_SPACING.md,
  },
  scrollArea: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    gap: PCC_SPACING.md,
    paddingBottom: PCC_SPACING.sm,
  },
  sectionBlock: {
    gap: PCC_SPACING.xs,
  },
  sectionTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  hintText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: PCC_SPACING.xs,
  },
  templateChip: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 6,
    gap: 2,
  },
  templateTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  templateSub: {
    fontSize: PCC_FONT_SIZE.micro,
  },
  input: {
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: PCC_FONT_SIZE.body,
  },
  monoInput: {
    fontFamily: "monospace",
  },
  bodyHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
  },
  tabGroup: {
    flexDirection: "row",
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: 2,
    gap: 2,
  },
  tabPill: {
    borderRadius: 6,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 4,
  },
  tabPillText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  bodyTextarea: {
    minHeight: 170,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.sm,
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
    textAlignVertical: "top",
  },
  previewBox: {
    minHeight: 170,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    padding: PCC_SPACING.md,
  },
  previewText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontFamily: "monospace",
    lineHeight: 17,
  },
  targetChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 6,
  },
  targetChipText: {
    fontSize: PCC_FONT_SIZE.caption,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
  bannerBox: {
    borderRadius: PCC_RADIUS.item,
    borderWidth: 1,
    padding: PCC_SPACING.md,
    gap: 6,
  },
  bannerTitle: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.bold,
  },
  bannerText: {
    fontSize: PCC_FONT_SIZE.caption,
    lineHeight: 16,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: PCC_SPACING.sm,
    borderTopWidth: 1,
    paddingTop: PCC_SPACING.md,
  },
  footerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: PCC_SPACING.sm,
  },
  button: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.md,
    paddingVertical: 7,
  },
  compactButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderRadius: PCC_RADIUS.control,
    borderWidth: 1,
    paddingHorizontal: PCC_SPACING.sm,
    paddingVertical: 4,
  },
  buttonText: {
    fontSize: PCC_FONT_SIZE.body,
    fontWeight: PCC_FONT_WEIGHT.semibold,
  },
});

export function SkillCreateModal({ open, theme, onCreated, onClose }: SkillCreateModalProps) {
  const toast = useToast();
  const createSkillDoc = useRpc(skillsCreateDocRpc);

  const [slug, setSlug] = useState("");
  const [slugManuallyEdited, setSlugManuallyEdited] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [activeTemplateId, setActiveTemplateId] = useState<string | null>(null);
  const [bodyMode, setBodyMode] = useState<"edit" | "preview">("edit");
  const [selectedTargets, setSelectedTargets] = useState<ClientSkillCliTargetId[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [createdOutcome, setCreatedOutcome] = useState<SkillCreateOutcomeView | null>(null);

  const slugValidation = useBlurThenLiveValidation(slug, validateSkillSlugInput);
  const nameValidation = useBlurThenLiveValidation(name, validateSkillNameInput);
  const descValidation = useBlurThenLiveValidation(description, validateSkillDescriptionInput);
  const { reset: resetSlugValidation } = slugValidation;
  const { reset: resetNameValidation } = nameValidation;
  const { reset: resetDescValidation } = descValidation;
  const prevOpenRef = useRef(false);

  const resetForm = useCallback(() => {
    setSlug("");
    setSlugManuallyEdited(false);
    setName("");
    setDescription("");
    setBody("");
    setActiveTemplateId(null);
    setBodyMode("edit");
    setSelectedTargets([]);
    setSubmitting(false);
    setSubmitError(null);
    setCreatedOutcome(null);
    resetSlugValidation();
    resetNameValidation();
    resetDescValidation();
  }, [resetDescValidation, resetNameValidation, resetSlugValidation]);

  // 仅在弹窗由关闭 -> 打开跃迁时重置表单，严禁因输入/模板套用/预览切换/结果回写触发重渲染清空草稿
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!wasOpen && open) {
      resetForm();
    }
  }, [open, resetForm]);

  const isDirty = useMemo(
    () =>
      !createdOutcome &&
      (slug.trim().length > 0 ||
        name.trim().length > 0 ||
        description.trim().length > 0 ||
        body.trim().length > 0 ||
        selectedTargets.length > 0),
    [body, createdOutcome, description, name, selectedTargets.length, slug],
  );

  const dirtyGuard = useDirtyCloseGuard({
    isDirty,
    defaultPrompt: "当前新建 Skill 草稿尚未保存，确认放弃改动并关闭吗？",
    onConfirmClose: () => {
      onClose();
    },
  });

  const handleApplyTemplate = useCallback(
    (template: SkillCreateTemplate) => {
      setActiveTemplateId(template.id);
      setName(template.defaultName);
      setDescription(template.defaultDescription);
      setBody(template.defaultBody);
      if (!slugManuallyEdited && slug.trim().length === 0) {
        setSlug(template.id);
        slugValidation.handleChange(template.id);
      }
      nameValidation.handleChange(template.defaultName);
      descValidation.handleChange(template.defaultDescription);
      setSubmitError(null);
    },
    [descValidation, nameValidation, slug, slugManuallyEdited, slugValidation],
  );

  const handleSlugChange = useCallback(
    (next: string) => {
      setSlug(next);
      setSlugManuallyEdited(true);
      slugValidation.handleChange(next);
      setSubmitError(null);
    },
    [slugValidation],
  );

  const handleNameChange = useCallback(
    (next: string) => {
      setName(next);
      nameValidation.handleChange(next);
      if (!slugManuallyEdited) {
        const suggested = suggestSkillSlug(next);
        if (suggested) {
          setSlug(suggested);
          slugValidation.handleChange(suggested);
        }
      }
      setSubmitError(null);
    },
    [nameValidation, slugManuallyEdited, slugValidation],
  );

  const handleDescriptionChange = useCallback(
    (next: string) => {
      setDescription(next);
      descValidation.handleChange(next);
      setSubmitError(null);
    },
    [descValidation],
  );

  const handleToggleTarget = useCallback((targetId: ClientSkillCliTargetId) => {
    const meta = SKILL_CREATE_LINK_TARGETS.find((t) => t.targetId === targetId);
    if (!meta || !meta.selectable || meta.readonly) return;
    setSelectedTargets((prev) =>
      prev.includes(targetId) ? prev.filter((item) => item !== targetId) : [...prev, targetId],
    );
  }, []);

  const previewMarkdown = useMemo(
    () => renderSkillPreviewMarkdown({ name, description, body }),
    [body, description, name],
  );

  const handleSubmit = useCallback(async () => {
    if (submitting) return;
    const slugState = slugValidation.validateNow(slug);
    const nameState = nameValidation.validateNow(name);
    const descState = descValidation.validateNow(description);
    if (slugState.status === "error" || nameState.status === "error" || descState.status === "error") {
      setSubmitError("请先修正标红字段后再创建 Skill");
      return;
    }

    setSubmitting(true);
    setSubmitError(null);
    try {
      const safeTargets = sanitizeSkillLinkTargets(selectedTargets);
      const res = await createSkillDoc({
        slug,
        name: name.trim(),
        description: description.trim(),
        body,
        ...(safeTargets.length > 0 ? { linkTargets: safeTargets } : {}),
      });

      if (res.ok) {
        setCreatedOutcome({
          skillId: res.skillId,
          path: res.path,
          linkResults: res.linkResults,
        });
        toast.show(`已新建 Skill：${res.skillId}`, { variant: "success" });
        await onCreated();
      } else {
        setSubmitError(`[${res.code}] ${res.message}`);
        toast.error(res.message);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "新建 Skill 失败";
      setSubmitError(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  }, [
    body,
    createSkillDoc,
    descValidation,
    description,
    name,
    nameValidation,
    onCreated,
    selectedTargets,
    slug,
    slugValidation,
    submitting,
    toast,
  ]);

  return (
    <Modal
      title="新建 Skill（权威源模板脚手架）"
      icon={<Icon name="Sparkles" size={18} color={theme.colors.accent} />}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          dirtyGuard.requestClose();
        }
      }}
    >
      <Modal.Content scrollable={false}>
        <View testID="pcc-skill-create-modal" style={createStyles.shell}>
          <DirtyGuardBanner
            theme={theme}
            visible={dirtyGuard.guardVisible}
            message={dirtyGuard.promptMessage}
            onContinue={dirtyGuard.continueEditing}
            onDiscard={dirtyGuard.discardAndClose}
            testID="pcc-skill-create-dirty-guard"
          />

          <ScrollView style={createStyles.scrollArea} contentContainerStyle={createStyles.scrollContent}>
            {createdOutcome ? (
              <View
                testID="pcc-skill-create-result"
                style={[
                  createStyles.bannerBox,
                  { borderColor: theme.colors.statusSuccess, backgroundColor: theme.colors.surface2 },
                ]}
              >
                <Text style={[createStyles.bannerTitle, { color: theme.colors.statusSuccess }]}>
                  已成功创建 Skill：{createdOutcome.skillId}
                </Text>
                <Text style={[createStyles.bannerText, { color: theme.colors.foreground }]}>
                  落盘路径：{createdOutcome.path}
                </Text>
                {createdOutcome.linkResults.length > 0 ? (
                  <View style={{ gap: 4, marginTop: 4 }}>
                    <Text style={[createStyles.bannerTitle, { color: theme.colors.foreground }]}>
                      目标 CLI 软链结果：
                    </Text>
                    {createdOutcome.linkResults.map((item) => (
                      <Text
                        key={item.target}
                        style={[
                          createStyles.bannerText,
                          { color: item.ok ? theme.colors.statusSuccess : theme.colors.statusDanger },
                        ]}
                      >
                        • {item.target}：{item.ok ? "软链已创建" : `未链接（${item.error ?? "失败"}）`}
                      </Text>
                    ))}
                  </View>
                ) : (
                  <Text style={[createStyles.bannerText, { color: theme.colors.foregroundMuted }]}>
                    未勾选自动软链目标，稍后可在 Skills 5-CLI 矩阵按需启用。
                  </Text>
                )}
              </View>
            ) : (
              <>
                {/* 1. 3 套模板选择胶囊 */}
                <View style={createStyles.sectionBlock}>
                  <Text style={[createStyles.sectionTitle, { color: theme.colors.foreground }]}>
                    1. 一键套用 Skill 骨架模板（可选）
                  </Text>
                  <View style={createStyles.chipRow}>
                    {SKILL_CREATE_TEMPLATES.map((tpl) => {
                      const active = activeTemplateId === tpl.id;
                      return (
                        <Pressable
                          key={tpl.id}
                          testID={`pcc-skill-create-template-${tpl.id}`}
                          accessibilityRole="button"
                          onPress={() => handleApplyTemplate(tpl)}
                          style={[
                            createStyles.templateChip,
                            {
                              borderColor: active ? theme.colors.accent : theme.colors.border,
                              backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              createStyles.templateTitle,
                              { color: active ? theme.colors.accent : theme.colors.foreground },
                            ]}
                          >
                            {tpl.label}
                          </Text>
                          <Text style={[createStyles.templateSub, { color: theme.colors.foregroundMuted }]}>
                            {tpl.summary}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                {/* 2. slug / name / description 三个 FormField（失焦+实时校验） */}
                <FormField
                  theme={theme}
                  label="技能目录标识（slug）"
                  required
                  hint="仅允许小写字母或数字开头，包含 a-z、0-9、_、-，长度 1–64；重名严格拒绝覆盖"
                  status={slugValidation.status}
                  message={slugValidation.message}
                  testID="pcc-skill-create-slug-field"
                  rightAccessory={
                    <Pressable
                      testID="pcc-skill-create-suggest-slug-btn"
                      accessibilityRole="button"
                      onPress={() => {
                        const suggested = suggestSkillSlug(name);
                        if (suggested) {
                          setSlug(suggested);
                          slugValidation.handleChange(suggested);
                        }
                      }}
                      style={[
                        createStyles.compactButton,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                      ]}
                    >
                      <Text style={[createStyles.tabPillText, { color: theme.colors.foregroundMuted }]}>
                        从名称生成
                      </Text>
                    </Pressable>
                  }
                >
                  <TextInput
                    testID="pcc-skill-create-slug-input"
                    value={slug}
                    onChangeText={handleSlugChange}
                    onBlur={() => slugValidation.handleBlur()}
                    editable={!submitting}
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder="如 release-checklist"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      createStyles.input,
                      createStyles.monoInput,
                      {
                        borderColor:
                          slugValidation.status === "error"
                            ? theme.colors.statusDanger
                            : slugValidation.status === "valid"
                              ? theme.colors.statusSuccess
                              : theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                </FormField>

                <FormField
                  theme={theme}
                  label="技能展示名称（name）"
                  required
                  status={nameValidation.status}
                  message={nameValidation.message}
                  testID="pcc-skill-create-name-field"
                >
                  <TextInput
                    testID="pcc-skill-create-name-input"
                    value={name}
                    onChangeText={handleNameChange}
                    onBlur={() => nameValidation.handleBlur()}
                    editable={!submitting}
                    placeholder="输入单行技能名称"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      createStyles.input,
                      {
                        borderColor:
                          nameValidation.status === "error"
                            ? theme.colors.statusDanger
                            : theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                </FormField>

                <FormField
                  theme={theme}
                  label="技能简介（description）"
                  required
                  status={descValidation.status}
                  message={descValidation.message}
                  testID="pcc-skill-create-desc-field"
                >
                  <TextInput
                    testID="pcc-skill-create-desc-input"
                    value={description}
                    onChangeText={handleDescriptionChange}
                    onBlur={() => descValidation.handleBlur()}
                    editable={!submitting}
                    placeholder="简述技能适用场景与触发时机"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      createStyles.input,
                      {
                        borderColor:
                          descValidation.status === "error"
                            ? theme.colors.statusDanger
                            : theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                        color: theme.colors.foreground,
                      },
                    ]}
                  />
                </FormField>

                {/* 3. 正文编辑 / Markdown 预览双模式 */}
                <View style={createStyles.sectionBlock}>
                  <View style={createStyles.bodyHeader}>
                    <Text style={[createStyles.sectionTitle, { color: theme.colors.foreground }]}>
                      2. SKILL.md 正文内容
                    </Text>
                    <View
                      style={[
                        createStyles.tabGroup,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                      ]}
                    >
                      <Pressable
                        testID="pcc-skill-create-body-mode-edit"
                        accessibilityRole="tab"
                        accessibilityState={{ selected: bodyMode === "edit" }}
                        onPress={() => setBodyMode("edit")}
                        style={[
                          createStyles.tabPill,
                          { backgroundColor: bodyMode === "edit" ? theme.colors.surface2 : "transparent" },
                        ]}
                      >
                        <Text
                          style={[
                            createStyles.tabPillText,
                            { color: bodyMode === "edit" ? theme.colors.accent : theme.colors.foregroundMuted },
                          ]}
                        >
                          编辑正文
                        </Text>
                      </Pressable>
                      <Pressable
                        testID="pcc-skill-create-body-mode-preview"
                        accessibilityRole="tab"
                        accessibilityState={{ selected: bodyMode === "preview" }}
                        onPress={() => setBodyMode("preview")}
                        style={[
                          createStyles.tabPill,
                          { backgroundColor: bodyMode === "preview" ? theme.colors.surface2 : "transparent" },
                        ]}
                      >
                        <Text
                          style={[
                            createStyles.tabPillText,
                            { color: bodyMode === "preview" ? theme.colors.accent : theme.colors.foregroundMuted },
                          ]}
                        >
                          Markdown 预览
                        </Text>
                      </Pressable>
                    </View>
                  </View>

                  {bodyMode === "edit" ? (
                    <TextInput
                      testID="pcc-skill-create-body-input"
                      multiline
                      value={body}
                      onChangeText={(text) => {
                        setBody(text);
                        setSubmitError(null);
                      }}
                      editable={!submitting}
                      placeholder="输入 Markdown 正文（无需手写 YAML front matter，保存时自动安全生成）"
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={[
                        createStyles.bodyTextarea,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface0,
                          color: theme.colors.foreground,
                        },
                      ]}
                    />
                  ) : (
                    <View
                      testID="pcc-skill-create-markdown-preview"
                      style={[
                        createStyles.previewBox,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                      ]}
                    >
                      <Text selectable style={[createStyles.previewText, { color: theme.colors.foreground }]}>
                        {previewMarkdown}
                      </Text>
                    </View>
                  )}
                </View>

                {/* 4. 可选自动软链目标 CLI（AGY 显式只读禁勾选） */}
                <View style={createStyles.sectionBlock}>
                  <Text style={[createStyles.sectionTitle, { color: theme.colors.foreground }]}>
                    3. 创建后自动软链到目标 CLI（可选）
                  </Text>
                  <View style={createStyles.chipRow}>
                    {SKILL_CREATE_LINK_TARGETS.map((target) => {
                      const selected = selectedTargets.includes(target.targetId);
                      return (
                        <Pressable
                          key={target.targetId}
                          testID={`pcc-skill-create-link-${target.targetId}`}
                          accessibilityRole="checkbox"
                          accessibilityState={{ checked: selected, disabled: !target.selectable }}
                          disabled={!target.selectable || submitting}
                          onPress={() => handleToggleTarget(target.targetId)}
                          style={[
                            createStyles.targetChip,
                            {
                              borderColor: selected ? theme.colors.accent : theme.colors.border,
                              backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                              opacity: target.selectable ? 1 : 0.48,
                            },
                          ]}
                        >
                          <Icon
                            name={target.readonly ? "Lock" : selected ? "CheckSquare" : "Square"}
                            size={13}
                            color={
                              target.readonly
                                ? theme.colors.statusWarning
                                : selected
                                  ? theme.colors.accent
                                  : theme.colors.foregroundMuted
                            }
                          />
                          <Text
                            style={[
                              createStyles.targetChipText,
                              {
                                color: target.readonly
                                  ? theme.colors.foregroundMuted
                                  : selected
                                    ? theme.colors.accent
                                    : theme.colors.foreground,
                              },
                            ]}
                          >
                            {target.readonly ? `${target.label}（只读禁勾选）` : target.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                  <Text style={[createStyles.hintText, { color: theme.colors.foregroundMuted }]}>
                    AGY 目录为只读多路径边界，新建 Skill 仅支持自动软链至 Codex / Claude / Pi / OpenCode。
                  </Text>
                </View>

                {submitError ? (
                  <View
                    testID="pcc-skill-create-error"
                    accessibilityRole="alert"
                    style={[
                      createStyles.bannerBox,
                      { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 },
                    ]}
                  >
                    <Text style={[createStyles.bannerText, { color: theme.colors.statusDanger }]}>
                      {submitError}
                    </Text>
                  </View>
                ) : null}
              </>
            )}
          </ScrollView>

          {/* 固定底栏 */}
          <View style={[createStyles.footer, { borderTopColor: theme.colors.border }]}>
            <Text style={[createStyles.hintText, { color: theme.colors.foregroundMuted }]}>
              写入权威源 ~/.agents/skills/&lt;slug&gt;/SKILL.md
            </Text>
            <View style={createStyles.footerActions}>
              {createdOutcome ? (
                <Pressable
                  testID="pcc-skill-create-done-btn"
                  accessibilityRole="button"
                  onPress={onClose}
                  style={[
                    createStyles.button,
                    { borderColor: theme.colors.accent, backgroundColor: theme.colors.accent },
                  ]}
                >
                  <Icon name="Check" size={14} color={theme.colors.accentForeground} />
                  <Text style={[createStyles.buttonText, { color: theme.colors.accentForeground }]}>
                    完成并关闭
                  </Text>
                </Pressable>
              ) : (
                <>
                  <Pressable
                    testID="pcc-skill-create-cancel-btn"
                    accessibilityRole="button"
                    disabled={submitting}
                    onPress={() => dirtyGuard.requestClose()}
                    style={[
                      createStyles.button,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                        opacity: submitting ? 0.5 : 1,
                      },
                    ]}
                  >
                    <Text style={[createStyles.buttonText, { color: theme.colors.foreground }]}>取消</Text>
                  </Pressable>

                  <Pressable
                    testID="pcc-skill-create-submit-btn"
                    accessibilityRole="button"
                    disabled={submitting}
                    onPress={() => {
                      void handleSubmit();
                    }}
                    style={[
                      createStyles.button,
                      {
                        borderColor: theme.colors.accent,
                        backgroundColor: theme.colors.accent,
                        opacity: submitting ? 0.5 : 1,
                      },
                    ]}
                  >
                    <Icon name="Plus" size={14} color={theme.colors.accentForeground} />
                    <Text style={[createStyles.buttonText, { color: theme.colors.accentForeground }]}>
                      {submitting ? "创建中..." : "创建 Skill"}
                    </Text>
                  </Pressable>
                </>
              )}
            </View>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
