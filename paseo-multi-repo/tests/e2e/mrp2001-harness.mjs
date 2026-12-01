/**
 * MRP2-001（Phase 2）真实 Chrome 双视口 E2E 隔离运行底座与可观测性工具集。
 * 原因：按 04-test-plan.md §2/§3/§5.3/§6/§7 沉淀隔离 daemon 生命周期、三仓+bare remote 夹具、WS 观察/屏障、双视口登录与强清理守卫。
 * 业务背景：为 TC-MRP2001-31..42 提供统一、零宿主污染且可单用例/单视口复跑的执行环境，同时满足 TC-MRP2001-42 异常注入清理校验。
 * 影响范围：仅被 tests/e2e/mrp2001-cases.mjs 与 tests/e2e/paseo-multi-repo.e2e.mjs（--mrp2001 分支）调用，绝不触碰业务源码与真实 ~/.paseo。
 */

import { execFileSync } from "node:child_process"; // 无 shell 执行 git / paseo CLI，杜绝命令注入
import crypto from "node:crypto"; // 生成唯一 runId、clientId 与摘要指纹
import fs from "node:fs"; // 管理隔离临时目录、夹具文件与脱敏产物落盘
import { createRequire } from "node:module"; // 动态加载本机 Playwright 与 @getpaseo/client
import net from "node:net"; // 探测空闲回环端口并验证清理后端口可重绑
import os from "node:os"; // 读取真实用户主目录以供 U4 只读零污染对照
import path from "node:path"; // 规范化路径与严格子路径校验
import { // 复用既有 U4 真实 ~/.paseo 只读快照与硬门槛校验，绝不重复造轮子
  assertPluginIsolatedHomeOrAbort, // 注册前硬门槛：确认临时插件进程 PASEO_HOME === tmpHome
  captureRealHomeSnapshot, // 启动前只读采集真实 ~/.paseo 摘要基线
  verifyRealHomeUnpolluted, // 清理后只读复核真实 ~/.paseo 零污染
} from "./mrw001-cases.mjs"; // 复用已有零污染取证守卫

const requireFromHere = createRequire(import.meta.url); // 用于解析 Playwright
const PLUGIN_ROOT_DIR = path.resolve(import.meta.dirname, "../.."); // 解析被测插件根目录
const requireFromPlugin = createRequire(path.join(PLUGIN_ROOT_DIR, "package.json")); // 从插件依赖解析 @getpaseo/client
const { DaemonClient } = await import(requireFromPlugin.resolve("@getpaseo/client/internal/daemon-client")); // 加载真实 Paseo DaemonClient
const PLAYWRIGHT_PATH = process.env.PASEO_E2E_PLAYWRIGHT_PATH || "/opt/homebrew/lib/node_modules/playwright"; // 允许环境变量覆盖 Playwright 路径
const { chromium } = requireFromHere(PLAYWRIGHT_PATH); // 加载真实 Playwright Chromium 驱动
export const CHROME_EXECUTABLE = process.env.PASEO_E2E_CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; // 真实 Chrome 可执行文件路径
export const PASEO_APP_URL = process.env.PASEO_APP_URL || "https://app.paseo.sh"; // Paseo Web 应用地址
export const REAL_TMP_DIR = fs.realpathSync("/tmp"); // 统一解析 /private/tmp 真实路径防止 symlink 偏差
export const UI_STORAGE_KEY = "paseo-multi-repo.ui-state.v1"; // 本地前端 UI 持久化键名

/** 确定性 Git 环境变量，保证跨机器提交 SHA 与时间戳稳定可复现（04-test-plan.md §3 DATA 夹具约定）。 */
export const DETERMINISTIC_GIT_ENV = { // 统一构造无宿主 gitconfig 干扰的确定性环境
  ...process.env, // 继承基础 PATH
  GIT_AUTHOR_NAME: "MRP2001 QA", // 固定作者名
  GIT_AUTHOR_EMAIL: "mrp2001-qa@example.invalid", // 固定无效域邮箱
  GIT_COMMITTER_NAME: "MRP2001 QA", // 固定提交者名
  GIT_COMMITTER_EMAIL: "mrp2001-qa@example.invalid", // 固定无效域邮箱
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", // 固定作者时间
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z", // 固定提交时间
  TZ: "UTC", // 固定时区
  LC_ALL: "C", // 固定英文输出避免 locale 漂移
  GIT_TERMINAL_PROMPT: "0", // 禁用任何交互式凭据提示
}; // 结束确定性 Git 环境常量

/** 受支持的双视口尺寸定义（1280x800 宽屏与 390x844 窄屏）。 */
export const VIEWPORT_PRESETS = { // 映射 CLI 视口名到像素尺寸
  "1280x800": { width: 1280, height: 800, narrow: false }, // 宽屏双栏视口
  "390x844": { width: 390, height: 844, narrow: true }, // 窄屏移动视口（触发 <680px 断点）
}; // 结束视口预设映射

/** 无 shell 同步执行外部命令，统一捕获文本输出。 */
export function execSafe(cmd, args, opts = {}) { // 封装安全命令执行器
  return execFileSync(cmd, args, { // 使用 execFileSync 规避 shell 解析
    encoding: "utf8", // 文本编码
    stdio: ["ignore", "pipe", "pipe"], // 捕获 stdout/stderr
    timeout: opts.timeout ?? 30_000, // 默认 30s 超时防止挂起
    ...opts, // 允许覆写 cwd / env / timeout
  }); // 返回 stdout 字符串
} // 结束 execSafe

/** 校验目标路径是否严格位于允许的临时根目录之下（防越界误删）。 */
export function isStrictSubpath(targetPath, allowedRoots) { // 铁壁子路径守卫
  if (!targetPath || typeof targetPath !== "string") return false; // 空值拒绝
  const resolved = path.resolve(targetPath); // 规范化目标路径
  const realTarget = fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved; // 存在时解析真实路径
  return allowedRoots.some((root) => { // 至少匹配一个允许根
    const resolvedRoot = path.resolve(root); // 规范化根路径
    const realRoot = fs.existsSync(resolvedRoot) ? fs.realpathSync(resolvedRoot) : resolvedRoot; // 解析真实根
    const rel = path.relative(realRoot, realTarget); // 计算相对路径
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel); // 严格为真子路径
  }); // 结束根目录判定
} // 结束 isStrictSubpath

/** 安全删除位于临时根目录下的目录/文件，绝不调用 git clean / worktree remove / workspace archive。 */
export function safeRmTmp(targetPath) { // 仅允许清理 REAL_TMP_DIR 下隔离目录
  if (!targetPath || !fs.existsSync(targetPath)) return { removed: true, existed: false }; // 不存在视为已干净
  if (!isStrictSubpath(targetPath, [REAL_TMP_DIR])) { // 越界路径直接拒绝删除
    throw new Error(`Refusing to remove path outside ${REAL_TMP_DIR}: ${targetPath}`); // 抛错保护宿主目录
  } // 结束越界守卫
  fs.rmSync(targetPath, { recursive: true, force: true }); // 递归删除隔离目录
  return { removed: !fs.existsSync(targetPath), existed: true }; // 返回删除复核结果
} // 结束 safeRmTmp

/** 探测空闲回环端口（默认 16800-16950，避开默认 6767 及既有套件常用端口）。 */
export async function probeFreePort(minPort = 16800, maxPort = 16950) { // 动态查找可用回环端口
  for (let p = minPort; p <= maxPort; p++) { // 顺序尝试指定区间
    const ok = await isPortAvailable(p); // 试听端口
    if (ok) return p; // 可用立即返回
  } // 结束区间遍历
  return await new Promise((resolve, reject) => { // 回退系统分配临时端口
    const srv = net.createServer(); // 创建临时 TCP 服务
    srv.once("error", reject); // 绑定异常上抛
    srv.listen(0, "127.0.0.1", () => { // 请求操作系统分配空闲端口
      const port = srv.address()?.port; // 读取分配端口号
      srv.close(() => resolve(port)); // 关闭后返回端口
    }); // 结束监听
  }); // 结束回退分配
} // 结束 probeFreePort

/** 探测指定 127.0.0.1 端口当前是否可绑定（用于校验临时 daemon 释放端口）。 */
export function isPortAvailable(port) { // 端口重绑探测辅助
  return new Promise((resolve) => { // 返回布尔 Promise
    const srv = net.createServer(); // 创建测试 TCP 套接字
    srv.once("error", () => resolve(false)); // EADDRINUSE 等报错说明尚未释放
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true))); // 成功监听即已释放
  }); // 结束 Promise
} // 结束 isPortAvailable

/** 检测给定 PID 是否已彻底退出（ESRCH）。 */
export function isPidExited(pid) { // 无害进程存活探针
  if (!Number.isInteger(pid) || pid <= 0) return true; // 无有效 PID 视为无存活进程
  try { // 发送 0 信号不终止进程
    process.kill(pid, 0); // 不抛错说明仍在存活
    return false; // 尚未退出
  } catch (err) { // 捕获错误码
    return err?.code === "ESRCH"; // ESRCH 确认进程已彻底退出
  } // 结束异常分支
} // 结束 isPidExited

/** 采集脱敏运行环境版本摘要，写入 report.json 与 manifest.json。 */
export function collectEnvironmentSummary() { // 汇总可追溯资产版本
  const safeVer = (cmd, args) => { // 容错读取工具版本
    try { return execSafe(cmd, args, { timeout: 5000 }).trim().split(/\r?\n/)[0]; } catch { return "unknown"; } // 仅取首行版本
  }; // 结束版本读取器
  let gitSha = "unknown"; // 初始化当前工作树提交哈希
  try { gitSha = execSafe("git", ["rev-parse", "--short", "HEAD"], { cwd: PLUGIN_ROOT_DIR, timeout: 5000 }).trim(); } catch {} // 读取短 SHA
  let playwrightVersion = "unknown"; // 初始化 Playwright 版本
  try { playwrightVersion = JSON.parse(fs.readFileSync(path.join(PLAYWRIGHT_PATH, "package.json"), "utf8")).version; } catch {} // 读取 Playwright 版本
  return { // 返回完整脱敏环境摘要
    node: process.version, // Node 版本
    git: safeVer("git", ["--version"]), // Git 版本
    paseo: safeVer("paseo", ["--version"]), // Paseo CLI/Daemon 版本
    chrome: safeVer(CHROME_EXECUTABLE, ["--version"]), // Google Chrome 版本
    playwright: playwrightVersion, // Playwright 版本
    pluginCommit: gitSha, // 被测插件仓库当前短 SHA
  }; // 结束摘要返回
} // 结束 collectEnvironmentSummary

/** 对输出字符串做二次凭据脱敏，确保报告/日志绝不泄露任何合成 token/密码/Basic/Bearer。 */
export function sanitizeEvidenceText(text) { // 报告文本脱敏守卫
  if (typeof text !== "string") return ""; // 非字符串返回空串
  return text // 链式替换可能误入日志的敏感凭据模式
    .replace(/(Authorization\s*:\s*)(?:Bearer|Basic)\s+\S+/gi, "$1[REDACTED]") // 遮蔽 Authorization 值
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]+)@/gi, "$1***@") // 遮蔽 URL 内嵌凭据
    .replace(/\b(?:ghp_[A-Za-z0-9]{10,}|mrp2001_secret_[A-Za-z0-9_-]+)\b/g, "[REDACTED]"); // 遮蔽合成令牌
} // 结束 sanitizeEvidenceText

/** 计算非空数值数组的 min/median/max 统计摘要（用于 TC-MRP2001-40 性能采样）。 */
export function summarizeTimings(samples) { // 统计时序样本分布
  const valid = samples.filter((n) => typeof n === "number" && Number.isFinite(n)).sort((a, b) => a - b); // 过滤并升序排列
  if (valid.length === 0) return { count: 0, min: null, median: null, max: null, samples: [] }; // 空样本兜底
  const mid = Math.floor(valid.length / 2); // 计算中位数下标
  const median = valid.length % 2 === 1 ? valid[mid] : Math.round(((valid[mid - 1] + valid[mid]) / 2) * 10) / 10; // 计算精确中位数
  return { // 返回完整分布
    count: valid.length, // 样本数
    min: Math.round(valid[0] * 10) / 10, // 最小值
    median, // 中位数
    max: Math.round(valid[valid.length - 1] * 10) / 10, // 最大值
    samples: valid.map((v) => Math.round(v * 10) / 10), // 保留 1 位小数原始样本
  }; // 结束分布返回
} // 结束 summarizeTimings

/**
 * 创建隔离本地 Git 仓库及对应本地 bare 远端（支持快进 Push、分叉冲突与基准分支切换）。
 */
export function createGitRepoWithBareOrigin(repoDir, bareDir, initialFiles = {}) { // 初始化带本地 bare 远端的真实 Git 仓
  fs.mkdirSync(repoDir, { recursive: true }); // 创建工作仓库目录
  fs.mkdirSync(bareDir, { recursive: true }); // 创建本地 bare 远端目录
  execSafe("git", ["init", "--bare", "-b", "main"], { cwd: bareDir, env: DETERMINISTIC_GIT_ENV }); // 初始化 bare 远端
  execSafe("git", ["init", "-b", "main"], { cwd: repoDir, env: DETERMINISTIC_GIT_ENV }); // 初始化主仓 main 分支
  const files = { // 默认写入基础文件（含足够行数支持双 Hunk Diff 测试）
    "foo.ts": [ // 主测试文件（24 行确保上下修改可形成两个独立 Hunk）
      "export const HEADER = 'v1';", // L1
      "export const line02 = 2;", // L2
      "export const line03 = 3;", // L3
      "export const line04 = 4;", // L4
      "export const line05 = 5;", // L5
      "export const line06 = 6;", // L6
      "export const line07 = 7;", // L7
      "export const line08 = 8;", // L8
      "export const line09 = 9;", // L9
      "export const line10 = 10;", // L10
      "export const line11 = 11;", // L11
      "export const line12 = 12;", // L12
      "export const line13 = 13;", // L13
      "export const line14 = 14;", // L14
      "export const line15 = 15;", // L15
      "export const line16 = 16;", // L16
      "export const line17 = 17;", // L17
      "export const line18 = 18;", // L18
      "export const line19 = 19;", // L19
      "export const line20 = 20;", // L20
      "export const FOOTER = 'end-v1';", // L21
      "", // 尾换行
    ].join("\n"), // 拼接文本
    "bar.ts": "export const bar = 'init';\n", // 辅助文件
    ...initialFiles, // 合并调用方自定义初始文件
  }; // 结束初始文件映射
  for (const [rel, content] of Object.entries(files)) { // 逐一落盘初始文件
    const abs = path.join(repoDir, rel); // 解析目标路径
    fs.mkdirSync(path.dirname(abs), { recursive: true }); // 确保父目录存在
    fs.writeFileSync(abs, content, "utf8"); // 写入文本
  } // 结束文件落盘
  execSafe("git", ["add", "."], { cwd: repoDir, env: DETERMINISTIC_GIT_ENV }); // 暂存初始文件
  execSafe("git", ["commit", "-m", "chore: initial commit"], { cwd: repoDir, env: DETERMINISTIC_GIT_ENV }); // 创建初始提交
  execSafe("git", ["remote", "add", "origin", bareDir], { cwd: repoDir, env: DETERMINISTIC_GIT_ENV }); // 绑定本地 bare 远端
  execSafe("git", ["push", "-u", "origin", "main"], { cwd: repoDir, env: DETERMINISTIC_GIT_ENV }); // 推送初始 main 并建 upstream
  return { repoDir, bareDir }; // 返回路径描述符
} // 结束 createGitRepoWithBareOrigin

/**
 * 启动一套完全隔离的 MRP2001 测试会话（临时 HOME + 临时端口 Daemon + U4 硬门槛 + DaemonClient + 3 仓夹具）。
 * 清理阶段严格不调用 `paseo workspace archive` / `git worktree remove` / `git clean` / `git reset --hard`。
 */
export async function createIsolatedMrpSession({ runId, artifactsDir, skipFixtures = false, injectFailureAt = null } = {}) { // 创建完整隔离运行会话
  const sessionId = runId || `mrp2001-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`; // 构造唯一会话 ID
  const tmpHome = path.join(REAL_TMP_DIR, `paseo-${sessionId}-home`); // 临时隔离 PASEO_HOME
  const tmpRepos = path.join(REAL_TMP_DIR, `paseo-${sessionId}-repos`); // 临时 Git 仓库与 bare 远端目录
  const tmpProfilesRoot = path.join(REAL_TMP_DIR, `paseo-${sessionId}-profiles`); // 临时 Chrome Profile 根目录
  const wsBaseDir = path.join(tmpHome, "multi-workspaces"); // 隔离多仓工作区落盘根
  const u4Before = captureRealHomeSnapshot(); // 启动前只读采集真实 ~/.paseo 基线
  const port = await probeFreePort(16800, 16950); // 探测空闲本地端口

  const state = { // 统一托管本会话所有需回收资源句柄
    sessionId, // 会话唯一 ID
    port, // 临时 daemon 端口
    wsUrl: `ws://127.0.0.1:${port}/ws`, // 临时 daemon WS 地址
    tmpHome, // 隔离 HOME 路径
    tmpRepos, // 隔离仓库路径
    tmpProfilesRoot, // 隔离浏览器 profile 根目录
    wsBaseDir, // 隔离多仓工作区目录
    u4Before, // 启动前真实 ~/.paseo 快照
    u4Gate: null, // U4 进程环境校验结果
    daemonStarted: false, // 标记是否已进入 daemon 启动阶段
    daemonPid: null, // 临时 daemon 精确 PID
    client: null, // DaemonClient 实例
    browsers: [], // 已打开的 Playwright BrowserContext 集合
    traces: [], // 活跃 tracing 的 { context, tracePath } 列表
    uniqueTokens: [sessionId, tmpHome, tmpRepos], // 用于清理后真实 ~/.paseo 零污染扫描的唯一标识
    projectIds: [], // 本次隔离实例注册的 projectId 列表
    fixtures: null, // 三仓与多仓工作区夹具句柄
  }; // 结束会话状态初始化

  const stopAndClean = async () => { // 定义幂等 finally 全清理闭包（严禁调用 archive/worktree remove/git clean/reset）
    const cleanup = { // 结构化清理凭证，写入 report.json 与 manifest.json
      executed: true, // 已执行清理
      tracesSaved: [], // 已落盘的登录后 trace 列表
      browsersClosed: 0, // 关闭的浏览器上下文数量
      clientClosed: false, // DaemonClient 是否关闭
      daemonStopAttempted: false, // 是否尝试停止 daemon
      daemonPid: state.daemonPid, // 临时 daemon PID
      daemonPidExited: null, // PID 退出核实态
      portFreed: null, // 端口重绑核实态
      tmpHomeRemoved: null, // 临时 home 删除核实态
      tmpReposRemoved: null, // 临时 repos 删除核实态
      tmpProfilesRemoved: null, // 临时 Chrome profile 删除核实态
      u4PostCleanup: null, // 清理后真实 ~/.paseo 零污染复核结果
      forbiddenCleanupCommandsInvoked: false, // 明确记录零调用 archive/worktree remove/git clean/reset
    }; // 结束清理凭证初始化

    for (const t of state.traces.splice(0)) { // 先优雅收口已开启的登录后 trace
      try { // 停止追踪并落盘 zip
        await t.context.tracing.stop({ path: t.tracePath }); // 写入 trace 文件
        cleanup.tracesSaved.push(t.tracePath); // 登记 trace 产物
      } catch { // 上下文已提前关闭时忽略
        // 忽略重复停止异常
      } // 结束单 trace 收口
    } // 结束 trace 遍历

    for (const ctx of state.browsers.splice(0)) { // 关闭所有 Chrome PersistentContext
      try { // 改动原因：关闭前先解除 page 级 routeWebSocket/route 拦截并加超时保护，避免多 Context（如 TC-40 coldB 屏障）触发 Playwright ctx.close() 永久挂起；业务背景：消除 TC-40 清理阶段 hang；影响范围：mrp2001-harness.mjs stopAndClean
        for (const p of ctx.pages()) { // 逐页解除全部路由监听防关闭阻塞
          await Promise.race([ // 限时解除页面路由
            p.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {}), // 强制卸下 routeWebSocket 拦截器
            new Promise((r) => setTimeout(r, 2000)), // 2s 兜底不阻塞清理
          ]); // 结束单页路由卸载
        } // 结束全部页面路由卸载
        await Promise.race([ // 限时关闭持久化浏览器上下文
          ctx.close(), // 正常释放页面与浏览器进程
          new Promise((_, rej) => setTimeout(() => rej(new Error("ctx.close timeout 10s")), 10_000)), // 10s 超时防止进程永久挂起
        ]); // 结束浏览器关闭
        cleanup.browsersClosed += 1; // 累加关闭计数
      } catch { // 已关闭或超时时容错继续执行后续 daemon 与临时目录清理
        // 忽略关闭异常
      } // 结束单浏览器关闭
    } // 结束浏览器遍历

    if (state.client) { // 关闭 DaemonClient 连接
      try { await state.client.close(); } catch {} // 容错关闭 WS
      state.client = null; // 置空引用
      cleanup.clientClosed = true; // 标记已关闭
    } // 结束客户端关闭

    if (state.daemonStarted) { // 若启动过隔离 daemon 则立即停服并验证 PID + 端口释放
      cleanup.daemonStopAttempted = true; // 记录尝试停服
      try { // 通过 --home 精准停止临时 daemon，绝不影响宿主 daemon
        execSafe("paseo", ["--home", tmpHome, "daemon", "stop"], { cwd: REAL_TMP_DIR, timeout: 15_000 }); // 优雅停服
      } catch { // 若 CLI 停服失败且拿到精确 PID，尝试定向 SIGTERM 仅杀临时进程
        if (Number.isInteger(state.daemonPid) && state.daemonPid > 0) { // 核对有效 PID
          try { process.kill(state.daemonPid, "SIGTERM"); } catch {} // 定向温和终止
        } // 结束 PID 兜底
      } // 结束停服尝试

      const dl = Date.now() + 8000; // 最长等待 8s 确认 PID 退出与端口释放
      let pidExited = isPidExited(state.daemonPid); // 初次探测 PID
      let portFreed = await isPortAvailable(port); // 初次探测端口
      while (Date.now() < dl && (!pidExited || !portFreed)) { // 轮询直至双条件成立
        await new Promise((r) => setTimeout(r, 150)); // 150ms 间隔复检
        pidExited = isPidExited(state.daemonPid); // 复检 PID
        portFreed = await isPortAvailable(port); // 复检端口
      } // 结束等待循环
      cleanup.daemonPidExited = pidExited; // 落盘 PID 退出结论
      cleanup.portFreed = portFreed; // 落盘端口可重绑结论
    } else { // 未启动过 daemon 时标记无需停服且端口空闲
      cleanup.daemonPidExited = true; // 无进程残留
      cleanup.portFreed = await isPortAvailable(port); // 复核端口可用
    } // 结束 daemon 清理

    cleanup.tmpProfilesRemoved = safeRmTmp(tmpProfilesRoot).removed; // 删除 Chrome profile 临时目录
    cleanup.tmpReposRemoved = safeRmTmp(tmpRepos).removed; // 删除临时 Git 仓库与 bare 远端
    cleanup.tmpHomeRemoved = safeRmTmp(tmpHome).removed; // 删除临时 PASEO_HOME（含 worktree 聚合目录）

    cleanup.u4PostCleanup = verifyRealHomeUnpolluted({ // 清理后只读复核真实 ~/.paseo 零污染
      beforeSnapshot: u4Before, // 启动前基线快照
      uniqueTokens: [...new Set([...state.uniqueTokens, ...state.projectIds])], // 全部运行唯一标识
      phaseLabel: "postCleanup", // 清理后阶段标识
    }); // 结束 U4 复核
    return cleanup; // 返回完整清理凭证
  }; // 结束 stopAndClean

  try { // 启动隔离 daemon 并执行 U4 硬门槛与基础三仓夹具初始化
    fs.mkdirSync(path.join(tmpHome, "plugin-settings", "paseo-multi-repo"), { recursive: true }); // 创建插件配置目录
    fs.mkdirSync(wsBaseDir, { recursive: true }); // 创建隔离多仓工作区根目录
    fs.mkdirSync(tmpProfilesRoot, { recursive: true }); // 创建隔离浏览器 profile 根目录
    fs.writeFileSync( // 写入隔离 daemon 配置（无密码、关闭 relay、仅加载被测插件）
      path.join(tmpHome, "config.json"), // 目标配置文件
      JSON.stringify({ // 隔离配置对象
        version: 1, // 配置版本
        daemon: { listen: `127.0.0.1:${port}`, cors: { allowedOrigins: [PASEO_APP_URL] }, relay: { enabled: false } }, // 仅监听隔离回环端口
        app: { baseUrl: PASEO_APP_URL }, // Paseo Web 地址
        agents: { // 改动原因：在隔离 daemon 配置中禁用本机未启用的 provider，确保新建会话解析命中实证可用的 codex provider；业务背景：修复 TC-39 误选本机禁用的 claude 导致创建挂起；影响范围：mrp2001 隔离测试 daemon
          providers: { // 仅禁用非 codex provider
            claude: { enabled: false }, // 禁用未配置凭据的 claude
            opencode: { enabled: false }, // 禁用 opencode
            copilot: { enabled: false }, // 禁用 copilot
            muse: { enabled: false }, // 禁用 muse
          }, // 结束 providers 配置
        }, // 结束 agents 配置
        pluginsEnabled: true, // 开启插件系统
        plugins: { "paseo-multi-repo": { source: "directory", path: PLUGIN_ROOT_DIR, enabled: true } }, // 仅加载当前 worktree 被测插件
      }, null, 2), // 格式化 JSON
      "utf8", // UTF-8 编码
    ); // 结束 config.json 写入
    fs.writeFileSync( // 写入插件隔离配置，指向临时多仓工作区根
      path.join(tmpHome, "plugin-settings", "paseo-multi-repo", "settings.json"), // 目标插件配置
      JSON.stringify({ version: 1, values: { workspaceBaseDir: wsBaseDir, repositorySets: [] } }, null, 2), // 空仓库组基线
      "utf8", // UTF-8 编码
    ); // 结束 settings.json 写入

    state.daemonStarted = true; // 先置位保证半途失败也能进清理
    execSafe("paseo", ["daemon", "start", "--home", tmpHome, "--timeout", "30"], { cwd: REAL_TMP_DIR, timeout: 35_000 }); // 启动隔离临时 daemon

    const readyDl = Date.now() + 15_000; // 最长等待 15s 让插件进入 running
    let pluginRunning = false; // 插件就绪标记
    while (Date.now() < readyDl) { // 轮询 plugin ls 等待就绪
      try { // 查询插件状态
        const out = execSafe("paseo", ["--home", tmpHome, "plugin", "ls"], { cwd: REAL_TMP_DIR, timeout: 8000 }); // 执行隔离 plugin ls
        if (/paseo-multi-repo\s+running\s+yes/i.test(out)) { pluginRunning = true; break; } // 命中 running yes 即就绪
      } catch { // 瞬态未就绪重试
        // 继续等待
      } // 结束单次探测
      await new Promise((r) => setTimeout(r, 300)); // 300ms 间隔重试
    } // 结束就绪等待
    if (!pluginRunning) throw new Error("隔离 daemon 启动后 paseo-multi-repo 未进入 running 状态"); // 未就绪直接报错

    state.u4Gate = assertPluginIsolatedHomeOrAbort({ // 注册前硬门槛：核验临时插件进程 PASEO_HOME 严格等于 tmpHome
      tmpPaseoHome: tmpHome, // 期望隔离 HOME
      daemonPort: String(port), // 隔离端口
      pluginRootDir: PLUGIN_ROOT_DIR, // 被测插件目录
      execSafe, // 安全命令执行器
    }); // 结束 U4 硬门槛校验
    state.daemonPid = state.u4Gate.daemonPid ?? null; // 保存精确临时 daemon PID 供 finally 验证退出

    state.client = new DaemonClient({ // 连接隔离 daemon 的真实控制客户端
      url: state.wsUrl, // 隔离 WS 地址
      clientId: crypto.randomUUID(), // 唯一客户端 ID
      clientType: "cli", // CLI 控制角色
      connectTimeoutMs: 8000, // 连接超时 8s
      reconnect: { enabled: false }, // 禁用自动重连避免清理竞态
    }); // 结束客户端构造
    await state.client.connect(); // 建立真实 WS 连接

    if (injectFailureAt === "seed_partial") { // 支持 TC-MRP2001-42 注入「daemon 已开但 seed 半途失败」控制流故障
      const repoA = path.join(tmpRepos, "partial-api"); // 创建单个半成品仓
      createGitRepoWithBareOrigin(repoA, path.join(tmpRepos, "partial-api.git")); // 初始化仓库
      const pA = JSON.parse(execSafe("paseo", ["--home", tmpHome, "project", "create", repoA, "--json"], { cwd: REAL_TMP_DIR })).projectId; // 注册项目
      state.projectIds.push(pA); // 登记项目 ID
      throw new Error("INJECTED_SEED_PARTIAL_FAILURE"); // 抛出可控注入故障
    } // 结束 seed 半途失败注入

    if (!skipFixtures) { // 默认创建标准三仓（api / web / shared）+ bare 远端 + 多仓工作区
      state.fixtures = await seedThreeRepoWorkspace(state, `MRP2001 ${sessionId}`); // 构造标准三仓夹具
    } // 结束默认夹具创建

    return { state, stopAndClean }; // 返回活跃会话与强清理函数
  } catch (err) { // 构造期任何异常均透出给外层 try/finally，由调用方负责调 stopAndClean
    err.mrpSessionState = state; // 附带状态供外层排查
    err.mrpStopAndClean = stopAndClean; // 附带清理闭包确保不泄漏
    throw err; // 原样上抛错误
  } // 结束构造保护
} // 结束 createIsolatedMrpSession

/** 在给定隔离会话内构造三仓（api / web / shared）+ 本地 bare 远端 + 多仓工作区。 */
export async function seedThreeRepoWorkspace(state, title, suffix = "main") { // 创建真实三仓夹具与工作区
  const groupDir = path.join(state.tmpRepos, `group-${suffix}-${Date.now()}`); // 独立夹具分组目录
  const aliases = ["api", "web", "shared"]; // 固定三仓别名（A=api, B=web, C=shared）
  const repoConfigs = []; // 收集 create_workspace 入参
  const bareByAlias = {}; // 记录各仓本地 bare 远端路径
  const originRepoByAlias = {}; // 记录各仓主仓库路径

  for (const alias of aliases) { // 逐仓初始化真实 Git 仓与本地 bare 远端并注册到隔离 daemon
    const repoDir = path.join(groupDir, alias); // 主仓目录
    const bareDir = path.join(groupDir, `${alias}.git`); // 本地 bare 远端目录
    createGitRepoWithBareOrigin(repoDir, bareDir); // 初始化 main 并推至 origin
    const proj = JSON.parse(execSafe("paseo", ["--home", state.tmpHome, "project", "create", repoDir, "--json"], { cwd: REAL_TMP_DIR })); // 注册隔离项目
    state.projectIds.push(proj.projectId); // 记录已注册 projectId 供零污染审计
    bareByAlias[alias] = bareDir; // 保存 bare 路径
    originRepoByAlias[alias] = repoDir; // 保存源仓路径
    repoConfigs.push({ // 组装 create_workspace 仓绑定项
      projectId: proj.projectId, // 项目 ID
      repoRoot: repoDir, // 主仓路径
      alias, // 仓别名
      baseBranch: "main", // 初始对比基准分支
      branch: `feat/${state.sessionId.slice(-8)}-${suffix}-${alias}`, // 唯一特性分支名
    }); // 结束单仓配置
  } // 结束三仓遍历

  const ws = await state.client.invokePluginRpc("paseo-multi-repo", "multi_repo.create_workspace", { // 经真实插件 RPC 创建多仓工作区
    title, // 工作区标题
    slug: `mrp-${suffix}-${Date.now().toString(36)}`, // 唯一短 slug
    repos: repoConfigs, // 三仓绑定列表
  }); // 结束工作区创建

  const reposByAlias = {}; // 按别名索引 worktreePath / repoId / bareDir / branch
  for (const r of ws.meta.repos) { // 推送各子仓初始特性分支到 origin，使初始 HEAD 为「已推送」基线
    execSafe("git", ["push", "-u", "origin", r.branch], { cwd: r.worktreePath, env: DETERMINISTIC_GIT_ENV }); // 建立 upstream 且 ahead=0
    reposByAlias[r.alias] = { // 组装易用仓描述符
      repoId: r.id, // 子仓 ID
      alias: r.alias, // 子仓别名
      branch: r.branch, // 工作分支名
      baseBranch: r.baseBranch, // 当前基准分支
      worktreePath: r.worktreePath, // 真实 worktree 目录
      repoRoot: originRepoByAlias[r.alias], // 源主仓路径
      bareDir: bareByAlias[r.alias], // 本地 bare 远端路径
    }; // 结束单仓描述符
  } // 结束分支初始化

  return { // 返回完整三仓夹具描述符
    workspaceId: ws.workspaceId, // 多仓工作区 ID
    title, // 工作区标题
    rootDir: ws.meta.rootDir, // 聚合根目录
    meta: ws.meta, // 初始元数据
    repos: reposByAlias, // 按别名映射的三仓描述符
  }; // 结束返回
} // 结束 seedThreeRepoWorkspace

/**
 * 为 Playwright 页面挂载被动 WS 观测器与测试侧请求/响应屏障（QA-07 接缝 2）。
 * 支持：记录全部 `multi_repo.*` 出入站明文帧、按方法名持住下一次出站请求或入站响应并在条件满足时原样放行。
 */
export async function attachWsObserver(page) { // 挂载明文 WS 观察与可控请求/响应屏障
  const outgoing = []; // 记录全部 multi_repo 出站请求
  const incoming = []; // 记录全部 multi_repo 入站响应与推送事件
  const watchEvents = []; // 专门记录 watch_summary 推送事件（含 metaFingerprint）
  const outBarriers = []; // 待触发的出站请求屏障队列：{ method, holdMs?, releasePromise?, onHeld? }
  const inBarriers = []; // 待触发的入站响应屏障队列：{ method, requestId?, releasePromise?, onHeld? }
  const reqMetaByReqId = new Map(); // 改动原因：记录 requestId 到 { method, input } 的完整映射以支持按动作与路径精确匹配入站 RPC 响应；业务背景：修复 R2-E1/R2-E2 竞态断言抢跑；影响范围：attachWsObserver 与 TC-33/TC-38

  await page.routeWebSocket(/\/ws/, (wsRoute) => { // 拦截 Paseo WS 连接但不篡改业务载荷
    const server = wsRoute.connectToServer(); // 建立真实后端 WS 通道
    wsRoute.onMessage((msg) => { // 监听浏览器 -> daemon 出站帧
      const text = typeof msg === "string" ? msg : msg.toString("utf8"); // 解码明文 UTF-8 帧
      const ts = performance.now(); // 单调高精度时间戳
      let parsed = null; // 尝试解析 JSON
      try { parsed = JSON.parse(text); } catch {} // 非 JSON 二进制前缀帧安全跳过
      const inner = parsed?.message; // 提取 Paseo session 内层消息
      if (inner?.pluginId === "paseo-multi-repo" && typeof inner?.method === "string") { // 命中被测插件 RPC/订阅请求
        if (inner.requestId) reqMetaByReqId.set(inner.requestId, { method: inner.method, input: inner.input ?? null }); // 改动原因：同步保存出站请求 input 供入站响应精准按 action/path/repoId 匹配；业务背景：消除 TC-33/TC-38 响应误配与抢跑；影响范围：attachWsObserver 出站监听
        const entry = { ts, type: inner.type, method: inner.method, requestId: inner.requestId ?? null, input: inner.input ?? null }; // 结构化出站记录
        outgoing.push(entry); // 写入出站观察日志

        const idx = outBarriers.findIndex((b) => !b.triggered && b.method === inner.method && (!b.predicate || b.predicate(entry))); // 严格同时匹配方法名与可选谓词，防止误拦截同方法其他动作
        if (idx >= 0) { // 命中出站屏障：先持住帧，待外部释放后再原样转发
          const barrier = outBarriers[idx]; // 取出屏障对象
          barrier.triggered = true; // 标记单次命中
          barrier.heldAt = ts; // 记录持住时间点
          barrier.entry = entry; // 保存命中请求元数据
          if (typeof barrier.onHeld === "function") barrier.onHeld(entry); // 通知测试侧请求已被持住
          const release = barrier.releasePromise // 优先使用外部手动释放 Promise，否则按 holdMs 延时
            ? barrier.releasePromise // 等待测试侧显式释放
            : new Promise((r) => setTimeout(r, barrier.holdMs ?? 250)); // 定时持住
          void release.then(() => { // 释放后一字不改原样透传原始帧
            barrier.releasedAt = performance.now(); // 记录释放时间戳
            try { server.send(msg); } catch {} // 改动原因：WS 已关闭时容错，防未捕获异常打断清理；业务背景：TC-40 屏障关闭保护；影响范围：attachWsObserver
          }); // 结束延迟放行
          return; // 阻断默认同步转发
        } // 结束出站屏障处理
      } // 结束插件出站判定
      server.send(msg); // 未命中屏障则立即原样转发
    }); // 结束出站监听

    server.onMessage((msg) => { // 监听 daemon -> 浏览器入站帧
      const text = typeof msg === "string" ? msg : msg.toString("utf8"); // 解码明文帧
      const ts = performance.now(); // 单调时间戳
      let parsed = null; // 尝试解析 JSON
      try { parsed = JSON.parse(text); } catch {} // 带二进制头的大帧安全跳过
      const inner = parsed?.message; // 提取内层消息
      if (inner?.type === "plugin.rpc.invoke.response") { // 插件 RPC 响应帧
        const reqId = inner.payload?.requestId ?? null; // 读取请求 ID
        const reqMeta = reqId ? reqMetaByReqId.get(reqId) ?? null : null; // 改动原因：反查完整请求元数据（含 method 与 input）；业务背景：支持 waitForResponse 按具体动作精确等待；影响范围：attachWsObserver 入站监听
        const method = reqMeta?.method ?? null; // 改动原因：从元数据提取 RPC 方法名保持原有过滤语义；业务背景：R2-E1/R2-E2；影响范围：attachWsObserver 入站监听
        if (method) { // 仅记录本插件响应
          const entry = { ts, type: inner.type, method, requestId: reqId, input: reqMeta?.input ?? null, ok: !inner.payload?.error, error: inner.payload?.error ?? null, output: inner.payload?.output ?? null }; // 改动原因：在入站响应记录中透传请求 input；业务背景：供 TC-33/TC-38 校验目标动作 RPC 完成；影响范围：wsObserver.incoming 与 waitForResponse
          incoming.push(entry); // 写入入站观察日志
          const idx = inBarriers.findIndex((b) => !b.triggered && b.method === method); // 检查是否命中入站响应屏障（如冷启动 hold get_workspace_summary）
          if (idx >= 0) { // 命中入站屏障：持住响应直至外部释放后再原样交付浏览器
            const barrier = inBarriers[idx]; // 取出屏障
            barrier.triggered = true; // 标记命中
            barrier.heldAt = ts; // 记录持住时间
            if (typeof barrier.onHeld === "function") barrier.onHeld(entry); // 通知外部响应已到达并持住
            const release = barrier.releasePromise || new Promise((r) => setTimeout(r, barrier.holdMs ?? 250)); // 获取释放信号
            void release.then(() => { // 释放后原样发送给浏览器
              barrier.releasedAt = performance.now(); // 记录放行时间
              try { wsRoute.send(msg); } catch {} // 改动原因：WS 已关闭时容错，防释放瞬间报错；业务背景：TC-40 冷启动入站屏障保护；影响范围：attachWsObserver
            }); // 结束放行
            return; // 阻断默认立即下发
          } // 结束入站屏障
        } // 结束本插件响应处理
      } else if (inner?.type === "plugin.rpc.event" && inner.payload?.event && typeof inner.payload.event.workspaceId === "string") { // watch_summary 实时推送帧
        const ev = inner.payload.event; // 提取摘要事件
        const record = { // 构造脱敏事件快照
          ts, // 收到时间戳
          subscriptionId: inner.payload.subscriptionId ?? null, // 订阅 ID
          workspaceId: ev.workspaceId, // 工作区 ID
          metaFingerprint: ev.metaFingerprint ?? null, // 元数据指纹
          repoFingerprints: Object.fromEntries((ev.repos ?? []).map((r) => [r.repoId, r.fingerprint])), // 各仓 Git 指纹映射
          repoIds: (ev.repos ?? []).map((r) => r.repoId).sort(), // 仓 ID 集合
          raw: ev, // 保留内存事件供同进程断言
        }; // 结束事件快照
        incoming.push({ ts, type: inner.type, method: "multi_repo.watch_summary", event: record }); // 登记总入站日志
        watchEvents.push(record); // 登记推送事件队列
      } // 结束推送处理
      wsRoute.send(msg); // 原样送回浏览器
    }); // 结束入站监听
  }); // 结束 routeWebSocket 挂载

  return { // 返回可控观察与屏障句柄
    outgoing, // 出站记录数组
    incoming, // 入站记录数组
    watchEvents, // 实时 watch_summary 事件数组
    /** 持住下一次匹配 method 的出站 RPC，返回 { heldPromise, release } 手动控制屏障。 */
    armOutgoingBarrier(method, opts = {}) { // 装载手动或定时出站请求屏障
      let resolveHeld; // 触发持住信号
      let resolveRelease; // 触发放行信号
      const heldPromise = new Promise((r) => { resolveHeld = r; }); // 等待请求到达屏障
      const releasePromise = opts.holdMs ? null : new Promise((r) => { resolveRelease = r; }); // 手动释放 Promise
      const barrier = { // 构造屏障描述符
        method, // 目标 RPC 方法名
        predicate: opts.predicate, // 可选额外谓词
        holdMs: opts.holdMs, // 可选定时持住毫秒
        releasePromise, // 手动释放句柄
        triggered: false, // 触发态
        heldAt: null, // 持住时刻
        releasedAt: null, // 放行时刻
        onHeld: (entry) => resolveHeld(entry), // 命中时通知外部
      }; // 结束描述符
      outBarriers.push(barrier); // 压入出站屏障队
      return { heldPromise, release: () => resolveRelease?.(), barrier }; // 返回控制柄
    }, // 结束 armOutgoingBarrier
    /** 持住下一次匹配 method 的入站 RPC 响应（用于冷启动 F0 先于 summary 回填）。 */
    armIncomingResponseBarrier(method) { // 装载入站响应屏障
      let resolveHeld; // 持住信号
      let resolveRelease; // 释放信号
      const heldPromise = new Promise((r) => { resolveHeld = r; }); // 响应被持住 Promise
      const releasePromise = new Promise((r) => { resolveRelease = r; }); // 手动释放 Promise
      const barrier = { method, releasePromise, triggered: false, heldAt: null, releasedAt: null, onHeld: (e) => resolveHeld(e) }; // 构造屏障
      inBarriers.push(barrier); // 压入入站屏障队
      return { heldPromise, release: () => resolveRelease(), barrier }; // 返回控制柄
    }, // 结束 armIncomingResponseBarrier
    /** 等待满足条件的 watch_summary 事件到达。 */
    async waitForWatchEvent(predicate, timeoutMs = 6000, fromIndex = 0) { // 事件等待辅助
      const dl = performance.now() + timeoutMs; // 截止时间
      while (performance.now() < dl) { // 轮询内存队列（零外部 IO）
        for (let i = fromIndex; i < watchEvents.length; i++) { // 从指定下标向后扫描
          if (predicate(watchEvents[i])) return watchEvents[i]; // 命中立即返回
        } // 结束扫描
        await new Promise((r) => setTimeout(r, 10)); // 10ms 轻量让步
      } // 结束等待
      throw new Error(`waitForWatchEvent timeout after ${timeoutMs}ms (total=${watchEvents.length}, from=${fromIndex})`); // 超时报错
    }, // 结束 waitForWatchEvent
    /** 等待满足条件的出站 RPC 发出。 */
    async waitForOutgoing(predicate, timeoutMs = 6000, fromIndex = 0) { // 出站请求等待辅助
      const dl = performance.now() + timeoutMs; // 截止时间
      while (performance.now() < dl) { // 扫描出站日志
        for (let i = fromIndex; i < outgoing.length; i++) { // 从起点遍历
          if (predicate(outgoing[i])) return outgoing[i]; // 命中返回
        } // 结束遍历
        await new Promise((r) => setTimeout(r, 10)); // 10ms 让步
      } // 结束等待
      throw new Error(`waitForOutgoing timeout after ${timeoutMs}ms (total=${outgoing.length}, from=${fromIndex})`); // 超时报错
    }, // 结束 waitForOutgoing
    /** 等待满足条件的入站 RPC 响应返回（支持可选 predicate 按请求 input/响应内容精确匹配）。 */
    async waitForResponse(method, timeoutMs = 6000, fromIndex = 0, predicate = null) { // 改动原因：扩展可选 predicate 参数以精准等待指定 action/path/repoId 的 RPC 响应；业务背景：修复 R2-E1/R2-E2 竞态；影响范围：TC-33/TC-38 且兼容既有调用方
      const dl = performance.now() + timeoutMs; // 截止时间
      while (performance.now() < dl) { // 扫描入站日志
        for (let i = fromIndex; i < incoming.length; i++) { // 从起点遍历
          const item = incoming[i]; // 读取条目
          if (item.type === "plugin.rpc.invoke.response" && item.method === method && (!predicate || predicate(item))) return item; // 改动原因：叠加可选谓词精确命中目标 RPC 响应；业务背景：防止误匹配其它并发 RPC；影响范围：waitForResponse
        } // 结束遍历
        await new Promise((r) => setTimeout(r, 10)); // 10ms 让步
      } // 结束等待
      throw new Error(`waitForResponse(${method}) timeout after ${timeoutMs}ms`); // 超时报错
    }, // 结束 waitForResponse
  }; // 结束观察句柄返回
} // 结束 attachWsObserver

/** 尝试按优先级点击首个可见元素。 */
export async function clickFirstVisible(page, factories, timeoutMs = 5000) { // 多候选定位点击器
  const dl = Date.now() + timeoutMs; // 计算超时截止点
  while (Date.now() < dl) { // 循环探测可见候选
    for (const make of factories) { // 遍历候选定位器工厂
      const loc = make(page).first(); // 取首个匹配元素
      if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) { // 确认存在且可见
        await loc.click({ timeout: 3000 }); // 执行点击
        return true; // 点击成功立即返回
      } // 结束可见判定
    } // 结束候选遍历
    await page.waitForTimeout(120); // 120ms 间隔重试
  } // 结束轮询
  return false; // 超时未命中
} // 结束 clickFirstVisible

/**
 * 改动原因：封装带瞬态网络错误有限重试的页面导航辅助（最多重试 2 次并记录重试计数，绝不掩盖非网络错误）。
 * 业务背景：修复 R2-E1 中全新 Chrome 首次访问 https://app.paseo.sh/ 偶发 net::ERR_CONNECTION_CLOSED / ERR_NETWORK_CHANGED 抖动。
 * 影响范围：openConnectedBrowser 打开 Paseo Web 应用入口。
 */
async function gotoAppWithTransientRetry(page, url, options = {}, maxRetries = 2) { // 定义带瞬态断连重试的导航函数
  const transientNetErrRe = /ERR_CONNECTION_CLOSED|ERR_NETWORK_CHANGED|ERR_CONNECTION_RESET|ERR_TIMED_OUT|ERR_SOCKET_NOT_CONNECTED/i; // 仅匹配明确瞬态网络断连错误，不吞业务或证书异常
  let retryCount = 0; // 记录实际触发的重试次数
  for (let attempt = 0; attempt <= maxRetries; attempt++) { // 首次尝试 + 最多 maxRetries 次重试
    try { // 发起 Playwright 页面导航
      const response = await page.goto(url, options); // 执行真实导航
      return { response, retryCount }; // 返回导航响应与重试计数
    } catch (err) { // 捕获导航异常并判定是否属瞬态断连
      const msg = String(err?.message || err || ""); // 提取错误摘要用于正则判定
      if (attempt >= maxRetries || !transientNetErrRe.test(msg)) { // 重试耗尽或非瞬态网络错误立即原样上抛
        throw err; // 保留原始错误不掩盖
      } // 结束不可重试分支
      retryCount += 1; // 递增瞬态重试计数
      console.warn(`[mrp2001-harness] transient page.goto error (${retryCount}/${maxRetries}): ${sanitizeEvidenceText(msg).slice(0, 180)}`); // 记录脱敏重试日志便于审计
      await page.waitForTimeout(800 * retryCount); // 线性退避短暂等待后重试建连
    } // 结束异常处理
  } // 结束重试循环
  return { response: null, retryCount }; // 理论不可达兜底返回
} // 结束 gotoAppWithTransientRetry

/**
 * 打开一个连接至隔离 daemon 的真实 Chrome 上下文（支持指定视口、WS 观察器与登录后 trace）。
 * 安全红线：仅在登录进入主界面后才启动 Playwright tracing，确保 trace 零凭据。
 */
export async function openConnectedBrowser({
  state, // 隔离会话状态
  viewportKey = "1280x800", // 视口键（1280x800 | 390x844）
  profileName = "main", // 独立 Chrome profile 子目录名（供 A/B 双端与冷启动隔离）
  tracePath = null, // 可选登录后 trace 落盘路径
  beforeConnectWsHook = null, // 可选：在页面加载前对 wsObserver 挂载冷启动屏障
}) { // 打开真实 Chrome 并直连隔离 daemon
  const vp = VIEWPORT_PRESETS[viewportKey] || VIEWPORT_PRESETS["1280x800"]; // 解析目标视口尺寸
  const profileDir = path.join(state.tmpProfilesRoot, `${profileName}-${Date.now().toString(36)}`); // 独占临时 profile 目录
  fs.mkdirSync(profileDir, { recursive: true }); // 创建 profile 目录

  const context = await chromium.launchPersistentContext(profileDir, { // 启动真实 Chrome
    executablePath: CHROME_EXECUTABLE, // 强制使用本机真实 Google Chrome
    headless: process.env.PASEO_E2E_HEADED === "1" ? false : true, // 默认无头支持环境变量有头调试
    viewport: { width: vp.width, height: vp.height }, // 固定目标视口尺寸
    args: ["--disable-features=LocalNetworkAccessChecks", "--allow-insecure-localhost"], // 允许 HTTPS 应用直连 127.0.0.1 隔离端口
  }); // 结束浏览器启动
  state.browsers.push(context); // 登记上下文供 finally 必关

  const page = context.pages()[0] || (await context.newPage()); // 获取初始页面
  const consoleErrors = []; // 采集控制台错误（脱敏）
  const pageErrors = []; // 采集未捕获页面异常（脱敏）
  page.on("console", (msg) => { // 监听控制台 error 级消息
    if (msg.type() === "error") consoleErrors.push(sanitizeEvidenceText(msg.text()).slice(0, 400)); // 脱敏并截断记录
  }); // 结束 console 监听
  page.on("pageerror", (err) => { // 监听页面未捕获异常
    pageErrors.push(sanitizeEvidenceText(String(err?.message || err)).slice(0, 400)); // 脱敏记录
  }); // 结束 pageerror 监听

  const wsObserver = await attachWsObserver(page); // 先挂 WS 观察器再加载页面，确保捕获完整初始化帧
  if (typeof beforeConnectWsHook === "function") { // 允许冷启动测试提前挂载响应屏障
    beforeConnectWsHook(wsObserver); // 执行外部回调
  } // 结束前置回调

  const { retryCount: gotoRetryCount } = await gotoAppWithTransientRetry(page, PASEO_APP_URL, { waitUntil: "domcontentloaded", timeout: 45_000 }, 2); // 改动原因：对 https://app.paseo.sh/ 首次建连偶发 ERR_CONNECTION_CLOSED/ERR_NETWORK_CHANGED 做最多 2 次有限重试并记录次数；业务背景：修复 R2-E1 瞬时网络抖动；影响范围：openConnectedBrowser
  state.gotoRetryCount = (state.gotoRetryCount ?? 0) + gotoRetryCount; // 改动原因：累计记录会话内页面导航瞬态重试计数供审计追踪；业务背景：R2-E1 透明观测要求；影响范围：state 诊断字段
  await page.getByText("直接连接", { exact: false }).waitFor({ timeout: 25_000 }); // 等待欢迎页直连入口
  await page.getByText("直接连接", { exact: false }).click(); // 展开直连表单
  await page.locator('input[aria-label="Host"], input[type="url"]').first().fill("127.0.0.1"); // 填入回环主机
  await page.locator('input[aria-label="端口"]').first().fill(String(state.port)); // 填入隔离端口
  await page.getByText("连接", { exact: true }).click(); // 提交无密码隔离直连
  await page.waitForFunction(() => !window.location.pathname.includes("/welcome"), null, { timeout: 25_000 }); // 等待离开欢迎页进入主界面
  await page.waitForTimeout(800); // 等待初始工作区列表与插件 bundle 挂载稳定

  if (tracePath) { // 严格在登录完成后才启动 trace（04-test-plan.md §7 安全红线）
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false }); // 开启登录后追踪
    state.traces.push({ context, tracePath }); // 登记供 finally 优雅落盘
  } // 结束 trace 启动

  return { context, page, wsObserver, consoleErrors, pageErrors, viewport: vp, viewportKey, gotoRetryCount }; // 改动原因：在返回句柄中透出 gotoRetryCount 便于调用方核验网络重试次数；业务背景：R2-E1 审计要求；影响范围：openConnectedBrowser 返回值
} // 结束 openConnectedBrowser

/**
 * 切换侧栏到 `Workspaces (Multi-Repo)` 并打开指定多仓工作区的 Changes / Diff 面板（兼容 1280×800 与 390×844 双视口）。
 */
export async function openMultiRepoChangesPanel(page, wsTitle, viewportKey = "1280x800") { // 打开多仓 Changes 面板统一入口
  const isNarrow = VIEWPORT_PRESETS[viewportKey]?.narrow === true; // 判定是否窄屏视口
  const panelReadyLoc = page.locator('[aria-label^="批量提交（"], [aria-label^="Fix comments（"]').first(); // 改动原因：宽/窄屏通用面板就绪锚点（窄屏 <680px 不渲染 ● LIVE）；业务背景：修复 390x844 等待 ● LIVE 误超时；影响范围：openMultiRepoChangesPanel
  if (await panelReadyLoc.isVisible().catch(() => false)) { // 若面板已打开直接复用
    return true; // 面板已在视口中
  } // 结束已开启快速返回

  // 若在 390×844 窄屏，先尝试通过顶部抽屉按钮展开左侧栏；若无法打开再临时加宽切好侧栏视图并立即恢复 390×844
  const openDrawerIfNarrow = async () => { // 窄屏展开侧边栏抽屉辅助
    if (!isNarrow) return; // 宽屏无需展开抽屉
    const rowVisible = await page.locator(`[aria-label="多仓工作区 ${wsTitle}"]`).first().isVisible().catch(() => false); // 检查目标工作区行是否已可见
    if (rowVisible) return; // 已可见则跳过
    await clickFirstVisible(page, [ // 点击移动端顶栏打开侧边栏按钮
      (p) => p.locator('[aria-label*="打开侧边栏" i], [aria-label*="Open sidebar" i], [aria-label*="侧边栏" i], [aria-label*="Sidebar" i]'), // 精确无障碍标签
      (p) => p.locator('header button, [role="banner"] button').first(), // 顶栏首个导航按钮兜底
    ], 2500); // 最多等待 2.5s
    await page.waitForTimeout(350); // 等待抽屉滑出动画
  }; // 结束窄屏抽屉展开辅助

  const ensureSidebarMultiRepoView = async () => { // 确认侧栏已处于 Workspaces (Multi-Repo) 视图
    await openDrawerIfNarrow(); // 窄屏先展开抽屉
    if (await page.locator(`[aria-label="多仓工作区 ${wsTitle}"]`).first().isVisible().catch(() => false)) { // 若已处于多仓侧栏视图直接跳过设置页
      return; // 无需再切视图
    } // 结束快速判断

    let openedSettings = await clickFirstVisible(page, [ // 优先从当前视口打开设置页
      (p) => p.locator('[aria-label*="设置" i], [aria-label*="Settings" i]'), // 设置图标按钮
      (p) => p.locator('a[href*="/settings"]'), // 设置链接
      (p) => p.getByRole("button", { name: /设置|Settings/i }), // 设置文本按钮
    ], 3500); // 最多等 3.5s

    if (!openedSettings && isNarrow) { // 窄屏未能展开抽屉时，先切 URL 进设置页或临时 1280 导航后再恢复 390
      await page.setViewportSize({ width: 1280, height: 800 }); // 临时加宽以访问设置按钮
      await page.waitForTimeout(300); // 等待响应式布局生效
      openedSettings = await clickFirstVisible(page, [ // 点击设置按钮
        (p) => p.locator('[aria-label*="设置" i], [aria-label*="Settings" i]'), // 设置图标
        (p) => p.locator('a[href*="/settings"]'), // 设置链接
      ], 4000); // 等待点击
    } // 结束窄屏设置兜底

    await page.waitForTimeout(500); // 等待设置页渲染
    await clickFirstVisible(page, [ // 进入「侧边栏 / Sidebar」二级页
      (p) => p.getByText(/^侧边栏$|^Sidebar$/i), // 精确标题
      (p) => p.getByText(/侧边栏|Sidebar/i), // 包含标题
    ], 5000); // 最多等 5s
    await page.waitForTimeout(450); // 等待侧边栏设置加载

    const viewTrigger = page.locator('[aria-label^="视图:"], [aria-label^="View:"], [aria-label*="视图"]').first(); // 定位视图下拉框
    if (await viewTrigger.isVisible().catch(() => false)) { // 下拉可见时展开选项
      const expanded = await viewTrigger.getAttribute("aria-expanded").catch(() => null); // 检查展开态
      if (expanded !== "true") { // 未展开则点击展开
        await viewTrigger.click(); // 展开下拉菜单
        await page.waitForTimeout(350); // 等待菜单渲染
      } // 结束展开
    } // 结束触发器判断

    await clickFirstVisible(page, [ // 选择新版多仓侧栏视图
      (p) => p.getByText("Workspaces (Multi-Repo)", { exact: true }), // 精确匹配
      (p) => p.getByText("Workspaces (Multi-Repo)", { exact: false }), // 包含匹配
    ], 5000); // 最多等 5s
    await page.waitForTimeout(500); // 等待视图生效

    for (let i = 0; i < 3; i++) { // 退出设置页返回主界面
      if (!page.url().includes("/settings")) break; // 已离开设置页则停止
      const closed = await clickFirstVisible(page, [ // 点击返回/关闭设置
        (p) => p.getByText(/^返回$|^Back$/i), // 返回按钮
        (p) => p.locator('[aria-label*="关闭设置" i], [aria-label*="Close Settings" i]'), // 关闭设置按钮
      ], 2000); // 等待 2s
      if (!closed) await page.keyboard.press("Escape").catch(() => {}); // 兜底按 Escape
      await page.waitForTimeout(400); // 等待返回动画
    } // 结束退出设置
  }; // 结束侧栏切换辅助

  await ensureSidebarMultiRepoView(); // 确保已切到多仓侧栏视图

  // 通过 L1 多仓工作区行操作菜单点击「聚焦多仓 Diff 面板」（窄屏在抽屉不可 hover 时临时借助宽屏打开后再还原 390×844）
  let row = page.locator(`[aria-label="多仓工作区 ${wsTitle}"]`).first(); // 定位目标 L1 工作区行
  if (!(await row.isVisible().catch(() => false))) { // 若行暂不可见则先展开抽屉或暂扩宽定位
    await openDrawerIfNarrow(); // 窄屏展开抽屉
    if (!(await row.isVisible().catch(() => false)) && isNarrow) { // 抽屉仍未露出时暂扩宽打开面板
      await page.setViewportSize({ width: 1280, height: 800 }); // 临时切宽屏以触发侧栏菜单
      await page.waitForTimeout(300); // 等待渲染
    } // 结束兜底
  } // 结束可见性准备

  await row.waitFor({ state: "visible", timeout: 15_000 }); // 等待工作区行可见
  await row.hover().catch(() => {}); // 触发 hover-reveal 显露操作菜单按钮
  await page.waitForTimeout(250); // 等待行尾按钮挂载
  const menuBtn = page.locator(`[aria-label*="${wsTitle}"][aria-label*="操作菜单"]`).first(); // 定位操作菜单按钮
  await menuBtn.waitFor({ state: "visible", timeout: 6000 }); // 等待按钮可见
  await menuBtn.click(); // 打开操作菜单
  await page.waitForTimeout(350); // 等待菜单项渲染
  await page.getByText("聚焦多仓 Diff 面板", { exact: false }).first().click(); // 打开多仓 Diff 面板

  if (isNarrow) { // 严格还原至 390×844 目标窄屏视口并等待响应式断点（<680px）生效
    await page.setViewportSize({ width: 390, height: 844 }); // 恢复精确窄屏视口
    await page.waitForTimeout(500); // 等待 RN onLayout 切换到窄屏单栏/抽屉布局
    if (!(await panelReadyLoc.isVisible().catch(() => false))) { // 若 Paseo compact 端收起了 workspace panel，则点击顶栏 Explorer / Multi-Repo Changes 抽屉入口打开
      await clickFirstVisible(page, [ // 优先点击 Explorer / Changes 抽屉触发器
        (p) => p.locator('[aria-label*="Multi-Repo Changes" i], [aria-label*="打开多仓 Changes" i]'), // 插件面板按钮
        (p) => p.locator('[aria-label*="Explorer" i], [aria-label*="文件浏览器" i], [aria-label*="变更" i], [aria-label*="Changes" i]'), // 宿主右侧抽屉按钮
        (p) => p.getByText("Multi-Repo Changes", { exact: false }), // 面板标题按钮
      ], 4000); // 等待 4s
      await page.waitForTimeout(400); // 等待抽屉展开
    } // 结束 compact 抽屉兜底
  } // 结束窄屏视口还原

  await panelReadyLoc.waitFor({ state: "visible", timeout: 15_000 }); // 确认宽/窄屏面板主操作栏已就绪
  const allPill = page.getByText(/^All \(/, { exact: false }).first(); // 确保仓过滤条在 All 视图以观察全部子仓
  if (await allPill.isVisible().catch(() => false)) { // 可见则点击 All
    await allPill.click().catch(() => {}); // 切回全仓显示
    await page.waitForTimeout(250); // 等待重绘
  } // 结束 All 过滤切换
  return true; // 返回面板就绪
} // 结束 openMultiRepoChangesPanel

/** 测量元素的有效触控热区尺寸与四边 1px 内边缘命中（用于 390×844 窄屏 >=44px NFR 检查）。 */
export async function measureTouchTarget(locator) { // 改动原因：升级触控热区测量增加四边向内 1 CSS px 中点 elementFromPoint 边缘命中检查；业务背景：修复 QA-D05 对齐 04-test-plan.md TC-40 窄屏热区判据；影响范围：TC-MRP2001-40 窄屏热区验收
  await locator.scrollIntoViewIfNeeded().catch(() => {}); // 先滚入可视区避免被裁切
  const box = await locator.boundingBox(); // 读取 CSS 像素边界框
  if (!box) return { ok: false, width: 0, height: 0, edgeHits: 0, edges: [], reason: "element has no bounding box" }; // 不可见判失败
  const edgeCheck = await locator.evaluate((el) => { // 改动原因：在真实浏览器计算四边内缩 1 CSS px 中点的 elementFromPoint 命中率；业务背景：避免按钮被遮挡或负 margin 裁切导致边缘点不中；影响范围：measureTouchTarget
    const rect = el.getBoundingClientRect(); // 读取实时视口几何矩形
    const points = [ // 构造四边中点向内 1 CSS px 采样坐标
      { edge: "top", x: rect.left + rect.width / 2, y: rect.top + 1 }, // 上边内缩 1px 中点
      { edge: "bottom", x: rect.left + rect.width / 2, y: rect.bottom - 1 }, // 下边内缩 1px 中点
      { edge: "left", x: rect.left + 1, y: rect.top + rect.height / 2 }, // 左边内缩 1px 中点
      { edge: "right", x: rect.right - 1, y: rect.top + rect.height / 2 }, // 右边内缩 1px 中点
    ]; // 结束采样点定义
    const edges = points.map((pt) => { // 逐边校验最顶层命中元素是否属于目标按钮
      const hit = document.elementFromPoint(pt.x, pt.y); // 查询该视口坐标命中元素
      const matched = Boolean(hit && (hit === el || el.contains(hit))); // 命中元素自身或其内部子节点判通过
      return { edge: pt.edge, matched }; // 返回单边命中结果
    }); // 结束逐边判定
    return { // 汇总四边结果
      edgeHits: edges.filter((e) => e.matched).length, // 命中边数（满分 4）
      edges, // 四边明细便于排障
    }; // 结束返回
  }); // 结束浏览器侧边缘检测
  const sizeOk = box.width >= 44 && box.height >= 44; // 宽高均需 >= 44 CSS px
  const edgesOk = edgeCheck.edgeHits === 4; // 四边边缘命中必须全部通过（4/4）
  return { // 返回尺寸与四边边缘命中综合判定
    ok: sizeOk && edgesOk, // 宽高与边缘命中同时达标方为通过
    width: Math.round(box.width * 10) / 10, // 宽度（保留 1 位小数）
    height: Math.round(box.height * 10) / 10, // 高度（保留 1 位小数）
    edgeHits: edgeCheck.edgeHits, // 四边边缘命中数（0..4）
    edges: edgeCheck.edges, // 四边命中明细
  }; // 结束测量返回
} // 结束 measureTouchTarget

/** 读取指定隔离工作区在 daemon metadata 与聚合根 `.multi-repo.json` 镜像中的双份持久化元数据。 */
export async function readDualPersistedMeta(state, workspaceId) { // 改动原因：修正本地镜像元数据路径为生产真实路径聚合根 .multi-repo.json（对齐 server/provisioner.ts:57）；业务背景：修复 QA-D05 避免 TC-37/38 因路径不匹配跳过镜像一致性断言；影响范围：TC-MRP2001-37 与 TC-MRP2001-38
  const listRes = await state.client.invokePluginRpc("paseo-multi-repo", "multi_repo.list_multi_repo_workspaces", { workspaceIds: [workspaceId] }); // 读取服务端返回的权威元数据
  const serverMeta = listRes?.workspaces?.find((w) => w.workspaceId === workspaceId)?.meta ?? null; // 提取目标工作区元数据
  const mirrorPath = serverMeta?.rootDir ? path.join(serverMeta.rootDir, ".multi-repo.json") : null; // 改动原因：严格使用 MULTI_REPO_META_FILENAME=".multi-repo.json" 定位生产镜像文件；业务背景：消除旧错路径 .paseo-multi-repo.json 静默跳过；影响范围：双写一致性校验
  let mirrorMeta = null; // 初始化镜像内容
  if (mirrorPath && fs.existsSync(mirrorPath)) { // 存在镜像文件时严格读取并解析 JSON
    mirrorMeta = JSON.parse(fs.readFileSync(mirrorPath, "utf8")); // 读取聚合根 .multi-repo.json 实时落盘内容
  } // 结束镜像读取
  return { serverMeta, mirrorMeta, mirrorPath }; // 返回双份元数据与镜像路径供严格断言
} // 结束 readDualPersistedMeta
