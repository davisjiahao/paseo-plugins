// 启动真实浏览器前实证隔离宿主的 MCP 与可选桌面能力。
import { createHash } from "node:crypto"; // 配置只留下摘要
import fs from "node:fs"; // 只读读取隔离及共享配置
import path from "node:path"; // 验证驱动路径明确
import { pathToFileURL } from "node:url"; // 加载显式配置的桌面驱动

const REQUIRED_AGENT_TOOLS = ["create_agent", "list_agents", "send_agent_prompt"]; // 只计入 E2E 主机的关键 Agent MCP 工具

export function sharedConfigDigest(file) { // 缺失文件与无法读取分别记账
  try { // 直接读取原始字节来识别任意改写
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex"); // 保存摘要，配置内容留在进程内
  } catch (error) { // 启动前和清理后使用同一读法
    return error.code === "ENOENT" ? null : undefined; // null 表示无配置，undefined 表示证据不可用
  } // 结束配置取证
} // 结束共享配置摘要

export function startPreflight(shaBefore) { // 在隔离 daemon 启动前创建报告字段
  return { // 即使 daemon 启动失败也保留完整字段
    mcpEnabled: false, agentToolsCount: 0, desktopDriverReady: null, // 预设尚未观察到的能力状态
    sharedConfigSha256Before: shaBefore ?? null, sharedConfigSha256After: null, // 缺失文件保留 null
    durationMs: null, sharedConfigVerified: shaBefore !== undefined, missing: [], // 明确区分读失败与文件不存在
  }; // 返回可持久化报告
} // 结束预检报告初始化

export async function inspectCapabilities({ mcpConfigured, listTools, desktopProbe, desktopRequired = false, shaBefore, timeoutMs = 5000 }) { // 给两条探针共享一个最多 5 秒的预算
  const started = performance.now(); // 计时仅覆盖能力检查，daemon 启动与清理单独记账
  const result = startPreflight(shaBefore); // 保留启动前的共享文件摘要
  const controller = new AbortController(); // 停止超时 HTTP 请求和桌面握手
  let timer; // 持有单个可清理的截止计时器
  const deadline = new Promise((resolve) => { // 同一截止点适用于两类能力
    timer = setTimeout(() => { resolve("timeout"); controller.abort(); }, timeoutMs); // 先记录超时再取消探针
  }); // 完成截止点登记
  const probe = (check) => Promise.race([deadline, Promise.resolve().then(() => check(controller.signal)).catch(() => "unavailable")]); // 探针异常只记录类别，避免泄漏环境细节
  const [tools, desktop] = await Promise.all([ // 并行读取 MCP 和桌面能力
    mcpConfigured ? probe(listTools) : null, // MCP 配置明确关闭时跳过访问
    desktopRequired ? probe(desktopProbe) : null, // 只有选中的 TC22 需要原生驱动
  ]); // 整体时限不会按探针数量叠加
  clearTimeout(timer); // 全部探针完成后释放计时器
  result.durationMs = Math.round(performance.now() - started); // 留下可核对的实际探针耗时
  result.mcpEnabled = Array.isArray(tools); // 实际可列出工具才认定 MCP 已启用
  const toolNames = new Set(result.mcpEnabled ? tools : []); // 重复回包名称只计一次
  const missingTools = REQUIRED_AGENT_TOOLS.filter((name) => !toolNames.has(name)); // 对照本轮必需入口
  result.agentToolsCount = REQUIRED_AGENT_TOOLS.length - missingTools.length; // 保存关键工具命中数
  result.desktopDriverReady = desktopRequired ? desktop === true : null; // 未选中 TC22 时标记未要求
  if (!mcpConfigured) result.missing.push("MCP_DISABLED"); // 区分配置关闭
  else if (!result.mcpEnabled) result.missing.push(tools === "timeout" ? "MCP_TIMEOUT" : "MCP_UNAVAILABLE"); // 区分实际响应不可用或超时
  else result.missing.push(...missingTools.map((name) => `MCP_TOOL:${name}`)); // 标明缺失工具名
  if (desktopRequired && !result.desktopDriverReady) result.missing.push(desktop === "timeout" ? "DESKTOP_DRIVER_TIMEOUT" : "DESKTOP_DRIVER"); // 选中 TC22 时缺驱动即阻塞
  if (!result.sharedConfigVerified) result.missing.push("SHARED_CONFIG_UNREADABLE"); // 无法证明共享配置基线时终止
  return result; // 交给 runner 写入 run.json
} // 结束有界能力预检

export async function listAgentMcpTools(port, signal) { // 在无密码隔离 daemon 上读取真实只读 MCP 工具清单（兼容 Paseo 0.21.4+ `/mcp` 与 0.18.x `/mcp/agents`）
  const candidateUrls = [
    `http://127.0.0.1:${port}/mcp`,
    `http://127.0.0.1:${port}/mcp/agents`,
  ];
  const probeUrl = async (url) => {
    const request = async (method, params, id) => { // 共用宿主支持的 stateless JSON-RPC 入口
      const response = await fetch(url, { // 上游查验由同一信号及时取消
        method: "POST", signal, // 不调用工具，单纯读协议能力
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, // 支持 JSON 和 MCP SSE 回包
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }), // 保留关联 ID
      }); // 结束 HTTP 请求构造
      if (!response.ok) {
        const err = new Error(`隔离 MCP 请求失败 (${response.status})`);
        err.status = response.status;
        throw err; // HTTP 不可用时由预检记录环境阻塞
      }
      const body = await response.text(); // 解析有限的初始化或工具目录响应
      const message = response.headers.get("content-type")?.includes("text/event-stream") // 兼容 stateless SSE 格式
        ? body.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5))).find((entry) => entry.id === id) // 只取本次请求回包
        : JSON.parse(body); // 普通 JSON 回包直接解码
      if (message?.id !== id || !message.result) throw new Error("隔离 MCP 回包缺少请求结果"); // 异常形状视为能力未证实
      return message.result; // 交给探针验证协议字段
    }; // 结束 MCP 请求辅助函数
    await request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "paseo-e2e-preflight", version: "1" } }, 1); // 使用隔离宿主支持的 stateless 兼容协议
    const tools = []; // 读取全部分页后计算关键工具数
    const cursors = new Set(); // 游标重复时立即阻断
    let cursor; // 第一页使用缺省游标
    do { // 遍历宿主返回的工具列表
      const page = await request("tools/list", cursor ? { cursor } : {}, tools.length + 2); // 用当前页请求 ID 绑定回包
      if (!Array.isArray(page.tools)) throw new Error("隔离 MCP 工具目录格式异常"); // 不把缺失工具清单当作有效回包
      tools.push(...page.tools.map(({ name }) => name)); // 仅采集工具名
      cursor = page.nextCursor; // 承接下一页
      if (cursor && (typeof cursor !== "string" || cursors.has(cursor))) throw new Error("隔离 MCP 工具分页游标无效"); // 防工具目录被截断或循环
      cursors.add(cursor); // 登记本轮返回的游标
    } while (cursor); // 无下一页时完成
    return tools; // 汇报真实 Agent MCP 工具清单
  };
  let lastError;
  for (let i = 0; i < candidateUrls.length; i += 1) {
    try {
      return await probeUrl(candidateUrls[i]);
    } catch (err) {
      lastError = err;
      if (err?.status !== 404 || i === candidateUrls.length - 1) throw err;
    }
  }
  throw lastError ?? new Error("隔离 MCP 请求失败");
} // 结束 MCP 工具探针

export async function probeDesktopDriver(driverPath, context) { // TC22 启动前查验驱动模块及真实连接
  if (!driverPath || !path.isAbsolute(driverPath)) return false; // 只有明确指定的绝对路径可以被加载
  const loaded = await import(pathToFileURL(driverPath).href); // 复用 TC22 的 default/具名导出约定
  const driver = loaded.default ?? loaded; // 允许两种 ESM 包装
  if (typeof driver.probe !== "function" || typeof driver.verifyNotifications !== "function") return false; // 必须能握手并完成实际通知断言
  return await driver.probe(context) === true; // 预检时 workspaceId 为空，实际选择记录由 TC22 验证
} // 结束桌面能力预检

export function finishPreflight(preflight, sharedConfigFile) { // 所有隔离资源清理之后核对共享配置
  const shaAfter = sharedConfigDigest(sharedConfigFile); // 重取共享配置的原始字节摘要
  preflight.sharedConfigSha256After = shaAfter ?? null; // 保存结束时取证结果
  preflight.sharedConfigVerified &&= shaAfter !== undefined && shaAfter === preflight.sharedConfigSha256Before; // 只有两次可读且摘要一致才放行
  return preflight.sharedConfigVerified; // runner 据此阻断验收状态
} // 结束共享配置结算

export function finalizePreflightReport(report, sharedConfigFile) { // 将配置证据和断言失败级别一起结算
  if (!report.preflight || finishPreflight(report.preflight, sharedConfigFile) || report.overallStatus === "FAIL") return; // 配置异常留在 preflight，断言 FAIL 保留退出码 1
  report.overallStatus = "BLOCKED"; // 仅将尚无断言失败的运行归类为环境阻塞
  report.blocker ??= { reason: "BLOCKED(env)", summary: "SHARED_CONFIG_CHANGED_OR_UNREADABLE" }; // 保留已有环境阻塞原因
} // 完成总账结算
