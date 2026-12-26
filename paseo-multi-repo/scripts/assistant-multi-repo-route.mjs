#!/usr/bin/env node
/**
 * 供常驻个人助理（Hermes ACP）从本地直接调用的独立受限多仓规划入口：
 * - 仅允许两个受限动作：`plan`（创建空多仓 + 启动只读规划，同 taskKey 强幂等复用）与 `query`（按真实来源 + taskKey/workspaceId 只读查状态与候选提案）；
 * - 绝不提供建分支、命令执行、审批、确认落盘或全量扫描能力；
 * - 绝不冒用旧 Bot 身份（固定使用真实来源 `hermes-assistant`）；
 * - 严禁通过命令行参数传入需求明文（硬拒 `--requirement` 等参数，仅支持 `--stdin` 或受限 `--input-file`），且响应与错误日志绝不回显需求明文或凭据；
 * - 优先走 Paseo 官方本地 Daemon 插件 RPC（`paseo-rpc-client/node`），可选显式 `--transport claim-bridge` 走原子文件信箱。
 */
import crypto from "node:crypto";
import { constants as fsConstants, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PLUGIN_ID = "paseo-multi-repo";
const RPC_PLAN_METHOD = "multi_repo.assistant_plan_workspace";
const RPC_QUERY_METHOD = "multi_repo.assistant_query_workspace";
const RPC_STANDARDS_METHOD = "multi_repo.assistant_get_repo_standards";
const RPC_MANAGE_METHOD = "multi_repo.assistant_manage_project";
const SUB_WATCH_EVENTS_METHOD = "multi_repo.assistant_watch_events";
const SOURCE_KIND = "hermes-assistant";
const CLAIM_BRIDGE_ENV_VAR = "PASEO_MULTI_REPO_CLAIM_BRIDGE_DIR";
const DEFAULT_LOOPBACK_LISTEN = "127.0.0.1:6767";
const DEFAULT_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 120;
const MAX_INPUT_BYTES = 65_536;
const MAX_REQUIREMENT_CHARS = 20_000;
const MAX_TITLE_CHARS = 120;
const BOOT_INSTANT_TOLERANCE_MS = 5_000;
const WINDOWS_NAMED_PIPE_PREFIX = "\\\\.\\pipe\\";
const TASK_KEY_REGEX = /^[A-Za-z0-9:._-]{4,128}$/;

const FORBIDDEN_ARGV_FLAGS = new Set([
  "--requirement",
  "--requirement-text",
  "--prompt",
  "--body",
  "--text",
]);

function redactOutputText(raw) {
  const str = typeof raw === "string" ? raw : String(raw ?? "");
  return str
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}\b/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|awt_[A-Za-z0-9._~+/=-]{4,})\b/g, "[REDACTED]")
    .replace(/(\b(?:token|password|api[_-]?key|cookie|secret)\s*[=:]\s*)([^\s,;'"`]+)/gi, "$1[REDACTED]")
    .replace(/(^|[^A-Za-z0-9_])(\/(?:Users|home)\/)[^/\\:\s"'`,;)\]]+/g, "$1$2[REDACTED]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 600);
}

function writeJson(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function fail(errorCode, errorMessage, opts = {}) {
  const exitCode = opts.exitCode ?? 1;
  writeJson({
    ok: false,
    errorCode,
    errorMessage: redactOutputText(errorMessage) || errorCode,
    retryable: Boolean(opts.retryable),
    ...(opts.hint ? { hint: redactOutputText(opts.hint) } : {}),
  });
  process.exit(exitCode);
}

function printHelp() {
  process.stdout.write(
    [
      "Usage:",
      "  node assistant-multi-repo-route.mjs plan      (--stdin | --input-file <path>) [--led-mode assistant_led|project_led] [options]",
      "  node assistant-multi-repo-route.mjs query     (--stdin | --input-file <path> | --task-key <key> | --workspace-id <id>) [options]",
      "  node assistant-multi-repo-route.mjs standards (--stdin | --input-file <path> | --task-key <key> | --workspace-id <id>) [--repo-alias <alias>] [--include-excerpts] [options]",
      "  node assistant-multi-repo-route.mjs manage    (--stdin | --input-file <path>) [options]",
      "  node assistant-multi-repo-route.mjs watch     [--task-key <key> | --workspace-id <id>] [--since-seq <n>] [options]",
      "",
      "Security Rules:",
      "  - NEVER pass requirement text via CLI argv (--requirement is rejected with ERR_SECRET_IN_ARGV).",
      "  - Always pass requirement payload via --stdin or a mode-0600 JSON --input-file (optional --delete-input-file).",
      "",
      "Options:",
      "  --transport <rpc|claim-bridge>  Channel to use (default: rpc; no silent fallback on unknown receipt)",
      "  --stdin                         Read JSON input payload from stdin (<=64KB)",
      "  --input-file <path>             Read JSON input payload from regular non-symlink file (<=64KB)",
      "  --delete-input-file             Unlink --input-file immediately after reading",
      "  --task-key <key>                (query) Stable task idempotency key (4..128 safe chars)",
      "  --workspace-id <id>             (query) Multi-repo workspace ID",
      "  --host-id <id>                  Override hostId (else PASEO_HOST_ID or $PASEO_HOME/paseo.pid serverId)",
      "  --session-id <id>               Override assistantSessionId (else PASEO_AGENT_ID / HERMES_PASEO_AGENT_ID)",
      "  --paseo-home <dir>              Override PASEO_HOME (default ~/.paseo)",
      "  --timeout-ms <ms>               Request/watch timeout in ms (1000..120000, default 15000)",
      "  --max-events <n>                (watch) Stop and release cleanly after receiving N unique events",
      "  --dry-run                       Validate inputs and target without sending request",
      "  -h, --help                      Show help",
    ].join("\n") + "\n",
  );
}

function parseCliArgs(argv) {
  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    return { help: true };
  }

  for (const token of argv) {
    const flagName = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    if (FORBIDDEN_ARGV_FLAGS.has(flagName)) {
      fail(
        "ERR_SECRET_IN_ARGV",
        "禁止通过命令行参数传递需求明文，请改用 --stdin 或受限 --input-file",
        { exitCode: 2, retryable: false, hint: "通过 stdin 管道或 0600 临时文件传入 JSON 载荷" },
      );
    }
  }

  const command = argv[0];
  if (
    command !== "plan" &&
    command !== "query" &&
    command !== "standards" &&
    command !== "manage" &&
    command !== "watch"
  ) {
    fail(
      "INVALID_COMMAND",
      `不支持的子命令: ${command}（仅支持 plan / query / standards / manage / watch）`,
      { exitCode: 2 },
    );
  }

  const parsed = {
    help: false,
    command,
    transport: "rpc",
    useStdin: false,
    inputFile: "",
    deleteInputFile: false,
    taskKey: "",
    workspaceId: "",
    hostId: "",
    sessionId: "",
    paseoHome: "",
    ledMode: "",
    repoAlias: "",
    expectedDigest: "",
    includeExcerpts: false,
    sinceSeq: 0,
    maxEvents: 0,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    dryRun: false,
  };

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        fail("INVALID_ARGS", `参数 ${arg} 缺少取值`, { exitCode: 2 });
      }
      i += 1;
      return String(argv[i] ?? "").trim();
    };

    switch (arg) {
      case "--transport":
        parsed.transport = next();
        break;
      case "--stdin":
        parsed.useStdin = true;
        break;
      case "--input-file":
        parsed.inputFile = next();
        break;
      case "--delete-input-file":
        parsed.deleteInputFile = true;
        break;
      case "--task-key":
        parsed.taskKey = next();
        break;
      case "--workspace-id":
        parsed.workspaceId = next();
        break;
      case "--host-id":
        parsed.hostId = next();
        break;
      case "--session-id":
        parsed.sessionId = next();
        break;
      case "--paseo-home":
        parsed.paseoHome = next();
        break;
      case "--led-mode": {
        const mode = next();
        if (mode !== "assistant_led" && mode !== "project_led") {
          fail("INVALID_ARGS", "--led-mode 仅支持 assistant_led 或 project_led", { exitCode: 2 });
        }
        parsed.ledMode = mode;
        break;
      }
      case "--repo-alias":
        parsed.repoAlias = next();
        break;
      case "--expected-digest":
        parsed.expectedDigest = next();
        break;
      case "--include-excerpts":
        parsed.includeExcerpts = true;
        break;
      case "--since-seq": {
        const rawSeq = Number(next());
        if (!Number.isInteger(rawSeq) || rawSeq < 0) {
          fail("INVALID_ARGS", "--since-seq 必须为非负整数", { exitCode: 2 });
        }
        parsed.sinceSeq = rawSeq;
        break;
      }
      case "--max-events": {
        const rawMax = Number(next());
        if (!Number.isInteger(rawMax) || rawMax < 1 || rawMax > 10_000) {
          fail("INVALID_ARGS", "--max-events 必须为 1..10000 之间的正整数", { exitCode: 2 });
        }
        parsed.maxEvents = rawMax;
        break;
      }
      case "--timeout-ms": {
        const rawTimeout = Number(next());
        if (!Number.isFinite(rawTimeout) || rawTimeout < 1_000 || rawTimeout > 120_000) {
          fail("INVALID_ARGS", "--timeout-ms 必须在 1000..120000 之间", { exitCode: 2 });
        }
        parsed.timeoutMs = Math.trunc(rawTimeout);
        break;
      }
      case "--dry-run":
        parsed.dryRun = true;
        break;
      default:
        fail("INVALID_ARGS", `不支持的参数: ${arg}`, { exitCode: 2 });
    }
  }

  if (parsed.transport !== "rpc" && parsed.transport !== "claim-bridge") {
    fail("INVALID_ARGS", "--transport 仅支持 rpc 或 claim-bridge", { exitCode: 2 });
  }
  if (parsed.useStdin && parsed.inputFile) {
    fail("INVALID_ARGS", "--stdin 与 --input-file 不可同时指定", { exitCode: 2 });
  }
  if ((parsed.command === "plan" || parsed.command === "manage") && !parsed.useStdin && !parsed.inputFile) {
    fail("INVALID_ARGS", `${parsed.command} 子命令必须使用 --stdin 或 --input-file 传入 JSON 载荷`, { exitCode: 2 });
  }
  if (parsed.command === "watch" && parsed.transport !== "rpc") {
    fail("INVALID_ARGS", "watch 订阅仅支持官方 --transport rpc 通道", { exitCode: 2 });
  }
  return parsed;
}

function expandHome(rawPath) {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return "";
  if (trimmed === "~") return path.resolve(os.homedir());
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function resolvePaseoHome(explicit) {
  if (explicit) return expandHome(explicit);
  if (process.env.PASEO_HOME?.trim()) return expandHome(process.env.PASEO_HOME);
  return path.join(os.homedir(), ".paseo");
}

function resolveBridgeRoot(paseoHome) {
  const envDir = process.env[CLAIM_BRIDGE_ENV_VAR]?.trim();
  if (envDir) return expandHome(envDir);
  return path.join(paseoHome, "plugin-data", PLUGIN_ID, "claim-bridge");
}

async function readStdinBounded(maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      fail("INPUT_TOO_LARGE", `标准输入超过 ${maxBytes} 字节上限`, { exitCode: 2 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function readRegularFileBounded(filePath, maxBytes, deleteAfterRead) {
  const resolved = expandHome(filePath);
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle = null;
  try {
    handle = await fs.open(resolved, flags);
    const st = await handle.stat();
    if (!st.isFile()) {
      fail("INVALID_INPUT_FILE", "输入路径必须为普通文件且不能是符号链接", { exitCode: 2 });
    }
    if (st.size > maxBytes) {
      fail("INPUT_TOO_LARGE", `输入文件超过 ${maxBytes} 字节上限`, { exitCode: 2 });
    }
    const buf = await handle.readFile();
    if (buf.length > maxBytes) {
      fail("INPUT_TOO_LARGE", `输入文件超过 ${maxBytes} 字节上限`, { exitCode: 2 });
    }
    return buf.toString("utf8");
  } catch (err) {
    if (err?.code === "ELOOP") {
      fail("INVALID_INPUT_FILE", "拒绝读取符号链接输入文件", { exitCode: 2 });
    }
    fail("INPUT_READ_FAILED", `读取输入文件失败 (${err?.code ?? "IO_ERROR"})`, { exitCode: 2 });
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
    if (deleteAfterRead) {
      await fs.unlink(resolved).catch(() => {});
    }
  }
}

async function readOptionalJsonObject(filePath) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function resolveDefaultHostId(paseoHome) {
  const fromEnv = process.env.PASEO_HOST_ID?.trim();
  if (fromEnv) return fromEnv;
  const pidLock = await readOptionalJsonObject(path.join(paseoHome, "paseo.pid"));
  if (typeof pidLock?.serverId === "string" && pidLock.serverId.trim()) {
    return pidLock.serverId.trim();
  }
  return "";
}

function resolveDefaultSessionId() {
  return (
    process.env.PASEO_AGENT_ID?.trim() ||
    process.env.HERMES_PASEO_AGENT_ID?.trim() ||
    ""
  );
}

function resolveDefaultWorkspaceId() {
  return process.env.PASEO_WORKSPACE_ID?.trim() || "";
}

function parseLoopbackListenTarget(raw) {
  const trimmed =
    String(raw ?? "")
      .split(",")
      .map((x) => x.trim())
      .find((x) => /^(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1?\]):\d{1,5}$/i.test(x)) ?? "";
  if (!trimmed || /[\s/@?#]/.test(trimmed) || trimmed.includes("://")) {
    throw new Error("拒绝非回环地址的本地 Daemon 目标");
  }
  let host;
  let portStr;
  const ipv6Match = trimmed.match(/^\[([^\]]+)\]:(\d{1,5})$/);
  if (ipv6Match) {
    host = ipv6Match[1].toLowerCase();
    portStr = ipv6Match[2];
    if (host !== "::1" && host !== "::") {
      throw new Error("拒绝非回环 IPv6 地址的本地 Daemon 目标");
    }
    host = "[::1]";
  } else {
    const colonIdx = trimmed.lastIndexOf(":");
    if (colonIdx <= 0 || trimmed.indexOf(":") !== colonIdx) {
      throw new Error("本地 Daemon 目标缺少合法端口");
    }
    host = trimmed.slice(0, colonIdx).toLowerCase();
    portStr = trimmed.slice(colonIdx + 1);
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "0.0.0.0") {
      throw new Error("拒绝非回环主机的本地 Daemon 目标");
    }
    host = "127.0.0.1";
  }
  const port = Number.parseInt(portStr, 10);
  if (!/^\d{1,5}$/.test(portStr) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("本地 Daemon 目标端口超出合法范围");
  }
  return `${host}:${port}`;
}

function parseOwnerEndpointTarget(raw) {
  if (typeof raw !== "string" || !raw || /[\s\x00-\x1f\x7f?#]/.test(raw)) {
    throw new Error("拒绝非法的本地 ownerEndpoint 目标");
  }
  let candidate = raw;
  let explicitScheme = null;
  if (candidate.startsWith("unix://")) {
    explicitScheme = "unix";
    candidate = candidate.slice("unix://".length);
  } else if (candidate.startsWith("pipe://")) {
    explicitScheme = "pipe";
    candidate = candidate.slice("pipe://".length);
  } else if (candidate.includes("://")) {
    throw new Error("拒绝远程或非 IPC 协议的 ownerEndpoint 目标");
  }
  if (!candidate || candidate.includes("://")) {
    throw new Error("拒绝非法的本地 ownerEndpoint 目标");
  }
  if (explicitScheme !== "unix" && candidate.startsWith(WINDOWS_NAMED_PIPE_PREFIX)) {
    const pipeName = candidate.slice(WINDOWS_NAMED_PIPE_PREFIX.length);
    if (!pipeName || /[/:]/.test(pipeName)) {
      throw new Error("拒绝非法的 Windows named pipe ownerEndpoint");
    }
    const segments = pipeName.split("\\");
    if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
      throw new Error("拒绝包含路径穿越的 Windows named pipe ownerEndpoint");
    }
    return `pipe://${candidate}`;
  }
  if (explicitScheme === "pipe") {
    throw new Error("拒绝非本机 Windows named pipe 的 ownerEndpoint 目标");
  }
  if (!candidate.startsWith("/") || candidate.startsWith("//") || candidate.endsWith("/") || candidate.includes("\\")) {
    throw new Error("拒绝非本机绝对路径的 Unix socket ownerEndpoint");
  }
  const segments = candidate.slice(1).split("/");
  if (segments.length === 0 || segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new Error("拒绝包含路径穿越或空片段的 Unix socket ownerEndpoint");
  }
  return `unix://${candidate}`;
}

let cachedBootId;
function currentBootId() {
  if (cachedBootId === undefined) {
    try {
      cachedBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
    } catch {
      cachedBootId = null;
    }
  }
  return cachedBootId;
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function isValidWorkerStamp(lock, workerRecord) {
  if (typeof workerRecord.startedAt !== "string") return false;
  const workerStartedMs = Date.parse(workerRecord.startedAt);
  if (!Number.isFinite(workerStartedMs)) return false;
  if (typeof lock.bootId === "string" && lock.bootId.length > 0 && workerRecord.bootId !== lock.bootId) {
    return false;
  }
  const thisBoot = currentBootId();
  if (typeof workerRecord.bootId === "string" && workerRecord.bootId.length > 0 && thisBoot) {
    if (workerRecord.bootId !== thisBoot) return false;
  } else if (workerStartedMs < Date.now() - os.uptime() * 1000 - BOOT_INSTANT_TOLERANCE_MS) {
    return false;
  }
  if (typeof lock.startedAt === "string") {
    const lockStartedMs = Date.parse(lock.startedAt);
    if (Number.isFinite(lockStartedMs) && workerStartedMs < lockStartedMs) return false;
  }
  return true;
}

export async function resolveLocalDaemonTarget(paseoHome) {
  const lock = await readOptionalJsonObject(path.join(paseoHome, "paseo.pid"));
  if (lock) {
    if (Object.hasOwn(lock, "ownerEndpoint") && lock.ownerEndpoint !== undefined) {
      if (typeof lock.ownerEndpoint !== "string") {
        throw new Error("拒绝非字符串的本地 ownerEndpoint 目标");
      }
      return parseOwnerEndpointTarget(lock.ownerEndpoint);
    }
    const hasPid = typeof lock.pid === "number" && Number.isSafeInteger(lock.pid) && lock.pid > 0;
    const hasServerId = typeof lock.serverId === "string" && lock.serverId.trim().length > 0;
    let hasValidListen = false;
    if (typeof lock.listen === "string" && lock.listen.trim().length > 0) {
      try {
        parseLoopbackListenTarget(lock.listen);
        hasValidListen = true;
      } catch {
        hasValidListen = false;
      }
    }
    if (hasPid && hasServerId && hasValidListen) {
      const workerRecord = await readOptionalJsonObject(path.join(paseoHome, "worker-owner-endpoint.json"));
      if (
        workerRecord &&
        workerRecord.supervisorPid === lock.pid &&
        workerRecord.serverId === lock.serverId &&
        typeof workerRecord.pid === "number" &&
        Number.isSafeInteger(workerRecord.pid) &&
        workerRecord.pid > 0 &&
        isValidWorkerStamp(lock, workerRecord) &&
        isProcessAlive(workerRecord.pid) &&
        typeof workerRecord.ownerEndpoint === "string"
      ) {
        return parseOwnerEndpointTarget(workerRecord.ownerEndpoint);
      }
    }
  }

  const config = await readOptionalJsonObject(path.join(paseoHome, "config.json"));
  const rawListen =
    typeof config?.daemon?.listen === "string" && config.daemon.listen.trim()
      ? config.daemon.listen.trim()
      : DEFAULT_LOOPBACK_LISTEN;
  return parseLoopbackListenTarget(rawListen);
}

async function verifyOrEnsureSafeDir(dir, createIfMissing) {
  try {
    const st = await fs.lstat(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      fail("BRIDGE_UNSAFE_PATH", "信箱目录非普通目录或为符号链接", { exitCode: 2 });
    }
    if (createIfMissing) {
      await fs.chmod(dir, 0o700);
    }
    return { exists: true };
  } catch (err) {
    if (err?.code !== "ENOENT") {
      fail("BRIDGE_IO_ERROR", `检查信箱目录失败 (${err?.code ?? "IO_ERROR"})`, { exitCode: 2 });
    }
    if (!createIfMissing) return { exists: false };
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const created = await fs.lstat(dir);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      fail("BRIDGE_UNSAFE_PATH", "创建后的信箱目录异常", { exitCode: 2 });
    }
    await fs.chmod(dir, 0o700);
    return { exists: true };
  }
}

/**
 * 解析受支持的 `paseo-rpc-client/node` 备用绝对路径（严格按包 `exports["./node"]` 解析，默认指向 `./dist/node/index.js`）。
 * QA-DELTA ②：杜绝硬编码不存在的 `dist/node.js`；若包或入口缺失则明确返回 `null` 供上层显式报 `SDK_LOAD_FAILED`。
 */
export async function resolveFallbackRpcNodePath(pkgDir = path.resolve(import.meta.dirname, "../node_modules/paseo-rpc-client")) {
  const pkgJsonPath = path.join(pkgDir, "package.json");
  const pkg = await readOptionalJsonObject(pkgJsonPath);
  const candidates = [];
  if (pkg?.exports && typeof pkg.exports === "object") {
    const nodeExport = pkg.exports["./node"];
    if (typeof nodeExport === "string") {
      candidates.push(nodeExport);
    } else if (nodeExport && typeof nodeExport === "object") {
      for (const key of ["import", "default", "node"]) {
        if (typeof nodeExport[key] === "string") {
          candidates.push(nodeExport[key]);
        }
      }
    }
  }
  candidates.push("./dist/node/index.js");

  for (const rel of candidates) {
    const abs = path.resolve(pkgDir, rel);
    const relativeToPkg = path.relative(pkgDir, abs);
    if (relativeToPkg.startsWith("..") || path.isAbsolute(relativeToPkg)) continue;
    try {
      const st = await fs.stat(abs);
      if (st.isFile()) return abs;
    } catch {
      // 继续尝试下一个受支持导出路径
    }
  }
  return null;
}

export async function loadPaseoRpcNodeModule(options = {}) {
  if (!options.forceFallback) {
    try {
      const mod = await import("paseo-rpc-client/node");
      if (typeof mod?.createHostClient === "function") {
        return mod;
      }
    } catch {
      // 回退到包 exports["./node"] 真实入口（./dist/node/index.js）
    }
  }
  const fallbackPath = await resolveFallbackRpcNodePath(options.pkgDir);
  if (!fallbackPath) {
    const err = new Error("无法加载 paseo-rpc-client/node：包导出与 ./dist/node/index.js 均不可用");
    err.code = "SDK_LOAD_FAILED";
    throw err;
  }
  try {
    const mod = await import(pathToFileURL(fallbackPath).href);
    if (typeof mod?.createHostClient !== "function") {
      const err = new Error("paseo-rpc-client/node 缺少受支持的 createHostClient 导出");
      err.code = "SDK_LOAD_FAILED";
      throw err;
    }
    return mod;
  } catch (cause) {
    const err = new Error(
      `加载 paseo-rpc-client/node 失败 (${cause instanceof Error ? cause.message : String(cause)})`,
    );
    err.code = "SDK_LOAD_FAILED";
    throw err;
  }
}

async function invokeViaDaemonRpc(paseoHome, method, payload, timeoutMs) {
  const target = await resolveLocalDaemonTarget(paseoHome);
  let createHostClient;
  try {
    ({ createHostClient } = await loadPaseoRpcNodeModule());
  } catch (err) {
    fail("SDK_LOAD_FAILED", err instanceof Error ? err.message : "加载 paseo-rpc-client/node 失败", {
      exitCode: 4,
      retryable: false,
      hint: "请确认 paseo-multi-repo/node_modules/paseo-rpc-client 依赖已完整安装（exports['./node'] -> ./dist/node/index.js）",
    });
  }
  const password = process.env.PASEO_PASSWORD?.trim() || undefined;
  const client = createHostClient(target, {
    clientId: `hermes-assistant-route-${crypto.randomBytes(4).toString("hex")}`,
    clientType: "cli",
    ...(password ? { password } : {}),
    capabilities: { projectless_workspaces: true },
    connectTimeoutMs: Math.min(timeoutMs, 10_000),
    reconnect: { enabled: false },
  });

  let timer = null;
  let timedOut = false;
  try {
    const rpcPromise = (async () => {
      await client.connect();
      return await client.invokePluginRpc(PLUGIN_ID, method, payload);
    })();
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("RPC_TIMEOUT"));
      }, timeoutMs);
    });
    const result = await Promise.race([rpcPromise, timeoutPromise]);
    return { target, result };
  } catch (err) {
    if (timedOut) {
      fail(
        "TIMEOUT_UNKNOWN_RECEIPT",
        `${timeoutMs}ms 内未收到 RPC 回执（服务端可能已完成创建）`,
        {
          exitCode: 3,
          retryable: true,
          hint: "请使用相同 taskKey 调用 query 核实，再决定是否原样重试，严禁换新 taskKey 或回退散仓",
        },
      );
    }
    const rawMsg = err instanceof Error ? err.message : String(err ?? "RPC 调用失败");
    const isRpcUnavailable =
      /Plugin is not available: paseo-multi-repo|does not contribute RPC|Unknown RPC method|Plugin service is unavailable/i.test(
        rawMsg,
      );
    if (isRpcUnavailable) {
      fail("PLUGIN_RPC_UNAVAILABLE", rawMsg, {
        exitCode: 4,
        retryable: false,
        hint: "确认 paseo-multi-repo 插件已安装并重载至支持 assistant_plan_workspace 的版本，或显式使用 --transport claim-bridge",
      });
    }
    const isConnErr = /ECONNREFUSED|ECONNRESET|ENOENT|socket hang up|connect/i.test(rawMsg);
    fail(isConnErr ? "DAEMON_CONNECT_FAILED" : "RPC_ERROR", rawMsg, {
      exitCode: isConnErr ? 4 : 2,
      retryable: isConnErr,
    });
  } finally {
    if (timer) clearTimeout(timer);
    await Promise.resolve(client.close()).catch(() => {});
  }
}

async function invokeViaClaimBridge(paseoHome, action, payload, timeoutMs) {
  const bridgeRoot = resolveBridgeRoot(paseoHome);
  const reqDir = path.join(bridgeRoot, "requests");
  const resDir = path.join(bridgeRoot, "responses");

  await verifyOrEnsureSafeDir(bridgeRoot, true);
  await verifyOrEnsureSafeDir(reqDir, true);
  await verifyOrEnsureSafeDir(resDir, true);

  const requestId = crypto.randomBytes(12).toString("hex");
  const now = Date.now();
  const envelope = {
    version: 1,
    action,
    requestId,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + Math.max(timeoutMs + 15_000, 30_000)).toISOString(),
    callerPlugin: SOURCE_KIND,
    input: payload,
  };

  const tmpPath = path.join(reqDir, `.tmp-${requestId}.json`);
  const reqPath = path.join(reqDir, `req-${requestId}.json`);
  const resPath = path.join(resDir, `res-${requestId}.json`);

  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);

  const fh = await fs.open(tmpPath, openFlags, 0o600);
  try {
    await fh.writeFile(JSON.stringify(envelope), "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmpPath, reqPath);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = await fs.lstat(resPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        const raw = await fs.readFile(resPath, "utf8");
        await fs.unlink(resPath).catch(() => {});
        const parsed = JSON.parse(raw);
        if (parsed?.ok) {
          return { result: parsed.result };
        }
        fail(
          typeof parsed?.errorCode === "string" ? parsed.errorCode : "EXECUTION_FAILED",
          typeof parsed?.errorMessage === "string" ? parsed.errorMessage : "信箱桥接执行失败",
          {
            exitCode: 2,
            retryable: parsed?.errorCode === "PASEO_NOT_READY",
            hint:
              parsed?.errorCode === "PASEO_NOT_READY"
                ? "请优先改用官方 --transport rpc 通道，或打开 Paseo 客户端预热插件后原样重试"
                : undefined,
          },
        );
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        fail("RESPONSE_READ_ERROR", `读取响应文件失败 (${err?.code ?? "IO_ERROR"})`, { exitCode: 2 });
      }
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  // 若请求尚未被消费则尝试撤回；若已被抢占（ENOENT）说明服务端可能已创建，回执未知！
  let stillQueued = false;
  try {
    await fs.unlink(reqPath);
    stillQueued = true;
  } catch {
    stillQueued = false;
  }

  fail(
    stillQueued ? "TIMEOUT_NOT_CONSUMED" : "TIMEOUT_UNKNOWN_RECEIPT",
    stillQueued
      ? `${timeoutMs}ms 内请求未被消费，请确认 paseo-multi-repo 插件正在运行`
      : `${timeoutMs}ms 内未收到回执（请求已被消费，服务端可能已完成创建）`,
    {
      exitCode: 3,
      retryable: true,
      hint: "请使用相同 taskKey 执行 query 核实状态，严禁更换 taskKey 或回退散仓",
    },
  );
}

async function buildPlanPayload(rawObj, cli, paseoHome) {
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
    fail("INVALID_INPUT", "plan 输入必须为 JSON 对象", { exitCode: 2 });
  }
  const requirementText = typeof rawObj.requirementText === "string" ? rawObj.requirementText.trim() : "";
  if (!requirementText) {
    fail("INVALID_INPUT", "缺少必填字段 requirementText", { exitCode: 2 });
  }
  if (requirementText.length > MAX_REQUIREMENT_CHARS) {
    fail("INVALID_INPUT", `requirementText 超过 ${MAX_REQUIREMENT_CHARS} 字符上限`, { exitCode: 2 });
  }

  const rawOrigin = rawObj.origin && typeof rawObj.origin === "object" ? rawObj.origin : {};
  const sourceKind = typeof rawOrigin.sourceKind === "string" && rawOrigin.sourceKind.trim()
    ? rawOrigin.sourceKind.trim()
    : SOURCE_KIND;
  if (sourceKind !== SOURCE_KIND) {
    fail("INVALID_CALLER", `origin.sourceKind 必须为 ${SOURCE_KIND}，严禁冒用其他身份`, { exitCode: 2 });
  }

  const hostId =
    cli.hostId ||
    (typeof rawOrigin.hostId === "string" ? rawOrigin.hostId.trim() : "") ||
    (await resolveDefaultHostId(paseoHome));
  if (!hostId) {
    fail("INVALID_INPUT", "缺少可靠 hostId（请传入 origin.hostId、--host-id、PASEO_HOST_ID 或确认 $PASEO_HOME/paseo.pid 可读）", {
      exitCode: 2,
    });
  }

  const assistantSessionId =
    cli.sessionId ||
    (typeof rawOrigin.assistantSessionId === "string" ? rawOrigin.assistantSessionId.trim() : "") ||
    resolveDefaultSessionId();
  if (!assistantSessionId) {
    fail("INVALID_INPUT", "缺少可靠 assistantSessionId（请传入 origin.assistantSessionId、--session-id 或 PASEO_AGENT_ID）", {
      exitCode: 2,
    });
  }

  const taskKey =
    cli.taskKey ||
    (typeof rawOrigin.taskKey === "string" ? rawOrigin.taskKey.trim() : "");
  if (!taskKey || !TASK_KEY_REGEX.test(taskKey)) {
    fail("INVALID_INPUT", "缺少合法 origin.taskKey（4..128 位字母/数字/:/./_/-，严禁凭标题合并）", {
      exitCode: 2,
    });
  }

  const assistantWorkspaceId =
    (typeof rawOrigin.assistantWorkspaceId === "string" ? rawOrigin.assistantWorkspaceId.trim() : "") ||
    resolveDefaultWorkspaceId() ||
    undefined;

  const payload = {
    requirementText,
    ...(cli.ledMode || rawObj.ledMode ? { ledMode: cli.ledMode || rawObj.ledMode } : {}),
    origin: {
      sourceKind: SOURCE_KIND,
      hostId,
      assistantSessionId,
      ...(assistantWorkspaceId ? { assistantWorkspaceId } : {}),
      taskKey,
      ...(typeof rawOrigin.parentTurnId === "string" && rawOrigin.parentTurnId.trim()
        ? { parentTurnId: rawOrigin.parentTurnId.trim() }
        : {}),
      ...(cli.ledMode || rawOrigin.ledMode ? { ledMode: cli.ledMode || rawOrigin.ledMode } : {}),
    },
  };

  if (typeof rawObj.title === "string" && rawObj.title.trim()) {
    if (rawObj.title.trim().length > MAX_TITLE_CHARS) {
      fail("INVALID_INPUT", `title 超过 ${MAX_TITLE_CHARS} 字符上限`, { exitCode: 2 });
    }
    payload.title = rawObj.title.trim();
  }
  for (const key of [
    "slug",
    "plannerProfileIdOverride",
    "externalIssueId",
    "externalIssueIdentifier",
    "externalProjectAlias",
    "mapSnapshotId",
  ]) {
    if (typeof rawObj[key] === "string" && rawObj[key].trim()) {
      payload[key] = rawObj[key].trim();
    }
  }
  if (Array.isArray(rawObj.releaseOrder)) payload.releaseOrder = rawObj.releaseOrder;
  if (rawObj.seedContext && typeof rawObj.seedContext === "object") payload.seedContext = rawObj.seedContext;

  return payload;
}

async function buildQueryPayload(rawObj, cli, paseoHome) {
  const source = rawObj && typeof rawObj === "object" && !Array.isArray(rawObj) ? rawObj : {};
  const sourceKind =
    typeof source.sourceKind === "string" && source.sourceKind.trim() ? source.sourceKind.trim() : SOURCE_KIND;
  if (sourceKind !== SOURCE_KIND) {
    fail("INVALID_CALLER", `sourceKind 必须为 ${SOURCE_KIND}`, { exitCode: 2 });
  }
  const hostId =
    cli.hostId ||
    (typeof source.hostId === "string" ? source.hostId.trim() : "") ||
    (await resolveDefaultHostId(paseoHome));
  if (!hostId) {
    fail("INVALID_INPUT", "缺少可靠 hostId（请传入 --host-id、PASEO_HOST_ID 或确认 $PASEO_HOME/paseo.pid 可读）", {
      exitCode: 2,
    });
  }
  const assistantSessionId =
    cli.sessionId ||
    (typeof source.assistantSessionId === "string" ? source.assistantSessionId.trim() : "") ||
    resolveDefaultSessionId();
  if (!assistantSessionId) {
    fail("INVALID_INPUT", "缺少可靠 assistantSessionId（请传入 --session-id 或 PASEO_AGENT_ID）", {
      exitCode: 2,
    });
  }
  const taskKey = cli.taskKey || (typeof source.taskKey === "string" ? source.taskKey.trim() : "");
  const workspaceId = cli.workspaceId || (typeof source.workspaceId === "string" ? source.workspaceId.trim() : "");
  if (!taskKey && !workspaceId) {
    fail("INVALID_INPUT", "query 必须提供 --task-key 或 --workspace-id，禁止无条件扫描全部工作区", {
      exitCode: 2,
    });
  }
  if (taskKey && !TASK_KEY_REGEX.test(taskKey)) {
    fail("INVALID_INPUT", "taskKey 格式非法（需 4..128 位安全字符）", { exitCode: 2 });
  }
  const assistantWorkspaceId =
    (typeof source.assistantWorkspaceId === "string" ? source.assistantWorkspaceId.trim() : "") ||
    resolveDefaultWorkspaceId() ||
    undefined;
  return {
    sourceKind: SOURCE_KIND,
    hostId,
    assistantSessionId,
    ...(assistantWorkspaceId ? { assistantWorkspaceId } : {}),
    ...(taskKey ? { taskKey } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  };
}

async function buildStandardsPayload(rawObj, cli, paseoHome) {
  const base = await buildQueryPayload(rawObj, cli, paseoHome);
  const src = rawObj && typeof rawObj === "object" && !Array.isArray(rawObj) ? rawObj : {};
  const repoAlias = cli.repoAlias || (typeof src.repoAlias === "string" ? src.repoAlias.trim() : "");
  const expectedDigest =
    cli.expectedDigest || (typeof src.expectedDigest === "string" ? src.expectedDigest.trim() : "");
  const includeExcerpts = cli.includeExcerpts || src.includeExcerpts === true;
  if (includeExcerpts && !repoAlias) {
    fail("INVALID_INPUT", "--include-excerpts 仅允许针对单个 --repo-alias 按需取回，禁止全局灌入多仓全文", {
      exitCode: 2,
    });
  }
  return {
    ...base,
    ...(repoAlias ? { repoAlias } : {}),
    ...(expectedDigest ? { expectedDigest } : {}),
    includeExcerpts,
    refresh: src.refresh !== false,
  };
}

async function buildManagePayload(rawObj, cli, paseoHome) {
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
    fail("INVALID_INPUT", "manage 输入必须为 JSON 对象", { exitCode: 2 });
  }
  const base = await buildQueryPayload(rawObj, cli, paseoHome);
  return {
    ...rawObj,
    ...base,
  };
}

async function buildWatchPayload(rawObj, cli, paseoHome) {
  const src = rawObj && typeof rawObj === "object" && !Array.isArray(rawObj) ? rawObj : {};
  const hostId =
    cli.hostId ||
    (typeof src.hostId === "string" ? src.hostId.trim() : "") ||
    (await resolveDefaultHostId(paseoHome));
  if (!hostId) {
    fail("INVALID_INPUT", "缺少可靠 hostId", { exitCode: 2 });
  }
  const assistantSessionId =
    cli.sessionId ||
    (typeof src.assistantSessionId === "string" ? src.assistantSessionId.trim() : "") ||
    resolveDefaultSessionId();
  if (!assistantSessionId) {
    fail("INVALID_INPUT", "缺少可靠 assistantSessionId", { exitCode: 2 });
  }
  const taskKey = cli.taskKey || (typeof src.taskKey === "string" ? src.taskKey.trim() : "");
  const workspaceId = cli.workspaceId || (typeof src.workspaceId === "string" ? src.workspaceId.trim() : "");
  const sinceSeq = cli.sinceSeq || (typeof src.sinceSeq === "number" ? src.sinceSeq : 0);
  const assistantWorkspaceId =
    (typeof src.assistantWorkspaceId === "string" ? src.assistantWorkspaceId.trim() : "") ||
    resolveDefaultWorkspaceId() ||
    undefined;
  return {
    sourceKind: SOURCE_KIND,
    hostId,
    assistantSessionId,
    ...(assistantWorkspaceId ? { assistantWorkspaceId } : {}),
    ...(taskKey ? { taskKey } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    sinceSeq,
  };
}

function computeWatchEventDedupKey(event) {
  if (!event || typeof event !== "object") return null;
  if (typeof event.eventId === "string" && event.eventId.trim()) {
    return `id:${event.eventId.trim()}`;
  }
  if (typeof event.workspaceId === "string" && event.workspaceId.trim() && typeof event.seq === "number") {
    return `ws:${event.workspaceId.trim()}:${event.seq}`;
  }
  return null;
}

/**
 * 通过锁定版本真实 `paseo-rpc-client/node` 的 `observePluginRpc` 订阅个人助理事件流：
 * - 首次连接建立原生插件订阅并消费回放 + 实时事件；
 * - 断线后自动重连并以最新 `sinceSeq`（单工作区/单 taskKey 精确推进；跨工作区保持基线防漏）重新订阅补回丢失增量；
 * - 按 `eventId` / `(workspaceId, seq)` 严格去重，确保断线回放重叠时零重复；
 * - 有界退出（`timeoutMs` / `maxEvents` / `signal`）或服务端 `plugin.rpc.closed(error)` 时立即释放订阅句柄并关闭客户端。
 */
export async function watchViaDaemonRpc(paseoHome, payload, options = {}) {
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 200
      ? Math.trunc(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const maxEvents =
    typeof options.maxEvents === "number" && Number.isInteger(options.maxEvents) && options.maxEvents > 0
      ? options.maxEvents
      : 0;
  const reconnectBaseDelayMs =
    typeof options.reconnectBaseDelayMs === "number" && options.reconnectBaseDelayMs >= 20
      ? Math.trunc(options.reconnectBaseDelayMs)
      : 120;
  const reconnectMaxDelayMs =
    typeof options.reconnectMaxDelayMs === "number" && options.reconnectMaxDelayMs >= reconnectBaseDelayMs
      ? Math.trunc(options.reconnectMaxDelayMs)
      : 1_500;
  const onEvent = typeof options.onEvent === "function" ? options.onEvent : () => {};
  const loadRpcMod = typeof options.loadRpcModule === "function" ? options.loadRpcModule : loadPaseoRpcNodeModule;

  const target = await resolveLocalDaemonTarget(paseoHome);
  const { createHostClient } = await loadRpcMod();
  const password = process.env.PASEO_PASSWORD?.trim() || undefined;
  const client = createHostClient(target, {
    clientId: `hermes-assistant-watch-${crypto.randomBytes(4).toString("hex")}`,
    clientType: "cli",
    ...(password ? { password } : {}),
    capabilities: { projectless_workspaces: true },
    connectTimeoutMs: Math.min(timeoutMs, 10_000),
    livenessHeartbeat: false,
    reconnect: {
      enabled: true,
      baseDelayMs: reconnectBaseDelayMs,
      maxDelayMs: reconnectMaxDelayMs,
    },
  });

  if (typeof client.observePluginRpc !== "function") {
    await Promise.resolve(client.close?.()).catch(() => {});
    throw new Error("paseo-rpc-client 缺少受支持的 observePluginRpc 订阅接口");
  }

  const events = [];
  const seenKeys = new Set();
  const canAdvanceSinceSeq = Boolean(payload?.workspaceId || payload?.taskKey);
  let cursorSinceSeq =
    typeof payload?.sinceSeq === "number" && Number.isInteger(payload.sinceSeq) && payload.sinceSeq >= 0
      ? payload.sinceSeq
      : 0;

  let activeSub = null;
  let unsubObserver = null;
  let statusUnsub = null;
  let everConnected = false;
  let settled = false;
  let timer = null;
  let resolveDone;
  let rejectDone;
  const donePromise = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const detachCurrentSub = (releaseHandle) => {
    const prevObserver = unsubObserver;
    const prevSub = activeSub;
    unsubObserver = null;
    activeSub = null;
    try {
      prevObserver?.();
    } catch {
      // 忽略清理异常
    }
    if (releaseHandle && prevSub) {
      return Promise.resolve(prevSub.release()).catch(() => {});
    }
    return Promise.resolve();
  };

  const finish = (err) => {
    if (settled) return;
    settled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (err) rejectDone(err);
    else resolveDone(events);
  };

  const onExternalAbort = () => finish(null);
  if (options.signal) {
    if (options.signal.aborted) {
      await Promise.resolve(client.close?.()).catch(() => {});
      return events;
    }
    options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const startSubscription = () => {
    if (settled || activeSub) return null;
    const subPayload = { ...payload, sinceSeq: cursorSinceSeq };
    const sub = client.observePluginRpc(PLUGIN_ID, SUB_WATCH_EVENTS_METHOD, subPayload);
    activeSub = sub;
    unsubObserver = sub.subscribe({
      snapshot() {},
      update(message) {
        if (settled || activeSub !== sub) return;
        if (message?.type === "plugin.rpc.event") {
          const evt = message.payload?.event;
          const dedupKey = computeWatchEventDedupKey(evt);
          if (dedupKey) {
            if (seenKeys.has(dedupKey)) return;
            seenKeys.add(dedupKey);
          }
          if (canAdvanceSinceSeq && typeof evt?.seq === "number" && Number.isInteger(evt.seq) && evt.seq > cursorSinceSeq) {
            cursorSinceSeq = evt.seq;
          }
          events.push(evt);
          onEvent(evt);
          if (maxEvents > 0 && events.length >= maxEvents) {
            finish(null);
          }
          return;
        }
        if (message?.type === "plugin.rpc.closed") {
          const closeErr = typeof message.payload?.error === "string" ? message.payload.error.trim() : "";
          if (closeErr) {
            finish(new Error(closeErr));
          } else {
            finish(null);
          }
        }
      },
      error(err) {
        if (settled || activeSub !== sub) return;
        const connState = typeof client.getConnectionState === "function" ? client.getConnectionState() : null;
        // 传输层瞬时断开由 subscribeConnectionStatus 负责自动重连续订；服务端明确拒绝或在线报错立即失败退出
        if (connState?.status === "disconnected" || connState?.status === "connecting") {
          return;
        }
        finish(err instanceof Error ? err : new Error(String(err ?? "插件事件订阅失败")));
      },
    });
    return sub;
  };

  try {
    if (typeof client.subscribeConnectionStatus === "function") {
      statusUnsub = client.subscribeConnectionStatus((state) => {
        if (settled || !everConnected) return;
        if (state?.status === "disconnected") {
          // 断开瞬间主动拆除旧订阅，防止重连时 OwnedSubscriptions 用陈旧 sinceSeq 重复拉全量
          void detachCurrentSub(true);
        } else if (state?.status === "connected" && !activeSub) {
          const resumed = startSubscription();
          if (resumed) {
            void resumed.ready.catch((err) => {
              if (settled || activeSub !== resumed) return;
              const connState = typeof client.getConnectionState === "function" ? client.getConnectionState() : null;
              if (connState?.status === "connected") {
                finish(err instanceof Error ? err : new Error(String(err ?? "重连续订失败")));
              }
            });
          }
        }
      });
    }

    await client.connect();
    everConnected = true;

    timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();

    const firstSub = startSubscription();
    if (!firstSub) {
      return events;
    }
    await firstSub.ready;
    await donePromise;
    return events;
  } finally {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    options.signal?.removeEventListener("abort", onExternalAbort);
    try {
      statusUnsub?.();
    } catch {
      // 忽略清理异常
    }
    await detachCurrentSub(true);
    await Promise.resolve(client.close?.()).catch(() => {});
  }
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    printHelp();
    process.exit(0);
  }

  const paseoHome = resolvePaseoHome(cli.paseoHome);
  let rawJsonObj = null;
  if (cli.useStdin || cli.inputFile) {
    const rawText = cli.useStdin
      ? await readStdinBounded(MAX_INPUT_BYTES)
      : await readRegularFileBounded(cli.inputFile, MAX_INPUT_BYTES, cli.deleteInputFile);
    try {
      rawJsonObj = JSON.parse(rawText);
    } catch {
      fail("INVALID_JSON", "输入内容不是合法 JSON", { exitCode: 2 });
    }
  }

  let payload;
  if (cli.command === "plan") {
    payload = await buildPlanPayload(rawJsonObj, cli, paseoHome);
  } else if (cli.command === "query") {
    payload = await buildQueryPayload(rawJsonObj, cli, paseoHome);
  } else if (cli.command === "standards") {
    payload = await buildStandardsPayload(rawJsonObj, cli, paseoHome);
  } else if (cli.command === "manage") {
    payload = await buildManagePayload(rawJsonObj, cli, paseoHome);
  } else {
    payload = await buildWatchPayload(rawJsonObj, cli, paseoHome);
  }

  if (cli.dryRun) {
    // 绝不在 dry-run 输出中回显 requirementText 明文
    const redactedSummary =
      cli.command === "plan"
        ? {
            command: "plan",
            transport: cli.transport,
            requirementChars: payload.requirementText.length,
            title: payload.title,
            slug: payload.slug,
            ledMode: payload.ledMode ?? "assistant_led",
            origin: payload.origin,
          }
        : {
            command: cli.command,
            transport: cli.transport,
            payload,
          };
    const targetInfo =
      cli.transport === "rpc"
        ? { daemonTarget: await resolveLocalDaemonTarget(paseoHome) }
        : { bridgeRootExists: (await verifyOrEnsureSafeDir(resolveBridgeRoot(paseoHome), false)).exists };
    writeJson({ ok: true, dryRun: true, ...redactedSummary, targetInfo });
    process.exit(0);
  }

  if (cli.command === "watch") {
    try {
      await watchViaDaemonRpc(paseoHome, payload, {
        timeoutMs: cli.timeoutMs,
        maxEvents: cli.maxEvents,
        onEvent: (event) => {
          writeJson({ ok: true, transport: "rpc", command: "watch", event });
        },
      });
    } catch (err) {
      const code = err?.code === "SDK_LOAD_FAILED" ? "SDK_LOAD_FAILED" : "WATCH_FAILED";
      const rawMsg = err instanceof Error ? err.message : "事件订阅失败";
      const isConnErr = /ECONNREFUSED|ECONNRESET|ENOENT|socket hang up|connect/i.test(rawMsg);
      fail(code === "SDK_LOAD_FAILED" ? "SDK_LOAD_FAILED" : isConnErr ? "DAEMON_CONNECT_FAILED" : "WATCH_FAILED", rawMsg, {
        exitCode: 4,
        retryable: isConnErr,
      });
    }
    process.exit(0);
  }

  if (cli.transport === "rpc") {
    const method =
      cli.command === "plan"
        ? RPC_PLAN_METHOD
        : cli.command === "query"
          ? RPC_QUERY_METHOD
          : cli.command === "standards"
            ? RPC_STANDARDS_METHOD
            : RPC_MANAGE_METHOD;
    const { result } = await invokeViaDaemonRpc(paseoHome, method, payload, cli.timeoutMs);
    writeJson({ ok: true, transport: "rpc", command: cli.command, result });
    process.exit(0);
  }

  const { result } = await invokeViaClaimBridge(paseoHome, cli.command, payload, cli.timeoutMs);
  writeJson({ ok: true, transport: "claim-bridge", command: cli.command, result });
  process.exit(0);
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isEntrypoint) {
  await main();
}
