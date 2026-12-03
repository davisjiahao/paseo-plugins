/**
 * MOB001-T04 Batch 1 真实浏览器 Playwright Web E2E 验收与前后实拍对比脚本（EVID-MOB001-04, 05, 18）。
 *
 * 运行方式：
 *   node paseo-multi-repo/tests/e2e/mob001-web.mjs \
 *     --isolated \
 *     --run-id batch1-qa-r2 \
 *     --baseline 9beb913d864e62d2b71ded1f98b29e5d3a367a60 \
 *     --artifacts paseo-multi-repo/test-results/mob001/batch1-qa-r2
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
  UI_STORAGE_KEY,
  attachWsObserver,
  clickFirstVisible,
  collectEnvironmentSummary,
  execSafe,
  isPidExited,
  isPortAvailable,
  probeFreePort,
  safeRmTmp,
  sanitizeEvidenceText,
} from "./mrp2001-harness.mjs";
import { captureRealHomeSnapshot, verifyRealHomeUnpolluted, assertPluginIsolatedHomeOrAbort } from "./mrw001-cases.mjs";
import { cleanupMob001Manifest, seedMob001Data, sha256File } from "../fixtures/mob001/data.mjs";
import {
  inspectSidebarGeometry,
  restoreNavScrollAnchor,
  simulateMissingNavScrollAnchor,
} from "../fixtures/mob001/host.mjs";

const requireFromHere = createRequire(import.meta.url);
const PLUGIN_ROOT_DIR = path.resolve(import.meta.dirname, "../..");
const REPO_ROOT_DIR = path.resolve(PLUGIN_ROOT_DIR, "..");
const requireFromPlugin = createRequire(path.join(PLUGIN_ROOT_DIR, "package.json"));
const { DaemonClient } = await import(requireFromPlugin.resolve("@getpaseo/client/internal/daemon-client"));
const PLAYWRIGHT_PATH = process.env.PASEO_E2E_PLAYWRIGHT_PATH || "/opt/homebrew/lib/node_modules/playwright";
const { chromium } = requireFromHere(PLAYWRIGHT_PATH);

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
    throw new Error("Standards P1-3 硬门禁禁止 --skip-baseline，必须配对执行基线与候选实测");
  }
  const runId = idxVal("--run-id", getFlag("--run-id=", `mob001-${Date.now()}`));
  return {
    isolated: argv.includes("--isolated") || true,
    runId,
    baseline: idxVal("--baseline", getFlag("--baseline=", "9beb913d864e62d2b71ded1f98b29e5d3a367a60")),
    artifactsDir: path.resolve(
      REPO_ROOT_DIR,
      idxVal("--artifacts", getFlag("--artifacts=", `paseo-multi-repo/test-results/mob001/${runId}`)),
    ),
  };
}

function collectSourceManifest(pluginDir, label) {
  const pkgPath = path.join(pluginDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const trackedFiles = [
    "package.json",
    "index.client.tsx",
    "shared/layout.ts",
    "client/sidebar/MultiRepoSidebar.tsx",
    "client/sidebar/CreateSessionModal.tsx",
  ];
  const files = {};
  for (const rel of trackedFiles) {
    const full = path.join(pluginDir, rel);
    files[rel] = fs.existsSync(full) ? sha256File(full) : null;
  }
  return { label, version: pkg.version, pluginDir, files };
}

function prepareBaselinePluginCopy(baselineSha, runId) {
  const baselineRoot = path.join("/tmp/opencode", `mob001-baseline-${runId}-${Date.now().toString(36)}`);
  fs.mkdirSync(baselineRoot, { recursive: true });
  try {
    const tarBuf = execFileSync("git", ["archive", baselineSha, "paseo-multi-repo"], {
      cwd: REPO_ROOT_DIR,
      maxBuffer: 64 * 1024 * 1024,
    });
    execFileSync("tar", ["-xf", "-", "-C", baselineRoot], { input: tarBuf });
    const baselinePluginDir = path.join(baselineRoot, "paseo-multi-repo");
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

async function startIsolatedPluginSession({ pluginDir, sessionId, extraCleanupDirs = [] }) {
  const tmpHome = path.join(REAL_TMP_DIR, `paseo-${sessionId}-home`);
  const tmpRepos = path.join(REAL_TMP_DIR, `paseo-${sessionId}-repos`);
  const tmpProfilesRoot = path.join(REAL_TMP_DIR, `paseo-${sessionId}-profiles`);
  const wsBaseDir = path.join(tmpHome, "multi-workspaces");
  const u4Before = captureRealHomeSnapshot();
  const port = await probeFreePort(16850, 16990);

  const state = {
    sessionId,
    port,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    tmpHome,
    tmpRepos,
    tmpProfilesRoot,
    wsBaseDir,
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
            await Promise.race([
              p.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {}),
              new Promise((r) => setTimeout(r, 1500)),
            ]);
            await Promise.race([
              p.close({ runBeforeUnload: false }).catch(() => {}),
              new Promise((r) => setTimeout(r, 2000)),
            ]);
          }
          await Promise.race([
            ctx.close(),
            new Promise((_, rej) => setTimeout(() => rej(new Error("ctx.close timeout")), 15000)),
          ]);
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
          try { process.kill(state.daemonPid, "SIGTERM"); } catch {}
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
          new Promise((_, rej) => setTimeout(() => rej(new Error("browser.close timeout")), 45000)),
        ]);
      } catch (err) {
        closeErrors.push(`browser.close: ${String(err?.message || err)}`);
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
    const ok =
      closeErrors.length === 0 &&
      daemonPidExited &&
      portFreed &&
      tmpHomeCleaned &&
      u4PostCleanup.status === "PASS";
    return {
      ok,
      closeErrors,
      daemonPidExited,
      portFreed,
      tmpHomeCleaned,
      u4PostCleanup,
    };
  };

  try {
    fs.mkdirSync(path.join(tmpHome, "plugin-settings", "paseo-multi-repo"), { recursive: true });
    fs.mkdirSync(wsBaseDir, { recursive: true });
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
          plugins: { "paseo-multi-repo": { source: "directory", path: pluginDir, enabled: true } },
        },
        null,
        2,
      ),
      "utf8",
    );
    fs.writeFileSync(
      path.join(tmpHome, "plugin-settings", "paseo-multi-repo", "settings.json"),
      JSON.stringify({ version: 1, values: { workspaceBaseDir: wsBaseDir, repositorySets: [] } }, null, 2),
      "utf8",
    );

    state.daemonStarted = true;
    execSafe("paseo", ["daemon", "start", "--home", tmpHome, "--timeout", "30"], { cwd: REAL_TMP_DIR, timeout: 35_000 });

    const readyDl = Date.now() + 15_000;
    let running = false;
    while (Date.now() < readyDl) {
      try {
        const out = execSafe("paseo", ["--home", tmpHome, "plugin", "ls"], { cwd: REAL_TMP_DIR, timeout: 8000 });
        if (/paseo-multi-repo\s+running\s+yes/i.test(out)) {
          running = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!running) throw new Error(`隔离 daemon 启动后 paseo-multi-repo 未进入 running: ${pluginDir}`);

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
    // Standards P1-3: 任何半初始化失败均在 catch 内强制完整清理后再重抛
    const cleanupResult = await stopAndClean().catch((cleanErr) => ({
      ok: false,
      cleanupError: String(cleanErr?.message || cleanErr),
    }));
    err.cleanupResult = cleanupResult;
    throw err;
  }
}

function assertCleanupPassed(cleanup, label) {
  assert.ok(cleanup && cleanup.ok === true, `${label} 资源清理未满足 PASS 硬门禁: ${JSON.stringify(cleanup)}`);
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

async function openChromeAndConnect({ state, width = 1280, height = 800, deviceScaleFactor = 2, profileName = "web", tracePath = null }) {
  const browser = await chromium.launch({
    executablePath: CHROME_EXECUTABLE,
    headless: process.env.PASEO_E2E_HEADED === "1" ? false : true,
    args: ["--disable-features=LocalNetworkAccessChecks", "--allow-insecure-localhost"],
  });
  const browserEntry = { context: null, browser };
  state.browsers.push(browserEntry);
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor,
    locale: "zh-CN",
  });
  browserEntry.context = context;
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(sanitizeEvidenceText(msg.text()).slice(0, 400));
  });
  page.on("pageerror", (err) => {
    pageErrors.push(sanitizeEvidenceText(String(err?.message || err)).slice(0, 400));
  });

  await gotoWithRetry(page, PASEO_APP_URL, 2);
  await page.getByText("直接连接", { exact: false }).waitFor({ timeout: 90_000 });
  await page.getByText("直接连接", { exact: false }).click();
  await page.locator('input[aria-label="Host"], input[type="url"]').first().fill("127.0.0.1");
  await page.locator('input[aria-label="端口"]').first().fill(String(state.port));
  await page.getByText("连接", { exact: true }).click();
  await page.waitForFunction(() => !window.location.pathname.includes("/welcome"), null, { timeout: 25_000 });
  await page.waitForTimeout(900);

  if (tracePath) {
    fs.mkdirSync(path.dirname(tracePath), { recursive: true });
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
    state.traces.push({ context, tracePath });
  }

  return { context, page, consoleErrors, pageErrors };
}

async function switchToMultiRepoSidebarView(page, wsTitle) {
  const rowLoc = page.locator(`[aria-label="多仓工作区 ${wsTitle}"]`).first();
  if (await rowLoc.isVisible().catch(() => false)) return;

  const vp = page.viewportSize();
  const isNarrow = vp && vp.width < 680;
  if (isNarrow) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(350);
  }

  if (!(await rowLoc.isVisible().catch(() => false))) {
    await clickFirstVisible(
      page,
      [
        (p) => p.locator('[aria-label*="设置" i], [aria-label*="Settings" i]'),
        (p) => p.locator('a[href*="/settings"]'),
        (p) => p.getByRole("button", { name: /设置|Settings/i }),
      ],
      5000,
    );
    await page.waitForTimeout(500);
    await clickFirstVisible(
      page,
      [(p) => p.getByText(/^侧边栏$|^Sidebar$/i), (p) => p.getByText(/侧边栏|Sidebar/i)],
      5000,
    );
    await page.waitForTimeout(450);

    const viewTrigger = page.locator('[aria-label^="视图:"], [aria-label^="View:"], [aria-label*="视图"]').first();
    if (await viewTrigger.isVisible().catch(() => false)) {
      const expanded = await viewTrigger.getAttribute("aria-expanded").catch(() => null);
      if (expanded !== "true") {
        await viewTrigger.click();
        await page.waitForTimeout(350);
      }
    }
    await clickFirstVisible(
      page,
      [
        (p) => p.getByText("Workspaces (Multi-Repo)", { exact: true }),
        (p) => p.getByText("Workspaces (Multi-Repo)", { exact: false }),
      ],
      5000,
    );
    await page.waitForTimeout(500);

    for (let i = 0; i < 3; i++) {
      if (!page.url().includes("/settings")) break;
      const closed = await clickFirstVisible(
        page,
        [
          (p) => p.getByText(/^返回$|^Back$/i),
          (p) => p.locator('[aria-label*="关闭设置" i], [aria-label*="Close Settings" i]'),
        ],
        2000,
      );
      if (!closed) await page.keyboard.press("Escape").catch(() => {});
      await page.waitForTimeout(400);
    }
  }

  if (isNarrow) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForTimeout(450);
  }
  await rowLoc.waitFor({ state: "visible", timeout: 8000 });
}

async function openNarrowDrawer(page, wsTitle) {
  const rowLoc = page.locator(`[aria-label="多仓工作区 ${wsTitle}"]`).first();
  const isRowInViewport = async () => {
    return await rowLoc.evaluate((node) => {
      const r = node.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.right <= 0 || r.left >= window.innerWidth) return false;
      const el = document.elementFromPoint(r.left + Math.min(40, r.width / 2), r.top + r.height / 2);
      return Boolean(el && (node === el || node.contains(el)));
    }).catch(() => false);
  };
  if (await isRowInViewport()) return true;

  await clickFirstVisible(
    page,
    [
      (p) => p.locator('[aria-label*="打开侧边栏" i], [aria-label*="Open sidebar" i], [aria-label*="侧边栏" i], [aria-label*="Sidebar" i], [aria-label*="menu" i]'),
    ],
    1500,
  );
  await page.waitForTimeout(350);
  if (await isRowInViewport()) return true;

  await page.mouse.click(34, 36);
  await page.waitForTimeout(500);
  const opened = await isRowInViewport();
  assert.equal(opened, true, "窄屏移动抽屉打开失败，多仓工作区行未进入可视区域");
  return opened;
}

async function expandTreeRowsForScreenshot(page, fixtures) {
  const directRow = page.locator(`[aria-label*="${fixtures.multiWs.leadAgentTitle.slice(0, 16)}"]`).first();
  await directRow.waitFor({ state: "visible", timeout: 5000 });
  const expandBtn = page.locator('[aria-label="展开下级会话"]').first();
  if (await expandBtn.isVisible().catch(() => false)) {
    await expandBtn.click();
    await page.waitForTimeout(300);
  }
}

async function detectActiveTheme(page) {
  return await page.evaluate(() => {
    const htmlClass = document.documentElement.className || "";
    const dataTheme = document.documentElement.getAttribute("data-theme") || document.body.getAttribute("data-theme") || "";
    const colorScheme = window.getComputedStyle(document.documentElement).colorScheme || "";
    const bg = window.getComputedStyle(document.body).backgroundColor || "";
    if (/dark/i.test(dataTheme) || /\bdark\b/i.test(htmlClass) || /dark/i.test(colorScheme)) return "dark";
    if (/light/i.test(dataTheme) || /\blight\b/i.test(htmlClass) || /light/i.test(colorScheme)) return "light";
    const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (m) {
      const lum = (Number(m[1]) * 299 + Number(m[2]) * 587 + Number(m[3]) * 114) / 1000;
      return lum < 128 ? "dark" : "light";
    }
    return "unknown";
  });
}

async function runBaselineCapture({ baselineSha, runId, evid18Dir }) {
  const { baselineRoot, baselinePluginDir } = prepareBaselinePluginCopy(baselineSha, runId);
  let stopAndClean = null;
  let cleanup = null;
  try {
    const manifestPath = path.join(evid18Dir, "baseline-manifest.json");
    const sourceManifest = collectSourceManifest(baselinePluginDir, `baseline-${baselineSha.slice(0, 7)}`);
    const session = await startIsolatedPluginSession({
      pluginDir: baselinePluginDir,
      sessionId: `mob001-base-${runId}`,
      extraCleanupDirs: [baselineRoot],
    });
    const state = session.state;
    stopAndClean = session.stopAndClean;

    const fixtures = await seedMob001Data({
      state,
      manifestPath,
      runId: `base-${runId}`,
    });

    // 1. 基线 1280x800 桌面实拍、几何与配对桌面对照观测
    const { page, consoleErrors, pageErrors } = await openChromeAndConnect({
      state,
      width: 1280,
      height: 800,
      deviceScaleFactor: 2,
      profileName: "baseline-main",
    });
    await switchToMultiRepoSidebarView(page, fixtures.multiWs.title);
    await expandTreeRowsForScreenshot(page, fixtures);
    await page.waitForTimeout(400);

    const desktopTheme = await detectActiveTheme(page);
    const collapseBtn = page.locator('[aria-label="收起顶部菜单"], [aria-label="展开顶部菜单"]').first();
    const hasCollapseBtn = await collapseBtn.isVisible().catch(() => false);
    const attrBeforeToggle = await page.evaluate(() =>
      document.documentElement.getAttribute("data-paseo-multi-repo-host-nav-collapsed"),
    );
    let collapsedStateAfterFirstClick = null;
    if (hasCollapseBtn) {
      await collapseBtn.click();
      await page.waitForTimeout(250);
      collapsedStateAfterFirstClick = await page.evaluate(() =>
        document.documentElement.getAttribute("data-paseo-multi-repo-host-nav-collapsed"),
      );
      const restoreBtn = page.locator('[aria-label="收起顶部菜单"], [aria-label="展开顶部菜单"]').first();
      if (await restoreBtn.isVisible().catch(() => false)) {
        await restoreBtn.click();
        await page.waitForTimeout(250);
      }
    }

    const singleRowDesktop = page.locator(`[aria-label="打开会话 ${fixtures.singleOneWs.title}"]`).first();
    const singleRowMenuBtn = page.locator(`[aria-label*="工作区 ${fixtures.singleOneWs.title} 操作菜单"]`).first();
    const menuVisibleBeforeHover = await singleRowMenuBtn.isVisible().catch(() => false);
    await singleRowDesktop.hover();
    await page.waitForTimeout(200);
    const menuVisibleOnHover = await singleRowMenuBtn.isVisible().catch(() => false);
    const beforeDesktopPath = path.join(evid18Dir, "before-1280x800.png");
    await page.screenshot({ path: beforeDesktopPath });
    const baselineGeo1280 = await inspectSidebarGeometry(page, { requireDrawerOnNarrow: false });
    fs.writeFileSync(path.join(evid18Dir, "baseline-geometry-1280.json"), JSON.stringify(baselineGeo1280, null, 2), "utf8");

    let desktopMenuHasArchiveCurrent = null;
    let desktopMenuHasSafeArchive = null;
    let desktopMenuError = null;
    if (menuVisibleOnHover) {
      try {
        await singleRowMenuBtn.click({ timeout: 5000 });
        await page.waitForTimeout(300);
        desktopMenuHasArchiveCurrent = await page.getByText("归档当前会话", { exact: false }).first().isVisible().catch(() => false);
        desktopMenuHasSafeArchive = await page.getByText("安全归档工作区", { exact: false }).first().isVisible().catch(() => false);
        await page.keyboard.press("Escape");
        await page.waitForTimeout(250);
      } catch (err) {
        desktopMenuError = String(err?.message || err).slice(0, 200);
      }
    }

    // 基线宽屏实际导航与多仓 Diff 入口核验
    const multiRowDesktop = page.locator(`[aria-label="多仓工作区 ${fixtures.multiWs.title}"]`).first();
    await multiRowDesktop.click({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(400);
    const navigatedUrlDesktop = page.url();
    const multiMenuBtnDesktop = page.locator(`[aria-label="多仓工作区 ${fixtures.multiWs.title} 操作菜单"]`).first();
    await multiRowDesktop.hover().catch(() => {});
    await page.waitForTimeout(200);
    let hasDiffEntry = false;
    let diffPanelOpened = false;
    if (await multiMenuBtnDesktop.isVisible().catch(() => false)) {
      try {
        await multiMenuBtnDesktop.click({ timeout: 5000 });
        await page.waitForTimeout(300);
        const diffItem = page.getByText("聚焦多仓 Diff 面板", { exact: false }).first();
        hasDiffEntry = await diffItem.isVisible().catch(() => false);
        if (hasDiffEntry) {
          await diffItem.click({ timeout: 5000 });
          const diffLocator = page.getByText(/Multi-Repo Changes|多仓变更|无变更|Diff|暂存|Commit|刷新/i).first();
          diffPanelOpened = await diffLocator.waitFor({ state: "visible", timeout: 3500 }).then(() => true).catch(() => false);
        } else {
          await page.keyboard.press("Escape");
          await page.waitForTimeout(200);
        }
      } catch {}
    }

    // 2. 基线 390x844 窄屏实拍与真实抽屉根 DOM 归属采集
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(500);
    await openNarrowDrawer(page, fixtures.multiWs.title);
    await expandTreeRowsForScreenshot(page, fixtures);
    await page.waitForTimeout(400);

    const beforeNarrowPath = path.join(evid18Dir, "before-390x844.png");
    await page.screenshot({ path: beforeNarrowPath });
    const baselineGeo390 = await inspectSidebarGeometry(page, { requireDrawerOnNarrow: true });
    fs.writeFileSync(path.join(evid18Dir, "baseline-geometry-390.json"), JSON.stringify(baselineGeo390, null, 2), "utf8");

    cleanup = await stopAndClean();
    assertCleanupPassed(cleanup, "baseline");
    cleanupMob001Manifest({ manifestPath, tempPaths: [] });

    return {
      ok: true,
      baselineSha,
      sourceManifest,
      desktop1280: {
        theme: desktopTheme,
        hasCollapseBtn,
        attrBeforeToggle,
        collapsedStateAfterFirstClick,
        hoverReveal: { beforeHover: menuVisibleBeforeHover, onHover: menuVisibleOnHover },
        desktopMenuHasArchiveCurrent,
        desktopMenuHasSafeArchive,
        navigatedUrlDesktop,
        hasDiffEntry,
        diffPanelOpened,
      },
      screenshots: {
        before1280: beforeDesktopPath,
        before390: beforeNarrowPath,
      },
      geometry1280: baselineGeo1280,
      geometry390: baselineGeo390,
      consoleErrors,
      pageErrors,
      cleanup,
    };
  } catch (err) {
    if (!cleanup && stopAndClean) {
      cleanup = await stopAndClean().catch(() => null);
    }
    safeRmTmp(baselineRoot);
    throw err;
  }
}

async function runCandidateAcceptance({ runId, artifactsDir, evid04Dir, evid05Dir, evid18Dir, baselineReport }) {
  const manifestPath = path.join(artifactsDir, "candidate-manifest.json");
  const tracePath = path.join(evid18Dir, "candidate-trace.zip");
  const sourceManifest = collectSourceManifest(PLUGIN_ROOT_DIR, `candidate-${runId}`);

  const results = {
    runId,
    env: collectEnvironmentSummary(),
    sourceManifest,
    desktop1280: {},
    mr04Scenarios: {},
    mr05Geometry: null,
    mr05MenusAndFocus: {},
    mr01And03: {},
    consoleErrors: [],
    pageErrors: [],
    cleanup: null,
  };

  const { state, stopAndClean } = await startIsolatedPluginSession({
    pluginDir: PLUGIN_ROOT_DIR,
    sessionId: `mob001-cand-${runId}`,
  });

  try {
    const fixtures = await seedMob001Data({
      state,
      manifestPath,
      runId,
    });

    const browser = await openChromeAndConnect({
      state,
      width: 1280,
      height: 800,
      deviceScaleFactor: 2,
      profileName: "candidate-main",
      tracePath,
    });
    const { page } = browser;
    await switchToMultiRepoSidebarView(page, fixtures.multiWs.title);
    await expandTreeRowsForScreenshot(page, fixtures);
    await page.waitForTimeout(400);

    // 1. 桌面宽屏 (1280x800) 强断言：主题、折叠按钮切换、hover 显隐、单主菜单零「归档当前会话」、宽屏导航与 Diff 入口
    const desktopTheme = await detectActiveTheme(page);
    const desktopGeo = await inspectSidebarGeometry(page, { requireDrawerOnNarrow: false });
    const collapseBtn = page.locator('[aria-label="收起顶部菜单"], [aria-label="展开顶部菜单"]').first();
    const hasCollapseBtn = await collapseBtn.isVisible().catch(() => false);
    assert.equal(hasCollapseBtn, true, "桌面 1280x800 必须可见「收起顶部菜单 / 展开顶部菜单」折叠按钮");

    const attrBeforeToggle = await page.evaluate(() =>
      document.documentElement.getAttribute("data-paseo-multi-repo-host-nav-collapsed"),
    );
    await collapseBtn.click();
    await page.waitForTimeout(250);
    const collapsedStateAfterFirstClick = await page.evaluate(() => ({
      attr: document.documentElement.getAttribute("data-paseo-multi-repo-host-nav-collapsed"),
      storage: localStorage.getItem("paseo-multi-repo.ui-state.v1"),
    }));
    assert.notEqual(
      collapsedStateAfterFirstClick.attr,
      attrBeforeToggle,
      "点击折叠按钮后 data-paseo-multi-repo-host-nav-collapsed 必须切换",
    );
    assert.equal(collapsedStateAfterFirstClick.attr, "true", "首次点击折叠后应变为 true");
    assert.equal(
      JSON.parse(collapsedStateAfterFirstClick.storage || "{}").hostHeaderNavCollapsed,
      true,
      "点击折叠后 localStorage hostHeaderNavCollapsed 应持久化为 true",
    );

    // 再次点击恢复展开
    const expandBtnAgain = page.locator('[aria-label="展开顶部菜单"]').first();
    await expandBtnAgain.click();
    await page.waitForTimeout(250);
    const collapsedStateAfterRestore = await page.evaluate(() => ({
      attr: document.documentElement.getAttribute("data-paseo-multi-repo-host-nav-collapsed"),
      storage: localStorage.getItem("paseo-multi-repo.ui-state.v1"),
    }));
    assert.equal(collapsedStateAfterRestore.attr, "false", "再次点击展开后应恢复 false");

    // 悬停单仓行检验桌面 hover-reveal 与菜单不含「归档当前会话」
    const singleRow = page.locator(`[aria-label="打开会话 ${fixtures.singleOneWs.title}"]`).first();
    const singleRowMenuBtn = page.locator(`[aria-label="单仓工作区 ${fixtures.singleOneWs.title} 操作菜单"]`).first();
    const menuVisibleBeforeHover = await singleRowMenuBtn.isVisible().catch(() => false);
    await singleRow.hover();
    await page.waitForTimeout(200);
    const menuVisibleOnHover = await singleRowMenuBtn.isVisible().catch(() => false);
    assert.equal(menuVisibleBeforeHover, false, "桌面 1280x800 非 hover 时单仓行尾菜单按钮应隐藏");
    assert.equal(menuVisibleOnHover, true, "桌面 1280x800 hover 时单仓行尾操作按钮必须显示");

    const afterDesktopPath = path.join(evid18Dir, "after-1280x800.png");
    await page.screenshot({ path: afterDesktopPath });

    await singleRowMenuBtn.click({ force: true });
    await page.waitForTimeout(300);
    const desktopMenuHasArchiveCurrent = await page.getByText("归档当前会话", { exact: false }).first().isVisible().catch(() => false);
    const desktopMenuHasSafeArchive = await page.getByText("安全归档工作区", { exact: false }).first().isVisible().catch(() => false);
    assert.equal(desktopMenuHasSafeArchive, true, "桌面单主菜单应保留「安全归档工作区」");
    assert.equal(desktopMenuHasArchiveCurrent, false, "Spec P1-3: 桌面 1280x800 单主菜单绝不可渲染「归档当前会话」");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);

    // 宽屏 1280x800 实际导航与多仓 Diff 入口核验
    const multiRowDesktop = page.locator(`[aria-label="多仓工作区 ${fixtures.multiWs.title}"]`).first();
    await multiRowDesktop.click();
    await page.waitForTimeout(400);
    const navigatedUrlDesktop = page.url();
    const multiMenuBtnDesktop = page.locator(`[aria-label="多仓工作区 ${fixtures.multiWs.title} 操作菜单"]`).first();
    await multiRowDesktop.hover();
    await page.waitForTimeout(200);
    await multiMenuBtnDesktop.click({ force: true });
    await page.waitForTimeout(300);
    const diffMenuItem = page.getByText("聚焦多仓 Diff 面板", { exact: false }).first();
    const hasDiffEntry = await diffMenuItem.isVisible().catch(() => false);
    assert.equal(hasDiffEntry, true, "桌面 1280x800 多仓菜单必须可见「聚焦多仓 Diff 面板」");
    await diffMenuItem.click();
    const diffPanelLocator = page.getByText(/Multi-Repo Changes|多仓变更|无变更|Diff|暂存|Commit|刷新/i).first();
    const diffPanelOpened = await diffPanelLocator.waitFor({ state: "visible", timeout: 3500 }).then(() => true).catch(() => false);
    assert.equal(diffPanelOpened, true, "桌面 1280x800 点击「聚焦多仓 Diff 面板」必须打开 Diff 面板");

    results.desktop1280 = {
      theme: desktopTheme,
      hasHeaderCreate: desktopGeo.createButtonCount >= 1,
      hasHeaderAiCreate: desktopGeo.aiCreateButtonCount >= 1,
      hasCollapseBtn,
      attrBeforeToggle,
      collapsedStateAfterFirstClick,
      collapsedStateAfterRestore,
      hoverReveal: { beforeHover: menuVisibleBeforeHover, onHover: menuVisibleOnHover },
      desktopMenuHasArchiveCurrent,
      desktopMenuHasSafeArchive,
      navigatedUrlDesktop,
      hasDiffEntry,
      diffPanelOpened,
      screenshot: afterDesktopPath,
      geometry: desktopGeo,
    };

    // 2. MR-04 四场景
    // 场景④：同一页面 1280x800 -> 390x844 -> 1280x800（独立保存配对宽屏恢复结果）
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(500);
    await openNarrowDrawer(page, fixtures.multiWs.title);
    const narrowS4 = await inspectSidebarGeometry(page, { requireDrawerOnNarrow: true });
    results.mr04Scenarios.scenario4_narrow = {
      drawerRootInfo: narrowS4.drawerRootInfo,
      createButtonCount: narrowS4.createButtonCount,
      pluginCreateButtonCount: narrowS4.pluginCreateButtonCount,
      hostNavCreateButtonCount: narrowS4.hostNavCreateButtonCount,
      aiCreateButtonCount: narrowS4.aiCreateButtonCount,
      pluginAiCreateButtonCount: narrowS4.pluginAiCreateButtonCount,
      hostNavAiCreateButtonCount: narrowS4.hostNavAiCreateButtonCount,
      pluginHeaderItems: narrowS4.pluginHeaderItems,
      createCandidates: narrowS4.createCandidates,
      aiCreateCandidates: narrowS4.aiCreateCandidates,
      hostNavCollapsedAttr: narrowS4.hostNavCollapsedAttr,
    };

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(500);
    const s4RestoredDesktop = await inspectSidebarGeometry(page, { requireDrawerOnNarrow: false });
    results.mr04Scenarios.scenario4_restoredDesktop = {
      viewport: s4RestoredDesktop.viewport,
      createButtonCount: s4RestoredDesktop.createButtonCount,
      pluginCreateButtonCount: s4RestoredDesktop.pluginCreateButtonCount,
      aiCreateButtonCount: s4RestoredDesktop.aiCreateButtonCount,
      pluginAiCreateButtonCount: s4RestoredDesktop.pluginAiCreateButtonCount,
      pluginHeaderItems: s4RestoredDesktop.pluginHeaderItems,
      hostNavCollapsedAttr: s4RestoredDesktop.hostNavCollapsedAttr,
    };

    // 场景①：无历史存储首次 390x844
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    await page.evaluate((key) => localStorage.removeItem(key), UI_STORAGE_KEY);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1000);
    await openNarrowDrawer(page, fixtures.multiWs.title);
    const narrowFresh = await inspectSidebarGeometry(page, { requireDrawerOnNarrow: true });
    results.mr04Scenarios.scenario1_fresh = {
      drawerRootInfo: narrowFresh.drawerRootInfo,
      createButtonCount: narrowFresh.createButtonCount,
      pluginCreateButtonCount: narrowFresh.pluginCreateButtonCount,
      hostNavCreateButtonCount: narrowFresh.hostNavCreateButtonCount,
      aiCreateButtonCount: narrowFresh.aiCreateButtonCount,
      pluginAiCreateButtonCount: narrowFresh.pluginAiCreateButtonCount,
      hostNavAiCreateButtonCount: narrowFresh.hostNavAiCreateButtonCount,
      pluginHeaderItems: narrowFresh.pluginHeaderItems,
      createCandidates: narrowFresh.createCandidates,
      aiCreateCandidates: narrowFresh.aiCreateCandidates,
      hostNavCollapsedAttr: narrowFresh.hostNavCollapsedAttr,
    };

    // 场景②a：显式验证 hostHeaderNavCollapsed = false（窄屏检查 -> 切回宽屏，完整落盘 candidates 归属明细）
    await page.evaluate((key) => {
      localStorage.setItem(key, JSON.stringify({ hostHeaderNavCollapsed: false }));
    }, UI_STORAGE_KEY);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1000);
    await openNarrowDrawer(page, fixtures.multiWs.title);
    const narrowPrefFalse = await inspectSidebarGeometry(page, { requireDrawerOnNarrow: true });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(500);
    const desktopAfterPrefFalse = await inspectSidebarGeometry(page, { requireDrawerOnNarrow: false });
    results.mr04Scenarios.scenario2_prefFalse = {
      drawerRootInfo: narrowPrefFalse.drawerRootInfo,
      narrowHostNavAttr: narrowPrefFalse.hostNavCollapsedAttr,
      pluginCreateButtonCount: narrowPrefFalse.pluginCreateButtonCount,
      pluginAiCreateButtonCount: narrowPrefFalse.pluginAiCreateButtonCount,
      narrowPluginCreateCount: narrowPrefFalse.pluginCreateButtonCount,
      narrowPluginAiCreateCount: narrowPrefFalse.pluginAiCreateButtonCount,
      narrowHostNavCreateCount: narrowPrefFalse.hostNavCreateButtonCount,
      narrowHostNavAiCount: narrowPrefFalse.hostNavAiCreateButtonCount,
      pluginHeaderItems: narrowPrefFalse.pluginHeaderItems,
      createCandidates: narrowPrefFalse.createCandidates,
      aiCreateCandidates: narrowPrefFalse.aiCreateCandidates,
      restoredDesktopAttr: desktopAfterPrefFalse.hostNavCollapsedAttr,
      restoredDesktopHostNavAiCount: desktopAfterPrefFalse.hostNavAiCreateButtonCount,
      restoredDesktopPluginCreateCount: desktopAfterPrefFalse.pluginCreateButtonCount,
    };

    // 场景②b：显式验证 hostHeaderNavCollapsed = true（窄屏检查 + 场景③ 缺锚点 -> 切回宽屏，完整落盘 candidates 归属明细）
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(500);
    await page.evaluate((key) => {
      localStorage.setItem(key, JSON.stringify({ hostHeaderNavCollapsed: true }));
    }, UI_STORAGE_KEY);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1000);
    await openNarrowDrawer(page, fixtures.multiWs.title);
    const narrowPrefTrue = await inspectSidebarGeometry(page, { requireDrawerOnNarrow: true });

    // 场景③：移除 sidebar-nav-scroll 锚点（available=false）
    const anchorSim = await simulateMissingNavScrollAnchor(page);
    await page.waitForTimeout(200);
    const hostNavAfterRemove = await page.evaluate(() => document.querySelector('[data-testid="sidebar-nav-scroll"]'));
    const narrowNoAnchor = await inspectSidebarGeometry(page, { requireDrawerOnNarrow: true });
    await restoreNavScrollAnchor(page);
    results.mr04Scenarios.scenario3_missingAnchor = {
      anchorRemoved: anchorSim.existed,
      hostNavAfterRemove,
      drawerRootInfo: narrowNoAnchor.drawerRootInfo,
      createButtonCount: narrowNoAnchor.createButtonCount,
      pluginCreateButtonCount: narrowNoAnchor.pluginCreateButtonCount,
      pluginAiCreateButtonCount: narrowNoAnchor.pluginAiCreateButtonCount,
      pluginHeaderItems: narrowNoAnchor.pluginHeaderItems,
      createCandidates: narrowNoAnchor.createCandidates,
      aiCreateCandidates: narrowNoAnchor.aiCreateCandidates,
    };

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(500);
    const backToDesktopGeo = await inspectSidebarGeometry(page, { requireDrawerOnNarrow: false });
    results.mr04Scenarios.scenario2_prefTrue = {
      drawerRootInfo: narrowPrefTrue.drawerRootInfo,
      narrowHostNavAttr: narrowPrefTrue.hostNavCollapsedAttr,
      narrowCreateCount: narrowPrefTrue.createButtonCount,
      pluginCreateButtonCount: narrowPrefTrue.pluginCreateButtonCount,
      pluginAiCreateButtonCount: narrowPrefTrue.pluginAiCreateButtonCount,
      narrowPluginCreateCount: narrowPrefTrue.pluginCreateButtonCount,
      narrowPluginAiCreateCount: narrowPrefTrue.pluginAiCreateButtonCount,
      narrowHostNavCreateCount: narrowPrefTrue.hostNavCreateButtonCount,
      narrowHostNavAiCreateCount: narrowPrefTrue.hostNavAiCreateButtonCount,
      pluginHeaderItems: narrowPrefTrue.pluginHeaderItems,
      createCandidates: narrowPrefTrue.createCandidates,
      aiCreateCandidates: narrowPrefTrue.aiCreateCandidates,
      restoredDesktopAttr: backToDesktopGeo.hostNavCollapsedAttr,
      restoredDesktopPluginCreateCount: backToDesktopGeo.pluginCreateButtonCount,
      restoredDesktopHeaderCreate: backToDesktopGeo.hostNavCollapsedAttr === "true" && backToDesktopGeo.pluginCreateButtonCount === 1,
    };

    // 对比基线与候选在真实抽屉根内的条目差异
    results.mr04Scenarios.baselineVsCandidateDrawerDiff = {
      baseline390: {
        drawerRootFound: baselineReport.geometry390.drawerRootInfo.found,
        createButtonCount: baselineReport.geometry390.createButtonCount,
        pluginCreateButtonCount: baselineReport.geometry390.pluginCreateButtonCount,
        hostNavCreateButtonCount: baselineReport.geometry390.hostNavCreateButtonCount,
        aiCreateButtonCount: baselineReport.geometry390.aiCreateButtonCount,
        pluginAiCreateButtonCount: baselineReport.geometry390.pluginAiCreateButtonCount,
        hostNavAiCreateButtonCount: baselineReport.geometry390.hostNavAiCreateButtonCount,
        createCandidates: baselineReport.geometry390.createCandidates,
        aiCreateCandidates: baselineReport.geometry390.aiCreateCandidates,
      },
      candidate390Fresh: {
        drawerRootFound: narrowFresh.drawerRootInfo.found,
        createButtonCount: narrowFresh.createButtonCount,
        pluginCreateButtonCount: narrowFresh.pluginCreateButtonCount,
        hostNavCreateButtonCount: narrowFresh.hostNavCreateButtonCount,
        aiCreateButtonCount: narrowFresh.aiCreateButtonCount,
        pluginAiCreateButtonCount: narrowFresh.pluginAiCreateButtonCount,
        hostNavAiCreateButtonCount: narrowFresh.hostNavAiCreateButtonCount,
        createCandidates: narrowFresh.createCandidates,
        aiCreateCandidates: narrowFresh.aiCreateCandidates,
      },
    };

    // 3. MR-05 方案 A（390x844 无 hover 常显 +/···，4 组件 5 处全部存在，>=36px，零重叠，零溢出，菜单区分，P2-1 焦点回落）
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(500);
    await openNarrowDrawer(page, fixtures.multiWs.title);
    await expandTreeRowsForScreenshot(page, fixtures);
    await page.waitForTimeout(400);

    const afterNarrowPath = path.join(evid18Dir, "after-390x844.png");
    await page.screenshot({ path: afterNarrowPath });
    const mr05Geo = await inspectSidebarGeometry(page, { requireDrawerOnNarrow: true });
    results.mr05Geometry = { ...mr05Geo, screenshot: afterNarrowPath };

    // 强断言 4 组件 5 处 + 项目组 + / 子仓 + / 移除服务均在 390x844 无 hover 常显可见
    const expectedVisibleLabels = [
      `在 ${fixtures.multiWs.title} 新建会话`,
      `多仓工作区 ${fixtures.multiWs.title} 操作菜单`,
      `在 ${fixtures.singleOneWs.title} 新建会话`,
      `单仓工作区 ${fixtures.singleOneWs.title} 操作菜单`,
      `在 ${fixtures.singleMetaOneWs.title} 新建会话`,
      `聚合工作区 ${fixtures.singleMetaOneWs.title} 操作菜单`,
      `会话 ${fixtures.multiWs.leadAgentTitle}`,
      `子会话 ${fixtures.multiWs.subAgentTitle}`,
      `新建归属子仓 svc-a`,
      `新建归属子仓 svc-b`,
      `移除服务 svc-a`,
      `移除服务 svc-b`,
    ];
    const trailingLabels = mr05Geo.trailingButtons.map((b) => b.label);
    for (const prefix of expectedVisibleLabels) {
      const matched = trailingLabels.some((l) => l.startsWith(prefix));
      assert.equal(matched, true, `390x844 无 hover 常显缺少必要行尾控件: ${prefix}；实际=${JSON.stringify(trailingLabels)}`);
    }
    const hasProjectGroupPlus = trailingLabels.some((l) => l.startsWith("在 ") && l.endsWith(" 新建工作区"));
    assert.equal(hasProjectGroupPlus, true, "390x844 缺少项目分组头「+」按钮（在 <group> 新建工作区）");

    // 3a. 单仓单主会话 ··· 菜单区分「归档当前会话」与「安全归档工作区」+ 搜索框焦点 P2-1 验证（Escape + 遮罩关闭）
    const searchInput = page.locator('input[placeholder="筛选标题 / 分支 / 子仓 alias"]').first();
    await searchInput.waitFor({ state: "visible", timeout: 5000 });
    await searchInput.focus();
    await page.waitForTimeout(100);
    const searchFocusedBeforeMenu = await page.evaluate(() => document.activeElement?.getAttribute("placeholder") || null);
    assert.equal(searchFocusedBeforeMenu, "筛选标题 / 分支 / 子仓 alias", "打开菜单前焦点应位于搜索框");

    const singleOneMenuBtn = page.locator(`[aria-label*="工作区 ${fixtures.singleOneWs.title} 操作菜单"]`).first();
    await singleOneMenuBtn.waitFor({ state: "visible", timeout: 5000 });
    const singleOneBtnLabel = await singleOneMenuBtn.getAttribute("aria-label");
    await singleOneMenuBtn.click();
    await page.waitForTimeout(350);

    const hasArchiveSession = await page.getByText("归档当前会话", { exact: false }).first().isVisible().catch(() => false);
    const hasSafeArchiveWs = await page.getByText("安全归档工作区", { exact: false }).first().isVisible().catch(() => false);
    const afterMenuPath = path.join(evid18Dir, "after-390x844-menu.png");
    await page.screenshot({ path: afterMenuPath });

    await page.keyboard.press("Escape");
    await page.waitForTimeout(350);
    const focusAfterSingleEscape = await page.evaluate(() => ({
      ariaLabel: document.activeElement?.getAttribute("aria-label") || null,
      tagName: document.activeElement?.tagName?.toLowerCase() || null,
      placeholder: document.activeElement?.getAttribute("placeholder") || null,
    }));

    // 再次从搜索框获焦打开并点击真实 Modal 遮罩关闭（验证 P2-1 遮罩关闭路径 + 延迟焦点回落）
    await searchInput.focus();
    await page.waitForTimeout(100);
    await singleOneMenuBtn.click();
    await page.waitForTimeout(350);
    const backdropLoc = page.locator('[aria-label="底部面板背景"]').first();
    const hasBackdrop = await backdropLoc.isVisible().catch(() => false);
    if (hasBackdrop) {
      await backdropLoc.click({ position: { x: 10, y: 10 }, timeout: 3000 }).catch(async () => {
        await page.mouse.click(10, 10);
      });
    } else {
      await page.mouse.click(10, 10);
    }
    await page.getByText("安全归档工作区", { exact: false }).first().waitFor({ state: "hidden", timeout: 2500 }).catch(() => {});
    await page.waitForTimeout(250);
    const menuVisibleAfterMaskClick = await page.getByText("安全归档工作区", { exact: false }).first().isVisible();
    const focusAfterMaskClose = await page.evaluate(() => ({
      ariaLabel: document.activeElement?.getAttribute("aria-label") || null,
      tagName: document.activeElement?.tagName?.toLowerCase() || null,
      placeholder: document.activeElement?.getAttribute("placeholder") || null,
    }));

    results.mr05MenusAndFocus.singleRoot = {
      triggerLabel: singleOneBtnLabel,
      searchFocusedBeforeMenu,
      hasArchiveSession,
      hasSafeArchiveWs,
      focusReturnedAfterEscape: focusAfterSingleEscape.ariaLabel === singleOneBtnLabel,
      focusAfterEscape: focusAfterSingleEscape.ariaLabel,
      focusAfterEscapeDetail: focusAfterSingleEscape,
      menuClosedAfterMaskClick: !menuVisibleAfterMaskClick,
      focusReturnedAfterMaskClose: focusAfterMaskClose.ariaLabel === singleOneBtnLabel,
      focusAfterMaskClose: focusAfterMaskClose.ariaLabel,
      focusAfterMaskCloseDetail: focusAfterMaskClose,
      screenshot: afterMenuPath,
    };

    // 3b. 单仓 1-repo metadata ··· 菜单含「在工作区新建会话」+「安全归档工作区」（Spec P1-3）
    const singleMetaMenuBtn = page.locator(`[aria-label*="工作区 ${fixtures.singleMetaOneWs.title} 操作菜单"]`).first();
    await singleMetaMenuBtn.waitFor({ state: "visible", timeout: 5000 });
    const singleMetaBtnLabel = await singleMetaMenuBtn.getAttribute("aria-label");
    await singleMetaMenuBtn.click();
    await page.waitForTimeout(350);
    const metaHasQuickCreate = await page.getByText("在工作区新建会话", { exact: false }).first().isVisible().catch(() => false);
    const metaHasSafeArchive = await page.getByText("安全归档工作区", { exact: false }).first().isVisible().catch(() => false);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    const focusAfterMetaEscape = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") || null);
    results.mr05MenusAndFocus.singleMetaOneRepo = {
      triggerLabel: singleMetaBtnLabel,
      hasQuickCreate: metaHasQuickCreate,
      hasSafeArchiveWs: metaHasSafeArchive,
      focusReturnedToTrigger: focusAfterMetaEscape === singleMetaBtnLabel,
      focusAfterEscape: focusAfterMetaEscape,
    };

    // 3c. 直属会话 ··· 菜单含「归档会话」+ Escape 焦点回落（强制不可跳过）
    const directMenuBtn = page
      .locator(`[aria-label^="会话 ${fixtures.multiWs.leadAgentTitle.slice(0, 12)}"][aria-label$="操作菜单"]`)
      .first();
    await directMenuBtn.waitFor({ state: "visible", timeout: 5000 });
    const directLabel = await directMenuBtn.getAttribute("aria-label");
    await directMenuBtn.click();
    await page.waitForTimeout(300);
    const hasDirectArchive = await page.getByText("归档会话", { exact: false }).first().isVisible().catch(() => false);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    const focusAfterDirect = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") || null);
    results.mr05MenusAndFocus.directAgent = {
      triggerLabel: directLabel,
      hasArchiveSession: hasDirectArchive,
      focusReturnedToTrigger: focusAfterDirect === directLabel,
      focusAfterEscape: focusAfterDirect,
    };

    // 3d. 子会话 ··· 菜单含「归档会话」+ Escape 焦点回落（强制不可跳过）
    const subMenuBtn = page
      .locator(`[aria-label^="子会话 ${fixtures.multiWs.subAgentTitle.slice(0, 12)}"][aria-label$="操作菜单"]`)
      .first();
    await subMenuBtn.waitFor({ state: "visible", timeout: 5000 });
    const subLabel = await subMenuBtn.getAttribute("aria-label");
    await subMenuBtn.click();
    await page.waitForTimeout(300);
    const hasSubArchive = await page.getByText("归档会话", { exact: false }).first().isVisible().catch(() => false);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    const focusAfterSub = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") || null);
    results.mr05MenusAndFocus.subAgent = {
      triggerLabel: subLabel,
      hasArchiveSession: hasSubArchive,
      focusReturnedToTrigger: focusAfterSub === subLabel,
      focusAfterEscape: focusAfterSub,
    };

    // 4. MR-01/03 真实浏览器弹窗取消（抽屉不关闭）与 #1 新建工作区导航（抽屉收起）
    const multiPlusBtn = page.locator(`[aria-label="在 ${fixtures.multiWs.title} 新建会话"]`).first();
    await multiPlusBtn.waitFor({ state: "visible", timeout: 5000 });
    await multiPlusBtn.click();
    await page.waitForTimeout(350);
    const cancelBtn = page.getByText("取消", { exact: true }).first();
    const modalOpened = await cancelBtn.isVisible().catch(() => false);
    assert.equal(modalOpened, true, "点击多仓顶行「+」应打开 CreateSessionModal");
    await cancelBtn.click();
    await page.waitForTimeout(300);
    const drawerStillOpenAfterCancel = await page
      .locator(`[aria-label="多仓工作区 ${fixtures.multiWs.title}"]`)
      .first()
      .isVisible()
      .catch(() => false);
    results.mr01And03.modalCancelKeepsDrawer = { modalOpened, drawerStillOpenAfterCancel };

    const createBtn = page
      .locator('[data-testid="sidebar-ai-create-btn"], [data-testid="sidebar-compact-ai-create-btn"]')
      .locator("..")
      .locator('[aria-label="新建工作区"]')
      .first();
    await createBtn.waitFor({ state: "visible", timeout: 5000 });
    const createBtnInHostNav = await createBtn.evaluate((el) => Boolean(el.closest('[data-testid="sidebar-nav-scroll"]')));
    assert.equal(createBtnInHostNav, false, "Standards P1-3: 点击的「新建工作区」必须位于插件侧栏视图根内，不可命中宿主导航");

    // 点击前按 host.mjs 一致逻辑捕获已打开的宿主抽屉根并打探针标记
    const drawerRootVisibleBeforeNav = await page.evaluate(() => {
      const isVisible = (el) => {
        if (!el) return false;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        if (rect.right <= 0 || rect.left >= window.innerWidth) return false;
        return true;
      };
      const multiRow = document.querySelector('[aria-label^="多仓工作区 "]');
      const navScroll = document.querySelector('[data-testid="sidebar-nav-scroll"]');
      const backupNavScroll = document.querySelector('[data-testid-backup="sidebar-nav-scroll"]');
      const anchorSeed =
        (multiRow && isVisible(multiRow) ? multiRow : null) ||
        (navScroll && isVisible(navScroll) ? navScroll : null) ||
        (backupNavScroll && isVisible(backupNavScroll) ? backupNavScroll : null) ||
        document.querySelector('[role="complementary"], aside');
      let drawerRoot = null;
      let fallbackNarrowContainer = null;
      if (anchorSeed) {
        let cur = anchorSeed;
        while (cur && cur !== document.body && cur !== document.documentElement) {
          const r = cur.getBoundingClientRect();
          const role = cur.getAttribute("role");
          const style = window.getComputedStyle(cur);
          const tallEnough = r.height >= window.innerHeight * 0.6;
          if (r.width > 180 && r.width <= window.innerWidth && tallEnough) {
            if (role === "dialog" || role === "complementary" || cur.tagName.toLowerCase() === "aside" || style.position === "fixed") {
              drawerRoot = cur;
              break;
            }
            if (r.width < window.innerWidth - 4) {
              drawerRoot = cur;
            } else if (style.position === "absolute" || style.overflowY === "auto" || style.overflowY === "scroll") {
              fallbackNarrowContainer = cur;
            }
          }
          cur = cur.parentElement;
        }
        if (!drawerRoot) drawerRoot = fallbackNarrowContainer;
      }
      if (!drawerRoot || !isVisible(drawerRoot)) return { visible: false, chain: [] };
      drawerRoot.setAttribute("data-mob001-drawer-root-probe", "1");
      const r = drawerRoot.getBoundingClientRect();
      return {
        visible: true,
        tagName: drawerRoot.tagName.toLowerCase(),
        role: drawerRoot.getAttribute("role") || null,
        dataTestId: drawerRoot.getAttribute("data-testid") || null,
        rect: { left: r.left, top: r.top, width: r.width, height: r.height },
      };
    });
    assert.equal(drawerRootVisibleBeforeNav.visible, true, "Standards P1-3: 点击「新建工作区」前宿主抽屉根必须可见");

    await createBtn.click();
    const drawerRootClosedAfterNav = await page
      .waitForFunction(
        () => {
          const isDrawerRootVisible = (el) => {
            if (!el || !el.isConnected) return false;
            const style = window.getComputedStyle(el);
            if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            if (rect.right <= 0 || rect.left >= window.innerWidth) return false;
            if (style.pointerEvents === "none") {
              const cx = Math.floor(window.innerWidth / 2);
              const cy = Math.floor(window.innerHeight / 2);
              const topEl = document.elementFromPoint(cx, cy);
              if (!topEl || (el !== topEl && !el.contains(topEl))) return false;
            }
            return true;
          };
          const probed = document.querySelector('[data-mob001-drawer-root-probe="1"]');
          return !isDrawerRootVisible(probed);
        },
        null,
        { timeout: 3500 },
      )
      .then(() => true)
      .catch(() => false);
    const probedAfterNav = await page.evaluate(() => {
      const probed = document.querySelector('[data-mob001-drawer-root-probe="1"]');
      if (!probed) return { connected: false };
      const r = probed.getBoundingClientRect();
      const s = window.getComputedStyle(probed);
      const topEl = document.elementFromPoint(Math.floor(window.innerWidth / 2), Math.floor(window.innerHeight / 2));
      return {
        connected: true,
        rect: { left: r.left, top: r.top, width: r.width, height: r.height },
        display: s.display,
        visibility: s.visibility,
        opacity: s.opacity,
        position: s.position,
        pointerEvents: s.pointerEvents,
        topElInProbed: Boolean(topEl && (probed === topEl || probed.contains(topEl))),
        hasWorkspaceModeAi: Boolean(probed.querySelector('[data-testid="workspace-mode-ai"]')),
      };
    });
    const createPageRendered = await page
      .locator('[data-testid="workspace-mode-ai"]')
      .first()
      .waitFor({ state: "visible", timeout: 3500 })
      .then(() => true)
      .catch(() => false);
    results.mr01And03.createScreenNavDismissesDrawer = {
      createBtnInHostNav,
      drawerRootVisibleBeforeNav,
      drawerRootClosedAfterNav,
      probedAfterNav,
      createPageRendered,
      navigatedUrl: page.url(),
    };

    results.consoleErrors = browser.consoleErrors;
    results.pageErrors = browser.pageErrors;

    // 强断言汇总（全部通过后才落盘 PASS，绝不提前写报告）
    for (const [key, sc] of [
      ["场景①(初次)", results.mr04Scenarios.scenario1_fresh],
      ["场景②a(偏好false)", results.mr04Scenarios.scenario2_prefFalse],
      ["场景②b(偏好true)", results.mr04Scenarios.scenario2_prefTrue],
      ["场景③(缺锚点)", results.mr04Scenarios.scenario3_missingAnchor],
      ["场景④(切窄)", results.mr04Scenarios.scenario4_narrow],
    ]) {
      assert.equal(sc.drawerRootInfo?.found, true, `MR-04 ${key} 必须定位到真实抽屉根`);
      assert.equal(sc.pluginCreateButtonCount, 1, `MR-04 ${key} 抽屉内可命中插件主建区「新建工作区」必须 === 1`);
      assert.equal(sc.pluginAiCreateButtonCount, 1, `MR-04 ${key} 抽屉内可命中插件主建区「AI 建区」必须 === 1`);
      assert.equal(Array.isArray(sc.pluginHeaderItems) && sc.pluginHeaderItems.length === 0, true, `MR-04 ${key} 窄屏 pluginHeaderItems.length 必须 === 0`);
    }
    assert.equal(results.mr04Scenarios.scenario1_fresh.hostNavAiCreateButtonCount, 0, "MR-04 场景① 宿主导航内插件「AI 建区」必须 === 0");
    assert.equal(results.mr04Scenarios.scenario2_prefFalse.narrowHostNavAttr, "false", "MR-04 场景②a 偏好 false 应保留");
    assert.equal(results.mr04Scenarios.scenario2_prefFalse.restoredDesktopAttr, "false", "MR-04 场景②a 切回宽屏偏好 false 应保留");
    assert.equal(results.mr04Scenarios.scenario2_prefTrue.narrowHostNavAttr, "true", "MR-04 场景②b 偏好 true 应保留");
    assert.equal(results.mr04Scenarios.scenario2_prefTrue.narrowHostNavAiCreateCount, 0, "MR-04 场景②b 宿主导航 AI 建区 === 0");
    assert.equal(results.mr04Scenarios.scenario2_prefTrue.restoredDesktopHeaderCreate, true, "MR-04 场景②b 切回宽屏桌面偏好未恢复");
    assert.equal(results.mr04Scenarios.scenario3_missingAnchor.anchorRemoved, true, "MR-04 场景③ anchorRemoved 必须 === true");
    assert.equal(results.mr04Scenarios.scenario3_missingAnchor.hostNavAfterRemove, null, "MR-04 场景③ hostNavAfterRemove 必须 === null");
    assert.equal(results.mr04Scenarios.scenario4_restoredDesktop.pluginCreateButtonCount, 1, "MR-04 场景④ 切回宽屏插件主建区必须恢复 === 1");
    assert.equal(results.mr04Scenarios.scenario4_restoredDesktop.pluginAiCreateButtonCount, 1, "MR-04 场景④ 切回宽屏插件 AI 建区必须恢复 === 1");

    assert.equal(mr05Geo.undersizedButtons.length, 0, `存在小于36x36的行尾按钮: ${JSON.stringify(mr05Geo.undersizedButtons)}`);
    assert.equal(mr05Geo.buttonOverlaps.length, 0, `存在按钮重叠: ${JSON.stringify(mr05Geo.buttonOverlaps)}`);
    assert.equal(mr05Geo.titleOverlaps.length, 0, `存在标题与按钮重叠: ${JSON.stringify(mr05Geo.titleOverlaps)}`);
    assert.equal(mr05Geo.docOverflow, 0, `存在文档横向溢出: ${JSON.stringify(mr05Geo.docOverflow)}`);
    assert.equal(mr05Geo.sidebarOverflow, 0, `存在侧栏横向溢出: ${JSON.stringify(mr05Geo.sidebarOverflow)}`);

    assert.equal(results.mr05MenusAndFocus.singleRoot.hasArchiveSession, true, "单仓单主菜单缺少「归档当前会话」");
    assert.equal(results.mr05MenusAndFocus.singleRoot.hasSafeArchiveWs, true, "单仓单主菜单缺少「安全归档工作区」");
    assert.equal(results.mr05MenusAndFocus.singleRoot.focusReturnedAfterEscape, true, "P2-1: Escape 关闭菜单后焦点未回落原 ··· 按钮");
    assert.equal(results.mr05MenusAndFocus.singleRoot.menuClosedAfterMaskClick, true, "P2-1: 点击真实 Modal 遮罩后菜单必须关闭");
    assert.equal(results.mr05MenusAndFocus.singleMetaOneRepo.hasQuickCreate, true, "Spec P1-3: 1-repo metadata 菜单缺少「在工作区新建会话」");
    assert.equal(results.mr05MenusAndFocus.singleMetaOneRepo.hasSafeArchiveWs, true, "Spec P1-3: 1-repo metadata 菜单缺少「安全归档工作区」");
    assert.equal(results.mr05MenusAndFocus.directAgent.hasArchiveSession, true, "直属会话菜单缺少「归档会话」");
    assert.equal(results.mr05MenusAndFocus.directAgent.focusReturnedToTrigger, true, "直属会话菜单 Escape 后焦点未回落");
    assert.equal(results.mr05MenusAndFocus.subAgent.hasArchiveSession, true, "子会话菜单缺少「归档会话」");
    assert.equal(results.mr05MenusAndFocus.subAgent.focusReturnedToTrigger, true, "子会话菜单 Escape 后焦点未回落");
    assert.equal(results.mr01And03.modalCancelKeepsDrawer.drawerStillOpenAfterCancel, true, "弹窗取消后抽屉不应关闭");
    assert.equal(results.mr01And03.createScreenNavDismissesDrawer.drawerRootVisibleBeforeNav?.visible, true, "点击「新建工作区」前宿主抽屉根必须可见");
    assert.equal(
      results.mr01And03.createScreenNavDismissesDrawer.drawerRootClosedAfterNav,
      true,
      `点击插件侧栏「新建工作区」后宿主抽屉根必须隐藏或卸载: ${JSON.stringify(results.mr01And03.createScreenNavDismissesDrawer)}`,
    );
    assert.equal(results.mr01And03.createScreenNavDismissesDrawer.createPageRendered, true, "点击插件侧栏「新建工作区」后必须真实渲染新建工作区页面");

    assert.equal(results.consoleErrors.length, 0, `Standards P1-3: 候选运行存在 consoleErrors: ${JSON.stringify(results.consoleErrors)}`);
    assert.equal(results.pageErrors.length, 0, `Standards P1-3: 候选运行存在 pageErrors: ${JSON.stringify(results.pageErrors)}`);
    assert.equal(baselineReport.consoleErrors.length, 0, `Standards P1-3: 基线运行存在 consoleErrors: ${JSON.stringify(baselineReport.consoleErrors)}`);
    assert.equal(baselineReport.pageErrors.length, 0, `Standards P1-3: 基线运行存在 pageErrors: ${JSON.stringify(baselineReport.pageErrors)}`);

    results.cleanup = await stopAndClean();
    assertCleanupPassed(results.cleanup, "candidate");
    cleanupMob001Manifest({ manifestPath, tempPaths: [] });
    return results;
  } catch (err) {
    if (!results.cleanup) {
      results.cleanup = await stopAndClean().catch(() => null);
    }
    throw err;
  }
}

async function runLeakSelfTest() {
  let browserClosed = false;
  let injectedThrown = false;
  const fakeTempDir = path.join("/tmp/opencode", `mob001-leak-selftest-${Date.now().toString(36)}`);
  fs.mkdirSync(fakeTempDir, { recursive: true });
  const fakeBrowser = {
    async newContext() {
      throw new Error("INJECTED_NEW_CONTEXT_FAILURE");
    },
    async close() {
      browserClosed = true;
    },
  };
  const browsers = [];
  try {
    const browserEntry = { context: null, browser: fakeBrowser };
    browsers.push(browserEntry);
    await fakeBrowser.newContext();
  } catch (err) {
    injectedThrown = String(err?.message || err).includes("INJECTED_NEW_CONTEXT_FAILURE");
  } finally {
    for (const entry of browsers.splice(0)) {
      if (entry.browser) await entry.browser.close();
    }
    safeRmTmp(fakeTempDir);
  }
  assert.equal(injectedThrown, true, "故障注入必须触发 newContext 抛错");
  assert.equal(browserClosed, true, "newContext 抛错后必须调用 browser.close()");
  assert.equal(fs.existsSync(fakeTempDir), false, "异常退出后必须清理临时目录");
  return { status: "PASS", injectedThrown, browserClosed, tempDirCleaned: !fs.existsSync(fakeTempDir) };
}

async function main() {
  if (process.argv.includes("--self-test-leak")) {
    const res = await runLeakSelfTest();
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const opts = parseArgs(process.argv.slice(2));
  const evid04Dir = path.join(opts.artifactsDir, "EVID-MOB001-04");
  const evid05Dir = path.join(opts.artifactsDir, "EVID-MOB001-05");
  const evid18Dir = path.join(opts.artifactsDir, "EVID-MOB001-18");
  for (const d of [opts.artifactsDir, evid04Dir, evid05Dir, evid18Dir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  for (const stale of ["before-390x844.png", "before-1280x800.png", "after-390x844.png", "after-390x844-menu.png", "after-1280x800.png", "candidate-trace.zip"]) {
    const stalePath = path.join(evid18Dir, stale);
    if (fs.existsSync(stalePath)) fs.rmSync(stalePath, { force: true });
  }

  try {
    const baselineReport = await runBaselineCapture({
      baselineSha: opts.baseline,
      runId: opts.runId,
      evid18Dir,
    });

    const candidateReport = await runCandidateAcceptance({
      runId: opts.runId,
      artifactsDir: opts.artifactsDir,
      evid04Dir,
      evid05Dir,
      evid18Dir,
      baselineReport,
    });

    const requiredScreenshots = [
      "before-390x844.png",
      "before-1280x800.png",
      "after-390x844.png",
      "after-390x844-menu.png",
      "after-1280x800.png",
    ];
    const screenshots = requiredScreenshots.map((name) => {
      const p = path.join(evid18Dir, name);
      assert.equal(fs.existsSync(p), true, `缺少必选实拍截图: ${p}`);
      return { name, path: p, sha256: sha256File(p) };
    });

    const summary = {
      status: "PASS",
      runId: opts.runId,
      baselineSha: opts.baseline,
      timestampUtc: new Date().toISOString(),
      screenshots,
      baselineReport,
      candidateReport,
    };

    fs.writeFileSync(
      path.join(evid04Dir, "report.json"),
      JSON.stringify({ status: "PASS", runId: opts.runId, ...candidateReport.mr04Scenarios }, null, 2),
      "utf8",
    );
    fs.writeFileSync(
      path.join(evid05Dir, "report.json"),
      JSON.stringify({ status: "PASS", runId: opts.runId, geometry: candidateReport.mr05Geometry, menusAndFocus: candidateReport.mr05MenusAndFocus }, null, 2),
      "utf8",
    );
    fs.writeFileSync(path.join(evid18Dir, "report.json"), JSON.stringify(summary, null, 2), "utf8");
    fs.writeFileSync(path.join(opts.artifactsDir, "mob001-web-report.json"), JSON.stringify(summary, null, 2), "utf8");
    console.log(JSON.stringify({ status: "PASS", screenshots }, null, 2));
  } catch (err) {
    const failedPayload = {
      status: "FAILED",
      runId: opts.runId,
      baselineSha: opts.baseline,
      timestampUtc: new Date().toISOString(),
      error: String(err?.stack || err?.message || err),
    };
    for (const target of [
      path.join(evid04Dir, "report.json"),
      path.join(evid05Dir, "report.json"),
      path.join(evid18Dir, "report.json"),
      path.join(opts.artifactsDir, "mob001-web-report.json"),
    ]) {
      try {
        fs.writeFileSync(target, JSON.stringify(failedPayload, null, 2), "utf8");
      } catch {}
    }
    throw err;
  }
}

main().catch((err) => {
  console.error("[mob001-web] FAILED:", err);
  process.exit(1);
});
