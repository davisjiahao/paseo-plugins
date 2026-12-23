import { useCallback, useRef, type ComponentType } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginHostNavigationActions, PluginHostProps, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import * as pluginUi from "@getpaseo/plugin/client/ui";
import { useToast } from "@getpaseo/plugin/client/ui";
import { listMultiRepoWorkspacesRpc, retryPlanningSessionRpc } from "../../shared/rpc";
import type { MultiRepoMeta } from "../../shared/schema";
import { MULTI_REPO_WORKSPACES_QUERY_KEY } from "../changes/diff-model";
import {
  isFailedPlanningWithoutAgent,
  resolvePlanningStatusPill,
  runRetryPlanningSession,
  sanitizePlanningError,
} from "./ai-workspace-model";

export interface PlanningComposerPillItemProps extends PluginHostProps {
  readonly workspaceId: string;
  readonly agentId: string;
  readonly openPopover?: (
    Content: ComponentType<PluginHostProps & { readonly workspaceId?: string; readonly agentId?: string; readonly close?: () => void }>,
  ) => void;
  readonly openScreen?: (input: PluginOpenScreenInput) => void;
  readonly navigation?: PluginHostNavigationActions;
}

interface ComposerPillRuntimeProps {
  readonly icon: string;
  readonly label?: string;
  readonly title?: string;
  readonly disabled?: boolean;
  readonly onPress?: () => void;
}

const RuntimeComposerPill: ComponentType<ComposerPillRuntimeProps> | null =
  typeof (pluginUi as { ComposerPill?: unknown }).ComposerPill === "function"
    ? (pluginUi as unknown as { ComposerPill: ComponentType<ComposerPillRuntimeProps> }).ComposerPill
    : null;

function usePillMultiRepoMeta(workspaceId: string): MultiRepoMeta | null {
  const listMultiRepo = useRpc(listMultiRepoWorkspacesRpc);
  const query = useQuery({
    queryKey: [...MULTI_REPO_WORKSPACES_QUERY_KEY, "chat-bar", workspaceId],
    enabled: Boolean(workspaceId),
    staleTime: 10_000,
    queryFn: async () =>
      (await listMultiRepo({ workspaceIds: [workspaceId] })).workspaces.find(
        (item) => item.workspaceId === workspaceId,
      )?.meta ?? null,
  });
  return query.data ?? null;
}

/** 轻量 Composer 状态兜底胶囊（挂载于 `addComposerPillItem`，不在顶部开独立全屏）。 */
export function PlanningComposerStatusPill({
  workspaceId,
  agentId,
  host,
  theme,
  openPopover,
  navigation,
}: PlanningComposerPillItemProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const retryPlanningSession = useRpc(retryPlanningSessionRpc);
  const retryingRef = useRef(false);
  const meta = usePillMultiRepoMeta(workspaceId);
  const pill = resolvePlanningStatusPill(meta);

  const handlePress = useCallback(() => {
    if (!pill) return;
    const planAgentId = meta?.planningSession?.agentId?.trim() ?? "";
    const canRetry = isFailedPlanningWithoutAgent(meta);
    const canFocusPlan = Boolean(planAgentId && planAgentId !== agentId && navigation?.openAgent);

    const triggerRetry = () => {
      void runRetryPlanningSession({
        workspaceId,
        retryRpc: retryPlanningSession,
        inFlightRef: retryingRef,
        onInvalidate: () => {
          void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
        },
        onSuccess: (nextAgentId) => {
          toast.show("已重新启动规划会话", { variant: "success" });
          navigation?.openAgent?.({ agentId: nextAgentId, serverId: host?.id });
        },
        onError: (errText) => {
          toast.error(errText);
        },
      });
    };

    if (typeof openPopover === "function") {
      const hintText =
        pill.phase === "failed"
          ? sanitizePlanningError(
              meta?.batchProgress?.error || meta?.planningSession?.error,
              "规划或拉仓失败，请重试启动规划会话。",
            )
          : pill.phase === "proposal_ready"
            ? "请在对话内确认仓库方案并开工。"
            : pill.phase === "provisioning"
              ? "后台正在准备仓库，进度见对话内状态条。"
              : "当前处于只读需求规划阶段。";
      const actionLabel = canRetry
        ? "重试启动规划会话"
        : canFocusPlan
          ? "回到规划会话"
          : "知道了";

      const PlanningPillPopover = ({ close }: { readonly close?: () => void }) => (
        <View
          testID="planning-status-pill-popover"
          style={[
            styles.popover,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
          ]}
        >
          <Text style={[styles.title, { color: theme.colors.foreground }]}>{pill.label}</Text>
          <Text style={[styles.hint, { color: theme.colors.foregroundMuted }]}>{hintText}</Text>
          <Pressable
            testID="planning-status-pill-action-btn"
            accessibilityRole="button"
            accessibilityLabel={actionLabel}
            onPress={() => {
              close?.();
              if (canRetry) {
                triggerRetry();
                return;
              }
              if (canFocusPlan) {
                navigation?.openAgent?.({ agentId: planAgentId, serverId: host?.id });
              }
            }}
            style={[
              styles.actionBtn,
              {
                borderColor: canRetry ? theme.colors.statusDanger : theme.colors.border,
                backgroundColor: canRetry ? theme.colors.statusDanger : theme.colors.surface1,
              },
            ]}
          >
            <Text
              style={[
                styles.actionText,
                { color: canRetry ? theme.colors.accentForeground : theme.colors.foreground },
              ]}
            >
              {actionLabel}
            </Text>
          </Pressable>
        </View>
      );

      openPopover(PlanningPillPopover);
      return;
    }

    if (canRetry) {
      triggerRetry();
      return;
    }
    if (canFocusPlan) {
      navigation?.openAgent?.({ agentId: planAgentId, serverId: host?.id });
      return;
    }
    toast.show(pill.label, { variant: pill.phase === "failed" ? "error" : "info" });
  }, [
    agentId,
    host?.id,
    meta,
    navigation,
    openPopover,
    pill,
    queryClient,
    retryPlanningSession,
    theme.colors.accentForeground,
    theme.colors.border,
    theme.colors.foreground,
    theme.colors.foregroundMuted,
    theme.colors.statusDanger,
    theme.colors.surface0,
    theme.colors.surface1,
    toast,
    workspaceId,
  ]);

  if (!pill || !RuntimeComposerPill) return null;
  const Pill = RuntimeComposerPill;
  return <Pill icon={pill.icon} label={pill.label} title={pill.label} onPress={handlePress} />;
}

const styles = StyleSheet.create({
  popover: { padding: 12, borderWidth: 1, borderRadius: 10, gap: 8, minWidth: 220, maxWidth: 300 },
  title: { fontSize: 13, fontWeight: "600" },
  hint: { fontSize: 12, lineHeight: 17 },
  actionBtn: {
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 10,
    paddingVertical: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  actionText: { fontSize: 12, fontWeight: "600" },
});
