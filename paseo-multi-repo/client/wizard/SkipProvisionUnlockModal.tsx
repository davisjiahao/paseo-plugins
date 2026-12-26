import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useQueryClient } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { unlockPlanningSessionRpc } from "../../shared/rpc";
import type { MultiRepoMeta, UnlockPlanningSessionOutput } from "../../shared/schema";
import { MULTI_REPO_WORKSPACES_QUERY_KEY } from "../changes/diff-model";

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

export interface SkipProvisionUnlockModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly workspaceId: string;
  readonly workspaceTitle: string;
  readonly meta: MultiRepoMeta | null;
  readonly theme: PluginTheme;
  readonly onUnlocked?: (res: UnlockPlanningSessionOutput) => void;
}

/**
 * 跳过拉仓并解锁当前规划对话的二次确认弹窗：
 * 适用于仅需查数、提 RDS/运维工单或文档排查、暂不修改代码的场景，保留原对话全部上下文并退出只读规划锁。
 */
export function SkipProvisionUnlockModal({
  open,
  onOpenChange,
  workspaceId,
  workspaceTitle,
  meta,
  theme,
  onUnlocked,
}: SkipProvisionUnlockModalProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const unlockPlanningSession = useRpc(unlockPlanningSessionRpc);

  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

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
      setSubmitting(false);
      setErrorText(null);
      inFlightRef.current = false;
      return;
    }
    setSubmitting(false);
    setErrorText(null);
    inFlightRef.current = false;
  }, [open, workspaceId]);

  const handleConfirm = useCallback(async () => {
    if (!workspaceId || inFlightRef.current) return;
    const reqWorkspaceId = workspaceId;
    inFlightRef.current = true;
    setSubmitting(true);
    setErrorText(null);
    try {
      const res = await unlockPlanningSession({ workspaceId: reqWorkspaceId });
      if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId) return;
      if (!res.unlocked) {
        setErrorText("未能解锁当前规划对话，请刷新状态后重试。");
        return;
      }
      void queryClient.invalidateQueries({ queryKey: MULTI_REPO_WORKSPACES_QUERY_KEY });
      toast.show("已跳过拉仓并解锁当前规划对话", { variant: "success" });
      onUnlocked?.(res);
      onOpenChange(false);
    } catch (err) {
      if (!mountedRef.current || activeWorkspaceIdRef.current !== reqWorkspaceId) return;
      setErrorText(sanitizeModalError(err, "解锁规划对话失败，请稍后重试。"));
    } finally {
      if (activeWorkspaceIdRef.current === reqWorkspaceId) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setSubmitting(false);
        }
      }
    }
  }, [onOpenChange, onUnlocked, queryClient, toast, unlockPlanningSession, workspaceId]);

  return (
    <Modal
      open={open}
      onOpenChange={(nextOpen) => {
        if (submitting && !nextOpen) return;
        onOpenChange(nextOpen);
      }}
      title="跳过拉仓并解锁当前对话"
      icon={<Icon name="CheckCircle2" size={16} color={theme.colors.statusSuccess} />}
    >
      <Modal.Content>
        <View style={styles.stack}>
          {/* 绿色说明条 */}
          <View
            testID="unlock-modal-alert"
            style={[
              styles.banner,
              {
                borderColor: theme.colors.statusSuccess,
                backgroundColor: `${theme.colors.statusSuccess}14`,
              },
            ]}
          >
            <Icon name="CheckCircle2" size={15} color={theme.colors.statusSuccess} />
            <Text style={[styles.bannerText, { color: theme.colors.foreground }]}>
              适用于仅需查数、提 RDS / 运维工单或文档排查、暂不修改代码的场景：不创建 Git Worktree，直接解除只读规划护栏。
            </Text>
          </View>

          {/* 影响摘要卡片 */}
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
              <Text style={[styles.kvKey, { color: theme.colors.foregroundMuted }]}>保留的会话</Text>
              <Text style={[styles.kvVal, { color: theme.colors.foreground }]}>
                需求规划会话 → 转为常规执行
              </Text>
            </View>
            <View style={styles.kvRow}>
              <Text style={[styles.kvKey, { color: theme.colors.foregroundMuted }]}>目标状态</Text>
              <Text style={[styles.kvValMono, { color: theme.colors.foregroundMuted }]}>
                planningPhase: ready（0 仓）
              </Text>
            </View>
            {meta?.externalIssueIdentifier ? (
              <View style={styles.kvRow}>
                <Text style={[styles.kvKey, { color: theme.colors.foregroundMuted }]}>关联单号</Text>
                <Text style={[styles.kvVal, { color: theme.colors.accent }]}>
                  {meta.externalIssueIdentifier}（保持绑定）
                </Text>
              </View>
            ) : null}
          </View>

          {/* 解锁影响清单 */}
          <View style={styles.checkList}>
            <View style={styles.checkItem}>
              <Icon name="Check" size={14} color={theme.colors.statusSuccess} />
              <Text style={[styles.checkText, { color: theme.colors.foreground }]}>
                完整保留原对话全部上下文：不归档、不重建会话，已分析结论与 SQL 草稿继续可用。
              </Text>
            </View>
            <View style={styles.checkItem}>
              <Icon name="Check" size={14} color={theme.colors.statusSuccess} />
              <Text style={[styles.checkText, { color: theme.colors.foreground }]}>
                解除 planning-readonly 写操作锁：支持执行写工具、终端与提交工单。
              </Text>
            </View>
            <View style={styles.checkItem}>
              <Icon name="Check" size={14} color={theme.colors.statusSuccess} />
              <Text style={[styles.checkText, { color: theme.colors.foreground }]}>
                后续仍可随时补挂仓库：如需修改代码，在侧栏点击「新增服务 / 挂载子仓库」即可无缝接入。
              </Text>
            </View>
          </View>

          {/* 服务端失败内联错误 */}
          {errorText ? (
            <View
              testID="unlock-error-banner"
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
              testID="unlock-cancel-btn"
              accessibilityRole="button"
              accessibilityLabel="取消解锁"
              disabled={submitting}
              onPress={() => onOpenChange(false)}
              style={[
                styles.footerBtn,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            >
              <Text style={[styles.footerBtnText, { color: theme.colors.foreground }]}>取消</Text>
            </Pressable>
            <Pressable
              testID="unlock-confirm-btn"
              accessibilityRole="button"
              accessibilityLabel="确认解锁并继续对话"
              accessibilityState={{ disabled: submitting }}
              aria-disabled={submitting}
              disabled={submitting}
              onPress={() => {
                void handleConfirm();
              }}
              style={[
                styles.footerBtn,
                {
                  borderColor: submitting ? theme.colors.border : theme.colors.accent,
                  backgroundColor: submitting ? theme.colors.surface2 : theme.colors.accent,
                },
              ]}
            >
              <Icon
                name="Check"
                size={14}
                color={submitting ? theme.colors.foregroundMuted : theme.colors.accentForeground}
              />
              <Text
                style={[
                  styles.footerBtnText,
                  {
                    color: submitting ? theme.colors.foregroundMuted : theme.colors.accentForeground,
                  },
                ]}
              >
                {submitting ? "正在解锁..." : "确认解锁并继续对话"}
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
  checkList: {
    gap: 8,
  },
  checkItem: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
  },
  checkText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 18,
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
