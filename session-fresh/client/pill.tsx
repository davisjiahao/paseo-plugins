import type { PaseoAgent } from "@getpaseo/client";
import {
  type PluginButtonContentProps,
  type PluginButtonIconProps,
  type PluginButtonRegistration,
  type PluginClientContext,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { formatPillLabel, formatTokensK, isEligibleMainSession } from "../shared/health.ts";
import { getSessionHealthRpc, muteSessionRpc, splitSessionRpc } from "../shared/rpc.ts";
import { DEFAULT_SETTINGS, sessionFreshSettings } from "../shared/settings.ts";

/** 尽力聚焦刚创建的新会话输入框（Paseo 会自动打开对应 tab）。 */
export async function focusCreatedAgent(client: PluginClientContext, agentId: string): Promise<void> {
  const tryFocus = async () => {
    const target = client.composers({ agentId })[0];
    if (!target) return false;
    await target.focus();
    return true;
  };
  try {
    if (await tryFocus()) return;
    await new Promise<void>((resolve) => setTimeout(() => resolve(), 350));
    await tryFocus();
  } catch {
    // 聚焦失败不影响新会话已创建，交由用户点击侧边栏进入。
  }
}

function FreshPopoverContent(
  props: PluginButtonContentProps & {
    client: PluginClientContext;
    agentId: string;
  },
) {
  const { theme, layout, close, client, agentId } = props;
  const colors = theme.colors;
  const toast = useToast();
  const queryClient = useQueryClient();
  const settingsState = useSettings(sessionFreshSettings);
  const settings = settingsState.status === "ready" ? settingsState.values : DEFAULT_SETTINGS;

  const fetchHealth = useRpc(getSessionHealthRpc);
  const splitSession = useRpc(splitSessionRpc);
  const muteSession = useRpc(muteSessionRpc);

  const [includeSummary, setIncludeSummary] = useState(settings.includeSummaryByDefault);
  const [archiveSource, setArchiveSource] = useState(settings.archiveSourceByDefault);

  const composer = client.composers({ agentId })[0];
  const draftText = (composer?.prompt ?? "").trim();

  const { data: health } = useQuery({
    queryKey: ["session-fresh-health", agentId],
    queryFn: () => fetchHealth({ agentId }),
    refetchInterval: 30_000,
  });

  const splitMutation = useMutation({
    mutationFn: () =>
      splitSession({
        sourceAgentId: agentId,
        draftPrompt: draftText,
        includeSummary,
        archiveSource,
      }),
    onSuccess: (res) => {
      if (draftText && composer) {
        composer.setPrompt("");
      }
      toast.show(`已开新会话：${res.title}`, { variant: "success" });
      close();
      void focusCreatedAgent(client, res.newAgentId);
    },
    onError: (err) => {
      toast.error(`开新会话失败：${err instanceof Error ? err.message : String(err)}`);
    },
  });

  const muteMutation = useMutation({
    mutationFn: () => muteSession({ agentId, muted: true }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["session-fresh-health", agentId] });
      toast.show("已静默当前会话提醒", { variant: "info" });
      close();
    },
  });

  const statusColor =
    health?.status === "stale"
      ? colors.statusDanger
      : health?.status === "heavy"
        ? colors.statusWarning
        : colors.accent;

  const styles = useMemo(
    () => ({
      root: {
        padding: layout.compact ? 12 : 16,
        backgroundColor: colors.surface0,
        gap: 10,
        minWidth: layout.compact ? 260 : 320,
      },
      header: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      title: {
        color: colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
        flexShrink: 1,
      },
      metaBox: {
        padding: 10,
        borderRadius: 8,
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        gap: 4,
      },
      metaText: {
        color: colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 17,
      },
      draftBox: {
        padding: 8,
        borderRadius: 6,
        backgroundColor: colors.surface1,
        borderLeftWidth: 2,
        borderLeftColor: colors.accent,
      },
      optionRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        paddingVertical: 4,
      },
      optionLabel: {
        color: colors.foreground,
        fontSize: 13,
      },
      chip: {
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 12,
        borderWidth: 1,
      },
      primaryBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        paddingVertical: 10,
        paddingHorizontal: 14,
        borderRadius: 8,
        backgroundColor: colors.accent,
      },
      primaryBtnText: {
        color: colors.accentForeground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      secondaryBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
      },
      secondaryBtnText: {
        color: colors.foregroundMuted,
        fontSize: 12,
      },
    }),
    [colors, layout.compact],
  );

  const primaryLabel = splitMutation.isPending
    ? "正在创建新会话..."
    : draftText
      ? "新会话发送当前草稿"
      : includeSummary
        ? "带结论开新会话"
        : "开空白新会话";

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <Icon
          name={health?.status === "stale" ? "AlertTriangle" : "Sparkles"}
          size={16}
          color={statusColor}
        />
        <Text style={styles.title}>Session Fresh · 建议开新会话</Text>
      </View>

      <View style={styles.metaBox}>
        <Text style={styles.metaText}>
          {`当前上下文：${formatTokensK(health?.contextTokens ?? 0)} · 已空闲：${Math.floor(health?.idleMinutes ?? 0)} 分钟`}
        </Text>
        {health?.reason ? <Text style={styles.metaText}>{health.reason}</Text> : null}
      </View>

      {draftText ? (
        <View style={styles.draftBox}>
          <Text style={styles.metaText} numberOfLines={3}>
            {`将转出的草稿：${draftText}`}
          </Text>
        </View>
      ) : null}

      <Pressable
        accessibilityRole="switch"
        accessibilityState={{ checked: includeSummary }}
        style={styles.optionRow}
        onPress={() => setIncludeSummary((v) => !v)}
      >
        <Text style={styles.optionLabel}>附带上一轮精简结论</Text>
        <View
          style={[
            styles.chip,
            {
              backgroundColor: includeSummary ? colors.accent : colors.surface1,
              borderColor: includeSummary ? colors.accent : colors.border,
            },
          ]}
        >
          <Text
            style={{
              color: includeSummary ? colors.accentForeground : colors.foregroundMuted,
              fontSize: 11,
              fontWeight: "600",
            }}
          >
            {includeSummary ? "开启" : "关闭"}
          </Text>
        </View>
      </Pressable>

      <Pressable
        accessibilityRole="switch"
        accessibilityState={{ checked: archiveSource }}
        style={styles.optionRow}
        onPress={() => setArchiveSource((v) => !v)}
      >
        <Text style={styles.optionLabel}>新开后归档当前会话</Text>
        <View
          style={[
            styles.chip,
            {
              backgroundColor: archiveSource ? colors.accent : colors.surface1,
              borderColor: archiveSource ? colors.accent : colors.border,
            },
          ]}
        >
          <Text
            style={{
              color: archiveSource ? colors.accentForeground : colors.foregroundMuted,
              fontSize: 11,
              fontWeight: "600",
            }}
          >
            {archiveSource ? "开启" : "关闭"}
          </Text>
        </View>
      </Pressable>

      <Pressable
        accessibilityRole="button"
        disabled={splitMutation.isPending}
        style={[styles.primaryBtn, splitMutation.isPending ? { opacity: 0.6 } : null]}
        onPress={() => splitMutation.mutate()}
      >
        <Icon name="MessageSquarePlus" size={14} color={colors.accentForeground} />
        <Text style={styles.primaryBtnText}>{primaryLabel}</Text>
      </Pressable>

      <Pressable
        accessibilityRole="button"
        disabled={muteMutation.isPending}
        style={styles.secondaryBtn}
        onPress={() => muteMutation.mutate()}
      >
        <Icon name="BellOff" size={13} color={colors.foregroundMuted} />
        <Text style={styles.secondaryBtnText}>本会话不再提醒</Text>
      </Pressable>
    </View>
  );
}

/** 为所有活跃顶层主会话挂载输入框上方胶囊，按需在达到水位或缓存过期时显现。 */
export function registerFreshPills(client: PluginClientContext): () => Promise<void> {
  let disposed = false;
  const pills = new Map<string, { workspaceId: string; handle: PluginButtonRegistration }>();

  const remove = (id: string) => {
    const entry = pills.get(id);
    if (!entry) return;
    entry.handle.remove();
    pills.delete(id);
  };

  const upsert = (agent: PaseoAgent) => {
    if (disposed) return;
    const workspaceId = agent.workspaceId;
    if (
      !workspaceId ||
      agent.status === "closed" ||
      agent.archivedAt ||
      !isEligibleMainSession(agent)
    ) {
      remove(agent.id);
      return;
    }
    if (pills.get(agent.id)?.workspaceId === workspaceId) return;
    remove(agent.id);

    let handle: PluginButtonRegistration;

    function FreshPillIcon(iconProps: PluginButtonIconProps) {
      const fetchHealth = useRpc(getSessionHealthRpc);
      const { data } = useQuery({
        queryKey: ["session-fresh-health", agent.id],
        queryFn: () => fetchHealth({ agentId: agent.id }),
        refetchInterval: 30_000,
      });

      useEffect(() => {
        if (!data || !data.isMainSession || data.muted || data.status === "ok") {
          handle.update({ visible: false });
          return;
        }
        handle.update({
          visible: true,
          label: formatPillLabel(data.contextTokens, data.status, data.estimatedRecalcUsd),
          title: data.reason || "Session Fresh · 建议开新会话",
        });
      }, [data]);

      const iconColor =
        data?.status === "stale"
          ? iconProps.theme.colors.statusDanger
          : data?.status === "heavy"
            ? iconProps.theme.colors.statusWarning
            : iconProps.color;

      return (
        <Icon
          name={data?.status === "stale" ? "AlertTriangle" : "Sparkles"}
          size={iconProps.size}
          color={iconColor}
        />
      );
    }

    handle = client.addComposerPill({
      id: `session-fresh-pill-${agent.id}`,
      workspaceId,
      agentId: agent.id,
      button: {
        title: "Session Fresh · 建议开新会话",
        icon: FreshPillIcon,
        label: "可新开",
        visible: false,
        behavior: {
          kind: "popover",
          Content: function Popover(popoverProps: PluginButtonContentProps) {
            return <FreshPopoverContent {...popoverProps} client={client} agentId={agent.id} />;
          },
        },
      },
    });
    pills.set(agent.id, { workspaceId, handle });
  };

  let subscriptionRelease: (() => Promise<void>) | null = null;
  void (async () => {
    try {
      const page = await client.paseo.agents.list({
        subscribe: {},
        filter: {},
        page: { limit: 200 },
      });
      if (disposed) {
        await page.subscription?.release();
        return;
      }
      for (const entry of page.entries) {
        upsert(entry.agent);
      }
      if (page.subscription) {
        const sub = page.subscription;
        const unsubscribe = sub.subscribe({
          snapshot(snap) {
            if (disposed) return;
            const liveIds = new Set(snap.entries.map((entry) => entry.agent.id));
            for (const id of [...pills.keys()]) {
              if (!liveIds.has(id)) remove(id);
            }
            for (const entry of snap.entries) {
              upsert(entry.agent);
            }
          },
          update(msg) {
            if (disposed || !msg || typeof msg !== "object") return;
            const typed = msg as { type?: unknown; payload?: unknown };
            if (typed.type !== "agent_update" || !typed.payload || typeof typed.payload !== "object") {
              return;
            }
            const payload = typed.payload as
              | { kind: "upsert"; agent: PaseoAgent }
              | { kind: "remove"; agentId: string };
            if (payload.kind === "upsert") {
              upsert(payload.agent);
            } else if (payload.kind === "remove") {
              remove(payload.agentId);
            }
          },
        });
        subscriptionRelease = async () => {
          unsubscribe();
          await sub.release();
        };
      }
    } catch (error) {
      console.error("[session-fresh] subscribe agents failed:", error);
    }
  })();

  return async () => {
    disposed = true;
    for (const id of [...pills.keys()]) remove(id);
    if (subscriptionRelease) {
      await subscriptionRelease().catch(() => undefined);
    }
  };
}
