/**
 * paseo-multi-repo 一期（T5/T6/T7/T8）真实浏览器 UI/E2E 全链路验收脚本（Case 1–5）。
 *
 * 安全与 QA 红线：
 * 1. 使用真实 /Applications/Google Chrome.app + Playwright 驱动 https://app.paseo.sh 连接本机 Paseo Daemon。
 * 2. 若未设置 PASEO_DAEMON_PASSWORD 且 relay 关闭，仅在本 Node 进程内调用 /usr/bin/osascript 原生隐藏密码弹窗获取；
 *    密码仅驻留局部内存变量，填入「连接」后立即置空，绝不落盘、不打印 stdout/stderr、不入 trace/截图/报告。
 * 3. Playwright trace 仅在登录进入主工作区之后才开启，避免任何密码输入事件进入 trace 文件。
 * 4. 绝不修改 ~/.paseo/config.json 或插件业务源码；所有临时仓均在 /tmp/paseo-e2e-repos-<ts>/ 下创建，
 *    并在 try/finally 中强清理临时工作区、临时项目、临时 Repository Set、还原原 Sidebar 视图与主题。
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { verifyMsg001 } from "./msg001-cases.mjs"; // 引入 MSG-001 侧边栏按子仓挂载会话真浏览器验收套件

const require = createRequire(import.meta.url);
const playwrightPath =
  process.env.PASEO_E2E_PLAYWRIGHT_PATH || "/opt/homebrew/lib/node_modules/playwright";
const { chromium } = require(playwrightPath);

const CHROME_EXECUTABLE =
  process.env.PASEO_E2E_CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PASEO_APP_URL = process.env.PASEO_APP_URL || "https://app.paseo.sh";
const IS_ISOLATED =
  process.argv.includes("--isolated") || process.env.PASEO_E2E_ISOLATED === "1";
const IS_MSG001 = // 支持显式 --msg001 或 PASEO_E2E_MSG001=1 触发 MSG-001 验收用例接入
  process.argv.includes("--msg001") || process.env.PASEO_E2E_MSG001 === "1"; // 仅在显式开启时串联 TC-MSG001-13..18
const PLUGIN_ROOT_DIR = path.resolve(import.meta.dirname, "../..");
const DAEMON_HOST = process.env.PASEO_DAEMON_HOST || "127.0.0.1";
let DAEMON_PORT = process.env.PASEO_DAEMON_PORT || "6767";

const ARTIFACTS_DIR = path.resolve(import.meta.dirname, "artifacts");
const TIMESTAMP = new Date().toISOString().replace(/[:.]/g, "-");
const RUN_ID = `${Date.now()}`;
const REAL_TMP_DIR = fs.realpathSync("/tmp");
const TEMP_REPO_ROOT = path.join(REAL_TMP_DIR, `paseo-e2e-repos-${RUN_ID}`);
const TMP_PASEO_HOME = IS_ISOLATED ? path.join(REAL_TMP_DIR, `paseo-e2e-home-${RUN_ID}`) : null;
const EFFECTIVE_WORKSPACE_BASE_DIR = IS_ISOLATED
  ? path.join(TMP_PASEO_HOME, "multi-workspaces")
  : path.join(os.homedir(), ".paseo", "multi-workspaces");
const LOG_PATH = path.join(ARTIFACTS_DIR, `e2e-run-${TIMESTAMP}.json`);
const TRACE_PATH = path.join(ARTIFACTS_DIR, `trace-post-login-${TIMESTAMP}.zip`);

/**
 * 为隔离模式探测空闲回环端口（优先 16767–16899，若均占用则回退系统临时端口）。
 */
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

  for (let p = minPort; p <= maxPort; p++) {
    const ok = await tryPort(p);
    if (ok) return ok;
  }
  return await tryPort(0);
}

/**
 * 构造 paseo CLI 参数（隔离模式下自动注入 `--home <TMP_PASEO_HOME>`，绝不触碰 ~/.paseo）。
 */
function paseoArgs(args) {
  return IS_ISOLATED && TMP_PASEO_HOME ? ["--home", TMP_PASEO_HOME, ...args] : args;
}

/**
 * 铁壁路径校验辅助：判断 targetPath（及其存在时的 realpath）是否严格位于 allowedRoot 真子路径下。
 * 原因：防止 E2E 匹配异常或空路径越界删除宿主工作目录。
 * 业务背景：曾发生误将调用方 cwd 赋值给 multiRepoRootDir 导致宿主目录被删的严重事故。
 * 影响范围：仅作用于本 E2E 测试脚本的清理与路径合法性校验。
 */
function isStrictSubpath(targetPath, allowedRoots) {
  if (!targetPath || typeof targetPath !== "string") return false;
  const resolvedTarget = path.resolve(targetPath); // 规范化待检路径，消除相对路径与 .. 逃逸
  const targetExists = fs.existsSync(resolvedTarget); // 仅在路径存在时解析 realpath，避免 ENOENT
  const realTarget = targetExists ? fs.realpathSync(resolvedTarget) : null; // 解析真实物理路径，防符号链接绕过

  // 显式构建高危黑名单（绝对禁止删除的路径自身，含用户目录、插件仓、当前进程 cwd、系统 tmp 根）
  const blacklistCandidates = [
    "/",
    os.homedir(),
    // 通过 os.homedir() 动态构造高危受保护目录路径，避免硬编码本机用户名且保持同等的防误删保护语义（仅作用于 E2E 清理守卫）
    path.join(os.homedir(), ".paseo-chat"),
    path.join(os.homedir(), "paseo-plugins"),
    process.cwd(),
    os.tmpdir(),
    REAL_TMP_DIR,
    PLUGIN_ROOT_DIR,
  ];
  const blacklistSet = new Set(); // 存放规范化及 realpath 后的黑名单集合
  for (const b of blacklistCandidates) {
    if (!b) continue;
    const rb = path.resolve(b);
    blacklistSet.add(rb);
    if (fs.existsSync(rb)) {
      try {
        blacklistSet.add(fs.realpathSync(rb));
      } catch {
        // 忽略不可解析的只读路径
      }
    }
  }
  if (blacklistSet.has(resolvedTarget) || (realTarget && blacklistSet.has(realTarget))) {
    return false; // 命中黑名单直接拒绝
  }

  for (const root of allowedRoots || []) {
    if (!root || typeof root !== "string") continue;
    const resolvedRoot = path.resolve(root); // 规范化白名单根目录
    const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`; // 强制带分隔符，确保严格真子路径
    if (!resolvedTarget.startsWith(prefix)) continue; // 逻辑路径必须严格落在白名单真子路径内
    if (realTarget) {
      const realRoot = fs.existsSync(resolvedRoot) ? fs.realpathSync(resolvedRoot) : resolvedRoot; // 同步解析白名单物理根
      const realPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
      if (!realTarget.startsWith(realPrefix)) continue; // 物理 realpath 也必须严格落在白名单真子路径内
    }
    return true;
  }
  return false;
}

/**
 * 铁壁路径安全删除守卫：包裹脚本内每一处物理删除操作，拒绝任何白名单外路径。
 * 原因：彻底杜绝裸 rmSync 误删宿主机仓库或用户数据。
 * 业务背景：E2E 测试产物、临时仓、多仓工作区根与隔离 Home 必须经此守卫才能删除。
 * 影响范围：替代脚本内全部裸 fs.rmSync 调用。
 */
function safeRmUnder(targetPath, allowedRoots, label, rmOpts = { recursive: true, force: true }) {
  if (!isStrictSubpath(targetPath, allowedRoots)) {
    const resolved = targetPath ? path.resolve(String(targetPath)) : "EMPTY";
    let real = "N/A";
    try {
      if (targetPath && fs.existsSync(resolved)) real = fs.realpathSync(resolved);
    } catch {
      real = "REALPATH_ERR";
    }
    console.warn(`[E2E-SAFE-GUARD] Refusing to remove ${label}: ${targetPath} (resolved=${resolved}, real=${real})`);
    return false; // 校验未通过仅告警跳过，绝不强删
  }
  const resolved = path.resolve(targetPath); // 仅在白名单校验通过后执行删除
  if (!fs.existsSync(resolved)) return true; // 目标已不存在视为清理完成
  const real = fs.realpathSync(resolved); // 使用 realpath 执行最终删除，确保与校验对象一致
  fs.rmSync(real, rmOpts); // 唯一允许的底层 rmSync 调用点
  return !fs.existsSync(resolved);
}

/**
 * 清理 artifacts/ 下过时截图、旧 JSON 报告与旧 Trace，确保每轮产物纯正属于本次运行。
 */
function cleanStaleArtifacts() {
  if (!fs.existsSync(ARTIFACTS_DIR)) return;
  for (const name of fs.readdirSync(ARTIFACTS_DIR)) {
    if (
      name.endsWith(".png") ||
      (name.startsWith("e2e-run-") && name.endsWith(".json")) ||
      (name.startsWith("trace-post-login-") && name.endsWith(".zip"))
    ) {
      safeRmUnder(path.join(ARTIFACTS_DIR, name), [ARTIFACTS_DIR], `staleArtifact:${name}`, { force: true }); // 经安全守卫清理 artifacts 目录下旧文件，防止裸 rmSync 越界
    }
  }
}

/**
 * 脱敏函数：防止意外把凭据或 Bearer token 写入报告/日志。
 */
function redactSecrets(text, secretCandidates) {
  let out = String(text ?? "");
  for (const secret of secretCandidates) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("<REDACTED>");
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <REDACTED>");
  return out;
}

/**
 * 安全执行本地命令（绝不传入密码）。
 */
function execSafe(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
}

/**
 * 在内存中读取 ~/.paseo/config.json 的只读元数据（绝不修改或输出密码/哈希）。
 */
function inspectDaemonConfig() {
  const cfgPath = path.join(os.homedir(), ".paseo", "config.json");
  if (!fs.existsSync(cfgPath)) {
    return { exists: false, passwordEnabled: false, passwordIsBcrypt: false, relayEnabled: false };
  }
  const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const pwd = raw?.daemon?.auth?.password;
  return {
    exists: true,
    appBaseUrl: raw?.app?.baseUrl ?? null,
    allowedOrigins: raw?.daemon?.cors?.allowedOrigins ?? [],
    listen: raw?.daemon?.listen ?? null,
    passwordEnabled: typeof pwd === "string" && pwd.length > 0,
    passwordIsBcrypt: typeof pwd === "string" && /^\$2[aby]\$\d+\$/.test(pwd),
    relayEnabled: Boolean(raw?.daemon?.relay?.enabled),
  };
}

/**
 * 检查 `paseo pair --json` 是否可用。
 */
function tryGetPairingUrl(secretCandidates) {
  try {
    const out = execSafe("paseo", ["pair", "--json"], { cwd: REAL_TMP_DIR }); // 固定 cwd 为 REAL_TMP_DIR，与调用方工作目录解耦
    const parsed = JSON.parse(out);
    const url = parsed.url || parsed.pairingUrl || parsed.link || null;
    if (url) secretCandidates.push(url);
    return { ok: Boolean(url), url, reason: url ? null : "PAIR_JSON_NO_URL" };
  } catch (err) {
    const msg = String(err?.stderr || err?.stdout || err?.message || err);
    return { ok: false, url: null, reason: msg.trim().slice(0, 400) };
  }
}

/**
 * 仅在脚本进程内部弹出 macOS 原生隐藏密码输入框向用户授权获取本机 Daemon 密码。
 * 绝不在任何日志、stdout/stderr 或报告中输出密码内容。
 */
function promptDaemonPasswordViaOsascript() {
  const res = spawnSync(
    "/usr/bin/osascript",
    [
      "-e",
      'tell application "System Events"\n' +
        "  activate\n" +
        "  with timeout of 180 seconds\n" +
        '    text returned of (display dialog "请输入本机 Paseo Daemon (127.0.0.1:6767) 密码以执行 paseo-multi-repo 一期真浏览器 E2E 验收（密码仅驻留本次 Node 进程内存，不落盘、不回显、不传给 AI）。" with title "Paseo E2E 验收授权" default answer "" with hidden answer)\n' +
        "  end timeout\n" +
        "end tell",
    ],
    { encoding: "utf8", timeout: 185_000 },
  );
  if (res.error || res.status !== 0) {
    return { ok: false, password: "", reason: res.error ? "OSASCRIPT_ERROR" : "USER_CANCELLED" };
  }
  const pwd = (res.stdout || "").replace(/[\r\n]+$/, "");
  if (!pwd) {
    return { ok: false, password: "", reason: "EMPTY_PASSWORD" };
  }
  return { ok: true, password: pwd, reason: null };
}

/**
 * 初始化两个独立多仓临时 Git 仓库（svc-a / svc-b）及 1 个单仓对照仓库（single-svc），
 * 各自附带本地 bare remote 并推送 main，以便 Case 3（Atrium 单仓区）与 Case 5（unpushed vs clean）。
 */
function createTempGitRepos() {
  fs.mkdirSync(TEMP_REPO_ROOT, { recursive: true });
  const specs = [
    {
      alias: "svc-a",
      role: "multi",
      remoteDir: path.join(TEMP_REPO_ROOT, "remote-a.git"),
      dir: path.join(TEMP_REPO_ROOT, "svc-a"),
      file: "src/app.ts",
      content: "export const svcA = 'v1';\nexport function greetA() { return 'hello-a'; }\n",
    },
    {
      alias: "svc-b",
      role: "multi",
      remoteDir: path.join(TEMP_REPO_ROOT, "remote-b.git"),
      dir: path.join(TEMP_REPO_ROOT, "svc-b"),
      file: "src/index.ts",
      content: "export const svcB = 'v1';\nexport function greetB() { return 'hello-b'; }\n",
    },
    {
      alias: "single-svc",
      role: "single",
      remoteDir: path.join(TEMP_REPO_ROOT, "remote-single.git"),
      dir: path.join(TEMP_REPO_ROOT, "single-svc"),
      file: "src/service.ts",
      content: "export const singleSvc = 'v1';\n",
    },
  ];
  for (const repo of specs) {
    execSafe("git", ["init", "--bare", repo.remoteDir]);
    fs.mkdirSync(path.join(repo.dir, "src"), { recursive: true });
    execSafe("git", ["init", "-b", "main"], { cwd: repo.dir });
    execSafe("git", ["config", "user.name", "Paseo E2E"], { cwd: repo.dir });
    execSafe("git", ["config", "user.email", "paseo-e2e@example.com"], { cwd: repo.dir });
    fs.writeFileSync(path.join(repo.dir, repo.file), repo.content, "utf8");
    execSafe("git", ["add", "."], { cwd: repo.dir });
    execSafe("git", ["commit", "-m", `chore: init ${repo.alias}`], { cwd: repo.dir });
    execSafe("git", ["remote", "add", "origin", repo.remoteDir], { cwd: repo.dir });
    execSafe("git", ["push", "-u", "origin", "main"], { cwd: repo.dir });
  }
  return specs;
}

/**
 * 截屏并执行 DOM 可见性/溢出/对比度指标采样。
 */
async function captureAndInspect(page, fileName) {
  const targetPath = path.join(ARTIFACTS_DIR, fileName);
  await page.screenshot({ path: targetPath, fullPage: false });
  const domMetrics = await page.evaluate(() => {
    const body = document.body;
    const text = (body?.innerText || "").trim();
    const docEl = document.documentElement;
    const horizontalOverflowPx = Math.max(0, docEl.scrollWidth - docEl.clientWidth);
    const bodyBg = window.getComputedStyle(body).backgroundColor;
    const invisibleTextNodes = [];
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT);
    let checked = 0;
    let node;
    while ((node = walker.nextNode()) && checked < 300) {
      const el = node;
      if (!(el instanceof HTMLElement)) continue;
      if (el.children.length > 0) continue;
      const val = (el.innerText || "").trim();
      if (!val) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      checked++;
      const style = window.getComputedStyle(el);
      if (style.opacity === "0" || style.visibility === "hidden") continue;
      if (
        style.color &&
        style.backgroundColor &&
        style.color === style.backgroundColor &&
        style.backgroundColor !== "rgba(0, 0, 0, 0)"
      ) {
        invisibleTextNodes.push(val.slice(0, 40));
      }
    }
    return {
      url: window.location.href,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      bodyBg,
      textLength: text.length,
      textPreview: text.slice(0, 350),
      horizontalOverflowPx,
      invisibleTextNodes,
    };
  });
  return { screenshot: targetPath, domMetrics };
}

/**
 * 辅助：按候选文本/aria-label 点击第一个可见匹配元素。
 */
async function clickFirstMatching(page, selectors, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const sel of selectors) {
      const loc = typeof sel === "function" ? sel(page) : page.locator(sel);
      const count = await loc.count();
      for (let i = 0; i < count; i++) {
        const item = loc.nth(i);
        if (await item.isVisible().catch(() => false)) {
          await item.click();
          return true;
        }
      }
    }
    await page.waitForTimeout(200);
  }
  return false;
}

/**
 * 辅助：打开 Paseo 设置界面（支持按键 Cmd+,、按钮图标、链接或文本匹配）。
 */
async function openSettingsScreen(page) {
  // 若已经在 Settings 页面则先确认导航栏存在
  const alreadySettings = await page
    .evaluate(() => {
      const t = document.body?.innerText || "";
      return (
        window.location.pathname.includes("/settings") ||
        ((t.includes("外观") || t.includes("Appearance")) &&
          (t.includes("侧边栏") || t.includes("Sidebar")))
      );
    })
    .catch(() => false);
  if (alreadySettings) return true;

  const overlayBackdrop = page
    .locator('#overlay-root [aria-label="关闭"], #overlay-root [aria-label="Close"]')
    .first();
  if (await overlayBackdrop.isVisible().catch(() => false)) {
    await page.mouse.click(12, 12).catch(() => {});
    await page.waitForTimeout(300);
  }

  const clicked = await clickFirstMatching(
    page,
    [
      (p) => p.locator('[aria-label*="设置" i], [aria-label*="Settings" i]'),
      (p) => p.locator('a[href*="/settings"]'),
      (p) => p.getByRole("button", { name: /设置|Settings/i }),
      (p) => p.getByText(/^设置$|^Settings$/),
    ],
    4000,
  );
  if (!clicked) {
    await page.keyboard.press("Meta+Comma").catch(() => {});
  }
  await page.waitForTimeout(1000);
  return await page
    .waitForFunction(
      () => {
        const t = document.body?.innerText || "";
        return (
          window.location.pathname.includes("/settings") ||
          t.includes("Sidebar") ||
          t.includes("侧边栏") ||
          t.includes("Plugins") ||
          t.includes("插件")
        );
      },
      null,
      { timeout: 8000 },
    )
    .then(() => true)
    .catch(() => false);
}

/**
 * 辅助：从 Settings 返回主工作区界面。
 */
async function closeSettingsToMain(page) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const stillInSettings = await page
      .evaluate(() => {
        const t = document.body?.innerText || "";
        return (
          window.location.pathname.includes("/settings") ||
          t.includes("Repository Sets 预设模板") ||
          t.includes("Multi-Repo (KanDev + Atrium)")
        );
      })
      .catch(() => false);
    if (!stillInSettings) return;

    const closed = await clickFirstMatching(
      page,
      [
        (p) => p.locator('[aria-label*="关闭设置" i], [aria-label*="Close" i], [aria-label*="关闭" i]'),
        (p) => p.getByRole("button", { name: /关闭|Done|Close/i }),
        (p) => p.getByText(/^返回$|^Back$/i),
      ],
      1800,
    );
    if (!closed) {
      await page.keyboard.press("Escape").catch(() => {});
    }
    await page.waitForTimeout(600);
    if (page.url().includes("/settings")) {
      await page.goBack().catch(() => {});
      await page.waitForTimeout(600);
    }
  }
}

/**
 * 辅助：打开 Settings 中指定的二级页面（例如 Sidebar / Plugins / Appearance）。
 */
async function openSettingsSubPage(page, candidateMatchers) {
  await openSettingsScreen(page);
  const exactMatchers = candidateMatchers.map((m) => (p) => p.getByText(m, { exact: true }));
  const fuzzyMatchers = candidateMatchers.map((m) => (p) => p.getByText(m, { exact: false }));
  let ok = await clickFirstMatching(page, [...exactMatchers, ...fuzzyMatchers], 3500);
  if (!ok) {
    // 若当前停留在另一个二级页（单栏导航），尝试点返回再寻找
    await clickFirstMatching(
      page,
      [
        (p) => p.locator('[aria-label*="返回" i], [aria-label*="Back" i]'),
        (p) => p.getByRole("button", { name: /返回|Back/i }),
      ],
      2000,
    );
    await page.waitForTimeout(500);
    ok = await clickFirstMatching(page, [...exactMatchers, ...fuzzyMatchers], 4000);
  }
  if (ok) await page.waitForTimeout(700);
  return ok;
}

/**
 * 辅助：探测并切换 Sidebar 视图，返回切换前记录的原视图标题与切换是否成功。
 */
async function switchSidebarView(page, targetTitle) {
  await openSettingsSubPage(page, [/^侧边栏$|^Sidebar$/i, /侧边栏|Sidebar/i]);
  await page.waitForTimeout(500);
  // Paseo 0.18.1 侧边栏视图为下拉选择器按钮（aria-label="视图: 默认视图" / "View: Default view"），需先点击展开选项列表
  const viewTrigger = page
    .locator('[aria-label^="视图:"], [aria-label^="View:"], [aria-label*="视图"]')
    .first();
  const triggerAria = (await viewTrigger.getAttribute("aria-label").catch(() => null)) || "";
  if (await viewTrigger.isVisible().catch(() => false)) {
    const expanded = await viewTrigger.getAttribute("aria-expanded").catch(() => null);
    if (expanded !== "true") {
      await viewTrigger.click();
      await page.waitForTimeout(500);
    }
  }

  // 记录当前激活的视图（优先从下拉触发器 aria-label 提取，再兜底 DOM 选中态）
  const previousInfo = await page.evaluate((ariaLabel) => {
    const candidates = ["默认视图", "Default view", "Default", "默认", "Atrium", "Multi-Repo (KanDev + Atrium)"];
    const selected = [];
    if (ariaLabel && ariaLabel.includes(":")) {
      selected.push(ariaLabel.split(":").slice(1).join(":").trim());
    }
    const els = document.querySelectorAll('[aria-checked="true"], [aria-selected="true"], [data-state="checked"]');
    for (const el of els) {
      selected.push((el.textContent || "").trim());
    }
    const radios = document.querySelectorAll('input[type="radio"]:checked');
    for (const r of radios) {
      selected.push(r.closest("label, div")?.textContent?.trim() || "");
    }
    const text = document.body?.innerText || "";
    return { selected, availableMatches: candidates.filter((c) => text.includes(c)), preview: text.slice(0, 600) };
  }, triggerAria);

  const clicked = await clickFirstMatching(
    page,
    [(p) => p.getByText(targetTitle, { exact: true }), (p) => p.getByText(targetTitle, { exact: false })],
    5000,
  );
  await page.waitForTimeout(700);
  return { clicked, previousInfo };
}

/**
 * 辅助：读取当前页面背景亮暗色并尝试切换主题。
 * 原因：修复原先仅读取透明 document.body (rgba(0,0,0,0)) 导致亮色主题被误判为暗色主题的脚本缺陷。
 * 业务背景：Paseo Web 根背景色挂在 #root 内层全屏容器而非 body，跳过 alpha=0 透明层才能准确采样实际亮暗色。
 * 影响范围：Case 4 主题切换对比与结束后原主题还原。
 */
async function detectDarkMode(page) {
  return await page.evaluate(() => {
    const candidates = [
      document.body,
      document.documentElement,
      document.querySelector("#root"),
      ...Array.from(document.querySelectorAll("#root div")).slice(0, 25), // 向内探测实际承载背景色的全屏容器
    ].filter(Boolean);
    for (const el of candidates) {
      const rect = el.getBoundingClientRect();
      if (el !== document.body && el !== document.documentElement) {
        if (rect.width < window.innerWidth * 0.4 || rect.height < window.innerHeight * 0.4) continue; // 仅采样主画布级容器背景
      }
      const bg = window.getComputedStyle(el).backgroundColor || "";
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (!m) continue;
      const alpha = m[4] !== undefined ? Number(m[4]) : 1;
      if (alpha === 0) continue; // 跳过完全透明层，防止 rgba(0, 0, 0, 0) 被误当成黑色
      const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      return { bg, luminance, isDark: luminance < 0.5 };
    }
    return { bg: "rgba(0, 0, 0, 0)", isDark: document.documentElement.classList.contains("dark") };
  });
}

async function switchThemeInSettings(page, desiredMode /* 'dark' | 'light' */) {
  await openSettingsSubPage(page, [/外观|主题|Appearance|Theme/i]);
  const regex = desiredMode === "light" ? /^(浅色|Light|亮色)$/i : /^(深色|Dark|暗色)$/i;
  // 若 Paseo 将主题做成了下拉选择器按钮，先尝试点击展开
  const themeTrigger = page
    .locator('[aria-label^="主题:"], [aria-label^="Theme:"], [aria-label*="外观"]')
    .first();
  if (await themeTrigger.isVisible().catch(() => false)) {
    const expanded = await themeTrigger.getAttribute("aria-expanded").catch(() => null);
    if (expanded !== "true") {
      await themeTrigger.click().catch(() => {});
      await page.waitForTimeout(300);
    }
  }
  let clicked = await clickFirstMatching(
    page,
    [
      (p) => p.getByRole("button", { name: regex }),
      (p) => p.getByRole("radio", { name: regex }),
      (p) => p.getByText(regex),
    ],
    4000,
  );
  if (!clicked) {
    // 部分界面将主题按钮直接放在 Settings 首页而不需子菜单
    await openSettingsScreen(page);
    clicked = await clickFirstMatching(
      page,
      [
        (p) => p.getByRole("button", { name: regex }),
        (p) => p.getByText(regex),
      ],
      3000,
    );
  }
  await page.waitForTimeout(700);
  return clicked;
}

/**
 * 辅助：轮询命令行获取新创建的多仓工作区（在浏览器提交后等待最多 15s）。
 * 原因：修复原先仅用 RUN_ID 匹配导致误命中单仓对照工作区 E2E-Single-${RUN_ID} 的高危缺陷。
 * 业务背景：若浏览器 URL 已跳转 /workspace/<id>，优先锁定该 workspaceId，并显式排除 singleWorkspaceId。
 * 影响范围：Case 2 创建后工作区识别与后续 multiRepoRootDir 赋值安全性。
 */
async function waitForWorkspaceCreated(page, titleMatch, timeoutMs = 15_000, opts = {}) {
  const excludeIds = new Set((opts?.excludeWorkspaceIds || []).filter(Boolean)); // 排除已知单仓对照工作区 ID
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const wsList = JSON.parse(
        execSafe("paseo", paseoArgs(["workspace", "ls", "--json"]), { cwd: REAL_TMP_DIR }), // 固定 cwd 为 REAL_TMP_DIR，不依赖进程 cwd
      );
      const urlMatch = page.url().match(/\/workspace\/(wks_[^/?#]+)/); // 优先从已跳转 URL 提取当前新建工作区 ID
      if (urlMatch && !excludeIds.has(urlMatch[1])) {
        const byUrl = wsList.find((w) => w.workspaceId === urlMatch[1]); // 用 URL 精确锁定刚打开的工作区
        if (byUrl) return byUrl;
      }
      const found = wsList.find(
        (w) =>
          !excludeIds.has(w.workspaceId) && // 严禁命中被排除的对照工作区
          (String(w.name || "").includes(titleMatch) || String(w.title || "").includes(titleMatch)), // 精确匹配多仓工作区完整标题
      );
      if (found) return found;
    } catch {
      // ignore transient parse error
    }
    await page.waitForTimeout(500);
  }
  return null;
}

/**
 * 方案 A：初始化并启动完全隔离的无密码临时 Paseo Daemon（仅加载被测插件，零触碰 ~/.paseo）。
 */
async function startIsolatedDaemon(port) {
  fs.mkdirSync(path.join(TMP_PASEO_HOME, "plugin-settings", "paseo-multi-repo"), { recursive: true });
  fs.mkdirSync(EFFECTIVE_WORKSPACE_BASE_DIR, { recursive: true });

  const cfg = {
    version: 1,
    daemon: {
      listen: `${DAEMON_HOST}:${port}`,
      cors: { allowedOrigins: [PASEO_APP_URL] },
      relay: { enabled: false },
    },
    app: { baseUrl: PASEO_APP_URL },
    pluginsEnabled: true,
    plugins: {
      "paseo-multi-repo": {
        source: "directory",
        path: PLUGIN_ROOT_DIR,
        enabled: true,
      },
    },
  };
  fs.writeFileSync(path.join(TMP_PASEO_HOME, "config.json"), JSON.stringify(cfg, null, 2), "utf8");
  fs.writeFileSync(
    path.join(TMP_PASEO_HOME, "plugin-settings", "paseo-multi-repo", "settings.json"),
    JSON.stringify(
      {
        version: 1,
        values: {
          workspaceBaseDir: EFFECTIVE_WORKSPACE_BASE_DIR,
          repositorySets: [],
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  execSafe("paseo", ["daemon", "start", "--home", TMP_PASEO_HOME, "--timeout", "30"], {
    cwd: REAL_TMP_DIR, // 固定 cwd 为 REAL_TMP_DIR，避免依赖调用方目录
    timeout: 35_000,
  });

  // 等待插件在临时 Daemon 上报 running 且 enabled=yes
  const deadline = Date.now() + 12_000;
  let pluginStatus = "";
  while (Date.now() < deadline) {
    try {
      const out = execSafe("paseo", ["--home", TMP_PASEO_HOME, "plugin", "ls"], { cwd: REAL_TMP_DIR }); // 固定 cwd 为 REAL_TMP_DIR
      pluginStatus = out;
      if (/paseo-multi-repo\s+running\s+yes/i.test(out)) {
        return { ok: true, pluginLs: out.trim() };
      }
    } catch {
      // retry until deadline
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Isolated daemon started but paseo-multi-repo not running: ${pluginStatus}`);
}

async function main() {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  cleanStaleArtifacts();

  let isolatedDaemonStarted = false;
  if (IS_ISOLATED) {
    if (!process.env.PASEO_DAEMON_PORT) {
      const freePort = await probeFreeLoopbackPort(16767, 16899);
      if (!freePort) throw new Error("无法找到空闲回环端口启动隔离 Daemon");
      DAEMON_PORT = String(freePort);
    }
    await startIsolatedDaemon(DAEMON_PORT);
    isolatedDaemonStarted = true;
  }

  let daemonPassword = process.env.PASEO_DAEMON_PASSWORD || "";
  const envPairingUrl = process.env.PASEO_PAIRING_URL || "";
  const secretCandidates = [envPairingUrl].filter(Boolean);

  const report = {
    startedAt: new Date().toISOString(),
    mode: IS_ISOLATED ? "isolated" : "host",
    appUrl: PASEO_APP_URL,
    daemonTarget: `${DAEMON_HOST}:${DAEMON_PORT}`,
    tmpPaseoHome: TMP_PASEO_HOME,
    workspaceBaseDir: EFFECTIVE_WORKSPACE_BASE_DIR,
    chromePath: CHROME_EXECUTABLE,
    playwrightPath,
    nodeVersion: process.version,
    daemonConfig: IS_ISOLATED
      ? {
          exists: true,
          isolated: true,
          appBaseUrl: PASEO_APP_URL,
          allowedOrigins: [PASEO_APP_URL],
          listen: `${DAEMON_HOST}:${DAEMON_PORT}`,
          passwordEnabled: false,
          passwordIsBcrypt: false,
          relayEnabled: false,
        }
      : inspectDaemonConfig(),
    pushLatencyMs: null,
    cases: {
      case1_entryReachability: { status: "NOT_RUN", details: "" },
      case2_repoSetsAndWizard: { status: "NOT_RUN", details: "" },
      case3_unifiedSidebar: { status: "NOT_RUN", details: "" },
      case4_changesDiffAndTheme: { status: "NOT_RUN", details: "" },
      case5_archiveSafetyAndCleanup: { status: "NOT_RUN", details: "" },
    },
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    artifacts: [],
    cleanup: {
      executed: false,
      repoSetDeletedInUi: false,
      sidebarRestored: false,
      themeRestored: false,
      tempWorktreesRemoved: [],
      multiRepoRootRemoved: false,
      tempReposRemoved: false,
      registeredProjectsRemoved: [],
      workspacesArchived: [],
      isolatedDaemonStopped: null,
      isolatedPortFreed: null,
      tmpHomeRemoved: null,
    },
    overallStatus: "RUNNING",
    blocker: null,
  };

  const createdProjectIds = [];
  const createdWorkspaceIds = [];
  let singleWorkspaceId = null; // 记录 Case 3 对照用单仓工作区 ID，供 Case 2 精确排除防误命中
  let multiWorkspaceId = null; // 记录 Case 2 创建的多仓工作区 ID，供 MSG-001 用例在归档前接入验收
  let tempRepos = [];
  let createdSetName = `E2E-Set-${RUN_ID}`;
  let createdSetSaved = false;
  let originalSidebarTitle = null;
  let switchedSidebar = false;
  let originalThemeMode = null;
  let switchedTheme = false;
  let multiRepoRootDir = null;
  let svcAWorktreePath = null;
  let svcBWorktreePath = null;
  let browser = null;
  let page = null;
  let context = null;
  let tracingStarted = false;

  try {
    let pairingInfo = { ok: false, url: null, reason: "SKIPPED" };
    if (!daemonPassword && !envPairingUrl && report.daemonConfig.passwordEnabled) {
      pairingInfo = tryGetPairingUrl(secretCandidates);
    }

    const effectivePairingUrl = envPairingUrl || pairingInfo.url;

    // 若需要密码认证且无环境变量/配对链接，在 Node 进程内弹出 macOS 原生隐藏密码框（绝不经 shell 输出）
    if (report.daemonConfig.passwordEnabled && !daemonPassword && !effectivePairingUrl) {
      const promptRes = promptDaemonPasswordViaOsascript();
      if (promptRes.ok) {
        daemonPassword = promptRes.password;
      } else {
        report.overallStatus = "BLOCKED";
        report.blocker = {
          reason: `OSASCRIPT_AUTH_${promptRes.reason}`,
          summary: `用户未完成原生隐藏密码弹窗授权（${promptRes.reason}），无法登录 Paseo Daemon。`,
        };
        for (const key of Object.keys(report.cases)) {
          report.cases[key] = { status: "BLOCKED", details: report.blocker.summary };
        }
        report.exitCode = 2;
      }
    }

    if (daemonPassword) {
      secretCandidates.push(daemonPassword);
    }

    if (report.overallStatus !== "BLOCKED") {
      browser = await chromium.launch({
        executablePath: CHROME_EXECUTABLE,
        headless: true,
        args: ["--disable-features=LocalNetworkAccessChecks", "--allow-insecure-localhost"],
      });

      context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      page = await context.newPage();

      page.on("console", (msg) => {
        const text = redactSecrets(msg.text(), secretCandidates);
        if (msg.type() === "error") {
          report.consoleErrors.push(text);
        } else if (msg.type() === "warning") {
          report.consoleWarnings.push(text);
        }
      });
      page.on("pageerror", (err) => {
        report.pageErrors.push(redactSecrets(err.message, secretCandidates));
      });

      // 访问 Paseo Web App 并等待渲染首屏
      await page.goto(PASEO_APP_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.getByText("直接连接", { exact: false }).waitFor({ timeout: 20_000 });
      await page.waitForTimeout(800);

      // 登录填写密码过程中绝不截图，也不启动 tracing
      if (effectivePairingUrl) {
        await page.getByText("粘贴配对链接", { exact: false }).click();
        await page.waitForTimeout(400);
        const pairInput = page.locator("input, textarea").first();
        await pairInput.fill(effectivePairingUrl);
        await page.getByText("连接", { exact: true }).click();
      } else {
        await page.getByText("直接连接", { exact: false }).click();
        await page.waitForTimeout(400);
        await page.locator('input[aria-label="Host"], input[type="url"]').first().fill(DAEMON_HOST);
        await page.locator('input[aria-label="端口"]').first().fill(String(DAEMON_PORT));
        if (daemonPassword) {
          await page.locator('input[type="password"]').first().fill(daemonPassword);
        }
        await page.getByText("连接", { exact: true }).click();
        // 填入并提交后立即置空密码变量
        daemonPassword = "";
      }

      // 等待离开 /welcome 进入主工作区；若出现「密码错误」等提示则立即捕捉并报 FAIL
      const connected = await page
        .waitForFunction(() => !window.location.pathname.includes("/welcome"), null, {
          timeout: 20_000,
        })
        .then(() => true)
        .catch(() => false);

      if (!connected) {
        const authErrText = await page.evaluate(() => (document.body?.innerText || "").slice(0, 300));
        report.overallStatus = "FAIL";
        report.blocker = {
          reason: "AUTH_CONNECTION_FAILED",
          summary: `连接 Paseo Daemon 失败，停留在 welcome 页面：${redactSecrets(authErrText, secretCandidates)}`,
        };
        for (const key of Object.keys(report.cases)) {
          report.cases[key] = { status: "FAIL", details: report.blocker.summary };
        }
        report.exitCode = 1;
      } else {
        // 仅在登录成功之后才开启 Playwright trace（保证密码输入绝不进入 trace）
        await context.tracing.start({ screenshots: true, snapshots: true });
        tracingStarted = true;
        // 等待客户端插件完成注册（最多 10s）
        await page
          .getByText("新建多仓工作区", { exact: false })
          .first()
          .waitFor({ timeout: 10_000 })
          .catch(() => {});
        await page.waitForTimeout(800);

        // 准备两个独立多仓临时 Git 仓库 + 1 个单仓对照仓库，并注册为 Paseo 项目
        tempRepos = createTempGitRepos();
        for (const repo of tempRepos) {
          const out = execSafe("paseo", paseoArgs(["project", "create", repo.dir, "--json"]), {
            cwd: REAL_TMP_DIR, // 固定 cwd 为 REAL_TMP_DIR，与调用方工作目录解耦
          });
          const parsed = JSON.parse(out);
          if (parsed?.projectId) {
            createdProjectIds.push(parsed.projectId);
            repo.projectId = parsed.projectId; // 挂载已注册 projectId 供 MSG-001 1-repo 对照用例复用
            if (repo.role === "single") {
              // 创建 1 个单仓 Workspace，供 Case 3 验证「单仓项目」Atrium 风格分组
              try {
                const wsOut = execSafe(
                  "paseo",
                  paseoArgs([
                    "workspace",
                    "create",
                    "--project",
                    parsed.projectId,
                    "--path",
                    repo.dir, // 显式指定 --path 为临时单仓目录，禁止回退使用调用方 process.cwd()
                    "--isolation",
                    "local",
                    "--title",
                    `E2E-Single-${RUN_ID}`,
                    "--json",
                  ]),
                  { cwd: repo.dir }, // 双保险：同步将子进程 cwd 固定到临时 single-svc 目录
                );
                const wsParsed = JSON.parse(wsOut);
                if (wsParsed?.workspaceId) {
                  singleWorkspaceId = wsParsed.workspaceId; // 保存单仓工作区 ID，避免后续 waitForWorkspaceCreated 误命中
                  createdWorkspaceIds.push(wsParsed.workspaceId);
                }
              } catch {
                // ignore if single-repo workspace creation unsupported in host mode
              }
            }
          }
        }

        // 记录初始主题（暗/亮）
        const initThemeInfo = await detectDarkMode(page);
        originalThemeMode = initThemeInfo.isDark ? "dark" : "light";

        // =========================================================================
        // Case 1 · 插件加载与入口可达性
        // =========================================================================
        const hasHeaderCreateBtn =
          (await page.getByText("新建多仓工作区", { exact: false }).count()) > 0;

        // 打开 Command Center（Cmd+K）检索「新建多仓工作区」
        await page.keyboard.press("Meta+k").catch(() => {});
        await page.waitForTimeout(500);
        const cmdInput = page.locator('input[placeholder*="Search" i], input[placeholder*="搜索" i], input[placeholder*="Command" i], input[placeholder*="命令" i]').first();
        if (!(await cmdInput.isVisible().catch(() => false))) {
          await page.keyboard.press("Control+k").catch(() => {});
          await page.waitForTimeout(400);
        }
        let commandCenterFound = false;
        if (await cmdInput.isVisible().catch(() => false)) {
          await cmdInput.fill("新建多仓工作区");
          await page.waitForTimeout(500);
          commandCenterFound =
            (await page.getByText("新建多仓工作区", { exact: false }).count()) > 0;
          // 关闭 Command Center：先清空输入/按 Escape，再点击遮罩左上角 (12, 12) 或 Meta+k 切换关闭
          await cmdInput.fill("").catch(() => {});
          await page.keyboard.press("Escape").catch(() => {});
          await page.waitForTimeout(300);
          const overlayClose = page.locator('#overlay-root [aria-label="关闭"], #overlay-root [aria-label="Close"]').first();
          if (await overlayClose.isVisible().catch(() => false)) {
            await page.mouse.click(12, 12).catch(() => {});
            await page.waitForTimeout(300);
          }
          if (await overlayClose.isVisible().catch(() => false)) {
            await page.keyboard.press("Meta+k").catch(() => {});
            await page.waitForTimeout(300);
          }
          if (await overlayClose.isVisible().catch(() => false)) {
            await overlayClose.click({ position: { x: 10, y: 10 }, force: true }).catch(() => {});
            await page.waitForTimeout(300);
          }
        }

        // 检查 Settings > Sidebar 中存在 Multi-Repo (KanDev + Atrium)，并记录当前视图
        const sidebarSwitchProbe = await switchSidebarView(page, "Multi-Repo (KanDev + Atrium)");
        const hasMultiRepoSidebarOpt = sidebarSwitchProbe.clicked;
        if (sidebarSwitchProbe.previousInfo?.selected?.length > 0) {
          const firstSel = sidebarSwitchProbe.previousInfo.selected.find(
            (s) => s && !s.includes("Multi-Repo"),
          );
          if (firstSel) originalSidebarTitle = firstSel;
        }
        if (!originalSidebarTitle && sidebarSwitchProbe.previousInfo?.availableMatches?.length > 0) {
          // 优先推断非 Multi-Repo 的默认选项（如 Atrium 或 默认/Default）
          originalSidebarTitle =
            sidebarSwitchProbe.previousInfo.availableMatches.find((m) => m !== "Multi-Repo (KanDev + Atrium)") ||
            "Default";
        }
        if (hasMultiRepoSidebarOpt) {
          switchedSidebar = true;
        }

        // 打开 Settings > Plugins > Multi-Repo (RepoSetsScreen)
        const openedPlugins = await openSettingsSubPage(page, [/^插件$|^Plugins$/i, /插件|Plugins/i]);
        let openedMultiRepoSettings = false;
        if (openedPlugins) {
          openedMultiRepoSettings = await clickFirstMatching(
            page,
            [
              (p) => p.getByText("Multi-Repo Workspace", { exact: true }),
              (p) => p.getByText("Multi-Repo", { exact: true }),
              (p) => p.getByText("Multi-Repo", { exact: false }),
            ],
            5000,
          );
          await page
            .getByText("Repository Sets 预设模板", { exact: false })
            .first()
            .waitFor({ timeout: 8000 })
            .catch(() => {});
          await page.waitForTimeout(400);
        }

        const repoSetsScreenVisible = await page
          .getByText("Repository Sets 预设模板", { exact: false })
          .isVisible()
          .catch(() => false);
        const case1Shot = await captureAndInspect(page, "01-settings-repo-sets.png");
        report.artifacts.push(case1Shot);

        const pluginConsoleErrors = report.consoleErrors.filter((e) =>
          e.toLowerCase().includes("paseo-multi-repo"),
        );
        const case1Ok =
          report.pageErrors.length === 0 &&
          pluginConsoleErrors.length === 0 &&
          repoSetsScreenVisible &&
          hasMultiRepoSidebarOpt;

        report.cases.case1_entryReachability = {
          status: case1Ok ? "PASS" : "FAIL",
          details: [
            `pageErrors=${report.pageErrors.length}`,
            `pluginConsoleErrors=${pluginConsoleErrors.length}`,
            `headerCreateBtn=${hasHeaderCreateBtn}`,
            `commandCenterFound=${commandCenterFound}`,
            `multiRepoSidebarOpt=${hasMultiRepoSidebarOpt}`,
            `repoSetsScreenVisible=${repoSetsScreenVisible}`,
            `originalSidebarGuess=${originalSidebarTitle}`,
            `originalTheme=${originalThemeMode}`,
          ].join("; "),
        };

        // =========================================================================
        // Case 2 · T5 Repository Sets 持久化与多项目创建向导
        // =========================================================================
        let case2Ok = false;
        let case2Details = [];
        if (repoSetsScreenVisible) {
          if (IS_ISOLATED) {
            const baseDirInput = page.getByPlaceholder("~/.paseo/multi-workspaces").first();
            if (await baseDirInput.isVisible().catch(() => false)) {
              const curVal = await baseDirInput.inputValue().catch(() => "");
              if (curVal !== EFFECTIVE_WORKSPACE_BASE_DIR) {
                await baseDirInput.fill(EFFECTIVE_WORKSPACE_BASE_DIR);
                await page.waitForTimeout(200);
              }
              await page.getByRole("button", { name: /^保存$/ }).first().click().catch(async () => {
                await page.getByText("保存", { exact: true }).first().click();
              });
              await page.waitForTimeout(600);
              case2Details.push(`isolatedBaseDir=${EFFECTIVE_WORKSPACE_BASE_DIR}`);
            }
          }
          // 新增 Repository Set（包含 svc-a, svc-b）
          await page.getByText("新建组合", { exact: false }).click();
          await page.waitForTimeout(400);
          await page.getByPlaceholder("例如：订单支付联调组合").fill(createdSetName);
          await page.getByPlaceholder("简要说明该组合涵盖的服务职责").fill("E2E 临时双仓测试模板");

          // 在弹窗内精确勾选位于 TEMP_REPO_ROOT 下的 svc-a 与 svc-b（防止与用户已有项目重名混淆）
          const modalSvcA = page.getByText(`paseo-e2e-repos-${RUN_ID}/svc-a`, { exact: false }).first();
          const modalSvcB = page.getByText(`paseo-e2e-repos-${RUN_ID}/svc-b`, { exact: false }).first();
          await modalSvcA.click();
          await page.waitForTimeout(200);
          await modalSvcB.click();
          await page.waitForTimeout(300);

          await page.getByText("保存模板", { exact: false }).click();
          await page.waitForTimeout(1200);

          const setVisibleAfterSave = await page
            .getByText(createdSetName, { exact: false })
            .isVisible()
            .catch(() => false);
          createdSetSaved = setVisibleAfterSave;
          case2Details.push(`setSaved=${setVisibleAfterSave}`);

          // 刷新验证 Repository Sets 持久化
          await page.reload({ waitUntil: "domcontentloaded" });
          await page
            .waitForFunction(
              () => {
                const t = document.body?.innerText || "";
                return (
                  t.includes("Repository Sets 预设模板") ||
                  t.includes("插件") ||
                  t.includes("Plugins")
                );
              },
              null,
              { timeout: 15_000 },
            )
            .catch(() => {});
          await page.waitForTimeout(1000);
          // 若未直接留在 RepoSetsScreen，切回 Settings > Plugins > Multi-Repo 验证持久化仍在
          const alreadyOnRepoSets = await page
            .getByText("Repository Sets 预设模板", { exact: false })
            .isVisible()
            .catch(() => false);
          if (!alreadyOnRepoSets) {
            await openSettingsSubPage(page, [/^插件$|^Plugins$/i, /插件|Plugins/i]);
            await clickFirstMatching(
              page,
              [
                (p) => p.getByText("Multi-Repo Workspace", { exact: true }),
                (p) => p.getByText("Multi-Repo", { exact: false }),
              ],
              5000,
            );
            await page
              .getByText("Repository Sets 预设模板", { exact: false })
              .first()
              .waitFor({ timeout: 8000 })
              .catch(() => {});
          }
          const setPersisted = await page
            .getByText(createdSetName, { exact: false })
            .isVisible()
            .catch(() => false);
          case2Details.push(`setPersistedAfterReload=${setPersisted}`);

          const shot02 = await captureAndInspect(page, "02-repo-set-saved.png");
          report.artifacts.push(shot02);

          // 退出 Settings，打开「新建多仓工作区」向导
          await closeSettingsToMain(page);
          await page.waitForTimeout(600);
          const openedWizard = await clickFirstMatching(
            page,
            [
              (p) => p.locator('[aria-label="新建多仓工作区"]'),
              (p) => p.getByText("+ 新建多仓", { exact: false }),
              (p) => p.getByText("新建多仓工作区", { exact: false }),
            ],
            5000,
          );
          await page.waitForTimeout(1000);

          const wizardTitleVisible = await page
            .getByText("新建多仓聚合工作区", { exact: false })
            .isVisible()
            .catch(() => false);
          case2Details.push(`openedWizard=${openedWizard && wizardTitleVisible}`);

          if (wizardTitleVisible) {
            // 1) 一键套用创建的 Repo Set
            await page.getByText(`${createdSetName} (2)`, { exact: false }).click();
            await page.waitForTimeout(800);

            const selectedCountOk = await page
              .getByText("选择本地 Git 仓库 (2 已选)", { exact: false })
              .isVisible()
              .catch(() => false);
            case2Details.push(`appliedSet2Repos=${selectedCountOk}`);

            // 等待两仓 listBranches RPC 完成探测（避免分支占用检测尚未就绪）
            await page
              .waitForFunction(
                () => !(document.body?.innerText || "").includes("正在探测仓库分支与 worktree 占用状态"),
                null,
                { timeout: 10_000 },
              )
              .catch(() => {});

            // 2) 填写标题与确认 feat/<slug> 自动联动
            const wsTitle = `E2E 多仓验收 ${RUN_ID}`;
            const expectedSlug = `e2e-${RUN_ID}`;
            const expectedUnifiedBranch = `feat/${expectedSlug}`;
            await page.getByPlaceholder("例如：支付与订单联调").fill(wsTitle);
            await page.waitForTimeout(500);

            const slugInputVal = await page.getByPlaceholder("pay-order-sync").inputValue().catch(() => "");
            const branchInputVal = await page
              .getByPlaceholder("feat/pay-order-sync")
              .inputValue()
              .catch(() => "");
            case2Details.push(`slug=${slugInputVal}`, `unifiedBranch=${branchInputVal}`);

            // 3) 测试「已占用分支」校验提示与阻断（将 svc-a 目标分支改为 main）
            const targetBranchInputs = page.locator(`input[placeholder="${branchInputVal || expectedUnifiedBranch}"]`);
            const targetBranchCount = await targetBranchInputs.count();
            let conflictBannerDetected = false;
            let submitDisabledOnConflict = false;
            if (targetBranchCount >= 1) {
              await targetBranchInputs.first().fill("main");
              await page
                .getByText("已被现有 worktree 占用", { exact: false })
                .first()
                .waitFor({ timeout: 5000 })
                .catch(() => {});
              conflictBannerDetected = await page
                .getByText("已被现有 worktree 占用", { exact: false })
                .isVisible()
                .catch(() => false);
              // 截图 03-create-wizard.png 捕获套用模板、双仓矩阵、与冲突校验提示
              const shot03 = await captureAndInspect(page, "03-create-wizard.png");
              report.artifacts.push(shot03);

              // 检查提交按钮处于不可点击状态且底部 validationProblem 显示占用阻断提示
              submitDisabledOnConflict = await page
                .getByText("已被 worktree 占用", { exact: false })
                .isVisible()
                .catch(() => false);

              // 覆写 svc-a 分支为自定义独立分支 feat/<slug>-svc-a
              await targetBranchInputs.first().fill(`${expectedUnifiedBranch}-svc-a`);
              await page.waitForTimeout(600);
            } else {
              const shot03 = await captureAndInspect(page, "03-create-wizard.png");
              report.artifacts.push(shot03);
            }
            case2Details.push(
              `conflictBannerDetected=${conflictBannerDetected}`,
              `submitDisabledOnConflict=${submitDisabledOnConflict}`,
            );

            // 4) 提交创建真实 2 仓多项目工作区
            await page.getByText("创建并打开多仓工作区", { exact: false }).click();
            const createdWs = await waitForWorkspaceCreated(page, wsTitle, 20_000, {
              excludeWorkspaceIds: singleWorkspaceId ? [singleWorkspaceId] : [], // 传入完整 wsTitle 并排除单仓 ID，彻底避免误命中
            });
            let rootDirValid = false; // 标记新建多仓工作区目录是否严格位于临时 multi-workspaces 目录下
            if (createdWs?.workspaceId) {
              multiWorkspaceId = createdWs.workspaceId; // 记录多仓工作区 ID 供 MSG-001 用例复用
              createdWorkspaceIds.push(createdWs.workspaceId);
              const candidateRootDir =
                createdWs.cwd ||
                createdWs.directory ||
                path.join(EFFECTIVE_WORKSPACE_BASE_DIR, slugInputVal || expectedSlug);
              // 强校验 multiRepoRootDir 必须严格位于 EFFECTIVE_WORKSPACE_BASE_DIR 之下，否则立即置空防误删并判 Case 2 失败
              if (isStrictSubpath(candidateRootDir, [EFFECTIVE_WORKSPACE_BASE_DIR])) {
                multiRepoRootDir = candidateRootDir;
                svcAWorktreePath = path.join(multiRepoRootDir, "svc-a");
                svcBWorktreePath = path.join(multiRepoRootDir, "svc-b");
                rootDirValid = true;
              } else {
                multiRepoRootDir = null; // 路径越界时强制置空，杜绝清理阶段误删宿主目录
                svcAWorktreePath = null;
                svcBWorktreePath = null;
                case2Details.push(`INVALID_ROOT_DIR=${candidateRootDir}`);
              }
            }
            await page
              .getByText(`E2E 多仓验收 ${RUN_ID}`, { exact: false })
              .first()
              .waitFor({ timeout: 8000 })
              .catch(() => {});
            await page.waitForTimeout(1000);
            case2Details.push(
              `createdWs=${createdWs?.workspaceId || "NONE"}`,
              `rootDir=${multiRepoRootDir || "NONE"}`,
              `rootDirValid=${rootDirValid}`,
            );
            case2Ok = Boolean(
              setVisibleAfterSave &&
                setPersisted &&
                selectedCountOk &&
                conflictBannerDetected &&
                createdWs?.workspaceId &&
                rootDirValid, // 新增目录白名单校验门禁
            );
          }
        }
        report.cases.case2_repoSetsAndWizard = {
          status: case2Ok ? "PASS" : "FAIL",
          details: case2Details.join("; "),
        };

        // =========================================================================
        // Case 3 · T6 unified_all 统一侧边栏（KanDev + Atrium & 子会话默认折叠）
        // =========================================================================
        let case3Ok = false;
        const case3Details = [];
        const hasMultiSection = await page
          .getByText("多项目工作区 (", { exact: false })
          .first() // 避免多处文本触发 strict mode 异常
          .isVisible()
          .catch(() => false);
        const hasSingleSection = await page
          .getByText("单仓项目 (", { exact: false })
          .first() // 避免多处文本触发 strict mode 异常
          .isVisible()
          .catch(() => false);
        const hasNewWsInSidebar =
          (await page
            .locator(`[aria-label*="E2E 多仓验收 ${RUN_ID}"][aria-label*="操作菜单"]`)
            .first() // 优先匹配仅存在于侧边栏多仓条目的操作菜单按钮，避免匹配顶栏/Toast 触发 strict mode
            .isVisible()
            .catch(() => false)) ||
          (await page
            .getByText(`E2E 多仓验收 ${RUN_ID}`, { exact: false })
            .first() // 兜底亦使用 .first() 防止 strict mode 报错被 catch 成 false
            .isVisible()
            .catch(() => false));
        const has2ReposBadge = await page
          .getByText("2 repos", { exact: true })
          .first() // 避免多个 2 repos 标签触发 strict mode 异常
          .isVisible()
          .catch(() => false);

        // 检查全局子会话初始默认折叠（expandedParentAgents 为空对象）
        const initialUiStore = await page.evaluate(() => {
          try {
            return JSON.parse(localStorage.getItem("paseo-multi-repo.ui-state.v1") || "{}");
          } catch {
            return null;
          }
        });
        const initiallyAllCollapsed =
          !initialUiStore?.expandedParentAgents ||
          Object.keys(initialUiStore.expandedParentAgents).length === 0;

        const shot04 = await captureAndInspect(page, "04-sidebar-collapsed.png");
        report.artifacts.push(shot04);

        // 若存在父子会话，测试单个切换 + 一键全部展开/折叠 + 刷新持久化
        const expandChildBtns = page.locator('[aria-label="展开下级会话"]');
        const expandChildCount = await expandChildBtns.count();
        const expandAllBtn = page.locator('[aria-label="展开全部子会话"]');
        const hasExpandAllBtn = (await expandAllBtn.count()) > 0;
        let subSessionTogglePersisted = null;

        if (expandChildCount > 0 || hasExpandAllBtn) {
          if (expandChildCount > 0) {
            await expandChildBtns.first().click();
            await page.waitForTimeout(400);
          }
          if ((await expandAllBtn.count()) > 0) {
            await expandAllBtn.first().click();
            await page.waitForTimeout(500);
          }
          const expandedStore = await page.evaluate(() =>
            JSON.parse(localStorage.getItem("paseo-multi-repo.ui-state.v1") || "{}"),
          );
          const expandedCount = Object.keys(expandedStore.expandedParentAgents || {}).length;
          const shot05 = await captureAndInspect(page, "05-sidebar-expanded.png");
          report.artifacts.push(shot05);

          // 刷新页面确认展开/折叠持久化
          await page.reload({ waitUntil: "domcontentloaded" });
          await page.waitForTimeout(2000);
          const afterReloadStore = await page.evaluate(() =>
            JSON.parse(localStorage.getItem("paseo-multi-repo.ui-state.v1") || "{}"),
          );
          const persistedCount = Object.keys(afterReloadStore.expandedParentAgents || {}).length;
          subSessionTogglePersisted = expandedCount > 0 && persistedCount === expandedCount;

          // 再一键折叠全部子会话恢复默认态
          const collapseAllBtn = page.locator('[aria-label="折叠全部子会话"]');
          if ((await collapseAllBtn.count()) > 0) {
            await collapseAllBtn.first().click();
            await page.waitForTimeout(400);
          }
          case3Details.push(
            `parentSessionsFound=${expandChildCount}`,
            `expandedCount=${expandedCount}`,
            `persistedAfterReload=${subSessionTogglePersisted}`,
          );
        } else {
          // 即使当前主机无含子会话的父会话，仍保留 05-sidebar-expanded.png（触发仓库节点聚焦后状态）
          case3Details.push("parentSessionsFound=0(默认无子会话可展开，已验证初始全折叠与 localStorage)");
        }

        // 点击 svc-a / svc-b 子仓节点验证聚焦态写入 ui-store
        const svcANode = page.locator('[aria-label^="子仓 svc-a "]').first();
        const svcBNode = page.locator('[aria-label^="子仓 svc-b "]').first();
        let focusSyncOk = false;
        if ((await svcANode.count()) > 0 && (await svcBNode.count()) > 0) {
          await svcANode.click();
          await page.waitForTimeout(400);
          const storeA = await page.evaluate(() =>
            JSON.parse(localStorage.getItem("paseo-multi-repo.ui-state.v1") || "{}"),
          );
          await svcBNode.click();
          await page.waitForTimeout(400);
          const storeB = await page.evaluate(() =>
            JSON.parse(localStorage.getItem("paseo-multi-repo.ui-state.v1") || "{}"),
          );
          const valsA = Object.values(storeA.focusedRepoByWorkspace || {});
          const valsB = Object.values(storeB.focusedRepoByWorkspace || {});
          focusSyncOk = valsA.length > 0 && valsB.length > 0 && valsA[0] !== valsB[0];
          if ((await expandChildBtns.count()) === 0 && !hasExpandAllBtn) {
            const shot05 = await captureAndInspect(page, "05-sidebar-expanded.png");
            report.artifacts.push(shot05);
          }
        }

        case3Details.unshift(
          `hasMultiSection=${hasMultiSection}`,
          `hasSingleSection=${hasSingleSection}`,
          `hasNewWsInSidebar=${hasNewWsInSidebar}`,
          `has2ReposBadge=${has2ReposBadge}`,
          `initiallyAllCollapsed=${initiallyAllCollapsed}`,
          `focusSyncOk=${focusSyncOk}`,
        );
        case3Ok =
          hasMultiSection &&
          hasSingleSection &&
          hasNewWsInSidebar &&
          has2ReposBadge &&
          initiallyAllCollapsed &&
          focusSyncOk &&
          (subSessionTogglePersisted === null || subSessionTogglePersisted === true);

        report.cases.case3_unifiedSidebar = {
          status: case3Ok ? "PASS" : "FAIL",
          details: case3Details.join("; "),
        };

        // =========================================================================
        // Case 4 · T7 右侧按仓只读 Changes/Diff 面板（fs.watch + 宽/窄断点 + 主题）
        // =========================================================================
        let case4Ok = false;
        const case4Details = [];
        if (svcAWorktreePath && svcBWorktreePath && fs.existsSync(svcAWorktreePath) && fs.existsSync(svcBWorktreePath)) {
          // 1) 通过 L1 操作菜单打开右侧「聚焦多仓 Diff 面板」
          const wsMenuBtn = page.locator(`[aria-label*="E2E 多仓验收 ${RUN_ID}"][aria-label*="操作菜单"]`).first();
          let openedChangesPanel = false;
          if ((await wsMenuBtn.count()) > 0) {
            await wsMenuBtn.click();
            await page.waitForTimeout(500);
            await page.getByText("聚焦多仓 Diff 面板", { exact: false }).click();
            await page.waitForTimeout(1500);
            openedChangesPanel = true;
          } else {
            case4Details.push("openedChangesPanel=false(侧边栏未切至 Multi-Repo 视图导致缺少操作菜单)");
          }

          if (openedChangesPanel) {

          const liveBadgeVisible = await page
            .getByText("● LIVE", { exact: false })
            .isVisible()
            .catch(() => false);
          case4Details.push(`liveSubscription=${liveBadgeVisible}`);

          // Case 3 曾点击 svc-b 导致默认过滤为 svc-b；切回「All (...)」以确保同时观测 svc-a 与 svc-b 实时推送
          const allPillBtn = page.getByText(/^All \(/, { exact: false }).first();
          if (await allPillBtn.isVisible().catch(() => false)) {
            await allPillBtn.click();
            await page.waitForTimeout(400);
          }

          // 2) 在磁盘写入真实变更（不刷新页面，等待 fs.watch 实时推送）
          // svc-a: 1 staged + 1 unstaged + 1 untracked
          fs.writeFileSync(
            path.join(svcAWorktreePath, "src/staged-demo.ts"),
            "export const stagedDemo = 'added-and-staged';\n",
            "utf8",
          );
          execSafe("git", ["add", "src/staged-demo.ts"], { cwd: svcAWorktreePath });

          fs.writeFileSync(
            path.join(svcAWorktreePath, "src/app.ts"),
            "export const svcA = 'v2-modified';\nexport function greetA() { return 'hello-a-updated'; }\n",
            "utf8",
          );
          fs.writeFileSync(
            path.join(svcAWorktreePath, "src/untracked-demo.ts"),
            "export const untrackedFile = true;\n",
            "utf8",
          );

          // svc-b: 1 local unpushed commit + 1 unstaged modification
          fs.writeFileSync(
            path.join(svcBWorktreePath, "src/index.ts"),
            "export const svcB = 'v2-committed';\nexport function greetB() { return 'hello-b'; }\n",
            "utf8",
          );
          execSafe("git", ["add", "src/index.ts"], { cwd: svcBWorktreePath });
          execSafe("git", ["commit", "-m", "feat(svc-b): local unpushed commit"], {
            cwd: svcBWorktreePath,
          });
          fs.writeFileSync(
            path.join(svcBWorktreePath, "src/index.ts"),
            "export const svcB = 'v2-committed';\nexport function greetB() { return 'hello-b-unstaged'; }\n",
            "utf8",
          );

          const writeStart = Date.now();
          // 等待不刷新页面自动推送「4 文件变更」以及侧边栏「3 变更」
          const pushed = await page
            .waitForFunction(
              () => {
                const t = document.body?.innerText || "";
                return (
                  t.includes("4 文件变更") &&
                  t.includes("staged-demo.ts") &&
                  t.includes("untracked-demo.ts") &&
                  t.includes("Commits (1)")
                );
              },
              null,
              { timeout: 15_000 },
            )
            .then(() => true)
            .catch(() => false);
          report.pushLatencyMs = pushed ? Date.now() - writeStart : null;
          case4Details.push(`fsWatchAutoPushed=${pushed}`, `pushLatencyMs=${report.pushLatencyMs}`);

          // 3) 宽屏模式：点选 src/app.ts，检验 Unified Diff 与 Split Diff
          const appFileItem = page.getByText("app.ts", { exact: false }).first();
          await appFileItem.click();
          await page.waitForTimeout(800);
          const hasUnifiedDiffContent = await page
            .getByText("hello-a-updated", { exact: false })
            .isVisible()
            .catch(() => false);
          const shot06 = await captureAndInspect(page, "06-diff-wide-unified.png");
          report.artifacts.push(shot06);

          // 切换 Split 模式
          await page.getByText("Split", { exact: true }).first().click();
          await page.waitForTimeout(800);
          const shot07 = await captureAndInspect(page, "07-diff-wide-split.png");
          report.artifacts.push(shot07);

          // 切回 Unified
          await page.getByText("Unified", { exact: true }).first().click();
          await page.waitForTimeout(400);

          // 验证 Repo Filter Pills & Commits 展开
          const commitsHeader = page.getByText("Commits (1)", { exact: false }).first();
          await commitsHeader.click();
          await page.waitForTimeout(400);
          const commitTitleVisible = await page
            .getByText("feat(svc-b): local unpushed commit", { exact: false })
            .isVisible()
            .catch(() => false);

          // 4) 窄屏模式（<680px 断点验证）：缩小视口触发 onLayout < 680px 切换窄树视图
          await page.setViewportSize({ width: 620, height: 900 });
          await page
            .getByText(/· 4 文件/, { exact: false })
            .first()
            .waitFor({ timeout: 5000 })
            .catch(() => {});
          await page.waitForTimeout(400);
          const narrowHeaderVisible = await page
            .getByText(/· 4 文件/, { exact: false })
            .isVisible()
            .catch(() => false);
          // 点击文件行触发行内预览及「放大」按钮
          const appFileNarrow = page.getByText("app.ts", { exact: false }).first();
          await appFileNarrow.click();
          await page
            .getByText("放大", { exact: true })
            .first()
            .waitFor({ timeout: 4000 })
            .catch(() => {});
          await page.waitForTimeout(300);
          const expandTabBtnVisible = await page
            .getByText("放大", { exact: true })
            .isVisible()
            .catch(() => false);
          const shot08 = await captureAndInspect(page, "08-diff-narrow-explorer.png");
          report.artifacts.push(shot08);

          // 恢复宽视口 1440x900
          await page.setViewportSize({ width: 1440, height: 900 });
          await page.waitForTimeout(700);

          // 5) 暗/亮主题对比度核查（切到对立主题后回到 Workspace Tab 检查再还原）
          const targetTheme = originalThemeMode === "dark" ? "light" : "dark";
          const themeSwitched = await switchThemeInSettings(page, targetTheme);
          if (themeSwitched) {
            switchedTheme = true;
          }
          await closeSettingsToMain(page);
          await page.waitForTimeout(800);
          const afterSwitchThemeInfo = await detectDarkMode(page);
          const shot09 = await captureAndInspect(page, "09-theme-check.png");
          report.artifacts.push(shot09);

          const themeClean =
            shot09.domMetrics.horizontalOverflowPx === 0 &&
            shot09.domMetrics.invisibleTextNodes.length === 0;

          // 立即还原原主题并确保回到主工作区
          if (switchedTheme && originalThemeMode) {
            const restored = await switchThemeInSettings(page, originalThemeMode);
            report.cleanup.themeRestored = restored;
            await closeSettingsToMain(page);
            await page.waitForTimeout(600);
            switchedTheme = !restored;
          }

          case4Details.push(
            `hasUnifiedDiffContent=${hasUnifiedDiffContent}`,
            `commitTitleVisible=${commitTitleVisible}`,
            `narrowHeaderVisible=${narrowHeaderVisible}`,
            `expandTabBtnVisible=${expandTabBtnVisible}`,
            `themeSwitched=${themeSwitched}`,
            `themeBefore=${originalThemeMode}`,
            `themeAfter=${afterSwitchThemeInfo.isDark ? "dark" : "light"}`,
            `themeClean=${themeClean}`,
          );
          case4Ok =
            pushed &&
            hasUnifiedDiffContent &&
            commitTitleVisible &&
            narrowHeaderVisible &&
            expandTabBtnVisible &&
            themeClean;
          }
        }
        report.cases.case4_changesDiffAndTheme = {
          status: case4Ok ? "PASS" : "FAIL",
          details: case4Details.join("; "),
        };

        // =========================================================================
        // MSG-001 · 多仓侧边栏按子仓挂载会话（TC-MSG001-13..18，显式 --msg001 / PASEO_E2E_MSG001=1 时运行）
        // =========================================================================
        if (IS_MSG001) { // 在 Case 5 归档销毁工作区前接入 MSG-001 真实浏览器验收用例
          await verifyMsg001({ // 复用本轮隔离多仓与单仓夹具执行 TC-MSG001-13..18
            page, // 当前已登录页面
            context, // 浏览器上下文（供 390px 触控 CDP 会话使用）
            report, // 共享 E2E 结构化报告对象
            runId: RUN_ID, // 本次唯一运行标识
            root: multiRepoRootDir, // 多仓聚合根目录
            workspaceId: multiWorkspaceId, // 多仓工作区 ID
            singleWorkspaceId, // 单仓对照工作区 ID
            tempRepos, // 已注册临时仓库元数据（含 projectId）
            tempRoot: TEMP_REPO_ROOT, // 临时仓库根目录
            wsUrl: `ws://${DAEMON_HOST}:${DAEMON_PORT}/ws`, // 隔离 Daemon WebSocket 地址
            capture: (name) => captureAndInspect(page, name), // 复用统一截屏与 DOM 指标采集器
          }); // 完成 MSG-001 用例执行
        } // 结束 MSG-001 接入区块

        // =========================================================================
        // Case 5 · T2/S3 归档安全预检弹窗（ArchiveConfirmModal）与真实归档清理
        // =========================================================================
        let case5Ok = false;
        const case5Details = [];
        if (svcAWorktreePath && svcBWorktreePath && fs.existsSync(svcBWorktreePath)) {
          // 清理 svc-b 的 unstaged 并 push 本地 commit 至 bare remote-b.git，使其完全安全可删
          execSafe("git", ["checkout", "--", "src/index.ts"], { cwd: svcBWorktreePath });
          execSafe("git", ["push", "-u", "origin", "HEAD"], { cwd: svcBWorktreePath });

          // 保持 svc-a dirty + untracked
          // 打开测试多仓工作区操作菜单 -> 安全归档工作区
          const wsMenuBtn = page
            .locator(`[aria-label*="E2E 多仓验收 ${RUN_ID}"][aria-label*="操作菜单"]`)
            .first();
          await wsMenuBtn.click();
          await page.waitForTimeout(500);
          await page.getByText("安全归档工作区", { exact: false }).click();

          // 等待 preArchiveCheck 完成并显示对比状态
          const modalReady = await page
            .waitForFunction(
              () => {
                const t = document.body?.innerText || "";
                return t.includes("保留现场") && t.includes("安全") && t.includes("确认归档");
              },
              null,
              { timeout: 12_000 },
            )
            .then(() => true)
            .catch(() => false);

          const modalText = await page.evaluate(() => document.body?.innerText || "");
          const hasDirtyAlert =
            modalText.includes("存在未提交、未推送或高风险状态") && modalText.includes("保留现场");
          const hasSafeTag = modalText.includes("安全");

          const shot10 = await captureAndInspect(page, "10-archive-confirm-modal.png");
          report.artifacts.push(shot10);

          let archivedConfirmed = false;
          let svcBRemoved = false;
          let svcAPreserved = false;

          if (modalReady) {
            await page.getByText("确认归档", { exact: true }).click();
            // 等待弹窗关闭与工作区从侧边栏消失（排除刚弹出的成功 toast 或主区残余路由标题干扰）
            archivedConfirmed = await page
              .waitForFunction(
                (wsTitle) => {
                  const t = document.body?.innerText || "";
                  const hasModal = t.includes("归档确认：") || t.includes("确认归档");
                  const hasMenuBtn =
                    document.querySelectorAll(`[aria-label*="${wsTitle}"][aria-label*="操作菜单"]`).length > 0;
                  return !hasModal && !hasMenuBtn;
                },
                `E2E 多仓验收 ${RUN_ID}`,
                { timeout: 15_000 },
              )
              .then(() => true)
              .catch(() => false);

            await page.waitForTimeout(1000);
            svcBRemoved = !fs.existsSync(svcBWorktreePath);
            svcAPreserved =
              fs.existsSync(svcAWorktreePath) &&
              fs.existsSync(path.join(svcAWorktreePath, "src/untracked-demo.ts"));
          }

          case5Details.push(
            `modalReady=${modalReady}`,
            `hasDirtyAlert=${hasDirtyAlert}`,
            `hasSafeTag=${hasSafeTag}`,
            `archivedConfirmed=${archivedConfirmed}`,
            `svcBWorktreeRemoved=${svcBRemoved}`,
            `svcADirtyPreserved=${svcAPreserved}`,
          );
          case5Ok =
            modalReady &&
            hasDirtyAlert &&
            hasSafeTag &&
            archivedConfirmed &&
            svcBRemoved &&
            svcAPreserved;
        }
        report.cases.case5_archiveSafetyAndCleanup = {
          status: case5Ok ? "PASS" : "FAIL",
          details: case5Details.join("; "),
        };

        report.overallStatus = Object.values(report.cases).every((c) => c.status === "PASS")
          ? "PASS"
          : "FAIL";
      }
    }
  } finally {
    // 密码变量兜底清空
    daemonPassword = "";

    // 1. UI 现场清理（删除临时 Repo Set、还原 Sidebar 视图与主题）
    if (page) {
      try {
        if (createdSetSaved) {
          await openSettingsSubPage(page, [/^插件$|^Plugins$/i, /插件|Plugins/i]);
          await clickFirstMatching(
            page,
            [
              (p) => p.getByText("Multi-Repo Workspace", { exact: true }),
              (p) => p.getByText("Multi-Repo", { exact: false }),
            ],
            4000,
          );
          await page
            .getByText("Repository Sets 预设模板", { exact: false })
            .first()
            .waitFor({ timeout: 6000 })
            .catch(() => {});
          await page.waitForTimeout(500);
          // 定位包含 createdSetName 的 SettingsCard 并点击其删除按钮
          const deleted = await page.evaluate((setName) => {
            const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
            let node;
            while ((node = walker.nextNode())) {
              if (node instanceof HTMLElement && (node.innerText || "").includes(setName)) {
                const btns = node.querySelectorAll('[role="button"], button');
                for (const b of btns) {
                  if ((b.textContent || "").trim() === "删除") {
                    b.click();
                    return true;
                  }
                }
              }
            }
            return false;
          }, createdSetName);
          if (deleted) {
            await page.waitForTimeout(900);
            report.cleanup.repoSetDeletedInUi = true;
          }
        }
      } catch {
        // best-effort UI cleanup
      }

      try {
        if (switchedTheme && originalThemeMode) {
          const restored = await switchThemeInSettings(page, originalThemeMode);
          report.cleanup.themeRestored = restored;
        } else if (originalThemeMode && !switchedTheme) {
          report.cleanup.themeRestored = true;
        }
      } catch {
        // best-effort
      }

      try {
        if (switchedSidebar && originalSidebarTitle) {
          const restored = await switchSidebarView(page, originalSidebarTitle);
          report.cleanup.sidebarRestored = restored.clicked;
        }
      } catch {
        // best-effort
      }
    }

    // 2. 保存登录后 trace 并关闭浏览器
    if (tracingStarted && context) {
      await context.tracing.stop({ path: TRACE_PATH }).catch(() => {});
    }
    if (browser) {
      await browser.close().catch(() => {});
    }

    // 3. 物理与 Daemon 清理（严格按序：worktree -> workspace archive -> project delete -> daemon stop -> safeRmUnder 删临时目录）
    if (svcAWorktreePath && tempRepos[0]?.dir && fs.existsSync(svcAWorktreePath)) {
      try {
        execSafe("git", ["worktree", "remove", "--force", svcAWorktreePath], {
          cwd: tempRepos[0].dir,
        });
        report.cleanup.tempWorktreesRemoved.push(svcAWorktreePath);
      } catch {
        // best-effort
      }
    }
    if (svcBWorktreePath && tempRepos[1]?.dir && fs.existsSync(svcBWorktreePath)) {
      try {
        execSafe("git", ["worktree", "remove", "--force", svcBWorktreePath], {
          cwd: tempRepos[1].dir,
        });
        report.cleanup.tempWorktreesRemoved.push(svcBWorktreePath);
      } catch {
        // best-effort
      }
    }

    // 先通过 paseo CLI 归档工作区与删除项目（统一固定 cwd 为 REAL_TMP_DIR，不依赖调用方目录且先于目录删除）
    for (const wsId of createdWorkspaceIds) {
      try {
        execSafe("paseo", paseoArgs(["workspace", "archive", wsId]), { cwd: REAL_TMP_DIR }); // 固定 cwd 为 REAL_TMP_DIR
        report.cleanup.workspacesArchived.push(wsId);
      } catch {
        // already archived in Case 5
      }
    }
    for (const prjId of createdProjectIds) {
      try {
        execSafe("paseo", paseoArgs(["project", "delete", prjId]), { cwd: REAL_TMP_DIR }); // 固定 cwd 为 REAL_TMP_DIR
        report.cleanup.registeredProjectsRemoved.push(prjId);
      } catch {
        // best-effort
      }
    }

    // 再停止隔离 Daemon 并确认端口释放，确保无残留进程占用临时目录句柄
    if (IS_ISOLATED && TMP_PASEO_HOME) {
      if (isolatedDaemonStarted) {
        let stopOk = false;
        // 先读取可能存在的 daemon.pid，便于 stop 异常时精准兜底清理隔离进程
        let daemonPid = null;
        for (const pidFile of ["daemon.pid", "daemon.json"]) {
          const fp = path.join(TMP_PASEO_HOME, pidFile);
          if (fs.existsSync(fp)) {
            try {
              const raw = fs.readFileSync(fp, "utf8").trim();
              if (pidFile === "daemon.pid") {
                const n = Number(raw);
                if (Number.isInteger(n) && n > 0) daemonPid = n;
              } else {
                const parsed = JSON.parse(raw);
                if (Number.isInteger(parsed?.pid) && parsed.pid > 0) daemonPid = parsed.pid;
              }
            } catch {
              // ignore
            }
          }
        }

        try {
          execSafe("paseo", ["--home", TMP_PASEO_HOME, "daemon", "stop"], {
            cwd: REAL_TMP_DIR, // 固定 cwd 为 REAL_TMP_DIR
            timeout: 20_000,
          });
          stopOk = true;
        } catch (stopErr) {
          report.cleanup.isolatedDaemonStopError = String(stopErr?.message || stopErr).slice(0, 200);
          if (daemonPid) {
            try {
              process.kill(daemonPid, "SIGTERM");
              stopOk = true;
            } catch {
              // ignore
            }
          }
        }

        // 确认端口释放（最多等待 8s）
        const portNum = Number(DAEMON_PORT);
        let portFreed = false;
        const portDeadline = Date.now() + 8000;
        while (Date.now() < portDeadline) {
          portFreed = await new Promise((resolve) => {
            const srv = net.createServer();
            srv.once("error", () => resolve(false));
            srv.listen(portNum, "127.0.0.1", () => srv.close(() => resolve(true)));
          });
          if (portFreed) break;
          await new Promise((r) => setTimeout(r, 250));
        }
        if (!portFreed && daemonPid) {
          try {
            process.kill(daemonPid, "SIGKILL");
            await new Promise((r) => setTimeout(r, 300));
            portFreed = await new Promise((resolve) => {
              const srv = net.createServer();
              srv.once("error", () => resolve(false));
              srv.listen(portNum, "127.0.0.1", () => srv.close(() => resolve(true)));
            });
          } catch {
            // ignore
          }
        }
        report.cleanup.isolatedDaemonStopped = stopOk || portFreed;
        report.cleanup.isolatedPortFreed = portFreed;
        // 留出短暂落盘静默期，确保守护进程退出后不再回写临时目录
        await new Promise((r) => setTimeout(r, 300));
      }
    }

    // 最后经 safeRmUnder 白名单守卫物理清理临时目录（严禁裸 rmSync）
    if (multiRepoRootDir) {
      report.cleanup.multiRepoRootRemoved = safeRmUnder(
        multiRepoRootDir,
        [EFFECTIVE_WORKSPACE_BASE_DIR], // multiRepoRootDir 仅允许在 EFFECTIVE_WORKSPACE_BASE_DIR 下删除
        "multiRepoRootDir",
      );
    }
    report.cleanup.tempReposRemoved = safeRmUnder(
      TEMP_REPO_ROOT,
      [REAL_TMP_DIR], // TEMP_REPO_ROOT 仅允许在 REAL_TMP_DIR 下删除
      "TEMP_REPO_ROOT",
    );
    if (IS_ISOLATED && TMP_PASEO_HOME) {
      report.cleanup.tmpHomeRemoved = safeRmUnder(
        TMP_PASEO_HOME,
        [REAL_TMP_DIR], // TMP_PASEO_HOME 仅允许在 REAL_TMP_DIR 下删除
        "TMP_PASEO_HOME",
      );
    }

    report.cleanup.executed = true;

    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(LOG_PATH, JSON.stringify(report, null, 2), "utf8");
    console.log(
      JSON.stringify(
        {
          status: report.overallStatus,
          logPath: LOG_PATH,
          tracePath: tracingStarted ? TRACE_PATH : null,
          pushLatencyMs: report.pushLatencyMs,
          cases: report.cases,
          cleanup: report.cleanup,
          blocker: report.blocker,
        },
        null,
        2,
      ),
    );
  }

  if (report.overallStatus === "BLOCKED") {
    process.exit(2);
  }
  if (report.overallStatus !== "PASS") {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("E2E_FATAL:", err?.message || err);
  process.exit(1);
});
