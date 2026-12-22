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
  PI_MODEL_PROBE_CACHE_TTL_MS,
  SUMMARY_KILL_GRACE_MS,
  SUMMARY_TIMEOUT_MS,
  SessionSummarizer,
  parseAndSanitizeSummaryOutput,
  parsePiListModelsOutput,
  pickPreferredPiSummaryModel,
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
  LEGACY_PI_DEFAULT_SUMMARY_MODEL,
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

    const { paseo, setEntries } = createSummaryMockPaseo([
      {
        turnId: "turn-1",
        timestamp: "2026-11-29T08:00:01.000Z",
        item: { type: "assistant_message", text: "正在实现 session-dock 核心模块" },
      },
    ]);

    // ① 验证 pi 精确 argv（默认未配置显式模型且离线无探测时省略 --model，直接走 pi 全局默认）
    const piSummary = await summarizer.runOnce(paseo, "main-sum-1");
    assert.ok(piSummary);
    assert.equal(piSummary.runner, "pi");
    assert.equal(piSummary.model, "pi-default");
    const piCall = captured[0]!;
    assert.equal(piCall.command, "pi");
    assert.equal(piCall.args.includes("--model"), false);
    for (const flag of [
      "-p",
      "--thinking",
      "off",
      "--offline",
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
    assert.equal(grokCall.args.includes(LEGACY_PI_DEFAULT_SUMMARY_MODEL), false);

    // 验证临时目录和本次 grok 会话残留被精准删除，既有用户会话目录完好保留
    await assert.rejects(access(grokCall.cwd!));
    await assert.rejects(access(path.join(fakeGrokHome, "sessions", encodeURIComponent(grokCall.cwd!))));
    await access(path.join(existingSessionDir, "keep.txt"));
  } finally {
    await rm(fakeGrokHome, { recursive: true, force: true });
  }
});

test("Pi 模型迁移回归：兼容旧 magpie/group/normal、pi --list-models 探测与 TTL 缓存、模型不存在自动兜底并去重告警", async () => {
  const sampleListOutput = [
    "provider  model                     context  max-out  thinking  images",
    "auto      jev                       128K     16.4K    yes       no",
    "pcc       group/normal              128K     16.4K    no        no",
    "pcc       group/simple              128K     16.4K    no        no",
    "pcc       GLM-5.3-Flash             128K     16.4K    no        no",
  ].join("\n");
  const parsedModels = parsePiListModelsOutput(sampleListOutput);
  assert.deepEqual(parsedModels, ["auto/jev", "pcc/group/normal", "pcc/group/simple", "pcc/GLM-5.3-Flash"]);
  assert.equal(pickPreferredPiSummaryModel(parsedModels), "pcc/group/simple");
  assert.equal(pickPreferredPiSummaryModel(["auto/jev", "pcc/GLM-5.3-Flash"]), "pcc/GLM-5.3-Flash");
  assert.equal(pickPreferredPiSummaryModel([]), null);

  let nowMs = 1_796_000_000_000;
  let probeCalls = 0;
  const warnings: string[] = [];
  const capturedArgs: string[][] = [];
  let settings = sessionDockSettingsSchema.parse({
    summaryEnabled: true,
    summaryRunner: "pi",
    summaryModel: LEGACY_PI_DEFAULT_SUMMARY_MODEL,
  });

  const { paseo, setEntries } = createSummaryMockPaseo([
    {
      turnId: "turn-1",
      timestamp: "2026-11-29T08:00:01.000Z",
      item: { type: "assistant_message", text: "验证旧默认模型平滑迁移" },
    },
  ]);

  const summarizer = new SessionSummarizer({
    getSettings: () => settings,
    now: () => nowMs,
    logger: {
      info: () => {},
      warn: (msg: unknown) => warnings.push(String(msg)),
      error: () => {},
    },
    probePiModels: async () => {
      probeCalls += 1;
      return parsedModels;
    },
    spawnRunner: (_cmd, args) => {
      capturedArgs.push([...args]);
      const handle = createMockChildProcess();
      const modelIdx = args.indexOf("--model");
      const modelArg = modelIdx >= 0 ? args[modelIdx + 1] : null;
      queueMicrotask(() => {
        if (modelArg === "dead-provider/missing-model") {
          handle.emitFailure('Error: Model "dead-provider/missing-model" not found. Use --list-models to see available models.');
        } else {
          handle.emitSuccess(
            JSON.stringify({
              goal: "完成迁移验证",
              progress_done: "已切换可用模型",
              progress_current: "运行中",
              review_findings: [],
            }),
          );
        }
      });
      return handle.child;
    },
  });

  // 1) 历史遗留 magpie/group/normal 自动走探测，选中 pcc/group/simple，且缓存命中 TTL 内不重复探测
  const res1 = await summarizer.runOnce(paseo, "main-sum-1");
  assert.ok(res1);
  assert.equal(res1.model, "pcc/group/simple");
  assert.equal(probeCalls, 1);
  assert.equal(capturedArgs[0]?.includes(LEGACY_PI_DEFAULT_SUMMARY_MODEL), false);

  setEntries([
    {
      turnId: "turn-2",
      timestamp: "2026-11-29T08:01:01.000Z",
      item: { type: "assistant_message", text: "第二次执行应命中缓存" },
    },
  ]);
  nowMs += 60_000;
  const res2 = await summarizer.runOnce(paseo, "main-sum-1");
  assert.ok(res2);
  assert.equal(res2.model, "pcc/group/simple");
  assert.equal(probeCalls, 1, "TTL 内不得重复触发 --list-models 探测");

  // 2) TTL 过期后允许刷新探测；若用户显式配置了失效模型，命中 Model not found 时自动回退重试且告警去重
  nowMs += PI_MODEL_PROBE_CACHE_TTL_MS + 1000;
  settings = sessionDockSettingsSchema.parse({
    summaryEnabled: true,
    summaryRunner: "pi",
    summaryModel: "dead-provider/missing-model",
  });
  const res3 = await summarizer.runOnce(paseo, "main-sum-1");
  assert.ok(res3);
  assert.equal(res3.model, "pcc/group/simple");
  assert.equal(probeCalls, 2);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]!.includes("dead-provider/missing-model"));

  // 再次以同一失效配置触发（如手动重试），告警去重不重复刷屏
  const res4 = await summarizer.runOnce(paseo, "main-sum-1");
  assert.ok(res4);
  assert.equal(warnings.length, 1);
  summarizer.dispose();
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

  const { paseo, setEntries } = createSummaryMockPaseo([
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

  const { paseo, setEntries } = createSummaryMockPaseo([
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
  // 原因：模块 3 假阻塞清洗要求“无/无阻塞”类否定句在服务端归一为 undefined，不产生假红字阻塞；业务背景：消除假阻塞误报；影响范围：parseAndSanitizeSummaryOutput。
  assert.equal(piDto.blocked, undefined);
  assert.equal(grokDto.blocked, undefined);
});

// 原因：补充模块 3 服务端摘要解析单测，验证 blocked 为 null 或“未观察到明确阻塞”时被清洗，真实阻塞文案原样保留；业务背景：前后端统一假阻塞清洗；影响范围：tests/summarizer.test.ts。
test("模块3：summarizer 支持 blocked=null、过滤假阻塞否定句并保留真实阻塞", async () => {
  const settings = sessionDockSettingsSchema.parse({ summaryEnabled: true, summaryRunner: "pi" });
  const payloads = [
    JSON.stringify({
      goal: "推进 Gate 1",
      progress_current: "编辑 PRD",
      blocked: "未观察到明确阻塞；但 PRD 编辑尚未完成，工具仍在运行中",
      review_findings: [],
    }),
    JSON.stringify({
      goal: "推进 Gate 1",
      progress_current: "等待签字",
      blocked: null,
      review_findings: [],
    }),
    JSON.stringify({
      goal: "推进 Gate 1",
      progress_current: "等待签字",
      blocked: "等待用户正式批准 Gate 1 v0.4 基线",
      review_findings: [],
    }),
    JSON.stringify({
      goal: "推进部署",
      progress_current: "部署受阻",
      blocked: "暂无阻塞，但部署因权限不足失败，等待用户批准",
      review_findings: [],
    }),
    JSON.stringify({
      goal: "推进 PRD",
      progress_current: "编辑中",
      blocked: "未观察到明确阻塞；但 PRD 编辑尚未完成，正在对 docs/prd.md 执行 edit_file，尚未返回完成结果",
      review_findings: [],
    }),
  ];
  let idx = 0;

  const summarizer = new SessionSummarizer({
    getSettings: () => settings,
    now: () => 1_796_000_000_000,
    timeoutMs: 5_000,
    spawnRunner: () => {
      const handle = createMockChildProcess();
      const body = payloads[idx++]!;
      queueMicrotask(() => handle.emitSuccess(body));
      return handle.child;
    },
  });

  const { paseo, setEntries } = createSummaryMockPaseo([
    {
      turnId: "turn-1",
      timestamp: "2026-11-29T08:00:01.000Z",
      item: { type: "assistant_message", text: "正在整理 Gate 1 文档" },
    },
  ]);

  const dtoFalseBlocked = await summarizer.runOnce(paseo, "main-block-1");
  assert.equal(dtoFalseBlocked?.blocked, undefined);

  const dtoNullBlocked = await summarizer.runOnce(paseo, "main-block-2");
  assert.equal(dtoNullBlocked?.blocked, undefined);

  const dtoRealBlocked = await summarizer.runOnce(paseo, "main-block-3");
  assert.equal(dtoRealBlocked?.blocked, "等待用户正式批准 Gate 1 v0.4 基线");

  // 原因：覆盖 CR P1-4 摘要解析路径：否定前缀后半句含真实阻塞时保留真实阻塞，纯工具运行中过程描述仍清洗为 undefined；业务背景：闭合 CR P1-4；影响范围：tests/summarizer.test.ts。
  const dtoMixedRealBlocked = await summarizer.runOnce(paseo, "main-block-4");
  assert.equal(dtoMixedRealBlocked?.blocked, "部署因权限不足失败，等待用户批准");

  const dtoRunningExcuse = await summarizer.runOnce(paseo, "main-block-5");
  assert.equal(dtoRunningExcuse?.blocked, undefined);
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

// 原因：新增子 Agent 摘要准入、周期刷新与手动刷新 TDD 用例；业务背景：支持合格子 Agent 跑小模型进度摘要并拒绝不合格子 Agent；影响范围：server/summarizer.ts。
test("子 Agent 摘要准入：合格子 Agent 支持周期/手动摘要，不合格父会话及 helper/background/internal 被拒绝", async () => {
  let nowMs = 1_796_000_050_000;
  let spawnCount = 0;

  const entries: AutoSteerTimelineEntryLike[] = [
    {
      turnId: "turn-sub-1",
      timestamp: "2026-11-29T08:00:01.000Z",
      item: { type: "assistant_message", text: "子任务正在实现服务端校验" },
    },
  ];
  const agentMap: Record<string, AutoSteerAgentSnapshotLike> = {
    "main-parent": {
      id: "main-parent",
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
      activeTurn: { turnId: "turn-m", startedAt: "2026-11-29T08:00:00.000Z" },
      updatedAt: "2026-11-29T08:00:05.000Z",
    },
    "child-eligible": {
      id: "child-eligible",
      workspaceId: "ws-1",
      provider: "agy",
      status: "running",
      parentAgentId: "main-parent",
      labels: {},
      metadata: {},
      background: false,
      internal: false,
      archivedAt: null,
      pendingPermissions: [],
      activeTurn: { turnId: "turn-sub-1", startedAt: "2026-11-29T08:00:00.000Z" },
      updatedAt: "2026-11-29T08:00:05.000Z",
    },
    "bg-parent": {
      id: "bg-parent",
      workspaceId: "ws-1",
      provider: "agy",
      status: "running",
      parentAgentId: null,
      background: true,
      internal: false,
      archivedAt: null,
      pendingPermissions: [],
      updatedAt: "2026-11-29T08:00:05.000Z",
    },
    "child-bad-parent": {
      id: "child-bad-parent",
      workspaceId: "ws-1",
      provider: "agy",
      status: "running",
      parentAgentId: "bg-parent",
      background: false,
      internal: false,
      archivedAt: null,
      pendingPermissions: [],
      updatedAt: "2026-11-29T08:00:05.000Z",
    },
    "child-helper": {
      id: "child-helper",
      workspaceId: "ws-1",
      provider: "agy",
      status: "running",
      parentAgentId: "main-parent",
      title: "[Handoff Writer] sync",
      background: false,
      internal: false,
      archivedAt: null,
      pendingPermissions: [],
      updatedAt: "2026-11-29T08:00:05.000Z",
    },
    "child-bg": {
      id: "child-bg",
      workspaceId: "ws-1",
      provider: "agy",
      status: "running",
      parentAgentId: "main-parent",
      background: true,
      internal: false,
      archivedAt: null,
      pendingPermissions: [],
      updatedAt: "2026-11-29T08:00:05.000Z",
    },
    "child-internal": {
      id: "child-internal",
      workspaceId: "ws-1",
      provider: "agy",
      status: "running",
      parentAgentId: "main-parent",
      background: false,
      internal: true,
      archivedAt: null,
      pendingPermissions: [],
      updatedAt: "2026-11-29T08:00:05.000Z",
    },
  };

  const paseo: AutoSteerPaseoLike = {
    agents: {
      ref(id: string) {
        const snap = agentMap[id] ?? null;
        return {
          get archivedAt() {
            return snap?.archivedAt ?? null;
          },
          get activeTurn() {
            return snap?.activeTurn ?? null;
          },
          current() {
            return snap;
          },
          async refresh() {
            return snap ? { agent: snap } : null;
          },
          timeline: {
            async refetch() {
              return { entries };
            },
          },
          async send() {},
        };
      },
    },
  };

  const summarizer = new SessionSummarizer({
    getSettings: () => sessionDockSettingsSchema.parse({ summaryEnabled: true, summaryIntervalSec: 60 }),
    now: () => nowMs,
    spawnRunner: () => {
      spawnCount += 1;
      const mockChild = createMockChildProcess();
      queueMicrotask(() => {
        mockChild.emitSuccess(JSON.stringify({ goal: "子任务进度完成", progress_current: "校验通过", review_findings: [] }));
      });
      return mockChild.child;
    },
  });

  const stubAutoSteer = {
    getAutoSteerInfo: async () => ({
      turnId: "turn-sub-1",
      count: 0,
      maxPerTurn: 2,
      lastSteerAt: null,
      lastIssueKey: null,
    }),
  } as unknown as AutoSteerController;

  // ① 合格子 Agent 周期摘要成功落槽
  await summarizer.maybeRunPeriodic(paseo, "child-eligible");
  assert.equal(spawnCount, 1);
  assert.equal(summarizer.getSummary("child-eligible")?.goal, "子任务进度完成");
  assert.equal(summarizer.getSummary("main-parent"), null);

  // ② 合格子 Agent 手动刷新（避开周期节流后）返回 OK
  nowMs += 35_000;
  const refreshOk = await summarizer.handleRefreshSummaryRpc(paseo, "child-eligible", stubAutoSteer);
  assert.equal(refreshOk.ok, true);
  assert.equal(refreshOk.code, "OK");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(spawnCount, 2);

  // ③ 不合格父会话 / helper / background / internal 子 Agent 均被拒绝且不触发 spawn
  for (const badId of ["child-bad-parent", "child-helper", "child-bg", "child-internal"]) {
    await summarizer.maybeRunPeriodic(paseo, badId);
    const rpcRes = await summarizer.handleRefreshSummaryRpc(paseo, badId, stubAutoSteer);
    assert.equal(rpcRes.ok, false);
    assert.equal(rpcRes.code, "INVALID_TARGET");
  }
  assert.equal(spawnCount, 2);
});

// 原因：补充 P1-4 TDD 用例，验证默认全局并发上限 2、8 个活跃主/子 Agent 自动排队出队与 isRunning/summaryRunning 语义；业务背景：防止多子 Agent 并发拉起外部 CLI 压垮宿主；影响范围：server/summarizer.ts。
test("P1-4 (1/3): 8 个活跃主/子 Agent 同时触发摘要时受默认全局并发上限 2 约束并依次出队执行", async () => {
  let nowMs = 1_796_000_200_000;
  const agentIds = ["main-0", "sub-1", "sub-2", "sub-3", "sub-4", "sub-5", "sub-6", "sub-7"];
  const agentMap: Record<string, AutoSteerAgentSnapshotLike> = {};
  const entriesByAgent: Record<string, AutoSteerTimelineEntryLike[]> = {};

  for (const id of agentIds) {
    agentMap[id] = {
      id,
      workspaceId: "ws-1",
      provider: "agy",
      status: "running",
      parentAgentId: id === "main-0" ? null : "main-0",
      labels: {},
      metadata: {},
      background: false,
      internal: false,
      archivedAt: null,
      pendingPermissions: [],
      activeTurn: { turnId: `turn-${id}`, startedAt: "2026-11-29T08:00:00.000Z" },
      updatedAt: "2026-11-29T08:00:10.000Z",
    };
    entriesByAgent[id] = [
      {
        turnId: `turn-${id}`,
        timestamp: "2026-11-29T08:00:01.000Z",
        item: { type: "assistant_message", text: `AGENT_MARKER:${id}` },
      },
    ];
  }

  const paseo: AutoSteerPaseoLike = {
    agents: {
      ref(id: string) {
        const snap = agentMap[id] ?? null;
        return {
          get archivedAt() {
            return snap?.archivedAt ?? null;
          },
          get activeTurn() {
            return snap?.activeTurn ?? null;
          },
          current() {
            return snap;
          },
          async refresh() {
            return snap ? { agent: snap } : null;
          },
          timeline: {
            async refetch() {
              return { entries: entriesByAgent[id] ?? [] };
            },
          },
          async send() {},
        };
      },
    },
  };

  let inFlight = 0;
  let maxConcurrent = 0;
  const startedIds: string[] = [];
  const activeHandles: Array<{ agentId: string; handle: MockSpawnHandle }> = [];

  const summarizer = new SessionSummarizer({
    getSettings: () => sessionDockSettingsSchema.parse({ summaryEnabled: true, summaryRunner: "pi" }),
    now: () => nowMs,
    timeoutMs: 10_000,
    spawnRunner: (_cmd, args, opts) => {
      const prompt = opts.prompt ?? args[args.length - 1] ?? "";
      const match = /AGENT_MARKER:([a-z0-9-]+)/.exec(prompt);
      const targetId = match?.[1] ?? "unknown";
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      startedIds.push(targetId);

      const handle = createMockChildProcess();
      handle.child.once("close", () => {
        inFlight -= 1;
      });
      activeHandles.push({ agentId: targetId, handle });
      return handle.child;
    },
  });

  // 同时触发 8 个活跃主/子 Agent 摘要
  const runs = agentIds.map((id) => summarizer.runOnce(paseo, id));
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(maxConcurrent, 2, "默认全局并发上限必须为 2");
  assert.equal(inFlight, 2, "同时只能有 2 个外部 Runner 在跑");
  assert.equal(startedIds.length, 2, "其余 6 个必须进入队列等待");
  for (const id of agentIds) {
    assert.equal(summarizer.isRunning(id), true, `${id} 在运行中或排队中应保持 isRunning=true`);
  }

  // 在并发满时对已排队/运行中的 sub-3 调用手动刷新 RPC：应返回 ALREADY_RUNNING 且 summaryRunning=true
  const stubAutoSteer = {
    getAutoSteerInfo: async () => ({
      turnId: "turn-sub-3",
      count: 0,
      maxPerTurn: 2,
      lastSteerAt: null,
      lastIssueKey: null,
    }),
  } as unknown as AutoSteerController;
  const queuedRpc = await summarizer.handleRefreshSummaryRpc(paseo, "sub-3", stubAutoSteer);
  assert.equal(queuedRpc.code, "ALREADY_RUNNING");
  assert.equal(queuedRpc.state?.summaryRunning, true);

  // 逐个完成当前在跑子进程，驱动队列全部排空
  while (activeHandles.length > 0) {
    const next = activeHandles.shift()!;
    next.handle.emitSuccess(JSON.stringify({ goal: `完成:${next.agentId}`, review_findings: [] }));
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(maxConcurrent <= 2, "出队拉起过程中并发数绝不能超过 2");
  }

  const results = await Promise.all(runs);
  assert.equal(maxConcurrent, 2);
  assert.equal(inFlight, 0);
  assert.equal(startedIds.length, 8);
  assert.equal(new Set(startedIds).size, 8);
  for (let i = 0; i < agentIds.length; i += 1) {
    const id = agentIds[i]!;
    assert.equal(summarizer.isRunning(id), false, `${id} 完成后 isRunning 必须恢复 false`);
    assert.equal(results[i]?.goal, `完成:${id}`);
  }
});

// 原因：补充 P1-4 TDD 用例，验证并发满时同 Agent 多次触发合并为单次排队且保留高优先级原因（manual > turn_after > periodic），并验证取消清理队列占位；业务背景：避免同槽重复排队与低优先级覆盖高优先级；影响范围：server/summarizer.ts。
test("P1-4 (2/3): 同 Agent 排队期间多次触发合并为单次并保留高优先级原因，取消后清理排队占位", async () => {
  const agentMap: Record<string, AutoSteerAgentSnapshotLike> = {
    "a-holder": {
      id: "a-holder",
      workspaceId: "ws-1",
      provider: "agy",
      status: "running",
      parentAgentId: null,
      background: false,
      internal: false,
      archivedAt: null,
      pendingPermissions: [],
      activeTurn: { turnId: "t-hold", startedAt: "2026-11-29T08:00:00.000Z" },
      updatedAt: "2026-11-29T08:00:10.000Z",
    },
    "a-turn-merge": {
      id: "a-turn-merge",
      workspaceId: "ws-1",
      provider: "agy",
      status: "running",
      parentAgentId: "a-holder",
      background: false,
      internal: false,
      archivedAt: null,
      pendingPermissions: [],
      activeTurn: { turnId: "t-new", startedAt: "2026-11-29T08:00:00.000Z" },
      updatedAt: "2026-11-29T08:00:10.000Z",
    },
    "a-manual-merge": {
      id: "a-manual-merge",
      workspaceId: "ws-1",
      provider: "agy",
      status: "running",
      parentAgentId: "a-holder",
      background: false,
      internal: false,
      archivedAt: null,
      pendingPermissions: [],
      activeTurn: { turnId: "t-man", startedAt: "2026-11-29T08:00:00.000Z" },
      updatedAt: "2026-11-29T08:00:10.000Z",
    },
    "a-cancel": {
      id: "a-cancel",
      workspaceId: "ws-1",
      provider: "agy",
      status: "running",
      parentAgentId: "a-holder",
      background: false,
      internal: false,
      archivedAt: null,
      pendingPermissions: [],
      activeTurn: { turnId: "t-can", startedAt: "2026-11-29T08:00:00.000Z" },
      updatedAt: "2026-11-29T08:00:10.000Z",
    },
  };

  const entriesMap: Record<string, AutoSteerTimelineEntryLike[]> = {
    "a-holder": [
      { turnId: "t-hold", timestamp: "2026-11-29T08:00:01.000Z", item: { type: "assistant_message", text: "HOLDER_PROMPT" } },
    ],
    "a-turn-merge": [
      { turnId: "t-old", timestamp: "2026-11-29T08:00:01.000Z", item: { type: "assistant_message", text: "OLD_TURN_ONLY" } },
      { turnId: "t-new", timestamp: "2026-11-29T08:00:02.000Z", item: { type: "assistant_message", text: "NEW_TURN_ONLY" } },
    ],
    "a-manual-merge": [
      { turnId: "t-man", timestamp: "2026-11-29T08:00:01.000Z", item: { type: "assistant_message", text: "MANUAL_MERGE_BODY" } },
    ],
    "a-cancel": [
      { turnId: "t-can", timestamp: "2026-11-29T08:00:01.000Z", item: { type: "assistant_message", text: "SHOULD_NOT_SPAWN" } },
    ],
  };

  const paseo: AutoSteerPaseoLike = {
    agents: {
      ref(id: string) {
        return {
          get archivedAt() {
            return agentMap[id]?.archivedAt ?? null;
          },
          get activeTurn() {
            return agentMap[id]?.activeTurn ?? null;
          },
          current() {
            return agentMap[id] ?? null;
          },
          async refresh() {
            const snap = agentMap[id];
            return snap ? { agent: snap } : null;
          },
          timeline: {
            async refetch() {
              return { entries: entriesMap[id] ?? [] };
            },
          },
          async send() {},
        };
      },
    },
  };

  const spawnedPrompts: string[] = [];
  const handles: MockSpawnHandle[] = [];
  const summarizer = new SessionSummarizer({
    maxConcurrentRuns: 1,
    getSettings: () => sessionDockSettingsSchema.parse({ summaryEnabled: true, summaryRunner: "pi" }),
    spawnRunner: (_cmd, args, opts) => {
      const prompt = opts.prompt ?? args[args.length - 1] ?? "";
      spawnedPrompts.push(prompt);
      const handle = createMockChildProcess();
      handles.push(handle);
      return handle.child;
    },
  });

  // ① 占满 maxConcurrentRuns=1
  const holdRun = summarizer.runOnce(paseo, "a-holder");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(handles.length, 1);

  // ② a-turn-merge 依次触发 periodic -> turn_after(t-old) -> periodic(不能降级) -> turn_after(t-new)
  summarizer.noteActivity("a-turn-merge");
  const p1 = summarizer.scheduleSummary(paseo, "a-turn-merge", "periodic");
  const p2 = summarizer.scheduleSummary(paseo, "a-turn-merge", "turn_after", "t-old");
  const p3 = summarizer.scheduleSummary(paseo, "a-turn-merge", "periodic");
  const p4 = summarizer.scheduleSummary(paseo, "a-turn-merge", "turn_after", "t-new");

  // ③ a-manual-merge 依次触发 periodic -> turn_after -> manual -> periodic，期间切为 idle 验证保留了 manual 优先级不会被 periodic running 校验跳过
  summarizer.noteActivity("a-manual-merge");
  const m1 = summarizer.scheduleSummary(paseo, "a-manual-merge", "periodic");
  const m2 = summarizer.scheduleSummary(paseo, "a-manual-merge", "turn_after", "t-man");
  const m3 = summarizer.scheduleSummary(paseo, "a-manual-merge", "manual");
  const m4 = summarizer.scheduleSummary(paseo, "a-manual-merge", "periodic");
  agentMap["a-manual-merge"] = { ...agentMap["a-manual-merge"]!, status: "idle", activeTurn: null };

  // ④ a-cancel 排队后在执行前被归档取消，应立即解除排队且不挂死 Promise
  const c1 = summarizer.scheduleSummary(paseo, "a-cancel", "manual");
  assert.equal(summarizer.isRunning("a-cancel"), true);
  summarizer.cancelAgentSummary("a-cancel", { archived: true });
  assert.equal(summarizer.isRunning("a-cancel"), false);
  await c1;

  // 释放 holder -> 依次出队 a-turn-merge（1 次，仅 t-new）和 a-manual-merge（1 次，按 manual 放行）
  handles[0]!.emitSuccess(JSON.stringify({ goal: "H", review_findings: [] }));
  await holdRun;
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(handles.length, 2, "a-turn-merge 应出队拉起 1 次");
  handles[1]!.emitSuccess(JSON.stringify({ goal: "TM", review_findings: [] }));
  await Promise.all([p1, p2, p3, p4]);
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(handles.length, 3, "a-manual-merge 应合并为 1 次出队，且 a-cancel 不得执行");
  handles[2]!.emitSuccess(JSON.stringify({ goal: "MM", review_findings: [] }));
  await Promise.all([m1, m2, m3, m4]);

  assert.equal(spawnedPrompts.length, 3);
  assert.equal(spawnedPrompts[1]!.includes("NEW_TURN_ONLY"), true);
  assert.equal(spawnedPrompts[1]!.includes("OLD_TURN_ONLY"), false);
  assert.equal(spawnedPrompts[2]!.includes("MANUAL_MERGE_BODY"), true);
});

// 原因：补充 P1-4 TDD 用例，验证 idle 子 Agent 有 pendingActivity 不被 maybeRunPeriodic 拉起、periodic 执行前 refresh 非 running 跳过、handleTurnEnded 按 (agentId, turnId) 去重及无 turnId 退化节流防抖；业务背景：闭合巡检误扫 idle 子 Agent 与重复回合结束摘要漏洞；影响范围：server/summarizer.ts。
test("P1-4 (3/3): idle 子 Agent 有 pendingActivity 不触发周期摘要，且 handleTurnEnded 按回合去重及无 turnId 退化节流", async () => {
  let nowMs = 1_796_000_300_000;
  let spawnCount = 0;

  const agentMap: Record<string, AutoSteerAgentSnapshotLike> = {
    "main-p": {
      id: "main-p",
      workspaceId: "ws-1",
      provider: "agy",
      status: "idle",
      parentAgentId: null,
      background: false,
      internal: false,
      archivedAt: null,
      pendingPermissions: [],
      updatedAt: "2026-11-29T08:00:05.000Z",
    },
    "child-idle": {
      id: "child-idle",
      workspaceId: "ws-1",
      provider: "agy",
      status: "idle",
      parentAgentId: "main-p",
      background: false,
      internal: false,
      archivedAt: null,
      pendingPermissions: [],
      activeTurn: null,
      updatedAt: "2026-11-29T08:00:05.000Z",
    },
    "child-flip": {
      id: "child-flip",
      workspaceId: "ws-1",
      provider: "agy",
      status: "running",
      parentAgentId: "main-p",
      background: false,
      internal: false,
      archivedAt: null,
      pendingPermissions: [],
      activeTurn: { turnId: "t-flip", startedAt: "2026-11-29T08:00:00.000Z" },
      updatedAt: "2026-11-29T08:00:05.000Z",
    },
    "child-turn": {
      id: "child-turn",
      workspaceId: "ws-1",
      provider: "agy",
      status: "idle",
      parentAgentId: "main-p",
      background: false,
      internal: false,
      archivedAt: null,
      pendingPermissions: [],
      activeTurn: null,
      updatedAt: "2026-11-29T08:00:05.000Z",
    },
  };

  let flipRefreshCalls = 0;
  const entriesByAgent: Record<string, AutoSteerTimelineEntryLike[]> = {
    "child-idle": [
      { turnId: "t-idle", timestamp: "2026-11-29T08:00:01.000Z", item: { type: "assistant_message", text: "IDLE_ACTIVITY" } },
    ],
    "child-flip": [
      { turnId: "t-flip", timestamp: "2026-11-29T08:00:01.000Z", item: { type: "assistant_message", text: "FLIP_ACTIVITY" } },
    ],
    "child-turn": [
      { turnId: "t-dup", timestamp: "2026-11-29T08:00:01.000Z", item: { type: "assistant_message", text: "TURN_DUP_MSG" } },
      { turnId: "t-next", timestamp: "2026-11-29T08:00:03.000Z", item: { type: "assistant_message", text: "TURN_NEXT_MSG" } },
    ],
  };

  const paseo: AutoSteerPaseoLike = {
    agents: {
      ref(id: string) {
        return {
          get archivedAt() {
            return agentMap[id]?.archivedAt ?? null;
          },
          get activeTurn() {
            return agentMap[id]?.activeTurn ?? null;
          },
          current() {
            return agentMap[id] ?? null;
          },
          async refresh() {
            if (id === "child-flip") {
              flipRefreshCalls += 1;
              // maybeRunPeriodic 首次检查为 running，真正执行周期摘要前 refresh 已转为 idle
              const status: AutoSteerAgentSnapshotLike["status"] = flipRefreshCalls === 1 ? "running" : "idle";
              const snap: AutoSteerAgentSnapshotLike = {
                ...agentMap[id]!,
                status,
                activeTurn: status === "running" ? agentMap[id]!.activeTurn : null,
              };
              agentMap[id] = snap;
              return { agent: snap };
            }
            const snap = agentMap[id];
            return snap ? { agent: snap } : null;
          },
          timeline: {
            async refetch() {
              return { entries: entriesByAgent[id] ?? [] };
            },
          },
          async send() {},
        };
      },
    },
  };

  const summarizer = new SessionSummarizer({
    getSettings: () => sessionDockSettingsSchema.parse({ summaryEnabled: true, summaryIntervalSec: 60 }),
    now: () => nowMs,
    turnDebounceMs: 15,
    manualThrottleMs: 30_000,
    spawnRunner: () => {
      spawnCount += 1;
      const handle = createMockChildProcess();
      queueMicrotask(() => {
        handle.emitSuccess(JSON.stringify({ goal: `G-${spawnCount}`, review_findings: [] }));
      });
      return handle.child;
    },
  });

  // ① idle 子 Agent 即使已有 pendingActivity（noteActivity > 0）也不得被 maybeRunPeriodic 拉起
  summarizer.noteActivity("child-idle");
  summarizer.noteActivity("child-idle");
  await summarizer.maybeRunPeriodic(paseo, "child-idle");
  assert.equal(spawnCount, 0, "idle 子 Agent 有 pendingActivity 时 maybeRunPeriodic 不得启动 Runner");

  // ② periodic 执行前 refresh 发现已切为 idle 时必须跳过启动 Runner
  summarizer.noteActivity("child-flip");
  await summarizer.maybeRunPeriodic(paseo, "child-flip");
  assert.equal(spawnCount, 0, "periodic 执行前 refresh 若非 running 必须跳过");

  // ③ handleTurnEnded 对同一 (agentId, turnId) 反复触发仅执行 1 次，换新 turnId 可再次执行
  summarizer.handleTurnEnded(paseo, "child-turn", "t-dup");
  summarizer.handleTurnEnded(paseo, "child-turn", "t-dup");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(spawnCount, 1, "同回合防抖窗内重复 turn.after 只执行 1 次");

  summarizer.handleTurnEnded(paseo, "child-turn", "t-dup");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(spawnCount, 1, "同回合完成后再次收到 turn.after 不得重复拉起外部 CLI");

  summarizer.handleTurnEnded(paseo, "child-turn", "t-next");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(spawnCount, 2, "新回合 turnId 应正常触发结束摘要");

  // ④ 无 turnId 时退化使用节流窗口防抖：窗口内只触发 1 次，超窗口后可再次触发
  summarizer.handleTurnEnded(paseo, "child-turn", null);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(spawnCount, 3);

  nowMs += 5_000;
  summarizer.handleTurnEnded(paseo, "child-turn", undefined);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(spawnCount, 3, "无 turnId 在节流窗口内不得重复拉起");

  nowMs += 30_000;
  summarizer.handleTurnEnded(paseo, "child-turn", "");
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(spawnCount, 4, "无 turnId 超出节流窗口后应允许再次触发");
});

test("CR P1-4 残留: 同一 Agent 依次完成 turn-A、turn-B 结束摘要后乱序重投 turn-A 与重复投递 turn-B 均跳过，不覆盖 turn-B 摘要", async () => {
  const executedTurns: string[] = [];
  const entriesByTurn: Record<string, AutoSteerTimelineEntryLike[]> = {
    "turn-A": [
      {
        turnId: "turn-A",
        timestamp: "2026-11-29T08:00:01.000Z",
        item: { type: "assistant_message", text: "TURN_A_ONLY_MARKER" },
      },
    ],
    "turn-B": [
      {
        turnId: "turn-B",
        timestamp: "2026-11-29T08:01:01.000Z",
        item: { type: "assistant_message", text: "TURN_B_ONLY_MARKER" },
      },
    ],
  };
  let currentEntries: AutoSteerTimelineEntryLike[] = [
    ...entriesByTurn["turn-A"]!,
    ...entriesByTurn["turn-B"]!,
  ];

  // 原因：在 TDD RED 阶段精准复现 turn-A -> turn-B 结束后乱序重投 turn-A 导致 Runner 执行 A、B、A 并用旧摘要覆盖 B 的问题；业务背景：CR P1-4 残留收口；影响范围：summarizer.ts。
  const agentSnap: AutoSteerAgentSnapshotLike = {
    id: "agent-replay",
    workspaceId: "ws-1",
    provider: "agy",
    status: "idle",
    parentAgentId: null,
    background: false,
    internal: false,
    archivedAt: null,
    pendingPermissions: [],
    activeTurn: null,
    updatedAt: "2026-11-29T08:01:05.000Z",
  };
  const paseo: AutoSteerPaseoLike = {
    agents: {
      ref(id: string) {
        return {
          get archivedAt() {
            return agentSnap.archivedAt ?? null;
          },
          get activeTurn() {
            return agentSnap.activeTurn ?? null;
          },
          async refresh() {
            return id === "agent-replay" ? { agent: agentSnap } : null;
          },
          current() {
            return id === "agent-replay" ? agentSnap : null;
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

  const summarizer = new SessionSummarizer({
    getSettings: () => sessionDockSettingsSchema.parse({ summaryEnabled: true }),
    turnDebounceMs: 10,
    spawnRunner: (_command, _args, options) => {
      const prompt = options.prompt ?? "";
      const turnTag = prompt.includes("TURN_A_ONLY_MARKER")
        ? "turn-A"
        : prompt.includes("TURN_B_ONLY_MARKER")
          ? "turn-B"
          : "unknown";
      executedTurns.push(turnTag);
      const handle = createMockChildProcess();
      queueMicrotask(() => {
        handle.emitSuccess(JSON.stringify({ goal: `Summary:${turnTag}`, review_findings: [] }));
      });
      return handle.child;
    },
  });

  try {
    summarizer.handleTurnEnded(paseo, "agent-replay", "turn-A");
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(executedTurns, ["turn-A"]);
    assert.equal(summarizer.getSummary("agent-replay")?.goal, "Summary:turn-A");

    summarizer.handleTurnEnded(paseo, "agent-replay", "turn-B");
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(executedTurns, ["turn-A", "turn-B"]);
    assert.equal(summarizer.getSummary("agent-replay")?.goal, "Summary:turn-B");

    // 乱序重投已完成的旧回合 turn-A 与重复投递 turn-B：必须均被拦截，不覆写 turn-B 摘要
    summarizer.handleTurnEnded(paseo, "agent-replay", "turn-A");
    await new Promise((r) => setTimeout(r, 40));
    summarizer.handleTurnEnded(paseo, "agent-replay", "turn-B");
    await new Promise((r) => setTimeout(r, 40));

    assert.deepEqual(executedTurns, ["turn-A", "turn-B"]);
    assert.equal(summarizer.getSummary("agent-replay")?.goal, "Summary:turn-B");
  } finally {
    summarizer.dispose();
  }
});

test("parseAndSanitizeSummaryOutput 兼容围栏/说明文本混合输出并安全降级纯文本摘要，空输出仍抛错", () => {
  const fencedWithChatter = [
    "以下为本次会话进度总结：",
    "```json",
    JSON.stringify({
      goal: "修复摘要解析容错",
      progress_done: "补充代码块提取",
      progress_current: "验证单测",
      blocked: null,
      review_findings: [],
    }),
    "```",
    "如需更多细节请告知 {ignored}",
  ].join("\n");

  const parsedFenced = parseAndSanitizeSummaryOutput(fencedWithChatter, "pi", "pcc/GLM-5-Turbo", 1_796_000_000_000);
  assert.equal(parsedFenced.goal, "修复摘要解析容错");
  assert.equal(parsedFenced.progressDone, "补充代码块提取");
  assert.equal(parsedFenced.progressCurrent, "验证单测");

  const plainText = "已完成接口边界校验与单测补充，正在等待回归结果。".repeat(20);
  const degraded = parseAndSanitizeSummaryOutput(plainText, "grok", "grok-3-mini", 1_796_000_000_000);
  assert.ok(degraded.progressCurrent && degraded.progressCurrent.length <= 400);
  assert.equal(degraded.reviewFindings.length, 0);

  assert.throws(() => parseAndSanitizeSummaryOutput("   \n  ", "pi", "pcc/GLM-5-Turbo", 1_796_000_000_000));
  assert.throws(
    () => parseAndSanitizeSummaryOutput(JSON.stringify({ goal: 123 }), "pi", "pcc/GLM-5-Turbo", 1_796_000_000_000),
    (err: unknown) => err instanceof Error && err.name === "ZodError",
  );
});

// 原因：新增超时/失败指数退避 TDD 用例；业务背景：验证连续失败按 1m->2m->4m->8m->10m 封顶退避、退避期内 maybeRunPeriodic/scheduleSummary/pendingRerun 不重复拉起，且手动刷新不被失败退避阻断并在成功后清零失败计数；影响范围：server/summarizer.ts。
test("故障修复 (1/2): 连续超时/失败触发 1m->10m 指数退避，退避期拦截自动重跑，手动刷新按节流放行并成功清零", async () => {
  // 原因：使用可控逻辑时钟精确验证 1m/2m/4m/8m/10m 退避边界与 30s 手动节流窗口；业务背景：消除时间抖动；影响范围：本单测。
  let nowMs = 1_796_001_000_000;
  // 原因：统计每次 spawnRunner 调用并支持按场景切换超时、失败、解析异常或成功；业务背景：覆盖返回 null 与 catch 异常两条退避路径；影响范围：本单测。
  let spawnCount = 0;
  let nextMode: "fail" | "timeout" | "invalid_json" | "success" = "fail";
  const pendingHandles: MockSpawnHandle[] = [];
  const scheduledLongTimers: Array<{ delay: number; fn: () => void; cancelled: boolean }> = [];

  // 原因：构造开启摘要且周期为 60s 的配置；业务背景：确保 maybeRunPeriodic 仅受退避而非大周期掩盖；影响范围：本单测。
  const settings = sessionDockSettingsSchema.parse({
    summaryEnabled: true,
    summaryRunner: "pi",
    summaryIntervalSec: 60,
  });

  // 原因：初始化带短超时与可观测定时器的 SessionSummarizer；业务背景：在毫秒级复现超时与 pendingRerun；影响范围：SessionSummarizer。
  const summarizer = new SessionSummarizer({
    getSettings: () => settings,
    now: () => nowMs,
    timeoutMs: 40,
    killGraceMs: 20,
    manualThrottleMs: 30_000,
    setTimeoutFn: (fn, ms) => {
      if (ms <= 200) {
        return setTimeout(fn, ms);
      }
      const entry = { delay: ms, fn, cancelled: false };
      scheduledLongTimers.push(entry);
      return entry;
    },
    clearTimeoutFn: (handle) => {
      if (handle && typeof handle === "object" && "cancelled" in handle) {
        (handle as { cancelled: boolean }).cancelled = true;
      } else {
        clearTimeout(handle as NodeJS.Timeout);
      }
    },
    spawnRunner: () => {
      spawnCount += 1;
      const handle = createMockChildProcess();
      pendingHandles.push(handle);
      if (nextMode === "fail") {
        queueMicrotask(() => handle.emitFailure("runner failed", 1));
      } else if (nextMode === "invalid_json") {
        // 原因：模拟 Runner 退出码为 0 但输出非法 JSON 触发 catch 异常路径；业务背景：验证异常路径同样计入连续失败退避；影响范围：startSlotExecution。
        queueMicrotask(() => handle.emitSuccess("not-valid-json"));
      } else if (nextMode === "timeout") {
        // 原因：模拟超时收到 SIGTERM 后关闭，触发 executeRunner 返回 null；业务背景：验证超时路径同样计入指数退避；影响范围：本单测。
        const origKill = handle.child.kill.bind(handle.child);
        handle.child.kill = (sig?: NodeJS.Signals | number) => {
          const ok = origKill(sig);
          queueMicrotask(() => handle.emitClose(null, "SIGTERM"));
          return ok;
        };
      } else {
        queueMicrotask(() =>
          handle.emitSuccess(JSON.stringify({ goal: "恢复成功", progress_current: "完成", review_findings: [] })),
        );
      }
      return handle.child;
    },
  });

  // 原因：构造运行中主会话与有效时间线；业务背景：满足 maybeRunPeriodic 与 scheduleSummary 准入；影响范围：本单测。
  const { paseo, setEntries } = createSummaryMockPaseo([
    {
      turnId: "turn-backoff",
      timestamp: "2026-11-30T08:00:01.000Z",
      item: { type: "assistant_message", text: "正在排查退避逻辑" },
    },
  ]);

  try {
    // ① 第 1 次超时且运行中产生新活动触发 pendingRerun：应进入 60_000ms 退避，且不得 0ms 立即重跑
    nextMode = "timeout";
    summarizer.noteActivity("main-backoff");
    const firstRun = summarizer.scheduleSummary(paseo, "main-backoff", "periodic");
    await new Promise((r) => setTimeout(r, 15));
    // 原因：在运行期间注入新活动与周期触发以置位 pendingRerun；业务背景：复现旧逻辑 finally 0ms 死循环重跑；影响范围：maybeSchedulePendingRerun。
    summarizer.noteActivity("main-backoff");
    void summarizer.scheduleSummary(paseo, "main-backoff", "periodic");
    await firstRun;
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(spawnCount, 1, "第 1 次超时后 pendingRerun 不得在退避期内 0ms 立即重跑");
    assert.equal(summarizer.getSlotSnapshot("main-backoff").consecutiveFailures, 1);
    assert.equal(summarizer.getSlotSnapshot("main-backoff").nextAllowedAt, nowMs + 60_000);

    // ② 退避期内（+30s < 60s）调用 maybeRunPeriodic、periodic/turn_after scheduleSummary 均跳过不拉起
    nowMs += 30_000;
    await summarizer.maybeRunPeriodic(paseo, "main-backoff");
    await summarizer.scheduleSummary(paseo, "main-backoff", "periodic");
    await summarizer.scheduleSummary(paseo, "main-backoff", "turn_after", "turn-backoff");
    assert.equal(spawnCount, 1, "退避期内自动触发与巡检均不得拉起新 spawnRunner");

    // ③ 依次跨越退避窗再连续失败 4 次（交替覆盖非零退出与非法 JSON 异常），校验指数退避序列 2m -> 4m -> 8m -> 10m 封顶
    const expectedBackoffs = [120_000, 240_000, 480_000, 600_000];
    for (let i = 0; i < expectedBackoffs.length; i += 1) {
      nextMode = i % 2 === 0 ? "fail" : "invalid_json";
      nowMs = summarizer.getSlotSnapshot("main-backoff").nextAllowedAt;
      await summarizer.maybeRunPeriodic(paseo, "main-backoff");
      const snap = summarizer.getSlotSnapshot("main-backoff");
      assert.equal(snap.consecutiveFailures, i + 2);
      assert.equal(snap.nextAllowedAt, nowMs + expectedBackoffs[i]!);
    }
    assert.equal(spawnCount, 5);

    // ④ 仍处于 10m 退避期内（仅过 10s），手动 manual 刷新不被失败退避阻断，并遵循 manualThrottleMs 节流
    const stubAutoSteer = {
      getAutoSteerInfo: async () => ({
        turnId: "turn-backoff",
        count: 0,
        maxPerTurn: 2,
        lastSteerAt: null,
        lastIssueKey: null,
      }),
    } as unknown as AutoSteerController;
    nowMs += 10_000;
    nextMode = "success";
    const manualOk = await summarizer.handleRefreshSummaryRpc(paseo, "main-backoff", stubAutoSteer);
    assert.equal(manualOk.ok, true);
    assert.equal(manualOk.code, "OK");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(spawnCount, 6, "失败退避期内手动刷新必须放行执行");
    assert.equal(summarizer.getSummary("main-backoff")?.goal, "恢复成功");
    assert.equal(summarizer.getSlotSnapshot("main-backoff").consecutiveFailures, 0, "成功提交摘要后 consecutiveFailures 必须清零");

    // ⑤ 手动刷新后 10s（< 30s manualThrottleMs）再次点击手动刷新仍应按原有规则返回 THROTTLED
    nowMs += 10_000;
    const manualThrottled = await summarizer.handleRefreshSummaryRpc(paseo, "main-backoff", stubAutoSteer);
    assert.equal(manualThrottled.ok, false);
    assert.equal(manualThrottled.code, "THROTTLED");
    assert.equal(spawnCount, 6);

    // ⑥ 成功后新活动与周期到达应恢复正常自动调度（不再受旧 10m 退避锁死）
    nowMs += 60_000;
    summarizer.noteActivity("main-backoff");
    await summarizer.maybeRunPeriodic(paseo, "main-backoff");
    assert.equal(spawnCount, 7, "成功清零退避后周期摘要应恢复正常拉起");
  } finally {
    summarizer.dispose();
  }
});

// 原因：新增进程组强杀与 close 挂死兜底 TDD 用例；业务背景：验证非 Windows 下优先按 -pid 强杀整棵进程树、ESRCH/EPERM 安全回退、以及子进程不发 close 时仍在 killGraceMs+500 内释放锁/并发槽并清理 Grok 临时目录；影响范围：server/summarizer.ts。
test("故障修复 (2/2): 非 Windows 进程组强杀回退、close 挂死兜底释放并发槽与 Grok 清理及真实孙子进程回收", { timeout: 10_000 }, async (t) => {
  const fakeGrokHome = await mkdtemp(path.join(os.tmpdir(), "sd-fix-grok-"));
  const { paseo, setEntries } = createSummaryMockPaseo([
    {
      turnId: "turn-hang",
      timestamp: "2026-11-30T08:00:01.000Z",
      item: { type: "assistant_message", text: "模拟子进程挂死不发 close" },
    },
  ]);

  try {
    // ① Mock 子进程永不触发 close，同时拦截 process.kill 验证非 Windows 下按 -pid 发送 SIGTERM/SIGKILL 及 ESRCH/EPERM 回退
    const processKillCalls: Array<{ pid: number; signal: string | number | undefined }> = [];
    const killMock = t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
      processKillCalls.push({ pid, signal });
      // 原因：仅拦截本单测虚拟进程组 pid，分别在 SIGTERM/SIGKILL 抛 ESRCH/EPERM 验证安全回退 child.kill(signal)；业务背景：覆盖两种常见回退错误码且避免误杀系统进程；影响范围：本单测。
      if (pid === -88888) {
        const err = new Error(signal === "SIGTERM" ? "No such process" : "Operation not permitted") as NodeJS.ErrnoException;
        err.code = signal === "SIGTERM" ? "ESRCH" : "EPERM";
        throw err;
      }
      return true;
    });

    let cleanupInfo: { tmpDir: string; grokHomeDir: string } | null = null;
    let capturedTmpDir: string | undefined;
    let spawnIndex = 0;
    const hangSignals: Array<NodeJS.Signals | number | undefined> = [];

    // 原因：设置 maxConcurrentRuns=1，用于验证第一个挂死任务收口后 activeRunCount 确实释放、第二个任务可立即执行；业务背景：验证无并发槽泄漏；影响范围：SessionSummarizer。
    const summarizer = new SessionSummarizer({
      getSettings: () => sessionDockSettingsSchema.parse({ summaryEnabled: true, summaryRunner: "grok" }),
      grokHomeDir: fakeGrokHome,
      maxConcurrentRuns: 1,
      timeoutMs: 60,
      killGraceMs: 40,
      cleanupGrokSession: async (info) => {
        cleanupInfo = info;
      },
      spawnRunner: (_cmd, _args, opts) => {
        spawnIndex += 1;
        const handle = createMockChildProcess();
        if (spawnIndex === 1) {
          capturedTmpDir = opts.cwd;
          // 原因：指定独立假 pid 并永远不触发 close/error，模拟孙子进程占用管道挂死；业务背景：测试 killGraceMs+500 强制兜底；影响范围：executeRunner。
          Object.defineProperty(handle.child, "pid", { value: 88888, configurable: true });
          const origKill = handle.child.kill.bind(handle.child);
          handle.child.kill = (sig?: NodeJS.Signals | number) => {
            hangSignals.push(sig);
            return origKill(sig);
          };
        } else {
          queueMicrotask(() =>
            handle.emitSuccess(JSON.stringify({ goal: "后续任务成功", review_findings: [] })),
          );
        }
        return handle.child;
      },
    });

    try {
      const startedAt = Date.now();
      const firstResult = await summarizer.runOnce(paseo, "main-hang-grok");
      const elapsedMs = Date.now() - startedAt;

      assert.equal(firstResult, null, "挂死子进程超时兜底应返回 null");
      assert.equal(summarizer.isRunning("main-hang-grok"), false, "兜底结束后 slot.running 必须释放");
      assert.ok(elapsedMs < 2000, `兜底应在 killGraceMs+500ms 窗口内及时结束，实际耗时 ${elapsedMs}ms`);
      assert.ok(capturedTmpDir, "grok runner 应创建隔离临时目录");
      assert.ok(cleanupInfo, "即使子进程未触发 close，finally 仍必须执行 cleanupGrokSession");
      await assert.rejects(access(capturedTmpDir!), "临时目录 tmpDir 必须已被删除");

      if (process.platform !== "win32") {
        assert.equal(
          processKillCalls.some((c) => c.pid === -88888 && c.signal === "SIGTERM"),
          true,
          "非 Windows 下应优先调用 process.kill(-pid, SIGTERM)",
        );
        assert.equal(
          processKillCalls.some((c) => c.pid === -88888 && c.signal === "SIGKILL"),
          true,
          "宽限到期后非 Windows 下应优先调用 process.kill(-pid, SIGKILL)",
        );
      }
      assert.deepEqual(hangSignals, ["SIGTERM", "SIGKILL"], "捕获 ESRCH 后必须安全回退到 child.kill(SIGTERM/SIGKILL)");

      // 验证 activeRunCount 已释放：maxConcurrentRuns=1 下第二个任务能够立即执行并成功返回
      const secondResult = await summarizer.runOnce(paseo, "main-after-hang");
      assert.equal(secondResult?.goal, "后续任务成功");
    } finally {
      killMock.mock.restore();
      summarizer.dispose();
    }

    // ② 验证超时后若子进程正常响应 SIGTERM 触发 close，killGraceMs+500 兜底定时器会被立即清理不泄露 timer
    const activeTimers = new Set<NodeJS.Timeout>();
    const timerLeakSummarizer = new SessionSummarizer({
      getSettings: () => sessionDockSettingsSchema.parse({ summaryEnabled: true, summaryRunner: "pi" }),
      timeoutMs: 30,
      killGraceMs: 40,
      setTimeoutFn: (fn, ms) => {
        const timer = setTimeout(() => {
          activeTimers.delete(timer);
          fn();
        }, ms);
        activeTimers.add(timer);
        return timer;
      },
      clearTimeoutFn: (handle) => {
        const timer = handle as NodeJS.Timeout;
        activeTimers.delete(timer);
        clearTimeout(timer);
      },
      spawnRunner: () => {
        const handle = createMockChildProcess();
        const origKill = handle.child.kill.bind(handle.child);
        handle.child.kill = (sig?: NodeJS.Signals | number) => {
          const ok = origKill(sig);
          queueMicrotask(() => handle.emitClose(null, "SIGTERM"));
          return ok;
        };
        return handle.child;
      },
    });
    try {
      const quickCloseRes = await timerLeakSummarizer.runOnce(paseo, "main-clean-timer");
      assert.equal(quickCloseRes, null);
      assert.equal(activeTimers.size, 0, "正常 close 收口后必须清理宽限与兜底定时器，不得泄露活跃 timer");
    } finally {
      timerLeakSummarizer.dispose();
    }

    // ③ 非 Windows 下端到端验证 defaultSpawnRunner(detached: true) + process.kill(-pid) 能连同忽略 SIGTERM 的孙子进程一并清理
    if (process.platform !== "win32") {
      const scriptDir = await mkdtemp(path.join(os.tmpdir(), "sd-fix-pgid-"));
      const grandchildPidFile = path.join(scriptDir, "grandchild.pid");
      const wrapperPath = path.join(scriptDir, "fake-pi.sh");
      // 原因：构造轻量可执行包装脚本模拟 pi/grok 派生忽略 SIGTERM 的孙子进程并同步记录其 pid；业务背景：消除 Node 冷启动抖动并端到端验证 detached 进程组强杀；影响范围：defaultSpawnRunner 与 terminateChildWithGrace。
      const scriptBody = [
        "#!/bin/sh",
        "trap '' TERM",
        "/bin/sh -c \"trap '' TERM; /bin/sleep 30\" &",
        `echo $! > "${grandchildPidFile}"`,
        "wait",
      ].join("\n");
      await writeFile(wrapperPath, scriptBody, { encoding: "utf8", mode: 0o755 });

      let grandchildPid: number | null = null;
      // 原因：留足新临时脚本 execve 启动时间（应对宿主安全审计延迟），确保孙子进程落盘 pid 后再触发超时与进程组强杀；业务背景：稳定验证 detached 进程组回收；影响范围：本单测。
      const realSummarizer = new SessionSummarizer({
        getSettings: () => sessionDockSettingsSchema.parse({ summaryEnabled: true, summaryRunner: "pi" }),
        piCommand: wrapperPath,
        probePiModels: async () => [],
        // 真实 shell 包装脚本在受限宿主上可能需要超过 1.2s 才完成 execve 并写出孙进程 pid，
        // 这里放宽启动窗口，避免把启动抖动误判为进程组回收失败。
        timeoutMs: 3000,
        killGraceMs: 60,
      });

      try {
        const res = await realSummarizer.runOnce(paseo, "main-real-pgid");
        assert.equal(res, null);
        assert.equal(realSummarizer.isRunning("main-real-pgid"), false);
        const rawPid = await import("node:fs/promises").then((fs) => fs.readFile(grandchildPidFile, "utf8"));
        grandchildPid = Number.parseInt(rawPid.trim(), 10);
        assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, "孙子进程应已成功启动并写入 pid");
        // 原因：给操作系统极短回收窗口后确认孙子进程已随进程组 SIGKILL 彻底退出；业务背景：验证无孤儿进程泄漏；影响范围：defaultSpawnRunner。
        await new Promise((r) => setTimeout(r, 50));
        assert.throws(() => {
          process.kill(grandchildPid!, 0);
        }, "detached 进程组强杀后孙子进程必须已退出");
      } finally {
        realSummarizer.dispose();
        if (grandchildPid && grandchildPid > 0) {
          try {
            process.kill(grandchildPid, "SIGKILL");
          } catch {
            // 已退出忽略
          }
        }
        await rm(scriptDir, { recursive: true, force: true });
      }
    }
  } finally {
    await rm(fakeGrokHome, { recursive: true, force: true });
  }
});

test("Pi 模型迁移回归：兼容旧 magpie/group/normal、pi --list-models 探测与 TTL 缓存、模型不存在自动兜底并去重告警", async () => {
  const sampleListOutput = [
    "provider  model                     context  max-out  thinking  images",
    "auto      jev                       128K     16.4K    yes       no",
    "pcc       group/normal              128K     16.4K    no        no",
    "pcc       group/simple              128K     16.4K    no        no",
    "pcc       GLM-5.3-Flash             128K     16.4K    no        no",
  ].join("\n");
  const parsedModels = parsePiListModelsOutput(sampleListOutput);
  assert.deepEqual(parsedModels, ["auto/jev", "pcc/group/normal", "pcc/group/simple", "pcc/GLM-5.3-Flash"]);
  assert.equal(pickPreferredPiSummaryModel(parsedModels), "pcc/group/simple");
  assert.equal(pickPreferredPiSummaryModel(["auto/jev", "pcc/GLM-5.3-Flash"]), "pcc/GLM-5.3-Flash");
  assert.equal(pickPreferredPiSummaryModel([]), null);

  let nowMs = 1_796_000_000_000;
  let probeCalls = 0;
  const warnings: string[] = [];
  const capturedArgs: string[][] = [];
  let settings = sessionDockSettingsSchema.parse({
    summaryEnabled: true,
    summaryRunner: "pi",
    summaryModel: LEGACY_PI_DEFAULT_SUMMARY_MODEL,
  });

  const { paseo, setEntries } = createSummaryMockPaseo([
    {
      turnId: "turn-1",
      timestamp: "2026-11-29T08:00:01.000Z",
      item: { type: "assistant_message", text: "验证旧默认模型平滑迁移" },
    },
  ]);

  const summarizer = new SessionSummarizer({
    getSettings: () => settings,
    now: () => nowMs,
    logger: {
      info: () => {},
      warn: (msg: unknown) => warnings.push(String(msg)),
      error: () => {},
    },
    probePiModels: async () => {
      probeCalls += 1;
      return parsedModels;
    },
    spawnRunner: (_cmd, args) => {
      capturedArgs.push([...args]);
      const handle = createMockChildProcess();
      const modelIdx = args.indexOf("--model");
      const modelArg = modelIdx >= 0 ? args[modelIdx + 1] : null;
      queueMicrotask(() => {
        if (modelArg === "dead-provider/missing-model") {
          handle.emitFailure('Error: Model "dead-provider/missing-model" not found. Use --list-models to see available models.');
        } else {
          handle.emitSuccess(
            JSON.stringify({
              goal: "完成迁移验证",
              progress_done: "已切换可用模型",
              progress_current: "运行中",
              review_findings: [],
            }),
          );
        }
      });
      return handle.child;
    },
  });

  // 1) 历史遗留 magpie/group/normal 自动走探测，选中 pcc/group/simple，且缓存命中 TTL 内不重复探测
  const res1 = await summarizer.runOnce(paseo, "main-sum-1");
  assert.ok(res1);
  assert.equal(res1.model, "pcc/group/simple");
  assert.equal(probeCalls, 1);
  assert.equal(capturedArgs[0]?.includes(LEGACY_PI_DEFAULT_SUMMARY_MODEL), false);

  setEntries([
    {
      turnId: "turn-2",
      timestamp: "2026-11-29T08:01:01.000Z",
      item: { type: "assistant_message", text: "第二次执行应命中缓存" },
    },
  ]);
  nowMs += 60_000;
  const res2 = await summarizer.runOnce(paseo, "main-sum-1");
  assert.ok(res2);
  assert.equal(res2.model, "pcc/group/simple");
  assert.equal(probeCalls, 1, "TTL 内不得重复触发 --list-models 探测");

  // 2) TTL 过期后允许刷新探测；若用户显式配置了失效模型，命中 Model not found 时自动回退重试且告警去重
  nowMs += PI_MODEL_PROBE_CACHE_TTL_MS + 1000;
  settings = sessionDockSettingsSchema.parse({
    summaryEnabled: true,
    summaryRunner: "pi",
    summaryModel: "dead-provider/missing-model",
  });
  const res3 = await summarizer.runOnce(paseo, "main-sum-1");
  assert.ok(res3);
  assert.equal(res3.model, "pcc/group/simple");
  assert.equal(probeCalls, 2);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]!.includes("dead-provider/missing-model"));

  // 再次以同一失效配置触发（如手动重试），告警去重不重复刷屏
  const res4 = await summarizer.runOnce(paseo, "main-sum-1");
  assert.ok(res4);
  assert.equal(warnings.length, 1);
  summarizer.dispose();
});

test("Pi 默认模型 404 MODEL_NOT_ROUTABLE 恢复：首次探测为空后立即强刷探测并切至可用轻量模型", async () => {
  let nowMs = 1_797_000_000_000;
  let probeCalls = 0;
  const warnings: string[] = [];
  const capturedArgs: string[][] = [];
  const { paseo } = createSummaryMockPaseo([
    {
      turnId: "turn-404-1",
      timestamp: "2026-12-20T08:00:01.000Z",
      item: { type: "assistant_message", text: "验证 pi-default 404 自动切至 pcc/GLM-5-Turbo" },
    },
  ]);

  const summarizer = new SessionSummarizer({
    getSettings: () => sessionDockSettingsSchema.parse({ summaryEnabled: true, summaryRunner: "pi" }),
    now: () => nowMs,
    logger: {
      info: () => {},
      warn: (msg: unknown) => warnings.push(String(msg)),
      error: () => {},
    },
    probePiModels: async () => {
      probeCalls += 1;
      // 模拟首次探测偶发失败返回空列表，第二次强刷恢复可用模型
      return probeCalls === 1 ? [] : ["pcc/GLM-5-Turbo", "pcc/group/simple"];
    },
    spawnRunner: (_cmd, args) => {
      capturedArgs.push([...args]);
      const handle = createMockChildProcess();
      const modelIdx = args.indexOf("--model");
      const modelArg = modelIdx >= 0 ? args[modelIdx + 1] : null;
      queueMicrotask(() => {
        if (!modelArg) {
          handle.emitFailure('404: {"code":"MODEL_NOT_ROUTABLE","message":"未找到模型或路由组: gpt-6.3-astra","type":"invalid_request_error"}');
        } else {
          handle.emitSuccess(
            JSON.stringify({
              goal: "恢复摘要",
              progress_done: "已切至轻量模型",
              progress_current: "运行中",
              review_findings: [],
            }),
          );
        }
      });
      return handle.child;
    },
  });

  const res = await summarizer.runOnce(paseo, "main-404-recover");
  assert.ok(res);
  assert.equal(res.model, "pcc/GLM-5-Turbo");
  assert.equal(probeCalls, 2);
  assert.equal(capturedArgs.length, 2);
  assert.equal(capturedArgs[0]?.includes("--model"), false);
  assert.equal(capturedArgs[1]?.includes("pcc/GLM-5-Turbo"), true);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]!.includes("pi-default"));
  summarizer.dispose();
});

test("摘要字段超长回归：超限文本与 review_findings 先脱敏再安全截断至契约上限，且不弱化类型校验", async () => {
  const settings = sessionDockSettingsSchema.parse({
    summaryEnabled: true,
    summaryRunner: "pi",
    summaryModel: "pcc/group/simple",
  });

  const { paseo, setEntries } = createSummaryMockPaseo([
    {
      turnId: "turn-1",
      timestamp: "2026-11-29T08:00:01.000Z",
      item: { type: "assistant_message", text: "验证超长摘要输出截断与脱敏" },
    },
  ]);

  const warnings: string[] = [];
  let mode: "too_big" | "bad_type" = "too_big";
  const summarizer = new SessionSummarizer({
    getSettings: () => settings,
    now: () => 1_796_000_000_000,
    logger: {
      info: () => {},
      warn: (msg: unknown) => warnings.push(String(msg)),
      error: (msg: unknown) => warnings.push(String(msg)),
    },
    spawnRunner: () => {
      const handle = createMockChildProcess();
      queueMicrotask(() => {
        if (mode === "too_big") {
          const longGoal = `目标 sk-secret1234567890abcdef123456 ${"目".repeat(400)}`;
          const longDone = `已完成 token=abc123456789 ${"成".repeat(600)}`;
          const longCurrent = `进行中 ${"进".repeat(500)}`;
          const longBlocked = `等待权限 ${"阻".repeat(350)}`;
          const findings = Array.from({ length: 10 }, (_, idx) => ({
            issue: idx === 0 ? `问题0 sk-issue1234567890abcdef123456 ${"题".repeat(260)}` : `问题${idx}`,
            severity: "medium",
            fixed: idx % 2 === 0,
          }));
          handle.emitSuccess(
            JSON.stringify({
              goal: longGoal,
              progress_done: longDone,
              progress_current: longCurrent,
              blocked: longBlocked,
              review_findings: findings,
              code_version: "should-be-stripped",
            }),
          );
        } else {
          handle.emitSuccess(
            JSON.stringify({
              goal: 12345,
              progress_done: "ok",
              review_findings: "not-an-array",
            }),
          );
        }
      });
      return handle.child;
    },
  });

  try {
    const res = await summarizer.runOnce(paseo, "main-sum-1");
    assert.ok(res, "超长字段应安全截断而非抛 Zod too_big");
    assert.equal(warnings.length, 0);
    assert.ok(res.goal && res.goal.length <= 300 && res.goal.endsWith("…"));
    assert.ok(!res.goal.includes("sk-secret1234567890abcdef123456"));
    assert.ok(res.progressDone && res.progressDone.length <= 400 && res.progressDone.endsWith("…"));
    assert.ok(!res.progressDone.includes("abc123456789"));
    assert.ok(res.progressCurrent && res.progressCurrent.length <= 400 && res.progressCurrent.endsWith("…"));
    assert.ok(res.blocked && res.blocked.length <= 300 && res.blocked.endsWith("…"));
    assert.equal(res.reviewFindings.length, 8);
    assert.ok(res.reviewFindings[0]!.issue.length <= 240 && res.reviewFindings[0]!.issue.endsWith("…"));
    assert.ok(!res.reviewFindings[0]!.issue.includes("sk-issue1234567890abcdef123456"));
    assert.equal("code_version" in res, false);

    // 验证非字符串/非数组仍原样透传给 Zod 触发校验报错
    mode = "bad_type";
    const badRes = await summarizer.runOnce(paseo, "main-sum-bad-type");
    assert.equal(badRes, null);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0]!.includes("摘要执行异常"));
  } finally {
    summarizer.dispose();
  }
});

test("摘要超时加速与观测回归：优先选用 pcc/GLM-5-Turbo、固定 --thinking off --offline 且失败日志含 runner/model/elapsed", async () => {
  assert.equal(
    pickPreferredPiSummaryModel(["auto/jev", "pcc/group/normal", "pcc/group/simple", "pcc/GLM-5.3-Flash", "pcc/GLM-5-Turbo"]),
    "pcc/GLM-5-Turbo",
  );
  assert.equal(
    pickPreferredPiSummaryModel(["auto/jev", "pcc/GLM-5.3-Flash", "pcc/group/normal"]),
    "pcc/GLM-5.3-Flash",
  );

  let nowMs = 1_796_000_000_000;
  const warnings: string[] = [];
  const capturedArgs: string[][] = [];
  const settings = sessionDockSettingsSchema.parse({
    summaryEnabled: true,
    summaryRunner: "pi",
    summaryModel: "",
  });

  const { paseo } = createSummaryMockPaseo([
    {
      turnId: "turn-1",
      timestamp: "2026-12-03T13:00:01.000Z",
      item: { type: "assistant_message", text: "验证超时日志可观测性与快模型选择" },
    },
  ]);

  const summarizer = new SessionSummarizer({
    getSettings: () => settings,
    now: () => nowMs,
    timeoutMs: 200,
    killGraceMs: 20,
    logger: {
      info: () => {},
      warn: (msg: unknown) => warnings.push(String(msg)),
      error: () => {},
    },
    probePiModels: async () => ["auto/jev", "pcc/group/simple", "pcc/GLM-5-Turbo"],
    spawnRunner: (_cmd, args) => {
      capturedArgs.push([...args]);
      const handle = createMockChildProcess();
      const thinkingIdx = args.indexOf("--thinking");
      assert.equal(thinkingIdx >= 0 ? args[thinkingIdx + 1] : null, "off");
      assert.ok(args.includes("--offline"));
      // 模拟超时后子进程在收到 SIGTERM 时推进时钟并退出
      handle.child.kill = () => {
        nowMs += 200;
        queueMicrotask(() => handle.emitClose(null));
        return true;
      };
      return handle.child;
    },
  });

  try {
    const res = await summarizer.runOnce(paseo, "main-sum-timeout-obs");
    assert.equal(res, null);
    assert.equal(capturedArgs.length, 1);
    const modelIdx = capturedArgs[0]!.indexOf("--model");
    assert.equal(modelIdx >= 0 ? capturedArgs[0]![modelIdx + 1] : null, "pcc/GLM-5-Turbo");
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0]!.includes("runner=pi"));
    assert.ok(warnings[0]!.includes("model=pcc/GLM-5-Turbo"));
    assert.ok(warnings[0]!.includes("elapsed=200ms"));
    assert.ok(warnings[0]!.includes("超时(200ms)"));
  } finally {
    summarizer.dispose();
  }
});
