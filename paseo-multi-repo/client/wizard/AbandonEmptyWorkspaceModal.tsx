import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useQueryClient } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { abandonEmptyWorkspaceRpc } from "../../shared/rpc";
import {
  resolveWorkspacePlanningPhase,
  type MultiRepoMeta,
  type PlanningSessionStatus,
} from "../../shared/schema";
import { MULTI_REPO_WORKSPACES_QUERY_KEY } from "../changes/diff-model";
import { evaluateAbandonEmptyGuard, hasActiveWorkspaceSession } from "./ai-workspace-model";

const PLANNING_SESSION_STATUS_LABELS: Readonly<Record<PlanningSessionStatus, string>> = {
  creating: "需求规划会话（只读）· 创建中",
  active: "需求规划会话（只读）· 活跃",
  archived: "已归档",
  failed: "创建失败",
  unlocked: "已解锁为常规执行",
};

/** 对弹窗内展示的错误文案做最小脱敏与长度截断，避免透出凭据或过长堆栈。 */
function sanitizeModalError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const cleaned = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/((?:token|secret|password|api[-_]?key)\s*[:=]\s*)(["']?)[^\s"',;]+/gi, "$1$2[REDACTED]")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 240 ? `${cleaned.slice(0, 240)}…` : cleaned;
}

export interface AbandonEmptyWorkspaceModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly workspaceId: string;
  readonly workspaceTitle: string;
  readonly meta: MultiRepoMeta | null;
  readonly theme: PluginTheme;
  readonly onAbandoned?: () => void;
  /** 可选：切至「跳过拉仓并保留对话」解锁弹窗，关闭本窗并直达无损出口。 */
  readonly onSwitchToUnlock?: () => void;
}

/**
 * 放弃并删除空多仓工作区的高危二次确认弹窗：
 * - 统一拦截规划面板与侧边栏菜单入口，消除「一点即删」；
 * - 对齐 ArchiveConfirmModal：Web 端默认焦点落「取消」并捕获拦截 Enter 键误提交；
 * - 存在活跃规划对话或待确认提案时强制要求勾选风险确认；
 * - 提交前二次校验 guard.canConfirm + 同步防重入锁 + mountedRef/workspaceId 守卫。
 */
export function AbandonEmptyWorkspaceModal({
  open,
  onOpenChange,
  workspaceId,
  workspaceTitle,
  meta,
  theme,
  onAbandoned,
  onSwitchToUnlock,
}: AbandonEmptyWorkspaceModalProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const abandonEmptyWorkspace = useRpc(abandonEmptyWorkspaceRpc);

  const [riskAcknowledged, setRiskAcknowledged] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const cancelBtnRef = useRef<View>(null);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const activeWorkspaceIdRef = useRef(workspaceId);
  activeWorkspaceIdRef.current = workspaceId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setRiskAcknowledged(false);
      setSubmitting(false);
      setErrorText(null);
      inFlightRef.current = false;
      return;
    }
    setRiskAcknowledged(false);
    setSubmitting(false);
    setErrorText(null);
    inFlightRef.current = false;
  }, [open, workspaceId]);

  const planningPhase = resolveWorkspacePlanningPhase(meta);
  const planningSession = meta?.planningSession;
  const hasActivePlanningSession = hasActiveWorkspaceSession(meta);
  const hasPendingPlan = Boolean(meta?.pendingPlan);
  const canOfferUnlock = Boolean(
    onSwitchToUnlock &&
      meta?.repos.length === 0 &&
      planningPhase !== "provisioning" &&
      planningPhase !== "ready",
  );

  const guard = evaluateAbandonEmptyGuard({
    hasActivePlanningSession,
    hasPendingPlan,
    planningPhase,
    riskAcknowledged,
    isSubmitting: submitting,
  });

  // Web 端打开弹窗时默认焦点落「取消」按钮，防止误按回车/空格触发破坏性操作
  useEffect(() => {
    if (!open || !guard.preferCancelFocus || Platform.OS !== "web") return;
    const focusable = cancelBtnRef.current as unknown as { focus?: () => void } | null;
    focusable?.focus?.();
  }, [guard.preferCancelFocus, open]);

  // Web 端捕获阶段拦截 Enter 键，彻底杜绝快捷键误触放弃工作区
  useEffect(() => {
    if (!open || guard.allowEnterConfirm || Platform.OS !== "web") return;
    const win = (globalThis as {
      window?: {
        addEventListener?: (
          type: string,
          listener: (event: {
            key?: string;
            preventDefault?: () => void;
            stopPropagation?: () => void;
          }) => void,
          capture?: boolean,
        ) => void;
        removeEventListener?: (
          type: string,
          listener: (event: {
            key?: string;
            preventDefault?: () => void;
            stopPropagation?: () => void;
          }) => void,
          capture?: boolean,
        ) => void;
      };
    }).window;
    if (!win?.addEventListener || !win?.removeEventListener) return;
    const onKeyDown = (event: {
      key?: string;
      preventDefault?: () => void;
      stopPropagation?: () => void;
    }) => {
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

  const handleConfirm = useCallback(async () => {
    if (!workspaceId || !guard.canConfirm || inFlightRef.current) return;
    const reqWorkspaceId = workspaceId;
    inFlightRef.current = true;
    setSubmitting(true);
    setErrorText(null);
    try {
      const res = await abandonEmptyWorkspace({ workspaceId: reqWorkspaceId });
      if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId) return;
      if (!res.abandoned) {
        setErrorText("未能放弃该空多仓工作区，请确认工作区状态后重试。");
        return;
      }
      void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
      toast.show("已放弃并归档空多仓工作区", { variant: "success" });
      onAbandoned?.();
      onOpenChange(false);
    } catch (err) {
      if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId) return;
      setErrorText(sanitizeModalError(err, "放弃空多仓工作区失败，请稍后重试。"));
    } finally {
      if (activeWorkspaceIdRef.current === reqWorkspaceId) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setSubmitting(false);
        }
      }
    }
  }, [
    abandonEmptyWorkspace,
    guard.canConfirm,
    onAbandoned,
    onOpenChange,
    queryClient,
    toast,
    workspaceId,
  ]);

  const handleSwitchToUnlock = useCallback(() => {
    if (submitting || !onSwitchToUnlock) return;
    onOpenChange(false);
    onSwitchToUnlock();
  }, [onOpenChange, onSwitchToUnlock, submitting]);

  const sessionStatusText = planningSession
    ? PLANNING_SESSION_STATUS_LABELS[planningSession.status]
    : "无关联规划会话";

  return (
    <Modal
      open={open}
      onOpenChange={(nextOpen) => {
        if (submitting && !nextOpen) return;
        onOpenChange(nextOpen);
      }}
      title="放弃并删除空多仓工作区"
      icon={<Icon name="AlertTriangle" size={16} color={theme.colors.statusDanger} />}
    >
      <Modal.Content>
        <View style={styles.stack}>
          {/* 高危红色警示条 */}
          <View
            testID="abandon-empty-modal-alert"
            style={[
              styles.banner,
              {
                borderColor: theme.colors.statusDanger,
                backgroundColor: `${theme.colors.statusDanger}14`,
              },
            ]}
          >
            <Icon name="AlertTriangle" size={15} color={theme.colors.statusDanger} />
            <Text style={[styles.bannerText, { color: theme.colors.statusDanger }]}>
              高危操作提示：确认后将归档该工作区、永久清理空多仓目录，并同时归档当前活跃的规划对话（关联 D-Chat / Melos 会话将退出）。
            </Text>
          </View>

          {/* 影响对象摘要卡片 */}
          <View
            style={[
              styles.kvCard,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <View style={styles.kvRow}>
              <Text style={[styles.kvKey, { color: theme.colors.foregroundMuted }]}>工作区</Text>
              <Text style={[styles.kvVal, { color: theme.colors.foreground }]} numberOfLines={2}>
                {workspaceTitle}
              </Text>
            </View>
            <View style={styles.kvRow}>
              <Text style={[styles.kvKey, { color: theme.colors.foregroundMuted }]}>活跃规划对话</Text>
              <Text
                style={[
                  styles.kvVal,
                  {
                    color: hasActivePlanningSession
                      ? theme.colors.statusWarning
                      : theme.colors.foregroundMuted,
                  },
                ]}
              >
                {sessionStatusText}
              </Text>
            </View>
            {meta?.pendingPlan ? (
              <View style={styles.kvRow}>
                <Text style={[styles.kvKey, { color: theme.colors.foregroundMuted }]}>已生成提案</Text>
                <Text style={[styles.kvVal, { color: theme.colors.foreground }]}>
                  v{meta.pendingPlan.planVersion}（{meta.pendingPlan.repos.length} 个推荐仓库）
                </Text>
              </View>
            ) : null}
            {meta?.melosIssueIdentifier ? (
              <View style={styles.kvRow}>
                <Text style={[styles.kvKey, { color: theme.colors.foregroundMuted }]}>关联单号</Text>
                <Text style={[styles.kvVal, { color: theme.colors.accent }]}>
                  {meta.melosIssueIdentifier}
                </Text>
              </View>
            ) : null}
            {meta?.rootDir ? (
              <View style={styles.kvRow}>
                <Text style={[styles.kvKey, { color: theme.colors.foregroundMuted }]}>清理目录</Text>
                <Text
                  style={[styles.kvValMono, { color: theme.colors.foregroundMuted }]}
                  numberOfLines={2}
                >
                  {meta.rootDir}
                </Text>
              </View>
            ) : null}
          </View>

          {/* 温和替代提示卡：一键改用跳过拉仓解锁 */}
          {canOfferUnlock ? (
            <View
              style={[
                styles.altTip,
                {
                  borderColor: `${theme.colors.accent}66`,
                  backgroundColor: `${theme.colors.accent}12`,
                },
              ]}
            >
              <View style={styles.altTipHeader}>
                <Icon name="Info" size={14} color={theme.colors.accent} />
                <Text style={[styles.altTipText, { color: theme.colors.foreground }]}>
                  只是不想拉代码仓、但想保留对话继续提单或排查？无需删除工作区，可直接解锁为常规执行态。
                </Text>
              </View>
              <Pressable
                testID="abandon-switch-to-unlock-btn"
                accessibilityRole="button"
                accessibilityLabel="改用：跳过拉仓并保留对话"
                disabled={submitting}
                onPress={handleSwitchToUnlock}
                style={[
                  styles.altBtn,
                  {
                    borderColor: theme.colors.accent,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Icon name="CheckCircle2" size={13} color={theme.colors.accent} />
                <Text style={[styles.altBtnText, { color: theme.colors.accent }]}>
                  改用：跳过拉仓并保留对话
                </Text>
              </Pressable>
            </View>
          ) : null}

          {/* 强制风险确认复选框（有活跃规划对话或待确认提案时必选） */}
          {guard.requiresRiskAck ? (
            <Pressable
              testID="abandon-risk-ack-checkbox"
              accessibilityRole="checkbox"
              accessibilityState={{ checked: riskAcknowledged }}
              aria-checked={riskAcknowledged}
              disabled={submitting}
              onPress={() => setRiskAcknowledged((v) => !v)}
              style={[
                styles.ackBox,
                {
                  borderColor: riskAcknowledged
                    ? theme.colors.statusDanger
                    : theme.colors.statusWarning,
                  backgroundColor: `${theme.colors.statusWarning}14`,
                },
              ]}
            >
              <Icon
                name={riskAcknowledged ? "SquareCheck" : "Square"}
                size={16}
                color={riskAcknowledged ? theme.colors.statusDanger : theme.colors.statusWarning}
              />
              <Text style={[styles.ackText, { color: theme.colors.foreground }]}>
                我已知晓将同时归档当前规划对话并清理空多仓目录，确认永久放弃
              </Text>
            </Pressable>
          ) : null}

          {/* 服务端失败内联错误（不关闭弹窗） */}
          {errorText ? (
            <View
              testID="abandon-error-banner"
              style={[
                styles.banner,
                {
                  borderColor: theme.colors.statusDanger,
                  backgroundColor: `${theme.colors.statusDanger}14`,
                },
              ]}
            >
              <Icon name="AlertCircle" size={15} color={theme.colors.statusDanger} />
              <Text style={[styles.bannerText, { color: theme.colors.statusDanger }]}>
                {errorText}
              </Text>
            </View>
          ) : null}

          {/* 底部操作栏 */}
          <View style={styles.footer}>
            <Pressable
              ref={cancelBtnRef}
              testID="abandon-cancel-btn"
              accessibilityRole="button"
              accessibilityLabel="取消放弃工作区"
              disabled={submitting}
              onPress={() => onOpenChange(false)}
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
              testID="abandon-confirm-btn"
              accessibilityRole="button"
              accessibilityLabel="确认放弃并删除"
              accessibilityState={{ disabled: !guard.canConfirm }}
              aria-disabled={!guard.canConfirm}
              disabled={!guard.canConfirm}
              onPress={() => {
                void handleConfirm();
              }}
              style={[
                styles.footerBtn,
                {
                  borderColor: guard.canConfirm ? theme.colors.statusDanger : theme.colors.border,
                  backgroundColor: guard.canConfirm
                    ? theme.colors.statusDanger
                    : theme.colors.surface2,
                },
              ]}
            >
              <Icon
                name="Trash2"
                size={14}
                color={
                  guard.canConfirm ? theme.colors.accentForeground : theme.colors.foregroundMuted
                }
              />
              <Text
                style={[
                  styles.footerBtnText,
                  {
                    color: guard.canConfirm
                      ? theme.colors.accentForeground
                      : theme.colors.foregroundMuted,
                  },
                ]}
              >
                {submitting ? "正在清理..." : "确认放弃并删除"}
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
    gap: 11,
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
    lineHeight: 18,
  },
  kvCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 7,
  },
  kvRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 10,
  },
  kvKey: {
    fontSize: 12,
    flexShrink: 0,
  },
  kvVal: {
    flex: 1,
    fontSize: 12,
    fontWeight: "600",
    textAlign: "right",
  },
  kvValMono: {
    flex: 1,
    fontSize: 11,
    textAlign: "right",
  },
  altTip: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 8,
  },
  altTipHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 7,
  },
  altTipText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  altBtn: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    minHeight: 34,
  },
  altBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  ackBox: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    borderWidth: 1.5,
    borderRadius: 8,
    padding: 10,
  },
  ackText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
    fontWeight: "500",
  },
  footer: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    paddingTop: 4,
  },
  footerBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 14,
    paddingVertical: 8,
    minHeight: 38,
  },
  footerBtnText: {
    fontSize: 13,
    fontWeight: "600",
  },
});
