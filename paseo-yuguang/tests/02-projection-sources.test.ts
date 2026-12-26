import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantScope, HostAgentSummary } from "../shared/identity.ts";
import {
  SOURCE_CONTRACT_VERSION,
  type SourceAdapter,
  type SourceMatterObservation,
} from "../shared/source-contract.ts";
import {
  deriveReadOnlySummary,
  projectUnifiedMatters,
} from "../server/projection-engine.ts";
import { SourceAdapterRegistry } from "../server/source-registry.ts";
import { PaseoSessionWatchSource } from "../server/paseo-session-source.ts";

const SCOPE_A: AssistantScope = {
  hostId: "host-alpha",
  userScope: "user-01",
  assistantId: "assistant-1",
  engineId: "hermes-acp",
  authGeneration: 1,
};

function makeObs(
  overrides: Partial<SourceMatterObservation> &
    Pick<SourceMatterObservation, "matterId" | "actionKey" | "roundKey" | "sourceSeq">,
): SourceMatterObservation {
  return {
    sourceId: "paseo-session-watch",
    observedAt: "2026-12-25T10:00:00.000Z",
    kind: "actionable",
    state: "waiting_decision",
    countsAsTodo: true,
    title: "审批请求",
    summary: "需要用户确认只读动作",
    statusLabel: "待确认",
    priority: "high",
    evidenceRefs: [
      { refId: "ev-1", label: "宿主事件", observedAt: "2026-12-25T10:00:00.000Z" },
    ],
    stale: false,
    authDomain: SCOPE_A,
    ...overrides,
  };
}

describe("Slice 2: Projection Decision Engine, Dedup/Ordering/Reopen & Versioned Source Adapters", () => {
  it("deduplicates by source+matter+action+round+authDomain, ignores ordinary chat & non-todo discoveries, and keeps summary consistent", () => {
    const observations: SourceMatterObservation[] = [
      // Duplicate exact event (must count once)
      makeObs({ matterId: "m-1", actionKey: "permission", roundKey: "r1", sourceSeq: 1 }),
      makeObs({ matterId: "m-1", actionKey: "permission", roundKey: "r1", sourceSeq: 1 }),
      // Informational discovery (must NOT count as todo)
      makeObs({
        matterId: "m-discovery",
        actionKey: "insight",
        roundKey: "r1",
        sourceSeq: 2,
        kind: "discovery",
        state: "waiting_decision",
        countsAsTodo: true, // even if mis-set by adapter, discovery MUST NOT count as todo!
        title: "普通新发现",
        statusLabel: "新发现",
      }),
      // Ordinary chat (must be ignored completely)
      makeObs({
        matterId: "m-chat",
        actionKey: "chat",
        roundKey: "r1",
        sourceSeq: 3,
        kind: "ordinary_chat",
        state: "in_progress",
        countsAsTodo: false,
        title: "日常闲聊",
        statusLabel: "聊天中",
      }),
      // Cross-generation leak from old authGeneration=0 (must be dropped)
      makeObs({
        matterId: "m-old-gen",
        actionKey: "permission",
        roundKey: "r1",
        sourceSeq: 4,
        authDomain: { ...SCOPE_A, authGeneration: 0 },
      }),
    ];

    const projection = projectUnifiedMatters({
      enabled: true,
      identityStatus: "bound",
      scope: SCOPE_A,
      engineId: SCOPE_A.engineId,
      sourceDiagnostics: [
        {
          sourceId: "paseo-session-watch",
          displayName: "Paseo 会话只读看护",
          kind: "builtin_host",
          contractVersion: SOURCE_CONTRACT_VERSION,
          expectedContractVersion: SOURCE_CONTRACT_VERSION,
          status: "ready",
          stale: false,
          itemCount: 5,
          observedAt: "2026-12-25T10:00:00.000Z",
          reason: null,
        },
      ],
      observations,
      nowIso: "2026-12-25T10:01:00.000Z",
    });

    assert.equal(projection.availability, "ready");
    assert.equal(projection.counts.waitingDecision, 1);
    assert.equal(projection.counts.todoTotal, 1);
    assert.equal(projection.counts.discoveryCount, 1);
    assert.equal(projection.ignoredOrdinaryChatCount, 1);
    assert.equal(projection.deduplicatedEventCount, 1);
    assert.equal(projection.discoveries[0]?.countsAsTodo, false);

    const summary = deriveReadOnlySummary(projection);
    assert.deepEqual(summary.counts, projection.counts);
    assert.equal(summary.waitingDecision.length, 1);
    assert.equal(summary.discoveries.length, 1);
    assert.equal(summary.waitingDecision[0]?.matterId, "m-1");
  });

  it("handles out-of-order events, done completion, and new-round reopen without state regression", () => {
    const observations: SourceMatterObservation[] = [
      // Newer done event arrives FIRST (seq=5)
      makeObs({
        matterId: "m-2",
        actionKey: "permission",
        roundKey: "r1",
        sourceSeq: 5,
        state: "done",
        statusLabel: "已办",
      }),
      // Out-of-order older waiting event arrives LATER (seq=2) -> must NOT reopen or regress!
      makeObs({
        matterId: "m-2",
        actionKey: "permission",
        roundKey: "r1",
        sourceSeq: 2,
        state: "waiting_decision",
        statusLabel: "待确认",
      }),
      // Another matter: seq=1 waiting -> seq=2 done -> seq=3 new round r2 reopens!
      makeObs({
        matterId: "m-reopen",
        actionKey: "turn_error",
        roundKey: "r1",
        sourceSeq: 1,
        state: "waiting_decision",
      }),
      makeObs({
        matterId: "m-reopen",
        actionKey: "turn_error",
        roundKey: "r1",
        sourceSeq: 2,
        state: "done",
      }),
      makeObs({
        matterId: "m-reopen",
        actionKey: "turn_error",
        roundKey: "r2",
        sourceSeq: 3,
        state: "waiting_decision",
        statusLabel: "重新出现异常",
      }),
    ];

    const projection = projectUnifiedMatters({
      enabled: true,
      identityStatus: "bound",
      scope: SCOPE_A,
      engineId: SCOPE_A.engineId,
      sourceDiagnostics: [
        {
          sourceId: "paseo-session-watch",
          displayName: "Paseo 会话只读看护",
          kind: "builtin_host",
          contractVersion: SOURCE_CONTRACT_VERSION,
          expectedContractVersion: SOURCE_CONTRACT_VERSION,
          status: "ready",
          stale: false,
          itemCount: 5,
          observedAt: "2026-12-25T10:00:00.000Z",
          reason: null,
        },
      ],
      observations,
      nowIso: "2026-12-25T10:01:00.000Z",
    });

    assert.equal(projection.counts.waitingDecision, 1);
    assert.equal(projection.counts.doneCount, 1);
    assert.equal(projection.outOfOrderDroppedCount, 1);
    assert.equal(projection.waitingDecision[0]?.matterId, "m-reopen");
    assert.equal(projection.waitingDecision[0]?.latestRoundKey, "r2");
    assert.equal(projection.waitingDecision[0]?.reopenCount, 1);
  });

  it("distinguishes not_installed, unavailable, stale, version_mismatch, unauthorized, and empty (unknown NEVER fakes trustworthyZero)", async () => {
    const registry = new SourceAdapterRegistry();
    registry.declareExpectedSource("optional-uninstalled", "可选未装源");

    const badVersionAdapter: SourceAdapter = {
      sourceId: "optional-bad-ver",
      displayName: "错版可选源",
      contractVersion: 99,
      kind: "optional_provider",
      readSnapshot: () => ({
        sourceId: "optional-bad-ver",
        contractVersion: 99,
        status: "empty",
        observedAt: "2026-12-25T10:00:00.000Z",
        observations: [],
      }),
    };
    const staleAdapter: SourceAdapter = {
      sourceId: "optional-stale",
      displayName: "过期可选源",
      contractVersion: SOURCE_CONTRACT_VERSION,
      kind: "optional_provider",
      readSnapshot: () => ({
        sourceId: "optional-stale",
        contractVersion: SOURCE_CONTRACT_VERSION,
        status: "empty",
        observedAt: "2026-12-25T08:00:00.000Z", // 2 hours old (> 30m TTL)
        observations: [],
      }),
    };
    const unauthAdapter: SourceAdapter = {
      sourceId: "optional-unauth",
      displayName: "未授权可选源",
      contractVersion: SOURCE_CONTRACT_VERSION,
      kind: "optional_provider",
      readSnapshot: () => ({
        sourceId: "optional-unauth",
        contractVersion: SOURCE_CONTRACT_VERSION,
        status: "unauthorized",
        observedAt: "2026-12-25T10:00:00.000Z",
        reason: "token revoked",
        observations: [],
      }),
    };
    const throwingAdapter: SourceAdapter = {
      sourceId: "optional-down",
      displayName: "不可用可选源",
      contractVersion: SOURCE_CONTRACT_VERSION,
      kind: "optional_provider",
      readSnapshot: () => {
        throw new Error("provider socket offline");
      },
    };

    registry.register(badVersionAdapter);
    registry.register(staleAdapter);
    registry.register(unauthAdapter);
    registry.register(throwingAdapter);

    const nowMs = Date.parse("2026-12-25T10:05:00.000Z");
    const batch = await registry.readAll({
      scope: SCOPE_A,
      nowMs,
      staleTtlMs: 30 * 60 * 1000,
      isScopeCurrent: () => true,
    });

    const byId = new Map(batch.diagnostics.map((d) => [d.sourceId, d]));
    assert.equal(byId.get("optional-uninstalled")?.status, "not_installed");
    assert.equal(byId.get("optional-bad-ver")?.status, "version_mismatch");
    assert.equal(byId.get("optional-stale")?.status, "stale");
    assert.equal(byId.get("optional-unauth")?.status, "unauthorized");
    assert.equal(byId.get("optional-down")?.status, "unavailable");

    const degradedProjection = projectUnifiedMatters({
      enabled: true,
      identityStatus: "bound",
      scope: SCOPE_A,
      engineId: SCOPE_A.engineId,
      sourceDiagnostics: batch.diagnostics,
      observations: batch.observations,
      nowIso: new Date(nowMs).toISOString(),
    });
    // CRITICAL: unknown / degraded sources MUST NOT appear as a trustworthy zero!
    assert.equal(degradedProjection.trustworthyZero, false);
    assert.notEqual(degradedProjection.availability, "empty");
    assert.equal(degradedProjection.degradedReasons.length >= 5, true);

    // Conversely, a genuinely healthy empty source yields availability="empty" and trustworthyZero=true
    const healthyEmpty = projectUnifiedMatters({
      enabled: true,
      identityStatus: "bound",
      scope: SCOPE_A,
      engineId: SCOPE_A.engineId,
      sourceDiagnostics: [
        {
          sourceId: "paseo-session-watch",
          displayName: "Paseo 会话只读看护",
          kind: "builtin_host",
          contractVersion: SOURCE_CONTRACT_VERSION,
          expectedContractVersion: SOURCE_CONTRACT_VERSION,
          status: "empty",
          stale: false,
          itemCount: 0,
          observedAt: "2026-12-25T10:05:00.000Z",
          reason: null,
        },
      ],
      observations: [],
      nowIso: "2026-12-25T10:05:00.000Z",
    });
    assert.equal(healthyEmpty.availability, "empty");
    assert.equal(healthyEmpty.trustworthyZero, true);
    assert.deepEqual(healthyEmpty.degradedReasons, []);
  });

  it("reads Paseo host sessions & hooks, clears error on subsequent completed turn (W12-20 fix), and tracks handoff children (W12-08 fix)", async () => {
    const source = new PaseoSessionWatchSource();
    const agents: HostAgentSummary[] = [
      {
        id: "assistant-1",
        hostId: "host-alpha",
        provider: "hermes/default",
        status: "idle",
        title: "余光助理",
      },
      {
        id: "child-perm",
        hostId: "host-alpha",
        parentAgentId: "assistant-1",
        provider: "codex/gpt-5",
        status: "running",
        title: "核对导出脚本",
        requiresAttention: true,
        attentionReason: "permission",
        pendingPermissionsCount: 1,
        updatedAt: "2026-12-25T10:02:00.000Z",
      },
      {
        id: "handoff-worker",
        hostId: "host-alpha",
        provider: "codex/gpt-5",
        status: "running",
        title: "只读接力核查",
        labels: { "paseo.handoff-from-session-id": "assistant-1" },
        updatedAt: "2026-12-25T10:03:00.000Z",
      },
      {
        id: "recoverable-child",
        hostId: "host-alpha",
        parentAgentId: "assistant-1",
        provider: "codex/gpt-5",
        status: "idle",
        title: "自愈子任务",
        updatedAt: "2026-12-25T10:01:00.000Z",
      },
    ];
    source.setHostReader({
      listAgents: async () => agents,
      listWorkspaces: async () => [],
    });

    const scopeKey = "host-alpha::user-01::assistant-1::hermes-acp::g1";
    // Simulate turn failure followed by subsequent turn completion (W12-20 regression fix)
    source.observeHook(
      {
        eventName: "agent.turn.after",
        hostId: "host-alpha",
        agentId: "recoverable-child",
        parentAgentId: "assistant-1",
        turnId: "t-1",
        turnOutcome: "failed",
        observedAt: "2026-12-25T10:01:30.000Z",
      },
      scopeKey,
    );
    source.observeHook(
      {
        eventName: "agent.turn.after",
        hostId: "host-alpha",
        agentId: "recoverable-child",
        parentAgentId: "assistant-1",
        turnId: "t-2",
        turnOutcome: "completed",
        observedAt: "2026-12-25T10:02:30.000Z",
      },
      scopeKey,
    );

    const res = await source.readSnapshot({
      scope: SCOPE_A,
      nowMs: Date.parse("2026-12-25T10:04:00.000Z"),
      staleTtlMs: 30 * 60 * 1000,
    });
    assert.equal(res.status, "ready");

    const projection = projectUnifiedMatters({
      enabled: true,
      identityStatus: "bound",
      scope: SCOPE_A,
      engineId: SCOPE_A.engineId,
      sourceDiagnostics: [
        {
          sourceId: source.sourceId,
          displayName: source.displayName,
          kind: source.kind,
          contractVersion: res.contractVersion,
          expectedContractVersion: SOURCE_CONTRACT_VERSION,
          status: res.status,
          stale: false,
          itemCount: res.observations.length,
          observedAt: res.observedAt,
          reason: null,
        },
      ],
      observations: res.observations,
      nowIso: "2026-12-25T10:04:00.000Z",
    });

    // child-perm -> waiting_decision, handoff-worker -> in_progress, recoverable-child -> done (not stuck in failed!)
    assert.equal(projection.counts.waitingDecision, 1);
    assert.equal(projection.waitingDecision[0]?.matterId, "session:child-perm");
    assert.equal(projection.counts.inProgress, 1);
    assert.equal(projection.inProgress[0]?.matterId, "session:handoff-worker");
    assert.equal(projection.counts.doneCount >= 1, true);
  });
});
