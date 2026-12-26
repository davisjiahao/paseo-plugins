import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, symlink, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { createSessionDockServer } from "../index.server";
import {
  ATTENTION_BRIDGE_ENV_VAR,
  ATTENTION_MAX_EVENT_BYTES,
  buildSessionDockAlertActions,
  emitAttentionEvent,
  extractIssueIdFromMetadata,
  extractIssueIdentifierFromMetadata,
  isValidAttentionBridgeCallerPlugin,
  resolveAttentionBridgeDir,
  resolveAttentionEventsDir,
  sanitizeAttentionText,
  sendDesktopNotificationSafe,
  SessionDockAlertDispatcher,
  type AttentionBridgeEvent,
} from "../server/attention-client";
import {
  AutoSteerController,
  type AutoSteerAgentSnapshotLike,
  type AutoSteerPaseoLike,
  type AutoSteerTimelineEntryLike,
} from "../server/auto-steer";
import { SessionDockStateStore } from "../server/state";
import { getHudStateRpc } from "../shared/rpc";
import { sessionDockSettingsSchema, type SessionDockSettings } from "../shared/settings";

interface DesktopNotifyCall {
  title: string;
  body: string;
  key?: string;
  open?: unknown;
  data?: Record<string, unknown>;
}

function createAlertTestHarness(options: {
  settings: SessionDockSettings;
  notifyHandler?: (input: DesktopNotifyCall) => Promise<{ status: string; notificationId?: string; reason?: string }>;
  omitNotifications?: boolean;
}) {
  const hookHandlers = new Map<string, Array<(payload: any, ctx: any) => unknown>>();
  const rpcHandlers = new Map<
    string,
    {
      contract: PluginRpcContract;
      handler: (input: unknown, context: { paseo: unknown }) => Promise<unknown>;
    }
  >();
  const notifyCalls: DesktopNotifyCall[] = [];

  const notificationsObj = options.omitNotifications
    ? undefined
    : {
        tag: "host-notify",
        async send(this: { tag?: string }, input: DesktopNotifyCall) {
          assert.equal(this.tag, "host-notify", "调用 notifications.send 时必须保留 this 绑定");
          notifyCalls.push(input);
          if (options.notifyHandler) {
            return options.notifyHandler(input);
          }
          return { status: "sent", notificationId: `notif-${notifyCalls.length}` };
        },
      };

  const server = {
    ...(notificationsObj ? { notifications: notificationsObj } : {}),
    registerSettings() {
      return {
        async read(): Promise<PluginSettingsState<typeof sessionDockSettingsSchema>> {
          return { status: "ready", revision: "rev-1", values: options.settings };
        },
        subscribe() {
          return () => {};
        },
      };
    },
    addHook(eventName: string, handler: (payload: any, ctx: any) => unknown) {
      const list = hookHandlers.get(eventName) ?? [];
      list.push(handler);
      hookHandlers.set(eventName, list);
      return () => {};
    },
    on() {
      return () => {};
    },
    before() {
      return () => {};
    },
    handle(
      contract: PluginRpcContract,
      handler: (input: unknown, context: { paseo: unknown }) => Promise<unknown>,
    ) {
      rpcHandlers.set(contract.name, { contract, handler });
    },
    registerProvider() {},
    registerUsageSource() {},
    registerWorktreeManager() {
      return () => {};
    },
  } as unknown as PluginServerContext;

  async function invokeRpc(contract: PluginRpcContract, rawInput: unknown, paseo: unknown) {
    const entry = rpcHandlers.get(contract.name);
    assert.ok(entry, `RPC ${contract.name} 未注册`);
    const parsedInput = entry.contract.input.parse(rawInput);
    return entry.handler(parsedInput, { paseo });
  }

  return { server, hookHandlers, notifyCalls, invokeRpc };
}

function makeSnapshot(
  overrides: Partial<AutoSteerAgentSnapshotLike> & { id: string },
): AutoSteerAgentSnapshotLike {
  return {
    workspaceId: "wks_demo01",
    provider: "agy",
    status: "running",
    parentAgentId: null,
    labels: {},
    metadata: { "external.issueIdentifier": "BAOX-1098" },
    background: false,
    internal: false,
    archivedAt: null,
    pendingPermissions: [],
    activeTurn: { turnId: "turn-1", startedAt: new Date(1_796_000_000_000).toISOString() },
    updatedAt: new Date(1_796_000_000_000).toISOString(),
    ...overrides,
  };
}

function makeLoopingEntries(turnId: string, baseMs: number, filePath = "src/app.ts"): AutoSteerTimelineEntryLike[] {
  return Array.from({ length: 4 }, (_, idx) => ({
    turnId,
    timestamp: new Date(baseMs + idx * 1_000).toISOString(),
    item: {
      type: "tool_call",
      callId: `call-loop-${turnId}-${idx}`,
      name: "read",
      status: "completed",
      detail: { type: "read", filePath, offset: 1, limit: 50, content: "const x = 1;" },
      error: null,
    } satisfies AgentTimelineItem,
  }));
}

function makeRepeatFailEntries(turnId: string, baseMs: number, errorText = "exit 1"): AutoSteerTimelineEntryLike[] {
  return Array.from({ length: 2 }, (_, idx) => ({
    turnId,
    timestamp: new Date(baseMs + idx * 40_000).toISOString(),
    item: {
      type: "tool_call",
      callId: `call-fail-${turnId}-${idx}`,
      name: "shell",
      status: "failed",
      detail: {
        type: "shell",
        command: "npm test",
        exitCode: 1,
        output: "fail",
      },
      error: errorText,
    } satisfies AgentTimelineItem,
  }));
}

function makeSlowToolEntries(turnId: string, baseMs: number): AutoSteerTimelineEntryLike[] {
  return [
    {
      turnId,
      timestamp: new Date(baseMs).toISOString(),
      item: {
        type: "tool_call",
        callId: "call-slow-1",
        name: "shell",
        status: "running",
        detail: {
          type: "shell",
          command: "echo working",
          durationMs: 25_000,
        },
        error: null,
      } as unknown as AgentTimelineItem,
    },
  ];
}

function makeTodoDriftEntries(turnId: string, baseMs: number): AutoSteerTimelineEntryLike[] {
  return [
    {
      turnId,
      timestamp: new Date(baseMs).toISOString(),
      item: {
        type: "todo",
        items: [
          {
            text: "重构支付网关验签模块",
            activeForm: "重构支付网关验签",
            status: "in_progress",
            completed: false,
          },
        ],
      } as unknown as AgentTimelineItem,
    },
    {
      turnId,
      timestamp: new Date(baseMs + 1_000).toISOString(),
      item: {
        type: "tool_call",
        callId: "call-read-css",
        name: "read",
        status: "completed",
        detail: { type: "read", filePath: "styles/button.css", offset: 1, limit: 20, content: "" },
        error: null,
      } satisfies AgentTimelineItem,
    },
  ];
}

function makeMockPaseo(agents: Record<string, { snapshot: AutoSteerAgentSnapshotLike; entries: AutoSteerTimelineEntryLike[]; sendError?: Error }>) {
  const sendCalls: Array<{ agentId: string; text: string }> = [];
  const paseo: AutoSteerPaseoLike = {
    agents: {
      async list() {
        return {
          entries: Object.values(agents).map((a) => ({ agent: a.snapshot })),
        };
      },
      ref(id: string) {
        return {
          get archivedAt() {
            return agents[id]?.snapshot.archivedAt ?? null;
          },
          get activeTurn() {
            return agents[id]?.snapshot.activeTurn ?? null;
          },
          current() {
            return agents[id]?.snapshot ?? null;
          },
          async refresh() {
            const target = agents[id];
            return target ? { agent: target.snapshot } : null;
          },
          timeline: {
            async refetch() {
              const target = agents[id];
              return { entries: target ? target.entries : [] };
            },
          },
          async send(text: string) {
            sendCalls.push({ agentId: id, text });
            const err = agents[id]?.sendError;
            if (err) throw err;
            return { ok: true };
          },
        };
      },
    },
  };
  return { paseo, sendCalls };
}

async function readEventFiles(bridgeDir: string): Promise<AttentionBridgeEvent[]> {
  const eventsDir = path.join(bridgeDir, "events");
  let names: string[];
  try {
    names = await readdir(eventsDir);
  } catch (err: any) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const eventFiles = names.filter((n) => n.startsWith("evt-") && n.endsWith(".json")).sort();
  assert.equal(
    names.some((n) => n.startsWith(".tmp-")),
    false,
    `不应残留临时文件: ${names.join(", ")}`,
  );
  const events: AttentionBridgeEvent[] = [];
  for (const name of eventFiles) {
    const raw = await readFile(path.join(eventsDir, name), "utf8");
    events.push(JSON.parse(raw) as AttentionBridgeEvent);
  }
  return events;
}

/**
 * 带超时的轮询等待辅助：等待 `eventsDir` 内 `evt-*.json` 达到预期数量且目录无残留 `.tmp-*` 文件，
 * 彻底消除高并发 `npm test` 下的硬编码 `setTimeout(40)` 原子写/重命名竞态（QA-W2-02）。
 */
async function waitForFinalizedEvents(
  bridgeDir: string,
  expectedCount: number,
  options: { timeoutMs?: number; settleMs?: number; pollMs?: number } = {},
): Promise<AttentionBridgeEvent[]> {
  const timeoutMs = options.timeoutMs ?? 2_000;
  const settleMs = options.settleMs ?? 80;
  const pollMs = options.pollMs ?? 10;
  const eventsDir = path.join(bridgeDir, "events");
  const startMs = performance.now();
  let matchedSinceMs: number | null = null;

  while (performance.now() - startMs < timeoutMs) {
    let names: string[];
    try {
      names = await readdir(eventsDir);
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        names = [];
      } else {
        throw err;
      }
    }

    const hasTmp = names.some((n) => n.startsWith(".tmp-"));
    const eventCount = names.filter((n) => n.startsWith("evt-") && n.endsWith(".json")).length;

    if (!hasTmp && eventCount === expectedCount) {
      if (expectedCount > 0 && settleMs <= 0) {
        return readEventFiles(bridgeDir);
      }
      if (matchedSinceMs === null) {
        matchedSinceMs = performance.now();
      }
      if (performance.now() - matchedSinceMs >= settleMs) {
        return readEventFiles(bridgeDir);
      }
    } else if (!hasTmp && eventCount > expectedCount) {
      return readEventFiles(bridgeDir);
    } else {
      matchedSinceMs = null;
    }

    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  return readEventFiles(bridgeDir);
}

test("attention-client: 目录环境变量/默认路径、原子写入 0o700/0o600、脱敏、32KB 截断与 P3 拒收", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd-attn-unit-"));
  const prevEnv = process.env[ATTENTION_BRIDGE_ENV_VAR];
  const prevHome = process.env.PASEO_HOME;
  try {
    delete process.env[ATTENTION_BRIDGE_ENV_VAR];
    delete process.env.PASEO_HOME;
    assert.equal(ATTENTION_BRIDGE_ENV_VAR, "PASEO_ATTENTION_BRIDGE_DIR");
    assert.equal(
      resolveAttentionEventsDir(),
      path.join(os.homedir(), ".paseo", "plugin-data", "attention-bridge", "events"),
    );

    // 仅配置宿主目录时，提醒必须落在当前实例的信箱，不能串到用户默认目录。
    process.env.PASEO_HOME = tmpDir;
    const instanceEvents = path.join(tmpDir, "plugin-data", "attention-bridge", "events");
    assert.equal(resolveAttentionEventsDir(), instanceEvents);
    const instanceResult = await emitAttentionEvent({
      priority: "P0", kind: "instance_alert", title: "当前实例", summary: "仅此实例", dedupKey: "instance:1",
    });
    assert.ok(instanceResult.ok);
    assert.equal(path.dirname(instanceResult.filePath), instanceEvents);
    assert.equal((await readdir(instanceEvents)).length, 1);

    const customBridge = path.join(tmpDir, "custom-bridge");
    process.env[ATTENTION_BRIDGE_ENV_VAR] = customBridge;
    assert.equal(resolveAttentionBridgeDir(), path.resolve(customBridge));
    assert.equal(resolveAttentionEventsDir(), path.join(path.resolve(customBridge), "events"));

    // 1. P3 非法优先级严格拒收
    const p3Res = await emitAttentionEvent({
      priority: "P3" as unknown as "P0",
      kind: "noise",
      title: "中间过程",
      summary: "忽略",
      dedupKey: "p3-noise",
    });
    assert.equal(p3Res.ok, false);
    if (!p3Res.ok) {
      assert.equal(p3Res.reason, "invalid_priority");
    }

    // 2. 合法 P0 事件原子写入 + 权限 0o700/0o600 + 全量敏感信息脱敏
    const secretBlock = [
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA123456\n-----END RSA PRIVATE KEY-----",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc",
      "token=awt_secret_token_987654321",
      "path=/Users/alice/workspace/secret.ts",
      "linux=/home/bob/.env",
    ].join(" ");
    const writeRes = await emitAttentionEvent({
      priority: "P0",
      kind: "session_dock_alert",
      title: "告警 /Users/alice/project",
      summary: secretBlock,
      agentId: "agent-1",
      workspaceId: "wks_1",
      issueIdentifier: "BAOX-1098",
      desktopStatus: "sent",
      dedupKey: "session_dock:agent-1:looping:turn-1",
      actions: buildSessionDockAlertActions("agent-1"),
    });
    assert.equal(writeRes.ok, true);
    if (!writeRes.ok) return;

    const rootStat = await stat(customBridge);
    const eventsStat = await stat(path.join(customBridge, "events"));
    const fileStat = await stat(writeRes.filePath);
    assert.equal(rootStat.mode & 0o777, 0o700);
    assert.equal(eventsStat.mode & 0o777, 0o700);
    assert.equal(fileStat.mode & 0o777, 0o600);

    const parsed = JSON.parse(await readFile(writeRes.filePath, "utf8")) as AttentionBridgeEvent;
    assert.equal(parsed.version, 1);
    assert.equal(parsed.callerPlugin, "session-dock");
    assert.equal(parsed.priority, "P0");
    assert.equal(parsed.desktopStatus, "sent");
    assert.equal(parsed.issueIdentifier, "BAOX-1098");
    assert.equal(parsed.title.includes("alice"), false);
    assert.equal(parsed.summary.includes("MIIEowIBAAKCAQEA"), false);
    assert.equal(parsed.summary.includes("eyJhbGciOiJIUzI1Ni"), false);
    assert.equal(parsed.summary.includes("awt_secret_token"), false);
    assert.equal(parsed.summary.includes("alice"), false);
    assert.equal(parsed.summary.includes("bob"), false);
    assert.equal(parsed.summary.includes("[REDACTED"), true);
    assert.equal(parsed.actions?.length, 3);
    assert.equal(parsed.actions?.[0]?.id, "retry_steer");
    assert.equal(parsed.actions?.[1]?.id, "open_paseo");
    assert.equal(parsed.actions?.[2]?.id, "pause_wait");

    // 3. 超长 summary 自动按字节截断至 <= 32KB
    const bigRes = await emitAttentionEvent(
      {
        priority: "P0",
        kind: "session_dock_alert",
        title: "超长告警".repeat(50),
        summary: "中".repeat(20_000),
        dedupKey: "x".repeat(190),
        resolveDedupKey: "y".repeat(190),
        escalateAfterSeconds: 0.15,
        actions: [{ id: "open", label: "查".repeat(60), actionType: "open_paseo", payload: { note: "n".repeat(300) } }],
      },
      { maxEventBytes: ATTENTION_MAX_EVENT_BYTES },
    );
    assert.equal(bigRes.ok, true);
    if (bigRes.ok) {
      const rawBytes = await readFile(bigRes.filePath);
      assert.equal(rawBytes.byteLength <= ATTENTION_MAX_EVENT_BYTES, true);
      const bounded: AttentionBridgeEvent = JSON.parse(rawBytes.toString("utf8"));
      assert.equal(bounded.title.length, 160);
      assert.equal(bounded.summary.length, 1000);
      assert.equal(bounded.dedupKey.length, 160);
      assert.equal(bounded.resolveDedupKey?.length, 160);
      assert.equal(bounded.escalateAfterSeconds, undefined);
      assert.equal(bounded.actions?.[0]?.label.length, 48);
      assert.equal(String(bounded.actions?.[0]?.payload.note).length, 256);
      const invalid = await emitAttentionEvent({
        priority: "P0", kind: "alert", title: "告警", summary: "", dedupKey: "bad-action",
        actions: [{ id: "x".repeat(49), label: "查看", actionType: "open_paseo", payload: {} }],
      });
      assert.deepEqual(invalid, { ok: false, reason: "invalid_actions" });
    }

    // 4. metadata issueIdentifier / issueId 提取兼容（通用键、contracts 键与动态前缀）
    assert.equal(extractIssueIdentifierFromMetadata({ "external.issueIdentifier": "BAOX-1102" }), "BAOX-1102");
    assert.equal(extractIssueIdentifierFromMetadata({ "paseo.externalIssueIdentifier": "EXT-1103" }), "EXT-1103");
    assert.equal(extractIssueIdentifierFromMetadata({ externalIssueIdentifier: "CRM-42" }), "CRM-42");
    assert.equal(extractIssueIdentifierFromMetadata({ issueIdentifier: "GEN-99" }), "GEN-99");
    assert.equal(extractIssueIdentifierFromMetadata({ "tracker.issueIdentifier": "TRK-11" }), "TRK-11");
    assert.equal(extractIssueIdentifierFromMetadata({ trackerIssueIdentifier: "TRK-12" }), "TRK-12");
    assert.equal(
      extractIssueIdentifierFromMetadata({ multiRepo: { externalIssueIdentifier: "INS-7" } }),
      "INS-7",
    );
    assert.equal(
      extractIssueIdentifierFromMetadata({ multiRepo: { "custom.issueIdentifier": "INS-8" } }),
      "INS-8",
    );
    assert.equal(
      extractIssueIdentifierFromMetadata({ multiRepo: { customIssueIdentifier: "INS-9" } }),
      "INS-9",
    );
    assert.equal(
      extractIssueIdentifierFromMetadata({
        "alpha.issueIdentifier": "ALPHA-1",
        "external.issueIdentifier": "EXT-PRIORITY",
      }),
      "EXT-PRIORITY",
    );
    assert.equal(extractIssueIdFromMetadata({ "external.issueId": "id-ext-1" }), "id-ext-1");
    assert.equal(extractIssueIdFromMetadata({ "paseo.externalIssueId": "id-paseo-2" }), "id-paseo-2");
    assert.equal(extractIssueIdFromMetadata({ externalIssueId: "id-flat-3" }), "id-flat-3");
    assert.equal(extractIssueIdFromMetadata({ issueId: "id-gen-4" }), "id-gen-4");
    assert.equal(extractIssueIdFromMetadata({ "jira.issueId": "id-dyn-5" }), "id-dyn-5");
    assert.equal(extractIssueIdFromMetadata({ multiRepo: { "jira.issueId": "id-mr-6" } }), "id-mr-6");
    assert.equal(extractIssueIdFromMetadata({ multiRepo: { trackerIssueId: "id-mr-7" } }), "id-mr-7");
    assert.equal(extractIssueIdentifierFromMetadata({}), undefined);
    assert.equal(extractIssueIdFromMetadata({}), undefined);

    // 5. sanitizeAttentionText 幂等
    const once = sanitizeAttentionText("/Users/alice/foo awt_abcd1234");
    assert.equal(sanitizeAttentionText(once), once);

    // 6. callerPlugin 安全插件标识校验（拒绝非法值）
    assert.equal(isValidAttentionBridgeCallerPlugin("session-dock"), true);
    assert.equal(isValidAttentionBridgeCallerPlugin("work-hub"), true);
    assert.equal(isValidAttentionBridgeCallerPlugin("Invalid_Plugin"), false);
    assert.equal(isValidAttentionBridgeCallerPlugin("../escape"), false);
    assert.equal(isValidAttentionBridgeCallerPlugin("-leading-dash"), false);
    assert.equal(isValidAttentionBridgeCallerPlugin(""), false);
    assert.equal(isValidAttentionBridgeCallerPlugin("a".repeat(65)), false);
    const badCallerRes = await emitAttentionEvent(
      {
        priority: "P0",
        kind: "session_dock_alert",
        title: "bad caller",
        summary: "should fail",
        dedupKey: "k-bad-caller",
      },
      { callerPlugin: "Bad_Caller!" },
    );
    assert.equal(badCallerRes.ok, false);
    if (!badCallerRes.ok) {
      assert.equal(badCallerRes.reason, "invalid_caller_plugin");
    }
  } finally {
    if (prevEnv === undefined) delete process.env[ATTENTION_BRIDGE_ENV_VAR];
    else process.env[ATTENTION_BRIDGE_ENV_VAR] = prevEnv;
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("attention-client: symlink 根目录/事件目录/目标文件均 fail-open 拒绝写入", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd-attn-symlink-"));
  const warnings: string[] = [];
  const logger = { warn: (msg: string) => warnings.push(msg) };
  try {
    const realTarget = path.join(tmpDir, "real-target");
    await mkdir(realTarget, { recursive: true });

    // 根目录为 symlink
    const symRoot = path.join(tmpDir, "sym-root");
    await symlink(realTarget, symRoot);
    const rootRes = await emitAttentionEvent(
      {
        priority: "P0",
        kind: "session_dock_alert",
        title: "sym root",
        summary: "should fail open",
        dedupKey: "k-root",
      },
      { bridgeDir: symRoot, logger },
    );
    assert.equal(rootRes.ok, false);
    if (!rootRes.ok) assert.equal(rootRes.reason, "unsafe_directory");

    // events 子目录为 symlink
    const goodRoot = path.join(tmpDir, "good-root");
    await mkdir(goodRoot, { recursive: true, mode: 0o700 });
    await symlink(realTarget, path.join(goodRoot, "events"));
    const eventsSymRes = await emitAttentionEvent(
      {
        priority: "P0",
        kind: "session_dock_alert",
        title: "sym events",
        summary: "should fail open",
        dedupKey: "k-events",
      },
      { bridgeDir: goodRoot, logger },
    );
    assert.equal(eventsSymRes.ok, false);
    if (!eventsSymRes.ok) assert.equal(eventsSymRes.reason, "unsafe_directory");

    // 目标 evt-*.json 为 symlink
    const normalRoot = path.join(tmpDir, "normal-root");
    const normalEvents = path.join(normalRoot, "events");
    await mkdir(normalEvents, { recursive: true, mode: 0o700 });
    await symlink(path.join(realTarget, "outside.json"), path.join(normalEvents, "evt-fixedEventId1.json"));
    const targetSymRes = await emitAttentionEvent(
      {
        eventId: "fixedEventId1",
        priority: "P0",
        kind: "session_dock_alert",
        title: "sym target",
        summary: "should fail open",
        dedupKey: "k-target",
      },
      { bridgeDir: normalRoot, logger },
    );
    assert.equal(targetSymRes.ok, false);
    if (!targetSymRes.ok) assert.equal(targetSymRes.reason, "unsafe_target");
    assert.equal(warnings.length >= 1, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("sendDesktopNotificationSafe: 运行时窄化兼容 sent/suppressed/deduplicated/rate_limited 与 unsupported", async () => {
  const logger = { warn: () => {} };
  assert.equal(
    await sendDesktopNotificationSafe({}, { title: "t", body: "b" }, logger),
    "unsupported",
  );
  assert.equal(
    await sendDesktopNotificationSafe(null, { title: "t", body: "b" }, logger),
    "unsupported",
  );

  for (const status of ["sent", "suppressed", "deduplicated", "rate_limited"] as const) {
    const srv = {
      notifications: {
        async send() {
          return { status };
        },
      },
    };
    assert.equal(
      await sendDesktopNotificationSafe(srv, { title: "t", body: "b", open: { type: "agent", agentId: "a1" } }, logger),
      status,
    );
  }

  // 返回未知状态或抛错时降级 unsupported 且不向外抛错
  assert.equal(
    await sendDesktopNotificationSafe(
      { notifications: { async send() { return { status: "weird" }; } } },
      { title: "t", body: "b" },
      logger,
    ),
    "unsupported",
  );
  assert.equal(
    await sendDesktopNotificationSafe(
      { notifications: { async send() { throw new Error("boom awt_secret12345"); } } },
      { title: "t", body: "b" },
      logger,
    ),
    "unsupported",
  );
});

test("15s 监工高危告警: looping(关闭 autoSteer)/stuck/repeat_fail 推 P0，subagent 活跃抑制 stuck，冷却去重与恢复清除", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd-attn-high-"));
  const bridgeDir = path.join(tmpDir, "attn-bridge");
  let nowMs = 1_796_000_000_000;
  try {
    t.mock.timers.enable({ apis: ["setInterval"], now: nowMs });
    const harness = createAlertTestHarness({
      settings: sessionDockSettingsSchema.parse({
        autoSteerEnabled: false,
        summaryEnabled: false,
      }),
    });

    const agents: Record<string, { snapshot: AutoSteerAgentSnapshotLike; entries: AutoSteerTimelineEntryLike[] }> = {
      "agent-loop": {
        snapshot: makeSnapshot({ id: "agent-loop", activeTurn: { turnId: "t-loop" }, updatedAt: new Date(nowMs).toISOString() }),
        entries: makeLoopingEntries("t-loop", nowMs - 10_000),
      },
      "agent-repeat": {
        snapshot: makeSnapshot({
          id: "agent-repeat",
          metadata: { "external.issueIdentifier": "BAOX-2001" },
          activeTurn: { turnId: "t-rep" },
          updatedAt: new Date(nowMs).toISOString(),
        }),
        entries: makeRepeatFailEntries("t-rep", nowMs - 50_000, "Bearer sk-super-secret-1234567890"),
      },
      "agent-stuck": {
        snapshot: makeSnapshot({
          id: "agent-stuck",
          metadata: { "external.issueIdentifier": "BAOX-3001" },
          activeTurn: { turnId: "t-stuck" },
          updatedAt: new Date(nowMs - 12 * 60_000).toISOString(),
        }),
        entries: [],
      },
      "agent-waiting-child": {
        snapshot: makeSnapshot({
          id: "agent-waiting-child",
          activeTurn: { turnId: "t-wait" },
          updatedAt: new Date(nowMs - 12 * 60_000).toISOString(),
        }),
        entries: [],
      },
      "child-running": {
        snapshot: makeSnapshot({
          id: "child-running",
          parentAgentId: "agent-waiting-child",
          labels: { "paseo.parent-agent-id": "agent-waiting-child" },
          activeTurn: { turnId: "t-child" },
          updatedAt: new Date(nowMs).toISOString(),
        }),
        entries: [],
      },
    };
    const mock = makeMockPaseo(agents);

    const cleanup = createSessionDockServer(harness.server, {
      store: new SessionDockStateStore(tmpDir),
      now: () => nowMs,
      pollIntervalMs: 15_000,
      attentionBridgeDir: bridgeDir,
      alertCooldownMs: 10 * 60_000,
    });

    try {
      await harness.invokeRpc(getHudStateRpc, { agentId: "agent-loop" }, mock.paseo);

      // 第 1 次 15s 巡检：looping + repeat_fail + stuck 均推 P0，waiting-child 因有活跃子 Agent 被抑制
      t.mock.timers.tick(15_000);
      let events = await waitForFinalizedEvents(bridgeDir, 3, { settleMs: 0 });
      assert.equal(events.length, 3, `应仅产出 3 条 P0 告警，实际: ${events.map((e) => e.dedupKey).join(", ")}`);
      assert.equal(harness.notifyCalls.length, 3);
      assert.equal(events.some((e) => e.agentId === "agent-waiting-child"), false);

      const repeatEvt = events.find((e) => e.agentId === "agent-repeat")!;
      assert.equal(repeatEvt.priority, "P0");
      assert.equal(repeatEvt.kind, "session_dock_alert");
      assert.equal(repeatEvt.desktopStatus, "sent");
      assert.equal(repeatEvt.issueIdentifier, "BAOX-2001");
      assert.equal(repeatEvt.summary.includes("sk-super-secret"), false);
      assert.deepEqual(
        repeatEvt.actions?.map((a) => a.id),
        ["retry_steer", "open_paseo", "pause_wait"],
      );
      assert.equal(repeatEvt.actions?.[0]?.actionType, "send_agent_prompt");
      assert.equal(
        repeatEvt.actions?.[0]?.payload.prompt,
        "请暂停重复失败路径，先输出当前报错根因与 2 个备选方案等待确认。",
      );

      // 连续 15s 巡检（仍在 10 分钟冷却窗口内）：零新增刷屏
      nowMs += 15_000;
      t.mock.timers.tick(15_000);
      events = await waitForFinalizedEvents(bridgeDir, 3);
      assert.equal(events.length, 3);
      assert.equal(harness.notifyCalls.length, 3);

      // agent-loop 恢复健康后清除冷却，再次打转立即重新告警
      agents["agent-loop"]!.entries = [];
      nowMs += 15_000;
      t.mock.timers.tick(15_000);
      assert.equal((await waitForFinalizedEvents(bridgeDir, 3)).length, 3);

      agents["agent-loop"]!.entries = makeLoopingEntries("t-loop", nowMs - 5_000, "src/new.ts");
      nowMs += 15_000;
      t.mock.timers.tick(15_000);
      assert.equal((await waitForFinalizedEvents(bridgeDir, 4, { settleMs: 0 })).length, 4);
    } finally {
      cleanup();
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Auto-Steer 耗尽 (max_per_turn & 连续失败) 推 P0 且携带 suppressed 状态，正常纠偏成功与 warning/info 严格零写入 (P3)", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd-attn-exhaust-"));
  const bridgeDir = path.join(tmpDir, "attn-bridge");
  let nowMs = 1_796_000_000_000;
  try {
    t.mock.timers.enable({ apis: ["setInterval"], now: nowMs });
    const store = new SessionDockStateStore(tmpDir);
    const harness = createAlertTestHarness({
      settings: sessionDockSettingsSchema.parse({
        autoSteerEnabled: true,
        autoSteerCooldownSec: 300,
        autoSteerMaxPerTurn: 2,
        summaryEnabled: false,
      }),
      notifyHandler: async () => ({ status: "suppressed", reason: "focused" }),
    });

    const agents: Record<string, { snapshot: AutoSteerAgentSnapshotLike; entries: AutoSteerTimelineEntryLike[]; sendError?: Error }> = {
      "agent-healthy": {
        snapshot: makeSnapshot({ id: "agent-healthy", activeTurn: { turnId: "t-ok" }, updatedAt: new Date(nowMs).toISOString() }),
        entries: [],
      },
      "agent-slow": {
        snapshot: makeSnapshot({ id: "agent-slow", activeTurn: { turnId: "t-slow" }, updatedAt: new Date(nowMs).toISOString() }),
        entries: makeSlowToolEntries("t-slow", nowMs - 25_000),
      },
      "agent-drift": {
        snapshot: makeSnapshot({ id: "agent-drift", activeTurn: { turnId: "t-drift" }, updatedAt: new Date(nowMs).toISOString() }),
        entries: makeTodoDriftEntries("t-drift", nowMs - 5_000),
      },
      "agent-steered-ok": {
        snapshot: makeSnapshot({ id: "agent-steered-ok", activeTurn: { turnId: "t-steer-ok" }, updatedAt: new Date(nowMs).toISOString() }),
        entries: makeLoopingEntries("t-steer-ok", nowMs - 5_000),
      },
    };
    const mock = makeMockPaseo(agents);

    const cleanup = createSessionDockServer(harness.server, {
      store,
      now: () => nowMs,
      pollIntervalMs: 15_000,
      attentionBridgeDir: bridgeDir,
      alertCooldownMs: 10 * 60_000,
    });

    try {
      await harness.invokeRpc(getHudStateRpc, { agentId: "agent-healthy" }, mock.paseo);

      // 1. 第 1 次巡检：healthy / slow_tool(warning) / todo_drift(warning) / looping 首次自动纠偏成功 -> 严格零通知零写入！
      t.mock.timers.tick(15_000);
      assert.equal((await waitForFinalizedEvents(bridgeDir, 0)).length, 0);
      assert.equal(mock.sendCalls.filter((c) => c.agentId === "agent-steered-ok").length, 1);
      assert.equal(harness.notifyCalls.length, 0);

      // 2. 自动纠偏冷却窗口内（纯 looping）仍保持 P3 静默
      nowMs += 15_000;
      t.mock.timers.tick(15_000);
      assert.equal((await waitForFinalizedEvents(bridgeDir, 0)).length, 0);
      assert.equal(harness.notifyCalls.length, 0);

      // 3. 模拟同一回合已达到 max_per_turn=2 且仍持续 looping -> 触发 P0 auto_steer_exhausted 且 desktopStatus=suppressed
      await store.updateAutoSteerRecord("agent-steered-ok", () => ({
        status: "sent",
        lastSteerAt: nowMs - 301_000,
        lastAttemptAt: nowMs - 301_000,
        turnId: "t-steer-ok",
        turnCount: 2,
        lastIssueKey: "looping:same:old",
      }));
      // 通知 turn.before 确保本进程确认过当前回合边界
      for (const h of harness.hookHandlers.get("agent.turn.before") ?? []) {
        await h({ agent: agents["agent-steered-ok"]!.snapshot, turnId: "t-steer-ok" }, { paseo: mock.paseo });
      }
      nowMs += 15_000;
      t.mock.timers.tick(15_000);

      const events = await waitForFinalizedEvents(bridgeDir, 1, { settleMs: 0 });
      assert.equal(events.length, 1);
      assert.equal(events[0]!.priority, "P0");
      assert.equal(events[0]!.kind, "auto_steer_exhausted");
      assert.equal(events[0]!.desktopStatus, "suppressed");
      assert.equal(events[0]!.issueIdentifier, "BAOX-1098");
      assert.equal(events[0]!.dedupKey, "session_dock:agent-steered-ok:auto_steer_exhausted:max_per_turn:t-steer-ok");
      assert.equal(harness.notifyCalls.length, 1);

      // 4. 同回合冷却去重：再跑一轮 15s 巡检不重复写入
      nowMs += 15_000;
      t.mock.timers.tick(15_000);
      assert.equal((await waitForFinalizedEvents(bridgeDir, 1)).length, 1);
      assert.equal(harness.notifyCalls.length, 1);
    } finally {
      cleanup();
    }

    // 5. 连续明确拒绝失败达 3 次上限触发 auto_steer_exhausted
    const rejectDir = await mkdtemp(path.join(os.tmpdir(), "sd-attn-reject-"));
    try {
      let rejectNow = 1_796_001_000_000;
      const rejectStore = new SessionDockStateStore(rejectDir);
      const dispatcher = new SessionDockAlertDispatcher({
        server: harness.server,
        bridgeDir,
        now: () => rejectNow,
        cooldownMs: 10 * 60_000,
      });
      const ctrl = new AutoSteerController({
        store: rejectStore,
        getSettings: () =>
          sessionDockSettingsSchema.parse({
            autoSteerEnabled: true,
            autoSteerCooldownSec: 300,
            autoSteerMaxPerTurn: 2,
          }),
        now: () => rejectNow,
        backoffMs: 30_000,
        maxConsecutiveFailures: 3,
        onAlert: async (evt) => {
          if (evt.type === "exhausted") {
            await dispatcher.notifyP0Alert({
              kind: "auto_steer_exhausted",
              agentId: evt.agent.id,
              alertKind: `auto_steer_exhausted:${evt.exhaustedReason}`,
              turnAnchor: evt.turnId,
              title: "[P0 阻断] Auto-Steer 已耗尽",
              summary: `连续失败 ${evt.consecutiveFailures} 次`,
              workspaceId: evt.agent.workspaceId ?? null,
              metadata: evt.agent.metadata ?? null,
            });
          }
        },
      });
      const rejMock = makeMockPaseo({
        "agent-rej": {
          snapshot: makeSnapshot({ id: "agent-rej", activeTurn: { turnId: "t-rej" }, updatedAt: new Date(rejectNow).toISOString() }),
          entries: makeLoopingEntries("t-rej", rejectNow - 5_000),
          sendError: Object.assign(new Error("INVALID_REQUEST rejected"), { code: "INVALID_REQUEST" }),
        },
      });
      ctrl.noteTurnStarted("agent-rej", "t-rej");

      assert.equal((await ctrl.evaluateAndMaybeSteer(rejMock.paseo, "agent-rej", "poll")).reason, "rejected");
      assert.equal((await readEventFiles(bridgeDir)).length, 1);
      rejectNow += 30_000;
      assert.equal((await ctrl.evaluateAndMaybeSteer(rejMock.paseo, "agent-rej", "poll")).reason, "rejected");
      assert.equal((await readEventFiles(bridgeDir)).length, 1);
      rejectNow += 30_000;
      assert.equal((await ctrl.evaluateAndMaybeSteer(rejMock.paseo, "agent-rej", "poll")).reason, "rejected");

      const afterReject = await readEventFiles(bridgeDir);
      assert.equal(afterReject.length, 2);
      assert.ok(afterReject.some((e) => e.dedupKey === "session_dock:agent-rej:auto_steer_exhausted:consecutive_failures:t-rej"));
    } finally {
      await rm(rejectDir, { recursive: true, force: true });
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
