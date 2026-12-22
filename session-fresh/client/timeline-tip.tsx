import {
  type PluginClientContext,
  type PluginTimelineItemProps,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { formatTokensK } from "../shared/health.ts";
import { muteSessionRpc, splitSessionRpc } from "../shared/rpc.ts";
import { DEFAULT_SETTINGS, sessionFreshSettings } from "../shared/settings.ts";
import { freshTipDataSchema } from "../shared/timeline.ts";
import { focusCreatedAgent } from "./pill.tsx";

export function FreshTipRow(
  props: PluginTimelineItemProps<unknown> & { client: PluginClientContext },
) {
  const parsed = freshTipDataSchema.safeParse(props.item.data);
  const colors = props.theme.colors;
  const toast = useToast();
  const queryClient = useQueryClient();
  const splitSession = useRpc(splitSessionRpc);
  const muteSession = useRpc(muteSessionRpc);
  const settingsState = useSettings(sessionFreshSettings);
  const settings = settingsState.status === "ready" ? settingsState.values : DEFAULT_SETTINGS;
  const [dismissed, setDismissed] = useState(false);

  const splitMutation = useMutation({
    mutationFn: (sourceAgentId: string) => {
      const composer = props.client.composers({ agentId: sourceAgentId })[0];
      const draft = (composer?.prompt ?? "").trim();
      return splitSession({
        sourceAgentId,
        draftPrompt: draft,
        includeSummary: settings.includeSummaryByDefault,
        archiveSource: settings.archiveSourceByDefault,
      }).then((res) => {
        if (draft && composer) composer.setPrompt("");
        return res;
      });
    },
    onSuccess: (res) => {
      toast.show(`已开新会话：${res.title}`, { variant: "success" });
      void focusCreatedAgent(props.client, res.newAgentId);
    },
    onError: (err) => {
      toast.error(`开新会话失败：${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const muteMutation = useMutation({
    mutationFn: (agentId: string) => muteSession({ agentId, muted: true }),
    onSuccess: (_, agentId) => {
      setDismissed(true);
      void queryClient.invalidateQueries({ queryKey: ["session-fresh-health", agentId] });
      toast.show("已静默本会话提醒", { variant: "info" });
    },
  });

  const styles = useMemo(
    () => ({
      container: {
        borderLeftWidth: 2,
        borderLeftColor: colors.statusWarning,
        paddingLeft: 12,
        paddingVertical: 6,
        marginVertical: 4,
        gap: 6,
      },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      title: {
        color: colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
        flexShrink: 1,
      },
      meta: {
        color: colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 17,
      },
      actions: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
        marginTop: 2,
      },
      primaryBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingVertical: props.layout.compact ? 8 : 5,
        paddingHorizontal: 10,
        borderRadius: 6,
        backgroundColor: colors.accent,
      },
      primaryText: {
        color: colors.accentForeground,
        fontSize: 12,
        fontWeight: "600" as const,
      },
      secondaryBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingVertical: props.layout.compact ? 8 : 5,
        paddingHorizontal: 10,
        borderRadius: 6,
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
      },
      secondaryText: {
        color: colors.foregroundMuted,
        fontSize: 12,
      },
    }),
    [colors, props.layout.compact],
  );

  if (!parsed.success || dismissed) return null;
  const data = parsed.data;

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Icon name="Sparkles" size={14} color={colors.statusWarning} />
        <Text style={styles.title}>
          {`Session Fresh · 上下文已达 ${formatTokensK(data.contextTokens)}`}
        </Text>
      </View>
      <Text style={styles.meta}>{data.reason}</Text>
      <View style={styles.actions}>
        <Pressable
          accessibilityRole="button"
          disabled={splitMutation.isPending}
          style={styles.primaryBtn}
          onPress={() => splitMutation.mutate(data.sourceAgentId)}
        >
          <Icon name="MessageSquarePlus" size={12} color={colors.accentForeground} />
          <Text style={styles.primaryText}>
            {splitMutation.isPending ? "创建中..." : "带结论开新会话"}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={muteMutation.isPending}
          style={styles.secondaryBtn}
          onPress={() => muteMutation.mutate(data.sourceAgentId)}
        >
          <Icon name="BellOff" size={12} color={colors.foregroundMuted} />
          <Text style={styles.secondaryText}>本会话不再提醒</Text>
        </Pressable>
      </View>
    </View>
  );
}
