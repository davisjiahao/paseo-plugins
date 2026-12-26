import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isSafeOpenTargetUrl,
  openTargetSchema,
} from "../shared/source-adapter-v1";
import { resolveOpenTargetUrl } from "../shared/sidebar-task-flow";
import { yuguangReadOnlySummarySchema } from "../shared/yuguang-readonly-summary-v1";

const MARKER = "DEMO_ONLY_123456";
const NOW_ISO = "2026-12-26T05:00:00.000Z";

const UNSAFE_CREDENTIAL_URLS = [
  `https://example.invalid/review?access_token=${MARKER}`,
  `https://example.invalid/review?ACCESS_TOKEN=${MARKER}`,
  `https://example.invalid/review?access-token=${MARKER}`,
  `https://example.invalid/review?%61ccess%5Ftoken=${MARKER}`,
  `https://example.invalid/review?%2561ccess%255ftoken=${MARKER}`,
  `https://example.invalid/review?access_token%3D${MARKER}`,
  `https://example.invalid/review?tab=1%26api_key%3D${MARKER}`,
  `https://example.invalid/review?tab=1;secret=${MARKER}`,
  `https://example.invalid/review?+token+=${MARKER}`,
  `https://example.invalid/review?%00jwt=${MARKER}`,
  "https://example.invalid/review?access_token=",
  "https://example.invalid/review?access_token",
  `https://example.invalid/review?redirect=https%3A%2F%2Fexample.invalid%2Fcb%3Faccess_token%3D${MARKER}`,
  `https://example.invalid/review#access_token=${MARKER}`,
  `https://example.invalid/review#/cb?TOKEN=${MARKER}`,
  "https://example.invalid/review#/cb?access_token",
  `https://example.invalid/review#%2561ccess_token%253D${MARKER}`,
  `https://example.invalid/review#tab=1&x-api-key=${MARKER}`,
  `https://example.invalid/review?authorization=Bearer%20${MARKER}`,
  `https://example.invalid/review?set-cookie=sid%3D${MARKER}`,
  `paseo://screen/task-board/detail?access_token=${MARKER}`,
  `paseo://screen/task-board/detail#token=${MARKER}`,
];

const SAFE_URLS = [
  "https://example.org/items/42?tab=detail",
  "https://tracker.example.com/item/123#section-1",
  "https://example.org/docs#token",
  "https://example.org/docs?q=access_token&author=alice&keyword=hello&signature_mode=v2",
  "https://example.org/items/42?title=Tom%26Jerry&percent=100%",
  "https://example.org/items/42?redirect=https%3A%2F%2Fexample.org%2Fcb%3Ftab%3Ddetail",
  "paseo://screen/task-board/detail",
];

describe("B3: consumer copy & resolveOpenTargetUrl credential URL blocking (paseo-multi-repo)", () => {
  it("blocks credential query/fragment URLs in source-adapter-v1 copy and resolveOpenTargetUrl while keeping valid targets clickable", () => {
    for (const url of UNSAFE_CREDENTIAL_URLS) {
      assert.equal(isSafeOpenTargetUrl(url), false, `Must reject unsafe URL: ${url}`);
      assert.equal(
        openTargetSchema.safeParse({ kind: "external_url", url }).success,
        false,
        `openTargetSchema must reject: ${url}`,
      );
      assert.equal(
        resolveOpenTargetUrl({ kind: "external_url", url }, "host-b3"),
        null,
        `resolveOpenTargetUrl must return null: ${url}`,
      );
    }

    for (const url of SAFE_URLS) {
      assert.equal(isSafeOpenTargetUrl(url), true, `Must allow safe URL: ${url}`);
      assert.equal(
        openTargetSchema.safeParse({ kind: "external_url", url }).success,
        true,
        `openTargetSchema must allow: ${url}`,
      );
      assert.equal(
        resolveOpenTargetUrl({ kind: "external_url", url }, "host-b3"),
        url,
        `resolveOpenTargetUrl must preserve valid URL: ${url}`,
      );
    }

    assert.equal(
      resolveOpenTargetUrl(
        { kind: "plugin_screen", pluginId: "task-board", screenId: "inbox", itemId: "ITEM-1" },
        "host-b3",
        3,
      ),
      "paseo://h/host-b3/plugin/task-board/surface/inbox?param.itemId=ITEM-1&param.navSeq=3",
    );
    assert.equal(
      resolveOpenTargetUrl({ kind: "agent_session", agentId: "ag_01" }, "host-b3"),
      "paseo://h/host-b3/agent/ag_01",
    );
  });

  it("rejects summary payloads whose matter openTarget or defaultOpenTarget contains credential URL params", () => {
    const baseSummary = {
      contractVersion: 1,
      contractMinor: 1,
      pluginId: "paseo-yuguang",
      readOnlyMode: true as const,
      availability: "ready" as const,
      trustworthyZero: false,
      degradedReasons: [],
      scope: {
        hostId: "host-b3",
        userScope: "demo",
        assistantId: "asst-b3",
        engineId: "hermes-acp",
        authGeneration: 1,
      },
      engineId: "hermes-acp",
      updatedAt: NOW_ISO,
      counts: {
        waitingDecision: 1,
        inProgress: 0,
        todoTotal: 1,
        discoveryCount: 0,
        doneCount: 0,
      },
      waitingDecision: [
        {
          sourceId: "sample-source",
          matterId: "m-1",
          actionKey: "review",
          latestRoundKey: "r1",
          bucket: "waiting_decision" as const,
          countsAsTodo: true,
          title: "合成待办",
          statusLabel: "待确认",
          priority: "normal" as const,
          reopenCount: 0,
          openTarget: {
            kind: "external_url" as const,
            url: `https://example.invalid/review?access_token=${MARKER}`,
          },
          updatedAt: NOW_ISO,
        },
      ],
      inProgress: [],
      discoveries: [],
      sources: [],
      replacesNativeTaskCounts: false as const,
      replacesApprovalCounts: false as const,
    };

    assert.equal(yuguangReadOnlySummarySchema.safeParse(baseSummary).success, false);
    assert.equal(
      yuguangReadOnlySummarySchema.safeParse({
        ...baseSummary,
        defaultOpenTarget: {
          kind: "external_url",
          url: `https://example.invalid/review#%2561ccess_token%253D${MARKER}`,
        },
        waitingDecision: [],
        counts: { ...baseSummary.counts, waitingDecision: 0, todoTotal: 0 },
      }).success,
      false,
    );
  });
});
