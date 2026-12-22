import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { DEFAULT_SETTINGS, sessionFreshSettings, type SessionFreshSettings } from "../shared/settings.ts";

export function SettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settingsState = useSettings(sessionFreshSettings);
  const toast = useToast();
  const colors = theme.colors;

  const readyValues = settingsState.status === "ready" ? settingsState.values : DEFAULT_SETTINGS;
  const [warnK, setWarnK] = useState(String(Math.round(readyValues.warnContextTokens / 1000)));
  const [staleK, setStaleK] = useState(String(Math.round(readyValues.staleContextTokens / 1000)));
  const [idleMin, setIdleMin] = useState(String(readyValues.staleIdleMinutes));

  useEffect(() => {
    if (settingsState.status === "ready") {
      setWarnK(String(Math.round(settingsState.values.warnContextTokens / 1000)));
      setStaleK(String(Math.round(settingsState.values.staleContextTokens / 1000)));
      setIdleMin(String(settingsState.values.staleIdleMinutes));
    }
  }, [settingsState]);

  const savePatch = async (patch: Partial<SessionFreshSettings>) => {
    if (settingsState.status !== "ready") return;
    const ok = await settingsState.save({ ...settingsState.values, ...patch }, settingsState.revision);
    if (ok) {
      toast.show("Session Fresh 配置已保存", { variant: "success" });
    } else {
      toast.error(settingsState.saveError ?? "保存失败");
    }
  };

  if (settingsState.status === "loading") {
    return (
      <View style={{ flex: 1, padding: layout.compact ? 16 : 24, backgroundColor: colors.surface0 }}>
        <Text style={{ color: colors.foregroundMuted }}>正在加载 Session Fresh 配置...</Text>
      </View>
    );
  }

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 16 : 24, gap: 16 }}
    >
      <SettingsSection title="Session Fresh · 省钱分流阀">
        <SettingsCard>
          <SettingsSwitch
            label="启用 Session Fresh 提醒"
            hint="在主会话上下文偏高或缓存过期时显示输入框上方胶囊提醒"
            value={readyValues.enabled}
            onValueChange={(value) => void savePatch({ enabled: value })}
          />
          <SettingsSwitch
            label="默认附带上一轮精简结论"
            hint="转入新会话时自动摘取上一轮助手回复核心结论（自动脱敏密钥）"
            value={readyValues.includeSummaryByDefault}
            onValueChange={(value) => void savePatch({ includeSummaryByDefault: value })}
          />
          <SettingsSwitch
            label="新开后默认归档原会话"
            hint="开启后，一键转新会话会自动归档原会话保持侧边栏清爽"
            value={readyValues.archiveSourceByDefault}
            onValueChange={(value) => void savePatch({ archiveSourceByDefault: value })}
          />
          <SettingsSwitch
            label="高水位回合后插入时间线提示卡"
            hint="单轮结束后上下文超过阈值时，在回复下方显示一键新开卡片（每增 40K 最多 1 次）"
            value={readyValues.showTimelineTip}
            onValueChange={(value) => void savePatch({ showTimelineTip: value })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="阈值设置">
        <SettingsCard>
          <SettingsInput
            label="温和提醒阈值 (K tokens)"
            hint="默认 80（即 80K tokens 起显示可新开胶囊）"
            initialValue={warnK}
            onChangeText={setWarnK}
          />
          <SettingsInput
            label="缓存过期高危阈值 (K tokens)"
            hint="默认 100（超过此值且空闲超 TTL 触发红色过期提醒）"
            initialValue={staleK}
            onChangeText={setStaleK}
          />
          <SettingsInput
            label="Prompt Cache TTL 空闲分钟数"
            hint="默认 5 分钟（超过 5 分钟未调用将整段重算缓存）"
            initialValue={idleMin}
            onChangeText={setIdleMin}
          />
          <SettingsAction
            label="应用阈值更改"
            hint="点击立即生效，无需重启 Paseo"
            actionLabel="保存阈值"
            onPress={() => {
              const w = Math.max(10, Math.min(500, Number.parseInt(warnK, 10) || 80));
              const s = Math.max(w, Math.min(500, Number.parseInt(staleK, 10) || 100));
              const m = Math.max(1, Math.min(120, Number.parseInt(idleMin, 10) || 5));
              void savePatch({
                warnContextTokens: w * 1000,
                staleContextTokens: s * 1000,
                staleIdleMinutes: m,
              });
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
