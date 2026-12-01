// 使用纯探针与临时文件验证隔离 E2E 门禁，无需 daemon、桌面或浏览器。
import assert from "node:assert/strict"; // 断言能力缺项与 Git 无关的证据输出
import fs from "node:fs/promises"; // 生成共享配置的测试副本
import os from "node:os"; // 将样本留在本次测试临时目录
import path from "node:path"; // 构造配置样本的绝对路径
import test from "node:test"; // 纳入插件默认 npm test
import { pathToFileURL } from "node:url"; // 从测试文件定位真实 ESM 预检模块

test("隔离 E2E preflight 检查 MCP、选中 TC22 时的桌面能力和共享配置指纹", async (t) => { // 逐项核对阻塞原因
  const moduleUrl = pathToFileURL(path.join(__dirname, "e2e", "capability-preflight.mjs")).href; // 通过 ESM 入口运行真实实现
  const { inspectCapabilities, finishPreflight, sharedConfigDigest } = await import(moduleUrl); // 使用 runner 共用的预检与结算函数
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
}); // 结束能力预检矩阵
