/**
 * MOB001-T04 Batch 1 Electron 独立核验脚本（EVID-MOB001-20）。
 *
 * 语义规范（P2-3）：
 * 1. 明确区分「环境预检 / 受限登记」与「可控独立 Electron 测试实例接入」。
 * 2. 严禁复用或干扰用户日常 /Applications/Paseo.app 客户端。
 * 3. 若未同时具备独立可控 Electron 二进制（--electron-bin / PASEO_ELECTRON_BIN）、
 *    独立隔离 Profile 目录（--user-data-dir / PASEO_ELECTRON_USER_DATA_DIR）
 *    与独立远程调试端口（--debug-port / PASEO_ELECTRON_DEBUG_PORT），
 *    则写入 status='UNEXECUTED_RESTRICTED' 到 EVID-MOB001-20/status.{md,json} 并以 exit 2 退出
 *    （仅当显式传入 --write-restricted-evidence 时才以约定退出码 0 仅落盘受限证据）。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const requireFromHere = createRequire(import.meta.url);
const PLUGIN_ROOT = path.resolve(import.meta.dirname, "../..");
const REPO_ROOT = path.resolve(PLUGIN_ROOT, "..");
const DEFAULT_ARTIFACTS = path.resolve(PLUGIN_ROOT, "test-results/mob001/batch1-qa-r3/EVID-MOB001-20");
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

    const hasCreate = await page.locator('[aria-label="新建工作区"]').first().isVisible().catch(() => false);
    const hasAiCreate = await page.locator('[aria-label="AI 建区"]').first().isVisible().catch(() => false);
    const collapseBtn = page.locator('[aria-label="收起顶部菜单"], [aria-label="展开顶部菜单"]').first();
    const hasCollapseBtn = await collapseBtn.isVisible().catch(() => false);
    const screenshotPath = path.join(opts.artifactsDir, "electron-1280x800.png");
    await page.screenshot({ path: screenshotPath });

    assert.equal(hasCreate, true, "Electron 1280x800 必须可见「新建工作区」");
    assert.equal(hasAiCreate, true, "Electron 1280x800 必须可见「AI 建区」");
    assert.equal(hasCollapseBtn, true, "Electron 1280x800 必须可见「收起顶部菜单 / 展开顶部菜单」");

    const passPayload = {
      evid: "EVID-MOB001-20",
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
      checks: { hasCreate, hasAiCreate, hasCollapseBtn },
      screenshot: screenshotPath,
    };
    fs.writeFileSync(path.join(opts.artifactsDir, "status.json"), JSON.stringify(passPayload, null, 2), "utf8");
    fs.writeFileSync(
      path.join(opts.artifactsDir, "status.md"),
      `# EVID-MOB001-20 · Electron 独立核验状态\n\n- **状态**：\`PASS\`（通过）\n- **CDP 端点**：${endpoint}\n- **截图**：${screenshotPath}\n`,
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
  const checkedBins = [opts.electronBin, dailyAppBin].filter(Boolean);
  const detectedDailyApp = fs.existsSync(dailyAppBin) ? dailyAppBin : null;
  const hasIsolatedBin = Boolean(opts.electronBin && fs.existsSync(opts.electronBin));
  const hasIsolatedProfile = Boolean(opts.userDataDir);
  const hasDebugPort = Boolean(opts.debugPort);
  const canLaunchIsolatedInstance = !opts.precheckOnly && hasIsolatedBin && hasIsolatedProfile && hasDebugPort;

  if (canLaunchIsolatedInstance) {
    // 独立可控 Electron CDP 接入入口（需隔离 PASEO_ELECTRON_BIN + userDataDir + debugPort）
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
        if (/^wss?:\/\//i.test(wsUrl)) {
          cdpEndpoint = wsUrl;
        }
      }
    } catch (err) {
      cdpError = String(err?.message || err);
    }
    if (!cdpReachable) {
      const restricted = {
        evid: "EVID-MOB001-20",
        tc: "TC-MOB001-SH-02",
        mode: "isolated-electron-connect",
        status: "UNEXECUTED_RESTRICTED",
        statusLabel: "未测/受限",
        timestampUtc: new Date().toISOString(),
        checkedBins,
        detectedDailyApp,
        isolatedConfig: {
          electronBin: opts.electronBin,
          userDataDir: opts.userDataDir,
          debugPort: opts.debugPort,
        },
        reason: `已配置独立 Electron 参数，但可控调试端口 ${probeUrl} 不可达（${cdpError || "not reachable"}），依规登记 UNEXECUTED_RESTRICTED。`,
      };
      fs.writeFileSync(path.join(opts.artifactsDir, "status.json"), JSON.stringify(restricted, null, 2), "utf8");
      fs.writeFileSync(
        path.join(opts.artifactsDir, "status.md"),
        `# EVID-MOB001-20 · Electron 独立核验状态\n\n- **状态**：\`${restricted.status}\`（${restricted.statusLabel}）\n- **原因**：${restricted.reason}\n`,
        "utf8",
      );
      console.error(JSON.stringify(restricted, null, 2));
      process.exit(opts.writeRestrictedEvidence ? 0 : 2);
    }
    await runIsolatedElectronCdpChecks({ endpoint: cdpEndpoint, opts });
    return;
  }

  const missingReqs = [];
  if (!hasIsolatedBin) missingReqs.push("PASEO_ELECTRON_BIN / --electron-bin");
  if (!hasIsolatedProfile) missingReqs.push("PASEO_ELECTRON_USER_DATA_DIR / --user-data-dir");
  if (!hasDebugPort) missingReqs.push("PASEO_ELECTRON_DEBUG_PORT / --debug-port");
  const missingSummary = missingReqs.length > 0 ? missingReqs.join(", ") : "precheck-only 模式未启用独立实例";

  const statusPayload = {
    evid: "EVID-MOB001-20",
    tc: "TC-MOB001-SH-02",
    mode: opts.precheckOnly ? "precheck" : "isolated-instance-check",
    status: "UNEXECUTED_RESTRICTED",
    statusLabel: "未测/受限",
    timestampUtc: new Date().toISOString(),
    checkedBins,
    detectedDailyApp,
    missingIsolatedRequirements: missingReqs,
    reason: detectedDailyApp
      ? `仅检测到日常客户端 ${detectedDailyApp}，缺少独立可控测试实例参数（${missingSummary}）。为严防干扰日常客户端，登记 UNEXECUTED_RESTRICTED（严禁以 Web Playwright 替代）。`
      : `本机未检测到独立可控 Electron 测试实例（${missingSummary}），登记 UNEXECUTED_RESTRICTED。`,
    remediation: [
      "1. 使用隔离测试包与独立参数启动 Electron：--electron-bin <path> --user-data-dir <tmp-profile> --debug-port <port>。",
      "2. 在 1280x800 亮/暗主题下核验头部「新建工作区」「AI 建区」、host-nav-collapse 折叠偏好、hover 行尾交互、快捷键与右键菜单。",
      "3. 保留 Electron 实拍截图与过程日志至 EVID-MOB001-20/。",
    ],
  };

  const md = [
    "# EVID-MOB001-20 · Electron 独立核验状态",
    "",
    `- **状态**：\`${statusPayload.status}\`（${statusPayload.statusLabel}）`,
    `- **执行模式**：\`${statusPayload.mode}\``,
    `- **检查时间（UTC）**：${statusPayload.timestampUtc}`,
    `- **检测到的日常客户端**：${detectedDailyApp ?? "未发现"}`,
    `- **缺失的独立隔离接入参数**：${missingSummary}`,
    `- **受限原因**：${statusPayload.reason}`,
    "",
    "## 补测步骤",
    ...statusPayload.remediation.map((line) => `- ${line}`),
    "",
  ].join("\n");

  fs.writeFileSync(path.join(opts.artifactsDir, "status.md"), md, "utf8");
  fs.writeFileSync(path.join(opts.artifactsDir, "status.json"), JSON.stringify(statusPayload, null, 2), "utf8");
  console.log(JSON.stringify(statusPayload, null, 2));
  process.exit(opts.writeRestrictedEvidence ? 0 : 2);
}

main().catch((err) => {
  console.error("[mob001-electron] ERROR:", err);
  process.exit(1);
});
