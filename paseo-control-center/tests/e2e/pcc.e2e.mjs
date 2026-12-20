/**
 * paseo-control-center M5 隔离真浏览器 Playwright E2E 验收脚本（TC-PCC-pcc-025 含 TC-PCC-pcc-016 真实 UI 闭环）。
 *
 * 改动原因：新增隔离真浏览器 E2E 套件验证单入口壳层、4-Tab、Settings 校验与焦点保留、Codex 显式接管与字节级还原、
 * MCP 故障隔离（M1 15/15）与真实点击 M2 重启按钮（恰 1 次 pcc.mcp.restart_server）、全链路零明文泄露与资源彻底释放；
 * 业务背景：补齐 Ticket 06（M5）最终浏览器验收门禁，严格隔离宿主机真实 ~/.paseo / ~/.codex / ~/.gemini / ~/.claude / ~/.pi / ~/.config/magpie；
 * 影响范围：paseo-control-center/tests/e2e/pcc.e2e.mjs 及 /tmp/pcc-quick-import-qa/。
 */

import { execFileSync } from "node:child_process"; // 引入无 shell 子进程执行器驱动隔离 paseo Daemon 与进程隔离核验
import crypto from "node:crypto"; // 引入 SHA-256 与随机 ID 生成用于字节级还原和哨兵凭据构造
import fs from "node:fs"; // 引入文件系统 API 管理隔离沙箱与落盘验收汇总
import http from "node:http"; // 引入原生 HTTP 构造本地回环 M1/M2 MCP 上游桩
import { createRequire } from "node:module"; // 引入 CommonJS require 加载本机全局 Playwright
import net from "node:net"; // 引入 net 模块探测空闲回环端口并校验端口彻底释放
import os from "node:os"; // 引入 os 模块仅用于获取真实宿主机目录做只读零污染基线核验
import path from "node:path"; // 引入 path 模块进行严格路径拼接与白名单守卫
import { DatabaseSync } from "node:sqlite"; // 在测试沙箱创建 CC Switch 合成 SQLite 源
import { Readable } from "node:stream"; // 引入 Readable.toWeb 构造零代理回环 fetch 适配器
import { Client } from "@modelcontextprotocol/sdk/client/index.js"; // 引入 MCP SDK 客户端对接本地数据面 /mcp/codex
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"; // 引入 Streamable HTTP 客户端传输
import { Server } from "@modelcontextprotocol/sdk/server/index.js"; // 引入 MCP SDK 服务端构造 M1/M2 上游桩
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"; // 引入 Streamable HTTP 服务端传输
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"; // 引入标准工具列表与调用 Schema
import {
  createHttpAuditState,
  evaluateHttpZeroLeakAudit,
  trackCdpEventStreamsForAudit, // 用浏览器原请求 ID 跟踪 SSE 字节
  trackHttpResponseForAudit,
} from "./http-audit.mjs"; // 引入抽离的 HTTP/SSE 零泄露审计纯模块（关闭 S16）
import { runProviderQuickSetupE2ESuite } from "./provider-quick-setup.e2e.mjs"; // 接入 PQS-01/02 预设、拉取、手填与旧回包守卫浏览器测试套件

const require = createRequire(import.meta.url); // 在 ESM 模块中创建 require 加载 Playwright
const PLAYWRIGHT_PATH = // 读取 Playwright 模块路径（默认指向本机 Homebrew 全局安装）
  process.env.PASEO_E2E_PLAYWRIGHT_PATH || "/opt/homebrew/lib/node_modules/playwright";
const { chromium } = require(PLAYWRIGHT_PATH); // 加载 Playwright Chromium 驱动

const CHROME_EXECUTABLE = // 真实 Google Chrome 可执行文件路径
  process.env.PASEO_E2E_CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PASEO_APP_URL = process.env.PASEO_APP_URL || "https://app.paseo.sh"; // Paseo Web App 地址
const IS_ISOLATED = // 默认强制隔离模式，支持显式 --isolated 参数或环境变量
  process.argv.includes("--isolated") || process.env.PASEO_E2E_ISOLATED !== "0";

const PLUGIN_ROOT_DIR = path.resolve(import.meta.dirname, "../.."); // 被测插件根目录 paseo-control-center
const ARTIFACTS_DIR = process.env.PASEO_E2E_ARTIFACTS_DIR || "/tmp/pcc-quick-import-qa"; // 允许实施自测与独立 QA 分目录留证
const SCREENSHOTS_DIR = path.join(ARTIFACTS_DIR, "screenshots"); // 实景对比截图子目录
const SUMMARY_PATH = path.join(ARTIFACTS_DIR, "e2e-summary.json"); // 标准化验收汇总 JSON 路径
const RUN_ID = `${Date.now()}`; // 本次运行唯一时间戳标识
const REAL_TMP_DIR = fs.realpathSync("/tmp"); // 解析 /tmp 真实物理路径防止 macOS /private/tmp 符号链接差异

const SANDBOX_ROOT = path.join(REAL_TMP_DIR, `pcc-e2e-${RUN_ID}`); // 本次 E2E 独占临时沙箱根目录
const SANDBOX_HOME = path.join(SANDBOX_ROOT, "home"); // 隔离用户 HOME 目录（重定向全部 CLI 配置根）
const TMP_PASEO_HOME = path.join(SANDBOX_HOME, ".paseo"); // 隔离 Paseo 数据目录
const SANDBOX_XDG_CONFIG = path.join(SANDBOX_HOME, ".config"); // 隔离 XDG_CONFIG_HOME 目录
const SANDBOX_TMPDIR = path.join(SANDBOX_ROOT, "tmp"); // 隔离临时目录 TMPDIR
const CHROME_USER_DATA_DIR = path.join(SANDBOX_ROOT, "chrome-profile"); // Chrome 独立用户配置目录（绝不污染日常浏览器）

// 在 E2E runner 进程内注入无害合成宿主哨兵变量，用于验证 Daemon 与 Chrome 均严格隔离不继承宿主环境（关闭 S15）
const HOST_ENV_SENTINEL_KEY = "PCC_E2E_HOST_SENTINEL"; // 宿主进程环境隔离探测哨兵键
const HOST_ENV_SENTINEL_VALUE = `pcc-e2e-host-sentinel-${RUN_ID}-no-inherit`; // 无害合成哨兵值（严禁落盘原值）
process.env[HOST_ENV_SENTINEL_KEY] = HOST_ENV_SENTINEL_VALUE; // 注入当前 runner 进程环境作为反例基线

// 构造本次运行专用的高熵测试哨兵凭据（绝非真实密钥，用于验证全链路零泄露）
const GATEWAY_BEARER_TOKEN = `pcc_e2e_gw_tok_${RUN_ID}_a1b2c3d4e5f6`; // 预置到本地 Vault 的网关 Bearer Token
const PROVIDER_SENTINEL_KEY = `sk-e2e-provider-sentinel-${RUN_ID}-9f8e7d6c`; // 预置到 Vault 的 Provider 哨兵密钥
const MCP_SENTINEL_AUTH_HEADER = `Bearer tok-e2e-mcp-sentinel-${RUN_ID}-4a5b6c7d`; // 预置到 Vault 的 M1 上游认证头哨兵
const M1_PRESERVED_CUSTOM_HEADER_NAME = "X-M1-Preserved"; // 预置到 M1 的非敏感自定义头名（用于 S01 UI 停启后保留断言）
const M1_PRESERVED_CUSTOM_HEADER_VALUE = `m1-custom-keep-${RUN_ID}`; // 预置到 M1 的自定义头值（验证 UI 停启不丢失非敏感配置）
const M1_PRESERVED_ARGS = ["--m1-s01-keep-arg", "v1"]; // 预置到 M1 的 args 字段（验证 UI 停启不丢失 args）
const LEGACY_CODEX_INLINE_SECRET = `legacy-codex-inline-secret-${RUN_ID}-90421`; // 未入 Vault 且无 sk- 前缀的旧私密哨兵（关闭 S16）
const LEGACY_CODEX_NUMERIC_SECRET = "987654321"; // 无前缀非字符串数值型敏感字段哨兵（验证 S03 Takeover Preview DOM/WS 0 命中）

const QI_IMPORT_KEY = `sk-qi-import-${RUN_ID}-synthetic`; // 文件读取到 Vault 的测试哨兵
const QI_ZCODE_KEY = `sk-qi-zcode-${RUN_ID}-synthetic`; // Magpie zcode 登录读取到 Vault 的测试哨兵
const QI_FILLED_KEY = `sk-qi-filled-${RUN_ID}-synthetic`; // 用户补齐后仅允许出现在授权 RPC 入参与 Vault

// 构造严格隔离的白名单 Daemon 环境变量（对齐 S04：PASEO_CC_GATEWAY_TOKEN 与隔离 Vault 网关 Token 严格一致，绝不继承宿主哨兵）
const ISOLATED_ENV = {
  PATH: process.env.PATH || "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", // 保留系统工具检索路径
  HOME: SANDBOX_HOME, // 重定向 HOME 至沙箱目录
  PASEO_HOME: TMP_PASEO_HOME, // 重定向 PASEO_HOME 至沙箱 .paseo
  XDG_CONFIG_HOME: SANDBOX_XDG_CONFIG, // 重定向 XDG_CONFIG_HOME 至沙箱 .config
  TMPDIR: SANDBOX_TMPDIR, // 重定向 TMPDIR 至沙箱 tmp
  USER: process.env.USER || "pcc-sandbox", // 透传非敏感用户名标识
  LANG: process.env.LANG || "en_US.UTF-8", // 透传 UTF-8 区域设置
  NODE_ENV: "test", // 标注测试环境
  PASEO_CC_GATEWAY_TOKEN: GATEWAY_BEARER_TOKEN, // 对齐 S04：与隔离 Vault 网关 Token 完全一致以启用真实可用的 env_key 引用模式
};

// 构造严格隔离的白名单浏览器环境变量（绝不继承宿主哨兵、亦不暴露任何 PCC 网关凭据，关闭 S15）
const BROWSER_ISOLATED_ENV = {
  PATH: process.env.PATH || "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", // 仅保留必要系统 PATH
  HOME: SANDBOX_HOME, // 重定向浏览器 HOME 至沙箱目录
  XDG_CONFIG_HOME: SANDBOX_XDG_CONFIG, // 重定向浏览器 XDG_CONFIG_HOME 至沙箱目录
  TMPDIR: SANDBOX_TMPDIR, // 重定向浏览器 TMPDIR 至沙箱临时目录
  USER: process.env.USER || "pcc-sandbox", // 透传非敏感用户名标识
  LANG: process.env.LANG || "en_US.UTF-8", // 透传 UTF-8 区域设置
  NODE_ENV: "test", // 标注测试环境
};

const VAULT_SENTINEL_SECRETS = [ // 仅 Vault 允许持有的敏感明文串（快照 blob 亦不得出现）
  GATEWAY_BEARER_TOKEN,
  PROVIDER_SENTINEL_KEY,
  MCP_SENTINEL_AUTH_HEADER,
  MCP_SENTINEL_AUTH_HEADER.replace(/^Bearer\s+/i, ""),
  QI_IMPORT_KEY, QI_ZCODE_KEY, QI_FILLED_KEY, // 复用 DOM、WS、HTTP 和磁盘审计
];
const ALL_SENTINEL_SECRETS = [ // 汇总所有需 DOM/WS/HTTP/RPC/非豁免盘面零泄露审计的敏感明文串（含 S03 数值敏感哨兵）
  ...VAULT_SENTINEL_SECRETS,
  LEGACY_CODEX_INLINE_SECRET,
  LEGACY_CODEX_NUMERIC_SECRET,
];

/**
 * 计算 Buffer 或 UTF-8 字符串的 SHA-256 十六进制摘要（用于接管变更与字节级还原校验）。
 */
function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex"); // 返回 64 位小写十六进制哈希
}

/**
 * 脱敏函数：替换字符串中任意哨兵凭据及其 URL/Base64 形态，确保落盘日志与汇总零泄露。
 */
function redactText(text) {
  let out = String(text ?? ""); // 统一转为字符串
  for (const secret of ALL_SENTINEL_SECRETS) { // 逐一替换原始、URL 编码与 Base64 编码形态
    const forms = [
      secret,
      encodeURIComponent(secret),
      Buffer.from(secret, "utf8").toString("base64"),
    ];
    for (const form of forms) {
      if (form && out.includes(form)) {
        out = out.split(form).join("[REDACTED]"); // 全部替换为脱敏占位符
      }
    }
  }
  return out; // 返回已脱敏文本
}

/**
 * 检测文本中是否包含指定哨兵凭据集合（原始、URL 编码、Base64、JSON 转义四形态）。
 */
function findLeakedSecrets(text, secretList = ALL_SENTINEL_SECRETS) {
  const source = String(text ?? ""); // 转为字符串
  const hits = []; // 收集命中的脱敏标签（绝不记录明文值）
  for (let i = 0; i < secretList.length; i += 1) {
    const secret = secretList[i]; // 当前哨兵凭据
    const variants = [
      { kind: "raw", val: secret }, // 原始明文形态
      { kind: "url", val: encodeURIComponent(secret) }, // URL 编码形态
      { kind: "base64", val: Buffer.from(secret, "utf8").toString("base64") }, // Base64 编码形态
      { kind: "json", val: JSON.stringify(secret).slice(1, -1) }, // JSON 字符串转义形态
    ];
    for (const v of variants) {
      if (v.val && source.includes(v.val)) {
        hits.push(`secret#${i}:${v.kind}`); // 仅记录编号与形态，绝不回显明文
      }
    }
  }
  return hits; // 返回全部泄露命中列表
}

/**
 * 探测指定区间内可用的空闲回环 TCP 端口（仅绑定 127.0.0.1）。
 */
async function probeFreeLoopbackPort(minPort, maxPort) {
  const tryPort = (port) =>
    new Promise((resolve) => {
      const srv = net.createServer(); // 创建一次性探测服务器
      srv.once("error", () => resolve(null)); // 被占用时返回 null
      srv.listen(port, "127.0.0.1", () => {
        const assigned = srv.address()?.port ?? null; // 读取实际分配端口
        srv.close(() => resolve(assigned)); // 立即关闭释放端口
      });
    });

  for (let p = minPort; p <= maxPort; p += 1) { // 在优先区间顺序试探
    const ok = await tryPort(p);
    if (ok) return ok;
  }
  return await tryPort(0); // 区间均占满时退回系统随机回环端口
}

/**
 * 检测给定回环端口当前是否已完全释放（可重新 bind）。
 */
async function isLoopbackPortFree(port) {
  if (!Number.isInteger(port) || port <= 0) return true; // 无效端口视为无需检查
  return new Promise((resolve) => {
    const srv = net.createServer(); // 尝试临时绑定验证释放状态
    srv.once("error", () => resolve(false)); // 绑定失败说明仍有进程监听
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true))); // 绑定成功并立即释放
  });
}

/**
 * 检测指定 PID 进程是否已完全退出（使用 kill(pid, 0) 无害探活）。
 */
function isPidExited(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true; // 无有效 PID 视为已退出
  try {
    process.kill(pid, 0); // 信号 0 仅探测存活
    return false; // 进程仍在运行
  } catch (err) {
    return err?.code === "ESRCH"; // ESRCH 表示进程彻底消失
  }
}

/**
 * 白名单安全子路径校验：确保清理目标严格位于 REAL_TMP_DIR 下，杜绝误删任何宿主目录。
 */
function isStrictSubpath(targetPath, allowedRoot) {
  if (!targetPath || typeof targetPath !== "string") return false; // 拒绝空路径
  const resolvedTarget = path.resolve(targetPath); // 规范化目标路径
  const resolvedRoot = path.resolve(allowedRoot); // 规范化允许根目录
  const realTarget = fs.existsSync(resolvedTarget) ? fs.realpathSync(resolvedTarget) : resolvedTarget; // 解析物理路径防软链绕过
  const realRoot = fs.realpathSync(resolvedRoot); // 解析根目录物理路径
  if (realTarget === realRoot) return false; // 绝不允许删除根目录自身
  const rel = path.relative(realRoot, realTarget); // 计算相对路径
  return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel)); // 严格真子路径才放行
}

/**
 * 白名单安全递归删除临时目录。
 */
function safeRemoveTmpDir(dirPath) {
  if (!isStrictSubpath(dirPath, REAL_TMP_DIR)) { // 触发越界守卫立即拒绝
    throw new Error(`Refusing to delete path outside ${REAL_TMP_DIR}: ${dirPath}`);
  }
  if (!fs.existsSync(dirPath)) return true; // 已不存在直接返回成功
  fs.rmSync(dirPath, { recursive: true, force: true }); // 执行递归删除
  return !fs.existsSync(dirPath); // 复核已彻底消失
}

/**
 * 无 shell 安全执行外部命令（支持自定义隔离 env）。
 */
function execSafe(cmd, args, options = {}) {
  return execFileSync(cmd, args, {
    encoding: "utf8", // 返回 UTF-8 字符串
    stdio: ["ignore", "pipe", "pipe"], // 捕获 stdout/stderr
    timeout: options.timeout ?? 20_000, // 默认 20s 超时
    cwd: options.cwd ?? REAL_TMP_DIR, // 默认固定 cwd 为 REAL_TMP_DIR
    env: options.env ?? ISOLATED_ENV, // 默认使用隔离环境变量
  });
}

/**
 * 只读采集宿主机真实关键目录快照（仅记录存在性、大小与 mtime，绝不读写内容或修改任何文件）。
 */
function captureRealHostSnapshot() { // 宿主隔离仅检查元数据
  const realHome = os.homedir(); // 获取路径用于 stat 检查
  const targets = [".paseo/config.json", ".paseo/control-center/config.json", ".paseo/control-center/secrets.json", ".codex/config.toml"]; // 核对现有流程涉及的路径
  return Object.fromEntries(targets.map((name) => { // 不读取任何真实用户配置的内容
    const info = fs.statSync(path.join(realHome, name), { throwIfNoEntry: false }); // 只观察存在性与修改时间
    return [name, info ? { size: info.size, mtimeMs: info.mtimeMs, ino: info.ino } : null]; // 原子替换也会反映在元数据
  })); // 合成沙箱另做字节级复核
}

/** 比较真实宿主文件元数据。 */
function verifyRealHostUnchanged(beforeSnap) { // 配合隔离进程环境验证无宿主写入
  const afterSnap = captureRealHostSnapshot(); // 仍只检查元数据
  const diffs = Object.keys(beforeSnap).filter((name) => JSON.stringify(beforeSnap[name]) !== JSON.stringify(afterSnap[name])); // 只报告受影响路径
  return { ok: diffs.length === 0, diffs }; // 真实宿主不读取凭据文件内容
}

/**
 * 构造本地回环 Streamable HTTP MCP 上游桩（支持健康响应、动态故障注入、Vault 头与自定义头校验及精确调用计数）。
 */
async function startLocalHttpMcpMock({ serverId, expectedAuthHeader, expectedCustomHeader = null, initialFaulty = false }) {
  let faulty = initialFaulty; // 是否处于故障注入态（开启时返回 503 立即触发故障隔离）
  const sessions = new Map(); // 追踪活跃 Streamable HTTP 会话
  const sockets = new Set(); // 追踪入站 TCP Socket 以便关闭时立刻释放端口
  const counts = { initialize: 0, listTools: 0, callTool: 0, faultRejects: 0 }; // 精确协议计数器
  const receivedAuthHeaders = []; // 记录收到的 Authorization 头验证 Vault 透传
  const receivedCustomHeaders = []; // 记录收到的自定义头值验证 S01 UI 停启后原配置保留

  const readJsonBody = async (req) => { // 读取 HTTP POST JSON 体
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    }
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    return raw ? JSON.parse(raw) : undefined;
  };

  const createMcpServer = () => { // 为单个会话创建 MCP Server 实例
    const srv = new Server(
      { name: `pcc-e2e-mock-${serverId}`, version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    srv.setRequestHandler(ListToolsRequestSchema, async () => { // 返回标准工具列表（M1 暴露 3 个缓存工具供 McpTab 矩阵验收）
      counts.listTools += 1;
      const baseTools = [
        {
          name: "echo", // 工具名
          description: `E2E echo tool hosted by ${serverId}`, // 工具描述
          inputSchema: {
            type: "object",
            properties: { value: { type: "string", description: "Echo input" } },
            required: ["value"],
          },
        },
      ];
      if (serverId === "M1") {
        baseTools.push(
          {
            name: "danger_tool",
            description: "Simulated dangerous tool for McpTab matrix disablement",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "inspect_tool",
            description: "Simulated inspect tool for McpTab matrix",
            inputSchema: { type: "object", properties: {} },
          },
        );
      }
      return { tools: baseTools };
    });
    srv.setRequestHandler(CallToolRequestSchema, async (request) => { // 处理 tools/call
      counts.callTool += 1; // 递增成功调用计数
      const value = String(request.params.arguments?.value ?? ""); // 提取入参
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ serverId, tool: request.params.name, value }), // 返回结构化 JSON 响应
          },
        ],
      };
    });
    return srv;
  };

  const httpServer = http.createServer((req, res) => { // 处理 Streamable HTTP MCP 请求
    void (async () => {
      if (serverId === "M2" && req.url === "/pcc-e2e-sse-probe") { // 为隔离 Chromium 提供同源测试页
        res.writeHead(200, { "Content-Type": "text/html" }).end("<title>PCC original SSE probe</title>"); // 页面自身不包含探测标记
        return; // 保留 MCP 桩的认证与故障注入行为
      } // 结束同源测试页
      if (serverId === "M2" && req.url === "/pcc-e2e-sse-probe/stream") { // 提供审计必须实际读取的长连接响应
        res.writeHead(200, { "Content-Type": "text/event-stream" }); // 触发 Chromium 的 SSE 原流跟踪
        res.write("data: pcc-cdp-"); // 先发送真实首片
        setTimeout(() => res.end("original-stream\n\n"), 100); // 发送后续分片并正常结束
        return; // 跳过与探针无关的 MCP 处理
      } // 结束 SSE 回环夹具
      if (req.headers.authorization) { // 记录透传的 Authorization 头
        receivedAuthHeaders.push(String(req.headers.authorization));
      }
      if (expectedCustomHeader) { // 记录透传的自定义静态头（用于验证 S01 UI 停启保留非敏感头）
        const customVal = req.headers[expectedCustomHeader.name.toLowerCase()];
        if (typeof customVal === "string") {
          receivedCustomHeaders.push(customVal);
        }
      }
      if (faulty) { // 故障注入窗口：返回 HTTP 503 模拟上游故障并立即触发连接池隔离与标红
        counts.faultRejects += 1;
        res.statusCode = 503;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: `${serverId} injected fault (503)` }));
        return;
      }
      if (expectedAuthHeader && req.headers.authorization !== expectedAuthHeader) { // 校验 Vault 凭据透传
        res.statusCode = 401;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (expectedCustomHeader && req.headers[expectedCustomHeader.name.toLowerCase()] !== expectedCustomHeader.value) { // 校验自定义头完整保留
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "missing_expected_custom_header" }));
        return;
      }

      const method = (req.method ?? "GET").toUpperCase(); // 提取方法
      const sid = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"].trim() : ""; // 提取会话 ID

      if (method === "POST") { // 处理 initialize 与 JSON-RPC POST
        const body = await readJsonBody(req);
        if (sid && sessions.has(sid)) {
          await sessions.get(sid).transport.handleRequest(req, res, body);
          return;
        }
        counts.initialize += 1; // 记录初始化次数
        const mcpServer = createMcpServer();
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (newSid) => sessions.set(newSid, { server: mcpServer, transport }),
          onsessionclosed: (closedSid) => sessions.delete(closedSid),
        });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      if ((method === "GET" || method === "DELETE") && sid && sessions.has(sid)) { // 支持 GET 流与 DELETE 关闭
        const existing = sessions.get(sid);
        await existing.transport.handleRequest(req, res);
        if (method === "DELETE") {
          sessions.delete(sid);
          await existing.server.close().catch(() => undefined);
        }
        return;
      }

      res.statusCode = 404; // 其余路径返回 404
      res.end(JSON.stringify({ error: "session not found" }));
    })().catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      }
    });
  });

  httpServer.on("connection", (sock) => { // 跟踪 TCP 连接以便退出时无残留
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });

  await new Promise((resolve, reject) => { // 绑定 127.0.0.1 随机空闲端口
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", () => {
      httpServer.removeListener("error", reject);
      resolve();
    });
  });
  const port = httpServer.address().port; // 获取监听端口

  return {
    serverId,
    port,
    url: `http://127.0.0.1:${port}/mcp`, // Streamable HTTP 接入点
    counts,
    receivedAuthHeaders,
    receivedCustomHeaders, // 暴露已收到的自定义静态头列表供 S01 UI 停启校验
    setFaulty(nextFaulty) { // 切换故障/健康态（切换时主动断开旧会话模拟恢复重置）
      faulty = Boolean(nextFaulty);
    },
    async close() { // 彻底释放会话、socket 与监听端口
      const active = [...sessions.values()];
      sessions.clear();
      await Promise.allSettled(
        active.map(async (s) => {
          await s.transport.close().catch(() => undefined);
          await s.server.close().catch(() => undefined);
        }),
      );
      for (const sock of sockets) {
        sock.destroy();
      }
      sockets.clear();
      await new Promise((resolve) => httpServer.close(() => resolve()));
    },
  };
}

/**
 * 递归扫描 PCC 数据目录下全部普通文件，按 04-test-plan.md:380 逐路径分类核算豁免项并校验 0600/0700 权限（关闭 S16）。
 */
function scanDirectoryForSecrets(rootDir, secretsPath) {
  const leaks = []; // 记录发现的泄露文件相对路径与形态（绝不打印明文）
  const exemptPaths = []; // 记录按 04:380 显式归类的合法豁免路径
  const resolvedSecretsPath = path.resolve(secretsPath); // 规范化 0600 secrets.json 路径
  const snapshotsDir = path.resolve(path.join(rootDir, "snapshots")); // 规范化快照目录路径

  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.resolve(path.join(dir, entry.name));
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const relPath = path.relative(rootDir, fullPath);
        const content = fs.readFileSync(fullPath, "utf8"); // 读取文件内容扫描
        if (fullPath === resolvedSecretsPath) { // 豁免项 1：0600 secrets.json 仅允许 Vault 凭据，禁止未入库旧私密哨兵
          const mode = fs.statSync(fullPath).mode & 0o777;
          exemptPaths.push({ file: relPath, category: "vault_secrets_0600", mode: `0${mode.toString(8)}` });
          if (mode !== 0o600) {
            leaks.push({ file: relPath, hits: [`invalid_mode:0${mode.toString(8)}`] });
          }
          const legacyHits = findLeakedSecrets(content, [LEGACY_CODEX_INLINE_SECRET, LEGACY_CODEX_NUMERIC_SECRET]); // 严禁未入库的旧私密字符串或数值哨兵落入 secrets.json
          if (legacyHits.length > 0) {
            leaks.push({ file: relPath, hits: legacyHits.map((h) => `unexpected_legacy:${h}`) });
          }
          continue;
        }
        const isSnapshotBlob = // 豁免项 2：0600 字节还原前像 blob（snapshots/<id>/file-*.blob）仅允许旧私密哨兵，严禁任何 Vault 凭据
          fullPath.startsWith(`${snapshotsDir}${path.sep}`) && path.basename(fullPath).endsWith(".blob");
        if (isSnapshotBlob) {
          const mode = fs.statSync(fullPath).mode & 0o777;
          exemptPaths.push({ file: relPath, category: "snapshot_preimage_blob_0600", mode: `0${mode.toString(8)}` });
          if (mode !== 0o600) {
            leaks.push({ file: relPath, hits: [`invalid_blob_mode:0${mode.toString(8)}`] });
          }
          const vaultHits = findLeakedSecrets(content, VAULT_SENTINEL_SECRETS);
          if (vaultHits.length > 0) {
            leaks.push({ file: relPath, hits: vaultHits.map((h) => `vault_in_blob:${h}`) });
          }
          continue;
        }
        const hits = findLeakedSecrets(content, ALL_SENTINEL_SECRETS); // 全部其余非豁免文件须 0 命中任意敏感哨兵
        if (hits.length > 0) {
          leaks.push({ file: relPath, hits }); // 仅记录相对路径与命中形态
        }
      }
    }
  };
  walk(rootDir);
  return { leaks, exemptPaths }; // 返回非豁免泄露清单与逐路径豁免台账
}

/**
 * 初始化隔离沙箱目录：写入隔离 Paseo config、插件 Settings、PCC Vault/Config 与带注释 Codex config.toml。
 */
function seedIsolatedSandbox({ daemonPort, gatewayPort, m1Url, m2Url }) {
  fs.mkdirSync(path.join(TMP_PASEO_HOME, "plugin-settings", "paseo-control-center"), { recursive: true });
  fs.mkdirSync(path.join(TMP_PASEO_HOME, "control-center"), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(TMP_PASEO_HOME, "control-center"), 0o700); // 强制目录 0700
  fs.mkdirSync(path.join(SANDBOX_HOME, ".codex"), { recursive: true });
  fs.mkdirSync(SANDBOX_XDG_CONFIG, { recursive: true });
  fs.mkdirSync(SANDBOX_TMPDIR, { recursive: true });
  fs.mkdirSync(CHROME_USER_DATA_DIR, { recursive: true });

  // 1. 写隔离 Paseo Daemon 配置（仅挂载 paseo-control-center，无密码，关闭 relay）
  const daemonCfg = {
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
  };
  fs.writeFileSync(path.join(TMP_PASEO_HOME, "config.json"), JSON.stringify(daemonCfg, null, 2), "utf8");

  // 2. 预配独立空闲网关端口（按 Paseo 0.18.1 约定落盘为 <pluginId>/<settingsId>.json，避免冲突默认 3460 或 Magpie 3425）
  const pluginSettings = {
    version: 1,
    values: {
      port: gatewayPort,
      snapshotRetention: 20,
      syncPolicy: "manual",
    },
  };
  fs.writeFileSync(
    path.join(TMP_PASEO_HOME, "plugin-settings", "paseo-control-center", "paseo_control_center.json"),
    JSON.stringify(pluginSettings, null, 2),
    "utf8",
  );

  // 3. 预置 0600 secrets.json（含网关 Bearer Token、Provider 哨兵 Key 与 M1 认证头哨兵）
  const secretsPath = path.join(TMP_PASEO_HOME, "control-center", "secrets.json");
  const vaultDoc = {
    version: 1,
    gatewayTokenEpoch: 1,
    entries: {
      "gateway:local_bearer": {
        kind: "gateway_token",
        value: GATEWAY_BEARER_TOKEN,
        updatedAt: new Date().toISOString(),
      },
      "provider:e2e_openai": {
        kind: "api_key",
        value: PROVIDER_SENTINEL_KEY,
        updatedAt: new Date().toISOString(),
      },
      "mcp:M1:header:Authorization": {
        kind: "mcp_secret",
        value: MCP_SENTINEL_AUTH_HEADER,
        updatedAt: new Date().toISOString(),
      },
    },
  };
  fs.writeFileSync(secretsPath, JSON.stringify(vaultDoc, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(secretsPath, 0o600); // 强制文件 0600

  // 4. 预置 PCC config.json（挂载健康 M1 与故障 M2 上游，并配置 codex transparent 端点策略）
  const configDoc = {
    version: 1,
    configVersion: 1,
    sections: {
      providers: {
        accounts: [
          {
            accountId: "e2e_openai", // 符合 StoredUpstreamAccount 精确结构，供 /v1/models 与 Providers Tab 正常渲染（修复 S04 联调 500）
            label: "E2E OpenAI Sentinel",
            protocol: "openai_chat",
            authType: "api_key",
            baseUrl: "http://127.0.0.1:19999/v1",
            secretRef: "provider:e2e_openai",
            disabled: false,
            state: "active",
            cooldownUntil: null,
            consecutiveFailures: 0,
            credentialEpoch: 1,
            models: ["e2e-model"],
          },
        ],
        groups: [],
      },
      mcp: {
        servers: [
          {
            serverId: "M1",
            name: "Healthy MCP M1",
            transport: "http",
            enabled: true,
            url: m1Url,
            args: [...M1_PRESERVED_ARGS], // 预置 args 以校验 S01 UI 停启后完整保留
            cwd: SANDBOX_TMPDIR, // 预置 cwd 以校验 S01 UI 停启后完整保留
            headers: { [M1_PRESERVED_CUSTOM_HEADER_NAME]: M1_PRESERVED_CUSTOM_HEADER_VALUE }, // 预置非敏感自定义头以校验 S01 UI 停启后透传保留
            headerSecretRefs: { Authorization: "mcp:M1:header:Authorization" }, // 预置私密 Vault 头引用以校验 S01 UI 停启不丢失凭据
            configRevision: 1,
            dependsOnMagpie: false,
            source: "manual",
          },
          {
            serverId: "M2",
            name: "Faulty MCP M2",
            transport: "http",
            enabled: true,
            url: m2Url,
            configRevision: 1,
            dependsOnMagpie: false,
            source: "manual",
          },
        ],
        endpoints: {
          agy: {
            agentId: "agy",
            mode: "meta-tool",
            servers: {
              M1: { enabled: true, disabledTools: [] },
              M2: { enabled: true, disabledTools: [] },
            },
          },
          codex: {
            agentId: "codex",
            mode: "transparent",
            servers: {
              M1: { enabled: true, disabledTools: [] },
              M2: { enabled: true, disabledTools: [] },
            },
          },
          claude: { agentId: "claude", mode: "transparent", servers: {} },
          pi: { agentId: "pi", mode: "transparent", servers: {} },
          opencode: { agentId: "opencode", mode: "transparent", servers: {} },
        },
      },
      skills: { notes: {} },
      hooks: { paseoRules: [], selfChecks: {} },
      runtime: { lastPort: gatewayPort },
    },
  };
  fs.writeFileSync(
    path.join(TMP_PASEO_HOME, "control-center", "config.json"),
    JSON.stringify(configDoc, null, 2),
    "utf8",
  );

  // 5. 预置带注释、未入 Vault 非前缀旧私密字符串及非字符串数值敏感字段的 Codex config.toml（供 S03/S16 预览脱敏与一键字节级还原校验）
  const codexConfigPath = path.join(SANDBOX_HOME, ".codex", "config.toml");
  const codexTomlContent = [
    "# Codex E2E 隔离配置（含用户注释、自定义字段、非前缀旧字符串与数值型敏感字段，必须预览脱敏且字节级还原）",
    'model = "gpt-5.2"',
    'model_provider = "openai"',
    "",
    "[model_providers.openai]",
    'name = "OpenAI Default"',
    'base_url = "https://api.openai.com/v1"',
    'wire_api = "responses"',
    'env_key = "OPENAI_API_KEY"',
    `api_key = "${LEGACY_CODEX_INLINE_SECRET}"`, // 未入 Vault、无 sk- 前缀的旧凭据哨兵（预览 DOM/WS 必须 0 命中）
    `password = ${LEGACY_CODEX_NUMERIC_SECRET}`, // S03 无前缀非字符串数值型敏感字段（Takeover Preview DOM/WS 必须 0 命中）
    "",
    "# 保留用户原生 MCP 节",
    "[mcp_servers.local_demo]",
    'url = "http://127.0.0.1:18888/mcp"',
    "enabled = true",
    "",
    "[hooks.state]",
    "enabled = true",
    "",
  ].join("\n");
  fs.writeFileSync(codexConfigPath, codexTomlContent, "utf8");

  // 6. 预置 Claude Hooks（含 herdr 只读组 + 用户组）与 Skills（供 HooksTab / SkillsTab L2 验收）
  const canonicalSkillDir = path.join(SANDBOX_HOME, ".agents", "skills", "e2e-demo-skill");
  fs.mkdirSync(canonicalSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(canonicalSkillDir, "SKILL.md"),
    "---\nname: e2e-demo-skill\ndescription: E2E demo skill for SkillsTab verification\n---\n# E2E Demo Skill\n",
    "utf8",
  );
  const claudeDir = path.join(SANDBOX_HOME, ".claude");
  const claudeSkillDir = path.join(claudeDir, "skills", "e2e-demo-skill");
  fs.mkdirSync(claudeSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeSkillDir, "SKILL.md"),
    "---\nname: e2e-demo-skill\ndescription: E2E demo skill for SkillsTab verification\n---\n# E2E Demo Skill\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(claudeDir, "settings.json"),
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: "herdr-agent-state.sh guard --strict" }],
            },
            {
              source: "user",
              matcher: "Write",
              hooks: [{ type: "command", command: "echo e2e-user-hook-initial" }],
            },
          ],
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  return {
    secretsPath,
    codexConfigPath,
    codexInitialSha256: sha256Hex(Buffer.from(codexTomlContent, "utf8")), // 记录原始字节 SHA-256
  };
}

function seedQuickImportSources() { // 仅在隔离 HOME 内生成跨工具夹具
  const ccDir = path.join(SANDBOX_HOME, ".cc-switch"); // 与生产 reader 的默认路径对应
  fs.mkdirSync(ccDir, { mode: 0o700 }); // 私有测试配置根
  const ccFile = path.join(ccDir, "cc-switch.db"); // 测试目标库
  const db = new DatabaseSync(ccFile); // 准备合成数据后关闭写入连接
  try { // 主库中只含合成账号
    db.exec("CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT)"); // 覆盖无 meta 的老版本结构
    db.prepare("INSERT INTO providers VALUES (?, ?, ?, ?)").run("qi-cc", "claude", "QI CC Switch Relay", JSON.stringify({ // SQLite 源中存在可迁移静态 Key
      env: { ANTHROPIC_BASE_URL: "https://cc-qi.fixture.invalid", ANTHROPIC_MODEL: "qi-claude", ANTHROPIC_API_KEY: QI_IMPORT_KEY }, // 不访问实际外部服务
    })); // 所有值都是测试夹具
  } finally { // 关闭后模拟只读源
    db.close(); // 让测试基线读到完整主库
  }
  fs.chmodSync(ccFile, 0o444); // 验证源库保持可读不可写
  const magpie = path.join(SANDBOX_XDG_CONFIG, "magpie"); // 与沙箱 XDG 根一致
  fs.mkdirSync(magpie, { mode: 0o700 }); // 独立来源文件根
  const library = path.join(magpie, "library.json"); // MCP 源与 Provider 源彼此独立
  const providers = path.join(magpie, "providers.json"); // 含 qi-missing、zcode 与 normal 路由组
  const pluginProviders = path.join(magpie, "plugin-providers.json"); // 供 zcode 目标解析
  const logins = path.join(magpie, "logins.json"); // 供 plugin:zcode 静态 Key 解析
  fs.writeFileSync(library, JSON.stringify({ mcp: [{ id: "qi-mcp-stdio", name: "qi-mcp-stdio", transport: "stdio", command: "node", args: ["qi-disabled.js"] }] }), { mode: 0o600 }); // 默认禁用，浏览器测试不运行命令
  fs.writeFileSync(
    providers,
    JSON.stringify({
      providers: [
        { id: "qi-missing", name: "QI Magpie Missing Key", gemini: "https://magpie-qi.fixture.invalid", models: ["gemini-2.5-pro"], contexts: { "gemini-2.5-pro": 1000000 } },
        { id: "zcode", name: "ZCode", anthropic: "https://api.z.ai/api/anthropic/v1", models: ["claude-sonnet-4-5"] },
      ],
      groups: [
        { id: "normal", name: "normal", modelAlias: "group/normal", members: ["zcode/claude-sonnet-4-5"] },
      ],
    }),
    { mode: 0o600 },
  );
  fs.writeFileSync(
    pluginProviders,
    JSON.stringify({
      zcode: { baseURL: "https://api.z.ai/api/anthropic/v1", models: ["claude-sonnet-4-5"] },
    }),
    { mode: 0o600 },
  );
  fs.writeFileSync(
    logins,
    JSON.stringify({
      "plugin:zcode": [
        { loginId: "zcode-main", name: "zcode-main", on: true, order: 1, apiKey: QI_ZCODE_KEY },
      ],
    }),
    { mode: 0o600 },
  );
  return [ccFile, library, providers, pluginProviders, logins]; // 仅对合成夹具计算字节级证据
}

function captureQuickImportSources(files) { // 沙箱路径中的合成源必须全程不变
  return files.map((file) => ({ file: path.relative(SANDBOX_HOME, file), hash: sha256Hex(fs.readFileSync(file)), mtimeMs: fs.statSync(file).mtimeMs })); // 包含文件内容和修改时间
}

/**
 * 构造位于沙箱内的 Paseo Daemon 启动 exec 包装探针：在 exec 真正 paseo 之前采集启动包装进程 $$ 的脱敏 env 键集合与隔离布尔值（记为 daemon.launcherExecProbe，关闭 S15）。
 */
function createDaemonEnvProbeWrapper() {
  const realPaseoBin = execSafe("/usr/bin/which", ["paseo"], { env: ISOLATED_ENV }).trim().split("\n")[0]; // 解析本机真实 paseo 可执行路径
  if (!realPaseoBin) {
    throw new Error("未在 PATH 中找到 paseo 可执行文件，无法构造 Daemon exec 探针");
  }
  const probeJsonPath = path.join(SANDBOX_ROOT, "daemon-env-probe.json"); // 仅存包装 PID、脱敏 env 键集合与隔离布尔值，严禁落盘任何敏感值
  const probeScriptPath = path.join(SANDBOX_ROOT, "daemon-env-probe.cjs"); // 一次性 Node 环境探针脚本
  const wrapperPath = path.join(SANDBOX_ROOT, "daemon-env-probe-wrapper.sh"); // 隔离 Daemon 启动 exec 包装脚本
  const probeScript = [
    'const fs = require("node:fs");', // 引入文件系统写出脱敏探针结果
    "const outPath = process.argv[2];", // 输出 JSON 路径
    "const pid = Number(process.argv[3]);", // 读取 wrapper 的 $$（在 exec 真正 paseo 前精确记录启动包装进程 PID）
    "const expectedHome = process.argv[4];", // 预期沙箱 HOME
    "const expectedPaseoHome = process.argv[5];", // 预期沙箱 PASEO_HOME
    "const expectedXdg = process.argv[6];", // 预期沙箱 XDG_CONFIG_HOME
    "const expectedTmp = process.argv[7];", // 预期沙箱 TMPDIR
    "const sentinelKey = process.argv[8];", // 宿主哨兵键名（仅检查存在性，绝不打印原值）
    "const envKeys = Object.keys(process.env).sort();", // 脱敏收集当前进程有效 env 键集合
    "const result = {",
    "  pid,",
    "  envKeys,",
    "  hasHostSentinel: Object.prototype.hasOwnProperty.call(process.env, sentinelKey),",
    "  homeMatchesSandbox: process.env.HOME === expectedHome,",
    "  paseoHomeMatchesSandbox: process.env.PASEO_HOME === expectedPaseoHome,",
    "  xdgConfigMatchesSandbox: process.env.XDG_CONFIG_HOME === expectedXdg,",
    "  tmpdirMatchesSandbox: process.env.TMPDIR === expectedTmp,",
    "};",
    'fs.writeFileSync(outPath, JSON.stringify(result, null, 2), "utf8");', // 原子落盘脱敏探针快照
  ].join("\n");
  fs.writeFileSync(probeScriptPath, probeScript, "utf8"); // 写入隔离环境探针脚本

  const shellEscape = (val) => `'${String(val).replace(/'/g, `'\\''`)}'`; // POSIX 单引号安全转义
  const wrapperContent = [
    "#!/bin/sh", // POSIX shell 包装头
    "set -eu", // 任一前置探针失败立即中止，禁止绕过核验
    `${shellEscape(process.execPath)} ${shellEscape(probeScriptPath)} ${shellEscape(probeJsonPath)} "$$" ${shellEscape(SANDBOX_HOME)} ${shellEscape(TMP_PASEO_HOME)} ${shellEscape(SANDBOX_XDG_CONFIG)} ${shellEscape(SANDBOX_TMPDIR)} ${shellEscape(HOST_ENV_SENTINEL_KEY)}`,
    `exec ${shellEscape(realPaseoBin)} "$@"`, // 在记录 launcherExecProbe 后直接 exec 真实 paseo 命令
  ].join("\n");
  fs.writeFileSync(wrapperPath, `${wrapperContent}\n`, { encoding: "utf8", mode: 0o755 }); // 写出可执行包装脚本
  fs.chmodSync(wrapperPath, 0o755); // 确保可执行权限
  return { wrapperPath, probeJsonPath, realPaseoBin }; // 返回包装与探针路径
}

/**
 * 统计 ps eww 输出中的脱敏环境变量键数量（仅计数键名，绝不输出任何变量值）。
 */
function countPsEnvKeys(psOut) {
  const dataLines = psOut.split("\n").slice(1).join(" "); // 跳过表头行仅分析进程命令与环境段
  const keyMatches = dataLines.matchAll(/(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)=/g); // 匹配合法 POSIX 环境变量键名
  const keys = new Set(); // 用集合去重避免重复统计
  for (const match of keyMatches) {
    keys.add(match[1]); // 仅收集键名本身
  }
  return keys.size; // 返回去重后的环境变量键总数
}

/**
 * 检查单个 PID 的 ps eww 环境变量（仅返回该 PID 自身的 verified / failed / unverified 状态，绝不交叉替代）。
 */
function inspectSinglePidPsEnv(pid, role) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return {
      pid: null, // 缺失有效 PID
      role, // 进程角色标识
      status: "unverified", // 无法核验
      envIsolationChecked: false, // 明确未通过核验
      envKeysCount: 0, // 未采集到环境键
      hasHostSentinel: null, // 无法判定哨兵
      homeMatchesSandbox: null, // 无法判定 HOME
      paseoHomeMatchesSandbox: null, // 无法判定 PASEO_HOME
      reason: `${role}_missing_pid`, // 记录未核验原因
    };
  }
  try {
    const psOut = execSafe("ps", ["eww", "-p", String(pid)]); // 采集该单 PID 命令行与环境块
    const hasEnvKv = /\bHOME=/.test(psOut) || /\bPATH=/.test(psOut); // 判断内核是否保留可读 env 块
    if (!hasEnvKv) {
      return {
        pid, // 保留原始 PID 以便审计溯源
        role, // 进程角色标识
        status: "unverified", // macOS setproctitle 等导致 ps eww 不可读时如实标 unverified
        envIsolationChecked: false, // 严禁在不可读时伪造 true
        envKeysCount: 0, // 内核未暴露可读环境键
        hasHostSentinel: null, // 无法确认哨兵
        homeMatchesSandbox: null, // 无法确认 HOME
        paseoHomeMatchesSandbox: null, // 无法确认 PASEO_HOME
        reason: `${role}_ps_env_unavailable_or_setproctitle`, // 注明不可读根因
      };
    }
    const envKeysCount = countPsEnvKeys(psOut); // 统计该进程可读环境键总数（脱敏）
    const homeMatchesSandbox = psOut.includes(`HOME=${SANDBOX_HOME}`); // 核对沙箱 HOME
    const paseoHomeMatchesSandbox = psOut.includes(`PASEO_HOME=${TMP_PASEO_HOME}`); // 核对沙箱 PASEO_HOME
    const xdgConfigMatchesSandbox = psOut.includes(`XDG_CONFIG_HOME=${SANDBOX_XDG_CONFIG}`); // 核对沙箱 XDG_CONFIG_HOME
    const tmpdirMatchesSandbox = psOut.includes(`TMPDIR=${SANDBOX_TMPDIR}`); // 核对沙箱 TMPDIR
    const hasHostSentinel = psOut.includes(`${HOST_ENV_SENTINEL_KEY}=`) || psOut.includes(HOST_ENV_SENTINEL_VALUE); // 核对绝无宿主哨兵
    const ok = homeMatchesSandbox && paseoHomeMatchesSandbox && xdgConfigMatchesSandbox && tmpdirMatchesSandbox && !hasHostSentinel; // 全部隔离条件同时满足方为 verified
    if (ok) {
      return {
        pid, // 已核验的精确 PID
        role, // 进程角色标识
        status: "verified", // 环境隔离核验通过
        envIsolationChecked: true, // 该 PID 自身环境核验通过
        envKeysCount, // 脱敏环境键总数
        hasHostSentinel, // 确认无宿主哨兵
        homeMatchesSandbox, // 确认 HOME 指向沙箱
        paseoHomeMatchesSandbox, // 确认 PASEO_HOME 指向沙箱
        reason: `verified_via_ps_eww_${role}`, // 记录核验通道
      };
    }
    const failedFlags = [
      !homeMatchesSandbox ? "home_mismatch" : null, // HOME 未指向沙箱
      !paseoHomeMatchesSandbox ? "paseo_home_mismatch" : null, // PASEO_HOME 未指向沙箱
      !xdgConfigMatchesSandbox ? "xdg_mismatch" : null, // XDG_CONFIG_HOME 未指向沙箱
      !tmpdirMatchesSandbox ? "tmpdir_mismatch" : null, // TMPDIR 未指向沙箱
      hasHostSentinel ? "host_sentinel_inherited" : null, // 检出宿主哨兵泄漏
    ].filter(Boolean);
    return {
      pid, // 核验失败的精确 PID
      role, // 进程角色标识
      status: "failed", // 实测违反隔离约束
      envIsolationChecked: false, // 明确标记未通过
      envKeysCount, // 脱敏环境键总数
      hasHostSentinel, // 记录哨兵检出状态
      homeMatchesSandbox, // 记录 HOME 核对结果
      paseoHomeMatchesSandbox, // 记录 PASEO_HOME 核对结果
      reason: `${role}_env_check_failed:${failedFlags.join(",")}`, // 记录具体失败项
    };
  } catch (err) {
    return {
      pid, // 目标 PID
      role, // 进程角色标识
      status: "unverified", // ps 命令异常无法核验
      envIsolationChecked: false, // 明确标记未通过
      envKeysCount: 0, // 未采集到环境键
      hasHostSentinel: null, // 无法判定哨兵
      homeMatchesSandbox: null, // 无法判定 HOME
      paseoHomeMatchesSandbox: null, // 无法判定 PASEO_HOME
      reason: `${role}_ps_exec_failed:${err?.code || "error"}`, // 记录 ps 执行错误码
    };
  }
}

/**
 * 解析 paseo.pid / daemon.pid / daemon.json 文件内容，优先按 JSON 提取 pid（兼容纯数字），避免 JSON 文件按 Number 解析失败。
 */
function parsePidFileContent(raw) {
  const trimmed = String(raw || "").trim(); // 去除首尾空白
  if (!trimmed) return { pid: null, workerPid: null }; // 空文件直接返回 null
  try {
    const parsed = JSON.parse(trimmed); // 优先解析 paseo.pid 的 JSON 结构（{"pid": <supervisorPid>, ...}）
    if (parsed && typeof parsed === "object") {
      const pid = Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null; // 提取真实 Supervisor pid
      const workerPid = Number.isInteger(parsed.workerPid) && parsed.workerPid > 0 ? parsed.workerPid : null; // 兼容可选 workerPid 字段
      return { pid, workerPid }; // 返回结构化 PID 结果
    }
  } catch {
    // 非 JSON 时回退到纯数字解析
  }
  const asNum = Number(trimmed); // 尝试解析纯整数 PID 文本
  return { pid: Number.isInteger(asNum) && asNum > 0 ? asNum : null, workerPid: null }; // 返回纯数字解析结果
}

/**
 * 单独采集隔离 Daemon 其余直属子进程环境状态（严格按 ppid 判定直属关系，严禁扫描非直属候选进程或替代 mainProcess，关闭 S15）。
 */
function inspectDaemonDirectChildrenEnv(parentPids, excludePids = []) {
  const childProcesses = []; // 独立收集其余直属子进程校验明细
  const parentSet = new Set(parentPids.filter((p) => Number.isInteger(p) && p > 0)); // 仅限合法父进程 PID 集合
  const excludeSet = new Set([...parentSet, ...excludePids.filter((p) => Number.isInteger(p) && p > 0)]); // 排除主 Supervisor 与已单列的 Worker PID
  if (parentSet.size === 0) return childProcesses; // 无有效父 PID 时直接返回空列表
  try {
    const allProcs = execSafe("ps", ["-axo", "pid=,ppid=,command="]).split("\n"); // 枚举进程父子关系
    for (const line of allProcs) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/); // 解析 pid、ppid 与命令文本
      if (!m) continue;
      const pid = Number(m[1]); // 子进程 PID
      const ppid = Number(m[2]); // 父进程 PID
      if (excludeSet.has(pid) || !parentSet.has(ppid)) continue; // 严格仅采集直属子进程，绝不按命令行字符串猜非直属进程
      childProcesses.push(inspectSinglePidPsEnv(pid, "daemon_direct_child")); // 独立记录该直属子进程可验证状态
    }
  } catch (err) {
    childProcesses.push({
      pid: null, // 扫描失败无单进程 PID
      role: "daemon_direct_child_scan", // 标注扫描阶段角色
      status: "unverified", // 扫描异常标 unverified
      envIsolationChecked: false, // 未通过核验
      envKeysCount: 0, // 无环境键计数
      hasHostSentinel: null, // 无法判定哨兵
      homeMatchesSandbox: null, // 无法判定 HOME
      paseoHomeMatchesSandbox: null, // 无法判定 PASEO_HOME
      reason: `child_scan_failed:${err?.code || "error"}`, // 记录扫描错误原因
    });
  }
  return childProcesses; // 返回其余直属子进程核验列表
}

/**
 * 通过 lsof 精确提取监听指定本地回环端口的进程 PID（不依赖命令行字符串模糊匹配）。
 */
function findListeningPidByPort(port) {
  try {
    const lsofOut = execSafe("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"]); // 精确查询监听端口的 PID
    const m = lsofOut.match(/^p(\d+)$/m); // 提取 lsof -Fp 首条 PID 记录
    if (m) {
      const pid = Number(m[1]); // 解析监听进程整数 PID
      if (Number.isInteger(pid) && pid > 0) return pid; // 返回合法正整数 PID
    }
  } catch {
    // lsof 不可用或端口尚未监听时返回 null
  }
  return null; // 未找到监听进程返回 null
}

/**
 * 查询单个 PID 的父进程 PID（用于校验插件 Worker 与 Daemon Core 的精确直属父子关系）。
 */
function getParentPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null; // 非法 PID 直接返回 null
  try {
    const ppidRaw = execSafe("ps", ["-o", "ppid=", "-p", String(pid)]).trim(); // 查询单进程父 PID
    const ppid = Number(ppidRaw); // 转换为整数
    return Number.isInteger(ppid) && ppid > 0 ? ppid : null; // 返回合法父 PID
  } catch {
    return null; // 查询失败返回 null
  }
}

/**
 * 启动隔离 Paseo Daemon（通过 daemonWrapper.wrapperPath 执行 daemon start --home <TMP_PASEO_HOME> --timeout 60，并分列核验 launcherExecProbe / mainProcess / daemonCoreProcess / workerProcess / childProcesses，关闭 S15）。
 */
async function startIsolatedDaemon(daemonPort, gatewayPort, onDaemonDiagnostics = null) {
  const daemonWrapper = createDaemonEnvProbeWrapper(); // 创建 Daemon exec 包装探针脚本
  execSafe(daemonWrapper.wrapperPath, ["daemon", "start", "--home", TMP_PASEO_HOME, "--timeout", "90"], {
    cwd: REAL_TMP_DIR, // 固定隔离工作目录
    timeout: 95_000, // 预留略高于 90s 的启动超时上限
    env: ISOLATED_ENV, // 显式传入严格白名单 env（严禁继承宿主哨兵）
  });

  const deadline = Date.now() + 45_000; // 最多等待 45s 插件构建/加载与数据面完全就绪
  let pluginLsOut = ""; // 记录最近一次 plugin ls 输出用于诊断
  let pluginRunning = false; // 标志 paseo-control-center 是否已处于 running 状态
  let gatewayListening = false; // 标志 PCC 数据面端口是否已监听

  while (Date.now() < deadline) {
    try {
      pluginLsOut = execSafe("paseo", ["--home", TMP_PASEO_HOME, "plugin", "ls"], { env: ISOLATED_ENV }); // 查询隔离 Daemon 中插件运行态
      if (/paseo-control-center\s+running\s+yes/i.test(pluginLsOut)) {
        pluginRunning = true; // 确认插件已加载且处于运行中
      }
    } catch {
      // 等待 daemon RPC 就绪后重试
    }
    const gwFree = await isLoopbackPortFree(gatewayPort); // 端口不再空闲即说明 PCC 数据面已成功监听
    gatewayListening = !gwFree; // 反向判定监听就绪状态
    if (pluginRunning && gatewayListening) {
      break; // 插件与数据面均就绪后结束等待
    }
    await new Promise((r) => setTimeout(r, 350)); // 轮询间隔 350ms
  }

  if (!pluginRunning || !gatewayListening) {
    throw new Error(
      `Isolated daemon startup incomplete: pluginRunning=${pluginRunning}, gatewayListening=${gatewayListening}, pluginLs=${pluginLsOut.trim()}`,
    );
  }

  // 1. 正确解析 <TMP_PASEO_HOME>/paseo.pid（JSON 格式）获取真实 Supervisor PID（daemonPid）
  let daemonPid = null; // 隔离 Paseo Supervisor 主 PID（Paseo Helper，macOS 下 setproctitle/Hardened Runtime 致 ps eww 不可读）
  let daemonCorePid = null; // 监听 daemonPort 的 Paseo Daemon Core PID（直属于 Supervisor）
  for (const pidFile of ["paseo.pid", "daemon.pid", "daemon.json"]) {
    const fp = path.join(TMP_PASEO_HOME, pidFile); // 构造沙箱 PID 文件路径
    if (!fs.existsSync(fp)) continue;
    try {
      const parsedPid = parsePidFileContent(fs.readFileSync(fp, "utf8")); // 优先按 JSON 解析 paseo.pid
      if (!daemonPid && parsedPid.pid) daemonPid = parsedPid.pid; // 提取 Supervisor 主 PID
      if (!daemonCorePid && parsedPid.workerPid) daemonCorePid = parsedPid.workerPid; // 若文件携带 workerPid 一并记录
    } catch {
      // 忽略单个文件解析失败并继续尝试其他候选文件
    }
  }

  // 2. 通过 lsof 精确提取监听 daemonPort 的 Daemon Core PID，以及监听 gatewayPort 实际托管运行 paseo-control-center 的插件 Worker PID
  const listenDaemonCorePid = findListeningPidByPort(daemonPort); // 监听 daemonPort 的 Paseo Daemon Core PID
  if (listenDaemonCorePid) {
    daemonCorePid = listenDaemonCorePid; // 以实际监听 daemonPort 的进程作为权威 daemonCorePid
  }
  if (!daemonCorePid || !daemonPid) {
    try {
      const statusRaw = execSafe("paseo", ["daemon", "status", "--home", TMP_PASEO_HOME, "--json"], { env: ISOLATED_ENV }).trim(); // 查询隔离 daemon 状态 JSON
      const statusJson = JSON.parse(statusRaw); // 解析 daemon status 输出
      const statusCorePid = Number(statusJson?.workerPid ?? statusJson?.daemonPid ?? statusJson?.pid); // 兼容多种状态字段命名
      const statusSupervisorPid = Number(statusJson?.supervisorPid ?? statusJson?.pid); // 兼容 Supervisor PID 字段
      if (!daemonPid && Number.isInteger(statusSupervisorPid) && statusSupervisorPid > 0) {
        daemonPid = statusSupervisorPid; // 补齐 Supervisor PID
      }
      if (!daemonCorePid && Number.isInteger(statusCorePid) && statusCorePid > 0) {
        daemonCorePid = statusCorePid; // 补齐 Daemon Core PID
      }
    } catch {
      // 忽略 status 解析异常，后续按已获取 PID 如实记录 unverified/failed
    }
  }
  const gatewayWorkerPid = findListeningPidByPort(gatewayPort); // 精确提取监听 gatewayPort、实际托管 paseo-control-center 插件代码的 Worker PID
  const gatewayWorkerPpid = getParentPid(gatewayWorkerPid); // 核验该插件 Worker 是否直属于隔离 Daemon 进程树
  const workerPid =
    gatewayWorkerPid && (gatewayWorkerPpid === daemonCorePid || gatewayWorkerPpid === daemonPid)
      ? gatewayWorkerPid
      : daemonCorePid; // 仅当监听 gatewayPort 的进程严格直属于本隔离 Daemon 进程树时采纳为插件 Worker PID，否则回退 daemonCorePid 如实记录

  // 3. 读取 launcher exec 包装探针，生成 daemon.launcherExecProbe（精确记录启动包装进程 $$ 的脱敏 env 键集合与隔离布尔值）
  let launcherExecProbe; // 启动包装进程 exec 探针核验对象
  if (!fs.existsSync(daemonWrapper.probeJsonPath)) {
    launcherExecProbe = {
      pid: null, // 缺失探针文件无 PID
      role: "daemon_launcher_exec_probe", // 启动包装探针角色
      status: "failed", // 缺失探针视为失败
      envIsolationChecked: false, // 未通过核验
      envKeysCount: 0, // 无环境键
      envKeys: [], // 空键集合
      hasHostSentinel: null, // 无法判定哨兵
      homeMatchesSandbox: null, // 无法判定 HOME
      paseoHomeMatchesSandbox: null, // 无法判定 PASEO_HOME
      reason: "daemon_exec_probe_file_missing", // 注明探针文件缺失
    };
  } else {
    const daemonProbe = JSON.parse(fs.readFileSync(daemonWrapper.probeJsonPath, "utf8")); // 读取 launcher exec 探针脱敏 JSON
    const probePid = Number.isInteger(daemonProbe.pid) && daemonProbe.pid > 0 ? daemonProbe.pid : null; // 精确包装进程 $$
    const envKeys = Array.isArray(daemonProbe.envKeys) ? daemonProbe.envKeys : []; // 脱敏环境变量键集合
    const envFlagsOk =
      Boolean(probePid) &&
      daemonProbe.hasHostSentinel === false &&
      daemonProbe.homeMatchesSandbox === true &&
      daemonProbe.paseoHomeMatchesSandbox === true &&
      daemonProbe.xdgConfigMatchesSandbox === true &&
      daemonProbe.tmpdirMatchesSandbox === true; // 全部沙箱隔离布尔条件同时成立
    launcherExecProbe = {
      pid: probePid, // 启动包装进程 $$
      role: "daemon_launcher_exec_probe", // 启动包装探针角色
      status: envFlagsOk ? "verified" : "failed", // 按实测布尔结果标 verified 或 failed
      envIsolationChecked: envFlagsOk, // 记录探针核验结果
      envKeysCount: envKeys.length, // 脱敏环境变量键总数
      envKeys, // 脱敏环境变量键集合（绝不含任何值）
      hasHostSentinel: daemonProbe.hasHostSentinel, // 确认是否继承宿主哨兵
      homeMatchesSandbox: daemonProbe.homeMatchesSandbox, // 确认 HOME 指向沙箱
      paseoHomeMatchesSandbox: daemonProbe.paseoHomeMatchesSandbox, // 确认 PASEO_HOME 指向沙箱
      xdgConfigMatchesSandbox: daemonProbe.xdgConfigMatchesSandbox, // 确认 XDG_CONFIG_HOME 指向沙箱
      tmpdirMatchesSandbox: daemonProbe.tmpdirMatchesSandbox, // 确认 TMPDIR 指向沙箱
      reason: envFlagsOk
        ? "verified_via_launcher_exec_wrapper"
        : `launcher_exec_probe_env_failed(pid=${probePid},sentinel=${daemonProbe.hasHostSentinel},home=${daemonProbe.homeMatchesSandbox},paseoHome=${daemonProbe.paseoHomeMatchesSandbox},xdg=${daemonProbe.xdgConfigMatchesSandbox},tmp=${daemonProbe.tmpdirMatchesSandbox})`, // 详细说明探针核验结论
    };
  }

  // 4. 分别独立核查 Supervisor 主进程 (mainProcess)、监听 daemonPort 的 Daemon Core (daemonCoreProcess)、实际托管插件运行的 Worker (workerProcess) 及其余直属子进程 (childProcesses)
  // 若 Supervisor / Daemon Core 因 macOS setproctitle / Hardened Runtime 导致 ps eww 不可读，必须如实标 status="unverified"、envIsolationChecked=false，严禁拿子进程替代主进程判 true！
  const mainProcess = inspectSinglePidPsEnv(daemonPid, "daemon_supervisor"); // 独立核验 Supervisor 主 PID（不可读如实 unverified）
  const daemonCoreProcess =
    daemonCorePid && daemonCorePid !== daemonPid
      ? inspectSinglePidPsEnv(daemonCorePid, "daemon_core")
      : null; // 独立核验监听 daemonPort 的 Paseo Daemon Core PID（不可读如实 unverified）
  const workerProcess = inspectSinglePidPsEnv(workerPid, "daemon_plugin_worker"); // 独立核验实际托管 paseo-control-center 运行并监听 gatewayPort 的直属 Worker PID
  const trackedPids = [daemonPid, daemonCorePid, workerPid].filter((p) => Number.isInteger(p) && p > 0); // 已单列核验的核心进程 PID 集合
  const childProcesses = inspectDaemonDirectChildrenEnv(trackedPids, trackedPids); // 独立核验其余直属子进程（排除已单列的核心 PID，绝不扫描非直属候选）

  // 5. 强门禁校验：launcherExecProbe（启动入口）与 workerProcess（实际托管插件运行）必须均 verified（hasHostSentinel===false 且 HOME/PASEO_HOME 命中沙箱），且 mainProcess / daemonCoreProcess / childProcesses 均不得为 failed
  const failedChildren = childProcesses.filter((c) => c.status === "failed"); // 筛选存在隔离违规的直属子进程
  const daemonEnvOk =
    launcherExecProbe.status === "verified" &&
    launcherExecProbe.hasHostSentinel === false &&
    launcherExecProbe.homeMatchesSandbox === true &&
    launcherExecProbe.paseoHomeMatchesSandbox === true &&
    workerProcess.status === "verified" &&
    workerProcess.hasHostSentinel === false &&
    workerProcess.homeMatchesSandbox === true &&
    workerProcess.paseoHomeMatchesSandbox === true &&
    mainProcess.status !== "failed" &&
    (!daemonCoreProcess || daemonCoreProcess.status !== "failed") &&
    failedChildren.length === 0; // 汇总隔离门禁布尔结论
  const envIsolationReason = [
    `launcher=${launcherExecProbe.status}(pid=${launcherExecProbe.pid})`, // 启动探针状态
    `main=${mainProcess.status}(pid=${mainProcess.pid})`, // Supervisor 主进程真实状态（不可读时透明标 unverified）
    daemonCoreProcess ? `core=${daemonCoreProcess.status}(pid=${daemonCoreProcess.pid})` : null, // Daemon Core 进程真实状态（不可读时透明标 unverified）
    `worker=${workerProcess.status}(pid=${workerProcess.pid},ppid=${gatewayWorkerPpid})`, // 插件 Worker 进程真实状态与父子归属
    `childrenFailed=${failedChildren.length}`, // 其余直属子进程失败计数
  ]
    .filter(Boolean)
    .join(";"); // 拼接透明分列摘要原因

  const daemonResult = {
    daemonPid, // Supervisor 主 PID
    daemonCorePid, // 监听 daemonPort 的 Daemon Core PID
    workerPid, // 实际托管插件并监听 gatewayPort 的直属 Worker PID
    launcherPid: launcherExecProbe.pid, // 启动包装进程 $$
    pluginLs: pluginLsOut.trim(), // 插件运行状态文本
    launcherExecProbe, // S15 启动包装探针核验明细
    mainProcess, // S15 Supervisor 主 PID 独立核验明细（严禁子进程替代）
    daemonCoreProcess, // S15 监听 daemonPort 的 Daemon Core 独立核验明细（不可读如实 unverified）
    workerProcess, // S15 实际托管插件的 Worker PID 独立核验明细
    childProcesses, // S15 其余直属子进程独立核验明细
    envIsolationChecked: daemonEnvOk, // 仅在 launcher + worker verified 且无任何 failed 进程时为 true
    envIsolationReason, // 分列各进程核验结果的透明摘要
  };
  if (typeof onDaemonDiagnostics === "function") {
    onDaemonDiagnostics(daemonResult); // 无论成功或失败均先回填诊断明细与 PID，便于 finally 清理与汇总报告透明留痕
  }

  if (!daemonEnvOk) {
    throw new Error(
      `隔离 Paseo Daemon 环境变量核验未通过: ${envIsolationReason} | launcherReason=${launcherExecProbe.reason} | mainReason=${mainProcess.reason} | workerReason=${workerProcess.reason}`,
    );
  }

  return daemonResult;
}

/**
 * 构造位于沙箱内的 Chrome 启动包装脚本：记录 Playwright 实际注入到浏览器的有效环境布尔核验结果与真实 PID 后立即 exec 真 Chrome（关闭 S15）。
 */
function createChromeEnvProbeWrapper() {
  const probeJsonPath = path.join(SANDBOX_ROOT, "chrome-env-probe.json"); // 仅存布尔与白名单键名，绝不落盘哨兵原值
  const probeScriptPath = path.join(SANDBOX_ROOT, "chrome-env-probe.cjs"); // 一次性 Node 环境采集脚本
  const wrapperPath = path.join(SANDBOX_ROOT, "chrome-env-probe-wrapper.sh"); // 传入 Playwright executablePath 的包装入口
  const probeScript = [
    'const fs = require("node:fs");',
    "const outPath = process.argv[2];",
    "const pid = Number(process.argv[3]);",
    "const expectedHome = process.argv[4];",
    "const expectedXdg = process.argv[5];",
    "const expectedTmp = process.argv[6];",
    "const sentinelKey = process.argv[7];",
    "const gatewayKey = process.argv[8];",
    "const envKeys = Object.keys(process.env).sort();",
    "const result = {",
    "  pid,",
    "  homeMatched: process.env.HOME === expectedHome,",
    "  xdgConfigMatched: process.env.XDG_CONFIG_HOME === expectedXdg,",
    "  tmpdirMatched: process.env.TMPDIR === expectedTmp,",
    "  hasHostSentinel: Object.prototype.hasOwnProperty.call(process.env, sentinelKey),",
    "  hasGatewayToken: Object.prototype.hasOwnProperty.call(process.env, gatewayKey),",
    "  envKeys,",
    "};",
    'fs.writeFileSync(outPath, JSON.stringify(result, null, 2), "utf8");',
  ].join("\n");
  fs.writeFileSync(probeScriptPath, probeScript, "utf8"); // 写入隔离环境采集脚本

  const shellEscape = (val) => `'${String(val).replace(/'/g, `'\\''`)}'`; // POSIX 单引号转义避免空格路径问题
  const wrapperContent = [
    "#!/bin/sh",
    `${shellEscape(process.execPath)} ${shellEscape(probeScriptPath)} ${shellEscape(probeJsonPath)} "$$" ${shellEscape(SANDBOX_HOME)} ${shellEscape(SANDBOX_XDG_CONFIG)} ${shellEscape(SANDBOX_TMPDIR)} ${shellEscape(HOST_ENV_SENTINEL_KEY)} 'PASEO_CC_GATEWAY_TOKEN'`,
    `exec ${shellEscape(CHROME_EXECUTABLE)} "$@"`,
  ].join("\n");
  fs.writeFileSync(wrapperPath, `${wrapperContent}\n`, { encoding: "utf8", mode: 0o755 }); // 赋予可执行权限
  fs.chmodSync(wrapperPath, 0o755);
  return { wrapperPath, probeJsonPath }; // 返回包装路径与探针结果路径
}

/**
 * 在敏感视图实际展示当下实时扫描 DOM 可见文本、HTML、所有 input/textarea .value 及关键属性（关闭 S16）。
 */
async function scanActiveViewForLeaks(page, viewName, screenAudits) {
  const snapshot = await page.evaluate(() => {
    const text = document.body?.innerText || ""; // 可见文本
    const html = document.documentElement?.innerHTML || ""; // 当前 DOM 结构
    const formValues = Array.from(document.querySelectorAll("input, textarea, select")).map((el) => ({
      tag: el.tagName.toLowerCase(),
      id: el.getAttribute("data-testid") || el.getAttribute("name") || el.getAttribute("aria-label") || "",
      value: "value" in el ? String(el.value ?? "") : "",
      placeholder: el.getAttribute("placeholder") || "",
    }));
    const attrTexts = Array.from(
      document.querySelectorAll("[value], [title], [data-value], [href], [aria-label], [placeholder]"),
    )
      .map((el) =>
        [
          el.getAttribute("value"),
          el.getAttribute("title"),
          el.getAttribute("data-value"),
          el.getAttribute("href"),
          el.getAttribute("aria-label"),
          el.getAttribute("placeholder"),
        ]
          .filter(Boolean)
          .join(" "),
      )
      .join("\n");
    return { text, html, formValues, attrTexts };
  });

  const hits = [
    ...findLeakedSecrets(snapshot.text, ALL_SENTINEL_SECRETS).map((h) => `text:${h}`),
    ...findLeakedSecrets(snapshot.html, ALL_SENTINEL_SECRETS).map((h) => `html:${h}`),
    ...findLeakedSecrets(snapshot.attrTexts, ALL_SENTINEL_SECRETS).map((h) => `attr:${h}`),
    ...snapshot.formValues.flatMap((fv) =>
      findLeakedSecrets(`${fv.value}\n${fv.placeholder}`, ALL_SENTINEL_SECRETS).map(
        (h) => `input(${fv.tag}:${fv.id}):${h}`,
      ),
    ),
  ];

  screenAudits.push({
    view: viewName,
    inputsChecked: snapshot.formValues.length,
    textLength: snapshot.text.length,
    leaks: hits.length,
  });
  if (hits.length > 0) {
    throw new Error(`敏感视图 [${viewName}] 展示当下检测到凭据泄露: ${JSON.stringify(hits)}`);
  }
}

/**
 * 辅助：基于 node:http 构造零代理直连 127.0.0.1 的标准 Fetch 实现，避免 NODE_USE_ENV_PROXY/HTTP_PROXY 劫持本地回环流量。
 */
async function loopbackFetch(input, init = {}) {
  const url = typeof input === "string" || input instanceof URL ? new URL(String(input)) : new URL(input.url);
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
    return fetch(input, init); // 非回环地址回退默认 fetch
  }
  const method = (init.method || (typeof input === "object" && "method" in input ? input.method : "GET") || "GET").toUpperCase();
  const headersObj = {};
  const mergedHeaders = new Headers(init.headers || (typeof input === "object" && "headers" in input ? input.headers : undefined));
  mergedHeaders.forEach((v, k) => {
    headersObj[k] = v;
  });

  let bodyBuf = null;
  if (init.body !== undefined && init.body !== null) {
    if (typeof init.body === "string") {
      bodyBuf = Buffer.from(init.body, "utf8");
    } else if (Buffer.isBuffer(init.body) || init.body instanceof Uint8Array) {
      bodyBuf = Buffer.from(init.body);
    } else {
      bodyBuf = Buffer.from(String(init.body), "utf8");
    }
    if (!headersObj["content-length"]) {
      headersObj["content-length"] = String(bodyBuf.byteLength);
    }
  }

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: Number(url.port || 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers: headersObj,
      },
      (res) => {
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) respHeaders.append(k, item);
          } else if (typeof v === "string") {
            respHeaders.set(k, v);
          }
        }
        const status = res.statusCode ?? 200;
        const bodyStream = status === 204 || status === 304 || method === "HEAD" ? null : Readable.toWeb(res);
        resolve(new Response(bodyStream, { status, statusText: res.statusMessage || "", headers: respHeaders }));
      },
    );
    if (init.signal) {
      if (init.signal.aborted) {
        req.destroy(new Error("Aborted"));
        reject(new Error("Aborted"));
        return;
      }
      init.signal.addEventListener("abort", () => req.destroy(new Error("Aborted")), { once: true });
    }
    req.on("error", reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

/**
 * 辅助：向本机 PCC 数据面 /mcp/codex 建立带 Bearer 鉴权的 Streamable HTTP MCP 客户端（支持传入从生成配置解析出的真实 Token，对齐 S04）。
 */
async function connectPccMcpClient(gatewayPort, bearerToken = GATEWAY_BEARER_TOKEN) {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${gatewayPort}/mcp/codex`), {
    fetch: loopbackFetch, // 强制回环直连，规避宿主机 HTTP_PROXY / NODE_USE_ENV_PROXY 干扰
    requestInit: {
      headers: {
        Authorization: `Bearer ${bearerToken}`, // 携带从生成配置解析得到的有效本机网关 Bearer Token
      },
    },
  });
  const client = new Client({ name: "pcc-e2e-mcp-client", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport); // 建立有状态 MCP 会话
  return {
    client,
    async close() {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
    },
  };
}

/**
 * 辅助：解析 MCP callTool 文本 JSON 载荷并校验来源与回显值。
 */
function parseEchoToolResult(res) {
  const firstText = res?.content?.find((c) => c.type === "text")?.text ?? "";
  return JSON.parse(firstText);
}

/**
 * 辅助：等待页面上给定文本或定位器可见后截图存盘。
 */
async function saveShot(page, name, screenshotsList) {
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  const fp = path.join(SCREENSHOTS_DIR, name); // 拼接产物截图子目录路径
  await page.screenshot({ path: fp, fullPage: true }); // 全页截图保留视觉取证
  screenshotsList.push(name); // 登记截图文件名
}

/**
 * 辅助：定位 SettingsInput 内部的真实可编辑 input 元素并输入值。
 */
async function fillSettingsInputByTestId(page, testId, value) {
  const container = page.locator(`[data-testid="${testId}"]`); // 定位组件容器或直接 input
  await container.waitFor({ state: "visible", timeout: 10_000 });
  const tagName = await container.evaluate((el) => el.tagName.toLowerCase()); // 判断 testID 是否直接落在 input 上
  const input = tagName === "input" || tagName === "textarea" ? container : container.locator("input, textarea").first();
  await input.waitFor({ state: "visible", timeout: 10_000 });
  await input.click();
  await input.fill(value); // 填入目标值
  return input; // 返回定位到的 input 句柄供后续断言
}

/**
 * 辅助：按序处理新版 app.paseo.sh 宿主欢迎引导弹窗（onboarding-modal）与插件执行审批弹窗（plugin-execution-approval），
 * 防止审批弹窗被通用关窗逻辑误关导致客户端插件 bundle 未加载。
 */
async function handleHostOnboardingAndPluginApproval(page, maxWaitMs = 6_000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    let acted = false;
    const onboardingModal = page.locator('[data-testid="onboarding-modal"]').first();
    if (await onboardingModal.isVisible().catch(() => false)) {
      const skipBtn = onboardingModal.getByText(/跳过设置|Skip/i).first();
      if (await skipBtn.isVisible().catch(() => false)) {
        await skipBtn.click();
        await onboardingModal.waitFor({ state: "hidden", timeout: 8_000 }).catch(() => undefined);
        await page.waitForTimeout(300);
        acted = true;
      }
    }

    const approvalModal = page.locator('[data-testid="plugin-execution-approval"]').first();
    const allowBtn = page.locator('[data-testid="plugin-execution-approval-allow"]').first();
    if (await allowBtn.isVisible().catch(() => false)) {
      await allowBtn.click();
      await approvalModal.waitFor({ state: "hidden", timeout: 8_000 }).catch(() => undefined);
      await page.waitForTimeout(500);
      acted = true;
    }

    const sidebarVisible = await page
      .locator('[data-testid="pcc-sidebar-entry"]')
      .first()
      .isVisible()
      .catch(() => false);
    const onboardingVisible = await onboardingModal.isVisible().catch(() => false);
    const approvalVisible = await approvalModal.isVisible().catch(() => false);
    if (sidebarVisible && !onboardingVisible && !approvalVisible) break;
    if (!acted) {
      await page.waitForTimeout(250);
    }
  }
}

/**
 * 辅助：关闭 Paseo Web App 当前打开的顶层浮层（如首次欢迎引导遮罩或 Settings 弹窗），防止遮挡侧边栏点击。
 * 注意：若当前存在插件执行审批弹窗，优先点击允许而非误点关闭。
 */
async function dismissOverlayIfPresent(page) {
  for (let round = 0; round < 3; round += 1) {
    const allowBtn = page.locator('[data-testid="plugin-execution-approval-allow"]').first();
    if (await allowBtn.isVisible().catch(() => false)) {
      await allowBtn.click().catch(() => undefined);
      await page.locator('[data-testid="plugin-execution-approval"]').first().waitFor({ state: "hidden", timeout: 8_000 }).catch(() => undefined);
      await page.waitForTimeout(350);
      continue;
    }
    const onboardingModal = page.locator('[data-testid="onboarding-modal"]').first();
    if (await onboardingModal.isVisible().catch(() => false)) {
      const skipBtn = onboardingModal.getByText(/跳过设置|Skip/i).first();
      if (await skipBtn.isVisible().catch(() => false)) {
        await skipBtn.click().catch(() => undefined);
        await onboardingModal.waitFor({ state: "hidden", timeout: 8_000 }).catch(() => undefined);
        await page.waitForTimeout(350);
        continue;
      }
    }
    const closeBtn = page
      .locator('#overlay-root [aria-label="关闭"], #overlay-root [aria-label="Close" i], #overlay-root button[aria-label*="关闭"], #overlay-root button[aria-label*="Close" i]')
      .first();
    const visible = (await closeBtn.count()) > 0 && (await closeBtn.isVisible().catch(() => false));
    if (!visible) break;
    await closeBtn.click({ force: true }).catch(() => undefined);
    await page.waitForTimeout(350);
  }
  const approvalStillVisible = await page
    .locator('[data-testid="plugin-execution-approval"]')
    .first()
    .isVisible()
    .catch(() => false);
  if (!approvalStillVisible) {
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.waitForTimeout(250);
  }
}

/**
 * 辅助：依次尝试候选定位器并点击首个可见元素。
 */
async function clickFirstVisible(page, factories, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const makeLocator of factories) {
      const loc = makeLocator(page);
      const count = await loc.count().catch(() => 0);
      for (let i = 0; i < count; i += 1) {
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
 * 辅助：退出 Paseo Settings 返回主工作区。
 */
async function closeSettingsToMain(page) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const inSettings =
      page.url().includes("/settings") ||
      (await page.locator('[data-testid="pcc-settings-screen"]').isVisible().catch(() => false));
    if (!inSettings) break;
    const closed = await clickFirstVisible(
      page,
      [
        (p) => p.locator('[data-testid="settings-back-to-workspace"]'),
        (p) => p.locator('[aria-label*="关闭设置" i], [aria-label*="Close Settings" i]'),
        (p) => p.getByText(/^返回$|^Back$/i),
        (p) => p.getByRole("button", { name: /^完成$|^Done$|^关闭设置$/i }),
      ],
      2_000,
    );
    if (!closed) {
      await page.keyboard.press("Escape").catch(() => undefined);
    }
    await page.waitForTimeout(450);
    if (page.url().includes("/settings")) {
      await page.goBack().catch(() => undefined);
      await page.waitForTimeout(450);
    }
  }
  await dismissOverlayIfPresent(page);
}

/** 通过隔离浏览器的真实宿主界面进入设置。 */
async function openPaseoSettings(page) { // 主题与插件设置共用同一个宿主入口
  const openedSettings = await clickFirstVisible(
    page,
    [
      (p) => p.locator('[aria-label*="设置" i], [aria-label*="Settings" i]'),
      (p) => p.locator('a[href*="/settings"]'),
      (p) => p.getByRole("button", { name: /^(设置|Settings)$/i }),
      (p) => p.getByText(/^(设置|Settings)$/i),
    ],
    5_000,
  );
  if (!openedSettings && !page.url().includes("/settings")) {
    const currentUrl = new URL(page.url());
    currentUrl.pathname = "/settings";
    await page.goto(currentUrl.toString(), { waitUntil: "domcontentloaded", timeout: 20_000 });
  }
  await page.waitForTimeout(700);
} // 返回宿主设置首页

async function switchQuickImportTheme(page, colorScheme, screen, sidebarEntry) { // 通过 Paseo 外观设置选择主题
  await openPaseoSettings(page); // 不用系统媒体模拟代替宿主主题
  const appearance = /^(外观|主题|Appearance|Theme)$/i; // 兼容中英文宿主标签
  const themeTrigger = page.locator('[aria-label^="主题:"], [aria-label^="Theme:"], [aria-label^="Color scheme:"]').first(); // 兼容下拉式主题选择
  const choices = colorScheme === "light" ? /^(浅色|亮色|Light)$/i : /^(深色|暗色|Dark)$/i; // 只选择所需模式
  const select = [(p) => p.getByRole("button", { name: choices }), (p) => p.getByRole("radio", { name: choices }), (p) => p.getByText(choices)]; // 兼容不同宿主版本的选择控件
  let selected = await clickFirstVisible(page, select, 800); // 有些版本设置首页直接展示主题选择
  if (!selected) { // 若首页无直选项，进入外观子页
    await clickFirstVisible(page, [(p) => p.getByText(appearance, { exact: true })], 4_000); // 打开实际外观设置
    if (await themeTrigger.isVisible() && (await themeTrigger.getAttribute("aria-expanded")) !== "true") await themeTrigger.click(); // 按需要展开选项
    selected = await clickFirstVisible(page, select, 4_000); // 点击深色或浅色选项
  }
  if (!selected) throw new Error(`Paseo 设置中无法选择 ${colorScheme} 主题`); // 切换失败时拒绝拍错主题的图
  await closeSettingsToMain(page); // 返回工作区
  if (!(await screen.isVisible())) await sidebarEntry.click(); // 路由从设置回来时恢复控制中心
  await screen.waitFor({ state: "visible" }); // 等待宿主重新渲染 Screen
  await assertQuickImportTheme(page, colorScheme); // 先核对本插件实际接收的主题背景
}

function detectQuickImportTheme(expected) { // 在浏览器中测量真正渲染的控制中心表面
  const screen = document.querySelector('[data-testid="pcc-control-center-screen"]'); // 使用真实主题着色的根
  const background = screen ? getComputedStyle(screen).backgroundColor : ""; // 避免错误选取透明的 body
  const channels = background.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/); // 拆解计算后的背景色
  if (!channels || Number(channels[4] ?? 1) !== 1) return null; // 不把透明背景误判为深色
  const lightness = 0.299 * Number(channels[1]) + 0.587 * Number(channels[2]) + 0.114 * Number(channels[3]); // 用实际 RGB 判定明暗
  const actual = lightness < 128 ? "dark" : "light"; // 由真实表面亮度得出当前主题
  return expected === undefined ? actual : actual === expected; // 同时支持直接读值和等待指定主题
}

async function assertQuickImportTheme(page, expected) { // 等待样式真正生效并核对主题
  await page.waitForFunction(detectQuickImportTheme, expected, { timeout: 5_000 }); // 主题未生效时拒绝截图
}

async function inspectQuickImportPanel(page) { // 使用真实布局判断弹窗是否可交互
  return page.evaluate(async () => { // 在同一浏览器上下文持续观测绘制
    const body = document.querySelector('[data-testid="pcc-quick-import-modal"]'); // 定位当前打开的弹窗内容
    const confirm = body?.querySelector('[data-testid="pcc-import-confirm-btn"]'); // 确认操作须直接可及
    if (!body || !confirm) throw new Error("导入预览缺少确认栏"); // 调用前须已等到预览
    const chain = []; // 从实际弹窗到宿主祖先取证
    for (let node = body; node; node = node.parentElement) chain.push(node);
    const measure = () => chain.map((node) => { // 检查合成后的透明度、位置和转场
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height, opacity: Number(getComputedStyle(node).opacity),
        animating: node.getAnimations().some((animation) => animation.playState === "running") };
    });
    const deadline = performance.now() + 5_000; // 给宿主转场留出诊断上限
    let last = measure(); // 对比连续绘制，覆盖没有 CSS Animation 对象的 JS 转场
    let stableFrames = 0;
    while (stableFrames < 3) {
      await new Promise(requestAnimationFrame);
      const next = measure();
      const steady = JSON.stringify(last) === JSON.stringify(next) &&
        next.every(({ opacity, animating }) => opacity === 1 && !animating);
      stableFrames = steady ? stableFrames + 1 : 0;
      last = next;
      if (!body.isConnected || performance.now() > deadline) throw new Error("导入弹窗未达到不透明稳定态"); // 阻止截到过渡帧
    }
    const { top, bottom, left, right, width, height } = confirm.getBoundingClientRect(); // 记录确认栏几何
    const hit = document.elementFromPoint(left + width / 2, top + height / 2); // 同时验证没被裁切或遮挡
    const surface = getComputedStyle(body).backgroundColor; // 核对内容面的实际背景
    const color = surface.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/);
    return { opacity: last.reduce((value, node) => value * node.opacity, 1), // 留下有效合成透明度
      surface, opaque: Boolean(color && Number(color[4] ?? 1) === 1),
      overflow: body.scrollWidth > body.clientWidth + 1,
      confirm: { top, bottom, left, right, operable: confirm.contains(hit) },
      focusInside: Boolean(body.closest("dialog, [role=dialog]")?.contains(document.activeElement)),
      viewport: { width: innerWidth, height: innerHeight } }; // 每个视口保留独立判定数据
  });
}

async function openControlCenterSettings(page) { // 打开插件的设置面板
  await openPaseoSettings(page); // 使用宿主 Settings 导航

  // 2. 在 Settings 中先点击「插件 / Plugins」子页（Paseo 0.18.1 插件设置项归属 Plugins 二级导航）
  await clickFirstVisible(
    page,
    [
      (p) => p.getByText(/^插件$|^Plugins$/i, { exact: true }),
      (p) => p.getByText(/插件|Plugins/i, { exact: false }),
    ],
    4_000,
  );
  await page.waitForTimeout(600);

  // 3. 点击非侧边栏的 "Control Center" 设置条目（兼容直接展示在 Settings 列表或 Plugins 列表两种布局）
  const pccSettingsVisible = await page
    .locator('[data-testid="pcc-settings-screen"]')
    .isVisible()
    .catch(() => false);
  if (!pccSettingsVisible) {
    const allCcLinks = page.getByText("Control Center", { exact: true });
    const count = await allCcLinks.count();
    for (let i = count - 1; i >= 0; i -= 1) {
      const item = allCcLinks.nth(i);
      const insideSidebarEntry = await item
        .evaluate((el) => Boolean(el.closest('[data-testid="pcc-sidebar-entry"]')))
        .catch(() => false);
      if (insideSidebarEntry) continue; // 跳过左侧栏主屏入口
      if (await item.isVisible().catch(() => false)) {
        await item.click();
        const ready = await page
          .locator('[data-testid="pcc-settings-screen"]')
          .waitFor({ state: "visible", timeout: 8_000 })
          .then(() => true)
          .catch(() => false);
        if (ready) break;
      }
    }
  }

  await page.locator('[data-testid="pcc-settings-screen"]').waitFor({ state: "visible", timeout: 15_000 });
}

/**
 * E2E 主入口：串联隔离沙箱、真浏览器 5 大闭环验收、零泄露审计与 finally 彻底释放。
 */
async function main() {
  if (!IS_ISOLATED) {
    throw new Error("pcc.e2e.mjs 仅支持隔离模式运行（请传 --isolated）以防止污染宿主机真实配置");
  }

  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true }); // 确保产物目录存在
  const hostBaselineBefore = captureRealHostSnapshot(); // 启动前只读采集真实宿主目录基线

  const report = { // 结构化验收汇总对象（最终落盘至 /tmp/pcc-quick-import-qa/e2e-summary.json）
    caseId: "TC-PCC-pcc-025",
    relatedCases: ["TC-PCC-pcc-016", "TC-PCC-pcc-025"],
    isolated: true,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    overallStatus: "RUNNING",
    ports: { daemonPort: null, gatewayPort: null, m1Port: null, m2Port: null },
    screenshots: [],
    consoleErrors: [],
    preLoginConsoleErrors: [],
    pageErrors: [],
    steps: {
      shellAndTabs: { status: "PENDING" },
      quickImport: { status: "PENDING" }, // 方案 A 与混合导入真实浏览器验收记录
      settingsValidation: { status: "PENDING" },
      takeoverAndRestore: { status: "PENDING" },
      mcpIsolationAndRestart: { status: "PENDING" },
      zeroLeakAudit: { status: "PENDING" },
    },
    cleanup: {
      mcpClientClosed: false,
      mocksClosed: false,
      mockPortsFreed: false,
      browserClosed: false,
      browserPidExited: false,
      browserCloseError: null,
      daemonStopped: false,
      daemonPidExited: false,
      daemonPortFreed: false,
      gatewayPortFreed: false,
      sandboxRemoved: false,
      realHostUnchanged: false,
    },
    daemon: {
      pid: null, // 隔离 Paseo Supervisor 主 PID（取自 paseo.pid JSON）
      daemonCorePid: null, // 监听 daemonPort 的 Paseo Daemon Core PID
      workerPid: null, // 实际托管 paseo-control-center 运行并监听 gatewayPort 的直属插件 Worker PID
      launcherPid: null, // daemon start exec 包装进程 PID
      envIsolationChecked: false, // 仅在 launcherExecProbe + workerProcess 均 verified 且无 failed 进程时为 true
      envIsolationReason: null, // 分列各进程核验结果的透明摘要
      launcherExecProbe: null, // S15 daemon start exec 包装探针脱敏 env 键集合与隔离布尔值
      mainProcess: null, // S15 精确 Supervisor PID 环境隔离校验明细（不可读时如实标 unverified，绝不以子进程替代）
      daemonCoreProcess: null, // S15 监听 daemonPort 的 Daemon Core 独立校验明细（不可读时如实标 unverified）
      workerProcess: null, // S15 实际托管插件并监听 gatewayPort 的 Worker PID 校验明细
      childProcesses: [], // S15 其余直属子进程独立校验明细
    },
    browser: {
      pid: null,
      executableVerified: false,
      envIsolationChecked: false,
      envIsolationReason: null,
      envKeysCount: 0,
    },
    error: null,
  };

  let m1Mock = null; // 健康本地 HTTP MCP 桩 M1
  let m2Mock = null; // 初始故障本地 HTTP MCP 桩 M2
  let mcpClient = null; // 对接 PCC 本地数据面的 MCP 客户端
  let browserContext = null; // Playwright 独立 profile 浏览器上下文
  let chromeMainPid = null; // Chrome 真实主进程 PID（用于 finally 核验真实退出，关闭 S15）
  let page = null; // Playwright 主页面引用（便于失败 catch 捕获诊断截图与脱敏 DOM 快照）
  let daemonStarted = false; // 隔离 Daemon 启动标志
  let daemonPid = null; // 隔离 Daemon Supervisor 主 PID
  let daemonCorePid = null; // 隔离 Daemon 监听 daemonPort 的 Core PID
  let daemonWorkerPid = null; // 隔离 Daemon 实际托管插件与监听 gatewayPort 的 Worker PID

  // 实时观测容器：WS 帧、抽离的 HTTP/SSE 审计状态容器、多屏实时 DOM 审计与 M2 重启/M1 UI 停启 RPC 精准捕获（关闭 S01 / S16）
  const wsSentFrames = []; // 记录全部 WS 发送帧（脱敏前仅驻留内存做零泄露审计与 RPC 计数）
  const wsReceivedFrames = []; // 记录全部 WS 接收帧
  const httpAuditState = createHttpAuditState(); // 使用抽离的生产辅助模块追踪普通 HTTP 与有界真实 SSE 分片（关闭 S16）
  const screenAudits = []; // 记录各敏感视图实际展示当下的实时 DOM/input/属性扫描结果（关闭 S16）
  let observeRestartWindow = false; // 是否已开启 M2 重启点击观测窗口
  const observedM2RestartRpcFrames = []; // 窗口期内捕获的 pcc.mcp.restart_server(M2) 帧
  let observeM1ToggleWindow = false; // 是否已开启 M1 UI 停用/启用点击观测窗口（关闭 S01）
  const observedM1ToggleRpcFrames = []; // 窗口期内捕获的 pcc.mcp.set_server_enabled(M1) 帧
  const observedM1UpsertRpcFrames = []; // 窗口期内异常触发的 pcc.mcp.upsert_server(M1) 帧（必须严格为 0）
  let resolvedCodexMcpToken = null; // 从接管生成的 Codex config.toml 解析出的真实 MCP 鉴权 Token（对齐 S04）

  try {
    // 1. 探测隔离端口并拉起本地回环 M1（健康，带 Vault 私密头与自定义静态头校验）/ M2（初始故障 503）MCP 桩
    const daemonPort = await probeFreeLoopbackPort(16767, 16899);
    const gatewayPort = await probeFreeLoopbackPort(17460, 17599);
    if (!daemonPort || !gatewayPort) {
      throw new Error(`无法分配空闲回环端口: daemonPort=${daemonPort}, gatewayPort=${gatewayPort}`);
    }
    m1Mock = await startLocalHttpMcpMock({
      serverId: "M1",
      expectedAuthHeader: MCP_SENTINEL_AUTH_HEADER, // 同时校验 Vault 凭据仅服务端透传且 UI 停启不丢失
      expectedCustomHeader: { name: M1_PRESERVED_CUSTOM_HEADER_NAME, value: M1_PRESERVED_CUSTOM_HEADER_VALUE }, // 同时校验自定义静态头在 UI 停启后保留
      initialFaulty: false,
    });
    m2Mock = await startLocalHttpMcpMock({
      serverId: "M2",
      initialFaulty: true, // 初始进入故障态（503），触发故障隔离与 UI 标红
    });

    report.ports = { daemonPort, gatewayPort, m1Port: m1Mock.port, m2Port: m2Mock.port };

    // 2. 初始化完全隔离的沙箱 HOME / PASEO_HOME / XDG_CONFIG_HOME / Codex TOML / 0600 Vault
    const seeded = seedIsolatedSandbox({
      daemonPort,
      gatewayPort,
      m1Url: m1Mock.url,
      m2Url: m2Mock.url,
    });

    const qiSourceFiles = seedQuickImportSources(); // 仅初始化隔离 HOME 的导入夹具
    const qiBefore = captureQuickImportSources(qiSourceFiles); // 对照预览取消及导入后的源摘要

    // 3. 启动隔离 Paseo Daemon（仅加载 paseo-control-center，经 exec 探针并分列核验 Supervisor / Daemon Core / 插件 Worker / 其余直属子进程环境，关闭 S15）
    daemonStarted = true; // 标记进入隔离 Daemon 生命周期以触发 finally 清理
    const daemonInfo = await startIsolatedDaemon(daemonPort, gatewayPort, (diagInfo) => {
      daemonPid = diagInfo.daemonPid; // 先回填 Supervisor 主 PID 供 finally 兜底退出核验
      daemonCorePid = diagInfo.daemonCorePid; // 先回填 Daemon Core PID 供 finally 兜底退出核验
      daemonWorkerPid = diagInfo.workerPid; // 先回填插件 Worker PID 供 finally 兜底退出核验
      report.daemon = {
        pid: diagInfo.daemonPid, // Supervisor 主 PID
        daemonCorePid: diagInfo.daemonCorePid, // 监听 daemonPort 的 Daemon Core PID
        workerPid: diagInfo.workerPid, // 实际托管插件并监听 gatewayPort 的 Worker PID
        launcherPid: diagInfo.launcherPid, // 启动包装进程 $$
        envIsolationChecked: diagInfo.envIsolationChecked, // 分列核验汇总布尔值
        envIsolationReason: diagInfo.envIsolationReason, // 分列核验摘要原因
        launcherExecProbe: diagInfo.launcherExecProbe, // 启动包装探针明细
        mainProcess: diagInfo.mainProcess, // Supervisor 主 PID 独立校验明细（不可读如实 unverified）
        daemonCoreProcess: diagInfo.daemonCoreProcess, // Daemon Core PID 独立校验明细（不可读如实 unverified）
        workerProcess: diagInfo.workerProcess, // 实际托管插件的 Worker PID 独立校验明细
        childProcesses: diagInfo.childProcesses, // 其余直属子进程独立校验明细
      }; // 无论核验通过或失败均完整落盘进程分列诊断明细
    });
    daemonPid = daemonInfo.daemonPid; // 确认最终 Supervisor 主 PID
    daemonCorePid = daemonInfo.daemonCorePid; // 确认最终 Daemon Core PID
    daemonWorkerPid = daemonInfo.workerPid; // 确认最终插件 Worker PID

    // 4. 使用独立 --user-data-dir + 严格白名单 env + exec 环境探针启动真实 Google Chrome（关闭 S15）
    const browserProxyServer = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || "";
    const chromeWrapper = createChromeEnvProbeWrapper(); // 创建沙箱内一次性环境探针包装后 exec 真 Chrome
    browserContext = await chromium.launchPersistentContext(CHROME_USER_DATA_DIR, {
      executablePath: chromeWrapper.wrapperPath,
      headless: true,
      env: BROWSER_ISOLATED_ENV, // 显式传入严格白名单 env，严禁继承宿主哨兵或网关凭据
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2, // 用同一逻辑视口输出可读的 2x 实拍
      ...(browserProxyServer ? { proxy: { server: browserProxyServer, bypass: "127.0.0.1,localhost" } } : {}),
      args: [
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-features=LocalNetworkAccessChecks",
        "--allow-insecure-localhost",
      ],
    });
    // 读取并强制核验 Chrome 实际接收到的有效环境变量与真 Chrome 进程命令（关闭 S15）
    if (!fs.existsSync(chromeWrapper.probeJsonPath)) {
      report.browser.envIsolationReason = "chrome_env_probe_file_missing";
      throw new Error("未采集到 Chrome 有效环境探针文件，拒绝静默放行");
    }
    const chromeProbe = JSON.parse(fs.readFileSync(chromeWrapper.probeJsonPath, "utf8"));
    chromeMainPid = Number.isInteger(chromeProbe.pid) && chromeProbe.pid > 0 ? chromeProbe.pid : null;
    let chromeCmdLine = "";
    if (chromeMainPid) {
      try {
        chromeCmdLine = execSafe("ps", ["-p", String(chromeMainPid), "-o", "command="]).trim();
      } catch {
        chromeCmdLine = "";
      }
    }
    const executableVerified =
      chromeCmdLine.includes("Google Chrome") && chromeCmdLine.includes(`--user-data-dir=${CHROME_USER_DATA_DIR}`);
    const browserEnvOk =
      Boolean(chromeMainPid) &&
      executableVerified &&
      chromeProbe.homeMatched === true &&
      chromeProbe.xdgConfigMatched === true &&
      chromeProbe.tmpdirMatched === true &&
      chromeProbe.hasHostSentinel === false &&
      chromeProbe.hasGatewayToken === false;
    report.browser = {
      pid: chromeMainPid,
      executableVerified,
      envIsolationChecked: browserEnvOk,
      envIsolationReason: browserEnvOk
        ? "verified_via_exec_wrapper_and_ps_command"
        : `failed:exec=${executableVerified},home=${chromeProbe.homeMatched},xdg=${chromeProbe.xdgConfigMatched},tmp=${chromeProbe.tmpdirMatched},sentinel=${chromeProbe.hasHostSentinel},gwTok=${chromeProbe.hasGatewayToken}`,
      envKeysCount: Array.isArray(chromeProbe.envKeys) ? chromeProbe.envKeys.length : 0,
    };
    if (!browserEnvOk) {
      throw new Error(`Chrome 进程环境隔离核验失败: ${report.browser.envIsolationReason}`);
    }
    page = browserContext.pages()[0] || (await browserContext.newPage());

    // 注入仅用于测试时序控制的 WebSocket 拦截接缝（用于 TC-PCCUX-pcc-009 延迟首个 pcc.providers.list 验证 refreshOpId 竞态）
    await page.addInitScript(() => {
      const OrigWS = window.WebSocket;
      window.__pccDelayNextProvidersListMs = 0;
      const delayedIds = new Set();
      window.WebSocket = function WrappedWebSocket(url, protocols) {
        const ws = protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
        const origSend = ws.send.bind(ws);
        ws.send = function wrappedSend(data) {
          try {
            if (typeof data === "string" && window.__pccDelayNextProvidersListMs > 0 && data.includes("pcc.providers.list")) {
              const parsed = JSON.parse(data);
              const reqId = parsed?.id ?? parsed?.payload?.id;
              if (reqId !== undefined && reqId !== null) {
                delayedIds.add(String(reqId));
                window.__pccDelayNextProvidersListMs = 0; // 仅延迟该次首个请求
              }
            }
          } catch {
            // ignore
          }
          return origSend(data);
        };
        const origAddEventListener = ws.addEventListener.bind(ws);
        let onMessageHandler = null;
        const dispatchDelayedOrImmediate = (ev, deliver) => {
          try {
            if (typeof ev?.data === "string" && delayedIds.size > 0) {
              const parsed = JSON.parse(ev.data);
              const respId = parsed?.id ?? parsed?.payload?.id;
              if (respId !== undefined && respId !== null && delayedIds.has(String(respId))) {
                delayedIds.delete(String(respId));
                setTimeout(() => deliver(ev), 1200);
                return;
              }
            }
          } catch {
            // ignore
          }
          deliver(ev);
        };
        ws.addEventListener = function wrappedAddEventListener(type, listener, options) {
          if (type === "message" && typeof listener === "function") {
            return origAddEventListener(type, (ev) => dispatchDelayedOrImmediate(ev, listener), options);
          }
          return origAddEventListener(type, listener, options);
        };
        Object.defineProperty(ws, "onmessage", {
          configurable: true,
          get() {
            return onMessageHandler;
          },
          set(fn) {
            onMessageHandler = fn;
            origAddEventListener("message", (ev) => {
              if (typeof fn === "function") dispatchDelayedOrImmediate(ev, (e) => fn.call(ws, e));
            });
          },
        });
        return ws;
      };
      window.WebSocket.prototype = OrigWS.prototype;
      Object.assign(window.WebSocket, OrigWS);
    });

    let expectQuickImportCredential = false; // 仅一次显式保存可携带测试密钥
    let quickImportCredentialSubmissions = 0; // 断言已观察到预期出站写请求
    let postLoginTracking = false; // 登录成功进入主工作区后启动插件期零报错严格追踪

    // 挂载 console、pageerror、WS 与网络响应监听
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = redactText(msg.text()); // 脱敏控制台错误
        if (postLoginTracking) {
          report.consoleErrors.push(text); // 严格计入插件运行期报错
        } else {
          report.preLoginConsoleErrors.push(text); // 登录前公网加载抖动单独留痕
        }
      }
    });
    page.on("pageerror", (err) => {
      report.pageErrors.push(redactText(err?.message || String(err))); // 收集脱敏后的未捕获页面异常
    });
    page.on("websocket", (ws) => {
      ws.on("framesent", ({ payload }) => {
        const text = typeof payload === "string" ? payload : payload.toString("utf8");
        const expectedCredential = expectQuickImportCredential && quickImportCredentialSubmissions === 0 // 仅识别补齐步骤的一次写操作
          && text.includes("pcc.providers.upsert_account") && /"apiKey"\s*:\s*"[^"]+"/.test(text) && text.includes(QI_FILLED_KEY); // 要求明确的密钥字段与 RPC 方法
        if (expectedCredential) quickImportCredentialSubmissions += 1; // 仍检查同帧其他字段和其他全部帧
        wsSentFrames.push(expectedCredential ? text.replace(/("apiKey"\s*:\s*")([^"]+)(")/, (match, prefix, value, suffix) => value === QI_FILLED_KEY ? `${prefix}****${suffix}` : match) : text); // 仅遮蔽本次授权提交的 apiKey 值
        if (
          observeRestartWindow &&
          text.includes("pcc.mcp.restart_server") &&
          /"serverId"\s*:\s*"M2"/.test(text)
        ) {
          observedM2RestartRpcFrames.push(redactText(text).slice(0, 400)); // 精准捕获 M2 重启 RPC 帧（兼容紧凑与带空格 JSON）
        }
        if (
          observeM1ToggleWindow &&
          text.includes("pcc.mcp.set_server_enabled") &&
          /"serverId"\s*:\s*"M1"/.test(text)
        ) {
          observedM1ToggleRpcFrames.push(redactText(text).slice(0, 400)); // 精准捕获 M1 UI 停用/启用触发的 set_server_enabled RPC 帧（关闭 S01）
        }
        if (
          observeM1ToggleWindow &&
          text.includes("pcc.mcp.upsert_server") &&
          /"serverId"\s*:\s*"M1"/.test(text)
        ) {
          observedM1UpsertRpcFrames.push(redactText(text).slice(0, 400)); // 监控停启操作绝不可误调 upsert_server 覆盖原配置（关闭 S01）
        }
      });
      ws.on("framereceived", ({ payload }) => {
        const text = typeof payload === "string" ? payload : payload.toString("utf8");
        wsReceivedFrames.push(text);
      });
    });
    const cdp = await page.context().newCDPSession(page); // 绑定隔离页面的 Chromium 网络事件
    await trackCdpEventStreamsForAudit(cdp, httpAuditState, { redactText }); // 按原请求 ID 收集真实 SSE 分片
    page.on("response", (res) => { // 普通正文仍从原 Playwright 响应读取
      if (res.headers()["content-type"]?.toLowerCase().includes("text/event-stream")) return; // SSE 已由 CDP 收集
      trackHttpResponseForAudit(httpAuditState, res, { redactText }); // 复用零泄露审计入口
    }); // 结束普通响应监听

    await page.goto(`http://127.0.0.1:${m2Mock.port}/pcc-e2e-sse-probe`); // 在无宿主登录态的同源夹具页面启动真实浏览器请求
    await page.evaluate(async () => { // 由 Chromium 本身发出唯一的原始 SSE 请求
      const response = await fetch("/pcc-e2e-sse-probe/stream"); // 拉取隔离回环流
      await response.text(); // 等待浏览器收到末片以便核验顺序
    }); // 结束浏览器侧请求
    await Promise.all(httpAuditState.pendingReads); // 等待 CDP 分片进入实际审计缓冲
    if (!httpAuditState.bodies.some((body) => body.includes("data: pcc-cdp-original-stream"))) { // 核验首片和后续分片来自原请求且顺序正确
      throw new Error("Chromium 原始 SSE 响应未被审计"); // 禁止 streamMatched=0 时跳过真实浏览器覆盖
    } // 通过后继续原有 Paseo E2E 场景

    // 5. 连接 Paseo Web App -> 隔离本机 Daemon（含外网瞬态重试）
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await page.goto(PASEO_APP_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
        break;
      } catch (err) {
        if (attempt >= 3) throw err;
        await page.waitForTimeout(1_500 * attempt);
      }
    }

    const directConnectBtn = page.getByText(/直接连接|Direct Connect/i).first();
    await directConnectBtn.waitFor({ state: "visible", timeout: 25_000 });
    await page.waitForTimeout(600);
    await directConnectBtn.click();
    await page.waitForTimeout(400);

    await page.locator('input[aria-label="Host"], input[type="url"]').first().fill("127.0.0.1");
    await page.locator('input[aria-label="端口"], input[aria-label="Port" i]').first().fill(String(daemonPort));
    await page.getByText(/^(连接|Connect)$/, { exact: false }).first().click();

    await page.waitForFunction(() => !window.location.pathname.includes("/welcome"), null, { timeout: 25_000 });
    await page.waitForTimeout(800);
    await handleHostOnboardingAndPluginApproval(page); // 先跳过新版宿主引导并放行插件执行审批，避免被通用关窗误拒
    await dismissOverlayIfPresent(page); // 关闭首次访问新建 Chrome profile 可能弹出的其他浮层
    postLoginTracking = true; // 登录完成且进入主工作区，开启插件全周期 0 consoleError 强校验

    // ==================== 闭环 1：唯一侧边栏入口 + 方案 A 精简顶栏 + 诊断抽屉 + 5-Tab ====================
    const sidebarEntry = page.locator('[data-testid="pcc-sidebar-entry"]');
    await sidebarEntry.first().waitFor({ state: "visible", timeout: 20_000 });
    const sidebarEntryCount = await sidebarEntry.count();
    if (sidebarEntryCount !== 1) {
      throw new Error(`期望唯一侧边栏入口数量为 1，实际为 ${sidebarEntryCount}`);
    }

    await dismissOverlayIfPresent(page); // 再次确认无延迟弹出的遮罩阻挡点击
    await sidebarEntry.first().click();
    await page.locator('[data-testid="pcc-control-center-screen"]').waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForTimeout(800);

    // 核查方案 A 精简顶栏：无底部 6 卡矩阵、无旧折叠诊断栏、唯一刷新按钮
    if ((await page.getByTestId("pcc-diagnostics-panel").count()) > 0 || (await page.getByTestId("pcc-diagnostics-toggle").count()) > 0) {
      throw new Error("方案 A 不应存在旧版折叠诊断栏 pcc-diagnostics-panel / pcc-diagnostics-toggle");
    }
    if ((await page.getByTestId("pcc-target-row-codex").count()) > 0) {
      throw new Error("方案 A 下模型与路由 Tab 底部不应常驻 6 卡接管矩阵");
    }
    if ((await page.locator('[data-testid="pcc-refresh-btn"]').count()) !== 1) {
      throw new Error(`顶栏应仅有唯一统一刷新按钮，实际数量=${await page.locator('[data-testid="pcc-refresh-btn"]').count()}`);
    }

    const viewportBeforeQuickImport = page.viewportSize(); // 保存既有回归场景的原始视口 (1440x900)
    // 采集桌面 1280x800 首屏实景对比图（浅色/当前主题）
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(300);
    await saveShot(page, "01-control-center-providers-desktop.png", report.screenshots);

    // 诊断抽屉可判定点击：打开 -> 核对运行态/Token轮换/快照恢复要素 -> 关闭
    await page.getByTestId("pcc-diagnostics-btn").click();
    const diagModal = page.getByTestId("pcc-diagnostics-modal");
    await diagModal.waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("pcc-diag-rotate-token-btn").waitFor({ state: "visible", timeout: 5_000 });
    await saveShot(page, "01b-diagnostics-drawer.png", report.screenshots);
    await page.getByTestId("pcc-diagnostics-close-btn").click();
    await diagModal.waitFor({ state: "hidden", timeout: 8_000 });

    // 方案 A：在宽/窄与深/浅的组合中检查自动预览、焦点与水平溢出。
    const importButton = page.getByTestId("pcc-quick-import-btn"); // 顶部与紧凑布局共用入口标识
    const importModal = page.getByTestId("pcc-quick-import-modal"); // 使用实际宿主弹框
    const screen = page.getByTestId("pcc-control-center-screen"); // 主题取证使用真实着色区域
    const initialTheme = await page.evaluate(detectQuickImportTheme); // 保留进入主题场景前的实际外观
    const viewportChecks = []; // 保留四种组合的稳定布局和焦点证据
    if (!initialTheme) throw new Error("无法读取控制中心的宿主主题背景"); // 透明根不得作为主题证据
    for (const colorScheme of ["light", "dark"]) { // 每次从真实 Settings 选择一个主题
      await page.setViewportSize({ width: 1280, height: 800 }); // 设置导航始终使用宿主宽窗入口
      await switchQuickImportTheme(page, colorScheme, screen, sidebarEntry.first()); // 等待实际选择生效
      for (const [size, width, height] of [["wide", 1280, 800], ["narrow", 390, 844]]) { // 当前主题各记录一个宽窗和窄窗
        const expectedImportLabel = size === "narrow" ? "从本地工具导入配置" : "导入配置"; // 对齐 ControlCenterScreen 当前视口分支唯一按钮文案
        await page.setViewportSize({ width, height }); // 触发宿主紧凑布局
        await assertQuickImportTheme(page, colorScheme); // 截图前再次核对对应宽窄布局中的真实主题
        await page.waitForFunction(
          ({ label, expectedWidth }) => {
            if (window.innerWidth !== expectedWidth) return false;
            const buttons = [...document.querySelectorAll('[data-testid="pcc-quick-import-btn"]')];
            if (buttons.length !== 1) return false;
            const rect = buttons[0].getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && (buttons[0].textContent ?? "").includes(label);
          },
          { label: expectedImportLabel, expectedWidth: width },
          { timeout: 10_000 },
        ); // 等待视口断点重排完成且当前布局唯一导入按钮已挂载可见
        await importButton.waitFor({ state: "visible", timeout: 10_000 });
        await importButton.focus(); // 键盘从当前布局唯一导入入口启动
        await page.waitForFunction(
          (label) => {
            const active = document.activeElement;
            return (
              active?.getAttribute("data-testid") === "pcc-quick-import-btn" &&
              (active.textContent ?? "").includes(label)
            );
          },
          expectedImportLabel,
          { timeout: 5_000 },
        ); // 断言当前布局唯一按钮已真实持有焦点后再发送 Enter
        await importButton.press("Enter"); // 键盘激活自动预览
        await importModal.getByText(/QI CC Switch Relay/).waitFor({ state: "visible" }); // 等待真实预览完成
        const panel = await inspectQuickImportPanel(page); // 等待预览和宿主转场稳定后检查完整面板
        if (panel.overflow) throw new Error(`导入弹框在 ${size}-${colorScheme} 下横向溢出`); // 对应到具体截图组合
        if (!panel.opaque) throw new Error(`导入弹框在 ${size}-${colorScheme} 下背景透出`); // 背景可读性在截图前验收
        if (!panel.confirm.operable || panel.confirm.top < 0 || panel.confirm.bottom > height) throw new Error(`导入确认栏在 ${size}-${colorScheme} 不可及：${JSON.stringify(panel.confirm)}`); // 不靠 Playwright 自动滚动掩盖问题
        if (!panel.focusInside) throw new Error(`导入弹框在 ${size}-${colorScheme} 未获得键盘焦点`); // 从键盘进入后焦点须留在弹窗
        if (size === "narrow") { // 窄窗正文需要可滚动，确认栏始终可用
          const scroller = importModal.getByTestId("pcc-import-scroll"); // 定位唯一的正文滚动容器
          await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight; }); // 滚到正文末尾
          if (!(await scroller.evaluate((element) => element.scrollTop > 0))) throw new Error("窄窗导入正文不可滚动"); // 确认有实际滚动
          if (!(await inspectQuickImportPanel(page)).confirm.operable) throw new Error("窄窗滚动后确认栏不可及"); // 正文滚动不应带走确认栏
          await scroller.evaluate((element) => { element.scrollTop = 0; }); // 还原到正文首屏后拍照
        }
        await scanActiveViewForLeaks(page, `quick-import-${size}-${colorScheme}`, screenAudits); // 检查预览脱敏
        await saveShot(page, `${size}-${colorScheme}.png`, report.screenshots); // 四组合实际浏览器截图
        await page.keyboard.press("Escape"); // 用键盘取消，不提交导入
        await importModal.waitFor({ state: "hidden" }); // 确认实际弹框或窄抽屉都关闭
        await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "pcc-quick-import-btn"); // 关闭后焦点回到键盘启动入口
        viewportChecks.push({ size, colorScheme, ...panel, focusRestored: true }); // 留下每次关闭的实测结果
      }
    }
    if (viewportBeforeQuickImport) await page.setViewportSize(viewportBeforeQuickImport); // 还原旧回归场景的初始视口
    if (initialTheme !== "dark") await switchQuickImportTheme(page, initialTheme, screen, sidebarEntry.first()); // 恢复既有场景的可见主题
    if (JSON.stringify(captureQuickImportSources(qiSourceFiles)) !== JSON.stringify(qiBefore)) throw new Error("预览或取消改变了快照源"); // 预览取消全部只读

    await importButton.click(); // 启动真实混选流程
    await importModal.getByText(/QI CC Switch Relay/).waitFor({ state: "visible" }); // 等待可导入项出现
    await page.getByTestId("pcc-import-clear-all-btn").click(); // 清掉夹具之外的默认勾选
    await page.getByTestId("pcc-import-kind-provider").click(); // Provider 分类只显示该类别
    if (await importModal.getByTestId("pcc-import-item-kind-mcp").count()) throw new Error("Provider 分类包含 MCP 条目"); // 分类筛选不混杂
    // 先将滚动容器滚到底部，避免底部操作栏遮挡最后一项
    await importModal.getByTestId("pcc-import-scroll").evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await importModal.getByRole("checkbox").filter({ hasText: "QI CC Switch Relay" }).click(); // 加入 CC Switch Provider
    const missingPreview = importModal.getByRole("checkbox").filter({ hasText: "QI Magpie Missing Key" }); // 定位缺凭据候选
    const missingPreviewText = await missingPreview.innerText();
    if (!missingPreviewText.includes("待补凭据")) throw new Error("缺 Key 的 Provider 未显示待补凭据"); // 预览状态明确
    if (!missingPreviewText.includes("gemini-2.5-pro") || !missingPreviewText.includes("输入 1M")) {
      throw new Error(`Magpie 预览未安全回显逐模型摘要: ${missingPreviewText}`); // 改动原因：验收导入预览安全回显规范化逐模型摘要；影响范围：tests/e2e/pcc.e2e.mjs
    }
    await missingPreview.click(); // 缺 Key 条目可以禁用导入
    await saveShot(page, "import-preview-providers.png", report.screenshots); // 截取 Provider 筛选状态
    await page.getByTestId("pcc-import-kind-mcp").click(); // 切到 MCP，保留前面两项的勾选
    if (await importModal.getByTestId("pcc-import-item-kind-provider").count()) throw new Error("MCP 分类包含 Provider 条目"); // 两类资产独立筛选
    await importModal.getByRole("checkbox").filter({ hasText: "qi-mcp-stdio" }).click(); // 追加 Magpie MCP 候选
    await page.getByTestId("pcc-import-kind-all").click(); // 查看一次提交的跨源条目
    await saveShot(page, "before-import.png", report.screenshots); // 审核真实用户确认界面
    await page.getByTestId("pcc-import-confirm-btn").press("Enter"); // 使用键盘确认一次混选
    const quickResult = page.getByTestId("pcc-import-result-banner"); // 等待真实 RPC 的结果
    await quickResult.getByText(/新增 3 项/).waitFor({ state: "visible" }); // 三项必须一次全部成功
    const quickResultText = await quickResult.innerText(); // 结果必须按来源统计
    if (!quickResultText.includes("CC Switch: +1") || !quickResultText.includes("Magpie: +2")) throw new Error("混选导入来源汇总不符"); // 校验来源计数
    await page.getByTestId("pcc-import-cancel-btn").click(); // 关闭完成弹框
    await page.getByTestId("pcc-tab-mcp").click(); // 核对真实 MCP 管理列表
    const mcpToggle = page.getByTestId("pcc-mcp-toggle-btn-qi-mcp-stdio"); // 控件文案反映全局启停状态
    await mcpToggle.getByText("启用", { exact: true }).waitFor({ state: "visible" }); // 新条目默认禁用
    await saveShot(page, "after-mcp-disabled.png", report.screenshots); // 记录禁用态
    await page.getByTestId("pcc-tab-providers").click(); // 核对真实账号列表
    await page.getByText("QI CC Switch Relay", { exact: true }).waitFor({ state: "visible" }); // 迁移的静态 Key 账号可见
    const missingAccount = page.locator('[data-testid^="pcc-account-row-"]').filter({ hasText: "QI Magpie Missing Key" }); // 不依赖随机账号 ID
    await missingAccount.getByText("待补凭据", { exact: true }).first().waitFor({ state: "visible" }); // 禁用账号明确等待 Key
    const providerToggle = missingAccount.getByRole("button", { name: "启用", exact: true }); // 定位该账号的启用操作
    if (!(await providerToggle.isDisabled())) throw new Error("待补凭据账号可在 UI 中直接启用"); // 只可在补齐后继续
    await scanActiveViewForLeaks(page, "quick-import-providers", screenAudits); // 补齐前检查无 Key 明文
    await saveShot(page, "after-providers-tab.png", report.screenshots); // 证明两种账号状态同时可见
    await missingAccount.getByRole("button", { name: "补全凭据" }).click(); // 回到既有安全表单
    const importedMetaText = await page.getByTestId("pcc-selected-model-meta-gemini-2.5-pro").innerText(); // 核对 PQS-03 统一导入的公开模型限值在 Providers 编辑界面可读
    if (!importedMetaText.includes("最大输入：1M") || !importedMetaText.includes("上下文：未提供")) {
      throw new Error(`统一导入的 Magpie 模型限值在 Providers 编辑界面读回异常: ${importedMetaText}`);
    }
    const apiKeyInput = page.getByTestId("pcc-account-apikey-input"); // 聚焦目标必须是密钥输入
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("data-testid") === "pcc-account-apikey-input",
      null,
      { timeout: 3_000 },
    ).catch(() => {
      throw new Error("补全凭据后未聚焦 API Key 输入");
    }); // 验证真实焦点
    await apiKeyInput.fill(QI_FILLED_KEY); // 仅填写合成 Key，输入期间不截图
    expectQuickImportCredential = true; // 开启一次合成写请求的精确审计例外
    await page.getByTestId("pcc-account-save-btn").click(); // 显式保存密钥入 Vault
    await missingAccount.getByText("待补凭据", { exact: true }).first().waitFor({ state: "hidden" }); // 成功后徽章消失
    expectQuickImportCredential = false; // 关闭出站请求例外
    if (quickImportCredentialSubmissions !== 1 || !(await providerToggle.isEnabled())) throw new Error("补齐凭据后应可手动启用"); // 补齐成功后仍由用户启用
    await providerToggle.click(); // 走真实启用 RPC
    await missingAccount.getByRole("button", { name: "禁用", exact: true }).waitFor({ state: "visible" }); // 账号启用态已刷新
    const qiAfter = captureQuickImportSources(qiSourceFiles); // 字节级核对被测来源
    if (JSON.stringify(qiAfter) !== JSON.stringify(qiBefore)) throw new Error("导入流程改写了源文件"); // DB 及两个 Magpie 文件均只读
    report.steps.quickImport = { status: "PASS", imported: 3, viewportChecks, sourceHashes: qiAfter }; // 报告仅留布局证据和合成夹具摘要

    report.steps.providerQuickSetup = await runProviderQuickSetupE2ESuite({
      page,
      saveShot,
      artifactsDir: ARTIFACTS_DIR,
      screenshots: report.screenshots,
    });

    const tabOrder = ["providers", "takeover", "mcp", "skills", "hooks"];
    const expectedRefreshRpcByTab = {
      providers: "pcc.providers.list",
      takeover: "pcc.cli.scan",
      mcp: "pcc.mcp.list",
      skills: "pcc.skills.list",
      hooks: "pcc.hooks.list",
    };
    const refreshRpcVerified = {};
    for (const tabId of tabOrder) {
      const tabBtn = page.locator(`[data-testid="pcc-tab-${tabId}"]`);
      await tabBtn.waitFor({ state: "visible", timeout: 10_000 });
      await tabBtn.click();
      await page.waitForTimeout(350);
      const sentBeforeRefresh = wsSentFrames.length;
      await page.getByTestId("pcc-refresh-btn").click();
      await page.waitForTimeout(500);
      const expectedMethod = expectedRefreshRpcByTab[tabId];
      const triggered = wsSentFrames.slice(sentBeforeRefresh).some((f) => f.includes(expectedMethod));
      if (!triggered) {
        throw new Error(`Tab [${tabId}] 点击统一刷新未触发预期 RPC: ${expectedMethod}`);
      }
      refreshRpcVerified[tabId] = true;
      await scanActiveViewForLeaks(page, `tab-${tabId}`, screenAudits); // 每个敏感 Tab 展示当下即扫 DOM/input/属性（关闭 S16）
    }
    await saveShot(page, "02-control-center-hooks.png", report.screenshots);

    // TC-PCCUX-pcc-009：可控慢回包 refreshOpId 竞态护草稿 + 账号编辑
    await page.getByTestId("pcc-tab-providers").click();
    await page.getByTestId("pcc-tab-panel-providers").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("pcc-providers-add-account-btn").click();
    await page.getByTestId("pcc-account-modal").waitFor({ state: "visible", timeout: 8_000 });
    const draftLabel = "E2E-Draft-Keep-Me";
    await page.getByTestId("pcc-account-label-input").fill(draftLabel);
    await page.evaluate(() => {
      window.__pccDelayNextProvidersListMs = 1200;
    });
    const sentBeforeRace = wsSentFrames.length;
    await page.getByTestId("pcc-refresh-btn").evaluate((el) => el.click()); // 第 1 次慢刷新（弹窗打开时直接派发点击触发后台刷新）
    await page.waitForTimeout(150);
    await page.getByTestId("pcc-refresh-btn").evaluate((el) => el.click()); // 第 2 次快刷新
    await page.waitForTimeout(1500); // 等待慢旧回包抵达后复查草稿
    const raceFrames = wsSentFrames.slice(sentBeforeRace).filter((f) => f.includes("pcc.providers.list"));
    if (raceFrames.length < 2) {
      throw new Error(`慢回包刷新竞态未触发足够刷新请求: count=${raceFrames.length}`);
    }
    const draftAfterRace = await page.getByTestId("pcc-account-label-input").inputValue();
    if (draftAfterRace !== draftLabel) {
      throw new Error(`慢回包刷新竞态破坏了未保存弹窗草稿: expected=${draftLabel}, actual=${draftAfterRace}`);
    }
    await page.getByTestId("pcc-account-form-cancel-btn").click();
    // P2a+P3：脏态草稿取消必须触发未保存草稿保护横幅，再确认放弃后关闭弹窗
    await page.getByTestId("pcc-account-dirty-guard").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("pcc-account-dirty-guard-discard").click();
    await page.getByTestId("pcc-account-modal").waitFor({ state: "hidden", timeout: 8_000 });

    // 编辑现有账号 QI CC Switch Relay 标签并保存
    const ccRow = page.locator('[data-testid^="pcc-account-row-"]').filter({ hasText: "QI CC Switch Relay" });
    const ccAccountId = (await ccRow.getAttribute("data-testid"))?.replace("pcc-account-row-", "");
    if (!ccAccountId) throw new Error("未找到 QI CC Switch Relay 账号行");
    await page.getByTestId(`pcc-account-edit-${ccAccountId}`).click();
    await page.getByTestId("pcc-account-modal").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("pcc-account-label-input").fill("QI CC Switch Relay Edited");
    await page.getByTestId("pcc-account-save-btn").click();
    await page.getByTestId("pcc-account-modal").waitFor({ state: "hidden", timeout: 8_000 });
    await page.getByText("QI CC Switch Relay Edited", { exact: true }).waitFor({ state: "visible", timeout: 8_000 });

    // TC-PCCUX-pcc-010：路由组（导入 zcode + normal -> 编辑/重排/停用/试跑 -> 删账号/删组取消零写零事件 + 确认真实回读）
    await page.getByTestId("pcc-providers-subtab-groups").click();
    await page.getByTestId("pcc-providers-groups-section").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("pcc-providers-import-groups-btn").click();
    await importModal.waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("pcc-import-clear-all-btn").click();
    await importModal.getByRole("checkbox").filter({ hasText: "normal" }).click();
    await page.waitForTimeout(300);
    const syncDepsBtn = page.getByTestId("pcc-import-sync-deps-btn");
    if ((await syncDepsBtn.count()) > 0 && (await syncDepsBtn.isVisible().catch(() => false))) {
      await syncDepsBtn.click();
      await page.waitForTimeout(200);
    }
    await scanActiveViewForLeaks(page, "quick-import-zcode-normal", screenAudits);
    await page.getByTestId("pcc-import-confirm-btn").click();
    await page.getByTestId("pcc-import-result-banner").waitFor({ state: "visible", timeout: 10_000 });
    const groupImportBannerText = await page.getByTestId("pcc-import-result-banner").innerText();
    if (!groupImportBannerText.includes("新增 2 项")) {
      throw new Error(`导入 normal + zcode-main 结果异常: ${groupImportBannerText}`);
    }
    await page.getByTestId("pcc-import-cancel-btn").click();
    await importModal.waitFor({ state: "hidden", timeout: 8_000 });

    const normalGroupRow = page.locator('[data-testid^="pcc-group-row-"]').filter({ hasText: "normal" });
    await normalGroupRow.waitFor({ state: "visible", timeout: 10_000 });
    const normalGroupId = (await normalGroupRow.getAttribute("data-testid"))?.replace("pcc-group-row-", "");
    if (!normalGroupId) throw new Error("导入 normal 路由组后未找到行");

    // 编辑 normal 组：新增第 2 成员并上移重排
    await page.getByTestId(`pcc-group-edit-${normalGroupId}`).click();
    await page.getByTestId("pcc-group-modal").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("pcc-group-add-member-btn").click();
    await page.getByTestId("pcc-group-member-up-1").click();
    await saveShot(page, "02b-route-group-modal.png", report.screenshots);
    await page.getByTestId("pcc-group-save-btn").click();
    await page.getByTestId("pcc-group-modal").waitFor({ state: "hidden", timeout: 8_000 });

    // dry_run 试跑验证与停用/启用切换
    await page.getByTestId(`pcc-group-test-${normalGroupId}`).click();
    await page.getByTestId(`pcc-group-test-result-${normalGroupId}`).waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId(`pcc-group-toggle-${normalGroupId}`).click();
    await page.getByTestId(`pcc-group-status-${normalGroupId}`).getByText("已停用").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId(`pcc-group-toggle-${normalGroupId}`).click();
    await page.getByTestId(`pcc-group-status-${normalGroupId}`).getByText("已启用").waitFor({ state: "visible", timeout: 8_000 });

    // 删除闭环（账号）：切回账号分段，删除被 normal 引用的 zcode-main -> 取消零写零事件 -> 确认删除
    await page.getByTestId("pcc-providers-subtab-accounts").click();
    const zcodeRow = page.locator('[data-testid^="pcc-account-row-"]').filter({ hasText: "zcode-main" });
    await zcodeRow.waitFor({ state: "visible", timeout: 8_000 });
    const zcodeAccountId = (await zcodeRow.getAttribute("data-testid"))?.replace("pcc-account-row-", "");
    if (!zcodeAccountId) throw new Error("未找到 zcode-main 账号");

    const sentBeforeAcctCancel = wsSentFrames.length;
    const recvBeforeAcctCancel = wsReceivedFrames.length;
    await page.getByTestId(`pcc-account-delete-${zcodeAccountId}`).click();
    await page.getByTestId("pcc-confirm-delete-account-modal").waitFor({ state: "visible", timeout: 8_000 });
    const affectedText = await page.getByTestId("pcc-confirm-delete-account-affected-list").innerText();
    if (!affectedText.includes("normal")) {
      throw new Error(`删除账号确认弹窗未列出受影响路由组 normal: ${affectedText}`);
    }
    await page.keyboard.press("Escape");
    await page.getByTestId("pcc-confirm-delete-account-modal").waitFor({ state: "hidden", timeout: 8_000 });
    await page.waitForTimeout(300);
    const acctCancelWrites = wsSentFrames.slice(sentBeforeAcctCancel).filter((f) => /delete_account|upsert_account|providers\./.test(f) && !f.includes("providers.list"));
    const acctCancelEvents = wsReceivedFrames.slice(recvBeforeAcctCancel).filter((f) => f.includes("providers_changed"));
    if (acctCancelWrites.length !== 0 || acctCancelEvents.length !== 0) {
      throw new Error(`取消删除账号时不应触发写 RPC 或事件: writes=${acctCancelWrites.length}, events=${acctCancelEvents.length}`);
    }
    await page.getByTestId(`pcc-account-delete-${zcodeAccountId}`).click();
    await page.getByTestId("pcc-confirm-delete-account-ok").click();
    await zcodeRow.waitFor({ state: "hidden", timeout: 8_000 });

    // 删除闭环（路由组）：切回路由组，取消零写零事件 -> 确认删除
    await page.getByTestId("pcc-providers-subtab-groups").click();
    const sentBeforeGrpCancel = wsSentFrames.length;
    const recvBeforeGrpCancel = wsReceivedFrames.length;
    await page.getByTestId(`pcc-group-delete-${normalGroupId}`).click();
    await page.getByTestId("pcc-confirm-delete-group-modal").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("pcc-confirm-delete-group-cancel").click();
    await page.getByTestId("pcc-confirm-delete-group-modal").waitFor({ state: "hidden", timeout: 8_000 });
    await page.waitForTimeout(300);
    const grpCancelWrites = wsSentFrames.slice(sentBeforeGrpCancel).filter((f) => /delete_group|upsert_group/.test(f));
    const grpCancelEvents = wsReceivedFrames.slice(recvBeforeGrpCancel).filter((f) => f.includes("providers_changed"));
    if (grpCancelWrites.length !== 0 || grpCancelEvents.length !== 0) {
      throw new Error(`取消删除路由组时不应触发写 RPC 或事件: writes=${grpCancelWrites.length}, events=${grpCancelEvents.length}`);
    }
    await page.getByTestId(`pcc-group-delete-${normalGroupId}`).click();
    await page.getByTestId("pcc-confirm-delete-group-ok").click();
    await normalGroupRow.waitFor({ state: "hidden", timeout: 8_000 });

    // TC-PCCUX-pcc-012：OAuth 授权分段（点击触发本地会话卡并零公网请求，随后取消）
    await page.getByTestId("pcc-providers-subtab-oauth").click();
    await page.getByTestId("pcc-providers-oauth-section").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("pcc-oauth-start-claude").click();
    await page.getByTestId("pcc-oauth-session-card").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("pcc-oauth-poller-phase").waitFor({ state: "visible", timeout: 5_000 });
    await page.getByTestId("pcc-oauth-cancel-btn").click();
    await page.getByTestId("pcc-oauth-cancel-btn").waitFor({ state: "hidden", timeout: 8_000 });

    // TC-PCCUX-pcc-009：遍历 5 个 params.tab 深链直达对应 Tab 并验证面板独占可见与按钮激活态
    const baseScreenUrl = page.url();
    const deepLinksVerified = {};
    const panelTestIdByTab = {
      providers: "pcc-tab-panel-providers",
      takeover: "pcc-takeover-tab",
      mcp: "pcc-tab-panel-mcp",
      skills: "pcc-tab-panel-skills",
      hooks: "pcc-tab-panel-hooks",
    };
    const deepLinkOrder = ["takeover", "mcp", "skills", "hooks", "providers"];
    for (const tabId of deepLinkOrder) {
      const deepLinkUrl = new URL(baseScreenUrl);
      deepLinkUrl.searchParams.set("tab", tabId);
      await page.goto(deepLinkUrl.toString(), { waitUntil: "domcontentloaded", timeout: 25_000 });
      await page.locator('[data-testid="pcc-control-center-screen"]').waitFor({ state: "visible", timeout: 15_000 });
      const tabPanel = page.locator(`[data-testid="${panelTestIdByTab[tabId]}"]`);
      await tabPanel.waitFor({ state: "visible", timeout: 10_000 });
      for (const otherId of tabOrder) {
        if (otherId === tabId) continue;
        const otherCount = await page.locator(`[data-testid="${panelTestIdByTab[otherId]}"]`).count();
        if (otherCount !== 0) {
          throw new Error(`深链 ?tab=${tabId} 后非目标面板 ${panelTestIdByTab[otherId]} 仍挂载: count=${otherCount}`);
        }
      }
      const tabBtn = page.locator(`[data-testid="pcc-tab-${tabId}"]`);
      await tabBtn.waitFor({ state: "visible", timeout: 10_000 });
      const tabActiveCheck = await page.evaluate(
        ({ activeId, allIds }) => {
          const activeEl = document.querySelector(`[data-testid="pcc-tab-${activeId}"]`);
          if (!activeEl) return { ok: false, reason: "missing_active_btn" };
          const ariaSelected = activeEl.getAttribute("aria-selected");
          const activeBorder = getComputedStyle(activeEl).borderColor;
          const otherBorders = allIds
            .filter((id) => id !== activeId)
            .map((id) => {
              const el = document.querySelector(`[data-testid="pcc-tab-${id}"]`);
              return el ? getComputedStyle(el).borderColor : null;
            });
          const distinctBorder = otherBorders.length > 0 && otherBorders.every((b) => b !== null && b !== activeBorder);
          return {
            ok: ariaSelected === "true" || distinctBorder,
            ariaSelected,
            activeBorder,
            otherBorders,
          };
        },
        { activeId: tabId, allIds: tabOrder },
      );
      if (!tabActiveCheck.ok) {
        throw new Error(`深链 ?tab=${tabId} 后对应 Tab 按钮未呈现激活态: ${JSON.stringify(tabActiveCheck)}`);
      }
      deepLinksVerified[tabId] = true;
    }
    // 恢复初始控制中心 URL 与默认 Providers Tab，避免污染后续步骤状态
    await page.goto(baseScreenUrl, { waitUntil: "domcontentloaded", timeout: 25_000 });
    await page.locator('[data-testid="pcc-control-center-screen"]').waitFor({ state: "visible", timeout: 15_000 });
    await page.getByTestId("pcc-tab-providers").click();
    await page.getByTestId("pcc-tab-panel-providers").waitFor({ state: "visible", timeout: 10_000 });

    report.steps.shellAndTabs = {
      status: "PASS",
      sidebarEntryCount,
      tabsVisited: tabOrder,
      deepLinksVerified,
      refreshRpcVerified,
      refreshOpIdRaceGuard: true,
      routingGroupAndDeleteConfirm: true,
      oauthSessionFocused: true,
    };

    // ==================== 闭环 2：Settings 键盘导航 + 非法 port=80 校验 + 焦点定位 + 保留合法输入 ====================
    await openControlCenterSettings(page);
    await page.waitForTimeout(600);

    // 键盘导航：聚焦端口输入框后按 Tab 校验键盘可达性
    const portInput = await fillSettingsInputByTestId(page, "pcc-settings-port-input", "80");
    await page.keyboard.press("Tab"); // 验证键盘焦点导航
    const retentionInput = await fillSettingsInputByTestId(page, "pcc-settings-retention-input", "42");

    // 定位并点击保存按钮（SettingsAction 内部可能包含 button 或 role=button）
    const saveContainer = page.locator('[data-testid="pcc-settings-save-btn"]');
    await saveContainer.waitFor({ state: "visible", timeout: 10_000 });
    const innerSaveBtn = saveContainer.locator('button, [role="button"]').first();
    if ((await innerSaveBtn.count()) > 0 && (await innerSaveBtn.isVisible().catch(() => false))) {
      await innerSaveBtn.click();
    } else {
      await saveContainer.click();
    }

    // 校验错误摘要可见且文本可读
    const errorSummary = page.locator('[data-testid="pcc-settings-error-summary"]');
    await errorSummary.waitFor({ state: "visible", timeout: 10_000 });
    const errorSummaryText = (await errorSummary.innerText()).trim();
    if (!errorSummaryText || !/1024|65535|端口/.test(errorSummaryText)) {
      throw new Error(`Settings 非法端口错误摘要不可读: ${errorSummaryText}`);
    }

    // 校验焦点定位回端口输入框且合法非敏感值 snapshotRetention="42" 完整保留
    const focusOnPortInput = await page.evaluate(() => {
      const active = document.activeElement;
      const portRoot = document.querySelector('[data-testid="pcc-settings-port-input"]');
      if (!active || !portRoot) return false;
      return active === portRoot || portRoot.contains(active);
    });
    const retentionValueAfterError = await retentionInput.inputValue();
    const portValueAfterError = await portInput.inputValue();
    if (!focusOnPortInput) {
      throw new Error("Settings 提交非法端口后焦点未定位至 port 输入框");
    }
    if (retentionValueAfterError !== "42") {
      throw new Error(`Settings 校验失败后合法输入 snapshotRetention 未保留，实际为: ${retentionValueAfterError}`);
    }
    await saveShot(page, "03-settings-validation.png", report.screenshots);
    await scanActiveViewForLeaks(page, "settings-panel", screenAudits); // Settings 面板展示当下实时扫 DOM/input/属性（关闭 S16）
    report.steps.settingsValidation = {
      status: "PASS",
      errorSummaryText,
      focusOnPortInput,
      portValueAfterError,
      retentionValueAfterError,
    };

    // ==================== 闭环 3：Codex 接管预览（3视图/TOML） -> 取消 -> 外部漂移 PREVIEW_STALE 重预览 -> 确认接管 -> 一键还原 ====================
    const vis = (tid) => page.locator(`[data-testid="${tid}"]:visible`).first(); // 复用可见节点定位，兼容宿主路由栈保留历史隐藏屏幕
    await closeSettingsToMain(page); // 退出 Settings 返回主工作区
    await page.locator('[data-testid="pcc-sidebar-entry"]').first().click();
    await vis("pcc-control-center-screen").waitFor({ state: "visible", timeout: 15_000 });
    await vis("pcc-tab-takeover").click(); // 方案 A：工具接管独立成 Tab
    await vis("pcc-target-row-codex").waitFor({ state: "visible", timeout: 15_000 });

    // 3a. 首次预览接管并验证 3 视图 Diff + TOML 注释保留后取消（断言磁盘 0 写入）
    await vis("pcc-preview-btn-codex").click();
    await page.locator('[data-testid="pcc-takeover-preview-modal"]').waitFor({ state: "visible", timeout: 15_000 });
    const confirmBtn = page.locator('[data-testid="pcc-confirm-btn"]');
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="pcc-confirm-btn"]');
        return Boolean(el && el.getAttribute("aria-disabled") !== "true" && !el.hasAttribute("disabled"));
      },
      null,
      { timeout: 15_000 },
    );
    await page.locator('[data-testid="pcc-takeover-diff-summary-header"]').waitFor({ state: "visible", timeout: 8_000 });
    await page.locator('[data-testid="pcc-takeover-diff-mode-diff_only"]').click();
    await page.locator('[data-testid="pcc-takeover-diff-mode-before_after"]').click();
    await page.locator('[data-testid="pcc-takeover-diff-mode-structured_and_diff"]').click();
    await saveShot(page, "04-takeover-preview.png", report.screenshots);
    await scanActiveViewForLeaks(page, "takeover-preview-modal", screenAudits); // 预览弹窗打开态实时扫描（覆盖 S03 数值敏感哨兵 987654321 与非前缀旧字符串哨兵，关闭 S03/S16）
    const s03PreviewWsHits = [
      ...wsSentFrames.flatMap((f) => findLeakedSecrets(f, [LEGACY_CODEX_NUMERIC_SECRET])),
      ...wsReceivedFrames.flatMap((f) => findLeakedSecrets(f, [LEGACY_CODEX_NUMERIC_SECRET])),
    ]; // 专项核验打开 Takeover Preview 当下全部 WS/RPC 帧对无前缀数值敏感字段 987654321 均为 0 命中（关闭 S03）
    if (s03PreviewWsHits.length > 0) {
      throw new Error(`S03 预览弹窗 WS/RPC 帧检出数值型敏感字段泄露: hits=${s03PreviewWsHits.length}`);
    }

    await page.locator('[data-testid="pcc-cancel-btn"]').click();
    await page.locator('[data-testid="pcc-takeover-preview-modal"]').waitFor({ state: "hidden", timeout: 10_000 });
    const shaAfterCancel = sha256Hex(fs.readFileSync(seeded.codexConfigPath));
    if (shaAfterCancel !== seeded.codexInitialSha256) {
      throw new Error(`取消接管后 Codex 配置发生非预期写入: before=${seeded.codexInitialSha256}, after=${shaAfterCancel}`);
    }

    // 3b. 重新获取预览 -> 外部追加注释制造文件漂移 -> 点确认触发 PREVIEW_STALE -> 点重新预览 -> 确认接管
    await vis("pcc-preview-btn-codex").click();
    await page.locator('[data-testid="pcc-takeover-preview-modal"]').waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="pcc-confirm-btn"]');
        return Boolean(el && el.getAttribute("aria-disabled") !== "true" && !el.hasAttribute("disabled"));
      },
      null,
      { timeout: 15_000 },
    );
    const driftedCodexContent = `${fs.readFileSync(seeded.codexConfigPath, "utf8")}\n# E2E_DRIFT_COMMENT\n`;
    fs.writeFileSync(seeded.codexConfigPath, driftedCodexContent, "utf8");
    const shaAfterDrift = sha256Hex(Buffer.from(driftedCodexContent, "utf8"));

    await confirmBtn.click();
    await page.locator('[data-testid="pcc-takeover-error"]').waitFor({ state: "visible", timeout: 15_000 });
    await page.locator('[data-testid="pcc-repreview-btn"]').waitFor({ state: "visible", timeout: 8_000 });
    await page.locator('[data-testid="pcc-repreview-btn"]').click();
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="pcc-confirm-btn"]');
        const err = document.querySelector('[data-testid="pcc-takeover-error"]');
        return !err && Boolean(el && el.getAttribute("aria-disabled") !== "true" && !el.hasAttribute("disabled"));
      },
      null,
      { timeout: 15_000 },
    );
    await confirmBtn.click();
    await page.locator('[data-testid="pcc-takeover-preview-modal"]').waitFor({ state: "hidden", timeout: 20_000 });

    // 等待磁盘 config.toml 真实变更且一键还原按钮出现
    await vis("pcc-restore-btn-codex").waitFor({ state: "visible", timeout: 15_000 });
    const codexAfterTakeoverText = fs.readFileSync(seeded.codexConfigPath, "utf8");
    const shaAfterTakeover = sha256Hex(Buffer.from(codexAfterTakeoverText, "utf8"));
    if (shaAfterTakeover === seeded.codexInitialSha256) {
      throw new Error("确认接管后磁盘 Codex config.toml 未发生真实变更");
    }
    if (!codexAfterTakeoverText.includes('model_provider = "pcc"') || !codexAfterTakeoverText.includes(`127.0.0.1:${gatewayPort}`)) {
      throw new Error("确认接管后 Codex config.toml 缺少预期的 PCC 路由指向");
    }
    // 对齐 S04：从接管真实生成的 Codex config.toml 精确提取 [model_providers.pcc] 与 [mcp_servers.pcc] 节下的 env_key / bearer_token_env_var，使用其对应凭据实测网关数据面成功
    const pccProviderSection = codexAfterTakeoverText.match(/\[model_providers\.pcc\][\s\S]*?(?=\n\[|$)/)?.[0] || "";
    const pccMcpSection = codexAfterTakeoverText.match(/\[mcp_servers\.pcc\][\s\S]*?(?=\n\[|$)/)?.[0] || "";
    const parsedEnvKeyMatch = pccProviderSection.match(/env_key\s*=\s*"([^"]+)"/);
    const parsedMcpEnvMatch = pccMcpSection.match(/bearer_token_env_var\s*=\s*"([^"]+)"/);
    const providerEnvKey = parsedEnvKeyMatch?.[1] || "";
    const mcpEnvKey = parsedMcpEnvMatch?.[1] || "";
    const resolvedProviderToken = providerEnvKey ? ISOLATED_ENV[providerEnvKey] || "" : "";
    resolvedCodexMcpToken = mcpEnvKey ? ISOLATED_ENV[mcpEnvKey] || "" : "";
    if (!providerEnvKey || !mcpEnvKey || !resolvedProviderToken || !resolvedCodexMcpToken) {
      throw new Error(
        `S04 校验失败：生成 Codex 配置未正确使用 env 引用或无法解析有效凭据 (providerEnvKey=${providerEnvKey}, mcpEnvKey=${mcpEnvKey})`,
      );
    }
    const modelsProbeRes = await loopbackFetch(`http://127.0.0.1:${gatewayPort}/v1/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${resolvedProviderToken}` },
    });
    if (modelsProbeRes.status !== 200) {
      throw new Error(`S04 校验失败：使用生成配置解析出的凭据请求 /v1/models 返回 HTTP ${modelsProbeRes.status}`);
    }
    await saveShot(page, "05-takeover-committed.png", report.screenshots);

    // 3c. 安全还原二次确认（含历史快照选择器）并断言字节级 SHA-256 100% 还原至漂移后快照前像
    await vis("pcc-restore-btn-codex").click();
    await page.getByTestId("pcc-confirm-restore-modal").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("pcc-restore-snapshot-picker").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("pcc-confirm-restore-ok").click();
    await page.getByTestId("pcc-confirm-restore-modal").waitFor({ state: "hidden", timeout: 15_000 });
    await vis("pcc-restore-result").waitFor({ state: "visible", timeout: 15_000 });
    const shaAfterRestore = sha256Hex(fs.readFileSync(seeded.codexConfigPath));
    if (shaAfterRestore !== shaAfterDrift) {
      throw new Error(`一键还原后 Codex config.toml 字节级不一致: expected=${shaAfterDrift}, actual=${shaAfterRestore}`);
    }
    await saveShot(page, "06-takeover-restored.png", report.screenshots);
    report.steps.takeoverAndRestore = {
      status: "PASS",
      codexInitialSha256: seeded.codexInitialSha256,
      shaAfterCancel,
      shaAfterDrift,
      shaAfterTakeover,
      shaAfterRestore,
      byteExactRestore: shaAfterRestore === shaAfterDrift,
      s04GeneratedConfigAuthVerified: true,
      s03NumericSecretZeroLeakVerified: true, // S03 数值型敏感字段（password=987654321）在预览 DOM 与 WS/RPC 帧均 0 命中
      s03NumericSecretWsHits: 0,
    };

    // ==================== 闭环 4：MCP 故障隔离（M1 15/15）+ 真实 UI 点击重启恢复 M2 ====================
    console.error(`[pcc-e2e] step4: connecting MCP client to 127.0.0.1:${gatewayPort}/mcp/codex`);
    mcpClient = await connectPccMcpClient(gatewayPort, resolvedCodexMcpToken); // 复用从生成配置解析出的真实凭据连接数据面（对齐 S04）

    // 4a. 故障前基线：M1 连续 5/5 调用成功
    let m1SuccessPreFault = 0;
    for (let i = 1; i <= 5; i += 1) {
      const res = await mcpClient.client.callTool(
        { name: "M1__echo", arguments: { value: `pre-${i}` } },
        undefined,
        { timeout: 10_000 },
      );
      const parsed = parseEchoToolResult(res);
      if (parsed.serverId !== "M1" || parsed.value !== `pre-${i}`) {
        throw new Error(`M1 故障前第 ${i} 次调用回显异常: ${JSON.stringify(parsed)}`);
      }
      m1SuccessPreFault += 1;
    }

    // 4b. 触发 M2 故障调用（验证故障报错隔离）并切到 MCP Tab 验证 M2 标红
    console.error("[pcc-e2e] step4b: triggering M2 fault call");
    let m2FaultErrorCaught = false;
    try {
      await mcpClient.client.callTool(
        { name: "M2__echo", arguments: { value: "during-fault" } },
        undefined,
        { timeout: 10_000 },
      );
    } catch {
      m2FaultErrorCaught = true; // 预期抛错，说明 M2 处于故障态
    }
    if (!m2FaultErrorCaught) {
      throw new Error("M2 处于注入故障态时调用居然未报错");
    }

    await vis("pcc-tab-mcp").click();
    await vis("pcc-mcp-server-row-M2").waitFor({ state: "visible", timeout: 15_000 });
    const m2StatusEl = vis("pcc-mcp-status-M2");
    await page.waitForFunction(
      () => {
        const text = (document.querySelector('[data-testid="pcc-mcp-status-M2"]')?.textContent || "").trim().toLowerCase();
        return text === "offline" || text === "degraded" || text === "离线" || text === "降级";
      },
      null,
      { timeout: 15_000 },
    );
    const m2FaultyStatusText = (await m2StatusEl.innerText()).trim();
    await saveShot(page, "07-mcp-m2-faulty.png", report.screenshots);
    await scanActiveViewForLeaks(page, "mcp-tab-faulty", screenAudits); // MCP 故障态展示当下实时扫描（关闭 S16）

    // 4c. M2 故障窗口期内：M1 再次 5/5 调用全部成功（100% 故障隔离）
    let m1SuccessDuringFault = 0;
    for (let i = 1; i <= 5; i += 1) {
      const res = await mcpClient.client.callTool({ name: "M1__echo", arguments: { value: `fault-${i}` } });
      const parsed = parseEchoToolResult(res);
      if (parsed.serverId !== "M1" || parsed.value !== `fault-${i}`) {
        throw new Error(`M1 故障窗口第 ${i} 次调用回显异常: ${JSON.stringify(parsed)}`);
      }
      m1SuccessDuringFault += 1;
    }

    // 4d. 解除 M2 挂起/故障注入 -> 开启 WS/RPC 观测 -> 真实点击 UI 重启按钮 -> 断言恰 1 次 RPC -> M2 转就绪
    m2Mock.setFaulty(false); // 解除 M2 故障准备恢复
    observedM2RestartRpcFrames.length = 0; // 清零观测数组
    observeRestartWindow = true; // 开启 WS/RPC 精准观测窗口

    const m2RestartBtn = vis("pcc-mcp-restart-btn-M2");
    await m2RestartBtn.waitFor({ state: "visible", timeout: 10_000 });
    await m2RestartBtn.click(); // 真实浏览器点击 M2 行内重启按钮

    // 等待 UI 上 M2 状态由 离线/降级 变为 健康
    await page.waitForFunction(
      () => {
        const text = (document.querySelector('[data-testid="pcc-mcp-status-M2"]')?.textContent || "").trim().toLowerCase();
        return text === "healthy" || text === "ready" || text === "健康";
      },
      null,
      { timeout: 20_000 },
    );
    await page.waitForTimeout(400); // 留出短暂静默窗口确认无重复 RPC 发射
    observeRestartWindow = false; // 关闭观测窗口

    const m2RecoveredStatusText = (await m2StatusEl.innerText()).trim();
    if (observedM2RestartRpcFrames.length !== 1) {
      throw new Error(
        `期望点击 M2 重启按钮恰触发 1 次 pcc.mcp.restart_server(serverId="M2")，实际观测 ${observedM2RestartRpcFrames.length} 次`,
      );
    }
    await saveShot(page, "08-mcp-m2-recovered.png", report.screenshots);
    await scanActiveViewForLeaks(page, "mcp-tab-recovered", screenAudits); // MCP 恢复态展示当下实时扫描（关闭 S16）

    // 4e. 恢复后验证 M2 调用成功 + M1 再完成 5/5（累计 15/15）
    const m2RecoveredRes = await mcpClient.client.callTool({ name: "M2__echo", arguments: { value: "after-restart" } });
    const m2Parsed = parseEchoToolResult(m2RecoveredRes);
    if (m2Parsed.serverId !== "M2" || m2Parsed.value !== "after-restart") {
      throw new Error(`M2 重启恢复后调用结果异常: ${JSON.stringify(m2Parsed)}`);
    }

    let m1SuccessPostRecover = 0;
    for (let i = 1; i <= 5; i += 1) {
      const res = await mcpClient.client.callTool({ name: "M1__echo", arguments: { value: `post-${i}` } });
      const parsed = parseEchoToolResult(res);
      if (parsed.serverId !== "M1" || parsed.value !== `post-${i}`) {
        throw new Error(`M1 恢复后第 ${i} 次调用回显异常: ${JSON.stringify(parsed)}`);
      }
      m1SuccessPostRecover += 1;
    }

    const m1TotalSuccess = m1SuccessPreFault + m1SuccessDuringFault + m1SuccessPostRecover;
    if (m1TotalSuccess !== 15 || m1Mock.counts.callTool !== 15) {
      throw new Error(`M1 总成功数未达 15/15: client=${m1TotalSuccess}, upstream=${m1Mock.counts.callTool}`);
    }
    if (!m1Mock.receivedAuthHeaders.includes(MCP_SENTINEL_AUTH_HEADER)) {
      throw new Error("M1 上游未收到从 Vault 解密透传的 Authorization 头");
    }

    // 4f. S01(UI)：在 MCP Tab 真实点击 M1 UI 停用按钮 -> 等状态变 disabled -> 真实点击 UI 启用按钮 -> 等恢复 healthy -> 立即经 /mcp/codex 调用断言原 Vault 私密头/自定义头/args/cwd 完整保留
    observedM1ToggleRpcFrames.length = 0; // 清零停启 RPC 观测计数
    observedM1UpsertRpcFrames.length = 0; // 清零误调用 upsert 观测计数
    observeM1ToggleWindow = true; // 开启 M1 UI 停启观测窗口

    const m1ToggleBtn = vis("pcc-mcp-toggle-btn-M1"); // 定位 M1 全局启停按钮（McpTab.tsx:835）
    const m1StatusEl = vis("pcc-mcp-status-M1"); // 定位 M1 运行态徽标
    await m1ToggleBtn.waitFor({ state: "visible", timeout: 10_000 });
    await m1ToggleBtn.click(); // 真实点击 UI 停用按钮

    await page.waitForFunction( // 等待界面状态更新为停用且按钮文案切换为“启用”
      () => {
        const statusText = (document.querySelector('[data-testid="pcc-mcp-status-M1"]')?.textContent || "").trim().toLowerCase();
        const btnText = (document.querySelector('[data-testid="pcc-mcp-toggle-btn-M1"]')?.textContent || "").trim();
        return (statusText === "disabled" || statusText === "已禁用") && btnText.includes("启用");
      },
      null,
      { timeout: 15_000 },
    );
    const m1DisabledStatusText = (await m1StatusEl.innerText()).trim();

    await m1ToggleBtn.click(); // 真实点击 UI 启用按钮恢复 M1
    await page.waitForFunction( // 等待界面状态恢复为可用且按钮文案切回“停用”
      () => {
        const statusText = (document.querySelector('[data-testid="pcc-mcp-status-M1"]')?.textContent || "").trim().toLowerCase();
        const btnText = (document.querySelector('[data-testid="pcc-mcp-toggle-btn-M1"]')?.textContent || "").trim();
        return (statusText === "healthy" || statusText === "ready" || statusText === "健康") && btnText.includes("停用");
      },
      null,
      { timeout: 20_000 },
    );
    await page.waitForTimeout(400); // 留出短暂静默期确认无额外重复或误调 upsert_server RPC
    observeM1ToggleWindow = false; // 关闭停启观测窗口
    const m1ReEnabledStatusText = (await m1StatusEl.innerText()).trim();

    const s01UiToggleRpcObserved =
      observedM1ToggleRpcFrames.length === 2 &&
      observedM1UpsertRpcFrames.length === 0 &&
      observedM1ToggleRpcFrames.some((f) => /"enabled"\s*:\s*false/.test(f)) &&
      observedM1ToggleRpcFrames.some((f) => /"enabled"\s*:\s*true/.test(f)); // 校验恰发 2 次 set_server_enabled(false/true) 且 0 次 upsert_server
    if (!s01UiToggleRpcObserved) {
      throw new Error(
        `S01(UI) 停启 RPC 观测异常: toggleFrames=${observedM1ToggleRpcFrames.length}, upsertFrames=${observedM1UpsertRpcFrames.length}`,
      );
    }

    const m1AuthCountBeforePostToggleCall = m1Mock.receivedAuthHeaders.length; // 记录停启恢复后调用前已收到的私密头计数
    const m1CustomCountBeforePostToggleCall = m1Mock.receivedCustomHeaders.length; // 记录停启恢复后调用前已收到的自定义头计数
    const m1PostToggleRes = await mcpClient.client.callTool(
      { name: "M1__echo", arguments: { value: "s01-after-ui-toggle" } },
      undefined,
      { timeout: 10_000 },
    ); // 立即经 /mcp/codex 真实调用 M1 验证原 Vault 私密头与配置完整保留
    const m1PostToggleParsed = parseEchoToolResult(m1PostToggleRes);
    if (m1PostToggleParsed.serverId !== "M1" || m1PostToggleParsed.value !== "s01-after-ui-toggle") {
      throw new Error(`S01(UI) 停启恢复后调用 M1__echo 回显异常: ${JSON.stringify(m1PostToggleParsed)}`);
    }
    const postToggleAuthReceived = m1Mock.receivedAuthHeaders
      .slice(m1AuthCountBeforePostToggleCall)
      .includes(MCP_SENTINEL_AUTH_HEADER); // 断言恢复后新请求真实携带原 Vault 解密 Authorization 头
    const postToggleCustomReceived = m1Mock.receivedCustomHeaders
      .slice(m1CustomCountBeforePostToggleCall)
      .includes(M1_PRESERVED_CUSTOM_HEADER_VALUE); // 断言恢复后新请求真实携带原自定义静态头
    const persistedConfigAfterToggle = JSON.parse(
      fs.readFileSync(path.join(TMP_PASEO_HOME, "control-center", "config.json"), "utf8"),
    ); // 复核持久化 config.json 中 M1 原始字段未被前端覆盖丢失
    const persistedM1 = persistedConfigAfterToggle?.sections?.mcp?.servers?.find((s) => s.serverId === "M1");
    const s01DiskFieldsPreserved = Boolean(
      persistedM1 &&
        persistedM1.enabled === true &&
        persistedM1.headerSecretRefs?.Authorization === "mcp:M1:header:Authorization" &&
        persistedM1.headers?.[M1_PRESERVED_CUSTOM_HEADER_NAME] === M1_PRESERVED_CUSTOM_HEADER_VALUE &&
        Array.isArray(persistedM1.args) &&
        persistedM1.args.join("|") === M1_PRESERVED_ARGS.join("|") &&
        persistedM1.cwd === SANDBOX_TMPDIR,
    ); // 校验 Vault 引用、自定义头、args 与 cwd 均 100% 保留
    const s01UiTogglePreservedConfig = Boolean(
      postToggleAuthReceived && postToggleCustomReceived && s01DiskFieldsPreserved,
    );
    if (!s01UiTogglePreservedConfig) {
      throw new Error(
        `S01(UI) 停启后配置或私密头未完整保留: authForwarded=${postToggleAuthReceived}, customForwarded=${postToggleCustomReceived}, diskPreserved=${s01DiskFieldsPreserved}`,
      );
    }
    await saveShot(page, "09-mcp-m1-ui-toggled.png", report.screenshots);
    await scanActiveViewForLeaks(page, "mcp-tab-after-s01-ui-toggle", screenAudits); // UI 停启恢复态实时扫描零泄露

    report.steps.mcpIsolationAndRestart = {
      status: "PASS",
      m1PreFault: m1SuccessPreFault,
      m1DuringFault: m1SuccessDuringFault,
      m1PostRecover: m1SuccessPostRecover,
      m1TotalSuccess,
      m1UpstreamCalls: m1Mock.counts.callTool,
      m2FaultErrorCaught,
      m2FaultyStatusText,
      m2RecoveredStatusText,
      observedM2RestartRpcCount: observedM2RestartRpcFrames.length,
      m2UpstreamRecoveredCalls: m2Mock.counts.callTool,
      m1VaultAuthHeaderForwarded: true,
      s01UiTogglePreservedConfig, // S01(UI) 停用再启用后原 Vault 私密头/自定义头/args/cwd 完整保留且调用成功
      s01UiToggleRpcObserved, // S01(UI) 实测捕获 2 次 pcc.mcp.set_server_enabled 且 0 次 upsert_server
      s01UiToggleRpcCount: observedM1ToggleRpcFrames.length,
      s01UiToggleUpsertRpcCount: observedM1UpsertRpcFrames.length,
      s01UiToggleDisabledStatusText: m1DisabledStatusText,
      s01UiToggleReEnabledStatusText: m1ReEnabledStatusText,
      s01UiToggleDiskFieldsPreserved: s01DiskFieldsPreserved,
      s01UiTogglePostCallSucceeded: true,
    };

    // ==================== 闭环 4b：TC-PCCUX-pcc-012 MCP 策略折叠与工具矩阵持久化 + 删除确认 + SkillsTab + HooksTab + 双视口几何 ====================
    // 4b-1. McpTab 策略默认折叠 -> 展开 -> 勾选禁用 danger_tool + 手输补充 -> 保存并刷新回读
    await vis("pcc-mcp-endpoint-codex").click();
    const m1PolicyBody = vis("pcc-mcp-policy-body-codex-M1");
    if (await m1PolicyBody.isVisible().catch(() => false)) {
      throw new Error("McpTab 策略行默认应折叠");
    }
    await vis("pcc-mcp-policy-expand-codex-M1").click();
    await m1PolicyBody.waitFor({ state: "visible", timeout: 8_000 });
    await vis("pcc-mcp-tool-matrix-codex-M1").waitFor({ state: "visible", timeout: 8_000 });
    await vis("pcc-mcp-tool-chip-codex-M1-danger_tool").click();
    await vis("pcc-mcp-disabled-tools-input-codex-M1").fill("manual_blocked_op");
    await vis("pcc-mcp-policy-save-codex-M1").click();
    await page.waitForTimeout(500);

    // 删除 MCP 上游二次确认（取消零写零事件 -> 确认删除 M2）
    const sentBeforeMcpCancel = wsSentFrames.length;
    const recvBeforeMcpCancel = wsReceivedFrames.length;
    await vis("pcc-mcp-delete-btn-M2").click();
    await page.getByTestId("pcc-confirm-delete-mcp-modal").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("pcc-confirm-delete-mcp-cancel").click();
    await page.getByTestId("pcc-confirm-delete-mcp-modal").waitFor({ state: "hidden", timeout: 8_000 });
    await page.waitForTimeout(300);
    const mcpCancelWrites = wsSentFrames.slice(sentBeforeMcpCancel).filter((f) => /delete_server|upsert_server/.test(f));
    const mcpCancelEvents = wsReceivedFrames.slice(recvBeforeMcpCancel).filter((f) => f.includes("mcp_changed"));
    if (mcpCancelWrites.length !== 0 || mcpCancelEvents.length !== 0) {
      throw new Error(`取消删除 MCP 时不应触发写 RPC 或事件: writes=${mcpCancelWrites.length}, events=${mcpCancelEvents.length}`);
    }
    await vis("pcc-mcp-delete-btn-M2").click();
    await page.getByTestId("pcc-confirm-delete-mcp-ok").click();
    await vis("pcc-mcp-server-row-M2").waitFor({ state: "hidden", timeout: 8_000 });

    // 刷新页面核对 McpTab 禁用工具持久化回读
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.locator('[data-testid="pcc-sidebar-entry"]').first().waitFor({ state: "visible", timeout: 20_000 });
    await page.locator('[data-testid="pcc-sidebar-entry"]').first().click();
    await vis("pcc-control-center-screen").waitFor({ state: "visible", timeout: 15_000 });
    await vis("pcc-tab-mcp").click();
    await vis("pcc-mcp-endpoint-codex").click();
    await vis("pcc-mcp-policy-expand-codex-M1").click();
    const policyRowText = (await vis("pcc-mcp-policy-row-codex-M1").innerText()) || "";
    const dangerChipChecked = await vis("pcc-mcp-tool-chip-codex-M1-danger_tool").getAttribute("aria-checked");
    const dangerChipBorder = await vis("pcc-mcp-tool-chip-codex-M1-danger_tool").evaluate((el) => getComputedStyle(el).borderColor);
    const echoChipBorder = await vis("pcc-mcp-tool-chip-codex-M1-echo").evaluate((el) => getComputedStyle(el).borderColor);
    const manualInputPersisted = await vis("pcc-mcp-disabled-tools-input-codex-M1").inputValue();
    const dangerDisabledPersisted =
      dangerChipChecked === "false" ||
      (policyRowText.includes("启用 2/3") && dangerChipBorder !== echoChipBorder);
    if (!dangerDisabledPersisted || !manualInputPersisted.includes("manual_blocked_op")) {
      throw new Error(
        `McpTab 禁用工具持久化回读异常: dangerChecked=${dangerChipChecked}, policyRowText=${JSON.stringify(policyRowText)}, dangerBorder=${dangerChipBorder}, echoBorder=${echoChipBorder}, manual=${manualInputPersisted}`,
      );
    }

    // 4b-2. SkillsTab：默认折叠 5-CLI 矩阵 -> 搜索筛选 -> 展开
    await vis("pcc-tab-skills").click();
    await vis("pcc-tab-panel-skills").waitFor({ state: "visible", timeout: 10_000 });
    const skillMatrix = vis("pcc-skill-matrix-e2e-demo-skill");
    if (await skillMatrix.isVisible().catch(() => false)) {
      throw new Error("SkillsTab 5-CLI 明细矩阵默认应折叠");
    }
    await vis("pcc-skills-search-input").fill("e2e-demo-skill");
    await vis("pcc-skill-expand-btn-e2e-demo-skill").click();
    await skillMatrix.waitFor({ state: "visible", timeout: 8_000 });
    await saveShot(page, "10-skills-expanded.png", report.screenshots);

    // 4b-3. HooksTab：herdr 只读锁定 + 用户组结构化/JSON 切换 + 保存前 Diff 预览 + 清空取消零写零事件
    await vis("pcc-tab-hooks").click();
    await vis("pcc-tab-panel-hooks").waitFor({ state: "visible", timeout: 10_000 });
    const herdrGroups = page.locator('[data-testid^="pcc-hook-lock-badge-"]:visible');
    await herdrGroups.first().waitFor({ state: "visible", timeout: 10_000 });
    const userEditBtn = page.locator('[data-testid^="pcc-hook-edit-btn-"]:not([disabled]):not([aria-disabled="true"]):visible').first();
    await userEditBtn.waitFor({ state: "visible", timeout: 8_000 });
    const userGroupId = (await userEditBtn.getAttribute("data-testid"))?.replace("pcc-hook-edit-btn-", "");
    if (!userGroupId) throw new Error("未找到可编辑的用户 Hook 组");
    await userEditBtn.click();
    await vis(`pcc-hook-mode-json-${userGroupId}`).click();
    await vis(`pcc-hook-editor-${userGroupId}`).waitFor({ state: "visible", timeout: 5_000 });
    await vis(`pcc-hook-mode-structured-${userGroupId}`).click();
    await vis(`pcc-hook-entry-command-${userGroupId}-0`).fill("echo e2e-user-hook-updated");
    await vis(`pcc-hook-save-btn-${userGroupId}`).click();
    await vis("pcc-hook-preview-modal").waitFor({ state: "visible", timeout: 10_000 });
    await vis("pcc-hook-diff-container").waitFor({ state: "visible", timeout: 8_000 });
    await saveShot(page, "11-hooks-diff-preview.png", report.screenshots);
    await vis("pcc-hook-preview-confirm-btn").click();
    await vis("pcc-hook-preview-modal").waitFor({ state: "hidden", timeout: 10_000 });

    // 清空用户组二次确认：取消零写零事件 -> 确认进入预览并确认清空
    const sentBeforeHooksCancel = wsSentFrames.length;
    const recvBeforeHooksCancel = wsReceivedFrames.length;
    await vis(`pcc-hook-delete-btn-${userGroupId}`).click();
    await vis("pcc-hook-clear-confirm-modal").waitFor({ state: "visible", timeout: 8_000 });
    await vis("pcc-hook-clear-confirm-cancel").click();
    await vis("pcc-hook-clear-confirm-modal").waitFor({ state: "hidden", timeout: 8_000 });
    await page.waitForTimeout(300);
    const hooksCancelWrites = wsSentFrames.slice(sentBeforeHooksCancel).filter((f) => /update_cli_group|delete/.test(f));
    const hooksCancelEvents = wsReceivedFrames.slice(recvBeforeHooksCancel).filter((f) => f.includes("hooks_changed"));
    if (hooksCancelWrites.length !== 0 || hooksCancelEvents.length !== 0) {
      throw new Error(`取消清空 Hooks 时不应触发写 RPC 或事件: writes=${hooksCancelWrites.length}, events=${hooksCancelEvents.length}`);
    }
    await vis(`pcc-hook-delete-btn-${userGroupId}`).click();
    await vis("pcc-hook-clear-confirm-ok").click();
    await vis("pcc-hook-preview-modal").waitFor({ state: "visible", timeout: 10_000 });
    await vis("pcc-hook-preview-confirm-btn").click();
    await vis("pcc-hook-preview-modal").waitFor({ state: "hidden", timeout: 10_000 });

    // 4b-4. 双视口 1280x800 与 390x844 几何零溢出与实景截图
    await vis("pcc-tab-providers").click();
    await vis("pcc-tab-panel-providers").waitFor({ state: "visible", timeout: 10_000 });
    const dualViewportStats = {};
    for (const [vpName, vpSize] of [["desktop_1280x800", { width: 1280, height: 800 }], ["mobile_390x844", { width: 390, height: 844 }]]) {
      await page.setViewportSize(vpSize);
      await page.waitForTimeout(350);
      const geom = await page.evaluate(() => ({
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      }));
      if (geom.docOverflow > 1) {
        throw new Error(`视口 ${vpName} 存在横向溢出: docOverflow=${geom.docOverflow}`);
      }
      dualViewportStats[vpName] = geom;
      await saveShot(page, `12-final-${vpName}.png`, report.screenshots);
    }
    report.steps.t06Extended = {
      status: "PASS",
      mcpToolMatrixPersisted: true,
      mcpDeleteConfirmZeroWriteVerified: true,
      skillsCollapsedSearchExpandVerified: true,
      hooksStructuredJsonDiffAndClearVerified: true,
      dualViewportStats,
    };

    // ==================== 闭环 5：全屏次 DOM/属性 / WS / 等待完结 HTTP+有界 SSE / 分类磁盘零明文泄露与零报错断言（关闭 S16） ====================
    await Promise.allSettled(httpAuditState.pendingReads); // 显式等待全部已捕获普通/有界流 HTTP 响应正文收集完毕
    await scanActiveViewForLeaks(page, "final-screen", screenAudits); // 最终屏再次复扫

    const totalScreenLeaks = screenAudits.reduce((acc, item) => acc + item.leaks, 0);
    const wsSentLeaks = wsSentFrames.flatMap((f) => findLeakedSecrets(f, ALL_SENTINEL_SECRETS));
    const wsRecvLeaks = wsReceivedFrames.flatMap((f) => findLeakedSecrets(f, ALL_SENTINEL_SECRETS));
    const httpAuditEval = evaluateHttpZeroLeakAudit(httpAuditState, (b) => findLeakedSecrets(b, ALL_SENTINEL_SECRETS)); // 统一评估 HTTP/SSE 泄露与 readFailed 硬失败门禁（关闭 S16）
    const httpLeaks = httpAuditEval.leaks;
    const diskScan = scanDirectoryForSecrets(
      path.join(TMP_PASEO_HOME, "control-center"),
      seeded.secretsPath, // 逐路径核验 0600 secrets.json 与 0600 快照 blob 豁免项
    );
    const diskLeaks = diskScan.leaks;

    if (
      totalScreenLeaks > 0 ||
      wsSentLeaks.length > 0 ||
      wsRecvLeaks.length > 0 ||
      !httpAuditEval.passed ||
      diskLeaks.length > 0
    ) {
      report.steps.zeroLeakAudit = {
        status: "FAIL",
        screensScanned: screenAudits.length,
        wsSentFrameCount: wsSentFrames.length,
        wsRecvFrameCount: wsReceivedFrames.length,
        httpResponsesScanned: httpAuditEval.bodiesScanned,
        httpAuditStatus: httpAuditEval.status,
        httpAuditReasons: httpAuditEval.reasons,
        httpCaptureStats: httpAuditEval.stats,
        domLeaks: totalScreenLeaks,
        wsSentLeaks: wsSentLeaks.length,
        wsRecvLeaks: wsRecvLeaks.length,
        httpLeaks: httpLeaks.length,
        diskLeaks: diskLeaks.length,
      };
      throw new Error(
        `检测到敏感凭据泄露或 HTTP/SSE 审计失败: screens=${totalScreenLeaks}, wsSent=${wsSentLeaks.length}, wsRecv=${wsRecvLeaks.length}, httpStatus=${httpAuditEval.status}, httpReasons=${JSON.stringify(httpAuditEval.reasons)}, httpFailedMeta=${JSON.stringify(httpAuditEval.stats.failedMeta)}, httpLeaks=${httpLeaks.length}, disk=${diskLeaks.length}, diskDetails=${JSON.stringify(diskLeaks)}`,
      );
    }

    if (report.consoleErrors.length > 0 || report.pageErrors.length > 0) {
      throw new Error(
        `浏览器运行存在未预期错误: consoleErrors=${report.consoleErrors.length}, pageErrors=${report.pageErrors.length}`,
      );
    }

    report.steps.zeroLeakAudit = {
      status: "PASS",
      screensScanned: screenAudits.length,
      screenDetails: screenAudits,
      wsSentFrameCount: wsSentFrames.length,
      wsRecvFrameCount: wsReceivedFrames.length,
      httpResponsesScanned: httpAuditEval.bodiesScanned,
      httpAuditStatus: httpAuditEval.status,
      httpCaptureStats: httpAuditEval.stats,
      legacyNonPrefixSecretChecked: true,
      s03NumericSecretZeroLeakVerified: true, // S03 数值型敏感字段 987654321 全链路 0 命中
      diskExemptPaths: diskScan.exemptPaths,
      domLeaks: totalScreenLeaks,
      wsSentLeaks: 0,
      wsRecvLeaks: 0,
      httpLeaks: 0,
      diskLeaks: 0,
      consoleErrors: 0,
      pageErrors: 0,
    };

    report.overallStatus = "PASS";
  } catch (err) {
    report.overallStatus = "FAIL";
    report.error = redactText(err instanceof Error ? err.stack || err.message : String(err));
    if (page && !page.isClosed()) {
      try {
        await page.screenshot({ path: path.join(ARTIFACTS_DIR, "99-failure-debug.png"), fullPage: true }); // 失败现场全页截图
        const diag = await page.evaluate(() => ({
          url: window.location.href,
          testIds: Array.from(document.querySelectorAll("[data-testid]")).map((el) => el.getAttribute("data-testid")),
          textSnippet: (document.body?.innerText || "").slice(0, 2000),
        }));
        const mcpWsSent = wsSentFrames.filter((f) => f.includes("pcc.mcp")).map((f) => redactText(f).slice(0, 500));
        const mcpWsRecv = wsReceivedFrames.filter((f) => f.includes("pcc.mcp") || f.includes("servers") || f.includes("M2")).map((f) => redactText(f).slice(0, 800));
        console.error("[pcc-e2e-diag] url:", redactText(diag.url));
        console.error("[pcc-e2e-diag] testIds:", JSON.stringify(diag.testIds));
        console.error("[pcc-e2e-diag] textSnippet:", redactText(diag.textSnippet));
        console.error("[pcc-e2e-diag] mcpWsSent:", JSON.stringify(mcpWsSent.slice(-10)));
        console.error("[pcc-e2e-diag] mcpWsRecv:", JSON.stringify(mcpWsRecv.slice(-10)));
        console.error("[pcc-e2e-diag] consoleErrors:", JSON.stringify(report.consoleErrors));
        console.error("[pcc-e2e-diag] pageErrors:", JSON.stringify(report.pageErrors));
      } catch (diagErr) {
        console.error("[pcc-e2e-diag] failed to capture debug info:", String(diagErr));
      }
    }
  } finally {
    // 1. 关闭 MCP 客户端会话
    if (mcpClient) {
      await mcpClient.close().catch(() => undefined);
    }
    report.cleanup.mcpClientClosed = true;

    // 2. 真实关闭浏览器上下文并核验 Chrome 主进程 PID 彻底退出（严禁吞错伪造 true，关闭 S15）
    let browserCloseErr = null;
    if (browserContext) {
      try {
        await browserContext.close();
      } catch (err) {
        browserCloseErr = redactText(err instanceof Error ? err.message : String(err));
      }
    }
    let browserPidExited = isPidExited(chromeMainPid);
    const browserDeadline = Date.now() + 6_000;
    while (!browserPidExited && Date.now() < browserDeadline) {
      await new Promise((r) => setTimeout(r, 200));
      browserPidExited = isPidExited(chromeMainPid);
    }
    if (!browserPidExited && chromeMainPid) { // 若仍残留则强杀兜底防孤儿进程，但保留 browserCloseError 真实失败记录
      try {
        process.kill(chromeMainPid, "SIGKILL");
        await new Promise((r) => setTimeout(r, 300));
      } catch {
        // ignore
      }
      const afterKill = isPidExited(chromeMainPid);
      browserCloseErr = browserCloseErr || `chrome_pid_required_sigkill(afterKill=${afterKill})`;
      browserPidExited = false; // 正常 close 未退出不得标绿
    }
    report.cleanup.browserCloseError = browserCloseErr;
    report.cleanup.browserPidExited = browserPidExited;
    report.cleanup.browserClosed = !browserCloseErr && browserPidExited;

    // 3. 关闭本地 M1 / M2 HTTP MCP 桩并核验端口释放
    if (m1Mock) await m1Mock.close().catch(() => undefined);
    if (m2Mock) await m2Mock.close().catch(() => undefined);
    report.cleanup.mocksClosed = true;
    const m1Free = m1Mock ? await isLoopbackPortFree(m1Mock.port) : true;
    const m2Free = m2Mock ? await isLoopbackPortFree(m2Mock.port) : true;
    report.cleanup.mockPortsFreed = m1Free && m2Free;

    // 4. 停止隔离 Paseo Daemon 并确认 PID 退出、Daemon 端口与 PCC 网关端口全部释放可重绑
    if (daemonStarted) {
      try {
        execSafe("paseo", ["--home", TMP_PASEO_HOME, "daemon", "stop"], {
          timeout: 20_000,
          env: ISOLATED_ENV,
        });
      } catch {
        for (const targetPid of new Set([daemonPid, daemonCorePid, daemonWorkerPid])) { // daemon stop 失败时对 Supervisor、Daemon Core 与插件 Worker 分别发 SIGTERM
          if (targetPid) {
            try {
              process.kill(targetPid, "SIGTERM"); // 优雅通知进程退出
            } catch {
              // 忽略已退出进程信号错误
            }
          }
        }
      }

      const stopDeadline = Date.now() + 10_000;
      const allDaemonPids = Array.from(new Set([daemonPid, daemonCorePid, daemonWorkerPid].filter(Boolean))); // 汇总全部隔离 Daemon 相关 PID
      const isDaemonGroupExited = () => allDaemonPids.every((p) => isPidExited(p)); // 同时核验 Supervisor、Daemon Core 与插件 Worker 均已彻底退出
      let pidExited = isDaemonGroupExited();
      let daemonPortFreed = await isLoopbackPortFree(report.ports.daemonPort);
      let gatewayPortFreed = await isLoopbackPortFree(report.ports.gatewayPort);

      while (Date.now() < stopDeadline && (!pidExited || !daemonPortFreed || !gatewayPortFreed)) {
        await new Promise((r) => setTimeout(r, 250));
        pidExited = isDaemonGroupExited();
        daemonPortFreed = await isLoopbackPortFree(report.ports.daemonPort);
        gatewayPortFreed = await isLoopbackPortFree(report.ports.gatewayPort);
      }

      if (!pidExited || !daemonPortFreed || !gatewayPortFreed) {
        for (const leftoverPid of allDaemonPids) { // 兜底回收残留 Supervisor、Daemon Core 或插件 Worker 进程避免端口或孤儿泄漏
          if (leftoverPid && !isPidExited(leftoverPid)) {
            try {
              process.kill(leftoverPid, "SIGKILL"); // 强制回收未按时退出的残留进程
            } catch {
              // ignore
            }
          }
        }
        await new Promise((r) => setTimeout(r, 300));
        pidExited = isDaemonGroupExited();
        daemonPortFreed = await isLoopbackPortFree(report.ports.daemonPort);
        gatewayPortFreed = await isLoopbackPortFree(report.ports.gatewayPort);
      }

      report.cleanup.daemonPidExited = pidExited;
      report.cleanup.daemonPortFreed = daemonPortFreed;
      report.cleanup.gatewayPortFreed = gatewayPortFreed;
      report.cleanup.daemonStopped = pidExited && daemonPortFreed && gatewayPortFreed;
    }

    // 5. 安全清理全部隔离沙箱目录（严格限定在 REAL_TMP_DIR 下）
    await new Promise((r) => setTimeout(r, 200));
    try {
      report.cleanup.sandboxRemoved = safeRemoveTmpDir(SANDBOX_ROOT);
    } catch {
      report.cleanup.sandboxRemoved = false;
    }

    // 6. 复核真实宿主机 ~/.paseo 与 ~/.codex 零变动
    const hostCheck = verifyRealHostUnchanged(hostBaselineBefore);
    report.cleanup.realHostUnchanged = hostCheck.ok;
    if (!hostCheck.ok) {
      report.cleanup.realHostDiffs = hostCheck.diffs;
    }

    // 若清理不彻底则拉低整体状态为 FAIL
    const allCleanupOk =
      report.cleanup.mcpClientClosed &&
      report.cleanup.browserClosed &&
      report.cleanup.browserPidExited &&
      report.cleanup.mocksClosed &&
      report.cleanup.mockPortsFreed &&
      (!daemonStarted || report.cleanup.daemonStopped) &&
      report.cleanup.sandboxRemoved &&
      report.cleanup.realHostUnchanged;
    if (!allCleanupOk && report.overallStatus === "PASS") {
      report.overallStatus = "FAIL";
      report.error = `Cleanup verification failed: ${JSON.stringify(report.cleanup)}`;
    }

    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(SUMMARY_PATH, redactText(JSON.stringify(report, null, 2)), "utf8"); // 落盘脱敏汇总报告
    console.log(JSON.stringify({ overallStatus: report.overallStatus, summaryPath: SUMMARY_PATH, cleanup: report.cleanup }, null, 2));
    if (report.overallStatus !== "PASS") {
      console.error("E2E FAILURE:", report.error);
      process.exitCode = 1;
    }
  }
}

await main();
