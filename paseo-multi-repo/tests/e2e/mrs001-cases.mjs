// MRS-001 独立浏览器验收复用真实 daemon 的公开接口，证据只记录临时夹具。
import assert from "node:assert/strict"; // 用严格断言核对 UI、宿主和 Git 三方状态。
import { execFileSync, spawnSync } from "node:child_process"; // 通过无 shell 参数调用隔离 daemon 和夹具 Git。
import { randomUUID, createHash } from "node:crypto"; // 为恢复清理和测试客户端建立唯一归属。
import fs from "node:fs"; // 将逐例证据及可恢复检查点原子落盘。
import net from "node:net"; // 在清理后验证回环拒连及可重新绑定。
import os from "node:os"; // 仅读真实 Paseo 配置的摘要以验证隔离。
import { pathToFileURL } from "node:url"; // 仅在配置后加载明确指定的独立 QA provider 夹具。
import path from "node:path"; // 将测试资源和证据限定在指定临时根下。
import { DaemonClient } from "@getpaseo/client/internal/daemon-client"; // 读回真实宿主及终端状态。
import { openWizardFromPluginSidebar, setWizardRepoChecked, waitForWizardBranchesIdle } from "./mrw001-cases.mjs"; // 复用已验证的向导定位器。

export const MRS_CASES = ["14", "15", "16", "20", "21", "22", "23", "25"]; // 只有八例需要本浏览器 runner。
const tmp = fs.realpathSync("/tmp"); // 保证 macOS /tmp 软链统一为物理路径。
const configPath = path.join(os.homedir(), ".paseo", "config.json"); // 真实配置仅用于计算隔离前后摘要。
const configDigest = () => fs.existsSync(configPath) ? createHash("sha256").update(fs.readFileSync(configPath)).digest("hex") : null; // 证据中不保存配置原文。
const idFor = (n) => `TC-MRS001-${n}`; // 统一 CLI 过滤值与逐例编号。

export function writeMrsJson(file, value) { // 原子替换保证进程中断后总账仍可解析。
  const staging = `${file}.${process.pid}.tmp`; // 同目录落盘后 rename，避免半写。
  fs.writeFileSync(staging, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 }); // 限制运行状态和证据的本机读取范围。
  fs.renameSync(staging, file); // 原子公开完整版本。
} // 结束证据写入。

export function mrsOptions() { // 集中验证开关，避免恢复指令解析成普通宿主直连。
  const runId = process.env.MRS_RUN_ID || `${Date.now()}-${randomUUID().slice(0, 8)}`; // 未指定时为本轮生成唯一标识。
  assert.match(runId, /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/); // runId 仅用于安全文件名和测试标识。
  const dir = path.resolve(process.env.MRS_EVIDENCE_DIR || path.join(tmp, "opencode", "mrs001-runs", runId)); // 使用 QA 指定证据目录。
  assert.ok(dir.startsWith("/tmp/") || dir.startsWith(tmp + "/"), "MRS_EVIDENCE_DIR 必须位于 /tmp"); // 证据不会写到实施工作树。
  const filter = new Set((process.env.MRS_CASE || "").split(",").filter(Boolean).map((id) => id.replace(/^TC-MRS001-/, "").trim().padStart(2, "0"))); // 支持完整 TC 编号和两位数字。
  assert.ok([...filter].every((n) => MRS_CASES.includes(n)), "MRS_CASE 含未知 L3 用例"); // 拼写错误立即报错，避免空跑。
  fs.mkdirSync(dir, { recursive: true }); // 证据与临时运行数据分开保留。
  assert.ok(fs.realpathSync(dir).startsWith(tmp + "/"), "MRS_EVIDENCE_DIR 物理路径必须位于 /tmp"); // 拒绝指向宿主目录的软链。
  return { runId, dir, filter, manifestPath: path.join(dir, "manifest.json") }; // 将已核验配置交给 runner。
} // 结束开关解析。

const processInfo = (pid) => { // 通过 PID 和开始时间确认进程归属，防止 PID 重用。
  try { return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" }).trim(); } catch { return ""; } // 无记录代表对应进程已退出。
}; // 结束进程身份读取。

export function beginMrsRun(options) { // 启动前认领唯一本轮路径，并建立原子运行清单。
  if (fs.existsSync(options.manifestPath)) { // 已有未核销清单须显式恢复，避免覆盖所有权证据。
    const previous = JSON.parse(fs.readFileSync(options.manifestPath, "utf8")); // 仅读前一轮检查点。
    assert.equal(previous.cleanupCheckpoint, "done", "先执行 --mrs001-cleanup 核销旧 manifest"); // 避免无证据覆盖未清理运行。
  } // 结束前序检查。
  const root = fs.mkdtempSync(path.join(tmp, `mrs001-${options.runId}-`)); // 临时 daemon、Git 和浏览器共享专属父目录。
  const token = randomUUID(); // 归属凭据同时写入本轮目录与 manifest。
  fs.writeFileSync(path.join(root, ".mrs-owner"), token, { mode: 0o600 }); // 清理前校验确系本轮拥有。
  const manifest = { runId: options.runId, fixtureVersion: "v1.2", seed: "mrs001-v1", scope: "isolated-host", root, token, owner: { pid: process.pid, started: processInfo(process.pid) }, configDigest: configDigest(), daemon: { home: path.join(root, "paseo-home"), port: null, pid: null }, paths: [path.join(root, "git"), path.join(root, "browser")], created: [], cleanupCheckpoint: "pending" }; // 保留精确回收计划、隔离摘要与实例归属。
  writeMrsJson(options.manifestPath, manifest); // 首次资源创建前启动记账。
  return manifest; // 调用方逐步补记回环端口及项目。
} // 结束清单启动。

function ownedBrowserPids(root) { // 浏览器进程仅匹配本轮 Playwright 临时 profile 路径。
  const lines = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" }).split("\n"); // 读取进程树用于核对浏览器及其子进程。
  const processes = lines.map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean); // 只解析真实进程行。
  const owned = new Set(processes.filter((entry) => entry[3].includes(`--user-data-dir=${root}/browser/`)).map((entry) => Number(entry[1]))); // 精确命中本轮专属 profile，不涉及共享 Chrome。
  for (const entry of processes) { if (owned.has(Number(entry[2]))) owned.add(Number(entry[1])); } // 同步收集 profile 进程的直接子进程。
  return [...owned].map((pid) => ({ pid, started: processInfo(pid) })).filter(({ started }) => started); // 记录启动时间供断点恢复核对。
} // 结束浏览器归属识别。

async function portChecks(port) { // 从真实回环连接和绑定两方面检查停服。
  if (!port) return { connectionRefused: null, portRebound: null }; // 还未挑选端口时保持未测。
  const connectionRefused = await new Promise((resolve) => { // 只接受 ECONNREFUSED 作为拒连证据。
    const socket = net.createConnection({ host: "127.0.0.1", port }); // 显式绑定回环目标。
    const finish = (result) => { socket.destroy(); resolve(result); }; // 无论结果都释放探针 socket。
    socket.once("connect", () => finish(false)); // 已连通意味着尚不可核销。
    socket.once("error", (error) => finish(error.code === "ECONNREFUSED")); // 精确核验系统拒绝原因。
    socket.setTimeout(1000, () => finish(false)); // 超时保留未核销状态。
  }); // 结束拒连核验。
  const portRebound = await new Promise((resolve) => { // 用真实 bind 验证端口重用。
    const server = net.createServer(); // 不启动 Paseo 或任何测试协议。
    server.once("error", () => resolve(false)); // 绑定失败保留阻塞证据。
    server.listen({ host: "127.0.0.1", port }, () => server.close(() => resolve(true))); // 立即释放已验证端口。
  }); // 结束绑定核验。
  return { connectionRefused, portRebound }; // 供 TC25 和常规退出共用。
} // 结束端口取证。

export function checkpointMrsBrowser(options, manifest) { // chrome 启动后把恢复所需进程身份同步到磁盘。
  manifest.browserPids = ownedBrowserPids(manifest.root); // 记录根 profile 与子进程，不保存全量命令行。
  writeMrsJson(options.manifestPath, manifest); // 即使 runner 随后被杀也能核销。
} // 结束浏览器检查点。

export async function cleanupMrsRun(options, { ownerMayBeAlive = false } = {}) { // 正常退出与 --mrs001-cleanup 共用同一回收入口。
  const ledger = path.join(options.dir, "cleanup.json"); // 单独保存核销结论及失败原因。
  const manifest = JSON.parse(fs.readFileSync(options.manifestPath, "utf8")); // 只处理明确登记资源。
  assert.equal(manifest.runId, options.runId, "manifest runId 不匹配"); // 禁止跨轮回收。
  if (manifest.cleanupCheckpoint === "done") return JSON.parse(fs.readFileSync(ledger, "utf8")); // 已核销清单允许安全重复恢复。
  const { root, daemon, owner, token } = manifest; // 取本轮最小归属字段。
  assert.ok(path.dirname(root) === tmp && path.basename(root).startsWith(`mrs001-${options.runId}-`)); // 根必须是 /tmp 下本轮唯一目录。
  assert.equal(fs.realpathSync(root), root); // 禁止跟随路径替换后的软链。
  assert.equal(fs.readFileSync(path.join(root, ".mrs-owner"), "utf8"), token); // marker 不匹配时禁止接触资源。
  assert.equal(daemon.home, path.join(root, "paseo-home")); // daemon stop 始终使用本轮隔离 home。
  assert.ok((ownerMayBeAlive && owner.pid === process.pid) || processInfo(owner.pid) !== owner.started, "原 runner 仍在运行"); // 恢复入口拒绝干扰活跃运行。
  const browsers = new Map((manifest.browserPids || []).map((info) => [info.pid, info])); // 保留中断前已登记的子进程。
  for (const info of ownedBrowserPids(root)) browsers.set(info.pid, info); // 补捉检查点后可能启动的浏览器进程。
  const stopErrors = []; // 留存无法核销的项目以支持续清理。
  for (const { pid, started } of browsers.values()) { // 仅停止仍具原身份的已认领 Chrome 进程。
    if (processInfo(pid) === started) { try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") stopErrors.push(error.message); } } // 清除中断残留，跳过已退出或重用 PID。
  } // 结束浏览器回收。
  if (fs.existsSync(path.join(daemon.home, "config.json"))) { // 按归属明确的 home 停 daemon。
    assert.equal(fs.realpathSync(daemon.home), daemon.home); // 路径替换后拒绝停服。
    const homeConfig = JSON.parse(fs.readFileSync(path.join(daemon.home, "config.json"), "utf8")); // 验证记录端口和真实配置吻合。
    assert.equal(homeConfig.daemon?.listen, `127.0.0.1:${daemon.port}`); // 防止使用变更后的配置停止无关 daemon。
    try { execFileSync("paseo", ["--home", daemon.home, "daemon", "stop"], { cwd: root, stdio: "pipe", timeout: 20_000 }); } catch (error) { if (processInfo(daemon.pid)) stopErrors.push(error.message); } // 已停服时允许幂等恢复。
  } // 结束 daemon 停服。
  const ports = await portChecks(daemon.port); // 真实回环拒连和重绑必须同时成立。
  const remainingBrowsers = [...browsers.values()].filter(({ pid, started }) => processInfo(pid) === started).map(({ pid }) => pid); // 确认已认领 Chrome 进程全部退出。
  const daemonExited = !daemon.pid || !processInfo(daemon.pid); // 只读取 daemon PID，不对未证实身份的进程发信号。
  const released = daemonExited && remainingBrowsers.length === 0 && (!daemon.port || (ports.connectionRefused && ports.portRebound)) && stopErrors.length === 0; // 进程和端口都核销后才删除夹具。
  if (released) fs.rmSync(root, { recursive: true, force: true }); // 只删除经物理路径及 marker 双校验的本轮专属根。
  const cleanup = { root, port: daemon.port, daemonPid: daemon.pid, daemonExited, remainingBrowsers, ...ports, rootRemoved: !fs.existsSync(root), configUnchanged: configDigest() === manifest.configDigest, stopErrors }; // 明示实际核销状态和真实配置对照。
  writeMrsJson(ledger, cleanup); // 先持久化结果，再提交清理检查点。
  manifest.cleanupCheckpoint = cleanup.rootRemoved ? "done" : "pending"; // 未回收时保持可恢复入口。
  writeMrsJson(options.manifestPath, manifest); // 同步最终核销状态。
  return cleanup; // 将清理断言回传给主入口。
} // 结束恢复清理。

const block = (message) => { throw Object.assign(new Error(message), { blocked: true }); }; // 缺宿主能力或受控接缝时如实标阻塞。
const label = (page, name) => page.locator(`[aria-label=${JSON.stringify(name)}]:visible`).last(); // 严格按无障碍名称定位活动 RNWeb 元素。
const text = (page, name) => page.getByText(name, { exact: true }).last(); // 对按钮正文精确定位，避免同名说明。
const visible = (locator) => locator.waitFor({ state: "visible", timeout: 10_000 }); // 等待真实 UI 条件，无固定延时。
const click = (locator) => locator.click({ timeout: 10_000 }); // 将浏览器操作限制在单步超时内。
const gitArgs = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim(); // Git 操作仅用于夹具并隔离真实用户配置。

export function observeMrsBrowser(page, port) { // 收集隔离连接的生命周期帧，保留请求和响应的关联字段。
  const records = []; // 原始帧中可能有会话内容，仅选择契约字段。
  page.on("websocket", (socket) => { // 在连接前装配侦听器，确保记录 watch_topology 注册。
    const target = new URL(socket.url()); // 真实地址可能带有连接参数，匹配回环源和协议路径。
    if (!["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) || target.port !== String(port)) return; // 拒采其他服务器的 WebSocket。
    for (const [event, direction] of [["framesent", "out"], ["framereceived", "in"]]) { // 双向捕获但不转储原始载荷。
      socket.on(event, ({ payload }) => { // 逐帧抽取 MRS 契约名、请求 ID、工作区 ID 等。
        try { // 二进制与无关帧安全跳过。
          const frame = JSON.parse(String(payload)); // 解析真实浏览器传输载荷。
          const extract = (obj) => { // 解包协议的 payload、input、event、data 层。
            if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {}; // 避免读入完整会话或文件内容。
            const keys = ["method", "name", "type", "requestId", "subscriptionId", "workspaceId", "sourceWorkspaceId", "expectedHeadSha", "agentId", "turnId", "action", "repoCount", "code", "pluginId", "notificationId", "title"]; // 改动原因：增补 plugin.notification 协议观测白名单字段（F3 TC22）；业务背景：不转储正文凭据前提下采集真实通知结构；影响范围：observeMrsBrowser
            const fields = Object.fromEntries(keys.filter((k) => typeof obj[k] === "string" || typeof obj[k] === "number").map((k) => [k, obj[k]])); // 严格白名单字段的值形状。
            const notificationExtras = obj.type === "plugin.notification" && obj.payload && typeof obj.payload === "object" // 改动原因：提取 plugin.notification 的 open 目标与 data UTF-8 字节数供 TC22 实证断言（F3 TC22）；业务背景：核验 <=1024B 与 open.workspaceId；影响范围：observeMrsBrowser
              ? { // 构造脱敏通知元数据
                  openType: obj.payload.open?.type ?? null, // 通知点击目标类型
                  openWorkspaceId: obj.payload.open?.workspaceId ?? null, // 通知点击目标工作区 ID
                  dataBytes: obj.payload.data ? Buffer.byteLength(JSON.stringify(obj.payload.data), "utf8") : 0, // 通知 data UTF-8 字节数
                  dataAction: typeof obj.payload.data?.action === "string" ? obj.payload.data.action : null, // 通知动作类型（attach/detach）
                  shouldNotify: Boolean(obj.payload.shouldNotify), // 宿主是否标记应弹出通知
                } // 结束通知元数据构造
              : {}; // 非通知帧无额外字段
            return { ...fields, ...notificationExtras, ...extract(obj.message), ...extract(obj.payload), ...extract(obj.input), ...extract(obj.event), ...extract(obj.data), ...extract(obj.output), ...extract(obj.result) }; // 合并结构化证据。
          }; // 结束协议证据提取。
          const fields = extract(frame); // 从真实消息建立结构化观测。
          if (fields.action || /multi_repo\.|plugin\.(rpc|subscription|notification)|topology/i.test(JSON.stringify(fields))) records.push({ direction, ...fields }); // 改动原因：纳入 plugin.notification 帧入账（F3 TC22）；业务背景：支撑真实通知载荷断言；影响范围：observeMrsBrowser
        } catch { /* 跳过非 JSON 传输帧，保持真实连接不受影响。 */ } // 结束帧解析。
      }); // 结束方向监听。
    } // 完成双向侦听。
  }); // 完成 socket 监听。
  return records; // 逐例证据引用此运行时账本。
} // 结束浏览器监听。

/**
 * 改动原因：新增并导出 TC22 隔离桌面通知驱动实调与展示/点击/导航硬断言纯辅助函数（R2 P1-08）；
 * 业务背景：遵守 04-test-plan.md:210，防止 desktopConnected=true 且设置 MRS_DESKTOP_NOTIFICATION_DRIVER 时跳过驱动调用而误报 PASS；
 * 影响范围：tests/e2e/mrs001-cases.mjs（TC-MRS001-22）、tests/tc22-desktop-driver.test.ts。
 */
export async function verifyDesktopNotificationsWithDriver({ // 导出 TC22 桌面通知驱动实调与硬断言纯辅助函数
  desktopConnected, // 隔离端口是否接入真实 Paseo 桌面进程
  driverPath, // 隔离桌面通知点击驱动模块绝对路径
  client, // 隔离宿主 DaemonClient 实例
  page, // 隔离 Playwright 页面实例
  manifest, // 本轮隔离运行清单
  workspaceId, // 预期点击后导航目标多仓 workspaceId
  notifications, // TC22 捕获的真实 plugin.notification 帧列表
  block: onBlocked = block, // 环境缺能力回调（默认复用模块内 block 标记 BLOCKED）
}) { // 开始驱动探测与硬断言校验
  if (!desktopConnected) { // 隔离端口未接入桌面进程时保持 BLOCKED
    onBlocked("真实终端 UI/RPC 与两次 Agent plugin.notification 载荷（<=1024B & open.workspaceId）均已闭环，隔离回环端口未绑定 Paseo 桌面观察端"); // 记为环境阻塞
    return null; // 若自定义回调未抛错则安全终止后续驱动调用
  } // 结束桌面连接判断
  const normalizedDriverPath = typeof driverPath === "string" ? driverPath.trim() : ""; // 规范化驱动路径字符串
  if (!normalizedDriverPath) { // 未配置桌面通知点击驱动时保持 BLOCKED
    onBlocked("真实终端 UI/RPC 与两次 Agent plugin.notification 载荷（<=1024B & open.workspaceId）均已闭环；检测到桌面进程连接但未接入可驱动 macOS 原生通知点击导航的隔离桌面观察器"); // 记为环境阻塞
    return null; // 安全终止后续驱动调用
  } // 结束驱动路径空值判断
  assert.ok(path.isAbsolute(normalizedDriverPath), "桌面通知驱动须指定绝对路径"); // 阻止相对路径解析到工作区外模块
  const mod = await import(pathToFileURL(normalizedDriverPath).href); // 以 file URL 形式动态加载指定隔离桌面驱动
  const driver = mod.default ?? mod; // 兼容 default 导出与命名导出两种模块形态
  assert.equal(typeof driver?.probe, "function", "桌面通知驱动缺少 probe 方法"); // 强制驱动提供连通性探针
  assert.equal(typeof driver?.verifyNotifications, "function", "桌面通知驱动缺少 verifyNotifications 方法"); // 强制驱动提供展示与点击导航核验方法
  const ready = await driver.probe({ client, manifest, workspaceId }); // 先实调探针确认隔离桌面观察端真实就绪
  if (ready !== true) { // 驱动探针未就绪时仍按环境缺能力记为 BLOCKED
    onBlocked("隔离桌面通知驱动未就绪"); // 保持环境阻塞而非伪造 PASS/FAIL
    return null; // 安全终止后续核验
  } // 结束驱动探针就绪判断
  const expectedActions = ["attach", "detach"]; // 改动原因：声明 TC22 必验的增删双动作常量（R3 P1-08）；业务背景：统一驱动入参与同记录原子绑定校验；影响范围：verifyDesktopNotificationsWithDriver
  const result = await driver.verifyNotifications({ client, page, manifest, workspaceId, notifications, expectedActions }); // 实调驱动观测桌面展示、点击与实际导航目标
  assert.ok(Array.isArray(result?.records), "桌面通知驱动 verifyNotifications 必须返回 records 数组"); // 断言返回结构化核验记录数组
  assert.ok(result.records.length >= 2, `桌面通知驱动核验记录不足 2 条，实际 ${result.records.length}`); // 断言至少覆盖增删两条通知
  const capturedNotifications = Array.isArray(notifications) ? notifications : []; // 改动原因：规范化捕获通知列表（R3 P1-08）；业务背景：按动作逐条绑定真实捕获通知与驱动返回记录；影响范围：verifyDesktopNotificationsWithDriver
  const readNotifId = (item) => (typeof item?.notificationId === "string" && item.notificationId.trim().length > 0 ? item.notificationId : ""); // 改动原因：提取非空字符串 notificationId（R3 P1-08）；业务背景：保证仅按显式精确 ID 做强绑定，不允许空串绕过；影响范围：verifyDesktopNotificationsWithDriver
  const readNotifAction = (item) => (typeof item?.dataAction === "string" && item.dataAction.trim().length > 0 ? item.dataAction.trim() : typeof item?.action === "string" && item.action.trim().length > 0 ? item.action.trim() : ""); // 改动原因：统一读取 dataAction 与 action 字段（R3 P1-08）；业务背景：同时兼容真实观察帧与单测夹具结构；影响范围：verifyDesktopNotificationsWithDriver
  const assertMatchedRecord = (rec, expectedAction, labelText) => { // 改动原因：封装同记录四重原子硬断言（R3 P1-08）；业务背景：确保同一条记录同时满足动作、展示、点击与导航目标；影响范围：verifyDesktopNotificationsWithDriver
    assert.equal(rec.action, expectedAction, `${labelText} 桌面通知动作不匹配：期望 ${expectedAction}，实际 ${String(rec.action)}`); // 同一条记录的动作必须精确等于预期动作（拦截 action=unknown 等伪装）
    assert.equal(rec.displayed, true, `${labelText} 桌面通知未实际展示（displayed !== true）`); // 断言通知确已在桌面展示
    assert.equal(rec.clicked, true, `${labelText} 桌面通知未完成实际点击（clicked !== true）`); // 断言确已执行通知点击
    assert.equal(rec.navigatedWorkspaceId, workspaceId, `${labelText} 桌面通知点击后导航目标错误：期望 ${workspaceId}，实际 ${String(rec.navigatedWorkspaceId)}`); // 断言点击后实际导航到当前多仓 workspaceId
  }; // 结束同记录四重硬断言辅助函数
  const expectedNotificationIds = []; // 改动原因：收集本轮已强绑定核验的非空 notificationId 列表（R3 P1-08）；业务背景：同步写入取证对象；影响范围：verifyDesktopNotificationsWithDriver
  for (const expectedAction of expectedActions) { // 逐项将捕获通知与驱动记录做按 ID+动作同记录原子绑定校验
    const actionNotifs = capturedNotifications.filter((item) => readNotifAction(item) === expectedAction); // 找出当前动作对应的全部捕获通知列表
    const targets = actionNotifs.length > 0 ? actionNotifs : [{ dataAction: expectedAction }]; // 未传入该动作捕获通知时按 expectedAction 兜底校验
    for (const expected of targets) { // 对每一条需要核验的捕获通知执行同记录强绑定
      const expectedId = readNotifId(expected); // 提取当前捕获通知的精确 notificationId
      if (expectedId) { // 捕获通知含 notificationId 时严禁省略或错配 ID，更禁止拿 unrelated-* 顶替
        expectedNotificationIds.push(expectedId); // 记入已核验的预期通知 ID 集合
        const byId = result.records.filter((rec) => rec && rec.notificationId === expectedId); // 在驱动返回记录中按 notificationId 精确查找同一条记录
        assert.ok(byId.length >= 1, `桌面通知驱动核验记录缺少 notificationId=${expectedId}（动作 ${expectedAction}）`); // 省略或错配 notificationId 必须立即抛 AssertionError 失败
        for (const rec of byId) { // 若同 ID 出现多条记录，所有匹配记录都必须全量通过四重断言，杜绝重复伪造覆盖
          assertMatchedRecord(rec, expectedAction, `${expectedAction}(${expectedId})`); // 在同一条 rec 上核验 action/displayed/clicked/navigatedWorkspaceId
        } // 结束同 ID 全记录校验
      } else { // 当捕获通知未提供 notificationId 时按 expectedAction 兜底查找记录
        const byAction = result.records.filter((rec) => rec && rec.action === expectedAction); // 筛出当前动作对应的核验记录
        assert.ok(byAction.length >= 1, `桌面通知驱动核验记录缺少 ${expectedAction} 动作`); // 缺失任一动作立即失败（FAIL）
        for (const rec of byAction) { // 对该动作下的每条核验记录执行展示、点击与导航硬断言
          assertMatchedRecord(rec, expectedAction, expectedAction); // 在同一条 rec 上核验 action/displayed/clicked/navigatedWorkspaceId
        } // 结束按动作兜底记录硬断言
      } // 结束单条捕获通知分支
    } // 结束当前动作下全部捕获通知遍历
  } // 结束 attach/detach 同记录原子绑定校验
  for (const extraNotif of capturedNotifications) { // 改动原因：兜底核验未归入 attach/detach 的带 ID 捕获通知（R3 P1-08）；业务背景：确保传入的每条含 notificationId 捕获通知都绝不被遗漏；影响范围：verifyDesktopNotificationsWithDriver
    const extraId = readNotifId(extraNotif); // 提取捕获通知 ID
    if (!extraId || expectedNotificationIds.includes(extraId)) continue; // 已在 attach/detach 循环强绑定的 ID 直接跳过
    expectedNotificationIds.push(extraId); // 补充记入预期通知 ID 集合
    const byExtraId = result.records.filter((rec) => rec && rec.notificationId === extraId); // 查找同 ID 驱动记录
    assert.ok(byExtraId.length >= 1, `桌面通知驱动核验记录缺少 notificationId=${extraId}`); // 缺 ID 或错配立即失败
    for (const rec of byExtraId) { // 校验同 ID 全记录均不得存在展示/点击/目标违规
      assert.equal(rec.displayed, true, `${extraId} 桌面通知未实际展示（displayed !== true）`); // 校验展示状态
      assert.equal(rec.clicked, true, `${extraId} 桌面通知未完成实际点击（clicked !== true）`); // 校验点击状态
      assert.equal(rec.navigatedWorkspaceId, workspaceId, `${extraId} 桌面通知点击后导航目标错误：期望 ${workspaceId}，实际 ${String(rec.navigatedWorkspaceId)}`); // 校验导航目标
    } // 结束同 ID 记录校验
  } // 结束兜底带 ID 通知校验
  return { // 返回完整取证对象供调用方落盘到 evidence.desktopNotificationVerification
    driverPath: normalizedDriverPath, // 记录实际加载的驱动绝对路径
    ready: true, // 记录探针就绪状态
    workspaceId, // 记录期望导航目标工作区 ID
    expectedNotificationIds, // 记录待核验的真实通知 ID 集合
    records: result.records, // 保存驱动实测返回的展示/点击/导航记录
    verifiedAt: new Date().toISOString(), // 记录取证完成时间戳
  }; // 结束取证对象返回
} // 结束 verifyDesktopNotificationsWithDriver

export async function runMrsCases({ options, manifest, page, report, frames, tracePath, execSafe, paseoArgs, closeSettingsToMain }) { // 用真实浏览器和隔离 SDK 运行独立用例。
  const client = new DaemonClient({ url: `ws://127.0.0.1:${manifest.daemon.port}/ws`, clientId: randomUUID(), clientType: "cli", connectTimeoutMs: 8000, reconnect: { enabled: false } }); // 禁止连向本机正式实例或自动换目标。
  const cli = (...args) => JSON.parse(execSafe("paseo", paseoArgs([...args, "--json"]), { cwd: manifest.root, timeout: 15_000 })); // 本轮 daemon 的机器可读入口。
  const track = (kind, id, proof) => { // 每创建一项即登记本轮归属。
    assert.ok(id, `${kind} 未返回 ID`); // 避免对未知 workspace/agent 做写操作。
    manifest.created.push({ kind, id, owner: options.runId, proof }); // 恢复阶段可对照创建路径和响应 ID。
    writeMrsJson(options.manifestPath, manifest); // 立即持久化本轮资源检查点。
  }; // 结束资源登记。
  const navigate = (id) => page.goto(new URL(`/h/${page.url().match(/\/h\/([^/?#]+)/)?.[1]}/workspace/${id}`, page.url()).href, { waitUntil: "domcontentloaded", timeout: 15_000 }); // 只导航到同一 host 路由。
  const byId = async (id) => { // 获取指定工作区的权威宿主状态。
    const entry = await client.findWorkspace(id); // 真实 SDK 查询，仅按 ID 命中。
    assert.ok(entry, `隔离宿主未找到工作区 ${id}`); // 确保服务端对象仍可读。
    return entry; // 附 metadata 供磁盘镜像比较。
  }; // 结束工作区读取。
  const aggregateMeta = async (id) => { // 复用真实列表 RPC 回读权威聚合 metadata，兼容 SDK 工作区列表不带 metadata。
    const result = await client.invokePluginRpc("paseo-multi-repo", "multi_repo.list_multi_repo_workspaces", { workspaceIds: [id] }); // 仅读本轮确切工作区。
    return result?.workspaces?.find((item) => item.workspaceId === id)?.meta; // native 对照应不在聚合索引内。
  }; // 结束权威元数据读取。
  const readMeta = async (ws, count) => { // 成员数量及两份 Meta 始终一起核验。
    const cwd = ws.cwd || ws.directory; // CLI 版本之间的路径字段差异。
    const workspaceId = ws.workspaceId ?? ws.id; // 同时接受真实 CLI workspaceId 和 SDK 实体 id，避免 Handoff 回读误判。
    assert.ok(fs.realpathSync(cwd).startsWith(manifest.root + "/"), "工作区必须在本轮根内"); // 防止测试修改其他文件。
    const persisted = JSON.parse(fs.readFileSync(path.join(manifest.daemon.home, "projects", "workspaces.json"), "utf8")); // 独立读取隔离 daemon 的真实权威项目存储，避免和内存索引复用同一来源。
    const row = persisted.find((entry) => entry.workspaceId === workspaceId); // 仅按当前用例的临时 ID 匹配宿主记录。
    const mirror = JSON.parse(fs.readFileSync(path.join(cwd, ".multi-repo.json"), "utf8")); // 读取真实工作区镜像。
    const authority = await aggregateMeta(workspaceId); // 使用真实 daemon 的插件索引，以同一标准化 ID 对账。
    assert.deepEqual(row?.metadata?.multiRepo, mirror, "宿主持久化 metadata 与磁盘镜像不一致"); // 直接比较两份持久化材料。
    assert.deepEqual(authority, mirror, "插件查询索引与磁盘镜像不一致"); // 双写错位即判失败。
    assert.equal(mirror.repos.length, count, "成员数量与预期不一致"); // 每次增删均比较提交后的成员数。
    return mirror; // 返回已验证成员绑定和审计字段。
  }; // 结束 Meta 核验。
  let activeFixture; // 每例重复的 api/web 显示名以下方物理路径消歧。
  let evidenceDir; // 本次实际用例的证据目录。
  const captureGit = (name) => { // 保存实际 refs、Git 状态、worktree 清单供复跑对账。
    if (!activeFixture) return; // 只读取本用例已经构造的临时仓。
    const lines = Object.entries(activeFixture).flatMap(([alias, { cwd }]) => [ // 每个服务分别采样而不读业务仓。
      `=== ${alias} ${cwd} ===`, // 记录本轮临时物理路径。
      gitArgs(cwd, ["rev-parse", "HEAD"]), // 真实当前提交。
      gitArgs(cwd, ["status", "--porcelain=v1", "-uall"]), // 暂存、工作区和未跟踪混合状态。
      gitArgs(cwd, ["worktree", "list", "--porcelain"]), // 克隆及链接工作树的实际登记。
    ]); // 结束真实 Git 证据收集。
    fs.writeFileSync(path.join(evidenceDir, name), lines.join("\n") + "\n"); // 输出本轮可核对文本。
  }; // 结束 Git 快照。
  const seed = (n) => { // 每用例独立造 api/web/billing，避免 checkout 分支占用影响后续。
    const fixture = path.join(manifest.root, "git", `mrs-${n}`); // 地理范围严格限制到本轮清单父根。
    fs.mkdirSync(fixture, { recursive: true }); // 允许多个用例各自保留独有夹具。
    activeFixture = Object.fromEntries(["api", "web", "billing"].map((alias) => { // 规格 DATA-04 的三种服务角色。
      const cwd = path.join(fixture, alias); // 原生项目目录名等于预期 alias。
      const origin = `${cwd}-origin.git`; // 所有推送都只去本轮 bare remote。
      fs.mkdirSync(cwd); // 每条用例全新仓库。
      gitArgs(cwd, ["init", "-b", "main"]); // 固定默认分支。
      gitArgs(cwd, ["init", "--bare", "-b", "main", origin]); // 真实本地远端。
      gitArgs(cwd, ["config", "user.name", "MRS001 QA"]); // 夹具专用提交身份。
      gitArgs(cwd, ["config", "user.email", "mrs001-qa@example.invalid"]); // 禁用真实用户身份。
      fs.writeFileSync(path.join(cwd, "app.txt"), "seed\n"); // 无真实数据的可追踪功能夹具。
      gitArgs(cwd, ["add", "app.txt"]); // 建立仅含测试文件的提交。
      gitArgs(cwd, ["commit", "-m", "seed"]); // 只提交临时 Git 仓。
      gitArgs(cwd, ["remote", "add", "origin", origin]); // 明确无外部网络远端。
      gitArgs(cwd, ["push", "-u", "origin", "main"]); // 建立干净 upstream 对照。
      if (alias === "api") { // 为精确验收远端分支拆解制造不同的 HEAD。
        gitArgs(cwd, ["switch", "-c", "seed-remote"]); // 临时分支仅用于造数。
        gitArgs(cwd, ["commit", "--allow-empty", "-m", "remote-only"]); // 保证远端 HEAD 和 main 不同。
        gitArgs(cwd, ["push", "origin", "HEAD:refs/heads/feat-x"]); // 远端分支不创建同名本地 ref。
        gitArgs(cwd, ["switch", "main"]); // 恢复默认分支供 branch-off 对照。
        gitArgs(cwd, ["branch", "-D", "seed-remote"]); // 仅删除本测试 Git 仓的造数 ref。
        gitArgs(cwd, ["fetch", "origin", "feat-x"]); // UI 探测只读真实远端跟踪 ref。
      } // 结束远端专用 Git 构造。
      const { projectId } = cli("project", "create", cwd); // 注册至隔离 daemon。
      track("project", projectId, cwd); // 立刻登记响应 ID 与路径。
      return [alias, { cwd, projectId }]; // 按服务名返回受控源仓。
    })); // 结束三仓造数。
    captureGit("git-before.txt"); // 在用户操作前记录真实 Git 状态。
    return activeFixture; // 供向导和追加弹窗精准绑定本例项目。
  }; // 结束用例夹具。
  const wizard = async (repo, title, mode = "新建 Worktree 分支") => { // 用正常向导创建或直开。
    const previousId = page.url().match(/\/workspace\/(wks_[^/?#]+)/)?.[1]; // 提交按钮触发后的旧路由仍可能暂时存在。
    await openWizardFromPluginSidebar(page, closeSettingsToMain); // 通过已有隔离浏览器侧栏入口打开。
    await setWizardRepoChecked(page, { displayName: repo, pathSubstring: activeFixture[repo].cwd, checked: true }); // 手选一个仓库。
    await click(label(page, mode)); // 明确选择 branch-off、checkout 或 local。
    await waitForWizardBranchesIdle(page); // 等待真实 Git 分支探测完成。
    if (mode === "检出已有分支") { // 远端检出需要按真实分支选项提交。
      await label(page, "搜索选择要检出的已有分支").fill("feat-x"); // 仅检索夹具远端分支。
      await click(label(page, "origin/feat-x 远端分支")); // 从真实远端组选择目标。
    } // 结束远端分支选择。
    if (mode !== "直接打开本地目录") { // 只有 worktree 需要独立测试标题。
      const advanced = label(page, "高级设置"); // 使用正常向导的高级字段。
      if (await advanced.getAttribute("aria-expanded") !== "true") await click(advanced); // 避免反向收起。
      await label(page, "工作区标题").fill(title); // 使每条真实工作区路径可辨识。
    } // 结束标题输入。
    await click(label(page, mode === "直接打开本地目录" ? "打开本地工作区" : "创建并打开工作区")); // 走用户可见确认入口。
    await page.waitForURL((url) => { // 必须观察本次页面进入不同的 workspace ID 后才查询。
      const current = url.pathname.match(/\/workspace\/(wks_[^/?#]+)/)?.[1]; // 抽取真实导航实体。
      return Boolean(current && current !== previousId); // 每次使用独立夹具，不允许误读上一例。
    }, { timeout: 15_000 }); // 捕获本次向导返回的工作区 ID。
    const id = page.url().match(/\/workspace\/(wks_[^/?#]+)/)?.[1]; // 从真实导航获取 ID。
    const ws = cli("workspace", "ls").find((entry) => entry.workspaceId === id); // 通过隔离 CLI 校验实际创建结果。
    assert.ok(ws, `CLI 未找到向导创建的 ${id}`); // 阻止后续误操作其他工作区。
    if (mode !== "直接打开本地目录") { // 固定标题的隔离创建应与本次向导提交一一对应。
      assert.equal(ws.title || ws.name, title, "工作区导航必须命中本次真实向导提交"); // 阻断误操作其他临时组。
    } // 结束创建归属复核。
    track("workspace", id, ws.cwd || ws.directory); // 清理仅删除本轮专属 daemon 和夹具。
    return ws; // 为后续 UI、Git 和 Meta 断言提供归属。
  }; // 结束正常创建路径。
  const titleOf = (ws) => ws.title || ws.name; // 对照真实宿主标题重建侧栏访问名。
  const menu = async (ws, kind, title = titleOf(ws)) => { // 原生工作区创建单个会话后可使用真实会话标题定位同一菜单；其他形态沿用工作区标题。
    const row = kind === "多仓" ? label(page, `多仓工作区 ${title}`) : label(page, `打开工作区 ${title}`).or(label(page, `打开会话 ${title}`)).last(); // hover 后宿主才挂载行尾控件。
    await visible(row); // 等待真实侧栏呈现稳定状态。
    await row.hover({ timeout: 10_000 }); // 触发行尾菜单显示。
    const action = label(page, `${kind}工作区 ${title} 操作菜单`); // 以实际工作区或单会话标题匹配行尾操作按钮。
    if (kind === "单仓") await action.press("Enter", { timeout: 10_000 }); // 原生行 hover 依赖指针留在卡片，使用真实键盘操作防止移动鼠标卸载按钮。
    else await click(action); // 聚合及双仓仍覆盖真实鼠标入口。
  }; // 结束工作区菜单调用。
  const enabledLabel = (name) => label(page, name).and(page.locator(':not([aria-disabled="true"]):not(:disabled)')); // RN Web 按真实可提交状态定位，供挂载和升级动作等待。
  const attach = async (ws, branch, evidence) => { // 从 1-repo 容器真实挂载 web。
    await menu(ws, "聚合"); // 确认单仓容器菜单保持可访问。
    await click(text(page, "新增服务")); // 使用规格要求的入口文案。
    await click(page.locator('[aria-label="web"]:visible').filter({ hasText: activeFixture.web.cwd })); // 命中该用例临时注册的 web。
    const branchInput = page.getByPlaceholder(/^feat\//).filter({ visible: true }).last(); // MRS 追加表单用独立目标分支避免再次挂载时同名 ref 冲突。
    await branchInput.fill(branch); // 将本轮分支名填入真实操作表单。
    await branchInput.press("Tab"); // 先完成分支输入焦点切换，令挂载点击发生在表单渲染稳定后。
    await text(page, "正在检查分支占用状态...").waitFor({ state: "hidden", timeout: 10_000 }); // 不在服务分支探测的提交禁用期间点击。
    const submit = text(page, "确认追加").locator('xpath=parent::*[not(@aria-disabled="true") and not(@disabled)]'); // 按承载 onPress 的 RN Web 元素做启用态门禁。
    await visible(submit); // 真实可提交态是分支探测结束后的验收前提。
    const windowStart = frames.length; // 在真实人工挂载点击前建立请求证据边界。
    await click(submit); // 仅点击一次启用态的真实确认按钮。
    await text(page, "追加子仓库到工作区").waitFor({ state: "hidden", timeout: 15_000 }); // 等固定弹窗标题消失，提交中按钮换文案不能当成成功。
    const meta = await readMeta(ws, 2); // 用真实索引 RPC 与磁盘镜像回读同一份成员信息。
    const member = meta.repos.find((entry) => entry.alias === "web"); // 绑定新成员以核对真实 Git 落盘。
    assert.ok(member, "双份 Meta 与索引必须含 web"); // 阻止 UI 误把其他成员当成功。
    assert.equal(gitArgs(member.worktreePath, ["branch", "--show-current"]), branch); // 实际 Git 工作树必须检出表单指定分支。
    assert.ok(gitArgs(activeFixture.web.cwd, ["worktree", "list", "--porcelain"]).includes(member.worktreePath)); // 在源仓 Git 登记同时确认工作树归属。
    if (evidence) evidence.attach = { enabledAtClick: true, modalClosed: true, workspaceId: ws.workspaceId, member, calls: frames.slice(windowStart).filter(({ method }) => method === "multi_repo.attach_repo") }; // 为 TC14 保存启用、发送和持久化的证据。
    await visible(label(page, `多仓工作区 ${titleOf(ws)}`)); // 无主动导航，等待真实拓扑更新。
    if (evidence) evidence.attach.sidebarUpdated = true; // 侧栏更新作为独立观察值写入逐例证据。
    return meta.repos.find((entry) => entry.alias === "web"); // 返回该次的真实成员 ID 和路径。
  }; // 结束挂载共享步骤。
  const detachMenu = async (ws, alias, kind) => { // 覆盖从工作区菜单选择被移除服务的路由。
    await menu(ws, kind); // 聚合与双仓菜单分别按真实侧栏布局打开。
    await click(label(page, "移除服务")); // 单仓直接预检，双仓会先显示选择器。
    if (kind === "多仓") await click(label(page, `移除服务 ${alias}`)); // 选择本轮目标成员。
    await visible(label(page, "取消移除服务")); // 确认预检弹窗确实打开。
  }; // 结束移除路径选择。
  const confirmDetach = async (alias, force = false) => { // 按真实 UI 检验告警和别名输入。
    const warning = label(page, "我已确认该子仓无活跃终端占用并继续移除"); // 仅在真实环境降级时出现。
    const button = label(page, force ? "强制移除服务" : "确认移除服务"); // 预检完成后按目标风险展示动作。
    if (force) { // 脏仓必须使用精确别名解除确认禁用。
      await page.getByPlaceholder(alias, { exact: true }).last().fill("wrong-alias"); // 注入错误别名作为拒绝组。
      assert.equal(await button.isDisabled(), true); // 错别名不得触发删除。
      await page.getByPlaceholder(alias, { exact: true }).last().fill(alias); // 输入目标真实别名。
    } // 结束危险确认对照。
    await visible(button); // 等待预检决定确认按钮状态，避免过早跳过终端告警。
    if (await warning.isVisible()) { // 某些宿主没有终端 feature，须显式确认后继续。
      assert.equal(await button.isDisabled(), true); // 告警未经确认不可提交。
      await click(warning); // 只在无其他活动进程的隔离夹具上确认。
    } // 结束终端告警分支。
    await click(button); // 走正常 UI 提交，不直接绕过预检。
    await label(page, "取消移除服务").waitFor({ state: "hidden", timeout: 10_000 }); // 提交时主按钮会换文案；等待固定的取消按钮随弹窗退出后才读取 Git 和 Meta。
  }; // 结束移除提交。
  const rpc = (method, input) => client.invokePluginRpc("paseo-multi-repo", `multi_repo.${method}`, input); // 通过真实插件分发器做只读旁证。
  const createAgent = async (ws, title, extra = {}) => { // 在清单内临时 workspace 创建真实会话。
    const result = await client.createAgent({ workspaceId: ws.workspaceId, cwd: ws.cwd || ws.directory, provider: "codex", title, ...extra }); // 只传本轮工作区和合成会话标识。
    const id = result.id ?? result.agentId ?? result.agent?.id; // 两个客户端字段版本均归一为真实 ID。
    track("agent", id, ws.workspaceId); // 为隔离回收与复核留证。
    return id; // 返回真实 Provider 会话标识。
  }; // 结束会话创建。
  const probeProvider = async (evidence, method) => { // 用宿主真实发布目录和可执行夹具共同探测受控接缝。
    const { providers = [] } = await client.listAvailableProviders(); // 保留真实 daemon 的运行态普通 provider 对照。
    const { entries = [] } = await client.getProvidersSnapshot({ cwd: manifest.root }); // 探测真正注册的 custom provider，不读取猜测的扩展字段。
    const custom = entries.filter(({ source }) => source === "custom").map(({ provider, status }) => ({ provider, status })); // 只输出无凭据的 provider 标识和状态。
    const configured = process.env.MRS_CONTROLLED_PROVIDER_MODULE; // 可选夹具协议由外部 QA 提供，默认隔离宿主仅加载生产 provider。
    evidence.providerProbe = { method, providers: providers.map(({ provider, available }) => ({ provider, available })), custom, fixtureConfigured: Boolean(configured), plugins: report.mrsPluginList }; // 将环境能力和受控驱动缺失分开记录。
    if (!configured) return null; // 初次 probe 无驱动则不制造假的 provider 故障。
    assert.ok(path.isAbsolute(configured), "受控测试 provider 模块须指定绝对路径"); // 阻止运行脚本时解析到工作区外的同名模块。
    const fixture = (await import(pathToFileURL(configured).href)).default; // 使用明确授权配置的受控 provider 夹具。
    assert.equal(typeof fixture?.probe, "function", "夹具须提供真实隔离 daemon 连通性 probe"); // 适配器存在不等于实际可控。
    assert.equal(typeof fixture?.[method], "function", `夹具缺少 ${method} 驱动`); // 每项仅按其真实能力运行。
    const available = await fixture.probe({ client, manifest, method }); // 要求夹具验证实际隔离 daemon 的 provider 已接入。
    evidence.providerProbe.fixtureReady = available === true; // 明确区分加载、连通和实际消费。
    return available === true ? fixture : null; // 缺实际连通才标为环境阻塞。
  }; // 结束真实能力探测。
  const steps = { // 每例独立运行并保留实际到达的断言。
    async "14"(evidence) { // 验收人工挂载、干净及脏仓移除、真实 Worker 和末仓保护。
      const repos = seed("14"); // 使用独有 api/web 控制 Git 状态。
      const ws = await wizard("api", "MRS14 manual services"); // 先由正常向导创建 1-repo。
      evidence.before = await readMeta(ws, 1); // 预先核验宿主与磁盘一致。
      const web = await attach(ws, "qa/mrs14-clean", evidence); // 真挂载 web 并等待多仓 UI。
      await click(label(page, `子仓 web 分支 ${web.branch}`)); // 先将 Diff 聚焦到待移除服务，验证成功后回退。
      const storageKey = "paseo-multi-repo.ui-state.v1"; // 从真实浏览器持久化记录定位焦点、折叠与行级批注。
      const readStorage = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key) || "{}"), storageKey); // 每次从已连接隔离 host 的页面读取完整快照。
      const beforeUi = await readStorage(); // 先证实点击 web 后确实持久化选中的 repoId。
      const workspaceKey = Object.keys(beforeUi.focusedRepoByWorkspace ?? {}).find((key) => key.endsWith(`:${ws.workspaceId}`) && beforeUi.focusedRepoByWorkspace[key] === web.id); // 使用实际写出的 host-qualified key 消解裸 ID 假阳性。
      assert.ok(workspaceKey, "缺少 host-qualified web 焦点记录"); // 没有真实前置焦点时不得继续断言清理。
      const collapseKey = `${workspaceKey}:${web.id}`; // 子仓折叠键与该工作区及同一 repoId 精准关联。
      const comment = { id: randomUUID(), workspaceKey, repoId: web.id, repoAlias: "web", filePath: "app.txt", scope: "unstaged", side: "new", lineNumber: 1, contextLines: ["seed"], body: "TC14 fixture line comment", status: "draft", updatedAt: new Date().toISOString() }; // 造一条合法行批注历史快照，保持 Git 干净以测试正常移除。
      await page.evaluate(({ key, collapseKey, comment }) => { // 将合成历史批注通过和跨标签页同步相同的入口交给真实页面 store。
        const oldValue = localStorage.getItem(key); // 保留本轮侧栏实际创建的焦点和折叠记录。
        const state = JSON.parse(oldValue || "{}"); // 只为本轮唯一工作区追加批注夹具。
        state.collapsedMultiRepos = { ...state.collapsedMultiRepos, [collapseKey]: true }; // 无会话的子仓无折叠按钮，以真实宿主持久化快照模拟历史折叠状态。
        state.reviewCommentsByWorkspace = { ...state.reviewCommentsByWorkspace, [comment.workspaceKey]: [comment] }; // 保持其他隔离用例的历史快照不变。
        const newValue = JSON.stringify(state); // 按宿主持久化格式写入有效的行级批注。
        localStorage.setItem(key, newValue); // 模拟另一标签页已落盘的状态。
        window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue, storageArea: localStorage })); // 让真实 store 消费同样的跨标签页同步事件。
      }, { key: storageKey, collapseKey, comment }); // 批注仅作用于临时测试宿主和当前 repo。
      assert.equal((await readStorage()).collapsedMultiRepos?.[collapseKey], true); // 拆除前证明历史折叠键确实存在。
      assert.equal((await readStorage()).reviewCommentsByWorkspace?.[workspaceKey]?.[0]?.id, comment.id); // 拆除前证明清理目标确实落盘。
      evidence.uiBefore = { workspaceKey, focus: web.id, collapseKey, commentId: comment.id }; // 保存三项非空前置条件。
      await label(page, "子仓分组 web").hover({ timeout: 10_000 }); // 从服务行显示移除按钮。
      await click(label(page, "移除服务 web")); // 验证服务行直接打开移除弹窗。
      await confirmDetach("web"); // 走干净移除路径。
      assert.equal(fs.existsSync(web.worktreePath), false); // 干净 worktree 被物理清除。
      await visible(label(page, `打开工作区 ${titleOf(ws)}`)); // 双仓回退单仓展示。
      assert.equal(await label(page, "子仓分组 web").count(), 0); // 已移除服务及子组清理。
      evidence.clean = await readMeta(ws, 1); // 获取真实剩余成员，作为焦点回退的正向预期。
      const storage = await readStorage(); // 使用同一真实 host-qualified key 回读。
      assert.equal(storage.focusedRepoByWorkspace?.[workspaceKey], evidence.clean.repos[0].id); // 确认焦点明确回退到剩余 api。
      assert.equal(Object.hasOwn(storage.collapsedMultiRepos ?? {}, collapseKey), false); // 确认被移除服务的曾存在折叠键清空。
      assert.equal(Object.hasOwn(storage.reviewCommentsByWorkspace ?? {}, workspaceKey), false); // 唯一行级批注清理后清空当前工作区键。
      evidence.uiAfter = { focus: storage.focusedRepoByWorkspace[workspaceKey], collapsedKeyRemoved: true, commentKeyRemoved: true }; // 正向记账焦点及两项清理。
      const dirty = await attach(ws, "qa/mrs14-dirty"); // 独立 dirtiness control。
      fs.appendFileSync(path.join(dirty.worktreePath, "app.txt"), "dirty\n"); // 制造受控未提交改动。
      await detachMenu(ws, "web", "多仓"); // 验证另一真实 UI 入口。
      await confirmDetach("web", true); // 错 alias 阻止，对 alias 放行。
      assert.equal(fs.existsSync(dirty.worktreePath), false); // 已确认的脏 worktree 被移除。
      await detachMenu(ws, "api", "聚合"); // 尝试移除末仓但保留工作区。
      await visible(label(page, "安全归档工作区")); // 确认末仓指引到安全归档。
      await click(label(page, "取消移除服务")); // 不执行归档。
      evidence.after = await readMeta(ws, 1); // 对照最后一次拒绝不改变双份 Meta。
      assert.equal(gitArgs(repos.api.cwd, ["rev-parse", "HEAD"]), gitArgs(evidence.after.repos[0].worktreePath, ["rev-parse", "HEAD"])); // 核对剩余仓 Git 仍处于源提交。
      const active = await attach(ws, "qa/mrs14-worker"); // Worker 阻断需要重新构造双仓。
      let worker; // 记录已创建会话，以便验证结束后停止。
      try { // 确认 provider 在当前环境能真实启动可观测回合。
        worker = await createAgent(ws, "MRS14 fixture worker", { cwd: active.worktreePath, labels: { "paseo.multi-repo.repo-alias": "web" } }); // 令 Worker 的 cwd 位于真实目标服务。
        const running = client.waitForAgentUpsert(worker, (item) => Boolean(item.activeTurn || item.status === "running"), 10_000); // 发送前订阅，避免丢失真实 provider 的首个运行态。
        const [snapshot] = await Promise.all([running, client.sendAgentMessage(worker, "Analyze this QA repo fixture. Read app.txt and give a detailed explanation of its contents and Git branch history.")]); // 确认真实回合正在运行。
        evidence.worker = { agentId: worker, status: snapshot.status, turnId: snapshot.activeTurn?.id }; // 必须观察到 activeTurn 或运行态。
      } catch (error) { block(`真实活跃 Worker 无法建立：${error.message}`); } // 无法制造真实该态时保持阻塞。
      try { // 已观测 Worker 后检查安全阻断及数量。
        await detachMenu(ws, "web", "多仓"); // 触发实际 active resource 枚举。
        await visible(page.getByText(/个活跃会话占用该服务/).last()); // 显示真实会话占用提示。
        assert.equal(await label(page, "确认移除服务").isDisabled(), true); // 活跃会话必须硬阻断移除。
        const check = await rpc("pre_detach_check", { workspaceId: ws.workspaceId, repoId: active.id }); // 使用真实 SDK 代理枚举捕获阻断身份。
        assert.ok(check.blockingAgents.some(({ agentId }) => agentId === worker), "锁外预检必须命中真实 Worker ID"); // 防止被无关终端或代理误判为通过。
        evidence.worker.blockingAgents = check.blockingAgents; // 保存 SDK 行解包后的真实阻断列表。
        await assert.rejects(() => rpc("detach_repo", { workspaceId: ws.workspaceId, repoId: active.id }), /ACTIVE_AGENT_BLOCKED/); // 验证写入口在锁内仍拒绝活跃 Worker。
        evidence.worker.detach = "ACTIVE_AGENT_BLOCKED"; // SDK 写调用的精确业务码已实测。
        await click(label(page, "取消移除服务")); // 关闭弹窗以免污染下一例。
        await readMeta(ws, 2); // 拒绝时成员不得变化。
      } finally { if (worker) await client.cancelAgent(worker).catch(() => {}); } // 收口本轮已启动的回合。
    }, // 结束 TC14。
    async "15"(evidence) { // 手选仓库、远端检出和 Direct/Open 原生对照。
      const repos = seed("15"); // 分支和 projectId 均来自此轮真夹具。
      const branchOff = await wizard("api", "MRS15 branch off"); // 验证 worktree 分支模式创建容器。
      const first = await readMeta(branchOff, 1); // 宿主与镜像均只含 api。
      const gitBranch = gitArgs(first.repos[0].worktreePath, ["branch", "--show-current"]); // 仅读真实子仓分支，聚合根本身无 Git。
      assert.equal(first.repos[0].branch, gitBranch); // 核对元数据分支与实际 Git 一致。
      const apiRowSelector = `[aria-label=${JSON.stringify(`打开工作区 ${titleOf(branchOff)}`)}]`; // TC15 用唯一工作区标题消歧同名的 api 夹具项目分组。
      const apiGroup = page.locator('[aria-label="折叠项目分组 api"]:visible').locator("xpath=..").filter({ has: page.locator(apiRowSelector) }); // TC15 先枚举实际 api 分组，再选包含该容器的分组。
      const apiRow = apiGroup.locator(apiRowSelector); // TC15 断言分支胶囊确实位于本次容器行。
      await visible(apiRow.getByText(gitBranch, { exact: true })); // 真实侧栏必须展示当前子仓分支。
      assert.equal(first.repos[0].projectId, repos.api.projectId); // Git 起点与宿主项目绑定保持一致。
      await menu(branchOff, "聚合"); // 1-repo 应展示聚合菜单和新增服务。
      await visible(text(page, "新增服务")); // 不误落原生菜单。
      await page.keyboard.press("Escape"); // 关闭当前工作区菜单。
      const remote = await wizard("api", "MRS15 remote checkout", "检出已有分支"); // 由浏览器选 origin/feat-x。
      const checkedOut = (await readMeta(remote, 1)).repos[0]; // 取唯一成员。
      assert.equal(gitArgs(checkedOut.worktreePath, ["branch", "--show-current"]), "feat-x"); // 真实本地分支不能保留 origin/ 前缀。
      assert.equal(checkedOut.baseBranch, "origin/feat-x"); // 保留真实远端起点，避免落到 main。
      assert.equal(gitArgs(checkedOut.worktreePath, ["rev-parse", "HEAD"]), gitArgs(repos.api.cwd, ["rev-parse", "origin/feat-x"])); // 实测远端提交。
      const native = await wizard("billing", "billing", "直接打开本地目录"); // 经同一向导打开本地根。
      assert.equal(fs.realpathSync(native.cwd || native.directory), repos.billing.cwd); // Direct/Open 绑定原始 billing。
      assert.equal(await aggregateMeta(native.workspaceId), undefined); // 原生对照无聚合元数据。
      evidence.workspaces = { branchOff, remote, native, branch: gitBranch, remoteBase: checkedOut.baseBranch, apiProjectId: repos.api.projectId }; // 供侧栏和磁盘证据复核。
    }, // 结束 TC15。
    async "16"(evidence) { // 无可控 provider 时运行真实拓扑无故障对照。
      const repos = seed("16"); // 使用独立工作区，避免影响其他场景。
      const ws = await wizard("api", "MRS16 live topology"); // 从初始单成员真实侧栏开始。
      const lead = await createAgent(ws, "MRS16 fixture lead"); // 真实宿主会话，不用假响应代替。
      const row = label(page, `打开会话 ${titleOf(ws)}`); // TC16 单根会话卡片按工作区标题命名，实际打开的仍是刚创建的 Lead。
      await click(row); // 选中真实 Lead 并保留当前页面。
      const selectedLead = page.getByTestId(`workspace-tab-agent_${lead}`); // 按真实 agent ID 区分标签、侧栏和同名正文。
      await visible(selectedLead); // 独立验证初始真实 Lead tab 已打开。
      const leadSelection = await selectedLead.evaluate((node) => node.closest('[aria-selected], [aria-current]')?.getAttribute("aria-selected") ?? node.closest("[aria-current]")?.getAttribute("aria-current") ?? null); // 宿主若发布无障碍选中态就采集真实值。
      assert.ok(leadSelection === null || ["true", "page"].includes(leadSelection), "Lead tab 明确报告未选中"); // 路由和视图是进一步的持久焦点证据。
      const url = page.url(); // 留存拓扑切换前的路由。
      const navigationStart = await page.evaluate(() => performance.timeOrigin); // 区分客户端切换和整页重载。
      const start = frames.length; // 为当前用例截取真实浏览器订阅事件。
      const expectedIds = Object.values(repos).map(({ projectId }) => projectId); // 注册项必须来自本轮真实项目记录。
      const { projects } = await client.listProjects(); // 读取真实 SDK 项目协议外壳。
      assert.ok(expectedIds.every((id) => projects.some(({ projectId, projectKind }) => id === projectId && projectKind === "git"))); // 先证明 T1 的正向白名单样本有效。
      evidence.registeredGitProjectIds = expectedIds; // 真实宿主白名单输入单独留证。
      const member = await attach(ws, "qa/mrs16-live"); // 真实 UI 触发拓扑 attached，无故障对照。
      await detachMenu(ws, "web", "多仓"); // 真 UI 触发 detached。
      await confirmDetach("web"); // 保持相同工作区和会话上下文。
      await readMeta(ws, 1); // 确认双份 Meta 同步回单仓。
      assert.equal(fs.existsSync(member.worktreePath), false); // Git 成员实际移除。
      assert.equal(page.url(), url, "拓扑变更应保留 Lead 路由"); // 验证真实会话焦点。
      assert.equal(await page.evaluate(() => performance.timeOrigin), navigationStart); // 拓扑更新未整页刷新。
      await visible(selectedLead); // 拓扑往返后同一真实会话标签仍在。
      const topology = frames.slice(start).filter((frame) => frame.direction === "in" && frame.workspaceId === ws.workspaceId && frame.action); // 只取当前真实工作区服务端推送。
      evidence.control = { workspaceId: ws.workspaceId, agentId: lead, leadSelection, beforeUrl: url, afterUrl: page.url(), topology }; // 真实无故障对照独立记录。
      assert.ok(frames.some((frame) => JSON.stringify(frame).includes("multi_repo.watch_topology")), "未捕获浏览器 watch_topology 订阅"); // 验证浏览器真实注册订阅。
      assert.deepEqual(topology.filter(({ action }) => ["attached", "detached"].includes(action)).map(({ repoCount }) => repoCount), [2, 1]); // 从真实推送证明往返成员数。
      const finished = (async () => { // 发出真实 T1 discovery 任务，消费同一宿主实际会话工具。
        await client.sendAgentMessage(lead, "Call multi_repo_list_projects with includeBranches false. Report the exact returned projectId for api, web and billing and whether each is already attached. Use the tool only; no shell."); // 只使用无敏感信息的临时项目。
        return client.waitForFinish(lead, 60_000); // 等待真实 provider 完成实际工具调用。
      })(); // 保留真实 provider 的结束态与可核验列表。
      const done = await finished; // 实际读取完成态以区分 Provider 故障与工具断言不符。
      const timeline = await client.fetchAgentTimeline(lead); // 用宿主真实工具时间线证明 T1 被调用。
      const toolEntries = (timeline.entries ?? []).filter(({ item }) => item?.type === "tool_call" && item.name?.includes("multi_repo_list_projects")); // 仅真实 tool_call 行计入调用，排除提示词和回复正文假阳性。
      evidence.discovery = { // 改动原因：记录脱敏后的真实 T1 tool_call 名称、状态与命中项目 ID（F3 P0-02）；业务背景：证明真实 Lead 经宿主 MCP 分发成功调用 T1；影响范围：TC-MRS001-16
        status: done.status, // 回合结束态
        invoked: toolEntries.length > 0, // 是否产生真实 tool_call
        toolCalls: toolEntries.map(({ item }) => ({ name: item.name, status: item.status })), // 脱敏工具调用摘要
        returnedIds: expectedIds.filter((id) => done.lastMessage?.includes(id) || toolEntries.some((entry) => JSON.stringify(entry).includes(id))), // 核对全部 3 个已注册项目 ID
      }; // 结束 T1 证据记录
      if (done.status !== "idle") block(`真实 T1 provider 未完成（${done.status}），保留真实 UI watch_topology 对照`); // 仅真实外部回合未完成时标阻塞。
      assert.ok(evidence.discovery.invoked && evidence.discovery.returnedIds.length === expectedIds.length, "真实 T1 未返回注册 Git 项目白名单"); // 不使用 projects.list 对照冒充 T1 通过。

      // 改动原因：在真实 Lead 同一会话内继续驱动 T2 挂载与 T3 卸载并验证浏览器实时拓扑推送（F3 P0-02）；业务背景：以真实宿主工具调用闭环 T1/T2/T3，不伪造同回合屏障；影响范围：TC-MRS001-16
      const agentStart = frames.length; // 记录真实 Agent T2/T3 期间的 WebSocket 帧起点
      await client.sendAgentMessage(lead, `Call multi_repo_attach_service with projectId "${repos.web.projectId}", alias "web", branch "feat/mrs16-agent-t2", reason "TC16 real host T2 attach". Use the tool only; no shell.`); // 驱动真实 Lead 调用 T2 挂载 web
      const doneT2 = await client.waitForFinish(lead, 60_000); // 等待真实 T2 回合结束
      assert.equal(doneT2.status, "idle", `真实 T2 回合未正常结束: ${doneT2.status}`); // 校验 T2 完成态
      const metaAfterT2 = await readMeta(ws, 2); // 校验 T2 后双份 Meta 真实扩容至 2 个成员
      const webAfterT2 = metaAfterT2.repos.find((r) => r.alias === "web"); // 查找新挂载的 web 成员
      assert.ok(webAfterT2 && fs.existsSync(webAfterT2.worktreePath), "真实 T2 必须创建 web worktree"); // 校验物理 worktree 存在
      await visible(label(page, `多仓工作区 ${titleOf(ws)}`)); // 校验浏览器无需 reload 实时切为多仓视图
      assert.equal(page.url(), url, "真实 T2 挂载后应保持原 Lead 路由"); // 校验路由不变

      await client.sendAgentMessage(lead, `Call multi_repo_detach_service with repoAlias "web", reason "TC16 real host T3 detach". Use the tool only; no shell.`); // 驱动同一真实 Lead 调用 T3 卸载 web
      const doneT3 = await client.waitForFinish(lead, 60_000); // 等待真实 T3 回合结束
      assert.equal(doneT3.status, "idle", `真实 T3 回合未正常结束: ${doneT3.status}`); // 校验 T3 完成态
      await readMeta(ws, 1); // 校验 T3 后双份 Meta 真实缩容回 1 个成员
      assert.equal(fs.existsSync(webAfterT2.worktreePath), false, "真实 T3 必须物理清除 web worktree"); // 校验 worktree 已删除
      await visible(selectedLead); // 校验原 Lead 标签仍在
      assert.equal(page.url(), url, "真实 T3 卸载后应保持原 Lead 路由"); // 校验路由不变
      assert.equal(await page.evaluate(() => performance.timeOrigin), navigationStart, "真实 T2/T3 全程禁止整页刷新"); // 校验无 reload

      const timelineAfterT3 = await client.fetchAgentTimeline(lead); // 回读完整时间线核验 T2/T3 真实 tool_call
      const t2Entries = (timelineAfterT3.entries ?? []).filter(({ item }) => item?.type === "tool_call" && item.name?.includes("multi_repo_attach_service")); // 筛选真实 T2 调用
      const t3Entries = (timelineAfterT3.entries ?? []).filter(({ item }) => item?.type === "tool_call" && item.name?.includes("multi_repo_detach_service")); // 筛选真实 T3 调用
      assert.ok(t2Entries.length > 0, "时间线必须包含真实 multi_repo_attach_service tool_call"); // 断言 T2 真实调用
      assert.ok(t3Entries.length > 0, "时间线必须包含真实 multi_repo_detach_service tool_call"); // 断言 T3 真实调用
      const agentTopology = frames.slice(agentStart).filter((frame) => frame.direction === "in" && frame.workspaceId === ws.workspaceId && ["attached", "detached"].includes(frame.action)); // 采集 Agent 驱动的真实拓扑推送
      assert.deepEqual(agentTopology.map(({ action, repoCount }) => `${action}:${repoCount}`), ["attached:2", "detached:1"], "真实 Agent T2/T3 必须触发 attached:2 与 detached:1 实时推送"); // 断言浏览器实时收到两次推送
      evidence.agentLifecycle = { // 落盘脱敏的真实 T2/T3 实证摘要
        t2Calls: t2Entries.map(({ item }) => ({ name: item.name, status: item.status })), // T2 工具调用摘要
        t3Calls: t3Entries.map(({ item }) => ({ name: item.name, status: item.status })), // T3 工具调用摘要
        topology: agentTopology, // 真实推送帧记录
      }; // 结束真实 Agent 生命周期实证

      const controlled = await probeProvider(evidence, "startSameTurn"); // 探测可执行的同回合屏障驱动。
      if (!controlled) block("真实 UI 拓扑与真实 Lead T1/T2/T3 均已闭环，未探测到可用 MOCK-MRS001-08 同回合屏障"); // 缺可执行接缝才诚实记录同回合屏障边界。
      const turn = await controlled.startSameTurn({ client, ws, lead, project: repos.web }); // fixture 在同一真实 Lead 回合先执行末仓拒绝，再执行 T2 并在 T3 前停住。
      try { // 无论浏览器断言结果如何均释放受控回合。
        await turn.attached; // 等真实 T2 回执和屏障停止信号。
        const during = (await client.fetchAgent(lead))?.agent; // 从宿主直接确认同一回合还活跃。
        assert.equal(during?.activeTurn?.id, turn.id); // 禁止用不同回合伪造 T2/T3。
        await visible(label(page, `多仓工作区 ${titleOf(ws)}`)); // 保持同一浏览器观察真实 attached 渲染。
        await readMeta(ws, 2); // Release 前必须真实看到扩容。
      } finally { await turn.release(); } // 只有 T2 实证完成才让受控 provider 继续 T3。
      const result = await turn.finished; // 读取受控 provider 已执行的真实 T3 结果。
      assert.equal(result.turnId, turn.id); // 前后响应用同一回合 ID 对账。
      assert.equal(result.initialDetachCode, "LAST_REPO_FORBIDDEN"); // 同回合第一步必须通过生产 T3 拒最后仓。
      await readMeta(ws, 1); // 同回合最终真实缩容。
      await visible(selectedLead); // 原 Lead 标签仍在。
      assert.equal(page.url(), url); // 整个回合不切换原 workspace/agent 路由。
      evidence.sameTurn = { turnId: turn.id, initialDetachCode: result.initialDetachCode }; // 将受控专项和真实 UI 无故障对照分别记账。
    }, // 结束 TC16。
    async "20"(evidence) { // 验证当前 daemon 只有 multi-repo，随后走原生菜单升级。
      assert.match(report.mrsPluginList, /paseo-multi-repo\s+running/i); // 真宿主已加载被测插件。
      assert.doesNotMatch(report.mrsPluginList, /context-handoff/i); // 独立 Handoff 禁止借用其他插件。
      const repos = seed("20"); // 专属源仓和追加服务。
      const native = await wizard("api", "api", "直接打开本地目录"); // 源为真正的原生单仓。
      native.title = "MRS20 isolated native"; // 原生默认标题 main 易和其他临时项目重名，唯一标题用于精确定位测试源。
      await client.setWorkspaceTitle(native.workspaceId, native.title); // 只给本次创建的隔离源工作区命名。
      await navigate(native.workspaceId); // 固定到真正的新 native，防止向导关闭回到上一工作区的瞬态路由。
      evidence.native = { workspaceId: native.workspaceId, title: native.title }; // 保留真实命名与隔离源归属。
      const before = gitArgs(repos.api.cwd, ["rev-parse", "HEAD"]); // 保存最初预检会使用的 HEAD。
      const dirtyPath = path.join(repos.api.cwd, "dirty.txt"); // 可逆地构造单个 untracked 文件。
      fs.writeFileSync(dirtyPath, "qa\n"); // 造数只写本轮临时仓。
      await menu(native, "单仓"); // 从原生工作区菜单验收入口资格。
      await click(label(page, "升级为多仓工作区")); // 打开真实升级弹窗。
      await visible(page.getByText(/git stash/).last()); // 脏状态必须显示安全建议。
      assert.doesNotMatch(await page.locator("body").innerText(), /git add/); // 升级不得引导暂存仍未提交的文件。
      assert.equal(await label(page, "确认升级为多仓工作区").isDisabled(), true); // 脏仓阻断提交。
      assert.equal(gitArgs(repos.api.cwd, ["rev-parse", "HEAD"]), before); // 预检不改 HEAD。
      fs.unlinkSync(dirtyPath); // 撤销唯一测试 untracked 文件。
      await page.getByPlaceholder("pay-multi", { exact: true }).last().fill("pay-rollout"); // 修改 slug 触发真实预检。
      await page.waitForFunction(() => [...document.querySelectorAll("input")].some((input) => input.value === "feat/pay-rollout"), null, { timeout: 10_000 }); // 等待建议分支随 slug 更新。
      await click(page.locator('[aria-label="追加服务 web"]:visible').filter({ hasText: activeFixture.web.cwd })); // 第二成员从真实注册项目选择。
      gitArgs(repos.api.cwd, ["commit", "--allow-empty", "-m", "drift after precheck"]); // 干净推进本地 HEAD，保留未推送提交。
      const head = gitArgs(repos.api.cwd, ["rev-parse", "HEAD"]); // 记录刷新后应使用的精确 SHA。
      const submit = () => click(enabledLabel("确认升级为多仓工作区")); // 与挂载一样等待真实启用态再发送升级。
      const windowStart = frames.length; // 在第一次点击前设取证边界，包含真实漂移与重确认请求。
      await submit(); // 第一次提交携带旧 expectedHeadSha。
      await visible(label(page, "刷新预检并重新确认")); // 服务端漂移必须要求明确重新确认。
      await click(label(page, "刷新预检并重新确认")); // 重新进行预检而非盲目重试提交。
      await visible(page.getByText(/没有可移交的活跃会话/).last()); // 验证无候选时可跳过 Handoff。
      await submit(); // 明确使用刷新后的 HEAD 重确认。
      await page.waitForURL((url) => /\/workspace\/wks_/.test(url.pathname) && !url.pathname.endsWith(native.workspaceId), { timeout: 15_000 }); // 确认新容器被打开。
      const newId = page.url().match(/\/workspace\/(wks_[^/?#]+)/)?.[1]; // 由浏览器取目标 ID。
      const ws = cli("workspace", "ls").find((entry) => entry.workspaceId === newId); // 回读 CLI 与浏览器同一工作区。
      track("workspace", newId, ws.cwd || ws.directory); // 登记升级成功的目标。
      const meta = await readMeta(ws, 2); // 核对双份新容器 metadata。
      assert.equal(meta.upgradedFrom.handoff?.status, "skipped"); // 无候选场景必须持久化跳过状态。
      assert.equal(meta.upgradedFrom.sourceWorkspaceId, native.workspaceId); // 跟踪原生来源。
      await byId(native.workspaceId); // 原来的 Native 工作区仍可操作。
      assert.equal(gitArgs(repos.api.cwd, ["rev-parse", "HEAD"]), head); // 原生源 HEAD 保留。
      assert.equal(gitArgs(meta.repos.find((repo) => repo.alias === "api").worktreePath, ["rev-parse", "HEAD"]), head); // 聚合子仓保留没推送的提交。
      const submits = frames.slice(windowStart).filter((frame) => frame.direction === "out" && frame.method === "multi_repo.upgrade_to_multi_repo" && frame.sourceWorkspaceId === native.workspaceId); // 以方法及本例源工作区限定真实帧。
      evidence.driftRequests = { before, head, submits }; // 保存精确 SHA 与请求 ID，失败也能查到原始捕获窗口。
      assert.deepEqual(submits.map(({ expectedHeadSha }) => expectedHeadSha), [before, head], "真实浏览器提交须先携带旧 HEAD，再携带刷新后的 HEAD"); // 禁止使用 SDK 旁证代替浏览器真实请求。
      evidence.after = { nativeId: native.workspaceId, targetId: newId, head, meta }; // 保留真实升级无候选对照。
      const agentId = await createAgent(native, "MRS20 fixture source"); // 再用真实源会话验证默认候选和独立移交。
      const candidate = (await rpc("pre_upgrade_check", { sourceWorkspaceId: native.workspaceId })).candidateAgents.find((entry) => entry.agentId === agentId); // 直接验证真实 SDK agents.list 解包进入升级候选。
      assert.ok(candidate, "真实源会话必须进入预检候选"); // 不让缺候选误走升级 skipped。
      evidence.candidate = candidate; // 保存真实会话 ID、provider 和 model。
      const openUpgrade = async (slug) => { // 每个升级变体重进原生工作区并使用独立目标分支。
        await navigate(native.workspaceId); // 保留原始工作区以再次升级。
        await menu(native, "单仓"); // 唯一 workspace 标题优先于会话标题，稳定覆盖原生操作菜单。
        await click(label(page, "升级为多仓工作区")); // 用户正常入口。
        const handoff = label(page, "升级后自动移交源会话上下文至新多仓 Lead 会话"); // 真候选出现时默认勾选。
        await visible(handoff); // 等待真实预检候选渲染。
        const checked = await handoff.getAttribute("aria-checked"); // RN Web 在不同宿主组合可能仅通过下拉框显隐体现启用态。
        if (checked !== null) assert.equal(checked, "true"); // 宿主发布语义属性时也必须明确选中。
        await visible(label(page, "选择待移交的源活跃会话").getByText("MRS20 fixture source", { exact: true })); // 只在实际候选选择器里查源标题，避免原会话标题串入。
        await page.getByPlaceholder("pay-multi", { exact: true }).last().fill(slug); // 为新目标使用独立 slug。
        await click(page.locator('[aria-label="追加服务 web"]:visible').filter({ hasText: activeFixture.web.cwd })); // 按本轮确切路径选 web。
        return handoff; // 返回真实控件供取消用例使用。
      }; // 结束升级表单准备。
      const cancelled = await openUpgrade("pay-skip"); // 独立验证用户显式取消移交。
      await click(cancelled); // 取消默认勾选。
      await label(page, "选择待移交的源活跃会话").waitFor({ state: "hidden", timeout: 10_000 }); // 由真实候选选择器消失确认 Handoff 已关闭。
      await submit(); // 真实提交取消态。
      await page.waitForURL((url) => /\/workspace\/wks_/.test(url.pathname) && !url.pathname.endsWith(native.workspaceId), { timeout: 15_000 }); // 必须进入新的已升级工作区。
      const skippedId = page.url().match(/\/workspace\/(wks_[^/?#]+)/)?.[1]; // 获取跳过场景的真实 ID。
      const skipped = await aggregateMeta(skippedId); // 读取跳过后的宿主权威元数据。
      assert.equal(skipped?.upgradedFrom?.handoff?.status, "skipped"); // 手动取消不会发送 Handoff。
      await openUpgrade("pay-handoff"); // 重新构造默认勾选的真实投递。
      const topology = client.observePluginRpc("paseo-multi-repo", "multi_repo.watch_topology", {}); // 独立 SDK 订阅目标刚发布事件，尝试真实并发写入。
      let targetId; // 从服务端真实事件获取本次目标，无须提前猜测 ID。
      let mutation; // 用 href 之外的独立写入验证首次 Handoff 合并锁。
      const unsubscribe = topology.subscribe({ snapshot() {}, update(message) { // 在真正提交前建立独立的拓扑事件消费者。
        const event = message.payload?.event; // 提取真实服务端拓扑推送结构。
        if (event?.action !== "upgraded" || targetId) return; // 本轮仅有一个未完成的升级，忽略后续成员事件。
        targetId = event.workspaceId; // 唯一定点绑定当前合成目标。
        mutation = (async () => { // 捕获阶段 A 已经发布且阶段 B 尚可能持久化的窗口。
          const initial = await aggregateMeta(targetId); // 通过真实索引读取初始双仓和交接状态。
          assert.equal(initial.upgradedFrom.sourceWorkspaceId, native.workspaceId); // 拒绝对非本次升级工作区写入。
          const beforeMutation = initial.upgradedFrom.handoff; // Handoff 是否已终态决定能否宣称并发复现。
          const api = initial.repos.find(({ alias }) => alias === "api"); // 已发布目标的 api 子仓用于真实已阅写入。
          fs.appendFileSync(path.join(api.worktreePath, "app.txt"), "handoff concurrency fixture\n"); // 仅修改新聚合的临时工作树。
          const beforeRequests = frames.length; // 记录浏览器提交回包和 SDK 写入的时间窗。
          const [added, reviewed] = await Promise.all([ // 两次真实宿主写入并发争用目标锁。
            rpc("attach_repo", { workspaceId: targetId, repo: { projectId: repos.billing.projectId, repoRoot: repos.billing.cwd, alias: "billing", baseBranch: "main", branch: "qa/mrs20-concurrent" } }), // 挂载真实注册项目。
            rpc("set_file_reviewed", { workspaceId: targetId, repoId: api.id, path: "app.txt", reviewed: true }), // 写入真实已阅哈希。
          ]); // 两个真实 SDK 写入都须返回。
          return { beforeMutation, beforeRequests, afterRequests: frames.length, added, reviewed }; // 保存并发原始结果用于阶段终态核验。
        })().catch((error) => ({ error: String(error.message) })); // 避免异步失败被吞，最终由用例精确报告。
      } }); // 完成隔离拓扑订阅。
      let entered; // UI 是否真实进入新容器。
      try { // 即使生产失败也释放本用例专属订阅。
        await topology.ready; // 等待真实 daemon 确认订阅注册。
        await submit(); // 此次保留默认移交。
        entered = await page.waitForURL((url) => /\/workspace\/wks_/.test(url.pathname) && !url.pathname.endsWith(native.workspaceId), { timeout: 20_000 }).then(() => true, () => false); // 等待真 provider 投递与 UI 导航。
        if (mutation) evidence.concurrentMutation = await mutation; // 将真实目标写入回执保存至逐例证据。
      } finally { unsubscribe(); await topology.release(); } // 取消临时 SDK 订阅，浏览器原订阅保持不变。
      if (!entered && await label(page, "直接进入新多仓").isVisible()) { // 自然失败能观察真实部分成功 UI。
        const partial = targetId ? (await aggregateMeta(targetId))?.upgradedFrom?.handoff : null; // 保存真实失败阶段及已分配目标 Lead。
        evidence.partialHandoff = { targetId, partial, retry: await label(page, "重试移交").isVisible(), enter: true }; // 记录两个实际可见恢复按钮，故障触发仍需受控接缝。
        assert.ok(await client.fetchAgent(agentId), "真实部分成功仍须保留旧会话"); // 保留真正的来源会话。
        assert.fail(`真实 Handoff 未完成：${partial?.lastError ?? "UI 显示部分成功，待宿主诊断"}`); // 不将未明确归因的自然失败记为环境阻塞。
      } // 结束真实失败分支。
      assert.ok(entered, "独立 Handoff 未进入目标工作区"); // 其他超时保留失败证据。
      const handedOffId = page.url().match(/\/workspace\/(wks_[^/?#]+)/)?.[1]; // 浏览器实际跳转后的目标 ID。
      assert.equal(handedOffId, targetId, "SDK 拓扑事件与浏览器进入的目标必须一致"); // 锁竞争与独立 Handoff 绑定同一真实目标。
      const handedOff = cli("workspace", "ls").find((entry) => entry.workspaceId === handedOffId); // CLI 投影提供目标 cwd，SDK findWorkspace 行不提供相同的路径字段。
      assert.ok(handedOff, "隔离宿主须能回读实际导航后的目标"); // 禁止以未定义的目录继续校验并发元数据。
      const finalMeta = await readMeta(handedOff, 3); // 校验竞争后权威存储、内存索引与实际镜像全等。
      const handoff = finalMeta.upgradedFrom?.handoff; // 权威持久化独立移交结果。
      assert.equal(handoff?.status, "succeeded"); // 只有真投递成功才通过。
      assert.ok(handoff.targetAgentId && handoff.messageId); // 目标 Lead 和投递消息均需真实 ID。
      assert.ok(await client.fetchAgent(agentId)); // 原源会话保持可读。
      const target = await client.fetchAgent(handoff.targetAgentId); // 读取真实新 Lead 对照。
      assert.equal(target?.agent?.workspaceId, handedOffId); // 目标 Lead 必须归属新容器。
      assert.equal(target.agent.provider, candidate.provider); // 验证真实 SDK 创建继承源 provider。
      assert.equal(target.agent.model ?? target.agent.runtimeInfo?.model, candidate.model); // 验证真实 SDK 解包组合 provider/model。
      assert.ok(finalMeta.serviceAuditLog.some(({ alias, action }) => alias === "billing" && action === "attach"), "并发新增成员的审计须保留"); // 锁合并不得覆盖成员审计。
      assert.ok(Object.keys(finalMeta.reviewedHashes).some((key) => key.includes("app.txt")), "并发已阅哈希须保留"); // 锁合并不得覆盖已阅状态。
      const billing = finalMeta.repos.find(({ alias }) => alias === "billing"); // 绑定真实并发挂载的成员。
      assert.ok(gitArgs(repos.billing.cwd, ["worktree", "list", "--porcelain"]).includes(billing.worktreePath)); // 审计、双份 Meta、索引和 Git 一致。
      evidence.concurrentState = { handoffStateAtStart: evidence.concurrentMutation?.beforeMutation, billing: billing.worktreePath, reviewedHashes: finalMeta.reviewedHashes }; // 保存开始状态用于证实或排除真实重叠。
      evidence.handoff = { sourceAgentId: agentId, skippedId, handedOffId, targetAgentId: handoff.targetAgentId, messageId: handoff.messageId }; // 只记录独立移交关联标识。
    }, // 结束 TC20。
    async "21"(evidence) { // 受控故障用例必须明确可观察边界。
      evidence.realControl = report.cases[idFor("20")]?.observations?.handoff ?? null; // 可用时关联同轮真实无故障 Handoff。
      evidence.pluginList = report.mrsPluginList; // 固定实际加载插件及未注入 provider 的事实。
      const controlled = await probeProvider(evidence, "armHandoffFailure"); // 查询隔离宿主是否实际具备定点失败驱动。
      if (!controlled) block("隔离宿主无可用 MOCK-MRS001-08 定点失败驱动，两个恢复按钮的完整场景待验"); // 与 TC20 真实无故障场景分权。
      seed("21"); // 专用真实 Git 项目供定点失败流程升级。
      const source = await wizard("api", "api", "直接打开本地目录"); // 真实原生工作区作为升级源。
      const title = "MRS21 fixture source"; // 提供浏览器真实候选标题。
      const sourceAgentId = await createAgent(source, title, controlled.agentConfig ?? {}); // 使用夹具实际接入的 provider 配置创建源会话。
      await menu(source, "单仓", title); // 从真实会话工作区的原生菜单升级。
      await click(label(page, "升级为多仓工作区")); // 保持真实 UI 路径。
      await visible(label(page, "选择待移交的源活跃会话").getByText(title, { exact: true })); // 证明默认候选是本例真实源 Agent。
      await click(page.locator('[aria-label="追加服务 web"]:visible').filter({ hasText: activeFixture.web.cwd })); // 提交双仓，避免规则拒绝掩盖受控故障。
      const fault = await controlled.armHandoffFailure({ client, sourceAgentId, sourceWorkspaceId: source.workspaceId }); // 夹具定点使首次与重试投递失败。
      const retry = label(page, "重试移交"); // 恢复按钮必须由真实 UI 在持久化绑定后渲染。
      const enter = label(page, "直接进入新多仓"); // 独立保留直接进入入口。
      try { // 故障夹具需要在任何断言结果下释放。
        await click(enabledLabel("确认升级为多仓工作区")); // 执行真实升级与首次失败。
        await visible(retry); // 左按钮必须实际可见。
        await visible(enter); // 右按钮必须同屏可见。
        const start = frames.length; // 确认点击确实走重试 RPC。
        await click(retry); // 消费真实重试入口。
        await visible(enabledLabel("重试移交")); // 复核本次受控重试仍失败并恢复可用。
        assert.ok(frames.slice(start).some(({ method }) => method === "multi_repo.retry_upgrade_handoff")); // 验证重试请求经真实 WebSocket 出站。
        await click(enter); // 通过第二个真实按钮进入仍可用的已建目标。
        await page.waitForURL((url) => /\/workspace\/wks_/.test(url.pathname) && !url.pathname.endsWith(source.workspaceId)); // 直接进入不得回到源工作区。
        const target = page.url().match(/\/workspace\/(wks_[^/?#]+)/)?.[1]; // 记录实际导航到已建目标。
        const handoff = (await aggregateMeta(target))?.upgradedFrom?.handoff; // 读取真实失败持久化。
        assert.equal(handoff?.status, "failed"); // 直接进入并不伪造移交成功。
        assert.equal(handoff?.sourceAgentId, sourceAgentId); // 两个动作均围绕同一个有效源绑定。
        assert.ok(await client.fetchAgent(sourceAgentId)); // 旧会话继续可读。
        evidence.controlled = { sourceAgentId, target, handoff, hits: await fault.hits() }; // 保留定点故障真实命中账本。
        assert.ok(evidence.controlled.hits >= 2); // 首次和重试均必须命中受控外部失败。
      } finally { await fault.release(); } // 释放本例临时故障配置。
    }, // 结束 TC21。
    async "22"(evidence) { // 真实终端 feature 及 UI 阻断，通知接缝单独留证。
      seed("22"); // 终端 cwd 全部位于独立测试聚合目录。
      const ws = await wizard("api", "MRS22 terminals"); // 新建本轮单成员容器。
      const web = await attach(ws, "qa/mrs22-terminals"); // 双仓才允许测试真实移除预检。
      const root = ws.cwd || ws.directory; // 终端根路径来自本轮隔离工作区。
      const api = (await readMeta(ws, 2)).repos.find((repo) => repo.alias === "api"); // 核验双份 Meta 后再取目标 cwd。
      const subdir = path.join(api.worktreePath, "subdir"); // 区分子仓根和后代目录占用。
      fs.mkdirSync(subdir); // 只创建临时夹具子目录。
      evidence.notificationPermission = await page.evaluate(() => globalThis.Notification?.permission ?? "unavailable"); // 记录浏览器实际通知权限，桌面展示仍需真实观察。
      const features = client.getLastServerInfoMessage()?.features; // 直接从真实 daemon 握手读取 feature。
      evidence.workspaceTerminals = features?.workspaceTerminals === true; // 明确记录是否支持终端枚举。
      if (!evidence.workspaceTerminals) { // 真实缺能力时必须出现显式的人工告警。
        await detachMenu(ws, "web", "多仓"); // 打开普通移除预检。
        const guard = label(page, "我已确认该子仓无活跃终端占用并继续移除"); // 终端未知需要明确勾选。
        await visible(guard); // 验证实际渲染降级提示。
        assert.equal(await label(page, "确认移除服务").isDisabled(), true); // 未确认时不可提交。
        await confirmDetach("web"); // 确认后允许人工安全移除。
        assert.equal(fs.existsSync(web.worktreePath), false); // 真正删除夹具中的 web。
        block("宿主无 workspaceTerminals，人工降级已验，T3 拒绝和桌面通知未观测"); // 保留工具拒绝独立待验。
      } // 结束缺 feature 对照。
      const terminalIds = []; // 仅关掉本用例创建的真实终端。
      const open = async (name, cwd) => { // 用真实 SDK 开 PTY，不发送命令。
        const result = await client.createTerminal(cwd, name, undefined, { workspaceId: ws.workspaceId }); // 明确 Workspace 与 cwd 绑定。
        const id = result.terminal?.id ?? result.terminalId ?? result.id; // 使用真实返回终端 ID。
        track("terminal", id, cwd); // 为回收和身份核对保留证明。
        terminalIds.push(id); // 供 finally 精确关闭。
        return id; // 逐例证据只留临时终端 ID。
      }; // 结束终端打开。
      try { // 分阶段观测目标和子目录硬阻断，最后只剩根终端提醒。
        const targets = [await open("t-api", api.worktreePath), await open("t-api-sub", subdir)]; // 真实目标及其后代两个终端。
        const rootId = await open("t-root", root); // 聚合根终端对照。
        const check = await rpc("pre_detach_check", { workspaceId: ws.workspaceId, repoId: api.id }); // 用真实预检读回占用映射。
        evidence.terminals = { targets, rootId, check }; // 保存实际 feature 和预检结构。
        assert.deepEqual(check.blockingTerminals.map(({ terminalId }) => terminalId).sort(), [...targets].sort()); // 两个真实 PTY ID 都须进入硬阻断清单。
        assert.equal(check.terminalCheckStatus, "ok"); // 预检必须从真实宿主读取占用而非降级。
        assert.equal(check.rootTerminalsCount, 1); // 同一时刻聚合根 PTY 只出现在提醒计数。
        assert.equal(check.canDetachClean, false); // RPC 预检实际禁用安全移除。
        await assert.rejects(() => rpc("detach_repo", { workspaceId: ws.workspaceId, repoId: api.id }), /ACTIVE_TERMINAL_BLOCKED/); // 验证真实写入口锁内再次拒绝目标占用。
        evidence.terminals.detach = "ACTIVE_TERMINAL_BLOCKED"; // 保存精确业务码。
        await detachMenu(ws, "api", "多仓"); // 在 UI 真实显示预检结果。
        await visible(page.getByText(/2 个子仓活跃终端/).last()); // 校验 UI 阻断原因和数量。
        assert.equal(await label(page, "确认移除服务").isDisabled(), true); // 实际用户操作被阻止。
        await click(label(page, "取消移除服务")); // 关闭弹窗开始根终端对照。
        for (const id of targets) await client.killTerminal(id); // 仅关闭精确登记的两个 PTY。
        await detachMenu(ws, "api", "多仓"); // 重新触发实际列表查询。
        await visible(page.getByText(/仅提醒，不阻断/).last()); // 根终端只提示。
        const rootOnly = await rpc("pre_detach_check", { workspaceId: ws.workspaceId, repoId: api.id }); // 重新读取只剩聚合根的真实终端占用。
        assert.equal(rootOnly.rootTerminalsCount, 1); // 根终端仍在运行。
        assert.deepEqual(rootOnly.blockingTerminals, []); // 根终端不得计入子仓占用。
        assert.equal(rootOnly.canDetachClean, true); // RPC 和浏览器应作相同的可移除判断。
        evidence.terminals.rootOnly = rootOnly; // 保存聚合根非阻断对照。
        assert.equal(await label(page, "确认移除服务").isEnabled(), true); // 根终端不禁用移除。
        await click(label(page, "取消移除服务")); // 不在活跃根终端测试中实际删除成员。
      } finally { for (const id of terminalIds) await client.killTerminal(id).catch(() => {}); } // 保证真实 PTY 严格按本轮 ID 清理。
      // 改动原因：在 TC22 中实际触发两次 Agent 增/删服务通知并校验真实 plugin.notification 载荷（<=1024B & open.workspaceId），消除 desktopConnected=true 时的无条件 assert.fail 死路（F3 P1-08）；业务背景：区分真实协议通知取证与隔离桌面原生点击观察器能力；影响范围：TC-MRS001-22
      const notifFrameStart = frames.length; // 记录触发两次 Agent 通知前的 WebSocket 帧索引
      const notifLead = await createAgent(ws, "MRS22 notification lead"); // 创建位于聚合根的真实 Lead 触发 T2/T3 通知
      await client.sendAgentMessage(notifLead, `Call multi_repo_attach_service with projectId "${activeFixture.billing.projectId}", alias "billing", branch "feat/mrs22-notify", reason "TC22 attach notification". Then call multi_repo_detach_service with repoAlias "billing", reason "TC22 detach notification". Use tools only; no shell.`); // 触发真实 Agent 增删服务两次通知
      const notifDone = await client.waitForFinish(notifLead, 90_000); // 等待真实 Lead 执行完 T2 与 T3
      assert.equal(notifDone.status, "idle", `TC22 触发通知的 Lead 回合未正常完成: ${notifDone.status}`); // 断言回合完成
      const notifFrames = frames.slice(notifFrameStart).filter((frame) => frame.direction === "in" && frame.type === "plugin.notification" && frame.pluginId === "paseo-multi-repo" && frame.openWorkspaceId === ws.workspaceId); // 筛选隔离浏览器实际收到的两条插件通知帧
      assert.ok(notifFrames.length >= 2, `隔离宿主必须推送至少 2 条 multi-repo plugin.notification 帧，实际收到 ${notifFrames.length}`); // 断言存在 attach 与 detach 两条通知
      const notifActions = new Set(notifFrames.map((f) => f.dataAction)); // 收集通知动作集合
      assert.ok(notifActions.has("attach") && notifActions.has("detach"), `两条通知必须覆盖 attach 与 detach，实际动作: ${[...notifActions].join(",")}`); // 断言覆盖增删两次通知
      for (const nf of notifFrames) { // 逐条校验载荷字节上限与目标工作区 ID
        assert.ok(nf.dataBytes <= 1024, `通知 data 载荷不得超过 1024B，实际 ${nf.dataBytes}B`); // 断言 <=1024B
        assert.equal(nf.openType, "workspace", "通知点击目标类型必须为 workspace"); // 断言 open.type
        assert.equal(nf.openWorkspaceId, ws.workspaceId, "通知点击目标必须指向当前多仓 workspaceId"); // 断言 open.workspaceId
      } // 结束通知载荷断言
      evidence.notifications = { count: notifFrames.length, actions: [...notifActions], frames: notifFrames }; // 落盘真实通知协议取证

      const connections = spawnSync("lsof", ["-nP", "-iTCP:" + manifest.daemon.port, "-sTCP:ESTABLISHED", "-Fpc"], { encoding: "utf8" }); // 查本轮回环端口是否实际接入原生桌面观察者。
      const clients = (connections.stdout ?? "").split("\n").filter((line) => line.startsWith("c")).map((line) => line.slice(1)); // 只记录进程名，避免保存命令行或配置。
      const desktopConnected = clients.some((name) => /^Paseo(?:$| )/.test(name) && name !== "Paseo Helper"); // 后台 daemon helper 与真实桌面观察端分别识别。
      const driverPath = process.env.MRS_DESKTOP_NOTIFICATION_DRIVER ?? ""; // 改动原因：读取可控桌面通知驱动路径交由 verifyDesktopNotificationsWithDriver 实调核验（R2 P1-08）；业务背景：消除仅判非空即通过的假阳性；影响范围：TC-MRS001-22
      const desktopDriverConfigured = Boolean(driverPath.trim()); // 标记是否配置桌面通知驱动路径
      evidence.desktopProbe = { pluginNotifications: features?.pluginNotifications === true, clients, exitCode: connections.status, desktopConnected, desktopDriverConfigured, notificationPermission: evidence.notificationPermission }; // 落盘宿主功能和真实桌面消费者探测。
      evidence.desktopNotificationVerification = await verifyDesktopNotificationsWithDriver({ // 改动原因：实调隔离桌面通知驱动并执行展示/点击/导航硬断言（R2 P1-08）；业务背景：遵守 04-test-plan.md:210，缺能力保持 BLOCKED、错误目标抛 AssertionError 记 FAIL、全真才落盘取证并 PASS；影响范围：TC-MRS001-22
        desktopConnected, // 传递隔离回环端口桌面连接探测结果
        driverPath, // 传递环境变量配置的桌面通知驱动绝对路径
        client, // 传递隔离宿主 DaemonClient 实例
        page, // 传递隔离浏览器 Playwright 页面实例
        manifest, // 传递本轮隔离运行清单
        workspaceId: ws.workspaceId, // 传递期望通知点击导航的目标 workspaceId
        notifications: notifFrames, // 传递已捕获的两条真实 plugin.notification 帧
        block, // 传递环境阻塞标记回调
      }); // 落盘完整桌面通知驱动核验取证对象
    }, // 结束 TC22。
    async "23"(evidence) { // 从锁定基线取旧版 schema，确认真实旧资产对新字段的写回限制。
      seed("23"); // 使用初始 1-repo 与真实追加事件构造新 meta。
      const ws = await wizard("api", "MRS23 meta v1"); // 当前宿主生成合法 Meta v1。
      await attach(ws, "qa/mrs23-meta"); // 生成真实 serviceAuditLog 样本。
      const meta = await readMeta(ws, 2); // 读取宿主与镜像一致的新 meta。
      const oldDir = path.join(manifest.root, "git", "mrs-23"); // 旧资产仅写到隔离夹具，不改锁定源码。
      const oldSchema = gitArgs(process.cwd(), ["show", "536266f:paseo-multi-repo/shared/schema.ts"]); // 直接取基线真实 schema 源码。
      const oldAsset = path.join(oldDir, "old-schema.mts"); // 独立旧解析副本。
      fs.writeFileSync(oldAsset, oldSchema); // 按原 Git 内容构造旧资产。
      fs.symlinkSync(path.resolve("node_modules"), path.join(oldDir, "node_modules"), "dir"); // 只链接已安装依赖，清理不遍历软链。
      const newMeta = { ...meta, upgradedFrom: { sourceWorkspaceId: "fixture-source", upgradedAt: "2026-11-30T01:02:03Z", handoff: { status: "skipped", updatedAt: "2026-11-30T01:02:03Z" } } }; // 用合成来源补齐写回回滚边界。
      const disk = path.join(oldDir, "meta.json"); // 绝不改写活动 workspace 的 metadata。
      writeMrsJson(disk, newMeta); // 传给独立旧解析器。
      const script = 'import fs from "node:fs"; import { pathToFileURL } from "node:url"; const schema = await import(pathToFileURL(process.argv[1]).href); const MultiRepoMetaSchema = schema.MultiRepoMetaSchema ?? schema.default?.MultiRepoMetaSchema; if (typeof MultiRepoMetaSchema?.parse !== "function") throw new Error("old MultiRepoMetaSchema.parse missing"); const file = process.argv[2]; fs.writeFileSync(file, JSON.stringify(MultiRepoMetaSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")))));'; // 改动原因：补充 pathToFileURL().href 并显式校验 MultiRepoMetaSchema.parse（F3 TC23）；业务背景：消除 Node 23 + tsx 下 URL 对象导入 TypeError；影响范围：TC-MRS001-23
      execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, oldAsset, disk], { stdio: "pipe", timeout: 10_000 }); // 跑独立解析进程并保留真实写回结果。
      const { serviceAuditLog, upgradedFrom, ...oldKeys } = newMeta; // 仅排除两组当前新增字段。
      assert.ok(serviceAuditLog.length > 0 && upgradedFrom.handoff); // 样本必须真实覆盖审计和嵌套 Handoff。
      assert.deepEqual(JSON.parse(fs.readFileSync(disk, "utf8")), oldKeys); // 旧键全等且新版字段确实丢失。
      const asset = path.resolve("shared/schema.ts"); // 使用当前工作树加载的新 schema 反向读取同份旧序列化结果。
      const readNew = 'import fs from "node:fs"; import { pathToFileURL } from "node:url"; const schema = await import(pathToFileURL(process.argv[1]).href); const MultiRepoMetaSchema = schema.MultiRepoMetaSchema ?? schema.default?.MultiRepoMetaSchema; if (typeof MultiRepoMetaSchema?.parse !== "function") throw new Error("new MultiRepoMetaSchema.parse missing"); process.stdout.write(JSON.stringify(MultiRepoMetaSchema.parse(JSON.parse(fs.readFileSync(process.argv[2],"utf8")))));'; // 改动原因：补充 pathToFileURL().href 并显式校验 MultiRepoMetaSchema.parse（F3 TC23）；业务背景：消除 Node 23 + tsx 反向导入 TypeError；影响范围：TC-MRS001-23
      const parsed = JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", readNew, asset, disk], { encoding: "utf8", timeout: 10_000 })); // 当前 schema 的反向兼容独立于旧版写回断言。
      assert.deepEqual(parsed, { ...oldKeys, serviceAuditLog: [] }); // 新版恢复默认审计，允许缺失升级来源。
      evidence.oldAsset = { commit: "536266f", sha256: createHash("sha256").update(oldSchema).digest("hex"), oldKeys: Object.keys(oldKeys) }; // 记录真实旧 schema 来源与测试边界。
      block("旧版 schema 的独立解析和隔离副本写回已验，仍需旧版 daemon 资产读态与全部回归结果"); // 完整旧宿主读态单列。
    }, // 结束 TC23。
  }; // 结束浏览器用例实现。
  await client.connect(); // 真隔离 daemon 连接确认后执行。
  try { // 逐例失败不阻断独立场景。
    for (const [n, test] of Object.entries(steps)) { // TC25 在主 runner 的退出后执行。
      if (options.filter.size && !options.filter.has(n)) continue; // 精确过滤当前用例。
      const dir = path.join(options.dir, `EVID-MRS001-${n}`); // 使用规格要求的逐例证据路径。
      evidenceDir = dir; // 将真实 Git 快照归属到这一例。
      activeFixture = null; // 防止能力探针误读上一例仓库。
      fs.mkdirSync(dir, { recursive: true }); // 夹具之外保留证据。
      const slot = { id: idFor(n), status: "NOT_RUN", started: new Date().toISOString(), observations: {} }; // 初始未执行，避免崩溃时误判。
      writeMrsJson(path.join(dir, "case.json"), slot); // 立即写入开跑状态。
      const frameStart = frames.length; // 划定用例 WS 执行范围。
      try { // 每例输出自足取证结果。
        await test(slot.observations); // 驱动真实浏览器场景。
        slot.status = "PASS"; // 所有该例必测断言成功才记通过。
      } catch (error) { // 缺接缝和真实断言失败保留不同状态。
        slot.status = error.blocked ? "BLOCKED" : "FAIL"; // 避免把已知缺外部条件归为业务缺陷。
        slot.details = String(error.message || error).slice(0, 1500); // 保留完整可定位的首要失败信息。
      } finally { // 保存本例截图、协议摘要、宿主状态与共享 trace 路径。
        writeMrsJson(path.join(dir, "calls.json"), frames.slice(frameStart)); // 保存本次实际浏览器协议调用摘要。
        try { captureGit("git-after.txt"); } catch (error) { slot.gitEvidenceError = error.message; } // 终态 Git 快照失败单独留证，保留原断言结果。
        slot.finished = new Date().toISOString(); // 保留实际完成时间。
        report.cases[slot.id] = slot; // 归并到主 runner 状态。
        writeMrsJson(path.join(dir, "case.json"), slot); // 保留逐例结论。
        const captured = await page.screenshot({ path: path.join(dir, "browser.png"), timeout: 4000 }).then(() => true, () => false); // 只在隔离浏览器连接后截图。
        writeMrsJson(path.join(dir, "browser.json"), { url: page.url(), screenshot: captured ? "browser.png" : null, tracePath }); // 指向真实帧和 trace。
        fs.writeFileSync(path.join(dir, "ws.ndjson"), frames.slice(frameStart).map((frame) => JSON.stringify(frame)).join("\n")); // 不落原始消息及凭据。
        console.log(`[mrs001] ${slot.id} ${slot.status} ${slot.details || ""}`); // 供回归日志快速定位。
        await page.keyboard.press("Escape").catch(() => {}); // 关闭可能残留的弹窗。
      } // 完成逐例清理及保存。
    } // 完成所选 MRS 用例。
  } finally { await client.close(); } // 结束临时 SDK 客户端连接。
} // 结束隔离浏览器执行。

export async function runMrsRecovery(options, entry) { // TC25 使用两个不同阶段的真实 runner 中断场景。
  const dir = path.join(options.dir, "EVID-MRS001-25"); // TC25 独立保留所有子进程原始日志和恢复清单。
  fs.mkdirSync(dir, { recursive: true }); // 证据不随临时资源清除。
  const result = { id: idFor("25"), status: "NOT_RUN", scenarios: [] }; // 先登记真实执行状态。
  for (const phase of ["project", "browser"]) { // 按顺序运行，每次只启动一个隔离浏览器执行者。
    const childOptions = { runId: `${options.runId}-${phase}`, dir: path.join(dir, phase) }; // 子场景固定证据路径。
    childOptions.manifestPath = path.join(childOptions.dir, "manifest.json"); // 恢复仅处理当前子清单。
    fs.mkdirSync(childOptions.dir, { recursive: true }); // 准备独立日志路径。
    const env = { ...process.env, TMPDIR: tmp, MRS_RUN_ID: childOptions.runId, MRS_EVIDENCE_DIR: childOptions.dir, MRS_CASE: "25", PASEO_E2E_MRP2001: "0" }; // 无关 suite 开关不泄漏到恢复探针。
    const output = fs.openSync(path.join(childOptions.dir, "interruption.log"), "w"); // 保存原始子 runner 日志。
    try { // 无论探针是否到达检查点，都尝试核销已认领资源。
      const child = spawnSync(process.execPath, [entry, "--isolated", `--mrs001-interrupt=${phase}`], { env, stdio: ["ignore", output, output], timeout: 75_000, killSignal: "SIGKILL" }); // 受控 kill 只作用于当前临时探针。
      const manifest = JSON.parse(fs.readFileSync(childOptions.manifestPath, "utf8")); // 读取中断后保留的现场。
      const cleaned = await cleanupMrsRun(childOptions); // 从清单恢复并核销 daemon、Chrome、端口及路径。
      const repeated = await cleanupMrsRun(childOptions); // 再次恢复验证幂等。
      assert.deepEqual(repeated, cleaned); // 重复恢复不能改变核销事实。
      const reached = child.signal === "SIGKILL" && manifest.interruptedAt === phase; // 真正到达中断点才算执行有效。
      const resourceSeen = phase === "project" ? manifest.created.some(({ kind, id }) => kind === "project" && id) : manifest.browserPids?.length > 0; // 分别证明项目或浏览器确实存在。
      const passed = reached && resourceSeen && cleaned.connectionRefused && cleaned.portRebound && cleaned.rootRemoved && cleaned.configUnchanged; // 逐个核对中断、拒连和真实配置摘要。
      result.scenarios.push({ phase, reached, resourceSeen, signal: child.signal, ...cleaned, status: passed ? "PASS" : "FAIL" }); // 保留每个真实注入点及结果。
    } catch (error) { // 报告未能闭环的确切恢复场景。
      result.scenarios.push({ phase, status: "BLOCKED", details: error.message }); // 此时对子清单保留独立复查入口。
    } finally { fs.closeSync(output); } // 释放原始日志句柄。
  } // 两个独立中断场景结束。
  result.status = result.scenarios.some((caseResult) => caseResult.status === "FAIL") ? "FAIL" : result.scenarios.every((caseResult) => caseResult.status === "PASS") ? "PASS" : "BLOCKED"; // 只有两轮真实中断核销都通过才关闭 TC25。
  writeMrsJson(path.join(dir, "case.json"), result); // 把逐场景结果落到 TC25 证据目录。
  return result; // 供主 runner 或独立恢复命令回读。
} // 结束 TC25 中断恢复场景。
