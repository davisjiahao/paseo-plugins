import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import type { BotDefaultTrack } from "../../shared/bots-teams";
import type { AtriumPalette } from "../sidebar/atrium-primitives";

const COLOR_CHOICES = ["#4F8EF7", "#2F9E66", "#D97706", "#7C3AED", "#0EA5E9", "#E11D48"] as const;

export interface CreateBotModalProps {
  readonly open: boolean;
  readonly submitting: boolean;
  readonly palette: AtriumPalette;
  readonly onClose: () => void;
  readonly onSubmit: (input: {
    readonly name: string;
    readonly subtitle: string;
    readonly instructions: string;
    readonly accentColor: string;
    readonly provider?: string;
    readonly model?: string;
    readonly defaultTrack?: BotDefaultTrack;
  }) => Promise<void>;
}

/**
 * 新建 Bot 弹窗（需求 4：由 Bots 标题右侧 `+` 触发）。
 */
export function CreateBotModal({
  open,
  submitting,
  palette,
  onClose,
  onSubmit,
}: CreateBotModalProps) {
  const [name, setName] = useState("");
  const [subtitle, setSubtitle] = useState("");
  const [instructions, setInstructions] = useState("");
  const [accentColor, setAccentColor] = useState<string>(COLOR_CHOICES[0]);
  const [defaultTrack, setDefaultTrack] = useState<BotDefaultTrack>("daily");
  const [error, setError] = useState<string | null>(null);

  const handleConfirm = async () => {
    const cleanName = name.trim();
    if (!cleanName) {
      setError("请输入 Bot 名称");
      return;
    }
    setError(null);
    try {
      await onSubmit({
        name: cleanName,
        subtitle: subtitle.trim(),
        instructions: instructions.trim(),
        accentColor,
        defaultTrack,
      });
      setName("");
      setSubtitle("");
      setInstructions("");
      setAccentColor(COLOR_CHOICES[0]);
      setDefaultTrack("daily");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !submitting) onClose();
      }}
      title="新建 Bot"
      icon={<Icon name="Bot" size={16} color={palette.accent} />}
    >
      <Modal.Content>
        <View testID="create-bot-modal" style={{ gap: 12, paddingVertical: 4 }}>
          <Text style={{ color: palette.muted, fontSize: 12, lineHeight: 17 }}>
            新建后将直接由 @oliexe/paseo-bots 托管，可在完整配置页继续管理记忆、技能、MCP 与例行任务。
          </Text>
          <View style={{ gap: 4 }}>
            <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>名称 *</Text>
            <TextInput
              value={name}
              onChangeText={(v) => {
                setName(v);
                if (error) setError(null);
              }}
              placeholder="例如：CR Reviewer、QA Agent"
              placeholderTextColor={palette.muted}
              style={{
                borderWidth: 1,
                borderColor: palette.guide,
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 8,
                color: palette.foreground,
                backgroundColor: palette.background,
                fontSize: 13,
              }}
            />
          </View>

          <View style={{ gap: 4 }}>
            <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>一句话职责</Text>
            <TextInput
              value={subtitle}
              onChangeText={setSubtitle}
              placeholder="例如：代码审查 / 测试验证 / 线上日志排查"
              placeholderTextColor={palette.muted}
              style={{
                borderWidth: 1,
                borderColor: palette.guide,
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 8,
                color: palette.foreground,
                backgroundColor: palette.background,
                fontSize: 13,
              }}
            />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>徽标色</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {COLOR_CHOICES.map((color) => {
                const selected = accentColor === color;
                return (
                  <Pressable
                    key={color}
                    accessibilityRole="button"
                    accessibilityLabel={`选择颜色 ${color}`}
                    hitSlop={6}
                    onPress={() => setAccentColor(color)}
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 14,
                      backgroundColor: color,
                      alignItems: "center",
                      justifyContent: "center",
                      borderWidth: selected ? 2 : 0,
                      borderColor: palette.foreground,
                    }}
                  >
                    {selected ? <Icon name="Check" size={12} color="#FFFFFF" /> : null}
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>
              侧栏归属轨道
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {(
                [
                  { value: "daily" as const, label: "快捷对话（默认）", icon: "MessageSquareText" },
                  { value: "rd" as const, label: "研发任务流", icon: "Layers" },
                ] as const
              ).map((option) => {
                const selected = defaultTrack === option.value;
                return (
                  <Pressable
                    key={option.value}
                    testID={`create-bot-track-${option.value}`}
                    accessibilityRole="button"
                    accessibilityLabel={`新建 Bot 归属轨道：${option.label}`}
                    accessibilityState={{ selected }}
                    onPress={() => setDefaultTrack(option.value)}
                    style={({ pressed }) => ({
                      flex: 1,
                      minWidth: 118,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 5,
                      minHeight: 34,
                      paddingHorizontal: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: selected ? palette.accent : palette.guide,
                      backgroundColor: pressed
                        ? palette.pressed
                        : selected
                          ? palette.selected
                          : palette.hover,
                    })}
                  >
                    <Icon
                      name={option.icon}
                      size={12}
                      color={selected ? palette.accent : palette.muted}
                    />
                    <Text
                      numberOfLines={1}
                      style={{
                        color: selected ? palette.foreground : palette.muted,
                        fontSize: 12,
                        fontWeight: selected ? "600" : "500",
                      }}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={{ gap: 4 }}>
            <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>常驻指令（可选）</Text>
            <TextInput
              value={instructions}
              onChangeText={setInstructions}
              multiline
              numberOfLines={3}
              placeholder="说明该 Bot 的边界、回复风格或偏好工具..."
              placeholderTextColor={palette.muted}
              style={{
                borderWidth: 1,
                borderColor: palette.guide,
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 8,
                minHeight: 72,
                color: palette.foreground,
                backgroundColor: palette.background,
                fontSize: 12,
                textAlignVertical: "top",
              }}
            />
          </View>

          {error ? (
            <Text style={{ color: palette.danger, fontSize: 12 }}>{error}</Text>
          ) : null}

          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="取消新建 Bot"
              disabled={submitting}
              onPress={onClose}
              style={({ pressed }) => ({
                paddingHorizontal: 14,
                minHeight: 36,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: palette.guide,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? palette.pressed : palette.hover,
              })}
            >
              <Text style={{ color: palette.foreground, fontSize: 12 }}>取消</Text>
            </Pressable>
            <Pressable
              testID="create-bot-submit-btn"
              accessibilityRole="button"
              accessibilityLabel="确认创建 Bot"
              disabled={submitting}
              onPress={() => void handleConfirm()}
              style={({ pressed }) => ({
                paddingHorizontal: 16,
                minHeight: 36,
                borderRadius: 8,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? palette.pressed : palette.accent,
                opacity: submitting ? 0.55 : 1,
              })}
            >
              <Text style={{ color: palette.accentForeground, fontSize: 12, fontWeight: "600" }}>
                {submitting ? "创建中…" : "创建 Bot"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
