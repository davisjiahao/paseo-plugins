import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import {
  attachRepoRpc,
  dropPendingMemberRpc,
  retryPendingMemberRpc,
} from "../../shared/rpc";
import type {
  DetachedRepoRecord,
  PendingRepoMember,
  RepoBinding,
} from "../../shared/schema";
import {
  MULTI_REPO_WORKSPACES_QUERY_KEY,
  resolvePendingMemberDisplayState,
} from "../changes/diff-model";
import { withHexAlpha, type AtriumPalette } from "./atrium-primitives";

/**
 * Phase 2：在侧栏多仓子仓列表尾部渲染局部容错失败/中断成员（pendingMembers）与可重新挂回的已移除服务（detachedMembers）。
 */
export function PendingAndDetachedMembersSection({
  workspaceId,
  pendingMembers,
  detachedMembers,
  activeRepos,
  isCurrentHost,
  palette,
}: {
  readonly workspaceId: string;
  readonly pendingMembers: readonly PendingRepoMember[];
  readonly detachedMembers: readonly DetachedRepoRecord[];
  readonly activeRepos: readonly RepoBinding[];
  readonly isCurrentHost: boolean;
  readonly palette: AtriumPalette;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const retryPendingMember = useRpc(retryPendingMemberRpc);
  const dropPendingMember = useRpc(dropPendingMemberRpc);
  const attachRepo = useRpc(attachRepoRpc);
  const [busyKeys, setBusyKeys] = useState<Record<string, true>>({});
  const [detachedExpanded, setDetachedExpanded] = useState(false);

  const visibleDetached = useMemo(() => {
    const activeRoots = new Set(activeRepos.map((r) => r.repoRoot));
    return detachedMembers.filter((d) => !activeRoots.has(d.repoRoot));
  }, [activeRepos, detachedMembers]);

  if (pendingMembers.length === 0 && visibleDetached.length === 0) {
    return null;
  }

  const runAction = async (busyKey: string, task: () => Promise<void>) => {
    if (busyKeys[busyKey]) return;
    setBusyKeys((prev) => ({ ...prev, [busyKey]: true }));
    try {
      await task();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: ["multiRepo", "summary"] });
      setBusyKeys((prev) => {
        const next = { ...prev };
        delete next[busyKey];
        return next;
      });
    }
  };

  return (
    <View style={{ paddingLeft: 18, paddingRight: 8, paddingTop: 4, gap: 4 }}>
      {pendingMembers.map((member) => {
        const display = resolvePendingMemberDisplayState(member);
        const canRetry = display.canRetryOrDrop;
        const busy = Boolean(busyKeys[`pending:${member.memberId}`]);
        const stateText = display.stateText;
        const stateColor = display.isDangerTone ? palette.danger : palette.warning;
        return (
          <View
            key={member.memberId}
            accessibilityLabel={`待处理子仓 ${member.alias}（${stateText}）`}
            style={{
              borderRadius: 6,
              borderWidth: 1,
              borderColor: withHexAlpha(stateColor, 0.35),
              backgroundColor: withHexAlpha(stateColor, palette.dark ? 0.1 : 0.06),
              paddingHorizontal: 8,
              paddingVertical: 6,
              gap: 4,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon name="AlertTriangle" size={12} color={stateColor} />
              <Text
                numberOfLines={1}
                style={{ flex: 1, fontSize: 12, fontWeight: "600", color: palette.foreground }}
              >
                {member.alias}
              </Text>
              <Text style={{ fontSize: 11, fontWeight: "600", color: stateColor }}>
                {stateText}
              </Text>
            </View>
            {member.failure?.message ? (
              <Text numberOfLines={2} style={{ fontSize: 11, color: palette.muted, lineHeight: 15 }}>
                {member.failure.message}
              </Text>
            ) : null}
            {canRetry && isCurrentHost ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Retry ${member.alias}`}
                  disabled={busy}
                  onPress={() =>
                    void runAction(`pending:${member.memberId}`, async () => {
                      const res = await retryPendingMember({
                        workspaceId,
                        memberId: member.memberId,
                      });
                      toast.show(`已重新挂回子仓 ${res.added.alias}`, { variant: "success" });
                    })
                  }
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 5,
                    borderWidth: 1,
                    borderColor: palette.accent,
                    backgroundColor: pressed ? palette.pressed : withHexAlpha(palette.accent, 0.12),
                    opacity: busy ? 0.5 : 1,
                  })}
                >
                  <Icon name="RefreshCw" size={11} color={palette.accent} />
                  <Text style={{ fontSize: 11, fontWeight: "600", color: palette.accent }}>
                    Retry
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`移除占位 ${member.alias}`}
                  disabled={busy}
                  onPress={() =>
                    void runAction(`pending:${member.memberId}`, async () => {
                      await dropPendingMember({
                        workspaceId,
                        memberId: member.memberId,
                      });
                      toast.show(`已移除占位 ${member.alias}`, { variant: "success" });
                    })
                  }
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 5,
                    borderWidth: 1,
                    borderColor: palette.guide,
                    backgroundColor: pressed ? palette.pressed : "transparent",
                    opacity: busy ? 0.5 : 1,
                  })}
                >
                  <Icon name="Trash2" size={11} color={palette.muted} />
                  <Text style={{ fontSize: 11, fontWeight: "500", color: palette.muted }}>
                    移除占位
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        );
      })}

      {visibleDetached.length > 0 ? (
        <View style={{ marginTop: 2, gap: 4 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`已移除服务 (${visibleDetached.length})`}
            accessibilityState={{ expanded: detachedExpanded }}
            onPress={() => setDetachedExpanded((prev) => !prev)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingVertical: 4,
              paddingHorizontal: 4,
              borderRadius: 5,
              backgroundColor: pressed ? palette.pressed : "transparent",
            })}
          >
            <Icon name="FolderGit2" size={12} color={palette.muted} />
            <Icon
              name={detachedExpanded ? "ChevronDown" : "ChevronRight"}
              size={12}
              color={palette.muted}
            />
            <Text style={{ fontSize: 11, fontWeight: "500", color: palette.muted }}>
              已移除服务 ({visibleDetached.length})
            </Text>
          </Pressable>
          {detachedExpanded
            ? visibleDetached.map((detached) => {
                const busyKey = `detached:${detached.repoRoot}`;
                const busy = Boolean(busyKeys[busyKey]);
                return (
                  <View
                    key={detached.repoRoot}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingLeft: 16,
                      paddingRight: 4,
                      paddingVertical: 3,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{ flex: 1, fontSize: 12, color: palette.muted }}
                    >
                      {detached.alias} · {detached.branch}
                    </Text>
                    {isCurrentHost ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`重新挂回 ${detached.alias}`}
                        disabled={busy}
                        onPress={() =>
                          void runAction(busyKey, async () => {
                            const res = await attachRepo({
                              workspaceId,
                              repo: {
                                projectId: detached.projectId,
                                repoRoot: detached.repoRoot,
                                alias: detached.alias,
                                baseBranch: detached.baseBranch,
                                branch: detached.branch,
                              },
                            });
                            toast.show(`已重新挂回服务 ${res.added.alias}`, { variant: "success" });
                          })
                        }
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 3,
                          paddingHorizontal: 7,
                          paddingVertical: 2,
                          borderRadius: 5,
                          borderWidth: 1,
                          borderColor: palette.accent,
                          backgroundColor: pressed
                            ? palette.pressed
                            : withHexAlpha(palette.accent, 0.1),
                          opacity: busy ? 0.5 : 1,
                        })}
                      >
                        <Icon name="Plus" size={11} color={palette.accent} />
                        <Text style={{ fontSize: 11, fontWeight: "600", color: palette.accent }}>
                          重新挂回
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                );
              })
            : null}
        </View>
      ) : null}
    </View>
  );
}
