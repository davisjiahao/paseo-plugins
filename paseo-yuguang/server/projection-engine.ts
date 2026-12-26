import {
  YUGUANG_PLUGIN_ID,
  buildScopeKey,
  sanitizePublicText,
  type AssistantScope,
} from "../shared/identity.ts";
import {
  PROJECTION_CONTRACT_MINOR,
  PROJECTION_CONTRACT_VERSION,
  type ProjectedDiscovery,
  type ProjectedMatter,
  type ProjectionAvailability,
  type SourceDiagnostic,
  type SummaryItem,
  type YuguangMatterProjection,
  type YuguangReadOnlySummary,
} from "../shared/projection.ts";
import {
  buildActionTrackKey,
  buildObservationDedupKey,
  sanitizeDutyStatus,
  sanitizeOpenTarget,
  type OpenTarget,
  type SourceAvailabilityStatus,
  type SourceDutyStatus,
  type SourceMatterObservation,
} from "../shared/source-contract.ts";

export interface ActionTrackMemoryEntry {
  readonly latestSeq: number;
  readonly latestRoundKey: string;
  readonly latestObservedMs: number;
  readonly wasDone: boolean;
  readonly reopenCount: number;
}

export interface ProjectMattersInput {
  readonly enabled: boolean;
  readonly identityStatus:
    | "bound"
    | "unbound"
    | "invalid_binding"
    | "ambiguous"
    | "host_mismatch"
    | "unavailable";
  readonly scope: AssistantScope | null;
  readonly engineId: string | null;
  readonly sourceDiagnostics: readonly SourceDiagnostic[];
  readonly observations: readonly SourceMatterObservation[];
  readonly nowIso: string;
  /** 可选同授权域跨次读取动作轨记忆（仅在同 authGeneration 内保留，撤权/切换即清空）。 */
  readonly priorTrackMemory?: ReadonlyMap<string, ActionTrackMemoryEntry>;
  /** R05 (S07): 各来源当前注册实例代次映射，纳入动作记忆键防止同 ID 重装后沿用旧实例序号。 */
  readonly sourceGenerations?: Readonly<Record<string, number>>;
  readonly onTrackMemoryUpdated?: (next: ReadonlyMap<string, ActionTrackMemoryEntry>) => void;
}

interface ActionTrackState {
  readonly trackKey: string;
  readonly memoryKey: string;
  latestSeq: number;
  latestRoundKey: string;
  latestObservedMs: number;
  currentObs: SourceMatterObservation;
  wasDone: boolean;
  reopenCount: number;
}

const DEGRADED_SEVERITY: Record<SourceAvailabilityStatus, number> = {
  unauthorized: 5,
  version_mismatch: 4,
  unavailable: 3,
  stale: 2,
  not_installed: 1,
  empty: 0,
  ready: 0,
};

function isHealthySourceStatus(status: SourceAvailabilityStatus): boolean {
  return status === "ready" || status === "empty";
}

function pickLatestIsoTimestamp(values: readonly (string | null | undefined)[]): string | null {
  let bestIso: string | null = null;
  let bestMs = -Infinity;
  for (const raw of values) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestIso = raw.trim();
    }
  }
  return bestIso;
}

/** 聚合派生投影级值守态：仅在已授权、已绑定且存在有效健康来源时才可能为 listening，绝不伪造值守中。 */
function deriveAggregatedDuty(
  diagnostics: readonly SourceDiagnostic[],
): SourceDutyStatus {
  const healthyListening: SourceDutyStatus[] = [];
  const healthyDuty: SourceDutyStatus[] = [];
  const allDuty: SourceDutyStatus[] = [];
  let hasDegradedOrStaleSource = diagnostics.length === 0;

  for (const diag of diagnostics) {
    const cleanDuty = sanitizeDutyStatus(diag.duty);
    if (cleanDuty) {
      allDuty.push(cleanDuty);
    }
    if (!isHealthySourceStatus(diag.status)) {
      hasDegradedOrStaleSource = true;
      continue;
    }
    if (cleanDuty) {
      healthyDuty.push(cleanDuty);
      if (cleanDuty.state === "listening" && cleanDuty.listening) {
        healthyListening.push(cleanDuty);
      } else if (cleanDuty.state === "stale") {
        hasDegradedOrStaleSource = true;
      }
    }
  }

  if (healthyListening.length > 0) {
    const verified =
      healthyListening.some((d) => d.verified === true) &&
      !healthyListening.some((d) => d.verified === false);
    const scopeLabel =
      healthyListening.find((d) => typeof d.scopeLabel === "string" && d.scopeLabel.length > 0)
        ?.scopeLabel ?? null;
    return {
      state: "listening",
      listening: true,
      verified,
      lastReceiveAt: pickLatestIsoTimestamp(healthyDuty.map((d) => d.lastReceiveAt)),
      lastApprovalAt: pickLatestIsoTimestamp(healthyDuty.map((d) => d.lastApprovalAt)),
      scopeLabel,
    };
  }

  if (hasDegradedOrStaleSource) {
    const scopeLabel =
      allDuty.find((d) => typeof d.scopeLabel === "string" && d.scopeLabel.length > 0)
        ?.scopeLabel ?? null;
    return {
      state: "stale",
      listening: false,
      verified: false,
      lastReceiveAt: pickLatestIsoTimestamp(allDuty.map((d) => d.lastReceiveAt)),
      lastApprovalAt: pickLatestIsoTimestamp(allDuty.map((d) => d.lastApprovalAt)),
      scopeLabel,
    };
  }

  const idleSource = healthyDuty.find((d) => d.state === "idle");
  return {
    state: "idle",
    listening: false,
    verified: idleSource?.verified ?? false,
    lastReceiveAt: pickLatestIsoTimestamp(healthyDuty.map((d) => d.lastReceiveAt)),
    lastApprovalAt: pickLatestIsoTimestamp(healthyDuty.map((d) => d.lastApprovalAt)),
    scopeLabel: idleSource?.scopeLabel ?? null,
  };
}

function deriveDefaultOpenTarget(
  diagnostics: readonly SourceDiagnostic[],
): OpenTarget | undefined {
  for (const diag of diagnostics) {
    if (
      isHealthySourceStatus(diag.status) &&
      diag.duty?.state === "listening" &&
      diag.duty.listening
    ) {
      const target = sanitizeOpenTarget(diag.defaultOpenTarget);
      if (target) return target;
    }
  }
  for (const diag of diagnostics) {
    if (isHealthySourceStatus(diag.status)) {
      const target = sanitizeOpenTarget(diag.defaultOpenTarget);
      if (target) return target;
    }
  }
  return undefined;
}

// 来源诊断也会完整返回给消费方，需与事项链接使用同一校验规则。
function publicSourceDiagnostic(source: SourceDiagnostic): SourceDiagnostic {
  const { defaultOpenTarget, ...diagnostic } = source;
  const target = sanitizeOpenTarget(defaultOpenTarget);
  return target ? { ...diagnostic, defaultOpenTarget: target } : diagnostic;
}

function makeClosedProjection(input: {
  readonly availability: ProjectionAvailability;
  readonly scope: AssistantScope | null;
  readonly engineId: string | null;
  readonly sourceDiagnostics: readonly SourceDiagnostic[];
  readonly degradedReasons: readonly string[];
  readonly nowIso: string;
}): YuguangMatterProjection {
  return {
    contractVersion: PROJECTION_CONTRACT_VERSION,
    contractMinor: PROJECTION_CONTRACT_MINOR,
    pluginId: YUGUANG_PLUGIN_ID,
    readOnlyMode: true,
    availability: input.availability,
    trustworthyZero: false,
    degradedReasons: [...input.degradedReasons],
    scope: input.scope,
    engineId: input.engineId,
    updatedAt: input.nowIso,
    duty: {
      state: "unknown",
      listening: false,
      verified: false,
      lastReceiveAt: null,
      lastApprovalAt: null,
      scopeLabel: null,
    },
    counts: {
      waitingDecision: 0,
      inProgress: 0,
      todoTotal: 0,
      discoveryCount: 0,
      doneCount: 0,
    },
    waitingDecision: [],
    inProgress: [],
    discoveries: [],
    sources: input.sourceDiagnostics.map(publicSourceDiagnostic),
    ignoredOrdinaryChatCount: 0,
    deduplicatedEventCount: 0,
    outOfOrderDroppedCount: 0,
    replacesNativeTaskCounts: false,
    replacesApprovalCounts: false,
  };
}

function comparePriority(a: "high" | "normal" | "low", b: "high" | "normal" | "low"): number {
  const rank = { high: 0, normal: 1, low: 2 };
  return rank[a] - rank[b];
}

/**
 * 余光统一事项投影核心决策函数（单一决策源，严禁另建第二份待办存储）。
 * 当前会话查询、主动提醒只读摘要与未来多仓只读侧栏消费均复用本函数结果。
 */
export function projectUnifiedMatters(
  input: ProjectMattersInput,
): YuguangMatterProjection {
  if (!input.enabled) {
    return makeClosedProjection({
      availability: "disabled",
      scope: null,
      engineId: input.engineId,
      sourceDiagnostics: input.sourceDiagnostics,
      degradedReasons: ["plugin_disabled"],
      nowIso: input.nowIso,
    });
  }

  if (input.identityStatus !== "bound" || !input.scope) {
    const availability: ProjectionAvailability =
      input.identityStatus === "bound" ? "unbound" : input.identityStatus;
    return makeClosedProjection({
      availability,
      scope: null,
      engineId: input.engineId,
      sourceDiagnostics: input.sourceDiagnostics,
      degradedReasons: [`identity_${availability}`],
      nowIso: input.nowIso,
    });
  }

  const activeScope = input.scope;
  const activeScopeKey = buildScopeKey(activeScope);

  // 1. 核验全部来源状态，严禁将未知/降级/错版/未安装/过期/未授权伪装成可信零值
  const degradedReasons: string[] = [];
  let worstDegradedStatus: ProjectionAvailability | null = null;
  let worstSeverity = 0;

  if (input.sourceDiagnostics.length === 0) {
    degradedReasons.push("no_source_registered");
    worstDegradedStatus = "not_installed";
    worstSeverity = DEGRADED_SEVERITY.not_installed;
  } else {
    const hasHealthyBuiltinSource = input.sourceDiagnostics.some(
      (diag) => diag.kind === "builtin_host" && isHealthySourceStatus(diag.status),
    );
    for (const diag of input.sourceDiagnostics) {
      if (!isHealthySourceStatus(diag.status)) {
        const detail = diag.reason
          ? `${diag.sourceId}:${diag.status}(${sanitizePublicText(diag.reason, 80)})`
          : `${diag.sourceId}:${diag.status}`;
        degradedReasons.push(detail);
        // A3: 内建健康且已注册可选源（contractVersion > 0）尚未上报首帧时，保留 sources 级 not_installed，
        // 聚合 availability 归为 unavailable 避免误判余光整插件未安装；真正未装/已卸载（contractVersion === 0）维持既有 not_installed 契约
        const aggregateStatus: SourceAvailabilityStatus =
          diag.status === "not_installed" &&
          diag.kind === "optional_provider" &&
          diag.contractVersion > 0 &&
          hasHealthyBuiltinSource
            ? "unavailable"
            : diag.status;
        const sev = DEGRADED_SEVERITY[aggregateStatus];
        if (sev > worstSeverity) {
          worstSeverity = sev;
          worstDegradedStatus = aggregateStatus;
        }
      }
    }
  }

  // 2. 按严格授权域过滤、按 (来源+事项+动作+轮次+授权域) 去重，并按动作轨裁决乱序/已办/重开
  const seenDedupSeq = new Map<string, number>();
  const ignoredOrdinaryChatKeys = new Set<string>();
  const tracks = new Map<string, ActionTrackState>();
  // A1: 记录相对跨次记忆出现序号回退的动作轨，若本批未能还原该轨最新状态则降级为不可信
  const regressedPriorTracks = new Map<string, string>();

  let deduplicatedEventCount = 0;
  let outOfOrderDroppedCount = 0;
  let ignoredOrdinaryChatCount = 0;

  for (const obs of input.observations) {
    // 严格授权域隔离：跨宿主、跨用户域、跨助理、跨引擎或旧授权代次一律直接丢弃
    if (buildScopeKey(obs.authDomain) !== activeScopeKey) {
      continue;
    }

    const dedupKey = buildObservationDedupKey(obs);
    const prevSeqForDedup = seenDedupSeq.get(dedupKey);
    if (prevSeqForDedup !== undefined) {
      if (obs.sourceSeq === prevSeqForDedup) {
        deduplicatedEventCount += 1;
        continue;
      }
      if (obs.sourceSeq < prevSeqForDedup) {
        outOfOrderDroppedCount += 1;
        continue;
      }
    }
    seenDedupSeq.set(dedupKey, obs.sourceSeq);

    // 普通闲聊绝不计入待办或事项列表
    if (obs.kind === "ordinary_chat") {
      if (!ignoredOrdinaryChatKeys.has(dedupKey)) {
        ignoredOrdinaryChatKeys.add(dedupKey);
        ignoredOrdinaryChatCount += 1;
      }
      continue;
    }

    const trackKey = buildActionTrackKey(obs);
    const srcGen = input.sourceGenerations?.[obs.sourceId];
    // R05 (S07): 将来源注册实例代次纳入动作记忆键，同 ID 重装后新实例从 seq=1 起步，同实例内乱序守卫保持不变
    const memoryKey = srcGen !== undefined ? `${trackKey}::sg${srcGen}` : trackKey;
    const observedMs = Date.parse(obs.observedAt);
    const safeObservedMs = Number.isFinite(observedMs) ? observedMs : 0;
    const existing = tracks.get(trackKey);

    if (!existing) {
      const prior = input.priorTrackMemory?.get(memoryKey);
      if (prior) {
        if (obs.sourceSeq < prior.latestSeq) {
          outOfOrderDroppedCount += 1;
          regressedPriorTracks.set(trackKey, obs.sourceId);
          continue;
        }
        if (
          obs.sourceSeq === prior.latestSeq &&
          obs.roundKey !== prior.latestRoundKey &&
          safeObservedMs <= prior.latestObservedMs
        ) {
          outOfOrderDroppedCount += 1;
          regressedPriorTracks.set(trackKey, obs.sourceId);
          continue;
        }
        const isNowActive = obs.state === "waiting_decision" || obs.state === "in_progress";
        const isNowDone = obs.state === "done" || obs.state === "dismissed";
        let reopenCount = prior.reopenCount;
        let wasDone = prior.wasDone;
        if (prior.wasDone && isNowActive && obs.roundKey !== prior.latestRoundKey) {
          reopenCount += 1;
          wasDone = false;
        } else if (prior.wasDone && isNowActive && obs.sourceSeq > prior.latestSeq) {
          reopenCount += 1;
          wasDone = false;
        } else if (isNowDone) {
          wasDone = true;
        }
        tracks.set(trackKey, {
          trackKey,
          memoryKey,
          latestSeq: obs.sourceSeq,
          latestRoundKey: obs.roundKey,
          latestObservedMs: safeObservedMs,
          currentObs: obs,
          wasDone,
          reopenCount,
        });
        continue;
      }
      tracks.set(trackKey, {
        trackKey,
        memoryKey,
        latestSeq: obs.sourceSeq,
        latestRoundKey: obs.roundKey,
        latestObservedMs: safeObservedMs,
        currentObs: obs,
        wasDone: obs.state === "done" || obs.state === "dismissed",
        reopenCount: 0,
      });
      continue;
    }

    // 乱序守卫：旧序号严禁覆盖新状态（例如旧待办不能把已办回退成待办）
    if (obs.sourceSeq < existing.latestSeq) {
      outOfOrderDroppedCount += 1;
      continue;
    }

    if (obs.sourceSeq === existing.latestSeq) {
      if (obs.roundKey === existing.latestRoundKey) {
        deduplicatedEventCount += 1;
        continue;
      }
      if (safeObservedMs <= existing.latestObservedMs) {
        outOfOrderDroppedCount += 1;
        continue;
      }
    }

    // 合法推进：识别已办 -> 新轮次重开
    const isNowActive = obs.state === "waiting_decision" || obs.state === "in_progress";
    const isNowDone = obs.state === "done" || obs.state === "dismissed";
    if (existing.wasDone && isNowActive) {
      existing.reopenCount += 1;
      existing.wasDone = false;
    } else if (isNowDone) {
      existing.wasDone = true;
    }

    existing.latestSeq = obs.sourceSeq;
    existing.latestRoundKey = obs.roundKey;
    existing.latestObservedMs = safeObservedMs;
    existing.currentObs = obs;
  }

  // 3. 生成唯一分桶投影（无关发现与非待办绝不计入 todoTotal / waitingDecision）
  const waitingDecision: ProjectedMatter[] = [];
  const inProgress: ProjectedMatter[] = [];
  const discoveries: ProjectedDiscovery[] = [];
  let doneCount = 0;

  for (const track of tracks.values()) {
    const obs = track.currentObs;
    const dedupKey = buildObservationDedupKey(obs);
    const title = sanitizePublicText(obs.title, 160) || "未命名事项";
    const summary = sanitizePublicText(obs.summary, 400);
    const statusLabel = sanitizePublicText(obs.statusLabel, 80) || "状态更新";
    const targetRef = obs.targetRef ? sanitizePublicText(obs.targetRef, 160) : undefined;
    const openTarget = sanitizeOpenTarget(obs.openTarget);
    const evidenceRefs = obs.evidenceRefs.map((ref) => ({
      refId: sanitizePublicText(ref.refId, 160) || ref.refId,
      label: sanitizePublicText(ref.label, 120) || ref.label,
      observedAt: ref.observedAt,
    }));

    if (obs.state === "done") {
      doneCount += 1;
      continue;
    }
    if (obs.state === "dismissed") {
      continue;
    }

    // 强制不变量：discovery 即使上游误标 countsAsTodo=true，也绝不计入待办
    if (obs.kind === "discovery" || !obs.countsAsTodo) {
      discoveries.push({
        trackKey: track.trackKey,
        dedupKey,
        sourceId: obs.sourceId,
        matterId: obs.matterId,
        actionKey: obs.actionKey,
        latestRoundKey: track.latestRoundKey,
        latestSeq: track.latestSeq,
        countsAsTodo: false,
        title,
        summary,
        statusLabel,
        ...(targetRef ? { targetRef } : {}),
        ...(openTarget ? { openTarget } : {}),
        evidenceRefs,
        updatedAt: obs.observedAt,
      });
      continue;
    }

    const bucket = obs.state === "waiting_decision" ? "waiting_decision" : "in_progress";
    const projected: ProjectedMatter = {
      trackKey: track.trackKey,
      dedupKey,
      sourceId: obs.sourceId,
      matterId: obs.matterId,
      actionKey: obs.actionKey,
      latestRoundKey: track.latestRoundKey,
      latestSeq: track.latestSeq,
      state: obs.state,
      bucket,
      countsAsTodo: true,
      title,
      summary,
      statusLabel,
      priority: obs.priority,
      reopenCount: track.reopenCount,
      ...(targetRef ? { targetRef } : {}),
      ...(openTarget ? { openTarget } : {}),
      evidenceRefs,
      updatedAt: obs.observedAt,
    };

    if (bucket === "waiting_decision") {
      waitingDecision.push(projected);
    } else {
      inProgress.push(projected);
    }
  }

  const sortMatters = (a: ProjectedMatter, b: ProjectedMatter) => {
    const prio = comparePriority(a.priority, b.priority);
    if (prio !== 0) return prio;
    const time = b.updatedAt.localeCompare(a.updatedAt);
    if (time !== 0) return time;
    return a.trackKey.localeCompare(b.trackKey);
  };

  waitingDecision.sort(sortMatters);
  inProgress.sort(sortMatters);
  discoveries.sort((a, b) => {
    const time = b.updatedAt.localeCompare(a.updatedAt);
    return time !== 0 ? time : a.trackKey.localeCompare(b.trackKey);
  });

  // A1: 存在相对跨次记忆的序号回退且本批无法还原该动作轨最新事项时，标记来源序号回退降级，绝不按可信零发布
  const unresolvedRegressedSources = new Set<string>();
  for (const [trackKey, sourceId] of regressedPriorTracks.entries()) {
    if (!tracks.has(trackKey)) {
      unresolvedRegressedSources.add(sourceId);
    }
  }
  if (unresolvedRegressedSources.size > 0) {
    for (const sourceId of unresolvedRegressedSources) {
      degradedReasons.push(`${sourceId}:stale(来源快照序号回退，无法还原最新事项状态)`);
    }
    if (DEGRADED_SEVERITY.stale > worstSeverity) {
      worstSeverity = DEGRADED_SEVERITY.stale;
      worstDegradedStatus = "stale";
    }
  }

  const todoTotal = waitingDecision.length + inProgress.length;
  const hasVisibleItems = todoTotal > 0 || discoveries.length > 0;
  const hasDegraded = degradedReasons.length > 0;

  let availability: ProjectionAvailability;
  let trustworthyZero: boolean;

  if (hasVisibleItems) {
    availability = "ready";
    // A4: 仅含健康低打扰发现（todoTotal === 0 且全部来源健康无降级）时判定可信零并保留发现列表
    trustworthyZero = todoTotal === 0 && !hasDegraded;
  } else if (hasDegraded && worstDegradedStatus) {
    // 关键安全不变量：未知/降级/过期/错版/未安装/未授权绝不能冒充可信零值
    availability = worstDegradedStatus;
    trustworthyZero = false;
  } else {
    availability = "empty";
    trustworthyZero = true;
  }

  if (input.onTrackMemoryUpdated) {
    const nextMemory = new Map<string, ActionTrackMemoryEntry>(input.priorTrackMemory ?? []);
    for (const track of tracks.values()) {
      // R05: 同 trackKey 若存在旧来源实例代次残留记忆，一并清理避免内存滞留
      const prefix = `${track.trackKey}::sg`;
      for (const existingKey of [...nextMemory.keys()]) {
        if (
          existingKey !== track.memoryKey &&
          (existingKey === track.trackKey || existingKey.startsWith(prefix))
        ) {
          nextMemory.delete(existingKey);
        }
      }
      nextMemory.set(track.memoryKey, {
        latestSeq: track.latestSeq,
        latestRoundKey: track.latestRoundKey,
        latestObservedMs: track.latestObservedMs,
        wasDone: track.wasDone,
        reopenCount: track.reopenCount,
      });
    }
    input.onTrackMemoryUpdated(nextMemory);
  }

  const duty = deriveAggregatedDuty(input.sourceDiagnostics);
  const defaultOpenTarget = deriveDefaultOpenTarget(input.sourceDiagnostics);

  return {
    contractVersion: PROJECTION_CONTRACT_VERSION,
    contractMinor: PROJECTION_CONTRACT_MINOR,
    pluginId: YUGUANG_PLUGIN_ID,
    readOnlyMode: true,
    availability,
    trustworthyZero,
    degradedReasons,
    scope: activeScope,
    engineId: activeScope.engineId,
    updatedAt: input.nowIso,
    duty,
    ...(defaultOpenTarget ? { defaultOpenTarget } : {}),
    counts: {
      waitingDecision: waitingDecision.length,
      inProgress: inProgress.length,
      todoTotal,
      discoveryCount: discoveries.length,
      doneCount,
    },
    waitingDecision,
    inProgress,
    discoveries,
    sources: input.sourceDiagnostics.map(publicSourceDiagnostic),
    ignoredOrdinaryChatCount,
    deduplicatedEventCount,
    outOfOrderDroppedCount,
    replacesNativeTaskCounts: false,
    replacesApprovalCounts: false,
  };
}

function toSummaryItem(
  item: ProjectedMatter | ProjectedDiscovery,
  bucket: "waiting_decision" | "in_progress" | "discovery",
): SummaryItem {
  return {
    sourceId: item.sourceId,
    matterId: item.matterId,
    actionKey: item.actionKey,
    latestRoundKey: item.latestRoundKey,
    bucket,
    countsAsTodo: item.countsAsTodo,
    title: item.title,
    statusLabel: item.statusLabel,
    priority: "priority" in item ? item.priority : "low",
    reopenCount: "reopenCount" in item ? item.reopenCount : 0,
    ...(item.openTarget ? { openTarget: item.openTarget } : {}),
    updatedAt: item.updatedAt,
  };
}

/**
 * 由唯一事项投影直接派生只读摘要（供主动提醒与未来侧栏消费）。
 * 通过纯视图派生结构保证与当前会话查询 100% 同源一致，杜绝第二份待办真值。
 */
export function deriveReadOnlySummary(
  projection: YuguangMatterProjection,
): YuguangReadOnlySummary {
  return {
    contractVersion: projection.contractVersion,
    ...(projection.contractMinor !== undefined ? { contractMinor: projection.contractMinor } : {}),
    pluginId: projection.pluginId,
    readOnlyMode: true,
    availability: projection.availability,
    trustworthyZero: projection.trustworthyZero,
    degradedReasons: [...projection.degradedReasons],
    scope: projection.scope,
    engineId: projection.engineId,
    updatedAt: projection.updatedAt,
    ...(projection.duty ? { duty: { ...projection.duty } } : {}),
    ...(projection.defaultOpenTarget ? { defaultOpenTarget: { ...projection.defaultOpenTarget } } : {}),
    counts: { ...projection.counts },
    waitingDecision: projection.waitingDecision.map((item) =>
      toSummaryItem(item, "waiting_decision"),
    ),
    inProgress: projection.inProgress.map((item) =>
      toSummaryItem(item, "in_progress"),
    ),
    discoveries: projection.discoveries.map((item) =>
      toSummaryItem(item, "discovery"),
    ),
    sources: [...projection.sources],
    replacesNativeTaskCounts: false,
    replacesApprovalCounts: false,
  };
}
