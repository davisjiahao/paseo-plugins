/**
 * MOB001-T10 Batch 2 session-dock Electron 独立核验脚本（EVID-MOB001-21）。
 *
 * 严格遵循 Batch 1 规范：
 * 1. 严禁复用或干扰用户日常 /Applications/Paseo.app 客户端。
 * 2. 若未同时具备独立可控 Electron 二进制（--electron-bin / PASEO_ELECTRON_BIN）、
 *    独立隔离 Profile 目录（--user-data-dir / PASEO_ELECTRON_USER_DATA_DIR）
 *    与独立远程调试端口（--debug-port / PASEO_ELECTRON_DEBUG_PORT），
 *    则写入 status='UNEXECUTED_RESTRICTED' 到 EVID-MOB001-21/status.{md,json} 并以 exit 2 退出
 *    （不得伪造通过）。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const requireFromHere = createRequire(import.meta.url);
const PLUGIN_ROOT = path.resolve(import.meta.dirname, "../..");
const REPO_ROOT = path.resolve(PLUGIN_ROOT, "..");
const DEFAULT_ARTIFACTS = path.resolve(PLUGIN_ROOT, "test-results/mob001/batch2-qa-r1/EVID-MOB001-21");
const PLAYWRIGHT_PATH = process.env.PASEO_E2E_PLAYWRIGHT_PATH || "/opt/homebrew/lib/node_modules/playwright";

function parseArgs(argv) {
  const idxVal = (flag, fallback) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : fallback;
  };
  const debugPortRaw = idxVal("--debug-port", process.env.PASEO_ELECTRON_DEBUG_PORT || "");
  const debugPort = debugPortRaw ? Number(debugPortRaw) : null;
  return {
    artifactsDir: path.resolve(REPO_ROOT, idxVal("--artifacts", DEFAULT_ARTIFACTS)),
    electronBin: idxVal("--electron-bin", process.env.PASEO_ELECTRON_BIN || ""),
    userDataDir: idxVal("--user-data-dir", process.env.PASEO_ELECTRON_USER_DATA_DIR || ""),
    debugPort: Number.isInteger(debugPort) && debugPort > 0 ? debugPort : null,
    precheckOnly: argv.includes("--precheck"),
    writeRestrictedEvidence: argv.includes("--write-restricted-evidence"),
  };
}

async function runIsolatedElectronCdpChecks({ endpoint, opts }) {
  const { chromium } = requireFromHere(PLAYWRIGHT_PATH);
  const browser = await chromium.connectOverCDP(endpoint);
  try {
    const contexts = browser.contexts();
    const pages = contexts.flatMap((c) => c.pages());
    const page = pages[0] || (await (contexts[0] || (await browser.newContext())).newPage());
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(400);

    const hasSdCard = await page.locator(".sd-card").first().isVisible().catch(() => false);
    const hasPill = await page.locator('[data-paseo-subagent-pill="true"], [aria-label="打开会话监控面板"]').first().isVisible().catch(() => false);
    const screenshotPath = path.join(opts.artifactsDir, "electron-1280x800-sd-card.png");
    await page.screenshot({ path: screenshotPath });

    assert.equal(hasPill, true, "Electron 1280x800 必须可见 session-dock 胶囊");
    assert.equal(hasSdCard, true, "Electron 1280x800 必须可见 .sd-card");

    const passPayload = {
      evid: "EVID-MOB001-21",
      tc: "TC-MOB001-SH-02",
      mode: "isolated-electron-cdp",
      status: "PASS",
      statusLabel: "通过",
      timestampUtc: new Date().toISOString(),
      endpoint,
      isolatedConfig: {
        electronBin: opts.electronBin,
        userDataDir: opts.userDataDir,
        debugPort: opts.debugPort,
      },
      checks: { hasSdCard, hasPill },
      screenshot: screenshotPath,
    };
    fs.writeFileSync(path.join(opts.artifactsDir, "status.json"), JSON.stringify(passPayload, null, 2), "utf8");
    fs.writeFileSync(
      path.join(opts.artifactsDir, "status.md"),
      `# EVID-MOB001-21 · session-dock Electron 独立核验状态\n\n- **状态**：\`PASS\`（通过）\n- **CDP 端点**：${endpoint}\n- **截图**：${screenshotPath}\n`,
      "utf8",
    );
    console.log(JSON.stringify(passPayload, null, 2));
  } finally {
    await browser.close().catch(() => {});
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.artifactsDir, { recursive: true });

  const dailyAppBin = "/Applications/Paseo.app/Contents/MacOS/Paseo";
  const detectedDailyApp = fs.existsSync(dailyAppBin) ? dailyAppBin : null;
  const hasIsolatedBin = Boolean(opts.electronBin && fs.existsSync(opts.electronBin));
  const hasIsolatedProfile = Boolean(opts.userDataDir);
  const hasDebugPort = Boolean(opts.debugPort);
  const canLaunchIsolatedInstance = !opts.precheckOnly && hasIsolatedBin && hasIsolatedProfile && hasDebugPort;

  if (canLaunchIsolatedInstance) {
    const cdpOrigin = `http://127.0.0.1:${opts.debugPort}`;
    const probeUrl = `${cdpOrigin}/json/version`;
    let cdpReachable = false;
    let cdpEndpoint = cdpOrigin;
    let cdpError = null;
    try {
      const resp = await fetch(probeUrl, { signal: AbortSignal.timeout(3000) });
      cdpReachable = resp.ok;
      if (resp.ok) {
        const versionInfo = await resp.json().catch(() => null);
        const wsUrl = typeof versionInfo?.webSocketDebuggerUrl === "string" ? versionInfo.webSocketDebuggerUrl.trim() : "";
        if (/^wss?:\/\//i.test(wsUrl)) cdpEndpoint = wsUrl;
      }
    } catch (err) {
      cdpError = String(err?.message || err);
    }
    if (cdpReachable) {
      await runIsolatedElectronCdpChecks({ endpoint: cdpEndpoint, opts });
      return;
    }
    const restrictedPayload = {
      evid: "EVID-MOB001-21",
      tc: "TC-MOB001-SH-02",
      mode: "isolated-electron-cdp",
      status: "UNEXECUTED_RESTRICTED",
      statusLabel: "未测/受限",
      timestampUtc: new Date().toISOString(),
      reason: `已提供隔离 Electron 配置，但 CDP 端点 ${probeUrl} 不可达：${cdpError || "unreachable"}`,
      detectedDailyApp,
    };
    fs.writeFileSync(path.join(opts.artifactsDir, "status.json"), JSON.stringify(restrictedPayload, null, 2), "utf8");
    fs.writeFileSync(
      path.join(opts.artifactsDir, "status.md"),
      `# EVID-MOB001-21 · session-dock Electron 独立核验状态\n\n- **状态**：\`UNEXECUTED_RESTRICTED\`（未测/受限）\n- **原因**：${restrictedPayload.reason}\n`,
      "utf8",
    );
    console.log(JSON.stringify(restrictedPayload, null, 2));
    process.exitCode = opts.writeRestrictedEvidence ? 0 : 2;
    return;
  }

  const payload = {
    evid: "EVID-MOB001-21",
    tc: "TC-MOB001-SH-02",
    mode: opts.precheckOnly ? "precheck-only" : "restricted-no-isolated-electron-instance",
    status: "UNEXECUTED_RESTRICTED",
    statusLabel: "未测/受限",
    timestampUtc: new Date().toISOString(),
    detectedDailyApp,
    isolatedRequirements: {
      hasIsolatedBin,
      hasIsolatedProfile,
      hasDebugPort,
    },
    reason:
      "未提供独立隔离 Electron 测试二进制（PASEO_ELECTRON_BIN）、独立 Profile（PASEO_ELECTRON_USER_DATA_DIR）与远程调试端口（PASEO_ELECTRON_DEBUG_PORT）。按安全边界严禁连接或污染日常 /Applications/Paseo.app，登记为 UNEXECUTED_RESTRICTED 并以 exit 2 退出。",
  };

  fs.writeFileSync(path.join(opts.artifactsDir, "status.json"), JSON.stringify(payload, null, 2), "utf8");
  fs.writeFileSync(
    path.join(opts.artifactsDir, "status.md"),
    [
      "# EVID-MOB001-21 · session-dock Electron 独立核验状态",
      "",
      "- **状态**：`UNEXECUTED_RESTRICTED`（未测/受限）",
      `- **日常应用探测**：\`${detectedDailyApp || "未发现"}\`（严禁复用）`,
      `- **原因**：${payload.reason}`,
      "",
    ].join("\n"),
    "utf8",
  );
  console.log(JSON.stringify(payload, null, 2));
  process.exitCode = opts.writeRestrictedEvidence ? 0 : 2;
}

main().catch((err) => {
  console.error("[mob001-sd-electron] error:", err);
  process.exitCode = 1;
});
