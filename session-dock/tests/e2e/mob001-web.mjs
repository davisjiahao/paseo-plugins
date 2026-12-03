/**
 * MOB001-T10 Batch 2 session-dock 真实浏览器 Playwright 配对 E2E 验收与前后实拍对比脚本（EVID-MOB001-10, 19）。
 *
 * 运行方式：
 *   node session-dock/tests/e2e/mob001-web.mjs \
 *     --isolated \
 *     --run-id batch2-qa-r1 \
 *     --baseline 9beb913d864e62d2b71ded1f98b29e5d3a367a60 \
 *     --artifacts session-dock/test-results/mob001/batch2-qa-r1
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  CHROME_EXECUTABLE,
  PASEO_APP_URL,
  REAL_TMP_DIR,
  execSafe,
  isPidExited,
  isPortAvailable,
  probeFreePort,
  safeRmTmp,
  sanitizeEvidenceText,
} from "../../../paseo-multi-repo/tests/e2e/mrp2001-harness.mjs";
import {
  assertPluginIsolatedHomeOrAbort,
  captureRealHomeSnapshot,
  verifyRealHomeUnpolluted,
} from "../../../paseo-multi-repo/tests/e2e/mrw001-cases.mjs";
import { countCarrierArtifacts } from "../fixtures/mob001/carrier.mjs";
import { cleanupSessionDockManifest, seedSessionDockData } from "../fixtures/mob001/data.mjs";
import { inspectSessionDockDom, switchThemeMode } from "../fixtures/mob001/host.mjs";
import { readSessionDockWebStorage, seedSessionDockIgnoredIssue } from "../fixtures/mob001/settings.mjs";

const requireFromHere = createRequire(import.meta.url);
const PLUGIN_ROOT_DIR = path.resolve(import.meta.dirname, "../..");
const REPO_ROOT_DIR = path.resolve(PLUGIN_ROOT_DIR, "..");
const requireFromPlugin = createRequire(path.join(PLUGIN_ROOT_DIR, "package.json"));
const { DaemonClient } = await import(requireFromPlugin.resolve("@getpaseo/client/internal/daemon-client"));
const PLAYWRIGHT_PATH = process.env.PASEO_E2E_PLAYWRIGHT_PATH || "/opt/homebrew/lib/node_modules/playwright";
const { chromium } = requireFromHere(PLAYWRIGHT_PATH);

const PILL_SELECTOR =
  '[data-paseo-subagent-pill="true"], [aria-label="打开会话监控面板"], [aria-label="展开会话状态"], [aria-label="收起会话状态"], [title="展开会话状态"], [title="收起会话状态"]';

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function parseArgs(argv) {
  const getFlag = (prefix, fallback) => {
    const found = argv.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : fallback;
  };
  const idxVal = (flag, fallback) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : fallback;
  };
  if (argv.includes("--skip-baseline")) {
    throw new Error("严禁 --skip-baseline，必须配对执行基线与候选实测");
  }
  const runId = idxVal("--run-id", getFlag("--run-id=", `mob001-sd-${Date.now()}`));
  return {
    isolated: argv.includes("--isolated") || true,
    runId,
    baseline: idxVal("--baseline", getFlag("--baseline=", "9beb913d864e62d2b71ded1f98b29e5d3a367a60")),
    artifactsDir: path.resolve(
      REPO_ROOT_DIR,
      idxVal("--artifacts", getFlag("--artifacts=", `session-dock/test-results/mob001/${runId}`)),
    ),
    screenshotsCopyDir: "/tmp/opencode/mob001-batch2-r1-screenshots",
  };
}

function collectSourceManifest(pluginDir, label) {
  const pkgPath = path.join(pluginDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const trackedFiles = [
    "package.json",
    "index.client.tsx",
    "index.server.ts",
    "shared/layout.ts",
    "client/NativeSessionDockSheet.tsx",
    "client/web.ts",
  ];
  const files = {};
  for (const rel of trackedFiles) {
    const full = path.join(pluginDir, rel);
    files[rel] = fs.existsSync(full) ? sha256File(full) : null;
  }
  return { label, version: pkg.version, pluginDir, files };
}

function prepareBaselinePluginCopy(baselineSha, runId) {
  const baselineRoot = path.join("/tmp/opencode", `mob001-sd-baseline-${runId}-${Date.now().toString(36)}`);
  fs.mkdirSync(baselineRoot, { recursive: true });
  try {
    const tarBuf = execFileSync("git", ["archive", baselineSha, "session-dock"], {
      cwd: REPO_ROOT_DIR,
      maxBuffer: 64 * 1024 * 1024,
    });
    execFileSync("tar", ["-xf", "-", "-C", baselineRoot], { input: tarBuf });
    const baselinePluginDir = path.join(baselineRoot, "session-dock");
    const worktreeNodeModules = path.join(PLUGIN_ROOT_DIR, "node_modules");
    const baselineNodeModules = path.join(baselinePluginDir, "node_modules");
    if (fs.existsSync(worktreeNodeModules) && !fs.existsSync(baselineNodeModules)) {
      fs.symlinkSync(worktreeNodeModules, baselineNodeModules, "dir");
    }
    return { baselineRoot, baselinePluginDir };
  } catch (err) {
    safeRmTmp(baselineRoot);
    throw err;
  }
}

async function startIsolatedSessionDockDaemon({ pluginDir, sessionId, extraCleanupDirs = [] }) {
  const tmpHome = path.join(REAL_TMP_DIR, `paseo-${sessionId}-home`);
  const tmpRepos = path.join(REAL_TMP_DIR, `paseo-${sessionId}-repos`);
  const tmpProfilesRoot = path.join(REAL_TMP_DIR, `paseo-${sessionId}-profiles`);
  const u4Before = captureRealHomeSnapshot();
  const port = await probeFreePort(16850, 16990);

  const state = {
    sessionId,
    port,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    tmpHome,
    tmpRepos,
    tmpProfilesRoot,
    u4Before,
    u4Gate: null,
    daemonStarted: false,
    daemonPid: null,
    client: null,
    browsers: [],
    traces: [],
    uniqueTokens: [sessionId, tmpHome, tmpRepos],
    projectIds: [],
  };

  let cleaned = false;
  const stopAndClean = async () => {
    if (cleaned) return null;
    cleaned = true;
    const closeErrors = [];
    for (const t of state.traces.splice(0)) {
      try {
        await t.context.tracing.stop({ path: t.tracePath });
      } catch (err) {
        closeErrors.push(`tracing.stop: ${String(err?.message || err)}`);
      }
    }
    const browserInstances = [];
    for (const entry of state.browsers.splice(0)) {
      const hasEntryWrapper = entry && typeof entry === "object" && ("browser" in entry || "context" in entry);
      const ctx = hasEntryWrapper ? entry.context : entry;
      const br = hasEntryWrapper ? entry.browser ?? null : null;
      if (ctx) {
        try {
          for (const p of ctx.pages()) {
            await Promise.race([p.close({ runBeforeUnload: false }).catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
          }
          await Promise.race([ctx.close(), new Promise((_, rej) => setTimeout(() => rej(new Error("ctx.close timeout")), 30000))]);
        } catch (err) {
          closeErrors.push(`ctx.close: ${String(err?.message || err)}`);
        }
      }
      if (br) browserInstances.push(br);
    }
    if (state.client) {
      try {
        await state.client.close();
      } catch (err) {
        closeErrors.push(`client.close: ${String(err?.message || err)}`);
      }
      state.client = null;
    }
    if (state.daemonStarted) {
      try {
        execSafe("paseo", ["--home", tmpHome, "daemon", "stop"], { cwd: REAL_TMP_DIR, timeout: 12_000 });
      } catch {
        if (Number.isInteger(state.daemonPid) && state.daemonPid > 0) {
          try {
            process.kill(state.daemonPid, "SIGTERM");
          } catch {}
        }
      }
      const dl = Date.now() + 8000;
      while (Date.now() < dl && (!isPidExited(state.daemonPid) || !(await isPortAvailable(port)))) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    for (const br of browserInstances) {
      try {
        await Promise.race([
          br.close(),
          new Promise((_, rej) => setTimeout(() => rej(new Error("browser.close timeout")), 15000)),
        ]);
      } catch {
        try { br.process()?.kill("SIGKILL"); } catch {}
      }
    }
    safeRmTmp(tmpProfilesRoot);
    safeRmTmp(tmpRepos);
    safeRmTmp(tmpHome);
    for (const d of extraCleanupDirs) {
      safeRmTmp(d);
    }
    const tmpHomeCleaned = !fs.existsSync(tmpHome);
    const daemonPidExited = isPidExited(state.daemonPid);
    const portFreed = await isPortAvailable(port);
    const u4PostCleanup = verifyRealHomeUnpolluted({
      beforeSnapshot: u4Before,
      uniqueTokens: [...new Set([...state.uniqueTokens, ...state.projectIds])],
      phaseLabel: "postCleanup",
    });
    return {
      ok: closeErrors.length === 0 && daemonPidExited && portFreed && tmpHomeCleaned && u4PostCleanup.status === "PASS",
      closeErrors,
      daemonPidExited,
      portFreed,
      tmpHomeCleaned,
      u4PostCleanup,
    };
  };

  try {
    fs.mkdirSync(path.join(tmpHome, "plugin-settings", "session-dock"), { recursive: true });
    fs.mkdirSync(tmpProfilesRoot, { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, "config.json"),
      JSON.stringify(
        {
          version: 1,
          daemon: { listen: `127.0.0.1:${port}`, cors: { allowedOrigins: [PASEO_APP_URL] }, relay: { enabled: false } },
          app: { baseUrl: PASEO_APP_URL },
          agents: {
            providers: {
              claude: { enabled: false },
              opencode: { enabled: false },
              copilot: { enabled: false },
              muse: { enabled: false },
            },
          },
          pluginsEnabled: true,
          plugins: { "session-dock": { source: "directory", path: pluginDir, enabled: true } },
        },
        null,
        2,
      ),
      "utf8",
    );

    state.daemonStarted = true;
    execSafe("paseo", ["daemon", "start", "--home", tmpHome, "--timeout", "30"], { cwd: REAL_TMP_DIR, timeout: 35_000 });

    const readyDl = Date.now() + 15_000;
    let running = false;
    while (Date.now() < readyDl) {
      try {
        const out = execSafe("paseo", ["--home", tmpHome, "plugin", "ls"], { cwd: REAL_TMP_DIR, timeout: 8000 });
        if (/session-dock\s+running\s+yes/i.test(out)) {
          running = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!running) throw new Error(`隔离 daemon 启动后 session-dock 未进入 running: ${pluginDir}`);

    state.u4Gate = assertPluginIsolatedHomeOrAbort({
      tmpPaseoHome: tmpHome,
      daemonPort: String(port),
      pluginRootDir: pluginDir,
      execSafe,
    });
    state.daemonPid = state.u4Gate.daemonPid ?? null;

    state.client = new DaemonClient({
      url: state.wsUrl,
      clientId: crypto.randomUUID(),
      clientType: "cli",
      connectTimeoutMs: 8000,
      reconnect: { enabled: false },
    });
    await state.client.connect();

    return { state, stopAndClean };
  } catch (err) {
    err.cleanupResult = await stopAndClean().catch((cleanErr) => ({ ok: false, cleanupError: String(cleanErr?.message || cleanErr) }));
    throw err;
  }
}

async function gotoWithRetry(page, url, maxRetries = 2) {
  const transientRe = /Timeout|ERR_CONNECTION_CLOSED|ERR_NETWORK_CHANGED|ERR_CONNECTION_RESET|ERR_TIMED_OUT|ERR_SOCKET_NOT_CONNECTED/i;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90_000 });
    } catch (err) {
      const msg = String(err?.message || err || "");
      if (attempt >= maxRetries || !transientRe.test(msg)) throw err;
      await page.waitForTimeout(1000 * (attempt + 1));
    }
  }
}

async function openChromeAndConnect({ state, width = 1280, height = 800, deviceScaleFactor = 2, tracePath = null, userDataDir = null, isRestart = false }) {
  let browser = null;
  let context = null;
  const profileDir = userDataDir || null;
  if (profileDir) {
    fs.mkdirSync(profileDir, { recursive: true });
    context = await chromium.launchPersistentContext(profileDir, {
      executablePath: CHROME_EXECUTABLE,
      headless: process.env.PASEO_E2E_HEADED === "1" ? false : true,
      args: ["--disable-features=LocalNetworkAccessChecks", "--allow-insecure-localhost"],
      viewport: { width, height },
      deviceScaleFactor,
      locale: "zh-CN",
    });
    state.browsers.push({ context, browser: null });
  } else {
    browser = await chromium.launch({
      executablePath: CHROME_EXECUTABLE,
      headless: process.env.PASEO_E2E_HEADED === "1" ? false : true,
      args: ["--disable-features=LocalNetworkAccessChecks", "--allow-insecure-localhost"],
    });
    context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor,
      locale: "zh-CN",
    });
    state.browsers.push({ context, browser });
  }
  const page = context.pages()[0] || (await context.newPage());
  const consoleErrors = [];
  const pageErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(sanitizeEvidenceText(msg.text()).slice(0, 400));
  });
  page.on("pageerror", (err) => {
    pageErrors.push(sanitizeEvidenceText(String(err?.message || err)).slice(0, 400));
  });

  await gotoWithRetry(page, PASEO_APP_URL, 2);
  let alreadyConnected = false;
  if (isRestart) {
    alreadyConnected = await page
      .waitForFunction(() => !window.location.pathname.includes("/welcome"), null, { timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
  }
  if (!alreadyConnected) {
    await page.getByText("直接连接", { exact: false }).waitFor({ timeout: 90_000 });
    await page.getByText("直接连接", { exact: false }).click();
    await page.locator('input[aria-label="Host"], input[type="url"]').first().fill("127.0.0.1");
    await page.locator('input[aria-label="端口"]').first().fill(String(state.port));
    await page.getByText("连接", { exact: true }).click();
    await page.waitForFunction(() => !window.location.pathname.includes("/welcome"), null, { timeout: 25_000 });
  }
  await page.waitForTimeout(900);

  if (tracePath) {
    fs.mkdirSync(path.dirname(tracePath), { recursive: true });
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
    state.traces.push({ context, tracePath });
  }

  return { context, page, profileDir, consoleErrors, pageErrors };
}

async function openAgentSession(page, agentTitle, agentId) {
  const pillFast = page.locator(PILL_SELECTOR).first();
  if (await pillFast.waitFor({ timeout: 4000 }).then(() => true).catch(() => false)) {
    await page.waitForTimeout(500);
    return;
  }
  const target = page.getByText(agentTitle, { exact: false }).first();
  if (!(await target.isVisible({ timeout: 5000 }).catch(() => false))) {
    const historyBtn = page.getByText("历史", { exact: true }).first();
    if (await historyBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await historyBtn.click();
      await page.waitForTimeout(800);
    }
  }
  if (!(await target.isVisible({ timeout: 5000 }).catch(() => false))) {
    const repoToggle = page.getByText("sd-repo", { exact: false }).first();
    if (await repoToggle.isVisible({ timeout: 3000 }).catch(() => false)) {
      await repoToggle.click();
      await page.waitForTimeout(800);
    }
  }
  if (!(await target.isVisible({ timeout: 8000 }).catch(() => false))) {
    const diag = await page.evaluate(() => ({
      url: window.location.href,
      hrefs: Array.from(document.querySelectorAll("a[href]")).map((a) => a.getAttribute("href")).slice(0, 20),
      text: (document.body.innerText || "").replace(/\s+/g, " ").slice(0, 500),
    }));
    throw new Error(`未找到目标会话 "${agentTitle}" (id=${agentId}): ${JSON.stringify(diag)}`);
  }
  await target.click();
  await page.locator(PILL_SELECTOR).first().waitFor({ timeout: 20_000 });
  await page.waitForTimeout(700);
}

async function runSingleTrack({ variant, pluginDir, runId, evid19Dir, evid10Dir, screenshotsCopyDir }) {
  const sessionId = `${runId}-${variant}`;
  const { state, stopAndClean } = await startIsolatedSessionDockDaemon({ pluginDir, sessionId });
  let seeded = null;
  const result = {
    variant,
    sourceManifest: collectSourceManifest(pluginDir, variant),
    desktop1280: {},
    narrow390: {},
    roundtrip: {},
    coldRestart: {},
    consoleErrors: [],
    pageErrors: [],
  };

  try {
    seeded = await seedSessionDockData({ state, runId: sessionId });
    const tracePath = path.join(evid19Dir, `${variant}-trace.zip`);
    const persistProfile = variant === "candidate" ? path.join(state.tmpProfilesRoot, "candidate-persist") : null;
    const conn = await openChromeAndConnect({ state, width: 1280, height: 800, deviceScaleFactor: 2, tracePath, userDataDir: persistProfile });
    const { page, context, profileDir } = conn;
    result.consoleErrors = conn.consoleErrors;
    result.pageErrors = conn.pageErrors;

    await openAgentSession(page, "p01-主控会话", seeded.p01.agentId);

    // 1) 1280x800 桌面 .sd-card 定位、展开/收起、亮/暗主题
    await switchThemeMode(page, "light");
    const lightDom = await inspectSessionDockDom(page);
    const desktopShot = path.join(evid19Dir, `${variant}-1280x800-sd-card.png`);
    await page.screenshot({ path: desktopShot });
    fs.copyFileSync(desktopShot, path.join(screenshotsCopyDir, `${variant}-1280x800-sd-card.png`));

    await switchThemeMode(page, "dark");
    const darkDom = await inspectSessionDockDom(page);
    const desktopDarkShot = path.join(evid19Dir, `${variant}-1280x800-sd-card-dark.png`);
    await page.screenshot({ path: desktopDarkShot });
    await switchThemeMode(page, "light");

    // 测试桌面展开/收起切换（若当前可见 .sd-card 则点胶囊收起再展开，或展开再收起）
    const pillLoc = page.locator(PILL_SELECTOR).first();
    await pillLoc.click();
    await page.waitForTimeout(400);
    const afterFirstClickDom = await inspectSessionDockDom(page);
    await pillLoc.click();
    await page.waitForTimeout(400);
    const afterSecondClickDom = await inspectSessionDockDom(page);

    result.desktop1280 = {
      lightDom,
      darkDom,
      afterFirstClickSdCardVisible: afterFirstClickDom.sdCardVisible,
      afterSecondClickSdCardVisible: afterSecondClickDom.sdCardVisible,
      screenshotLight: desktopShot,
      screenshotDark: desktopDarkShot,
    };

    // 2) 390x844 窄视口验证
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(800);
    const narrowInitialDom = await inspectSessionDockDom(page);
    const narrowCarrier = await countCarrierArtifacts(page);
    assert.equal(narrowInitialDom.pillVisible, true, `${variant} 390x844 胶囊必须可见`);
    assert.equal(narrowInitialDom.sheetOpen, false, `${variant} 390x844 必须 0 个自动弹窗`);

    if (variant === "baseline") {
      const baseNarrowShot = path.join(evid19Dir, "baseline-390x844.png");
      await page.screenshot({ path: baseNarrowShot });
      fs.copyFileSync(baseNarrowShot, path.join(screenshotsCopyDir, "baseline-390x844.png"));
      result.narrow390 = { initialDom: narrowInitialDom, carrier: narrowCarrier, screenshot: baseNarrowShot };
    } else {
      assert.equal(narrowInitialDom.sdCardCount, 0, "candidate 390x844 必须卸载 .sd-card（sdCardCount=0）");
      const candPillShot = path.join(evid19Dir, "candidate-390x844-pill.png");
      await page.screenshot({ path: candPillShot });
      fs.copyFileSync(candPillShot, path.join(screenshotsCopyDir, "candidate-390x844-pill.png"));

      // 点击胶囊打开 NativeSessionDockSheet (Popover)
      const narrowPill = page.locator(PILL_SELECTOR).first();
      await narrowPill.focus();
      await narrowPill.press("Enter");
      await page.waitForTimeout(600);
      let sheetDom = await inspectSessionDockDom(page);
      if (!sheetDom.sheetOpen) {
        await narrowPill.click();
        await page.waitForTimeout(600);
        sheetDom = await inspectSessionDockDom(page);
      }
      assert.equal(sheetDom.sheetOpen, true, "candidate 390x844 点击胶囊必须打开 NativeSessionDockSheet (role=dialog)");
      assert.equal(sheetDom.sheetAriaModal, "true", "Sheet 必须具备 aria-modal=true");
      assert.ok(
        (sheetDom.sheetTextSnippet || "").includes("当前主会话暂无直属子 Agent"),
        "0 子样本必须呈现「当前主会话暂无直属子 Agent」",
      );

      const candSheetShot = path.join(evid19Dir, "candidate-390x844-sheet.png");
      await page.screenshot({ path: candSheetShot });
      fs.copyFileSync(candSheetShot, path.join(screenshotsCopyDir, "candidate-390x844-sheet.png"));

      // 验证 Escape 关闭与焦点回落（UNK-MOB001-01 真实宿主观测）
      await page.keyboard.press("Escape");
      await page
        .waitForFunction(() => !document.querySelector('[role="dialog"][aria-label="会话监控面板"]'), null, { timeout: 2500 })
        .catch(() => {});
      const afterEscapeDom = await inspectSessionDockDom(page);
      let closedBy = "Escape";
      if (afterEscapeDom.sheetOpen) {
        closedBy = "CloseButton(Escape intercepted or did not close outer Popover)";
        const closeBtn = page.locator('[aria-label="关闭会话监控面板"]').first();
        await closeBtn.click();
        await page
          .waitForFunction(() => !document.querySelector('[role="dialog"][aria-label="会话监控面板"]'), null, { timeout: 2500 })
          .catch(() => {});
      }
      const afterCloseDom = await inspectSessionDockDom(page);
      assert.equal(afterCloseDom.sheetOpen, false, "Sheet 关闭后不应仍打开");

      result.narrow390 = {
        initialDom: narrowInitialDom,
        carrier: narrowCarrier,
        sheetOpenDom: sheetDom,
        afterEscapeDom,
        closedBy,
        afterCloseDom,
        screenshotPill: candPillShot,
        screenshotSheet: candSheetShot,
      };
      fs.writeFileSync(path.join(evid10Dir, "popover-focus-report.json"), JSON.stringify(result.narrow390, null, 2), "utf8");
    }

    // 3) 1280x800 往返恢复检查 + localStorage 仅保留忽略项
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(800);
    const roundtripDom = await inspectSessionDockDom(page);
    await seedSessionDockIgnoredIssue(page, seeded.p01.agentId, "old:issue");
    const storageBeforeRestart = await readSessionDockWebStorage(page);
    assert.equal(storageBeforeRestart.deviceKeys.length, 0, "Web 端绝不可写入 session-dock-device-ui");
    result.roundtrip = {
      restoredSdCardVisible: roundtripDom.sdCardVisible,
      restoredSdCardCount: roundtripDom.sdCardCount,
      storageBeforeRestart,
    };

    // 4) 冷重启同 profile 检查（仅候选执行）
    if (variant === "candidate") {
      const tEntry = state.traces.pop();
      if (tEntry) await tEntry.context.tracing.stop({ path: tEntry.tracePath }).catch(() => {});
      await Promise.race([context.close().catch(() => {}), new Promise((r) => setTimeout(r, 15000))]);
      state.browsers.pop();

      const restartConn = await openChromeAndConnect({
        state,
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        userDataDir: profileDir,
        isRestart: true,
      });
      await openAgentSession(restartConn.page, "p01-主控会话", seeded.p01.agentId);
      const coldDom = await inspectSessionDockDom(restartConn.page);
      const coldStorage = await readSessionDockWebStorage(restartConn.page);
      assert.equal(coldDom.sheetOpen, false, "冷重启后窄屏 Sheet 必须默认收起");
      assert.ok(
        Object.values(coldStorage.dockKeys).some((v) => String(v).includes("old:issue")),
        "冷重启后 localStorage 必须保留忽略项",
      );
      result.coldRestart = { coldDom, coldStorage };
    }

    await cleanupSessionDockManifest({ state, manifest: seeded.manifest });
    return result;
  } finally {
    const cleanup = await stopAndClean();
    result.cleanup = cleanup;
    const noLeak = cleanup && cleanup.u4PostCleanup && Array.isArray(cleanup.u4PostCleanup.leakedTokens) && cleanup.u4PostCleanup.leakedTokens.length === 0;
    const coreClean = Boolean(cleanup && cleanup.closeErrors.length === 0 && cleanup.daemonPidExited && cleanup.portFreed && cleanup.tmpHomeCleaned && noLeak);
    assert.ok(coreClean, `${variant} 清理未满足 PASS: ${JSON.stringify(cleanup)}`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const evid19Dir = path.join(opts.artifactsDir, "EVID-MOB001-19");
  const evid10Dir = path.join(opts.artifactsDir, "EVID-MOB001-10");
  fs.mkdirSync(evid19Dir, { recursive: true });
  fs.mkdirSync(evid10Dir, { recursive: true });
  fs.mkdirSync(opts.screenshotsCopyDir, { recursive: true });

  const { baselineRoot, baselinePluginDir } = prepareBaselinePluginCopy(opts.baseline, opts.runId);
  try {
    const baseline = await runSingleTrack({
      variant: "baseline",
      pluginDir: baselinePluginDir,
      runId: opts.runId,
      evid19Dir,
      evid10Dir,
      screenshotsCopyDir: opts.screenshotsCopyDir,
    });
    const candidate = await runSingleTrack({
      variant: "candidate",
      pluginDir: PLUGIN_ROOT_DIR,
      runId: opts.runId,
      evid19Dir,
      evid10Dir,
      screenshotsCopyDir: opts.screenshotsCopyDir,
    });

    const summary = {
      evid: ["EVID-MOB001-10", "EVID-MOB001-19"],
      tc: ["TC-MOB001-SD-04", "TC-MOB001-SD-11", "TC-MOB001-SH-01"],
      runId: opts.runId,
      baselineCommit: opts.baseline,
      timestampUtc: new Date().toISOString(),
      baseline,
      candidate,
      screenshotsCopyDir: opts.screenshotsCopyDir,
      status: "PASS",
    };
    fs.writeFileSync(path.join(evid19Dir, "report.json"), JSON.stringify(summary, null, 2), "utf8");
    console.log(JSON.stringify({ status: "PASS", evid19Dir, evid10Dir, screenshotsCopyDir: opts.screenshotsCopyDir }, null, 2));
  } finally {
    safeRmTmp(baselineRoot);
  }
}

main().catch((err) => {
  console.error("[mob001-sd-web] FAILED:", err);
  process.exitCode = 1;
});
