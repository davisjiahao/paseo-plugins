import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import {
  askFollowUpRpc,
  consumeFocusAckRpc,
  executeMatterActionRpc,
  getLabStateRpc,
  labStateSubscription,
  updateMatterActionRpc,
  upsertStandingRuleRpc,
} from "../shared/contracts";
import {
  assistantLabCardDataSchema,
  buildBindingScopeKey,
  buildCardInputDraftKey,
  buildHandlerKey,
  getEffectiveMatterLatestVersion,
  isCardBoundToCurrentBinding,
  omitDraftKey,
  resolveBindingHandlerKey,
  type AssistantLabCardData,
  type LabPublicState,
  type MatterStatus,
  type V1ActionKind,
} from "../shared/types";
import {
  buildV1MatterDraftKey,
  resolveV1CardActions,
  resolveV1StatusBadge,
} from "./action-card-model";
import {
  matchesFocusTarget,
  notificationFocusStore,
  selectLatestFocusTarget,
  type FocusedMatterNotification,
} from "./notification-focus";
import { scrollCardIntoViewIfWeb } from "./web";

function resolveStatusBadge(
  status: MatterStatus | null,
  card: AssistantLabCardData,
  colors: PluginTimelineItemProps["theme"]["colors"],
): { label: string; color: string } {
  if (status === "dismissed") {
    return { label: "已忽略 · 不再打扰", color: colors.foregroundMuted };
  }
  if (status === "followed_up" || card.evidenceVersion >= 2) {
    return { label: "跟进有了结果", color: colors.statusSuccess };
  }
  if (status === "watching") {
    return { label: "等发布 · 已开启跟进", color: colors.accent };
  }
  return { label: card.eyebrow || "新发现", color: colors.statusWarning };
}

export function MatterTimelineCard(
  props: PluginTimelineItemProps<AssistantLabCardData>,
) {
  const card = useMemo(() => {
    const parsed = assistantLabCardDataSchema.safeParse(props.item.data);
    return parsed.success ? parsed.data : null;
  }, [props.item.data]);

  const fetchState = useRpc(getLabStateRpc);
  const runAction = useRpc(updateMatterActionRpc);
  const runAsk = useRpc(askFollowUpRpc);
  const runV1Action = useRpc(executeMatterActionRpc);
  const runUpsertRule = useRpc(upsertStandingRuleRpc);
  const consumeFocus = useRpc(consumeFocusAckRpc);

  const [labState, setLabState] = useState<LabPublicState | null>(null);
  const applyLatestLabState = (next: LabPublicState) => {
    setLabState((prev) =>
      !prev || next.bindingGeneration >= prev.bindingGeneration ? next : prev,
    );
  };
  useSubscription(labStateSubscription, { agentId: props.agentId }, (event) => {
    applyLatestLabState(event);
  });
  const [localFocus, setLocalFocus] = useState<FocusedMatterNotification | null>(() =>
    notificationFocusStore.get(),
  );
  const [showEvidence, setShowEvidence] = useState(false);
  const [showSteps, setShowSteps] = useState(false);
  const [showRulePanel, setShowRulePanel] = useState(false);
  const [editingDraft, setEditingDraft] = useState(false);
  const [v1Drafts, setV1Drafts] = useState<Record<string, string>>({});
  const [ruleScopeInput, setRuleScopeInput] = useState<string>("");
  const [askBoxOpenKey, setAskBoxOpenKey] = useState<string | null>(null);
  const [askDrafts, setAskDrafts] = useState<Record<string, string>>({});
  const [feedbackBanner, setFeedbackBanner] = useState<{
    scopeKey: string;
    tone: "info" | "success" | "warn";
    text: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void fetchState({ agentId: props.agentId })
      .then((res) => {
        if (active) applyLatestLabState(res);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [fetchState, props.agentId]);

  useEffect(() => {
    return notificationFocusStore.subscribe((next) => {
      setLocalFocus(next);
    });
  }, []);

  // 按 host + agentId + handlerKey + bindingGeneration 严格隔离输入：
  // 同 agentId 切换 Provider 或 A→B→A 切回时，立即清空草稿、关闭旧预览面板并清除旧提示
  const bindingScopeKey = buildBindingScopeKey(labState);
  const draftKey = card ? buildCardInputDraftKey(bindingScopeKey, card) : "";
  const v1DraftKey = card
    ? buildV1MatterDraftKey(bindingScopeKey, card.matterId, card.evidenceVersion)
    : "";
  useEffect(() => {
    setAskDrafts({});
    setV1Drafts({});
    setEditingDraft(false);
    setAskBoxOpenKey(null);
    setFeedbackBanner(null);
  }, [props.agentId, bindingScopeKey]);

  // 严格按最新一次点击 + hostId + agentId + cardId 精准匹配，绝不用 matterId 命中双卡或允许旧回执双目标高亮
  const activeFocusTarget = selectLatestFocusTarget(
    localFocus,
    labState?.focusedTarget ?? null,
  );
  const isFocused = Boolean(card && matchesFocusTarget(card, activeFocusTarget));
  const activeFocusId = isFocused && activeFocusTarget ? activeFocusTarget.focusId : null;
  const activeFocusConsumed = Boolean(activeFocusTarget?.consumed);

  // 单次通知点击仅消费滚动一次并持久化消费标记：刷新/卸载重建/流式回复/状态推送绝不重复拉动滚动位置
  useEffect(() => {
    if (!card || !activeFocusId || activeFocusConsumed) return;
    if (notificationFocusStore.tryConsumeScroll(activeFocusId, card)) {
      notificationFocusStore.markConsumed(activeFocusId);
      scrollCardIntoViewIfWeb(card.cardId);
      void consumeFocus({
        focusId: activeFocusId,
        hostId: card.hostId,
        agentId: card.agentId,
        matterId: card.matterId,
        cardId: card.cardId,
        evidenceVersion: card.evidenceVersion,
      }).catch(() => undefined);
    }
  }, [activeFocusId, activeFocusConsumed, card, consumeFocus]);

  const colors = props.theme.colors;
  const themeFontSize = (
    props.theme as { fontSize?: { base?: number; sm?: number } }
  ).fontSize;
  const fontBase = themeFontSize?.base ?? 14;
  const fontSm = themeFontSize?.sm ?? 12;

  const styles = useMemo(
    () => ({
      card: {
        borderWidth: isFocused ? 2 : 1,
        borderColor: isFocused ? colors.accent : colors.border,
        borderLeftWidth: 4,
        borderLeftColor: colors.accent,
        borderRadius: 12,
        backgroundColor: colors.surface1,
        padding: props.layout.compact ? 12 : 16,
        marginVertical: 6,
        gap: 10,
      },
      headerRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      headerLeft: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flexShrink: 1,
      },
      brandText: {
        color: colors.foreground,
        fontSize: fontSm,
        fontWeight: "700" as const,
      },
      badge: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
      badgeText: {
        fontSize: 11,
        fontWeight: "600" as const,
      },
      demoBar: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: colors.surface2,
        borderWidth: 1,
        borderColor: colors.border,
      },
      demoText: {
        color: colors.foregroundMuted,
        fontSize: 11,
        flex: 1,
      },
      title: {
        color: colors.foreground,
        fontSize: fontBase + 2,
        fontWeight: "700" as const,
        lineHeight: 22,
      },
      sectionBox: {
        padding: 10,
        borderRadius: 8,
        backgroundColor: colors.surface0,
        borderWidth: 1,
        borderColor: colors.border,
        gap: 4,
      },
      sectionLabel: {
        color: colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "700" as const,
      },
      bodyText: {
        color: colors.foreground,
        fontSize: fontSm + 1,
        lineHeight: 19,
      },
      mutedText: {
        color: colors.foregroundMuted,
        fontSize: fontSm,
        lineHeight: 17,
      },
      stepsRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 6,
      },
      stepChip: {
        paddingHorizontal: 8,
        paddingVertical: 5,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
      actionsRow: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 8,
        marginTop: 2,
      },
      primaryButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 8,
        backgroundColor: colors.accent,
      },
      primaryButtonText: {
        color: colors.surface0,
        fontSize: fontSm,
        fontWeight: "600" as const,
      },
      secondaryButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 5,
        paddingHorizontal: 11,
        paddingVertical: 7,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
      secondaryButtonText: {
        color: colors.foreground,
        fontSize: fontSm,
        fontWeight: "500" as const,
      },
      evidenceCard: {
        padding: 10,
        borderRadius: 8,
        backgroundColor: colors.surface2,
        borderWidth: 1,
        borderColor: colors.border,
        gap: 4,
      },
      askPanel: {
        padding: 12,
        borderRadius: 10,
        backgroundColor: colors.surface0,
        borderWidth: 1,
        borderColor: colors.accent,
        gap: 8,
      },
      input: {
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: colors.foreground,
        backgroundColor: colors.surface1,
        fontSize: fontSm + 1,
      },
      banner: {
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
    }),
    [colors, fontBase, fontSm, isFocused, props.layout.compact],
  );

  if (!card) return null;

  const isCardCurrentBinding = isCardBoundToCurrentBinding(card, labState);
  const activeHandlerKey = labState?.binding
    ? resolveBindingHandlerKey(labState.binding)
    : null;
  const matterRecord = isCardCurrentBinding
    ? (labState?.matters.find(
        (m) =>
          m.hostId === card.hostId &&
          m.agentId === props.agentId &&
          m.matterId === card.matterId,
      ) ?? null)
    : null;
  const continuableRecord =
    labState?.continuableMatters.find((cm) => cm.matterId === card.matterId) ??
    null;
  const authRecord =
    isCardCurrentBinding && activeHandlerKey
      ? (labState?.authorizations.find((a) => {
          if (
            a.hostId !== card.hostId ||
            a.agentId !== props.agentId ||
            a.matterId !== card.matterId
          ) {
            return false;
          }
          const authHandlerKey =
            a.handlerKey?.trim() || buildHandlerKey({ provider: a.provider });
          return authHandlerKey === activeHandlerKey;
        }) ?? null)
      : null;
  const currentStatus: MatterStatus | null = matterRecord?.status ?? null;
  const v1Matter = isCardCurrentBinding
    ? (labState?.v1Matters?.find(
        (m) =>
          m.hostId === card.hostId &&
          m.agentId === props.agentId &&
          m.matterId === card.matterId,
      ) ?? null)
    : null;
  const activeStandingRule = isCardCurrentBinding
    ? (labState?.standingRules?.find(
        (r) =>
          r.hostId === card.hostId &&
          r.agentId === props.agentId &&
          r.scopeProject === card.projectLabel,
      ) ?? null)
    : null;
  const v1Actions = resolveV1CardActions(v1Matter, card);
  const v1Badge = card.v1 ? resolveV1StatusBadge(v1Matter?.actionState ?? null, card) : null;
  const badge = v1Badge
    ? {
        label: v1Badge.label,
        color:
          v1Badge.tone === "success"
            ? colors.statusSuccess
            : v1Badge.tone === "warn"
              ? colors.statusWarning
              : v1Badge.tone === "info"
                ? colors.accent
                : colors.foregroundMuted,
      }
    : resolveStatusBadge(currentStatus, card, colors);
  const currentV1Draft =
    v1DraftKey && v1DraftKey in v1Drafts
      ? v1Drafts[v1DraftKey]
      : (v1Matter?.preparedDraft ?? card.v1?.initialDraft ?? "");
  const isDismissed = currentStatus === "dismissed";
  const isWatching = currentStatus === "watching";
  const isFollowedUp = currentStatus === "followed_up";
  const isEnabled = Boolean(labState?.enabled);
  const isBoundHere = Boolean(
    isCardCurrentBinding && labState?.binding?.agentId === props.agentId,
  );
  const hasEvidence = card.evidenceItems.length > 0;
  const effectiveLatestVersion = getEffectiveMatterLatestVersion(
    matterRecord,
    continuableRecord,
  );
  const isLatestVersion =
    effectiveLatestVersion === 0 || effectiveLatestVersion === card.evidenceVersion;
  const showAskBox = Boolean(draftKey) && askBoxOpenKey === draftKey;
  const askQuestion = draftKey ? (askDrafts[draftKey] ?? "") : "";
  const activeFeedbackBanner =
    feedbackBanner && feedbackBanner.scopeKey === draftKey
      ? feedbackBanner
      : null;

  async function handleMatterAction(action: "watch_release" | "dismiss") {
    if (!card || busy) return;
    const submittedDraftKey = draftKey;
    setBusy(true);
    try {
      const res = await runAction({
        agentId: props.agentId,
        matterId: card.matterId,
        action,
      });
      applyLatestLabState(res.state);
      setFeedbackBanner({
        scopeKey: submittedDraftKey,
        tone: res.ok ? "success" : "warn",
        text: res.message,
      });
    } catch (err) {
      setFeedbackBanner({
        scopeKey: submittedDraftKey,
        tone: "warn",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleV1Execute(actionKind: V1ActionKind) {
    if (!card || !card.v1 || busy) return;
    const submittedDraftKey = draftKey;
    setBusy(true);
    try {
      const opId = `ui-${card.matterId}-v${card.evidenceVersion}-${actionKind}-${Date.now()}`;
      const res = await runV1Action({
        agentId: props.agentId,
        matterId: card.matterId,
        evidenceVersion: card.evidenceVersion,
        expectedBindingGeneration: labState?.bindingGeneration,
        actionKind,
        target: v1Matter?.targetLabel || card.v1.targetLabel,
        draftBody: currentV1Draft,
        operationId: opId,
      });
      applyLatestLabState(res.state);
      if (actionKind === "retest_and_reply" && res.status === "waiting_feedback") {
        setEditingDraft(false);
      }
      setFeedbackBanner({
        scopeKey: submittedDraftKey,
        tone:
          res.status.startsWith("blocked_") ||
          res.status === "failed" ||
          res.status === "uncertain"
            ? "warn"
            : "success",
        text: res.message,
      });
    } catch (err) {
      setFeedbackBanner({
        scopeKey: submittedDraftKey,
        tone: "warn",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleStandingRuleStatus(
    nextStatus: "active" | "paused" | "revoked",
  ) {
    if (!card || busy) return;
    const submittedDraftKey = draftKey;
    setBusy(true);
    try {
      const scopeProject = (ruleScopeInput.trim() || card.projectLabel).trim();
      const res = await runUpsertRule({
        agentId: props.agentId,
        ruleId: activeStandingRule?.ruleId,
        scopeProject,
        triggerCondition: "ga_release_matching_issue",
        allowedActions: ["pdf_blank_page_retest", "prepare_reply_draft"],
        stopConditions: ["复测失败即止步", "用户暂停或撤销", "切换助手或停用自动失效"],
        status: nextStatus,
        description: `${scopeProject} 发正式版时自动复测脱敏样本并拟稿（不包含自动发信）`,
        expectedBindingGeneration: labState?.bindingGeneration,
      });
      applyLatestLabState(res.state);
      setFeedbackBanner({
        scopeKey: submittedDraftKey,
        tone: res.ok ? "success" : "warn",
        text: res.message,
      });
    } catch (err) {
      setFeedbackBanner({
        scopeKey: submittedDraftKey,
        tone: "warn",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleAskConfirm(confirmed: boolean) {
    if (!card || busy) return;
    const submittedDraftKey = draftKey;
    const submittedQuestion = askQuestion.trim() || undefined;
    const submittedGen = labState?.bindingGeneration;
    setBusy(true);
    try {
      const res = await runAsk({
        agentId: props.agentId,
        matterId: card.matterId,
        evidenceVersion: card.evidenceVersion,
        confirmed,
        userQuestion: submittedQuestion,
        expectedBindingGeneration: submittedGen,
        cardId: card.cardId,
      });
      applyLatestLabState(res.state);
      if (res.status === "sent") {
        setAskDrafts((prev) => omitDraftKey(prev, submittedDraftKey));
        setAskBoxOpenKey((prev) => (prev === submittedDraftKey ? null : prev));
        setFeedbackBanner({
          scopeKey: submittedDraftKey,
          tone: "success",
          text: res.message,
        });
      } else {
        setFeedbackBanner({
          scopeKey: submittedDraftKey,
          tone: "warn",
          text: res.message,
        });
        if (!confirmed) {
          setAskBoxOpenKey((prev) => (prev === submittedDraftKey ? null : prev));
        }
      }
    } catch (err) {
      setFeedbackBanner({
        scopeKey: submittedDraftKey,
        tone: "warn",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <View testID={`yuguang-card-${card.cardId}`} style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.headerLeft}>
          <Icon name="Sparkles" size={14} color={colors.accent} />
          <Text style={styles.brandText}>
            {`余光 P0 · ${card.projectLabel} ${card.issueRef}`}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {isFocused ? (
            <View
              testID={`yuguang-focused-${card.cardId}`}
              style={[styles.badge, { borderColor: colors.accent }]}
            >
              <Text style={[styles.badgeText, { color: colors.accent }]}>
                已定位到对应事项
              </Text>
            </View>
          ) : null}
          <View style={styles.badge}>
            <Text style={[styles.badgeText, { color: badge.color }]}>
              {badge.label}
            </Text>
          </View>
          <View style={styles.badge}>
            <Text style={[styles.badgeText, { color: colors.foregroundMuted }]}>
              {`v${card.evidenceVersion}`}
            </Text>
          </View>
        </View>
      </View>

      <View style={styles.demoBar}>
        <Icon name="ShieldAlert" size={13} color={colors.foregroundMuted} />
        <Text style={styles.demoText}>{card.demoNotice}</Text>
      </View>

      <Text style={styles.title}>{card.title}</Text>

      {card.v1 ? (
        <View style={{ gap: 8 }}>
          <View style={styles.sectionBox}>
            <Text style={styles.sectionLabel}>变化与影响</Text>
            <Text style={styles.bodyText}>{card.v1.changeSummary}</Text>
            <Text style={styles.mutedText}>{card.v1.impactSummary}</Text>
          </View>

          <View style={styles.sectionBox}>
            <Text style={styles.sectionLabel}>已准备与将要操作的范围</Text>
            <Text style={styles.bodyText}>{card.v1.preparedSummary}</Text>
            <Text style={styles.mutedText}>{`操作对象：${v1Matter?.targetLabel || card.v1.targetLabel}`}</Text>
            <Text style={styles.mutedText}>{`执行条件：${card.v1.conditionSummary}`}</Text>
            {v1Matter?.lastStatusMessage ? (
              <Text style={{ color: colors.accent, fontSize: fontSm, fontWeight: "600" }}>
                {v1Matter.lastStatusMessage}
              </Text>
            ) : null}
          </View>

          {v1Actions?.allowEditDraft ? (
            <View style={styles.sectionBox}>
              <Text style={styles.sectionLabel}>回信预览（仅写入隔离测试发件箱）</Text>
              {editingDraft ? (
                <TextInput
                  key={v1DraftKey}
                  testID={`yuguang-v1-draft-input-${card.cardId}`}
                  accessibilityLabel="编辑回信草稿"
                  multiline
                  value={currentV1Draft}
                  onChangeText={(text) =>
                    setV1Drafts((prev) => ({ ...prev, [v1DraftKey]: text }))
                  }
                  placeholder="请输入要写入隔离测试发件箱的正文（空白不会投递）"
                  placeholderTextColor={colors.foregroundMuted}
                  style={styles.input}
                />
              ) : (
                <Text style={styles.bodyText}>
                  {currentV1Draft.trim() || "（草稿为空，请点击「改一下」补充正文）"}
                </Text>
              )}
            </View>
          ) : null}

          {v1Actions ? (
            <View style={styles.actionsRow}>
              <Pressable
                testID={`yuguang-v1-primary-${card.cardId}`}
                accessibilityRole="button"
                accessibilityLabel={v1Actions.primaryLabel}
                disabled={
                  busy ||
                  !isEnabled ||
                  !isBoundHere ||
                  (v1Actions.primaryKind === "retest_and_reply" &&
                    currentV1Draft.trim().length === 0)
                }
                style={styles.primaryButton}
                onPress={() => void handleV1Execute(v1Actions.primaryKind)}
              >
                <Icon name="Play" size={13} color={colors.surface0} />
                <Text style={styles.primaryButtonText}>{v1Actions.primaryLabel}</Text>
              </Pressable>

              {v1Actions.allowEditDraft ? (
                <Pressable
                  testID={`yuguang-v1-edit-${card.cardId}`}
                  accessibilityRole="button"
                  accessibilityLabel={editingDraft ? "看预览" : "改一下"}
                  disabled={busy}
                  style={styles.secondaryButton}
                  onPress={() => setEditingDraft((v) => !v)}
                >
                  <Text style={styles.secondaryButtonText}>
                    {editingDraft ? "看预览" : "改一下"}
                  </Text>
                </Pressable>
              ) : null}

              {v1Actions.secondaryKind && v1Actions.secondaryLabel ? (
                <Pressable
                  testID={`yuguang-v1-secondary-${card.cardId}`}
                  accessibilityRole="button"
                  accessibilityLabel={v1Actions.secondaryLabel}
                  disabled={busy || !isEnabled || !isBoundHere}
                  style={styles.secondaryButton}
                  onPress={() => void handleV1Execute(v1Actions.secondaryKind!)}
                >
                  <Text style={styles.secondaryButtonText}>
                    {v1Actions.secondaryLabel}
                  </Text>
                </Pressable>
              ) : null}

              {v1Actions.allowDefer ? (
                <Pressable
                  testID={`yuguang-v1-defer-${card.cardId}`}
                  accessibilityRole="button"
                  accessibilityLabel="稍后"
                  disabled={busy || !isEnabled || !isBoundHere}
                  style={styles.secondaryButton}
                  onPress={() => void handleV1Execute("defer")}
                >
                  <Text style={styles.secondaryButtonText}>稍后</Text>
                </Pressable>
              ) : null}

              {(v1Matter?.steps.length ?? 0) > 0 ? (
                <Pressable
                  testID={`yuguang-v1-steps-toggle-${card.cardId}`}
                  accessibilityRole="button"
                  accessibilityLabel="查看办理记录"
                  style={styles.secondaryButton}
                  onPress={() => setShowSteps((v) => !v)}
                >
                  <Text style={styles.secondaryButtonText}>
                    {showSteps
                      ? "收起办理记录"
                      : `查看办理记录 (${v1Matter?.steps.length ?? 0})`}
                  </Text>
                </Pressable>
              ) : null}

              {v1Actions.showStandingRulePanel ? (
                <Pressable
                  testID={`yuguang-v1-rule-toggle-${card.cardId}`}
                  accessibilityRole="button"
                  accessibilityLabel="以后少一步"
                  style={styles.secondaryButton}
                  onPress={() => setShowRulePanel((v) => !v)}
                >
                  <Text style={styles.secondaryButtonText}>
                    {showRulePanel ? "收起以后委托" : "以后少一步"}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {showSteps && v1Matter && v1Matter.steps.length > 0 ? (
            <View testID={`yuguang-v1-steps-${card.cardId}`} style={{ gap: 6 }}>
              {v1Matter.steps.map((step) => (
                <View key={step.id} style={styles.evidenceCard}>
                  <Text style={{ color: colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                    {`[${step.status}] ${step.title}`}
                  </Text>
                  <Text style={styles.mutedText}>{step.detail}</Text>
                </View>
              ))}
              {v1Matter.artifacts.map((art) => (
                <View key={art.id} style={styles.evidenceCard}>
                  <Text style={{ color: colors.accent, fontSize: 11, fontWeight: "600" }}>
                    {`隔离产物 · ${art.label} (${art.relativePath})`}
                  </Text>
                  {art.previewText ? (
                    <Text style={styles.mutedText}>{art.previewText}</Text>
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}

          {showRulePanel ? (
            <View testID={`yuguang-v1-rule-panel-${card.cardId}`} style={styles.askPanel}>
              <Text style={styles.sectionLabel}>以后少一步 · 可撤销长期委托（默认关闭）</Text>
              <Text style={styles.mutedText}>
                仅在指定项目发布正式版时自动复测脱敏样本并拟稿；绝不继承一次性投递权，不包含自动发信，可随时暂停或撤销。
              </Text>
              <TextInput
                accessibilityLabel="长期委托适用项目范围"
                value={ruleScopeInput || card.projectLabel}
                onChangeText={setRuleScopeInput}
                placeholder="适用项目名称"
                placeholderTextColor={colors.foregroundMuted}
                style={styles.input}
              />
              <Text style={styles.mutedText}>
                {`当前状态：${activeStandingRule ? activeStandingRule.status : "未开启（默认）"}`}
              </Text>
              <View style={styles.actionsRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="开启长期复测拟稿"
                  disabled={busy || !isEnabled || !isBoundHere}
                  style={styles.primaryButton}
                  onPress={() => void handleStandingRuleStatus("active")}
                >
                  <Text style={styles.primaryButtonText}>开启自动复测并拟稿</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="暂停长期委托"
                  disabled={busy || !activeStandingRule}
                  style={styles.secondaryButton}
                  onPress={() => void handleStandingRuleStatus("paused")}
                >
                  <Text style={styles.secondaryButtonText}>暂停</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="撤销长期委托"
                  disabled={busy || !activeStandingRule}
                  style={styles.secondaryButton}
                  onPress={() => void handleStandingRuleStatus("revoked")}
                >
                  <Text style={styles.secondaryButtonText}>撤销</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={styles.sectionBox}>
        <Text style={styles.sectionLabel}>事实（可核对）</Text>
        {card.facts.map((fact, idx) => (
          <Text key={idx} style={styles.bodyText}>
            {`• ${fact}`}
          </Text>
        ))}
        <Text style={styles.mutedText}>{card.analysisOrigin}</Text>
      </View>

      <View style={styles.sectionBox}>
        <Text style={styles.sectionLabel}>建议</Text>
        <Text style={styles.bodyText}>{card.suggestion}</Text>
      </View>

      <View style={styles.sectionBox}>
        <Text style={styles.sectionLabel}>为何此刻提醒</Text>
        <Text style={styles.bodyText}>{card.whyNow}</Text>
      </View>

      <View style={styles.stepsRow}>
        {card.timelineSteps.map((step, idx) => (
          <View
            key={`${step.label}-${idx}`}
            style={[
              styles.stepChip,
              step.state === "highlight"
                ? { borderColor: colors.accent }
                : undefined,
            ]}
          >
            <Text
              style={{
                color:
                  step.state === "highlight"
                    ? colors.accent
                    : colors.foreground,
                fontSize: 11,
                fontWeight: "600",
              }}
            >
              {step.label}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 10 }}>
              {step.time}
            </Text>
          </View>
        ))}
      </View>

      <View style={styles.actionsRow}>
        <Pressable
          testID={`yuguang-btn-evidence-${card.cardId}`}
          accessibilityRole="button"
          accessibilityLabel={showEvidence ? "收起依据" : "查看依据"}
          style={styles.secondaryButton}
          onPress={() => setShowEvidence((v) => !v)}
        >
          <Icon name="FileText" size={13} color={colors.foreground} />
          <Text style={styles.secondaryButtonText}>
            {showEvidence
              ? "收起依据"
              : `查看依据 (${card.evidenceItems.length})`}
          </Text>
        </Pressable>

        {card.evidenceVersion === 1 && !isFollowedUp && !isDismissed ? (
          <Pressable
            testID={`yuguang-btn-watch-${card.cardId}`}
            accessibilityRole="button"
            accessibilityLabel={isWatching ? "已开启发布提醒" : "发布时提醒我"}
            disabled={busy || isWatching}
            style={isWatching ? styles.secondaryButton : styles.primaryButton}
            onPress={() => void handleMatterAction("watch_release")}
          >
            <Icon
              name="Bell"
              size={13}
              color={isWatching ? colors.accent : colors.surface0}
            />
            <Text
              style={
                isWatching
                  ? [styles.secondaryButtonText, { color: colors.accent }]
                  : styles.primaryButtonText
              }
            >
              {isWatching ? "等发布 · 已开启提醒" : "发布时提醒我"}
            </Text>
          </Pressable>
        ) : null}

        <Pressable
          testID={`yuguang-btn-ask-${card.cardId}`}
          accessibilityRole="button"
          accessibilityLabel="就此追问"
          disabled={busy || !isLatestVersion || !isEnabled}
          style={styles.secondaryButton}
          onPress={() =>
            setAskBoxOpenKey((prev) => (prev === draftKey ? null : draftKey))
          }
        >
          <Icon name="MessageSquare" size={13} color={colors.accent} />
          <Text style={[styles.secondaryButtonText, { color: colors.accent }]}>
            {showAskBox ? "收起追问授权" : "就此追问"}
          </Text>
        </Pressable>

        {!isDismissed ? (
          <Pressable
            testID={`yuguang-btn-dismiss-${card.cardId}`}
            accessibilityRole="button"
            accessibilityLabel="忽略此事项"
            disabled={busy}
            style={styles.secondaryButton}
            onPress={() => void handleMatterAction("dismiss")}
          >
            <Icon name="X" size={13} color={colors.foregroundMuted} />
            <Text
              style={[
                styles.secondaryButtonText,
                { color: colors.foregroundMuted },
              ]}
            >
              忽略
            </Text>
          </Pressable>
        ) : null}
      </View>

      {showEvidence ? (
        <View testID={`yuguang-evidence-panel-${card.cardId}`} style={{ gap: 6 }}>
          {hasEvidence ? (
            card.evidenceItems.map((ev) => (
              <View key={ev.id} style={styles.evidenceCard}>
                <Text
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: 11,
                    fontWeight: "600",
                  }}
                >
                  {`${ev.sourceLabel} · ${ev.timestampLabel}`}
                </Text>
                <Text
                  style={{
                    color: colors.foreground,
                    fontSize: fontSm,
                    fontWeight: "600",
                  }}
                >
                  {ev.title}
                </Text>
                <Text style={styles.bodyText}>{ev.quote}</Text>
              </View>
            ))
          ) : (
            <View style={styles.evidenceCard}>
              <Text style={styles.bodyText}>
                当前卡片缺少可核验依据（演示缺证据场景）：追问将会被安全拦截降级。
              </Text>
            </View>
          )}
        </View>
      ) : null}

      {showAskBox ? (
        <View testID={`yuguang-ask-panel-${card.cardId}`} style={styles.askPanel}>
          <Text style={styles.sectionLabel}>
            显式授权确认（仅传递当前事项最小摘要）
          </Text>
          <Text style={styles.mutedText}>
            以下摘要将仅发送给当前绑定会话，不含原始邮件全文、人名或历史草稿；不自动发信。
          </Text>
          <View style={styles.evidenceCard}>
            <Text style={styles.bodyText}>{card.authorizedSummary}</Text>
          </View>
          {!isEnabled ? (
            <Text style={{ color: colors.statusDanger, fontSize: fontSm }}>
              实验插件当前已停用，禁止发送追问或授予授权。
            </Text>
          ) : null}
          {!isBoundHere ? (
            <Text style={{ color: colors.statusDanger, fontSize: fontSm }}>
              {labState?.binding?.agentId === props.agentId
                ? "当前卡片来自旧绑定/旧处理者代次，请经由「余光实验」续办入口重新确认授权后再追问。"
                : "当前会话不是已绑定的实验助手，请先通过「余光实验」重新绑定后再授权追问。"}
            </Text>
          ) : null}
          {!hasEvidence ? (
            <Text style={{ color: colors.statusWarning, fontSize: fontSm }}>
              警告：该事项缺少可核验依据，确认后将触发安全降级且不会发送消息。
            </Text>
          ) : null}
          <TextInput
            key={draftKey}
            testID={`yuguang-ask-input-${card.cardId}`}
            accessibilityLabel="补充追问问题"
            placeholder="可选：补充追问问题（不覆盖下方主聊天输入框草稿）"
            placeholderTextColor={colors.foregroundMuted}
            value={askQuestion}
            onChangeText={(text) =>
              setAskDrafts((prev) => ({ ...prev, [draftKey]: text }))
            }
            style={styles.input}
          />
          <View style={styles.actionsRow}>
            <Pressable
              testID={`yuguang-ask-confirm-${card.cardId}`}
              accessibilityRole="button"
              accessibilityLabel="确认授权并追问"
              disabled={busy || !isEnabled || !isLatestVersion || !isBoundHere}
              style={styles.primaryButton}
              onPress={() => void handleAskConfirm(true)}
            >
              <Text style={styles.primaryButtonText}>确认授权并追问</Text>
            </Pressable>
            <Pressable
              testID={`yuguang-ask-decline-${card.cardId}`}
              accessibilityRole="button"
              accessibilityLabel="拒绝授权不发送"
              disabled={busy}
              style={styles.secondaryButton}
              onPress={() => void handleAskConfirm(false)}
            >
              <Text style={styles.secondaryButtonText}>拒绝（不发送）</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {authRecord && authRecord.askCount > 0 ? (
        <Text style={styles.mutedText}>
          {`本助手已针对此事项授权追问 ${authRecord.askCount} 次（版本 v${authRecord.evidenceVersion}，状态：${authRecord.authorized ? "有效" : "需重新确认"}）`}
        </Text>
      ) : null}

      {activeFeedbackBanner ? (
        <View testID={`yuguang-feedback-${card.cardId}`} style={styles.banner}>
          <Text
            style={{
              color:
                activeFeedbackBanner.tone === "warn"
                  ? colors.statusWarning
                  : activeFeedbackBanner.tone === "success"
                    ? colors.statusSuccess
                    : colors.foreground,
              fontSize: fontSm,
            }}
          >
            {activeFeedbackBanner.text}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
