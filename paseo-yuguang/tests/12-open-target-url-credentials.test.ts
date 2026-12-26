import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  declaredOptionalReadOnlyFeedSchema,
  publishSourceSnapshotInputSchema,
} from "../shared/contracts.ts";
import {
  isSafeOpenTargetUrl,
  openTargetSchema,
  sanitizeOpenTarget,
  sourceMatterObservationSchema,
  sourceReadResultSchema,
  type OpenTarget,
  type SourceMatterObservation,
} from "../shared/source-contract.ts";
import {
  deriveReadOnlySummary,
  projectUnifiedMatters,
} from "../server/projection-engine.ts";
import { SourceAdapterRegistry } from "../server/source-registry.ts";

const MARKER = "DEMO_ONLY_123456";
const NOW_ISO = "2026-12-26T05:00:00.000Z";
const SCOPE = {
  hostId: "host-b3",
  userScope: "demo",
  assistantId: "asst-b3",
  engineId: "hermes-acp",
  authGeneration: 1,
} as const;

const FORBIDDEN_CREDENTIAL_URLS = [
  // 基础 query 凭据键（对齐 redact-secrets.ts）
  `https://example.invalid/review?access_token=${MARKER}`,
  `https://example.invalid/review?token=${MARKER}`,
  `https://example.invalid/review?refresh_token=${MARKER}`,
  `https://example.invalid/review?auth_token=${MARKER}`,
  `https://example.invalid/review?private_token=${MARKER}`,
  `https://example.invalid/review?oauth_token=${MARKER}`,
  `https://example.invalid/review?auth=${MARKER}`,
  `https://example.invalid/review?authorization=Bearer%20${MARKER}`,
  `https://example.invalid/review?password=${MARKER}`,
  `https://example.invalid/review?passwd=${MARKER}`,
  `https://example.invalid/review?pwd=${MARKER}`,
  `https://example.invalid/review?secret=${MARKER}`,
  `https://example.invalid/review?secret_key=${MARKER}`,
  `https://example.invalid/review?client_secret=${MARKER}`,
  `https://example.invalid/review?app_secret=${MARKER}`,
  `https://example.invalid/review?private_key=${MARKER}`,
  `https://example.invalid/review?api_key=${MARKER}`,
  `https://example.invalid/review?apikey=${MARKER}`,
  `https://example.invalid/review?x-api-key=${MARKER}`,
  `https://example.invalid/review?key=${MARKER}`,
  `https://example.invalid/review?sig=${MARKER}`,
  `https://example.invalid/review?signature=${MARKER}`,
  `https://example.invalid/review?credential=${MARKER}`,
  `https://example.invalid/review?jwt=${MARKER}`,
  `https://example.invalid/review?cookie=sid%3D${MARKER}`,
  `https://example.invalid/review?set-cookie=sid%3D${MARKER}`,
  // 大小写与连字符变体
  `https://example.invalid/review?ACCESS_TOKEN=${MARKER}`,
  `https://example.invalid/review?Access_Token=${MARKER}`,
  `https://example.invalid/review?access-token=${MARKER}`,
  `https://example.invalid/review?Api-Key=${MARKER}`,
  `https://example.invalid/review?tab=detail&TOKEN=${MARKER}`,
  `https://example.invalid/review?tab=detail;secret=${MARKER}`,
  // 空值与裸键
  "https://example.invalid/review?access_token=",
  "https://example.invalid/review?access_token",
  "https://example.invalid/review?%2561ccess_token",
  // 常见单重/双重/三重百分号编码、编码分隔符、空白与控制字符
  `https://example.invalid/review?%61ccess%5Ftoken=${MARKER}`,
  `https://example.invalid/review?%41%43%43%45%53%53%5F%54%4F%4B%45%4E=${MARKER}`,
  `https://example.invalid/review?%2561ccess%255ftoken=${MARKER}`,
  `https://example.invalid/review?%252561ccess_token=${MARKER}`,
  `https://example.invalid/review?access_token%3D${MARKER}`,
  `https://example.invalid/review?tab=1%26access_token%3D${MARKER}`,
  `https://example.invalid/review?tab=1%3Bapi_key%3D${MARKER}`,
  `https://example.invalid/review?x=%ZZ&%61ccess_token=${MARKER}`,
  `https://example.invalid/review?+access_token+=${MARKER}`,
  `https://example.invalid/review?%20access_token%20=${MARKER}`,
  `https://example.invalid/review?%00access_token=${MARKER}`,
  `https://example.invalid/review?redirect=https%3A%2F%2Fexample.invalid%2Fcb%3Faccess_token%3D${MARKER}`,
  `https://example.invalid/review?next=%23access_token%3D${MARKER}`,
  // fragment / SPA hash 路由及编码
  `https://example.invalid/review#access_token=${MARKER}`,
  `https://example.invalid/review#ACCESS_TOKEN=${MARKER}`,
  `https://example.invalid/review#/cb?access_token=${MARKER}`,
  "https://example.invalid/review#/cb?access_token",
  `https://example.invalid/review#tab=1&token=${MARKER}`,
  `https://example.invalid/review#tab=1;api_key=${MARKER}`,
  `https://example.invalid/review#%61ccess_token%3D${MARKER}`,
  `https://example.invalid/review#%2561ccess%255ftoken%253D${MARKER}`,
  `https://example.invalid/review#tab=1%26%256a%2577%2574%3D${MARKER}`,
  "https://example.invalid/review#access_token=",
  // paseo:// 结构化链接携带凭据 query/fragment
  `paseo://screen/task-board/detail?access_token=${MARKER}`,
  `paseo://screen/task-board/detail#token=${MARKER}`,
];

const VALID_SAFE_URLS = [
  "https://example.org/items/42?tab=detail",
  "https://tracker.example.com/item/123#section-1",
  "https://example.org/docs#token",
  "https://example.org/docs#auth",
  "https://example.org/docs?q=access_token&author=alice&keyword=hello&monkey=1&signature_mode=v2",
  "https://example.org/items/42?title=Tom%26Jerry&percent=100%",
  "https://example.org/items/42?title=100%25&filter=open%2Cclosed#overview",
  "https://example.org/items/42?redirect=https%3A%2F%2Fexample.org%2Fcb%3Ftab%3Ddetail",
  "https://example.org/items/42?msg=hello%26token",
  "paseo://screen/task-board/detail",
];

describe("B3: OpenTarget URL credential parameter validation (paseo-yuguang)", () => {
  it("rejects credential keys in query/fragment across case and encoding variants while preserving safe URLs", () => {
    for (const url of FORBIDDEN_CREDENTIAL_URLS) {
      assert.equal(isSafeOpenTargetUrl(url), false, `Must reject unsafe URL: ${url}`);
      assert.equal(
        openTargetSchema.safeParse({ kind: "external_url", url }).success,
        false,
        `openTargetSchema must reject: ${url}`,
      );
      assert.equal(
        sanitizeOpenTarget({ kind: "external_url", url }),
        undefined,
        `sanitizeOpenTarget must drop: ${url}`,
      );
    }

    for (const url of VALID_SAFE_URLS) {
      assert.equal(isSafeOpenTargetUrl(url), true, `Must preserve valid URL: ${url}`);
      assert.equal(
        openTargetSchema.safeParse({ kind: "external_url", url }).success,
        true,
        `openTargetSchema must allow: ${url}`,
      );
      assert.deepEqual(
        sanitizeOpenTarget({ kind: "external_url", url, label: "查看详情" }),
        { kind: "external_url", url, label: "查看详情" },
      );
    }
  });

  it("rejects unsafe matter openTarget and defaultOpenTarget across ingress schemas, SourceAdapterRegistry, and projection summary", async () => {
    const unsafeTarget: OpenTarget = {
      kind: "external_url",
      url: `https://example.invalid/review?access_token=${MARKER}`,
      label: "带凭据链接",
    };
    const unsafeHashTarget: OpenTarget = {
      kind: "external_url",
      url: `https://example.invalid/review#%2561ccess_token%253D${MARKER}`,
      label: "带编码 fragment 凭据",
    };

    const baseObs = {
      matterId: "m-b3",
      actionKey: "review",
      roundKey: "r1",
      sourceSeq: 1,
      observedAt: NOW_ISO,
      kind: "actionable" as const,
      state: "waiting_decision" as const,
      countsAsTodo: true,
      title: "合成评审",
      summary: "合成摘要",
      statusLabel: "待确认",
      priority: "normal" as const,
    };

    // 1. 推送契约：事项 openTarget 与 defaultOpenTarget 均在 Zod 边界拒收
    assert.equal(
      publishSourceSnapshotInputSchema.safeParse({
        sourceId: "sample-source",
        contractVersion: 1,
        observedAt: NOW_ISO,
        authDomain: SCOPE,
        observations: [{ ...baseObs, openTarget: unsafeTarget }],
      }).success,
      false,
    );
    assert.equal(
      publishSourceSnapshotInputSchema.safeParse({
        sourceId: "sample-source",
        contractVersion: 1,
        observedAt: NOW_ISO,
        defaultOpenTarget: unsafeHashTarget,
        authDomain: SCOPE,
        observations: [],
      }).success,
      false,
    );

    // 2. 声明式 feed / 来源读结果 / 单条观测契约同样一致拒收
    assert.equal(
      declaredOptionalReadOnlyFeedSchema.safeParse({
        contractVersion: 1,
        observedAt: NOW_ISO,
        defaultOpenTarget: unsafeTarget,
        observations: [],
      }).success,
      false,
    );
    assert.equal(
      sourceMatterObservationSchema.safeParse({
        sourceId: "sample-source",
        ...baseObs,
        openTarget: unsafeTarget,
        authDomain: SCOPE,
      }).success,
      false,
    );
    assert.equal(
      sourceReadResultSchema.safeParse({
        sourceId: "sample-source",
        contractVersion: 1,
        status: "empty",
        observedAt: NOW_ISO,
        defaultOpenTarget: unsafeHashTarget,
        observations: [],
      }).success,
      false,
    );

    // 3. 真实 SourceAdapterRegistry -> projectUnifiedMatters -> deriveReadOnlySummary 链路零泄漏
    const registry = new SourceAdapterRegistry();
    registry.register({
      sourceId: "sample-source",
      displayName: "合成来源",
      contractVersion: 1,
      kind: "optional_provider",
      readSnapshot: () => ({
        sourceId: "sample-source",
        contractVersion: 1,
        status: "ready",
        observedAt: NOW_ISO,
        defaultOpenTarget: unsafeHashTarget,
        observations: [
          {
            sourceId: "sample-source",
            ...baseObs,
            summary: "合成摘要",
            evidenceRefs: [],
            stale: false,
            openTarget: unsafeTarget,
            authDomain: { ...SCOPE },
          },
        ],
      }),
    });
    const batch = await registry.readAll({
      scope: { ...SCOPE },
      nowMs: Date.parse(NOW_ISO),
      staleTtlMs: 60_000,
      isScopeCurrent: () => true,
    });
    const registrySummary = deriveReadOnlySummary(
      projectUnifiedMatters({
        enabled: true,
        identityStatus: "bound",
        scope: { ...SCOPE },
        engineId: SCOPE.engineId,
        sourceDiagnostics: batch.diagnostics,
        observations: batch.observations,
        nowIso: NOW_ISO,
      }),
    );
    assert.equal(JSON.stringify(registrySummary).includes(MARKER), false);
    assert.equal(registrySummary.defaultOpenTarget, undefined);
    assert.equal(registrySummary.waitingDecision.length, 0);

    // 4. 纵深防御：即使绕过 Zod 与 SourceAdapterRegistry 直接送入 projection-engine，
    //    事项、聚合入口与来源详情都必须丢弃不安全的跳转目标。
    const bypassedObs: SourceMatterObservation = {
      sourceId: "sample-source",
      ...baseObs,
      summary: "合成摘要",
      evidenceRefs: [],
      stale: false,
      openTarget: unsafeTarget,
      authDomain: { ...SCOPE },
    };
    const projection = projectUnifiedMatters({
      enabled: true,
      identityStatus: "bound",
      scope: { ...SCOPE },
      engineId: SCOPE.engineId,
      sourceDiagnostics: [
        {
          sourceId: "sample-source",
          displayName: "合成来源",
          kind: "optional_provider",
          contractVersion: 1,
          expectedContractVersion: 1,
          status: "ready",
          stale: false,
          itemCount: 1,
          observedAt: NOW_ISO,
          reason: null,
          defaultOpenTarget: unsafeHashTarget,
        },
      ],
      observations: [bypassedObs],
      nowIso: NOW_ISO,
    });
    const summary = deriveReadOnlySummary(projection);
    assert.equal(summary.defaultOpenTarget, undefined);
    assert.equal(summary.waitingDecision.length, 1);
    assert.equal(summary.waitingDecision[0]?.openTarget, undefined);
    assert.equal(summary.sources[0]?.defaultOpenTarget, undefined);
    assert.equal(JSON.stringify(summary).includes(MARKER), false);
  });
});
