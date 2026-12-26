import crypto from "node:crypto";
import fs from "node:fs";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import {
  ASSISTANT_LAB_CARD_KIND,
  ASSISTANT_LAB_CARD_VERSION,
  buildDeliveryDedupKey,
  buildHandlerMatterScopeKey,
  buildOperationIdempotencyKey,
  buildReminderIdempotencyKey,
  resolveBindingHandlerKey,
  type AssistantLabCardData,
  type AuditEntry,
  type LabPublicState,
  type MatterRecord,
  type NormalizedSignal,
  type StandingRule,
  type StandingRuleAllowedAction,
  type V1ActionKind,
  type V1MatterState,
  type YuguangSidebarSummary,
} from "../shared/types";
import type { ActionToolRegistry } from "./action-tools";
import { sha256Text } from "./action-tools";
import type { MatterAnalyzer } from "./analyzer";
import type { IncrementalSourceAdapter } from "./sources";
import type { AssistantLabStore, PersistedLabState } from "./store";
import {
  buildYuguangSidebarSummary,
  resolveSidebarSummaryFilePath,
  writeYuguangSidebarSummarySnapshot,
} from "./summary-publisher";

export interface V1CoordinatorHostBridge {
  getHostId(): string;
  now(): Date;
  enqueueMatter<T>(matterId: string, fn: () => Promise<T>): Promise<T>;
  getPaseo(): {
    readonly agents: {
      ref(agentId: string): {
        readonly timeline: {
          append(item: {
            type: "plugin";
            id: string;
            kind: string;
            version: number;
            data: Record<string, unknown>;
          }): Promise<{ seq: number; epoch: string }>;
        };
      };
    };
  } | null;
  verifyCurrentBindingLive(agentId: string): Promise<boolean>;
  getPublicState(filterAgentId?: string): LabPublicState;
  emitChange(): LabPublicState;
  pushAudit(log: AuditEntry[], entry: Omit<AuditEntry, "id">): void;
}

export interface PollIncrementalSourceResult {
  readonly ingestedSignalCount: number;
  readonly suppressedNoiseCount: number;
  readonly deliveredCards: string[];
  readonly autoPreparedMatters: string[];
  readonly skippedEntries: Array<{ readonly ref: string; readonly reason: string }>;
  readonly state: LabPublicState;
}

export interface ExecuteMatterActionInput {
  readonly agentId: string;
  readonly matterId: string;
  readonly evidenceVersion: number;
  readonly expectedBindingGeneration?: number;
  readonly actionKind: V1ActionKind;
  readonly target: string;
  readonly draftBody?: string;
  readonly expiresAt?: string;
  readonly operationId: string;
  readonly retestFixtureVariant?: "fixed" | "still_blank";
  readonly outboxReceiptMode?:
    | "normal"
    | "unknown_after_write"
    | "unknown_without_write";
}

export interface ExecuteMatterActionResult {
  readonly status:
    | "waiting_feedback"
    | "tested_only"
    | "deferred"
    | "ready"
    | "failed"
    | "uncertain"
    | "handled_manually"
    | "investigating"
    | "stopped"
    | "prefilled_missing_info"
    | "manual_takeover"
    | "mockup_ready"
    | "brief_ready"
    | "parked"
    | "handoff_ready"
    | "deduplicated"
    | "blocked_disabled"
    | "blocked_unbound"
    | "blocked_stale_state"
    | "blocked_stale_evidence"
    | "blocked_expired_grant"
    | "blocked_empty_draft"
    | "blocked_uncertain_receipt";
  readonly message: string;
  readonly retestPassed: boolean | null;
  readonly readBackVerified: boolean;
  readonly retestArtifactPath: string | null;
  readonly outboxPath: string | null;
  readonly artifactPath: string | null;
  readonly singleQuestion: string | null;
  readonly state: LabPublicState;
}

export interface UpsertStandingRuleInput {
  readonly agentId: string;
  readonly ruleId?: string;
  readonly scopeProject: string;
  readonly triggerCondition?: "ga_release_matching_issue";
  readonly allowedActions: ReadonlyArray<StandingRuleAllowedAction>;
  readonly stopConditions: ReadonlyArray<string>;
  readonly status: "draft" | "active" | "paused" | "revoked";
  readonly description: string;
  readonly expectedBindingGeneration?: number;
}

export interface UpsertStandingRuleResult {
  readonly ok: boolean;
  readonly message: string;
  readonly rule: StandingRule | null;
  readonly state: LabPublicState;
}

export interface DueCheckResult {
  readonly checkedCount: number;
  readonly remindedCount: number;
  readonly state: LabPublicState;
}

/** 计算「明早 10:00 (+08:00)」到期时间戳，确保跟进提醒定时可预测且可复现 */
function computeNextMorning10AmUtcIso(now: Date): string {
  const offsetMs = 8 * 60 * 60 * 1000;
  const local = new Date(now.getTime() + offsetMs);
  const nextDayLocalUtc = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate() + 1,
    10,
    0,
    0,
    0,
  );
  return new Date(nextDayLocalUtc - offsetMs).toISOString();
}

export class V1ActionCoordinator {
  private readonly store: AssistantLabStore;
  private readonly host: V1CoordinatorHostBridge;
  private readonly notifications: Pick<PluginNotifications, "send"> | null;
  private readonly analyzer: MatterAnalyzer;
  private readonly actionTools: ActionToolRegistry;
  private readonly summaryFilePath: string | null;
  private readonly logger: Pick<Console, "info" | "warn" | "error">;

  constructor(options: {
    readonly store: AssistantLabStore;
    readonly host: V1CoordinatorHostBridge;
    readonly notifications: Pick<PluginNotifications, "send"> | null;
    readonly analyzer: MatterAnalyzer;
    readonly actionTools: ActionToolRegistry;
    readonly isolatedDataDir?: string;
    readonly logger: Pick<Console, "info" | "warn" | "error">;
  }) {
    this.store = options.store;
    this.host = options.host;
    this.notifications = options.notifications;
    this.analyzer = options.analyzer;
    this.actionTools = options.actionTools;
    this.logger = options.logger;
    let resolvedSummary: string | null = null;
    try {
      resolvedSummary = resolveSidebarSummaryFilePath({
        isolatedDataDir: options.isolatedDataDir ?? options.actionTools.isolatedRootDir,
      });
    } catch {
      resolvedSummary = null;
    }
    this.summaryFilePath = resolvedSummary;
  }

  getSummaryFilePath(): string | null {
    return this.summaryFilePath;
  }

  getV1PublicSlices(
    snap: PersistedLabState,
    effectiveAgentId: string | null,
    visibleHandlerKey: string | null,
  ): {
    readonly v1Matters: V1MatterState[];
    readonly standingRules: StandingRule[];
    readonly sidebarSummary: YuguangSidebarSummary;
  } {
    const hostId = this.host.getHostId();
    const v1Matters = effectiveAgentId
      ? Object.values(snap.v1Matters)
          .filter(
            (m) =>
              m.hostId === hostId &&
              m.agentId === effectiveAgentId &&
              (visibleHandlerKey === null || m.handlerKey === visibleHandlerKey),
          )
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      : [];

    const standingRules = effectiveAgentId
      ? Object.values(snap.standingRules)
          .filter(
            (r) =>
              r.hostId === hostId &&
              r.agentId === effectiveAgentId &&
              (visibleHandlerKey === null || r.handlerKey === visibleHandlerKey),
          )
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      : [];

    const p0Matters = effectiveAgentId
      ? Object.values(snap.matters).filter(
          (m) => m.hostId === hostId && m.agentId === effectiveAgentId,
        )
      : [];
    const activeBinding =
      snap.binding?.hostId === hostId ? snap.binding : null;

    const sidebarSummary = buildYuguangSidebarSummary({
      hostId,
      enabled: snap.enabled,
      boundAgentId: activeBinding?.agentId ?? null,
      filterAgentId: effectiveAgentId ?? undefined,
      v1Matters,
      p0Matters,
      nowIso: this.host.now().toISOString(),
    });

    return { v1Matters, standingRules, sidebarSummary };
  }

  getSidebarSummary(input: {
    readonly hostId?: string;
    readonly agentId?: string;
  } = {}): YuguangSidebarSummary {
    const snap = this.store.snapshot();
    const hostId = this.host.getHostId();
    const activeBinding =
      snap.binding?.hostId === hostId ? snap.binding : null;
    const effectiveAgentId =
      input.agentId?.trim() || activeBinding?.agentId || null;
    const activeHandlerKey =
      activeBinding && activeBinding.agentId === effectiveAgentId
        ? resolveBindingHandlerKey(activeBinding)
        : null;

    const v1Matters = effectiveAgentId
      ? Object.values(snap.v1Matters).filter(
          (m) =>
            m.hostId === hostId &&
            m.agentId === effectiveAgentId &&
            (activeHandlerKey === null || m.handlerKey === activeHandlerKey),
        )
      : [];
    const p0Matters = effectiveAgentId
      ? Object.values(snap.matters).filter(
          (m) => m.hostId === hostId && m.agentId === effectiveAgentId,
        )
      : [];

    return buildYuguangSidebarSummary({
      hostId,
      requestedHostId: input.hostId,
      enabled: snap.enabled,
      boundAgentId: activeBinding?.agentId ?? null,
      filterAgentId: input.agentId,
      v1Matters,
      p0Matters,
      nowIso: this.host.now().toISOString(),
    });
  }

  publishSidebarSummarySnapshot(): void {
    if (!this.summaryFilePath) return;
    try {
      const summary = this.getSidebarSummary();
      writeYuguangSidebarSummarySnapshot(this.summaryFilePath, summary);
    } catch (err) {
      this.logger.warn("[paseo-assistant-lab] 写入隔离侧栏摘要快照失败:", err);
    }
  }

  async pollIncrementalSource(
    source: IncrementalSourceAdapter,
  ): Promise<PollIncrementalSourceResult> {
    const snap = this.store.snapshot();
    const hostId = this.host.getHostId();
    if (!snap.enabled || !snap.binding || snap.binding.hostId !== hostId) {
      return {
        ingestedSignalCount: 0,
        suppressedNoiseCount: 0,
        deliveredCards: [],
        autoPreparedMatters: [],
        skippedEntries: [],
        state: this.host.getPublicState(),
      };
    }

    const cursorKey = `${encodeURIComponent(hostId)}::${encodeURIComponent(snap.binding.agentId)}::${encodeURIComponent(source.sourceId)}`;
    const prevCursor = snap.sourceCursors[cursorKey] ?? null;
    const read = await source.readSince(prevCursor);

    const res = await this.ingestNormalizedSignals(read.signals);
    if (read.nextCursor && read.nextCursor !== prevCursor) {
      this.store.update((draft) => {
        draft.sourceCursors[cursorKey] = read.nextCursor;
      });
    }

    return {
      ...res,
      skippedEntries: [...read.skippedEntries],
      state: this.host.emitChange(),
    };
  }

  async ingestNormalizedSignals(
    signals: ReadonlyArray<NormalizedSignal>,
  ): Promise<Omit<PollIncrementalSourceResult, "skippedEntries">> {
    const hostId = this.host.getHostId();
    const snap = this.store.snapshot();
    if (!snap.enabled || !snap.binding || snap.binding.hostId !== hostId) {
      return {
        ingestedSignalCount: 0,
        suppressedNoiseCount: 0,
        deliveredCards: [],
        autoPreparedMatters: [],
        state: this.host.getPublicState(),
      };
    }

    const agentId = snap.binding.agentId;
    const workspaceId = snap.binding.workspaceId;
    const handlerKey = resolveBindingHandlerKey(snap.binding);
    const bindingGen = snap.bindingGeneration;

    let suppressedNoiseCount = 0;
    const touchedMatters = new Map<string, NormalizedSignal[]>();

    for (const sig of signals) {
      const list = touchedMatters.get(sig.matterId) ?? [];
      list.push(sig);
      touchedMatters.set(sig.matterId, list);
    }

    const deliveredCards: string[] = [];
    const autoPreparedMatters: string[] = [];

    for (const [matterId, batch] of touchedMatters.entries()) {
      await this.host.enqueueMatter(matterId, async () => {
        const nowIso = this.host.now().toISOString();
        const scopeKey = buildHandlerMatterScopeKey({
          hostId,
          agentId,
          handlerKey,
          matterId,
        });

        let shouldAnalyze = false;
        let latestGaSignal: NormalizedSignal | null = null;
        let scenario = batch[0].scenario;

        this.store.update((draft) => {
          const existingSignals = draft.ingestedSignals[scopeKey] ?? [];
          const seenIds = new Set(existingSignals.map((s) => s.signalId));
          const existingMatter = draft.v1Matters[scopeKey];
          const existingP0 = draft.matters[scopeKey];
          const isMutedOrDismissed = existingP0?.status === "dismissed";

          for (const sig of batch) {
            if (seenIds.has(sig.signalId)) {
              suppressedNoiseCount += 1;
              continue;
            }
            if (sig.isForwardedOld || sig.isMuted || isMutedOrDismissed) {
              suppressedNoiseCount += 1;
              this.host.pushAudit(draft.auditLog, {
                at: nowIso,
                kind: "v1_signal_suppressed",
                hostId,
                agentId,
                handlerKey,
                matterId,
                evidenceVersion: existingMatter?.evidenceVersion ?? 0,
                detail: sig.isForwardedOld
                  ? `抑制旧转发噪音信号 ${sig.signalId}`
                  : `抑制静音/已忽略事项信号 ${sig.signalId}`,
              });
              continue;
            }
            if (sig.releaseChannel === "beta" || sig.statusTag === "beta") {
              suppressedNoiseCount += 1;
              this.host.pushAudit(draft.auditLog, {
                at: nowIso,
                kind: "v1_signal_suppressed",
                hostId,
                agentId,
                handlerKey,
                matterId,
                evidenceVersion: existingMatter?.evidenceVersion ?? 0,
                detail: `区分测试版与正式版：忽略非正式版信号 ${sig.signalId}（${sig.releaseVersion ?? "beta"}）`,
              });
              continue;
            }
            // 同号异源/已解决事项不再被普通旧状态误报
            if (
              existingMatter?.actionState === "resolved" &&
              sig.statusTag !== "still_failing" &&
              sig.statusTag !== "ga_release"
            ) {
              suppressedNoiseCount += 1;
              this.host.pushAudit(draft.auditLog, {
                at: nowIso,
                kind: "v1_signal_suppressed",
                hostId,
                agentId,
                handlerKey,
                matterId,
                evidenceVersion: existingMatter.evidenceVersion,
                detail: `已解决事项忽略重复信号 ${sig.signalId}`,
              });
              continue;
            }

            existingSignals.push(sig);
            seenIds.add(sig.signalId);
            scenario = sig.scenario;
            this.host.pushAudit(draft.auditLog, {
              at: nowIso,
              kind: "v1_signal_ingested",
              hostId,
              agentId,
              handlerKey,
              matterId,
              evidenceVersion: existingMatter?.evidenceVersion ?? 1,
              detail: `摄入增量信号 ${sig.signalId}（${sig.sourceLabel} / ${sig.statusTag}）`,
            });

            // 反馈与抢先回执：直接驱动现有事项状态推进，无需点击「演示收到回复」
            if (sig.statusTag === "manual_replied" && existingMatter) {
              existingMatter.actionState = "handled_manually";
              existingMatter.followUpDueAt = null;
              existingMatter.lastStatusMessage =
                "临发前发现你已在原邮件回复，已自动收起，没有重复发送。";
              existingMatter.updatedAt = nowIso;
              existingMatter.steps.push({
                id: `step-${crypto.randomUUID().slice(0, 8)}`,
                title: "检测到本人已自行回复",
                detail: sig.quote,
                status: "done",
                at: nowIso,
              });
              continue;
            }

            if (sig.statusTag === "venue_confirmed" && existingMatter) {
              existingMatter.actionState = "resolved";
              existingMatter.followUpDueAt = null;
              existingMatter.deadlineAt = null;
              existingMatter.lastStatusMessage =
                `已核准 · 不再提醒：${sig.quote} 余光没有重复提交。`;
              existingMatter.updatedAt = nowIso;
              existingMatter.steps.push({
                id: `step-${crypto.randomUUID().slice(0, 8)}`,
                title: "收到场馆核准回执",
                detail: sig.quote,
                status: "done",
                at: nowIso,
              });
              continue;
            }

            if (sig.statusTag === "resolved" && existingMatter) {
              existingMatter.actionState = "resolved";
              existingMatter.followUpDueAt = null;
              existingMatter.lastStatusMessage =
                "已收尾：对方确认原文件正常，已取消后续提醒。";
              existingMatter.updatedAt = nowIso;
              existingMatter.steps.push({
                id: `step-${crypto.randomUUID().slice(0, 8)}`,
                title: "收到确认已解决回复",
                detail: sig.quote,
                status: "done",
                at: nowIso,
              });
              continue;
            }

            if (sig.statusTag === "still_failing" && existingMatter) {
              existingMatter.actionState = "needs_next_step";
              existingMatter.followUpDueAt = null;
              existingMatter.primaryActionKind = "investigate_readonly";
              existingMatter.primaryActionLabel = "只排查原因，不改代码";
              existingMatter.lastStatusMessage =
                "对方仍能复现：你的脱敏样本通过了，原文件却不行。已整理差异，未再发信。";
              existingMatter.updatedAt = nowIso;
              existingMatter.steps.push({
                id: `step-${crypto.randomUUID().slice(0, 8)}`,
                title: "收到未解决反馈",
                detail: sig.quote,
                status: "warn",
                at: nowIso,
              });
              continue;
            }

            if (sig.releaseChannel === "ga" && sig.metadata?.includesIssue === true) {
              latestGaSignal = sig;
            }
            shouldAnalyze = true;
          }

          draft.ingestedSignals[scopeKey] = existingSignals;
        });

        if (!shouldAnalyze) return;

        const currentSnap = this.store.snapshot();
        const matterSignals = currentSnap.ingestedSignals[scopeKey] ?? [];
        const existingMatter = currentSnap.v1Matters[scopeKey];
        const existingP0 = currentSnap.matters[scopeKey];
        const isWatching = existingP0?.status === "watching";

        // 如果是发布跟进场景的 v2（GA 包含修复）且已有 v1 记录，检查是否开启了 watch 或匹配了可撤销长期规则
        const matchingRule = latestGaSignal
          ? this.findMatchingStandingRule(
              currentSnap,
              hostId,
              agentId,
              handlerKey,
              bindingGen,
              latestGaSignal,
            )
          : null;

        if (
          scenario === "release_followup" &&
          latestGaSignal &&
          existingP0 &&
          existingP0.status !== "watching" &&
          !matchingRule
        ) {
          this.store.update((draft) => {
            this.host.pushAudit(draft.auditLog, {
              at: nowIso,
              kind: "event_suppressed_not_watching",
              hostId,
              agentId,
              handlerKey,
              matterId,
              evidenceVersion: existingP0.latestEvidenceVersion,
              detail: "未开启「发布时提醒我」且无匹配的启用长期规则，抑制自动跟进卡片",
            });
          });
          return;
        }

        const analysis = await this.analyzer.analyze({
          matterId,
          scenario,
          signals: matterSignals,
          existingEvidenceVersion: existingMatter?.evidenceVersion ?? 0,
          isWatchingRelease: isWatching || Boolean(matchingRule),
        });

        if (!analysis.shouldDeliverCard) return;

        const dedupKey = buildDeliveryDedupKey({
          hostId,
          agentId,
          matterId,
          evidenceVersion: analysis.evidenceVersion,
        });
        if (currentSnap.deliveredKeys.includes(dedupKey)) {
          return;
        }

        // 若命中已启用的长期委托规则，仅自动执行允许的隔离复测与拟稿（严禁自动投递发件箱！）
        let autoRetestStep: V1MatterState["steps"][number] | null = null;
        let autoRetestArtifact: V1MatterState["artifacts"][number] | null = null;
        let autoActionState: V1MatterState["actionState"] = "ready";
        let autoPreparedByRuleId: string | null = null;
        let autoStatusMsg = "";

        if (matchingRule && latestGaSignal) {
          const gaSig = latestGaSignal as NormalizedSignal;
          const opId = `rule-${matchingRule.ruleId}-${matterId}-v${analysis.evidenceVersion}`;
          const targetRel =
            analysis.v1Card.targetReleaseVersion?.trim() ||
            gaSig.releaseVersion?.trim() ||
            "";
          const baselineRel =
            analysis.v1Card.baselineReleaseVersion?.trim() || "v1.8";
          const retest = await this.actionTools.runPdfBlankPageRetest({
            matterId,
            baselineVersion: baselineRel,
            releaseVersion: targetRel,
            operationId: opId,
            nowIso,
          });
          autoRetestArtifact = retest.artifact;
          autoRetestStep = {
            id: `step-rule-${crypto.randomUUID().slice(0, 8)}`,
            title: "长期委托自动复测并拟稿（未发信）",
            detail: `${retest.summary}（规则 ${matchingRule.ruleId} 仅执行复测与拟稿，不继承一次性投递权）`,
            status: retest.passed ? "done" : "failed",
            at: nowIso,
            artifactPath: retest.artifactPath,
          };
          autoActionState = retest.passed ? "ready" : "failed";
          autoPreparedByRuleId = matchingRule.ruleId;
          autoStatusMsg = retest.passed
            ? "已按长期委托自动完成隔离复测并备好回信草稿；投递测试箱仍需你确认。"
            : "长期委托自动复测未通过，已保留草稿并暂停后续投递。";
          autoPreparedMatters.push(matterId);
        }

        const cardId = `yuguang-v1-${matterId}-v${analysis.evidenceVersion}-${agentId.slice(0, 8)}`;
        const card: AssistantLabCardData = {
          cardId,
          hostId,
          agentId,
          workspaceId,
          matterId,
          evidenceVersion: analysis.evidenceVersion,
          dedupKey,
          title: analysis.title,
          eyebrow: analysis.eyebrow,
          projectLabel: analysis.projectLabel,
          issueRef: analysis.issueRef,
          demoNotice: analysis.v1Card.testOutboxNotice,
          analysisOrigin: analysis.analysisOrigin,
          facts: [...analysis.facts],
          suggestion: analysis.suggestion,
          whyNow: analysis.whyNow,
          timelineSteps: [...analysis.timelineSteps],
          evidenceItems: [...analysis.evidenceItems],
          authorizedSummary: analysis.authorizedSummary,
          createdAt: nowIso,
          provider: currentSnap.binding?.provider ?? "unknown",
          handlerKey,
          bindingGeneration: bindingGen,
          v1: analysis.v1Card,
        };

        const paseo = this.host.getPaseo();
        if (paseo) {
          await paseo.agents.ref(agentId).timeline.append({
            type: "plugin",
            id: cardId,
            kind: ASSISTANT_LAB_CARD_KIND,
            version: ASSISTANT_LAB_CARD_VERSION,
            data: card as unknown as Record<string, unknown>,
          });
          deliveredCards.push(cardId);
        }

        const nextV1Matter: V1MatterState = {
          hostId,
          agentId,
          handlerKey,
          bindingGeneration: bindingGen,
          matterId,
          scenario,
          projectLabel: analysis.projectLabel,
          issueRef: analysis.issueRef,
          title: analysis.title,
          changeSummary: analysis.v1Card.changeSummary,
          impactSummary: analysis.v1Card.impactSummary,
          preparedSummary: analysis.v1Card.preparedSummary,
          targetLabel: analysis.v1Card.targetLabel,
          conditionSummary: analysis.v1Card.conditionSummary,
          primaryActionLabel: analysis.v1Card.primaryActionLabel,
          primaryActionKind: analysis.v1Card.primaryActionKind,
          evidenceVersion: analysis.evidenceVersion,
          baselineReleaseVersion: analysis.v1Card.baselineReleaseVersion ?? null,
          targetReleaseVersion: analysis.v1Card.targetReleaseVersion ?? null,
          analysisOrigin: analysis.analysisOrigin,
          degradedReason: analysis.degradedReason,
          actionState: autoActionState,
          preparedDraft:
            existingMatter?.preparedDraft?.trim() || analysis.v1Card.initialDraft,
          deliveredBodyPreview: existingMatter?.deliveredBodyPreview ?? "",
          singleQuestion: null,
          followUpDueAt: existingMatter?.followUpDueAt ?? null,
          deadlineAt: analysis.deadlineAt,
          pendingOperationId: null,
          pendingOutboxPath: null,
          pendingOutboxBodySha256: null,
          lastStatusMessage: autoStatusMsg,
          autoPreparedByRuleId,
          isTodoCounted: analysis.v1Card.isTodoCounted,
          steps: [
            ...(existingMatter?.steps ?? []),
            ...(autoRetestStep ? [autoRetestStep] : []),
          ],
          artifacts: [
            ...(existingMatter?.artifacts ?? []),
            ...(autoRetestArtifact ? [autoRetestArtifact] : []),
          ],
          evidenceSignalIds: [...analysis.evidenceSignalIds],
          updatedAt: nowIso,
        };

        const nextP0Record: MatterRecord = {
          hostId,
          agentId,
          workspaceId,
          matterId,
          handlerKey,
          status: analysis.evidenceVersion >= 2 ? "followed_up" : "new",
          latestEvidenceVersion: analysis.evidenceVersion,
          latestCardId: cardId,
          latestCard: card,
          deliveredCardIds: [
            ...(existingP0?.deliveredCardIds ?? []),
            cardId,
          ],
          watchRequestedAt: existingP0?.watchRequestedAt ?? null,
          followedUpAt: analysis.evidenceVersion >= 2 ? nowIso : null,
          dismissedAt: null,
          suppressedFollowUps: existingP0?.suppressedFollowUps ?? 0,
          updatedAt: nowIso,
        };

        this.store.update((draft) => {
          if (!draft.deliveredKeys.includes(dedupKey)) {
            draft.deliveredKeys.push(dedupKey);
          }
          draft.matters[scopeKey] = nextP0Record;
          draft.v1Matters[scopeKey] = nextV1Matter;
          if (matchingRule && draft.standingRules[matchingRule.ruleId]) {
            draft.standingRules[matchingRule.ruleId] = {
              ...draft.standingRules[matchingRule.ruleId],
              lastTriggeredAt: nowIso,
              triggerCount:
                draft.standingRules[matchingRule.ruleId].triggerCount + 1,
              updatedAt: nowIso,
            };
            this.host.pushAudit(draft.auditLog, {
              at: nowIso,
              kind: "v1_rule_triggered",
              hostId,
              agentId,
              handlerKey,
              matterId,
              evidenceVersion: analysis.evidenceVersion,
              detail: `长期规则 ${matchingRule.ruleId} 自动执行允许的复测与拟稿（禁止自动发信）`,
            });
          }
          this.host.pushAudit(draft.auditLog, {
            at: nowIso,
            kind: "event_delivered",
            hostId,
            agentId,
            handlerKey,
            matterId,
            evidenceVersion: analysis.evidenceVersion,
            detail: `跨源归并投递原生行动卡 ${cardId}（通知：${analysis.shouldNotify ? "是" : "静默"}）`,
          });
        });

        // 通知门禁：仅真实时限风险或明确约定才发送隔离通知；普通启发严格静默
        if (analysis.shouldNotify && currentSnap.notificationsEnabled && this.notifications) {
          await this.notifications
            .send({
              title: `余光 · ${analysis.projectLabel} ${analysis.issueRef}`,
              body: analysis.notifyReason || analysis.title,
              data: {
                hostId,
                agentId,
                matterId,
                cardId,
                evidenceVersion: analysis.evidenceVersion,
              },
            })
            .catch(() => undefined);
        }
      });
    }

    return {
      ingestedSignalCount: signals.length,
      suppressedNoiseCount,
      deliveredCards,
      autoPreparedMatters,
      state: this.host.emitChange(),
    };
  }

  private findMatchingStandingRule(
    snap: PersistedLabState,
    hostId: string,
    agentId: string,
    handlerKey: string,
    bindingGeneration: number,
    signal: NormalizedSignal,
  ): StandingRule | null {
    if (!snap.enabled) return null;
    for (const rule of Object.values(snap.standingRules)) {
      if (rule.status !== "active") continue;
      if (
        rule.hostId !== hostId ||
        rule.agentId !== agentId ||
        rule.handlerKey !== handlerKey ||
        rule.bindingGeneration !== bindingGeneration
      ) {
        continue;
      }
      if (
        signal.releaseChannel === "ga" &&
        signal.projectLabel.includes(rule.scopeProject) &&
        signal.metadata?.includesIssue === true
      ) {
        return rule;
      }
    }
    return null;
  }

  async executeMatterAction(
    input: ExecuteMatterActionInput,
  ): Promise<ExecuteMatterActionResult> {
    return this.host.enqueueMatter(input.matterId, async () => {
      const hostId = this.host.getHostId();
      const nowDate = this.host.now();
      const nowIso = nowDate.toISOString();

      const snap = this.store.snapshot();
      if (!snap.enabled) {
        return this.makeBlockedResult(
          "blocked_disabled",
          "插件当前处于停用状态，已拒绝执行动作。",
        );
      }
      if (
        !snap.binding ||
        snap.binding.hostId !== hostId ||
        snap.binding.agentId !== input.agentId
      ) {
        return this.makeBlockedResult(
          "blocked_unbound",
          "当前会话不是已绑定的有效助手，已拒绝执行动作。",
        );
      }

      // 执行前向宿主核实最新处理者身份，防止会话在后台切换处理者后旧授权被继续使用
      const bindingStillValid = await this.host.verifyCurrentBindingLive(input.agentId);
      if (!bindingStillValid) {
        return this.makeBlockedResult(
          "blocked_stale_state",
          "宿主核验发现当前会话处理者或权限已变更，旧授权已立即失效。",
        );
      }

      const freshSnap = this.store.snapshot();
      if (
        !freshSnap.enabled ||
        !freshSnap.binding ||
        freshSnap.binding.hostId !== hostId ||
        freshSnap.binding.agentId !== input.agentId
      ) {
        return this.makeBlockedResult(
          "blocked_stale_state",
          "绑定状态已变化，旧授权已失效。",
        );
      }
      if (
        input.expectedBindingGeneration !== undefined &&
        input.expectedBindingGeneration !== freshSnap.bindingGeneration
      ) {
        return this.makeBlockedResult(
          "blocked_stale_state",
          "绑定代次已变更（切换助手或撤权），旧决定已失效，请在新视图重新确认。",
        );
      }
      if (input.expiresAt) {
        const expMs = Date.parse(input.expiresAt);
        if (!Number.isFinite(expMs) || nowDate.getTime() > expMs) {
          return this.makeBlockedResult(
            "blocked_expired_grant",
            "该次行动授权已过有效期，已拦截执行。",
          );
        }
      }

      const handlerKey = resolveBindingHandlerKey(freshSnap.binding);
      const bindingGen = freshSnap.bindingGeneration;
      const authRev = freshSnap.authRevision;
      const scopeKey = buildHandlerMatterScopeKey({
        hostId,
        agentId: input.agentId,
        handlerKey,
        matterId: input.matterId,
      });

      const matter = freshSnap.v1Matters[scopeKey];
      if (!matter) {
        return this.makeBlockedResult(
          "blocked_stale_evidence",
          `当前绑定助手下未找到事项 ${input.matterId}，已拒绝执行。`,
        );
      }
      if (matter.evidenceVersion !== input.evidenceVersion) {
        return this.makeBlockedResult(
          "blocked_stale_evidence",
          `事项证据版本已更新（当前 v${matter.evidenceVersion}，请求 v${input.evidenceVersion}），旧授权已失效。`,
        );
      }

      // 持久化操作防重（与提醒防重严格分开）
      const opKey = buildOperationIdempotencyKey({
        hostId,
        agentId: input.agentId,
        matterId: input.matterId,
        evidenceVersion: input.evidenceVersion,
        actionKind: input.actionKind,
        operationId: input.operationId,
      });
      if (input.actionKind !== "reconcile_outbox_receipt") {
        const existingOp = freshSnap.operationIdempotency[opKey];
        if (existingOp) {
          this.store.update((draft) => {
            this.host.pushAudit(draft.auditLog, {
              at: nowIso,
              kind: "v1_action_deduplicated",
              hostId,
              agentId: input.agentId,
              handlerKey,
              matterId: input.matterId,
              evidenceVersion: input.evidenceVersion,
              detail: `操作防重命中 ${input.operationId}（${input.actionKind}），不重复执行`,
            });
          });
          return {
            status: "deduplicated",
            message: "该操作已记录执行结果，防重拦截，未重复写入。",
            retestPassed: null,
            readBackVerified: existingOp.outcome === "completed",
            retestArtifactPath: existingOp.artifactPath,
            outboxPath: existingOp.outboxPath,
            artifactPath: existingOp.artifactPath,
            singleQuestion: matter.singleQuestion,
            state: this.host.emitChange(),
          };
        }
      }

      // 未知回执守卫：未核实前严禁再次发信
      if (
        matter.actionState === "uncertain" &&
        input.actionKind !== "reconcile_outbox_receipt" &&
        input.actionKind !== "stop_followup"
      ) {
        return this.makeBlockedResult(
          "blocked_uncertain_receipt",
          "当前处于「待核实 · 不重发」状态，请先只读核对隔离测试发件箱记录，禁止重发。",
        );
      }

      const signals = freshSnap.ingestedSignals[scopeKey] ?? [];
      const manuallyPreempted =
        matter.actionState === "handled_manually" ||
        signals.some(
          (s) =>
            (matter.scenario === "release_followup" &&
              s.statusTag === "manual_replied") ||
            (matter.scenario === "deadline_prefill" &&
              s.statusTag === "venue_confirmed"),
        );

      if (
        manuallyPreempted &&
        (input.actionKind === "retest_and_reply" ||
          input.actionKind === "prefill_deadline")
      ) {
        const bodyHash = sha256Text(input.draftBody ?? matter.preparedDraft ?? "");
        this.store.update((draft) => {
          const rec = draft.v1Matters[scopeKey];
          if (rec) {
            rec.actionState = "handled_manually";
            rec.followUpDueAt = null;
            rec.lastStatusMessage =
              "没有重复操作：临执行前核验发现你已自行处理，自动收起。";
            rec.updatedAt = nowIso;
          }
          draft.operationIdempotency[opKey] = {
            operationKey: opKey,
            operationId: input.operationId,
            hostId,
            agentId: input.agentId,
            handlerKey,
            matterId: input.matterId,
            evidenceVersion: input.evidenceVersion,
            actionKind: input.actionKind,
            target: input.target,
            bodySha256: bodyHash,
            outcome: "preempted_by_user",
            outboxPath: null,
            artifactPath: null,
            recordedAt: nowIso,
          };
          this.host.pushAudit(draft.auditLog, {
            at: nowIso,
            kind: "v1_action_preempted",
            hostId,
            agentId: input.agentId,
            handlerKey,
            matterId: input.matterId,
            evidenceVersion: input.evidenceVersion,
            detail: "执行前复核发现用户已自行处理，自动止步不代办",
          });
        });
        return {
          status: "handled_manually",
          message: "没有重复发送：临发前发现你已自行处理，自动收起。",
          retestPassed: null,
          readBackVerified: false,
          retestArtifactPath: null,
          outboxPath: null,
          artifactPath: null,
          singleQuestion: null,
          state: this.host.emitChange(),
        };
      }

      // 1) 稍后 / 恢复
      if (input.actionKind === "defer") {
        this.store.update((draft) => {
          const rec = draft.v1Matters[scopeKey];
          if (rec) {
            rec.actionState = "deferred";
            if (typeof input.draftBody === "string") {
              rec.preparedDraft = input.draftBody;
            }
            rec.lastStatusMessage = "已留到你下次打开会话，草稿还在。未复测、未写入测试箱。";
            rec.updatedAt = nowIso;
          }
        });
        return {
          status: "deferred",
          message: "已留到你下次打开会话，草稿还在。未复测、未发送。",
          retestPassed: null,
          readBackVerified: false,
          retestArtifactPath: null,
          outboxPath: null,
          artifactPath: null,
          singleQuestion: null,
          state: this.host.emitChange(),
        };
      }

      if (input.actionKind === "resume_ready") {
        this.store.update((draft) => {
          const rec = draft.v1Matters[scopeKey];
          if (rec) {
            rec.actionState = "ready";
            rec.lastStatusMessage = "已恢复待确认状态，草稿保留。";
            rec.updatedAt = nowIso;
          }
        });
        return {
          status: "ready",
          message: "已恢复待确认状态。",
          retestPassed: null,
          readBackVerified: false,
          retestArtifactPath: null,
          outboxPath: null,
          artifactPath: null,
          singleQuestion: null,
          state: this.host.emitChange(),
        };
      }

      // 2) 停止跟进（绝不撤回已写入的测试发件箱记录）
      if (input.actionKind === "stop_followup") {
        this.store.update((draft) => {
          const rec = draft.v1Matters[scopeKey];
          if (rec) {
            rec.actionState = "stopped";
            rec.followUpDueAt = null;
            rec.lastStatusMessage = "已停止后续提醒。已写入测试发件箱的记录不撤回。";
            rec.updatedAt = nowIso;
            rec.steps.push({
              id: `step-${crypto.randomUUID().slice(0, 8)}`,
              title: "已停止后续跟进",
              detail: "已取消后续到期提醒；既有发件箱记录保持不变。",
              status: "done",
              at: nowIso,
            });
          }
        });
        return {
          status: "stopped",
          message: "已停止后续提醒。已发出的测试箱记录不撤回。",
          retestPassed: null,
          readBackVerified: false,
          retestArtifactPath: null,
          outboxPath: null,
          artifactPath: null,
          singleQuestion: null,
          state: this.host.emitChange(),
        };
      }

      // 3) 只读核对隔离测试发件箱（针对未知回执）
      if (input.actionKind === "reconcile_outbox_receipt") {
        const targetOpId = matter.pendingOperationId || input.operationId;
        const rec = await this.actionTools.reconcileIsolatedTestOutbox({
          operationId: targetOpId,
          matterId: input.matterId,
          evidenceVersion: input.evidenceVersion,
          target: input.target,
          expectedBodySha256: matter.pendingOutboxBodySha256,
        });
        if (rec.found && rec.verified) {
          const dueAt = computeNextMorning10AmUtcIso(nowDate);
          this.store.update((draft) => {
            const m = draft.v1Matters[scopeKey];
            if (m) {
              m.actionState = "waiting_feedback";
              m.followUpDueAt = dueAt;
              m.pendingOperationId = null;
              m.lastStatusMessage = rec.detail;
              m.updatedAt = nowIso;
              m.steps.push({
                id: `step-${crypto.randomUUID().slice(0, 8)}`,
                title: "只读核对测试发件箱通过",
                detail: rec.detail,
                status: "done",
                at: nowIso,
                artifactPath: rec.outboxPath ?? undefined,
              });
            }
            this.host.pushAudit(draft.auditLog, {
              at: nowIso,
              kind: "v1_action_reconciled",
              hostId,
              agentId: input.agentId,
              handlerKey,
              matterId: input.matterId,
              evidenceVersion: input.evidenceVersion,
              detail: rec.detail,
            });
          });
          return {
            status: "waiting_feedback",
            message: rec.detail,
            retestPassed: true,
            readBackVerified: true,
            retestArtifactPath: null,
            outboxPath: rec.outboxPath,
            artifactPath: rec.outboxPath,
            singleQuestion: null,
            state: this.host.emitChange(),
          };
        }
        return {
          status: "uncertain",
          message: rec.detail,
          retestPassed: null,
          readBackVerified: false,
          retestArtifactPath: null,
          outboxPath: rec.outboxPath,
          artifactPath: null,
          singleQuestion: null,
          state: this.host.emitChange(),
        };
      }

      // 4) 只读排查 / 受控交接（信息不足只问一件事，绝不建 Agent/工单）
      if (
        input.actionKind === "investigate_readonly" ||
        input.actionKind === "prepare_handoff"
      ) {
        const singleQuestion =
          matter.scenario === "release_followup"
            ? "最后一段是否以分节符结尾？不需要发原文件。"
            : matter.scenario === "deadline_prefill"
              ? "请补充换车后 9201 对应的完整车牌号。"
              : "请向会务核实「一物一签与背面编号」适用的具体展品范围。";

        const handoff = await this.actionTools.composeControlledHandoff({
          matterId: input.matterId,
          operationId: input.operationId,
          goal:
            input.actionKind === "investigate_readonly"
              ? "只读排查差异原因（不改代码、不发信）"
              : "整理受控实施交接包（未创建任何 Agent 或工单）",
          evidenceQuotes: signals.map((s) => `${s.sourceLabel}：${s.quote}`),
          singleQuestion,
          nowIso,
        });

        const nextStatus =
          input.actionKind === "investigate_readonly"
            ? "investigating"
            : "handoff_ready";
        this.store.update((draft) => {
          const m = draft.v1Matters[scopeKey];
          if (m) {
            if (input.actionKind === "investigate_readonly") {
              m.actionState = "investigating";
            }
            m.singleQuestion = singleQuestion;
            m.lastStatusMessage =
              `只读排查 · 还缺一项信息：已拟好追问「${singleQuestion}」未改代码、未发信、未建 Agent。`;
            m.updatedAt = nowIso;
            m.artifacts.push(handoff.artifact);
            m.steps.push({
              id: `step-${crypto.randomUUID().slice(0, 8)}`,
              title: "生成受控只读排查/交接材料",
              detail: handoff.summary,
              status: "done",
              at: nowIso,
              artifactPath: handoff.artifactPath,
            });
          }
          draft.operationIdempotency[opKey] = {
            operationKey: opKey,
            operationId: input.operationId,
            hostId,
            agentId: input.agentId,
            handlerKey,
            matterId: input.matterId,
            evidenceVersion: input.evidenceVersion,
            actionKind: input.actionKind,
            target: input.target,
            bodySha256: sha256Text(singleQuestion),
            outcome: "completed",
            outboxPath: null,
            artifactPath: handoff.artifactPath,
            recordedAt: nowIso,
          };
          this.host.pushAudit(draft.auditLog, {
            at: nowIso,
            kind: "v1_artifact_created",
            hostId,
            agentId: input.agentId,
            handlerKey,
            matterId: input.matterId,
            evidenceVersion: input.evidenceVersion,
            detail: `生成受控交接包 ${handoff.artifact.relativePath}（createdAgents=0, createdTickets=0）`,
          });
        });

        return {
          status: nextStatus,
          message: `只读排查 · 还缺一项信息：「${singleQuestion}」未改代码、未发信。`,
          retestPassed: null,
          readBackVerified: true,
          retestArtifactPath: null,
          outboxPath: null,
          artifactPath: handoff.artifactPath,
          singleQuestion,
          state: this.host.emitChange(),
        };
      }

      // 5) 场景一：只复测 / 复测通过就投测试箱
      if (
        input.actionKind === "retest_only" ||
        input.actionKind === "retest_and_reply"
      ) {
        const draftBody = (input.draftBody ?? matter.preparedDraft).trim();
        if (input.actionKind === "retest_and_reply" && draftBody.length === 0) {
          return this.makeBlockedResult(
            "blocked_empty_draft",
            "请补上回信正文，空白邮件不会写入测试发件箱。",
          );
        }

        // 严格复用判断层选定的匹配正式版发布证据，绝不取首条 GA 或写死兜底版本号
        const matchedGaSignals = signals.filter(
          (s) =>
            s.releaseChannel === "ga" &&
            s.metadata?.includesIssue === true &&
            Boolean(s.releaseVersion?.trim()),
        );
        const targetReleaseVer =
          matter.targetReleaseVersion?.trim() ||
          matchedGaSignals[matchedGaSignals.length - 1]?.releaseVersion?.trim() ||
          "";
        const baselineGaSignals = signals.filter(
          (s) =>
            s.releaseChannel === "ga" &&
            s.metadata?.includesIssue === false &&
            Boolean(s.releaseVersion?.trim()),
        );
        const baselineReleaseVer =
          matter.baselineReleaseVersion?.trim() ||
          baselineGaSignals[baselineGaSignals.length - 1]?.releaseVersion?.trim() ||
          "v1.8";

        if (!targetReleaseVer || targetReleaseVer === baselineReleaseVer) {
          const reason = !targetReleaseVer
            ? "缺少包含修复的匹配正式版发布证据，已止步且未写入测试发件箱。"
            : `目标版本（${targetReleaseVer}）与基线版本（${baselineReleaseVer}）相同，禁止自比并已止步。`;
          this.store.update((draft) => {
            const m = draft.v1Matters[scopeKey];
            if (m) {
              m.actionState = "failed";
              if (draftBody) m.preparedDraft = draftBody;
              m.lastStatusMessage = `已暂停 · 没有发信：${reason}`;
              m.updatedAt = nowIso;
            }
            this.host.pushAudit(draft.auditLog, {
              at: nowIso,
              kind: "v1_action_failed",
              hostId,
              agentId: input.agentId,
              handlerKey,
              matterId: input.matterId,
              evidenceVersion: input.evidenceVersion,
              detail: reason,
            });
          });
          return {
            status: "failed",
            message: `已暂停 · 没有发信：${reason}`,
            retestPassed: false,
            readBackVerified: false,
            retestArtifactPath: null,
            outboxPath: null,
            artifactPath: null,
            singleQuestion: null,
            state: this.host.emitChange(),
          };
        }

        const retest = await this.actionTools.runPdfBlankPageRetest({
          matterId: input.matterId,
          baselineVersion: baselineReleaseVer,
          releaseVersion: targetReleaseVer,
          operationId: input.operationId,
          fixtureVariant: input.retestFixtureVariant,
          nowIso,
        });

        // 独立核验落盘复测报告与批准目标版本完全一致且非自比，错版/缺报告一律止步零写测试箱
        let reportMatchesTarget = false;
        let reportVerifyDetail = "";
        try {
          if (retest.artifactPath && fs.existsSync(retest.artifactPath)) {
            const reportJson = JSON.parse(
              fs.readFileSync(retest.artifactPath, "utf8"),
            ) as {
              passed?: unknown;
              releaseVersion?: unknown;
              baselineVersion?: unknown;
            };
            const reportRel =
              typeof reportJson.releaseVersion === "string"
                ? reportJson.releaseVersion.trim()
                : "";
            const reportBase =
              typeof reportJson.baselineVersion === "string"
                ? reportJson.baselineVersion.trim()
                : "";
            reportMatchesTarget = Boolean(
              retest.passed &&
                retest.releaseVersion === targetReleaseVer &&
                reportJson.passed === true &&
                reportRel === targetReleaseVer &&
                reportBase !== "" &&
                reportBase !== reportRel,
            );
            if (!reportMatchesTarget) {
              reportVerifyDetail = `复测报告核验不通过（期望目标=${targetReleaseVer}，返回=${retest.releaseVersion}，报告=${reportRel}，基线=${reportBase}）`;
            }
          } else {
            reportVerifyDetail = "复测报告文件缺失，无法核验目标版本一致性";
          }
        } catch (err) {
          reportVerifyDetail = `读取复测报告失败：${err instanceof Error ? err.message : String(err)}`;
        }

        if (!retest.passed || !reportMatchesTarget) {
          const failSummary = retest.passed
            ? `复测报告与批准目标版本（${targetReleaseVer}）不一致，已拦截测试发件箱写入。${reportVerifyDetail}`
            : retest.summary;
          this.store.update((draft) => {
            const m = draft.v1Matters[scopeKey];
            if (m) {
              m.actionState = "failed";
              if (draftBody) m.preparedDraft = draftBody;
              m.primaryActionKind = "investigate_readonly";
              m.primaryActionLabel = "只排查原因，不改代码";
              m.lastStatusMessage = `已暂停 · 没有发信：${failSummary} 复现材料已整理，原稿保留。`;
              m.updatedAt = nowIso;
              m.artifacts.push(retest.artifact);
              m.steps.push({
                id: `step-${crypto.randomUUID().slice(0, 8)}`,
                title: "隔离样本复测未通过或版本核验失败（已止步）",
                detail: reportVerifyDetail || retest.detail,
                status: "failed",
                at: nowIso,
                artifactPath: retest.artifactPath,
              });
            }
            draft.operationIdempotency[opKey] = {
              operationKey: opKey,
              operationId: input.operationId,
              hostId,
              agentId: input.agentId,
              handlerKey,
              matterId: input.matterId,
              evidenceVersion: input.evidenceVersion,
              actionKind: input.actionKind,
              target: input.target,
              bodySha256: sha256Text(draftBody),
              outcome: "failed",
              outboxPath: null,
              artifactPath: retest.artifactPath,
              recordedAt: nowIso,
            };
            this.host.pushAudit(draft.auditLog, {
              at: nowIso,
              kind: "v1_action_failed",
              hostId,
              agentId: input.agentId,
              handlerKey,
              matterId: input.matterId,
              evidenceVersion: input.evidenceVersion,
              detail: `样本复测失败或版本错配，保留原稿止步，未写入测试发件箱（${retest.artifact.relativePath}）`,
            });
          });
          return {
            status: "failed",
            message: `已暂停 · 没有发信：${failSummary}`,
            retestPassed: false,
            readBackVerified: false,
            retestArtifactPath: retest.artifactPath,
            outboxPath: null,
            artifactPath: retest.artifactPath,
            singleQuestion: null,
            state: this.host.emitChange(),
          };
        }

        if (input.actionKind === "retest_only") {
          this.store.update((draft) => {
            const m = draft.v1Matters[scopeKey];
            if (m) {
              m.actionState = "tested_only";
              if (draftBody) m.preparedDraft = draftBody;
              m.lastStatusMessage =
                `样本复测通过，未写入测试发件箱。已保留你的回信草稿。`;
              m.updatedAt = nowIso;
              m.artifacts.push(retest.artifact);
              m.steps.push({
                id: `step-${crypto.randomUUID().slice(0, 8)}`,
                title: "同一样本对照复测通过（仅复测）",
                detail: retest.detail,
                status: "done",
                at: nowIso,
                artifactPath: retest.artifactPath,
              });
            }
            draft.operationIdempotency[opKey] = {
              operationKey: opKey,
              operationId: input.operationId,
              hostId,
              agentId: input.agentId,
              handlerKey,
              matterId: input.matterId,
              evidenceVersion: input.evidenceVersion,
              actionKind: input.actionKind,
              target: input.target,
              bodySha256: sha256Text(draftBody),
              outcome: "completed",
              outboxPath: null,
              artifactPath: retest.artifactPath,
              recordedAt: nowIso,
            };
          });
          return {
            status: "tested_only",
            message: "样本复测通过，未发送。已保留你的回信草稿。",
            retestPassed: true,
            readBackVerified: true,
            retestArtifactPath: retest.artifactPath,
            outboxPath: null,
            artifactPath: retest.artifactPath,
            singleQuestion: null,
            state: this.host.emitChange(),
          };
        }

        // 写测试发件箱前二次核验权限代次，防在途停用/撤权/换助手竞态
        const postRetestSnap = this.store.snapshot();
        if (
          !postRetestSnap.enabled ||
          postRetestSnap.bindingGeneration !== bindingGen ||
          postRetestSnap.authRevision !== authRev
        ) {
          return this.makeBlockedResult(
            "blocked_stale_state",
            "复测期间插件状态或绑定授权已变更，已拦截后续测试箱写入。",
          );
        }

        const deliver = await this.actionTools.deliverToIsolatedTestOutbox({
          operationId: input.operationId,
          hostId,
          agentId: input.agentId,
          matterId: input.matterId,
          evidenceVersion: input.evidenceVersion,
          releaseVersion: targetReleaseVer,
          target: input.target,
          body: draftBody,
          nowIso,
          receiptMode: input.outboxReceiptMode ?? "normal",
        });

        if (deliver.receiptStatus === "unknown" || !deliver.readBackVerified) {
          this.store.update((draft) => {
            const m = draft.v1Matters[scopeKey];
            if (m) {
              m.actionState = "uncertain";
              m.preparedDraft = draftBody;
              m.pendingOperationId = input.operationId;
              m.pendingOutboxPath = deliver.outboxPath;
              m.pendingOutboxBodySha256 = deliver.bodySha256;
              m.lastStatusMessage =
                "待核实 · 不重发：复测已过，但未拿到测试发件箱确认回执。仅允许只读核对发件记录，绝不再发第二封。";
              m.updatedAt = nowIso;
              m.artifacts.push(retest.artifact);
              m.steps.push({
                id: `step-${crypto.randomUUID().slice(0, 8)}`,
                title: "同一样本对照复测通过",
                detail: retest.detail,
                status: "done",
                at: nowIso,
                artifactPath: retest.artifactPath,
              });
              m.steps.push({
                id: `step-${crypto.randomUUID().slice(0, 8)}`,
                title: "测试发件箱回执不明（已止步不重发）",
                detail: deliver.detail,
                status: "warn",
                at: nowIso,
              });
            }
            draft.operationIdempotency[opKey] = {
              operationKey: opKey,
              operationId: input.operationId,
              hostId,
              agentId: input.agentId,
              handlerKey,
              matterId: input.matterId,
              evidenceVersion: input.evidenceVersion,
              actionKind: input.actionKind,
              target: input.target,
              bodySha256: deliver.bodySha256,
              outcome: "uncertain",
              outboxPath: deliver.outboxPath,
              artifactPath: retest.artifactPath,
              recordedAt: nowIso,
            };
            this.host.pushAudit(draft.auditLog, {
              at: nowIso,
              kind: "v1_action_uncertain",
              hostId,
              agentId: input.agentId,
              handlerKey,
              matterId: input.matterId,
              evidenceVersion: input.evidenceVersion,
              detail: deliver.detail,
            });
          });
          return {
            status: "uncertain",
            message: deliver.detail,
            retestPassed: true,
            readBackVerified: false,
            retestArtifactPath: retest.artifactPath,
            outboxPath: deliver.outboxPath,
            artifactPath: retest.artifactPath,
            singleQuestion: null,
            state: this.host.emitChange(),
          };
        }

        const followUpDueAt = computeNextMorning10AmUtcIso(nowDate);
        this.store.update((draft) => {
          const m = draft.v1Matters[scopeKey];
          if (m) {
            m.actionState = "waiting_feedback";
            m.preparedDraft = draftBody;
            m.deliveredBodyPreview = draftBody.slice(0, 240);
            m.followUpDueAt = followUpDueAt;
            m.pendingOperationId = null;
            m.pendingOutboxPath = null;
            m.pendingOutboxBodySha256 = null;
            m.lastStatusMessage =
              "复测通过，回信已在「隔离测试发件箱」中权威读回核实（非真实发送，不等同对方已解决）。明早 10 点仍无回音，只提醒你。";
            m.updatedAt = nowIso;
            m.artifacts.push(retest.artifact);
            if (deliver.artifact) m.artifacts.push(deliver.artifact);
            m.steps.push({
              id: `step-${crypto.randomUUID().slice(0, 8)}`,
              title: "同一样本对照复测通过",
              detail: retest.detail,
              status: "done",
              at: nowIso,
              artifactPath: retest.artifactPath,
            });
            m.steps.push({
              id: `step-${crypto.randomUUID().slice(0, 8)}`,
              title: `写入隔离测试发件箱并读回核实 · ${input.target}`,
              detail: deliver.detail,
              status: "done",
              at: nowIso,
              artifactPath: deliver.outboxPath ?? undefined,
            });
            m.steps.push({
              id: `step-${crypto.randomUUID().slice(0, 8)}`,
              title: "等对方验证原文件",
              detail: "收到明确答复就更新此处；超期仅提醒你本人。",
              status: "current",
              at: nowIso,
            });
          }
          draft.operationIdempotency[opKey] = {
            operationKey: opKey,
            operationId: input.operationId,
            hostId,
            agentId: input.agentId,
            handlerKey,
            matterId: input.matterId,
            evidenceVersion: input.evidenceVersion,
            actionKind: input.actionKind,
            target: input.target,
            bodySha256: deliver.bodySha256,
            outcome: "completed",
            outboxPath: deliver.outboxPath,
            artifactPath: retest.artifactPath,
            recordedAt: nowIso,
          };
          this.host.pushAudit(draft.auditLog, {
            at: nowIso,
            kind: "v1_action_executed",
            hostId,
            agentId: input.agentId,
            handlerKey,
            matterId: input.matterId,
            evidenceVersion: input.evidenceVersion,
            detail: `复测通过并写入隔离测试发件箱且权威读回核实（op=${input.operationId}）`,
          });
        });

        return {
          status: "waiting_feedback",
          message:
            "复测通过，已写入隔离测试发件箱并权威读回核实；正在等对方反馈。",
          retestPassed: true,
          readBackVerified: true,
          retestArtifactPath: retest.artifactPath,
          outboxPath: deliver.outboxPath,
          artifactPath: deliver.outboxPath,
          singleQuestion: null,
          state: this.host.emitChange(),
        };
      }

      // 6) 场景二：临期风险核对并预填 / 我自己办
      if (input.actionKind === "prefill_deadline") {
        const prefill = await this.actionTools.runVehicleDispatchPrefill({
          matterId: input.matterId,
          operationId: input.operationId,
          signals,
          nowIso,
        });
        this.store.update((draft) => {
          const m = draft.v1Matters[scopeKey];
          if (m) {
            m.actionState = "prefilled_missing_info";
            m.singleQuestion = "调度单仍缺完整车牌号，请补充完整车牌后再由你提交。";
            m.lastStatusMessage = prefill.summary;
            m.updatedAt = nowIso;
            m.artifacts.push(prefill.artifact);
            m.steps.push({
              id: `step-${crypto.randomUUID().slice(0, 8)}`,
              title: "核对调度单并生成预填草稿（未提交）",
              detail: prefill.summary,
              status: "warn",
              at: nowIso,
              artifactPath: prefill.artifactPath,
            });
          }
          draft.operationIdempotency[opKey] = {
            operationKey: opKey,
            operationId: input.operationId,
            hostId,
            agentId: input.agentId,
            handlerKey,
            matterId: input.matterId,
            evidenceVersion: input.evidenceVersion,
            actionKind: input.actionKind,
            target: input.target,
            bodySha256: prefill.artifact.sha256,
            outcome: "completed",
            outboxPath: null,
            artifactPath: prefill.artifactPath,
            recordedAt: nowIso,
          };
          this.host.pushAudit(draft.auditLog, {
            at: nowIso,
            kind: "v1_artifact_created",
            hostId,
            agentId: input.agentId,
            handlerKey,
            matterId: input.matterId,
            evidenceVersion: input.evidenceVersion,
            detail: `临期场景生成预填草稿 ${prefill.artifact.relativePath}（submitted=false, missing=${prefill.missingFields.join(",")})`,
          });
        });
        return {
          status: "prefilled_missing_info",
          message: prefill.summary,
          retestPassed: null,
          readBackVerified: true,
          retestArtifactPath: null,
          outboxPath: null,
          artifactPath: prefill.artifactPath,
          singleQuestion: "调度单仍缺完整车牌号，请补充完整车牌后再由你提交。",
          state: this.host.emitChange(),
        };
      }

      if (input.actionKind === "manual_takeover") {
        this.store.update((draft) => {
          const m = draft.v1Matters[scopeKey];
          if (m) {
            m.actionState = "manual_takeover";
            m.lastStatusMessage = "由你办理。余光只等场馆核准回执，不代交。";
            m.updatedAt = nowIso;
            m.steps.push({
              id: `step-${crypto.randomUUID().slice(0, 8)}`,
              title: "已转为本人办理",
              detail: "等待场馆核准回执后自动销项，不代提交。",
              status: "current",
              at: nowIso,
            });
          }
        });
        return {
          status: "manual_takeover",
          message: "由你办理。余光只等场馆回执，不代交。",
          retestPassed: null,
          readBackVerified: true,
          retestArtifactPath: null,
          outboxPath: null,
          artifactPath: null,
          singleQuestion: null,
          state: this.host.emitChange(),
        };
      }

      // 7) 场景三：非打扰启发生成真实页面样稿 / 开发简报 / 先放着
      if (
        input.actionKind === "generate_mockup" ||
        input.actionKind === "generate_brief"
      ) {
        const mode = input.actionKind === "generate_mockup" ? "mockup" : "brief";
        const generated = await this.actionTools.generateInsightArtifact({
          matterId: input.matterId,
          operationId: input.operationId,
          mode,
          signals,
          nowIso,
        });
        const nextActionState = mode === "mockup" ? "mockup_ready" : "brief_ready";
        this.store.update((draft) => {
          const m = draft.v1Matters[scopeKey];
          if (m) {
            m.actionState = nextActionState;
            m.primaryActionKind =
              mode === "mockup" ? "generate_brief" : "prepare_handoff";
            m.primaryActionLabel =
              mode === "mockup" ? "整理成开发简报" : "生成受控交接包";
            m.lastStatusMessage = generated.previewText;
            m.updatedAt = nowIso;
            m.artifacts.push(generated.artifact);
            m.steps.push({
              id: `step-${crypto.randomUUID().slice(0, 8)}`,
              title:
                mode === "mockup"
                  ? "已生成可查看页面样稿（未建单）"
                  : "已生成开发简报草稿（未建单）",
              detail: generated.previewText,
              status: "done",
              at: nowIso,
              artifactPath: generated.artifactPath,
            });
          }
          draft.operationIdempotency[opKey] = {
            operationKey: opKey,
            operationId: input.operationId,
            hostId,
            agentId: input.agentId,
            handlerKey,
            matterId: input.matterId,
            evidenceVersion: input.evidenceVersion,
            actionKind: input.actionKind,
            target: input.target,
            bodySha256: generated.artifact.sha256,
            outcome: "completed",
            outboxPath: null,
            artifactPath: generated.artifactPath,
            recordedAt: nowIso,
          };
          this.host.pushAudit(draft.auditLog, {
            at: nowIso,
            kind: "v1_artifact_created",
            hostId,
            agentId: input.agentId,
            handlerKey,
            matterId: input.matterId,
            evidenceVersion: input.evidenceVersion,
            detail: `生成启发产物 ${generated.artifact.relativePath}（ticketCreated=false）`,
          });
        });
        return {
          status: nextActionState,
          message: generated.previewText,
          retestPassed: null,
          readBackVerified: true,
          retestArtifactPath: null,
          outboxPath: null,
          artifactPath: generated.artifactPath,
          singleQuestion: null,
          state: this.host.emitChange(),
        };
      }

      // park_insight
      this.store.update((draft) => {
        const m = draft.v1Matters[scopeKey];
        if (m) {
          m.actionState = "parked";
          m.lastStatusMessage = "已收起，不建任务。只有出现新证据才再提。";
          m.updatedAt = nowIso;
        }
      });
      return {
        status: "parked",
        message: "已收起，不建任务。只有出现新证据才再提。",
        retestPassed: null,
        readBackVerified: true,
        retestArtifactPath: null,
        outboxPath: null,
        artifactPath: null,
        singleQuestion: null,
        state: this.host.emitChange(),
      };
    });
  }

  upsertStandingRule(input: UpsertStandingRuleInput): UpsertStandingRuleResult {
    const hostId = this.host.getHostId();
    const snap = this.store.snapshot();
    const nowIso = this.host.now().toISOString();

    if (!snap.enabled) {
      return {
        ok: false,
        message: "插件处于停用状态，不能开启或修改长期委托规则。",
        rule: null,
        state: this.host.getPublicState(input.agentId),
      };
    }
    if (
      !snap.binding ||
      snap.binding.hostId !== hostId ||
      snap.binding.agentId !== input.agentId
    ) {
      return {
        ok: false,
        message: "仅允许为当前已绑定助手配置长期委托规则。",
        rule: null,
        state: this.host.getPublicState(input.agentId),
      };
    }
    if (
      input.expectedBindingGeneration !== undefined &&
      input.expectedBindingGeneration !== snap.bindingGeneration
    ) {
      return {
        ok: false,
        message: "绑定代次已变更，请在新会话视图重新配置长期委托规则。",
        rule: null,
        state: this.host.getPublicState(input.agentId),
      };
    }

    const handlerKey = resolveBindingHandlerKey(snap.binding);
    const ruleId =
      input.ruleId?.trim() ||
      `rule-${input.scopeProject.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, "")}-${crypto.randomUUID().slice(0, 6)}`;

    let savedRule: StandingRule | null = null;
    this.store.update((draft) => {
      const existing = draft.standingRules[ruleId];
      const next: StandingRule = {
        ruleId,
        hostId,
        agentId: input.agentId,
        handlerKey,
        bindingGeneration: draft.bindingGeneration,
        scopeProject: input.scopeProject.trim(),
        triggerCondition: input.triggerCondition ?? "ga_release_matching_issue",
        allowedActions: [...new Set(input.allowedActions)],
        forbidsAutoDelivery: true,
        stopConditions: [...new Set(input.stopConditions)],
        status: input.status,
        description: input.description.trim(),
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
        lastTriggeredAt: existing?.lastTriggeredAt ?? null,
        triggerCount: existing?.triggerCount ?? 0,
      };
      draft.standingRules[ruleId] = next;
      savedRule = next;
      this.host.pushAudit(draft.auditLog, {
        at: nowIso,
        kind: "v1_rule_updated",
        hostId,
        agentId: input.agentId,
        handlerKey,
        matterId: "",
        evidenceVersion: 0,
        detail: `长期委托规则 ${ruleId}（项目=${next.scopeProject}）状态更新为 ${next.status}（禁止自动发信）`,
      });
    });

    return {
      ok: true,
      message:
        input.status === "active"
          ? `长期委托规则已开启（仅针对 ${input.scopeProject} 自动复测并拟稿，不包含自动发信，可随时暂停或撤销）。`
          : input.status === "paused"
            ? "长期委托规则已暂停。"
            : input.status === "revoked"
              ? "长期委托规则已撤销。"
              : "长期委托规则草稿已保存（尚未开启）。",
      rule: savedRule,
      state: this.host.emitChange(),
    };
  }

  /** 撤销旧绑定或停用时的活跃长期规则（防止切换助手/停用后残留自动触发） */
  revokeStandingRulesInDraft(
    draft: PersistedLabState,
    filter?: { readonly hostId: string; readonly agentId: string },
  ): void {
    const nowIso = this.host.now().toISOString();
    for (const key of Object.keys(draft.standingRules)) {
      const r = draft.standingRules[key];
      if (!r || r.status !== "active") continue;
      if (filter && (r.hostId !== filter.hostId || r.agentId !== filter.agentId)) {
        continue;
      }
      draft.standingRules[key] = {
        ...r,
        status: "revoked",
        updatedAt: nowIso,
      };
    }
  }

  async runDueChecks(): Promise<DueCheckResult> {
    const hostId = this.host.getHostId();
    const snap = this.store.snapshot();
    if (!snap.enabled || !snap.binding || snap.binding.hostId !== hostId) {
      return { checkedCount: 0, remindedCount: 0, state: this.host.getPublicState() };
    }

    const agentId = snap.binding.agentId;
    const handlerKey = resolveBindingHandlerKey(snap.binding);
    const nowMs = this.host.now().getTime();
    const nowIso = new Date(nowMs).toISOString();

    let checkedCount = 0;
    let remindedCount = 0;

    for (const matter of Object.values(snap.v1Matters)) {
      if (
        matter.hostId !== hostId ||
        matter.agentId !== agentId ||
        matter.handlerKey !== handlerKey
      ) {
        continue;
      }

      // 1) 等反馈超时提醒（仅提醒本人）
      if (matter.actionState === "waiting_feedback" && matter.followUpDueAt) {
        checkedCount += 1;
        const dueMs = Date.parse(matter.followUpDueAt);
        if (Number.isFinite(dueMs) && nowMs >= dueMs) {
          const reminderKey = buildReminderIdempotencyKey({
            hostId,
            agentId,
            matterId: matter.matterId,
            reminderKind: "followup_timeout",
            dueAt: matter.followUpDueAt,
          });
          if (!this.store.snapshot().reminderIdempotency[reminderKey]) {
            if (snap.notificationsEnabled && this.notifications) {
              await this.notifications
                .send({
                  title: `余光提醒（仅你可见）· ${matter.projectLabel} ${matter.issueRef}`,
                  body: "已过约定回音时间，对方暂未回复；未自动催促对方，请按需决定下一步。",
                  data: {
                    hostId,
                    agentId,
                    matterId: matter.matterId,
                    evidenceVersion: matter.evidenceVersion,
                    recipientScope: "self_only",
                  },
                })
                .catch(() => undefined);
            }
            this.store.update((draft) => {
              draft.reminderIdempotency[reminderKey] = {
                reminderKey,
                hostId,
                agentId,
                matterId: matter.matterId,
                reminderKind: "followup_timeout",
                dueAt: matter.followUpDueAt!,
                notifiedAt: nowIso,
                recipientScope: "self_only",
              };
              const scopeKey = buildHandlerMatterScopeKey({
                hostId,
                agentId,
                handlerKey,
                matterId: matter.matterId,
              });
              const m = draft.v1Matters[scopeKey];
              if (m) {
                m.lastStatusMessage =
                  "已到约定回音时间仍无反馈，已仅提醒你本人一次（未自动催促对方）。";
                m.updatedAt = nowIso;
              }
              this.host.pushAudit(draft.auditLog, {
                at: nowIso,
                kind: "v1_reminder_sent",
                hostId,
                agentId,
                handlerKey,
                matterId: matter.matterId,
                evidenceVersion: matter.evidenceVersion,
                detail: `到期提醒已仅提醒本人（dueAt=${matter.followUpDueAt}，未外发）`,
              });
            });
            remindedCount += 1;
          }
        }
      }

      // 2) 临期风险封存前提醒（仅提醒本人）
      if (
        matter.scenario === "deadline_prefill" &&
        (matter.actionState === "ready" ||
          matter.actionState === "prefilled_missing_info" ||
          matter.actionState === "manual_takeover") &&
        matter.deadlineAt
      ) {
        checkedCount += 1;
        const deadlineMs = Date.parse(matter.deadlineAt);
        if (
          Number.isFinite(deadlineMs) &&
          nowMs >= deadlineMs - 20 * 60 * 1000 &&
          nowMs <= deadlineMs
        ) {
          const reminderKey = buildReminderIdempotencyKey({
            hostId,
            agentId,
            matterId: matter.matterId,
            reminderKind: "deadline_warning",
            dueAt: matter.deadlineAt,
          });
          if (!this.store.snapshot().reminderIdempotency[reminderKey]) {
            if (snap.notificationsEnabled && this.notifications) {
              await this.notifications
                .send({
                  title: `余光临期提醒（仅你可见）· ${matter.projectLabel} ${matter.issueRef}`,
                  body: "即将到达白名单封存时限，请本人核对完整车牌后确认。",
                  data: {
                    hostId,
                    agentId,
                    matterId: matter.matterId,
                    evidenceVersion: matter.evidenceVersion,
                    recipientScope: "self_only",
                  },
                })
                .catch(() => undefined);
            }
            this.store.update((draft) => {
              draft.reminderIdempotency[reminderKey] = {
                reminderKey,
                hostId,
                agentId,
                matterId: matter.matterId,
                reminderKind: "deadline_warning",
                dueAt: matter.deadlineAt!,
                notifiedAt: nowIso,
                recipientScope: "self_only",
              };
              this.host.pushAudit(draft.auditLog, {
                at: nowIso,
                kind: "v1_reminder_sent",
                hostId,
                agentId,
                handlerKey,
                matterId: matter.matterId,
                evidenceVersion: matter.evidenceVersion,
                detail: `临期封存提醒已仅提醒本人（deadlineAt=${matter.deadlineAt}）`,
              });
            });
            remindedCount += 1;
          }
        }
      }
    }

    return {
      checkedCount,
      remindedCount,
      state: this.host.emitChange(),
    };
  }

  private makeBlockedResult(
    status: ExecuteMatterActionResult["status"],
    message: string,
  ): ExecuteMatterActionResult {
    return {
      status,
      message,
      retestPassed: null,
      readBackVerified: false,
      retestArtifactPath: null,
      outboxPath: null,
      artifactPath: null,
      singleQuestion: null,
      state: this.host.getPublicState(),
    };
  }
}
