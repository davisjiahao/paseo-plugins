import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
// 原因：在 T3 TDD RED 阶段导入摘要核心模块；业务背景：闭合 TC-SD001-06 与 TC-SD001-07；影响范围：server/summarizer.ts。
import {
  SUMMARY_KILL_GRACE_MS,
  SUMMARY_TIMEOUT_MS,
  SessionSummarizer,
  type SummaryChildProcessLike,
} from "../server/summarizer";
import {
  AutoSteerController,
  type AutoSteerAgentSnapshotLike,
  type AutoSteerPaseoLike,
  type AutoSteerTimelineEntryLike,
} from "../server/auto-steer";
import {
  GROK_DEFAULT_SUMMARY_MODEL,
  PI_DEFAULT_SUMMARY_MODEL,
  sessionDockSettingsSchema,
  type SessionDockSettings,
} from "../shared/settings";

interface MockSpawnHandle {
  child: SummaryChildProcessLike;
  emitSuccess: (stdoutText: string) => void;
  emitFailure: (stderrText: string, exitCode?: number) => void;
  emitClose: (code: number | null, signal?: NodeJS.Signals | null) => void;
  signals: Array<NodeJS.Signals | number | undefined>;
}

function createMockChildProcess(): MockSpawnHandle {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const signals: Array<NodeJS.Signals | number | undefined> = [];
  let closed = false;

  let isKilled = false;

  const emitter = Object.assign(new EventEmitter(), {
    stdout,
    stderr,
    pid: 99999,
    get killed() {
      return isKilled;
    },
    kill(signal?: NodeJS.Signals | number) {
      signals.push(signal);
      isKilled = true;
      return true;
    },
  }) as EventEmitter & SummaryChildProcessLike;

  const emitClose = (code: number | null, signal: NodeJS.Signals | null = null) => {
    if (closed) return;
    closed = true;
    stdout.end();
    stderr.end();
    emitter.emit("close", code, signal);
  };

  return {
    child: emitter,
    signals,
    emitClose,
    emitSuccess(stdoutText: string) {
      stdout.write(stdoutText);
      emitClose(0, null);
    },
    emitFailure(stderrText: string, exitCode = 1) {
      stderr.write(stderrText);
      emitClose(exitCode, null);
    },
  };
}

function createSummaryMockPaseo(entries: AutoSteerTimelineEntryLike[], snapshotOverrides: Partial<AutoSteerAgentSnapshotLike> = {}) {
  const snapshot: AutoSteerAgentSnapshotLike = {
    id: "main-sum-1",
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
    activeTurn: { turnId: "turn-1", startedAt: "2026-11-29T08:00:00.000Z" },
    updatedAt: "2026-11-29T08:00:10.000Z",
    ...snapshotOverrides,
  };
  let currentEntries = entries;

  const paseo: AutoSteerPaseoLike = {
    agents: {
      ref() {
        return {
          get archivedAt() {
            return snapshot.archivedAt ?? null;
          },
          get activeTurn() {
            return snapshot.activeTurn ?? null;
          },
          current() {
            return snapshot;
          },
          async refresh() {
            return { agent: snapshot };
          },
          async reload() {
            throw new Error("reload() must not be called");
          },
          timeline: {
            async refetch() {
              return { entries: currentEntries };
            },
          },
          async send() {},
        };
      },
    },
  };

  return {
    paseo,
    snapshot,
    setEntries(next: AutoSteerTimelineEntryLike[]) {
      currentEntries = next;
    },
  };
}

test("TC-SD001-06: 模型解析、精确 pi/grok spawn argv、Grok 隔离清理与伪造 SHA/code_version 清洗", async () => {
  const fakeGrokHome = await mkdtemp(path.join(os.tmpdir(), "sd001-grok-home-"));
  const existingSessionDir = path.join(fakeGrokHome, "sessions", "existing-user-session");
  await mkdir(existingSessionDir, { recursive: true });
  await writeFile(path.join(existingSessionDir, "keep.txt"), "keep", "utf8");

  try {
    const captured: Array<{
      command: string;
      args: string[];
      cwd?: string;
      env: NodeJS.ProcessEnv;
      prompt?: string;
    }> = [];

    let settings: SessionDockSettings = sessionDockSettingsSchema.parse({
      summaryEnabled: true,
      summaryRunner: "pi",
      summaryModel: "",
    });

    const summarizer = new SessionSummarizer({
      getSettings: () => settings,
      grokHomeDir: fakeGrokHome,
      now: () => 1_796_000_000_000,
      spawnRunner: (command, args, options) => {
        captured.push({ command, args: [...args], cwd: options.cwd, env: options.env, prompt: options.prompt });
        const handle = createMockChildProcess();
        // 如果是 grok，模拟 grok 在 GROK_HOME/sessions/<encoded cwd> 下落盘本地会话文件
        if (command === "grok" && options.cwd) {
          const grokSessDir = path.join(fakeGrokHome, "sessions", encodeURIComponent(options.cwd));
          void mkdir(grokSessDir, { recursive: true }).then(() =>
            writeFile(path.join(grokSessDir, "session.json"), "{}", "utf8").then(() => {
              handle.emitSuccess(
                JSON.stringify({
                  structured_output: {
                    goal: "已完成修复 commit 9f8e7d6c5b4a",
                    progress_done: "完成阶段 A",
                    progress_current: "编写测试",
                    blocked: "无",
                    code_version: "a1b2c3d",
                    review_findings: [
                      {
                        issue: "见提交 e4a277892626 仍缺边界保护",
                        severity: "high",
                        fixed: false,
                        commit_sha: "deadbeef",
                      },
                    ],
                  },
                }),
              );
            }),
          );
        } else {
          queueMicrotask(() => {
            handle.emitSuccess(
              JSON.stringify({
                goal: "完成 pi 摘要",
                progress_done: "已实现规则",
                progress_current: "验证中",
                review_findings: [],
              }),
            );
          });
        }
        return handle.child;
      },
    });

    const { paseo } = createSummaryMockPaseo([
      {
        turnId: "turn-1",
        timestamp: "2026-11-29T08:00:01.000Z",
        item: { type: "assistant_message", text: "正在实现 session-dock 核心模块" },
      },
    ]);

    // ① 验证 pi 精确 argv 与默认模型
    const piSummary = await summarizer.runOnce(paseo, "main-sum-1");
    assert.ok(piSummary);
    assert.equal(piSummary.runner, "pi");
    assert.equal(piSummary.model, PI_DEFAULT_SUMMARY_MODEL);
    const piCall = captured[0]!;
    assert.equal(piCall.command, "pi");
    for (const flag of [
      "-p",
      "--model",
      PI_DEFAULT_SUMMARY_MODEL,
      "--thinking",
      "low",
      "--no-session",
      "--no-tools",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--system-prompt",
    ]) {
      assert.ok(piCall.args.includes(flag), `pi args missing ${flag}`);
    }

    // ② 只切 summaryRunner 至 grok（保留 pi 默认模型），自动解析默认 grok-4.7 与精确 argv + 隔离清理
    settings = sessionDockSettingsSchema.parse({
      summaryEnabled: true,
      summaryRunner: "grok",
      summaryModel: PI_DEFAULT_SUMMARY_MODEL,
    });
    const grokSummary = await summarizer.runOnce(paseo, "main-sum-1");
    assert.ok(grokSummary);
    assert.equal(grokSummary.runner, "grok");
    assert.equal(grokSummary.model, GROK_DEFAULT_SUMMARY_MODEL);
    assert.equal(grokSummary.goal?.includes("9f8e7d6c5b4a"), false);
    assert.equal(grokSummary.reviewFindings[0]?.issue.includes("e4a277892626"), false);
    assert.equal("code_version" in grokSummary, false);
    assert.equal("commit_sha" in (grokSummary.reviewFindings[0] ?? {}), false);

    const grokCall = captured[1]!;
    assert.equal(grokCall.command, "grok");
    assert.equal(grokCall.env.GROK_MEMORY, "0");
    assert.equal(grokCall.env.GROK_SESSION_SEARCH, "0");
    for (const flag of [
      "--model",
      GROK_DEFAULT_SUMMARY_MODEL,
      "--reasoning-effort",
      "low",
      "--deny",
      "*",
      "--no-subagents",
      "--disable-web-search",
      "--permission-mode",
      "dontAsk",
      "--max-turns",
      "3",
      "--output-format",
      "json",
      "--json-schema",
      "--prompt-file",
    ]) {
      assert.ok(grokCall.args.includes(flag), `grok args missing ${flag}`);
    }
    assert.equal(grokCall.args.includes(PI_DEFAULT_SUMMARY_MODEL), false);

    // 验证临时目录和本次 grok 会话残留被精准删除，既有用户会话目录完好保留
    await assert.rejects(access(grokCall.cwd!));
    await assert.rejects(access(path.join(fakeGrokHome, "sessions", encodeURIComponent(grokCall.cwd!))));
    await access(path.join(existingSessionDir, "keep.txt"));
  } finally {
    await rm(fakeGrokHome, { recursive: true, force: true });
  }
});

test("TC-SD001-07 (1/2): 全链路脱敏、A/B 回合隔离、水位采样与单次延后重跑、runGeneration 取消与假进程超时回收", async () => {
  assert.equal(SUMMARY_TIMEOUT_MS, 45_000);
  assert.equal(SUMMARY_KILL_GRACE_MS, 500);

  let nowMs = 1_796_000_000_000;
  const logLines: string[] = [];
  const fakeLogger = {
    info: (...args: unknown[]) => logLines.push(args.map(String).join(" ")),
    warn: (...args: unknown[]) => logLines.push(args.map(String).join(" ")),
    error: (...args: unknown[]) => logLines.push(args.map(String).join(" ")),
  };

  let settings = sessionDockSettingsSchema.parse({ summaryEnabled: true, summaryRunner: "pi" });
  const scheduledTimers: Array<{ delay: number; fn: () => void; cancelled: boolean }> = [];
  const spawnRecords: Array<{ prompt: string; handle: MockSpawnHandle }> = [];
  let nextHandleMode: "manual" | "leak_output" | "hang_forever" = "manual";
  let pendingHandle: MockSpawnHandle | null = null;

  const summarizer = new SessionSummarizer({
    getSettings: () => settings,
    now: () => nowMs,
    logger: fakeLogger,
    timeoutMs: 80,
    killGraceMs: 20,
    setTimeoutFn: (fn, ms) => {
      // 超时和宽限短定时器（<= 100ms）走真实定时器，长防抖/延后重跑定时器（>= 1000ms）进入可控队列
      if (ms <= 200) {
        return setTimeout(fn, ms);
      }
      const entry = { delay: ms, fn, cancelled: false };
      scheduledTimers.push(entry);
      return entry;
    },
    clearTimeoutFn: (handle) => {
      if (handle && typeof handle === "object" && "cancelled" in handle) {
        (handle as { cancelled: boolean }).cancelled = true;
      } else {
        clearTimeout(handle as NodeJS.Timeout);
      }
    },
    spawnRunner: (_cmd, args, opts) => {
      const handle = createMockChildProcess();
      const prompt = opts.prompt ?? args[args.length - 1] ?? "";
      spawnRecords.push({ prompt, handle });
      pendingHandle = handle;
      if (nextHandleMode === "leak_output") {
        queueMicrotask(() => {
          handle.emitSuccess(
            JSON.stringify({
              goal: "已完成 token=leak_999 与 sk-proj-leak12345678901234",
              progress_done: "ok",
              review_findings: [],
            }),
          );
        });
      }
      return handle.child;
    },
  });

  // ① 全链路输入/输出/日志脱敏 + <= 8192 字节
  const secretFiller = "A".repeat(12_000);
  const { paseo, setEntries } = createSummaryMockPaseo([
    {
      turnId: "turn-A",
      timestamp: "2026-11-29T08:00:01.000Z",
      item: {
        type: "assistant_message",
        text: `sk-proj-secret12345678901234 Bearer bearer_secret_999 token=my_secret_9876 password=pass_secret Cookie: sid=abc12345 ${secretFiller}`,
      },
    },
  ]);

  nextHandleMode = "leak_output";
  const s1 = await summarizer.runOnce(paseo, "main-sum-1");
  assert.ok(s1);
  assert.equal(Buffer.byteLength(spawnRecords[0]!.prompt, "utf8") <= 8192, true);
  for (const rawSecret of ["sk-proj-secret12345678901234", "bearer_secret_999", "my_secret_9876", "pass_secret", "sid=abc12345"]) {
    assert.equal(spawnRecords[0]!.prompt.includes(rawSecret), false);
  }
  assert.equal(s1.goal?.includes("leak_999"), false);
  assert.equal(s1.goal?.includes("sk-proj-leak12345678901234"), false);

  // ② A/B 同窗回合隔离 + 消失放弃
  setEntries([
    {
      turnId: "turn-A",
      timestamp: "2026-11-29T08:00:02.000Z",
      item: { type: "assistant_message", text: "A_ONLY_MARKER" },
    },
    {
      turnId: "turn-B",
      timestamp: "2026-11-29T08:00:05.000Z",
      item: { type: "assistant_message", text: "B_SECRET_MARKER" },
    },
  ]);
  summarizer.noteActivity("main-sum-1");
  summarizer.handleTurnEnded(paseo, "main-sum-1", "turn-A");
  const debounceA = scheduledTimers.find((t) => !t.cancelled && t.delay === 10_000);
  assert.ok(debounceA);
  nextHandleMode = "leak_output";
  debounceA.fn();
  await new Promise((r) => setTimeout(r, 20));
  const promptA = spawnRecords[1]!.prompt;
  assert.equal(promptA.includes("A_ONLY_MARKER"), true);
  assert.equal(promptA.includes("B_SECRET_MARKER"), false);

  // 5b: 防抖期间切回合且尾窗无 turn-1 -> 直接放弃不 spawn
  setEntries([
    {
      turnId: "turn-2",
      timestamp: "2026-11-29T08:00:06.000Z",
      item: { type: "assistant_message", text: "TURN_2_ONLY" },
    },
  ]);
  const spawnCountBeforeMissing = spawnRecords.length;
  summarizer.handleTurnEnded(paseo, "main-sum-1", "turn-1");
  const debounceMissing = scheduledTimers.filter((t) => !t.cancelled && t.delay === 10_000).at(-1)!;
  debounceMissing.fn();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(spawnRecords.length, spawnCountBeforeMissing);

  // ③ 水位采样、三源互斥不并发 + 至多 1 次延后重跑 (Math.max(0, nextAllowedAt - Date.now()))
  for (let i = 0; i < 10; i += 1) summarizer.noteActivity("main-water");
  const seqStart = summarizer.getSlotSnapshot("main-water").latestActivitySeq;
  summarizer.setNextAllowedAt("main-water", nowMs + 12_000);
  nextHandleMode = "manual";
  const waterRun = summarizer.scheduleSummary(paseo, "main-water", "periodic");
  await new Promise((r) => setTimeout(r, 10));
  const runningHandle = pendingHandle!;
  assert.equal(summarizer.isRunning("main-water"), true);
  assert.equal(summarizer.getSlotSnapshot("main-water").sampledActivitySeq, seqStart);

  // 运行中连续到达 3 次新活动并触发周期/结束，不得并发 spawn，仅置 pendingRerun=true
  const spawnCountBeforeConcurrent = spawnRecords.length;
  for (let i = 0; i < 3; i += 1) {
    summarizer.noteActivity("main-water");
    void summarizer.scheduleSummary(paseo, "main-water", "periodic");
  }
  assert.equal(spawnRecords.length, spawnCountBeforeConcurrent);
  assert.equal(summarizer.getSlotSnapshot("main-water").pendingRerun, true);

  // 正常提交 -> 推进 lastSummarizedSeq = sampledActivitySeq，并仅调度 1 次 delay = 12_000 重跑
  const timersBeforeRelease = scheduledTimers.length;
  runningHandle.emitSuccess(JSON.stringify({ goal: "S1", review_findings: [] }));
  await waterRun;
  assert.equal(summarizer.isRunning("main-water"), false);
  assert.equal(summarizer.getSlotSnapshot("main-water").lastSummarizedSeq, seqStart);
  const rerunTimers = scheduledTimers.slice(timersBeforeRelease).filter((t) => !t.cancelled);
  assert.equal(rerunTimers.length, 1);
  assert.equal(rerunTimers[0]!.delay, 12_000);

  // ④ 超时失败 / runGeneration 取消：不推进 lastSummarizedSeq，保留 S1，迟到回包丢弃，日志脱敏
  const prevSummarizedSeq = summarizer.getSlotSnapshot("main-water").lastSummarizedSeq;
  summarizer.noteActivity("main-water");
  nextHandleMode = "manual";
  const cancelRun = summarizer.scheduleSummary(paseo, "main-water", "periodic");
  await new Promise((r) => setTimeout(r, 10));
  const staleHandle = pendingHandle!;
  // 切换 runner / 关闭摘要 -> 递增 runGeneration 并取消
  settings = sessionDockSettingsSchema.parse({ summaryEnabled: false, summaryRunner: "grok" });
  summarizer.handleSettingsChanged(
    sessionDockSettingsSchema.parse({ summaryEnabled: true, summaryRunner: "pi" }),
    settings,
  );
  // 旧进程迟到成功回包（带敏感失败或新目标）必须被丢弃
  staleHandle.emitSuccess(JSON.stringify({ goal: "STALE_OVERWRITE", review_findings: [] }));
  await cancelRun;
  assert.equal(summarizer.getSummary("main-water")?.goal, "S1");
  assert.equal(summarizer.getSlotSnapshot("main-water").lastSummarizedSeq, prevSummarizedSeq);

  // 错误日志脱敏验证（触发一次失败带 Bearer leak_err）
  settings = sessionDockSettingsSchema.parse({ summaryEnabled: true, summaryRunner: "pi" });
  summarizer.noteActivity("main-err");
  const errRun = summarizer.scheduleSummary(paseo, "main-err", "periodic");
  await new Promise((r) => setTimeout(r, 10));
  pendingHandle!.emitFailure("Error: Authorization: Bearer leak_err_secret_token");
  await errRun;
  assert.equal(logLines.some((line) => line.includes("leak_err_secret_token")), false);
});

test("TC-SD001-07 (2/2): 真实 Node 子进程忽略 SIGTERM 时触发 SIGTERM -> SIGKILL 强杀并完整退出回收后才释放锁", async () => {
  const settings = sessionDockSettingsSchema.parse({ summaryEnabled: true, summaryRunner: "pi" });
  let spawnedPid: number | undefined;
  let cleanedCalled = false;

  const summarizer = new SessionSummarizer({
    getSettings: () => settings,
    timeoutMs: 120,
    killGraceMs: 60,
    spawnRunner: () => {
      // 启动真实 Node 子进程并显式忽略 SIGTERM，强迫走 SIGKILL 强杀路径
      const realChild = spawn(
        process.execPath,
        ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      spawnedPid = realChild.pid;
      return realChild;
    },
    cleanupGrokSession: async () => {
      cleanedCalled = true;
    },
  });

  const { paseo } = createSummaryMockPaseo([
    {
      turnId: "turn-1",
      timestamp: "2026-11-29T08:00:01.000Z",
      item: { type: "assistant_message", text: "hang child test" },
    },
  ]);

  let result: Awaited<ReturnType<typeof summarizer.runOnce>> = null;
  try {
    result = await summarizer.runOnce(paseo, "main-real-kill");
  } finally {
    if (spawnedPid) {
      try {
        process.kill(spawnedPid, "SIGKILL");
      } catch {
        // 已退出忽略
      }
    }
  }

  assert.equal(result, null);
  assert.equal(summarizer.isRunning("main-real-kill"), false);
  assert.ok(spawnedPid && spawnedPid > 0);
  // 确认真实子进程已被系统彻底回收（process.kill(pid, 0) 抛 ESRCH）
  assert.throws(() => {
    process.kill(spawnedPid!, 0);
  });
  assert.equal(cleanedCalled, false); // pi runner 不走 grok cleanup，仅验证锁正常释放
});

test("CR P1-04 & P1-07: 摘要输入脱敏含空格引号凭据、清洗 DTO 反引号短 SHA，并兼容 grok structuredOutput+text", async () => {
  const capturedPrompts: string[] = [];
  let mode: "pi_backtick" | "grok_envelope" = "pi_backtick";
  let settings = sessionDockSettingsSchema.parse({ summaryEnabled: true, summaryRunner: "pi" });

  const summarizer = new SessionSummarizer({
    getSettings: () => settings,
    now: () => 1_796_000_000_000,
    spawnRunner: (_cmd, args, opts) => {
      capturedPrompts.push(opts.prompt ?? args[args.length - 1] ?? "");
      const handle = createMockChildProcess();
      queueMicrotask(() => {
        if (mode === "pi_backtick") {
          handle.emitSuccess(
            JSON.stringify({
              goal: "已完成 commit `e4a2778` 对应改造",
              progress_done: "核查 `a1b2c3d` 完成",
              progress_current: "补充单测",
              blocked: "无",
              review_findings: [
                { issue: "见 commit `dead123` 遗留问题", severity: "medium", fixed: false },
              ],
            }),
          );
        } else {
          // 原因：构造 grok CLI 真实 JSON 信封 { structuredOutput, text }；业务背景：验证 P1-07 非空四态解析；影响范围：parseAndSanitizeSummaryOutput。
          handle.emitSuccess(
            JSON.stringify({
              structuredOutput: {
                goal: "修复 session-dock P1 问题",
                progress_done: "完成 7 项源码修复",
                progress_current: "补充回归测试与真机验证",
                blocked: "无阻塞",
                review_findings: [],
              },
              text: "完成摘要",
            }),
          );
        }
      });
      return handle.child;
    },
  });

  const { paseo } = createSummaryMockPaseo([
    {
      turnId: "turn-1",
      timestamp: "2026-11-29T08:00:01.000Z",
      item: {
        type: "assistant_message",
        text: '测试连接 token="abc def" token=bare_secret_777',
      },
    },
  ]);

  const piDto = await summarizer.runOnce(paseo, "main-p1-04");
  assert.ok(piDto);
  assert.equal(capturedPrompts[0]!.includes("abc def"), false);
  assert.equal(capturedPrompts[0]!.includes("bare_secret_777"), false);
  assert.equal(piDto.goal?.includes("e4a2778"), false);
  assert.equal(piDto.progressDone?.includes("a1b2c3d"), false);
  assert.equal(piDto.reviewFindings[0]?.issue.includes("dead123"), false);

  mode = "grok_envelope";
  settings = sessionDockSettingsSchema.parse({ summaryEnabled: true, summaryRunner: "grok" });
  const grokDto = await summarizer.runOnce(paseo, "main-p1-07");
  assert.ok(grokDto);
  assert.equal(grokDto.runner, "grok");
  assert.equal(grokDto.goal, "修复 session-dock P1 问题");
  assert.equal(grokDto.progressDone, "完成 7 项源码修复");
  assert.equal(grokDto.progressCurrent, "补充回归测试与真机验证");
  assert.equal(grokDto.blocked, "无阻塞");
});

test("CR P1-05: 单长回合工具进展跨多周期自动推进水位，且运行中手动刷新在零增量下放锁重跑 2 次", async () => {
  let nowMs = 1_796_000_000_000;
  const settings = sessionDockSettingsSchema.parse({
    summaryEnabled: true,
    summaryRunner: "pi",
    summaryIntervalSec: 60,
  });

  const handles: MockSpawnHandle[] = [];
  let autoClose = true;
  let spawnCount = 0;

  const summarizer = new SessionSummarizer({
    getSettings: () => settings,
    now: () => nowMs,
    manualThrottleMs: 30_000,
    timeoutMs: 5_000,
    spawnRunner: () => {
      spawnCount += 1;
      const handle = createMockChildProcess();
      handles.push(handle);
      if (autoClose) {
        queueMicrotask(() => {
          handle.emitSuccess(
            JSON.stringify({
              goal: `阶段摘要 #${spawnCount}`,
              progress_current: `第 ${spawnCount} 轮`,
              review_findings: [],
            }),
          );
        });
      }
      return handle.child;
    },
  });

  const { paseo, setEntries } = createSummaryMockPaseo([
    {
      turnId: "turn-long",
      timestamp: "2026-11-29T08:00:01.000Z",
      item: {
        type: "tool_call",
        callId: "c1",
        name: "read",
        status: "running",
        error: null,
        detail: { type: "read", filePath: "a.ts" },
      },
    },
  ]);

  // ① 单长回合第 1 个周期：无 turn_after 也应通过时间线尾部签名触发第 1 次摘要
  await summarizer.maybeRunPeriodic(paseo, "main-long");
  assert.equal(spawnCount, 1);

  // 第 2 个周期（+60s）时间线无新进展 -> 跳过
  nowMs += 60_000;
  await summarizer.maybeRunPeriodic(paseo, "main-long");
  assert.equal(spawnCount, 1);

  // 第 3 个周期（+120s）长回合内工具推进（c1 完成并新增 c2）-> 签名变化推进水位并触发第 2 次摘要
  nowMs += 60_000;
  setEntries([
    {
      turnId: "turn-long",
      timestamp: "2026-11-29T08:00:01.000Z",
      item: {
        type: "tool_call",
        callId: "c1",
        name: "read",
        status: "completed",
        error: null,
        detail: { type: "read", filePath: "a.ts" },
      },
    },
    {
      turnId: "turn-long",
      timestamp: "2026-11-29T08:01:00.000Z",
      item: {
        type: "tool_call",
        callId: "c2",
        name: "shell",
        status: "running",
        error: null,
        detail: { type: "shell", command: "npm test" },
      },
    },
  ]);
  await summarizer.maybeRunPeriodic(paseo, "main-long");
  assert.equal(spawnCount, 2);

  // ② 运行中手动刷新（零新活动增量）：先发起第 1 次手动刷新并挂起，再过 30s 节流窗点手动刷新 -> 放锁后 runner 共启动 2 次
  const stubAutoSteer = {
    getAutoSteerInfo: async () => ({
      turnId: "turn-long",
      count: 0,
      maxPerTurn: 2,
      lastSteerAt: null,
      lastIssueKey: null,
    }),
  } as unknown as AutoSteerController;
  autoClose = false;
  const beforeManualCount = spawnCount;
  const firstManual = await summarizer.handleRefreshSummaryRpc(paseo, "main-manual-rerun", stubAutoSteer);
  assert.equal(firstManual.code, "OK");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(spawnCount - beforeManualCount, 1);

  // 过 30s 节流窗但无任何 noteActivity（零活动增量）再次点击手动刷新 -> 返回 ALREADY_RUNNING 并标记 pendingManualRerun
  nowMs += 30_000;
  const secondManual = await summarizer.handleRefreshSummaryRpc(paseo, "main-manual-rerun", stubAutoSteer);
  assert.equal(secondManual.code, "ALREADY_RUNNING");

  // 放开第 1 次运行 -> 放锁后按 manual 语义立即重跑第 2 次
  autoClose = true;
  handles.at(-1)!.emitSuccess(JSON.stringify({ goal: "R1", review_findings: [] }));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(spawnCount - beforeManualCount, 2, "运行中手动刷新即使零活动增量也必须在放锁后重跑第 2 次");
});
