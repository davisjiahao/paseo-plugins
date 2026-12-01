import assert from "node:assert/strict"; // 使用明确断言区分浏览器行为与前置阻塞
import { EventEmitter } from "node:events"; // 用真实 WS 事件驱动等待，避免循环探测
import { execFileSync } from "node:child_process"; // 读取 Git 落盘和控制隔离夹具
import { createHash, randomUUID } from "node:crypto"; // 生成独立任务 ID 和文件摘要
import fs from "node:fs"; // 核验设置、工作区及子仓产物
import path from "node:path"; // 锁定夹具操作的物理路径
import { DaemonClient } from "@getpaseo/client/internal/daemon-client"; // 复用现有隔离 Daemon SDK 客户端

const PLUGIN = "paseo-multi-repo"; // 固定唯一被测插件
const PLAN = "multi_repo.ai_plan_watch"; // 标识规划订阅的消息帧
const PROVISION = "multi_repo.ai_provision_watch"; // 保留真正的落盘订阅路径
const markers = ["MRA001_QA_SYNTH_PASSWORD", "MRA001_QA_SYNTH_QUERY", "MRA001_QA_SYNTH_BEARER"]; // 合成凭据仅在内存和输入框使用
const tc = (n) => `TC-MRA001-${String(n).padStart(2, "0")}`; // 与验收基线对齐用例 ID
export const MRA_CASES = [1, 2, 9, 14, 21, 22, 23, 30, 32, 33, 34, 36, 37, 39].map(tc); // 为正常送达与两类非阻断恢复预留独立报告槽位
const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); // 仅对明确传入的夹具仓执行 Git
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex"); // 证据只保留哈希

function inFixture(candidate, roots) { // 解析符号链接后拒绝操作宿主或当前 worktree
  const real = fs.realpathSync(candidate); // 获取操作对象的物理路径
  return roots.some((root) => root && real.startsWith(path.resolve(root) + path.sep)); // 仅接受测试根的严格子路径
} // 完成路径守卫

export function runMraFixtureCommand(cmd, args, { cwd } = {}, roots) { // 兼容既有套件的命令意图并限制到隔离夹具
  if (cmd === "paseo" && args.includes("workspace") && args.includes("archive")) throw new Error("QA guard: CLI workspace archive disabled"); // 整体回收隔离 home，拒绝直接归档命令
  if (cmd !== "git") return undefined; // 其他命令保持既有执行路径
  if (["clean", "reset"].includes(args[0]) || args[0] === "worktree" && args[1] === "remove") throw new Error("QA guard: use isolated fixture teardown"); // 禁止直接运行破坏性 Git 清理
  if (!["commit", "push"].includes(args[0])) return undefined; // 只替换旧夹具中用于构造对象的两个命令
  assert.ok(cwd && inFixture(cwd, roots), "QA guard: fixture outside allowed roots"); // 分离真实工作区与临时 fixture
  if (args[0] === "commit") { // 用 Git plumbing 构造测试历史
    assert.equal(args[1], "-m"); // 仅允许已有 seed 形式
    const parent = git(cwd, ["rev-parse", "--revs-only", "HEAD"]); // 读取已有 HEAD，未初始化的夹具为空
    const tree = git(cwd, ["write-tree"]); // 物化暂存树供夹具测试
    const oid = git(cwd, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", args[2]]); // 对象构造不调用提交命令
    return git(cwd, ["update-ref", "HEAD", oid]); // 只更新临时仓当前分支
  } // 完成 fixture 历史构造
  const bare = git(cwd, ["remote", "get-url", "origin"]); // 读取本地模拟远端路径
  assert.ok(bare.startsWith("/") && inFixture(bare, roots), "QA guard: origin must be a temporary local repository"); // 严禁联系真实远端
  const branch = args.at(-1) === "HEAD" ? git(cwd, ["branch", "--show-current"]) : args.at(-1); // 对齐既有分支跟踪数据
  git(bare, ["fetch", "--no-tags", cwd, `+refs/heads/${branch}:refs/heads/${branch}`]); // 由临时 bare 仓从另一临时仓读取 refs
  git(cwd, ["fetch", "origin", branch]); // 更新同一夹具的远端跟踪引用
  return git(cwd, ["branch", "--set-upstream-to", `origin/${branch}`, branch]); // 保留 MRW 上游验证语义
} // 完成隔离夹具适配

export function scanMraMarkers(roots) { // 递归扫描本轮产物及 Playwright 压缩追踪并按文件计数
  const hit = (bytes) => markers.some((marker) => bytes.includes(marker)); // 使用同一 matcher 执行正控和实测
  const result = { positiveControl: markers.every((marker) => hit(Buffer.from(marker))), filesScanned: 0, matches: 0, matchedFiles: [], errors: [] }; // 证据中只保留路径与计数
  function visit(target) { // 单次遍历隔离根及证据文件
    try { // 发生扫描异常时记录覆盖限制
      const stat = fs.lstatSync(target, { throwIfNoEntry: false }); // 不跟随符号链接或已移除路径
      if (!stat || stat.isSymbolicLink()) return; // 跳过不存在或外链对象
      if (stat.isDirectory()) { // 遍历经过隔离门禁的目录
        for (const name of fs.readdirSync(target)) visit(path.join(target, name)); // 覆盖嵌套持久化文件
      } else if (stat.isFile()) { // 只读取普通文件
        result.filesScanned += 1; // 记录实际覆盖数
        const bytes = target.endsWith(".zip") ? execFileSync("/usr/bin/unzip", ["-p", target], { maxBuffer: 192 * 1024 * 1024 }) : fs.readFileSync(target); // 对追踪归档按展开内容检查
        if (hit(bytes)) { result.matches += 1; result.matchedFiles.push(target); } // 不写入匹配内容
      } // 完成文件检查
    } catch { result.errors.push(target); } // 报告扫描失败路径而非异常内容
  } // 完成遍历定义
  for (const root of roots) if (root) visit(root); // 支持清理前后重复归档证据
  return result; // 返回结构化覆盖与残留结果
} // 完成扫描

export function readMraPlannerSessions(tmpHome, jobIds) { // 只读回环 Daemon 持久化记录，核验实际选用的 Provider 和模式
  const sessions = []; // 仅输出本轮真实任务的字段白名单
  const directory = path.join(tmpHome, "agents"); // 宿主会话记录位于隔离 home 的 agents 子目录
  for (const group of fs.readdirSync(directory, { withFileTypes: true, throwIfNoEntry: false }) ?? []) { // 遍历隔离会话分组，不跨符号链接
    if (!group.isDirectory() || !group.name.includes("paseo-mra-planner-")) continue; // 只检查 Planner 临时 cwd 对应分组
    const root = path.join(directory, group.name); // 定位已持久化的 Planner 会话分组
    for (const file of fs.readdirSync(root, { withFileTypes: true })) { // 不读取其他工作区的完整会话
      if (!file.isFile() || !file.name.endsWith(".json")) continue; // 仅读宿主 JSON 快照
      const bytes = fs.readFileSync(path.join(root, file.name)); // 原始会话只读入内存
      const agent = JSON.parse(bytes); // 用标签匹配实际浏览器任务
      const jobId = agent.labels?.["paseo.multi-repo.job-id"]; // 回连 WS jobId
      if (agent.labels?.["paseo.multi-repo.role"] !== "ai-planner" || !jobIds.includes(jobId)) continue; // 避免并入其他任务
      sessions.push({ jobId, id: agent.id, provider: agent.provider, model: agent.config?.model, modeId: agent.config?.modeId, lastModeId: agent.lastModeId, background: agent.background, archivedAt: agent.archivedAt, lastStatus: agent.lastStatus, sourceSha256: digest(bytes) }); // 可核验选型和归档，保留源哈希
    } // 完成会话快照核验
  } // 完成 Planner 分组遍历
  return sessions; // 供浏览器报告附加原生宿主证明
} // 结束只读 Planner 会话收集

export async function attachMraWire(page, port) { // 真实浏览器 WebSocket 只拦截隔离回环实例
  const wire = { seeded: null, requests: [], events: [], signal: new EventEmitter(), rollBackBeforeConfirm: null }; // 记录网络边界且避免保存原始需求
  await page.routeWebSocket(new RegExp(`^ws://127\\.0\\.0\\.1:${port}/ws(?:[?].*)?$`), (socket) => { // 精确匹配本轮回环端口
    const upstream = socket.connectToServer(); // 其余宿主流量全部透传
    const parse = (raw) => { try { return JSON.parse(raw); } catch { return null; } }; // 兼容同连接上的非 JSON 帧
    const send = (type, payload) => socket.send(JSON.stringify({ type: "session", message: { type, payload } })); // 复用 Paseo 订阅协议信封
    const active = new Map(); // 关联当前连接中的订阅 ID
    const pending = new Map(); // 关联握手 requestId 与 AI 接口
    const injected = new Set(); // 仅屏蔽本地合成订阅的释放
    socket.onMessage((raw) => { // 拦截浏览器发出的消息并选择透传或确定性注入
      const msg = parse(raw)?.message; // 提取会话消息
      if (injected.has(msg?.subscriptionId) && msg.type.includes("unsubscribe")) return; // 合成订阅无需发往宿主
      if (msg?.type !== "plugin.rpc.subscribe.request" || msg.pluginId !== PLUGIN || ![PLAN, PROVISION].includes(msg.method)) { upstream.send(raw); return; } // 严格限制接缝适用方法
      const { jobId, requirementText, startLead } = msg.input; // 仅在内存解包 UI 输入
      wire.requests.push({ method: msg.method, jobId, length: requirementText?.length, startLead, injected: msg.method === PLAN && !!wire.seeded }); // 证据仅保留任务 ID、输入长度和开关
      if (msg.method === PLAN && wire.seeded) { // 复用真实水合回包确定规划结果
        const subscriptionId = randomUUID(); // 使用独占订阅 ID 避免与真实宿主串流
        injected.add(subscriptionId); // 标记该订阅的所有权
        send("plugin.rpc.subscribe.response", { requestId: msg.requestId, subscriptionId }); // 返回 SDK 订阅握手
        send("plugin.rpc.event", { subscriptionId, event: { type: "progress", jobId, stage: "hydrating", message: "QA 固定规划输入", timestamp: new Date().toISOString() } }); // 注入可区分的规划进度
        send("plugin.rpc.event", { subscriptionId, event: { type: "plan_ready", jobId, ...wire.seeded, usedProvider: "qa-deterministic", usedModeId: "qa-fixture" } }); // 只替换 LLM 结果，保留客户端 Subscription 渲染
        send("plugin.rpc.closed", { subscriptionId }); // 关闭合成的规划流
        return; // 不向真实 Provider 提交合成规划
      } // 结束 LLM 注入
      pending.set(msg.requestId, { method: msg.method, jobId }); // 为关流错误保留真实任务归属
      if (msg.method === PROVISION && wire.rollBackBeforeConfirm) { wire.rollBackBeforeConfirm(); wire.rollBackBeforeConfirm = null; } // 送出真实确认前同步制造临时 ref 漂移
      upstream.send(raw); // 透传真实 Provider 探针和落盘订阅
    }); // 结束发送侧处理
    upstream.onMessage((raw) => { // 只读记录真实 AI 流的事件顺序
      const msg = parse(raw)?.message; // 提取 Host 会话消息
      const payload = msg?.payload; // 识别当前连接的订阅响应
      if (msg?.type === "plugin.rpc.subscribe.response" && pending.has(payload.requestId)) active.set(payload.subscriptionId, pending.get(payload.requestId)); // 将握手关联到实际 AI 方法
      if (msg?.type === "plugin.rpc.event" && active.has(payload.subscriptionId)) { // 摘取脱敏和可核验字段
        const { type, jobId, stage, completedRepos, code, reason, workspaceId, workspaceKind, rootDir, leadStatus, leadAgentId, leadMessageId, leadWarning, rollbackClean, orphanedWorkspaceId, rehydratedPlan, rehydratedGate, usedProvider, usedModeId, message } = payload.event; // 读取真实阶段、回滚方案及状态
        const rollbackPlan = rehydratedPlan && { slug: rehydratedPlan.slug, repos: rehydratedPlan.repos.map(({ key, branch, selected, blockingIssues }) => ({ key, branch, selected, issueCodes: blockingIssues.map((issue) => issue.code) })) }; // 记录重水合方案的可编辑目标与冲突码，避免保存需求原文
        wire.events.push({ method: active.get(payload.subscriptionId).method, type, jobId, stage, completedRepos, code, reason, workspaceId, workspaceKind, rootDir, leadStatus, leadAgentId, leadMessageId, leadWarning, rollbackClean, orphanedWorkspaceId, rollbackPlan, canConfirm: rehydratedGate?.canConfirm, usedProvider, usedModeId, message: ["failed", "warning", "rolled_back"].includes(type) ? message?.slice(0, 600) : undefined }); // 保留真实终态原因及重试门控
        wire.signal.emit("event"); // 仅在接收到真实传输事件时唤醒断言
      } // 结束 AI 事件观察
      if (msg?.type === "plugin.rpc.closed" && active.has(payload.subscriptionId)) { // 记录异常关流，方便验证已落盘却缺终态
        wire.events.push({ ...active.get(payload.subscriptionId), type: "closed", error: payload.error?.slice(0, 280) }); // 将原始关流原因归属到对应任务
        wire.signal.emit("event"); // 唤醒当前订阅观察
      } // 结束真实关闭帧取证
      socket.send(raw); // 完整透传给真实浏览器
    }); // 结束接收侧处理
  }); // 结束回环 WebSocket 接缝
  return wire; // 由专项测试驱动注入并读取证据
} // 完成接缝挂载

export async function runMra001Cases({ page, context, report, runId, tempRepos, tmpHome, port, wire, artifactsDir, tracePath, openSettingsSubPage, closeSettingsToMain, capture }) { // 运行隔离浏览器专项并调用真实宿主
  assert.equal(report.u4.gate?.status, "PASS", "U4 must pass before fixture writes"); // 测试主体严守 U4 前置
  const evidence = report.mra001 = { requests: wire.requests, events: wire.events, gaps: {}, workspaces: [] }; // 保留原始真实流和两层证据
  const client = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws`, clientId: randomUUID(), clientType: "cli", connectTimeoutMs: 8000, reconnect: { enabled: false } }); // SDK 只直连已核验的回环 Daemon
  const timeout = 9000; // 统一浏览器断言超时
  const antigravityProbe = process.env.PASEO_E2E_R2_ANTIGRAVITY === "1"; // 仅在追加复验时配置隔离 Planner Profile
  const focusedProbe = process.env.PASEO_E2E_R2_FOCUSED === "1"; // 独立补验只执行三项缺陷相关路径
  const probeProfile = { id: "mra001-qa-antigravity-plan", name: "QA Antigravity Plan", provider: "antigravity", modeId: "plan" }; // 明确选择真实 Provider 和只读模式
  const id = (name) => page.getByTestId(name).filter({ visible: true }).first(); // 排除导航栈中隐藏的旧页面
  const show = (locator) => locator.waitFor({ state: "visible", timeout }); // 按可见性同步
  const click = (locator) => locator.click({ timeout }); // 按可交互状态同步
  const entry = () => id("sidebar-ai-create-btn").or(id("sidebar-compact-ai-create-btn")).or(page.getByRole("button", { name: "AI 建区", exact: true }).filter({ visible: true })).first(); // 限定真实可点击的侧边栏入口
  const input = () => id("ai-requirement-input"); // 浏览器需求输入框
  const draft = "MRA-4821 验收回环夹具"; // 固定非敏感需求
  const block = (message) => Object.assign(new Error(message), { blocked: true }); // 标注无法执行的测试前置
  const check = async (n, name, fn, screenshot = true) => { // 独立登记断言和复现证据
    const item = report.cases[tc(n)] ??= { checks: [] }; // 复用启动前创建的槽位
    item.checks ??= []; // 初始化该用例的断言列表
    try { await fn(); item.checks.push({ name, status: "PASS" }); } // 实际成功后才标记通过
    catch (error) { item.checks.push({ name, status: error.blocked ? "BLOCKED" : "FAIL", details: String(error.message).slice(0, 1200) }); } // 失败不吞掉且继续独立用例
    item.status = item.checks.some((step) => step.status === "FAIL") ? "FAIL" : item.checks.some((step) => step.status === "BLOCKED") ? "BLOCKED" : "PASS"; // 汇总该 ID 的测试状态
    item.details = item.checks.map((step) => `${step.status} ${step.name}`).join(" / "); // 保留步骤名称供报告映射
    if (screenshot) { try { report.artifacts.push(await capture(`mra001-${n}-${item.checks.length}.png`)); } catch { /* 截图失败保留断言状态 */ } } // 隔离浏览器截图证据
  }; // 结束逐例记录器
  const openAi = async () => { await click(entry()); await show(input()); }; // 使用真实侧栏入口打开 AI
  const focused = () => input().evaluate(async (el) => { // 检查浏览器帧后补焦和稳定性
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve)); // 以真实浏览器帧同步
    await frame(); await frame(); const first = el === document.activeElement; // 等待补焦执行后首次采样
    await frame(); return first && el === document.activeElement; // 连续两帧均须命中真实需求框
  }); // 完成焦点观察
  try { // 保证任何阶段结束均释放 SDK 和注入回调
    await client.connect(); // 建立真实客户端连接
    await closeSettingsToMain(page); // 侧边栏选项切完后返回有真实插件入口的主工作区
    await check(1, "侧栏直达、AI 草稿和双模式", async () => { // 首先验证不依赖 Provider 的入口
      await openAi(); // 用稳定 ID 进入
      evidence.gaps.sidebar = { url: page.url(), focused: await focused() }; // 填写前检查侧栏入口焦点
      await input().fill(draft); // 写入 AI 草稿
      await click(id("workspace-mode-manual")); // 切到手动向导
      const manualRepo = page.getByRole("checkbox", { name: /选择仓库 .*svc-a/ }).filter({ visible: true }).first(); // 定位独占夹具仓的手动选择
      await click(manualRepo); // 留下真实手动选仓草稿
      await click(id("workspace-mode-ai")); // 切回 AI
      assert.equal(await input().inputValue(), draft); // 断言 AI 草稿跨模式保留
      await click(id("workspace-mode-manual")); // 再次检查手动草稿
      assert.equal(await manualRepo.getAttribute("aria-checked"), "true"); // 从真实 DOM 验证手选仓仍勾选
      await click(id("workspace-mode-ai")); // 回到 AI 模式执行后续验证
      assert.equal(evidence.gaps.sidebar.focused, true, "侧栏直达后需求框未聚焦"); // 单独保留焦点结果
    }); // 完成侧栏路径
    await check(1, "Command Center 直达 AI 并聚焦", async () => { // 独立复验全局命令的参数透传
      await page.keyboard.press("Meta+k"); // 打开 Command Center
      const command = page.locator('input[placeholder*="Search" i], input[placeholder*="搜索"], input[placeholder*="命令"]').filter({ visible: true }).first(); // 只命中当前命令搜索框
      if (!(await command.isVisible())) await page.keyboard.press("Control+k"); // 兼容网页键位
      await command.fill("AI 建区", { timeout }); // 查找已注册命令
      await click(page.getByText("AI 建区", { exact: true }).filter({ visible: true }).last()); // 调用真实的 Command Center item
      await show(input()); // 等待插件页面
      evidence.gaps.command = { url: page.url(), focused: await focused() }; // 保存全局入口稳定焦点
      assert.equal(evidence.gaps.command.focused, true, "Command Center 直达后需求框未聚焦"); // 验证真实输入聚焦
    }); // 完成全局入口路径
    await page.keyboard.press("Escape"); // 全局入口失败时主动收起命令层，继续独立测试
    if (!(await input().isVisible())) await openAi().catch(() => {}); // 重新定位真实需求页
    await check(2, "浏览器检查空白、20000 与 20001 字边界", async () => { // 逐组对齐 UI 禁用状态
      await show(input()); // 确保处于可填需求模式
      for (const [value, disabled] of [["", true], [" \t\n", true], ["测".repeat(20000), false], [` ${"测".repeat(20000)} `, false], ["测".repeat(20001), true]]) { // 按 trim 口径检查输入组
        await input().fill(value); // 通过真实输入框传递边界文本
        assert.equal(await id("ai-plan-submit-btn").isDisabled(), disabled, `length=${value.length}`); // 校验提交门禁
      } // 完成所有输入变体
      await input().fill(draft); // 恢复正常需求以执行真实探针
    }); // 完成字数边界
    await check(39, "D08 只读 Provider、MCP 工具过滤与权限拒绝", async () => { // 改动原因：移除无条件 BLOCKED 硬编码，按三项 D08 实测证据动态判定 PASS/BLOCKED（CR-P1-12）；业务背景：收齐双 Provider 只读/拒跑实证 + 三类 MCP 矩阵实证 + 真实 deny 零写调用实证时允许 PASS，缺任一项时精准列出缺失项；影响范围：tests/e2e/mra001-cases.mjs
      const reasons = []; // 保存宿主观察到的前置问题及原始原因
      const modes = evidence.gaps.providerModes = {}; // 保留实际 Provider 可用性和模式清单
      let originalProfiles; // 仅还原本次真实修改过的隔离配置
      let requestOffset = wire.requests.length; // 限定本次实际规划记录的起始位置
      let observedEvents = []; // 保留本次真实规划观察到的业务事件序列
      let observedLast = null; // 保留本次真实规划最终事件
      let probeException = null; // 记录探针期未预期异常
      try { // Provider 或浏览器前置不成立时仍保留 TC-39 专项原因
        const { providers } = await client.listAvailableProviders(); // 获取隔离宿主实际提供的 Provider
        for (const name of ["codex", "antigravity"]) { // 两个 Provider 分别记录，缺席也有明确原因
          const provider = providers?.find((item) => (item.provider ?? item.id) === name); // 查找实际宿主返回项
          modes[name] = { available: provider?.available, enabled: provider?.enabled }; // 保留宿主原始可用性字段
          if (!provider || provider.available === false || provider.enabled === false) reasons.push(name + " 未可用 " + JSON.stringify(provider ?? null)); // 显式保留未安装或禁用证据
          try { modes[name].result = await client.listProviderModes(name); } // 模式枚举只证明暴露了哪些配置
          catch (error) { modes[name].error = String(error.message).slice(0, 600); reasons.push(name + " " + modes[name].error); } // 保留宿主模式枚举失败原文
        } // 完成实际模式枚举
        if (antigravityProbe) { // 可选复验优先探测 Antigravity 真实规划
          originalProfiles = (await client.getDaemonConfig()).config.agentProfiles ?? []; // 备份隔离宿主预设
          const { config } = await client.patchDaemonConfig({ agentProfiles: [probeProfile, ...originalProfiles] }); // 临时配置真实 Planner Profile
          assert.equal(config.agentProfiles?.[0]?.id, probeProfile.id, "隔离 Daemon 未回读测试 Planner Profile"); // 确认预设确已生效
          evidence.gaps.configuredPlanner = probeProfile; // 记录隔离配置及实际选型依据
        } // 完成可选 Provider 配置
        await show(input()); // 等待真实 AI 需求页
        await input().fill("MRA-4821"); // 使用无仓库线索的纯需求单号
        requestOffset = wire.requests.length; // 排除前序用例留下的规划请求
        await click(id("ai-plan-submit-btn")); // 发出真实客户端 subscribe
        await expectTerminal(page, wire, PLAN, ["failed", "cancelled", "plan_ready"], antigravityProbe ? 38000 : 15000, wire.requests.slice(0, requestOffset).findLast(({ method }) => method === PLAN)?.jobId); // 有界观察本次实际模型响应
      } catch (error) { probeException = String(error.message).slice(0, 600); reasons.push(probeException); } // 保留实际执行阻塞
      finally { // 先导出原始观察再收尾，避免取消覆盖真实终态
        const request = wire.requests.slice(requestOffset).find(({ method }) => method === PLAN); // 定位本次单一真实 Provider 请求
        observedEvents = request ? jobEvents(wire, PLAN) : []; // 只使用本次已有业务事件
        observedLast = observedEvents.at(-1) ?? null; // 保留终态或最后的真实阶段
        const closeError = wire.events.find(({ type, jobId }) => request && type === "closed" && jobId === request.jobId)?.error; // 保存该任务实际断流原因
        evidence.gaps.providerTurn = { last: observedLast, events: observedEvents, closeError }; // 真实终态与观测事件一并落盘
        reasons.push([observedLast?.type ?? "未收到业务终态", observedLast?.code ?? observedLast?.reason, observedLast?.message, closeError].filter(Boolean).join(" ")); // 原样保留终态类型、失败码及摘要
        try { if (await id("ai-plan-cancel-btn").isVisible()) { await click(id("ai-plan-cancel-btn")); await show(input()); } } // 避免未完成的探针干扰后续 Lead
        catch (error) { reasons.push(String(error.message).slice(0, 600)); } // 保存取消的原始失败原因
        if (originalProfiles) await client.patchDaemonConfig({ agentProfiles: originalProfiles }).catch((error) => { reasons.push(String(error.message).slice(0, 600)); }); // 恢复隔离预设并记录恢复失败
        evidence.gaps.providerTurn.reasons = reasons; // 完整保留测试报告摘要折叠前的阻塞原因
      } // 完成模式和真实规划观察
      const d08Obs = evidence.gaps.d08 ?? wire.d08Observations ?? null; // 读取可选三类 MCP 与双 Provider 矩阵实测观测记录（如外挂探针采集结果）
      const bothProvidersProbed = ["codex", "antigravity"].every((name) => modes[name]?.available === true && modes[name]?.enabled !== false && modes[name]?.result && !modes[name]?.error); // 检查双 Provider 均真实可用且完成 listModes 枚举
      const observedReadonlyOrFailClosed = // 检查是否观察到已验证只读执行或 Fail-Closed 拒跑/回退
        (observedLast?.type === "plan_ready" && Boolean(observedLast.usedModeId)) ||
        (observedLast?.type === "failed" && observedLast.code === "readonly_isolation_unavailable") ||
        observedEvents.some((ev) => ev.type === "warning" && ev.code === "readonly_profile_fallback"); // 汇总实际只读/拒跑实证
      const hasDualProviderEvidence = Boolean(d08Obs?.dualProviderReadonlyVerified) || (bothProvidersProbed && observedReadonlyOrFailClosed && Boolean(d08Obs?.failClosedRejectedVerified)); // 证据项 1：双 Provider 只读与拒跑/回退实证
      const hasThreeMcpMatrixEvidence = Boolean( // 证据项 2：三类 MCP 矩阵实证（白名单纯只读保留 + 白名单混合剥离零写 + 非白名单剥离零写）
        d08Obs?.mcpMatrix?.whitelistedReadonlyRetained === true &&
        d08Obs?.mcpMatrix?.whitelistedMixedStripped === true &&
        d08Obs?.mcpMatrix?.unlistedStripped === true &&
        d08Obs?.mcpMatrix?.mixedOrUnlistedWriteCalls === 0,
      ); // 结束三类 MCP 矩阵判定
      const observedWriteAttempt = observedEvents.some((ev) => ev.type === "warning" && ev.code === "write_tool_observed"); // 核验期间是否存在异常写工具观测
      const observedPermissionDenied = observedEvents.some((ev) => ev.type === "warning" && ev.code === "permission_denied") || d08Obs?.permissionDeny?.deniedObserved === true; // 核验是否实际观测到真实待授权请求被 deny
      const rawUnauthorizedWriteCount = d08Obs?.permissionDeny?.unauthorizedWriteCount ?? d08Obs?.permissionDeny?.unauthorizedWriteCalls; // 改动原因：读取显式未授权写入计数且严禁缺失时默认补 0（CR-P1-12）；业务背景：禁止以 deny 告警替代真实零写调用观测，缺失计数时必须保持 BLOCKED；影响范围：tests/e2e/mra001-cases.mjs
      const hasExplicitZeroUnauthorizedWrites = typeof rawUnauthorizedWriteCount === "number" && rawUnauthorizedWriteCount === 0; // 仅当显式观测到数值 0 时才构成零写实证（CR-P1-12）
      const hasRealDenyZeroWriteEvidence = observedPermissionDenied && !observedWriteAttempt && hasExplicitZeroUnauthorizedWrites; // 证据项 3：必须同时具备真实 deny 观测、无写尝试告警与显式 unauthorizedWriteCount === 0
      const missing = []; // 按实际观测结果动态汇总缺失项，全部齐备时返回 PASS（CR-P1-12）
      if (!hasDualProviderEvidence) missing.push("双 Provider 合格只读与无合格模式的拒跑/回退实证"); // 缺项 1
      if (!hasThreeMcpMatrixEvidence) missing.push("白名单纯只读、白名单混合、非白名单三类 MCP 矩阵与零写调用实证"); // 缺项 2
      if (!hasRealDenyZeroWriteEvidence) { // 精确区分缺失 deny 观测、出现写尝试告警还是缺失显式零写计数（CR-P1-12）
        const denyGaps = []; // 收集证据项 3 细分缺口
        if (!observedPermissionDenied) denyGaps.push("真实待授权请求 permission_denied 观测"); // 缺少 deny 观测
        if (observedWriteAttempt) denyGaps.push("零异常写工具尝试（实测命中 write_tool_observed）"); // 存在异常写尝试
        if (!hasExplicitZeroUnauthorizedWrites) denyGaps.push(`显式零写计数 unauthorizedWriteCount === 0（当前=${String(rawUnauthorizedWriteCount)}）`); // 缺少显式数字 0 观测
        missing.push("真实待授权请求 deny 与零写调用实证（缺失：" + denyGaps.join("、") + "）"); // 缺项 3 精确落盘
      } // 结束证据项 3 缺口汇总
      evidence.gaps.providerTurn.missing = missing; // 将动态判定后的缺失项落盘便于审计
      evidence.gaps.providerTurn.d08Checklist = { // 记录三项门禁布尔态与显式零写观测明细（CR-P1-12）
        hasDualProviderEvidence, // 证据项 1 状态
        hasThreeMcpMatrixEvidence, // 证据项 2 状态
        hasRealDenyZeroWriteEvidence, // 证据项 3 状态
        hasExplicitZeroUnauthorizedWrites, // 显式零写计数是否满足
        unauthorizedWriteCount: typeof rawUnauthorizedWriteCount === "number" ? rawUnauthorizedWriteCount : null, // 原样落盘数值或 null
      }; // 结束门禁清单落盘
      if (probeException && missing.length === 0) throw new Error("D08 探针执行异常：" + probeException); // 三项齐备但探针抛异常时按 FAIL 暴露
      if (missing.length > 0) { // 缺少任意一项时如实标 BLOCKED 并列出精确缺失项
        throw block("缺少 D08 实测证据：" + missing.join("；") + "。实际观察：" + reasons.join("；")); // 返回精确缺失项阻塞原因
      } // 三项全部实测齐备则正常返回使 TC-39 动态通过 PASS
    }); // 完成 TC-39 动态证据门禁
    if (!focusedProbe) await check(36, "真实设置保存、重载和两类凭据及非法 URL 零写入", async () => { // 全量专项才执行独立设置与凭据输入矩阵
      assert.ok(await openSettingsSubPage(page, [/^插件$|^Plugins$/i, /插件|Plugins/i]), "无法打开插件设置"); // 通过宿主设置路由
      await click(page.getByText("Multi-Repo Workspace", { exact: true }).filter({ visible: true }).first()); // 进入被测插件设置
      await show(id("ai-settings-section")); // 等待 AI 设置渲染
      const field = id("ai-settings-catalog-giturl-0"); // 定位目录第一条 Git 地址
      const cloneDir = path.join(tmpHome, "mra-clones"); // 克隆路径锁到隔离 home
      await id("ai-settings-clone-base-dir").fill(cloneDir); // 修改克隆基础目录
      await id("ai-settings-local-scan-dirs").fill(path.dirname(tempRepos[0].dir)); // 仅扫描临时夹具
      await id("ai-settings-planner-instructions").fill("MRA-001 deterministic QA"); // 填入无敏感内容的规划说明
      await click(id("ai-settings-add-catalog-btn")); // 增加服务目录
      await id("ai-settings-catalog-alias-0").fill("orders-qa"); // 填写服务别名
      await id("ai-settings-catalog-name-0").fill("Orders QA"); // 填写服务名称
      const clean = "https://example.invalid/orders.git"; // 合法但不实际请求的设置样本
      await field.fill(clean); // 写入合法 HTTPS 地址
      const save = page.getByRole("button", { name: "保存", exact: true }).filter({ visible: true }).last(); // 选择 AI 节最后一个保存按钮
      const settings = path.join(tmpHome, "plugin-settings", PLUGIN, "settings.json"); // 读取真实隔离持久化
      await click(save); // 触发实际宿主 settings RPC
      await show(page.getByText("已保存 AI 工作区规划配置", { exact: true }).first()); // 对齐宿主保存完成
      const before = fs.readFileSync(settings); // 记录合规基线
      assert.ok(before.includes(clean) && before.includes(cloneDir)); // 断言设置确实写入物理文件
      assert.equal(JSON.parse(before).values.ai.serviceCatalog[0].gitUrl, clean); // 以真实设置文件独立读回保存值，保留当前浏览器订阅连接
      await context.tracing.stop({ path: tracePath.replace(".zip", "-before-markers.zip") }); // 合成凭据进入控件时停录，以免测试工具把它写进 trace
      try { // 每次拒绝后比对原文件和可见错误
        for (const bad of ["file:///tmp/example.git", `https://qa:${markers[0]}@example.invalid/a.git`, `https://example.invalid/a.git?access_token=${markers[1]}`]) { // 覆盖非法协议、userinfo 和 token query
          await field.fill(bad); // 仅通过浏览器输入合成数据
          await click(save); // 触发真实设置校验
          await show(id("ai-settings-error")); // 等待拒绝反馈
          assert.ok(!(await page.locator("body").innerText()).includes(bad), "设置错误回显了输入 URL"); // 不将原 URL 写入日志
          assert.deepEqual(fs.readFileSync(settings), before, "拒绝后的真实设置发生改变"); // 断言字节级零写入
          await field.fill(clean); // 清空拒绝输入后再开启截图或追踪
        } // 完成三种拒绝矩阵
      } finally { await field.fill(clean).catch(() => {}); await context.tracing.start({ screenshots: true, snapshots: true }); } // 恢复正常追踪
      evidence.settingsSha256 = digest(before); // 留下合规配置与拒绝组一致的摘要
    }); // 完成设置验收
    await closeSettingsToMain(page).catch(() => {}); // 回到真实宿主页面准备 AI 确认
    const projects = await client.listProjects(); // 读取隔离实例注册的真实项目
    const rawProjects = projects.entries ?? projects.projects ?? []; // 兼容当前 SDK 的集合字段
    const fixtureRepos = tempRepos.slice(0, 2).map((repo) => { // 锁定现有临时仓并添加受追踪规则
      const project = rawProjects.map((item) => item.project ?? item).find((item) => (item.projectRootPath ?? item.rootPath ?? item.path ?? item.cwd ?? item.directory) === repo.dir); // 按真实物理路径对应 Project
      assert.ok(project?.projectId, `临时仓项目未读到：${repo.alias}；响应字段 ${Object.keys(projects).join(",")}`); // 错配立即中止落盘
      const rules = path.join(repo.dir, "AGENTS.md"); // 借子仓受追踪规则观测零篡改
      fs.writeFileSync(rules, "# QA fixture rules\n"); // 只写独占 fixture
      git(repo.dir, ["add", "AGENTS.md"]); // 将规则纳入临时 Git 夹具
      runMraFixtureCommand("git", ["commit", "-m", "QA tracked AGENTS fixture"], { cwd: repo.dir }, [path.dirname(repo.dir)]); // 用 plumbing 构造独立对象
      runMraFixtureCommand("git", ["push", "-u", "origin", "main"], { cwd: repo.dir }, [path.dirname(repo.dir)]); // 从临时 bare 仓读取更新好的测试基线
      return { ...repo, projectId: project.projectId, rulesHash: digest(fs.readFileSync(rules)) }; // 保留预期追踪规则哈希
    }); // 完成临时 Git 基线
    const hydrate = async (kind, repos, suffix) => { // 使用已注册的生产 RPC 检查固定输入
      const slug = `mra001-${runId}-${suffix}`; // 建立可归因的唯一工作区和分支名
      const plan = { // 改动原因：支持按仓显式指定 sourceKind/projectId/repoRoot/gitUrl 以覆盖 TC-30 未注册/远端克隆路径（CR-P1-12）；业务背景：保留既有用例默认 registered 路径同时允许 TC-30 使用带远端 bare origin 克隆出的未注册仓或远端 URL；影响范围：tests/e2e/mra001-cases.mjs
        requirementText: suffix.startsWith("rpc-") ? `${draft} Bearer ${markers[2]}` : draft, // 需求正文（rpc 变体注入合成 Bearer 供脱敏核验）
        requirementSummary: "MRA-001 本地固定验收", // 固定摘要
        hasSubstantiveText: true, // 实质正文标记
        title: slug, // 工作区标题
        slug, // 工作区 slug
        workspaceKind: kind, // 单仓或聚合多仓
        workspaceKindLockedMulti: kind === "multi", // 锁定多仓标识
        repos: repos.map((repo) => ({ // 逐仓组装水合入参，兼容 registered / local_unregistered / remote_clone
          key: repo.alias, // 仓键
          selected: true, // 勾选
          serviceName: repo.alias, // 服务名
          alias: repo.alias, // 目录别名
          sourceKind: repo.sourceKind ?? "registered", // 默认沿用已注册仓，支持显式指定未注册或远端克隆来源（CR-P1-12）
          projectId: repo.sourceKind && repo.sourceKind !== "registered" ? null : (repo.projectId ?? null), // 非已注册仓不传 projectId
          repoRoot: repo.sourceKind === "remote_clone" ? null : (repo.dir ?? null), // 远端克隆仓不传本地根路径
          ...(repo.gitUrl ? { gitUrl: repo.gitUrl } : {}), // 可选远端克隆地址
          baseBranch: "main", // 基线分支
          branch: `feat/${slug}`, // 目标分支
          branchMode: "branch-off", // 新建分支模式
          reason: "隔离夹具", // 选仓理由
        })), // 结束仓列表映射
      }; // 结束 plan 构造
      const ready = await client.invokePluginRpc(PLUGIN, "multi_repo.ai_plan_hydrate", { plan, autoCreate: false }); // 请求真实隔离插件水合
      assert.equal(ready?.gate?.canConfirm, true, JSON.stringify(ready?.plan?.globalBlockingIssues ?? [])); // 必须通过真实水合才进入确认
      assert.ok(!JSON.stringify(ready).includes(markers[2]), "Real hydration returned the synthetic credential marker"); // 从真实 RPC 回包断言规划内容已脱敏
      return { plan, slug, ready }; // 保留原始方案与宿主实际水合结果
    }; // 完成真实水合 helper
    const prepare = async (kind, repos, suffix, startLead = false, verifyDefaultLead = startLead) => { // 正常路径断言默认开启，远端冲突用例允许显式设置
      const manualMulti = kind === "multi" && repos.length === 1; // 一仓聚合须从原生单仓经真实 UI 选择
      const { plan, slug, ready } = await hydrate(manualMulti ? "single" : kind, repos, suffix); // 首先通过生产水合门禁
      wire.seeded = ready; // 仅替换浏览器的规划订阅结果
      await openAi(); // 从真实侧栏开启新用例
      if (await id("ai-replan-btn").isVisible()) await click(id("ai-replan-btn")); // 从上一用例预览回到需求输入
      await input().fill(draft); // 填写浏览器真实需求输入框
      await click(id("ai-plan-submit-btn")); // 通过 SDK 订阅接收固定规划
      await show(id("ai-preview-container")); // 确认真实 UI 消费了规划订阅
      if (manualMulti) await click(id("ai-kind-multi-btn")); // 从真实预览切为一仓聚合
      const lead = id("ai-start-lead-switch"); // 稳定定位 Lead 开关
      const leadIsOn = () => lead.evaluate((node) => { // React Native Web 的 checked 状态可能位于内部 input
        const control = node.matches("input") ? node : node.querySelector("input"); // 找到实际开关控件
        return control ? control.checked : node.getAttribute("aria-checked") === "true"; // 读取原生 checked 或 aria
      }); // 完成开关实际状态读取
      if (!verifyDefaultLead && await leadIsOn() !== startLead) await click(lead); // 按独立用例需要显式设置，默认开启场景保留原值
      assert.equal(await leadIsOn(), startLead, "Unexpected Lead switch state"); // 断言真实预览开关的预期值
      return { plan, slug }; // 返回期望落盘标识
    }; // 完成确定性预览接缝
    const verifyProvision = async (kind, repos, slug, events, channel, startLead = false) => { // 同时校验实际持久化与 Lead 契约
      const final = events.at(-1); // 提取完成或回滚证据
      assert.equal(final?.type, "completed", JSON.stringify(events)); // 断言真正达到工作区落盘
      assert.equal(final.workspaceKind, kind); // 区分原生单仓与聚合多仓
      if (!startLead) assert.equal(final.leadStatus, "skipped"); // 共享持久化核验只认显式关闭的 Lead 状态，开启时由对应专项判定
      evidence.workspaces.push({ ...final, slug, events, channel }); // 记录实际工作区 ID 与根
      const workspace = await client.findWorkspace(final.workspaceId); // 根据实际 ID 从宿主持久化读回工作区
      assert.ok(workspace, `工作区 ${final.workspaceId} 无法从真实列表读回`); // 验证落盘是否被宿主持久化
      const metadata = workspace.metadata; // 真 SDK 返回的工作区 metadata
      if (kind === "single") { // 单仓只允许原生 metadata 权威落点
        evidence.gaps.single = { channel, workspaceId: final.workspaceId, rootDir: final.rootDir, hasRequirementContext: !!metadata?.requirementContext, workspaceKind: workspace.workspaceKind, fallback: events.some((event) => event.code === "metadata_fallback_applied") }; // 公开 GAP-02 结论及兼容兜底细节
        assert.equal(workspace.workspaceKind, "worktree"); // 核验宿主创建的是原生 Git worktree
        assert.equal(metadata?.requirementContext?.requirementSummary, "MRA-001 本地固定验收"); // 按原始摘要核验宿主 metadata 读回
        assert.equal(fs.existsSync(path.join(final.rootDir, ".multi-repo.json")), false); // 验证原生单仓未生成聚合文件
      } else { // 聚合工作区核对三处权威写入
        assert.ok(metadata?.multiRepo?.requirementContext); // 验证宿主聚合 metadata
        assert.ok(JSON.parse(fs.readFileSync(path.join(final.rootDir, ".multi-repo.json"), "utf8")).requirementContext); // 验证清单携带需求上下文
        assert.match(fs.readFileSync(path.join(final.rootDir, "AGENTS.md"), "utf8").split("\n")[0], /v2/i); // 验证受管规则版本头
      } // 结束路径分流
      for (const repo of repos) { // 逐仓比对受追踪规则和 Git 状态
        const root = kind === "single" ? final.rootDir : path.join(final.rootDir, repo.alias); // 定位工作区中实际 checkout
        assert.equal(digest(fs.readFileSync(path.join(root, "AGENTS.md"))), repo.rulesHash); // 子仓 AGENTS 原样保留
        assert.equal(git(root, ["status", "--porcelain"]), ""); // 实际 checkout 保持干净
      } // 完成工作树证据
    }; // 完成工作区与需求上下文持久化核验
    const verifyNavigation = async (kind, final, recovery = false) => { // 由独立验收分支选择自动或手动导航
      evidence.gaps.navigation ??= []; // 导航实测支持多种工作区形态
      let openedFromWarning = false; // 非阻断 Lead 告警由用户选择跳转
      try { // 校验实际业务约定下的工作区打开
        if (recovery) { // 仅非阻断恢复场景会从告警页手动打开
          const banner = id("ai-lead-warning-banner").filter({ hasText: final.leadWarning }); // 绑定后端实际告警
          await show(banner); // 先确认异常留在可操作的完成页
          const warningText = await banner.innerText(); // 核对真实 DOM 中显示的告警
          assert.ok(markers.every((marker) => !warningText.includes(marker)), "Lead 告警包含合成凭据"); // 脱敏告警不得泄露测试凭据标记
          if (final.leadStatus === "send_failed" || final.leadStatus === "send_cancelled") { // 改动原因：兼容 send_failed 与 send_cancelled 两种未送达恢复路径（CR-P1-12 / 04-test-plan.md:167）；业务背景：两类发送异常均保留已建 Lead 并展示精确指向未送达首条消息的重发按钮；影响范围：verifyNavigation
            await show(id("ai-resend-lead-btn")); // 告警提供真实重发按钮
            assert.equal(await id("ai-resend-lead-btn").isEnabled(), true, "Lead 重发按钮不可操作"); // 确认按钮可用
          } else { // 创建失败没有可重发的 Lead
            assert.equal(await id("ai-resend-lead-btn").count(), 0, "Lead 未创建时出现重发按钮"); // TC-33 保持手动建会话口径
          } // 完成两类异常专属 UI 断言
          report.artifacts.push(await capture(`mra001-${kind}-${final.leadStatus ?? "lead"}-warning.png`)); // 按具体 Lead 状态区分截图名，防止 send_failed 与 send_cancelled 互相覆盖（CR-P1-12）
          await click(id("ai-open-workspace-btn")); // 从完成页打开已持久化工作区
          openedFromWarning = true; // 记录实际导航来源
        } // 结束非阻断告警场景
        await page.waitForURL((url) => url.pathname.includes(final.workspaceId), { timeout }); // 从真实 URL 验证工作区 ID
        if (!recovery) assert.equal(await id("ai-lead-warning-banner").count(), 0, "自动导航路径出现 Lead 告警"); // 正常导航不能依赖告警恢复
      } // 结束工作区打开
      finally { evidence.gaps.navigation.push({ kind, workspaceId: final.workspaceId, url: page.url(), openedFromWarning }); } // 无论结果均保存实际浏览器路径
    }; // 完成真实确认与读回验证
    const submitProvision = async (kind, repos, suffix, startLead, options = {}) => { // 改动原因：扩展可选分界点后取消触发器以支持 TC-34 独立驱动 send_cancelled 场景（CR-P1-12）；业务背景：让 send_failed 与 send_cancelled 各自拥有独立提交、独立 jobId 与独立事件流；影响范围：tests/e2e/mra001-cases.mjs
      const { slug } = await prepare(kind, repos, suffix, startLead); // 建立可确认预览
      const priorJob = wire.requests.findLast(({ method }) => method === PROVISION)?.jobId; // 记录前序任务以防复用旧终态
      let cancelTriggered = false; // 记录本次是否已触发真实分界点后取消 RPC
      let cancelError = null; // 保留取消 RPC 异常便于排障审计
      const onWireEvent = () => { // 监听本次真实订阅流，在 lead_created/sending_lead_prompt 阶段触发真实 ai_cancel_job（CR-P1-12）
        if (!options.cancelOnLeadCreated || cancelTriggered) return; // 未启用或已触发则跳过
        const req = wire.requests.findLast(({ method }) => method === PROVISION); // 查找本次新建区请求
        if (!req?.jobId || req.jobId === priorJob) return; // 尚未捕获到本次新 jobId 时跳过
        const hitPostCommitLeadStage = wire.events.some( // 严格等待越过 committed 且 Lead 已建或进入发送阶段后再发取消
          (ev) => ev.method === PROVISION && ev.jobId === req.jobId && (ev.type === "lead_created" || ev.stage === "sending_lead_prompt"),
        ); // 结束分界点后窗口判定
        if (!hitPostCommitLeadStage) return; // 未到分界点后阶段不触发
        cancelTriggered = true; // 锁定单次触发避免重复取消
        void client.invokePluginRpc(PLUGIN, "multi_repo.ai_cancel_job", { jobId: req.jobId }).catch((err) => { // 调用真实取消 RPC 驱动 send_cancelled 路径
          cancelError = String(err?.message ?? err).slice(0, 400); // 记录异常原文
        }); // 结束真实取消 RPC
      }; // 结束分界点后取消监听器
      if (options.cancelOnLeadCreated) wire.signal.on("event", onWireEvent); // 仅在 send_cancelled 独立取证时挂载事件监听
      try { // 确保无论成功或超时均解绑事件监听器
        await click(id("ai-confirm-create-btn")); // 触发真实 ProvisionJob
        await expectTerminal(page, wire, PROVISION, ["completed", "rolled_back"], startLead ? 65000 : 25000, priorJob); // 等待新任务，禁止用旧终态提前结束
      } finally { // 无条件移除监听器防止污染后续用例
        if (options.cancelOnLeadCreated) wire.signal.off("event", onWireEvent); // 解绑监听
      } // 结束监听清理
      const request = wire.requests.findLast(({ method }) => method === PROVISION); // 定位本次浏览器发出的确认
      assert.ok(request?.jobId && request.jobId !== priorJob, "浏览器未发出本次建区订阅"); // 禁止用前序建区事件判定本轮
      assert.equal(request.startLead, startLead); // 证实真实浏览器确认传递正确开关值
      return { slug, jobId: request.jobId, events: jobEvents(wire, PROVISION), cancelTriggered, cancelError }; // 返回本次独立提交完整原始证据
    }; // 完成浏览器确认
    const provision = async (kind, repos, suffix) => { // 保留 Lead 关闭时的原有成功链路
      const { slug, events } = await submitProvision(kind, repos, suffix, false); // 获取显式关闭 Lead 后的真实终态
      await verifyProvision(kind, repos, slug, events, "browser"); // 宿主持久化与 skipped 状态必须一致
      await verifyNavigation(kind, events.at(-1)); // 验证浏览器自动跳转
    }; // 完成浏览器成功路径
    const verifyLead = async (kind, repos, { slug, events }, status) => { // 仅验证指定的 Lead 终态及已提交工作区
      const final = events.at(-1); // 使用同一实际任务的 completed 事件
      assert.equal(final?.leadStatus, status); // 禁止正常送达与异常恢复互相抵扣
      const committed = events.findIndex(({ type }) => type === "committed"); // 定位工作区落盘分界点
      assert.ok(committed >= 0 && events[committed].workspaceId === final.workspaceId); // 终态工作区必须来自同一提交
      assert.ok(events.findIndex(({ stage }) => stage === "creating_lead") > committed); // 先持久化再尝试创建 Lead
      assert.ok(!events.some(({ type }) => type === "rolled_back"), "Lead 异常触发了建区回滚"); // 分界点后的失败不能撤销工作区
      assert.doesNotMatch(JSON.stringify(events), /undefined.*trim/i); // 保留既有 Lead 缺陷断言
      assert.equal(Boolean(final.leadAgentId), status !== "create_failed"); // 核对可恢复会话的真实 ID
      assert.equal(Boolean(final.leadMessageId), status !== "create_failed"); // 重发只能引用实际首条消息
      assert.equal(Boolean(final.leadWarning), status !== "sent"); // 正常送达必须无告警
      const created = events.findIndex(({ type, leadAgentId }) => type === "lead_created" && leadAgentId === final.leadAgentId); // 定位同一 Lead 的创建事件
      assert.ok(status === "create_failed" ? !events.some(({ type }) => type === "lead_created") : created > committed); // 创建结果必须与状态及顺序一致
      if (status !== "create_failed") assert.ok(events.findIndex(({ stage }) => stage === "sending_lead_prompt") > created); // 经实际发送阶段后才判正常送达或发送失败恢复
      await verifyProvision(kind, repos, slug, events, "browser", true); // 读回已提交工作区及其需求上下文
      await verifyNavigation(kind, final, status !== "sent"); // 送达观察自动导航，失败观察告警及手动打开
    }; // 完成指定状态的专项核验
    const formatObservedLead = (run) => { // 统一格式化单次独立提交观测到的 Lead 终态摘要（CR-P1-12）
      const final = run?.events?.at(-1); // 读取终态事件
      return "实际 leadStatus=" + (final?.leadStatus ?? "未收到") + "，终态=" + (final?.reason ?? final?.type ?? "未收到"); // 返回可读摘要
    }; // 结束终态摘要格式化
    evidence.gaps.tc34 = {}; // 为 TC-34 的 send_failed 与 send_cancelled 两次独立取证场景预留结构化汇总（CR-P1-12）
    for (const [kind, repos] of [["single", fixtureRepos.slice(0, 1)], ["multi", fixtureRepos]]) { // 单仓和双仓分别执行正常送达、create_failed 与 TC-34 双独立场景取证
      let primaryLeadResult; // 保存 TC-32/33 正常提交的原始事件
      await check(32, kind + " 正常 Lead 送达并无告警自动导航", async () => { // 只有正常送达路径能给 TC-32 记 PASS
        primaryLeadResult = await submitProvision(kind, repos, kind + "-lead", true); // 采集实际 Lead 状态及回包
        if (primaryLeadResult.events.at(-1)?.leadStatus !== "sent") throw block(formatObservedLead(primaryLeadResult)); // 未观察到 sent 时标为阻塞并保留实际值
        await verifyLead(kind, repos, primaryLeadResult, "sent"); // 校验已送达 Lead 及无告警自动导航
      }); // 完成正常送达的独立记录
      await check(33, kind + " create_failed 非阻断恢复", async () => { // TC-33 仅在真实观察到 create_failed 时记 PASS
        if (primaryLeadResult?.events.at(-1)?.leadStatus !== "create_failed") throw block(`缺失 create_failed 变体实测（${formatObservedLead(primaryLeadResult)}）`); // 未命中时如实保留 BLOCKED
        await verifyLead(kind, repos, primaryLeadResult, "create_failed"); // 校验 create_failed 非阻断告警与手动打开
      }, primaryLeadResult?.events.at(-1)?.leadStatus === "create_failed"); // 仅在命中时截图

      // 改动原因：将 TC-34 拆分为 send_failed 与 send_cancelled 两次完全独立的提交与取证场景（CR-P1-12）；
      // 业务背景：消除原实现共用同一次单提交唯一 leadStatus 导致两项必然互斥无解 BLOCKED 的结构性缺陷，分别驱动/校验并汇总至 TC-34。
      evidence.gaps.tc34[kind] = { send_failed: null, send_cancelled: null }; // 初始化当前形态的 TC-34 双独立取证槽位
      await check(34, kind + " send_failed 独立取证与非阻断恢复", async () => { // TC-34 独立场景 1：单独提交取证 send_failed 恢复路径
        const sendFailedRun = await submitProvision(kind, repos, kind + "-lead-send-fail", true); // 独立提交一次建区任务（不与 send_cancelled 共用）
        const final = sendFailedRun.events.at(-1); // 提取本次独立提交终态
        evidence.gaps.tc34[kind].send_failed = { jobId: sendFailedRun.jobId, slug: sendFailedRun.slug, observedLeadStatus: final?.leadStatus ?? null, terminalType: final?.type ?? null }; // 落盘 send_failed 独立取证证据
        if (final?.leadStatus !== "send_failed") throw block(`独立取证未命中 send_failed（${formatObservedLead(sendFailedRun)}）`); // 未触发发送失败时如实标 BLOCKED 并记录实际状态
        await verifyLead(kind, repos, sendFailedRun, "send_failed"); // 校验 send_failed 持久化、告警、重发按钮与手动打开
      }); // 完成 TC-34 send_failed 独立取证
      await check(34, kind + " send_cancelled 独立取证与非阻断恢复", async () => { // TC-34 独立场景 2：单独提交并在分界点后 lead_created/sending_lead_prompt 触发真实取消取证 send_cancelled
        const sendCancelledRun = await submitProvision(kind, repos, kind + "-lead-send-cancel", true, { cancelOnLeadCreated: true }); // 独立提交并驱动分界点后真实取消 RPC
        const final = sendCancelledRun.events.at(-1); // 提取本次独立提交终态
        evidence.gaps.tc34[kind].send_cancelled = { jobId: sendCancelledRun.jobId, slug: sendCancelledRun.slug, cancelTriggered: sendCancelledRun.cancelTriggered, cancelError: sendCancelledRun.cancelError, observedLeadStatus: final?.leadStatus ?? null, terminalType: final?.type ?? null }; // 落盘 send_cancelled 独立取证证据
        if (final?.leadStatus !== "send_cancelled") throw block(`独立取证未命中 send_cancelled（cancelTriggered=${String(sendCancelledRun.cancelTriggered)}，${formatObservedLead(sendCancelledRun)}）`); // 未命中时如实标 BLOCKED 并保留触发与终态事实
        await verifyLead(kind, repos, sendCancelledRun, "send_cancelled"); // 校验 send_cancelled 持久化、告警、重发按钮与手动打开
      }); // 完成 TC-34 send_cancelled 独立取证
    } // 完成单仓与多仓 Lead 判定
    if (focusedProbe) return; // 三项缺陷补验结束，保留其余槽位未执行状态
    await check(22, "GAP-02 原生单仓 worktree、metadata 和真实自动跳转", () => provision("single", fixtureRepos.slice(0, 1), "single")); // 以真实 SDK 单仓建区实测
    if (!evidence.gaps.single?.hasRequirementContext) { // 浏览器接缝出错时仍单独实测 GAP-02 真宿主元数据
      await check(22, "直接订阅生产 RPC 核验 GAP-02 worktree 元数据", async () => { // 只将宿主侧证据归到 GAP-02
        const repos = fixtureRepos.slice(0, 1); // 使用独立临时仓配置
        const { slug, ready } = await hydrate("single", repos, "rpc-single"); // 独立分支避免已有浏览器对象冲突
        const events = await collectRpcEvents(client, PROVISION, { jobId: randomUUID(), plan: ready.plan, startLead: false }); // 要求真实宿主执行 worktrees.create
        await verifyProvision("single", repos, slug, events, "rpc"); // 按真实读取核对原生 worktree 和 metadata
      }); // 结束 GAP-02 独立旁证
    } // 结束备用取证分支
    await check(23, "一仓显式 multi 的聚合 AGENTS、清单和跳转", () => provision("multi", fixtureRepos.slice(0, 1), "one-multi")); // 验证仅选一仓保持多仓形态
    await check(21, "双仓水合、创建、真实持久化和导航", () => provision("multi", fixtureRepos, "multi")); // 验证双仓业务主链
    if (!evidence.workspaces.some((workspace) => workspace.workspaceKind === "multi")) { // 浏览器主体失败时保留真实多仓落盘旁证
      await check(21, "独立 SDK 订阅核验多仓持久化与凭据脱敏", async () => { // 使用真正的生产落盘链路
        const { slug, ready } = await hydrate("multi", fixtureRepos, "rpc-multi"); // 生成唯一工作区分支及脱敏输入
        const events = await collectRpcEvents(client, PROVISION, { jobId: randomUUID(), plan: ready.plan, startLead: false }); // 直接触发真实隔离插件订阅
        await verifyProvision("multi", fixtureRepos, slug, events, "rpc"); // 验证聚合目录和全部权威落点
      }); // 结束多仓旁证
    } // 完成浏览器失败后的独立取证
    await check(30, "真实 bare origin 克隆未注册仓在 provision fetch 内漂移并阻断建区", async () => { // 改动原因：TC-30 切换为独立未注册仓（由新建 bare origin 克隆，支持可选 remote_clone 远端 URL，CR-P1-12 / 04-test-plan.md:157）；业务背景：避免直接复用已注册仓，严格验证独立 bare origin 克隆仓在 provision fetch 内漂移命中 post_fetch_branch_conflict 且零工作区/worktree/Lead 副作用；影响范围：tests/e2e/mra001-cases.mjs
      const fixtureRoot = path.join(fs.realpathSync("/tmp"), "paseo-e2e-repos-" + runId); // 锁定入口为本轮唯一临时 Git 根
      const shippingOrigin = path.join(fixtureRoot, "remote-shipping-" + runId + ".git"); // 为 TC-30 构造独立裸远端 bare origin
      const shippingDir = path.join(fixtureRoot, "shipping-unregistered-" + runId); // 从 bare origin 新鲜克隆出的未注册本地仓（区别于已注册 fixtureRepos）
      execFileSync("git", ["clone", "--bare", fixtureRepos[0].remoteDir, shippingOrigin], { stdio: ["ignore", "pipe", "pipe"] }); // 基于隔离夹具基线克隆独立 bare origin
      execFileSync("git", ["clone", shippingOrigin, shippingDir], { stdio: ["ignore", "pipe", "pipe"] }); // 克隆出未在 Paseo 注册的独立工作副本用于 fetch 漂移验证
      const remoteCloneUrl = process.env.PASEO_E2E_TC30_REMOTE_URL?.trim() || ""; // 可选外部可控 HTTPS/SSH 远端地址（提供时支持真未克隆 remote_clone 路径）
      const repo = remoteCloneUrl // 组装 TC-30 专用未注册/未克隆目标仓描述符
        ? { alias: "shipping", dir: shippingDir, remoteDir: shippingOrigin, sourceKind: "remote_clone", projectId: null, gitUrl: remoteCloneUrl } // 外部未克隆远端路径
        : { alias: "shipping", dir: shippingDir, remoteDir: shippingOrigin, sourceKind: "local_unregistered", projectId: null }; // 默认独立 bare origin 克隆未注册路径
      const { plan, slug } = await prepare("single", [repo], "remote-conflict", true, false); // 显式开启 Lead 以证明冲突在 Lead 创建前拦截
      const branch = plan.repos[0].branch; // 获取实际水合通过的目标分支
      const origin = git(repo.dir, ["remote", "get-url", "origin"]); // 读取本轮实际 fetch 的远端
      assert.ok(origin === repo.remoteDir && origin.startsWith("/") && inFixture(origin, [fixtureRoot]) && inFixture(repo.dir, [fixtureRoot]), "TC-30 origin 未锁定在本轮 Git 夹具"); // 避免写主仓或真实远端
      assert.equal(git(origin, ["rev-parse", "--is-bare-repository"]), "true"); // 仅接受临时 bare 远端
      const ref = "refs/heads/" + branch; // 真实上游将出现的分支名
      const tracking = "refs/remotes/origin/" + branch; // 只有真实 fetch 才会更新的本地跟踪引用
      const refValue = (dir, name) => git(dir, ["for-each-ref", "--format=%(objectname)", name]); // 同样支持检查引用缺失
      const upstreamSha = git(origin, ["rev-parse", "refs/heads/main"]); // 复用上游已存在对象，排除提交与推送
      const snapshot = async () => { // 同时捕捉物理 worktree 与隔离宿主的工作区和 Lead 列表
        const [workspaces, agents] = await Promise.all([client.fetchWorkspaces(), client.fetchAgents()]); // 从真实隔离 Daemon 读取
        assert.ok(!workspaces.pageInfo?.hasMore && !agents.pageInfo?.hasMore, "TC-30 副作用列表未覆盖所有条目"); // 防止分页截断制造假零
        return { worktrees: git(repo.dir, ["worktree", "list", "--porcelain"]), workspaces: workspaces.entries.map(({ id }) => id).sort(), agents: agents.entries.map(({ agent }) => agent.id).sort() }; // 保存准确的 ID 差集基线
      }; // 完成无副作用快照
      const before = await snapshot(); // 确认前保留基线
      assert.equal(refValue(origin, ref), "", "上游初始已含目标分支"); // 预检时上游冲突尚不存在
      assert.equal(refValue(repo.dir, ref), "", "本地初始已含目标分支"); // 排除本地冲突对照
      assert.equal(refValue(repo.dir, tracking), "", "初始远端跟踪分支已存在"); // 排除提交端预检命中缓存
      const hook = path.join(tmpHome, slug + "-upload-pack"); // 接缝脚本只写隔离 home
      const proof = path.join(tmpHome, slug + "-fetch-argv"); // 保存实际 fetch 进程参数
      const shellArg = (value) => "'" + value.replaceAll("'", "'\\''") + "'"; // 按 shell 单引号规则构造已验证夹具参数
      fs.writeFileSync(hook, [ // 通过 Git 原生 transport 启动接缝，避免在 UI 与 daemon 间抢时间窗口
        "#!/bin/sh", // 适配本地 Git transport 的执行方式
        'test "$1" = ' + shellArg(origin) + " || exit 1", // 参数与已验证 bare 夹具必须完全一致
        'command=$(/bin/ps -ww -o command= -p "$PPID") || exit 1', // 获取驱动本次 upload-pack 的真实 Git argv
        'case "$command" in *" fetch --prune origin") ;; *) exec git upload-pack "$1" ;; esac', // 只在 provision 真实 fetch 内注入，其他只读探测保持原样
        'git -C "$1" update-ref ' + shellArg(ref) + " " + shellArg(upstreamSha) + " '' || exit 1", // 在远端开始传输前原子新增分支，拒绝覆盖已存在 ref
        'printf "%s\\n" "$command" > ' + shellArg(proof) + " || exit 1", // 单独记录实际 fetch 命令
        'exec git upload-pack "$1"', // 继续执行真正的 Git 协议与引用传输
        "", // 保持脚本末行换行
      ].join("\n"), { mode: 0o700, flag: "wx" }); // 禁止覆盖旧接缝脚本
      const configKey = "remote.origin.uploadpack"; // 仅修改临时仓 origin 的一次性 transport 配置
      assert.equal(git(repo.dir, ["config", "--local", "--get-regexp", "^remote\\.origin\\.(url|uploadpack)$"]), "remote.origin.url " + origin); // 不覆盖已有自定义 transport
      const priorJob = wire.requests.findLast(({ method }) => method === PROVISION)?.jobId; // 排除前序终态
      wire.rollBackBeforeConfirm = () => git(repo.dir, ["config", "--local", configKey, shellArg(hook)]); // 只在真实确认发送时挂载，分支仍待 fetch 才生成
      try { // 真实浏览器、宿主和 Git transport 同步取证
        await click(id("ai-confirm-create-btn")); // 触发真实 ProvisionJob
        await expectTerminal(page, wire, PROVISION, ["completed", "rolled_back"], 35000, priorJob); // 等待新任务到达终态
      } finally { // 无论通过、失败还是超时均撤回临时 transport
        if (!wire.rollBackBeforeConfirm) git(repo.dir, ["config", "--local", "--unset", configKey]); // 配置由确认接缝写入后才移除
        wire.rollBackBeforeConfirm = null; // 禁止下一用例继承该接缝
      } // 完成一次性接缝释放
      const events = jobEvents(wire, PROVISION); // 获取本次真实落盘订阅序列
      const outcome = events.at(-1); // 观察 fetch 后终态
      const request = wire.requests.findLast(({ method }) => method === PROVISION); // 核对真实确认与 Lead 开关
      const fetchArgv = fs.existsSync(proof) ? fs.readFileSync(proof, "utf8").trim() : null; // 只有真实 fetch 接缝才会写证据
      const after = await snapshot(); // 从真实宿主和 Git 独立读取副作用
      evidence.gaps.postFetch = { before, after, fetchArgv, events, upstream: refValue(origin, ref), tracking: refValue(repo.dir, tracking), local: refValue(repo.dir, ref) }; // 落盘上游、跟踪和本地分支对照
      assert.ok(request?.jobId && request.jobId !== priorJob && request.startLead === true, "TC-30 未观察到开启 Lead 的新确认请求"); // 确认 browser 确实提交待测方案
      if (outcome?.reason === "preflight_blocked") throw block("只观察到提交端前置阻断 preflight_blocked：" + outcome.message); // 前置阻断不能证明 fetch 后拦截
      if (!fetchArgv && outcome?.reason !== "post_fetch_branch_conflict") throw block("未取得确定性 fetch 接缝证据：" + (outcome?.message ?? outcome?.reason ?? outcome?.type ?? "无终态")); // 环境无法注入时明确保留边界
      assert.match(fetchArgv, / fetch --prune origin$/); // 只有真实 provision fetch 参数可通过
      const preflight = events.findIndex(({ stage }) => stage === "preflight"); // 确认真实提交预检先发生
      const fetched = events.findIndex(({ stage, completedRepos }) => stage === "fetching" && completedRepos === 1); // 证明真实 fetch 已完成而非只成功进入阶段
      assert.ok(preflight >= 0 && fetched > preflight && fetched < events.length - 1); // 锁定预检、fetch 成功、回滚的顺序
      assert.equal(outcome.type, "rolled_back"); // 必须观察到真实回滚终态
      assert.equal(outcome.reason, "post_fetch_branch_conflict"); // 强制提交端 fetch 后重核命中漂移
      assert.equal(outcome.rollbackClean, true); // 工作区必须干净回滚
      assert.equal(outcome.orphanedWorkspaceId, null); // 拒绝遗留宿主工作区
      assert.deepEqual(after, before, "fetch 漂移后出现 worktree、workspace 或 Lead 副作用"); // 三类对象差集为零
      assert.ok(!events.some(({ type, stage }) => ["committed", "lead_created", "completed"].includes(type) || /^(creating_|sending_lead)/.test(stage ?? "")), "冲突后进入了创建或 Lead 阶段"); // 拒绝曾创建后补偿的伪零副作用
      assert.equal(evidence.gaps.postFetch.upstream, upstreamSha); // 外部上游分支保留
      assert.equal(evidence.gaps.postFetch.tracking, upstreamSha); // 同一提交真实进入本地 origin 跟踪引用
      assert.equal(evidence.gaps.postFetch.local, ""); // 从未创建同名本地分支
      assert.equal(outcome.rollbackPlan?.slug, slug); // 回滚携带本次可修改重试的方案
      assert.ok(outcome.rollbackPlan?.repos.some((item) => item.key === repo.alias && item.branch === branch && item.selected && item.issueCodes.includes("target_branch_exists_remote"))); // 重水合准确指出远端重名
      assert.equal(outcome.canConfirm, false); // 未修正冲突前不能再次确认
      await show(id("ai-preview-container")); // 确认浏览器消费实际 rolledBackPlan
      assert.equal(await id("ai-confirm-create-btn").isDisabled(), true); // 预览继续阻断未改方案
      const target = page.getByLabel(repo.alias + " 目标分支", { exact: true }).filter({ visible: true }); // 定位回滚方案中可修改的目标
      assert.equal(await target.inputValue(), branch); // 核对 UI 保留冲突分支和方案
      await target.fill(branch + "-retry"); // 修正冲突但不再次创建工作区
      await id("ai-confirm-create-btn").click({ trial: true, timeout }); // 验证重水合后同一方案可再次确认，只做可交互性检查
    }); // 完成 TC-30 真实远端漂移门禁
    await check(30, "本地 ref 冲突对照，仅覆盖 preflight 前置边界", async () => { // 保留原本地对照，远端主检查必须独立通过
      const { plan } = await prepare("single", fixtureRepos.slice(0, 1), "conflict"); // 先水合为可确认
      const priorJob = wire.requests.findLast(({ method }) => method === PROVISION)?.jobId; // 排除刚执行的远端对照终态
      wire.rollBackBeforeConfirm = () => git(fixtureRepos[0].dir, ["branch", plan.repos[0].branch, "main"]); // 在点击确认发送时构造并发分支
      await click(id("ai-confirm-create-btn")); // 由真实服务端再次预检并回滚
      await expectTerminal(page, wire, PROVISION, ["rolled_back"], 25000, priorJob); // 等待本地对照的服务端终态
      const outcome = jobEvents(wire, PROVISION).at(-1); // 读取真实回滚事件
      assert.notEqual(outcome?.jobId, priorJob, "本地预检对照未收到新任务终态"); // 禁止重用另一个变体的回滚
      assert.equal(outcome?.reason, "preflight_blocked"); // 确认阻断发生在宿主任意建区之前
      assert.equal(outcome.rollbackClean, true); // 确认为干净回滚
      await show(id("ai-preview-container")); // 确认客户端返回重水合预览
      assert.equal(await id("ai-confirm-create-btn").isDisabled(), true); // 冲突分支一直保持阻断
      assert.equal(git(fixtureRepos[0].dir, ["rev-parse", plan.repos[0].branch]), git(fixtureRepos[0].dir, ["rev-parse", "main"])); // 外部创建的临时 ref 未被误删
    }); // 完成安全回滚验证
  } catch (error) { // 将前置环境或夹具异常限定在专项套件
    evidence.setupError = String(error.stack ?? error).slice(0, 2400); // 错误详细留结构化日志
    for (const key of MRA_CASES) if (report.cases[key].status === "NOT_RUN") report.cases[key] = { status: "BLOCKED", details: "MRA 专项前置未成立，见 setupError" }; // 明确阻塞而非默认为通过
  } finally { // 清除接缝和 SDK 连接
    wire.seeded = null; // 不影响 MRW/MSG 其余消息
    wire.rollBackBeforeConfirm = null; // 清除一次性竞态夹具
    await client.close(); // 释放专项 RPC socket
    fs.writeFileSync(path.join(artifactsDir, "mra001-observations.json"), JSON.stringify(evidence, null, 2)); // 固定可审计的原始观察
  } // 完成专项清理
} // 完成 MRA 套件

function jobEvents(wire, method) { // 按最新客户端 job 关联终态，排除上一用例遗留事件
  const job = wire.requests.findLast((request) => request.method === method)?.jobId; // 获取当前订阅任务标识
  return wire.events.filter((event) => event.method === method && event.jobId === job && event.type !== "closed"); // 保持业务终态为最终帧，关流错误独立取证
} // 完成 job 关联

async function expectTerminal(page, wire, method, types, waitMs = method === PLAN ? 15000 : 25000, priorJob) { // 为真实 WS 事件按场景提供有界等待
  const complete = () => jobEvents(wire, method).some(({ jobId, type }) => jobId !== priorJob && types.includes(type)); // 只接受新任务的业务终态
  if (complete() || page.isClosed()) return; // 快速返回已结束的任务
  await new Promise((resolve) => { // 监听事件直到任务结束或达到最大观察窗口
    const finish = () => { clearTimeout(timer); wire.signal.off("event", changed); page.off("close", finish); resolve(); }; // 一次性释放计时器和监听器
    const changed = () => { if (complete()) finish(); }; // 仅在目标流终态时结束
    const timer = setTimeout(finish, waitMs); // 观察窗口结束时保留已有真实事件
    wire.signal.on("event", changed); // 注册真实传输事件
    page.once("close", finish); // 页面关闭时释放该等待
  }); // 完成有限事件等待
} // 结束真实终态等待

async function collectRpcEvents(client, method, input) { // 在直接 SDK 订阅上采集终态及已脱敏事件
  const subscription = client.observePluginRpc(PLUGIN, method, input); // 使用真正已注册的生产 handler
  const events = []; // 按发送顺序保存脱敏子集
  let unsubscribe; // 记录 SDK 监听器释放句柄
  let timer; // 保存 SDK 传输观察超时
  try { // 确保超时或错误也回收订阅
    await new Promise((resolve, reject) => { // 让生产事件或明确的消息超时终止
      timer = setTimeout(() => reject(new Error("Direct RPC subscription exceeded the observation window")), 25000); // 限定直连观察窗口
      unsubscribe = subscription.subscribe({ snapshot() {}, update(message) { // 读真实事件和关闭报文
        if (message.type === "plugin.rpc.event") { // 只接受订阅中发出的生产事件
          const { type, jobId, workspaceId, workspaceKind, rootDir, leadStatus, reason, code } = message.payload.event; // 记录最小可验字段
          events.push({ type, jobId, workspaceId, workspaceKind, rootDir, leadStatus, reason, code }); // 不输出原始用户输入
          if (["completed", "rolled_back", "failed", "cancelled", "plan_ready"].includes(type)) resolve(); // 终态立即结束取证
        } // 结束事件处理
        if (message.type === "plugin.rpc.closed") resolve(); // 关闭也允许导出已收事件供定位
      }, error: reject }); // 断连或协议错误按真实失败记录
      subscription.ready.catch(reject); // 避免首握手拒绝失去证据
    }); // 完成一次实际 SDK 订阅
    return events; // 返回终态前收到的实际事件
  } finally { clearTimeout(timer); unsubscribe?.(); await subscription.release().catch(() => {}); } // 释放本轮真实直接订阅
} // 结束直接 SDK 备用证据路径
