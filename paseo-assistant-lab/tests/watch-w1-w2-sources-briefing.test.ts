import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createAssistantLabServer } from "../index.server";
import { AssistantLabStore } from "../server/store";
import { ParallelSessionWatchService } from "../server/watch-service";
import {
  watchConfigureAuthRpc,
  watchGetStateRpc,
  watchSyncHostSnapshotRpc,
} from "../shared/contracts";

const SANDBOX_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "yuguang-watch-w1w2-"));

test.after(() => {
  fs.rmSync(SANDBOX_ROOT, { recursive: true, force: true });
});

function makeDir(name: string): string {
  return fs.mkdtempSync(path.join(SANDBOX_ROOT, `${name}-`));
}

test("W1.1: 默认关闭不摄入任何数据；显式开启后按宿主隔离，撤销后立即停收且代次递增", () => {
  const dir = makeDir("auth-default-off");
  const service = new ParallelSessionWatchService({
    stateFilePath: path.join(dir, "watch-state.json"),
    isolatedDataDir: dir,
    hostId: "host-a",
  });

  // 默认关闭
  assert.equal(service.getPublicState().auth.enabled, false);
  const blockedRes = service.ingestObservations([
    {
      eventId: "ev-off-1",
      ingestOrigin: "isolated_fixture",
      hostId: "host-a",
      sessionId: "s-1",
      title: "不应被记录",
      observedAt: "2026-12-25T11:00:00.000Z",
    },
  ]);
  assert.equal(blockedRes.ingestedCount, 0);
  assert.equal(service.getMatters().length, 0);

  // 开启 host-a 授权，同时尝试注入 host-b 异宿主数据
  const enabledState = service.configureAuthorization({
    enabled: true,
    hostId: "host-a",
    assistantAgentId: "assistant-1",
    coordinationChannelMode: "none",
  });
  const gen1 = enabledState.auth.watchGeneration;
  assert.equal(enabledState.auth.enabled, true);
  assert.ok(gen1 >= 1);

  const mixedRes = service.ingestObservations([
    {
      eventId: "ev-host-a",
      ingestOrigin: "isolated_fixture",
      hostId: "host-a",
      sessionId: "s-a",
      repoRoot: "/iso/repo-1",
      title: "本宿主事项",
      observedAt: "2026-12-25T11:01:00.000Z",
    },
    {
      eventId: "ev-host-b",
      ingestOrigin: "isolated_fixture",
      hostId: "host-b",
      sessionId: "s-b",
      repoRoot: "/iso/repo-1",
      title: "异宿主事项",
      observedAt: "2026-12-25T11:01:05.000Z",
    },
  ]);
  assert.equal(mixedRes.ingestedCount, 1);
  assert.equal(service.getMatters().length, 1);
  assert.equal(service.getMatters()[0]!.hostId, "host-a");

  // 撤销授权后立即停收且代次递增
  const revoked = service.revokeAuthorization();
  assert.equal(revoked.auth.enabled, false);
  assert.ok(revoked.auth.watchGeneration > gen1);
  const afterRevoke = service.ingestObservations([
    {
      eventId: "ev-after-revoke",
      ingestOrigin: "isolated_fixture",
      hostId: "host-a",
      sessionId: "s-after",
      title: "撤销后不应记录",
      observedAt: "2026-12-25T11:02:00.000Z",
    },
  ]);
  assert.equal(afterRevoke.ingestedCount, 0);
  assert.equal(service.getMatters().length, 1);
});

test("W1.2: 接力/父子/只读评审不重复计数，普通聊天不立项，手动短标题与历史标题可回查", () => {
  const dir = makeDir("grouping-titles");
  const service = new ParallelSessionWatchService({
    stateFilePath: path.join(dir, "watch-state.json"),
    isolatedDataDir: dir,
    hostId: "host-a",
    now: () => new Date("2026-12-25T11:10:00.000Z"),
  });
  service.configureAuthorization({
    enabled: true,
    hostId: "host-a",
    assistantAgentId: "assistant-1",
  });

  service.ingestObservations([
    {
      eventId: "e-root",
      ingestOrigin: "sdk_snapshot",
      hostId: "host-a",
      sessionId: "s-root",
      matterKey: "m-watch-core",
      repoRoot: "/iso/repo-main",
      title: "[rd] 初始任务标题：实现核心模块",
      goal: "完成并行看护核心模块",
      completedSummary: "已完成数据结构定义",
      sessionStatus: "idle",
      lifecycleStage: "dev_done_pending_qa",
      sourceSeq: 1,
      observedAt: "2026-12-25T11:00:00.000Z",
      lastActivityAt: "2026-12-25T11:00:00.000Z",
    },
    {
      eventId: "e-handoff",
      ingestOrigin: "sdk_hook",
      hostId: "host-a",
      sessionId: "s-handoff",
      handoffFromSessionId: "s-root",
      repoRoot: "/iso/repo-main",
      title: "[rd] 接力继续：补齐单测（第2轮）",
      manualTitle: "核心模块看护",
      sessionStatus: "idle",
      lifecycleStage: "dev_done_pending_qa",
      sourceSeq: 1,
      observedAt: "2026-12-25T11:03:00.000Z",
      lastActivityAt: "2026-12-25T11:03:00.000Z",
    },
    {
      eventId: "e-cr",
      ingestOrigin: "sdk_hook",
      hostId: "host-a",
      sessionId: "s-cr",
      parentAgentId: "s-root",
      repoRoot: "/iso/repo-main",
      role: "reviewer",
      title: "[cr] 只读代码评审",
      sessionStatus: "idle",
      lifecycleStage: "verified",
      sourceSeq: 1,
      observedAt: "2026-12-25T11:05:00.000Z",
      lastActivityAt: "2026-12-25T11:05:00.000Z",
    },
    {
      eventId: "e-chat",
      ingestOrigin: "sdk_snapshot",
      hostId: "host-a",
      sessionId: "s-chat-1",
      role: "ordinary_chat",
      isOrdinaryChat: true,
      title: "顺便聊聊今天午饭吃什么",
      observedAt: "2026-12-25T11:06:00.000Z",
    },
  ]);

  const state = service.getPublicState();
  assert.equal(state.briefing.allMatters.length, 1, "根+接力+只读评审只计 1 个事项，普通聊天不立项");
  assert.equal(state.briefing.ignoredOrdinaryChatCount, 1);
  const m = state.briefing.allMatters[0]!;
  assert.equal(m.shortTitle, "核心模块看护", "手动命名短标题优先且不随进展文本变化");
  assert.equal(m.originalTitle, "[rd] 初始任务标题：实现核心模块", "原始标题可找回");
  assert.ok(m.titleHistory.includes("[rd] 接力继续：补齐单测（第2轮）"), "历史标题可回查");
  assert.deepEqual(m.reviewerSessionIds, ["s-cr"]);
  assert.ok(m.ingestOrigins.includes("sdk_snapshot") && m.ingestOrigins.includes("sdk_hook"));
});

test("W2: 生命周期分列、失联/长期无消息不冒充完成、按上次查看增量、乱序与重启不重数", () => {
  const dir = makeDir("briefing-watermark");
  let currentNow = new Date("2026-12-25T12:00:00.000Z");
  const statePath = path.join(dir, "watch-state.json");
  const service = new ParallelSessionWatchService({
    stateFilePath: statePath,
    isolatedDataDir: dir,
    hostId: "host-a",
    staleThresholdMs: 15 * 60 * 1000,
    now: () => currentNow,
  });
  service.configureAuthorization({
    enabled: true,
    hostId: "host-a",
    assistantAgentId: "assistant-1",
  });

  // 首次查看无上次查看记录，不伪造离开时间
  assert.equal(service.getPublicState().briefing.watermarkKind, "first_view_no_prior_watermark");
  assert.equal(service.getPublicState().briefing.lastViewedAt, null);

  service.ingestObservations([
    {
      eventId: "m1-v1",
      ingestOrigin: "isolated_fixture",
      hostId: "host-a",
      sessionId: "s-perm",
      matterKey: "m-perm",
      repoRoot: "/iso/r1",
      title: "待授权部署",
      lifecycleStage: "awaiting_permission",
      attentionReason: "permission",
      sourceSeq: 2,
      observedAt: "2026-12-25T11:55:00.000Z",
      lastActivityAt: "2026-12-25T11:55:00.000Z",
    },
    {
      eventId: "m2-v1",
      ingestOrigin: "isolated_fixture",
      hostId: "host-a",
      sessionId: "s-released",
      matterKey: "m-released",
      repoRoot: "/iso/r2",
      title: "进度回执已发布",
      lifecycleStage: "released",
      nextStep: "等下一条真实请求验效果",
      sourceSeq: 2,
      observedAt: "2026-12-25T11:58:00.000Z",
      lastActivityAt: "2026-12-25T11:58:00.000Z",
    },
    {
      eventId: "m3-stale",
      ingestOrigin: "isolated_fixture",
      hostId: "host-a",
      sessionId: "s-stale",
      matterKey: "m-stale",
      repoRoot: "/iso/r3",
      title: "长期静默会话",
      lifecycleStage: "dev_done_pending_qa",
      sourceSeq: 1,
      observedAt: "2026-12-25T11:20:00.000Z",
      lastActivityAt: "2026-12-25T11:20:00.000Z",
    },
    {
      eventId: "m4-disc",
      ingestOrigin: "isolated_fixture",
      hostId: "host-a",
      sessionId: "s-disc",
      matterKey: "m-disc",
      repoRoot: "/iso/r4",
      title: "失联宿主会话",
      lifecycleStage: "verified",
      connectivity: "disconnected",
      sourceSeq: 1,
      observedAt: "2026-12-25T11:59:00.000Z",
      lastActivityAt: "2026-12-25T11:59:00.000Z",
    },
  ]);

  const b1 = service.getPublicState().briefing;
  const byKey = new Map(b1.allMatters.map((m) => [m.matterKey, m]));
  assert.equal(byKey.get("m-perm")!.stage, "awaiting_permission");
  assert.equal(byKey.get("m-released")!.stage, "released");
  assert.equal(byKey.get("m-stale")!.stage, "unknown_stale", "长期无消息绝不能冒充完成");
  assert.equal(byKey.get("m-disc")!.stage, "unknown_stale", "宿主失联绝不能冒充已验收");
  assert.ok(b1.newRiskOrBlockerMatters.some((m) => m.matterKey === "m-perm"));
  assert.ok(b1.normalChangedMatters.some((m) => m.matterKey === "m-released"));

  // 标记上次查看后，无新事件时增量归零
  const viewed = service.markBriefingViewed();
  assert.equal(viewed.watermarkKind, "since_last_view");
  assert.equal(viewed.lastViewedAt, "2026-12-25T12:00:00.000Z");
  assert.equal(viewed.newRiskOrBlockerMatters.length, 0);
  assert.equal(viewed.normalChangedMatters.length, 0);

  // 乱序旧包 + 重复事件 ID 不回退状态、不重数
  const dupAndOop = service.ingestObservations([
    {
      eventId: "m2-v1",
      ingestOrigin: "isolated_fixture",
      hostId: "host-a",
      sessionId: "s-released",
      matterKey: "m-released",
      repoRoot: "/iso/r2",
      title: "进度回执已发布",
      lifecycleStage: "released",
      sourceSeq: 2,
      observedAt: "2026-12-25T11:58:00.000Z",
    },
    {
      eventId: "m2-old-seq",
      ingestOrigin: "isolated_fixture",
      hostId: "host-a",
      sessionId: "s-released",
      matterKey: "m-released",
      repoRoot: "/iso/r2",
      title: "旧乱序包",
      lifecycleStage: "queued",
      sourceSeq: 1,
      observedAt: "2026-12-25T11:40:00.000Z",
    },
  ]);
  assert.equal(dupAndOop.ingestedCount, 0);
  assert.equal(dupAndOop.deduplicatedCount, 2);

  // 模拟进程重启并重放旧事件：仍保持幂等不重数
  const restarted = new ParallelSessionWatchService({
    stateFilePath: statePath,
    isolatedDataDir: dir,
    hostId: "host-a",
    staleThresholdMs: 15 * 60 * 1000,
    now: () => currentNow,
  });
  const replayRes = restarted.ingestObservations([
    {
      eventId: "m1-v1",
      ingestOrigin: "isolated_fixture",
      hostId: "host-a",
      sessionId: "s-perm",
      matterKey: "m-perm",
      repoRoot: "/iso/r1",
      title: "待授权部署",
      lifecycleStage: "awaiting_permission",
      sourceSeq: 2,
      observedAt: "2026-12-25T11:55:00.000Z",
    },
  ]);
  assert.equal(replayRes.deduplicatedCount, 1);
  assert.equal(restarted.getPublicState().briefing.watermarkKind, "since_last_view");
  assert.equal(restarted.getPublicState().briefing.newRiskOrBlockerMatters.length, 0);
});

test("W1.3: index.server.ts 真实接入 SDK Hook 与 paseo.agents.list/workspaces.list 快照并区分来源", async () => {
  const dir = makeDir("server-sdk-wiring");
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown> | unknown>();
  const hooks = new Map<string, Array<(payload: unknown, ctx: unknown) => Promise<unknown> | unknown>>();

  const mockServer = {
    registerSettings: () => ({
      read: async () => ({
        status: "ready",
        revision: "1",
        values: { enabled: false, notificationsEnabled: false, hostLabel: "iso-sdk-host" },
      }),
      subscribe: () => () => undefined,
    }),
    addHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
      return () => {
        const arr = hooks.get(name);
        if (arr) hooks.set(name, arr.filter((f) => f !== fn));
      };
    },
    handle: (contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
      handlers.set(contract.name, handler);
    },
    notifications: null,
  } as unknown as PluginServerContext;

  const mockPaseo = {
    agents: {
      list: async () => ({
        entries: [
          {
            agent: {
              id: "agent-sdk-1",
              workspaceId: "wks-sdk-1",
              parentAgentId: null,
              provider: "codex",
              status: "running",
              title: "原生快照会话",
              cwd: "/iso/sdk-repo",
              requiresAttention: false,
              attentionReason: null,
              lastActivityAt: "2026-12-25T12:10:00.000Z",
              updatedAt: "2026-12-25T12:10:00.000Z",
              metadata: { "yuguang.matterKey": "m-sdk-snap" },
            },
          },
        ],
        pageInfo: {},
      }),
    },
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: "wks-sdk-1",
            projectId: "prj-sdk",
            projectRootPath: "/iso/sdk-repo",
            directory: "/iso/sdk-repo-wt1",
            branch: "feat/sdk",
          },
        ],
        pageInfo: {},
      }),
    },
  };

  const cleanup = createAssistantLabServer(mockServer, {
    store: new AssistantLabStore(path.join(dir, "state.json")),
    hostId: "iso-sdk-host",
    isolatedDataDir: dir,
    eventBridgePort: null,
  });

  try {
    assert.ok(handlers.has(watchGetStateRpc.name), "应注册 watch.get-state RPC");
    assert.ok(handlers.has(watchConfigureAuthRpc.name), "应注册 watch.configure-auth RPC");
    assert.ok(handlers.has(watchSyncHostSnapshotRpc.name), "应注册 watch.sync-host-snapshot RPC");
    assert.ok((hooks.get("agent.permission.before")?.length ?? 0) >= 1, "应接入原生 agent.permission.before Hook");

    // 开启看护授权
    await handlers.get(watchConfigureAuthRpc.name)!(
      {
        enabled: true,
        hostId: "iso-sdk-host",
        assistantAgentId: "assistant-sdk",
        coordinationChannelMode: "none",
      },
      { paseo: mockPaseo },
    );

    // 1) 通过原生 SDK Hook 触发权限请求事件
    for (const hookFn of hooks.get("agent.permission.before") ?? []) {
      await hookFn(
        {
          agent: {
            id: "agent-hook-1",
            workspaceId: "wks-hook-1",
            parentAgentId: null,
            provider: "antigravity",
            cwd: "/iso/hook-repo",
            title: "原生 Hook 会话",
            background: false,
            metadata: { "yuguang.matterKey": "m-sdk-hook" },
          },
          request: { id: "perm-1" },
        },
        { paseo: mockPaseo },
      );
    }

    // 2) 通过真实 paseo.agents.list + workspaces.list 同步快照
    await handlers.get(watchSyncHostSnapshotRpc.name)!({}, { paseo: mockPaseo });

    const pub = (await handlers.get(watchGetStateRpc.name)!({}, { paseo: mockPaseo })) as {
      briefing: { allMatters: Array<{ matterKey: string; stage: string; ingestOrigins: string[] }> };
    };
    const hookMatter = pub.briefing.allMatters.find((m) => m.matterKey === "m-sdk-hook");
    const snapMatter = pub.briefing.allMatters.find((m) => m.matterKey === "m-sdk-snap");
    assert.ok(hookMatter, "应收到原生 SDK Hook 事项");
    assert.equal(hookMatter!.stage, "awaiting_permission");
    assert.deepEqual(hookMatter!.ingestOrigins, ["sdk_hook"]);
    assert.ok(snapMatter, "应收到原生 SDK Snapshot 事项");
    assert.deepEqual(snapMatter!.ingestOrigins, ["sdk_snapshot"]);
  } finally {
    await cleanup();
  }
});
