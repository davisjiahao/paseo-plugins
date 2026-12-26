import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  FIXED_READONLY_RESUME_PROMPT,
  readDailySummary,
  createDailyRuntime,
  type DailyAgent,
  type DailyRuntimeOptions,
} from "../server/core/daily-runtime.ts";
import {
  DAILY_CONFIG_FILENAME,
  DAILY_REPORT_FILENAME,
  DAILY_STATE_FILENAME,
} from "../server/core/daily-store.ts";

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "yuguang-daily-runtime-"));
  const worktreeA = path.join(root, "worktree-a");
  const worktreeB = path.join(root, "worktree-b");
  fs.mkdirSync(worktreeA, { recursive: true });
  fs.mkdirSync(worktreeB, { recursive: true });
  fs.writeFileSync(path.join(worktreeA, "shared.ts"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(worktreeA, "other.ts"), "export const o = 1;\n", "utf8");
  fs.writeFileSync(path.join(worktreeB, "b.ts"), "export const b = 1;\n", "utf8");
  const dailyDir = path.join(root, "daily");
  return {
    root,
    dailyDir,
    worktreeA,
    worktreeB,
    writeConfig(cfg: { version: 1; enabled: boolean; resume: boolean }) {
      fs.mkdirSync(dailyDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(dailyDir, DAILY_CONFIG_FILENAME),
        `${JSON.stringify(cfg)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
    },
    readState() {
      return JSON.parse(fs.readFileSync(path.join(dailyDir, DAILY_STATE_FILENAME), "utf8"));
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function createSingleSlotServerHarness() {
  type HookHandler = (payload: unknown, context: unknown) => void | Promise<void>;
  const hooks = new Map<string, HookHandler>();
  return {
    start(options: Omit<DailyRuntimeOptions, "isAuthorized">) {
      const runtime = createDailyRuntime({ ...options, isAuthorized: () => true });
      hooks.set("agent.turn.before", runtime.onTurnBefore as HookHandler);
      hooks.set("agent.turn.after", runtime.onTurnAfter as HookHandler);
      hooks.set("agent.permission.before", runtime.onPermissionBefore as HookHandler);
      hooks.set("agent.permission.after", runtime.onPermissionAfter as HookHandler);
      hooks.set("agent.archive.after", runtime.onArchiveAfter as HookHandler);
      hooks.set("agent.close.after", runtime.onCloseAfter as HookHandler);
      return async () => {
        hooks.clear();
        await runtime.dispose();
      };
    },
    async emit(name: string, payload: unknown, paseo: unknown, controller = new AbortController()) {
      const fn = hooks.get(name);
      assert.ok(fn, `应已注册 hook: ${name}`);
      try {
        await fn(payload, { paseo, signal: controller.signal });
      } finally {
        // 宿主在 hook 返回后可能立即 abort signal
        controller.abort();
      }
    },
  };
}

type TestAgent = DailyAgent & { title: string };

function makeAgent(overrides: Partial<TestAgent> & { id: string; cwd: string }): TestAgent {
  return {
    id: overrides.id,
    workspaceId: overrides.workspaceId === undefined ? "wks-a" : overrides.workspaceId,
    parentAgentId: overrides.parentAgentId === undefined ? null : overrides.parentAgentId,
    provider: overrides.provider ?? "codex",
    cwd: overrides.cwd,
    title: overrides.title ?? "测试工作会话（含敏感原文勿落盘）",
    background: overrides.background ?? false,
    metadata: overrides.metadata ?? {},
  };
}

function makeUserEntry(turnId: string, text: string) {
  return {
    provider: "codex",
    turnId,
    timestamp: new Date().toISOString(),
    seqStart: 1,
    seqEnd: 1,
    sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
    collapsed: [],
    item: { type: "user_message", text },
  };
}

function makeAssistantEntry(turnId: string | null, text: string) {
  return {
    provider: "codex",
    turnId,
    timestamp: new Date().toISOString(),
    seqStart: 2,
    seqEnd: 2,
    sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }],
    collapsed: [],
    item: { type: "assistant_message", text },
  };
}

function makeEditEntry(turnId: string, filePath: string) {
  return {
    provider: "codex",
    turnId,
    timestamp: new Date().toISOString(),
    seqStart: 3,
    seqEnd: 3,
    sourceSeqRanges: [{ startSeq: 3, endSeq: 3 }],
    collapsed: [],
    item: {
      type: "tool_call",
      name: "edit",
      status: "completed",
      error: null,
      detail: {
        type: "edit",
        filePath,
        oldString: "export const v = 1;",
        newString: "export const v = 2;",
      },
    },
  };
}

test("默认关闭态零副作用：不创建目录、不写盘、不调用 SDK，readDailySummary 准确回报未开启", async () => {
  const env = makeTempEnv();
  const harness = createSingleSlotServerHarness();
  let sdkCalls = 0;

  const fakePaseo = {
    agents: {
      ref() {
        sdkCalls += 1;
        return {
          timeline: {
            async refetch() {
              sdkCalls += 1;
              return { entries: [], agent: null };
            },
          },
          async send() {
            sdkCalls += 1;
          },
        };
      },
    },
  };

  const dispose = harness.start({
    dailyDir: env.dailyDir,
    settleDelaysMs: [10, 20],
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    assert.match(readDailySummary({ dailyDir: env.dailyDir }), /未开启/);
    const agent = makeAgent({ id: "agent-disabled-1", cwd: env.worktreeA });
    await harness.emit("agent.turn.before", { agent, turnId: "t1" }, fakePaseo);
    await harness.emit(
      "agent.turn.after",
      { agent, turnId: "t1", outcome: { kind: "completed" } },
      fakePaseo,
    );
    assert.equal(sdkCalls, 0, "禁用态不得调用任何 SDK 方法");
    assert.equal(fs.existsSync(env.dailyDir), false, "禁用态不得创建 daily 目录");
  } finally {
    await dispose();
    env.cleanup();
  }
});

test("过滤后台会话与子任务，仅跟进真实顶层工作会话", async () => {
  const env = makeTempEnv();
  env.writeConfig({ version: 1, enabled: true, resume: true });
  const harness = createSingleSlotServerHarness();
  let refetchCalls = 0;

  const fakePaseo = {
    agents: {
      ref() {
        return {
          timeline: {
            async refetch() {
              refetchCalls += 1;
              return { entries: [], agent: null };
            },
          },
          async send() {
            throw new Error("后台或子任务绝不能触发续办");
          },
        };
      },
    },
  };

  const dispose = harness.start({
    dailyDir: env.dailyDir,
    settleDelaysMs: [10],
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    for (const a of [
      makeAgent({ id: "bg-session-1", cwd: env.worktreeA, background: true }),
      makeAgent({ id: "child-session-1", cwd: env.worktreeA, parentAgentId: "parent-0" }),
      makeAgent({
        id: "meta-child-1",
        cwd: env.worktreeA,
        metadata: { "paseo.parent-agent-id": "parent-0" },
      }),
    ]) {
      await harness.emit("agent.turn.before", { agent: a, turnId: "t1" }, fakePaseo);
      await harness.emit(
        "agent.turn.after",
        { agent: a, turnId: "t1", outcome: { kind: "completed" } },
        fakePaseo,
      );
    }
    assert.equal(refetchCalls, 0, "后台与子任务不应触发时间线读取");
    assert.equal(fs.existsSync(path.join(env.dailyDir, DAILY_REPORT_FILENAME)), false);
  } finally {
    await dispose();
    env.cleanup();
  }
});

test("真实消费 daily-evidence + hook 返回后 signal abort：在 signal 存活期内完成有界延迟二次读取与队列续办一次", async () => {
  const env = makeTempEnv();
  env.writeConfig({ version: 1, enabled: true, resume: true });
  const harness = createSingleSlotServerHarness();
  const hookController = new AbortController();

  const agent = makeAgent({
    id: "top-agent-99887766",
    cwd: env.worktreeA,
    workspaceId: "wks-a",
    metadata: { targetAgentId: "evil-other-agent" },
  });

  let refetchCount = 0;
  const sent: Array<{ agentId: string; text: string; options?: Record<string, unknown> }> = [];
  const rawUserText =
    "【余光续办一次】\n请只读核对本地项目代码清单与单测状态，仅做本地盘点（原话标识:XYZ_RAW_BODY_987）";
  const entries = [
    makeUserEntry("turn-r1", rawUserText),
    makeAssistantEntry("turn-r1", "已完成第一部分核对，仍有 1 项待核对。"),
  ];

  // 严格模拟宿主行为：hook 返回后 controller.abort()，任何晚于 hook 返回的 SDK 调用都会抛 AbortError
  const assertSignalAlive = () => {
    if (hookController.signal.aborted) {
      throw new Error("AbortError: hook signal already aborted");
    }
  };

  const fakePaseo = {
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async refetch() {
              assertSignalAlive();
              refetchCount += 1;
              if (refetchCount === 1) {
                return {
                  entries: [entries[0]],
                  agent: {
                    id: agentId,
                    workspaceId: "wks-a",
                    cwd: env.worktreeA,
                    status: "running",
                    activeTurn: { turnId: "turn-r1", startedAt: new Date().toISOString() },
                    pendingPermissions: [],
                    lastUserMessageAt: entries[0]!.timestamp,
                  },
                };
              }
              return {
                entries,
                agent: {
                  id: agentId,
                  workspaceId: "wks-a",
                  cwd: env.worktreeA,
                  status: "idle",
                  activeTurn: null,
                  pendingPermissions: [],
                  lastUserMessageAt: entries[0]!.timestamp,
                },
              };
            },
          },
          async refresh() {
            assertSignalAlive();
            return {
              agent: {
                id: agentId,
                workspaceId: "wks-a",
                cwd: env.worktreeA,
                status: "idle",
                activeTurn: null,
                pendingPermissions: [],
                lastUserMessageAt: entries[0]!.timestamp,
              },
            };
          },
          async send(text: string, opts?: Record<string, unknown>) {
            assertSignalAlive();
            sent.push({ agentId, text, options: opts });
          },
        };
      },
      async list() {
        assertSignalAlive();
        return {
          entries: [
            {
              agent: {
                id: agent.id,
                workspaceId: "wks-a",
                cwd: env.worktreeA,
                status: "idle",
                activeTurn: null,
                pendingPermissions: [],
              },
            },
          ],
        };
      },
    },
  };

  const dispose = harness.start({
    dailyDir: env.dailyDir,
    settleDelaysMs: [15, 30],
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    await harness.emit("agent.turn.before", { agent, turnId: "turn-r1" }, fakePaseo);
    await harness.emit(
      "agent.turn.after",
      { agent, turnId: "turn-r1", outcome: { kind: "completed" } },
      fakePaseo,
      hookController,
    );

    assert.equal(hookController.signal.aborted, true, "hook 返回后 signal 已 abort");
    assert.equal(refetchCount, 2, "应在 hook 返回前完成有界延迟二次读取");
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.agentId, agent.id, "绝不信任 metadata 中的目标会话");
    assert.equal(sent[0]!.text, FIXED_READONLY_RESUME_PROMPT);
    assert.equal(sent[0]!.options?.activeTurnBehavior, "queue");
    assert.equal(sent[0]!.text.includes("XYZ_RAW_BODY_987"), false);
    assert.equal(sent[0]!.text.includes(env.worktreeA), false);

    const md = fs.readFileSync(path.join(env.dailyDir, DAILY_REPORT_FILENAME), "utf8");
    assert.match(md, /会话 top-agen/);
    assert.match(md, /已排队续办一次/);
    assert.match(md, /未知（缺证，不可视为通过）/);
    assert.equal(md.includes("XYZ_RAW_BODY_987"), false);
    assert.equal(md.includes(env.worktreeA), false);
    assert.equal(md.includes("敏感原文勿落盘"), false);

    // 相同旧回合重复到达时绝不覆盖 resumed 状态，也不二次发送
    await harness.emit(
      "agent.turn.after",
      { agent, turnId: "turn-r1", outcome: { kind: "completed" } },
      fakePaseo,
    );
    assert.equal(sent.length, 1);
    assert.equal(env.readState().sessions[agent.id].stage, "resumed");

    const summary = readDailySummary({ dailyDir: env.dailyDir });
    assert.match(summary, /已开启/);
    assert.match(summary, /top-agen/);
    assert.equal(summary.includes(env.worktreeA), false);
  } finally {
    await dispose();
    env.cleanup();
  }
});

test("真实宿主乱序时序（harness §3）：turn.before 新轮先于旧 after、权限事件倒序、failed 合成条目与发送前 pause/off 重读", async () => {
  const env = makeTempEnv();
  env.writeConfig({ version: 1, enabled: true, resume: true });
  const harness = createSingleSlotServerHarness();
  let fakeNow = 1000;
  let sendCalls = 0;

  const agentS6 = makeAgent({ id: "s6-agent-1", cwd: env.worktreeA, workspaceId: "wks-a" });
  const fakePaseo = {
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async refetch() {
              // 模拟 S6：尾页已经是新轮 mock-turn-9，不含旧轮 mock-turn-8
              if (agentId === "s6-agent-1") {
                return {
                  entries: [
                    makeUserEntry("mock-turn-9", "继续新一轮"),
                    makeAssistantEntry("mock-turn-9", "新轮处理完成。"),
                  ],
                  agent: {
                    id: agentId,
                    workspaceId: "wks-a",
                    cwd: env.worktreeA,
                    status: "running",
                    activeTurn: { turnId: "mock-turn-9", startedAt: new Date(2000).toISOString() },
                    pendingPermissions: [],
                  },
                };
              }
              // 模拟 S4：failed 返回本轮 2 条 + 宿主合成 turnId: null 报错消息
              if (agentId === "s4-agent-1") {
                return {
                  entries: [
                    makeUserEntry("mock-turn-6", "【余光续办一次】\n请只读检查本地项目清单和单测结果"),
                    {
                      provider: "codex",
                      turnId: "mock-turn-6",
                      timestamp: new Date().toISOString(),
                      seqStart: 2,
                      seqEnd: 2,
                      sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }],
                      collapsed: [],
                      item: { type: "error", message: "MOCK_FAIL" },
                    },
                    makeAssistantEntry(null, "[System Error] QA_MOCK_SYNTHETIC_FAILURE\n\ncode: MOCK_FAIL"),
                  ],
                  agent: {
                    id: agentId,
                    workspaceId: "wks-a",
                    cwd: env.worktreeA,
                    status: "idle",
                    activeTurn: null,
                    pendingPermissions: [],
                  },
                };
              }
              return { entries: [], agent: null };
            },
          },
          async send() {
            sendCalls += 1;
          },
        };
      },
    },
  };

  const dispose = harness.start({
    dailyDir: env.dailyDir,
    settleDelaysMs: [10],
    now: () => fakeNow,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    // 1) S6：turn.before(mock-turn-8) -> turn.before(mock-turn-9) 先到 -> turn.after(mock-turn-8, canceled) 晚到
    fakeNow = 1000;
    await harness.emit("agent.turn.before", { agent: agentS6, turnId: "mock-turn-8" }, fakePaseo);
    fakeNow = 2000;
    await harness.emit("agent.turn.before", { agent: agentS6, turnId: "mock-turn-9" }, fakePaseo);
    fakeNow = 2050;
    await harness.emit(
      "agent.turn.after",
      { agent: agentS6, turnId: "mock-turn-8", outcome: { kind: "canceled", reason: "preempted" } },
      fakePaseo,
    );

    const s6AfterOld = env.readState().sessions["s6-agent-1"];
    assert.equal(s6AfterOld.stage, "running", "旧轮 turn.after 绝不能覆盖新轮 running 状态");
    assert.equal(s6AfterOld.activeTurnId, "mock-turn-9", "新轮 activeTurnId 必须保持完整");
    assert.equal(s6AfterOld.activeTurnStartedAtMs, 2000, "新轮开始时间绝不能被旧轮清空");
    assert.equal(sendCalls, 0);

    // 2) S3：权限事件倒序（情况 A：turn.after 早于 permission.after；情况 B：permission.after 早于 permission.before）
    const agentS3 = makeAgent({ id: "s3-agent-1", cwd: env.worktreeA, workspaceId: "wks-a" });
    await harness.emit("agent.turn.before", { agent: agentS3, turnId: "mock-turn-4" }, fakePaseo);
    await harness.emit(
      "agent.permission.before",
      { agent: agentS3, request: { id: "perm-1" } },
      fakePaseo,
    );
    await harness.emit(
      "agent.turn.after",
      { agent: agentS3, turnId: "mock-turn-4", outcome: { kind: "canceled", reason: "denied" } },
      fakePaseo,
    );
    await harness.emit(
      "agent.permission.after",
      { agent: agentS3, requestId: "perm-1", resolution: { behavior: "deny" } },
      fakePaseo,
    );
    const s3State = env.readState().sessions["s3-agent-1"];
    assert.equal(s3State.stage, "canceled", "晚到的 permission.after 不得覆盖 canceled 终态");
    assert.equal(s3State.pendingPermissionCount, 0);

    // 情况 B：permission.after(perm-2) 先于 permission.before(perm-2)
    await harness.emit("agent.turn.before", { agent: agentS3, turnId: "mock-turn-5" }, fakePaseo);
    await harness.emit(
      "agent.permission.after",
      { agent: agentS3, requestId: "perm-2", resolution: { behavior: "allow" } },
      fakePaseo,
    );
    await harness.emit(
      "agent.permission.before",
      { agent: agentS3, request: { id: "perm-2" } },
      fakePaseo,
    );
    const s3StateB = env.readState().sessions["s3-agent-1"];
    assert.equal(s3StateB.stage, "running", "已决权限迟到的 permission.before 不得卡死在 awaiting_permission");
    assert.equal(s3StateB.pendingPermissionCount, 0);

    // 3) S4：failed 回合夹带 turnId: null 宿主合成报错条目，正确判 failed 且不续办
    const agentS4 = makeAgent({ id: "s4-agent-1", cwd: env.worktreeA, workspaceId: "wks-a" });
    await harness.emit(
      "agent.turn.after",
      { agent: agentS4, turnId: "mock-turn-6", outcome: { kind: "failed", error: { message: "MOCK_FAIL" } } },
      fakePaseo,
    );
    const s4State = env.readState().sessions["s4-agent-1"];
    assert.equal(s4State.stage, "failed");
    assert.equal(s4State.tests, "failed");
    assert.equal(sendCalls, 0);

    // 4) 发送前重读 pause/off：在 refresh 期间配置被切为 resume=false（pause）或 enabled=false（off），绝不发 send
    const agentPause = makeAgent({ id: "pause-agent-1", cwd: env.worktreeB, workspaceId: "wks-b" });
    const pausePaseo = {
      agents: {
        ref(agentId: string) {
          return {
            timeline: {
              async refetch() {
                return {
                  entries: [
                    makeUserEntry("t-pause", "【余光续办一次】\n请只读检查本地项目清单和单测结果"),
                    makeAssistantEntry("t-pause", "尚余 1 项待核对。"),
                  ],
                  agent: {
                    id: agentId,
                    workspaceId: "wks-b",
                    cwd: env.worktreeB,
                    status: "idle",
                    activeTurn: null,
                    pendingPermissions: [],
                  },
                };
              },
            },
            async refresh() {
              // 模拟用户在发送前瞬间把开关改为 observe（暂停自动续办）
              env.writeConfig({ version: 1, enabled: true, resume: false });
              return {
                agent: {
                  id: agentId,
                  workspaceId: "wks-b",
                  cwd: env.worktreeB,
                  status: "idle",
                  activeTurn: null,
                  pendingPermissions: [],
                },
              };
            },
            async send() {
              sendCalls += 1;
            },
          };
        },
      },
    };
    await harness.emit(
      "agent.turn.after",
      { agent: agentPause, turnId: "t-pause", outcome: { kind: "completed" } },
      pausePaseo,
    );
    assert.equal(sendCalls, 0, "发送前切为 pause/observe 必须阻断发送");
    assert.equal(env.readState().sessions["pause-agent-1"].resumeStatus, "skipped_disabled");
  } finally {
    await dispose();
    env.cleanup();
  }
});

test("同工作树并行同文件冲突建议：保留先结束一方、确认前不协调、且顺序改动或不同文件不误报", async () => {
  const env = makeTempEnv();
  env.writeConfig({ version: 1, enabled: true, resume: true });
  const harness = createSingleSlotServerHarness();

  let fakeNow = 1000;
  const sent: unknown[] = [];
  const sharedFile = path.join(env.worktreeA, "shared.ts");
  const otherFile = path.join(env.worktreeA, "other.ts");

  const agentA = makeAgent({ id: "sessA-1111", cwd: env.worktreeA, workspaceId: "wks-a" });
  const agentB = makeAgent({ id: "sessB-2222", cwd: env.worktreeA, workspaceId: "wks-a" });
  const agentC = makeAgent({ id: "sessC-3333", cwd: env.worktreeA, workspaceId: "wks-a" });

  const timelines = new Map<string, unknown[]>([
    ["sessA-1111", [makeUserEntry("tA1", "修改共享文件"), makeEditEntry("tA1", sharedFile), makeAssistantEntry("tA1", "已完成修改。")]],
    ["sessB-2222", [makeUserEntry("tB1", "并行修改同一文件"), makeEditEntry("tB1", sharedFile), makeAssistantEntry("tB1", "已完成修改。")]],
    ["sessC-3333", [makeUserEntry("tC1", "并行但只改另一个文件"), makeEditEntry("tC1", otherFile), makeAssistantEntry("tC1", "已完成修改。")]],
  ]);

  const fakePaseo = {
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async refetch() {
              return {
                entries: timelines.get(agentId) ?? [],
                agent: {
                  id: agentId,
                  workspaceId: "wks-a",
                  cwd: env.worktreeA,
                  status: "idle",
                  activeTurn: null,
                  pendingPermissions: [],
                },
              };
            },
          },
          async send(text: string) {
            sent.push({ agentId, text });
          },
        };
      },
    },
  };

  const dispose = harness.start({
    dailyDir: env.dailyDir,
    settleDelaysMs: [10],
    now: () => fakeNow,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    fakeNow = 1000;
    await harness.emit("agent.turn.before", { agent: agentA, turnId: "tA1" }, fakePaseo);
    fakeNow = 1500;
    await harness.emit("agent.turn.before", { agent: agentB, turnId: "tB1" }, fakePaseo);
    await harness.emit("agent.turn.before", { agent: agentC, turnId: "tC1" }, fakePaseo);

    fakeNow = 2000;
    await harness.emit("agent.turn.after", { agent: agentA, turnId: "tA1", outcome: { kind: "completed" } }, fakePaseo);
    fakeNow = 2500;
    await harness.emit("agent.turn.after", { agent: agentB, turnId: "tB1", outcome: { kind: "completed" } }, fakePaseo);
    fakeNow = 2600;
    await harness.emit("agent.turn.after", { agent: agentC, turnId: "tC1", outcome: { kind: "completed" } }, fakePaseo);

    const state = env.readState();
    assert.equal(state.sessions["sessA-1111"].conflicts.length, 1);
    assert.equal(state.sessions["sessB-2222"].conflicts.length, 1);
    assert.equal(state.sessions["sessA-1111"].conflicts[0].keepShortId, "sessA-11");
    assert.equal(state.sessions["sessB-2222"].conflicts[0].keepShortId, "sessA-11");
    assert.equal(state.sessions["sessC-3333"].conflicts.length, 0);
    assert.equal(sent.length, 0);

    const md = fs.readFileSync(path.join(env.dailyDir, DAILY_REPORT_FILENAME), "utf8");
    assert.match(md, /本会话先结束，建议保留本会话改动/);
    assert.match(md, /确认前不自动协调/);
    assert.equal(md.includes(sharedFile), false);

    // 顺序非重叠区间 [3000, 3500] 改同一文件不得误报并行冲突
    const agentD = makeAgent({ id: "sessD-4444", cwd: env.worktreeA, workspaceId: "wks-a" });
    timelines.set("sessD-4444", [makeUserEntry("tD1", "顺序修改共享文件"), makeEditEntry("tD1", sharedFile), makeAssistantEntry("tD1", "已完成修改。")]);
    fakeNow = 3000;
    await harness.emit("agent.turn.before", { agent: agentD, turnId: "tD1" }, fakePaseo);
    fakeNow = 3500;
    await harness.emit("agent.turn.after", { agent: agentD, turnId: "tD1", outcome: { kind: "completed" } }, fakePaseo);
    assert.equal(env.readState().sessions["sessD-4444"].conflicts.length, 0);
  } finally {
    await dispose();
    env.cleanup();
  }
});

test("写前持久预占、跨重载不重放、未知回执绝不补发与并发未决会话阻断", async () => {
  const env = makeTempEnv();
  env.writeConfig({ version: 1, enabled: true, resume: true });

  const agentA = makeAgent({ id: "reload-agent-1", cwd: env.worktreeA, workspaceId: "wks-a" });
  const entries = [
    makeUserEntry("turn-once", "【余光续办一次】\n请只读检查本地项目清单和单测结果"),
    makeAssistantEntry("turn-once", "尚余 1 项待核对。"),
  ];

  let sendCount = 0;
  const makePaseo = () => ({
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async refetch() {
              return {
                entries,
                agent: { id: agentId, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [] },
              };
            },
          },
          async refresh() {
            return {
              agent: { id: agentId, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [] },
            };
          },
          async send() {
            sendCount += 1;
          },
        };
      },
    },
  });

  const h1 = createSingleSlotServerHarness();
  const d1 = h1.start({ dailyDir: env.dailyDir, settleDelaysMs: [5], logger: { info() {}, warn() {}, error() {} } });
  await h1.emit("agent.turn.after", { agent: agentA, turnId: "turn-once", outcome: { kind: "completed" } }, makePaseo());
  assert.equal(sendCount, 1);
  await d1();

  // 重载后重放同一 turnId 绝不重发，也不覆盖已有 resumed 状态
  const h2 = createSingleSlotServerHarness();
  const d2 = h2.start({ dailyDir: env.dailyDir, settleDelaysMs: [5], logger: { info() {}, warn() {}, error() {} } });
  await h2.emit("agent.turn.after", { agent: agentA, turnId: "turn-once", outcome: { kind: "completed" } }, makePaseo());
  assert.equal(sendCount, 1);
  assert.equal(env.readState().sessions["reload-agent-1"].stage, "resumed");
  await d2();

  // 未知回执：调用 send 前已落盘 reserved，超时转 unknown，重载后绝不补发
  const agentU = makeAgent({ id: "unknown-agent-2", cwd: env.worktreeB, workspaceId: "wks-b" });
  let uSendCalls = 0;
  let sawReserved = false;
  const uPaseo = {
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async refetch() {
              return {
                entries: [
                  makeUserEntry("turn-u1", "【余光续办一次】\n请只读检查本地项目清单和单测结果"),
                  makeAssistantEntry("turn-u1", "尚余 1 项待核对。"),
                ],
                agent: { id: agentId, workspaceId: "wks-b", cwd: env.worktreeB, status: "idle", activeTurn: null, pendingPermissions: [] },
              };
            },
          },
          async refresh() {
            return {
              agent: { id: agentId, workspaceId: "wks-b", cwd: env.worktreeB, status: "idle", activeTurn: null, pendingPermissions: [] },
            };
          },
          async send() {
            uSendCalls += 1;
            sawReserved = env.readState().resumes["unknown-agent-2::turn-u1"]?.status === "reserved";
            await new Promise((r) => setTimeout(r, 90));
          },
        };
      },
    },
  };

  const h3 = createSingleSlotServerHarness();
  const d3 = h3.start({ dailyDir: env.dailyDir, settleDelaysMs: [5], sendTimeoutMs: 25, logger: { info() {}, warn() {}, error() {} } });
  await h3.emit("agent.turn.after", { agent: agentU, turnId: "turn-u1", outcome: { kind: "completed" } }, uPaseo);
  assert.equal(sawReserved, true);
  assert.equal(env.readState().resumes["unknown-agent-2::turn-u1"].status, "unknown");
  await d3();

  const h4 = createSingleSlotServerHarness();
  const d4 = h4.start({ dailyDir: env.dailyDir, settleDelaysMs: [5], logger: { info() {}, warn() {}, error() {} } });
  await h4.emit("agent.turn.after", { agent: agentU, turnId: "turn-u1", outcome: { kind: "completed" } }, uPaseo);
  assert.equal(uSendCalls, 1, "未知回执在重载后绝不补发");

  // 同工作树存在并发运行中会话 -> 阻断续办
  const agentIso = makeAgent({ id: "iso-agent-3", cwd: env.worktreeA, workspaceId: "wks-a" });
  let isoSends = 0;
  const peerRunningPaseo = {
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async refetch() {
              return {
                entries: [
                  makeUserEntry("turn-iso", "【余光续办一次】\n请只读检查本地项目清单和单测结果"),
                  makeAssistantEntry("turn-iso", "尚余 1 项待核对。"),
                ],
                agent: { id: agentId, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [] },
              };
            },
          },
          async refresh() {
            return {
              agent: { id: agentId, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [] },
            };
          },
          async send() {
            isoSends += 1;
          },
        };
      },
      async list() {
        return {
          entries: [
            {
              agent: {
                id: "peer-still-running",
                workspaceId: "wks-a",
                cwd: env.worktreeA,
                status: "running",
                activeTurn: { turnId: "t-peer", startedAt: new Date().toISOString() },
                pendingPermissions: [],
              },
            },
          ],
        };
      },
    },
  };
  await h4.emit("agent.turn.after", { agent: agentIso, turnId: "turn-iso", outcome: { kind: "completed" } }, peerRunningPaseo);
  assert.equal(env.readState().sessions["iso-agent-3"].resumeStatus, "skipped_concurrent_unsettled");
  assert.equal(isoSends, 0);

  await d4();
  env.cleanup();
});

test("核心独立运行 + 排队输入/signal 中止/符号链接/损坏状态安全降级", async () => {
  const env = makeTempEnv();
  env.writeConfig({ version: 1, enabled: true, resume: false });

  const harness = createSingleSlotServerHarness();
  const agent = makeAgent({ id: "server-hook-agent", cwd: env.worktreeA, workspaceId: "wks-a" });
  let sendCalls = 0;

  const fakePaseo = {
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async refetch() {
              return {
                entries: [
                  makeUserEntry("t-obs", "【余光续办一次】\n请只读检查本地项目清单和单测结果"),
                  makeAssistantEntry("t-obs", "尚余 1 项待核对。"),
                ],
                agent: { id: agentId, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [] },
              };
            },
          },
          async send() {
            sendCalls += 1;
          },
        };
      },
    },
  };

  const dispose = harness.start({
    dailyDir: env.dailyDir,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    await harness.emit("agent.turn.before", { agent, turnId: "t-obs" }, fakePaseo);
    await harness.emit("agent.turn.after", { agent, turnId: "t-obs", outcome: { kind: "completed" } }, fakePaseo);
    const md = fs.readFileSync(path.join(env.dailyDir, DAILY_REPORT_FILENAME), "utf8");
    assert.match(md, /会话 server-h/);
    assert.match(md, /自动续办未开启/);
    assert.equal(sendCalls, 0);

    await harness.emit("agent.archive.after", { agent, archivedAt: new Date().toISOString() }, fakePaseo);
    assert.match(fs.readFileSync(path.join(env.dailyDir, DAILY_REPORT_FILENAME), "utf8"), /阶段：已归档/);
  } finally {
    await dispose();
  }

  // 延迟等待期间 signal 中止或 dispose -> 立即停止且不再发二次 refetch
  const abortEnv = makeTempEnv();
  abortEnv.writeConfig({ version: 1, enabled: true, resume: true });
  const hAbort = createSingleSlotServerHarness();
  let abortRefetches = 0;
  const abortCtrl = new AbortController();
  const slowPaseo = {
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async refetch() {
              abortRefetches += 1;
              setTimeout(() => abortCtrl.abort(), 15);
              return {
                entries: [makeUserEntry("t-ab", "【余光续办一次】\n请只读检查本地项目清单")],
                agent: { id: agentId, workspaceId: "wks-a", cwd: abortEnv.worktreeA, status: "running", activeTurn: { turnId: "t-ab", startedAt: new Date().toISOString() }, pendingPermissions: [] },
              };
            },
          },
          async send() {
            sendCalls += 1;
          },
        };
      },
    },
  };
  const dAbort = hAbort.start({
    dailyDir: abortEnv.dailyDir,
    settleDelaysMs: [150, 150],
    logger: { info() {}, warn() {}, error() {} },
  });
  await hAbort.emit(
    "agent.turn.after",
    { agent: makeAgent({ id: "abort-agent", cwd: abortEnv.worktreeA }), turnId: "t-ab", outcome: { kind: "completed" } },
    slowPaseo,
    abortCtrl,
  );
  await dAbort();
  assert.equal(abortRefetches, 1, "signal 中止后必须立即取消延迟二次读取");
  assert.equal(sendCalls, 0);
  abortEnv.cleanup();

  // 符号链接配置 + 损坏 state.json 均 fail-closed
  const badEnv = makeTempEnv();
  try {
    fs.mkdirSync(badEnv.dailyDir, { recursive: true, mode: 0o700 });
    const realCfg = path.join(badEnv.root, "real-enabled.json");
    fs.writeFileSync(realCfg, JSON.stringify({ version: 1, enabled: true, resume: true }), "utf8");
    fs.symlinkSync(realCfg, path.join(badEnv.dailyDir, DAILY_CONFIG_FILENAME));
    assert.match(readDailySummary({ dailyDir: badEnv.dailyDir }), /配置无效|归属异常/);

    fs.unlinkSync(path.join(badEnv.dailyDir, DAILY_CONFIG_FILENAME));
    badEnv.writeConfig({ version: 1, enabled: true, resume: true });
    const corruptPath = path.join(badEnv.dailyDir, DAILY_STATE_FILENAME);
    fs.writeFileSync(corruptPath, "{broken", { encoding: "utf8", mode: 0o600 });
    const hBad = createSingleSlotServerHarness();
    const dBad = hBad.start({ dailyDir: badEnv.dailyDir, settleDelaysMs: [5], logger: { info() {}, warn() {}, error() {} } });
    await hBad.emit(
      "agent.turn.after",
      { agent: makeAgent({ id: "corrupt-agent", cwd: badEnv.worktreeA }), turnId: "t-obs", outcome: { kind: "completed" } },
      fakePaseo,
    );
    await dBad();
    assert.equal(fs.readFileSync(corruptPath, "utf8"), "{broken", "损坏 state.json 不得被覆盖");
    assert.equal(sendCalls, 0);
  } finally {
    badEnv.cleanup();
    env.cleanup();
  }
});

test("修正(1): 开轮序号防旧 after/异步回执串轮、archive 后 close 保持 archived、跳过持久防重与队列/gap/拒权保守拒续办", async () => {
  const env = makeTempEnv();
  env.writeConfig({ version: 1, enabled: true, resume: true });
  let fakeNow = 10_000;

  const makeReadonlyEntries = (turnId: string) => [
    makeUserEntry(turnId, "【余光续办一次】\n只读核对本地项目测试结果，列出未完成的检查项。"),
    makeAssistantEntry(turnId, "尚余 1 项待核对。"),
  ];
  const idleSnap = (id: string, cwd: string, extra: Record<string, unknown> = {}) => ({
    id,
    workspaceId: "wks-a",
    cwd,
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
    ...extra,
  });

  try {
    // (a) before(1) -> before(2) -> after(2) 在读尾页期间 after(1) 到达，不能中止/覆盖 2
    const h1 = createSingleSlotServerHarness();
    const d1 = h1.start({
      dailyDir: env.dailyDir,
      settleDelaysMs: [5],
      now: () => fakeNow,
      logger: { info() {}, warn() {}, error() {} },
    });
    const agOrder = makeAgent({ id: "order-agent-1", cwd: env.worktreeA });
    let releaseT2!: () => void;
    const t2Gate = new Promise<void>((r) => {
      releaseT2 = r;
    });
    let t2RefetchStarted!: () => void;
    const t2Started = new Promise<void>((r) => {
      t2RefetchStarted = r;
    });
    let refetchCalls = 0;
    const orderPaseo = {
      agents: {
        ref(agentId: string) {
          return {
            timeline: {
              async refetch() {
                refetchCalls += 1;
                if (refetchCalls === 1) {
                  t2RefetchStarted();
                  await t2Gate;
                }
                return {
                  entries: [makeUserEntry("t2", "只读检查"), makeAssistantEntry("t2", "全部核对完成。")],
                  agent: idleSnap(agentId, env.worktreeA),
                };
              },
            },
          };
        },
      },
    };
    await h1.emit("agent.turn.before", { agent: agOrder, turnId: "t1" }, orderPaseo);
    fakeNow += 100;
    await h1.emit("agent.turn.before", { agent: agOrder, turnId: "t2" }, orderPaseo);
    fakeNow += 100;
    const t2Promise = h1.emit("agent.turn.after", { agent: agOrder, turnId: "t2", outcome: { kind: "completed" } }, orderPaseo);
    await t2Started;
    await h1.emit("agent.turn.after", { agent: agOrder, turnId: "t1", outcome: { kind: "canceled", reason: "old" } }, orderPaseo);
    releaseT2();
    await t2Promise;
    // 2 已结束后再次迟到同旧轮或更早轮也不能覆盖
    await h1.emit("agent.turn.after", { agent: agOrder, turnId: "t1", outcome: { kind: "canceled", reason: "late" } }, orderPaseo);
    assert.equal(env.readState().sessions[agOrder.id].lastTurnId, "t2");
    assert.equal(env.readState().sessions[agOrder.id].stage, "completed");

    // (b) 挂起 1 的 send，2 开始并取消后再返回 1 成功：只更新 1 的台账，2 保持 canceled
    const agSend = makeAgent({ id: "send-race-1", cwd: env.worktreeA });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((r) => {
      releaseSend = r;
    });
    let sendStarted!: () => void;
    const waitSendStarted = new Promise<void>((r) => {
      sendStarted = r;
    });
    let curTurn = "s1";
    const sendRacePaseo = {
      agents: {
        ref(agentId: string) {
          return {
            timeline: {
              async refetch() {
                return { entries: makeReadonlyEntries(curTurn), agent: idleSnap(agentId, env.worktreeA) };
              },
            },
            async refresh() {
              return { agent: idleSnap(agentId, env.worktreeA) };
            },
            async send() {
              sendStarted();
              await sendGate;
            },
          };
        },
      },
    };
    await h1.emit("agent.turn.before", { agent: agSend, turnId: "s1" }, sendRacePaseo);
    const s1After = h1.emit("agent.turn.after", { agent: agSend, turnId: "s1", outcome: { kind: "completed" } }, sendRacePaseo);
    await waitSendStarted;
    curTurn = "s2";
    await h1.emit("agent.turn.before", { agent: agSend, turnId: "s2" }, sendRacePaseo);
    await h1.emit("agent.turn.after", { agent: agSend, turnId: "s2", outcome: { kind: "canceled", reason: "user" } }, sendRacePaseo);
    releaseSend();
    await s1After;
    const stSend = env.readState();
    assert.equal(stSend.resumes[`${agSend.id}::s1`].status, "sent");
    assert.equal(stSend.sessions[agSend.id].lastTurnId, "s2");
    assert.equal(stSend.sessions[agSend.id].stage, "canceled");

    // (c) archive 后 close 保持 archived，且迟到 after 不能覆盖 archived
    await h1.emit("agent.archive.after", { agent: agOrder, archivedAt: new Date(fakeNow).toISOString() }, orderPaseo);
    await h1.emit("agent.close.after", { agent: agOrder }, orderPaseo);
    await h1.emit("agent.turn.after", { agent: agOrder, turnId: "t-after-archive", outcome: { kind: "completed" } }, orderPaseo);
    assert.equal(env.readState().sessions[agOrder.id].stage, "archived");
    assert.equal(env.readState().sessions[agOrder.id].archived, true);
    assert.equal(env.readState().sessions[agOrder.id].closed, true);

    // (d) 队列首读有排队后清空 / gap=true / 拒权后仍 completed 均保守拒绝续办
    let guardSends = 0;
    const makeGuardPaseo = (mode: "queued" | "gap" | "clean") => {
      let reads = 0;
      return {
        agents: {
          ref(agentId: string) {
            return {
              timeline: {
                async refetch() {
                  reads += 1;
                  return {
                    entries: makeReadonlyEntries(`tg-${mode}`),
                    gap: mode === "gap",
                    agent: idleSnap(
                      agentId,
                      env.worktreeA,
                      mode === "queued" && reads === 1 ? { queuedMessages: [{ id: "q1" }] } : {},
                    ),
                  };
                },
              },
              async refresh() {
                return { agent: idleSnap(agentId, env.worktreeA) };
              },
              async send() {
                guardSends += 1;
              },
            };
          },
        },
      };
    };
    const agQ = makeAgent({ id: "guard-queue-1", cwd: env.worktreeA });
    await h1.emit("agent.turn.after", { agent: agQ, turnId: "tg-queued", outcome: { kind: "completed" } }, makeGuardPaseo("queued"));
    assert.equal(env.readState().sessions[agQ.id].resumeStatus, "skipped_state_changed");

    const agGap = makeAgent({ id: "guard-gap-1", cwd: env.worktreeA });
    await h1.emit("agent.turn.after", { agent: agGap, turnId: "tg-gap", outcome: { kind: "completed" } }, makeGuardPaseo("gap"));
    assert.equal(env.readState().sessions[agGap.id].resumeStatus, "skipped_blocked");

    const agDeny = makeAgent({ id: "guard-deny-1", cwd: env.worktreeA });
    const cleanP = makeGuardPaseo("clean");
    await h1.emit("agent.turn.before", { agent: agDeny, turnId: "tg-clean" }, cleanP);
    await h1.emit("agent.permission.before", { agent: agDeny, request: { id: "p-deny" } }, cleanP);
    await h1.emit("agent.permission.after", { agent: agDeny, requestId: "p-deny", resolution: { behavior: "deny" } }, cleanP);
    await h1.emit("agent.turn.after", { agent: agDeny, turnId: "tg-clean", outcome: { kind: "completed" } }, cleanP);
    assert.equal(env.readState().sessions[agDeny.id].resumeStatus, "skipped_blocked");
    assert.equal(guardSends, 0);

    // (e) observe -> 重载切 on 重放同 after 不补发；lastUserMessageAt 变新 -> 重载重放同 after 不补发
    let replaySends = 0;
    const agObs = makeAgent({ id: "obs-replay-1", cwd: env.worktreeB, workspaceId: "wks-b" });
    const agNewIn = makeAgent({ id: "newin-replay-1", cwd: env.worktreeB, workspaceId: "wks-b" });
    let lastMsgTime = "2026-12-26T08:00:00.000Z";
    const replayPaseo = (turnId: string, bumpOnRefresh: boolean) => ({
      agents: {
        ref(agentId: string) {
          return {
            timeline: {
              async refetch() {
                return {
                  entries: makeReadonlyEntries(turnId),
                  agent: { ...idleSnap(agentId, env.worktreeB), workspaceId: "wks-b", lastUserMessageAt: lastMsgTime },
                };
              },
            },
            async refresh() {
              if (bumpOnRefresh) lastMsgTime = "2026-12-26T08:05:00.000Z";
              return {
                agent: { ...idleSnap(agentId, env.worktreeB), workspaceId: "wks-b", lastUserMessageAt: lastMsgTime },
              };
            },
            async send() {
              replaySends += 1;
            },
          };
        },
      },
    });
    env.writeConfig({ version: 1, enabled: true, resume: false });
    await h1.emit("agent.turn.after", { agent: agObs, turnId: "t-obs-1", outcome: { kind: "completed" } }, replayPaseo("t-obs-1", false));
    env.writeConfig({ version: 1, enabled: true, resume: true });
    await h1.emit("agent.turn.after", { agent: agNewIn, turnId: "t-newin-1", outcome: { kind: "completed" } }, replayPaseo("t-newin-1", true));
    assert.equal(replaySends, 0);
    await d1();

    // 模拟插件重载后重放同一 after
    const h2 = createSingleSlotServerHarness();
    const d2 = h2.start({ dailyDir: env.dailyDir, settleDelaysMs: [5], logger: { info() {}, warn() {}, error() {} } });
    await h2.emit("agent.turn.after", { agent: agObs, turnId: "t-obs-1", outcome: { kind: "completed" } }, replayPaseo("t-obs-1", false));
    await h2.emit("agent.turn.after", { agent: agNewIn, turnId: "t-newin-1", outcome: { kind: "completed" } }, replayPaseo("t-newin-1", false));
    assert.equal(replaySends, 0, "跨重载重放 observe/新输入已跳过回合绝不能补发");
    await d2();
  } finally {
    env.cleanup();
  }
});

test("修正(2): 新轮与异常清空旧验收/续办字段、运行时日志仅记错误类别、报告顶部标明记录时状态", async () => {
  const env = makeTempEnv();
  env.writeConfig({ version: 1, enabled: true, resume: true });
  const harness = createSingleSlotServerHarness();
  const warnLogs: string[] = [];
  const dispose = harness.start({
    dailyDir: env.dailyDir,
    settleDelaysMs: [5],
    logger: {
      info() {},
      warn(...args: unknown[]) {
        warnLogs.push(args.map((a) => String(a)).join(" "));
      },
      error() {},
    },
  });

  try {
    const agent = makeAgent({ id: "bleed-agent-1", cwd: env.worktreeA });
    const sharedFile = path.join(env.worktreeA, "shared.ts");
    let turn = 1;
    const fakePaseo = {
      agents: {
        ref(agentId: string) {
          return {
            timeline: {
              async refetch() {
                if (turn === 1) {
                  return {
                    entries: [
                      makeUserEntry("b1", "修改并测试"),
                      makeEditEntry("b1", sharedFile),
                      {
                        provider: "codex",
                        turnId: "b1",
                        timestamp: new Date().toISOString(),
                        item: {
                          type: "tool_call",
                          name: "shell",
                          status: "completed",
                          error: null,
                          detail: { type: "shell", command: "npm test", exitCode: 0, output: "ℹ pass 2\nℹ fail 0\n" },
                        },
                      },
                      makeAssistantEntry("b1", "全部核对完成。"),
                    ],
                    agent: { id: agentId, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [] },
                  };
                }
                const err = new Error("SECRET_CHAT_BODY /Users/fixture-user/private/secret.txt");
                err.name = "CUSTOM_MOCK_SECRET_ERROR";
                throw err;
              },
            },
          };
        },
      },
    };

    await harness.emit("agent.turn.before", { agent, turnId: "b1" }, fakePaseo);
    await harness.emit("agent.turn.after", { agent, turnId: "b1", outcome: { kind: "completed" } }, fakePaseo);
    assert.equal(env.readState().sessions[agent.id].fileCount, 1);
    assert.equal(env.readState().sessions[agent.id].tests, "passed");

    turn = 2;
    await harness.emit("agent.turn.before", { agent, turnId: "b2" }, fakePaseo);
    const mid = env.readState().sessions[agent.id];
    assert.equal(mid.fileCount, 0, "新轮开始必须清空旧改动数");
    assert.equal(mid.tests, "unknown", "新轮开始必须清空旧测试通过状态");
    assert.equal(mid.resumeStatus, "none");

    await harness.emit("agent.turn.after", { agent, turnId: "b2", outcome: { kind: "completed" } }, fakePaseo);
    const afterErr = env.readState().sessions[agent.id];
    assert.equal(afterErr.fileCount, 0, "refetch 抛错必须清空旧改动数");
    assert.equal(afterErr.tests, "unknown", "refetch 抛错不得继承上轮测试通过");
    assert.equal(afterErr.work, false);
    assert.equal(afterErr.recentFileTurns.length, 1, "保留独立文件历史");

    const joinedLogs = warnLogs.join("\n");
    assert.ok(joinedLogs.length > 0);
    assert.equal(joinedLogs.includes("SECRET_CHAT_BODY"), false);
    assert.equal(joinedLogs.includes("/Users/fixture-user/private/secret.txt"), false);
    assert.equal(joinedLogs.includes("CUSTOM_MOCK_SECRET_ERROR"), false);

    const md = fs.readFileSync(path.join(env.dailyDir, DAILY_REPORT_FILENAME), "utf8");
    assert.match(md, /记录时状态：/);
    assert.equal(md.includes("- 运行状态："), false);
  } finally {
    await dispose();
    env.cleanup();
  }
});

test("修正(3): 续办轮有效回显保留 stage=completed 与 resumeStatus=sent 且不递归，blocked 优先于 not_unfinished", async () => {
  const env = makeTempEnv();
  env.writeConfig({ version: 1, enabled: true, resume: true });
  const harness = createSingleSlotServerHarness();
  const dispose = harness.start({
    dailyDir: env.dailyDir,
    settleDelaysMs: [5],
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    const agent = makeAgent({ id: "echo-agent-1", cwd: env.worktreeA });
    const sent: Array<{ text: string; messageId?: string }> = [];
    let currentEntries: unknown[] = [
      makeUserEntry("t-origin", "【余光续办一次】\n只读核对本地项目测试结果，列出未完成的检查项。"),
      makeAssistantEntry("t-origin", "尚未完成，剩余一项本地只读检查，下一步核对测试结果。"),
    ];
    const fakePaseo = {
      agents: {
        ref(agentId: string) {
          return {
            timeline: {
              async refetch() {
                return {
                  entries: currentEntries,
                  agent: { id: agentId, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [] },
                };
              },
            },
            async refresh() {
              return {
                agent: { id: agentId, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [] },
              };
            },
            async send(text: string, opts?: { messageId?: string }) {
              sent.push({ text, messageId: opts?.messageId });
            },
          };
        },
      },
    };

    await harness.emit("agent.turn.before", { agent, turnId: "t-origin" }, fakePaseo);
    await harness.emit("agent.turn.after", { agent, turnId: "t-origin", outcome: { kind: "completed" } }, fakePaseo);
    assert.equal(sent.length, 1);
    const msgId = sent[0]!.messageId!;
    assert.match(msgId, /^yuguang-daily-resume-/);

    // 真宿主排队执行 Turn 2 回显：clientMessageId 对应 ledger 且文本严格等于 FIXED_READONLY_RESUME_PROMPT
    currentEntries = [
      {
        provider: "codex",
        turnId: "t-resumed-2",
        timestamp: new Date().toISOString(),
        item: { type: "user_message", text: FIXED_READONLY_RESUME_PROMPT, clientMessageId: msgId },
      },
      makeAssistantEntry("t-resumed-2", "QA_MOCK_RESUMED:turn=2 已完成本地只读核查，尚余 1 项待核对。"),
    ];
    await harness.emit("agent.turn.before", { agent, turnId: "t-resumed-2" }, fakePaseo);
    await harness.emit("agent.turn.after", { agent, turnId: "t-resumed-2", outcome: { kind: "completed" } }, fakePaseo);

    assert.equal(sent.length, 1, "续办轮绝不能递归二次发送");
    const rec2 = env.readState().sessions[agent.id];
    assert.equal(rec2.stage, "completed");
    assert.equal(rec2.resumeStatus, "sent");
    assert.equal(rec2.blocked, false);
    assert.equal(rec2.review.some((r: string) => r.includes("非当前用户直接来源")), false);
    const md = fs.readFileSync(path.join(env.dailyDir, DAILY_REPORT_FILENAME), "utf8");
    assert.match(md, /已排队续办一次/);

    // 伪造/重复使用同 msgId 的 Turn 3 必须被拒认为外部来源
    currentEntries = [
      {
        provider: "codex",
        turnId: "t-forged-3",
        timestamp: new Date().toISOString(),
        item: { type: "user_message", text: FIXED_READONLY_RESUME_PROMPT, clientMessageId: msgId },
      },
      makeAssistantEntry("t-forged-3", "复核完成。"),
    ];
    await harness.emit("agent.turn.before", { agent, turnId: "t-forged-3" }, fakePaseo);
    await harness.emit("agent.turn.after", { agent, turnId: "t-forged-3", outcome: { kind: "completed" } }, fakePaseo);
    assert.equal(env.readState().sessions[agent.id].blocked, true);
    assert.equal(sent.length, 1);

    // 冲突待确认（unfinished=false, blocked=true）标记 skipped_blocked 优先于 skipped_not_unfinished
    const agConf = makeAgent({ id: "conflict-confirm-1", cwd: env.worktreeB, workspaceId: "wks-b" });
    currentEntries = [
      makeUserEntry("t-conf", "【余光续办一次】\n只读核对本地项目测试结果，列出未完成的检查项。"),
      makeAssistantEntry("t-conf", "发现两套冲突方案，等待用户确认。"),
    ];
    await harness.emit(
      "agent.turn.after",
      { agent: agConf, turnId: "t-conf", outcome: { kind: "completed" } },
      {
        agents: {
          ref(agentId: string) {
            return {
              timeline: {
                async refetch() {
                  return {
                    entries: currentEntries,
                    agent: { id: agentId, workspaceId: "wks-b", cwd: env.worktreeB, status: "idle", activeTurn: null, pendingPermissions: [] },
                  };
                },
              },
              async send() {
                sent.push({ text: "should-not-send" });
              },
            };
          },
        },
      },
    );
    assert.equal(env.readState().sessions[agConf.id].blocked, true);
    assert.equal(env.readState().sessions[agConf.id].resumeStatus, "skipped_blocked");
  } finally {
    await dispose();
    env.cleanup();
  }
});

test("修正(4): 归档历史冲突不阻断后续只读检查；off 漏收结束的 running 以权威实时状态为准且不放宽未知条件", async () => {
  const env = makeTempEnv();
  env.writeConfig({ version: 1, enabled: true, resume: true });
  const harness = createSingleSlotServerHarness();
  let fakeNow = 20_000;
  const dispose = harness.start({
    dailyDir: env.dailyDir,
    settleDelaysMs: [5],
    now: () => fakeNow,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    const sharedFile = path.join(env.worktreeA, "shared.ts");
    const agA = makeAgent({ id: "hist-a-1111", cwd: env.worktreeA, workspaceId: "wks-a" });
    const agB = makeAgent({ id: "hist-b-2222", cwd: env.worktreeA, workspaceId: "wks-a" });
    const timelines = new Map<string, unknown[]>([
      [agA.id, [makeUserEntry("ha1", "改文件"), makeEditEntry("ha1", sharedFile), makeAssistantEntry("ha1", "完成。")]],
      [agB.id, [makeUserEntry("hb1", "并改文件"), makeEditEntry("hb1", sharedFile), makeAssistantEntry("hb1", "完成。")]],
    ]);
    let sends = 0;
    const paseo1 = {
      agents: {
        ref(agentId: string) {
          return {
            timeline: {
              async refetch() {
                return {
                  entries: timelines.get(agentId) ?? [],
                  agent: { id: agentId, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [] },
                };
              },
            },
            async refresh() {
              return { agent: { id: agentId, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [] } };
            },
            async send() {
              sends += 1;
            },
          };
        },
        async list() {
          return {
            entries: [
              { agent: { id: agA.id, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [], archivedAt: new Date(fakeNow).toISOString() } },
              { agent: { id: agB.id, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [] } },
            ],
          };
        },
      },
    };

    await harness.emit("agent.turn.before", { agent: agA, turnId: "ha1" }, paseo1);
    fakeNow += 100;
    await harness.emit("agent.turn.before", { agent: agB, turnId: "hb1" }, paseo1);
    fakeNow += 100;
    await harness.emit("agent.turn.after", { agent: agA, turnId: "ha1", outcome: { kind: "completed" } }, paseo1);
    fakeNow += 100;
    await harness.emit("agent.turn.after", { agent: agB, turnId: "hb1", outcome: { kind: "completed" } }, paseo1);
    assert.equal(env.readState().sessions[agB.id].conflicts.length, 1);

    // 归档 A 后，B 发起无关只读续办轮不再被历史冲突阻断
    await harness.emit("agent.archive.after", { agent: agA, archivedAt: new Date(fakeNow).toISOString() }, paseo1);
    timelines.set(agB.id, [
      makeUserEntry("hb2", "【余光续办一次】\n只读核对本地项目测试结果，列出未完成的检查项。"),
      makeAssistantEntry("hb2", "尚余 1 项待核对。"),
    ]);
    await harness.emit("agent.turn.before", { agent: agB, turnId: "hb2" }, paseo1);
    await harness.emit("agent.turn.after", { agent: agB, turnId: "hb2", outcome: { kind: "completed" } }, paseo1);
    assert.equal(sends, 1, "归档一方后，历史冲突不得阻断另一方新的无关只读检查");

    // off 期间漏收 staleA 的结束：重新 on 后以权威 list() 空闲态为准放行，未知条件不放宽
    const staleA = makeAgent({ id: "stale-a-1", cwd: env.worktreeB, workspaceId: "wks-b" });
    const peerB = makeAgent({ id: "peer-b-1", cwd: env.worktreeB, workspaceId: "wks-b" });
    const peerC = makeAgent({ id: "peer-c-1", cwd: env.worktreeB, workspaceId: "wks-b" });
    await harness.emit("agent.turn.before", { agent: staleA, turnId: "sa1" }, paseo1);
    env.writeConfig({ version: 1, enabled: false, resume: false });
    await harness.emit("agent.turn.after", { agent: staleA, turnId: "sa1", outcome: { kind: "completed" } }, paseo1);
    env.writeConfig({ version: 1, enabled: true, resume: true });
    assert.equal(env.readState().sessions[staleA.id].stage, "running", "off 期间确实漏收了 staleA 结束");

    let liveSends = 0;
    const makePeerPaseo = (turnId: string, includeStaleIdle: boolean) => ({
      agents: {
        ref(agentId: string) {
          return {
            timeline: {
              async refetch() {
                return {
                  entries: [
                    makeUserEntry(turnId, "【余光续办一次】\n只读核对本地项目测试结果，列出未完成的检查项。"),
                    makeAssistantEntry(turnId, "尚余 1 项待核对。"),
                  ],
                  agent: { id: agentId, workspaceId: "wks-b", cwd: env.worktreeB, status: "idle", activeTurn: null, pendingPermissions: [] },
                };
              },
            },
            async refresh() {
              return {
                agent:
                  agentId === staleA.id && !includeStaleIdle
                    ? null
                    : { id: agentId, workspaceId: "wks-b", cwd: env.worktreeB, status: "idle", activeTurn: null, pendingPermissions: [] },
              };
            },
            async send() {
              liveSends += 1;
            },
          };
        },
        async list() {
          return {
            entries: includeStaleIdle
              ? [{ agent: { id: staleA.id, workspaceId: "wks-b", cwd: env.worktreeB, status: "idle", activeTurn: null, pendingPermissions: [] } }]
              : [],
          };
        },
      },
    });

    // 权威实时状态无法证实 staleA 已空闲（未知） -> 不放宽，仍阻断
    await harness.emit("agent.turn.after", { agent: peerC, turnId: "pc1", outcome: { kind: "completed" } }, makePeerPaseo("pc1", false));
    assert.equal(env.readState().sessions[peerC.id].resumeStatus, "skipped_concurrent_unsettled");
    assert.equal(liveSends, 0);

    // 权威实时状态证实 staleA 已空闲 -> 放行
    await harness.emit("agent.turn.after", { agent: peerB, turnId: "pb1", outcome: { kind: "completed" } }, makePeerPaseo("pb1", true));
    assert.equal(env.readState().sessions[peerB.id].resumeStatus, "sent");
    assert.equal(liveSends, 1);
  } finally {
    await dispose();
    env.cleanup();
  }
});

test("特批限修(1): A1/B1 并改 shared.ts、A2 开始后才收 A1 canceled/迟到：分页补查合并冲突、阻止 A2 误续办、不传旧测试且幂等重放", async () => {
  const env = makeTempEnv();
  env.writeConfig({ version: 1, enabled: true, resume: true });
  const harness = createSingleSlotServerHarness();
  let fakeNow = 30_000;
  const sharedFile = path.join(env.worktreeA, "shared.ts");

  const agA = makeAgent({ id: "r3-a-1111", cwd: env.worktreeA, workspaceId: "wks-a" });
  const agB = makeAgent({ id: "r3-b-2222", cwd: env.worktreeA, workspaceId: "wks-a" });

  const a1Entries = [
    makeUserEntry("A1", "【余光续办一次】\n修改共享文件并检查测试"),
    makeEditEntry("A1", sharedFile),
    {
      provider: "codex",
      turnId: "A1",
      timestamp: new Date(30_100).toISOString(),
      item: {
        type: "tool_call",
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "npm test", exitCode: 0, output: "ℹ pass 3\nℹ fail 0\n" },
      },
    },
    makeAssistantEntry("A1", "尚余 1 项待核对。"),
  ];
  const a2Entries = [
    makeUserEntry("A2", "【余光续办一次】\n只读核对本地项目测试结果，列出未完成的检查项。"),
    makeAssistantEntry("A2", "尚余 1 项待核对。"),
  ];
  const b1Entries = [
    makeUserEntry("B1", "并行修改共享文件"),
    makeEditEntry("B1", sharedFile),
    makeAssistantEntry("B1", "已完成修改。"),
  ];

  let sends = 0;
  let a2Running = false;
  const makePagedPaseo = () => ({
    agents: {
      ref(agentId: string) {
        return {
          timeline: {
            async refetch(opts?: { direction?: string; cursor?: { epoch: string; seq: number }; limit?: number; wholeTurns?: boolean }) {
              if (agentId === agB.id) {
                return {
                  entries: b1Entries,
                  agent: { id: agentId, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [] },
                };
              }
              const agentSnap = a2Running
                ? { id: agentId, workspaceId: "wks-a", cwd: env.worktreeA, status: "running", activeTurn: { turnId: "A2", startedAt: new Date(30_400).toISOString() }, pendingPermissions: [] }
                : { id: agentId, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [] };
              // 模拟真实 Paseo：tail(limit=1) 与 tail(limit=20) 先返回最新轮 A2 + startCursor/hasOlder，direction="before" 才返回旧轮 A1
              if (opts?.direction === "before" && opts?.cursor?.seq === 20) {
                return {
                  entries: a1Entries,
                  hasOlder: false,
                  startCursor: { epoch: "ep-1", seq: 1 },
                  agent: agentSnap,
                };
              }
              return {
                entries: a2Entries,
                hasOlder: true,
                startCursor: { epoch: "ep-1", seq: 20 },
                agent: agentSnap,
              };
            },
          },
          async refresh() {
            return {
              agent: a2Running
                ? { id: agentId, workspaceId: "wks-a", cwd: env.worktreeA, status: "running", activeTurn: { turnId: "A2", startedAt: new Date(30_400).toISOString() }, pendingPermissions: [] }
                : { id: agentId, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [] },
            };
          },
          async send() {
            sends += 1;
          },
        };
      },
      async list() {
        return {
          entries: [
            { agent: { id: agA.id, workspaceId: "wks-a", cwd: env.worktreeA, status: a2Running ? "running" : "idle", activeTurn: a2Running ? { turnId: "A2" } : null, pendingPermissions: [] } },
            { agent: { id: agB.id, workspaceId: "wks-a", cwd: env.worktreeA, status: "idle", activeTurn: null, pendingPermissions: [] } },
          ],
        };
      },
    },
  });

  const dispose = harness.start({
    dailyDir: env.dailyDir,
    settleDelaysMs: [5],
    now: () => fakeNow,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    const paseo = makePagedPaseo();
    fakeNow = 30_000;
    await harness.emit("agent.turn.before", { agent: agA, turnId: "A1" }, paseo);
    fakeNow = 30_100;
    await harness.emit("agent.turn.before", { agent: agB, turnId: "B1" }, paseo);
    fakeNow = 30_300;
    await harness.emit("agent.turn.after", { agent: agB, turnId: "B1", outcome: { kind: "completed" } }, paseo);

    fakeNow = 30_400;
    a2Running = true;
    await harness.emit("agent.turn.before", { agent: agA, turnId: "A2" }, paseo);

    fakeNow = 30_500;
    await harness.emit("agent.turn.after", { agent: agA, turnId: "A1", outcome: { kind: "canceled", reason: "preempted" } }, paseo);

    const mid = env.readState();
    assert.equal(mid.sessions[agA.id].stage, "running", "旧轮补查不得覆盖 A2 的 running 进度");
    assert.equal(mid.sessions[agA.id].activeTurnId, "A2", "旧轮补查不得清空 A2 activeTurnId");
    assert.equal(mid.sessions[agA.id].tests, "unknown", "旧轮补查不得把 A1 的 passed 误传到 A2");
    assert.equal(mid.sessions[agA.id].fileCount, 0, "旧轮补查不得把 A1 的 fileCount 误传到 A2");
    assert.equal(mid.sessions[agA.id].conflicts.length, 1, "A 应立即记录与 B 的并发同文件冲突");
    assert.equal(mid.sessions[agB.id].conflicts.length, 1, "B 应同步记录与 A 的并发同文件冲突");
    assert.equal(mid.sessions[agA.id].conflicts[0].keepShortId, "r3-b-222");
    assert.equal(sends, 0, "旧轮 A1 绝不能触发续办");

    fakeNow = 30_600;
    a2Running = false;
    await harness.emit("agent.turn.after", { agent: agA, turnId: "A2", outcome: { kind: "completed" } }, paseo);

    const done = env.readState();
    assert.equal(sends, 0, "存在旧轮并发同文件冲突时，A2 绝不能误续办");
    assert.equal(done.sessions[agA.id].stage, "completed");
    assert.equal(done.sessions[agA.id].lastTurnId, "A2");
    assert.equal(done.sessions[agA.id].fileCount, 0, "A2 未改文件，fileCount 保持 0");
    assert.equal(done.sessions[agA.id].tests, "unknown", "A2 未运行测试，绝不误传 A1 的 passed");
    assert.equal(done.sessions[agA.id].resumeStatus, "skipped_conflict");
    assert.equal(done.sessions[agA.id].conflicts.length, 1);
    assert.equal(done.sessions[agB.id].conflicts.length, 1);

    // 同进程与跨重载重放 A1/A2 均幂等、不重复写入、不补发
    await harness.emit("agent.turn.after", { agent: agA, turnId: "A1", outcome: { kind: "canceled", reason: "replay" } }, paseo);
    await harness.emit("agent.turn.after", { agent: agA, turnId: "A2", outcome: { kind: "completed" } }, paseo);
    await dispose();

    const h2 = createSingleSlotServerHarness();
    const d2 = h2.start({
      dailyDir: env.dailyDir,
      settleDelaysMs: [5],
      now: () => fakeNow,
      logger: { info() {}, warn() {}, error() {} },
    });
    try {
      await h2.emit("agent.turn.after", { agent: agA, turnId: "A1", outcome: { kind: "canceled", reason: "reload-replay" } }, paseo);
      await h2.emit("agent.turn.after", { agent: agA, turnId: "A2", outcome: { kind: "completed" } }, paseo);
      const afterReplay = env.readState();
      assert.equal(sends, 0);
      assert.equal(afterReplay.sessions[agA.id].conflicts.length, 1);
      assert.equal(afterReplay.sessions[agA.id].recentFileTurns.length, 1);
      assert.equal(afterReplay.sessions[agA.id].stage, "completed");
      assert.equal(afterReplay.sessions[agA.id].lastTurnId, "A2");
    } finally {
      await d2();
    }
  } finally {
    await dispose();
    env.cleanup();
  }
});

test("特批限修(2): 跨先后顺序（A2 先结束、A1 补查中并发、跨重载迟到 A1、B1 晚于 A1）均保守暂停或合并冲突且不覆盖新进度", async () => {
  const env = makeTempEnv();
  env.writeConfig({ version: 1, enabled: true, resume: true });
  let fakeNow = 40_000;
  const sharedFile = path.join(env.worktreeA, "shared.ts");
  const idle = (id: string, cwd: string, wks: string) => ({
    id,
    workspaceId: wks,
    cwd,
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
  });

  try {
    // (a) A2 先结束时 A1 仍在途未到 after -> A2 保守暂停并提示；随后 A1 迟到 -> 合并双方冲突且不覆盖 A2 验收
    const h1 = createSingleSlotServerHarness();
    const d1 = h1.start({
      dailyDir: env.dailyDir,
      settleDelaysMs: [5],
      now: () => fakeNow,
      logger: { info() {}, warn() {}, error() {} },
    });
    const agA = makeAgent({ id: "ord-a-1111", cwd: env.worktreeA, workspaceId: "wks-a" });
    const agB = makeAgent({ id: "ord-b-2222", cwd: env.worktreeA, workspaceId: "wks-a" });
    let a1Visible = false;
    let sends1 = 0;
    const paseo1 = {
      agents: {
        ref(agentId: string) {
          return {
            timeline: {
              async refetch() {
                if (agentId === agB.id) {
                  return {
                    entries: [makeUserEntry("B1", "修改"), makeEditEntry("B1", sharedFile), makeAssistantEntry("B1", "完成。")],
                    agent: idle(agentId, env.worktreeA, "wks-a"),
                  };
                }
                const a2 = [
                  makeUserEntry("A2", "【余光续办一次】\n只读核对本地项目测试结果，列出未完成的检查项。"),
                  makeAssistantEntry("A2", "尚余 1 项待核对。"),
                ];
                const a1 = [
                  makeUserEntry("A1", "修改并跑测试"),
                  makeEditEntry("A1", sharedFile),
                  {
                    provider: "codex",
                    turnId: "A1",
                    timestamp: new Date(40_050).toISOString(),
                    item: { type: "tool_call", name: "shell", status: "completed", error: null, detail: { type: "shell", command: "npm test", exitCode: 0, output: "ℹ pass 2\nℹ fail 0\n" } },
                  },
                ];
                return {
                  entries: a1Visible ? [...a1, ...a2] : a2,
                  agent: idle(agentId, env.worktreeA, "wks-a"),
                };
              },
            },
            async refresh() {
              return { agent: idle(agentId, env.worktreeA, "wks-a") };
            },
            async send() {
              sends1 += 1;
            },
          };
        },
        async list() {
          return { entries: [{ agent: idle(agA.id, env.worktreeA, "wks-a") }, { agent: idle(agB.id, env.worktreeA, "wks-a") }] };
        },
      },
    };

    fakeNow = 40_000;
    await h1.emit("agent.turn.before", { agent: agA, turnId: "A1" }, paseo1);
    fakeNow = 40_100;
    await h1.emit("agent.turn.before", { agent: agB, turnId: "B1" }, paseo1);
    fakeNow = 40_200;
    await h1.emit("agent.turn.after", { agent: agB, turnId: "B1", outcome: { kind: "completed" } }, paseo1);
    fakeNow = 40_300;
    await h1.emit("agent.turn.before", { agent: agA, turnId: "A2" }, paseo1);
    fakeNow = 40_400;
    await h1.emit("agent.turn.after", { agent: agA, turnId: "A2", outcome: { kind: "completed" } }, paseo1);

    const mid1 = env.readState().sessions[agA.id];
    assert.equal(sends1, 0, "旧轮 A1 仍在途时，A2 必须保守暂停不续办");
    assert.equal(mid1.stage, "completed");
    assert.equal(mid1.lastTurnId, "A2");
    assert.equal(mid1.resumeStatus, "skipped_blocked");
    assert.ok(mid1.missingEvidence.some((m: string) => m.includes("旧回合")), "A2 缺证提示应说明旧回合在途或未完成补查");

    a1Visible = true;
    fakeNow = 40_500;
    await h1.emit("agent.turn.after", { agent: agA, turnId: "A1", outcome: { kind: "canceled", reason: "late" } }, paseo1);
    const fin1 = env.readState();
    assert.equal(sends1, 0);
    assert.equal(fin1.sessions[agA.id].conflicts.length, 1);
    assert.equal(fin1.sessions[agB.id].conflicts.length, 1);
    assert.equal(fin1.sessions[agA.id].stage, "completed");
    assert.equal(fin1.sessions[agA.id].lastTurnId, "A2");
    assert.equal(fin1.sessions[agA.id].fileCount, 0);
    assert.equal(fin1.sessions[agA.id].tests, "unknown");

    // (b) A1 补查中（挂起 refetch），A2 并发运行并结束 -> A2 不死锁、保守暂停；释放 A1 后合并双方冲突
    const sharedB = path.join(env.worktreeB, "b.ts");
    const agC = makeAgent({ id: "inf-a-1111", cwd: env.worktreeB, workspaceId: "wks-b" });
    const agD = makeAgent({ id: "inf-b-2222", cwd: env.worktreeB, workspaceId: "wks-b" });
    let releaseBackfill!: () => void;
    const backfillGate = new Promise<void>((r) => {
      releaseBackfill = r;
    });
    let backfillStarted!: () => void;
    const waitBackfillStarted = new Promise<void>((r) => {
      backfillStarted = r;
    });
    let sends2 = 0;
    let firstA1Fetch = true;
    const paseo2 = {
      agents: {
        ref(agentId: string) {
          return {
            timeline: {
              async refetch(opts?: { limit?: number }) {
                if (agentId === agD.id) {
                  return {
                    entries: [makeUserEntry("D1", "改 b.ts"), makeEditEntry("D1", sharedB), makeAssistantEntry("D1", "完成。")],
                    agent: idle(agentId, env.worktreeB, "wks-b"),
                  };
                }
                if (opts?.limit && opts.limit > 1 && firstA1Fetch) {
                  firstA1Fetch = false;
                  backfillStarted();
                  await backfillGate;
                  return {
                    entries: [makeUserEntry("C1", "改 b.ts"), makeEditEntry("C1", sharedB)],
                    agent: idle(agentId, env.worktreeB, "wks-b"),
                  };
                }
                return {
                  entries: [
                    makeUserEntry("C2", "【余光续办一次】\n只读核对本地项目测试结果，列出未完成的检查项。"),
                    makeAssistantEntry("C2", "尚余 1 项待核对。"),
                  ],
                  agent: idle(agentId, env.worktreeB, "wks-b"),
                };
              },
            },
            async refresh() {
              return { agent: idle(agentId, env.worktreeB, "wks-b") };
            },
            async send() {
              sends2 += 1;
            },
          };
        },
        async list() {
          return { entries: [{ agent: idle(agC.id, env.worktreeB, "wks-b") }, { agent: idle(agD.id, env.worktreeB, "wks-b") }] };
        },
      },
    };

    fakeNow = 41_000;
    await h1.emit("agent.turn.before", { agent: agC, turnId: "C1" }, paseo2);
    fakeNow = 41_100;
    await h1.emit("agent.turn.before", { agent: agD, turnId: "D1" }, paseo2);
    fakeNow = 41_200;
    await h1.emit("agent.turn.after", { agent: agD, turnId: "D1", outcome: { kind: "completed" } }, paseo2);
    fakeNow = 41_300;
    await h1.emit("agent.turn.before", { agent: agC, turnId: "C2" }, paseo2);
    fakeNow = 41_400;
    const c1BackfillPromise = h1.emit("agent.turn.after", { agent: agC, turnId: "C1", outcome: { kind: "canceled", reason: "preempted" } }, paseo2);
    await waitBackfillStarted;
    fakeNow = 41_500;
    await h1.emit("agent.turn.after", { agent: agC, turnId: "C2", outcome: { kind: "completed" } }, paseo2);

    const mid2 = env.readState().sessions[agC.id];
    assert.equal(sends2, 0, "旧轮补查中，C2 必须保守暂停不续办");
    assert.equal(mid2.resumeStatus, "skipped_blocked");
    assert.ok(mid2.missingEvidence.some((m: string) => m.includes("补查") || m.includes("旧回合")));

    releaseBackfill();
    await c1BackfillPromise;
    const fin2 = env.readState();
    assert.equal(sends2, 0);
    assert.equal(fin2.sessions[agC.id].conflicts.length, 1);
    assert.equal(fin2.sessions[agD.id].conflicts.length, 1);
    assert.equal(fin2.sessions[agC.id].lastTurnId, "C2");
    assert.equal(fin2.sessions[agC.id].stage, "completed");

    // (c) B1 晚于 A1 结束（A1 先于 B1 结束）-> 保留先结束方 A，A2 仍被冲突阻断
    const env3 = makeTempEnv();
    env3.writeConfig({ version: 1, enabled: true, resume: true });
    const h3 = createSingleSlotServerHarness();
    const d3 = h3.start({
      dailyDir: env3.dailyDir,
      settleDelaysMs: [5],
      now: () => fakeNow,
      logger: { info() {}, warn() {}, error() {} },
    });
    const shared3 = path.join(env3.worktreeA, "shared.ts");
    const agE = makeAgent({ id: "rev-a-1111", cwd: env3.worktreeA, workspaceId: "wks-a" });
    const agF = makeAgent({ id: "rev-b-2222", cwd: env3.worktreeA, workspaceId: "wks-a" });
    let sends3 = 0;
    const paseo3 = {
      agents: {
        ref(agentId: string) {
          return {
            timeline: {
              async refetch() {
                if (agentId === agF.id) {
                  return {
                    entries: [makeUserEntry("F1", "改共享"), makeEditEntry("F1", shared3), makeAssistantEntry("F1", "完成。")],
                    agent: idle(agentId, env3.worktreeA, "wks-a"),
                  };
                }
                return {
                  entries: [
                    makeUserEntry("E1", "改共享"),
                    makeEditEntry("E1", shared3),
                    makeUserEntry("E2", "【余光续办一次】\n只读核对本地项目测试结果，列出未完成的检查项。"),
                    makeAssistantEntry("E2", "尚余 1 项待核对。"),
                  ],
                  agent: idle(agentId, env3.worktreeA, "wks-a"),
                };
              },
            },
            async refresh() {
              return { agent: idle(agentId, env3.worktreeA, "wks-a") };
            },
            async send() {
              sends3 += 1;
            },
          };
        },
        async list() {
          return { entries: [{ agent: idle(agE.id, env3.worktreeA, "wks-a") }, { agent: idle(agF.id, env3.worktreeA, "wks-a") }] };
        },
      },
    };
    try {
      fakeNow = 42_000;
      await h3.emit("agent.turn.before", { agent: agE, turnId: "E1" }, paseo3);
      fakeNow = 42_100;
      await h3.emit("agent.turn.before", { agent: agF, turnId: "F1" }, paseo3);
      fakeNow = 42_200;
      await h3.emit("agent.turn.before", { agent: agE, turnId: "E2" }, paseo3);
      fakeNow = 42_300;
      await h3.emit("agent.turn.after", { agent: agE, turnId: "E1", outcome: { kind: "canceled", reason: "preempted" } }, paseo3);
      fakeNow = 42_400;
      await h3.emit("agent.turn.after", { agent: agF, turnId: "F1", outcome: { kind: "completed" } }, paseo3);
      fakeNow = 42_500;
      await h3.emit("agent.turn.after", { agent: agE, turnId: "E2", outcome: { kind: "completed" } }, paseo3);

      const st3 = env3.readState();
      assert.equal(sends3, 0);
      assert.equal(st3.sessions[agE.id].conflicts.length, 1);
      assert.equal(st3.sessions[agF.id].conflicts.length, 1);
      assert.equal(st3.sessions[agE.id].conflicts[0].keepShortId, "rev-a-11");
      assert.equal(st3.sessions[agE.id].resumeStatus, "skipped_conflict");

      // (d) 跨重载后迟到 after(G1) 仍保留开始时间并合并与 H1 冲突，不覆盖 G2 验收
      const agG = makeAgent({ id: "rel-a-1111", cwd: env3.worktreeB, workspaceId: "wks-b" });
      const agH = makeAgent({ id: "rel-b-2222", cwd: env3.worktreeB, workspaceId: "wks-b" });
      const sharedB3 = path.join(env3.worktreeB, "b.ts");
      let g1Visible = false;
      const paseo4 = {
        agents: {
          ref(agentId: string) {
            return {
              timeline: {
                async refetch() {
                  if (agentId === agH.id) {
                    return {
                      entries: [makeUserEntry("H1", "改 b"), makeEditEntry("H1", sharedB3), makeAssistantEntry("H1", "完成。")],
                      agent: idle(agentId, env3.worktreeB, "wks-b"),
                    };
                  }
                  const g2 = [makeUserEntry("G2", "只读检查"), makeAssistantEntry("G2", "已完成只读核对。")];
                  const g1 = [makeUserEntry("G1", "改 b"), makeEditEntry("G1", sharedB3)];
                  return {
                    entries: g1Visible ? [...g1, ...g2] : g2,
                    agent: idle(agentId, env3.worktreeB, "wks-b"),
                  };
                },
              },
              async send() {
                sends3 += 1;
              },
            };
          },
        },
      };
      fakeNow = 43_000;
      await h3.emit("agent.turn.before", { agent: agG, turnId: "G1" }, paseo4);
      fakeNow = 43_100;
      await h3.emit("agent.turn.before", { agent: agH, turnId: "H1" }, paseo4);
      fakeNow = 43_200;
      await h3.emit("agent.turn.after", { agent: agH, turnId: "H1", outcome: { kind: "completed" } }, paseo4);
      fakeNow = 43_300;
      await h3.emit("agent.turn.before", { agent: agG, turnId: "G2" }, paseo4);
      fakeNow = 43_400;
      await h3.emit("agent.turn.after", { agent: agG, turnId: "G2", outcome: { kind: "completed" } }, paseo4);
      await d3();

      // 重载后 G1 才到达
      g1Visible = true;
      const h4 = createSingleSlotServerHarness();
      const d4 = h4.start({
        dailyDir: env3.dailyDir,
        settleDelaysMs: [5],
        now: () => fakeNow,
        logger: { info() {}, warn() {}, error() {} },
      });
      try {
        fakeNow = 43_500;
        await h4.emit("agent.turn.after", { agent: agG, turnId: "G1", outcome: { kind: "canceled", reason: "after-reload" } }, paseo4);
        const st4 = env3.readState();
        assert.equal(st4.sessions[agG.id].conflicts.length, 1, "跨重载迟到旧轮仍应按原区间合并冲突");
        assert.equal(st4.sessions[agH.id].conflicts.length, 1);
        assert.equal(st4.sessions[agG.id].lastTurnId, "G2", "跨重载迟到旧轮绝不能覆盖 G2");
        assert.equal(st4.sessions[agG.id].stage, "completed");
        assert.equal(sends3, 0);
      } finally {
        await d4();
      }
    } finally {
      await d3();
      env3.cleanup();
    }

    await d1();
  } finally {
    env.cleanup();
  }
});

test("特批限修(3): 旧轮补查缺证（查不到/异常/gap）保守暂停并提示；无冲突正控（改不同文件、取消未成功编辑）正常续办", async () => {
  const idle = (id: string, cwd: string, wks: string) => ({
    id,
    workspaceId: wks,
    cwd,
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
  });

  // (a) 四类无充分证据：missing / throw / gap / running_edit -> 均保守暂停不发并输出中文缺证提示
  for (const mode of ["missing", "throw", "gap", "running_edit"] as const) {
    const env = makeTempEnv();
    env.writeConfig({ version: 1, enabled: true, resume: true });
    const harness = createSingleSlotServerHarness();
    let fakeNow = 50_000;
    const dispose = harness.start({
      dailyDir: env.dailyDir,
      settleDelaysMs: [5],
      now: () => fakeNow,
      logger: { info() {}, warn() {}, error() {} },
    });
    try {
      const agA = makeAgent({ id: `miss-${mode}-a`, cwd: env.worktreeA, workspaceId: "wks-a" });
      const agB = makeAgent({ id: `miss-${mode}-b`, cwd: env.worktreeA, workspaceId: "wks-a" });
      const shared = path.join(env.worktreeA, "shared.ts");
      let sends = 0;
      const paseo = {
        agents: {
          ref(agentId: string) {
            return {
              timeline: {
                async refetch(opts?: { limit?: number }) {
                  if (agentId === agB.id) {
                    return {
                      entries: [makeUserEntry("MB1", "改共享"), makeEditEntry("MB1", shared), makeAssistantEntry("MB1", "完成。")],
                      agent: idle(agentId, env.worktreeA, "wks-a"),
                    };
                  }
                  const isBackfill = Boolean(opts?.limit && opts.limit > 1);
                  if (isBackfill && mode === "throw") {
                    throw new Error("TIMELINE_OLD_UNAVAILABLE");
                  }
                  if (isBackfill && mode === "gap") {
                    return {
                      entries: [makeUserEntry("MA1", "旧轮"), makeUserEntry("MA2", "新轮")],
                      gap: true,
                      agent: idle(agentId, env.worktreeA, "wks-a"),
                    };
                  }
                  if (isBackfill && mode === "running_edit") {
                    return {
                      entries: [
                        makeUserEntry("MA1", "旧轮"),
                        {
                          provider: "codex",
                          turnId: "MA1",
                          timestamp: new Date(50_050).toISOString(),
                          item: {
                            type: "tool_call",
                            name: "edit",
                            status: "running",
                            error: null,
                            detail: { type: "edit", filePath: shared, oldString: "a", newString: "b" },
                          },
                        },
                      ],
                      agent: idle(agentId, env.worktreeA, "wks-a"),
                    };
                  }
                  return {
                    entries: [
                      makeUserEntry("MA2", "【余光续办一次】\n只读核对本地项目测试结果，列出未完成的检查项。"),
                      makeAssistantEntry("MA2", "尚余 1 项待核对。"),
                    ],
                    agent: idle(agentId, env.worktreeA, "wks-a"),
                  };
                },
              },
              async refresh() {
                return { agent: idle(agentId, env.worktreeA, "wks-a") };
              },
              async send() {
                sends += 1;
              },
            };
          },
          async list() {
            return { entries: [{ agent: idle(agA.id, env.worktreeA, "wks-a") }, { agent: idle(agB.id, env.worktreeA, "wks-a") }] };
          },
        },
      };

      fakeNow = 50_000;
      await harness.emit("agent.turn.before", { agent: agA, turnId: "MA1" }, paseo);
      fakeNow = 50_100;
      await harness.emit("agent.turn.before", { agent: agB, turnId: "MB1" }, paseo);
      fakeNow = 50_200;
      await harness.emit("agent.turn.after", { agent: agB, turnId: "MB1", outcome: { kind: "completed" } }, paseo);
      fakeNow = 50_300;
      await harness.emit("agent.turn.before", { agent: agA, turnId: "MA2" }, paseo);
      fakeNow = 50_400;
      await harness.emit("agent.turn.after", { agent: agA, turnId: "MA1", outcome: { kind: "canceled", reason: "preempted" } }, paseo);
      fakeNow = 50_500;
      await harness.emit("agent.turn.after", { agent: agA, turnId: "MA2", outcome: { kind: "completed" } }, paseo);

      const recA = env.readState().sessions[agA.id];
      assert.equal(sends, 0, `${mode} 缺证时必须保守暂停，不得续办`);
      assert.equal(recA.stage, "completed");
      assert.equal(recA.lastTurnId, "MA2");
      assert.equal(recA.resumeStatus, "skipped_blocked");
      assert.ok(recA.missingEvidence.some((m: string) => m.includes("旧回合")), `${mode} 缺证提示应写入 missingEvidence`);
      const md = fs.readFileSync(path.join(env.dailyDir, DAILY_REPORT_FILENAME), "utf8");
      assert.match(md, /旧回合/);
    } finally {
      await dispose();
      env.cleanup();
    }
  }

  // (b) 无冲突正控：A1 改 other.ts（与 B1 的 shared.ts 不同）以及 A1 仅含未成功 canceled edit -> 冲突 0 且 A2 正常续办 1 次
  for (const kind of ["different_file", "canceled_edit"] as const) {
    const env = makeTempEnv();
    env.writeConfig({ version: 1, enabled: true, resume: true });
    const harness = createSingleSlotServerHarness();
    let fakeNow = 60_000;
    const dispose = harness.start({
      dailyDir: env.dailyDir,
      settleDelaysMs: [5],
      now: () => fakeNow,
      logger: { info() {}, warn() {}, error() {} },
    });
    try {
      const agA = makeAgent({ id: `ok-${kind}-a`, cwd: env.worktreeA, workspaceId: "wks-a" });
      const agB = makeAgent({ id: `ok-${kind}-b`, cwd: env.worktreeA, workspaceId: "wks-a" });
      const shared = path.join(env.worktreeA, "shared.ts");
      const other = path.join(env.worktreeA, "other.ts");
      let sends = 0;

      const a1Tool =
        kind === "different_file"
          ? makeEditEntry("PA1", other)
          : {
              provider: "codex",
              turnId: "PA1",
              timestamp: new Date(60_050).toISOString(),
              item: {
                type: "tool_call",
                name: "edit",
                status: "canceled",
                error: null,
                detail: { type: "edit", filePath: shared, oldString: "a", newString: "b" },
              },
            };

      const paseo = {
        agents: {
          ref(agentId: string) {
            return {
              timeline: {
                async refetch() {
                  if (agentId === agB.id) {
                    return {
                      entries: [makeUserEntry("PB1", "改共享"), makeEditEntry("PB1", shared), makeAssistantEntry("PB1", "完成。")],
                      agent: idle(agentId, env.worktreeA, "wks-a"),
                    };
                  }
                  return {
                    entries: [
                      makeUserEntry("PA1", "旧轮"),
                      a1Tool,
                      makeUserEntry("PA2", "【余光续办一次】\n只读核对本地项目测试结果，列出未完成的检查项。"),
                      makeAssistantEntry("PA2", "尚余 1 项待核对。"),
                    ],
                    agent: idle(agentId, env.worktreeA, "wks-a"),
                  };
                },
              },
              async refresh() {
                return { agent: idle(agentId, env.worktreeA, "wks-a") };
              },
              async send() {
                sends += 1;
              },
            };
          },
          async list() {
            return { entries: [{ agent: idle(agA.id, env.worktreeA, "wks-a") }, { agent: idle(agB.id, env.worktreeA, "wks-a") }] };
          },
        },
      };

      fakeNow = 60_000;
      await harness.emit("agent.turn.before", { agent: agA, turnId: "PA1" }, paseo);
      fakeNow = 60_100;
      await harness.emit("agent.turn.before", { agent: agB, turnId: "PB1" }, paseo);
      fakeNow = 60_200;
      await harness.emit("agent.turn.after", { agent: agB, turnId: "PB1", outcome: { kind: "completed" } }, paseo);
      fakeNow = 60_300;
      await harness.emit("agent.turn.before", { agent: agA, turnId: "PA2" }, paseo);
      fakeNow = 60_400;
      await harness.emit("agent.turn.after", { agent: agA, turnId: "PA1", outcome: { kind: "canceled", reason: "preempted" } }, paseo);
      fakeNow = 60_500;
      await harness.emit("agent.turn.after", { agent: agA, turnId: "PA2", outcome: { kind: "completed" } }, paseo);

      const st = env.readState();
      assert.equal(st.sessions[agA.id].conflicts.length, 0, `${kind} 无冲突对照不得误报冲突`);
      assert.equal(st.sessions[agB.id].conflicts.length, 0);
      assert.equal(sends, 1, `${kind} 无冲突对照确认旧轮无冲突后应正常续办 1 次`);
      assert.equal(st.sessions[agA.id].resumeStatus, "sent");
    } finally {
      await dispose();
      env.cleanup();
    }
  }

  // (c) 迟到的旧轮即使以 completed 到达且自带只读续办标记，也绝不触发旧轮续办、不传旧测试，且合并冲突阻断 A2
  {
    const env = makeTempEnv();
    env.writeConfig({ version: 1, enabled: true, resume: true });
    const harness = createSingleSlotServerHarness();
    let fakeNow = 70_000;
    const dispose = harness.start({
      dailyDir: env.dailyDir,
      settleDelaysMs: [5],
      now: () => fakeNow,
      logger: { info() {}, warn() {}, error() {} },
    });
    try {
      const agA = makeAgent({ id: "late-comp-a", cwd: env.worktreeA, workspaceId: "wks-a" });
      const agB = makeAgent({ id: "late-comp-b", cwd: env.worktreeA, workspaceId: "wks-a" });
      const shared = path.join(env.worktreeA, "shared.ts");
      let sends = 0;
      const paseo = {
        agents: {
          ref(agentId: string) {
            return {
              timeline: {
                async refetch() {
                  if (agentId === agB.id) {
                    return {
                      entries: [makeUserEntry("LB1", "改共享"), makeEditEntry("LB1", shared), makeAssistantEntry("LB1", "完成。")],
                      agent: idle(agentId, env.worktreeA, "wks-a"),
                    };
                  }
                  return {
                    entries: [
                      makeUserEntry("LA1", "【余光续办一次】\n只读检查（实际误含改动与测试）"),
                      makeEditEntry("LA1", shared),
                      {
                        provider: "codex",
                        turnId: "LA1",
                        timestamp: new Date(70_050).toISOString(),
                        item: { type: "tool_call", name: "shell", status: "completed", error: null, detail: { type: "shell", command: "npm test", exitCode: 0, output: "ℹ pass 1\nℹ fail 0\n" } },
                      },
                      makeAssistantEntry("LA1", "尚余 1 项待核对。"),
                      makeUserEntry("LA2", "【余光续办一次】\n只读核对本地项目测试结果，列出未完成的检查项。"),
                      makeAssistantEntry("LA2", "尚余 1 项待核对。"),
                    ],
                    agent: idle(agentId, env.worktreeA, "wks-a"),
                  };
                },
              },
              async refresh() {
                return { agent: idle(agentId, env.worktreeA, "wks-a") };
              },
              async send() {
                sends += 1;
              },
            };
          },
          async list() {
            return { entries: [{ agent: idle(agA.id, env.worktreeA, "wks-a") }, { agent: idle(agB.id, env.worktreeA, "wks-a") }] };
          },
        },
      };

      fakeNow = 70_000;
      await harness.emit("agent.turn.before", { agent: agA, turnId: "LA1" }, paseo);
      fakeNow = 70_100;
      await harness.emit("agent.turn.before", { agent: agB, turnId: "LB1" }, paseo);
      fakeNow = 70_200;
      await harness.emit("agent.turn.after", { agent: agB, turnId: "LB1", outcome: { kind: "completed" } }, paseo);
      fakeNow = 70_300;
      await harness.emit("agent.turn.before", { agent: agA, turnId: "LA2" }, paseo);
      fakeNow = 70_400;
      await harness.emit("agent.turn.after", { agent: agA, turnId: "LA1", outcome: { kind: "completed" } }, paseo);
      fakeNow = 70_500;
      await harness.emit("agent.turn.after", { agent: agA, turnId: "LA2", outcome: { kind: "completed" } }, paseo);

      const st = env.readState();
      assert.equal(sends, 0, "迟到的旧轮即使 completed 也绝不能触发旧轮续办或放行 A2");
      assert.equal(st.sessions[agA.id].conflicts.length, 1);
      assert.equal(st.sessions[agB.id].conflicts.length, 1);
      assert.equal(st.sessions[agA.id].lastTurnId, "LA2");
      assert.equal(st.sessions[agA.id].tests, "unknown", "绝不把 LA1 的 passed 误传到 LA2");
      assert.equal(st.sessions[agA.id].resumeStatus, "skipped_conflict");
    } finally {
      await dispose();
      env.cleanup();
    }
  }

  // (d) A2 完成后（且 A2 测试已 passed）才收 A1 canceled：wholeTurns=true 仅见 A2 且无游标，扩大 tail limit 定位 A1 并保留 A2 进度与测试；仍不可定位则保守提示并阻断后续续办
  for (const wideFindsA1 of [true, false] as const) {
    const env = makeTempEnv();
    env.writeConfig({ version: 1, enabled: true, resume: true });
    const harness = createSingleSlotServerHarness();
    let fakeNow = 80_000;
    const dispose = harness.start({
      dailyDir: env.dailyDir,
      settleDelaysMs: [5],
      now: () => fakeNow,
      logger: { info() {}, warn() {}, error() {} },
    });
    try {
      const agA = makeAgent({ id: `wide-${wideFindsA1 ? "hit" : "miss"}-a`, cwd: env.worktreeA, workspaceId: "wks-a" });
      const agB = makeAgent({ id: `wide-${wideFindsA1 ? "hit" : "miss"}-b`, cwd: env.worktreeA, workspaceId: "wks-a" });
      const shared = path.join(env.worktreeA, "shared.ts");
      let sends = 0;
      let a1Finished = false;
      let onTurnA3 = false;

      const a1Entries = [
        makeUserEntry("WA1", "改共享文件但未跑测试"),
        makeEditEntry("WA1", shared),
      ];
      const a2Entries = [
        makeUserEntry("WA2", "只读检查并运行测试"),
        {
          provider: "codex",
          turnId: "WA2",
          timestamp: new Date(80_350).toISOString(),
          item: { type: "tool_call", name: "shell", status: "completed", error: null, detail: { type: "shell", command: "npm test", exitCode: 0, output: "ℹ pass 4\nℹ fail 0\n" } },
        },
        makeAssistantEntry("WA2", "已完成本地只读核查与测试验证。"),
      ];
      const a3Entries = [
        makeUserEntry("WA3", "【余光续办一次】\n只读核对本地项目测试结果，列出未完成的检查项。"),
        makeAssistantEntry("WA3", "尚余 1 项待核对。"),
      ];

      const paseo = {
        agents: {
          ref(agentId: string) {
            return {
              timeline: {
                async refetch(opts?: { direction?: string; limit?: number; wholeTurns?: boolean }) {
                  if (agentId === agB.id) {
                    return {
                      entries: [makeUserEntry("WB1", "改共享"), makeEditEntry("WB1", shared), makeAssistantEntry("WB1", "完成。")],
                      agent: idle(agentId, env.worktreeA, "wks-a"),
                    };
                  }
                  const latest = onTurnA3 ? a3Entries : a2Entries;
                  // wholeTurns=true 时始终仅返回最新 1 轮（且不提供游标），仅扩大非 wholeTurns tail limit>=100 时返回旧轮 WA1
                  if (!opts?.wholeTurns && (opts?.limit ?? 0) >= 100 && a1Finished && wideFindsA1) {
                    return {
                      entries: [...a1Entries, ...latest],
                      agent: idle(agentId, env.worktreeA, "wks-a"),
                    };
                  }
                  return {
                    entries: latest,
                    agent: idle(agentId, env.worktreeA, "wks-a"),
                  };
                },
              },
              async refresh() {
                return { agent: idle(agentId, env.worktreeA, "wks-a") };
              },
              async send() {
                sends += 1;
              },
            };
          },
          async list() {
            return { entries: [{ agent: idle(agA.id, env.worktreeA, "wks-a") }, { agent: idle(agB.id, env.worktreeA, "wks-a") }] };
          },
        },
      };

      fakeNow = 80_000;
      await harness.emit("agent.turn.before", { agent: agA, turnId: "WA1" }, paseo);
      fakeNow = 80_100;
      await harness.emit("agent.turn.before", { agent: agB, turnId: "WB1" }, paseo);
      fakeNow = 80_200;
      await harness.emit("agent.turn.after", { agent: agB, turnId: "WB1", outcome: { kind: "completed" } }, paseo);
      fakeNow = 80_300;
      await harness.emit("agent.turn.before", { agent: agA, turnId: "WA2" }, paseo);
      fakeNow = 80_400;
      await harness.emit("agent.turn.after", { agent: agA, turnId: "WA2", outcome: { kind: "completed" } }, paseo);

      assert.equal(env.readState().sessions[agA.id].tests, "passed");
      assert.equal(env.readState().sessions[agA.id].lastTurnId, "WA2");

      // A2 完成后才收到 WA1 canceled
      a1Finished = true;
      fakeNow = 80_500;
      await harness.emit("agent.turn.after", { agent: agA, turnId: "WA1", outcome: { kind: "canceled", reason: "late-after-a2" } }, paseo);

      const afterLateA1 = env.readState();
      assert.equal(afterLateA1.sessions[agA.id].stage, "completed", "迟到旧轮补查绝不能覆盖 A2 completed 阶段");
      assert.equal(afterLateA1.sessions[agA.id].lastTurnId, "WA2", "迟到旧轮补查绝不能覆盖 A2 lastTurnId");
      assert.equal(afterLateA1.sessions[agA.id].tests, "passed", "迟到旧轮补查必须保留 A2 已通过的测试结果");
      assert.equal(afterLateA1.sessions[agA.id].fileCount, 0, "迟到旧轮补查绝不能覆盖 A2 fileCount");

      if (wideFindsA1) {
        assert.equal(afterLateA1.sessions[agA.id].conflicts.length, 1, "扩大 tail limit 应定位 WA1 并合并 A 冲突");
        assert.equal(afterLateA1.sessions[agB.id].conflicts.length, 1, "扩大 tail limit 应合并 B 冲突");
        assert.equal(afterLateA1.sessions[agA.id].conflicts[0].keepShortId, agB.id.slice(0, 8));
      } else {
        assert.equal(afterLateA1.sessions[agA.id].conflicts.length, 0);
        assert.ok(
          afterLateA1.sessions[agA.id].missingEvidence.some((m: string) => m.includes("旧回合")),
          "无法定位旧轮时必须保留缺证保守提示",
        );
      }

      // 后续 A3 请求只读续办：命中冲突则 skipped_conflict，未定位到旧轮则保守 skipped_blocked，均不得误发
      onTurnA3 = true;
      fakeNow = 80_600;
      await harness.emit("agent.turn.before", { agent: agA, turnId: "WA3" }, paseo);
      fakeNow = 80_700;
      await harness.emit("agent.turn.after", { agent: agA, turnId: "WA3", outcome: { kind: "completed" } }, paseo);
      const afterA3 = env.readState();
      assert.equal(sends, 0);
      assert.equal(afterA3.sessions[agA.id].resumeStatus, wideFindsA1 ? "skipped_conflict" : "skipped_blocked");
    } finally {
      await dispose();
      env.cleanup();
    }
  }
});

for (const phase of ["读取时间线", "预占后发送前", "等待回执"] as const) {
  test(`${phase}期间撤权，停止写入和发起续办，重新授权不恢复旧实例`, async (t) => {
    const env = makeTempEnv();
    t.after(env.cleanup);
    env.writeConfig({ version: 1, enabled: true, resume: true });
    const agent = makeAgent({ id: "daily-revoke", cwd: env.worktreeA });
    const turnId = "turn-revoke";
    const key = `${agent.id}::${turnId}`;
    const files = () => [DAILY_STATE_FILENAME, DAILY_REPORT_FILENAME].map((name) =>
      fs.readFileSync(path.join(env.dailyDir, name), "utf8"),
    );
    let atRevocation: string[] | undefined;
    let authorized = true;
    let sends = 0;
    const revoke = () => {
      atRevocation = files();
      authorized = false;
    };
    const runtime = createDailyRuntime({
      dailyDir: env.dailyDir,
      isAuthorized() {
        if (phase === "预占后发送前" && !atRevocation &&
            fs.existsSync(path.join(env.dailyDir, DAILY_STATE_FILENAME)) &&
            env.readState().resumes[key]?.status === "reserved") {
          revoke();
        }
        return authorized;
      },
    });
    t.after(() => runtime.dispose());
    const agents = {
      ref: () => ({
        timeline: {
          async refetch() {
            if (phase === "读取时间线") revoke();
            return {
              agent: { ...agent, status: "idle" },
              entries: [
                makeUserEntry(turnId, "【余光续办一次】\n请只读核对本地项目代码清单与单测状态"),
                makeAssistantEntry(turnId, "已完成第一部分核对，仍有 1 项待核对。"),
              ],
            };
          },
        },
        async send() {
          sends += 1;
          if (phase === "等待回执") revoke();
        },
      }),
    };
    const ctx = { paseo: { agents } };
    runtime.onTurnBefore({ agent, turnId }, ctx);
    await runtime.onTurnAfter({ agent, turnId, outcome: { kind: "completed" } }, ctx);
    assert.ok(atRevocation, "必须真实到达撤权节点");
    assert.equal(sends, phase === "等待回执" ? 1 : 0);
    assert.deepEqual(files(), atRevocation);
    if (phase !== "读取时间线") assert.equal(env.readState().resumes[key].status, "reserved");
    authorized = true;
    runtime.onCloseAfter({ agent }, ctx);
    assert.deepEqual(files(), atRevocation);
  });
}
