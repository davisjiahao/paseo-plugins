import assert from "node:assert/strict";
import test from "node:test";
import {
  YUGUANG_GET_READONLY_SUMMARY_METHOD,
  readAssistantSummary,
} from "../server/assistant-summary-client";
import { getAssistantSummaryRpc } from "../shared/rpc";
import {
  buildPluginScreenExternalUrl,
  buildPluginScreenSurfaceUrl,
  filterSummaryItems,
  formatAssistantRelativeTime,
  resolveOpenTargetUrl,
} from "../shared/sidebar-task-flow";
import {
  PROJECTION_CONTRACT_MINOR,
  PROJECTION_CONTRACT_VERSION,
  YUGUANG_PLUGIN_ID,
  type SummaryItem,
  type YuguangReadOnlySummary,
} from "../shared/yuguang-readonly-summary-v1";

const NOW_ISO = "2026-12-26T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function makeSummaryItem(overrides: Partial<SummaryItem> = {}): SummaryItem {
  return {
    sourceId: overrides.sourceId ?? "host-agent-events",
    matterId: overrides.matterId ?? "matter-1001",
    actionKey: overrides.actionKey ?? "approve",
    latestRoundKey: overrides.latestRoundKey ?? "round-1",
    bucket: overrides.bucket ?? "waiting_decision",
    countsAsTodo: overrides.countsAsTodo ?? true,
    title: overrides.title ?? "预发发布审批待确认",
    statusLabel: overrides.statusLabel ?? "待拍板",
    priority: overrides.priority ?? "high",
    reopenCount: overrides.reopenCount ?? 0,
    openTarget: overrides.openTarget ?? {
      kind: "plugin_screen",
      pluginId: "paseo-yuguang",
      screenId: "assistant-hub",
      itemId: "matter-1001",
    },
    updatedAt: overrides.updatedAt ?? NOW_ISO,
  };
}

function makeValidSummary(
  overrides: Partial<YuguangReadOnlySummary> = {},
): YuguangReadOnlySummary {
  return {
    contractVersion: PROJECTION_CONTRACT_VERSION,
    contractMinor: PROJECTION_CONTRACT_MINOR,
    pluginId: YUGUANG_PLUGIN_ID,
    readOnlyMode: true,
    availability: "ready",
    trustworthyZero: false,
    degradedReasons: [],
    scope: {
      hostId: "host-local-1",
      userScope: "default",
      assistantId: "asst-primary",
      engineId: "hermes-acp",
      authGeneration: 1,
    },
    engineId: "hermes-acp",
    updatedAt: NOW_ISO,
    duty: {
      state: "listening",
      listening: true,
      verified: true,
      lastReceiveAt: NOW_ISO,
      scopeLabel: "默认个人助理",
    },
    defaultOpenTarget: {
      kind: "plugin_screen",
      pluginId: "paseo-yuguang",
      screenId: "assistant-hub",
    },
    counts: {
      waitingDecision: 1,
      inProgress: 1,
      todoTotal: 2,
      discoveryCount: 1,
      doneCount: 3,
    },
    waitingDecision: [makeSummaryItem()],
    inProgress: [
      makeSummaryItem({
        matterId: "matter-1002",
        bucket: "in_progress",
        title: "整理周报汇总",
        statusLabel: "进行中",
        priority: "normal",
      }),
    ],
    discoveries: [
      makeSummaryItem({
        matterId: "matter-1003",
        bucket: "discovery",
        countsAsTodo: false,
        title: "发现 1 条待关注变更",
        statusLabel: "新发现",
        priority: "low",
      }),
    ],
    sources: [
      {
        sourceId: "host-agent-events",
        displayName: "本机代理事件",
        kind: "builtin_host",
        contractVersion: 1,
        expectedContractVersion: 1,
        status: "ready",
        stale: false,
        itemCount: 3,
        observedAt: NOW_ISO,
        reason: null,
      },
    ],
    replacesNativeTaskCounts: false,
    replacesApprovalCounts: false,
    ...overrides,
  };
}

test("readAssistantSummary: ready 状态完整透传 v1.1 摘要与 hostId", async () => {
  const payload = makeValidSummary();
  let calledPlugin = "";
  let calledMethod = "";
  let calledInput: unknown = null;

  const result = await readAssistantSummary(
    { userScope: "default", assistantId: "asst-primary" },
    {
      invokePluginRpc: async (pluginId, method, input) => {
        calledPlugin = pluginId;
        calledMethod = method;
        calledInput = input;
        return payload;
      },
    },
  );

  assert.equal(calledPlugin, YUGUANG_PLUGIN_ID);
  assert.equal(calledMethod, YUGUANG_GET_READONLY_SUMMARY_METHOD);
  assert.deepEqual(calledInput, { userScope: "default", assistantId: "asst-primary" });
  assert.equal(result.installState, "ready");
  assert.equal(result.hostId, "host-local-1");
  assert.ok(result.summary);
  assert.equal(result.summary.counts.todoTotal, 2);
  assert.equal(result.summary.duty?.listening, true);
  assert.equal(getAssistantSummaryRpc.output.safeParse(result).success, true);
});

test("readAssistantSummary: empty + trustworthyZero=true 保留可信 0；stale 保持 trustworthyZero=false 绝不假 0", async () => {
  const emptyTrustworthy = makeValidSummary({
    availability: "empty",
    trustworthyZero: true,
    counts: {
      waitingDecision: 0,
      inProgress: 0,
      todoTotal: 0,
      discoveryCount: 0,
      doneCount: 2,
    },
    waitingDecision: [],
    inProgress: [],
    discoveries: [],
  });
  const emptyRes = await readAssistantSummary({}, { invokePluginRpc: async () => emptyTrustworthy });
  assert.equal(emptyRes.installState, "ready");
  assert.equal(emptyRes.summary?.availability, "empty");
  assert.equal(emptyRes.summary?.trustworthyZero, true);
  assert.equal(emptyRes.summary?.counts.todoTotal, 0);

  const staleSummary = makeValidSummary({
    availability: "stale",
    trustworthyZero: false,
    degradedReasons: ["source-a 心跳已过期"],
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
  });
  const staleRes = await readAssistantSummary({}, { invokePluginRpc: async () => staleSummary });
  assert.equal(staleRes.installState, "ready");
  assert.equal(staleRes.summary?.availability, "stale");
  assert.equal(staleRes.summary?.trustworthyZero, false);
  assert.match(staleRes.reason ?? "", /心跳已过期/);
  assert.equal(getAssistantSummaryRpc.output.safeParse(staleRes).success, true);
});

test("readAssistantSummary: not_installed / version_mismatch / unavailable 严禁伪造 summary 或假 0，并脱敏敏感信息", async () => {
  // 1. 插件未安装（结构化 DaemonRpcError）
  const notInstalled = await readAssistantSummary(
    {},
    {
      resolveHostId: async () => "host-1",
      invokePluginRpc: async () => {
        throw Object.assign(new Error("Request failed"), {
          name: "DaemonRpcError",
          requestId: "req-1",
          requestType: "plugin.rpc.invoke.request",
          code: "handler_error",
          userMessage: `Request failed: Plugin is not available: ${YUGUANG_PLUGIN_ID}`,
        });
      },
    },
  );
  assert.equal(notInstalled.installState, "not_installed");
  assert.equal(notInstalled.summary, null);
  assert.equal(notInstalled.hostId, "host-1");
  assert.equal(getAssistantSummaryRpc.output.safeParse(notInstalled).success, true);

  // 2. 插件返回 availability=not_installed
  const payloadNotInstalled = await readAssistantSummary(
    {},
    {
      invokePluginRpc: async () =>
        makeValidSummary({
          availability: "not_installed",
          trustworthyZero: false,
          degradedReasons: ["插件已禁用"],
        }),
    },
  );
  assert.equal(payloadNotInstalled.installState, "not_installed");
  assert.equal(payloadNotInstalled.summary, null);

  // 3. RPC 方法不支持 -> version_mismatch（结构化 DaemonRpcError）
  const rpcUnsupported = await readAssistantSummary(
    {},
    {
      invokePluginRpc: async () => {
        throw Object.assign(new Error("Request failed"), {
          name: "DaemonRpcError",
          requestId: "req-2",
          requestType: "plugin.rpc.invoke.request",
          code: "handler_error",
          userMessage: `Request failed: Plugin ${YUGUANG_PLUGIN_ID} does not contribute RPC ${YUGUANG_GET_READONLY_SUMMARY_METHOD}`,
        });
      },
    },
  );
  assert.equal(rpcUnsupported.installState, "version_mismatch");
  assert.equal(rpcUnsupported.summary, null);

  // 4. 契约主版本不匹配 -> version_mismatch
  const badVersion = await readAssistantSummary(
    {},
    {
      invokePluginRpc: async () => ({
        ...makeValidSummary(),
        contractVersion: 2,
      }),
    },
  );
  assert.equal(badVersion.installState, "version_mismatch");
  assert.equal(badVersion.summary, null);
  assert.match(badVersion.reason ?? "", /v1/);

  // 5. 畸形载荷 / Zod 校验失败 -> unavailable 且 summary=null
  const badSchema = await readAssistantSummary(
    {},
    {
      invokePluginRpc: async () => ({
        contractVersion: 1,
        pluginId: YUGUANG_PLUGIN_ID,
        // 缺少必需字段
      }),
    },
  );
  assert.equal(badSchema.installState, "unavailable");
  assert.equal(badSchema.summary, null);

  // 6. Daemon 不可用 / 超时错误且含敏感信息 -> unavailable + summary=null + 脱敏
  const unavailable = await readAssistantSummary(
    {},
    {
      invokePluginRpc: async () => {
        throw new Error("ECONNREFUSED /Users/alice/.paseo/daemon.sock Bearer sk-secret-1234567890");
      },
    },
  );
  assert.equal(unavailable.installState, "unavailable");
  assert.equal(unavailable.summary, null);
  assert.equal((unavailable.reason ?? "").includes("alice"), false);
  assert.equal((unavailable.reason ?? "").includes("sk-secret-1234567890"), false);

  // 7. 未初始化 invoker -> unavailable + summary=null
  const uninit = await readAssistantSummary({}, {});
  assert.equal(uninit.installState, "unavailable");
  assert.equal(uninit.summary, null);
});

test("shared/sidebar-task-flow: 通用跨插件 URL、OpenTarget 解析、相对时间与摘要过滤安全守卫", () => {
  // 1. buildPluginScreenSurfaceUrl & buildPluginScreenExternalUrl
  const surface = buildPluginScreenSurfaceUrl(
    "/h/host-1/workspace/ws-1",
    "paseo-yuguang",
    "assistant-hub",
    { itemId: "matter-1001" },
    42,
  );
  assert.equal(
    surface,
    "/h/host-1/plugin/paseo-yuguang/surface/assistant-hub?param.itemId=matter-1001&param.navSeq=42",
  );
  assert.equal(buildPluginScreenSurfaceUrl("/h/host-1", "../evil", "screen"), null);
  assert.equal(
    buildPluginScreenExternalUrl("host-1", "paseo-yuguang", "assistant-hub", undefined, 9),
    "paseo://h/host-1/plugin/paseo-yuguang/surface/assistant-hub?param.navSeq=9",
  );
  assert.equal(buildPluginScreenExternalUrl("bad/host", "paseo-yuguang", "assistant-hub"), null);

  // 2. resolveOpenTargetUrl 对齐 OpenTarget 全部三种合法 kind 并拒绝危险 URL
  assert.equal(
    resolveOpenTargetUrl(
      { kind: "plugin_screen", pluginId: "paseo-yuguang", screenId: "assistant-hub", itemId: "m-1" },
      "host-1",
      7,
    ),
    "paseo://h/host-1/plugin/paseo-yuguang/surface/assistant-hub?param.itemId=m-1&param.navSeq=7",
  );
  assert.equal(
    resolveOpenTargetUrl({ kind: "agent_session", agentId: "ag_01" }, "host-1"),
    "paseo://h/host-1/agent/ag_01",
  );
  assert.equal(
    resolveOpenTargetUrl({ kind: "agent_session", agentId: "../escape" }, "host-1"),
    null,
  );
  assert.equal(
    resolveOpenTargetUrl({ kind: "external_url", url: "https://example.com/tasks/123" }, "host-1"),
    "https://example.com/tasks/123",
  );
  assert.equal(
    resolveOpenTargetUrl({ kind: "external_url", url: "javascript:alert(1)" }, "host-1"),
    null,
  );
  assert.equal(
    resolveOpenTargetUrl({ kind: "external_url", url: "file:///etc/passwd" }, "host-1"),
    null,
  );
  assert.equal(
    resolveOpenTargetUrl({ kind: "external_url", url: "http://insecure.example.com" }, "host-1"),
    null,
  );

  // 3. formatAssistantRelativeTime
  assert.equal(formatAssistantRelativeTime(NOW_ISO, NOW_MS), "刚刚");
  assert.equal(formatAssistantRelativeTime("2026-12-26T11:55:00.000Z", NOW_MS), "5分钟前");
  assert.equal(formatAssistantRelativeTime("2026-12-26T09:00:00.000Z", NOW_MS), "3小时前");
  assert.equal(formatAssistantRelativeTime("2026-12-24T12:00:00.000Z", NOW_MS), "2天前");
  assert.equal(formatAssistantRelativeTime("not-a-date", NOW_MS), "");

  // 4. filterSummaryItems 去重与关键词过滤
  const items = [
    makeSummaryItem({ matterId: "m-1", title: "审批单确认" }),
    makeSummaryItem({ matterId: "m-1", title: "审批单确认（重复）" }),
    makeSummaryItem({ matterId: "m-2", title: "发布回执核对", statusLabel: "进行中" }),
  ];
  assert.equal(filterSummaryItems(items, "").length, 2);
  const matched = filterSummaryItems(items, "回执");
  assert.equal(matched.length, 1);
  assert.equal(matched[0]?.matterId, "m-2");
});
