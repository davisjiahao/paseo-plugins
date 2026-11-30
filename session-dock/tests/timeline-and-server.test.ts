import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  DOCK_HOST_ATTR,
  PILL_HOST_ATTR,
  findComposerDockSlot,
  syncSubagentDock,
  unmountSubagentDock,
} from "../client/web";
import {
  handleAgentArchiveAfter,
  handleAgentCreateAfter,
  handleAgentTurnAfter,
  handleAgentTurnBefore,
  isMainHandoffOrLeadAgent,
  type HookAgentLike,
  type PaseoServerLike,
  type ServerAgentRefLike,
  type ServerAgentSnapshotLike,
  type TimelineEntryLike,
} from "../server/hooks";
import { SubagentDockStateStore } from "../server/state";
import {
  SUBAGENT_RESULT_KIND,
  SUBAGENT_RESULT_VERSION,
  SUBAGENT_TASK_KIND,
  SUBAGENT_TASK_VERSION,
  subagentResultDataSchema,
  subagentTaskDataSchema,
} from "../shared/timeline";

interface MockAgentState {
  snapshot: ServerAgentSnapshotLike;
  entries: TimelineEntryLike[];
  appended: Array<{ type: "plugin"; id: string; kind: string; version: number; data: JsonValue }>;
}

function createMockPaseo(initialAgents: Record<string, MockAgentState>): {
  paseo: PaseoServerLike;
  agents: Record<string, MockAgentState>;
} {
  const agents = { ...initialAgents };

  function makeRef(id: string): ServerAgentRefLike {
    const state = agents[id];
    return {
      get archivedAt() {
        return state?.snapshot.archivedAt ?? null;
      },
      get activeTurn() {
        return state?.snapshot.activeTurn ?? null;
      },
      get lastUsage() {
        return state?.snapshot.lastUsage ?? null;
      },
      current() {
        return state ? state.snapshot : null;
      },
      async refresh() {
        return state ? { agent: state.snapshot } : null;
      },
      timeline: {
        async refetch() {
          return { entries: state ? state.entries : [] };
        },
        async append(item) {
          if (!state) throw new Error(`Missing mock agent ${id}`);
          state.appended.push(item);
          return { seq: state.appended.length, epoch: "epoch-1" };
        },
      },
    };
  }

  return {
    agents,
    paseo: {
      agents: {
        ref: makeRef,
      },
    },
  };
}

function makeHookAgent(overrides: Partial<HookAgentLike> & { id: string }): HookAgentLike {
  return {
    workspaceId: "ws-1",
    parentAgentId: null,
    provider: "agy",
    cwd: "/tmp/repo",
    title: overrides.id,
    background: false,
    metadata: {},
    ...overrides,
  };
}

test("shared/timeline schemas validate subagent-task and subagent-result payloads", () => {
  const taskParsed = subagentTaskDataSchema.safeParse({
    childAgentId: "child-1",
    title: "[rd] 修复登录校验",
    provider: "agy",
    model: "gemini-4-hydrogen",
    createdAt: "2026-11-27T10:00:00.000Z",
  });
  assert.equal(taskParsed.success, true);

  const taskMissingId = subagentTaskDataSchema.safeParse({
    childAgentId: "",
    title: "missing",
    provider: "agy",
    createdAt: "2026-11-27T10:00:00.000Z",
  });
  assert.equal(taskMissingId.success, false);

  const resultParsed = subagentResultDataSchema.safeParse({
    childAgentId: "child-1",
    title: "[rd] 修复登录校验",
    provider: "agy",
    status: "completed",
    summary: "已完成修复并通过单测",
    usedTokens: 12_400,
    durationMs: 95_000,
    finishedAt: "2026-11-27T10:01:35.000Z",
  });
  assert.equal(resultParsed.success, true);

  const badStatus = subagentResultDataSchema.safeParse({
    childAgentId: "child-1",
    title: "bad",
    provider: "agy",
    status: "canceled",
    summary: "canceled",
    finishedAt: "2026-11-27T10:01:35.000Z",
  });
  assert.equal(badStatus.success, false);
});

test("agent.create.after appends subagent-task once per childAgentId with 0700/0600 state persistence", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "subagent-dock-create-"));
  try {
    const store = new SubagentDockStateStore(tmpDir);
    const { paseo, agents } = createMockPaseo({
      "parent-1": {
        snapshot: { id: "parent-1", provider: "agy", title: "主会话", archivedAt: null },
        entries: [],
        appended: [],
      },
      "child-1": {
        snapshot: {
          id: "child-1",
          provider: "agy",
          model: "gemini-4-hydrogen",
          effectiveThinkingOptionId: "high",
          title: "[rd] 实现子任务",
          labels: { "paseo.parent-agent-id": "parent-1" },
          createdAt: "2026-11-27T10:00:00.000Z",
          archivedAt: null,
        },
        entries: [],
        appended: [],
      },
    });

    const hookAgent = makeHookAgent({
      id: "child-1",
      title: "[rd] 实现子任务",
      parentAgentId: null,
    });

    // 并发触发两次 create.after，应仅向父会话追加 1 张派发卡。
    await Promise.all([
      handleAgentCreateAfter({ store, now: () => new Date("2026-11-27T10:00:01.000Z") }, { agent: hookAgent }, paseo),
      handleAgentCreateAfter({ store, now: () => new Date("2026-11-27T10:00:02.000Z") }, { agent: hookAgent }, paseo),
    ]);

    assert.equal(agents["parent-1"]!.appended.length, 1);
    const item = agents["parent-1"]!.appended[0]!;
    assert.equal(item.kind, SUBAGENT_TASK_KIND);
    assert.equal(item.version, SUBAGENT_TASK_VERSION);
    const data = subagentTaskDataSchema.parse(item.data);
    assert.equal(data.childAgentId, "child-1");
    assert.equal(data.title, "[rd] 实现子任务");
    assert.equal(data.provider, "agy");
    assert.equal(data.model, "gemini-4-hydrogen");
    assert.equal(data.thinkingOption, "high");

    const dirStat = await stat(tmpDir);
    const fileStat = await stat(store.stateFilePath);
    assert.equal(dirStat.mode & 0o777, 0o700);
    assert.equal(fileStat.mode & 0o777, 0o600);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("agent.create.after skips background, insight, [Handoff writer], and root agents", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "subagent-dock-filter-"));
  try {
    const store = new SubagentDockStateStore(tmpDir);
    const { paseo, agents } = createMockPaseo({
      "parent-1": {
        snapshot: { id: "parent-1", provider: "agy", title: "主会话", archivedAt: null },
        entries: [],
        appended: [],
      },
      "child-insight": {
        snapshot: {
          id: "child-insight",
          provider: "agy",
          parentAgentId: "parent-1",
          labels: { "observatory.role": "insight" },
        },
        entries: [],
        appended: [],
      },
      "child-handoff": {
        snapshot: {
          id: "child-handoff",
          provider: "agy",
          parentAgentId: "parent-1",
          title: "[Handoff writer] 提取摘要",
        },
        entries: [],
        appended: [],
      },
    });

    await handleAgentCreateAfter(
      { store },
      { agent: makeHookAgent({ id: "child-bg", parentAgentId: "parent-1", background: true }) },
      paseo,
    );
    await handleAgentCreateAfter(
      { store },
      { agent: makeHookAgent({ id: "child-insight", parentAgentId: "parent-1" }) },
      paseo,
    );
    await handleAgentCreateAfter(
      { store },
      { agent: makeHookAgent({ id: "child-handoff", parentAgentId: "parent-1", title: "[Handoff writer] 提取摘要" }) },
      paseo,
    );
    await handleAgentCreateAfter(
      { store },
      { agent: makeHookAgent({ id: "root-1", parentAgentId: null }) },
      paseo,
    );

    assert.equal(agents["parent-1"]!.appended.length, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("agent.create.after skips main lead/handoff sessions while keeping [Handoff] [rd], unprefixed subagent handoffs, refreshed titles, and normal subagents", async () => {
  // 原因：构造独立临时状态目录验证主控交接过滤、无前缀子 Agent 自动接力保留及刷新标题优先级；业务背景：消除无前缀子 Agent 接力被误过滤与旧标题抢跑问题；影响范围：handleAgentCreateAfter 与 isMainHandoffOrLeadAgent。
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "subagent-dock-main-filter-"));
  try {
    const store = new SubagentDockStateStore(tmpDir);
    const { paseo, agents } = createMockPaseo({
      "parent-1": {
        snapshot: { id: "parent-1", provider: "agy", title: "原主控会话", archivedAt: null },
        entries: [],
        appended: [],
      },
      "main-role-snap": {
        snapshot: {
          id: "main-role-snap",
          provider: "agy",
          parentAgentId: "parent-1",
          title: "接续排查问题",
          labels: { "paseo.session-role": "main" },
        },
        entries: [],
        appended: [],
      },
      "main-led": {
        snapshot: {
          id: "main-led",
          provider: "agy",
          parentAgentId: "parent-1",
          title: "  [LED] 主控接力",
        },
        entries: [],
        appended: [],
      },
      "main-handoff": {
        snapshot: {
          id: "main-handoff",
          provider: "agy",
          parentAgentId: "parent-1",
          title: "[Handoff] 主任务",
          // 原因：主控自动 Handoff 由 context-handoff 写入 paseo.session-role=main 权威标签；业务背景：验证主控 Handoff 正确跳过；影响范围：dispatchedChildren。
          labels: { "paseo.session-role": "main", "context-handoff.from-agent": "parent-1" },
        },
        entries: [],
        appended: [],
      },
      "sub-handoff-unprefixed-labeled": {
        snapshot: {
          id: "sub-handoff-unprefixed-labeled",
          provider: "agy",
          parentAgentId: "parent-1",
          title: "[Handoff] 普通无前缀子任务",
          // 原因：无前缀子 Agent 自动接力携带 context-handoff.from-agent 与 paseo.session-role=subagent；业务背景：必须保留写入 dispatchedChildren；影响范围：dispatchedChildren。
          labels: { "context-handoff.from-agent": "old-sub-1", "paseo.session-role": "subagent" },
          createdAt: "2026-11-29T09:58:00.000Z",
        },
        entries: [],
        appended: [],
      },
      "sub-handoff-unprefixed-legacy": {
        snapshot: {
          id: "sub-handoff-unprefixed-legacy",
          provider: "agy",
          parentAgentId: "parent-1",
          title: "[Handoff] 普通无前缀子任务",
          // 原因：即便未携带 paseo.session-role 标签，只要存在 parentAgentId 且仅带 [Handoff] + from-agent 也不得误过滤；业务背景：保护无标签旧路径子接力；影响范围：dispatchedChildren。
          labels: { "context-handoff.from-agent": "old-sub-2" },
          createdAt: "2026-11-29T09:59:00.000Z",
        },
        entries: [],
        appended: [],
      },
      "sub-refreshed-title": {
        snapshot: {
          id: "sub-refreshed-title",
          provider: "agy",
          parentAgentId: "parent-1",
          // 原因：模拟 refresh() 后标题已变为 [rd] 子任务（与 hookAgent 携带的旧标题 [led] 旧标题不一致）；业务背景：验证刷新后 snapshot.title 优先；影响范围：handleAgentCreateAfter。
          title: "[rd] 子任务",
          createdAt: "2026-11-29T09:59:30.000Z",
        },
        entries: [],
        appended: [],
      },
      "sub-handoff-rd": {
        snapshot: {
          id: "sub-handoff-rd",
          provider: "agy",
          parentAgentId: "parent-1",
          title: "[Handoff] [rd] 子任务",
          labels: { "context-handoff.from-agent": "old-rd-1" },
          createdAt: "2026-11-29T10:00:00.000Z",
        },
        entries: [],
        appended: [],
      },
      "sub-plain": {
        snapshot: {
          id: "sub-plain",
          provider: "agy",
          parentAgentId: "parent-1",
          title: "普通无前缀子任务",
          createdAt: "2026-11-29T10:01:00.000Z",
        },
        entries: [],
        appended: [],
      },
    });

    // 原因：依次触发应跳过的主控交接与主控 Handoff 会话（含 hookAgent 与 snapshot 两种标签来源）；业务背景：确认主控零误记入；影响范围：dispatchedChildren。
    await handleAgentCreateAfter(
      { store },
      { agent: makeHookAgent({ id: "main-role-hook", parentAgentId: "parent-1", labels: { "paseo.session-role": "main" } }) },
      paseo,
    );
    await handleAgentCreateAfter(
      { store },
      { agent: makeHookAgent({ id: "main-role-snap", parentAgentId: "parent-1", title: "接续排查问题" }) },
      paseo,
    );
    await handleAgentCreateAfter(
      { store },
      { agent: makeHookAgent({ id: "main-led", parentAgentId: "parent-1", title: "  [LED] 主控接力" }) },
      paseo,
    );
    await handleAgentCreateAfter(
      { store },
      { agent: makeHookAgent({ id: "main-handoff", parentAgentId: "parent-1", title: "[Handoff] 主任务" }) },
      paseo,
    );

    // 原因：触发无前缀子 Agent 自动接力（带 subagent 标签与无标签旧样式各 1 例）；业务背景：验证绝不过滤写入 dispatchedChildren；影响范围：dispatchedChildren 与派发卡。
    await handleAgentCreateAfter(
      { store },
      {
        agent: makeHookAgent({
          id: "sub-handoff-unprefixed-labeled",
          parentAgentId: "parent-1",
          title: "[Handoff] 普通无前缀子任务",
          labels: { "context-handoff.from-agent": "old-sub-1", "paseo.session-role": "subagent" },
        }),
      },
      paseo,
    );
    await handleAgentCreateAfter(
      { store },
      {
        agent: makeHookAgent({
          id: "sub-handoff-unprefixed-legacy",
          parentAgentId: "parent-1",
          title: "[Handoff] 普通无前缀子任务",
          labels: { "context-handoff.from-agent": "old-sub-2" },
        }),
      },
      paseo,
    );
    // 原因：触发 hook 携带 [led] 旧标题但刷新后变为 [rd] 子任务的会话；业务背景：验证入口不提前误滤，以 refresh() 标题为准保留；影响范围：handleAgentCreateAfter。
    await handleAgentCreateAfter(
      { store },
      { agent: makeHookAgent({ id: "sub-refreshed-title", parentAgentId: "parent-1", title: "[led] 旧标题" }) },
      paseo,
    );
    // 原因：触发应保留追踪的 [Handoff] [rd] 子 Agent 接力与普通子 Agent；业务背景：确保不误过滤子角色；影响范围：dispatchedChildren 与派发卡。
    await handleAgentCreateAfter(
      { store },
      {
        agent: makeHookAgent({
          id: "sub-handoff-rd",
          parentAgentId: "parent-1",
          title: "[Handoff] [rd] 子任务",
          labels: { "context-handoff.from-agent": "old-rd-1" },
        }),
      },
      paseo,
    );
    await handleAgentCreateAfter(
      { store },
      { agent: makeHookAgent({ id: "sub-plain", parentAgentId: "parent-1", title: "普通无前缀子任务" }) },
      paseo,
    );

    // 原因：断言共 5 条子 Agent 写入派发卡与 dispatchedChildren，4 条主控会话全部跳过；业务背景：全覆盖角色过滤矩阵；影响范围：parent-1 时间线与 state store。
    assert.equal(agents["parent-1"]!.appended.length, 5);
    const appendedIds = agents["parent-1"]!.appended.map((item) => subagentTaskDataSchema.parse(item.data).childAgentId);
    assert.deepEqual(appendedIds, [
      "sub-handoff-unprefixed-labeled",
      "sub-handoff-unprefixed-legacy",
      "sub-refreshed-title",
      "sub-handoff-rd",
      "sub-plain",
    ]);

    assert.equal(await store.hasDispatchedTask("main-role-hook"), false);
    assert.equal(await store.hasDispatchedTask("main-role-snap"), false);
    assert.equal(await store.hasDispatchedTask("main-led"), false);
    assert.equal(await store.hasDispatchedTask("main-handoff"), false);
    assert.equal(await store.hasDispatchedTask("sub-handoff-unprefixed-labeled"), true);
    assert.equal(await store.hasDispatchedTask("sub-handoff-unprefixed-legacy"), true);
    assert.equal(await store.hasDispatchedTask("sub-refreshed-title"), true);
    assert.equal(await store.hasDispatchedTask("sub-handoff-rd"), true);
    assert.equal(await store.hasDispatchedTask("sub-plain"), true);

    // 原因：验证 isMainHandoffOrLeadAgent 对无标签 [handoff] 不跳过、仅对 [led]（无子角色前缀）与 paseo.session-role=main 跳过；业务背景：消除原注释与断言不一致并锁定边界；影响范围：isMainHandoffOrLeadAgent。
    assert.equal(isMainHandoffOrLeadAgent(makeHookAgent({ id: "x1", title: "[handoff] 复盘" })), false);
    // 原因：验证大小写混合的 [LED] 主控标题返回 true；业务背景：手动主控交接跳过追踪；影响范围：isMainHandoffOrLeadAgent。
    assert.equal(isMainHandoffOrLeadAgent(makeHookAgent({ id: "x2", title: "  [LED] 主控复盘" })), true);
    // 原因：验证 [led] [rd] 伪装前缀返回 false；业务背景：防止子任务借 [led] 逃逸追踪；影响范围：isMainHandoffOrLeadAgent。
    assert.equal(isMainHandoffOrLeadAgent(makeHookAgent({ id: "x3", title: "[led] [rd] 伪装子任务" })), false);
    // 原因：验证 [Handoff] [CR] 增量审查返回 false；业务背景：带子角色前缀的接力必须追踪；影响范围：isMainHandoffOrLeadAgent。
    assert.equal(isMainHandoffOrLeadAgent(makeHookAgent({ id: "x4", title: "[Handoff] [CR] 增量审查" })), false);
    // 原因：验证显式 paseo.session-role=main 时即便标题为 [Handoff] 仍返回 true；业务背景：主控自动接力权威豁免；影响范围：isMainHandoffOrLeadAgent。
    assert.equal(
      isMainHandoffOrLeadAgent(makeHookAgent({ id: "x5", title: "[Handoff] 主控复盘", labels: { "paseo.session-role": "main" } })),
      true,
    );
    // 原因：验证显式 paseo.session-role=subagent 时即便标题带 [led] 仍返回 false；业务背景：权威角色标签优先；影响范围：isMainHandoffOrLeadAgent。
    assert.equal(
      isMainHandoffOrLeadAgent(makeHookAgent({ id: "x6", title: "[led] 表面主控", labels: { "paseo.session-role": "subagent" } })),
      false,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("agent.turn.after appends redacted & truncated subagent-result and deduplicates by childAgentId:turnId", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "subagent-dock-turn-"));
  try {
    const store = new SubagentDockStateStore(tmpDir);
    const turnStartTimes = new Map<string, number>();
    const longSuffix = "说明".repeat(260);
    const secretText = [
      "已完成配置校验：",
      "Authorization: Bearer sk-ant-api03-secretvalue1234567890",
      "链接 https://alice:SuperSecretPass@internal.example.com/api",
      "Cookie: session_id=xyz123456",
      longSuffix,
    ].join("\n");

    const { paseo, agents } = createMockPaseo({
      "parent-1": {
        snapshot: { id: "parent-1", provider: "agy", title: "主会话", archivedAt: null },
        entries: [],
        appended: [],
      },
      "child-1": {
        snapshot: {
          id: "child-1",
          provider: "codex",
          model: "gpt-5",
          effectiveThinkingOptionId: "xhigh",
          title: "[cr] 审查改动",
          parentAgentId: "parent-1",
          lastUsage: {
            contextWindowUsedTokens: 18_500,
            inputTokens: 15_000,
            cachedInputTokens: 12_000,
            cacheWriteInputTokens: 1_500,
            outputTokens: 900,
          },
          createdAt: "2026-11-27T10:00:00.000Z",
          archivedAt: null,
          activeTurn: null,
        },
        entries: [
          {
            turnId: "turn-1",
            timestamp: "2026-11-27T10:00:10.000Z",
            item: { type: "user_message", text: "请审查改动" },
          },
          {
            turnId: "turn-1",
            timestamp: "2026-11-27T10:01:30.000Z",
            item: { type: "assistant_message", text: secretText },
          },
        ],
        appended: [],
      },
    });

    const hookAgent = makeHookAgent({
      id: "child-1",
      provider: "codex",
      title: "[cr] 审查改动",
      parentAgentId: "parent-1",
    });

    handleAgentTurnBefore(
      { store, turnStartTimes, now: () => new Date("2026-11-27T10:00:10.000Z") },
      { agent: hookAgent, turnId: "turn-1" },
    );

    await Promise.all([
      handleAgentTurnAfter(
        { store, turnStartTimes, now: () => new Date("2026-11-27T10:01:30.000Z") },
        { agent: hookAgent, turnId: "turn-1", outcome: { kind: "completed" } },
        paseo,
      ),
      handleAgentTurnAfter(
        { store, turnStartTimes, now: () => new Date("2026-11-27T10:01:31.000Z") },
        { agent: hookAgent, turnId: "turn-1", outcome: { kind: "completed" } },
        paseo,
      ),
    ]);

    assert.equal(agents["parent-1"]!.appended.length, 1);
    const item = agents["parent-1"]!.appended[0]!;
    assert.equal(item.kind, SUBAGENT_RESULT_KIND);
    assert.equal(item.version, SUBAGENT_RESULT_VERSION);

    const result = subagentResultDataSchema.parse(item.data);
    assert.equal(result.childAgentId, "child-1");
    assert.equal(result.status, "completed");
    assert.equal(result.thinkingOption, "xhigh");
    assert.equal(result.usedTokens, 18_500);
    assert.equal(result.inputTokens, 15_000);
    assert.equal(result.cachedInputTokens, 12_000);
    assert.equal(result.cacheWriteInputTokens, 1_500);
    assert.equal(result.outputTokens, 900);
    assert.equal(result.durationMs, 80_000);
    assert.ok(result.summary.length <= 450);
    assert.equal(result.summary.includes("sk-ant-api03"), false);
    assert.equal(result.summary.includes("SuperSecretPass"), false);
    assert.equal(result.summary.includes("session_id=xyz123456"), false);
    assert.ok(result.summary.includes("[REDACTED]"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("agent.turn.after filters /compact turns, non-subagents, and reports failed turns", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "subagent-dock-compact-"));
  try {
    const store = new SubagentDockStateStore(tmpDir);
    const { paseo, agents } = createMockPaseo({
      "parent-1": {
        snapshot: { id: "parent-1", provider: "agy", title: "主会话", archivedAt: null },
        entries: [],
        appended: [],
      },
      "main-1": {
        snapshot: {
          id: "main-1",
          provider: "agy",
          title: "主会话",
          parentAgentId: null,
        },
        entries: [
          {
            turnId: "turn-m1",
            timestamp: "2026-11-27T10:00:00.000Z",
            item: { type: "assistant_message", text: "主会话回复" },
          },
        ],
        appended: [],
      },
      "child-1": {
        snapshot: {
          id: "child-1",
          provider: "agy",
          title: "子任务",
          parentAgentId: "parent-1",
          createdAt: "2026-11-27T10:00:00.000Z",
          updatedAt: "2026-11-27T10:00:45.000Z",
        },
        entries: [
          {
            turnId: "turn-compact",
            timestamp: "2026-11-27T10:00:10.000Z",
            item: { type: "user_message", text: "/compact" },
          },
          {
            turnId: "turn-compact",
            timestamp: "2026-11-27T10:00:12.000Z",
            item: { type: "compaction", status: "completed" },
          },
        ],
        appended: [],
      },
    });

    // 非子 Agent 不汇报
    await handleAgentTurnAfter(
      { store },
      { agent: makeHookAgent({ id: "main-1", parentAgentId: null }), turnId: "turn-m1", outcome: { kind: "completed" } },
      paseo,
    );

    // /compact 回合不汇报
    await handleAgentTurnAfter(
      { store },
      {
        agent: makeHookAgent({ id: "child-1", parentAgentId: "parent-1" }),
        turnId: "turn-compact",
        outcome: { kind: "completed" },
      },
      paseo,
    );
    assert.equal(agents["parent-1"]!.appended.length, 0);

    // 失败回合且 tail turnId 匹配时汇报 failed 卡片并脱敏报错
    agents["child-1"]!.entries = [
      {
        turnId: "turn-fail",
        timestamp: "2026-11-27T10:01:00.000Z",
        item: { type: "error", message: "请求失败 api_key=abcd1234567890" },
      },
    ];
    await handleAgentTurnAfter(
      { store, now: () => new Date("2026-11-27T10:01:15.000Z") },
      {
        agent: makeHookAgent({ id: "child-1", parentAgentId: "parent-1" }),
        turnId: "turn-fail",
        outcome: { kind: "failed", error: { message: "请求失败 api_key=abcd1234567890" } },
      },
      paseo,
    );

    assert.equal(agents["parent-1"]!.appended.length, 1);
    const failedResult = subagentResultDataSchema.parse(agents["parent-1"]!.appended[0]!.data);
    assert.equal(failedResult.status, "failed");
    assert.equal(failedResult.summary.includes("abcd1234567890"), false);
    assert.ok(failedResult.summary.includes("[REDACTED]"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

interface FakeEl {
  tagName: string;
  id: string;
  textContent: string | null;
  className: string;
  disabled?: boolean;
  title?: string;
  type?: string;
  dataset: Record<string, string | undefined>;
  attrs: Map<string, string>;
  children: FakeEl[];
  parentElement: FakeEl | null;
  style: {
    paddingLeft?: string;
    paddingRight?: string;
    maxWidth?: string;
    order?: string;
    orderPriority?: string;
    flexDirection?: string;
    setProperty: (name: string, value: string, priority?: string) => void;
  };
  readonly firstElementChild: FakeEl | null;
  readonly nextElementSibling: FakeEl | null;
  readonly previousElementSibling: FakeEl | null;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  appendChild(child: FakeEl): FakeEl;
  insertBefore(newNode: FakeEl, ref: FakeEl | null): FakeEl;
  replaceChildren(...nodes: FakeEl[]): void;
  remove(): void;
  querySelector(selector: string): FakeEl | null;
  querySelectorAll(selector: string): FakeEl[];
  addEventListener(): void;
  rect: { left: number; right: number; width: number };
  getBoundingClientRect(): { left: number; right: number; width: number };
}

function createFakeEl(tagName: string): FakeEl {
  const el: FakeEl = {
    tagName,
    id: "",
    textContent: null,
    className: "",
    dataset: {},
    attrs: new Map(),
    children: [],
    parentElement: null,
    style: {
      setProperty: (name, value, priority) => {
        if (name === "order") {
          el.style.order = value;
          el.style.orderPriority = priority;
        }
      },
    },
    rect: { left: 0, right: 600, width: 600 },
    get firstElementChild() {
      return el.children[0] ?? null;
    },
    get nextElementSibling() {
      if (!el.parentElement) return null;
      const idx = el.parentElement.children.indexOf(el);
      return idx >= 0 ? el.parentElement.children[idx + 1] ?? null : null;
    },
    get previousElementSibling() {
      if (!el.parentElement) return null;
      const idx = el.parentElement.children.indexOf(el);
      return idx > 0 ? el.parentElement.children[idx - 1] ?? null : null;
    },
    setAttribute(name, value) {
      el.attrs.set(name, value);
    },
    getAttribute(name) {
      return el.attrs.get(name) ?? null;
    },
    appendChild(child) {
      child.remove();
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
    insertBefore(newNode, ref) {
      newNode.remove();
      newNode.parentElement = el;
      if (!ref) {
        el.children.push(newNode);
        return newNode;
      }
      const idx = el.children.indexOf(ref);
      if (idx === -1) el.children.push(newNode);
      else el.children.splice(idx, 0, newNode);
      return newNode;
    },
    replaceChildren(...nodes) {
      for (const old of el.children) old.parentElement = null;
      el.children = [];
      for (const node of nodes) el.appendChild(node);
    },
    remove() {
      if (!el.parentElement) return;
      const siblings = el.parentElement.children;
      const idx = siblings.indexOf(el);
      if (idx >= 0) siblings.splice(idx, 1);
      el.parentElement = null;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector) {
      const hits: FakeEl[] = [];
      function walk(node: FakeEl) {
        for (const child of node.children) {
          const matchesClass =
            selector.startsWith(".") &&
            child.className.split(/\s+/).includes(selector.slice(1));
          const matchesAttr =
            (selector.includes("agent-controls-toolbar") &&
              child.getAttribute("data-testid") === "agent-controls-toolbar") ||
            (selector.includes("textarea") && child.tagName === "textarea") ||
            (selector.includes(DOCK_HOST_ATTR) && child.getAttribute(DOCK_HOST_ATTR) !== null) ||
            (selector === "#paseo-subagent-dock" && child.id === "paseo-subagent-dock") ||
            matchesClass;
          if (matchesAttr) hits.push(child);
          walk(child);
        }
      }
      walk(el);
      return hits;
    },
    addEventListener() {},
    getBoundingClientRect() {
      return el.rect;
    },
  };
  return el;
}

const TEST_THEME: PluginTheme = {
  colors: {
    surface0: "#111",
    surface1: "#222",
    surface2: "#333",
    border: "#444",
    foreground: "#fff",
    foregroundMuted: "#999",
    accent: "#09f",
    accentForeground: "#fff",
    statusSuccess: "#0c6",
    statusWarning: "#fa0",
    statusDanger: "#f44",
  },
};

function withTestDom(
  fn: (ctx: {
    root: FakeEl;
    head: FakeEl;
    observerEntries: Array<{ callback: () => void; observed: FakeEl[]; disconnected: boolean }>;
    win: {
      history: { pushState: () => void };
      dispatchEvent: () => boolean;
      getComputedStyle: (el: FakeEl) => Record<string, string>;
    };
  }) => void,
): void {
  const root = createFakeEl("body");
  const head = createFakeEl("head");
  root.appendChild(head);

  const observerEntries: Array<{ callback: () => void; observed: FakeEl[]; disconnected: boolean }> = [];
  class FakeResizeObserver {
    private readonly entry: { callback: () => void; observed: FakeEl[]; disconnected: boolean };
    constructor(callback: () => void) {
      this.entry = { callback, observed: [], disconnected: false };
      observerEntries.push(this.entry);
    }
    observe(target: FakeEl) {
      this.entry.observed.push(target);
    }
    disconnect() {
      this.entry.disconnected = true;
    }
  }

  const g = globalThis as unknown as {
    document?: unknown;
    window?: unknown;
    ResizeObserver?: unknown;
  };
  const prevDoc = g.document;
  const prevWin = g.window;
  const prevRO = g.ResizeObserver;

  const win = {
    history: { pushState: () => {} },
    dispatchEvent: () => true,
    getComputedStyle: (el: FakeEl) => ({
      flexGrow: "1",
      overflow: "hidden",
      ...(el.style.flexDirection ? { flexDirection: el.style.flexDirection } : {}),
    }),
  };

  g.document = {
    head,
    createElement: (tag: string) => createFakeEl(tag),
    getElementById: (id: string) => {
      const stack = [...root.children];
      while (stack.length > 0) {
        const cur = stack.shift()!;
        if (cur.id === id) return cur;
        stack.push(...cur.children);
      }
      return null;
    },
    querySelector: (selector: string) => root.querySelector(selector),
    querySelectorAll: (selector: string) => root.querySelectorAll(selector),
  };
  g.window = win;
  g.ResizeObserver = FakeResizeObserver;

  try {
    fn({ root, head, observerEntries, win });
  } finally {
    unmountSubagentDock("web");
    g.document = prevDoc;
    g.window = prevWin;
    g.ResizeObserver = prevRO;
  }
}

test("web dock mounts per parentAgentId and unmounts independently for Atrium multi-pane", () => {
  /** 模拟 Paseo 真实 DOM：[TabHeader, ComposerDock([G(AgentTracks(composer-track-scroll(trackRow(pillSlot(anchor))))), M(composerInner(toolbar+textarea))])]。 */
  function buildPane(root: FakeEl): {
    paneContainer: FakeEl;
    tabHeader: FakeEl;
    trackRow: FakeEl;
    pillSlot: FakeEl;
    anchor: FakeEl;
    surface: FakeEl;
    messages: FakeEl;
    composer: FakeEl;
    composerInner: FakeEl;
  } {
    const paneContainer = createFakeEl("div");
    const tabHeader = createFakeEl("div");
    const surface = createFakeEl("div");
    surface.rect = { left: 0, right: 800, width: 800 };
    const messages = createFakeEl("div");
    const trackScroll = createFakeEl("div");
    trackScroll.setAttribute("data-testid", "composer-track-scroll");
    const trackRow = createFakeEl("div");
    trackRow.style.flexDirection = "row";
    const pillSlot = createFakeEl("div");
    pillSlot.setAttribute("role", "button");
    const anchor = createFakeEl("div");
    const composer = createFakeEl("div");
    const composerInner = createFakeEl("div");
    composerInner.rect = { left: 52, right: 784, width: 732 };
    const toolbar = createFakeEl("div");
    toolbar.setAttribute("data-testid", "agent-controls-toolbar");
    const textarea = createFakeEl("textarea");

    pillSlot.appendChild(anchor);
    trackRow.appendChild(pillSlot);
    trackScroll.appendChild(trackRow);
    messages.appendChild(trackScroll);
    composerInner.appendChild(toolbar);
    composerInner.appendChild(textarea);
    composer.appendChild(composerInner);
    surface.appendChild(messages);
    surface.appendChild(composer);
    paneContainer.appendChild(tabHeader);
    paneContainer.appendChild(surface);
    root.appendChild(paneContainer);
    return { paneContainer, tabHeader, trackRow, pillSlot, anchor, surface, messages, composer, composerInner };
  }

  withTestDom(({ root, head, observerEntries, win }) => {
    const paneA = buildPane(root);
    const paneB = buildPane(root);

    // 1. 验证 findComposerDockSlot 从 G(anchorEl) 向上查找永远定位到 { surface: ComposerDock, next: M }，绝不会插到 TabHeader 与 ComposerDock 之间。
    const slotA = findComposerDockSlot(paneA.anchor);
    assert.ok(slotA);
    assert.equal(slotA.surface, paneA.surface);
    assert.equal(slotA.next, paneA.composer);

    // 即使 getComputedStyle 不提供特征样式，也应精确返回 { surface: ComposerDock, next: M }。
    const prevGetComputedStyle = win.getComputedStyle;
    win.getComputedStyle = () => ({});
    const slotWithoutStyle = findComposerDockSlot(paneA.anchor);
    assert.ok(slotWithoutStyle);
    assert.equal(slotWithoutStyle.surface, paneA.surface);
    assert.equal(slotWithoutStyle.next, paneA.composer);

    // 验证非 DOM anchorEl 回退路径同样返回 ComposerDock 与 M。
    const fallbackSlot = findComposerDockSlot(null);
    assert.ok(fallbackSlot);
    assert.equal(fallbackSlot.surface, paneA.surface);
    assert.equal(fallbackSlot.next, paneA.composer);
    win.getComputedStyle = prevGetComputedStyle;

    // 2. 预置旧版热重载残留的 <style> 与错插在 TabHeader 与 ComposerDock 之间的历史残留节点。
    const staleStyle = createFakeEl("style");
    staleStyle.id = "paseo-subagent-dock-styles";
    staleStyle.textContent = "[data-legacy-dock] { color: red; }";
    head.appendChild(staleStyle);

    const legacyTopDock = createFakeEl("div");
    legacyTopDock.id = "paseo-subagent-dock";
    paneA.paneContainer.insertBefore(legacyTopDock, paneA.surface);

    const legacyAttrDock = createFakeEl("div");
    legacyAttrDock.setAttribute(DOCK_HOST_ATTR, "stale-parent");
    paneA.paneContainer.insertBefore(legacyAttrDock, paneA.surface);

    const baseOpts = {
      platform: "web" as const,
      visible: true,
      archivingIds: new Set<string>(),
      theme: TEST_THEME,
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    };

    syncSubagentDock({
      ...baseOpts,
      anchorEl: paneA.anchor,
      parentAgentId: "parent-a",
      subagents: [
        {
          id: "child-a",
          parentAgentId: "parent-a",
          provider: "agy",
          model: "gemini-4",
          effectiveThinkingOptionId: "high",
          status: "running",
          createdAt: "2026-11-27T10:00:00.000Z",
          updatedAt: "2026-11-27T10:00:30.000Z",
          lastUsage: {
            contextWindowUsedTokens: 12_400,
            inputTokens: 4_000,
            cachedInputTokens: 16_000,
            outputTokens: 600,
          },
        },
      ],
    });
    syncSubagentDock({
      ...baseOpts,
      anchorEl: paneB.anchor,
      parentAgentId: "parent-b",
      subagents: [
        {
          id: "child-b",
          parentAgentId: "parent-b",
          provider: "codex",
          model: "gpt-5",
          status: "idle",
          createdAt: "2026-11-27T10:00:00.000Z",
          updatedAt: "2026-11-27T10:00:45.000Z",
        },
      ],
    });

    // 验证旧残留节点已从 paneA.paneContainer 清理，且未误伤 paneB。
    assert.equal(paneA.paneContainer.children.length, 2);
    assert.equal(paneA.paneContainer.children[0], paneA.tabHeader);
    assert.equal(paneA.paneContainer.children[1], paneA.surface);
    assert.equal(root.querySelectorAll("#paseo-subagent-dock").length, 0);

    // 验证热重载后 <style> 内容被原地覆盖更新为最新选择器和隐藏原生胶囊规则及置顶规则。
    const styleNodes = head.children.filter((el) => el.id === "paseo-subagent-dock-styles");
    assert.equal(styleNodes.length, 1);
    const updatedCss = styleNodes[0]!.textContent ?? "";
    assert.equal(updatedCss.includes("[data-legacy-dock]"), false);
    assert.ok(updatedCss.includes('[data-testid="subagents-track-header"]'));
    assert.ok(updatedCss.includes(`[${PILL_HOST_ATTR}="true"]`));
    assert.ok(updatedCss.includes(`[${DOCK_HOST_ATTR}] .sd-card`));
    assert.ok(updatedCss.includes(".sd-collapse-btn"));
    assert.ok(updatedCss.includes(".sd-status-running"));
    assert.ok(updatedCss.includes(".sd-meta"));

    // 验证两分屏各自精准插在 G 与 M 之间、左右对齐下方输入框且胶囊排在最左首格。
    assert.equal(root.querySelectorAll(`[${DOCK_HOST_ATTR}]`).length, 2);
    assert.equal(paneA.surface.children.length, 3);
    assert.equal(paneB.surface.children.length, 3);
    assert.equal(paneA.surface.children[0], paneA.messages);
    const dockA = paneA.surface.children[1]!;
    assert.equal(dockA.getAttribute(DOCK_HOST_ATTR), "parent-a");
    assert.equal(dockA.style.paddingLeft, "52px");
    assert.equal(dockA.style.paddingRight, "16px");
    assert.equal(dockA.querySelector(".sd-card")!.style.maxWidth, "none");
    assert.equal(paneA.pillSlot.getAttribute(PILL_HOST_ATTR), "true");
    assert.equal(paneA.pillSlot.style.order, "-999");
    assert.equal(paneA.pillSlot.style.orderPriority, "important");
    assert.equal(paneA.trackRow.style.order, undefined);
    assert.equal(paneB.pillSlot.style.order, "-999");
    assert.equal(paneA.surface.children[2], paneA.composer);
    assert.equal(paneB.surface.children[1]!.getAttribute(DOCK_HOST_ATTR), "parent-b");
    assert.ok(dockA.querySelector(".sd-status"));
    assert.ok(dockA.querySelector(".sd-meta"));
    assert.equal(dockA.querySelector(".sd-thinking")?.textContent, "high");
    const tokenItems = dockA.querySelectorAll(".sd-token-item").map((el) => el.textContent);
    assert.deepEqual(tokenItems, ["ctx 12.4k", "入 20k", "出 600", "缓存 80%"]);

    // 验证 ResizeObserver 回调触发后同步重算左右 padding。
    paneA.composerInner.rect = { left: 36, right: 780, width: 744 };
    const activeObservers = observerEntries.filter((item) => !item.disconnected);
    assert.equal(activeObservers.length, 2);
    activeObservers[0]!.callback();
    assert.equal(dockA.style.paddingLeft, "36px");
    assert.equal(dockA.style.paddingRight, "20px");

    unmountSubagentDock("web", "parent-a");
    assert.equal(paneA.surface.children.length, 2);
    assert.equal(paneB.surface.children.length, 3);
    assert.equal(root.querySelectorAll(`[${DOCK_HOST_ATTR}]`).length, 1);

    unmountSubagentDock("web");
    assert.equal(root.querySelectorAll(`[${DOCK_HOST_ATTR}]`).length, 0);
  });
});

test("wide screen aligns dock to centered LCA composer card rather than full-width wrapper", () => {
  withTestDom(({ root, observerEntries }) => {
    const surface = createFakeEl("div");
    surface.rect = { left: 0, right: 1280, width: 1280 };
    const messages = createFakeEl("div");
    const trackScroll = createFakeEl("div");
    trackScroll.setAttribute("data-testid", "composer-track-scroll");
    const trackRow = createFakeEl("div");
    trackRow.style.flexDirection = "row";
    const ourPill = createFakeEl("div");
    ourPill.setAttribute("role", "button");
    const anchorEl = createFakeEl("div");

    const composerContainer = createFakeEl("div");
    composerContainer.rect = { left: 0, right: 1280, width: 1280 };
    const fullWidthWrapper = createFakeEl("div");
    fullWidthWrapper.rect = { left: 0, right: 1280, width: 1280 };
    const composerCard = createFakeEl("div");
    composerCard.rect = { left: 260, right: 1020, width: 760 };
    const innerPad = createFakeEl("div");
    innerPad.rect = { left: 272, right: 1008, width: 736 };
    const toolbar = createFakeEl("div");
    toolbar.setAttribute("data-testid", "agent-controls-toolbar");
    const textarea = createFakeEl("textarea");

    ourPill.appendChild(anchorEl);
    trackRow.appendChild(ourPill);
    trackScroll.appendChild(trackRow);
    messages.appendChild(trackScroll);

    innerPad.appendChild(textarea);
    innerPad.appendChild(toolbar);
    composerCard.appendChild(innerPad);
    fullWidthWrapper.appendChild(composerCard);
    composerContainer.appendChild(fullWidthWrapper);
    surface.appendChild(messages);
    surface.appendChild(composerContainer);
    root.appendChild(surface);

    syncSubagentDock({
      platform: "web",
      anchorEl,
      parentAgentId: "wide-parent",
      visible: true,
      subagents: [
        {
          id: "wide-child",
          parentAgentId: "wide-parent",
          provider: "antigravity",
          model: "gemini-4-hydrogen",
          effectiveThinkingOptionId: "high",
          status: "running",
          createdAt: "2026-11-27T10:00:00.000Z",
          updatedAt: "2026-11-27T10:00:20.000Z",
        },
      ],
      archivingIds: new Set(),
      theme: TEST_THEME,
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    const dockEl = root.querySelector(`[${DOCK_HOST_ATTR}]`)!;
    assert.ok(dockEl);
    assert.equal(dockEl.style.paddingLeft, "260px");
    assert.equal(dockEl.style.paddingRight, "260px");
    const activeObserver = observerEntries.find((entry) => !entry.disconnected);
    assert.ok(activeObserver);
    assert.ok(activeObserver.observed.includes(surface));
    assert.ok(activeObserver.observed.includes(composerCard));
    assert.equal(activeObserver.observed.includes(fullWidthWrapper), false);
  });
});

test("pinPillFirstInComposerTrack marks OurPill in ScrollView TrackRow without mutating TrackRow order", () => {
  withTestDom(({ root }) => {
    const surface = createFakeEl("div");
    surface.rect = { left: 0, right: 900, width: 900 };
    const messages = createFakeEl("div");
    const trackScroll = createFakeEl("div");
    trackScroll.setAttribute("data-testid", "composer-track-scroll");
    const trackRow = createFakeEl("div");
    trackRow.style.flexDirection = "row";

    const pillA = createFakeEl("div");
    pillA.setAttribute("role", "button");
    const pillB = createFakeEl("div");
    pillB.setAttribute("role", "button");
    const ourPill = createFakeEl("div");
    ourPill.setAttribute("role", "button");
    const anchorEl = createFakeEl("div");

    const composer = createFakeEl("div");
    const composerCard = createFakeEl("div");
    composerCard.rect = { left: 70, right: 830, width: 760 };
    const toolbar = createFakeEl("div");
    toolbar.setAttribute("data-testid", "agent-controls-toolbar");
    const textarea = createFakeEl("textarea");

    ourPill.appendChild(anchorEl);
    trackRow.appendChild(pillA);
    trackRow.appendChild(pillB);
    trackRow.appendChild(ourPill);
    trackScroll.appendChild(trackRow);
    messages.appendChild(trackScroll);
    composerCard.appendChild(toolbar);
    composerCard.appendChild(textarea);
    composer.appendChild(composerCard);
    surface.appendChild(messages);
    surface.appendChild(composer);
    root.appendChild(surface);

    syncSubagentDock({
      platform: "web",
      anchorEl,
      parentAgentId: "pill-parent",
      visible: true,
      subagents: [
        {
          id: "pill-child",
          parentAgentId: "pill-parent",
          provider: "claude",
          model: "claude-sonnet-4",
          status: "running",
          createdAt: "2026-11-27T10:00:00.000Z",
          updatedAt: "2026-11-27T10:00:10.000Z",
        },
      ],
      archivingIds: new Set(),
      theme: TEST_THEME,
      onToggleCollapse: () => {},
      onSelectSubagent: () => {},
      onArchiveSubagent: async () => {},
    });

    assert.equal(ourPill.getAttribute(PILL_HOST_ATTR), "true");
    assert.equal(ourPill.style.order, "-999");
    assert.equal(ourPill.style.orderPriority, "important");
    assert.equal(trackRow.getAttribute(PILL_HOST_ATTR), null);
    assert.notEqual(trackRow.style.order, "-1");
    assert.notEqual(trackRow.style.order, "-999");
    assert.equal(anchorEl.getAttribute(PILL_HOST_ATTR), null);
    assert.equal(pillA.getAttribute(PILL_HOST_ATTR), null);
    assert.equal(pillB.getAttribute(PILL_HOST_ATTR), null);
  });
});

test("handleAgentTurnAfter 与 handleAgentArchiveAfter 持久化子 Agent lastUsage 至 dispatchedChildren", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "subagent-dock-usage-persist-"));
  try {
    const store = new SubagentDockStateStore(tmpDir);
    await store.markDispatchedTask("child-turn", "parent-1", "2026-11-30T06:00:00.000Z");

    const { paseo } = createMockPaseo({
      "parent-1": {
        snapshot: { id: "parent-1", provider: "antigravity", title: "主会话", archivedAt: null },
        entries: [],
        appended: [],
      },
      "child-turn": {
        snapshot: {
          id: "child-turn",
          provider: "antigravity",
          model: "gemini-4-hydrogen",
          title: "[easy] 排查差异",
          parentAgentId: "parent-1",
          createdAt: "2026-11-30T06:00:00.000Z",
          updatedAt: "2026-11-30T06:03:00.000Z",
          archivedAt: null,
          lastUsage: {
            contextWindowUsedTokens: 131_000,
            inputTokens: 120_000,
            cachedInputTokens: 625_000,
            cacheWriteInputTokens: 10_000,
            outputTokens: 19_500,
          },
        },
        entries: [
          {
            turnId: "turn-1",
            timestamp: "2026-11-30T06:03:00.000Z",
            item: { type: "assistant_message", text: "排查完成" },
          },
        ],
        appended: [],
      },
      "child-zero": {
        snapshot: {
          id: "child-zero",
          provider: "codex",
          title: "[easy] 空用量",
          parentAgentId: "parent-1",
          createdAt: "2026-11-30T06:00:00.000Z",
          updatedAt: "2026-11-30T06:01:00.000Z",
          archivedAt: null,
          lastUsage: { contextWindowUsedTokens: 0, inputTokens: 0, outputTokens: 0 },
        },
        entries: [
          {
            turnId: "turn-z",
            timestamp: "2026-11-30T06:01:00.000Z",
            item: { type: "assistant_message", text: "无 token 数据" },
          },
        ],
        appended: [],
      },
      "child-archive-only": {
        snapshot: {
          id: "child-archive-only",
          provider: "antigravity",
          title: "[rd] 中途归档",
          parentAgentId: "parent-1",
          createdAt: "2026-11-30T06:10:00.000Z",
          updatedAt: "2026-11-30T06:11:00.000Z",
          archivedAt: "2026-11-30T06:11:00.000Z",
          lastUsage: { contextWindowUsedTokens: 88_000 },
        },
        entries: [],
        appended: [],
      },
    });

    // 原因：验证 handleAgentTurnAfter 拿到有效 lastUsage 时同步持久化到 dispatchedChildren；业务背景：支撑归档与刷新后只读 RPC 查盘；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter(
      { store, now: () => new Date("2026-11-30T06:03:00.000Z") },
      {
        agent: makeHookAgent({ id: "child-turn", parentAgentId: "parent-1", title: "[easy] 排查差异" }),
        turnId: "turn-1",
        outcome: { kind: "completed" },
      },
      paseo,
    );
    assert.deepEqual(await store.getDispatchedChildUsage("child-turn"), {
      contextWindowUsedTokens: 131_000,
      inputTokens: 120_000,
      cachedInputTokens: 625_000,
      cacheWriteInputTokens: 10_000,
      outputTokens: 19_500,
    });

    // 原因：验证全 0 无效用量不会落盘到 dispatchedChildren；业务背景：仅在有效非空时写入；影响范围：handleAgentTurnAfter。
    await store.markDispatchedTask("child-zero", "parent-1", "2026-11-30T06:00:00.000Z");
    await handleAgentTurnAfter(
      { store, now: () => new Date("2026-11-30T06:01:00.000Z") },
      {
        agent: makeHookAgent({ id: "child-zero", parentAgentId: "parent-1", title: "[easy] 空用量" }),
        turnId: "turn-z",
        outcome: { kind: "completed" },
      },
      paseo,
    );
    assert.equal(await store.getDispatchedChildUsage("child-zero"), null);

    // 原因：已登记子会话触发 agent.archive.after 时更新 lastUsage 并严格保留原有 parentAgentId 与 createdAt；业务背景：覆盖未完成 turn.after 即归档的已登记子 Agent；影响范围：handleAgentArchiveAfter。
    await store.markDispatchedTask("child-archive-only", "parent-1", "2026-11-30T06:10:00.000Z");
    await handleAgentArchiveAfter(
      { store },
      {
        agent: makeHookAgent({ id: "child-archive-only", parentAgentId: "parent-1", title: "[rd] 中途归档" }),
        archivedAt: "2026-11-30T06:11:00.000Z",
      },
      paseo,
    );
    assert.deepEqual(await store.getDispatchedChildUsage("child-archive-only"), {
      contextWindowUsedTokens: 88_000,
    });
    const persistedState = await store.readState();
    assert.equal(persistedState.dispatchedChildren["child-turn"]?.parentAgentId, "parent-1");
    assert.equal(persistedState.dispatchedChildren["child-turn"]?.createdAt, "2026-11-30T06:00:00.000Z");
    assert.equal(persistedState.dispatchedChildren["child-archive-only"]?.parentAgentId, "parent-1");
    assert.equal(
      persistedState.dispatchedChildren["child-archive-only"]?.createdAt,
      "2026-11-30T06:10:00.000Z",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("P1-1 回归：主控交接首轮完成与未登记会话归档绝不写入 dispatchedChildren，已登记子会话正常更新并保留元数据", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "subagent-dock-p1-1-guard-"));
  try {
    const store = new SubagentDockStateStore(tmpDir);
    await store.markDispatchedTask("child-registered", "parent-origin", "2026-11-30T05:00:00.000Z");

    const { paseo } = createMockPaseo({
      "parent-1": {
        snapshot: { id: "parent-1", provider: "antigravity", title: "旧主控", archivedAt: null },
        entries: [],
        appended: [],
      },
      "main-handoff-1": {
        snapshot: {
          id: "main-handoff-1",
          provider: "antigravity",
          model: "gemini-4-neon",
          title: "[led] 主控交接会话",
          parentAgentId: "parent-1",
          labels: { "paseo.session-role": "main" },
          createdAt: "2026-11-30T06:00:00.000Z",
          updatedAt: "2026-11-30T06:02:00.000Z",
          archivedAt: null,
          lastUsage: {
            contextWindowUsedTokens: 42_000,
            inputTokens: 1_000,
            outputTokens: 750,
          },
        },
        entries: [
          {
            turnId: "turn-main-1",
            timestamp: "2026-11-30T06:02:00.000Z",
            item: { type: "assistant_message", text: "主控首轮完成" },
          },
        ],
        appended: [],
      },
      "child-unregistered": {
        snapshot: {
          id: "child-unregistered",
          provider: "antigravity",
          title: "[rd] 未登记会话",
          parentAgentId: "parent-1",
          createdAt: "2026-11-30T06:05:00.000Z",
          updatedAt: "2026-11-30T06:06:00.000Z",
          archivedAt: "2026-11-30T06:06:00.000Z",
          lastUsage: {
            contextWindowUsedTokens: 15_000,
            inputTokens: 800,
            outputTokens: 200,
          },
        },
        entries: [],
        appended: [],
      },
      "child-registered": {
        snapshot: {
          id: "child-registered",
          provider: "codex",
          title: "[qa] 已登记子会话",
          parentAgentId: "parent-1",
          createdAt: "2026-11-30T06:08:00.000Z",
          updatedAt: "2026-11-30T06:09:00.000Z",
          archivedAt: null,
          lastUsage: {
            contextWindowUsedTokens: 20_000,
            inputTokens: 1_200,
            outputTokens: 400,
          },
        },
        entries: [
          {
            turnId: "turn-reg-1",
            timestamp: "2026-11-30T06:09:00.000Z",
            item: { type: "assistant_message", text: "测试通过" },
          },
        ],
        appended: [],
      },
    });

    // 原因：带 parentAgentId + paseo.session-role=main 的顶层主控交接完成首轮（含正数 Token 且父会话活跃）后，绝不可写入 dispatchedChildren；业务背景：保护 personal_core_guard 身份判定；影响范围：handleAgentTurnAfter。
    await handleAgentTurnAfter(
      { store, now: () => new Date("2026-11-30T06:02:00.000Z") },
      {
        agent: makeHookAgent({
          id: "main-handoff-1",
          parentAgentId: "parent-1",
          title: "[led] 主控交接会话",
          labels: { "paseo.session-role": "main" },
        }),
        turnId: "turn-main-1",
        outcome: { kind: "completed" },
      },
      paseo,
    );
    assert.equal(await store.hasDispatchedTask("main-handoff-1"), false);
    assert.equal(await store.getDispatchedChildUsage("main-handoff-1"), null);

    // 原因：未登记子会话触发 archive.after 后不得补建 dispatchedChildren 条目；业务背景：保留 create.after 作为唯一建项入口；影响范围：handleAgentArchiveAfter。
    await handleAgentArchiveAfter(
      { store },
      {
        agent: makeHookAgent({
          id: "child-unregistered",
          parentAgentId: "parent-1",
          title: "[rd] 未登记会话",
        }),
        archivedAt: "2026-11-30T06:06:00.000Z",
      },
      paseo,
    );
    assert.equal(await store.hasDispatchedTask("child-unregistered"), false);
    assert.equal(await store.getDispatchedChildUsage("child-unregistered"), null);

    // 原因：已登记子会话在 turn.after 与 archive.after 均正常更新 lastUsage 且保留原有 parentAgentId 与 createdAt；业务背景：确保正常受派子 Agent 用量持久化不受影响；影响范围：handleAgentTurnAfter 与 handleAgentArchiveAfter。
    await handleAgentTurnAfter(
      { store, now: () => new Date("2026-11-30T06:09:00.000Z") },
      {
        agent: makeHookAgent({
          id: "child-registered",
          parentAgentId: "parent-1",
          title: "[qa] 已登记子会话",
        }),
        turnId: "turn-reg-1",
        outcome: { kind: "completed" },
      },
      paseo,
    );
    assert.deepEqual(await store.getDispatchedChildUsage("child-registered"), {
      contextWindowUsedTokens: 20_000,
      inputTokens: 1_200,
      outputTokens: 400,
    });

    const regSnap = paseo.agents.ref("child-registered").current();
    assert.ok(regSnap);
    regSnap.lastUsage = { contextWindowUsedTokens: 26_000 };
    await handleAgentArchiveAfter(
      { store },
      {
        agent: makeHookAgent({
          id: "child-registered",
          parentAgentId: "parent-1",
          title: "[qa] 已登记子会话",
        }),
        archivedAt: "2026-11-30T06:10:00.000Z",
      },
      paseo,
    );
    assert.deepEqual(await store.getDispatchedChildUsage("child-registered"), {
      contextWindowUsedTokens: 26_000,
      inputTokens: 1_200,
      outputTokens: 400,
    });
    const finalState = await store.readState();
    assert.equal(finalState.dispatchedChildren["child-registered"]?.parentAgentId, "parent-origin");
    assert.equal(
      finalState.dispatchedChildren["child-registered"]?.createdAt,
      "2026-11-30T05:00:00.000Z",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
