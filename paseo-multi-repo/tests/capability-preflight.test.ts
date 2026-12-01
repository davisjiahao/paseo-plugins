// 使用纯探针与临时文件验证隔离 E2E 门禁，无需 daemon、桌面或浏览器。
import { execFile } from "node:child_process"; // 启动实际 runner 并替换外部进程边界
import net from "node:net"; // 用临时回环监听者复现端口冲突
import assert from "node:assert/strict"; // 断言能力缺项与 Git 无关的证据输出
import fs from "node:fs/promises"; // 生成共享配置的测试副本
import os from "node:os"; // 将样本留在本次测试临时目录
import path from "node:path"; // 构造配置样本的绝对路径
import test from "node:test"; // 纳入插件默认 npm test
import { pathToFileURL } from "node:url"; // 从测试文件定位真实 ESM 预检模块

test("隔离 E2E preflight 检查 MCP、选中 TC22 时的桌面能力和共享配置指纹", async (t) => { // 逐项核对阻塞原因
  const moduleUrl = pathToFileURL(path.join(__dirname, "e2e", "capability-preflight.mjs")).href; // 通过 ESM 入口运行真实实现
  const { inspectCapabilities, finishPreflight, finalizePreflightReport, sharedConfigDigest } = await import(moduleUrl); // 使用 runner 共用的预检与结算函数
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "mrs-preflight-")); // 创建不含真实凭据的临时配置
  t.after(() => fs.rm(temp, { recursive: true, force: true })); // 回收本测试样本
  const configFile = path.join(temp, "config.json"); // 模拟共享配置路径
  await fs.writeFile(configFile, '{"version":1}'); // 写入原始字节供摘要
  const sha = sharedConfigDigest(configFile); // 记录 preflight 初始摘要
  const tools = ["create_agent", "list_agents", "send_agent_prompt"]; // 模拟真实 Agent MCP 必选入口
  const ready = await inspectCapabilities({ mcpConfigured: true, listTools: async () => tools, desktopProbe: async () => true, desktopRequired: true, shaBefore: sha }); // 全能力用例
  assert.deepEqual([ready.mcpEnabled, ready.agentToolsCount, ready.desktopDriverReady, ready.missing], [true, 3, true, []]); // 配置与实际能力必须同时就绪
  const missing = await inspectCapabilities({ mcpConfigured: true, listTools: async () => ["list_agents", "list_agents"], desktopProbe: async () => false, desktopRequired: true, shaBefore: sha }); // 测试遗漏工具与驱动
  assert.deepEqual(missing.missing, ["MCP_TOOL:create_agent", "MCP_TOOL:send_agent_prompt", "DESKTOP_DRIVER"]); // 缺项有可定位诊断且重复工具不计数
  assert.equal(missing.agentToolsCount, 1); // 唯一关键工具数
  const disabled = await inspectCapabilities({ mcpConfigured: false, listTools: async () => tools, shaBefore: sha }); // 验证明确关闭的隔离配置
  assert.deepEqual(disabled.missing, ["MCP_DISABLED"]); // 关闭即阻断，未选 TC22 免查桌面
  const timed = await inspectCapabilities({ mcpConfigured: true, listTools: () => new Promise(() => {}), shaBefore: sha, timeoutMs: 15 }); // 模拟完全不回包
  assert.deepEqual(timed.missing, ["MCP_TIMEOUT"]); // 预算耗尽即阻塞
  assert.equal(finishPreflight(ready, configFile), true); // 摘要完全相同才允许运行成功结算
  await fs.writeFile(configFile, '{"version":2}'); // 模拟运行期间其他进程改写共享配置
  assert.equal(finishPreflight(ready, configFile), false); // 变化留证并阻止整个 run 报绿
  assert.notEqual(ready.sharedConfigSha256After, sha); // run.json 中保留两侧摘要
  for (const config of [configFile, temp]) { // 同时验证实际字节变化和无法读取配置
    const failed = { overallStatus: "FAIL", preflight: { ...ready, sharedConfigSha256Before: sha, sharedConfigVerified: true } }; // 模拟断言已失败，清理后复核尚未结算
    finalizePreflightReport(failed, config); // 运行 runner 使用的同一总账结算
    assert.equal(failed.overallStatus, "FAIL"); // 断言失败仍对应退出码 1
    assert.equal(failed.preflight.sharedConfigVerified, false); // 配置异常仍留在 preflight 供排障
    assert.equal(Object.hasOwn(failed, "blocker"), false); // 配置异常不能替换断言失败的归因
    const passed = { ...failed, overallStatus: "PASS", preflight: { ...failed.preflight } }; // 其他状态仍应用配置门禁
    finalizePreflightReport(passed, config); // 验证既有阻塞行为
    assert.equal(passed.overallStatus, "BLOCKED"); // 缺少隔离证据时应返回退出码 2
  } // 完成 Retro P2-3 状态优先级矩阵
}); // 结束能力预检矩阵

test("Retro P1-4 DAEMON_NOT_READY 时外部端口监听者只进入诊断", async (t) => { // 故障清理通过实际 CLI runner 取证
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mrs-cleanup-test-")); // 证据与宿主配置副本全部隔离
  t.after(() => fs.rm(root, { recursive: true, force: true })); // 只清理本用例文件
  const harness = path.join(__dirname, "e2e"); // 引用原始 runner 和依赖
  const runner = "paseo-multi-repo.e2e.mjs"; // 从独立目录执行以隔离 artifacts
  for (const file of (await fs.readdir(harness)).filter((name) => name.endsWith(".mjs"))) { // 复用现有 runner 模块
    if (file === runner) await fs.copyFile(path.join(harness, file), path.join(root, file)); // 仅复制入口决定自有产物路径
    else await fs.symlink(path.join(harness, file), path.join(root, file)); // 共享实际被测辅助模块
  } // 完成临时 runner 装配
  await fs.symlink(path.join(__dirname, "..", "node_modules"), path.join(root, "node_modules")); // 按真实 SDK 运行
  const bin = path.join(root, "bin"); // 定位命令替身
  const fakeHome = path.join(root, "fake-home"); // 从空 home 启动，不读取宿主实际配置
  await fs.mkdir(bin); // 生成私有命令目录
  await fs.mkdir(path.join(fakeHome, ".paseo"), { recursive: true }); // 生成无凭据基线目录
  await fs.writeFile(path.join(fakeHome, ".paseo", "config.json"), "{}"); // 让配置摘要可正常前后对比
  await fs.writeFile(path.join(bin, "paseo"), "#!/bin/sh\n# 模拟隔离启动失败且没有 PID 文件\nexit 1\n", { mode: 0o755 }); // 启动和停服均由替身承担
  await fs.writeFile(path.join(bin, "lsof"), "#!/bin/sh\n# 只报告外部端口占用者\nprintf 'p987654\\n'\n", { mode: 0o755 }); // 返回和本轮子进程无关的 PID
  const signals = path.join(root, "signals"); // 记录信号调用且绝不发送真实信号
  const preload = path.join(root, "signals.cjs"); // 让子进程在 runner 加载前应用替身
  await fs.writeFile(preload, [ // 用预加载覆盖信号 API，不需要可杀的外部进程
    'const fs = require("node:fs"); // 记录调用证据',
    'process.kill = (pid, signal) => { // 仿真所有清理信号',
    '  fs.appendFileSync(process.env.FIXTURE_SIGNALS, String(pid) + ":" + String(signal) + "\\n"); // 只记录，绝不发信号',
    '  return true; // 保持调用方的成功路径',
    '}; // 完成信号隔离',
  ].join("\n")); // 将真实换行传给预加载脚本
  const listener = net.createServer(); // 独立端口占用者由测试负责回收
  await new Promise<void>((resolve, reject) => listener.once("error", reject).listen(0, "127.0.0.1", resolve)); // 分配真实外部监听端口
  t.after(() => new Promise<void>((resolve) => listener.close(() => resolve()))); // 关闭测试自有监听器
  const address = listener.address(); // 记录已绑定端口
  assert.ok(address && typeof address === "object"); // 必须使用真实 TCP 端口
  const env = { HOME: fakeHome, PATH: bin + path.delimiter + process.env.PATH, PASEO_DAEMON_PORT: String(address.port), FIXTURE_SIGNALS: signals }; // 显式端口保持已占用
  const exit = await new Promise((resolve) => execFile(process.execPath, ["--require", preload, path.join(root, runner), "--isolated"], { env, timeout: 18_000 }, (error, stdout, stderr) => resolve({ code: error?.code, stdout, stderr }))); // 在子进程执行完整启动失败及清理路径
  const artifactDir = path.join(root, "artifacts"); // 读取本次真实 runner 写下的报告
  const reportName = (await fs.readdir(artifactDir)).find((file) => file.startsWith("e2e-run-")); // 选择实际总账
  assert.ok(reportName, JSON.stringify(exit)); // 若 runner 提前退出则保留子进程诊断
  const report = JSON.parse(await fs.readFile(path.join(artifactDir, reportName), "utf8")); // 读取保存后的诊断
  assert.ok(report.preflight.missing.includes("DAEMON_NOT_READY")); // 启动失败须落盘
  assert.equal(await fs.readFile(signals, "utf8").catch((error) => { if (error.code !== "ENOENT") throw error; return ""; }), "", "外部 PID 的停止信号调用次数必须为 0"); // 模拟端口占用期间任何信号均判失败
  assert.deepEqual(report.cleanup.isolatedPortListenerPids, [987654]); // 外部 PID 只作为诊断
  assert.equal(report.overallStatus, "BLOCKED"); // 保持环境阻塞级别
}); // 结束进程归属反例
