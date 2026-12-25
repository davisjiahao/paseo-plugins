import assert from "node:assert/strict";
import test from "node:test";
import { resolvePersonalAssistantState } from "../client/sidebar/personal-assistant-model";
import type { AgentLike } from "../client/sidebar/sidebar-model";

const root: AgentLike = {
  id: "P", hostId: "h", workspaceId: "w", provider: "hermes", title: "主", cwd: "", status: "idle",
  metadata: { "paseo.assistantOwner": "personal-assistant", "paseo.assistantRole": "primary" },
};
const child = { ...root, id: "c", workspaceId: "x", parentAgentId: "P", provider: "codex",
  metadata: {}, status: "running", title: "回归" } as const;
const confirm = { requiresAttention: true, attentionReason: "permission" } as const;
const snapshot = (agents: AgentLike[], live?: Record<string, number>) => resolvePersonalAssistantState({
  currentHostId: "h", agents, workspaces: [], pendingPermissionsCountByAgentKey: live,
});

test("同轮重复按待确认优先，下一次快照不继承旧信号", () => {
  const pending = { ...child, ...confirm };
  for (const records of [[child, pending], [pending, child]]) {
    const s = snapshot([root, ...records, { ...pending, hostId: "other" }]);
    assert.deepEqual(s.childActivity?.map(c => [c.key, c.pending]), [["h:c", true]]);
    assert.deepEqual([s.runningCount, s.pendingConfirmCount], [0, 1]);
  }
  assert.deepEqual(snapshot([root, child]).childActivity?.map(c => c.pending), [false]);
  const cached = { ...child, pendingPermissionsCount: 1 };
  assert.deepEqual(snapshot([root, cached], { "h:c": 0 }).childActivity?.map(c => c.pending), [false]);
});

test("重复根仅计一次待确认，普通根回复和跨主机同名不算子任务", () => {
  const replying = { ...root, status: "running" } as const;
  for (const records of [[replying, { ...root, ...confirm }], [{ ...root, ...confirm }, replying]]) {
    const s = snapshot([...records, child]);
    assert.equal(s.allAssistantSessions.length, 1);
    assert.equal(s.allAssistantSessions[0].isPendingConfirm, true);
    assert.equal(s.pendingConfirmCount, 1);
    assert.equal(s.runningCount, 1);
  }
  const clean = snapshot([replying, { ...root, hostId: "else", ...confirm }]);
  assert.deepEqual([clean.runningCount, clean.pendingConfirmCount], [0, 0]);
});

test("归属冲突不把别的根或异机待确认挂到本根", () => {
  const outside = { ...child, parentAgentId: "other", ...confirm };
  for (const pair of [[child, outside], [outside, child]]) {
    const s = snapshot([root, ...pair]);
    assert.equal(s.childActivity?.length, 0);
  }
});

test("仅接受明确时区且合法、非未来的本轮时间", () => {
  const read = (currentTurnStartedAt: unknown) => {
    const c = { ...child, currentTurnStartedAt, lastActivityAt: "2020-01-01T00:01:00Z",
      createdAt: "2019-01-01T00:01:00Z" };
    return snapshot([root, c]).childActivity?.[0]?.startedAt;
  };
  for (const bad of [undefined, 123, "2020-03-01", "2020-02-31T00:01:00Z", "2020-01-01T00:01:00",
    "invalid", "2999-01-01T00:01:00Z"]) assert.equal(read(bad), undefined, String(bad));
  assert.equal(read("2020-01-01T08:01:00+08:00"), "2020-01-01T08:01:00+08:00");
});

for (const first of ["idle", "closed"] as const) {
  for (const reverse of [false, true]) {
    test(`P1-1 同父 ${first} 与 running 反序=${reverse}，权限解除后仍展示运行`, () => {
      const inactive = { ...child, status: first };
      const pair = reverse ? [child, inactive] : [inactive, child];
      const phases = [
        snapshot([root, ...pair], { "h:c": 1 }),
        snapshot([root, ...pair], {}),
        snapshot([root, inactive], {}),
      ];
      for (const select of [
        (s: typeof phases[number]) => s.allAssistantSessions[0].childActivity,
        (s: typeof phases[number]) => s.childActivity,
      ]) {
        assert.deepEqual(phases.map(s => select(s)?.map(c => c.pending)), [[true], [false], []]);
      }
      assert.deepEqual(phases.map(s => [s.pendingConfirmCount, s.runningCount]), [[1, 0], [0, 1], [0, 0]]);
    });
  }
}

for (const reverse of [false, true]) {
  test(`P1-2 关闭根和同属活跃根反序=${reverse}，仅合并当前快照的显示`, () => {
    const closed = { ...root, status: "closed" } as const;
    const active = { ...root, ...confirm };
    const pair = reverse ? [active, closed] : [closed, active];
    const s = snapshot([...pair, child]);
    const original = snapshot([pair[0], child]);
    assert.equal(s.allAssistantSessions.length, 1);
    const row = s.allAssistantSessions[0];
    assert.equal(row.agent, pair[0]);
    assert.equal(row.isHistory, original.allAssistantSessions[0].isHistory);
    assert.equal(row.canBindAsPrimary, original.allAssistantSessions[0].canBindAsPrimary);
    assert.equal(s.primarySession, original.primarySession);
    assert.equal(s.status, original.status);
    assert.equal(row.isPendingConfirm, true);
    assert.deepEqual(row.childActivity?.map(c => c.pending), [false]);
    assert.deepEqual(s.childActivity, row.childActivity);
    for (const other of [[], [{ ...active, hostId: "other" }], [{ ...active, archivedAt: "2026-12-10" }],
      [{ ...active, metadata: { "paseo.taskTrack": "rd" } }], [{ ...active, parentAgentId: "else" }]]) {
      const ended = snapshot([closed, ...other, child]);
      assert.equal(ended.allAssistantSessions[0].isPendingConfirm, false);
      assert.deepEqual(ended.allAssistantSessions[0].childActivity, []);
      assert.deepEqual(ended.childActivity, []);
    }
  });
}
