import { Pressable, Text, View } from "react-native";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import type { BotDefaultTrack, BotEntry } from "../../shared/bots-teams";
import type { AtriumPalette } from "../sidebar/atrium-primitives";
import { resolveBotFullConfigTarget } from "../sidebar/bots-teams-model";

export interface BotDetailDrawerProps {
  readonly open: boolean;
  readonly bot: BotEntry | null;
  readonly hostId: string | null;
  readonly sessionCount: number;
  readonly migratedCount: number;
  readonly palette: AtriumPalette;
  readonly updatingTrack?: boolean;
  readonly onChangeDefaultTrack?: (bot: BotEntry, nextTrack: BotDefaultTrack) => Promise<void> | void;
  readonly onClose: () => void;
  readonly onNewSession: (bot: BotEntry) => void;
  readonly onOpenLatestSession?: (bot: BotEntry) => void;
  readonly onOpenFullConfig: (
    target: ReturnType<typeof resolveBotFullConfigTarget>,
    bot: BotEntry,
  ) => void;
}

const SOURCE_LABEL: Record<BotEntry["source"], string> = {
  "paseo-bots": "机器人插件",
  local: "本地配置",
};

/**
 * Bot 详情抽屉（需求 5）：
 * - 由第二列 Bot 行右侧 `⋯` 触发，绝非屏幕常驻右侧管理面板（严守需求 7）；
 * - 展示 Bot 身份、模型/目录概要与会话入口，并提供一键进入原有完整配置页。
 */
export function BotDetailDrawer({
  open,
  bot,
  hostId,
  sessionCount,
  migratedCount,
  palette,
  updatingTrack = false,
  onChangeDefaultTrack,
  onClose,
  onNewSession,
  onOpenLatestSession,
  onOpenFullConfig,
}: BotDetailDrawerProps) {
  if (!bot) return null;
  const fullConfigTarget = resolveBotFullConfigTarget(bot, hostId);

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={bot.name}
      icon={<Icon name="Bot" size={16} color={bot.accentColor} />}
    >
      <Modal.Content>
        <View testID="bot-detail-drawer" style={{ gap: 14, paddingVertical: 4 }}>
          {/* 身份头部：头像 + 定位 + 系统/来源标识 */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <View
              style={{
                width: 40,
                height: 40,
                borderRadius: 10,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: `${bot.accentColor}22`,
                borderWidth: 1,
                borderColor: `${bot.accentColor}55`,
              }}
            >
              <Text style={{ color: bot.accentColor, fontSize: 13, fontWeight: "700" }}>
                {bot.badgeText || bot.name.slice(0, 2)}
              </Text>
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <Text style={{ color: palette.foreground, fontSize: 15, fontWeight: "600" }} numberOfLines={1}>
                  {bot.name}
                </Text>
                {bot.isSystem ? (
                  <View
                    style={{
                      paddingHorizontal: 6,
                      paddingVertical: 1,
                      borderRadius: 999,
                      backgroundColor: palette.selected,
                    }}
                  >
                    <Text style={{ color: palette.accent, fontSize: 10, fontWeight: "600" }}>
                      系统置顶
                    </Text>
                  </View>
                ) : null}
                <View
                  style={{
                    paddingHorizontal: 6,
                    paddingVertical: 1,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: palette.guide,
                  }}
                >
                  <Text style={{ color: palette.muted, fontSize: 10 }}>
                    {SOURCE_LABEL[bot.source]}
                  </Text>
                </View>
              </View>
              <Text style={{ color: palette.muted, fontSize: 12 }} numberOfLines={2}>
                {bot.subtitle || "专注协作与会话调度"}
              </Text>
            </View>
          </View>

          {/* 精简配置信息（无统计卡片/大盘噪音） */}
          <View
            style={{
              borderRadius: 8,
              borderWidth: 1,
              borderColor: palette.guide,
              backgroundColor: palette.hover,
              padding: 10,
              gap: 6,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text numberOfLines={1} style={{ color: palette.muted, fontSize: 12, flexShrink: 0 }}>
                默认模型
              </Text>
              <Text
                style={{ color: palette.foreground, fontSize: 12, fontWeight: "500", flex: 1, minWidth: 0, textAlign: "right" }}
                numberOfLines={1}
              >
                {[bot.provider, bot.model].filter(Boolean).join(" / ") || "跟随宿主默认"}
              </Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text numberOfLines={1} style={{ color: palette.muted, fontSize: 12, flexShrink: 0 }}>
                归属会话
              </Text>
              <Text
                style={{ color: palette.foreground, fontSize: 12, fontWeight: "500", flex: 1, minWidth: 0, textAlign: "right" }}
                numberOfLines={1}
              >
                {migratedCount > 0 ? `${sessionCount} 条（含原自由对话 ${migratedCount} 条）` : `${sessionCount} 条`}
              </Text>
            </View>
            {bot.workspaceDir ? (
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text numberOfLines={1} style={{ color: palette.muted, fontSize: 12, flexShrink: 0 }}>
                  工作目录
                </Text>
                <Text
                  style={{ color: palette.muted, fontSize: 11, flex: 1, minWidth: 0, textAlign: "right" }}
                  numberOfLines={1}
                >
                  {bot.workspaceDir}
                </Text>
              </View>
            ) : null}
          </View>

          {/* 新会话默认轨道本地配置：仅落盘本地 botOverrides / 本地 store，绝不回写外部插件 bots.json */}
          <View style={{ gap: 6 }}>
            <Text style={{ color: palette.muted, fontSize: 11, fontWeight: "600" }}>
              新会话默认轨道
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {(
                [
                  { value: "daily" as const, label: "快捷对话（默认）", icon: "MessageSquareText" },
                  { value: "rd" as const, label: "研发任务流", icon: "Layers" },
                ] as const
              ).map((option) => {
                const currentTrack: BotDefaultTrack = bot.defaultTrack ?? "daily";
                const selected = currentTrack === option.value;
                return (
                  <Pressable
                    key={option.value}
                    testID={`bot-drawer-track-${option.value}`}
                    accessibilityRole="button"
                    accessibilityLabel={`设置 ${bot.name} 归属轨道为 ${option.label}`}
                    accessibilityState={{ selected, disabled: updatingTrack || !onChangeDefaultTrack }}
                    disabled={updatingTrack || !onChangeDefaultTrack || selected}
                    onPress={() => void onChangeDefaultTrack?.(bot, option.value)}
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
                      opacity: updatingTrack ? 0.6 : 1,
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

          {/* 常驻指令摘要 */}
          {bot.instructions.trim() ? (
            <View style={{ gap: 4 }}>
              <Text style={{ color: palette.muted, fontSize: 11, fontWeight: "600" }}>角色指令预览</Text>
              <View
                style={{
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: palette.guide,
                  padding: 10,
                  backgroundColor: palette.background,
                }}
              >
                <Text style={{ color: palette.foreground, fontSize: 12, lineHeight: 18 }} numberOfLines={5}>
                  {bot.instructions.trim()}
                </Text>
              </View>
            </View>
          ) : null}

          {/* 快捷会话动作 */}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Pressable
              testID="bot-drawer-new-session-btn"
              accessibilityRole="button"
              accessibilityLabel={`为 ${bot.name} 新建会话`}
              onPress={() => {
                onClose();
                onNewSession(bot);
              }}
              style={({ pressed }) => ({
                flex: 1,
                minWidth: 120,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
                minHeight: 36,
                borderRadius: 8,
                backgroundColor: pressed ? palette.pressed : palette.accent,
              })}
            >
              <Icon name="Plus" size={14} color={palette.accentForeground} />
              <Text style={{ color: palette.accentForeground, fontSize: 12, fontWeight: "600" }}>
                新建会话
              </Text>
            </Pressable>
            {sessionCount > 0 && onOpenLatestSession ? (
              <Pressable
                testID="bot-drawer-open-latest-btn"
                accessibilityRole="button"
                accessibilityLabel={`打开 ${bot.name} 最近会话`}
                onPress={() => {
                  onClose();
                  onOpenLatestSession(bot);
                }}
                style={({ pressed }) => ({
                  flex: 1,
                  minWidth: 120,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 6,
                  minHeight: 36,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: palette.guide,
                  backgroundColor: pressed ? palette.pressed : palette.hover,
                })}
              >
                <Icon name="MessageSquareText" size={14} color={palette.foreground} />
                <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "500" }}>
                  打开最近会话
                </Text>
              </Pressable>
            ) : null}
          </View>

          {/* 核心需求 5：从详情抽屉直达原有完整配置页 */}
          <Pressable
            testID="bot-drawer-full-config-btn"
            accessibilityRole="button"
            accessibilityLabel={fullConfigTarget.label}
            onPress={() => {
              onClose();
              onOpenFullConfig(fullConfigTarget, bot);
            }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: 12,
              paddingVertical: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: palette.guide,
              backgroundColor: pressed ? palette.pressed : palette.surface,
            })}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
              <Icon name="Settings2" size={14} color={palette.accent} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={1} style={{ color: palette.foreground, fontSize: 13, fontWeight: "600" }}>
                  {fullConfigTarget.label}
                </Text>
                <Text numberOfLines={2} style={{ color: palette.muted, fontSize: 11 }}>
                  {fullConfigTarget.kind === "external-paseo-url"
                    ? "进入原有机器人配置页管理记忆、技能、MCP 与定时任务"
                    : "编辑完整角色指令、默认模型与置顶设置"}
                </Text>
              </View>
            </View>
            <Icon name="ExternalLink" size={14} color={palette.muted} />
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}
