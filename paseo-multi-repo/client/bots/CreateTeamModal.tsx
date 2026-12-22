import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import type { BotEntry, TeamTopologyMode } from "../../shared/bots-teams";
import type { AtriumPalette } from "../sidebar/atrium-primitives";

const TOPOLOGY_OPTIONS: ReadonlyArray<{
  readonly mode: TeamTopologyMode;
  readonly label: string;
  readonly hint: string;
}> = [
  { mode: "hub-spoke", label: "主从协调", hint: "队长统一拆解并派发给各成员" },
  { mode: "pipeline", label: "流水线接力", hint: "按成员顺序串行交付与接力" },
  { mode: "review-loop", label: "评审闭环", hint: "派发执行后回传队长汇总复审" },
];

export interface CreateTeamModalProps {
  readonly open: boolean;
  readonly bots: readonly BotEntry[];
  readonly submitting: boolean;
  readonly palette: AtriumPalette;
  readonly onClose: () => void;
  readonly onSubmit: (input: {
    readonly name: string;
    readonly description: string;
    readonly instructions: string;
    readonly leadBotId: string | null;
    readonly memberBotIds: readonly string[];
    readonly topologyMode: TeamTopologyMode;
  }) => Promise<void>;
}

/**
 * 新建小队弹窗（需求 4：由小队标题右侧 `+` 触发）。
 */
export function CreateTeamModal({
  open,
  bots,
  submitting,
  palette,
  onClose,
  onSubmit,
}: CreateTeamModalProps) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [leadBotId, setLeadBotId] = useState<string | null>(null);
  const [topologyMode, setTopologyMode] = useState<TeamTopologyMode>("hub-spoke");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (selectedIds.length === 0 && bots.length > 0) {
      const initial = bots.slice(0, Math.min(3, bots.length)).map((b) => b.id);
      setSelectedIds(initial);
      setLeadBotId(initial[0] ?? null);
    }
  }, [open, bots, selectedIds.length]);

  const toggleMember = (botId: string) => {
    setError(null);
    setSelectedIds((prev) => {
      const next = prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId];
      if (!next.includes(leadBotId ?? "")) {
        setLeadBotId(next[0] ?? null);
      }
      return next;
    });
  };

  const handleConfirm = async () => {
    const cleanName = name.trim();
    if (!cleanName) {
      setError("请输入小队名称");
      return;
    }
    if (selectedIds.length === 0) {
      setError("请至少选择 1 个成员 Bot");
      return;
    }
    setError(null);
    try {
      await onSubmit({
        name: cleanName,
        description: description.trim(),
        instructions: instructions.trim(),
        leadBotId: leadBotId && selectedIds.includes(leadBotId) ? leadBotId : selectedIds[0] ?? null,
        memberBotIds: selectedIds,
        topologyMode,
      });
      setName("");
      setDescription("");
      setInstructions("");
      setSelectedIds([]);
      setLeadBotId(null);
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
      title="新建小队"
      icon={<Icon name="Users" size={16} color={palette.accent} />}
    >
      <Modal.Content>
        <View testID="create-team-modal" style={{ gap: 12, paddingVertical: 4 }}>
          <View style={{ gap: 4 }}>
            <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>小队名称 *</Text>
            <TextInput
              value={name}
              onChangeText={(v) => {
                setName(v);
                if (error) setError(null);
              }}
              placeholder="例如：研发交付小队、质量验收小队"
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
            <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>小队目标</Text>
            <TextInput
              value={description}
              onChangeText={setDescription}
              placeholder="例如：负责需求拆解、代码评审与真机验证闭环"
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

          {/* 成员勾选与队长指定 */}
          <View style={{ gap: 6 }}>
            <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>
              选择成员（{selectedIds.length} 已选）
            </Text>
            <View style={{ gap: 6 }}>
              {bots.map((bot) => {
                const checked = selectedIds.includes(bot.id);
                const isLead = checked && leadBotId === bot.id;
                return (
                  <View
                    key={bot.id}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      borderWidth: 1,
                      borderColor: checked ? palette.accent : palette.guide,
                      borderRadius: 8,
                      paddingHorizontal: 10,
                      paddingVertical: 7,
                      backgroundColor: checked ? palette.selected : palette.background,
                    }}
                  >
                    <Pressable
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked }}
                      onPress={() => toggleMember(bot.id)}
                      style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}
                    >
                      <Icon
                        name={checked ? "CheckSquare" : "Square"}
                        size={14}
                        color={checked ? palette.accent : palette.muted}
                      />
                      <View
                        style={{
                          width: 22,
                          height: 22,
                          borderRadius: 6,
                          alignItems: "center",
                          justifyContent: "center",
                          backgroundColor: `${bot.accentColor}22`,
                        }}
                      >
                        <Text style={{ color: bot.accentColor, fontSize: 10, fontWeight: "700" }}>
                          {bot.badgeText || bot.name.slice(0, 2)}
                        </Text>
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "500" }} numberOfLines={1}>
                          {bot.name}
                        </Text>
                        {bot.subtitle ? (
                          <Text style={{ color: palette.muted, fontSize: 10 }} numberOfLines={1}>
                            {bot.subtitle}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>
                    {checked ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`设 ${bot.name} 为队长`}
                        onPress={() => setLeadBotId(bot.id)}
                        style={{
                          paddingHorizontal: 7,
                          paddingVertical: 3,
                          borderRadius: 999,
                          flexShrink: 0,
                          backgroundColor: isLead ? palette.accent : palette.hover,
                        }}
                      >
                        <Text
                          style={{
                            color: isLead ? palette.accentForeground : palette.muted,
                            fontSize: 10,
                            fontWeight: "600",
                          }}
                        >
                          {isLead ? "队长" : "设为队长"}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                );
              })}
            </View>
          </View>

          {/* 拓扑协作模式（主区图谱自动据此绘制初始边） */}
          <View style={{ gap: 6 }}>
            <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>默认协作图谱模式</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {TOPOLOGY_OPTIONS.map((opt) => {
                const active = topologyMode === opt.mode;
                return (
                  <Pressable
                    key={opt.mode}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => setTopologyMode(opt.mode)}
                    style={{
                      flex: 1,
                      minWidth: 92,
                      paddingHorizontal: 8,
                      paddingVertical: 7,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: active ? palette.accent : palette.guide,
                      backgroundColor: active ? palette.selected : palette.background,
                      gap: 2,
                    }}
                  >
                    <Text style={{ color: active ? palette.accent : palette.foreground, fontSize: 12, fontWeight: "600" }}>
                      {opt.label}
                    </Text>
                    <Text style={{ color: palette.muted, fontSize: 10 }} numberOfLines={2}>
                      {opt.hint}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={{ gap: 4 }}>
            <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>协作规则（可选）</Text>
            <TextInput
              value={instructions}
              onChangeText={setInstructions}
              multiline
              numberOfLines={2}
              placeholder="说明小队成员的分工与交接约定..."
              placeholderTextColor={palette.muted}
              style={{
                borderWidth: 1,
                borderColor: palette.guide,
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 8,
                minHeight: 56,
                color: palette.foreground,
                backgroundColor: palette.background,
                fontSize: 12,
                textAlignVertical: "top",
              }}
            />
          </View>

          {error ? <Text style={{ color: palette.danger, fontSize: 12 }}>{error}</Text> : null}

          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="取消新建小队"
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
              testID="create-team-submit-btn"
              accessibilityRole="button"
              accessibilityLabel="确认创建小队"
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
                {submitting ? "创建中…" : "创建小队"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
