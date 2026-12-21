import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo, useRpc, type WorkspaceRef } from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { preArchiveCheckRpc } from "../../shared/rpc";
import {
  canConfirmArchive,
  evaluateArchiveConfirmGuard,
  sortArchiveCheckRepos,
} from "./archive-model";

export { canConfirmArchive };

export interface ArchiveConfirmModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly workspaceId: string;
  /** S3-cli: 优先传入 Host 绑定的 WorkspaceRef，避免裸 ID 跨 Host 误归档。 */
  readonly workspaceRef?: WorkspaceRef;
  readonly workspaceTitle: string;
  readonly theme: PluginTheme;
  readonly onArchived?: () => void;
}

/**
 * 归档多仓工作区确认弹窗：
 * 打开即调用 `preArchiveCheckRpc` 扫描所有子仓 dirty/untracked/unpushed 与 S3 诊断状态，确认后再调用 `workspace.archive()`。
 */
export function ArchiveConfirmModal({
  open,
  onOpenChange,
  workspaceId,
  workspaceRef,
  workspaceTitle,
  theme,
  onArchived,
}: ArchiveConfirmModalProps) {
  const paseo = usePaseo();
  const toast = useToast();
  const preArchiveCheck = useRpc(preArchiveCheckRpc);

  const [archiving, setArchiving] = useState(false);
  const [archiveError, setArchiveError] = useState(null as string | null);
  const cancelBtnRef = useRef<View>(null);

  useEffect(() => {
    if (!open) {
      setArchiving(false);
      setArchiveError(null);
    }
  }, [open]);

  const checkQuery = useQuery({
    queryKey: ["multi-repo", "preArchiveCheck", workspaceRef?.hostId ?? "current", workspaceId],
    queryFn: () => preArchiveCheck({ workspaceId }),
    enabled: open && Boolean(workspaceId),
    staleTime: 0,
  });

  const checkData = checkQuery.data;
  const isChecking = checkQuery.isLoading || checkQuery.isFetching;
  // S3-cli fail-closed + Phase 1 防误触：计算确认门禁、风险标记与焦点策略
  const guard = evaluateArchiveConfirmGuard({
    isLoading: isChecking,
    isError: checkQuery.isError,
    checkData,
    isArchiving: archiving,
  });
  const confirmEnabled = guard.canConfirm;
  const sortedRepos = checkData ? sortArchiveCheckRepos(checkData.repos) : [];

  useEffect(() => {
    if (!open || !guard.preferCancelFocus || Platform.OS !== "web") return;
    const focusable = cancelBtnRef.current as unknown as { focus?: () => void } | null;
    focusable?.focus?.();
  }, [guard.preferCancelFocus, open]);

  useEffect(() => {
    if (!open || guard.allowEnterConfirm || Platform.OS !== "web") return;
    const win = (globalThis as {
      window?: {
        addEventListener?: (type: string, listener: (event: { key?: string; preventDefault?: () => void; stopPropagation?: () => void }) => void, capture?: boolean) => void;
        removeEventListener?: (type: string, listener: (event: { key?: string; preventDefault?: () => void; stopPropagation?: () => void }) => void, capture?: boolean) => void;
      };
    }).window;
    if (!win?.addEventListener || !win?.removeEventListener) return;
    const onKeyDown = (event: { key?: string; preventDefault?: () => void; stopPropagation?: () => void }) => {
      if (event.key === "Enter") {
        event.preventDefault?.();
        event.stopPropagation?.();
      }
    };
    win.addEventListener("keydown", onKeyDown, true);
    return () => {
      win.removeEventListener?.("keydown", onKeyDown, true);
    };
  }, [guard.allowEnterConfirm, open]);

  const handleConfirmArchive = useCallback(async () => {
    // 二次守卫：即使通过异常交互绕过按钮 disabled，也拒绝在未就绪状态下归档
    if (!workspaceId || !confirmEnabled) return;
    setArchiving(true);
    setArchiveError(null);
    try {
      const result = await paseo.workspaces.ref(workspaceRef ?? workspaceId).archive();
      if (result.error) {
        setArchiveError(result.error);
        toast.error(`归档失败：${result.error}`);
        return;
      }
      toast.show(`已归档工作区「${workspaceTitle}」`, { variant: "success" });
      onArchived?.();
      onOpenChange(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setArchiveError(msg);
      toast.error(`归档失败：${msg}`);
    } finally {
      setArchiving(false);
    }
  }, [
    confirmEnabled,
    onArchived,
    onOpenChange,
    paseo.workspaces,
    toast,
    workspaceId,
    workspaceRef,
    workspaceTitle,
  ]);

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={`归档确认：${workspaceTitle}`}
      // Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；修复归档确认弹窗标题图标不显示（影响 ArchiveConfirmModal）
      icon={<Icon name="Archive" size={16} color={theme.colors.foreground} />}
    >
      <Modal.Content>
        <View style={styles.stack}>
          {isChecking ? (
            <View style={styles.loadingRow}>
              <Loading />
              <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                正在检查各子仓未提交与未推送状态...
              </Text>
            </View>
          ) : null}

          {checkQuery.isError ? (
            <View
              style={[
                styles.banner,
                { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
              ]}
            >
              {/* Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；修复归档检查报错横幅告警图标不显示（影响 ArchiveConfirmModal） */}
              <Icon name="AlertTriangle" size={15} color={theme.colors.statusDanger} />
              <View style={styles.errorBannerBody}>
                <Text style={[styles.bannerText, { color: theme.colors.statusDanger }]}>
                  归档前状态检查失败：
                  {checkQuery.error instanceof Error
                    ? checkQuery.error.message
                    : String(checkQuery.error)}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="重试检查"
                  disabled={isChecking}
                  onPress={() => {
                    void checkQuery.refetch();
                  }}
                  style={[
                    styles.retryBtn,
                    {
                      borderColor: theme.colors.statusDanger,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                >
                  <Text style={[styles.retryBtnText, { color: theme.colors.statusDanger }]}>
                    {isChecking ? "重试中..." : "重试检查"}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}

          {!isChecking && !checkQuery.isError && !checkData ? (
            <View
              style={[
                styles.banner,
                { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface1 },
              ]}
            >
              {/* Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；修复未获取检查结果警告横幅图标不显示（影响 ArchiveConfirmModal） */}
              <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
              <Text style={[styles.bannerText, { color: theme.colors.statusWarning }]}>
                尚未获取到归档前安全检查结果，请点击重试后再确认归档。
              </Text>
            </View>
          ) : null}

          {checkData ? (
            <>
              <View
                style={[
                  styles.banner,
                  {
                    borderColor: checkData.allSafe
                      ? theme.colors.statusSuccess
                      : theme.colors.statusWarning,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <Icon
                  // Paseo 0.18.1 仅支持 PascalCase Lucide 图标名；对齐 DiffViewer 使用 CheckCircle2/AlertTriangle（影响 ArchiveConfirmModal 状态汇总）
                  name={checkData.allSafe ? "CheckCircle2" : "AlertTriangle"}
                  size={16}
                  color={
                    checkData.allSafe ? theme.colors.statusSuccess : theme.colors.statusWarning
                  }
                />
                <Text
                  style={[
                    styles.bannerText,
                    {
                      color: checkData.allSafe
                        ? theme.colors.foreground
                        : theme.colors.statusWarning,
                    },
                  ]}
                >
                  {checkData.allSafe
                    ? "所有子仓均干净且无未推送提交，归档后将自动移除全部 worktree 与聚合目录。"
                    : "存在未提交、未推送或高风险状态：归档后干净子仓会被自动清理，存在风险的子仓 worktree 现场将被安全保留。"}
                </Text>
              </View>

              <View style={styles.tableCard}>
                {sortedRepos.map((repo) => {
                  // S3-cli: 汇总 Batch A 全部新增安全诊断告警标签，明确告知保留原因
                  const diagnosticNotes: string[] = [];
                  if (repo.unpushedUnknown) {
                    diagnosticNotes.push("未推送状态未知 (unpushedUnknown)");
                  }
                  if (repo.detachedHead) {
                    diagnosticNotes.push("游离 HEAD (detachedHead)");
                  }
                  if (repo.unreachableCommit) {
                    diagnosticNotes.push("存在不可达孤立提交 (unreachableCommit)");
                  }
                  if (repo.submoduleInitialized) {
                    diagnosticNotes.push("含已初始化 Submodule (submoduleInitialized)");
                  }
                  if ((repo.sensitiveIgnoredCount ?? 0) > 0) {
                    diagnosticNotes.push(
                      `含 ${repo.sensitiveIgnoredCount} 个敏感忽略文件 (.env/.key/.pem 等)`,
                    );
                  }
                  if (repo.ownershipValid === false) {
                    diagnosticNotes.push("worktree 路径所有权校验未通过");
                  }

                  return (
                    <View
                      key={repo.repoId}
                      style={[
                        styles.repoRow,
                        {
                          borderColor: repo.safeToRemove
                            ? theme.colors.border
                            : theme.colors.statusWarning,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <View style={styles.repoRowTop}>
                        <Text style={[styles.repoAlias, { color: theme.colors.foreground }]}>
                          {repo.alias}
                        </Text>
                        <Text style={[styles.repoBranch, { color: theme.colors.foregroundMuted }]}>
                          {repo.branch}
                        </Text>
                        <Text
                          style={[
                            styles.statusTag,
                            {
                              color: repo.safeToRemove
                                ? theme.colors.statusSuccess
                                : theme.colors.statusWarning,
                            },
                          ]}
                        >
                          {repo.safeToRemove ? "安全" : "保留现场"}
                        </Text>
                      </View>
                      <View style={styles.metricsRow}>
                        <Text style={[styles.metricText, { color: theme.colors.foregroundMuted }]}>
                          未提交 dirty: {repo.dirtyCount}
                        </Text>
                        <Text style={[styles.metricText, { color: theme.colors.foregroundMuted }]}>
                          未跟踪 untracked: {repo.untrackedCount}
                        </Text>
                        <Text style={[styles.metricText, { color: theme.colors.foregroundMuted }]}>
                          未推送 unpushed: {repo.unpushedUnknown ? "未知" : repo.unpushedCount}
                        </Text>
                        {(repo.sensitiveIgnoredCount ?? 0) > 0 ? (
                          <Text style={[styles.metricText, { color: theme.colors.statusWarning }]}>
                            敏感忽略 sensitiveIgnored: {repo.sensitiveIgnoredCount}
                          </Text>
                        ) : null}
                      </View>
                      {diagnosticNotes.length > 0 ? (
                        <View style={styles.diagList}>
                          {diagnosticNotes.map((note) => (
                            <Text
                              key={note}
                              style={[styles.diagTag, { color: theme.colors.statusWarning }]}
                            >
                              • {note}
                            </Text>
                          ))}
                        </View>
                      ) : null}
                      {repo.warning ? (
                        <Text style={[styles.warningText, { color: theme.colors.statusWarning }]}>
                          {repo.warning}
                        </Text>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            </>
          ) : null}

          {archiveError ? (
            <Text style={[styles.warningText, { color: theme.colors.statusDanger }]}>
              {archiveError}
            </Text>
          ) : null}

          <View style={styles.footer}>
            <Pressable
              ref={cancelBtnRef}
              accessibilityRole="button"
              accessibilityLabel="取消归档"
              onPress={() => onOpenChange(false)}
              disabled={archiving}
              style={[
                styles.footerBtn,
                {
                  borderColor: guard.preferCancelFocus ? theme.colors.accent : theme.colors.border,
                  backgroundColor: guard.preferCancelFocus
                    ? `${theme.colors.accent}18`
                    : theme.colors.surface1,
                },
              ]}
            >
              <Text
                style={[
                  styles.footerBtnText,
                  {
                    color: guard.preferCancelFocus ? theme.colors.accent : theme.colors.foreground,
                  },
                ]}
              >
                取消
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="确认归档"
              onPress={() => {
                void handleConfirmArchive();
              }}
              disabled={!confirmEnabled}
              style={[
                styles.footerBtn,
                {
                  borderColor: confirmEnabled ? theme.colors.statusDanger : theme.colors.border,
                  backgroundColor: confirmEnabled
                    ? theme.colors.statusDanger
                    : theme.colors.surface2,
                },
              ]}
            >
              <Text
                style={[
                  styles.footerBtnText,
                  {
                    color: confirmEnabled
                      ? theme.colors.accentForeground
                      : theme.colors.foregroundMuted,
                  },
                ]}
              >
                {archiving ? "归档中..." : "确认归档"}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  stack: {
    gap: 12,
  },
  loadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 12,
  },
  hintText: {
    fontSize: 13,
  },
  banner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
  },
  bannerText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  errorBannerBody: {
    flex: 1,
    gap: 8,
  },
  retryBtn: {
    alignSelf: "flex-start",
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  retryBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  diagList: {
    gap: 2,
  },
  diagTag: {
    fontSize: 11,
    lineHeight: 16,
  },
  tableCard: {
    gap: 8,
  },
  repoRow: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 6,
  },
  repoRowTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  repoAlias: {
    fontSize: 13,
    fontWeight: "600",
  },
  repoBranch: {
    flex: 1,
    fontSize: 12,
  },
  statusTag: {
    fontSize: 12,
    fontWeight: "600",
  },
  metricsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 12,
  },
  metricText: {
    fontSize: 12,
  },
  warningText: {
    fontSize: 12,
  },
  footer: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    paddingTop: 4,
  },
  footerBtn: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  footerBtnText: {
    fontSize: 13,
    fontWeight: "600",
  },
});
