import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { createSessionDockServer } from "../index.server";
import type { AutoSteerAgentSnapshotLike, AutoSteerTimelineEntryLike } from "../server/auto-steer";
import { SessionDockStateStore } from "../server/state";
import type { SummaryChildProcessLike } from "../server/summarizer";
import { getHudStateRpc } from "../shared/rpc";
import { sessionDockSettingsSchema, type SessionDockSettings } from "../shared/settings";

// 原因：构造服务端测试用轻量 PluginServerContext 桩；业务背景：验证 index.server.ts 15s 巡检过滤与 Hook 去重；影响范围：tests/summarizer-scheduler.test.ts。
function createSchedulerServerHarness(initialSettings: SessionDockSettings) {
  const hookHandlers = new Map<string, Array<(payload: unknown, ctx: { paseo: unknown; signal: AbortSignal }) => Promise<unknown>>>();
  const rpcHandlers = new Map<string, { contract: PluginRpcContract; handler: (input: unknown, context: { paseo: unknown }) => Promise<unknown> }>();

  const server: PluginServerContext = {
    registerSettings() {
      return {
        async read() {
          return { status: "ready", revision: "rev-1", values: initialSettings };
        },
        subscribe(_listener: (state: PluginSettingsState<typeof sessionDockSettingsSchema>) => void | Promise<void>) {
          return () => {};
        },
      } as never;
    },
    addHook(name, handler) {
      const list = hookHandlers.get(name) ?? [];
      list.push(handler as never);
      hookHandlers.set(name, list);
      return () => {};
    },
    on() {
      return () => {};
    },
    before() {
      return () => {};
    },
    handle: ((contract: PluginRpcContract, handler: (input: unknown, context: { paseo: unknown }) => Promise<unknown>) => {
      rpcHandlers.set(contract.name, { contract, handler });
    }) as PluginServerContext["handle"],
    registerProvider() {},
    registerUsageSource() {},
    registerWorktreeManager() {
      return () => {};
    },
  };

  async function invokeRpc(contract: PluginRpcContract, rawInput: unknown, paseo: unknown) {
    const entry = rpcHandlers.get(contract.name);
    assert.ok(entry);
    return entry.handler(entry.contract.input.parse(rawInput), { paseo });
  }

  return { server, hookHandlers, invokeRpc };
}

function makeSnapshot(
  overrides: Partial<AutoSteerAgentSnapshotLike> & { id: string },
): AutoSteerAgentSnapshotLike {
  return {
    workspaceId: "ws-1",
    provider: "agy",
    status: "running",
    parentAgentId: null,
    labels: {},
    metadata: {},
    background: false,
    internal: false,
    archivedAt: null,
    pendingPermissions: [],
    activeTurn: { turnId: `turn-${overrides.id}`, startedAt: "2026-11-29T08:00:00.000Z" },
    updatedAt: "2026-11-29T08:00:10.000Z",
    ...overrides,
  };
}

// 原因：验证 index.server.ts 15s 巡检先按资格与活跃状态过滤（跳过 idle/archived/background/internal/helper），且 8 个活跃主/子会话并发受上限 2 控制；业务背景：闭合 P1-4 巡检风暴；影响范围：index.server.ts。
test("P1-4: 15s 巡检过滤非活跃与不合格会话，且 8 个活跃主/子 Agent 并发上限为 2", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sd001-sched-"));
  const nowMs = 1_796_000_400_000;
  try {
    const agents: Record<string, { snapshot: AutoSteerAgentSnapshotLike; entries: AutoSteerTimelineEntryLike[] }> = {};
    const activeIds = ["main-run", "sub-1", "sub-2", "sub-3", "sub-4", "sub-5", "sub-6", "sub-7"];
    for (const id of activeIds) {
      agents[id] = {
        snapshot: makeSnapshot({ id, parentAgentId: id === "main-run" ? null : "main-run", status: "running" }),
        entries: [
          {
            turnId: `turn-${id}`,
            timestamp: "2026-11-29T08:00:01.000Z",
            item: { type: "assistant_message", text: `SCHED_AGENT:${id}` },
          },
        ],
      };
    }

    const skippedIds = ["main-idle", "child-idle", "child-archived", "child-bg", "child-internal", "child-helper"];
    agents["main-idle"] = {
      snapshot: makeSnapshot({ id: "main-idle", status: "idle", activeTurn: null }),
      entries: [{ turnId: "t-mi", timestamp: "2026-11-29T08:00:01.000Z", item: { type: "assistant_message", text: "SKIP_MAIN_IDLE" } }],
    };
    agents["child-idle"] = {
      snapshot: makeSnapshot({ id: "child-idle", parentAgentId: "main-run", status: "idle", activeTurn: null }),
      entries: [{ turnId: "t-ci", timestamp: "2026-11-29T08:00:01.000Z", item: { type: "assistant_message", text: "SKIP_CHILD_IDLE" } }],
    };
    agents["child-archived"] = {
      snapshot: makeSnapshot({ id: "child-archived", parentAgentId: "main-run", archivedAt: "2026-11-29T09:00:00.000Z" }),
      entries: [{ turnId: "t-ca", timestamp: "2026-11-29T08:00:01.000Z", item: { type: "assistant_message", text: "SKIP_ARCHIVED" } }],
    };
    agents["child-bg"] = {
      snapshot: makeSnapshot({ id: "child-bg", parentAgentId: "main-run", background: true }),
      entries: [{ turnId: "t-cb", timestamp: "2026-11-29T08:00:01.000Z", item: { type: "assistant_message", text: "SKIP_BG" } }],
    };
    agents["child-internal"] = {
      snapshot: makeSnapshot({ id: "child-internal", parentAgentId: "main-run", internal: true }),
      entries: [{ turnId: "t-cin", timestamp: "2026-11-29T08:00:01.000Z", item: { type: "assistant_message", text: "SKIP_INTERNAL" } }],
    };
    agents["child-helper"] = {
      snapshot: makeSnapshot({ id: "child-helper", parentAgentId: "main-run", title: "[Handoff Writer] sync" }),
      entries: [{ turnId: "t-ch", timestamp: "2026-11-29T08:00:01.000Z", item: { type: "assistant_message", text: "SKIP_HELPER" } }],
    };

    const refreshedIds = new Set<string>();
    const paseo = {
      agents: {
        async list() {
          return { entries: Object.values(agents).map((row) => ({ agent: row.snapshot })) };
        },
        ref(id: string) {
          const row = agents[id];
          return {
            get archivedAt() {
              return row?.snapshot.archivedAt ?? null;
            },
            get activeTurn() {
              return row?.snapshot.activeTurn ?? null;
            },
            current() {
              return row?.snapshot ?? null;
            },
            async refresh() {
              refreshedIds.add(id);
              return row ? { agent: row.snapshot } : null;
            },
            timeline: {
              async refetch() {
                return { entries: row?.entries ?? [] };
              },
              async append() {
                return { seq: 1, epoch: "e1" };
              },
            },
            async send() {},
          };
        },
      },
    };

    let inFlight = 0;
    let maxConcurrent = 0;
    const spawnedIds: string[] = [];

    t.mock.timers.enable({ apis: ["setInterval"], now: nowMs });
    const harness = createSchedulerServerHarness(
      sessionDockSettingsSchema.parse({
        autoSteerEnabled: false,
        summaryEnabled: true,
        summaryIntervalSec: 60,
      }),
    );

    const cleanup = createSessionDockServer(harness.server, {
      store: new SessionDockStateStore(tmpDir),
      now: () => nowMs,
      pollIntervalMs: 15_000,
      summarizerOptions: {
        turnDebounceMs: 15,
        spawnRunner: (_cmd, args, opts) => {
          const prompt = opts.prompt ?? args[args.length - 1] ?? "";
          const m = /SCHED_AGENT:([a-z0-9-]+)/.exec(prompt);
          const targetId = m?.[1] ?? "unknown";
          spawnedIds.push(targetId);
          inFlight += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);

          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const child = Object.assign(new EventEmitter(), {
            stdout,
            stderr,
            pid: 7000 + spawnedIds.length,
            killed: false,
            kill: () => true,
          }) as EventEmitter & SummaryChildProcessLike;

          setTimeout(() => {
            inFlight -= 1;
            stdout.write(JSON.stringify({ goal: `OK-${targetId}`, review_findings: [] }));
            stdout.end();
            stderr.end();
            child.emit("close", 0, null);
          }, 10);

          return child;
        },
      },
    });

    try {
      // 先通过 Hook 为 idle 会话写入 pendingActivity，验证巡检仍因非 running 而过滤跳过
      const turnBeforeHandlers = harness.hookHandlers.get("agent.turn.before") ?? [];
      for (const h of turnBeforeHandlers) {
        await h({ agent: agents["main-idle"]!.snapshot, turnId: "t-mi" }, { paseo, signal: new AbortController().signal });
        await h({ agent: agents["child-idle"]!.snapshot, turnId: "t-ci" }, { paseo, signal: new AbortController().signal });
      }
      await harness.invokeRpc(getHudStateRpc, { agentId: "main-run" }, paseo);
      refreshedIds.clear();

      // 触发 15s 巡检
      t.mock.timers.tick(15_000);
      await new Promise((r) => setTimeout(r, 150));

      assert.equal(maxConcurrent <= 2, true, `15s 巡检拉起并发数(${maxConcurrent})不得超过默认上限 2`);
      assert.equal(spawnedIds.length, 8, "8 个活跃主/子 Agent 最终均完成摘要");
      assert.deepEqual(new Set(spawnedIds), new Set(activeIds));
      for (const skipId of skippedIds) {
        assert.equal(spawnedIds.includes(skipId), false, `${skipId} 不得触发摘要`);
        assert.equal(refreshedIds.has(skipId), false, `${skipId} 应在巡检列表阶段直接被过滤，无需 refresh`);
      }

      // 验证 agent.turn.after 重复同回合不重复拉起，无 turnId 也走节流防抖
      const turnAfterHandlers = harness.hookHandlers.get("agent.turn.after") ?? [];
      const countBeforeTurnAfter = spawnedIds.length;
      agents["child-idle"]!.entries = [
        { turnId: "t-end-1", timestamp: "2026-11-29T08:05:00.000Z", item: { type: "assistant_message", text: "SCHED_AGENT:child-idle" } },
      ];
      for (const h of turnAfterHandlers) {
        await h({ agent: agents["child-idle"]!.snapshot, turnId: "t-end-1", outcome: "completed" }, { paseo, signal: new AbortController().signal });
        await h({ agent: agents["child-idle"]!.snapshot, turnId: "t-end-1", outcome: "completed" }, { paseo, signal: new AbortController().signal });
      }
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(spawnedIds.length - countBeforeTurnAfter, 1, "同一回合反复收到 turn.after 只执行 1 次结束摘要");
    } finally {
      t.mock.timers.reset();
      await cleanup();
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
