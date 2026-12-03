import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { DEFAULT_SETTINGS } from "../shared/settings";
import { handleAgentTurnAfter, type AgentSnapshotLike, type PaseoServerLike } from "../server/handoff-engine";
import { isDisguisedNetworkCompletion } from "../server/network-guard";
import { HandoffStateStore } from "../server/state";

const tempDirs: string[] = [];
let savedEnvFile: string | undefined;

beforeEach(() => {
  savedEnvFile = process.env.AGENT_CTX_ENV_FILE;
  process.env.AGENT_CTX_ENV_FILE = path.join(os.tmpdir(), "context-handoff-guard-nonexistent.env");
});

afterEach(async () => {
  if (savedEnvFile === undefined) delete process.env.AGENT_CTX_ENV_FILE;
  else process.env.AGENT_CTX_ENV_FILE = savedEnvFile;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempStore(): Promise<HandoffStateStore> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ch-net-guard-"));
  tempDirs.push(dir);
  return new HandoffStateStore(dir);
}

describe("AC-AR-001-handoff-10: independent disguised network completion guard", () => {
  it("identifies disguised agy completions and transient warning tails while sparing citations and normal text", () => {
    assert.equal(
      isDisguisedNetworkCompletion("分析到一半。\n⚠ There was a network issue connecting to the server, please try again.\n"),
      true,
    );
    assert.equal(
      isDisguisedNetworkCompletion("正在整理中。\n⚠️ Temporary server overload, please retry later.\n"),
      true,
    );
    assert.equal(
      isDisguisedNetworkCompletion("说明：`⚠ There was a network issue connecting to the server, please try again.` 是报错样本。"),
      false,
    );
    assert.equal(
      isDisguisedNetworkCompletion("检查完成。\n⚠ 注意：以下配置项需手动核对"),
      false,
    );
  });

  it("A/B/C/D: skips handoff & /compact on disguised network completion independently and resumes on next normal turn", async () => {
    const store = await makeTempStore();
    const created: Array<{ id: string }> = [];
    const sent: Array<{ id: string; text: string }> = [];
    const entriesByTurn = new Map<string, Array<{ turnId: string; timestamp: string; seqStart: number; item: AgentTimelineItem }>>();

    let currentTurnId = "turn-disguised-1";
    const snapshot: AgentSnapshotLike = {
      id: "sub-high-1",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/tmp/repo",
      workspaceId: "wks-1",
      title: "[fe] High Context Subagent",
      currentModeId: "full-access",
      lastUsage: { contextWindowUsedTokens: 260_000, contextWindowMaxTokens: 1_000_000 },
      labels: { "paseo.session-role": "subagent" },
    };

    const paseo: PaseoServerLike = {
      agents: {
        ref: (id) => ({
          archivedAt: null,
          activeTurn: null,
          lastUsage: snapshot.lastUsage ?? null,
          current: () => snapshot,
          refresh: async () => ({ agent: snapshot }),
          commands: async () => ({ commands: [{ name: "/compact", kind: "builtin" }] }),
          timeline: {
            refetch: async () => ({
              epoch: "e1",
              entries: entriesByTurn.get(currentTurnId) ?? [],
            }),
            append: async () => ({}),
          },
          send: async (text) => {
            sent.push({ id, text });
          },
          archive: async () => ({}),
        }),
        create: async () => {
          const next = { id: `succ-${created.length + 1}` };
          created.push(next);
          return next;
        },
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => {
              const next = { id: `succ-${created.length + 1}` };
              created.push(next);
              return next;
            },
          },
        }),
      },
    };

    const deps = {
      store,
      getSettings: () => DEFAULT_SETTINGS,
      env: {},
      thresholdEnvFile: null,
    };

    // A & C: 已知 agy 断网假完成（含尾随空块），跳过 Handoff 与 /compact
    entriesByTurn.set("turn-disguised-1", [
      {
        turnId: "turn-disguised-1",
        timestamp: "2026-12-03T00:00:00Z",
        seqStart: 1,
        item: { type: "user_message", text: "请继续" },
      },
      {
        turnId: "turn-disguised-1",
        timestamp: "2026-12-03T00:00:01Z",
        seqStart: 2,
        item: {
          type: "assistant_message",
          text: "部分结果。\n⚠ There was a network issue connecting to the server, please try again.\n",
        },
      },
      {
        turnId: "turn-disguised-1",
        timestamp: "2026-12-03T00:00:02Z",
        seqStart: 3,
        item: { type: "assistant_message", text: "   " },
      },
    ]);

    await handleAgentTurnAfter(
      deps,
      {
        agent: {
          id: "sub-high-1",
          workspaceId: "wks-1",
          parentAgentId: "parent-main",
          provider: "antigravity",
          cwd: "/tmp/repo",
          title: "[fe] High Context Subagent",
          background: false,
          metadata: {},
          labels: { "paseo.session-role": "subagent" },
        },
        turnId: "turn-disguised-1",
        outcome: { kind: "completed" },
      },
      paseo,
    );
    assert.equal(created.length, 0);
    assert.equal(sent.length, 0);

    // D: 独立未知瞬态告警尾行（不依赖 auto-retry 配置或安装状态）也必须跳过
    currentTurnId = "turn-disguised-2";
    entriesByTurn.set("turn-disguised-2", [
      {
        turnId: "turn-disguised-2",
        timestamp: "2026-12-03T00:01:00Z",
        seqStart: 4,
        item: { type: "user_message", text: "继续" },
      },
      {
        turnId: "turn-disguised-2",
        timestamp: "2026-12-03T00:01:01Z",
        seqStart: 5,
        item: {
          type: "assistant_message",
          text: "分析中。\n⚠ Temporary server overload, please retry later.\n",
        },
      },
    ]);
    await handleAgentTurnAfter(
      deps,
      {
        agent: {
          id: "sub-high-1",
          workspaceId: "wks-1",
          parentAgentId: "parent-main",
          provider: "antigravity",
          cwd: "/tmp/repo",
          title: "[fe] High Context Subagent",
          background: false,
          metadata: {},
          labels: { "paseo.session-role": "subagent" },
        },
        turnId: "turn-disguised-2",
        outcome: { kind: "completed" },
      },
      paseo,
    );
    assert.equal(created.length, 0);
    assert.equal(sent.length, 0);

    // B: 下一回合正常完成仍超阈值 -> 照常触发 Handoff
    currentTurnId = "turn-normal-3";
    entriesByTurn.set("turn-normal-3", [
      {
        turnId: "turn-normal-3",
        timestamp: "2026-12-03T00:02:00Z",
        seqStart: 6,
        item: { type: "user_message", text: "继续" },
      },
      {
        turnId: "turn-normal-3",
        timestamp: "2026-12-03T00:02:01Z",
        seqStart: 7,
        item: { type: "assistant_message", text: "已完成第一阶段定位，下一步继续修复剩余模块。" },
      },
    ]);
    await handleAgentTurnAfter(
      deps,
      {
        agent: {
          id: "sub-high-1",
          workspaceId: "wks-1",
          parentAgentId: "parent-main",
          provider: "antigravity",
          cwd: "/tmp/repo",
          title: "[fe] High Context Subagent",
          background: false,
          metadata: {},
          labels: { "paseo.session-role": "subagent" },
        },
        turnId: "turn-normal-3",
        outcome: { kind: "completed" },
      },
      paseo,
    );
    assert.equal(created.length, 1);
  });

  it("P1-S3 & P1-B3: failed/canceled high-context turns with warning tail still handoff, and cited/unit-test/upstream-config warnings return false", async () => {
    assert.equal(
      isDisguisedNetworkCompletion(
        "⚠ Example: `There was a network issue connecting to the server, please try again.` is a diagnostic message.",
      ),
      false,
    );
    assert.equal(
      isDisguisedNetworkCompletion(
        "⚠ 示例：“There was a network issue connecting to the server, please try again.” 属于诊断说明。",
      ),
      false,
    );
    assert.equal(
      isDisguisedNetworkCompletion("⚠ Increase the unit test timeout to 60 seconds."),
      false,
    );
    assert.equal(
      isDisguisedNetworkCompletion("⚠ The upstream gateway configuration still requires manual review."),
      false,
    );

    const store = await makeTempStore();
    const created: Array<{ id: string }> = [];
    const snapshot: AgentSnapshotLike = {
      id: "sub-fail-high",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: "/tmp/repo",
      workspaceId: "wks-1",
      title: "[fe] High Fail Subagent",
      currentModeId: "full-access",
      lastUsage: { contextWindowUsedTokens: 260_000, contextWindowMaxTokens: 1_000_000 },
      labels: { "paseo.session-role": "subagent" },
    };
    const entries = [
      {
        turnId: "turn-fail-1",
        timestamp: "2026-12-03T00:00:01Z",
        seqStart: 1,
        item: {
          type: "assistant_message" as const,
          text: "部分结果。\n⚠ There was a network issue connecting to the server, please try again.\n",
        },
      },
    ];
    const paseo: PaseoServerLike = {
      agents: {
        ref: () => ({
          archivedAt: null,
          activeTurn: null,
          lastUsage: snapshot.lastUsage ?? null,
          current: () => snapshot,
          refresh: async () => ({ agent: snapshot }),
          commands: async () => ({ commands: [] }),
          timeline: {
            refetch: async () => ({ epoch: "e1", entries }),
            append: async () => ({}),
          },
          send: async () => {},
          archive: async () => ({}),
        }),
        create: async () => {
          const next = { id: `succ-${created.length + 1}` };
          created.push(next);
          return next;
        },
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => {
              const next = { id: `succ-${created.length + 1}` };
              created.push(next);
              return next;
            },
          },
        }),
      },
    };

    await handleAgentTurnAfter(
      { store, getSettings: () => DEFAULT_SETTINGS, env: {}, thresholdEnvFile: null },
      {
        agent: {
          id: "sub-fail-high",
          workspaceId: "wks-1",
          parentAgentId: "parent-main",
          provider: "antigravity",
          cwd: "/tmp/repo",
          title: "[fe] High Fail Subagent",
          background: false,
          metadata: {},
          labels: { "paseo.session-role": "subagent" },
        },
        turnId: "turn-fail-1",
        outcome: { kind: "failed", error: { message: "context overflow" } },
      },
      paseo,
    );
    assert.equal(created.length, 1);

    // P1-B3: 带中文引号引用与 upstream/gateway 普通业务告警的 completed 高水位回合照常触发 Handoff
    const bizStore = await makeTempStore();
    const bizCreated: Array<{ id: string }> = [];
    const bizEntries = [
      {
        turnId: "turn-biz-warn",
        timestamp: "2026-12-03T00:01:01Z",
        seqStart: 2,
        item: {
          type: "assistant_message" as const,
          text: "说明：“There was a network issue connecting to the server, please try again.” 已归档。\n⚠ The upstream gateway configuration still requires manual review.",
        },
      },
    ];
    const bizPaseo: PaseoServerLike = {
      ...paseo,
      agents: {
        ref: () => ({
          archivedAt: null,
          activeTurn: null,
          lastUsage: snapshot.lastUsage ?? null,
          current: () => snapshot,
          refresh: async () => ({ agent: snapshot }),
          commands: async () => ({ commands: [] }),
          timeline: {
            refetch: async () => ({ epoch: "e1", entries: bizEntries }),
            append: async () => ({}),
          },
          send: async () => {},
          archive: async () => ({}),
        }),
        create: async () => {
          const next = { id: `biz-succ-${bizCreated.length + 1}` };
          bizCreated.push(next);
          return next;
        },
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => {
              const next = { id: `biz-succ-${bizCreated.length + 1}` };
              bizCreated.push(next);
              return next;
            },
          },
        }),
      },
    };
    await handleAgentTurnAfter(
      { store: bizStore, getSettings: () => DEFAULT_SETTINGS, env: {}, thresholdEnvFile: null },
      {
        agent: {
          id: "sub-fail-high",
          workspaceId: "wks-1",
          parentAgentId: "parent-main",
          provider: "antigravity",
          cwd: "/tmp/repo",
          title: "[fe] High Fail Subagent",
          background: false,
          metadata: {},
          labels: { "paseo.session-role": "subagent" },
        },
        turnId: "turn-biz-warn",
        outcome: { kind: "completed" },
      },
      bizPaseo,
    );
    assert.equal(bizCreated.length, 1);

    // P1-B3 CR v3 回归：gateway timeout setting + manual review 配置核对告警放行 Handoff，同时真实 504 Gateway Timeout 仍抑制
    const settingWarning = "⚠ The upstream gateway timeout setting still requires manual review.";
    assert.equal(isDisguisedNetworkCompletion(settingWarning), false);
    assert.equal(isDisguisedNetworkCompletion("⚠ 504 Gateway Timeout"), true);

    const settingStore = await makeTempStore();
    const settingCreated: Array<{ id: string }> = [];
    const settingEntries = [
      {
        turnId: "turn-setting-warn",
        timestamp: "2026-12-03T00:02:01Z",
        seqStart: 3,
        item: { type: "assistant_message" as const, text: `配置审计已完成。\n${settingWarning}` },
      },
    ];
    const settingPaseo: PaseoServerLike = {
      ...paseo,
      agents: {
        ref: () => ({
          archivedAt: null,
          activeTurn: null,
          lastUsage: snapshot.lastUsage ?? null,
          current: () => snapshot,
          refresh: async () => ({ agent: snapshot }),
          commands: async () => ({ commands: [] }),
          timeline: {
            refetch: async () => ({ epoch: "e1", entries: settingEntries }),
            append: async () => ({}),
          },
          send: async () => {},
          archive: async () => ({}),
        }),
        create: async () => {
          const next = { id: `setting-succ-${settingCreated.length + 1}` };
          settingCreated.push(next);
          return next;
        },
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => {
              const next = { id: `setting-succ-${settingCreated.length + 1}` };
              settingCreated.push(next);
              return next;
            },
          },
        }),
      },
    };
    await handleAgentTurnAfter(
      { store: settingStore, getSettings: () => DEFAULT_SETTINGS, env: {}, thresholdEnvFile: null },
      {
        agent: {
          id: "sub-fail-high",
          workspaceId: "wks-1",
          parentAgentId: "parent-main",
          provider: "antigravity",
          cwd: "/tmp/repo",
          title: "[fe] High Fail Subagent",
          background: false,
          metadata: {},
          labels: { "paseo.session-role": "subagent" },
        },
        turnId: "turn-setting-warn",
        outcome: { kind: "completed" },
      },
      settingPaseo,
    );
    assert.equal(settingCreated.length, 1);

    // P1-B3 CR v4 回归：明确 504 传输故障同句附带 gateway configuration 提示时守卫返回 true 且高水位零 Handoff
    const gateway504WithConfig =
      "⚠ 504 Gateway Timeout. Check the upstream gateway configuration.";
    assert.equal(isDisguisedNetworkCompletion(gateway504WithConfig), true);

    const faultStore = await makeTempStore();
    const faultCreated: Array<{ id: string }> = [];
    const faultEntries = [
      {
        turnId: "turn-504-with-config",
        timestamp: "2026-12-03T00:03:01Z",
        seqStart: 4,
        item: { type: "assistant_message" as const, text: `请求中断。\n${gateway504WithConfig}` },
      },
    ];
    const faultPaseo: PaseoServerLike = {
      ...paseo,
      agents: {
        ref: () => ({
          archivedAt: null,
          activeTurn: null,
          lastUsage: snapshot.lastUsage ?? null,
          current: () => snapshot,
          refresh: async () => ({ agent: snapshot }),
          commands: async () => ({ commands: [] }),
          timeline: {
            refetch: async () => ({ epoch: "e1", entries: faultEntries }),
            append: async () => ({}),
          },
          send: async () => {},
          archive: async () => ({}),
        }),
        create: async () => {
          const next = { id: `fault-succ-${faultCreated.length + 1}` };
          faultCreated.push(next);
          return next;
        },
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async () => {
              const next = { id: `fault-succ-${faultCreated.length + 1}` };
              faultCreated.push(next);
              return next;
            },
          },
        }),
      },
    };
    await handleAgentTurnAfter(
      { store: faultStore, getSettings: () => DEFAULT_SETTINGS, env: {}, thresholdEnvFile: null },
      {
        agent: {
          id: "sub-fail-high",
          workspaceId: "wks-1",
          parentAgentId: "parent-main",
          provider: "antigravity",
          cwd: "/tmp/repo",
          title: "[fe] High Fail Subagent",
          background: false,
          metadata: {},
          labels: { "paseo.session-role": "subagent" },
        },
        turnId: "turn-504-with-config",
        outcome: { kind: "completed" },
      },
      faultPaseo,
    );
    assert.equal(faultCreated.length, 0);

    // P1-B3 CR v5 正负对照：504 ms 纯配置数值告警放行 1 次 Handoff；明确 504 + Increase timeout 守卫为 true 且零 Handoff
    const runHighContextCompletedTurn = async (turnId: string, text: string): Promise<number> => {
      const localStore = await makeTempStore();
      const localCreated: Array<{ id: string }> = [];
      const localEntries = [
        {
          turnId,
          timestamp: "2026-12-03T00:04:01Z",
          seqStart: 5,
          item: { type: "assistant_message" as const, text },
        },
      ];
      const localPaseo: PaseoServerLike = {
        ...paseo,
        agents: {
          ref: () => ({
            archivedAt: null,
            activeTurn: null,
            lastUsage: snapshot.lastUsage ?? null,
            current: () => snapshot,
            refresh: async () => ({ agent: snapshot }),
            commands: async () => ({ commands: [] }),
            timeline: {
              refetch: async () => ({ epoch: "e1", entries: localEntries }),
              append: async () => ({}),
            },
            send: async () => {},
            archive: async () => ({}),
          }),
          create: async () => {
            const next = { id: `v5-succ-${localCreated.length + 1}` };
            localCreated.push(next);
            return next;
          },
        },
        workspaces: {
          ref: () => ({
            agents: {
              create: async () => {
                const next = { id: `v5-succ-${localCreated.length + 1}` };
                localCreated.push(next);
                return next;
              },
            },
          }),
        },
      };
      await handleAgentTurnAfter(
        { store: localStore, getSettings: () => DEFAULT_SETTINGS, env: {}, thresholdEnvFile: null },
        {
          agent: {
            id: "sub-fail-high",
            workspaceId: "wks-1",
            parentAgentId: "parent-main",
            provider: "antigravity",
            cwd: "/tmp/repo",
            title: "[fe] High Fail Subagent",
            background: false,
            metadata: {},
            labels: { "paseo.session-role": "subagent" },
          },
          turnId,
          outcome: { kind: "completed" },
        },
        localPaseo,
      );
      return localCreated.length;
    };

    const settingWith504Ms =
      "⚠ The upstream gateway timeout setting is 504 ms and still requires manual review.";
    assert.equal(isDisguisedNetworkCompletion(settingWith504Ms), false);
    assert.equal(
      await runHighContextCompletedTurn("turn-504-ms-setting", `检查完成。\n${settingWith504Ms}`),
      1,
    );

    const fault504IncreaseTimeout =
      "⚠ 504 Gateway Timeout. Increase the upstream timeout.";
    assert.equal(isDisguisedNetworkCompletion(fault504IncreaseTimeout), true);
    assert.equal(
      await runHighContextCompletedTurn("turn-504-increase-timeout", `请求中断。\n${fault504IncreaseTimeout}`),
      0,
    );
  });
});
