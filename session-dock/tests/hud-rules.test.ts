import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
// 原因：在 T2 TDD RED 阶段导入零 Token HUD 规则引擎；业务背景：验证 5 类规则阈值、4 模式打转与 200 条性能基准；影响范围：hud-rules 单测。
import {
  detectLoop,
  evaluateSessionHud,
  hasIncompleteTodo,
  isHighSeverityIssue,
  toEpochMs,
  toolStepOf,
  type HudTimelineEntry,
} from "../shared/hud-rules";

const NOW_MS = 1_796_000_000_000; // 2026-11-29T08:53:20.000Z

function makeShellEntry(
  callId: string,
  command: string,
  status: "running" | "completed" | "failed",
  tsMs: number,
  opts?: { output?: string; error?: unknown; turnId?: string },
): HudTimelineEntry {
  return {
    turnId: opts?.turnId ?? "turn-1",
    timestamp: new Date(tsMs).toISOString(),
    item: {
      type: "tool_call",
      callId,
      name: "shell",
      status,
      error: status === "failed" ? (opts?.error ?? "exit code 1") : null,
      detail: {
        type: "shell",
        command,
        output: opts?.output ?? "",
        exitCode: status === "failed" ? 1 : status === "completed" ? 0 : null,
      },
    } as AgentTimelineItem,
  };
}

function makeReadEntry(
  callId: string,
  filePath: string,
  status: "running" | "completed" | "failed",
  tsMs: number,
  turnId = "turn-1",
): HudTimelineEntry {
  return {
    turnId,
    timestamp: new Date(tsMs).toISOString(),
    item: {
      type: "tool_call",
      callId,
      name: "read",
      status,
      error: status === "failed" ? "ENOENT" : null,
      detail: {
        type: "read",
        filePath,
      },
    } as AgentTimelineItem,
  };
}

test("TC-SD001-01: toEpochMs 与 5 类 HUD 规则阈值、运行中子 Agent 抑停与无工具不报漂移", () => {
  // 原因：验证非法时间字符串或 NaN 一律转为 null；业务背景：防止 NaN 污染停滞计算；影响范围：toEpochMs。
  assert.equal(toEpochMs(null), null);
  assert.equal(toEpochMs(""), null);
  assert.equal(toEpochMs("not-a-date"), null);
  assert.equal(toEpochMs(Number.NaN), null);
  assert.equal(toEpochMs(NOW_MS), NOW_MS);
  assert.equal(toEpochMs(new Date(NOW_MS).toISOString()), NOW_MS);

  // ① 无运行工具 599_999ms 无 ⏸，600_000ms 输出 ⏸ (stuck)
  const noStuck = evaluateSessionHud({
    items: [makeReadEntry("c1", "/a.ts", "completed", NOW_MS - 599_999)],
    agentStatus: "running",
    updatedAt: new Date(NOW_MS - 599_999).toISOString(),
    nowMs: NOW_MS,
  });
  assert.equal(noStuck.activeHighIssues.some((i) => i.kind === "stuck"), false);

  const stuckIdle = evaluateSessionHud({
    items: [makeReadEntry("c1", "/a.ts", "completed", NOW_MS - 600_000)],
    agentStatus: "running",
    updatedAt: new Date(NOW_MS - 600_000).toISOString(),
    nowMs: NOW_MS,
  });
  assert.equal(stuckIdle.activeHighIssues.some((i) => i.kind === "stuck"), true);
  assert.ok(stuckIdle.stuckText?.includes("⏸"));

  // ② 有运行工具放宽至 45m（2_699_999ms 无 ⏸，2_700_000ms 输出 ⏸）
  const runningToolNotStuck = evaluateSessionHud({
    items: [makeShellEntry("c2", "npm run build", "running", NOW_MS - 2_699_999)],
    agentStatus: "running",
    updatedAt: new Date(NOW_MS - 2_699_999).toISOString(),
    nowMs: NOW_MS,
  });
  assert.equal(runningToolNotStuck.activeHighIssues.some((i) => i.kind === "stuck"), false);

  const runningToolStuck = evaluateSessionHud({
    items: [makeShellEntry("c2", "npm run build", "running", NOW_MS - 2_700_000)],
    agentStatus: "running",
    updatedAt: new Date(NOW_MS - 2_700_000).toISOString(),
    nowMs: NOW_MS,
  });
  assert.equal(runningToolStuck.activeHighIssues.some((i) => i.kind === "stuck"), true);

  // ③ 存在 running 子 Agent 时直接抑制 ⏸
  const suppressedBySubagent = evaluateSessionHud({
    items: [makeReadEntry("c1", "/a.ts", "completed", NOW_MS - 900_000)],
    activeSubagents: [{ id: "child-1", status: "running", archivedAt: null, background: false }],
    agentStatus: "running",
    updatedAt: new Date(NOW_MS - 900_000).toISOString(),
    nowMs: NOW_MS,
  });
  assert.equal(suppressedBySubagent.activeHighIssues.some((i) => i.kind === "stuck"), false);
  assert.equal(suppressedBySubagent.stuckText, null);

  // ④ firstSeenAt 19_999ms vs 20_000ms 与历史无 firstSeenAt 工具不输出 ⏱
  const firstSeenAt = new Map<string, number>([
    ["turn-1:fast", NOW_MS - 19_999],
    ["turn-1:slow", NOW_MS - 20_000],
  ]);
  const slowRes = evaluateSessionHud({
    items: [
      makeShellEntry("fast", "echo 1", "running", NOW_MS - 25_000),
      makeShellEntry("slow", "gradle build", "running", NOW_MS - 30_000),
      makeShellEntry("hist-no-first-seen", "echo hist", "running", NOW_MS - 120_000),
    ],
    firstSeenAt,
    agentStatus: "running",
    nowMs: NOW_MS,
  });
  assert.equal(slowRes.slowTools.length, 1);
  assert.equal(slowRes.slowTools[0]!.callId, "slow");
  assert.ok(slowRes.slowTools[0]!.text.includes("⏱"));
  assert.ok(slowRes.slowTools[0]!.text.includes("20s"));
  assert.equal(firstSeenAt.size, 2, "评估不得修改传入 firstSeenAt Map");

  // ⑤ 连续失败 >=2 输出 ✗ 并归为高等级，遇 completed 后清零
  const repeatFail = evaluateSessionHud({
    items: [
      makeReadEntry("f1", "/missing.ts", "failed", NOW_MS - 20_000),
      makeReadEntry("f2", "/missing.ts", "failed", NOW_MS - 10_000),
    ],
    agentStatus: "running",
    nowMs: NOW_MS,
  });
  assert.equal(repeatFail.activeHighIssues.some((i) => i.kind === "repeat_fail"), true);
  assert.ok(repeatFail.repeatedFails[0]!.text.includes("✗"));

  const clearedFail = evaluateSessionHud({
    items: [
      makeReadEntry("f1", "/missing.ts", "failed", NOW_MS - 20_000),
      makeReadEntry("f2", "/missing.ts", "failed", NOW_MS - 10_000),
      makeReadEntry("f3", "/missing.ts", "completed", NOW_MS - 5_000),
    ],
    agentStatus: "running",
    nowMs: NOW_MS,
  });
  assert.equal(clearedFail.activeHighIssues.some((i) => i.kind === "repeat_fail"), false);

  // ⑥ 测试命令三态 ◐ / ✓✓ / ✓✗ 与脱敏单行
  for (const [status, symbol] of [
    ["running", "◐"],
    ["completed", "✓✓"],
    ["failed", "✓✗"],
  ] as const) {
    const testEval = evaluateSessionHud({
      items: [makeShellEntry("t1", "npm test -- --token=secret1234\nline2", status, NOW_MS - 1000)],
      agentStatus: "running",
      nowMs: NOW_MS,
    });
    assert.ok(testEval.testStatus);
    assert.ok(testEval.testStatus.text.startsWith(symbol));
    assert.equal(testEval.testStatus.text.includes("secret1234"), false);
    assert.equal(testEval.testStatus.text.includes("\n"), false);
  }

  // ⑦ Todo 漂移与 hasIncompleteTodo，无工具记录不误报 ⚠
  const todoItem: AgentTimelineItem = {
    type: "todo",
    items: [
      { text: "修复登录鉴权", completed: false, status: "in_progress", activeForm: "修复登录鉴权" },
      { text: "待处理文档", completed: false, status: "pending" },
    ],
  };
  assert.equal(hasIncompleteTodo([todoItem]), true);
  assert.equal(hasIncompleteTodo([{ text: "A", completed: false, status: "pending" }]), true);
  assert.equal(hasIncompleteTodo([{ text: "A", completed: true, status: "completed" }]), false);

  const driftWithTools = evaluateSessionHud({
    items: [
      todoItem,
      ...Array.from({ length: 12 }, (_, idx) => makeReadEntry(`r-${idx}`, `/styles/edit_css_${idx}.css`, "completed", NOW_MS - (12 - idx) * 1000)),
    ],
    agentStatus: "running",
    nowMs: NOW_MS,
  });
  assert.equal(driftWithTools.todoDrift, true);
  assert.equal(driftWithTools.hasIncompleteTodo, true);

  const noDriftWithoutTools = evaluateSessionHud({
    items: [todoItem],
    agentStatus: "running",
    nowMs: NOW_MS,
  });
  assert.equal(noDriftWithoutTools.todoDrift, false, "无工具调用记录时不得误报 Todo 漂移");
});

test("TC-SD001-02: 4 模式打转检测（含 ACP name=other）与 30s/轮询豁免及兜底", () => {
  // ① same×4（含 ACP name==="other" 归一化）
  const sameAcpItems: HudTimelineEntry[] = Array.from({ length: 4 }, (_, i) => ({
    turnId: "turn-1",
    timestamp: new Date(NOW_MS - (4 - i) * 5_000).toISOString(),
    item: {
      type: "tool_call",
      callId: `acp-${i}`,
      name: "other",
      status: "completed",
      error: null,
      detail: { type: "read", filePath: "/src/auth.ts" },
      metadata: { kind: "read", title: "Read /src/auth.ts" },
    } as AgentTimelineItem,
  }));
  const sameEval = evaluateSessionHud({ items: sameAcpItems, agentStatus: "running", nowMs: NOW_MS });
  const sameLoop = sameEval.liveIssues.find((i) => i.kind === "looping");
  assert.ok(sameLoop);
  assert.equal(sameLoop.pattern, "same");
  assert.ok(sameLoop.key.length > 0);
  assert.equal(isHighSeverityIssue(sameLoop), true);

  // ② pingpong（12 步内 A/B 交替）
  const pingpongItems = Array.from({ length: 12 }, (_, i) =>
    makeReadEntry(`pp-${i}`, i % 2 === 0 ? "/a.ts" : "/b.ts", "completed", NOW_MS - (12 - i) * 5_000),
  );
  const ppEval = evaluateSessionHud({ items: pingpongItems, agentStatus: "running", nowMs: NOW_MS });
  assert.equal(ppEval.liveIssues.find((i) => i.kind === "looping")?.pattern, "pingpong");

  // ③ rotation（16 步内 3-4 变体）
  const rotationItems = Array.from({ length: 16 }, (_, i) =>
    makeReadEntry(`rot-${i}`, `/file-${i % 4}.ts`, "completed", NOW_MS - (16 - i) * 5_000),
  );
  const rotEval = evaluateSessionHud({ items: rotationItems, agentStatus: "running", nowMs: NOW_MS });
  assert.equal(rotEval.liveIssues.find((i) => i.kind === "looping")?.pattern, "rotation");

  // ④ contract×3（连续 3 次 other/shell 契约/参数失配）
  const contractItems: HudTimelineEntry[] = Array.from({ length: 3 }, (_, i) => ({
    turnId: "turn-1",
    timestamp: new Date(NOW_MS - (3 - i) * 5_000).toISOString(),
    item: {
      type: "tool_call",
      callId: `ct-${i}`,
      name: "other",
      status: "failed",
      error: "missing required parameter: path",
      detail: { type: "unknown", input: { idx: i }, output: "missing required parameter: path" },
      metadata: { kind: "shell", title: `cmd-${i}` },
    } as AgentTimelineItem,
  }));
  const ctEval = evaluateSessionHud({ items: contractItems, agentStatus: "running", nowMs: NOW_MS });
  assert.equal(ctEval.liveIssues.find((i) => i.kind === "looping")?.pattern, "contract");

  // ⑤ 30_000ms 间隔豁免
  const pacedItems = Array.from({ length: 4 }, (_, i) =>
    makeReadEntry(`paced-${i}`, "/a.ts", "completed", NOW_MS - (4 - i) * 30_000),
  );
  const pacedEval = evaluateSessionHud({ items: pacedItems, agentStatus: "running", nowMs: NOW_MS });
  assert.equal(pacedEval.liveIssues.some((i) => i.kind === "looping"), false);

  // ⑥ LOOP_FINAL_SAME=30 虽间隔 >=30s 仍命中
  const finalSameSteps = Array.from({ length: 30 }, (_, i) =>
    toolStepOf(makeReadEntry(`fs-${i}`, "/a.ts", "completed", NOW_MS - (30 - i) * 35_000).item, NOW_MS - (30 - i) * 35_000)!,
  );
  assert.equal(detectLoop(finalSameSteps)?.pattern, "same");

  // ⑦ 轮询命令 sleep / tail -f / paseo wait 豁免
  for (const cmd of ["sleep 5", "tail -f app.log", "paseo wait agent-1 --timeout 60"]) {
    const pollingItems = Array.from({ length: 5 }, (_, i) =>
      makeShellEntry(`poll-${i}`, cmd, "completed", NOW_MS - (5 - i) * 2_000),
    );
    const pollEval = evaluateSessionHud({ items: pollingItems, agentStatus: "running", nowMs: NOW_MS });
    assert.equal(pollEval.liveIssues.some((i) => i.kind === "looping"), false, `轮询命令 ${cmd} 不应误报打转`);
  }
});

test("TC-SD001-03: 200 条固定 timeline 样本单次评估 p50 < 5ms", () => {
  const fixed200: HudTimelineEntry[] = Array.from({ length: 200 }, (_, i) => {
    if (i % 25 === 0) {
      return {
        turnId: "turn-bench",
        timestamp: new Date(NOW_MS - (200 - i) * 1000).toISOString(),
        item: {
          type: "todo",
          items: [{ text: `实现模块 ${i}`, completed: false, status: "in_progress", activeForm: `实现模块 ${i}` }],
        } as AgentTimelineItem,
      };
    }
    return makeShellEntry(
      `bench-${i}`,
      `npm run test -- --filter=case_${i % 10} --token=secret_${i}`,
      i % 7 === 0 ? "failed" : "completed",
      NOW_MS - (200 - i) * 1000,
      { turnId: "turn-bench", output: "verbose output ".repeat(20) },
    );
  });

  // 原因：预热 5 次排除 JIT 抖动后采样 50 次计算中位数 p50；业务背景：验证主线程 5s 刷新零掉帧；影响范围：NFR 性能基线。
  for (let i = 0; i < 5; i++) {
    evaluateSessionHud({ items: fixed200, agentStatus: "running", nowMs: NOW_MS });
  }
  const samples: number[] = [];
  for (let i = 0; i < 50; i++) {
    const t0 = performance.now();
    evaluateSessionHud({ items: fixed200, agentStatus: "running", nowMs: NOW_MS });
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const p50 = samples[Math.floor(samples.length / 2)]!;
  console.info(`[TC-SD001-03] 200 items evaluateSessionHud p50=${p50.toFixed(3)}ms`);
  assert.ok(p50 < 5, `200 条样本 p50=${p50.toFixed(3)}ms 必须 < 5ms`);
});

test("CR P1-04: 重复失败告警与打转证据对含空格引号凭据与裸 token= 彻底脱敏", () => {
  // 原因：构造含引号空格凭据与裸 token= 的失败 shell 命令与打转调用；业务背景：验证 P1-04 shortTargetLabel 与 detectLoop evidence 脱敏闭合；影响范围：shared/hud-rules.ts。
  const secretCmd = 'curl -H "Authorization: Bearer br_secret_99" --token="abc def" --api_key=bare_key_789';
  const failEval = evaluateSessionHud({
    items: [
      makeShellEntry("rf-1", secretCmd, "failed", NOW_MS - 10_000),
      makeShellEntry("rf-2", secretCmd, "failed", NOW_MS - 5_000),
    ],
    agentStatus: "running",
    nowMs: NOW_MS,
  });
  assert.equal(failEval.repeatedFails.length, 1);
  const failText = failEval.repeatedFails[0]!.text;
  assert.equal(failText.includes("abc def"), false, "重复失败告警不得泄漏带空格引号凭据");
  assert.equal(failText.includes("bare_key_789"), false, "重复失败告警不得泄漏裸凭据");
  assert.equal(failText.includes("br_secret_99"), false, "重复失败告警不得泄漏 Bearer 凭据");

  // 验证含引号凭据在打转 evidence 中同样被 sanitizeHudLine 清洗
  const loopEval = evaluateSessionHud({
    items: Array.from({ length: 4 }, (_, idx) =>
      makeShellEntry(`lp-${idx}`, 'npm test -- token="abc def" password=xyz_secret', "completed", NOW_MS - (4 - idx) * 2_000),
    ),
    agentStatus: "running",
    nowMs: NOW_MS,
  });
  const loopIssue = loopEval.liveIssues.find((i) => i.kind === "looping");
  assert.ok(loopIssue);
  assert.equal(loopIssue.evidence?.includes("abc def"), false);
  assert.equal(loopIssue.evidence?.includes("xyz_secret"), false);

  // 原因：验证 pwd="mock abc" 与含转义引号 password="a\"b secret" 在重复失败告警中彻底脱敏；业务背景：闭合 P1-04；影响范围：sanitizeHudLine。
  const escapedCmd = 'pwd="mock abc" password="a\\"b secret" cmd --flag';
  const pwdFailEval = evaluateSessionHud({
    items: [
      makeShellEntry("rf-pwd-1", escapedCmd, "failed", NOW_MS - 10_000),
      makeShellEntry("rf-pwd-2", escapedCmd, "failed", NOW_MS - 5_000),
    ],
    agentStatus: "running",
    nowMs: NOW_MS,
  });
  assert.equal(pwdFailEval.repeatedFails.length, 1);
  const pwdFailText = pwdFailEval.repeatedFails[0]!.text;
  assert.equal(pwdFailText.includes("mock abc"), false, "重复失败告警不得泄漏 pwd 引号凭据");
  assert.equal(pwdFailText.includes("secret"), false, "重复失败告警不得泄漏转义引号后半段凭据");
});
