import { useCallback, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading } from "@getpaseo/plugin/client/ui";
import { getRepoPrFeedbackRpc } from "../../shared/rpc";
import type { PrCheckItem, PrFeedbackResult, PrReviewComment, RepoBinding } from "../../shared/schema";
import { type PrFeedbackDisplayState, resolvePrFeedbackDisplayState } from "./diff-model";
import type { DiffReviewComment } from "../store/ui-store";

export { resolvePrFeedbackDisplayState, type PrFeedbackDisplayState };

export interface PrFeedbackSectionProps {
  readonly workspaceId: string;
  readonly workspaceKey: string;
  readonly repo: RepoBinding;
  readonly narrow: boolean;
  readonly theme: PluginTheme;
  /** 将勾选的失败 Check 与 Review 评论转为 FixCommentsModal 可直接派单的条目列表。 */
  readonly onDispatchToFixModal: (items: readonly DiffReviewComment[]) => void;
}

/** 判定 Check 是否属于红灯/失败或进行中待关注项。 */
export function isCheckActionable(check: PrCheckItem): boolean {
  const status = check.status.toLowerCase();
  const conclusion = (check.conclusion ?? "").toLowerCase();
  if (
    conclusion === "failure" ||
    conclusion === "timed_out" ||
    conclusion === "action_required" ||
    conclusion === "cancelled" ||
    conclusion === "startup_failure"
  ) {
    return true;
  }
  return status === "in_progress" || status === "queued" || status === "pending" || status === "waiting";
}

function isCheckFailed(check: PrCheckItem): boolean {
  const c = (check.conclusion ?? "").toLowerCase();
  return c === "failure" || c === "timed_out" || c === "action_required" || c === "startup_failure";
}

/**
 * 将选中的 PR Checks 与 Review 评论转为 FixCommentsModal 同构批注条目（纯函数，便于单测）。
 */
export function convertPrFeedbackToDraftComments(params: {
  readonly workspaceKey: string;
  readonly repo: RepoBinding;
  readonly feedback: PrFeedbackResult;
  readonly selectedCheckIds: ReadonlySet<string>;
  readonly selectedCommentIds: ReadonlySet<string>;
}): DiffReviewComment[] {
  const { workspaceKey, repo, feedback, selectedCheckIds, selectedCommentIds } = params;
  const now = new Date().toISOString();
  const drafts: DiffReviewComment[] = [];

  for (const check of feedback.checks) {
    if (!selectedCheckIds.has(check.id)) continue;
    const statusLabel = check.conclusion ? `${check.status}/${check.conclusion}` : check.status;
    drafts.push({
      id: `pr_check_${repo.id}_${check.id}`,
      workspaceKey,
      repoId: repo.id,
      repoAlias: repo.alias,
      filePath: `.pr-check/${check.name}`,
      scope: "unstaged",
      side: "new",
      lineNumber: 1,
      contextLines: check.detailsUrl ? [`PR Check URL: ${check.detailsUrl}`] : [],
      body: `[PR Check ${statusLabel}] ${check.name} 未通过或仍处于待处理状态，请排查并修复对应测试/构建问题。`,
      status: "draft",
      updatedAt: now,
    });
  }

  for (const comment of feedback.comments) {
    if (!selectedCommentIds.has(comment.id)) continue;
    drafts.push({
      id: `pr_comment_${repo.id}_${comment.id}`,
      workspaceKey,
      repoId: repo.id,
      repoAlias: repo.alias,
      filePath: comment.path?.trim() || `.pr-review/PR-${feedback.prNumber ?? "feedback"}`,
      scope: "unstaged",
      side: "new",
      lineNumber: comment.line && comment.line >= 1 ? comment.line : 1,
      contextLines: comment.url ? [`PR Comment URL: ${comment.url}`] : [],
      body: `[PR Review @${comment.author}] ${comment.body}`,
      status: "draft",
      updatedAt: comment.createdAt || now,
    });
  }

  return drafts;
}

function getStatusHint(feedback: PrFeedbackResult): string {
  if (feedback.message?.trim()) return feedback.message.trim();
  switch (feedback.status) {
    case "no_pr":
      return "当前分支暂无关联 PR";
    case "gh_missing":
      return "未检测到 gh CLI，跳过 PR 反馈拉取";
    case "gh_unauthenticated":
      return "gh CLI 尚未登录，请先执行 gh auth login";
    case "unsupported_forge":
      return `当前托管平台（${feedback.forgeId}）暂不支持 PR 反馈拉取`;
    case "error":
      return "拉取 PR 反馈失败，请稍后重试";
    default:
      return "";
  }
}

/**
 * Phase 3：按需展开/刷新拉取单仓 PR Checks & Review 评论（绝不后台轮询）。
 * 支持多选红灯 Check / Review 评论并直接复用 FixCommentsModal 派给当前仓 Worker 或 Lead。
 */
export function PrFeedbackSection({
  workspaceId,
  workspaceKey,
  repo,
  narrow,
  theme,
  onDispatchToFixModal,
}: PrFeedbackSectionProps) {
  const getPrFeedback = useRpc(getRepoPrFeedbackRpc);
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<PrFeedbackResult | null>(null);
  const [selectedCheckIds, setSelectedCheckIds] = useState<Record<string, true>>({});
  const [selectedCommentIds, setSelectedCommentIds] = useState<Record<string, true>>({});

  const fetchFeedback = useCallback(async () => {
    if (loading) return;
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await getPrFeedback({ workspaceId, repoId: repo.id });
      setFeedback(res);
      // 默认自动勾选失败的红灯 Check 与未解决 Review 评论，减少手工逐条勾选成本
      const nextChecks: Record<string, true> = {};
      for (const c of res.checks) {
        if (isCheckFailed(c)) nextChecks[c.id] = true;
      }
      const nextComments: Record<string, true> = {};
      for (const cm of res.comments) {
        nextComments[cm.id] = true;
      }
      setSelectedCheckIds(nextChecks);
      setSelectedCommentIds(nextComments);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [getPrFeedback, loading, repo.id, workspaceId]);

  const handleToggleExpand = useCallback(() => {
    const next = !expanded;
    setExpanded(next);
    if (next && !feedback && !loading) {
      void fetchFeedback();
    }
  }, [expanded, feedback, fetchFeedback, loading]);

  const actionableChecks = useMemo(
    () => (feedback?.checks ?? []).filter(isCheckActionable),
    [feedback?.checks],
  );

  const displayState = useMemo(
    () => resolvePrFeedbackDisplayState(feedback, actionableChecks.length),
    [actionableChecks.length, feedback],
  );

  const selectedCount = useMemo(
    () => Object.keys(selectedCheckIds).length + Object.keys(selectedCommentIds).length,
    [selectedCheckIds, selectedCommentIds],
  );

  const handleDispatch = useCallback(() => {
    if (!feedback || selectedCount === 0) return;
    const drafts = convertPrFeedbackToDraftComments({
      workspaceKey,
      repo,
      feedback,
      selectedCheckIds: new Set(Object.keys(selectedCheckIds)),
      selectedCommentIds: new Set(Object.keys(selectedCommentIds)),
    });
    if (drafts.length > 0) {
      onDispatchToFixModal(drafts);
    }
  }, [feedback, onDispatchToFixModal, repo, selectedCheckIds, selectedCommentIds, selectedCount, workspaceKey]);

  const toggleCheck = (id: string) => {
    setSelectedCheckIds((prev) => {
      const next = { ...prev };
      if (next[id]) delete next[id];
      else next[id] = true;
      return next;
    });
  };

  const toggleComment = (id: string) => {
    setSelectedCommentIds((prev) => {
      const next = { ...prev };
      if (next[id]) delete next[id];
      else next[id] = true;
      return next;
    });
  };

  return (
    <View
      style={[
        styles.container,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={`子仓 ${repo.alias} PR Checks 与 Review 反馈`}
          onPress={handleToggleExpand}
          style={[styles.headerToggle, narrow ? styles.narrowTouch : null]}
        >
          <Icon
            name={expanded ? "ChevronDown" : "ChevronRight"}
            size={12}
            color={theme.colors.foregroundMuted}
          />
          <Icon name="GitBranch" size={12} color={theme.colors.accent} />
          <Text style={[styles.headerTitle, { color: theme.colors.foreground }]}>
            PR Checks & Review
          </Text>
          {feedback?.status === "ok" && feedback.prNumber ? (
            <Text style={[styles.prBadge, { color: theme.colors.accent }]}>
              #{feedback.prNumber}
            </Text>
          ) : null}
        </Pressable>

        {expanded ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`刷新 ${repo.alias} PR 反馈`}
            disabled={loading}
            onPress={() => void fetchFeedback()}
            style={[
              styles.refreshBtn,
              narrow ? styles.narrowTouch : null,
              {
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                opacity: loading ? 0.5 : 1,
              },
            ]}
          >
            <Icon
              name="RefreshCw"
              size={11}
              color={loading ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text style={[styles.refreshText, { color: theme.colors.foregroundMuted }]}>
              {loading ? "拉取中" : "刷新"}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {expanded ? (
        <View style={styles.body}>
          {loading && !feedback ? (
            <View style={styles.loadingRow}>
              <Loading />
              <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                正在按需拉取 PR Checks 与未解决评论...
              </Text>
            </View>
          ) : null}

          {errorMsg ? (
            <Text style={[styles.hintText, { color: theme.colors.statusDanger }]}>
              拉取失败：{errorMsg}
            </Text>
          ) : null}

          {feedback && feedback.status !== "ok" ? (
            <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
              {getStatusHint(feedback)}
            </Text>
          ) : null}

          {feedback && feedback.status === "ok" ? (
            <>
              {feedback.prTitle ? (
                <Text numberOfLines={1} style={[styles.prTitle, { color: theme.colors.foreground }]}>
                  {feedback.prTitle}
                </Text>
              ) : null}

              {displayState.hasPartialFailure && displayState.partialFailureMessage ? (
                <View
                  style={[
                    styles.partialWarningBox,
                    {
                      borderColor: theme.colors.statusWarning,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                >
                  <View style={styles.partialWarningHeader}>
                    <Icon name="AlertTriangle" size={13} color={theme.colors.statusWarning} />
                    <Text style={[styles.partialWarningText, { color: theme.colors.statusWarning }]}>
                      {displayState.partialFailureMessage}
                    </Text>
                  </View>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`重试拉取 ${repo.alias} 行级 Review 评论`}
                    disabled={loading}
                    onPress={() => void fetchFeedback()}
                    style={[
                      styles.retryBtn,
                      narrow ? styles.narrowTouch : null,
                      {
                        borderColor: theme.colors.statusWarning,
                        backgroundColor: theme.colors.surface1,
                        opacity: loading ? 0.5 : 1,
                      },
                    ]}
                  >
                    <Icon name="RefreshCw" size={11} color={theme.colors.statusWarning} />
                    <Text style={[styles.retryBtnText, { color: theme.colors.statusWarning }]}>
                      {loading ? "重试中..." : "重试拉取"}
                    </Text>
                  </Pressable>
                </View>
              ) : null}

              {displayState.showCleanEmptyBanner ? (
                <View style={styles.cleanRow}>
                  <Icon name="CheckCircle2" size={13} color={theme.colors.statusSuccess} />
                  <Text style={[styles.hintText, { color: theme.colors.statusSuccess }]}>
                    无红灯/进行中 Check，且无待处理 Review 评论
                  </Text>
                </View>
              ) : null}

              {displayState.emptyChecksWithoutFullReviewMessage ? (
                <View style={styles.cleanRow}>
                  <Icon name="Info" size={13} color={theme.colors.foregroundMuted} />
                  <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                    {displayState.emptyChecksWithoutFullReviewMessage}
                  </Text>
                </View>
              ) : null}

              {actionableChecks.map((check) => {
                const checked = Boolean(selectedCheckIds[check.id]);
                const failed = isCheckFailed(check);
                return (
                  <Pressable
                    key={`chk-${check.id}`}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked }}
                    accessibilityLabel={`选择 PR Check ${check.name}`}
                    onPress={() => toggleCheck(check.id)}
                    style={[
                      styles.itemRow,
                      narrow ? styles.narrowTouch : null,
                      {
                        borderColor: checked ? theme.colors.accent : theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                      },
                    ]}
                  >
                    <Icon
                      name={checked ? "CheckSquare" : "Square"}
                      size={14}
                      color={checked ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <Icon
                      name={failed ? "AlertCircle" : "AlertTriangle"}
                      size={13}
                      color={failed ? theme.colors.statusDanger : theme.colors.statusWarning}
                    />
                    <View style={styles.itemBody}>
                      <Text numberOfLines={1} style={[styles.itemTitle, { color: theme.colors.foreground }]}>
                        {check.name}
                      </Text>
                      <Text style={[styles.itemMeta, { color: theme.colors.foregroundMuted }]}>
                        {check.conclusion ?? check.status}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}

              {feedback.comments.map((cm: PrReviewComment) => {
                const checked = Boolean(selectedCommentIds[cm.id]);
                return (
                  <Pressable
                    key={`cm-${cm.id}`}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked }}
                    accessibilityLabel={`选择 Review 评论 ${cm.author}`}
                    onPress={() => toggleComment(cm.id)}
                    style={[
                      styles.itemRow,
                      narrow ? styles.narrowTouch : null,
                      {
                        borderColor: checked ? theme.colors.accent : theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                      },
                    ]}
                  >
                    <Icon
                      name={checked ? "CheckSquare" : "Square"}
                      size={14}
                      color={checked ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <Icon name="MessageSquareText" size={13} color={theme.colors.accent} />
                    <View style={styles.itemBody}>
                      <Text numberOfLines={1} style={[styles.itemTitle, { color: theme.colors.foreground }]}>
                        @{cm.author}
                        {cm.path ? ` · ${cm.path}${cm.line ? `:${cm.line}` : ""}` : ""}
                      </Text>
                      <Text numberOfLines={2} style={[styles.itemMeta, { color: theme.colors.foregroundMuted }]}>
                        {cm.body}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}

              {actionableChecks.length > 0 || feedback.comments.length > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`一键派单修复选中的 ${selectedCount} 项 PR 反馈`}
                  disabled={selectedCount === 0}
                  onPress={handleDispatch}
                  style={[
                    styles.dispatchBtn,
                    narrow ? styles.narrowTouch : null,
                    {
                      borderColor: selectedCount > 0 ? theme.colors.accent : theme.colors.border,
                      backgroundColor: selectedCount > 0 ? theme.colors.accent : theme.colors.surface2,
                      opacity: selectedCount > 0 ? 1 : 0.5,
                    },
                  ]}
                >
                  <Icon
                    name="Send"
                    size={12}
                    color={selectedCount > 0 ? theme.colors.accentForeground : theme.colors.foregroundMuted}
                  />
                  <Text
                    style={[
                      styles.dispatchBtnText,
                      {
                        color:
                          selectedCount > 0 ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {`一键派单修复 (${selectedCount})`}
                  </Text>
                </Pressable>
              ) : null}
            </>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
    marginTop: 6,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 6,
  },
  headerToggle: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  headerTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  prBadge: {
    fontSize: 11,
    fontWeight: "600",
  },
  refreshBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  refreshText: {
    fontSize: 11,
  },
  body: {
    paddingHorizontal: 8,
    paddingBottom: 8,
    gap: 6,
  },
  loadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 4,
  },
  cleanRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  partialWarningBox: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 7,
    gap: 6,
  },
  partialWarningHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
  },
  partialWarningText: {
    flex: 1,
    fontSize: 12,
  },
  retryBtn: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  retryBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  hintText: {
    fontSize: 12,
  },
  prTitle: {
    fontSize: 12,
    fontWeight: "500",
  },
  itemRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
    borderWidth: 1,
    borderRadius: 6,
    padding: 7,
  },
  itemBody: {
    flex: 1,
    gap: 2,
  },
  itemTitle: {
    fontSize: 12,
    fontWeight: "500",
  },
  itemMeta: {
    fontSize: 11,
  },
  dispatchBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 6,
    paddingVertical: 7,
    paddingHorizontal: 10,
  },
  dispatchBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  narrowTouch: {
    minHeight: 44,
  },
});
