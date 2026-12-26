import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  watchConfirmCoordinationRpc,
  watchGetStateRpc,
  watchMarkViewedRpc,
  watchReconcileCoordinationRpc,
  watchReopenConflictRpc,
  watchSnoozeConflictRpc,
  watchStateSubscription,
} from "../shared/contracts";
import {
  watchTimelineCardDataSchema,
  type WatchBriefingSnapshot,
  type WatchConflictRecord,
  type WatchPublicState,
  type WatchTimelineCardData,
} from "../shared/watch-types";
import {
  buildCoordinationRequest,
  navigateToWatchSession,
  resolveCoordinationSendError,
  resolveCoordinationSendNotice,
  resolveBriefingWatermarkLabel,
  resolveCoordinationPhaseLabel,
  resolveRiskLevelBadge,
  resolveWatchConflictStep,
  watchNavigationBridge,
  type WatchConflictCardStep,
  type WatchNavigationAdapter,
} from "./watch-card-model";

/**
 * 原生并行会话看护回顾与决策卡（assistant-lab-watch-card v1）：
 * - 零 GenUI 运行依赖，纯 React Native 跨端渲染（零 DOM 违规）
 * - 严格按已批准交互流（intro -> plan 预览 -> 返回/稍后/单次确认隔离演练 -> 双方回执/收起/再冲突）
 * - 绝不抢焦点、不改写主输入框草稿、不改变用户阅读位置
 */
export function WatchTimelineCard(
  props: PluginTimelineItemProps<WatchTimelineCardData>,
) {
  const card = useMemo(() => {
    const parsed = watchTimelineCardDataSchema.safeParse(props.item.data);
    return parsed.success ? parsed.data : null;
  }, [props.item.data]);

  const fetchState = useRpc(watchGetStateRpc);
  const markViewed = useRpc(watchMarkViewedRpc);
  const snoozeConflict = useRpc(watchSnoozeConflictRpc);
  const reopenConflict = useRpc(watchReopenConflictRpc);
  const confirmCoordination = useRpc(watchConfirmCoordinationRpc);
  const reconcileCoordination = useRpc(watchReconcileCoordinationRpc);

  const [liveState, setLiveState] = useState<WatchPublicState | null>(null);
  useSubscription(watchStateSubscription, {}, (event) => {
    setLiveState(event);
  });

  useEffect(() => {
    let active = true;
    void fetchState({})
      .then((res) => {
        if (active) setLiveState(res);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [fetchState]);

  const [localSteps, setLocalSteps] = useState<Record<string, WatchConflictCardStep>>({});
  const [expandedEvidence, setExpandedEvidence] = useState<Record<string, boolean>>({});
  const [showNormalChanges, setShowNormalChanges] = useState(false);
  const [notice, setNotice] = useState<string>("");
  const [busy, setBusy] = useState(false);

  const colors = props.theme.colors;
  const compact = props.layout.compact;

  if (!card) return null;
  const activeCard = card;

  const briefing: WatchBriefingSnapshot =
    liveState && liveState.auth.hostId === card.hostId
      ? liveState.briefing
      : card.briefing;
  const coordinationsByKey = new Map(
    (liveState?.coordinations ?? []).map((c) => [c.coordinationKey, c]),
  );

  const hostNavigation: WatchNavigationAdapter | null =
    ((props as unknown as { navigation?: WatchNavigationAdapter }).navigation ??
      watchNavigationBridge.get());

  function handleLocateSession(sessionId: string, shortTitle: string, hostId: string) {
    const res = navigateToWatchSession({
      currentHostId: briefing.hostId,
      targetHostId: hostId,
      targetSessionId: sessionId,
      targetShortTitle: shortTitle,
      navigation: hostNavigation,
    });
    setNotice(res.hint);
  }

  async function runAction(
    fn: () => Promise<string>,
    errorNotice = (error: unknown) => error instanceof Error ? error.message : String(error),
  ) {
    if (busy) return;
    setBusy(true);
    try {
      const msg = await fn();
      setNotice(msg);
    } catch (err) {
      setNotice(errorNotice(err));
    } finally {
      setBusy(false);
    }
  }

  function renderConflictBlock(conflict: WatchConflictRecord) {
    const step = resolveWatchConflictStep(conflict, localSteps[conflict.conflictId]);
    const riskBadge = resolveRiskLevelBadge(conflict.riskLevel);
    const evidenceOpen = Boolean(expandedEvidence[conflict.conflictId]);
    const coord = conflict.activeCoordinationKey
      ? coordinationsByKey.get(conflict.activeCoordinationKey) ?? null
      : null;

    const badgeColor =
      riskBadge.tone === "danger"
        ? colors.statusDanger
        : riskBadge.tone === "warn"
          ? colors.statusWarning
          : colors.foregroundMuted;

    if (step === "later") {
      return (
        <View
          key={conflict.conflictId}
          testID={`yuguang-watch-conflict-later-${conflict.conflictId}`}
          style={{
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
            gap: 6,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
            {`稍后看 · 分工未定 · ${conflict.suggestion.scopeLabel}`}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
            不再重复提醒。若两边开始改同一段代码或风险实质升级，将自动再次提示。
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Pressable
              testID={`yuguang-watch-reopen-${conflict.conflictId}`}
              accessibilityRole="button"
              disabled={busy}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface2,
              }}
              onPress={() =>
                void runAction(async () => {
                  const next = await reopenConflict({ conflictId: conflict.conflictId });
                  setLiveState(next);
                  setLocalSteps((p) => ({ ...p, [conflict.conflictId]: "plan" }));
                  return "已重新打开分工预览。";
                })
              }
            >
              <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>
                现在看分工
              </Text>
            </Pressable>
          </View>
        </View>
      );
    }

    if (step === "settled") {
      return (
        <View
          key={conflict.conflictId}
          testID={`yuguang-watch-conflict-settled-${conflict.conflictId}`}
          style={{
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.statusSuccess,
            backgroundColor: colors.surface0,
            gap: 6,
          }}
        >
          <Text style={{ color: colors.statusSuccess, fontSize: 13, fontWeight: "700" }}>
            {`分工已确认 · ${resolveCoordinationPhaseLabel(conflict.coordinationPhase)}`}
          </Text>
          <Text style={{ color: colors.foreground, fontSize: 12 }}>
            {`双方已确认由「${conflict.suggestion.ownerShortTitle}」负责 ${conflict.suggestion.scopeLabel}，「${conflict.suggestion.otherShortTitle}」继续非重叠开发。若再次出现重复修改，将立即再次提醒。`}
          </Text>
        </View>
      );
    }

    if (step === "plan") {
      return (
        <View
          key={conflict.conflictId}
          testID={`yuguang-watch-conflict-plan-${conflict.conflictId}`}
          style={{
            padding: 12,
            borderRadius: 9,
            borderWidth: 1,
            borderColor: colors.accent,
            backgroundColor: colors.surface0,
            gap: 8,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>
            {`只协调 ${conflict.suggestion.scopeLabel}，其他开发照常`}
          </Text>
          <Text style={{ color: colors.foreground, fontSize: 12 }}>
            {`• ${conflict.suggestion.ownerShortTitle}：${conflict.suggestion.ownerDuty}`}
          </Text>
          <Text style={{ color: colors.foreground, fontSize: 12 }}>
            {`• ${conflict.suggestion.otherShortTitle}：${conflict.suggestion.otherKeepDuty}`}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
            {`停止条件：${conflict.suggestion.stopCondition}`}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
            {conflict.suggestion.nonGoals}
          </Text>

          {!briefing.channelAvailable ? (
            <Text style={{ color: colors.statusWarning, fontSize: 12 }}>
              {briefing.channelGapReason ?? "当前无可用隔离协调通道，仅提供建议，不发送任何指令。"}
            </Text>
          ) : null}

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Pressable
              testID={`yuguang-watch-confirm-${conflict.conflictId}`}
              accessibilityRole="button"
              disabled={busy || !briefing.channelAvailable || !liveState?.auth.assistantAgentId}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 7,
                borderRadius: 8,
                backgroundColor: briefing.channelAvailable ? colors.accent : colors.surface2,
              }}
              onPress={() =>
                void runAction(async () => {
                  const res = await confirmCoordination(buildCoordinationRequest({
                    hostId: briefing.hostId,
                    assistantAgentId: liveState?.auth.assistantAgentId ?? activeCard.agentId,
                    conflictId: conflict.conflictId,
                    scopeKey: conflict.scopeKey,
                    evidenceVersion: conflict.evidenceVersion,
                    expectedWatchGeneration: liveState?.auth.watchGeneration ?? activeCard.watchGeneration,
                  }));
                  setLiveState(res.state);
                  setLocalSteps((p) => ({ ...p, [conflict.conflictId]: "intro" }));
                  return resolveCoordinationSendNotice(res);
                }, resolveCoordinationSendError)
              }
            >
              <Text
                style={{
                  color: briefing.channelAvailable ? colors.surface0 : colors.foregroundMuted,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                确认发送隔离分工演练
              </Text>
            </Pressable>

            <Pressable
              testID={`yuguang-watch-back-${conflict.conflictId}`}
              accessibilityRole="button"
              disabled={busy}
              style={{
                paddingHorizontal: 11,
                paddingVertical: 7,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface2,
              }}
              onPress={() =>
                setLocalSteps((p) => ({ ...p, [conflict.conflictId]: "intro" }))
              }
            >
              <Text style={{ color: colors.foreground, fontSize: 12 }}>返回</Text>
            </Pressable>
          </View>
        </View>
      );
    }

    // 默认 intro 视图
    return (
      <View
        key={conflict.conflictId}
        testID={`yuguang-watch-conflict-intro-${conflict.conflictId}`}
        style={{
          padding: 12,
          borderRadius: 9,
          borderWidth: 1,
          borderColor: conflict.reconflictAfterSettlement ? colors.statusDanger : colors.border,
          backgroundColor: colors.surface0,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <Text style={{ color: badgeColor, fontSize: 11, fontWeight: "700" }}>
            {riskBadge.label}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
            {`v${conflict.evidenceVersion} · ${resolveCoordinationPhaseLabel(conflict.coordinationPhase)}`}
          </Text>
        </View>

        <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>
          {conflict.headline}
        </Text>
        <Text style={{ color: colors.foreground, fontSize: 12, lineHeight: 18 }}>
          {conflict.impact}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {`建议：由「${conflict.suggestion.ownerShortTitle}」统一负责 ${conflict.suggestion.scopeLabel}，「${conflict.suggestion.otherShortTitle}」继续非重叠工作。`}
        </Text>

        {coord ? (
          <View
            style={{
              padding: 8,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface2,
              gap: 4,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: 11, fontWeight: "700" }}>
              隔离模拟接收端核验进度（确认 ≠ 停止重叠 ≠ 已验收）
            </Text>
            {Object.values(coord.sides).map((s) => (
              <Text key={s.sessionId} style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                {`• ${s.shortTitle}：${s.status}${s.readBackVerified ? "（已磁盘读回）" : "（未读回）"}${s.lastError ? ` · ${s.lastError}` : ""}`}
              </Text>
            ))}
            {(coord.phase === "receipt_unknown" || coord.phase === "partial_failed") ? (
              <Pressable
                testID={`yuguang-watch-reconcile-${coord.coordinationKey}`}
                accessibilityRole="button"
                disabled={busy}
                style={{
                  alignSelf: "flex-start",
                  paddingHorizontal: 9,
                  paddingVertical: 5,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.accent,
                  marginTop: 2,
                }}
                onPress={() =>
                  void runAction(async () => {
                    const res = await reconcileCoordination({
                      coordinationKey: coord.coordinationKey,
                      retryFailedSidesOnly: false,
                    });
                    setLiveState(res.state);
                    return res.message;
                  })
                }
              >
                <Text style={{ color: colors.accent, fontSize: 11, fontWeight: "600" }}>
                  只读核对回执（不重发）
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Pressable
            testID={`yuguang-watch-preview-${conflict.conflictId}`}
            accessibilityRole="button"
            disabled={busy || conflict.riskLevel === "unknown"}
            style={{
              paddingHorizontal: 12,
              paddingVertical: 7,
              borderRadius: 8,
              backgroundColor: conflict.riskLevel === "unknown" ? colors.surface2 : colors.accent,
            }}
            onPress={() =>
              setLocalSteps((p) => ({ ...p, [conflict.conflictId]: "plan" }))
            }
          >
            <Text
              style={{
                color: conflict.riskLevel === "unknown" ? colors.foregroundMuted : colors.surface0,
                fontSize: 12,
                fontWeight: "600",
              }}
            >
              预览两边的分工
            </Text>
          </Pressable>

          <Pressable
            testID={`yuguang-watch-later-${conflict.conflictId}`}
            accessibilityRole="button"
            disabled={busy}
            style={{
              paddingHorizontal: 11,
              paddingVertical: 7,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface2,
            }}
            onPress={() =>
              void runAction(async () => {
                const next = await snoozeConflict({ conflictId: conflict.conflictId });
                setLiveState(next);
                setLocalSteps((p) => ({ ...p, [conflict.conflictId]: "later" }));
                return "已设为稍后看，不再重复提醒，若实质升级将再次提示。";
              })
            }
          >
            <Text style={{ color: colors.foreground, fontSize: 12 }}>稍后看</Text>
          </Pressable>

          <Pressable
            testID={`yuguang-watch-why-${conflict.conflictId}`}
            accessibilityRole="button"
            style={{
              paddingHorizontal: 10,
              paddingVertical: 7,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
            }}
            onPress={() =>
              setExpandedEvidence((p) => ({
                ...p,
                [conflict.conflictId]: !p[conflict.conflictId],
              }))
            }
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              {evidenceOpen ? "收起依据" : "为什么提醒我？"}
            </Text>
          </Pressable>
        </View>

        {evidenceOpen ? (
          <View
            testID={`yuguang-watch-evidence-${conflict.conflictId}`}
            style={{
              padding: 10,
              borderRadius: 8,
              backgroundColor: colors.surface2,
              gap: 6,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: 11, fontWeight: "700" }}>
              可核对依据（事实）
            </Text>
            {conflict.facts.map((fact, idx) => (
              <Text key={idx} style={{ color: colors.foreground, fontSize: 12 }}>
                {`• ${fact}`}
              </Text>
            ))}
            <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
              {`推断：${conflict.inference}`}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
              {conflict.sides.map((side) => (
                <Pressable
                  key={side.sessionId}
                  testID={`yuguang-watch-locate-${side.sessionId}`}
                  accessibilityRole="button"
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface0,
                  }}
                  onPress={() =>
                    handleLocateSession(side.sessionId, side.shortTitle, conflict.hostId)
                  }
                >
                  <Text style={{ color: colors.accent, fontSize: 11, fontWeight: "600" }}>
                    {`回到原会话：${side.shortTitle}`}
                  </Text>
                </Pressable>
              ))}
            </View>
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <View
      testID={`yuguang-watch-card-${card.cardId}`}
      style={{
        borderWidth: 1,
        borderColor: colors.border,
        borderLeftWidth: 4,
        borderLeftColor: colors.accent,
        borderRadius: 12,
        backgroundColor: colors.surface1,
        padding: compact ? 12 : 16,
        marginVertical: 6,
        gap: 10,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="Sparkles" size={14} color={colors.accent} />
          <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700" }}>
            余光 / 离开后有什么变化？
          </Text>
        </View>
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
          {resolveBriefingWatermarkLabel(briefing)}
        </Text>
      </View>

      <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
        {briefing.isolatedNotice}
      </Text>

      {briefing.needsDecisionConflicts.map(renderConflictBlock)}
      {briefing.snoozedConflicts.map(renderConflictBlock)}
      {briefing.settledConflicts.map(renderConflictBlock)}

      {briefing.newRiskOrBlockerMatters.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Text style={{ color: colors.statusWarning, fontSize: 12, fontWeight: "700" }}>
            新风险与阻塞
          </Text>
          {briefing.newRiskOrBlockerMatters.map((m) => (
            <View
              key={m.matterId}
              style={{
                padding: 9,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface0,
                gap: 4,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "700" }}>
                {`${m.shortTitle} · ${m.stageLabel}`}
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                {`目标：${m.goal}｜卡点：${m.blocker ?? "无"}｜等待：${m.waitingOn ?? "无"}｜下一步：${m.nextStep}`}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  handleLocateSession(m.primarySessionId, m.shortTitle, m.hostId)
                }
              >
                <Text style={{ color: colors.accent, fontSize: 11, fontWeight: "600" }}>
                  回到原会话
                </Text>
              </Pressable>
            </View>
          ))}
        </View>
      ) : null}

      <View
        style={{
          borderTopWidth: 1,
          borderTopColor: colors.border,
          paddingTop: 8,
          gap: 6,
        }}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: 8 }}>
          <Pressable
            testID={`yuguang-watch-toggle-normal-${card.cardId}`}
            accessibilityRole="button"
            onPress={() => setShowNormalChanges((v) => !v)}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
              {showNormalChanges
                ? `收起其余事项变化 (${briefing.normalChangedMatters.length})`
                : `展开其余事项变化 (${briefing.normalChangedMatters.length} · 无需立即操作)`}
            </Text>
          </Pressable>

          <Pressable
            testID={`yuguang-watch-mark-viewed-${card.cardId}`}
            accessibilityRole="button"
            disabled={busy}
            onPress={() =>
              void runAction(async () => {
                await markViewed({});
                const fresh = await fetchState({});
                setLiveState(fresh);
                return "已更新「上次查看」水位，下次仅汇总新变化。";
              })
            }
          >
            <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>
              标记已看
            </Text>
          </Pressable>
        </View>

        {showNormalChanges ? (
          <View style={{ gap: 6 }}>
            {briefing.normalChangedMatters.length === 0 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                暂无其他事项变化。
              </Text>
            ) : (
              briefing.normalChangedMatters.map((m) => (
                <View
                  key={m.matterId}
                  style={{
                    padding: 8,
                    borderRadius: 7,
                    backgroundColor: colors.surface0,
                    gap: 3,
                  }}
                >
                  <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>
                    {`${m.shortTitle} · ${m.stageLabel}`}
                  </Text>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                    {`已完成：${m.completedSummary}｜下一步：${m.nextStep}｜更新：${m.updatedAt}`}
                  </Text>
                </View>
              ))
            )}
          </View>
        ) : null}
      </View>

      {notice ? (
        <Text testID={`yuguang-watch-notice-${card.cardId}`} style={{ color: colors.accent, fontSize: 12 }}>
          {notice}
        </Text>
      ) : null}
    </View>
  );
}
