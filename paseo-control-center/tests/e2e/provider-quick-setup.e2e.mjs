/**
 * PQS-01 / PQS-02 供应商快配、只读模型发现、手填元数据与异步旧回包守卫真实浏览器 E2E 模块。
 *
 * 可通过 `pcc.e2e.mjs --isolated` 集成调用，也可直接以 `node tests/e2e/provider-quick-setup.e2e.mjs --isolated` 定向独立执行。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";

const require = createRequire(import.meta.url);
const PLAYWRIGHT_PATH =
  process.env.PASEO_E2E_PLAYWRIGHT_PATH || "/opt/homebrew/lib/node_modules/playwright";
const CHROME_EXECUTABLE =
  process.env.PASEO_E2E_CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PASEO_APP_URL = process.env.PASEO_APP_URL || "https://app.paseo.sh";
const PLUGIN_ROOT_DIR = path.resolve(import.meta.dirname, "../..");

export async function startProviderDiscoveryMockServer() {
  const requests = [];
  const pendingStaleReleases = [];
  const slowStaleWaiters = [];

  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      requests.push({
        method: req.method ?? "GET",
        pathname: parsed.pathname,
        headers: { ...req.headers },
        body: Buffer.concat(chunks).toString("utf8"),
      });

      if (parsed.pathname.startsWith("/spy")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "spy-model" }] }));
        return;
      }

      if (parsed.pathname === "/anthropic/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "claude-sonnet-4-20250514",
                display_name: "Claude Sonnet 4",
                max_input_tokens: 200000,
                max_tokens: 64000,
              },
            ],
            has_more: false,
          }),
        );
        return;
      }

      if (parsed.pathname === "/openrouter/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "anthropic/claude-sonnet-4",
                name: "Claude Sonnet 4",
                context_length: 200000,
                top_provider: { max_completion_tokens: 64000 },
                architecture: { input_modalities: ["text", "image"] },
                supported_parameters: ["tools", "reasoning"],
              },
            ],
          }),
        );
        return;
      }

      if (parsed.pathname === "/err-401/v1/models") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "UPSTREAM_RAW_LEAK_GUARD" } }));
        return;
      }

      if (parsed.pathname === "/fast-new/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "fast-model-1" }] }));
        return;
      }

      if (parsed.pathname === "/slow-stale/v1/models") {
        const release = () => {
          if (res.writableEnded) return;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "stale-model-should-not-appear" }] }));
        };
        pendingStaleReleases.push(release);
        while (slowStaleWaiters.length > 0) {
          slowStaleWaiters.shift()();
        }
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    waitForSlowStaleRequest(targetCount = 1, timeoutMs = 10_000) {
      const current = requests.filter((r) => r.pathname === "/slow-stale/v1/models").length;
      if (current >= targetCount) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for /slow-stale request")), timeoutMs);
        const check = () => {
          const count = requests.filter((r) => r.pathname === "/slow-stale/v1/models").length;
          if (count >= targetCount) {
            clearTimeout(timer);
            resolve();
          } else {
            slowStaleWaiters.push(check);
          }
        };
        slowStaleWaiters.push(check);
      });
    },
    releaseAllStale() {
      while (pendingStaleReleases.length > 0) {
        pendingStaleReleases.shift()();
      }
    },
    close() {
      this.releaseAllStale();
      return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

async function checkHorizontalOverflow(page) {
  return page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  }));
}

export async function runProviderQuickSetupE2ESuite({
  page,
  saveShot,
  artifactsDir,
  screenshots,
  testSecrets = [],
}) {
  const mock = await startProviderDiscoveryMockServer();
  const createdIds = [];
  const results = {
    status: "FAIL",
    uiPolishChecked: false,
    presetZeroNetwork: false,
    discoveryAndReopen: false,
    failureAndManualFallback: false,
    staleGuardContinuousFetch: false,
    staleGuardKeyChange: false,
    viewports: {},
  };

  try {
    await page.getByTestId("pcc-tab-providers").click();
    await page.getByTestId("pcc-tab-panel-providers").waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForTimeout(300);

    // 打开「+ 新增账号」弹窗后再检查预设选择器（方案 A 表单弹窗化）
    await page.getByTestId("pcc-providers-add-account-btn").click();
    await page.getByTestId("pcc-account-modal").waitFor({ state: "visible", timeout: 8_000 });

    // 1. PQS-01 样式收口：去掉标题右侧旧 5 家硬编码提示；有可用变体时默认折叠受限区、仅受限条目时直接展开
    const formCardText = await page.getByTestId("pcc-preset-picker").locator("..").innerText();
    if (formCardText.includes("OpenAI / Anthropic / Gemini / DeepSeek / OpenRouter / 自定义")) {
      throw new Error("表单标题右侧仍残留旧 5 家硬编码提示");
    }

    const reqBeforePreset = mock.requests.length;
    await page.getByTestId("pcc-preset-quick-kimi").click();
    await page.getByTestId("pcc-preset-drilldown").waitFor({ state: "visible", timeout: 8_000 });
    const restrictedToggle = page.getByTestId("pcc-preset-restricted-toggle");
    await restrictedToggle.waitFor({ state: "visible", timeout: 8_000 });
    if (await page.getByTestId("pcc-preset-restricted-list").isVisible().catch(() => false)) {
      throw new Error("Kimi 有可用变体时受限模板区未默认折叠");
    }
    await saveShot(page, "pqs02-wide-kimi-collapsed.png", screenshots);
    await restrictedToggle.click();
    await page.getByTestId("pcc-preset-restricted-list").waitFor({ state: "visible", timeout: 8_000 });

    const searchInput = page.getByTestId("pcc-preset-search-input");
    await searchInput.fill("bedrock");
    await page.getByTestId("pcc-preset-item-aws-bedrock").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("pcc-preset-item-aws-bedrock").click();
    await page.getByTestId("pcc-preset-restricted-list").waitFor({ state: "visible", timeout: 8_000 });
    if (mock.requests.length !== reqBeforePreset) {
      throw new Error(`预设选择与下钻期间不应触发网络请求，实际请求数=${mock.requests.length - reqBeforePreset}`);
    }
    results.uiPolishChecked = true;
    results.presetZeroNetwork = true;

    // 2. 预设 -> 手动拉取 -> 勾选 + 手动补全限制 -> 保存 -> 重开编辑可读
    const anthroKey = testSecrets[0] || `sk-pqs02-e2e-anthro-${Date.now()}`;
    await page.getByTestId("pcc-preset-quick-anthropic").click();
    await page.getByTestId("pcc-account-label-input").fill("e2e-anthropic-pqs02");
    await page.getByTestId("pcc-account-baseurl-input").fill(`${mock.baseUrl}/anthropic`); // 先确定目标 URL 再输入对应凭据，避免换目标自动清空 Key
    await page.getByTestId("pcc-account-apikey-input").fill(anthroKey);
    await page.getByTestId("pcc-discover-models-btn").click();

    const discoveredList = page.getByTestId("pcc-discovered-models-list");
    await discoveredList.waitFor({ state: "visible", timeout: 10_000 });
    const discoveredText = await discoveredList.innerText();
    if (
      !discoveredText.includes("Claude Sonnet 4") ||
      !discoveredText.includes("上下文：未提供") ||
      !discoveredText.includes("最大输入：200K") ||
      !discoveredText.includes("最大输出：64K") ||
      !discoveredText.includes("能力：未提供")
    ) {
      throw new Error(`Anthropic 发现列表元数据展示不符合预期: ${discoveredText}`);
    }

    // 确认未自动提交，也未自动把模型写死勾选（预设默认模型 claude-sonnet-4-20250514 可手动切换/补充）
    const modelCheckbox = page.getByTestId("pcc-discovered-model-claude-sonnet-4-20250514");
    const isCheckedNow = (await modelCheckbox.getAttribute("aria-checked")) === "true";
    if (!isCheckedNow) {
      await modelCheckbox.click();
    }
    await page.getByTestId("pcc-discovered-edit-claude-sonnet-4-20250514").click();
    await page.getByTestId("pcc-manual-model-panel").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("pcc-manual-context-window-input").fill("200000");
    await page.getByTestId("pcc-manual-cap-reasoning").click(); // 未提供 -> 支持
    await page.getByTestId("pcc-manual-model-apply-btn").click();
    await saveShot(page, "pqs02-wide-discovery.png", screenshots);

    await page.getByTestId("pcc-account-save-btn").click();
    const anthroRow = page.locator('[data-testid^="pcc-account-row-"]').filter({ hasText: "e2e-anthropic-pqs02" });
    await anthroRow.waitFor({ state: "visible", timeout: 10_000 });
    const anthroRowTestId = await anthroRow.getAttribute("data-testid");
    const anthroAccountId = anthroRowTestId?.replace("pcc-account-row-", "");
    if (anthroAccountId) createdIds.push(anthroAccountId);

    const rowMetaText = await page.getByTestId(`pcc-account-metadata-${anthroAccountId}`).innerText();
    if (!rowMetaText.includes("200K") || !rowMetaText.includes("64K") || !rowMetaText.includes("推理")) {
      throw new Error(`保存后账号卡片未展示逐模型元数据: ${rowMetaText}`);
    }

    await page.getByTestId(`pcc-account-edit-${anthroAccountId}`).click();
    const reopenedMeta = await page.getByTestId("pcc-selected-model-meta-claude-sonnet-4-20250514").innerText();
    if (
      !reopenedMeta.includes("Claude Sonnet 4") ||
      !reopenedMeta.includes("上下文：200K") ||
      !reopenedMeta.includes("最大输入：200K") ||
      !reopenedMeta.includes("最大输出：64K") ||
      !reopenedMeta.includes("推理")
    ) {
      throw new Error(`重开编辑表单后逐模型元数据未一致读回: ${reopenedMeta}`);
    }
    const keyAfterReopen = await page.getByTestId("pcc-account-apikey-input").inputValue();
    if (keyAfterReopen !== "") {
      throw new Error("重开编辑表单不得回显 API Key");
    }
    await page.getByTestId("pcc-account-form-cancel-btn").click();
    results.discoveryAndReopen = true;

    // 3. 拉取失败保留草稿 + 手填模型与限制
    const manualKey = testSecrets[1] || `sk-pqs02-e2e-manual-${Date.now()}`;
    await page.getByTestId("pcc-providers-add-account-btn").click();
    await page.getByTestId("pcc-account-modal").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("pcc-preset-custom-btn").click();
    await page.getByTestId("pcc-account-label-input").fill("e2e-manual-pqs02");
    await page.getByTestId("pcc-account-apikey-input").fill(manualKey);
    await page.getByTestId("pcc-account-baseurl-input").fill(`${mock.baseUrl}/err-401`);
    await page.getByTestId("pcc-discover-models-btn").click();

    const errBanner = page.getByTestId("pcc-discover-error");
    await errBanner.waitFor({ state: "visible", timeout: 10_000 });
    const errText = await errBanner.innerText();
    if (errText.includes("UPSTREAM_RAW_LEAK_GUARD")) {
      throw new Error("上游错误体原始敏感字符串未脱敏即回显到 UI");
    }
    if ((await page.getByTestId("pcc-account-label-input").inputValue()) !== "e2e-manual-pqs02") {
      throw new Error("拉取失败后清空了已填写的账号名草稿");
    }

    await page.getByTestId("pcc-discover-manual-btn").click();
    await page.getByTestId("pcc-manual-model-panel").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("pcc-manual-model-id-input").fill("manual-model-1");
    await page.getByTestId("pcc-manual-context-window-input").fill("128000");
    await page.getByTestId("pcc-manual-max-output-tokens-input").fill("16384");
    await page.getByTestId("pcc-account-save-btn").click();

    const manualRow = page.locator('[data-testid^="pcc-account-row-"]').filter({ hasText: "e2e-manual-pqs02" });
    await manualRow.waitFor({ state: "visible", timeout: 10_000 });
    const manualAccountId = (await manualRow.getAttribute("data-testid"))?.replace("pcc-account-row-", "");
    if (manualAccountId) createdIds.push(manualAccountId);

    await page.getByTestId(`pcc-account-edit-${manualAccountId}`).click();
    const reopenedManual = await page.getByTestId("pcc-selected-model-meta-manual-model-1").innerText();
    if (
      !reopenedManual.includes("上下文：128K") ||
      !reopenedManual.includes("最大输入：未提供") ||
      !reopenedManual.includes("最大输出：16K")
    ) {
      throw new Error(`手填模型重开编辑读回不一致: ${reopenedManual}`);
    }
    await page.getByTestId("pcc-account-form-cancel-btn").click();
    await page.getByTestId("pcc-account-modal").waitFor({ state: "hidden", timeout: 8_000 });
    results.failureAndManualFallback = true;

    // 4. 异步竞态守卫：连续拉取 & 改 Key 后释放旧回包不得写状态
    await page.getByTestId("pcc-providers-add-account-btn").click();
    await page.getByTestId("pcc-account-modal").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("pcc-preset-custom-btn").click();
    await page.getByTestId("pcc-account-baseurl-input").fill(`${mock.baseUrl}/slow-stale`);
    await page.getByTestId("pcc-account-apikey-input").fill("sk-race-1");
    await page.getByTestId("pcc-discover-models-btn").click();
    await mock.waitForSlowStaleRequest(1);

    await page.getByTestId("pcc-account-baseurl-input").fill(`${mock.baseUrl}/fast-new`);
    await page.getByTestId("pcc-account-apikey-input").fill("sk-race-2");
    await page.getByTestId("pcc-discover-models-btn").click();
    await page.getByTestId("pcc-discovered-model-fast-model-1").waitFor({ state: "visible", timeout: 10_000 });

    mock.releaseAllStale();
    await page.waitForTimeout(350);
    const listAfterRaceA = await page.getByTestId("pcc-discovered-models-list").innerText();
    if (listAfterRaceA.includes("stale-model-should-not-appear") || !listAfterRaceA.includes("fast-model-1")) {
      throw new Error(`连续拉取旧回包覆盖了新结果: ${listAfterRaceA}`);
    }
    results.staleGuardContinuousFetch = true;

    // 4b. 改 Key 后释放慢请求旧回包
    await page.getByTestId("pcc-account-baseurl-input").fill(`${mock.baseUrl}/slow-stale`);
    await page.getByTestId("pcc-account-apikey-input").fill("sk-race-3");
    await page.getByTestId("pcc-discover-models-btn").click();
    await mock.waitForSlowStaleRequest(2);

    await page.getByTestId("pcc-account-apikey-input").fill("sk-race-4-changed");
    mock.releaseAllStale();
    await page.waitForTimeout(350);
    if ((await page.getByTestId("pcc-discovered-models-list").count()) > 0) {
      const listAfterRaceB = await page.getByTestId("pcc-discovered-models-list").innerText();
      if (listAfterRaceB.includes("stale-model-should-not-appear")) {
        throw new Error("改 Key 后旧回包仍然写入了模型发现列表");
      }
    }
    results.staleGuardKeyChange = true;
    await page.getByTestId("pcc-account-form-cancel-btn").click();
    // P2a+P3：脏态草稿取消必须先弹出未保存草稿保护横幅，再确认放弃关闭
    await page.getByTestId("pcc-account-dirty-guard").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("pcc-account-dirty-guard-discard").click();
    await page.getByTestId("pcc-account-modal").waitFor({ state: "hidden", timeout: 8_000 });

    // 5. 窄屏 390x844 与宽屏 1440x900 视口零横向溢出与实拍
    const prevViewport = page.viewportSize();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(200);
    results.viewports.wide = await checkHorizontalOverflow(page);
    if (results.viewports.wide.overflow) {
      throw new Error(`宽屏 1440x900 横向溢出: ${JSON.stringify(results.viewports.wide)}`);
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    results.viewports.narrow = await checkHorizontalOverflow(page);
    await saveShot(page, "pqs02-narrow-providers.png", screenshots);
    if (results.viewports.narrow.overflow) {
      throw new Error(`窄屏 390x844 横向溢出: ${JSON.stringify(results.viewports.narrow)}`);
    }
    if (prevViewport) {
      await page.setViewportSize(prevViewport);
      await page.waitForTimeout(200);
    }

    // 清理临时新建账号，确保下游流程无额外残留（方案 A 删除需经 ConfirmModal 确认）
    for (const id of createdIds) {
      const delBtn = page.getByTestId(`pcc-account-delete-${id}`);
      if ((await delBtn.count()) > 0) {
        await delBtn.click();
        const confirmOk = page.getByTestId("pcc-confirm-delete-account-ok");
        await confirmOk.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
        if ((await confirmOk.count()) > 0) {
          await confirmOk.click();
        }
        await page.getByTestId(`pcc-account-row-${id}`).waitFor({ state: "hidden", timeout: 8_000 }).catch(() => {});
      }
    }

    results.status = "PASS";
    return results;
  } finally {
    await mock.close().catch(() => {});
    if (artifactsDir) {
      fs.mkdirSync(artifactsDir, { recursive: true });
    }
  }
}

// 支持作为独立定向 Playwright 入口运行：`node tests/e2e/provider-quick-setup.e2e.mjs --isolated`
const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isDirectEntry) {
  const { chromium } = require(PLAYWRIGHT_PATH);
  const runId = `${Date.now()}`;
  const sandboxRoot = path.join(fs.realpathSync("/tmp"), `pqs02-ui-e2e-${runId}`);
  const sandboxHome = path.join(sandboxRoot, "home");
  const tmpPaseoHome = path.join(sandboxHome, ".paseo");
  const chromeUserDataDir = path.join(sandboxRoot, "chrome-profile");
  const artifactsDir = process.env.PASEO_E2E_ARTIFACTS_DIR || "/tmp/opencode/pcc-provider-pqs-02/ui";

  const isPortFree = (port) =>
    new Promise((resolve) => {
      const srv = net.createServer();
      srv.once("error", () => resolve(false));
      srv.once("listening", () => srv.close(() => resolve(true)));
      srv.listen(port, "127.0.0.1");
    });

  const probeFreePort = async (minPort, maxPort) => {
    for (let p = minPort; p <= maxPort; p += 1) {
      if (await isPortFree(p)) return p;
    }
    throw new Error(`No free port in ${minPort}-${maxPort}`);
  };

  const execSafe = (cmd, args, opts = {}) =>
    execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });

  fs.mkdirSync(artifactsDir, { recursive: true });
  fs.mkdirSync(path.join(tmpPaseoHome, "plugin-settings", "paseo-control-center"), { recursive: true });
  fs.mkdirSync(path.join(tmpPaseoHome, "control-center"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(sandboxHome, ".config"), { recursive: true });
  fs.mkdirSync(path.join(sandboxRoot, "tmp"), { recursive: true });
  fs.mkdirSync(chromeUserDataDir, { recursive: true });

  const isolatedEnv = {
    PATH: process.env.PATH || "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    HOME: sandboxHome,
    PASEO_HOME: tmpPaseoHome,
    XDG_CONFIG_HOME: path.join(sandboxHome, ".config"),
    TMPDIR: path.join(sandboxRoot, "tmp"),
    USER: process.env.USER || "pqs-e2e",
    LANG: "en_US.UTF-8",
    NODE_ENV: "test",
    PASEO_CC_GATEWAY_TOKEN: `pqs02_gw_tok_${runId}`,
  };

  let browserContext;
  let daemonStarted = false;
  const summary = {
    runId,
    status: "FAIL",
    consoleErrors: [],
    pageErrors: [],
    screenshots: [],
    pqs02: null,
  };

  try {
    const daemonPort = await probeFreePort(16920, 16999);
    const gatewayPort = await probeFreePort(17620, 17699);

    fs.writeFileSync(
      path.join(tmpPaseoHome, "config.json"),
      JSON.stringify(
        {
          version: 1,
          daemon: {
            listen: `127.0.0.1:${daemonPort}`,
            cors: { allowedOrigins: [PASEO_APP_URL] },
            relay: { enabled: false },
          },
          app: { baseUrl: PASEO_APP_URL },
          pluginsEnabled: true,
          plugins: {
            "paseo-control-center": {
              source: "directory",
              path: PLUGIN_ROOT_DIR,
              enabled: true,
            },
          },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(tmpPaseoHome, "plugin-settings", "paseo-control-center", "paseo_control_center.json"),
      JSON.stringify({ version: 1, values: { port: gatewayPort, snapshotRetention: 20, syncPolicy: "manual" } }, null, 2),
    );
    fs.writeFileSync(
      path.join(tmpPaseoHome, "control-center", "secrets.json"),
      JSON.stringify(
        {
          version: 1,
          gatewayTokenEpoch: 1,
          entries: {
            "gateway:local_bearer": {
              kind: "gateway_token",
              value: isolatedEnv.PASEO_CC_GATEWAY_TOKEN,
              updatedAt: new Date().toISOString(),
            },
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    daemonStarted = true;
    execSafe("paseo", ["daemon", "start", "--home", tmpPaseoHome, "--timeout", "60"], {
      env: isolatedEnv,
      timeout: 65_000,
    });

    const deadline = Date.now() + 40_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const lsOut = execSafe("paseo", ["--home", tmpPaseoHome, "plugin", "ls"], { env: isolatedEnv });
        const gwFree = await isPortFree(gatewayPort);
        if (/paseo-control-center\s+running\s+yes/i.test(lsOut) && !gwFree) {
          ready = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    if (!ready) throw new Error("Isolated daemon / paseo-control-center did not become ready in time");

    const browserProxyServer =
      process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || "";
    browserContext = await chromium.launchPersistentContext(chromeUserDataDir, {
      executablePath: CHROME_EXECUTABLE,
      headless: true,
      env: {
        PATH: isolatedEnv.PATH,
        HOME: sandboxHome,
        XDG_CONFIG_HOME: isolatedEnv.XDG_CONFIG_HOME,
        TMPDIR: isolatedEnv.TMPDIR,
        USER: isolatedEnv.USER,
        LANG: isolatedEnv.LANG,
      },
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
      ...(browserProxyServer ? { proxy: { server: browserProxyServer, bypass: "127.0.0.1,localhost" } } : {}),
      args: [
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-features=LocalNetworkAccessChecks",
        "--allow-insecure-localhost",
      ],
    });

    const page = browserContext.pages()[0] || (await browserContext.newPage());
    let trackErrors = false;
    page.on("console", (msg) => {
      if (msg.type() === "error" && trackErrors) summary.consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      summary.pageErrors.push(err?.message || String(err));
    });

    await page.goto(PASEO_APP_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
    const directConnectBtn = page.getByText(/直接连接|Direct Connect/i).first();
    await directConnectBtn.waitFor({ state: "visible", timeout: 25_000 });
    await page.waitForTimeout(400);
    await directConnectBtn.click();
    await page.locator('input[aria-label="Host"], input[type="url"]').first().fill("127.0.0.1");
    await page.locator('input[aria-label="端口"], input[aria-label="Port" i]').first().fill(String(daemonPort));
    await page.getByText(/^(连接|Connect)$/, { exact: false }).first().click();
    await page.waitForFunction(() => !window.location.pathname.includes("/welcome"), null, { timeout: 25_000 });
    await page.waitForTimeout(800);

    // 适配新版 app.paseo.sh：先跳过 onboarding-modal，再放行 plugin-execution-approval（避免误点关闭导致插件未挂载）
    const approvalDeadline = Date.now() + 6_000;
    while (Date.now() < approvalDeadline) {
      let acted = false;
      const onboardingModal = page.locator('[data-testid="onboarding-modal"]').first();
      if (await onboardingModal.isVisible().catch(() => false)) {
        const skipBtn = onboardingModal.getByText(/跳过设置|Skip/i).first();
        if (await skipBtn.isVisible().catch(() => false)) {
          await skipBtn.click();
          await onboardingModal.waitFor({ state: "hidden", timeout: 8_000 }).catch(() => {});
          await page.waitForTimeout(300);
          acted = true;
        }
      }
      const approvalModal = page.locator('[data-testid="plugin-execution-approval"]').first();
      const allowBtn = page.locator('[data-testid="plugin-execution-approval-allow"]').first();
      if (await allowBtn.isVisible().catch(() => false)) {
        await allowBtn.click();
        await approvalModal.waitFor({ state: "hidden", timeout: 8_000 }).catch(() => {});
        await page.waitForTimeout(500);
        acted = true;
      }
      const sidebarVisible = await page.locator('[data-testid="pcc-sidebar-entry"]').first().isVisible().catch(() => false);
      const onboardingVisible = await onboardingModal.isVisible().catch(() => false);
      const approvalVisible = await approvalModal.isVisible().catch(() => false);
      if (sidebarVisible && !onboardingVisible && !approvalVisible) break;
      if (!acted) await page.waitForTimeout(250);
    }
    trackErrors = true;

    const sidebarEntry = page.locator('[data-testid="pcc-sidebar-entry"]').first();
    await sidebarEntry.waitFor({ state: "visible", timeout: 20_000 });
    for (let i = 0; i < 4; i += 1) {
      const allowBtn = page.locator('[data-testid="plugin-execution-approval-allow"]').first();
      if (await allowBtn.isVisible().catch(() => false)) {
        await allowBtn.click().catch(() => {});
        await page.waitForTimeout(350);
        continue;
      }
      const overlayClose = page.locator('#overlay-root [aria-label="关闭"], #overlay-root [aria-label="Close" i]').first();
      if (!((await overlayClose.count().catch(() => 0)) > 0 && (await overlayClose.isVisible().catch(() => false)))) break;
      await overlayClose.click({ force: true }).catch(() => {});
      await page.waitForTimeout(300);
    }
    await page.keyboard.press("Escape").catch(() => {});
    await sidebarEntry.click();
    await page.getByTestId("pcc-control-center-screen").waitFor({ state: "visible", timeout: 15_000 });

    const saveShot = async (p, name, list) => {
      await p.screenshot({ path: path.join(artifactsDir, name), fullPage: true });
      list.push(name);
    };

    summary.pqs02 = await runProviderQuickSetupE2ESuite({
      page,
      saveShot,
      artifactsDir,
      screenshots: summary.screenshots,
    });
    if (summary.consoleErrors.length > 0 || summary.pageErrors.length > 0) {
      throw new Error(
        `Unexpected browser errors: console=${summary.consoleErrors.length}, page=${summary.pageErrors.length}`,
      );
    }
    summary.status = "PASS";
  } catch (err) {
    summary.error = err instanceof Error ? err.stack || err.message : String(err);
    process.exitCode = 1;
  } finally {
    if (browserContext) await browserContext.close().catch(() => {});
    if (daemonStarted) {
      try {
        execSafe("paseo", ["--home", tmpPaseoHome, "daemon", "stop"], { env: isolatedEnv, timeout: 20_000 });
      } catch {
        // ignore
      }
    }
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
    fs.writeFileSync(path.join(artifactsDir, "ui-e2e-summary.json"), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
  }
}
