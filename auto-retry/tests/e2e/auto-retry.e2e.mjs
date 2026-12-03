/**
 * auto-retry 隔离真浏览器 Playwright E2E 验收脚本（AC-AR-001-auto-retry-09 / NFR04）。
 *
 * 隔离与安全红线：
 * 1. 使用空闲回环端口（16767..16899）与 /private/tmp/auto-retry-e2e-<ts> 临时 PASEO_HOME，绝不触碰真实 ~/.paseo。
 * 2. 使用本机真实 /Applications/Google Chrome.app 与 /opt/homebrew/lib/node_modules/playwright。
 * 3. 在 try/finally 中确保停止临时 Daemon、释放端口并删除临时目录。
 */

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const require = createRequire(import.meta.url);
const PLAYWRIGHT_PATH =
  process.env.PASEO_E2E_PLAYWRIGHT_PATH || "/opt/homebrew/lib/node_modules/playwright";
const { chromium } = require(PLAYWRIGHT_PATH);

const CHROME_EXECUTABLE =
  process.env.PASEO_E2E_CHROME_PATH ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PASEO_APP_URL = process.env.PASEO_APP_URL || "https://app.paseo.sh";
const PLUGIN_ROOT_DIR = path.resolve(import.meta.dirname, "../..");
const REAL_TMP_DIR = fs.realpathSync("/tmp");
const RUN_ID = `${Date.now()}`;
const SANDBOX_ROOT = path.join(REAL_TMP_DIR, `auto-retry-e2e-${RUN_ID}`);
const TMP_PASEO_HOME = path.join(SANDBOX_ROOT, "paseo-home");
const CHROME_USER_DATA_DIR = path.join(SANDBOX_ROOT, "chrome-profile");
const TEMP_REPO_DIR = path.join(SANDBOX_ROOT, "repo");
const ARTIFACTS_DIR = process.env.AUTO_RETRY_E2E_ARTIFACTS_DIR || "/tmp/opencode/auto-retry-e2e";

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function probeFreeLoopbackPort(minPort = 16767, maxPort = 16899) {
  const tryPort = (port) =>
    new Promise((resolve) => {
      const srv = net.createServer();
      srv.once("error", () => resolve(null));
      srv.listen(port, "127.0.0.1", () => {
        const assigned = srv.address()?.port ?? null;
        srv.close(() => resolve(assigned));
      });
    });

  for (let p = minPort; p <= maxPort; p += 1) {
    const ok = await tryPort(p);
    if (ok) return ok;
  }
  return await tryPort(0);
}

async function isLoopbackPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

function isPidExited(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err?.code === "ESRCH";
  }
}

function execSafe(cmd, args, options = {}) {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: options.timeout ?? 20_000,
    cwd: options.cwd ?? REAL_TMP_DIR,
    env: options.env ?? { ...process.env, PASEO_HOME: TMP_PASEO_HOME },
  });
}

function createTempGitRepo() {
  fs.mkdirSync(TEMP_REPO_DIR, { recursive: true });
  execSafe("git", ["init"], { cwd: TEMP_REPO_DIR });
  execSafe("git", ["config", "user.email", "qa@example.com"], { cwd: TEMP_REPO_DIR });
  execSafe("git", ["config", "user.name", "QA Runner"], { cwd: TEMP_REPO_DIR });
  fs.writeFileSync(path.join(TEMP_REPO_DIR, "README.md"), "# Auto Retry E2E Repo\n", "utf8");
  execSafe("git", ["add", "README.md"], { cwd: TEMP_REPO_DIR });
  execSafe("git", ["commit", "--no-verify", "-m", "init"], { cwd: TEMP_REPO_DIR });
}

function writeIsolatedConfig(port) {
  fs.mkdirSync(TMP_PASEO_HOME, { recursive: true });
  const cfg = {
    version: 1,
    daemon: {
      listen: `127.0.0.1:${port}`,
      cors: { allowedOrigins: [PASEO_APP_URL] },
      relay: { enabled: false },
    },
    app: { baseUrl: PASEO_APP_URL },
    pluginsEnabled: true,
    plugins: {
      "auto-retry": {
        source: "directory",
        path: PLUGIN_ROOT_DIR,
        enabled: true,
      },
    },
  };
  fs.writeFileSync(path.join(TMP_PASEO_HOME, "config.json"), JSON.stringify(cfg, null, 2), "utf8");
}

async function startIsolatedDaemon(port, onSpawn) {
  const child = spawn("paseo", ["daemon", "run", "--home", TMP_PASEO_HOME], {
    cwd: REAL_TMP_DIR,
    env: { ...process.env, PASEO_HOME: TMP_PASEO_HOME },
    stdio: ["ignore", "ignore", "pipe"],
  });
  onSpawn?.({ pid: child.pid, child, pluginLs: "" });
  let stderrTail = "";
  child.stderr?.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
  });
  let startupError = null;
  child.once("error", (err) => {
    startupError = err;
  });

  const deadline = Date.now() + 75_000;
  let lastOut = "";
  while (Date.now() < deadline) {
    if (startupError) throw startupError;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Isolated daemon exited early: code=${child.exitCode} signal=${child.signalCode} stderr=${stderrTail}`);
    }
    try {
      const out = execSafe("paseo", ["--home", TMP_PASEO_HOME, "plugin", "ls"], {
        timeout: Math.min(15_000, Math.max(2000, deadline - Date.now())),
      });
      lastOut = out;
      if (/auto-retry\s+running\s+yes/i.test(out)) {
        return { pid: child.pid, child, pluginLs: out.trim() };
      }
    } catch {
      // retry until deadline
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for auto-retry plugin running in isolated daemon: ${lastOut}`);
}

async function stopDaemon(daemonHandle, port) {
  if (!daemonHandle?.pid) return;
  try {
    process.kill(daemonHandle.pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (isPidExited(daemonHandle.pid) && (await isLoopbackPortFree(port))) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  try {
    process.kill(daemonHandle.pid, "SIGKILL");
  } catch {
    // ignore
  }
  await new Promise((r) => setTimeout(r, 400));
}

function seedTimelineTestAgent(workspaceId, repoDir) {
  const agentId = randomUUID();
  const slug = repoDir.replace(/^\//, "").replaceAll("/", "-");
  const agentsDir = path.join(TMP_PASEO_HOME, "agents", slug);
  fs.mkdirSync(agentsDir, { recursive: true });

  const nowIso = new Date().toISOString();
  const agentMeta = {
    id: agentId,
    provider: "antigravity",
    cwd: repoDir,
    workspaceId,
    createdAt: nowIso,
    updatedAt: nowIso,
    lastActivityAt: nowIso,
    lastUserMessageAt: nowIso,
    title: "Auto Retry E2E Session",
    labels: {},
    metadata: {},
    lastStatus: "idle",
    resumeOnStartup: false,
    lastModeId: "full-access",
    runtimeInfo: {
      provider: "antigravity",
      sessionId: `e2e-${agentId}`,
      model: "gemini-4-hydrogen",
      thinkingOptionId: "medium",
      modeId: "full-access",
    },
    persistence: {
      provider: "antigravity",
      sessionId: `e2e-${agentId}`,
      metadata: { cwd: repoDir },
    },
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
  };
  fs.writeFileSync(path.join(agentsDir, `${agentId}.json`), JSON.stringify(agentMeta, null, 2), "utf8");

  const dbPath = path.join(TMP_PASEO_HOME, "paseo.db");
  const db = new DatabaseSync(dbPath);
  try {
    const epoch = randomUUID();
    const insertScope = db.prepare(`
      INSERT INTO timeline_scopes (
        agent_id, subagent_id, epoch, next_seq, min_seq, active_count,
        active_max_seq_end, retirement_count, child_retired, active_segment_start_seq
      ) VALUES (?, NULL, ?, 4, 1, 3, 3, 0, 0, 0)
    `);
    const scopeRes = insertScope.run(agentId, epoch);
    const scopeId = Number(scopeRes.lastInsertRowid);

    const rows = [
      {
        seq: 1,
        turnId: "turn-e2e-1",
        turnTrigger: 1,
        itemType: "user_message",
        item: { type: "user_message", text: "请检查网络状态并继续" },
      },
      {
        seq: 2,
        turnId: "turn-e2e-1",
        turnTrigger: 0,
        itemType: "assistant_message",
        item: {
          type: "assistant_message",
          text: "正在检查。\n⚠ There was a network issue connecting to the server, please try again.",
        },
      },
      {
        seq: 3,
        turnId: null,
        turnTrigger: 0,
        itemType: "plugin",
        item: {
          type: "plugin",
          id: `ar-card-${RUN_ID}`,
          kind: "auto-retry-status",
          version: 1,
          pluginId: "auto-retry",
          data: {
            chainId: `chain-e2e-${RUN_ID}`,
            agentId,
            status: "Exhausted",
            attempt: 5,
            maxRetries: 5,
            autoDetectAttempt: 2,
            autoDetectMaxRetries: 3,
            matchedBy: "auto-detect",
            sanitizedSummary: "HTTP/2 GOAWAY: ENHANCE_YOUR_CALM token=[REDACTED] (edge-node-1).",
            scheduledDelayMs: 60000,
            reason: "单链自动重试已达上限 (5/5)",
            updatedAt: nowIso,
          },
        },
      },
    ];

    const insertRow = db.prepare(`
      INSERT INTO timeline_rows (
        scope_id, seq_start, seq_end, retired_by, span_start, identity,
        identity_live, turn_id, turn_trigger, item_type, client_message_id, row
      ) VALUES (?, ?, ?, NULL, 1, NULL, 0, ?, ?, ?, NULL, ?)
    `);

    for (const r of rows) {
      const rowJson = JSON.stringify({
        item: r.item,
        timestamp: nowIso,
        provider: "antigravity",
        seqStart: r.seq,
        seqEnd: r.seq,
        sourceSeqRanges: [{ startSeq: r.seq, endSeq: r.seq }],
        collapsed: [],
        seq: r.seq,
        ...(r.turnId ? { turnId: r.turnId } : {}),
      });
      insertRow.run(scopeId, r.seq, r.seq, r.turnId, r.turnTrigger, r.itemType, rowJson);
    }
  } finally {
    db.close();
  }
  return agentId;
}

function cloneHelloWithFreshIdentity(helloFrame) {
  const parsed = JSON.parse(helloFrame);
  const freshClientId = `cid_${randomUUID().replaceAll("-", "")}`;
  const freshSessionId = randomUUID();
  const patch = (obj) => {
    if (!obj || typeof obj !== "object") return;
    if (typeof obj.clientId === "string") obj.clientId = freshClientId;
    if (typeof obj.sessionId === "string") obj.sessionId = freshSessionId;
    if (obj.payload && typeof obj.payload === "object") patch(obj.payload);
    if (obj.message && typeof obj.message === "object") patch(obj.message);
  };
  patch(parsed);
  return JSON.stringify(parsed);
}

async function invokePluginRpc(port, pluginId, method, input, helloFrame) {
  assert(helloFrame, `Missing captured hello frame for RPC ${method}`);
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const requestId = randomUUID();
    let requestSent = false;
    let fallbackTimer = null;
    const timer = setTimeout(() => {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      try { ws.close(); } catch {}
      reject(new Error(`RPC ${method} timed out`));
    }, 10_000);

    const sendRpcRequest = () => {
      if (requestSent) return;
      requestSent = true;
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      ws.send(
        JSON.stringify({
          type: "session",
          message: {
            type: "plugin.rpc.invoke.request",
            requestId,
            pluginId,
            method,
            input,
          },
        }),
      );
    };

    ws.addEventListener("open", () => {
      ws.send(cloneHelloWithFreshIdentity(helloFrame));
      fallbackTimer = setTimeout(sendRpcRequest, 250);
    });

    ws.addEventListener("message", (event) => {
      let parsed;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!requestSent) {
        sendRpcRequest();
      }
      const msg = parsed?.message;
      if (msg?.type === "plugin.rpc.invoke.response" && (msg?.payload?.requestId === requestId || msg?.requestId === requestId)) {
        clearTimeout(timer);
        if (fallbackTimer) clearTimeout(fallbackTimer);
        try { ws.close(); } catch {}
        const err = msg.payload?.error ?? msg.error;
        const output = msg.payload?.output ?? msg.output;
        if (err) {
          reject(new Error(`RPC ${method} error: ${JSON.stringify(err)}`));
        } else {
          resolve(output);
        }
      }
    });

    ws.addEventListener("error", (err) => {
      clearTimeout(timer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      reject(new Error(`WebSocket error: ${err?.message ?? "unknown"}`));
    });
  });
}

async function ensureInWorkspace(page, workspaceTitle = "AutoRetry E2E") {
  const skipBtn = page.getByText(/跳过设置|Skip/i).first();
  if (await skipBtn.isVisible().catch(() => false)) {
    await skipBtn.click().catch(() => {});
    await page.waitForTimeout(500);
  }
  const overlayClose = page.locator('#overlay-root [aria-label="关闭"], #overlay-root [aria-label="Close"]').first();
  if (await overlayClose.isVisible().catch(() => false)) {
    await overlayClose.click().catch(() => {});
    await page.waitForTimeout(400);
  }
  if (page.url().includes("/settings")) {
    const backBtn = page.getByText(/^返回$|^Back$/i).locator("visible=true").first();
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click().catch(() => {});
      await page.waitForTimeout(600);
    }
  }
  if (!page.url().includes("/workspace/")) {
    const wsItem = page.getByText(workspaceTitle, { exact: false }).first();
    await wsItem.waitFor({ state: "visible", timeout: 15_000 });
    await wsItem.click();
    await page.waitForFunction(() => window.location.pathname.includes("/workspace/"), null, {
      timeout: 15_000,
    });
    await page.waitForTimeout(1_000);
  }
}

async function openAutoRetrySettingsViaCommandCenter(page) {
  await ensureInWorkspace(page);
  const deadline = Date.now() + 20_000;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      await page.keyboard.press("Meta+k").catch(() => {});
      await page.waitForTimeout(500);
      let cmdInput = page.locator('#overlay-root input, [role="dialog"] input').first();
      if (!(await cmdInput.isVisible().catch(() => false))) {
        await page.keyboard.press("Control+k").catch(() => {});
        await page.waitForTimeout(500);
        cmdInput = page.locator('#overlay-root input, [role="dialog"] input').first();
      }
      if (!(await cmdInput.isVisible().catch(() => false))) {
        cmdInput = page
          .locator(
            'input[placeholder*="Search" i], input[placeholder*="搜索" i], input[placeholder*="Command" i], input[placeholder*="命令" i]',
          )
          .last();
      }
      await cmdInput.waitFor({ state: "visible", timeout: 5_000 });
      await cmdInput.fill("Auto Retry");
      await page.waitForTimeout(500);
      const item = page.getByText("Auto Retry Settings", { exact: false }).first();
      await item.waitFor({ state: "visible", timeout: 4_000 });
      await item.click();
      await page.getByTestId("auto-retry-settings-screen").waitFor({ state: "visible", timeout: 15_000 });
      return;
    } catch (err) {
      lastErr = err;
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(800);
    }
  }
  throw lastErr ?? new Error("Timed out opening Auto Retry Settings via Command Center");
}

async function setSettingsInputValue(page, testId, value) {
  const container = page.getByTestId(testId);
  await container.waitFor({ state: "visible", timeout: 10_000 });
  const tagName = await container.evaluate((el) => el.tagName.toLowerCase());
  const input = tagName === "input" || tagName === "textarea" ? container : container.locator("input, textarea").first();
  await input.click();
  await input.fill(value);
  return input;
}

async function getSettingsInputValue(page, testId) {
  const container = page.getByTestId(testId);
  const tagName = await container.evaluate((el) => el.tagName.toLowerCase());
  const input = tagName === "input" || tagName === "textarea" ? container : container.locator("input, textarea").first();
  return input.inputValue();
}

async function run() {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  fs.mkdirSync(CHROME_USER_DATA_DIR, { recursive: true });

  const port = await probeFreeLoopbackPort(16780, 16899);
  assert(port, "No free loopback port available");

  let daemonHandle = null;
  let browser = null;
  const pageErrors = [];
  const consoleErrors = [];
  const evidence = {
    runId: RUN_ID,
    port,
    sandboxRoot: SANDBOX_ROOT,
    steps: {},
    screenshots: [],
  };

  try {
    // 1. Setup isolated git repo, config, project, workspace, and seeded timeline agent
    createTempGitRepo();
    writeIsolatedConfig(port);
    daemonHandle = await startIsolatedDaemon(port, (handle) => {
      daemonHandle = handle;
    });

    const projectOut = execSafe("paseo", ["--home", TMP_PASEO_HOME, "project", "create", TEMP_REPO_DIR, "--json"]);
    const projectJson = JSON.parse(projectOut);
    const projectId = projectJson.projectId;
    assert(projectId, "Failed to create isolated project");

    const wsOut = execSafe(
      "paseo",
      [
        "--home",
        TMP_PASEO_HOME,
        "workspace",
        "create",
        "--project",
        projectId,
        "--path",
        TEMP_REPO_DIR,
        "--isolation",
        "local",
        "--title",
        "AutoRetry E2E",
        "--json",
      ],
      { cwd: TEMP_REPO_DIR },
    );
    const wsJson = JSON.parse(wsOut);
    const workspaceId = wsJson.workspaceId;
    assert(workspaceId, "Failed to create isolated workspace");

    // Stop daemon briefly to seed test agent & timeline card cleanly into SQLite
    await stopDaemon(daemonHandle, port);
    daemonHandle = null;
    const testAgentId = seedTimelineTestAgent(workspaceId, TEMP_REPO_DIR);
    daemonHandle = await startIsolatedDaemon(port, (handle) => {
      daemonHandle = handle;
    });
    evidence.steps.daemonSetup = { ok: true, workspaceId, testAgentId, pluginLs: daemonHandle.pluginLs };

    // 2. Launch real Google Chrome via Playwright
    browser = await chromium.launchPersistentContext(CHROME_USER_DATA_DIR, {
      executablePath: CHROME_EXECUTABLE,
      headless: false,
      args: [
        "--no-proxy-server",
        "--disable-features=LocalNetworkAccessChecks",
        "--allow-insecure-localhost",
        "--no-first-run",
        "--no-default-browser-check",
      ],
      viewport: { width: 1440, height: 900 },
    });

    const page = browser.pages()[0] || (await browser.newPage());
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    let capturedHelloFrame = null;
    await page.routeWebSocket(/\/ws/, (wsRoute) => {
      const isIsolated = wsRoute.url().includes(`127.0.0.1:${port}`);
      const server = wsRoute.connectToServer();
      wsRoute.onMessage((msg) => {
        if (isIsolated && !capturedHelloFrame) {
          try {
            const text = typeof msg === "string" ? msg : msg.toString("utf8");
            const parsed = JSON.parse(text);
            if (parsed?.type === "hello" || parsed?.message?.type === "hello") {
              capturedHelloFrame = text;
            }
          } catch {
            // ignore non-JSON frames
          }
        }
        server.send(msg);
      });
      server.onMessage((msg) => {
        wsRoute.send(msg);
      });
    });

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await page.goto(PASEO_APP_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
        break;
      } catch (err) {
        if (attempt === 3) throw err;
        await page.waitForTimeout(1_500 * attempt);
      }
    }
    await page.getByText(/直接连接|Direct connection/i).first().waitFor({ timeout: 20_000 });
    await page.getByText(/直接连接|Direct connection/i).first().click();
    await page.waitForTimeout(400);
    await page.locator('input[aria-label="Host"], input[type="url"]').first().fill("127.0.0.1");
    await page.locator('input[aria-label="端口"], input[aria-label="Port"]').first().fill(String(port));
    await page.getByText(/^(连接|Connect)$/).first().click();
    await page.waitForFunction(() => !window.location.pathname.includes("/welcome"), null, {
      timeout: 20_000,
    });
    await page.waitForTimeout(1500);

    // Step 1: Command Center -> Auto Retry Settings
    await openAutoRetrySettingsViaCommandCenter(page);
    evidence.steps.commandCenter = { ok: true };

    // Verify all key settings fields rendered
    const requiredTestIds = [
      "auto-retry-switch-enabled",
      "auto-retry-switch-main",
      "auto-retry-switch-subagent",
      "auto-retry-switch-notify-parent",
      "auto-retry-switch-auto-detect",
      "auto-retry-input-maxRetries",
      "auto-retry-input-backoffMs",
      "auto-retry-input-maxOfflineWaitSec",
      "auto-retry-input-probeIntervalSec",
      "auto-retry-input-autoDetectMaxRetries",
      "auto-retry-input-maxRetryAfterSec",
      "auto-retry-input-customMatchPatterns",
      "auto-retry-input-excludePatterns",
      "auto-retry-input-retryPrompt",
      "auto-retry-input-toolAwareRetryPrompt",
      "auto-retry-save",
      "auto-retry-reset",
      "auto-retry-history-refresh",
    ];
    for (const tid of requiredTestIds) {
      await page.getByTestId(tid).waitFor({ state: "attached", timeout: 8_000 });
    }

    // Step 2a: Invalid config validation & preservation
    await setSettingsInputValue(page, "auto-retry-input-maxRetries", "0");
    await setSettingsInputValue(page, "auto-retry-input-backoffMs", "");
    await setSettingsInputValue(page, "auto-retry-input-customMatchPatterns", "[unclosed");
    await setSettingsInputValue(page, "auto-retry-input-retryPrompt", "   ");
    await page.getByTestId("auto-retry-save").getByText("保存配置", { exact: true }).click();

    await page.getByTestId("auto-retry-validation-summary").waitFor({ state: "visible", timeout: 8_000 });
    assert((await getSettingsInputValue(page, "auto-retry-input-maxRetries")) === "0", "maxRetries input not preserved");
    assert((await getSettingsInputValue(page, "auto-retry-input-customMatchPatterns")) === "[unclosed", "customMatchPatterns input not preserved");

    const settingsFileBefore = path.join(TMP_PASEO_HOME, "plugin-settings", "auto-retry", "settings.json");
    assert(!fs.existsSync(settingsFileBefore), "Invalid settings should not have been persisted");
    const invalidShot = path.join(ARTIFACTS_DIR, "01-settings-invalid.png");
    await page.screenshot({ path: invalidShot });
    evidence.screenshots.push(invalidShot);

    // Step 2b: Fix to valid config, save, reload, verify persistence
    await setSettingsInputValue(page, "auto-retry-input-maxRetries", "7");
    await setSettingsInputValue(page, "auto-retry-input-backoffMs", "1500, 4000");
    await setSettingsInputValue(page, "auto-retry-input-customMatchPatterns", "");
    await setSettingsInputValue(page, "auto-retry-input-retryPrompt", "继续执行未完成任务。");
    await page.getByTestId("auto-retry-save").getByText("保存配置", { exact: true }).click();
    await page.waitForTimeout(800);
    assert(
      !(await page.getByTestId("auto-retry-validation-summary").isVisible().catch(() => false)),
      "Validation summary still visible after valid save",
    );

    await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(1200);
    await openAutoRetrySettingsViaCommandCenter(page);
    assert((await getSettingsInputValue(page, "auto-retry-input-maxRetries")) === "7", "maxRetries did not persist after reload");
    assert((await getSettingsInputValue(page, "auto-retry-input-backoffMs")) === "1500, 4000", "backoffMs did not persist after reload");
    assert((await getSettingsInputValue(page, "auto-retry-input-retryPrompt")) === "继续执行未完成任务。", "retryPrompt did not persist after reload");
    evidence.steps.settingsValidationAndPersistence = { ok: true };

    // Step 3: seed-history RPC with credentials -> redaction -> one-click blacklist (dedup & persist)
    const rawSample1 = "HTTP/2 GOAWAY: ENHANCE_YOUR_CALM token=abc123 (edge-node-1).";
    const rawSample2 = "Authorization: Bearer eyJsecret.jwt.token Cookie: sid=secretCookie; api_key=sk-secret-999";
    await invokePluginRpc(
      port,
      "auto-retry",
      "seed-history",
      {
        agentId: testAgentId,
        matchedBy: "auto-detect",
        outcomeKind: "failed",
        rawSummary: rawSample1,
      },
      capturedHelloFrame,
    );
    await invokePluginRpc(
      port,
      "auto-retry",
      "seed-history",
      {
        agentId: testAgentId,
        matchedBy: "auto-detect",
        outcomeKind: "failed",
        rawSummary: rawSample2,
      },
      capturedHelloFrame,
    );

    await page.getByTestId("auto-retry-history-refresh").click();
    await page.getByTestId("auto-retry-history-row-0").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("auto-retry-history-row-1").waitFor({ state: "visible", timeout: 8_000 });

    const bodyText = await page.evaluate(() => document.body.innerText);
    for (const secret of ["abc123", "eyJsecret.jwt.token", "secretCookie", "sk-secret-999"]) {
      assert(!bodyText.includes(secret), `Secret leaked in DOM: ${secret}`);
    }
    assert(bodyText.includes("[REDACTED]"), "Expected [REDACTED] in history list");

    // Find row containing ENHANCE_YOUR_CALM and click 一键加黑 twice
    let goawayIdx = -1;
    for (let i = 0; i < 2; i += 1) {
      const rowText = await page.getByTestId(`auto-retry-history-row-${i}`).innerText();
      if (rowText.includes("ENHANCE_YOUR_CALM")) {
        goawayIdx = i;
        break;
      }
    }
    assert(goawayIdx >= 0, "Could not find GOAWAY history row");

    const blacklistBtn = page.getByTestId(`auto-retry-blacklist-${goawayIdx}`);
    await blacklistBtn.click();
    await page.waitForTimeout(600);
    const excludeAfterFirst = await getSettingsInputValue(page, "auto-retry-input-excludePatterns");
    const lines1 = excludeAfterFirst.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    assert(lines1.length === 1, `Expected 1 excludePattern after first click, got ${lines1.length}`);
    assert(!lines1[0].includes("abc123"), "Raw token leaked into excludePatterns");
    assert(lines1[0].includes("\\[REDACTED\\]"), "Expected escaped [REDACTED] in excludePatterns");

    // Repeat click -> deduplicated
    await blacklistBtn.click();
    await page.waitForTimeout(600);
    const excludeAfterSecond = await getSettingsInputValue(page, "auto-retry-input-excludePatterns");
    const lines2 = excludeAfterSecond.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    assert(lines2.length === 1, `Expected deduplicated 1 excludePattern after repeat click, got ${lines2.length}`);

    const historyShot = path.join(ARTIFACTS_DIR, "02-history-redacted-blacklist.png");
    await page.screenshot({ path: historyShot });
    evidence.screenshots.push(historyShot);

    await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(1200);
    await openAutoRetrySettingsViaCommandCenter(page);
    const excludePersisted = await getSettingsInputValue(page, "auto-retry-input-excludePatterns");
    assert(excludePersisted.trim() === lines1[0], "excludePatterns did not persist after reload");
    evidence.steps.historyRedactionAndBlacklist = { ok: true, pattern: lines1[0] };

    // Close Settings modal/screen to navigate to test session timeline
    const backBtn = page.getByText("返回", { exact: true }).locator("visible=true").first();
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click().catch(() => {});
      await page.waitForTimeout(500);
    } else {
      await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(300);
      const closeBtn = page.locator('[aria-label="关闭"], [aria-label="Close"]').first();
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click().catch(() => {});
        await page.waitForTimeout(300);
      }
    }
    await ensureInWorkspace(page);

    // Step 4: Open seeded test session and verify auto-retry-status timeline card
    const card = page.getByTestId("auto-retry-card-Exhausted");
    if (!(await card.isVisible().catch(() => false))) {
      const sessionTab = page
        .getByTestId(`workspace-tab-agent_${testAgentId}`)
        .or(page.getByText("Auto Retry E2E Session", { exact: false }))
        .first();
      await sessionTab.waitFor({ state: "visible", timeout: 15_000 });
      await sessionTab.click();
    }
    await card.waitFor({ state: "visible", timeout: 15_000 });
    const cardText = await card.innerText();
    assert(cardText.includes("Auto Retry"), "Timeline card missing title");
    assert(cardText.includes("5/5"), "Timeline card missing attempt 5/5");
    assert(cardText.includes("[REDACTED]"), "Timeline card missing [REDACTED]");
    assert(!cardText.includes("abc123"), "Timeline card leaked raw secret");

    const cardShot = path.join(ARTIFACTS_DIR, "03-timeline-card.png");
    await page.screenshot({ path: cardShot });
    evidence.screenshots.push(cardShot);
    evidence.steps.timelineCard = { ok: true, cardText };

    assert(pageErrors.length === 0, `Uncaught page errors: ${pageErrors.join("; ")}`);
    evidence.pageErrors = pageErrors;
    evidence.consoleErrors = consoleErrors;
    evidence.status = "PASS";
    console.log(JSON.stringify(evidence, null, 2));
  } catch (err) {
    if (browser) {
      const p = browser.pages()[0];
      if (p) {
        const failShot = path.join(ARTIFACTS_DIR, "failure.png");
        await p.screenshot({ path: failShot }).catch(() => {});
        console.error("[auto-retry-e2e] failure screenshot:", failShot);
        console.error("[auto-retry-e2e] pageErrors:", pageErrors);
        console.error("[auto-retry-e2e] consoleErrors:", consoleErrors);
        const body = await p.evaluate(() => (document.body?.innerText || "").slice(0, 600)).catch(() => "");
        console.error("[auto-retry-e2e] bodyText:", body);
        try {
          const logs = execSafe("paseo", ["--home", TMP_PASEO_HOME, "plugin", "logs", "auto-retry"], { timeout: 5000 });
          console.error("[auto-retry-e2e] plugin logs:\n", logs.slice(-1500));
        } catch {}
        try {
          const dlog = fs.readFileSync(path.join(TMP_PASEO_HOME, "daemon.log"), "utf8");
          console.error("[auto-retry-e2e] daemon.log tail:\n", dlog.slice(-2000));
        } catch {}
      }
    }
    throw err;
  } finally {
    if (browser) {
      for (const p of browser.pages()) {
        await Promise.race([
          p.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {}),
          new Promise((r) => setTimeout(r, 2000)),
        ]);
      }
      await Promise.race([
        browser.close().catch(() => {}),
        new Promise((r) => setTimeout(r, 5000)),
      ]);
    }
    if (daemonHandle) {
      await stopDaemon(daemonHandle, port);
    }
    if (SANDBOX_ROOT.startsWith(REAL_TMP_DIR) && SANDBOX_ROOT.includes("auto-retry-e2e-")) {
      try {
        fs.rmSync(SANDBOX_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // best-effort cleanup
      }
    }
  }
}

run().catch((err) => {
  console.error("[auto-retry-e2e] FAILED:", err);
  process.exit(1);
});
