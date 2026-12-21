import { computeToolsUtf8Bytes } from "../../../shared/budget"; // B1a：复用 McpHub 同源 UTF-8 字节预算公式
import { isSensitiveConfigKey } from "../../core/redactor"; // B1a：探测脱敏识别敏感 env/header 键名
import { resolveMcpServerCredentials } from "./credentials"; // 连接池使用与 RPC 相同的凭据门禁
import { isSensitiveKeyValue } from "./magpie-importer"; // B1a：探测脱敏识别已知凭据前缀
import { spawn, spawnSync, type ChildProcess } from "node:child_process"; // 引入原生子进程 API 实现 POSIX 独立进程组与进程树/实例标记级回收（修复 S11）
import crypto from "node:crypto"; // 引入随机 UUID 生成无害 stdio 实例标记用于独立会话孙进程回收（修复 S11）
import { closeSync, openSync, unlinkSync } from "node:fs"; // 管理每次 stdio 启动独占的哨兵文件
import { tmpdir } from "node:os"; // 将哨兵限制在系统或隔离进程的临时目录
import { join } from "node:path"; // 拼接哨兵绝对路径
import { PassThrough, type Readable } from "node:stream"; // 引入 PassThrough 捕获脱敏 stderr
import { Client } from "@modelcontextprotocol/sdk/client/index.js"; // 引入 MCP SDK 客户端核心
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"; // 引入遗留 SSE 上游传输器
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"; // 引入 Streamable HTTP 上游传输器
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js"; // 复用 MCP SDK JSON-RPC 行帧编解码器
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"; // 引入通用 MCP 传输接口
import { type CallToolResult, type JSONRPCMessage, type Tool, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js"; // 引入工具调用结果、JSON-RPC 消息与列表变更通知 Schema
import type { Clock } from "../../core/clock"; // 引入可注入时钟
import type { ConfigStore } from "../../core/config-store"; // 引入热缓存配置存储
import type { DisposableRegistry } from "../../core/lifecycle"; // 引入统一生命周期回收表
import type { PathResolver } from "../../core/paths"; // 引入可注入路径解析器（读取白名单环境）
import type { Redactor } from "../../core/redactor"; // 引入统一脱敏器
import type { SecretsVault } from "../../core/secrets-vault"; // 引入凭据库按需解密敏感 env/headers
import type { McpMetadataCache } from "./cache"; // 引入持久化工具元数据缓存
import {
  buildQualifiedToolName, // B1a：与 EndpointAuthorizer 同源构造聚合工具名估算 UTF-8 字节
  DEFAULT_MCP_CALL_TIMEOUT_MS,
  DEFAULT_MCP_HEALTH_CHECK_INTERVAL_MS,
  DEFAULT_MCP_HEALTH_CHECK_TIMEOUT_MS,
  DEFAULT_MCP_IDLE_TIMEOUT_MS,
  DEFAULT_MCP_INIT_TIMEOUT_MS,
  DEFAULT_MCP_RECONNECT_DELAYS_MS,
  normalizeMcpStoredConfig,
  type McpHubTestHooks,
  type McpServerRuntimeSnapshot,
  type McpStoredServer,
} from "./types"; // 引入内部配置与超时常量

// 改动原因：实现共享 MCP 上游连接池 UpstreamPool（stdio / Streamable HTTP / SSE）；业务背景：单实例复用、10m 空闲回收、单上游崩溃/超时 100% 故障隔离、stdio 有限重连 3 次（1s/3s/9s）超限离线、configRevision 淘汰旧连接与迟到工具列表（03 §4.3/§4.5 / TC-016..019）；影响范围：server/modules/mcp/

export interface UpstreamPoolOptions { // UpstreamPool 构造依赖集合
  config: ConfigStore; // 配置存储（实时读取当前 configRevision）
  secrets: SecretsVault; // 凭据库（连接时解密 envSecretRefs / headerSecretRefs）
  paths: PathResolver; // 路径解析器（提供隔离环境变量）
  clock: Clock; // 可注入时钟（记录活跃时间与超时）
  lifecycle: DisposableRegistry; // 生命周期注册表（卸载时 100% 清理连接与子进程）
  redactor: Redactor; // 统一脱敏器（清洗 stderr 与错误摘要）
  cache: McpMetadataCache; // 持久化工具元数据缓存
  onToolsChanged?: (serverId: string) => void; // 上游工具列表刷新后通知活跃 MCP 会话的回调
  onStateChanged?: (serverId: string) => void; // 上游状态切换后广播管理面事件的回调
  testHooks?: McpHubTestHooks; // 可选测试接缝（生产未设置）
}

interface ActiveUpstreamConnection { // 单个活跃上游连接句柄
  readonly serverId: string; // 上游唯一 ID
  readonly configRevision: number; // 建连时绑定的配置修订号
  readonly transportKind: McpStoredServer["transport"]; // 传输协议类型
  readonly client: Client; // MCP SDK Client 实例
  readonly transport: Transport; // 底层传输实例
  readonly pid: number | null; // stdio 直属子进程 PID（HTTP/SSE 为 null）
  readonly pgid: number | null; // POSIX 独立进程组 ID（与直属子进程 PID 一致，用于树级回收，修复 S11）
  readonly instanceTag: string | null; // 无害唯一实例标记（用于识别自行 setsid/detached 的独立会话孙子进程，修复 S11）
  closedByHub: boolean; // 是否由 Hub 主动关闭（区分意外崩溃与主动淘汰）
}

const MAX_TOOLS_LIST_PAGES = 50; // tools/list 分页消费最大页数上限（防恶意或异常上游无限分页，修复 S10）
const MANAGED_STDIO_INSTANCE_ENV_KEY = "PCC_MANAGED_STDIO_INSTANCE"; // 无害唯一实例标记环境变量键（绝非宿主凭据，专用于独立会话孙进程回收，修复 S11）

const POSIX_SAFE_BASE_ENV_KEYS = new Set([ // POSIX 平台 stdio 子进程最小必要基础环境白名单（严禁透传宿主凭据，修复 S02）
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "TZ",
  "NO_PROXY",
  "NODE_ENV",
  "NODE_OPTIONS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
]);

const WIN32_SAFE_BASE_ENV_KEYS = new Set([ // Windows 平台 stdio 子进程最小必要基础环境白名单（大写比对，修复 S02）
  "PATH",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "TEMP",
  "TMP",
  "USERNAME",
  "PROCESSOR_ARCHITECTURE",
  "WINDIR",
  "TZ",
  "NO_PROXY",
  "NODE_ENV",
  "NODE_OPTIONS",
]);

export function filterPlatformBaseEnv(baseEnv: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Record<string, string> { // 在 stdio 子进程最终构造边界过滤平台必需键，阻断无关宿主凭据泄漏（修复 S02）
  const filtered: Record<string, string> = {}; // 仅收录白名单基础键
  const isWin = platform === "win32"; // 区分平台大小写匹配策略
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v !== "string") continue; // 跳过未定义项
    if (v.startsWith("()")) continue; // 屏蔽函数型环境变量防注入风险
    const allowed = isWin ? WIN32_SAFE_BASE_ENV_KEYS.has(k.toUpperCase()) : POSIX_SAFE_BASE_ENV_KEYS.has(k); // 严格按平台白名单过滤
    if (allowed) {
      filtered[k] = v; // 仅保留安全基础运行键
    }
  }
  return filtered;
}

function isProcessAlive(pid: number): boolean { // 非侵入探测单个 PID 是否仍存活
  try {
    process.kill(pid, 0); // 信号 0 仅检查存活不发实际终止信号
    return true;
  } catch {
    return false;
  }
}

function isProcessGroupAlive(pgid: number): boolean { // POSIX 非侵入探测整个进程组（含直属已退但孙进程存活）是否仍有活跃进程（修复 S11）
  if (process.platform === "win32") {
    return isProcessAlive(pgid);
  }
  try {
    process.kill(-pgid, 0); // 负 PID 向进程组发信号 0 检测组内是否仍有任一成员存活
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EPERM") return true; // 组内存在进程但权限受限亦视为存活
    return isProcessAlive(pgid); // 回退单 PID 复核
  }
}

function snapshotPosixProcesses(): Map<number, { ppid: number; started: string }> { // 在同一进程快照中采集父 PID 与启动时间
  const rows = new Map<number, { ppid: number; started: string }>(); // 供后代查找与 PID 复用校验
  if (process.platform === "win32") return rows; // Windows 继续走 taskkill
  const res = spawnSync("ps", ["-Ao", "pid=,ppid=,lstart="], { encoding: "utf8", timeout: 1_500 }); // 避免在分次读取间拼接错误身份
  if (res.status !== 0 || !res.stdout) return rows; // ps 不可用时保留哨兵、PGID 和实例标记路径
  for (const line of res.stdout.split("\n")) { // 逐行解析 PID、父 PID 及 lstart
    const match = /^\s*(\d+)\s+(\d+)\s+(\S.*)$/.exec(line); // 将整段启动时间作为身份标识
    if (match) rows.set(Number(match[1]), { ppid: Number(match[2]), started: match[3].trim() }); // 记录相同快照的关联
  } // 结束进程行解析
  return rows; // 返回只读使用的身份快照
} // 结束 POSIX 进程枚举

function listDescendantPidsPosix(rows: ReturnType<typeof snapshotPosixProcesses>, seedPids: readonly number[]): number[] { // 沿同一快照遍历托管后代
  const childrenByPpid = new Map<number, number[]>(); // 按父 PID 分组供广度遍历
  for (const [pid, { ppid }] of rows) { // 检查每个快照进程
    if (pid <= 1 || pid === process.pid) continue; // 排除 init 与控制进程自身
    const children = childrenByPpid.get(ppid) ?? []; // 复用相同父进程的子列表
    children.push(pid); // 保存当前子 PID
    childrenByPpid.set(ppid, children); // 登记父子关联
  } // 完成父子索引
  const seen = new Set(seedPids); // 避免同一进程因多个种子重复遍历
  const queue = [...seedPids]; // 从已知托管 PID 开始
  for (const parent of queue) { // 新发现的后代也继续向下遍历
    for (const pid of childrenByPpid.get(parent) ?? []) { // 查找当前直系子进程
      if (seen.has(pid)) continue; // 已访问项不重复入队
      seen.add(pid); // 防止多条路径重复访问
      queue.push(pid); // 记录新发现的后代
    } // 结束当前父进程
  } // 完成树遍历
  return queue.slice(seedPids.length); // 仅返回新增后代
} // 结束后代查找

function listSentinelHolders(file: string): number[] { // 找出环境清空或脱离原 PGID 后仍持有哨兵的进程
  const res = spawnSync("lsof", ["-t", "--", file], { encoding: "utf8", timeout: 1_500 }); // 只查询本实例的唯一文件
  return (res.stdout ?? "").split(/\s+/).map(Number).filter((pid) => Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid); // 排除控制进程自己持有的 FD
} // 结束哨兵持有者查询

function discoverStdioPipePeerPids(child: ChildProcess): number[] { // 用 macOS 内核端点识别已经脱离父子树的 stdio 服务
  if (process.platform !== "darwin") return []; // 此处只使用 Darwin lsof 的互指地址格式
  const uid = process.getuid?.(); // 将候选限定为当前用户
  if (uid === undefined) return []; // 缺少 UID 时保留既有清理路径
  const localFds = new Set<number>(); // 只匹配当前传输实例仍持有的描述符
  for (const stream of [child.stdin, child.stdout, child.stderr]) { // 检查三条 stdio 流
    const fd = (stream as { _handle?: { fd: number } } | null)?._handle?.fd; // Node 的 stdio Socket 通过活跃 libuv 句柄暴露 FD
    if (fd !== undefined && fd >= 0 && !stream?.destroyed) localFds.add(fd); // 忽略已关闭或已被系统回收的描述符
  } // 完成本端描述符收集
  if (!localFds.size) return []; // 无本端句柄时只使用已记录的进程身份
  const selectedFds = [...new Set([0, 1, 2, ...localFds])].join(","); // 一次快照同时收集本端与候选标准流
  const result = spawnSync("/usr/sbin/lsof", ["-nP", "-a", "-u", String(uid), "-d", selectedFds, "-F0pufdtn"], { // 读取 PID、UID、FD、DEVICE、TYPE 与 NAME 字段
    encoding: "utf8", timeout: 1_500, maxBuffer: 8 * 1024 * 1024, // 限制单次枚举时间与输出
  }); // 完成同用户文件描述符快照
  if (result.status !== 0 || !result.stdout) return []; // 查询失败时沿用其他归属线索

  let ownerPid = 0; // 记录当前 lsof 进程字段组的 PID
  const expectedPeers = new Set<string>(); // 保存本端设备地址与期望的对端地址
  const candidates: Array<{ pid: number; endpoint: string }> = []; // 记录其他进程标准流上的可验证地址对
  for (const record of result.stdout.split("\0\n")) { // lsof -F0 用 NUL 后的换行分隔字段组
    const [head, ...fields] = record.split("\0"); // 文件名内的普通换行不会打断字段组
    if (head.startsWith("p")) { // 进程组记录后跟随该进程的文件组
      ownerPid = fields.includes(`u${uid}`) ? Number(head.slice(1)) : 0; // 再核验属主并保留 PID
      continue; // 进程记录本身不含端点
    } // 完成进程组记录处理
    if (!Number.isSafeInteger(ownerPid) || ownerPid <= 1 || !/^f\d+$/.test(head)) continue; // 只接受有效 PID 的普通数字 FD
    const fd = Number(head.slice(1)); // 获取该文件字段组的描述符编号
    const type = fields.find((field) => field === "tPIPE" || field === "tunix"); // Darwin 同时支持内核 PIPE 和 libuv 的 UNIX socketpair
    const device = fields.find((field) => /^d0x[\da-f]+$/i.test(field))?.slice(1); // DEVICE 给出本端内核地址
    const peer = fields.find((field) => /^n->0x[\da-f]+$/i.test(field))?.slice(3); // NAME 的箭头给出对端内核地址
    if (!type || !device || !peer) continue; // 只接受成对地址完整的管道或套接字
    if (ownerPid === process.pid && localFds.has(fd)) expectedPeers.add(`${type}:${peer}:${device}`); // 对端须反向指回本实例持有的内核句柄
    if (ownerPid !== process.pid && fd <= 2) candidates.push({ pid: ownerPid, endpoint: `${type}:${device}:${peer}` }); // 候选必须持有标准流对端
  } // 完成同一次 lsof 快照匹配
  return [...new Set(candidates.filter(({ endpoint }) => expectedPeers.has(endpoint)).map(({ pid }) => pid))]; // 对互指的同用户 PID 去重
} // 完成内核 stdio 对端发现

function listPidsByInstanceTagPosix(instanceTag: string | null | undefined): number[] { // 通过 ps ewwax 识别携带同一 PCC_MANAGED_STDIO_INSTANCE 标记的同用户进程（覆盖 setsid/detached 独立会话孙子进程，修复 S11）
  if (process.platform === "win32" || !instanceTag) return []; // 非 POSIX 或无标记直接跳过
  const token = `${MANAGED_STDIO_INSTANCE_ENV_KEY}=${instanceTag}`; // 构造精确键值匹配串
  const res = spawnSync("ps", ["ewwax"], { encoding: "utf8", timeout: 1_500, maxBuffer: 16 * 1024 * 1024 }); // 枚举所有带环境的进程行
  if (res.status !== 0 || !res.stdout) return []; // 异常时安全降级
  const matched = new Set<number>(); // 收集命中实例标记的 PID
  for (const line of res.stdout.split(/\r?\n/)) {
    const idx = line.indexOf(token); // 快速子串过滤
    if (idx < 0) continue;
    const before = idx > 0 ? line[idx - 1] : " "; // 确认前边界为空白
    const after = idx + token.length < line.length ? line[idx + token.length] : " "; // 确认后边界为空白或行尾
    if (!/\s/.test(before) || !/\s/.test(after)) continue; // 防止前缀子串误匹配
    const pidMatch = /^\s*(\d+)\b/.exec(line); // 提取行首 PID
    if (!pidMatch) continue;
    const pid = Number(pidMatch[1]);
    if (Number.isFinite(pid) && pid > 1 && pid !== process.pid) { // 严格排除自身与 PID 1
      matched.add(pid);
    }
  }
  return [...matched]; // 返回全部携带本实例标记的 PID
}

function collectManagedTreePids(pid: number | null, instanceTag: string, known: Map<number, string>, sentinelFile?: string): number[] { // 综合哨兵、已观察身份、父子树及环境标记
  const holders = sentinelFile ? listSentinelHolders(sentinelFile) : []; // 在发送信号前扫描当前哨兵持有者
  const rows = snapshotPosixProcesses(); // 用当前 lstart 复核曾观察到的 PID
  const seeds = new Set<number>(); // 种子集合（直属 PID + 标记匹配 PID）
  if (pid !== null && pid > 1 && pid !== process.pid) {
    seeds.add(pid);
  }
  for (const taggedPid of listPidsByInstanceTagPosix(instanceTag)) { // 纳入自行 setsid/detached 脱离原 PGID 的子孙进程
    seeds.add(taggedPid);
  }
  for (const holder of holders) seeds.add(holder); // 纳入已经脱离父进程的哨兵持有者
  for (const [candidate, started] of known) { // 仅沿仍为同一进程的历史记录追踪
    if (rows.get(candidate)?.started === started) seeds.add(candidate); // 跳过已经复用的 PID
  } // 结束历史身份复核
  for (const descendant of listDescendantPidsPosix(rows, [...seeds])) seeds.add(descendant); // 补齐当前仍可见的后代
  for (const candidate of seeds) { // 保留本轮发现的有效身份供后续信号复查
    const row = rows.get(candidate); // 获取同一快照的启动时间
    if (row) known.set(candidate, row.started); // 即使 SIGTERM 后再次脱离也能定位
  } // 完成身份记录
  const alive: number[] = []; // 仅保留当前存活的目标 PID
  for (const candidate of seeds) {
    if (candidate > 1 && candidate !== process.pid && isProcessAlive(candidate)) {
      alive.push(candidate);
    }
  }
  return alive;
}

function sendSignalToProcessTree(
  pid: number | null,
  pgid: number | null,
  signal: NodeJS.Signals,
  extraPids: readonly number[] = [],
): void { // 向独立进程组、直属 PID 及后代/独立会话标记匹配进程统一发送终止信号（修复 S11）
  if (process.platform === "win32") { // Windows 使用 taskkill /T 树级终止
    const targets = new Set<number>(extraPids);
    if (pid !== null) targets.add(pid);
    for (const target of targets) {
      if (signal === "SIGKILL") {
        try {
          spawnSync("taskkill", ["/pid", String(target), "/T", "/F"], { stdio: "ignore" });
        } catch {
          // 忽略已退出进程异常
        }
      } else {
        try {
          process.kill(target, signal);
        } catch {
          // 忽略已退出进程异常
        }
      }
    }
    return;
  }

  const groupTarget = pgid ?? pid; // POSIX detached 子进程组长 pgid === pid
  if (groupTarget !== null && groupTarget > 1 && groupTarget !== process.pid) {
    try {
      process.kill(-groupTarget, signal); // 向原进程组广播信号
    } catch {
      // 进程组已空或不支持时继续按单 PID 清理
    }
  }
  const allPids = new Set<number>(extraPids); // 合并全部待回收 PID（含独立会话/独立 PGID 孙子进程）
  if (pid !== null && pid > 1 && pid !== process.pid) {
    allPids.add(pid);
  }
  for (const targetPid of allPids) { // 逐个发送信号确保独立会话孙子进程 100% 收到
    try {
      process.kill(targetPid, signal);
    } catch {
      // 忽略竞态退出
    }
  }
}

async function terminateProcessTreeForcefully(
  pid: number | null,
  pgid: number | null, // 原进程组在直属包装器退出后也可能存活
  instanceTag: string, // 保留原实例环境标记路径
  known: Map<number, string>, // 复用运行期捕获的 PID 与 lstart
  sentinelFile?: string, // POSIX 独占哨兵路径
): Promise<void> { // 综合管道对端、哨兵、历史身份、父子树、进程组与实例标记执行 TERM 再 KILL
  const groupTarget = pgid ?? pid; // 原进程组标识
  const initialTargets = collectManagedTreePids(pid, instanceTag, known, sentinelFile); // 首轮信号前盘点全量归属
  const groupAliveInit = groupTarget !== null && isProcessGroupAlive(groupTarget); // 探测原进程组存活态
  if (!groupAliveInit && initialTargets.length === 0) return; // 全部已退出直接返回

  sendSignalToProcessTree(pid, groupTarget, "SIGTERM", initialTargets); // 先向原进程组与全部识别出的子孙进程发 SIGTERM

  const deadline = Date.now() + 800; // 最多等待 800ms 优雅退出
  while (Date.now() < deadline) {
    const remainingPids = collectManagedTreePids(null, instanceTag, known); // 持续复核含独立会话孙进程在内的存活集
    const groupAlive = groupTarget !== null && isProcessGroupAlive(groupTarget);
    if (!groupAlive && remainingPids.length === 0) return; // 确认整棵树与独立会话孙进程全部退出
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25); // 短间隔复查退出状态
    });
  }

  const killTargets = collectManagedTreePids(null, instanceTag, known, sentinelFile); // 超时前重新扫描防遗漏新派生子孙
  const groupAliveKill = groupTarget !== null && isProcessGroupAlive(groupTarget);
  if (groupAliveKill || killTargets.length > 0) { // 超时仍有存活进程则升级 SIGKILL 彻底回收
    sendSignalToProcessTree(null, groupTarget, "SIGKILL", killTargets); // 强制终止原进程组与所有独立会话孙进程
    const killDeadline = Date.now() + 400; // 等待内核完成 SIGKILL 回收
    while (Date.now() < killDeadline) {
      const stillAlive = collectManagedTreePids(null, instanceTag, known); // 复核已确认身份的进程是否退出
      const stillGroup = groupTarget !== null && isProcessGroupAlive(groupTarget);
      if (!stillGroup && stillAlive.length === 0) return;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20); // 短间隔等待内核完成 SIGKILL 回收
      });
    }
  }
}

interface ManagedStdioParams { // 托管进程组 stdio 传输参数
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
}

class ProcessGroupStdioTransport implements Transport { // 带 POSIX 独立进程组隔离（detached:true）、无害唯一实例标记与完全受控 env 的 stdio MCP 传输器（同时修复 S02 与 S11）
  private processRef: ChildProcess | null = null; // 活跃子进程句柄
  private spawnedPid: number | null = null; // 启动后固化的直属 PID（父进程先退后仍保留用于回收进程组）
  private spawnedPgid: number | null = null; // POSIX 进程组 ID（detached:true 时等于 spawnedPid）
  readonly instanceTag: string = `pcc-stdio-${crypto.randomUUID()}`; // 每次启动生成无害唯一实例标记用于识别独立会话孙子进程（修复 S11）
  private readonly readBuffer = new ReadBuffer(); // 复用 SDK JSON-RPC 行帧缓冲器
  private readonly stderrStream = new PassThrough(); // 独立捕获脱敏 stderr 输出流
  private closing = false; // 主动关闭标记

  private sentinel: { file: string; fd: number } | undefined; // 持有继承给 POSIX 包装器的 fd 3
  private readonly knownDescendants = new Map<number, string>(); // 记录曾出现的后代 PID 与 lstart
  private trackingTimer: ReturnType<typeof setTimeout> | undefined; // 每个传输实例至多一个采样定时器
  private closeTask: Promise<void> | undefined; // 生命周期与意外退出共用同一次回收

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  constructor(private readonly params: ManagedStdioParams) {} // 保存已过滤白名单后的启动参数

  get stderr(): Readable { // 暴露只读 stderr 管道供池层采集脱敏日志
    return this.stderrStream;
  }

  get pid(): number | null { // 返回直属子进程 PID
    return this.spawnedPid;
  }

  get pgid(): number | null { // 返回归属进程组 ID（即使父进程先退仍可回收后台孙进程）
    return this.spawnedPgid;
  }

  private sampleDescendants(root: number | null, pipePeers: readonly number[] = []): void { // 采样直属包装器与已知脱离分支
    const rows = snapshotPosixProcesses(); // 将身份匹配和后代遍历绑定在同一快照
    const seeds = root === null ? [] : [root]; // 包装器已退时不再使用旧 PID 作种子
    for (const [pid, started] of this.knownDescendants) { // 兼顾之前已脱离原父进程的分支
      if (rows.get(pid)?.started === started) seeds.push(pid); // 只追踪仍匹配启动时间的进程
      else this.knownDescendants.delete(pid); // 清理已退出或复用的记录
    } // 完成本轮种子收集
    for (const pid of pipePeers) { // 将已由内核对端验证的孤儿纳入后续清理
      const row = rows.get(pid); // 获取对端 PID 的启动时间以便发送终止信号前复核
      if (!row) continue; // 已退出的对端无需记录
      this.knownDescendants.set(pid, row.started); // 管道关闭后仍可按 PID 和启动时间验证身份
      seeds.push(pid); // 对端仍可派生需要一并清理的后代
    } // 完成内核对端身份记录
    for (const pid of listDescendantPidsPosix(rows, seeds)) { // 采样这个实例当前可见的后代
      this.knownDescendants.set(pid, rows.get(pid)!.started); // 保存同一快照中的稳定身份
    } // 完成后代采样
  } // 结束单次追踪

  private stopTracking(): void { // 包装器退出或主动关闭时取消追踪定时器
    clearTimeout(this.trackingTimer); // 取消待执行采样
    this.trackingTimer = undefined; // 清除定时器引用
  } // 结束定时器清理

  async start(): Promise<void> { // 启动独立进程组内的 stdio 子进程并绑定 JSON-RPC 帧分发
    if (this.processRef) {
      throw new Error("ProcessGroupStdioTransport already started");
    }
    if (process.platform !== "win32") { // 仅为 POSIX 建立可继承哨兵
      const file = join(tmpdir(), this.instanceTag); // 每次启动使用独占随机文件
      this.sentinel = { file, fd: openSync(file, "wx", 0o600) }; // 排他创建并限制为属主可访问
    } // Windows 保留原来的三管道行为
    return new Promise<void>((resolve, reject) => {
      const child = spawn(this.params.command, this.params.args, {
        cwd: this.params.cwd,
        env: {
          ...this.params.env, // 完全使用白名单 + 上游显式配置 + Vault 解密后的受控环境（修复 S02）
          [MANAGED_STDIO_INSTANCE_ENV_KEY]: this.instanceTag, // 注入无害唯一实例标记供独立会话孙进程树级回收（绝非宿主凭据，修复 S11）
        },
        stdio: this.sentinel ? ["pipe", "pipe", "pipe", this.sentinel.fd] : ["pipe", "pipe", "pipe"], // POSIX 增加哨兵 fd 3，协议三管道保持原状
        shell: false, // 禁止经 shell 解释防注入与多余包装层
        detached: process.platform !== "win32", // POSIX 创建独立进程组，确保可按 -pgid 回收整个子进程树（修复 S11）
        windowsHide: process.platform === "win32",
      });
      this.processRef = child;
      let settled = false;

      child.on("error", (err) => { // 处理命令不存在或启动失败
        if (!settled) {
          settled = true;
          reject(err);
        }
        this.onerror?.(err);
      });

      child.on("spawn", () => { // 固化直属 PID 与独立进程组 ID
        this.spawnedPid = child.pid ?? null;
        this.spawnedPgid = child.pid ?? null;
        if (this.sentinel && this.spawnedPid !== null) { // POSIX 启动后尽早捕获可能关闭额外 FD 的后代
          const root = this.spawnedPid; // 固化当前包装器 PID
          const startedAt = Date.now(); // 启动期提高采样频率
          const sample = () => { // 保持全生命周期的低频采样
            if (child.exitCode !== null || child.signalCode !== null || this.closing) return; // 避免把已退出 PID 用作种子
            this.sampleDescendants(root); // 捕获当前仍可观测的后代
            this.trackingTimer = setTimeout(sample, Date.now() - startedAt < 250 ? 15 : 500); // 启动期密集采样并在稳定后退避
            this.trackingTimer.unref(); // 采样定时器不得阻止进程退出
          }; // 完成采样函数
          sample(); // 立即建立第一份进程快照
        } // 结束 POSIX 追踪启动
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      child.once("exit", () => { // 在 close 通知与启动重连前封存已观察后代
        this.stopTracking(); // 不再沿已退出的包装器 PID 追踪
        if (this.sentinel && !this.closing) this.sampleDescendants(null, discoverStdioPipePeerPids(child)); // 包装器先退时立即记录仍由子服务持有的管道对端
      }); // 结束包装器退出监听

      child.on("close", () => { // 子进程关闭时清理本地引用并通知上层
        this.processRef = null;
        this.readBuffer.clear();
        this.onclose?.();
      });

      child.stdin?.on("error", (err) => {
        if (!this.closing) this.onerror?.(err);
      });

      child.stdout?.on("data", (chunk: Buffer) => { // 解析 stdout JSON-RPC 消息帧
        try {
          this.readBuffer.append(chunk);
          while (true) {
            const message = this.readBuffer.readMessage();
            if (message === null) break;
            this.onmessage?.(message);
          }
        } catch (err) {
          this.onerror?.(err instanceof Error ? err : new Error(String(err)));
          void this.close().catch(() => undefined);
        }
      });

      child.stdout?.on("error", (err) => {
        if (!this.closing) this.onerror?.(err);
      });

      if (child.stderr) { // 转发子进程 stderr 至 PassThrough 管道
        child.stderr.pipe(this.stderrStream);
      }
    });
  }

  async send(message: JSONRPCMessage): Promise<void> { // 序列化 JSON-RPC 消息并写入子进程 stdin
    const stdin = this.processRef?.stdin;
    if (!stdin || stdin.destroyed) {
      throw new Error("Stdio transport is not connected");
    }
    const serialized = serializeMessage(message); // 使用 SDK 标准换行分隔序列化
    return new Promise<void>((resolve, reject) => {
      const ok = stdin.write(serialized, (err) => {
        if (err) reject(err);
      });
      if (ok) {
        resolve();
      } else {
        stdin.once("drain", () => resolve());
      }
    });
  }

  close(): Promise<void> { // 主动关闭、意外退出和兜底清理共享回收结果
    return this.closeTask ??= this.closeOnce(); // 避免重复发送信号或提前删除哨兵
  } // 结束幂等关闭入口

  private async closeOnce(): Promise<void> { // 回收进程树后再释放哨兵
    this.stopTracking(); // 清理启动或运行期采样
    this.closing = true;
    const child = this.processRef;
    // macOS 非特权进程无法识别关闭全部继承 FD（含 0–3）、清空环境并在父瞬退前自行 setsid 的双重守护进程。
    if (child && this.sentinel) this.sampleDescendants(null, discoverStdioPipePeerPids(child)); // 在释放三条管道前封存对端 PID 与启动时间
    this.processRef = null;
    if (child) {
      try {
        child.stdin?.end(); // 先闭合 stdin 触发正常退出
      } catch {
        // 忽略已关闭管道异常
      }
      child.stdout?.destroy(); // 主动释放管道读端防挂起
      child.stderr?.destroy();
    }
    try { // 所有回收路径结束后均释放文件和管道
      const livePid = child && child.exitCode === null && child.signalCode === null ? child.pid ?? null : null; // 只直接给尚未退出的直属进程发信号
      await terminateProcessTreeForcefully(livePid, this.spawnedPgid, this.instanceTag, this.knownDescendants, this.sentinel?.file); // 综合哨兵及已知进程身份回收
    } finally { // 即使回收异常也释放本地资源
      if (this.sentinel) { // 关闭持有的文件并移除其目录项
        try { closeSync(this.sentinel.fd); } finally { unlinkSync(this.sentinel.file); } // 确保两项清理均执行
        this.sentinel = undefined; // 清除本实例哨兵引用
      } // 结束 POSIX 哨兵清理
      this.stderrStream.end(); // 释放 stderr 捕获流
      this.readBuffer.clear(); // 清空残余 JSON-RPC 帧
    } // 结束关闭收尾
  }
}

const NETWORK_DISCONNECT_CODES = new Set([ // 明确的底层网络/连接断连错误码集合
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ERR_SOCKET_CLOSED",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const HTTP_DISCONNECT_STATUS_CODES = new Set([404, 408, 502, 503, 504]); // 会话失效/网关不可用/上游重启常见 HTTP 状态码

function isNetworkDisconnectError(err: unknown): boolean { // 判定 HTTP/SSE 传输或调用异常是否属于网络断连/上游不可达（区别于单次工具超时或业务参数错）
  if (!err) return false;
  const obj = typeof err === "object" ? (err as { code?: unknown; message?: unknown; cause?: unknown }) : null;
  const cause = obj?.cause && typeof obj.cause === "object" ? (obj.cause as { code?: unknown; message?: unknown }) : null;
  for (const rawCode of [obj?.code, cause?.code]) {
    if (typeof rawCode === "number" && HTTP_DISCONNECT_STATUS_CODES.has(rawCode)) return true;
    if (typeof rawCode === "string" && NETWORK_DISCONNECT_CODES.has(rawCode.toUpperCase())) return true;
  }
  const msgParts: string[] = [];
  if (typeof err === "string") msgParts.push(err);
  if (typeof obj?.message === "string") msgParts.push(obj.message);
  if (typeof cause?.message === "string") msgParts.push(cause.message);
  const combined = msgParts.join(" | ").toLowerCase();
  if (!combined) return false;
  if (combined.includes("no blind retry")) return false; // 单次工具调用业务超时不误判为底层断连
  return /(?:fetch failed|econnrefused|econnreset|epipe|enotfound|ehostunreach|enetunreach|socket hang up|other side closed|sse stream disconnected|sse error|failed to reconnect|maximum reconnection attempts|connection closed|transport closed|not connected|session not found|http\s*(?:404|408|502|503|504)\b|status\s*(?:404|408|502|503|504)\b|terminated|network error)/.test(
    combined,
  );
}

async function withTimeout<T>(task: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> { // 通用单次异步超时包装器（超时不自动重试）
  let timer: ReturnType<typeof setTimeout> | null = null; // 定时器句柄
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(timeoutMessage)); // 触发确定性超时错误
        }, timeoutMs);
        timer.unref?.(); // 避免挂住 Node 进程退出
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer); // 任务结束立即清理定时器
  }
}

export class UpstreamPool { // 共享 MCP 上游连接池（按 serverId 单实例复用 + 故障隔离）
  private readonly config: ConfigStore; // 配置存储
  private readonly secrets: SecretsVault; // 凭据库
  private readonly paths: PathResolver; // 路径解析器
  private readonly clock: Clock; // 时钟
  private readonly lifecycle: DisposableRegistry; // 生命周期注册表
  private readonly redactor: Redactor; // 脱敏器
  private readonly cache: McpMetadataCache; // 元数据缓存
  private readonly onToolsChanged?: (serverId: string) => void; // 工具变更回调
  private readonly onStateChanged?: (serverId: string) => void; // 状态变更回调
  private testHooks: McpHubTestHooks; // 可注入测试接缝

  private readonly connections = new Map<string, ActiveUpstreamConnection>(); // serverId -> 活跃连接
  private readonly connectInFlight = new Map<string, { revision: number; promise: Promise<ActiveUpstreamConnection> }>(); // 按修订号隔离单上游建连 singleflight 防跨版本误复用与并发重复拉起
  private readonly trackedStdioInstances = new Map<
    string,
    Map<string, ProcessGroupStdioTransport> // 保留传输的完整回收线索
  >(); // serverId -> (instanceTag -> 曾启动且待确认彻底回收的 stdio 实例记录，覆盖父先退与独立会话孙进程，修复 S11）
  private readonly discoveryInFlight = new Map<string, Promise<void>>(); // `${serverId}:${configRevision}` -> 在途按需发现共享 Promise（修复 S08）
  private readonly runtimeStates = new Map<string, McpServerRuntimeSnapshot>(); // serverId -> 实时运行态快照
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>(); // serverId -> 上游重连退避定时器
  private readonly healthCheckTimers = new Map<
    string,
    { conn: ActiveUpstreamConnection; timer: ReturnType<typeof setTimeout> }
  >(); // serverId -> HTTP/SSE 周期性轻量探活定时器（绑定连接实例防竞态误删）
  private disposed = false; // 池整体销毁标记

  constructor(options: UpstreamPoolOptions) { // 初始化连接池并挂载周期空闲回收与 PluginCleanup
    this.config = options.config;
    this.secrets = options.secrets;
    this.paths = options.paths;
    this.clock = options.clock;
    this.lifecycle = options.lifecycle;
    this.redactor = options.redactor;
    this.cache = options.cache;
    this.onToolsChanged = options.onToolsChanged;
    this.onStateChanged = options.onStateChanged;
    this.testHooks = options.testHooks ?? {};

    // 启动周期空闲连接回收检查（默认每 30s 扫描一次，释放超过 idleTimeoutMs 的闲置连接）
    const sweepTimer = setInterval(() => {
      void this.reapIdleConnections(); // 异步回收超时闲置连接
    }, 30_000);
    this.lifecycle.trackInterval("mcp-upstream-idle-reaper", sweepTimer); // 纳入生命周期回收
    this.lifecycle.register("mcp-upstream-pool", async () => { // 插件卸载/停止时强制关闭全部上游连接与子进程
      await this.dispose();
    });
  }

  setTestHooks(hooks: McpHubTestHooks): void { // 运行期按需注入/清空测试接缝（仅供测试使用）
    this.testHooks = hooks;
  }

  private getInitTimeoutMs(): number { // 获取当前生效的初始化超时阈值
    return this.testHooks.initTimeoutMs ?? DEFAULT_MCP_INIT_TIMEOUT_MS;
  }

  private getCallTimeoutMs(): number { // 获取当前生效的工具调用超时阈值
    return this.testHooks.callTimeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS;
  }

  private getIdleTimeoutMs(): number { // 获取当前生效的空闲回收阈值
    return this.testHooks.idleTimeoutMs ?? DEFAULT_MCP_IDLE_TIMEOUT_MS;
  }

  private getReconnectDelaysMs(): readonly number[] { // 获取当前生效的重连退避数组（默认 1s/3s/9s）
    return this.testHooks.reconnectDelaysMs ?? DEFAULT_MCP_RECONNECT_DELAYS_MS;
  }

  private getHealthCheckIntervalMs(): number { // 获取当前生效的 HTTP/SSE 周期探活间隔（默认 30s）
    return this.testHooks.healthCheckIntervalMs ?? DEFAULT_MCP_HEALTH_CHECK_INTERVAL_MS;
  }

  private getHealthCheckTimeoutMs(): number { // 获取当前生效的单次轻量探活超时（默认 5s）
    return this.testHooks.healthCheckTimeoutMs ?? DEFAULT_MCP_HEALTH_CHECK_TIMEOUT_MS;
  }

  private getLiveServer(serverId: string): McpStoredServer | null { // 从热缓存 ConfigStore 读取指定上游最新配置
    const cfg = normalizeMcpStoredConfig(this.config.read<unknown>("mcp"));
    return cfg.servers.find((s) => s.serverId === serverId) ?? null;
  }

  getRuntimeState(serverId: string, enabled: boolean): McpServerRuntimeSnapshot { // 读取单上游当前运行态快照（供 RPC/UI 展示）
    if (!enabled) { // 全局已停用时固定返回 disabled
      return {
        status: "disabled",
        lastError: null,
        reconnectAttempts: 0,
        lastUsedAt: 0,
        pid: null,
      };
    }
    const existing = this.runtimeStates.get(serverId); // 读内存运行态
    if (existing) return { ...existing }; // 返回副本防外部篡改
    const cached = this.cache.has(serverId);
    return {
      status: cached ? "ready" : "offline", // 有缓存且未出错视为就绪，否则冷启动待连接
      ...(!cached ? { lazyStandby: true } : {}),
      lastError: null,
      reconnectAttempts: 0,
      lastUsedAt: 0,
      pid: null,
    };
  }

  private setRuntimeState(serverId: string, patch: Partial<McpServerRuntimeSnapshot>): void { // 更新单上游运行态并触发变更事件
    const prev = this.runtimeStates.get(serverId) ?? {
      status: "offline" as const,
      lastError: null,
      reconnectAttempts: 0,
      lastUsedAt: this.clock.monotonicNow(),
      pid: null,
    };
    const next: McpServerRuntimeSnapshot = {
      ...prev,
      ...patch,
      lastError: patch.lastError !== undefined ? (patch.lastError ? this.redactor.redactString(patch.lastError) : null) : prev.lastError,
    };
    this.runtimeStates.set(serverId, next); // 写入状态表
    this.onStateChanged?.(serverId); // 通知上层状态变化
  }

  private cancelReconnectTimer(serverId: string): void { // 取消并清除指定上游挂起的重连定时器
    const timer = this.reconnectTimers.get(serverId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(serverId);
    }
  }

  private stopHealthCheck(serverId: string, onlyForConn?: ActiveUpstreamConnection): void { // 停止并清理指定上游的周期探活定时器
    const entry = this.healthCheckTimers.get(serverId);
    if (!entry) return;
    if (onlyForConn && entry.conn !== onlyForConn) return; // 避免旧连接收尾误清已替换新连接的探活定时器
    clearTimeout(entry.timer);
    this.healthCheckTimers.delete(serverId);
  }

  private startHealthCheck(conn: ActiveUpstreamConnection): void { // 为已连接的 HTTP/SSE 上游启动周期性轻量探活（绝不刷新 lastUsedAt）
    if (conn.transportKind !== "http" && conn.transportKind !== "sse") return;
    if (this.disposed || conn.closedByHub) return;
    const intervalMs = this.getHealthCheckIntervalMs();
    if (intervalMs <= 0) return;

    this.stopHealthCheck(conn.serverId);
    const scheduleNext = () => {
      if (this.disposed || conn.closedByHub || this.connections.get(conn.serverId) !== conn) {
        this.stopHealthCheck(conn.serverId, conn);
        return;
      }
      const timer = setTimeout(() => {
        const current = this.healthCheckTimers.get(conn.serverId);
        if (current && current.timer === timer) {
          this.healthCheckTimers.delete(conn.serverId);
        }
        void this.runHealthCheckOnce(conn).then((alive) => {
          if (alive) {
            scheduleNext();
          }
        });
      }, intervalMs);
      timer.unref?.(); // 探活定时器严禁阻塞进程退出
      this.healthCheckTimers.set(conn.serverId, { conn, timer });
    };
    scheduleNext();
  }

  private async runHealthCheckOnce(conn: ActiveUpstreamConnection): Promise<boolean> { // 执行单次受控超时轻量 ping 探活（不刷新 lastUsedAt，不阻断空闲回收）
    if (this.disposed || conn.closedByHub || this.connections.get(conn.serverId) !== conn) return false;
    const live = this.getLiveServer(conn.serverId);
    if (!live || !live.enabled || live.configRevision !== conn.configRevision) return false;

    const probeTimeoutMs = this.getHealthCheckTimeoutMs();
    const controller = new AbortController();
    try {
      await withTimeout(
        conn.client.ping({ signal: controller.signal, timeout: probeTimeoutMs }),
        probeTimeoutMs,
        `MCP upstream '${conn.serverId}' health check ping timed out after ${probeTimeoutMs}ms`,
      );
      this.testHooks.onHealthCheckResult?.({ serverId: conn.serverId, ok: true });
      return !this.disposed && !conn.closedByHub && this.connections.get(conn.serverId) === conn;
    } catch (err) {
      controller.abort();
      // 若远端明确返回 JSON-RPC -32601 (Method not found)，说明网络连通且服务存活，仅未实现 ping
      const rpcCode = (err as { code?: unknown })?.code;
      if (rpcCode === -32601) {
        this.testHooks.onHealthCheckResult?.({ serverId: conn.serverId, ok: true });
        return !this.disposed && !conn.closedByHub && this.connections.get(conn.serverId) === conn;
      }
      const safeMsg = this.redactor.redactString((err as Error)?.message ?? "health check failed");
      this.testHooks.onHealthCheckResult?.({ serverId: conn.serverId, ok: false, error: safeMsg });
      this.handleUnexpectedDisconnect(conn, `MCP upstream '${conn.serverId}' health check failed: ${safeMsg}`);
      return false;
    }
  }

  private trackStdioInstance(serverId: string, transport: Transport): void { // 保留本实例的哨兵与进程身份记录
    if (!(transport instanceof ProcessGroupStdioTransport)) return; // 仅登记 stdio 进程
    let map = this.trackedStdioInstances.get(serverId);
    if (!map) {
      map = new Map();
      this.trackedStdioInstances.set(serverId, map);
    }
    map.set(transport.instanceTag, transport); // 用实例标记去重并保留幂等关闭入口
  }

  private async cleanupTrackedStdioInstances(serverId: string): Promise<void> { // 回收该上游全部已登记 stdio 实例的进程组、后代树与独立会话孙子进程（修复 S11）
    const map = this.trackedStdioInstances.get(serverId);
    if (!map || map.size === 0) return;
    const entries = [...map.values()];
    this.trackedStdioInstances.delete(serverId);
    await Promise.allSettled(entries.map((entry) => entry.close())); // 兜底收敛同一次 FD/进程组回收
  }

  private createTransport(server: McpStoredServer): { transport: Transport; stderrChunks: string[] } { // 在创建进程或 HTTP 请求前解析凭据
    const credentials = this.requireCredentials(server); // 保证传输层只接收已解析字段
    for (const secret of credentials.resolvedSecrets) this.redactor.registerSecret(secret); // 保护尚未在 Vault 中登记的环境值
    const stderrChunks: string[] = []; // 收集脱敏后的 stdio stderr 日志便于诊断
    if (server.transport === "stdio") { // 1. stdio 托管子进程传输（独立进程组 + 受控白名单 env，修复 S02/S11）
      if (!server.command || !server.command.trim()) { // 缺少 command 硬拒
        throw new Error(`stdio server '${server.serverId}' is missing command`);
      }
      const stdioTransport = new ProcessGroupStdioTransport({
        command: server.command,
        args: server.args ?? [],
        cwd: server.cwd,
        env: { ...filterPlatformBaseEnv(this.paths.getEnv()), ...credentials.env }, // 保留 stdio 宿主环境白名单
      });
      stdioTransport.stderr.on("data", (chunk: Buffer | string) => { // 订阅 stderr 输出并脱敏截断保存
        const text = this.redactor.redactString(typeof chunk === "string" ? chunk : chunk.toString("utf8")).trim();
        if (!text) return;
        stderrChunks.push(text);
        if (stderrChunks.length > 20) stderrChunks.shift(); // 限制环形保留条数防内存膨胀
      });
      return { transport: stdioTransport, stderrChunks };
    }

    if (!server.url || !server.url.trim()) { // HTTP / SSE 缺少 URL 硬拒
      throw new Error(`${server.transport} server '${server.serverId}' is missing url`);
    }
    const targetUrl = new URL(server.url); // 校验并构造目标 URL
    const headers = credentials.headers; // 只传输已解析的请求头

    if (server.transport === "http") { // 2. Streamable HTTP 上游传输
      const httpTransport = new StreamableHTTPClientTransport(targetUrl, {
        requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
      });
      return { transport: httpTransport, stderrChunks };
    }

    // 3. Legacy SSE 上游传输
    const sseTransport = new SSEClientTransport(targetUrl, {
      requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
      eventSourceInit:
        Object.keys(headers).length > 0
          ? {
              fetch: (input, init) => {
                const merged = new Headers(init?.headers); // 透传认证头到初始 SSE GET 握手
                for (const [k, v] of Object.entries(headers)) {
                  merged.set(k, v);
                }
                return fetch(input, { ...init, headers: merged });
              },
            }
          : undefined,
    });
    return { transport: sseTransport, stderrChunks };
  }

  private async closeConnectionHandle(conn: ActiveUpstreamConnection): Promise<void> { // 彻底关闭单个上游连接并按进程组树级回收 stdio 父子进程（修复 S11）
    conn.closedByHub = true; // 标记为主动关闭以抑制意外退出重连逻辑
    this.stopHealthCheck(conn.serverId, conn); // 停止该连接绑定的周期探活定时器
    try {
      await conn.client.close(); // 优雅关闭 MCP Client 与底层 Transport
    } catch {
      try {
        await conn.transport.close(); // 兜底直接关闭传输层
      } catch {
        // 忽略已断连异常
      }
    }
    if (conn.transport instanceof ProcessGroupStdioTransport) { // SDK 已断开时仍直接调用幂等回收入口
      await conn.transport.close(); // 等待同一次进程树与哨兵清理
      this.trackedStdioInstances.get(conn.serverId)?.delete(conn.transport.instanceTag); // 回收完成后清除登记
    } // 结束 stdio 收尾
  }

  /**
   * 仅当 fetchRevision 精确匹配当前活跃配置的 configRevision（且服务未被删除）时才写入缓存，防止迟到旧列表污染缓存（TC-019）。
   */
  async commitFetchedTools(serverId: string, fetchRevision: number, tools: readonly Tool[]): Promise<boolean> {
    const live = this.getLiveServer(serverId); // 实时复核最新配置版本
    if (!live || live.configRevision !== fetchRevision) { // 服务已删除或修订号已递增 -> 丢弃迟到回包
      return false; // 明确返回未落盘
    }
    await this.cache.set(serverId, fetchRevision, tools); // 修订号匹配才原子落盘缓存
    this.onToolsChanged?.(serverId); // 通知相关活跃会话工具集刷新
    return true; // 返回已采纳
  }

  private handleUnexpectedDisconnect(conn: ActiveUpstreamConnection, reason: string): void { // 统一幂等处理 stdio/http/sse 意外断连：清理失效连接与探活并触发退避重连
    if (this.disposed || conn.closedByHub) return;
    conn.closedByHub = true; // 立即置位，确保后续同连接 onerror/onclose 绝不重复计数
    this.stopHealthCheck(conn.serverId, conn); // 立即停止该失效连接的探活定时器
    if (this.connections.get(conn.serverId) === conn) {
      this.connections.delete(conn.serverId); // 摘除失效句柄
    }
    if (conn.transport instanceof ProcessGroupStdioTransport) { // 包装器先退出时回收脱离会话的后代
      void conn.transport.close().catch(() => undefined).finally(() => { // 与后续停用、替换及卸载共用在途清理
        if (conn.instanceTag) {
          this.trackedStdioInstances.get(conn.serverId)?.delete(conn.instanceTag);
        }
      });
    } else {
      void this.closeConnectionHandle(conn).catch(() => undefined); // 异步清理已断连的 HTTP/SSE 底层资源
    }
    const live = this.getLiveServer(conn.serverId);
    if (!live || !live.enabled || live.configRevision !== conn.configRevision) {
      return; // 旧修订或已停用/删除连接断连不得覆写新修订状态
    }
    this.setRuntimeState(conn.serverId, {
      status: "degraded",
      reconnecting: true,
      lastError: reason,
      pid: null,
    });
    this.scheduleReconnect(conn.serverId, conn.configRevision); // 统一按 1s/3s/9s 退避最多重连 3 次
  }

  private scheduleReconnect(serverId: string, failedRevision: number): void { // stdio / http / sse 断连后按 1s/3s/9s 最多重连 3 次，超限标 offline
    if (this.disposed) return; // 池已销毁不再重连
    const live = this.getLiveServer(serverId); // 确认服务仍存在、启用且为同修订版本
    if (!live || !live.enabled || live.configRevision !== failedRevision) {
      return; // 已删除、停用或版本已切换，禁止重连旧端（TC-019）
    }

    const delays = this.getReconnectDelaysMs(); // 读取退避序列（默认 [1000, 3000, 9000]）
    const currentState = this.runtimeStates.get(serverId); // 读取当前重连计数
    const nextAttempt = (currentState?.reconnectAttempts ?? 0) + 1; // 计算下一次重连序号

    if (nextAttempt > delays.length) { // 超过 3 次重连上限 -> 标 offline，等待手动 pcc.mcp.restart_server
      this.cancelReconnectTimer(serverId);
      this.stopHealthCheck(serverId);
      this.setRuntimeState(serverId, {
        status: "offline",
        reconnecting: false,
        reconnectAttempts: delays.length,
        pid: null,
        lastError: `${live.transport} 上游 '${serverId}' 连续重连 ${delays.length} 次失败，已离线等待手动重启`,
      });
      return;
    }

    const delayMs = delays[nextAttempt - 1]; // 提取当前退避等待时间
    this.setRuntimeState(serverId, {
      status: "degraded",
      reconnecting: true,
      reconnectAttempts: nextAttempt,
      pid: null,
    });
    this.testHooks.onReconnectScheduled?.({ serverId, attempt: nextAttempt, delayMs }); // 通知测试观测退避序列

    this.cancelReconnectTimer(serverId); // 清理旧定时器避免重叠调度
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(serverId); // 移除已完成句柄
      void this.attemptReconnect(serverId, failedRevision, nextAttempt); // 发起本次重连尝试
    }, delayMs);
    timer.unref?.(); // 不阻塞进程退出
    this.reconnectTimers.set(serverId, timer); // 登记活跃重连定时器
  }

  private async attemptReconnect(serverId: string, expectedRevision: number, attempt: number): Promise<void> { // 执行单次定时重连尝试
    if (this.disposed) return;
    const live = this.getLiveServer(serverId);
    if (!live || !live.enabled || live.configRevision !== expectedRevision) return; // 已变更或删除停止重连
    try {
      await this.ensureConnectedAndSynced(live, { preserveReconnectCount: true }); // 重连并刷新工具列表
      // 若此时连接仍稳定存活，则清零重连计数并标记就绪
      const active = this.connections.get(serverId);
      if (active && active.configRevision === expectedRevision && !active.closedByHub) {
        this.setRuntimeState(serverId, {
          status: "ready",
          reconnecting: false,
          reconnectAttempts: 0,
          lastError: null,
        });
      }
    } catch (err) {
      if (this.disposed) return;
      const latest = this.getLiveServer(serverId);
      if (!latest || !latest.enabled || latest.configRevision !== expectedRevision) return; // 竞态变更/停用不再覆写状态
      if (this.connections.has(serverId) || this.reconnectTimers.has(serverId)) {
        return; // 已恢复活跃连接或已由 handleUnexpectedDisconnect 调度下一次重连，严禁回退计数或双调度
      }
      const currentState = this.runtimeStates.get(serverId);
      if (currentState?.status === "offline" && !currentState.reconnecting) {
        return; // 已在本次断连中达到重连上限转入 offline，不回退覆盖
      }
      const msg = this.redactor.redactString((err as Error)?.message ?? "reconnect failed");
      this.setRuntimeState(serverId, {
        status: "degraded",
        reconnecting: true,
        reconnectAttempts: Math.max(currentState?.reconnectAttempts ?? 0, attempt),
        lastError: msg,
        pid: null,
      });
      this.scheduleReconnect(serverId, expectedRevision); // 失败则继续下一次退避或进入 offline
    }
  }

  private async connectInternal(server: McpStoredServer, preserveReconnectCount = false): Promise<ActiveUpstreamConnection> { // 建立并初始化单个上游连接
    const fetchRevision = server.configRevision; // 捕获本次建连对应的修订号
    const prevAttempts = preserveReconnectCount ? (this.runtimeStates.get(server.serverId)?.reconnectAttempts ?? 0) : 0;
    this.setRuntimeState(server.serverId, {
      status: "connecting",
      reconnectAttempts: prevAttempts,
    });

    const { transport, stderrChunks } = this.createTransport(server); // 创建对应协议传输器
    const client = new Client(
      { name: "paseo-control-center-hub", version: "0.1.0" },
      { capabilities: {} },
    );

    const conn: ActiveUpstreamConnection = {
      serverId: server.serverId,
      configRevision: fetchRevision,
      transportKind: server.transport,
      client,
      transport,
      pid: null,
      pgid: null,
      instanceTag: transport instanceof ProcessGroupStdioTransport ? transport.instanceTag : null, // 固化本次 stdio 无害实例标记（修复 S11）
      closedByHub: false,
    };

    try {
      await withTimeout(
        client.connect(transport),
        this.getInitTimeoutMs(),
        `MCP upstream '${server.serverId}' initialize timeout after ${this.getInitTimeoutMs()}ms`,
      ); // 带初始化超时执行 MCP handshake

      // 建连后二次核对是否已被新修订或删除淘汰，避免竞态泄漏连接
      const latestAfterConnect = this.getLiveServer(server.serverId);
      const stdioPid = transport instanceof ProcessGroupStdioTransport ? transport.pid : null;
      const stdioPgid = transport instanceof ProcessGroupStdioTransport ? transport.pgid : null;
      (conn as { pid: number | null }).pid = stdioPid;
      (conn as { pgid: number | null }).pgid = stdioPgid;
      this.trackStdioInstance(server.serverId, transport); // 登记进程组与实例标记供淘汰/卸载树级回收（修复 S11）

      if (this.disposed || !latestAfterConnect || !latestAfterConnect.enabled || latestAfterConnect.configRevision !== fetchRevision) {
        await this.closeConnectionHandle(conn); // 已被淘汰则立刻关闭新连并回收整棵子进程树
        throw new Error(`MCP upstream '${server.serverId}' superseded during connect (rev ${fetchRevision})`);
      }

      // 绑定下游意外断连监听并串联 SDK Protocol.connect 注册的默认 onclose/onerror（保障挂起请求即时 reject 与断连自愈）
      const prevOnClose = transport.onclose; // 保留 Protocol.connect 已挂载的默认断连处理函数
      transport.onclose = () => {
        prevOnClose?.(); // 先触发 SDK 内部 _onclose 清理挂起响应与定时器
        const stderrNote = stderrChunks.length > 0 ? ` (${stderrChunks[stderrChunks.length - 1]})` : "";
        this.handleUnexpectedDisconnect(
          conn,
          `MCP upstream '${server.serverId}' disconnected unexpectedly${stderrNote}`,
        );
      };

      if (server.transport === "http" || server.transport === "sse") { // HTTP/SSE 底层传输网络错误即时清理并触发退避重连
        const prevOnError = transport.onerror;
        transport.onerror = (err: Error) => {
          prevOnError?.(err);
          if (conn.closedByHub || this.disposed) return;
          if (isNetworkDisconnectError(err)) {
            this.handleUnexpectedDisconnect(
              conn,
              `MCP upstream '${server.serverId}' transport disconnected: ${err.message}`,
            );
          }
        };
      }

      // 订阅上游主动推送的 notifications/tools/list_changed，及时按当前修订号刷新缓存
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        if (conn.closedByHub || this.disposed) return;
        try {
          await this.fetchAndCacheTools(conn); // 重新拉取并按 configRevision 核验写入
        } catch (err) {
          if ((conn.transportKind === "http" || conn.transportKind === "sse") && isNetworkDisconnectError(err)) {
            const safeErr = this.redactor.redactString((err as Error)?.message ?? "tools/list disconnected");
            this.handleUnexpectedDisconnect(conn, safeErr);
          }
          // 单上游刷新失败隔离不波及其他上游
        }
      });

      this.cancelReconnectTimer(server.serverId); // 成功建连后取消任何残余旧重连定时器
      this.connections.set(server.serverId, conn); // 存入单实例复用连接池
      this.setRuntimeState(server.serverId, {
        status: "ready",
        reconnecting: false,
        lastError: null,
        lastUsedAt: this.clock.monotonicNow(),
        pid: stdioPid,
      });
      this.startHealthCheck(conn); // 对已连接的 HTTP/SSE 上游启动周期性轻量探活（不刷新 lastUsedAt）
      return conn;
    } catch (err) {
      const stdioPid = transport instanceof ProcessGroupStdioTransport ? transport.pid : null;
      const stdioPgid = transport instanceof ProcessGroupStdioTransport ? transport.pgid : null;
      (conn as { pid: number | null }).pid = stdioPid;
      (conn as { pgid: number | null }).pgid = stdioPgid;
      this.trackStdioInstance(server.serverId, transport); // 建连异常亦登记进程组与实例标记确保树级回收（修复 S11）
      await this.closeConnectionHandle(conn); // 建连失败立即清理句柄与整棵子进程树
      const stderrNote = stderrChunks.length > 0 ? ` | stderr: ${stderrChunks[stderrChunks.length - 1]}` : "";
      const safeErr = this.redactor.redactString(`${(err as Error)?.message ?? String(err)}${stderrNote}`);
      const live = this.getLiveServer(server.serverId);
      if (!this.disposed && live?.enabled && live.configRevision === fetchRevision && !this.connections.has(server.serverId)) {
        this.setRuntimeState(server.serverId, {
          status: preserveReconnectCount ? "degraded" : "offline",
          reconnecting: preserveReconnectCount,
          lastError: safeErr,
          pid: null,
        });
      }
      throw new Error(safeErr); // 向上抛脱敏异常
    }
  }

  private async fetchAndCacheTools(conn: ActiveUpstreamConnection): Promise<Tool[]> { // 从已连接上游循环消费 nextCursor 分页拉全工具列表，在版本门禁下一次性写入缓存（修复 S10）
    const fetchRevision = conn.configRevision; // 记录抓取发起时的配置修订号
    const totalTimeoutMs = this.getInitTimeoutMs(); // 整轮分页共享总超时预算
    const deadline = Date.now() + totalTimeoutMs; // 计算总截止时间戳
    const allTools: Tool[] = []; // 累积全部分页工具
    const seenToolNames = new Set<string>(); // 防止跨页重复工具名
    const seenCursors = new Set<string>(); // 防止重复 nextCursor 死循环
    let cursor: string | undefined; // 当前分页游标

    let exhaustedAllPages = false; // 标记是否消费至最后一页（nextCursor 为空），防止截断提交不完整缓存（修复 S10）
    for (let page = 0; page < MAX_TOOLS_LIST_PAGES; page += 1) { // 有界分页消费（上限 50 页）
      const remainingMs = deadline - Date.now(); // 剩余超时预算
      if (remainingMs <= 0) {
        throw new Error(`MCP upstream '${conn.serverId}' tools/list pagination timeout after ${totalTimeoutMs}ms`);
      }
      const listed = await withTimeout(
        conn.client.listTools(cursor !== undefined ? { cursor } : undefined),
        remainingMs,
        `MCP upstream '${conn.serverId}' tools/list timeout after ${totalTimeoutMs}ms`,
      );
      for (const tool of listed.tools ?? []) { // 合并当前页工具并去重
        if (!seenToolNames.has(tool.name)) {
          seenToolNames.add(tool.name);
          allTools.push(tool);
        }
      }
      const nextCursor = typeof listed.nextCursor === "string" && listed.nextCursor.length > 0 ? listed.nextCursor : undefined; // 提取下一页游标
      if (!nextCursor) { // 无更多分页时正常完成分页
        exhaustedAllPages = true;
        break;
      }
      if (seenCursors.has(nextCursor)) { // 检测到重复游标显式抛出循环错误，绝不提交不完整列表并保留上一份完整缓存（修复 S10）
        throw new Error(
          `MCP upstream '${conn.serverId}' tools/list pagination cycle detected (duplicate nextCursor '${nextCursor}')`,
        );
      }
      seenCursors.add(nextCursor); // 记录已消费游标
      cursor = nextCursor; // 推进至下一页
    }
    if (!exhaustedAllPages) { // 达到 50 页上限仍存在非空 nextCursor：显式抛出截断错误，绝不覆盖上一份完整缓存（修复 S10）
      throw new Error(
        `MCP upstream '${conn.serverId}' tools/list pagination truncated: exceeded ${MAX_TOOLS_LIST_PAGES} pages limit with non-empty nextCursor`,
      );
    }

    if (this.testHooks.onBeforeCacheWrite) { // 测试接缝：允许在写缓存前挂起模拟迟到回包（TC-019 / CR-S09）
      await this.testHooks.onBeforeCacheWrite({
        serverId: conn.serverId,
        fetchRevision,
        tools: allTools,
      });
    }
    await this.commitFetchedTools(conn.serverId, fetchRevision, allTools); // 严格核对 fetchRevision === live.configRevision 后一次性落盘
    return allTools;
  }

  /**
   * 首次发现按需有界加载（修复 S08）：按 `${serverId}:${configRevision}` 共享在途发现 Promise，
   * 并发发现等待同一在途加载完成；若首轮因短暂离线失败则清除在途态允许后续有界重试；已有同版本缓存时 0 网络 I/O 即时返回。
   */
  async ensureDiscoveredForRevision(server: McpStoredServer, timeoutCapMs = 5_000): Promise<void> {
    if (!server.enabled || this.disposed) return; // 停用或池已销毁跳过
    const cached = this.cache.get(server.serverId); // 检查当前版本缓存是否已就绪
    if (cached && cached.configRevision === server.configRevision) return; // 已有当前版本缓存直接跳过（0 I/O）
    const flightKey = `${server.serverId}:${server.configRevision}`; // 按 serverId + configRevision 隔离在途发现单飞键（修复 S08）
    const existingFlight = this.discoveryInFlight.get(flightKey); // 检查是否已有同版本在途发现
    if (existingFlight) { // 并发二次发现共享同一在途 Promise，等待其填充缓存后再返回（修复 S08）
      return existingFlight;
    }
    const discoveryTask = (async () => { // 发起单次有界按需发现，失败后不永久锁定同 revision
      try {
        const boundTimeout = Math.min(this.getInitTimeoutMs(), timeoutCapMs); // 有界超时避免拖死首次 list/find
        await withTimeout(
          this.ensureConnectedAndSynced(server, { forceRefreshTools: false }),
          boundTimeout,
          `MCP upstream '${server.serverId}' on-demand discovery timeout after ${boundTimeout}ms`,
        );
      } catch {
        // 单上游短暂不可达隔离，finally 清除在途态后允许后续发现按有界超时重试恢复（修复 S08）
      }
    })().finally(() => { // 无论成功或短暂失败均清除在途占位，杜绝同 revision 永久跳过（修复 S08）
      if (this.discoveryInFlight.get(flightKey) === discoveryTask) {
        this.discoveryInFlight.delete(flightKey);
      }
    });
    this.discoveryInFlight.set(flightKey, discoveryTask); // 登记在途发现 Promise
    return discoveryTask; // 等待本次按需发现完成
  }

  private requireCredentials(server: McpStoredServer) { // 所有连接与复用入口共用失败条件
    const credentials = resolveMcpServerCredentials(server, this.secrets, this.paths.getEnv()); // 仅使用受控环境与 Vault
    if (credentials.missing.length) throw new Error("MCP_CREDENTIALS_REQUIRED: MCP 上游尚未补齐凭据"); // 错误不包含源值
    return credentials; // 供传输构造使用
  }

  async ensureConnectedAndSynced(
    server: McpStoredServer,
    options: { forceRefreshTools?: boolean; preserveReconnectCount?: boolean } = {},
  ): Promise<ActiveUpstreamConnection> { // 确保指定上游已按最新 configRevision 建连且同步工具元数据
    if (!server.enabled) {
      throw new Error(`MCP upstream '${server.serverId}' is disabled`);
    }
    this.requireCredentials(server); // 即使已有连接，也拒绝当前无法解析的配置
    const existing = this.connections.get(server.serverId); // 检查池中现有连接
    if (existing && existing.configRevision === server.configRevision && !existing.closedByHub) {
      this.setRuntimeState(server.serverId, { lastUsedAt: this.clock.monotonicNow() }); // 刷新活跃时间戳
      if (options.forceRefreshTools || !this.cache.getTools(server.serverId, server.configRevision).length) {
        const cached = this.cache.get(server.serverId);
        if (options.forceRefreshTools || !cached || cached.configRevision !== server.configRevision) {
          try {
            await this.fetchAndCacheTools(existing); // 补齐或强制刷新工具缓存
          } catch (err) {
            if ((existing.transportKind === "http" || existing.transportKind === "sse") && isNetworkDisconnectError(err)) {
              const safeMsg = this.redactor.redactString((err as Error)?.message ?? "tools/list disconnected");
              this.handleUnexpectedDisconnect(existing, safeMsg);
            }
            throw err;
          }
        }
      }
      return existing;
    }

    if (existing) { // 修订号已变化则先关闭旧连接
      this.connections.delete(server.serverId);
      await this.closeConnectionHandle(existing);
    }

    // 单上游按修订号建连 singleflight，防止同 serverId 同版本并发触发重复拉起且避免新版本误等旧版本
    const existingInFlight = this.connectInFlight.get(server.serverId);
    if (existingInFlight && existingInFlight.revision === server.configRevision) {
      return existingInFlight.promise;
    }
    const inflightPromise = (async () => {
      const fetchRevision = server.configRevision;
      const conn = await this.connectInternal(server, options.preserveReconnectCount ?? false);
      try {
        await this.fetchAndCacheTools(conn); // 建连成功后立即拉取并缓存当前修订版工具元数据
      } catch (err) {
        await this.closeConnectionHandle(conn);
        if (this.connections.get(server.serverId) === conn) {
          this.connections.delete(server.serverId);
        }
        const safeMsg = this.redactor.redactString((err as Error)?.message ?? "tools/list failed");
        const live = this.getLiveServer(server.serverId);
        const currentState = this.runtimeStates.get(server.serverId);
        const handledByReconnectFlow =
          Boolean(options.preserveReconnectCount) &&
          (this.reconnectTimers.has(server.serverId) || (currentState?.status === "offline" && !currentState.reconnecting));
        if (
          !this.disposed &&
          live?.enabled &&
          live.configRevision === fetchRevision &&
          !this.connections.has(server.serverId) &&
          !handledByReconnectFlow
        ) {
          this.setRuntimeState(server.serverId, {
            status: options.preserveReconnectCount ? "degraded" : "offline",
            reconnecting: Boolean(options.preserveReconnectCount),
            lastError: safeMsg,
            pid: null,
          });
        }
        throw new Error(safeMsg);
      }
      return conn;
    })();
    this.connectInFlight.set(server.serverId, { revision: server.configRevision, promise: inflightPromise });
    try {
      return await inflightPromise;
    } finally {
      if (this.connectInFlight.get(server.serverId)?.promise === inflightPromise) {
        this.connectInFlight.delete(server.serverId);
      }
    }
  }

  /**
   * 调用指定上游的单个工具：受单次 callTimeoutMs（或显式 options.timeoutMs）保护，超时/崩溃严格故障隔离且零自动盲重放（03 §4.5 / TC-016）。
   */
  async callTool(
    server: McpStoredServer,
    toolName: string,
    args: Record<string, unknown> = {},
    options?: { timeoutMs?: number },
  ): Promise<CallToolResult> {
    const startMs = this.clock.monotonicNow();
    const totalTimeoutMs =
      typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.trunc(options.timeoutMs)
        : this.getCallTimeoutMs(); // 优先采用显式受控超时预算，否则回退默认配置
    const conn =
      options?.timeoutMs !== undefined
        ? await withTimeout(
            this.ensureConnectedAndSynced(server),
            totalTimeoutMs,
            `MCP upstream '${server.serverId}' connect timed out after ${totalTimeoutMs}ms`,
          )
        : await this.ensureConnectedAndSynced(server); // 复用现有单实例或按需建连
    this.setRuntimeState(server.serverId, { lastUsedAt: this.clock.monotonicNow() }); // 刷新活跃时间防止空闲回收
    const elapsedConnectMs = Math.max(0, this.clock.monotonicNow() - startMs);
    const timeoutMs =
      options?.timeoutMs !== undefined ? Math.max(1, totalTimeoutMs - elapsedConnectMs) : totalTimeoutMs;
    const controller = new AbortController(); // 用于超时后立即中止底层请求
    try {
      const result = await withTimeout(
        conn.client.callTool(
          { name: toolName, arguments: args },
          undefined,
          { signal: controller.signal, timeout: timeoutMs },
        ),
        timeoutMs,
        `MCP upstream '${server.serverId}' tool '${toolName}' timed out after ${totalTimeoutMs}ms (no blind retry)`,
      );
      this.setRuntimeState(server.serverId, {
        status: "ready",
        lastError: null,
        lastUsedAt: this.clock.monotonicNow(),
      });
      return result as CallToolResult; // 返回上游原始结构化结果
    } catch (err) {
      controller.abort(); // 超时或异常立即中止挂起请求，绝不重放
      const safeMessage = this.redactor.redactString((err as Error)?.message ?? "MCP upstream call failed");
      if ((server.transport === "http" || server.transport === "sse") && isNetworkDisconnectError(err)) {
        // HTTP/SSE 命中网络断连错误时清理失效连接并触发退避重连自愈（不永久标死 offline，仍抛本次错误零盲重放）
        this.handleUnexpectedDisconnect(conn, safeMessage);
      } else {
        const isTimeout = safeMessage.toLowerCase().includes("timed out") || safeMessage.toLowerCase().includes("timeout");
        this.setRuntimeState(server.serverId, {
          status: isTimeout ? "degraded" : "offline",
          lastError: safeMessage,
        });
      }
      throw new Error(safeMessage); // 向上抛脱敏故障，其他上游 100% 隔离不受影响
    }
  }

  /**
   * 按 03 §4.3 立即淘汰指定 serverId 的旧连接、旧重连定时器与旧缓存（用于 upsert 替换、Magpie 覆盖、restart、delete）。
   */
  async invalidateServer(serverId: string, options: { clearCache?: boolean; resetReconnectCount?: boolean } = {}): Promise<void> {
    this.cancelReconnectTimer(serverId); // 立即停止挂起中的旧重连定时器
    this.stopHealthCheck(serverId); // 立即停止周期探活定时器
    this.connectInFlight.delete(serverId); // 解除旧修订版本在途建连占位防后续新版本误挂起
    for (const key of [...this.discoveryInFlight.keys()]) { // 清理该上游旧版本在途按需发现键（修复 S08）
      if (key.startsWith(`${serverId}:`)) {
        this.discoveryInFlight.delete(key);
      }
    }
    const conn = this.connections.get(serverId); // 查找旧连接
    if (conn) {
      this.connections.delete(serverId); // 从连接池立即摘除
      await this.closeConnectionHandle(conn); // 立即关闭连接并终止旧 stdio 进程树
    }
    await this.cleanupTrackedStdioInstances(serverId); // 兜底回收该上游曾启动的全部进程组与独立会话孙子进程（修复 S11）
    if (options.clearCache !== false) { // 默认清除该 serverId 的工具元数据缓存（不影响其他 serverId）
      await this.cache.delete(serverId);
    }
    if (options.resetReconnectCount) { // 重启或覆盖时重置故障计数
      this.runtimeStates.delete(serverId);
    } else {
      const prev = this.runtimeStates.get(serverId);
      if (prev) {
        this.runtimeStates.set(serverId, { ...prev, pid: null });
      }
    }
    this.onStateChanged?.(serverId); // 广播状态变化
  }

  /**
   * 手动重启指定上游：清理旧连接与旧缓存、清零离线计数并按最新配置重新建连同步工具列表。
   */
  async restartServer(server: McpStoredServer): Promise<void> {
    await this.invalidateServer(server.serverId, { clearCache: true, resetReconnectCount: true }); // 彻底清理旧状态
    if (!server.enabled) { // 若当前为禁用态则停在 disabled
      this.setRuntimeState(server.serverId, { status: "disabled", lastError: null, reconnectAttempts: 0, pid: null });
      return;
    }
    await this.ensureConnectedAndSynced(server, { forceRefreshTools: true, preserveReconnectCount: false }); // 建连并刷新工具列表
  }

  async syncAllEnabledServers(): Promise<void> { // 并行预热全部启用中的上游（单上游失败隔离不影响其余上游）
    const cfg = normalizeMcpStoredConfig(this.config.read<unknown>("mcp"));
    await Promise.allSettled(
      cfg.servers
        .filter((server) => server.enabled)
        .map((server) => this.ensureConnectedAndSynced(server)),
    );
  }

  async reapIdleConnections(): Promise<number> { // 回收超过 idleTimeoutMs（默认 10m）未使用的活跃连接（保留元数据缓存）
    const now = this.clock.monotonicNow();
    const idleLimit = this.getIdleTimeoutMs();
    let reaped = 0;
    for (const [serverId, conn] of [...this.connections.entries()]) {
      const state = this.runtimeStates.get(serverId);
      const lastUsed = state?.lastUsedAt ?? 0;
      if (now - lastUsed >= idleLimit) { // 达到空闲阈值关闭底层连接释放资源
        this.connections.delete(serverId);
        this.stopHealthCheck(serverId, conn); // 空闲回收同步清理探活定时器
        await this.closeConnectionHandle(conn);
        this.setRuntimeState(serverId, { pid: null });
        reaped += 1;
      }
    }
    return reaped;
  }

  getActivePid(serverId: string): number | null { // 读取指定上游当前活跃 stdio PID（供生命周期与 TC-019 断言）
    return this.connections.get(serverId)?.pid ?? null;
  }

  /**
   * B1a：零落盘、零池状态副作用的临时 MCP 握手与 tools/list 探测。
   * 无论成功、握手失败或超时（上限 <=10s），finally 中强制关闭临时 Client/Transport 并回收 stdio 进程树。
   */
  async probeDraft(
    draftServer: Pick<
      McpStoredServer,
      "serverId" | "name" | "transport" | "command" | "args" | "cwd" | "url" | "env" | "envSecretRefs" | "headers" | "headerSecretRefs"
    >,
    options: { timeoutMs?: number; extraSecretsToRedact?: readonly string[] } = {},
  ): Promise<{ tools: Tool[]; estimatedUtf8Bytes: number; spawnedPid: number | null }> {
    const effectiveTimeoutMs = Math.min(Math.max(50, options.timeoutMs ?? this.getInitTimeoutMs()), 10_000); // 探测总超时硬封顶 <=10s
    const credentials = resolveMcpServerCredentials(draftServer, this.secrets, this.paths.getEnv());
    if (credentials.missing.length > 0) {
      throw new Error("MCP_CREDENTIALS_REQUIRED: MCP 上游草稿存在未补齐的敏感凭据");
    }

    // 使用克隆脱敏器隔离临时草稿凭据，既彻底清洗错误与 stderr，又不污染全局 Redactor
    const localRedactor = this.redactor.clone();
    const registerWithBearerBody = (secret: string): void => {
      localRedactor.registerSecret(secret);
      const authMatch = /^(?:Bearer|Basic)\s+(.+)$/i.exec(secret.trim());
      if (authMatch?.[1]) {
        localRedactor.registerSecret(authMatch[1]);
      }
    };
    for (const secret of credentials.resolvedSecrets) {
      registerWithBearerBody(secret);
    }
    for (const extra of options.extraSecretsToRedact ?? []) {
      registerWithBearerBody(extra);
    }
    for (const [k, v] of Object.entries(credentials.env)) {
      if (Object.hasOwn(draftServer.envSecretRefs ?? {}, k) || isSensitiveKeyValue(k, v) || isSensitiveConfigKey(k)) {
        registerWithBearerBody(v);
      }
    }
    for (const v of Object.values(credentials.headers)) {
      registerWithBearerBody(v);
    }

    const abortController = new AbortController();
    const stderrChunks: string[] = [];
    let transport: Transport;
    if (draftServer.transport === "stdio") {
      if (!draftServer.command || !draftServer.command.trim()) {
        throw new Error("INVALID_SERVER_CONFIG: stdio 上游必须提供 command");
      }
      const stdioTransport = new ProcessGroupStdioTransport({
        command: draftServer.command,
        args: draftServer.args ?? [],
        cwd: draftServer.cwd,
        env: { ...filterPlatformBaseEnv(this.paths.getEnv()), ...credentials.env },
      });
      stdioTransport.stderr.on("data", (chunk: Buffer | string) => {
        const text = localRedactor.redactString(typeof chunk === "string" ? chunk : chunk.toString("utf8")).trim();
        if (!text) return;
        stderrChunks.push(text);
        if (stderrChunks.length > 20) stderrChunks.shift();
      });
      transport = stdioTransport;
    } else {
      if (!draftServer.url || !draftServer.url.trim()) {
        throw new Error(`INVALID_SERVER_CONFIG: ${draftServer.transport} 上游必须提供有效 url`);
      }
      const targetUrl = new URL(draftServer.url);
      const headers = credentials.headers;
      if (draftServer.transport === "http") {
        transport = new StreamableHTTPClientTransport(targetUrl, {
          requestInit: {
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
            signal: abortController.signal,
          },
        });
      } else {
        transport = new SSEClientTransport(targetUrl, {
          requestInit: {
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
            signal: abortController.signal,
          },
          eventSourceInit: {
            fetch: (input, init) => {
              const merged = new Headers(init?.headers);
              for (const [k, v] of Object.entries(headers)) {
                merged.set(k, v);
              }
              const reqController = new AbortController();
              const onAbort = () => reqController.abort();
              if (abortController.signal.aborted || init?.signal?.aborted) {
                reqController.abort();
              } else {
                abortController.signal.addEventListener("abort", onAbort, { once: true });
                init?.signal?.addEventListener("abort", onAbort, { once: true });
              }
              return fetch(input, {
                ...init,
                headers: merged,
                signal: reqController.signal,
              }).finally(() => {
                abortController.signal.removeEventListener("abort", onAbort);
                init?.signal?.removeEventListener("abort", onAbort);
              });
            },
          },
        });
      }
    }

    const client = new Client(
      { name: "paseo-control-center-probe", version: "0.1.0" },
      { capabilities: {} },
    );

    const deadline = Date.now() + effectiveTimeoutMs;
    let spawnedPid: number | null = null;
    try {
      const connectRemainingMs = Math.max(1, deadline - Date.now());
      await withTimeout(
        client.connect(transport),
        connectRemainingMs,
        `PROBE_TIMEOUT: MCP 草稿探测握手超时 (${effectiveTimeoutMs}ms)`,
      );
      if (transport instanceof ProcessGroupStdioTransport) {
        spawnedPid = transport.pid;
      }

      const allTools: Tool[] = [];
      const seenToolNames = new Set<string>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      let exhaustedAllPages = false;
      for (let page = 0; page < MAX_TOOLS_LIST_PAGES; page += 1) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          throw new Error(`PROBE_TIMEOUT: MCP 草稿探测 tools/list 超时 (${effectiveTimeoutMs}ms)`);
        }
        const listed = await withTimeout(
          client.listTools(cursor !== undefined ? { cursor } : undefined, {
            signal: abortController.signal,
            timeout: remainingMs,
          }),
          remainingMs,
          `PROBE_TIMEOUT: MCP 草稿探测 tools/list 超时 (${effectiveTimeoutMs}ms)`,
        );
        for (const tool of listed.tools ?? []) {
          if (!seenToolNames.has(tool.name)) {
            seenToolNames.add(tool.name);
            allTools.push(tool);
          }
        }
        const nextCursor =
          typeof listed.nextCursor === "string" && listed.nextCursor.length > 0 ? listed.nextCursor : undefined;
        if (!nextCursor) {
          exhaustedAllPages = true;
          break;
        }
        if (seenCursors.has(nextCursor)) {
          throw new Error("MCP 草稿探测检测到重复 tools/list 分页游标");
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      if (!exhaustedAllPages) {
        throw new Error(`MCP 草稿探测 tools/list 超过最大分页上限 (${MAX_TOOLS_LIST_PAGES} 页)`);
      }

      // 复用与 EndpointAuthorizer.evaluateEndpointBudget 完全同源的聚合工具名与 UTF-8 字节估算公式
      const qualifiedTools = allTools.map((tool) => ({
        ...tool,
        name: buildQualifiedToolName(draftServer.serverId, tool.name),
      }));
      const estimatedUtf8Bytes = computeToolsUtf8Bytes(qualifiedTools);
      return { tools: allTools, estimatedUtf8Bytes, spawnedPid };
    } catch (err) {
      abortController.abort(); // 超时或失败时立即中止挂起网络请求
      const stderrNote = stderrChunks.length > 0 ? ` | stderr: ${stderrChunks[stderrChunks.length - 1]}` : "";
      const safeMsg = localRedactor.redactString(`${(err as Error)?.message ?? String(err)}${stderrNote}`);
      throw new Error(safeMsg);
    } finally {
      abortController.abort(); // 无论成功或失败均中止残留请求
      try {
        await client.close();
      } catch {
        // 忽略已断连异常
      }
      try {
        await transport.close(); // 对 ProcessGroupStdioTransport 幂等执行进程树 SIGTERM->SIGKILL 与哨兵清理
      } catch {
        // 忽略已关闭传输异常
      }
    }
  }

  async dispose(): Promise<void> { // 销毁整个连接池：取消所有定时器、关闭所有连接并树级回收全部 stdio 进程组（修复 S11）
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();
    for (const entry of this.healthCheckTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.healthCheckTimers.clear();
    this.discoveryInFlight.clear(); // 清理所有在途按需发现记录（修复 S08）
    const conns = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(conns.map((conn) => this.closeConnectionHandle(conn)));
    const remainingServerIds = [...this.trackedStdioInstances.keys()]; // 兜底清理所有已断开但可能残留独立会话孙进程的实例（修复 S11）
    await Promise.allSettled(remainingServerIds.map((sid) => this.cleanupTrackedStdioInstances(sid)));
  }
}
