import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as pluginClient from "@getpaseo/plugin/client";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { listBotsAndTeamsRpc, updateBotRpc, type BotDefaultTrack } from "../../shared/bots-teams";
import { createAtriumPalette } from "../sidebar/atrium-primitives";
import { BOTS_TEAMS_QUERY_KEY, resolveBotFullConfigTarget } from "../sidebar/bots-teams-model";

/**
 * 安全调用宿主外链打开器：统一以 `Promise.resolve().then(...)` 守卫，
 * 同时捕获同步抛错与 Promise reject 并回调错误提示，杜绝未处理拒绝。
 */
export function openExternalUrlSafely(
  openUrl: ((url: string) => Promise<void> | void) | undefined,
  url: string,
  onError: (message: string) => void,
): Promise<boolean> {
  if (typeof openUrl !== "function") {
    onError("当前宿主不支持打开原插件配置链接");
    return Promise.resolve(false);
  }
  return Promise.resolve()
    .then(() => openUrl(url))
    .then(() => true)
    .catch((err) => {
      const detail = err instanceof Error ? err.message : String(err);
      onError(`打开原插件配置失败: ${detail}`);
      return false;
    });
}

/**
 * 完整 Bot 配置页（需求 5 兜底与本地 Bot 完整配置承接页）：
 * - 当 Bot 为本地创建或外部插件路由不可达时，由详情抽屉「进入完整配置页」直接打开；
 * - 若该 Bot 同时关联 `paseo-bots`，顶部仍提供一键跳转原机器人插件配置页入口。
 */
export function BotConfigScreen({ params, theme, host, layout }: PluginScreenProps) {
  const palette = useMemo(() => createAtriumPalette(theme.colors), [theme.colors]);
  const toast = useToast();
  const queryClient = useQueryClient();
  const listBotsTeams = useRpc(listBotsAndTeamsRpc);
  const updateBot = useRpc(updateBotRpc);

  const query = useQuery({
    queryKey: BOTS_TEAMS_QUERY_KEY,
    queryFn: () => listBotsTeams({}),
  });

  const bots = Array.isArray(query.data?.bots) ? query.data.bots : [];
  const botId = typeof params?.botId === "string" ? params.botId : "";
  const bot = bots.find((b) => b.id === botId) ?? bots[0] ?? null;

  const [name, setName] = useState("");
  const [subtitle, setSubtitle] = useState("");
  const [instructions, setInstructions] = useState("");
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [defaultTrack, setDefaultTrack] = useState<BotDefaultTrack>("daily");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!bot) return;
    setName(bot.name);
    setSubtitle(bot.subtitle);
    setInstructions(bot.instructions);
    setProvider(bot.provider ?? "");
    setModel(bot.model ?? "");
    setDefaultTrack(bot.defaultTrack ?? "daily");
  }, [bot?.id, bot?.updatedAt, bot?.defaultTrack]);

  if (!bot) {
    return (
      <View style={{ flex: 1, backgroundColor: palette.background, alignItems: "center", justifyContent: "center" }}>
        <Text style={{ color: palette.muted, fontSize: 13 }}>未找到对应 Bot 配置</Text>
      </View>
    );
  }

  const externalTarget = resolveBotFullConfigTarget(bot, host.id);

  const handleSave = async () => {
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      await updateBot({
        id: bot.id,
        name: name.trim(),
        subtitle: subtitle.trim(),
        instructions,
        provider: provider.trim(),
        model: model.trim(),
        defaultTrack,
      });
      await queryClient.invalidateQueries({ queryKey: BOTS_TEAMS_QUERY_KEY });
      toast.show("已保存 Bot 配置", { variant: "info" });
    } catch (err) {
      toast.show(`保存失败: ${err instanceof Error ? err.message : String(err)}`, { variant: "error" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: palette.background }}
      contentContainerStyle={{
        maxWidth: 720,
        width: "100%",
        alignSelf: "center",
        padding: layout.compact ? 16 : 24,
        gap: 14,
      }}
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1, minWidth: 200 }}>
          <View
            style={{
              width: 34,
              height: 34,
              borderRadius: 9,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: `${bot.accentColor}22`,
              flexShrink: 0,
            }}
          >
            <Text style={{ color: bot.accentColor, fontSize: 12, fontWeight: "700" }}>
              {bot.badgeText || bot.name.slice(0, 2)}
            </Text>
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text numberOfLines={1} style={{ color: palette.foreground, fontSize: 16, fontWeight: "600" }}>
              {bot.name} · 完整配置
            </Text>
            <Text numberOfLines={2} style={{ color: palette.muted, fontSize: 12 }}>
              修改仅保存在本地工作区配置层，不破坏原有插件数据
            </Text>
          </View>
        </View>
        {externalTarget.kind === "external-paseo-url" ? (
          <Pressable
            onPress={() => {
              const openUrl = (pluginClient as { openExternalUrl?: (url: string) => Promise<void> }).openExternalUrl;
              void openExternalUrlSafely(openUrl, externalTarget.url, (msg) => {
                toast.show(msg, { variant: "error" });
              });
            }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 10,
              height: 30,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: palette.guide,
              backgroundColor: pressed ? palette.pressed : palette.hover,
            })}
          >
            <Icon name="ExternalLink" size={12} color={palette.accent} />
            <Text style={{ color: palette.foreground, fontSize: 12 }}>打开原插件配置</Text>
          </Pressable>
        ) : null}
      </View>

      <View style={{ gap: 4 }}>
        <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>Bot 名称</Text>
        <TextInput
          value={name}
          onChangeText={setName}
          style={{
            borderWidth: 1,
            borderColor: palette.guide,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 8,
            color: palette.foreground,
            backgroundColor: palette.surface,
            fontSize: 13,
          }}
        />
      </View>

      <View style={{ gap: 4 }}>
        <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>一句话职责</Text>
        <TextInput
          value={subtitle}
          onChangeText={setSubtitle}
          style={{
            borderWidth: 1,
            borderColor: palette.guide,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 8,
            color: palette.foreground,
            backgroundColor: palette.surface,
            fontSize: 13,
          }}
        />
      </View>

      <View style={{ flexDirection: layout.compact ? "column" : "row", gap: 10 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>默认 Provider</Text>
          <TextInput
            value={provider}
            onChangeText={setProvider}
            placeholder="如 antigravity / codex"
            placeholderTextColor={palette.muted}
            style={{
              borderWidth: 1,
              borderColor: palette.guide,
              borderRadius: 8,
              paddingHorizontal: 10,
              paddingVertical: 8,
              color: palette.foreground,
              backgroundColor: palette.surface,
              fontSize: 13,
            }}
          />
        </View>
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>默认模型</Text>
          <TextInput
            value={model}
            onChangeText={setModel}
            placeholder="如 gemini-4-neon"
            placeholderTextColor={palette.muted}
            style={{
              borderWidth: 1,
              borderColor: palette.guide,
              borderRadius: 8,
              paddingHorizontal: 10,
              paddingVertical: 8,
              color: palette.foreground,
              backgroundColor: palette.surface,
              fontSize: 13,
            }}
          />
        </View>
      </View>

      <View style={{ gap: 6 }}>
        <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>
          侧栏归属轨道
        </Text>
        <Text style={{ color: palette.muted, fontSize: 11, lineHeight: 16 }}>
          仅保存在本地配置层，绝不改写外部插件文件；单会话仍可按需覆盖轨道。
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
                testID={`bot-config-track-${option.value}`}
                accessibilityRole="button"
                accessibilityLabel={`归属轨道：${option.label}`}
                accessibilityState={{ selected }}
                onPress={() => setDefaultTrack(option.value)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  minHeight: 34,
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: selected ? palette.accent : palette.guide,
                  backgroundColor: pressed
                    ? palette.pressed
                    : selected
                      ? palette.selected
                      : palette.surface,
                })}
              >
                <Icon
                  name={option.icon}
                  size={13}
                  color={selected ? palette.accent : palette.muted}
                />
                <Text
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
        <Text style={{ color: palette.foreground, fontSize: 12, fontWeight: "600" }}>系统角色指令</Text>
        <TextInput
          value={instructions}
          onChangeText={setInstructions}
          multiline
          numberOfLines={8}
          style={{
            borderWidth: 1,
            borderColor: palette.guide,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 10,
            minHeight: 160,
            color: palette.foreground,
            backgroundColor: palette.surface,
            fontSize: 13,
            lineHeight: 19,
            textAlignVertical: "top",
          }}
        />
      </View>

      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="保存 Bot 配置"
          disabled={saving || !name.trim()}
          onPress={() => void handleSave()}
          style={({ pressed }) => ({
            paddingHorizontal: 18,
            height: 36,
            borderRadius: 8,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? palette.pressed : palette.accent,
            opacity: saving || !name.trim() ? 0.5 : 1,
          })}
        >
          <Text style={{ color: palette.accentForeground, fontSize: 13, fontWeight: "600" }}>
            {saving ? "保存中…" : "保存配置"}
          </Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
