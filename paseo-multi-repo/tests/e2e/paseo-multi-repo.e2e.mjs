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

import { execFileSync, spawn, spawnSync } from "node:child_process"; // 前台 spawn 可精确登记隔离 daemon PID
import { createHash, randomUUID } from "node:crypto"; // 为 U4 JSON 差异中的非时间戳值保留摘要
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
// 改动原因：双向合并保留 MRS-001 与 MSG-001 E2E 套件导入；业务背景：确保 rebase 后两大套件入口共存；影响范围：tests/e2e/paseo-multi-repo.e2e.mjs
import { MRS_CASES, beginMrsRun, checkpointMrsBrowser, cleanupMrsRun, mrsOptions, observeMrsBrowser, runMrsCases, runMrsRecovery, writeMrsJson } from "./mrs001-cases.mjs"; // 将 MRS 浏览器验收及清理接入既有 runner。
import { verifyMsg001 } from "./msg001-cases.mjs"; // 引入 MSG-001 侧边栏按子仓挂载会话真浏览器验收套件
import { // 引入 MRW-001 模块化 E2E 验收套件与 U4 隔离取证守卫
  MRW001_CASE_IDS, // MRW-001 全部 10 条必测用例 ID（TC-MRW001-13..21, 23）
  assertPluginIsolatedHomeOrAbort, // 注册前硬门槛：校验临时插件进程 PASEO_HOME realpath === TMP_PASEO_HOME
  captureRealHomeSnapshot, // 启动前只读采集真实 ~/.paseo 摘要基线（绝不输出凭据原文）
  cleanupMrw001Fixtures, // 安全清理 MRW-001 临时占用 worktree 与撞名哨兵目录
  runMrw001E2eCases, // MRW-001 真实浏览器全链路验收主入口
  setupMrw001Fixtures, // 构造 MRW-001 多分支、未注册 3 仓、非法路径与同名双仓夹具
  verifyRealHomeUnpolluted, // 清理后只读复核真实 ~/.paseo 零污染状态
} from "./mrw001-cases.mjs"; // 复用模块化 MRW-001 套件避免主脚本膨胀
import { MRA_CASES, attachMraWire, readMraPlannerSessions, runMra001Cases, scanMraMarkers, runMraFixtureCommand } from "./mra001-cases.mjs"; // 双向合并保留 MRA-001 独立 AI 浏览器、真实 Provider 选型与隔离证据套件
import { MRA002_CASES, runMra002Cases } from "./mra002-cases.mjs"; // 新增 MRA-002 空多仓会话规划与后台建仓 E2E 验收套件
import { DaemonClient } from "@getpaseo/client/internal/daemon-client"; // 只连接本轮隔离宿主执行桌面握手
import { finalizePreflightReport, inspectCapabilities, listAgentMcpTools, probeDesktopDriver, sharedConfigDigest, startPreflight } from "./capability-preflight.mjs"; // 复用独立可测的隔离能力门禁
import { canBindIsolatedPort, isolatedPortListenerPids, isOwnedDaemonListening, stopOwnedIsolatedDaemon } from "./isolated-daemon.mjs"; // 端口诊断与进程终止使用不同证据来源
const require = createRequire(import.meta.url);
const playwrightPath =
  process.env.PASEO_E2E_PLAYWRIGHT_PATH || "/opt/homebrew/lib/node_modules/playwright";

// 改动原因：双向合并 MRA-001 与 MRS-001 专项开关与独立浏览器路径配置；业务背景：确保 --mra001 与 --mrs001 入口均可独立触发且互不串扰；影响范围：tests/e2e/paseo-multi-repo.e2e.mjs
const RUN_MRA001 = process.argv.includes("--mra001"); // 专项入口强制隔离并使用独立浏览器
const RUN_MRA002 = process.argv.includes("--mra002") || process.env.PASEO_E2E_MRA002 === "1"; // MRA-002 空多仓会话规划 E2E 专项开关
const MRS_RECOVERY_CHECK = process.argv.includes("--mrs001-recovery-check"); // 允许不重跑浏览器业务用例，仅复验 TC25。
const MRS_CLEANUP = process.argv.includes("--mrs001-cleanup"); // 专用恢复入口从 manifest 核销本轮资源。
const MRS_INTERRUPT = process.argv.find((arg) => /^--mrs001-interrupt=(project|browser)$/.test(arg))?.split("=")[1]; // TC25 使用子进程在显式检查点模拟硬中断。
const RUN_MRS = !process.argv.includes("--mrp2001") && process.env.PASEO_E2E_MRP2001 !== "1" && !RUN_MRA001 && !RUN_MRA002 && Boolean(MRS_CLEANUP || MRS_RECOVERY_CHECK || MRS_INTERRUPT || process.argv.includes("--mrs001") || process.env.PASEO_E2E_MRS001 === "1" || process.env.MRS_RUN_ID || process.env.MRS_CASE || process.env.MRS_EVIDENCE_DIR); // 既有专项入口按原开关运行，MRS 指定环境自动启用（与 MRA-001/MRA-002 互斥）。
const CHROME_EXECUTABLE = process.env.PASEO_E2E_CHROME_PATH || ((RUN_MRA001 || RUN_MRA002 || RUN_MRS) // 允许显式路径，MRA/MRS 专项默认独立 Chrome for Testing
  ? "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" // 按浏览器约定默认使用 Chrome for Testing，避免日常 Chrome
  : "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"); // 通用入口保留既有配置
const PASEO_APP_URL = process.env.PASEO_APP_URL || "https://app.paseo.sh";
const RUN_COMBINED_MSG001 = RUN_MRA001 && process.argv.includes("--msg001"); // 组合验收运行既有 MSG 用例
const MRS = RUN_MRS ? mrsOptions() : null; // 唯一证据根和筛选值先校验。
const MRS_ONLY = RUN_MRS && MRS.filter.size > 0; // 单例复跑跳过既有回归套件。
const MRS_MANIFEST = RUN_MRS && !MRS_CLEANUP && !MRS_RECOVERY_CHECK ? beginMrsRun(MRS) : null; // 在 daemon、浏览器和夹具创建前登记归属。
const IS_MSG001 = // 支持显式 --msg001 或 PASEO_E2E_MSG001=1 触发 MSG-001 验收用例接入
  (RUN_MRS && !MRS_ONLY) || process.argv.includes("--msg001") || process.env.PASEO_E2E_MSG001 === "1"; // 仅在显式开启时串联 TC-MSG001-13..18
const IS_MRW001_EXPLICIT = // 支持显式 --mrw001 或环境变量触发 MRW-001 全链路验收
  process.argv.includes("--mrw001") || process.env.PASEO_E2E_MRW001 === "1"; // 解析 MRW-001 显式开关
const IS_MRP2001 = // 改动原因：新增 --mrp2001（或 PASEO_E2E_MRP2001=1）独占隔离分支开关；业务背景：按 04-test-plan.md §5.3/§7 与既有套件物理隔离并支持双视口单例复跑；影响范围：CLI 解析与 main() 入口分流
  process.argv.includes("--mrp2001") || process.env.PASEO_E2E_MRP2001 === "1"; // 解析 Phase 2 独占开关
const MRP2001_CASE_FILTERS = process.argv // 改动原因：解析 --case=TC-MRP2001-XX（支持多次传参或逗号分隔）实现单用例精确复跑；业务背景：T4 调试与按用例回归取证；影响范围：--mrp2001 分支
  .filter((arg) => arg.startsWith("--case=")) // 筛出全部 --case= 参数
  .flatMap((arg) => arg.slice("--case=".length).split(",").map((s) => s.trim()).filter(Boolean)); // 拆分为非空用例编号数组
const MRP2001_VIEWPORT_FILTERS = process.argv // 改动原因：解析 --viewport=1280x800|390x844 实现单/双视口精确复跑；业务背景：04-test-plan.md §5.3 双视口验收；影响范围：--mrp2001 分支
  .filter((arg) => arg.startsWith("--viewport=")) // 筛出全部 --viewport= 参数
  .flatMap((arg) => arg.slice("--viewport=".length).split(",").map((s) => s.trim()).filter(Boolean)); // 拆分为视口数组
const IS_MSG001_EXCLUSIVE = // 识别 --msg001 独占运行模式（显式同时传 --mrw001 时允许合并执行）
  // 改动原因：双向合并 MRA-001 与 MRS-001 的隔离判定开关；业务背景：确保任意专项模式均强制启用隔离 daemon 且不误跑其他套件；影响范围：tests/e2e/paseo-multi-repo.e2e.mjs
  IS_MSG001 && !IS_MRW001_EXPLICIT && !RUN_MRS; // 保留 MSG-001 独占隔离语义
const IS_ISOLATED = // 隔离模式开关：显式 --mrw001 / --mrp2001 / --mra001 / --mra002 / --mrs001 均强制启用隔离 daemon 以满足真实 ~/.paseo 零污染红线
  RUN_MRS || RUN_MRA001 || RUN_MRA002 || process.argv.includes("--isolated") || process.env.PASEO_E2E_ISOLATED === "1" || IS_MRW001_EXPLICIT || IS_MRP2001; // 确保专项套件绝不触碰宿主机真实 ~/.paseo
const RUN_MRA_ONLY = (RUN_MRA001 || RUN_MRA002) && !IS_MRW001_EXPLICIT && !RUN_COMBINED_MSG001; // 单独验收时仅运行 MRA 专项
const RUN_MRW001 = // 判定本轮是否执行 MRW-001 套件：--isolated（非 --msg001 独占）或显式 --mrw001 均执行
  (IS_ISOLATED && !IS_MSG001_EXCLUSIVE && !RUN_MRA_ONLY) || IS_MRW001_EXPLICIT; // 统一开关供 U4、夹具与套件接线复用
const PLUGIN_ROOT_DIR = path.resolve(import.meta.dirname, "../..");
const DAEMON_HOST = RUN_MRS ? "127.0.0.1" : process.env.PASEO_DAEMON_HOST || "127.0.0.1"; // MRS 必须绑定隔离回环，忽略外部宿主覆盖。
let DAEMON_PORT = process.env.PASEO_DAEMON_PORT || "6767";

// 改动原因：双向合并 MRA-001 与 MRS-001 产物目录路由；业务背景：MRA 写入独立时间戳目录，MRS/MRP2 写入指定临时证据目录；影响范围：tests/e2e/paseo-multi-repo.e2e.mjs
const ARTIFACTS_DIR = RUN_MRA002
  ? "/tmp/opencode/mra002-qa-screenshots" // MRA-002 QA 截图与运行证据固定输出目录
  : RUN_MRA001
  ? path.join("/tmp/opencode/mra001-t5-r2-artifacts", String(Date.now())) // MRA R2 证据按独立运行目录归档
  : (MRS?.dir ?? (IS_MRP2001 && process.env.MRS_EVIDENCE_DIR ? mrsOptions().dir : path.resolve(import.meta.dirname, "artifacts"))); // MRS 产物统一写入指定临时证据目录。
const TIMESTAMP = new Date().toISOString().replace(/[:.]/g, "-");
const RUN_ID = `${Date.now()}`;
const REAL_TMP_DIR = fs.realpathSync("/tmp");
const TEMP_REPO_ROOT = path.join(MRS_MANIFEST?.paths[0] ?? REAL_TMP_DIR, `paseo-e2e-repos-${RUN_ID}`); // 保留一期与 MRW 的路径标记，MRS 将共享 Git 夹具嵌套到清单根。
const TMP_PASEO_HOME = MRS_MANIFEST?.daemon.home ?? (IS_ISOLATED ? path.join(REAL_TMP_DIR, `paseo-e2e-home-${RUN_ID}`) : null); // MRS daemon home 由已认领的临时根提供。
const EFFECTIVE_WORKSPACE_BASE_DIR = IS_ISOLATED
  ? path.join(TMP_PASEO_HOME, "multi-workspaces")
  : path.join(os.homedir(), ".paseo", "multi-workspaces");
const LOG_PATH = path.join(ARTIFACTS_DIR, `e2e-run-${TIMESTAMP}.json`);
const TRACE_PATH = path.join(ARTIFACTS_DIR, `trace-post-login-${TIMESTAMP}.zip`);
const readU4Config = (home) => { // 只在内存读取真实主配置以定位宿主并发写
  try { return { value: JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")) }; } // 原始配置永不落盘
  catch (error) { return { error: error.code ?? error.name }; } // 只报告读取失败类型
}; // 完成主配置快照读取
function diffU4Config(before, after, pointer = "") { // 按 JSON Pointer 递归标注变化位置
  if (JSON.stringify(before) === JSON.stringify(after)) return []; // 相同节点不输出
  if (before && after && typeof before === "object" && typeof after === "object" && Array.isArray(before) === Array.isArray(after)) { // 同类容器继续比较子节点
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => diffU4Config(before[key], after[key], pointer + "/" + key.replaceAll("~", "~0").replaceAll("/", "~1"))); // 采用 JSON Pointer 转义规则
  } // 处理叶子与类型变化
  const summarize = (value) => { // 宿主配置的普通值仅输出摘要
    if (value === undefined) return { missing: true }; // 区分新增和移除
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)) return { timestamp: value }; // ISO 时间可直接核对更新时段
    return { type: value === null ? "null" : typeof value, sha256: createHash("sha256").update(JSON.stringify(value)).digest("hex") }; // 非时间值保留可验证摘要
  }; // 结束值脱敏
  return [{ pointer, before: summarize(before), after: summarize(after) }]; // 分别标注两端值
} // 完成配置差异取证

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
  if (RUN_MRA001) { // 三套组合跑时约束 runner 的 Git/CLI 夹具变更
    const fixtureResult = runMraFixtureCommand(cmd, args, opts, [TEMP_REPO_ROOT, TMP_PASEO_HOME]); // 将遗留提交和推送操作改为本地对象构建与回环读取
    if (fixtureResult !== undefined) return fixtureResult; // 已处理的夹具命令不再执行原命令
  } // 其他命令走既有进程调用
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
          try { // 使用短超时点击，被遮挡或瞬态卸载时继续尝试下一候选避免卡死
            await item.click({ timeout: 2500 }); // 单次点击限制 2500ms 防止在遮挡层上空等 30s
            return true; // 命中并点击成功后立即返回
          } catch { // 当前候选无法点击时继续遍历后续候选元素
            // continue to next candidate
          } // 结束单次点击容错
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
    // 先清理可能尚未关闭的内层设置 Modal 遮挡层，防止拦截外层关闭/返回按钮
    const visibleDialog = page.locator('[role="dialog"] >> visible=true').first(); // 定位当前可见内层弹窗
    if (await visibleDialog.isVisible().catch(() => false)) { // 若仍有可见内层弹窗则优先退出
      await page.keyboard.press("Escape").catch(() => {}); // 尝试按 Escape 关闭内层弹窗
      await visibleDialog.waitFor({ state: "hidden", timeout: 2000 }).catch(() => {}); // 等待内层弹窗隐藏卸载
    } // 结束内层弹窗清理

    const stillInSettings = await page
      .evaluate(() => {
        const t = document.body?.innerText || "";
        return (
          window.location.pathname.includes("/settings") ||
          t.includes("Repository Sets 预设模板") ||
          t.includes("Workspaces (Multi-Repo)") || // 适配新版侧边栏视图标题 Workspaces (Multi-Repo)
          t.includes("Multi-Repo (KanDev + Atrium)") // 兼容旧版侧边栏视图标题
        );
      })
      .catch(() => false);
    if (!stillInSettings) return;

    const closed = await clickFirstMatching(
      page,
      [
        (p) => p.getByText(/^返回$|^Back$/i), // 优先点击明确的「返回 / Back」导航按钮
        (p) => p.locator('[aria-label*="关闭设置" i], [aria-label*="Close Settings" i]'), // 其次点击精确的「关闭设置」按钮（禁点裸 backdrop [aria-label="关闭"]）
        (p) => p.getByRole("button", { name: /^完成$|^Done$|^关闭设置$/i }), // 兜底语义明确的完成/关闭设置按钮
      ],
      2500, // 缩短候选搜索总耗时，及时进入 Escape/goBack 兜底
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
    const candidates = [ // 同步覆盖新版 Workspaces (Multi-Repo) 与历史旧标题
      "默认视图",
      "Default view",
      "Default",
      "默认",
      "Atrium",
      "Workspaces (Multi-Repo)", // index.client.tsx 当前注册的多仓侧栏视图标题
      "Multi-Repo (KanDev + Atrium)", // 历史旧版多仓侧栏视图标题兼容
    ]; // 结束候选视图标题列表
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

  const targetTitles = Array.isArray(targetTitle) ? targetTitle : [targetTitle]; // 支持传入候选标题数组以兼容新旧版本视图名
  const matchers = targetTitles.flatMap((title) => [ // 为每个候选标题生成精确与模糊匹配器
    (p) => p.getByText(title, { exact: true }), // 优先精确匹配
    (p) => p.getByText(title, { exact: false }), // 兜底包含匹配
  ]); // 结束匹配器构造
  const clicked = await clickFirstMatching(page, matchers, 5000); // 点击首个匹配的目标侧栏视图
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
async function startIsolatedDaemon(port, recordDaemon) { // 在启动过程中及时登记直接创建的进程
  fs.mkdirSync(path.join(TMP_PASEO_HOME, "plugin-settings", "paseo-multi-repo"), { recursive: true });
  fs.mkdirSync(EFFECTIVE_WORKSPACE_BASE_DIR, { recursive: true });

  const cfg = {
    version: 1,
    daemon: {
      listen: `${DAEMON_HOST}:${port}`,
      cors: { allowedOrigins: [PASEO_APP_URL] },
      relay: { enabled: false },
      mcp: { enabled: true, injectIntoAgents: true }, // 改动原因：显式开启隔离 daemon 的 Agent MCP 工具注入（F3 P0-02）；业务背景：Paseo 0.18.2 默认 injectIntoAgents=false 会关闭插件工具 MCP 分发，开启后 Lead 才可调用 T1/T2/T3；影响范围：隔离 E2E 宿主配置
      mcpServer: { // 适配 Paseo 0.21.4+ / 0.22.1：独立挂载 /mcp 与 /mcp/agents 供隔离预检读取 tools/list（仅限本轮临时回环 daemon，绝不触碰宿主机 ~/.paseo）
        enabled: true,
        auth: {
          bearerTokens: false,
          oauth: false,
          defaultPermissions: ["daemon.read", "workspace.read", "workspace.write"],
        },
      },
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

  const owner = randomUUID(); // 每次 spawn 都有专属进程归属凭据
  const child = spawn("paseo", ["daemon", "run", "--home", TMP_PASEO_HOME], { // 前台运行以取得由本进程直接创建的 PID
    cwd: REAL_TMP_DIR, // 固定临时目录，避免依赖真实工作区
    env: { ...process.env, PASEO_HOME: TMP_PASEO_HOME, PASEO_E2E_DAEMON_OWNER: owner }, // 绑定隔离 home 与本轮启动身份
    stdio: "ignore", // 插件与 daemon 诊断从隔离 API 和本轮报告读取
  }); // 等待插件就绪由下方有界探活承担
  let startupError; // 捕获 spawn 失败，确保进入已有环境阻塞结算
  child.once("error", (error) => { startupError = error; }); // 防止未处理进程错误跳过清理
  recordDaemon({ pid: child.pid ?? null, home: TMP_PASEO_HOME, owner }); // 在任何异步探活前记录真实 spawn PID
  child.unref(); // 归属无法核实时保留现场和报告，runner 可正常退出

  const deadline = Date.now() + 35_000; // 保留独立的宿主启动预算
  let pluginStatus = ""; // 记录最近一次成功查询的插件状态
  while (Date.now() < deadline) { // 等待本轮前台 daemon 完成插件加载
    if (startupError) throw startupError; // spawn 失败立即进入诊断和清理
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`隔离 daemon 提前退出 (code=${child.exitCode}, signal=${child.signalCode})`); // 保护启动失败分支
    try { // 单次 CLI 探活也必须有独立硬超时
      const out = execSafe("paseo", ["--home", TMP_PASEO_HOME, "plugin", "ls"], { cwd: REAL_TMP_DIR, timeout: Math.min(10_000, Math.max(1, deadline - Date.now())), killSignal: "SIGKILL" }); // 慢调用不能突破整体启动预算
      pluginStatus = out; // 保存状态，超时后保留定位证据
      if (/paseo-multi-repo\s+running\s+yes/i.test(out) && isOwnedDaemonListening(port, child.pid)) { // CLI 就绪必须来自本轮实际监听进程
        return { ok: true, pluginLs: out.trim() }; // 向主 runner 提供当前隔离插件清单
      } // 完成真实就绪检查
    } catch { // 探活暂时不可用时仍在启动预算内重试
      // 下一轮先检查自建进程是否仍有机会就绪。
    } // 结束有界探活
    await new Promise((resolve) => setTimeout(resolve, 400)); // 为前台 daemon 释放启动时间
  } // 完成启动预算
  throw new Error(`Isolated daemon started but paseo-multi-repo not running: ${pluginStatus}`);
}

/**
 * 辅助：检测给定 PID 进程是否已完全退出（使用 kill(pid, 0) 无害探活，ESRCH 即确认已退出）。
 * 原因：U4 与 T3 清理要求校验临时 daemon 进程 PID 真实退出且端口可重绑，避免残留僵尸进程占用句柄。
 * 业务背景：仅检查本脚本启动的隔离临时 daemon PID，不触碰任何宿主进程。
 * 影响范围：主脚本 finally 清理阶段。
 */
function isPidExited(pid) { // 定义进程退出探活辅助
  if (!Number.isInteger(pid) || pid <= 0) return true; // 无有效 PID 时视为无残留进程
  try { // 发送 0 信号仅做存活检测不终止进程
    process.kill(pid, 0); // 若不抛错说明进程仍在存活
    return false; // 尚未退出
  } catch (err) { // 捕获系统错误码判定是否已退出
    return err?.code === "ESRCH"; // ESRCH 表示进程已不存在（彻底退出）
  } // 结束异常分支
} // 结束进程退出检测函数

/**
 * 辅助：等待并读取多仓侧边栏中指定工作区行的操作菜单按钮（兼容新版 hover-reveal 行尾操作条与旧版常驻按钮）。
 * 原因：MultiRepoSidebar L1 行尾操作条改为 hover-reveal，不先 hover 会导致 Case 4/5 找不到操作菜单按钮。
 * 业务背景：保持一期 Case 4/5 兼容并避免因 UI 交互演进引起假失败。
 * 影响范围：Case 4 打开多仓 Diff 面板与 Case 5 打开安全归档弹窗。
 */
async function revealAndClickMultiWsMenuBtn(page, wsTitle) { // 定义 hover 显露并点击多仓操作菜单按钮辅助
  const wsRow = page.locator(`[aria-label="多仓工作区 ${wsTitle}"]`).first(); // 定位目标 L1 多仓工作区行
  if (await wsRow.isVisible().catch(() => false)) { // 行可见时先 hover 显露紧凑操作条
    await wsRow.hover().catch(() => {}); // 触发 hover-reveal 挂载行尾按钮
    await page.waitForTimeout(250); // 等待 hover 状态提交渲染
  } // 结束 hover 触发
  const wsMenuBtn = page.locator(`[aria-label*="${wsTitle}"][aria-label*="操作菜单"]`).first(); // 定位操作菜单按钮
  if ((await wsMenuBtn.count()) > 0 && (await wsMenuBtn.isVisible().catch(() => false))) { // 按钮已可见则直接点击
    await wsMenuBtn.click({ timeout: 5000 }); // 打开多仓操作菜单弹窗
    await page.waitForTimeout(500); // 等待弹窗渲染完成
    return true; // 返回打开成功
  } // 结束点击判断
  return false; // 未找到可点击的操作菜单按钮
} // 结束多仓操作菜单打开辅助

async function main() {
  if (IS_ISOLATED) { // 隔离 daemon 就绪检查与 MCP 回包只走本机回环
    for (const key of ["NO_PROXY", "no_proxy"]) { // 子进程工具采用两种代理变量大小写
      process.env[key] = [process.env[key], "127.0.0.1", "localhost"].filter(Boolean).join(","); // 保留原有代理规则，仅补本轮回环范围
    } // 完成隔离进程代理设置
  } // 结束本地能力探针代理配置
  // 改动原因：双向合并 MRA-001 入口校验与 MRS-001 独立恢复/清理入口；业务背景：保证各专项入口互不干扰；影响范围：tests/e2e/paseo-multi-repo.e2e.mjs
  if (RUN_MRA001 && (IS_MRP2001 || DAEMON_HOST !== "127.0.0.1" || process.env.PASEO_DAEMON_PORT)) throw new Error("MRA-001 requires an exclusive dynamically allocated loopback Daemon port"); // 禁止冲突套件及复用宿主端口
  if (!MRS_CLEANUP && (MRS_RECOVERY_CHECK || (MRS_ONLY && MRS.filter.size === 1 && MRS.filter.has("25") && !MRS_INTERRUPT))) { // TC25 可独立复验，无需先运行全部 UI 用例。
    if (MRS_MANIFEST) await cleanupMrsRun(MRS, { ownerMayBeAlive: true }); // 单例入口先核销已认领的空临时根。
    const result = await runMrsRecovery(MRS, process.argv[1]); // 顺序执行两个真实硬中断检查点。
    process.exitCode = result.status === "PASS" ? 0 : result.status === "FAIL" ? 1 : 2; // 保持真实验收退出语义。
    return; // 不再重复进入常规浏览器流程。
  } // 结束独立 TC25。
  if (MRS_CLEANUP) { // 只执行恢复清理，绝不启动浏览器或连接真实宿主。
    const result = await cleanupMrsRun(MRS); // 核验归属后停 daemon 并释放本轮路径。
    process.exitCode = result.rootRemoved && result.configUnchanged ? 0 : 2; // 归属或端口无法完整核销时保留阻塞。
    return; // 与默认 runner 完全隔离。
  } // 结束 TC25 独立恢复入口。
  if (IS_MRP2001) { // 改动原因：--mrp2001 在 main() 头部走独占隔离分支；业务背景：严禁与既有 Case 1-5 / MRW-001 混跑且产物严格落 tests/e2e/artifacts/mrp2001/<runId>/；影响范围：main() 独占分流
    process.env.PASEO_E2E_CHROME_PATH = CHROME_EXECUTABLE; // MRP2 harness 在模块加载时读取浏览器路径，独占入口同步采用主 runner 的默认或显式路径。
    const { runMrp2001Runner } = await import("./mrp2001-cases.mjs"); // MRP2 延后加载以读到已选的 Chrome for Testing 路由，仅影响独占回归分支。
    const exitCode = await runMrp2001Runner({ // 调度 Phase 2 独立双视口 E2E 运行器
      artifactsBaseDir: path.join(ARTIFACTS_DIR, "mrp2001"), // 固定 MRP2-001 独立产物根目录
      caseFilters: MRP2001_CASE_FILTERS, // 透传 --case= 过滤列表（空则全量）
      viewportFilters: MRP2001_VIEWPORT_FILTERS, // 透传 --viewport= 过滤列表（空则双视口）
    }); // 结束 MRP2-001 运行
    process.exit(exitCode); // 严格按约定退出（0=全绿+清理完，1=断言失败，2=环境/接缝阻塞）
  } // 结束 --mrp2001 独占分流

  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  if (!RUN_MRS) cleanStaleArtifacts(); // MRS 保留固定目录内既有证据及历史运行文件。

  let isolatedDaemon = null; // 清理仅使用 spawn 时登记的 PID 和归属令牌
  // 改动原因：双向合并 MRA-001 与 MRS-001 无密码/禁配对隔离鉴权边界；业务背景：保证两套专项在隔离 daemon 下均不读宿主凭据；影响范围：tests/e2e/paseo-multi-repo.e2e.mjs
  let daemonPassword = (RUN_MRA001 || RUN_MRA002 || RUN_MRS) ? "" : process.env.PASEO_DAEMON_PASSWORD || ""; // 隔离验收忽略宿主认证变量
  const envPairingUrl = (RUN_MRA001 || RUN_MRA002 || RUN_MRS) ? "" : process.env.PASEO_PAIRING_URL || ""; // 隔离验收忽略宿主配对链接
  const secretCandidates = [envPairingUrl].filter(Boolean);

  // U4 步骤 1：在启动临时隔离 daemon 前纯本地只读采集真实 ~/.paseo 摘要基线（绝不修改或暴露敏感内容）
  const u4BeforeSnapshot = IS_ISOLATED ? captureRealHomeSnapshot() : null; // 隔离/MRW-001 模式启动前采集只读对照基线
  const configBefore = RUN_MRA001 ? readU4Config(u4BeforeSnapshot.realHomePath) : null; // 用内存基线定位主配置 SHA 变化

  const sharedConfigFile = path.join(os.homedir(), ".paseo", "config.json"); // 共享配置只用于摘要对照
  const sharedConfigBefore = IS_ISOLATED ? sharedConfigDigest(sharedConfigFile) : null; // 在任何隔离 daemon 写入前采集基线
  const report = {
    ...(IS_ISOLATED ? { preflight: startPreflight(sharedConfigBefore) } : {}), // 提前初始化以覆盖启动失败的报告
    startedAt: new Date().toISOString(),
    mode: IS_ISOLATED ? "isolated" : "attached", // 严格按规范输出字面运行模式（isolated / attached）
    mrw001Enabled: RUN_MRW001, // 显式标注本轮是否启用 MRW-001 模块化验收套件
    runMrs001: RUN_MRS, // 标记本轮合并 QA 对归档写入的隔离边界。
    runMrw001: RUN_MRW001, // 保留旧字段兼容历史读取脚本
    appUrl: PASEO_APP_URL,
    daemonTarget: `${DAEMON_HOST}:${DAEMON_PORT}`,
    tmpPaseoHome: TMP_PASEO_HOME,
    workspaceBaseDir: EFFECTIVE_WORKSPACE_BASE_DIR,
    chromePath: CHROME_EXECUTABLE,
    playwrightPath,
    nodeVersion: process.version,
    daemonConfig: null, // 延迟到端口确定后填充，确保记录实际监听端口
    u4: { // U4 隔离硬门槛与真实 ~/.paseo 零污染结构化取证区
      enabled: IS_ISOLATED, // 是否启用 U4 隔离对照
      beforeSnapshot: u4BeforeSnapshot, // 启动前真实 ~/.paseo 只读摘要基线
      gate: null, // 注册前插件进程 PASEO_HOME 硬门槛取证记录
      postCleanup: null, // 清理后真实 ~/.paseo 零污染复核结果
    }, // 结束 U4 报告段初始化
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
      browserClosed: false, // 记录浏览器是否已显式关闭
      repoSetDeletedInUi: false,
      sidebarRestored: false,
      themeRestored: false,
      tempWorktreesRemoved: [],
      multiRepoRootRemoved: false,
      mrw001MultiWorkspaceDirsRemoved: [], // 记录 MRW-001 套件创建的聚合工作区目录安全回收结果
      tempReposRemoved: false,
      registeredProjectsRemoved: [],
      workspacesArchived: [],
      isolatedDaemonPid: null, // 记录临时隔离 daemon PID
      isolatedDaemonPidExited: null, // 记录临时 daemon PID 退出确认态
      isolatedDaemonStopped: null,
      isolatedPortFreed: null,
      tmpHomeRemoved: null,
      u4PostCleanupStatus: null, // 记录清理后真实 ~/.paseo 零污染复核状态
    },
    overallStatus: "RUNNING",
    blocker: null,
  };

  if (RUN_MRW001) { // 预先为 MRW-001 全部用例分配报告槽位，保证前置门禁失败时也有明确记录
    for (const caseId of MRW001_CASE_IDS) { // 遍历 TC-MRW001-13..21, 23
      report.cases[caseId] = { status: "NOT_RUN", details: "等待前置步骤完成", checks: [] }; // 初始化状态槽位
    } // 结束槽位初始化
  } // 结束 MRW-001 槽位预分配

  // 改动原因：双向合并保留 MRA-001 与 MRS-001 的报告初始槽位预分配；业务背景：任一阶段前置失败时报告都能完整呈现用例未测态；影响范围：tests/e2e/paseo-multi-repo.e2e.mjs
  if (RUN_MRA_ONLY) report.cases = {}; // 专项报告仅登记 MRA 用例
  if (RUN_MRA001) for (const id of MRA_CASES) report.cases[id] = { status: "NOT_RUN", details: "等待隔离浏览器前置" }; // 启动失败时也保留 MRA 验收槽位
  if (RUN_MRA002) for (const id of MRA002_CASES) report.cases[id] = { status: "NOT_RUN", details: "等待隔离浏览器前置" }; // 保留 MRA-002 验收槽位
  if (RUN_COMBINED_MSG001) for (const id of [13, 14, 15, 16, 17, 18]) report.cases[`TC-MSG001-${id}`] = { status: "NOT_RUN", details: "等待真实多仓夹具" }; // 记录组合回归的独立槽位
  let mraWire = null; // 保存仅作用于本轮浏览器的确定性接缝
  if (RUN_MRS) { // 在 U4 或浏览器提前失败时仍保留逐例未测状态。
    for (const n of MRS_CASES) { // 仅纳入当前选择的用例。
      if (MRS.filter.size && !MRS.filter.has(n)) continue; // 跳过未选中的独立用例。
      const id = `TC-MRS001-${n}`; // 绑定规格用例 ID。
      report.cases[id] = { status: "NOT_RUN", details: "尚未到达浏览器前置条件" }; // 环境失败后仍可如实对账。
    } // 结束 MRS 报告槽位。
  } // 结束 MRS 初始证据。
  const createdProjectIds = [];
  const createdWorkspaceIds = [];
  let singleWorkspaceId = null; // 记录 Case 3 对照用单仓工作区 ID，供 Case 2 精确排除防误命中
  let multiWorkspaceId = null; // 记录 Case 2 创建的多仓工作区 ID，供 Case 3 验完单仓后切回多仓
  let tempRepos = [];
  let mrw001Fixtures = null; // 承接 MRW-001 夹具描述符供用例执行与 finally 强清理复用
  let u4GateEvidence = null; // 承接注册前 U4 硬门槛通过后的脱敏取证对象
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

  try { // 全路径 try/finally：从临时 daemon 启动前一直覆盖到退出，确保任一环节报错均完整清理并落盘报告
    if (IS_ISOLATED) { // 隔离模式：动态探测空闲回环端口并启动仅加载被测插件的无密码临时 daemon
      if (RUN_MRS || !process.env.PASEO_DAEMON_PORT) { // 未显式指定端口时自动探测空闲回环端口
        const freePort = await probeFreeLoopbackPort(16767, 16899); // 优先在 16767–16899 区间选端口
        if (!freePort) { // 端口资源耗尽是可诊断的环境阻塞
          report.preflight.missing.push("NO_FREE_LOOPBACK_PORT"); // 记录未进入能力探针的原因
          report.overallStatus = "BLOCKED"; // 保留环境问题退出码 2
          report.blocker = { reason: "BLOCKED(env)", summary: "NO_FREE_LOOPBACK_PORT: 无法找到空闲回环端口" }; // 供 CI 或调用者区分断言失败
          throw new Error(report.blocker.summary); // 通过既有 finally 结算运行
        } // 结束端口耗尽分支
        DAEMON_PORT = String(freePort); // 更新隔离监听端口
      } // 结束端口探测
      report.daemonTarget = `${DAEMON_HOST}:${DAEMON_PORT}`; // 同步实际监听目标到报告
      report.daemonConfig = { // 写入隔离 daemon 脱敏配置摘要
        exists: true,
        isolated: true,
        appBaseUrl: PASEO_APP_URL,
        allowedOrigins: [PASEO_APP_URL],
        listen: `${DAEMON_HOST}:${DAEMON_PORT}`,
        passwordEnabled: false,
        passwordIsBcrypt: false,
        relayEnabled: false,
      }; // 结束配置摘要
      if (RUN_MRS) { // 在启动之前记账，支持 daemon 启动过程中中断。
        MRS_MANIFEST.daemon.port = Number(DAEMON_PORT); // 保存本轮回环端口。
        writeMrsJson(MRS.manifestPath, MRS_MANIFEST); // 原子更新 daemon 分配检查点。
      } // 完成 daemon 分配检查点。
      const isolatedInfo = await startIsolatedDaemon(DAEMON_PORT, (daemon) => { // 同步保存本轮自建进程身份
        isolatedDaemon = daemon; // 常规隔离 finally 仅从此处读取 PID
        if (RUN_MRS) { // 中断恢复也必须使用相同归属边界
          Object.assign(MRS_MANIFEST.daemon, daemon); // 保存 PID、隔离 home 与启动身份
          writeMrsJson(MRS.manifestPath, MRS_MANIFEST); // 在探活和中断检查点之前持久化
        } // 完成恢复凭据登记
      }).catch((error) => { // 将 daemon 未就绪和具体探针失败区分记账
        report.preflight.missing.push("DAEMON_NOT_READY"); // 保留尚无法观测 MCP 与桌面能力的原因
        report.overallStatus = "BLOCKED"; // 缺少可用隔离宿主时停止测试
        report.blocker = { reason: "BLOCKED(env)", summary: `DAEMON_NOT_READY: ${redactSecrets(error.message, secretCandidates).slice(0, 450)}` }; // 诊断细节统一脱敏
        throw error; // 交给既有清理分支保存总账
      }); // 启动临时隔离 daemon 并保留真实插件列表
      if (RUN_MRS) report.mrsPluginList = isolatedInfo.pluginLs; // TC20 确认没有加载 context-handoff。

      const mcpConfig = readU4Config(TMP_PASEO_HOME).value?.daemon?.mcp; // 回读本轮真实隔离配置的注入开关
      const desktopRequired = RUN_MRS && (!MRS.filter.size || MRS.filter.has("22")); // 仅选中 TC22 时硬要求桌面驾驶能力
      report.preflight = await inspectCapabilities({ // 并行完成隔离能力检查后才启动浏览器
        mcpConfigured: mcpConfig?.enabled === true && mcpConfig.injectIntoAgents === true, // 同时要求 MCP 与注入开关
        listTools: (signal) => listAgentMcpTools(DAEMON_PORT, signal), // 以实际 tools/list 回包证明宿主能力
        desktopRequired, // 通过筛选结果决定是否要求驱动
        desktopProbe: async (signal) => { // 让驱动在真实隔离宿主上执行会话前握手
          const driverPath = process.env.MRS_DESKTOP_NOTIFICATION_DRIVER?.trim(); // 仅读显式配置的驱动
          if (!driverPath) return false; // 无驱动时无需开启 WebSocket
          const client = new DaemonClient({ url: `ws://127.0.0.1:${DAEMON_PORT}/ws`, clientId: `e2e-preflight-${RUN_ID}`, clientType: "cli", connectTimeoutMs: 4500, reconnect: { enabled: false } }); // 连接仅限本轮回环端口
          const close = () => { void client.close().catch(() => {}); }; // 超时时释放握手连接
          signal.addEventListener("abort", close, { once: true }); // 将探针连接绑到共享 5 秒预算
          try { // 驱动须在工作区创建前支持就绪检测
            await client.connect(); // 确认隔离宿主可连
            return await probeDesktopDriver(driverPath, { client, manifest: MRS_MANIFEST, workspaceId: null, signal }); // 预检不产生桌面点击或通知
          } finally { // 成功、失败和超时都释放连接
            signal.removeEventListener("abort", close); // 解除预检取消监听
            await client.close(); // 归还短连接
          } // 完成桌面握手
        }, // 结束驱动探针
        shaBefore: sharedConfigBefore, // 绑定启动前摘要
      }); // 结束隔离能力预检
      if (report.preflight.missing.length) { // 关键能力缺失时转清理并输出诊断
        report.overallStatus = "BLOCKED"; // 保持 runner 既有退出码 2 语义
        report.blocker = { reason: "BLOCKED(env)", summary: report.preflight.missing.join(", ") }; // 总账保留精确缺项
        for (const key of Object.keys(report.cases)) { // 选中用例统一记录预检阻塞
          if (report.cases[key]?.status !== "SKIPPED") report.cases[key] = { status: "BLOCKED", details: report.blocker.summary }; // 保留筛选跳过态
        } // 完成用例标记
        throw new Error(report.blocker.summary); // 进 finally 回收本轮资源并落盘
      } // 结束能力阻塞分支

      if (RUN_MRW001 || RUN_MRA001) { // U4 步骤 2（首次任何注册前硬门槛）：校验插件进程 PASEO_HOME realpath === TMP_PASEO_HOME
        try { // 执行严格进程环境取证，失败或错配立即中止绝不继续任何项目注册
          u4GateEvidence = assertPluginIsolatedHomeOrAbort({ // 调用 MRW-001 套件 U4 硬门槛函数
            tmpPaseoHome: TMP_PASEO_HOME, // 期望隔离 TMP_PASEO_HOME
            daemonPort: DAEMON_PORT, // 本次隔离临时端口
            pluginRootDir: PLUGIN_ROOT_DIR, // 被测插件仓库目录
            execSafe, // 安全无 shell 命令执行器
          }); // 结束硬门槛校验
          report.u4.gate = u4GateEvidence; // 记录脱敏通过证据（仅 PID、路径与布尔相等结果）
          // 改动原因：双向合并 MRA-001 运行时 home 复核与 MRS-001 daemon PID 清单记录；业务背景：保证两套专项的 U4 隔离取证完整；影响范围：tests/e2e/paseo-multi-repo.e2e.mjs
          if (RUN_MRA001) { // 对隔离 daemon 本体补充一次运行时 home 对照
            const daemonEnv = execSafe("ps", ["eww", "-p", String(u4GateEvidence.daemonPid), "-o", "command="]); // 只在内存提取环境变量
            const launchHome = daemonEnv.match(/(?:^|\s)PASEO_HOME=(\S+)/)?.[1]; // 仅解析隔离 home 路径
            u4GateEvidence.daemonHomeMatches = launchHome ? fs.realpathSync(launchHome) === fs.realpathSync(TMP_PASEO_HOME) : null; // 记录 launcher 未导出变量的情况，插件仍须通过原有 U4
            if (u4GateEvidence.daemonHomeMatches === false) throw Object.assign(new Error("U4 daemon PASEO_HOME mismatch"), { u4Status: "FAIL", u4Evidence: { ...u4GateEvidence, ok: false, status: "FAIL" } }); // 环境有值且指向其他目录时立即中止
          } // 完成 daemon 本体隔离检查
        } catch (u4Err) { // U4 硬门槛未通过：记录状态并阻断后续全部注册与浏览器步骤
          const gateStatus = u4Err?.u4Status === "FAIL" ? "FAIL" : "BLOCKED"; // 区分路径错配(FAIL)与取证失败(BLOCKED)
          report.u4.gate = u4Err?.u4Evidence ?? { ok: false, status: gateStatus, reason: String(u4Err?.message || u4Err) }; // 记录失败取证
          report.overallStatus = gateStatus; // 同步整体状态
          report.blocker = { // 写入顶层阻塞说明
            reason: "U4_ISOLATED_HOME_GATE_FAILED", // 明确错误码
            summary: String(u4Err?.message || u4Err), // 失败详情
          }; // 结束阻塞写入
          for (const key of Object.keys(report.cases)) { // 全部用例标记对应阻塞/失败状态
            report.cases[key] = { status: gateStatus, details: report.blocker.summary }; // 更新槽位
          } // 结束槽位更新
        } // 结束 U4 门禁异常捕获
      } // 结束 MRW-001 U4 硬门槛
    } else { // 宿主直连模式：读取只读配置摘要
      report.daemonConfig = inspectDaemonConfig(); // 采集本机只读配置元数据
    } // 结束模式分支初始化

    let pairingInfo = { ok: false, url: null, reason: "SKIPPED" };
    if (report.overallStatus === "RUNNING" && !daemonPassword && !envPairingUrl && report.daemonConfig?.passwordEnabled) {
      pairingInfo = tryGetPairingUrl(secretCandidates);
    }

    const effectivePairingUrl = envPairingUrl || pairingInfo.url;

    // 若需要密码认证且无环境变量/配对链接，在 Node 进程内弹出 macOS 原生隐藏密码框（绝不经 shell 输出）
    if (report.overallStatus === "RUNNING" && report.daemonConfig?.passwordEnabled && !daemonPassword && !effectivePairingUrl) {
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

    if (report.overallStatus === "RUNNING") { // 仅当前置 U4 门禁与鉴权均正常时才启动浏览器执行用例
      // 改动原因：双向合并 MRA-001 独立启动器/代理与 MRS-001 临时 TMPDIR/中断探针/Chrome 单执行者检查；业务背景：保证两套隔离浏览器启动流程无损共存；影响范围：tests/e2e/paseo-multi-repo.e2e.mjs
      const chromeLauncher = RUN_MRA001 ? path.join(TMP_PASEO_HOME, "qa-chrome") : CHROME_EXECUTABLE; // 隔离 Chrome 启动器随临时 home 回收
      if (RUN_MRA001) fs.writeFileSync(chromeLauncher, '#!/bin/sh\nexec "$PASEO_E2E_REAL_CHROME" "$@" >/dev/null 2>&1\n', { mode: 0o700 }); // 阻止 macOS updater 继承标准流，保留 DevTools 专用文件描述符
      const browserProxy = RUN_MRA001 ? process.env.PASEO_E2E_R2_BROWSER_PROXY : null; // Chrome 公网首屏超时时仅允许专项显式选用宿主网络代理
      if (RUN_MRS) { // Chrome profile 必须属于本轮临时根，以便硬中断后识别。
        fs.mkdirSync(MRS_MANIFEST.paths[1], { recursive: true }); // 创建已在 manifest 登记的 browser 临时目录。
        process.env.TMPDIR = MRS_MANIFEST.paths[1]; // Playwright 使用 Node os.tmpdir 为真实 Chrome 分配 profile。
        if (MRS_INTERRUPT === "project") { // TC25 第一个中断点位于首次真实项目注册后、浏览器启动前。
          const repo = createTempGitRepos()[0]; // 在本轮 Git 根创建真实项目夹具。
          const project = JSON.parse(execSafe("paseo", paseoArgs(["project", "create", repo.dir, "--json"]), { cwd: repo.dir })); // 注册仅到通过 U4 的隔离 daemon。
          MRS_MANIFEST.created.push({ kind: "project", id: project.projectId, owner: MRS.runId, proof: repo.dir }); // 记录中断前的首个项目 ID。
          MRS_MANIFEST.interruptedAt = "project"; // 标识实际到达的注入点。
          writeMrsJson(MRS.manifestPath, MRS_MANIFEST); // 中断前原子提交检查点。
          process.kill(process.pid, "SIGKILL"); // 只杀本轮探针 runner 子进程，以验证绕过 finally 后的恢复。
        } // 完成项目检查点注入。
      } // 完成 MRS 启动前准备。
      const appProxy = RUN_MRS && process.env.MRS_BROWSER_PROXY ? new URL(process.env.MRS_BROWSER_PROXY) : null; // 仅在显式设置时给隔离 Chrome 配置外网代理。
      if (appProxy) { // 回环 daemon 仍直连，避免本机测试流量进代理。
        if (!["http:", "https:"].includes(appProxy.protocol) || appProxy.username || appProxy.password) throw new Error("MRS_BROWSER_PROXY 仅接受无认证 HTTP(S) 代理"); // 本轮浏览器产物不得包含凭据。
      } // 结束显式代理核对。
      if (RUN_MRS) { // 每个 MRS 主跑及 TC25 子跑启动前复核 Chrome for Testing 单执行者。
        const browsers = execSafe("ps", ["-axo", "pid=,comm="], { cwd: REAL_TMP_DIR }).split("\n").filter((line) => line.includes("/Google Chrome for Testing.app/")); // comm 只取实际进程路径，避免误匹配父进程的票据文本。
        if (browsers.length) throw new Error(`Chrome for Testing 已被占用（${browsers.length} 个进程）`); // 禁止抢占或并行启动第二实例。
      } // 结束 Chrome 单执行者核查。
      const effectiveProxy = browserProxy // 合并 MRA 与 MRS 代理配置，回环均走直连
        ? { server: browserProxy, bypass: "127.0.0.1,localhost" }
        : appProxy
          ? { server: appProxy.origin, bypass: "localhost,127.0.0.1,[::1]" }
          : undefined;
      const { chromium } = require(playwrightPath); // 环境预检通过后才加载 Playwright
      browser = await chromium.launch({
        executablePath: chromeLauncher, // 经启动器或指定路径执行真实 Chrome
        ...(RUN_MRA001 ? { env: { ...process.env, PASEO_E2E_REAL_CHROME: CHROME_EXECUTABLE } } : {}), // 不向全局环境写入启动器参数
        ...(effectiveProxy ? { proxy: effectiveProxy } : {}), // 公网页面按专项策略走代理，测试 Daemon WebSocket 始终直连回环
        headless: true,
        args: ["--disable-features=LocalNetworkAccessChecks", "--allow-insecure-localhost", ...(RUN_MRA001 ? ["--disable-crashpad-for-testing"] : [])], // 隔离 Chrome 禁用继承 runner 管道的 crashpad 子进程
      });

      context = await browser.newContext({ viewport: { width: 1440, height: 900 }, hasTouch: IS_MSG001 }); // MSG-001 TC17 使用真实触屏点击；仅启用 MSG 套件时为当前隔离上下文提供触屏能力。
      page = await context.newPage();
      // 改动原因：双向合并 MRA-001 AI 帧拦截与 MRS-001 WebSocket 帧观测及浏览器检查点；业务背景：保证两套专项的页面接线完整；影响范围：tests/e2e/paseo-multi-repo.e2e.mjs
      if (RUN_MRA001) mraWire = await attachMraWire(page, DAEMON_PORT); // 首次连接前仅拦截该回环 Daemon 的 AI 帧
      const mrsFrames = RUN_MRS ? observeMrsBrowser(page, DAEMON_PORT) : []; // 从首个隔离连接开始保留脱敏 WebSocket 摘要。
      if (RUN_MRS) { // Chrome 活跃后记录 PID 归属。
        report.chromeVersion = browser.version(); // 使用实际启动的真实 Chrome 版本。
        checkpointMrsBrowser(MRS, MRS_MANIFEST); // 供正常核销及硬中断恢复共用。
        if (MRS_INTERRUPT === "browser") { // TC25 第二个注入点确保真实 Chrome 已启动。
          MRS_MANIFEST.interruptedAt = "browser"; // 持久化实际到达的 Chrome 检查点。
          writeMrsJson(MRS.manifestPath, MRS_MANIFEST); // 中断前原子落盘。
          process.kill(process.pid, "SIGKILL"); // 只杀当前探针 runner 子进程。
        } // 完成浏览器检查点注入。
      } // 结束浏览器证据接线。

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

      // 访问 Paseo Web App 并等待渲染首屏（针对外网偶发抖动增加最多 3 次瞬态重试，单次超时放宽至 45_000 ms）
      const gotoMaxAttempts = 3; // 首屏访问最多尝试 3 次，避免公网连接瞬态抖动直接阻断首屏进入
      const transientGotoPattern = /Timeout|ERR_CONNECTION_CLOSED|ERR_CONNECTION_RESET|ERR_TIMED_OUT/i; // 仅匹配可重试的瞬态网络超时与连接中断异常
      for (let gotoAttempt = 1; gotoAttempt <= gotoMaxAttempts; gotoAttempt += 1) { // 按次尝试导航至 Paseo Web App 首屏
        try { // 执行首屏页面导航
          await page.goto(PASEO_APP_URL, { waitUntil: "domcontentloaded", timeout: 45_000 }); // 单次超时放宽至 45 秒
          break; // 导航成功立即退出重试循环
        } catch (gotoErr) { // 捕获首屏导航异常并判定是否可退避重试
          const gotoErrMsg = gotoErr instanceof Error ? gotoErr.message : String(gotoErr ?? ""); // 提取异常文本用于瞬态匹配与日志记录
          const isTransientNetErr = transientGotoPattern.test(gotoErrMsg); // 判定是否属于允许重试的瞬态网络故障
          if (!isTransientNetErr || gotoAttempt >= gotoMaxAttempts) { // 非瞬态异常或已耗尽全部 3 次尝试时直接抛出失败
            throw gotoErr; // 原样上抛导航错误
          } // 结束终止条件判断
          const backoffMs = 1_500 * gotoAttempt; // 短暂线性退避（1.5s / 3s）等待公网连接恢复
          console.warn( // 记录瞬态重试日志方便回溯外网抖动
            `[e2e] 首次导航 ${PASEO_APP_URL} 命中瞬态网络错误（第 ${gotoAttempt}/${gotoMaxAttempts} 次），${backoffMs}ms 后重试: ${redactSecrets(gotoErrMsg, secretCandidates)}`, // 脱敏打印重试原因
          ); // 结束重试告警日志
          await page.waitForTimeout(backoffMs); // 短暂退避后继续下一次导航尝试
        } // 结束导航异常捕获
      } // 结束首屏导航瞬态重试循环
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
        await page.waitForTimeout(1000);
        // 适配 Paseo 0.22+：空库首连可能先弹出 onboarding-modal 覆盖插件授权弹窗，先关闭引导弹窗再点击「允许」
        const onboardingModal = page.getByTestId("onboarding-modal").first();
        if (await onboardingModal.isVisible().catch(() => false)) {
          const skipOrClose = onboardingModal
            .locator('button, [role="button"]')
            .filter({ hasText: /跳过|稍后|关闭|完成|Skip|Later|Close|Done|Dismiss/i })
            .first();
          if (await skipOrClose.isVisible().catch(() => false)) {
            await skipOrClose.click({ timeout: 3000 }).catch(() => {});
          } else {
            await page.keyboard.press("Escape").catch(() => {});
          }
          await onboardingModal.waitFor({ state: "hidden", timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(300);
        }
        const allowBtn = page
          .getByTestId("plugin-execution-approval-allow")
          .or(page.getByRole("button", { name: /^允许$|^Allow$/i }))
          .filter({ visible: true })
          .first();
        if (await allowBtn.waitFor({ state: "visible", timeout: 5000 }).then(() => true).catch(() => false)) {
          await page.waitForTimeout(300);
          const clickedNormal = await allowBtn.click({ timeout: 3000 }).then(() => true).catch(() => false);
          if (!clickedNormal) {
            await allowBtn.evaluate((el) => { el.click(); }).catch(() => {});
          }
          await allowBtn.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(1000);
        }
        // 若插件授权完成后仍有 onboarding-modal 残留，顺手按 Escape 关闭避免遮挡后续导航
        if (await onboardingModal.isVisible().catch(() => false)) {
          await page.keyboard.press("Escape").catch(() => {});
          await onboardingModal.waitFor({ state: "hidden", timeout: 3000 }).catch(() => {});
        }
        // 等待客户端插件完成注册（最多 10s；MRW-001 统一文案为「新建工作区」，同时兼容旧版「新建多仓工作区」）
        await page
          .getByText(/新建(多仓)?工作区/) // 适配新版统一入口文案「新建工作区」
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
            // 改动原因：保留 MRS 共享夹具项目记账及 projectId 挂载；业务背景：确保 MSG/MRS 夹具核销准确；影响范围：tests/e2e/paseo-multi-repo.e2e.mjs
            if (RUN_MRS) { // 首期、MRW 和 MSG 复用的注册项目也记入本轮清单。
              MRS_MANIFEST.created.push({ kind: "project", id: parsed.projectId, owner: MRS.runId, proof: repo.dir }); // 保留临时项目响应 ID。
              writeMrsJson(MRS.manifestPath, MRS_MANIFEST); // 可在项目注册后精确恢复。
            } // 完成共享夹具记账。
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

        if (MRS_ONLY) { // 精确单例复跑直接初始化插件侧栏，不进入一期、MRW、MSG 回归。
          await switchSidebarView(page, ["Workspaces (Multi-Repo)", "Multi-Repo (KanDev + Atrium)"]); // 选择真实插件侧栏入口。
          await runMrsCases({ options: MRS, manifest: MRS_MANIFEST, page, report, frames: mrsFrames, tracePath: TRACE_PATH, execSafe, paseoArgs, closeSettingsToMain }); // 执行筛选后的独立 MRS 场景。
          for (const [id, slot] of Object.entries(report.cases)) if (!id.startsWith("TC-MRS001-")) slot.status = "SKIPPED"; // 单例跑不误判未选回归阻塞。
        } else { // 默认 MRS 全量保留既有一期、MSG 和 MRW 生命周期。
        // 记录初始主题（暗/亮）
        const initThemeInfo = await detectDarkMode(page);
        originalThemeMode = initThemeInfo.isDark ? "dark" : "light";

        // =========================================================================
        // Case 1 · 插件加载与入口可达性
        // =========================================================================
        const hasHeaderCreateBtn = // MRW-001 入口文案已统一为「新建工作区」，同时保留旧文案兼容
          (await page.getByText("新建工作区", { exact: false }).count()) > 0 ||
          (await page.getByText("新建多仓工作区", { exact: false }).count()) > 0; // 检测侧栏或顶栏创建入口

        // 打开 Command Center（Cmd+K）检索「新建工作区」（MRW-001 已统一文案）
        await page.keyboard.press("Meta+k").catch(() => {});
        await page.waitForTimeout(500);
        const cmdInput = page.locator('input[placeholder*="Search" i], input[placeholder*="搜索" i], input[placeholder*="Command" i], input[placeholder*="命令" i]').first();
        if (!(await cmdInput.isVisible().catch(() => false))) {
          await page.keyboard.press("Control+k").catch(() => {});
          await page.waitForTimeout(400);
        }
        let commandCenterFound = false;
        if (await cmdInput.isVisible().catch(() => false)) {
          await cmdInput.fill("新建工作区"); // 使用 MRW-001 统一后的 Command Center 标题检索
          await page.waitForTimeout(500);
          commandCenterFound =
            (await page.getByText("新建工作区", { exact: false }).count()) > 0; // 验证命令面板命中插件向导入口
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

        // 检查 Settings > Sidebar 中存在 Workspaces (Multi-Repo)（兼容旧标题 Multi-Repo (KanDev + Atrium)），并记录当前视图
        const sidebarSwitchProbe = await switchSidebarView(page, [ // 优先匹配 index.client.tsx 当前标题，兜底历史标题
          "Workspaces (Multi-Repo)", // 当前版本侧栏视图名称
          "Multi-Repo (KanDev + Atrium)", // 历史版本侧栏视图名称兼容
        ]); // 结束侧栏切换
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
            sidebarSwitchProbe.previousInfo.availableMatches.find(
              (m) => m !== "Workspaces (Multi-Repo)" && m !== "Multi-Repo (KanDev + Atrium)", // 排除新旧 Multi-Repo 视图名
            ) || "Default";
        }
        if (hasMultiRepoSidebarOpt) {
          switchedSidebar = true;
        }

        if (RUN_MRA001) { // 先独立验证 AI 流程，避免既有回归失败遮蔽 MRA 实测
          await runMra001Cases({ page, context, report, runId: RUN_ID, tempRepos, tmpHome: TMP_PASEO_HOME, port: DAEMON_PORT, wire: mraWire, artifactsDir: ARTIFACTS_DIR, tracePath: TRACE_PATH, openSettingsSubPage, closeSettingsToMain, capture: (name) => captureAndInspect(page, name) }); // 复用隔离浏览器、夹具、截图和设置路由
        } // 完成 AI 专项
        if (RUN_MRA002) { // MRA-002 空多仓会话规划与后台建仓真实浏览器验收
          await runMra002Cases({ page, context, report, runId: RUN_ID, tempRepos, tmpHome: TMP_PASEO_HOME, port: DAEMON_PORT, artifactsDir: ARTIFACTS_DIR, tracePath: TRACE_PATH, openSettingsSubPage, closeSettingsToMain, capture: (name) => captureAndInspect(page, name) });
        } // 完成 MRA-002 专项
        if (!RUN_MRA_ONLY) { // 单独 MRA 模式跳过既有手动创建与分组回归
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

          // 退出 Settings，打开「新建工作区」重构向导（适配 MRW-001 统一文案并优先从插件侧栏工具栏触发）
          await closeSettingsToMain(page);
          await page.waitForTimeout(600);
          const openedWizard = await clickFirstMatching(
            page,
            [
              (p) => // 优先从插件自定义侧栏（含筛选框）定位专属「新建工作区」按钮避免误点宿主同名按钮
                p
                  .getByPlaceholder("筛选标题 / 分支 / 子仓 alias")
                  .locator('xpath=ancestor::*[.//*[@aria-label="新建工作区"]][1]')
                  .locator('[aria-label="新建工作区"]'),
              (p) => p.locator('[aria-label="新建工作区"]'), // 新版统一无障碍标签
              (p) => p.getByText("新建工作区", { exact: true }), // 新版精确按钮文案
              (p) => p.locator('[aria-label="新建多仓工作区"]'), // 兼容旧版标签
              (p) => p.getByText("+ 新建多仓", { exact: false }), // 兼容旧版简写
            ],
            5000,
          );
          await page.waitForTimeout(1000);

          const wizardTitleVisible = // 通过重构向导标题「新建工作区」+ 插件向导特征搜索框双重验证已进入插件向导
            ((await page.getByText("新建工作区", { exact: true }).first().isVisible().catch(() => false)) &&
              (await page.getByPlaceholder("搜索本地 Git 仓库名或路径...").first().isVisible().catch(() => false))) ||
            (await page.getByText("新建多仓聚合工作区", { exact: false }).isVisible().catch(() => false)); // 兼容旧版标题
          case2Details.push(`openedWizard=${openedWizard && wizardTitleVisible}`);

          if (wizardTitleVisible) {
            // 1) 一键套用创建的 Repo Set（优先使用稳定 aria-label，兜底文本匹配）
            const setChipByAria = page.locator(`[aria-label="仓库组模板 ${createdSetName}"]`).first(); // 新版模板 Chip 定位器
            if (await setChipByAria.isVisible().catch(() => false)) { // 新版向导命中模板 Chip
              await setChipByAria.click(); // 点击一键套用双仓模板
            } else { // 兜底旧版文本匹配
              await page.getByText(`${createdSetName} (2)`, { exact: false }).first().click(); // 点击模板文本
            } // 结束模板点击
            await page.waitForTimeout(800);

            const selectedCountOk = // MRW-001 选仓计数文案已更新为「已选 2 个」，同时兼容旧文案
              (await page.getByText("已选 2 个", { exact: false }).first().isVisible().catch(() => false)) ||
              (await page.getByText("选择本地 Git 仓库 (2 已选)", { exact: false }).first().isVisible().catch(() => false)); // 校验两仓已选
            case2Details.push(`appliedSet2Repos=${selectedCountOk}`);

            // 等待两仓 listBranches RPC 完成探测（兼容新版 BranchPicker 与模型加载提示文案）
            await page
              .waitForFunction(
                () => {
                  const t = document.body?.innerText || "";
                  return (
                    !t.includes("正在探测仓库分支与 worktree 占用状态") && // 旧版加载文案
                    !t.includes("的分支占用状态...") && // 新版模型探测文案
                    !t.includes("正在加载分支列表...") // 新版 BranchPicker 加载文案
                  );
                },
                null,
                { timeout: 10_000 },
              )
              .catch(() => {});

            // 2) 填写标题，并先展开「高级设置」再核验 slug / 统一分支联动（MRW-001 默认折叠高级区）
            const wsTitle = `E2E 多仓验收 ${RUN_ID}`;
            const expectedSlug = `e2e-${RUN_ID}`;
            const expectedUnifiedBranch = `feat/${expectedSlug}`;
            const titleInput = page.locator('[aria-label="工作区标题"]').first(); // 新版稳定无障碍标题输入框
            if (await titleInput.isVisible().catch(() => false)) { // 优先使用新版无障碍定位器
              await titleInput.fill(wsTitle); // 填入多仓验收标题
            } else { // 兼容旧版 placeholder 定位
              await page.getByPlaceholder("例如：支付与订单联调").fill(wsTitle); // 旧版兜底填写
            } // 结束标题输入
            await page.waitForTimeout(400);

            // MRW-001：高级设置默认折叠，先展开「高级设置」再读取 slug / 统一分支并覆写子仓分支验证冲突阻断
            const advancedToggle = page.locator('[aria-label="高级设置"]').first(); // 定位高级设置折叠开关
            if (await advancedToggle.isVisible().catch(() => false)) { // 新版存在折叠开关时按需展开
              const isExpanded = (await advancedToggle.getAttribute("aria-expanded").catch(() => "false")) === "true"; // 读取当前展开态
              if (!isExpanded) { // 当前处于折叠态则点击展开
                await advancedToggle.click(); // 展开高级设置
                await page.waitForTimeout(350); // 等待展开内容挂载完成
              } // 结束展开判断
            } // 结束高级设置展开

            const slugInputVal = // 优先读取新版无障碍「工作区目录名」，兜底旧版 placeholder
              (await page.locator('[aria-label="工作区目录名"]').first().inputValue().catch(() => "")) ||
              (await page.getByPlaceholder("pay-order-sync").inputValue().catch(() => ""));
            const branchInputVal = // 优先读取新版无障碍「统一目标分支」，兜底旧版 placeholder
              (await page.locator('[aria-label="统一目标分支"]').first().inputValue().catch(() => "")) ||
              (await page.getByPlaceholder("feat/pay-order-sync").inputValue().catch(() => ""));
            case2Details.push(`slug=${slugInputVal}`, `unifiedBranch=${branchInputVal}`);

            // 3) 测试「已占用分支」校验提示与阻断（将 svc-a 目标分支改为 main）
            const svcABranchInput = page.locator('[aria-label="目标分支 svc-a"]').first(); // 新版按子仓名精准定位覆写输入框
            const legacyTargetInputs = page.locator(`input[placeholder="${branchInputVal || expectedUnifiedBranch}"]`); // 兼容旧版 placeholder 定位
            const targetBranchInput = (await svcABranchInput.count()) > 0 ? svcABranchInput : legacyTargetInputs.first(); // 优先用新版精确输入框
            const hasTargetBranchInput = (await targetBranchInput.count()) > 0; // 判断目标分支输入框存在
            let conflictBannerDetected = false;
            let submitDisabledOnConflict = false;
            if (hasTargetBranchInput) {
              await targetBranchInput.fill("main"); // 将 svc-a 分支覆写为已被主仓占用的 main 分支
              await page
                .getByText("已被现有 worktree 占用", { exact: false })
                .first()
                .waitFor({ timeout: 5000 })
                .catch(() => {});
              conflictBannerDetected = await page
                .getByText("已被现有 worktree 占用", { exact: false })
                .first() // 使用 .first() 避免内联+外露双处命中触发 strict mode
                .isVisible()
                .catch(() => false);
              // 截图 03-create-wizard.png 捕获套用模板、双仓矩阵、与冲突校验提示
              const shot03 = await captureAndInspect(page, "03-create-wizard.png");
              report.artifacts.push(shot03);

              // 检查底部外露告警提示与提交按钮处于不可点击状态
              const conflictAlertVisible = await page
                .getByText("已被 worktree 占用", { exact: false })
                .first()
                .isVisible()
                .catch(() => false);
              const submitBtnProbe = page.locator('[aria-label="创建并打开工作区"]').first(); // 检查主按钮禁用态
              const submitAriaDisabled = (await submitBtnProbe.getAttribute("aria-disabled").catch(() => null)) === "true"; // RNW 禁用属性
              submitDisabledOnConflict = conflictAlertVisible || submitAriaDisabled; // 满足其一即确认冲突阻断生效

              // 覆写 svc-a 分支为自定义独立分支 feat/<slug>-svc-a 解除冲突
              await targetBranchInput.fill(`${branchInputVal || expectedUnifiedBranch}-svc-a`); // 写入无冲突覆写分支
              await page.waitForTimeout(600);
            } else {
              const shot03 = await captureAndInspect(page, "03-create-wizard.png");
              report.artifacts.push(shot03);
            }
            case2Details.push(
              `conflictBannerDetected=${conflictBannerDetected}`,
              `submitDisabledOnConflict=${submitDisabledOnConflict}`,
            );

            // 4) 提交创建真实 2 仓多项目工作区（适配 MRW-001 按钮文案「创建并打开工作区」）
            const createSubmitBtn = page.locator('[aria-label="创建并打开工作区"]').first(); // 新版稳定无障碍主按钮
            if (await createSubmitBtn.isVisible().catch(() => false)) { // 新版存在时精准点击
              await createSubmitBtn.click(); // 提交创建工作区
            } else { // 兜底匹配新旧主按钮文案
              await page.getByText(/创建并打开(多仓)?工作区/).first().click(); // 兼容点击提交
            } // 结束主按钮提交
            const createdWs = await waitForWorkspaceCreated(page, wsTitle, 20_000, {
              excludeWorkspaceIds: singleWorkspaceId ? [singleWorkspaceId] : [], // 传入完整 wsTitle 并排除单仓 ID，彻底避免误命中
            });
            let rootDirValid = false; // 标记新建多仓工作区目录是否严格位于临时 multi-workspaces 目录下
            if (createdWs?.workspaceId) {
              multiWorkspaceId = createdWs.workspaceId; // 保存 Case 2 多仓工作区 ID 供 Case 3 切回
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
        // 适配新版侧栏决策 C（MultiRepoSidebar 隐藏无会话且非 active 的空单仓）：先切到 singleWorkspaceId 激活单仓验证单仓分组，再切回多仓
        let hasSingleSection = false; // 记录单仓项目分组是否成功渲染
        const multiWsUrlBeforeCase3 = page.url(); // 备份当前多仓工作区 URL（含 /h/<hostId> 前缀）便于验完单仓后切回
        if (singleWorkspaceId) { // 存在单仓对照工作区时先跳转激活以验证单仓分组渲染
          const singleUrl = new URL(multiWsUrlBeforeCase3); // 构造同源单仓工作区 URL
          const hostPrefixMatch = singleUrl.pathname.match(/^(\/h\/[^/]+)/); // 保留 Paseo Web 的 /h/<hostId> 路由前缀防 404
          const hostPrefix = hostPrefixMatch ? hostPrefixMatch[1] : ""; // 提取宿主前缀（兼容无前缀路由）
          singleUrl.pathname = `${hostPrefix}/workspace/${singleWorkspaceId}`; // 指向带宿主前缀的单仓工作区路由
          singleUrl.search = ""; // 清空多余查询参数
          await page.goto(singleUrl.toString(), { waitUntil: "domcontentloaded" }); // 导航激活单仓工作区
          await page // 等待侧边栏单仓项目分组节点渲染完成
            .locator('[aria-label="在 single-svc 新建工作区"], :text-is("single-svc")') // 匹配新版单仓分组标题或新建按钮
            .first() // 取首个命中节点
            .waitFor({ state: "visible", timeout: 8000 }) // 最多等待 8s 渲染
            .catch(() => {}); // 超时后由下方布尔判断统一汇总
          hasSingleSection = // 校验单仓项目分组已正常渲染
            (await page.getByText("单仓项目 (", { exact: false }).first().isVisible().catch(() => false)) || // 兼容旧版分节标题
            (await page.locator('[aria-label="在 single-svc 新建工作区"]').first().isVisible().catch(() => false)) || // 新版单仓分组快捷新建按钮
            (await page.getByText("single-svc", { exact: true }).first().isVisible().catch(() => false)); // 新版单仓项目分组标题
          // 切回 Case 2 创建的多仓工作区，供后续多仓侧栏断言及 Case 4/5 使用
          const backToMultiUrl = new URL(multiWsUrlBeforeCase3); // 基于原多仓 URL 构造返回地址
          if (multiWorkspaceId) { // 若已知明确多仓 ID 则精确指向带宿主前缀的多仓路由
            backToMultiUrl.pathname = `${hostPrefix}/workspace/${multiWorkspaceId}`; // 恢复带 /h/<hostId> 前缀的多仓工作区路径
            backToMultiUrl.search = ""; // 清空参数
          } // 结束多仓路径构造
          await page.goto(backToMultiUrl.toString(), { waitUntil: "domcontentloaded" }); // 返回多仓工作区页面
          await page // 等待多仓侧栏条目恢复可见
            .locator(`[aria-label="多仓工作区 E2E 多仓验收 ${RUN_ID}"]`) // 匹配当前多仓 L1 条目
            .first() // 取首个匹配项
            .waitFor({ state: "visible", timeout: 8000 }) // 最多等待 8s 稳定
            .catch(() => {}); // 超时后由下方断言捕获
          await page.waitForTimeout(500); // 给侧边栏状态同步留出短暂稳定时间
        } else { // 无单仓对照 ID 时退回当前页直接检测
          hasSingleSection = // 兼容旧版与新版单仓项目分组检测
            (await page.getByText("单仓项目 (", { exact: false }).first().isVisible().catch(() => false)) || // 兼容旧版分节标题
            (await page.locator('[aria-label="在 single-svc 新建工作区"]').first().isVisible().catch(() => false)) || // 新版单仓分组按钮
            (await page.getByText("single-svc", { exact: true }).first().isVisible().catch(() => false)); // 新版单仓分组标题
        } // 结束单仓分组激活校验与回切
        const hasMultiSection = // 兼容旧版「多项目工作区 (」分节标题与新版统一侧栏多仓条目
          (await page.getByText("多项目工作区 (", { exact: false }).first().isVisible().catch(() => false)) ||
          (await page.locator(`[aria-label="多仓工作区 E2E 多仓验收 ${RUN_ID}"]`).first().isVisible().catch(() => false)); // 新版统一列表直显多仓条目
        const hasNewWsInSidebar =
          (await page
            .locator(`[aria-label="多仓工作区 E2E 多仓验收 ${RUN_ID}"]`)
            .first() // 优先匹配新版 L1 多仓工作区行无障碍标签（不依赖 hover）
            .isVisible()
            .catch(() => false)) ||
          (await page
            .locator(`[aria-label*="E2E 多仓验收 ${RUN_ID}"][aria-label*="操作菜单"]`)
            .first() // 兼容旧版常驻操作菜单按钮
            .isVisible()
            .catch(() => false)) ||
          (await page
            .getByText(`E2E 多仓验收 ${RUN_ID}`, { exact: false })
            .first() // 兜底文本匹配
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
          // 1) 通过 L1 操作菜单打开右侧「聚焦多仓 Diff 面板」（兼容新版 hover-reveal 行尾操作条）
          let openedChangesPanel = false;
          if (await revealAndClickMultiWsMenuBtn(page, `E2E 多仓验收 ${RUN_ID}`)) { // 先 hover 显露再点操作菜单
            await page.getByText("聚焦多仓 Diff 面板", { exact: false }).first().click(); // 打开多仓 Diff 面板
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

        if (RUN_COMBINED_MSG001) { // 显式组合回归不得只解析 MSG 开关
          await verifyMsg001({ page, context, report, runId: RUN_ID, root: multiRepoRootDir, workspaceId: multiWorkspaceId, singleWorkspaceId, tempRepos, tempRoot: TEMP_REPO_ROOT, wsUrl: `ws://127.0.0.1:${DAEMON_PORT}/ws`, capture: (name) => captureAndInspect(page, name) }); // 在同一隔离 Daemon 执行现有 MSG 用例
        } // 完成 MSG 回归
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
          // 打开测试多仓工作区操作菜单 -> 安全归档工作区（兼容新版 hover-reveal 行尾操作条）
          const openedArchiveMenu = await revealAndClickMultiWsMenuBtn(page, `E2E 多仓验收 ${RUN_ID}`); // hover 后点击操作菜单
          if (!openedArchiveMenu) { // 兜底直接尝试点击操作菜单
            const wsMenuBtn = page
              .locator(`[aria-label*="E2E 多仓验收 ${RUN_ID}"][aria-label*="操作菜单"]`)
              .first();
            await wsMenuBtn.click();
            await page.waitForTimeout(500);
          } // 结束操作菜单兜底
          await page.getByText("安全归档工作区", { exact: false }).first().click();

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

          if (modalReady && RUN_MRS) { // 合并 QA 票仅允许真实归档预检与取消。
            await page.getByText("取消", { exact: true }).last().click(); // 退出阶段一预检，保留隔离工作区。
            await page.getByText("确认归档", { exact: true }).last().waitFor({ state: "hidden", timeout: 10_000 }); // 证明实际归档弹窗已退出。
            svcAPreserved = fs.existsSync(svcAWorktreePath) && fs.existsSync(svcBWorktreePath); // 确认两个原工作树均未变动。
          } else if (modalReady) { // 独立一期 runner 继续执行原归档回归。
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

            // 异步 cleanupArchivedMultiRepo 清理 svc-b worktree 可能慢于 1s，改为最多 10s 每 300ms 轮询等待目录移除
            const svcBCleanupDeadline = Date.now() + 10_000; // 设定最多 10s 的异步清理等待上限
            while (Date.now() < svcBCleanupDeadline) { // 持续轮询直至干净子仓 svc-b 目录被异步删净
              if (!fs.existsSync(svcBWorktreePath)) { // 检测到 svc-b 目录已被删除即提前结束轮询
                svcBRemoved = true; // 标记 svc-b 已成功清理
                break; // 退出轮询
              } // 结束删除检查
              await page.waitForTimeout(300); // 每 300ms 复查一次文件系统状态
            } // 结束 10s 轮询等待
            svcBRemoved = !fs.existsSync(svcBWorktreePath); // 最终复核 svc-b 目录确实已不存在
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
          status: RUN_MRS && case5Details.includes("modalReady=true") && case5Details.includes("hasDirtyAlert=true") && case5Details.includes("hasSafeTag=true") && case5Details.includes("svcADirtyPreserved=true") ? "BLOCKED" : case5Ok ? "PASS" : "FAIL", // 合并 QA 如实标记归档写入不在授权范围。
          archiveWriteExcluded: RUN_MRS, // 供 MRW 联合用例识别只读归档预检状态。
          preflightPassed: RUN_MRS && ["modalReady=true", "hasDirtyAlert=true", "hasSafeTag=true", "svcADirtyPreserved=true"].every((item) => case5Details.includes(item)), // 验证本轮允许的预检和取消条件均通过。
          details: case5Details.join("; "),
        };

        // =========================================================================
        // MRW-001 模块化真浏览器 E2E 验收套件（TC-MRW001-13..21, 23）
        // 在 --isolated（非 --msg001 独占）与显式 --mrw001 模式下自动接线执行
        // =========================================================================
        if (RUN_MRW001) { // 仅当启用 MRW-001 且前置 U4 门禁已通过时执行
          mrw001Fixtures = setupMrw001Fixtures({ // 构造 DATA-MRW001-03..05 全量真实 Git / 非法路径 / 同名双仓夹具
            tempRepoRoot: TEMP_REPO_ROOT, // 隔离临时仓根目录
            runId: RUN_ID, // 本次运行唯一标识
            baseRepos: tempRepos, // 复用已建基础三仓 svc-a / svc-b / single-svc
            paseoArgs, // 隔离 --home 参数构造器
            execSafe, // 安全无 shell 命令执行器
            realTmpDir: REAL_TMP_DIR, // 固定安全工作目录
          }); // 结束夹具构造
          for (const extraPrjId of mrw001Fixtures.registeredProjectIds || []) { // 将夹具预注册同名双仓项目 ID 纳入统一清理
            if (!createdProjectIds.includes(extraPrjId)) { // 去重登记
              createdProjectIds.push(extraPrjId); // 供 finally 删除
            } // 结束去重
          } // 结束同名双仓项目登记

          await runMrw001E2eCases({ // 执行 TC-MRW001-13..21, 23 真实浏览器全链路用例
            browser, // 当前真实 Chrome 实例（TC-MRW001-14 新开干净 context）
            page, // 当前已登录隔离 daemon 页面
            report, // 共享 JSON 报告对象
            runId: RUN_ID, // 本次唯一 RUN_ID
            paseoAppUrl: PASEO_APP_URL, // Web App 地址
            daemonHost: DAEMON_HOST, // 隔离回环主机
            daemonPort: DAEMON_PORT, // 隔离临时端口
            tmpPaseoHome: TMP_PASEO_HOME, // 临时隔离 home
            effectiveWorkspaceBaseDir: EFFECTIVE_WORKSPACE_BASE_DIR, // 临时多仓聚合父目录
            pluginRootDir: PLUGIN_ROOT_DIR, // 插件源码根路径（用于三处共用 AddProjectModal 核对）
            dualSetName: createdSetName, // 复用 Case 2 创建并持久化的双仓模板
            singleWorkspaceId, // 单仓对照工作区 ID
            fixtures: mrw001Fixtures, // MRW-001 完整夹具对象
            u4BeforeSnapshot, // 启动前真实 ~/.paseo 基线快照
            u4GateEvidence, // 启动后注册前 U4 硬门槛通过证据
            createdProjectIds, // 就地追加新增项目 ID 供 finally 统一删除
            createdWorkspaceIds, // 就地追加新增工作区 ID 供 finally 统一归档
            paseoArgs, // 隔离 CLI 参数构造器
            execSafe, // 安全无 shell 命令执行器
            realTmpDir: REAL_TMP_DIR, // 固定安全目录
            isStrictSubpath, // 白名单子路径校验器
            capture: (fileName, targetPage = page) => captureAndInspect(targetPage, fileName), // 支持对当前活跃页或独立新 context 页面截屏采样
            openSettingsSubPage, // 打开 Settings 子页辅助
            closeSettingsToMain, // 退出 Settings 回到主界面辅助
            clickFirstMatching, // 候选定位器点击辅助
            switchSidebarView, // 切换侧边栏视图辅助
          }); // 结束 MRW-001 套件执行
        } // 结束 MRW-001 接线区块

        // 改动原因：双向合并关闭 RUN_MRA_ONLY 块并保留全量 MRS-001 接线及外层 MRS_ONLY 分支闭合；业务背景：保证 MRA 独占跳过既有回归、MRS 全量回归接续运行且语法括号闭合一致；影响范围：tests/e2e/paseo-multi-repo.e2e.mjs
        } // 结束既有套件执行范围
        if (RUN_MRS) { // 回归 suite 与本轮 MRS 场景共用真实隔离宿主。
          await runMrsCases({ options: MRS, manifest: MRS_MANIFEST, page, report, frames: mrsFrames, tracePath: TRACE_PATH, execSafe, paseoArgs, closeSettingsToMain }); // 独立记录 MRS 的逐例运行结果。
        } // 结束全量 MRS 接线。
        } // 结束单例及全量分流。
        // 汇总运行期全部用例状态（TC-MRW001-23 清理与 U4 postCleanup 将在 finally 最终定稿并复算 overallStatus）
        const caseStatuses = Object.values(report.cases).map((c) => c.status); // 收集全部已登记用例状态
        report.overallStatus = caseStatuses.some((s) => s === "FAIL")
          ? "FAIL"
          : caseStatuses.some((s) => s === "BLOCKED" || s === "NOT_RUN")
            ? "BLOCKED"
            : "PASS";
      }
    }
  } catch (unhandledErr) { // 兜底捕获 daemon 启动失败或意外未处理异常，确保写入报告并继续走 finally 强清理
    if (RUN_MRS && page) { // 本轮无密码隔离模式允许保存失败现场。
      await page.screenshot({ path: path.join(MRS.dir, "runner-failure.png"), timeout: 4000 }).catch(() => {}); // 留存导航或回归断点证据。
    } // 结束异常现场采样。
    report.overallStatus = report.overallStatus === "BLOCKED" ? "BLOCKED" : "FAIL"; // 保留阻塞态或判失败
    report.blocker = report.blocker || { // 补录未捕获顶层错误摘要
      reason: "UNHANDLED_E2E_ERROR", // 明确错误归类
      summary: redactSecrets(String(unhandledErr?.message || unhandledErr), secretCandidates).slice(0, 600), // 脱敏截断
    }; // 结束顶层错误记录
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
      const chromeProcesses = RUN_MRA001 ? await browser.newBrowserCDPSession().then((session) => session.send("SystemInfo.getProcessInfo")).then(({ processInfo }) => processInfo.map(({ id, type }) => ({ pid: id, type }))).catch(() => []) : []; // 只获取本次隔离 Chrome 进程 ID
      report.cleanup.browserClosed = await browser.close().then(() => true, () => false); // 校验关闭请求实际完成
      if (RUN_MRA001) report.cleanup.chromePids = chromeProcesses.map((item) => ({ ...item, exited: isPidExited(item.pid) })); // 保留浏览器及子进程退出证据
    } else {
      report.cleanup.browserClosed = true; // 未启动浏览器亦视为无残留浏览器进程
    }

    if (RUN_MRS) { // 独立 QA 仅删除本轮专属临时根，跳过旧路径的 workspace archive CLI。
      const cleanup = await cleanupMrsRun(MRS, { ownerMayBeAlive: true }).catch((error) => ({ stopErrors: [error.message], rootRemoved: false })); // 正常退出复用 TC25 的 manifest 归属校验。
      writeMrsJson(path.join(MRS.dir, "cleanup.json"), cleanup); // 核销失败保留独立诊断和可恢复清单。
      Object.assign(report.cleanup, { isolatedDaemonPid: cleanup.daemonPid, isolatedDaemonPidExited: cleanup.daemonExited, isolatedDaemonStopped: cleanup.daemonExited, isolatedPortFreed: cleanup.portRebound, isolatedPortListenerPids: cleanup.portListenerPids, tempReposRemoved: cleanup.rootRemoved, tmpHomeRemoved: cleanup.rootRemoved }); // 保持 MRW-23 原清理检查所需字段。
      if ((!cleanup.rootRemoved || !cleanup.configUnchanged) && report.overallStatus !== "FAIL") report.overallStatus = "BLOCKED"; // 清理问题不可覆盖断言失败。
    } else { // 现有独立回归入口沿用原清理逻辑。
    // 3. 物理与 Daemon 清理（严格按序：MRW-001 夹具与 worktree -> workspace archive -> project delete -> daemon stop 与 PID/端口核验 -> safeRmUnder 删临时目录 -> U4 零污染终核）
    if (mrw001Fixtures) { // 优先卸载 MRW-001 临时占用 worktree 并经安全守卫清理预置撞名目录
      cleanupMrw001Fixtures({ // 调用模块化夹具清理辅助
        fixtures: mrw001Fixtures, // MRW-001 夹具描述符
        execSafe, // 安全命令执行器
        safeRmUnder, // 铁壁白名单删除守卫
        allowedBaseDirs: [EFFECTIVE_WORKSPACE_BASE_DIR, REAL_TMP_DIR], // 仅允许删除隔离父目录与临时根下的真子路径
        cleanupReport: report.cleanup, // 记录卸载的临时 worktree 列表
      }); // 结束 MRW-001 夹具清理
    } // 结束夹具存在判断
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

    if (IS_ISOLATED && (isolatedDaemon || report.preflight?.missing.includes("DAEMON_NOT_READY"))) { // 启动失败也落盘端口占用诊断
      const stop = await stopOwnedIsolatedDaemon(isolatedDaemon ?? {}); // 只允许对本次已登记并仍能核验归属的 PID 发信号
      // 适配 Paseo 0.22+：supervisor 退出后其子 worker 关闭监听端口存在数百毫秒过渡窗口，仅当已核销自建进程退出时做有界等待（<=3s）
      let portFreed = await canBindIsolatedPort(Number(DAEMON_PORT)); // 端口归还和进程归属分别取证
      if (!portFreed && stop.exited && isolatedDaemon?.pid) {
        const portDeadline = Date.now() + 3000;
        while (!portFreed && Date.now() < portDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          portFreed = await canBindIsolatedPort(Number(DAEMON_PORT));
        }
      }
      report.cleanup.isolatedDaemonPid = isolatedDaemon?.pid ?? null; // 不从 pidfile 或 lsof 提升信号目标
      report.cleanup.isolatedDaemonPidExited = stop.exited; // 保存自建进程核销情况
      report.cleanup.isolatedDaemonStopped = stop.exited && portFreed; // 只有自建进程退出且端口释放才完整核销
      report.cleanup.isolatedPortFreed = portFreed; // 记录端口是否可再次使用
      if (!portFreed) report.cleanup.isolatedPortListenerPids = isolatedPortListenerPids(Number(DAEMON_PORT)); // 外部监听 PID 仅用于诊断
      if (stop.error) report.cleanup.isolatedDaemonStopError = stop.error; // 归属不足时保留原因
      if ((!stop.exited || !portFreed) && report.overallStatus === "PASS") report.overallStatus = "BLOCKED"; // 禁止把未能核销的成功用例计为全绿
    } // 完成隔离 daemon 清理证据

    if (RUN_MRA001) report.cleanup.isolatedPluginPidsExited = (u4GateEvidence?.pluginPids ?? []).map((pid) => ({ pid, exited: isPidExited(pid) })); // 守护进程停止后复核本轮插件 PID
    if (report.mra001) { // 停止回环 Daemon 后从临时 home 读回真实 Planner 只读会话
      try { report.mra001.plannerSessions = readMraPlannerSessions(TMP_PASEO_HOME, report.mra001.requests.filter(({ injected }) => !injected).map(({ jobId }) => jobId)); } // 只按真实 WS 任务 ID 关联会话
      catch (error) { report.mra001.plannerSessionReadError = error.code ?? error.name; } // 取证失败仍必须完成隔离清理
    } // 完成应用层只读模式与归档取证
    if (RUN_MRA001) report.mraMarkerScan = scanMraMarkers([TMP_PASEO_HOME, TEMP_REPO_ROOT, ARTIFACTS_DIR]); // 归档前扫描隔离产物、日志和压缩追踪
    // 最后经 safeRmUnder 白名单守卫物理清理全部临时目录（含 MRW-001 聚合目录，严禁裸 rmSync）
    if (multiRepoRootDir) {
      report.cleanup.multiRepoRootRemoved = safeRmUnder(
        multiRepoRootDir,
        [EFFECTIVE_WORKSPACE_BASE_DIR], // multiRepoRootDir 仅允许在 EFFECTIVE_WORKSPACE_BASE_DIR 下删除
        "multiRepoRootDir",
      );
    }
    const mrw001WsDirs = Array.from(new Set(report.mrw001?.createdMultiWorkspaceDirs || [])); // 去重汇总 MRW-001 套件创建的多仓目录
    for (const dirPath of mrw001WsDirs) { // 逐一经白名单守卫清理多仓聚合目录
      const removed = safeRmUnder(dirPath, [EFFECTIVE_WORKSPACE_BASE_DIR], `mrw001MultiWsDir:${path.basename(dirPath)}`); // 白名单安全删除
      report.cleanup.mrw001MultiWorkspaceDirsRemoved.push({ path: dirPath, removed }); // 记录每条目录回收结果
    } // 结束 MRW-001 多仓目录清理
    report.cleanup.tempReposRemoved = safeRmUnder(
      TEMP_REPO_ROOT,
      [REAL_TMP_DIR], // TEMP_REPO_ROOT 仅允许在 REAL_TMP_DIR 下删除
      "TEMP_REPO_ROOT",
    );
    if (IS_ISOLATED && TMP_PASEO_HOME && report.cleanup.isolatedDaemonPidExited !== false) { // 仍有本轮进程可能运行时保留其临时 home
      report.cleanup.tmpHomeRemoved = safeRmUnder(
        TMP_PASEO_HOME,
        [REAL_TMP_DIR], // TMP_PASEO_HOME 仅允许在 REAL_TMP_DIR 下删除
        "TMP_PASEO_HOME",
      );
    }

    } // 结束 MRS 与原 runner 的清理分流。

    // U4 步骤 3b：全部清理完成后只读复核真实 ~/.paseo 零测试污染，并闭环结算 TC-MRW001-23 与 overallStatus
    if (IS_ISOLATED && u4BeforeSnapshot) { // 隔离模式下必跑清理后零污染复核
      const u4Tokens = Array.from( // 汇总运行唯一标识（RUN_ID、临时路径与全部新建 Project ID）用于泄露扫描
        new Set([
          RUN_ID, // 运行时间戳标识
          TEMP_REPO_ROOT, // 临时仓根目录路径
          TMP_PASEO_HOME, // 临时隔离 home 路径
          ...createdProjectIds, // 本次隔离实例注册的全部 Project ID
          ...(report.mra001?.workspaces ?? []).map(({ workspaceId }) => workspaceId), // 追踪 AI 真落盘生成的工作区标识
          ...(report.mra001?.requests ?? []).map(({ jobId }) => jobId), // 将 AI 前后台任务纳入真实宿主污染扫描
          ...(report.mrw001?.uniqueTokens || []), // 合并 MRW-001 套件收集的唯一标识
        ].filter(Boolean)), // 过滤空值
      ); // 结束标识集合
      const postCleanupRes = verifyRealHomeUnpolluted({ // 执行纯本地只读清理后零污染对照
        beforeSnapshot: u4BeforeSnapshot, // 启动前基线快照
        uniqueTokens: u4Tokens, // 本次测试唯一标识集
        phaseLabel: "postCleanup", // 清理后复核阶段
      }); // 结束复核
      if (RUN_MRA001) { // 额外保存终核 SHA-256 证据，按要求对变化严格标记
        const after = captureRealHomeSnapshot(); // 清理后只读采集真实 home
        report.u4.afterSnapshot = { trackedFiles: after.trackedFiles, multiWorkspacesEntries: after.multiWorkspacesEntries, error: after.error }; // 保存终核文件哈希及工作区目录清单
        if (postCleanupRes.changedFiles.includes("config.json")) { // 字节基线不同时仅落盘脱敏字段差异
          const configAfter = readU4Config(after.realHomePath); // 只读重新解析宿主配置
          report.u4.configDiff = { beforeError: configBefore.error, afterError: configAfter.error, changes: configBefore.error || configAfter.error ? null : diffU4Config(configBefore.value, configAfter.value) }; // 留下精确字段位置及时间戳或值摘要
        } // 配置变化继续由终核证据判定
        if (postCleanupRes.changedFiles.some((file) => file.endsWith("workspaces.json"))) postCleanupRes.status = "FAIL"; // 工作区清单 SHA 漂移严格判失败
        if (postCleanupRes.status === "PASS" && !postCleanupRes.unchanged) postCleanupRes.status = "BLOCKED"; // 存在并发变化时不宣称 SHA 完全一致
      } // 完成 MRA 严格隔离终核
      report.u4.postCleanup = postCleanupRes; // 写入顶层 U4 报告
      report.cleanup.u4PostCleanupStatus = postCleanupRes.status; // 同步写入 cleanup 摘要
      if (report.mrw001) { // 同步挂入 MRW-001 证据区
        report.mrw001.u4PostCleanup = postCleanupRes; // 记录清理后复核结果
      } // 结束 MRW-001 同步

      if (RUN_MRW001 && report.cases["TC-MRW001-23"]) { // 闭环结算 TC-MRW001-23 最终清理与零污染断言
        const tc23 = report.cases["TC-MRW001-23"]; // 取出 TC-MRW001-23 报告槽位
        tc23.checks = Array.isArray(tc23.checks) ? tc23.checks : []; // 确保 checks 数组存在
        const cleanupClean = // 汇总全部隔离清理硬指标
          report.cleanup.browserClosed === true && // 浏览器已关闭
          report.cleanup.isolatedDaemonPidExited === true && // daemon PID 已退出
          report.cleanup.isolatedPortFreed === true && // 临时端口已可重绑
          report.cleanup.tempReposRemoved === true && // TEMP_REPO_ROOT 已删
          report.cleanup.tmpHomeRemoved === true && // TMP_PASEO_HOME 已删
          report.cleanup.mrw001MultiWorkspaceDirsRemoved.every((item) => item.removed); // 全部 MRW-001 聚合目录已删
        tc23.checks.push({ // 追加清理断言检查项
          name: "finally 关浏览器、停临时 daemon（PID 退出+端口可重绑）及安全清理全部临时目录", // 检查名
          status: cleanupClean ? "PASS" : "FAIL", // 判定状态
          details: cleanupClean
            ? undefined
            : `browserClosed=${report.cleanup.browserClosed}, pidExited=${report.cleanup.isolatedDaemonPidExited}, portFreed=${report.cleanup.isolatedPortFreed}, tempReposRemoved=${report.cleanup.tempReposRemoved}, tmpHomeRemoved=${report.cleanup.tmpHomeRemoved}`, // 失败诊断
        }); // 结束清理检查项
        tc23.checks.push({ // 追加清理后真实 ~/.paseo 零污染复核检查项
          name: "清理后真实 ~/.paseo 零污染复核（postCleanup）", // 检查名
          status: postCleanupRes.status, // PASS / BLOCKED / FAIL
          details: postCleanupRes.reason || undefined, // 失败或外部并发变更详情
        }); // 结束零污染检查项

        const prevWasNotRun = tc23.status === "NOT_RUN"; // 记录进入 finally 前是否尚未运行正文
        tc23.status = tc23.checks.some((c) => c.status === "FAIL") // 任一 FAIL 判 FAIL
          ? "FAIL"
          : tc23.checks.some((c) => c.status === "BLOCKED") || prevWasNotRun // 任一 BLOCKED 或未运行正文判 BLOCKED
            ? "BLOCKED"
            : "PASS"; // 全绿判 PASS
        tc23.details = tc23.checks
          .map((c) => `${c.status}:${c.name}${c.details ? `(${String(c.details).slice(0, 160)})` : ""}`)
          .join(" | "); // 更新汇总详情

        // 若清理或 U4 零污染复核出现 FAIL/BLOCKED，同步修正 overallStatus（不掩盖既有更严重状态）
        const finalStatuses = Object.values(report.cases).map((c) => c.status); // 读取全量最终用例状态
        if (report.overallStatus === "PASS" || report.overallStatus === "RUNNING") { // 仅当之前未失败时按终核重算
          report.overallStatus = finalStatuses.some((s) => s === "FAIL")
            ? "FAIL"
            : finalStatuses.some((s) => s === "BLOCKED" || s === "NOT_RUN")
              ? "BLOCKED"
              : "PASS";
        } else if (postCleanupRes.status === "FAIL") { // 真实 ~/.paseo 出现测试污染始终升级为 FAIL
          report.overallStatus = "FAIL"; // 强判失败
        } // 结束总状态同步
      } // 结束 TC-MRW001-23 闭环结算
    } // 结束 U4 清理后复核

    // 改动原因：双向合并 MRA-001 终核门禁与 MRS-001 TC25 恢复校验；业务背景：两套专项均需在 finally 中完成各自终态结算；影响范围：tests/e2e/paseo-multi-repo.e2e.mjs
    if (RUN_MRA001 && (report.mraMarkerScan?.matches > 0 || report.cleanup.isolatedPluginPidsExited.some(({ exited }) => !exited) || report.cleanup.chromePids?.some(({ exited }) => !exited) || report.u4.postCleanup?.status === "FAIL")) report.overallStatus = "FAIL"; // 合成凭据、残留进程或宿主污染核验失败不得放行
    if (RUN_MRA001 && report.overallStatus === "PASS" && (report.mraMarkerScan.errors.length || report.u4.postCleanup?.status !== "PASS" || !report.cleanup.isolatedPortFreed)) report.overallStatus = "BLOCKED"; // 没有完整扫描或清理比对证据不能放行
    if (RUN_MRS && !MRS_INTERRUPT && report.blocker?.reason !== "BLOCKED(env)" && (!MRS.filter.size || MRS.filter.has("25")) && report.cleanup.tmpHomeRemoved === true) { // 常规宿主释放后再启动 TC25 探针，避免并行浏览器。
      const recovered = await runMrsRecovery(MRS, process.argv[1]); // 使用不同 manifest 验证两类真实中断。
      report.cases[recovered.id] = recovered; // 汇入固定总账。
      if (recovered.status === "FAIL") report.overallStatus = "FAIL"; // 恢复断言失败保留失败状态。
      if (recovered.status === "BLOCKED" && report.overallStatus === "PASS") report.overallStatus = "BLOCKED"; // 外部条件阻塞不能报全绿。
      if (recovered.status === "PASS" && !report.blocker && report.cleanup.u4PostCleanupStatus === "PASS" && Object.values(report.cases).every(({ status }) => ["PASS", "SKIPPED"].includes(status))) report.overallStatus = "PASS"; // 所有选中用例与宿主对照均过关才恢复通过。
    } // 结束 TC25 接线。
    report.cleanup.executed = true;

    finalizePreflightReport(report, sharedConfigFile); // 留存配置异常详情，同时保留断言 FAIL 的退出优先级
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(LOG_PATH, JSON.stringify(report, null, 2), "utf8");
    if (RUN_MRS) writeMrsJson(path.join(MRS.dir, "run.json"), report); // 固定总账路径供独立归档和复核。
    console.log(
      JSON.stringify(
        {
          status: report.overallStatus,
          mode: report.mode, // 输出运行模式便于日志检索
          logPath: LOG_PATH,
          tracePath: tracingStarted ? TRACE_PATH : null,
          pushLatencyMs: report.pushLatencyMs,
          u4: { // 控制台摘要输出脱敏 U4 关键结论（绝不输出凭据原文）
            enabled: report.u4.enabled, // 是否开启 U4
            gateStatus: report.u4.gate?.status ?? null, // 硬门槛状态
            postRegisterStatus: report.mrw001?.u4PostRegister?.status ?? null, // 注册后复核状态
            postCleanupStatus: report.u4.postCleanup?.status ?? null, // 清理后复核状态
          }, // 结束 U4 摘要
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
