import { spawn } from "node:child_process"; // 改动原因：统一改用 spawn 驱动受控 Git 子进程；业务背景：P1-05/P1-06 需要所有执行器一致支持 SIGTERM->SIGKILL 升级并待进程退出后再释锁；影响范围：runGitBounded / runGitRaw / runGit / runGitWithStdin
import fsSync from "node:fs"; // 改动原因：引入同步 fs.realpathSync；业务背景：withRepoLock 需在入队前同步归一化仓根路径以保证并发调用严格 FIFO 且消除软链差异；影响范围：withRepoLock
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isSafePathSegment } from "../shared/schema";
import { sanitizeSecrets } from "./secret-sanitizer"; // 改动原因：引入统一凭据脱敏函数（DEC-MRA001-04）；业务背景：让 git-exec 错误出口同时脱敏 query/Bearer/token 与 URL userinfo；影响范围：sanitizeGitErrorMessage

export interface RunGitOptions {
  /** 命令超时毫秒数，默认 15_000ms。 */
  timeoutMs?: number;
  /** 允许作为正常结果返回的非 0 退出码列表（如 git diff --exit-code 的 1）。 */
  allowExit?: number[];
  /** 最大 stdout/stderr 缓冲字节数，默认 32MB。 */
  maxBuffer?: number;
  /** 额外环境变量覆盖。 */
  env?: NodeJS.ProcessEnv;
  /** 改动原因：新增可选 AbortSignal（DEC-MRA001-04）；业务背景：支持 MRA-001 取消规划/克隆/fetch 时立即向底层 Git 子进程发起受控终止；影响范围：runGitRaw / runGit / runGitWithStdin。 */
  signal?: AbortSignal; // 可选外部取消信号
  /** 改动原因：远端探测与克隆受限标记，启用后显式禁用 file/ext 协议（CR P2）；默认 false 不影响本地 bare path 调试/测试 push。 */
  disableUnsafeProtocols?: boolean;
}

export interface RunGitBoundedOptions {
  /** 最大 stdout 收集字节数（默认 512KB），超出立即截断并终止子进程 */
  maxBytes?: number;
  /** 命令超时毫秒数，默认 15_000ms */
  timeoutMs?: number;
  /** 允许作为正常结果返回的非 0 退出码列表 */
  allowExit?: number[];
  /** 额外环境变量覆盖 */
  env?: NodeJS.ProcessEnv;
  /** 改动原因：新增可选 AbortSignal；业务背景：与 RunGitOptions 对齐支持外部取消中止子进程；影响范围：runGitBounded。 */
  signal?: AbortSignal; // 可选外部取消信号
}

export interface RunGitBoundedResult {
  stdout: string;
  stdoutBuffer: Buffer; // 改动原因：暴露未解码原始 stdout Buffer；业务背景：Hunk 级写操作与 getFileDiff 需基于原始字节计算同源 diffHash 并保真 CRLF；影响范围：runGitBounded / git-engine / git-actions
  stdoutBytes: number;
  truncatedByBytes: boolean;
  hasNullByte: boolean;
}

/**
 * 改动原因：新增统一 Git 错误脱敏工具函数（Phase 2 安全基线）。
 * 业务背景：阻断 Git stderr/异常中的 URL user:pass、token-only URL 与 HTTP Authorization 头向 RPC/UI/日志泄漏。
 * 影响范围：runGit、runGitBounded、runGitWithStdin、git-actions 与 provisioner 错误出口。
 */
export function sanitizeGitErrorMessage(raw: string): string { // 统一遮盖 Git 错误文本中的敏感凭据并保留可读原因
  return sanitizeSecrets(raw); // 改动原因：委托统一脱敏器 sanitizeSecrets（DEC-MRA001-04）；业务背景：保持既有 ://***@ 与 Authorization: [REDACTED] 语义同时覆盖凭据 query/Bearer/token；影响范围：全部 Git 错误出口
} // 结束 sanitizeGitErrorMessage

/**
 * 改动原因：构造 Git 子进程安全环境变量，强制默认注入 `GIT_TERMINAL_PROMPT=0`（DEC-MRA001-04）。
 * 业务背景：阻断远端 401/未知主机认证时 Git 挂起等待终端交互输入，且保留调用方显式传入的隔离 env。
 * 影响范围：runGitBounded / runGitRaw / runGitWithStdin。
 */
function buildGitChildEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv { // 生成默认禁用终端交互提示的环境变量副本
  return { // 基于调用方传入 env 或当前进程 env 构造副本
    ...(env ?? process.env), // 保持调用方隔离环境语义不变
    GIT_TERMINAL_PROMPT: env?.GIT_TERMINAL_PROMPT ?? "0", // 默认强制注入 GIT_TERMINAL_PROMPT=0 禁用终端密码提示
  }; // 结束环境变量构造
} // 结束 buildGitChildEnv

const repoLocks = new Map<string, Promise<void>>(); // 改动原因：维护按规范仓根索引的进程内串行互斥锁队列；业务背景：串行化同仓 Git 写操作防止内部 .git/index.lock 竞态；影响范围：withRepoLock

/**
 * 改动原因：同步归一化仓库根目录路径作为锁键。
 * 业务背景：消除 macOS /var -> /private/var 等软链偏差，且同步求键保证并发调用严格按 FIFO 排队。
 * 影响范围：withRepoLock。
 */
function normalizeRepoLockKey(repoRoot: string): string { // 解析仓库根目录物理路径作为唯一锁键
  const resolved = path.resolve(repoRoot); // 先转为标准绝对路径
  try { // 优先通过 realpathSync 归一化物理路径
    return fsSync.realpathSync(resolved); // 返回真实物理路径
  } catch { // 目录尚不存在或不可访问时安全回退绝对路径
    return resolved; // 回退规范绝对路径
  } // 结束物理路径解析
} // 结束 normalizeRepoLockKey

/**
 * 改动原因：新增按 `repoRoot` 归一化串行化的异步互斥锁（DEC-MRP2001-03）。
 * 业务背景：保证同仓并发 Git 写操作互不重叠、跨仓互不阻塞，且异常/超时后必定释锁不卡死队列。
 * 影响范围：server/git-actions.ts 全部 8 类写操作与跨仓批量提交。
 */
export async function withRepoLock<T>( // 仓级异步串行锁入口
  repoRoot: string, // 目标仓库根目录（允许传入符号链接路径）
  fn: () => Promise<T>, // 临界区内待执行的异步任务
): Promise<T> { // 原样透传任务返回值或异常
  const key = normalizeRepoLockKey(repoRoot); // 同步归一化锁键确保并发排队严格 FIFO
  const prev = repoLocks.get(key) ?? Promise.resolve(); // 读取当前队尾 Promise
  let release!: () => void; // 声明本轮释放信号函数
  const gate = new Promise<void>((resolve) => { // 构造本轮独占门闩
    release = resolve; // 绑定释放回调
  }); // 结束门闩构造
  const tail = prev.then( // 将本轮门闩串联到队尾
    () => gate, // 前序成功时进入本轮门闩
    () => gate, // 前序失败时依然按序推进本轮门闩
  ); // 结束队尾串联
  repoLocks.set(key, tail); // 立即登记为最新队尾

  await prev.catch(() => {}); // 等待前序持锁任务彻底释放
  try { // 进入临界区执行受保护任务
    return await fn(); // 执行目标异步操作并返回结果
  } finally { // 无论成功、抛错或超时均确保释放锁与清理空键
    release(); // 放行下一个排队任务
    if (repoLocks.get(key) === tail) { // 仅当自身仍为队尾时清理 Map 防止内存泄漏
      repoLocks.delete(key); // 移除空闲锁条目
    } // 结束尾节点清理检查
  } // 结束临界区保护
} // 结束 withRepoLock

export interface RunGitRawResult { // 改动原因：导出原始退出码 Git 探测结果接口（P1-06）；业务背景：供 upstream 与 git config 探测严格区分正常缺项与超时/故障；影响范围：runGitRaw / server/git-actions.ts
  code: number | null; // 子进程退出码（被信号终止或启动失败时为 null）
  signal: NodeJS.Signals | null; // 终止信号名（正常退出时为 null）
  stdout: string; // UTF-8 解码后的 stdout 输出
  stderr: string; // UTF-8 解码后的 stderr 输出
  killed: boolean; // 是否由本执行器因超时或超缓冲主动终止
  timedOut: boolean; // 是否由超时触发终止（用于精确归类 GIT_TIMEOUT）
  errorMessage?: string; // 仅在超时、超缓冲、启动失败或外部信号终止时提供的脱敏错误说明
} // 结束 RunGitRawResult 定义

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024;
const DEFAULT_BOUNDED_BYTES = 512 * 1024;
const MAX_BOUNDED_STDERR_BYTES = 64 * 1024;
const DEFAULT_KILL_ESCALATION_DELAY_MS = 200; // 改动原因：定义 SIGTERM 到首次 SIGKILL 升级的默认等待窗口（P1-05）；业务背景：忽略 SIGTERM 的挂起子进程需在 200ms 后被升级强杀；影响范围：runGitBounded / runGitRaw / runGitWithStdin
const DEFAULT_KILL_RETRY_INTERVAL_MS = 5_000; // 改动原因：定义未收到进程退出确认前周期性重发 SIGKILL 的默认间隔（P1-05 / P2-01）；业务背景：严禁定时器在进程未确认退出前提前 settle 释锁，改为每 5s 重试强杀并记录超时诊断直至 exit/close；影响范围：runGitBounded / runGitRaw / runGitWithStdin

interface GitExecTestHooks { // 改动原因：定义测试专用执行器钩子接口（P1-05 / P1-06）；业务背景：允许单测注入受控子进程事件与短定时窗口以确定性验证超过 5.2s 未退出前仓锁持续阻塞；影响范围：configureGitExecForTest
  spawnFn: typeof spawn | null; // 可覆写的子进程派生函数（null 表示直接走原生 spawn("git", [...args])）
  killEscalationDelayMs: number; // 可覆写的 SIGTERM -> SIGKILL 升级间隔（默认 200ms）
  killRetryIntervalMs: number; // 可覆写的周期重发 SIGKILL 间隔（默认 5000ms）
} // 结束 GitExecTestHooks 接口

const activeGitExecHooks: GitExecTestHooks = { // 运行期生效的底层执行参数（默认保持生产常量）
  spawnFn: null, // 默认为 null，生产路径直接调用原生 spawn("git", [...args])
  killEscalationDelayMs: DEFAULT_KILL_ESCALATION_DELAY_MS, // 默认 200ms 升级窗口
  killRetryIntervalMs: DEFAULT_KILL_RETRY_INTERVAL_MS, // 默认 5000ms 周期重发窗口
}; // 结束默认钩子初始化

/**
 * 改动原因：导出仅限测试使用的执行器配置钩子 `configureGitExecForTest`（P1-05 / P1-06）。
 * 业务背景：支持在不修改公共执行函数签名的前提下注入受控 ChildProcess 事件与短重试周期，验证超过 5.2s 未退出前绝不提前 settle 释锁，不传参调用恢复生产默认值。
 * 影响范围：仅 tests/git-actions.test.ts。
 */
export function configureGitExecForTest( // 覆写或恢复测试用 spawn 与终止重试定时间隔
  overrides?: Partial<GitExecTestHooks>, // 传入局部覆写项；省略或传 undefined 恢复全部默认值
): void { // 原地刷新活动钩子
  activeGitExecHooks.spawnFn = overrides?.spawnFn ?? null; // 恢复或覆写 spawn 实现
  activeGitExecHooks.killEscalationDelayMs = overrides?.killEscalationDelayMs ?? DEFAULT_KILL_ESCALATION_DELAY_MS; // 恢复或覆写升级间隔
  activeGitExecHooks.killRetryIntervalMs = overrides?.killRetryIntervalMs ?? DEFAULT_KILL_RETRY_INTERVAL_MS; // 恢复或覆写周期重发间隔
} // 结束 configureGitExecForTest

function applyGitProtocolRestrictions(
  args: readonly string[],
  disableUnsafeProtocols?: boolean,
): readonly string[] {
  if (!disableUnsafeProtocols) return args;
  // 若调用方已显式传入相同的 protocol.*=never 禁用项则不重复拼接
  const joined = args.join("\0");
  const prefix: string[] = [];
  if (!joined.includes("protocol.file.allow=never")) {
    prefix.push("-c", "protocol.file.allow=never");
  }
  if (!joined.includes("protocol.ext.allow=never")) {
    prefix.push("-c", "protocol.ext.allow=never");
  }
  return prefix.length > 0 ? [...prefix, ...args] : args;
}

function spawnGitProcess( // 统一派生受控 git 子进程：生产直接调用原生 spawn("git", [...args])，仅测试显式注入时走钩子
  args: readonly string[], // 独立 argv 参数数组（无 shell 拼接）
  options: Parameters<typeof spawn>[2], // spawn 选项对象
) { // 返回 ChildProcess 实例
  if (activeGitExecHooks.spawnFn) { // 仅测试显式注入钩子时委托测试桩
    return activeGitExecHooks.spawnFn("git", [...args], options); // 调用测试受控子进程工厂
  } // 结束测试分支
  return spawn("git", [...args], options); // 生产路径直调原生无 shell spawn("git", [...args])
} // 结束 spawnGitProcess

/**
 * 改动原因：集中加固 `runGitBounded` 的终止与收口时序（P1-05 / P2-01）。
 * 业务背景：严格区分 `terminationRequested`（已请求终止）与 `settled`（子进程已确认退出或未 spawn 启动失败）：
 * 超时或达到 `maxBytes` 截断上限时先销毁管道、发送 `SIGTERM`，并在 200ms 后升级 `SIGKILL`、之后每 5000ms 周期重发 `SIGKILL` 并输出脱敏超时诊断；
 * 绝不在任何定时器中提前 settle；仅在收到 `exit`/`close` 确认子进程已退出（或未 spawn 成功触发 `error`）后才清理全部定时器并 settle 返回。
 * 影响范围：server/git-engine.ts (`getFileDiff`) 与 server/git-actions.ts (`executeHunkAction`)。
 */
export function runGitBounded(
  cwd: string,
  args: readonly string[],
  opts: RunGitBoundedOptions = {},
): Promise<RunGitBoundedResult> {
  const maxBytes = Math.max(1, opts.maxBytes ?? DEFAULT_BOUNDED_BYTES);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const allowExit = opts.allowExit ?? [];

  return new Promise((resolve, reject) => {
    const cmdPreview = `git ${args.slice(0, 4).join(" ")}`; // 提前构造命令预览用于预中止错误文案
    if (opts.signal?.aborted) { // 改动原因：支持已触发的 AbortSignal 零派生立即拒绝（DEC-MRA001-04）；业务背景：避免已取消任务仍派生子进程；影响范围：runGitBounded
      reject(new Error(sanitizeGitErrorMessage(`[${cmdPreview}] 执行已取消 (cwd=${cwd})`))); // 立即脱敏拒绝
      return; // 不派生任何子进程
    } // 结束预中止检查

    const child = spawnGitProcess(args, { // 经统一入口派生受控无 shell git 子进程
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildGitChildEnv(opts.env), // 改动原因：默认注入 GIT_TERMINAL_PROMPT=0（DEC-MRA001-04）；业务背景：防止 Git 挂起等待终端交互；影响范围：runGitBounded
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncatedByBytes = false;
    let hasNullByte = false;
    let spawned = typeof child.pid === "number" && child.pid > 0; // 改动原因：区分未 spawn 成功与已启动子进程（P1-05）；业务背景：仅未启动成功时允许 error 立即 settle，已启动进程必须等 exit/close；影响范围：runGitBounded
    let terminationRequested = false; // 区分已发起终止与已确认退出（P1-05）
    let pendingTerminationError: string | null = null; // 暂存超时终止待抛出文案直到子进程退出
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;
    let killRetryTimer: ReturnType<typeof setInterval> | null = null; // 改动原因：将 5.2s 提前 settle 兜底改为周期重发 SIGKILL（P1-05 / P2-01）；业务背景：未确认进程退出前严禁 settle 释放仓锁；影响范围：runGitBounded
    let loggedKillRetryWarning = false; // 避免周期重发时重复刷屏告警
    let onAbort: (() => void) | null = null; // 改动原因：保存 AbortSignal 监听句柄供收口时解除绑定防内存泄漏；业务背景：支持取消中止；影响范围：runGitBounded

    child.once("spawn", () => { // 监听 spawn 事件确保异步场景准确标记已启动子进程
      spawned = true; // 确认子进程已真实派生
    }); // 结束 spawn 监听

    const cleanupTimers = (): void => { // 仅在 Promise 真正 settle 时统一清理全部定时器，严禁在 requestTermination 中提前调用
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
      if (killRetryTimer) { // 改动原因：收口时回收周期性 SIGKILL 重发定时器；业务背景：P1-05 完整定时器生命周期管理；影响范围：runGitBounded
        clearInterval(killRetryTimer); // 停止周期重发
        killRetryTimer = null; // 置空引用
      } // 结束周期定时器清理
      if (opts.signal && onAbort) { // 改动原因：收口时解绑 AbortSignal 监听；业务背景：防止长生命周期信号累积监听器；影响范围：runGitBounded
        opts.signal.removeEventListener("abort", onAbort); // 移除取消监听
        onAbort = null; // 置空引用
      } // 结束取消监听清理
    };

    const settleResolve = (result: RunGitBoundedResult): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve(result);
    };

    const settleReject = (message: string): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(new Error(sanitizeGitErrorMessage(message)));
    };

    const settleAfterTermination = (): void => { // 仅在确认子进程已退出后调用的终止态收口逻辑（P1-05）
      if (pendingTerminationError !== null) {
        settleReject(pendingTerminationError);
        return;
      }
      const stdoutBuffer = Buffer.concat(stdoutChunks);
      settleResolve({
        stdout: stdoutBuffer.toString("utf8"),
        stdoutBuffer,
        stdoutBytes,
        truncatedByBytes: true,
        hasNullByte,
      });
    };

    const requestTermination = (errorMessage?: string): void => { // 改动原因：彻底禁止定时器提前 settle（P1-05 / P2-01）；业务背景：SIGTERM -> 200ms SIGKILL -> 每 5000ms 周期重发 SIGKILL，直至收到 exit/close 确认子进程退出才收口；影响范围：runGitBounded
      if (settled || terminationRequested) return;
      terminationRequested = true;
      clearTimeout(timeoutTimer);
      if (errorMessage) {
        pendingTerminationError = errorMessage;
      }
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // 忽略销毁流异常
      }
      if (child.exitCode !== null || child.signalCode !== null) { // 子进程若已在发信号前退出则直接收口
        settleAfterTermination();
        return;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // 忽略已退出进程异常
      }
      killEscalationTimer = setTimeout(() => { // 200ms 后进程仍未退出则升级 SIGKILL 并启动周期重发（绝不提前 settle）
        if (settled) return; // 已收口直接返回
        if (child.exitCode !== null || child.signalCode !== null) { // 定时触发瞬间若已确认退出则收口
          settleAfterTermination(); // 安全收口
          return; // 结束分支
        } // 结束已退出检查
        try {
          child.kill("SIGKILL"); // 首次升级强杀
        } catch {
          // 忽略已退出进程异常
        }
        killRetryTimer = setInterval(() => { // 改动原因：每 5000ms 周期重发 SIGKILL 直至确认退出（P1-05）；业务背景：杜绝子进程未退出即释锁导致并发污染；影响范围：runGitBounded
          if (settled) return; // 已收口忽略
          if (child.exitCode !== null || child.signalCode !== null) { // 仅当确认退出状态已落位才允许收口
            settleAfterTermination(); // 确认退出后收口
            return; // 结束分支
          } // 结束退出状态检查
          if (!loggedKillRetryWarning) { // 首次周期重发输出脱敏超时诊断
            loggedKillRetryWarning = true; // 仅记一次防刷屏
            console.warn(
              sanitizeGitErrorMessage(
                `[paseo-multi-repo] [${cmdPreview}] SIGKILL 后子进程仍未确认退出，持续重发 SIGKILL 并保持等待 (cwd=${cwd})`,
              ),
            ); // 输出脱敏诊断告警
          } // 结束首次告警
          try { // 周期性重发 SIGKILL
            child.kill("SIGKILL"); // 重发强杀信号
          } catch { // 忽略进程已退出异常
            // ignore
          } // 结束重发
        }, activeGitExecHooks.killRetryIntervalMs); // 绑定 5000ms 默认周期重试间隔
        killRetryTimer.unref?.(); // 不阻塞 Node 主进程自然退出
      }, activeGitExecHooks.killEscalationDelayMs); // 绑定 200ms 默认升级窗口
      killEscalationTimer.unref?.();
    };

    const timeoutTimer = setTimeout(() => { // 改动原因：超时仅请求终止而不立即 reject（P1-05）；业务背景：防止子进程未死即释放上层资源或锁；影响范围：runGitBounded
      requestTermination(`[${cmdPreview}] 执行超时 (${timeoutMs}ms, cwd=${cwd})`); // 发起 SIGTERM->SIGKILL 回收并在退出后拒绝
    }, timeoutMs);

    if (opts.signal) { // 改动原因：挂载 AbortSignal 触发受控终止（DEC-MRA001-04）；业务背景：确保取消时子进程先退出再收口；影响范围：runGitBounded
      onAbort = () => { // 取消回调
        requestTermination(`[${cmdPreview}] 执行已取消 (cwd=${cwd})`); // 触发 SIGTERM->SIGKILL 回收
      }; // 结束回调
      opts.signal.addEventListener("abort", onAbort, { once: true }); // 注册一次性监听
    } // 结束取消监听挂载

    child.stdout?.on("data", (chunk: Buffer) => {
      if (truncatedByBytes || terminationRequested || settled) return; // 改动原因：终止等待态下忽略残余分片；业务背景：保证截断切片精确不超过 maxBytes；影响范围：runGitBounded
      if (!hasNullByte && chunk.includes(0)) {
        hasNullByte = true;
      }

      if (stdoutBytes + chunk.length > maxBytes) {
        const remaining = maxBytes - stdoutBytes;
        if (remaining > 0) {
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes += remaining;
        }
        truncatedByBytes = true;
        requestTermination(); // 改动原因：超限后发起受控终止并等待进程退出再返回；业务背景：P1-05 回收未退出的 git diff 子进程；影响范围：runGitBounded
        return;
      }

      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (terminationRequested || settled || stderrBytes >= MAX_BOUNDED_STDERR_BYTES) return; // 改动原因：终止等待态下停止收集 stderr；业务背景：避免已销毁流继续分配内存；影响范围：runGitBounded
      const remaining = MAX_BOUNDED_STDERR_BYTES - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.on("error", (err) => { // 改动原因：明确区分未 spawn 成功与已启动子进程的 error 事件（P1-05）；业务背景：未启动成功无存活进程可立即收口，已启动子进程出错不得在未退出前提前 settle；影响范围：runGitBounded
      const errMsg = `[${cmdPreview}] 执行失败 (cwd=${cwd}): ${err.message}`; // 构造待脱敏错误文案
      if (!spawned || child.exitCode !== null || child.signalCode !== null) { // 确认无存活子进程时立即收口
        settleReject(errMsg); // 立即清理定时器并拒绝
        return; // 结束未启动分支
      } // 结束存活状态判定
      if (!terminationRequested) { // 已启动子进程触发 error 时发起受控终止并等待 exit/close 再收口
        requestTermination(errMsg); // 转入 SIGTERM -> SIGKILL 终止等待流程
      } else if (pendingTerminationError === null) { // 若此前为截断终止且尚无错误文案则记录错误
        pendingTerminationError = errMsg; // 保存错误待退出后上抛
      } // 结束已启动进程 error 处理
    });

    child.on("exit", () => { // 改动原因：监听 exit 在终止态立即收口（P1-05）；业务背景：确认子进程本身已退出即释锁，防止孤儿孙进程占用管道拖延 close；影响范围：runGitBounded
      if (terminationRequested) { // 正常退出仍留待 close 确保 stdout/stderr 刷新完毕，仅终止态在 exit 立即收口
        settleAfterTermination(); // 确认进程退出后清理定时器并 settle
      } // 结束终止态判断
    }); // 结束 exit 监听

    child.on("close", (code) => {
      if (settled) return;
      if (terminationRequested) { // 改动原因：兜底处理 close 先于或替代 exit 到达的终止态；业务背景：P1-05 保证终止结果必定落地；影响范围：runGitBounded
        settleAfterTermination(); // 收口终止态结果
        return; // 结束终止分支
      } // 结束终止态兜底

      const stdoutBuffer = Buffer.concat(stdoutChunks); // 改动原因：保留合并后的原始 stdout Buffer；业务背景：供 getFileDiff 与 Hunk 写操作计算原始字节同源 diffHash；影响范围：runGitBounded
      const stdout = stdoutBuffer.toString("utf8"); // 将原始 Buffer 解码为 UTF-8 字符串兼容既有调用方
      if (truncatedByBytes || code === 0 || (code !== null && allowExit.includes(code))) {
        settleResolve({ // 改动原因：复用统一成功收口函数；业务背景：确保收口与清理定时器原子一致；影响范围：runGitBounded
          stdout,
          stdoutBuffer, // 返回原始字节 Buffer 供上层字节级切分与哈希
          stdoutBytes,
          truncatedByBytes,
          hasNullByte,
        });
        return;
      }

      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
      settleReject(`[${cmdPreview}] 执行失败 (cwd=${cwd}, code=${String(code)}): ${stderrText || "git exit non-zero"}`); // 改动原因：复用统一脱敏拒绝入口；业务背景：满足全出口零凭据泄漏；影响范围：runGitBounded
    });
  });
}

/**
 * 改动原因：新增原始退出码 Git 探测执行器 `runGitRaw`（P1-06 + P1-05 / P2-01）。
 * 业务背景：向调用方暴露完整 `{ code, signal, stdout, stderr, killed, timedOut, errorMessage }`，
 * 以便精确区分正常缺项（如 `git config --get` 退出码 1 且无 stderr、或 `rev-parse @{u}` 无 upstream）与超时/配置损坏/执行故障；
 * 终止与释锁协议与 `runGitBounded`/`runGitWithStdin` 完全一致：`SIGTERM` -> 200ms `SIGKILL` -> 每 5000ms 周期重发 `SIGKILL` 并记录诊断，
 * 严禁任何定时器在确认进程退出前提前 settle；仅在收到 `exit`/`close`（或未 spawn 启动失败触发 `error`）后才清理定时器并 resolve。
 * 影响范围：runGit、server/git-actions.ts (`probeUpstreamRef` / `readOptionalGitConfig` / `resolveExplicitPushTarget`)。
 */
export function runGitRaw( // 导出原始退出码 Git 执行器（永不 reject，统一返回结构化状态）
  cwd: string, // Git 工作目录
  args: readonly string[], // Git 参数数组
  opts: RunGitOptions = {}, // 可选超时、缓冲上限与环境变量
): Promise<RunGitRawResult> { // 返回包含原始退出码与终止标志的完整结果
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS; // 默认 15s 超时
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER; // 默认 32MB 输出上限

  return new Promise((resolve) => { // 封装 spawn 生命周期与确认退出后收口
    const cmdPreview = `git ${args.slice(0, 4).join(" ")}`; // 命令预览摘要
    if (opts.signal?.aborted) { // 改动原因：支持已触发的 AbortSignal 零进程派生立即返回终止态（DEC-MRA001-04）；业务背景：避免已取消任务仍拉起 git clone/ls-remote；影响范围：runGitRaw / runGit
      resolve({ // 返回结构化取消结果
        code: null, // 无退出码
        signal: null, // 无终止信号
        stdout: "", // 空 stdout
        stderr: "", // 空 stderr
        killed: true, // 标记已主动中止
        timedOut: false, // 非超时
        errorMessage: sanitizeGitErrorMessage(`[${cmdPreview}] 执行已取消 (cwd=${cwd})`), // 脱敏取消文案
      }); // 结束立即返回
      return; // 不派生子进程
    } // 结束预中止检查

    const effectiveArgs = applyGitProtocolRestrictions(args, opts.disableUnsafeProtocols);
    const child = spawnGitProcess(effectiveArgs, { // 经统一入口直接拉起 git 二进制杜绝 shell 注入
      cwd, // 绑定工作目录
      windowsHide: true, // Windows 隐藏控制台窗口
      stdio: ["ignore", "pipe", "pipe"], // 关闭 stdin 防止非交互探测误阻塞
      env: buildGitChildEnv(opts.env), // 改动原因：强制默认注入 GIT_TERMINAL_PROMPT=0（DEC-MRA001-04）；业务背景：阻断 401/未知认证挂起等待终端输入；影响范围：runGitRaw / runGit / git-clone
    }); // 结束 spawn

    const stdoutChunks: Buffer[] = []; // 收集 stdout 分片
    const stderrChunks: Buffer[] = []; // 收集 stderr 分片
    let stdoutBytes = 0; // 已收集 stdout 字节数
    let stderrBytes = 0; // 已收集 stderr 字节数
    let spawned = typeof child.pid === "number" && child.pid > 0; // 改动原因：区分未 spawn 成功与已启动子进程（P1-05）；业务背景：防止已启动子进程收到 error 时未等退出即 settle；影响范围：runGitRaw
    let terminationRequested = false; // 标记是否已发起超时/超限终止
    let timedOut = false; // 标记是否因超时触发终止
    let pendingTerminationError: string | null = null; // 暂存超时/超限脱敏文案
    let settled = false; // 幂等收口守卫
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null; // 200ms SIGKILL 升级定时器
    let killRetryTimer: ReturnType<typeof setInterval> | null = null; // 改动原因：改 5.2s 提前 settle 为周期重发 SIGKILL（P1-05 / P2-01）；业务背景：子进程未确认退出前绝不提前释锁；影响范围：runGitRaw
    let loggedKillRetryWarning = false; // 避免周期重发日志重复刷屏
    let onAbort: (() => void) | null = null; // 改动原因：保存 AbortSignal 监听句柄供收口解绑；业务背景：支持运行中取消；影响范围：runGitRaw

    child.once("spawn", () => { // 确认子进程已真实派生
      spawned = true; // 置位已启动标志
    }); // 结束 spawn 监听

    const cleanupTimers = (): void => { // 仅在真正 settle 时回收全部定时器
      clearTimeout(timeoutTimer); // 清除主超时定时器
      if (killEscalationTimer) { // 清理 SIGKILL 升级定时器
        clearTimeout(killEscalationTimer); // 取消定时器
        killEscalationTimer = null; // 置空引用
      } // 结束升级定时器检查
      if (killRetryTimer) { // 清理周期重发 SIGKILL 定时器
        clearInterval(killRetryTimer); // 停止周期重发
        killRetryTimer = null; // 置空引用
      } // 结束周期定时器检查
      if (opts.signal && onAbort) { // 改动原因：收口时移除取消监听避免泄漏；业务背景：DEC-MRA001-04 完整生命周期清理；影响范围：runGitRaw
        opts.signal.removeEventListener("abort", onAbort); // 解除监听
        onAbort = null; // 置空引用
      } // 结束监听清理
    }; // 结束 cleanupTimers

    const settle = (result: RunGitRawResult): void => { // 统一幂等收口入口
      if (settled) return; // 防止重复 resolve
      settled = true; // 锁定最终态
      cleanupTimers(); // 回收全部定时器
      resolve(result); // 返回原始执行结果
    }; // 结束 settle

    const settleAfterTermination = (code: number | null, signal: NodeJS.Signals | null): void => { // 终止态确认进程退出后的收口函数
      settle({ // 汇总终止结果并脱敏错误说明
        code, // 记录退出码
        signal, // 记录终止信号
        stdout: Buffer.concat(stdoutChunks).toString("utf8"), // 返回已采集 stdout
        stderr: Buffer.concat(stderrChunks).toString("utf8"), // 返回已采集 stderr
        killed: true, // 明确标示进程系主动终止
        timedOut, // 传递是否由超时触发
        errorMessage: sanitizeGitErrorMessage( // 统一凭据脱敏
          pendingTerminationError ?? `[${cmdPreview}] 子进程被主动终止 (cwd=${cwd})`, // 兜底错误文案
        ), // 结束脱敏
      }); // 结束 settle 调用
    }; // 结束 settleAfterTermination

    const requestTermination = (errorMessage: string, isTimeout: boolean): void => { // 改动原因：彻底禁止 5.2s 定时器无条件 settle（P1-05 / P2-01）；业务背景：SIGTERM -> 200ms SIGKILL -> 每 5000ms 重发 SIGKILL 直至收到 exit/close 才 settle；影响范围：runGitRaw
      if (settled || terminationRequested) return; // 幂等防重入
      terminationRequested = true; // 标记进入终止等待态
      timedOut = isTimeout; // 记录是否超时
      pendingTerminationError = errorMessage; // 暂存错误说明
      clearTimeout(timeoutTimer); // 仅停止主超时定时器，保留升级与周期重发定时器
      try { // 立即关闭管道解除子进程写阻塞
        child.stdout?.destroy(); // 销毁 stdout 流
        child.stderr?.destroy(); // 销毁 stderr 流
      } catch { // 忽略已销毁流异常
        // 忽略销毁流异常
      } // 结束流清理
      if (child.exitCode !== null || child.signalCode !== null) { // 若子进程已退出则直接收口
        settleAfterTermination(child.exitCode, child.signalCode); // 立即安全收口
        return; // 结束早退
      } // 结束已退出检查
      try { // 先发优雅终止信号
        child.kill("SIGTERM"); // 发送 SIGTERM
      } catch { // 忽略进程已退出异常
        // 忽略已退出进程异常
      } // 结束 SIGTERM
      killEscalationTimer = setTimeout(() => { // 200ms 后若未退出升级强杀并启动周期重试（绝不提前 settle）
        if (settled) return; // 已收口直接返回
        if (child.exitCode !== null || child.signalCode !== null) { // 已确认退出时立即收口
          settleAfterTermination(child.exitCode, child.signalCode); // 安全收口
          return; // 结束分支
        } // 结束已退出检查
        try { // 强制回收忽略 SIGTERM 的进程
          child.kill("SIGKILL"); // 发送 SIGKILL
        } catch { // 忽略进程已退出异常
          // 忽略已退出进程异常
        } // 结束 SIGKILL
        killRetryTimer = setInterval(() => { // 改动原因：以周期性重发 SIGKILL 替代提前 settle（P1-05）；业务背景：未确认退出前保持持锁阻断同仓并发写；影响范围：runGitRaw
          if (settled) return; // 已收口忽略
          if (child.exitCode !== null || child.signalCode !== null) { // 仅当确认退出状态已落位才收口
            settleAfterTermination(child.exitCode, child.signalCode); // 确认退出后收口
            return; // 结束分支
          } // 结束退出检查
          if (!loggedKillRetryWarning) { // 首次周期重发输出脱敏超时诊断
            loggedKillRetryWarning = true; // 避免重复告警
            console.warn(
              sanitizeGitErrorMessage(
                `[paseo-multi-repo] [${cmdPreview}] SIGKILL 后子进程仍未确认退出，持续重发 SIGKILL 并保持等待 (cwd=${cwd})`,
              ),
            ); // 输出脱敏诊断告警
          } // 结束首次告警
          try { // 周期性重发 SIGKILL
            child.kill("SIGKILL"); // 发送强杀信号
          } catch { // 忽略已退出异常
            // ignore
          } // 结束重发
        }, activeGitExecHooks.killRetryIntervalMs); // 绑定 5000ms 默认周期重试间隔
        killRetryTimer.unref?.(); // 不阻塞主进程自然退出
      }, activeGitExecHooks.killEscalationDelayMs); // 绑定 200ms 默认升级窗口
      killEscalationTimer.unref?.(); // 不阻塞主进程退出
    }; // 结束 requestTermination

    const timeoutTimer = setTimeout(() => { // 超时看门狗：发起受控终止并等待进程退出
      requestTermination(`[${cmdPreview}] 执行超时 (${timeoutMs}ms, cwd=${cwd})`, true); // 标记超时并触发回收
    }, timeoutMs); // 绑定超时时长

    if (opts.signal) { // 改动原因：挂载 AbortSignal 触发运行中 Git 子进程受控终止（DEC-MRA001-04）；业务背景：支持取消 clone/ls-remote/fetch 及时回收子进程；影响范围：runGitRaw
      onAbort = () => { // 取消回调
        requestTermination(`[${cmdPreview}] 执行已取消 (cwd=${cwd})`, false); // 非超时主动中止
      }; // 结束回调
      opts.signal.addEventListener("abort", onAbort, { once: true }); // 注册一次性取消监听
    } // 结束取消监听挂载

    child.stdout?.on("data", (chunk: Buffer) => { // 收集 stdout 并强制 maxBuffer 防护
      if (settled || terminationRequested) return; // 终止或收口后丢弃尾包
      stdoutBytes += chunk.length; // 累加字节数
      if (stdoutBytes > maxBuffer) { // 超出上限立即发起受控终止
        requestTermination(`[${cmdPreview}] stdout 超过最大缓冲限制 (${maxBuffer} bytes, cwd=${cwd})`, false); // 非超时超限终止
        return; // 中断收集
      } // 结束上限检查
      stdoutChunks.push(chunk); // 保存有效分片
    }); // 结束 stdout 监听

    child.stderr?.on("data", (chunk: Buffer) => { // 收集 stderr 并强制 maxBuffer 防护
      if (settled || terminationRequested) return; // 终止或收口后丢弃尾包
      stderrBytes += chunk.length; // 累加字节数
      if (stderrBytes > maxBuffer) { // 超出上限立即发起受控终止
        requestTermination(`[${cmdPreview}] stderr 超过最大缓冲限制 (${maxBuffer} bytes, cwd=${cwd})`, false); // 非超时超限终止
        return; // 中断收集
      } // 结束上限检查
      stderrChunks.push(chunk); // 保存有效分片
    }); // 结束 stderr 监听

    child.on("error", (err) => { // 改动原因：区分未 spawn 成功与已启动子进程的 error 事件（P1-05）；业务背景：仅未启动成功或已退出时立即收口，已启动进程出错须确认退出后再返回；影响范围：runGitRaw
      const errMsg = `[${cmdPreview}] 执行失败 (cwd=${cwd}): ${err.message}`; // 构造错误说明
      if (!spawned || child.exitCode !== null || child.signalCode !== null) { // 未 spawn 成功或进程已退出时直接收口
        settle({ // 返回结构化启动故障
          code: child.exitCode, // 保留已有退出码或 null
          signal: child.signalCode, // 保留已有信号或 null
          stdout: Buffer.concat(stdoutChunks).toString("utf8"), // 保留已有 stdout
          stderr: Buffer.concat(stderrChunks).toString("utf8"), // 保留已有 stderr
          killed: terminationRequested, // 保留是否已请求终止
          timedOut, // 保留是否超时
          errorMessage: sanitizeGitErrorMessage(errMsg), // 脱敏启动错误
        }); // 结束 settle
        return; // 结束未启动分支
      } // 结束存活检查
      if (!terminationRequested) { // 已启动子进程触发 error 时发起受控终止并等待 exit/close
        requestTermination(errMsg, false); // 转入受控终止等待退出
      } else if (pendingTerminationError === null) { // 补记错误文案
        pendingTerminationError = errMsg; // 保存待返回错误
      } // 结束已启动进程 error 处理
    }); // 结束 error 监听

    child.on("exit", (code, signal) => { // 终止态下收到 exit 即确认子进程退出并立刻收口，防孙进程占管道卡 close
      if (terminationRequested) { // 仅终止态在 exit 立即收口
        settleAfterTermination(code, signal); // 清理定时器并返回终止结果
      } // 结束终止态检查
    }); // 结束 exit 监听

    child.on("close", (code, signal) => { // 正常退出等待 close 确保 stdout/stderr 全部刷完后再返回
      if (settled) return; // 已收口直接忽略
      if (terminationRequested) { // 兜底处理未触发 exit 的终止态
        settleAfterTermination(code, signal); // 收口终止结果
        return; // 结束分支
      } // 结束终止态兜底
      const stdout = Buffer.concat(stdoutChunks).toString("utf8"); // 合并完整 stdout
      const stderr = Buffer.concat(stderrChunks).toString("utf8"); // 合并完整 stderr
      const errorMessage = signal // 若被外部信号杀死则附带脱敏说明
        ? sanitizeGitErrorMessage(`[${cmdPreview}] 执行被信号终止 (signal=${signal}, cwd=${cwd})`) // 外部信号终止说明
        : undefined; // 正常退出码交由上层判定
      settle({ // 返回完整原始状态
        code, // 退出码
        signal, // 终止信号
        stdout, // 完整 stdout
        stderr, // 完整 stderr
        killed: false, // 非本执行器主动终止
        timedOut: false, // 非超时
        ...(errorMessage ? { errorMessage } : {}), // 按需附带信号终止错误
      }); // 结束 settle
    }); // 结束 close 监听
  }); // 结束 Promise 封装
} // 结束 runGitRaw

// 多仓安全检查复用单仓的严格计数规则，任何截断或溢出输出都不能折算为零。
export function parseGitCommitCount(output: string): number { // 归档与卸载共用提交计数校验
  const value = output.trim(); // Git 标准输出允许末尾换行
  const count = Number(value); // 转换后同时检查 JS 整数精度
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count)) throw new Error("Git 提交计数格式异常"); // 拒绝混合文本、负数和超大值
  return count; // 只有严格的非负整数才是安全证据
} // 完成共享计数解析

export async function probeGitCommit(cwd: string, ref: string): Promise<string | null> { // 用单仓同样的退出码与 SHA 规则探测提交
  const result = await runGitRaw(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]); // 保护 ref 参数并保留退出原因
  const stdout = result.stdout.trim(); // 剥离 Git 末尾换行
  if (!result.errorMessage && !result.signal && !result.killed && !result.timedOut && !result.stderr.trim()) { // 异常退出或诊断均不能视作缺失
    if (result.code === 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(stdout)) return stdout; // 接受真实 SHA-1 与 SHA-256 仓库
    if (result.code === 1 && !stdout) return null; // 只将安静的未解析视作待确认缺项
  } // 结束严格输出校验
  throw new Error(`无法确认 Git 提交 ${ref} (code=${String(result.code)})`); // 上交未知状态，禁止将探测错误视为零
} // 完成提交探测

export async function readWorktreeHead(cwd: string): Promise<string | null> { // 只在明确的 unborn HEAD 情形下返回空提交
  const head = await probeGitCommit(cwd, "HEAD"); // 验证当前位置是否有有效提交
  if (head !== null) return head; // 已验证的提交可用于后续安全检查
  const branchRef = (await runGit(cwd, ["symbolic-ref", "--quiet", "HEAD"])).trim(); // 无提交必须仍有具名本地分支
  if (!branchRef.startsWith("refs/heads/")) throw new Error("HEAD 无法确认为未出生分支"); // 排除损坏或游离的 HEAD
  const branch = await runGitRaw(cwd, ["for-each-ref", "--format=%(refname)", "--count=1", branchRef]); // 核实该引用尚不存在
  if (branch.code !== 0 || branch.errorMessage || branch.signal || branch.killed || branch.timedOut || branch.stdout.trim() || branch.stderr.trim()) { // 现存或损坏引用都不能证明没有初始提交
    throw new Error("HEAD 分支引用异常，无法确认没有初始提交"); // 阻断归档或卸载
  } // 完成 unborn 证明
  return null; // 确认尚无提交
} // 完成 HEAD 探测

/**
 * 统一 Git CLI 执行器：
 * 复用 `runGitRaw` 的安全参数与 `SIGTERM -> 200ms SIGKILL` 确认退出后再释锁协议（无 shell 注入、默认 15s 超时、32MB 缓冲、windowsHide），
 * 并在错误时附带脱敏后的子命令上下文便于排查。
 */
export async function runGit(cwd: string, args: readonly string[], opts: RunGitOptions = {}): Promise<string> { // 改动原因：改由 runGitRaw 驱动（P1-05）；业务背景：让所有常规 Git 写命令同样具备 200ms SIGKILL 升级与退出后再释锁保证；影响范围：runGit 全部调用方
  const allowExit = opts.allowExit ?? []; // 允许按正常结果返回的非零退出码列表
  const res = await runGitRaw(cwd, args, opts); // 委托 runGitRaw 执行并等待子进程退出
  if (!res.killed && !res.timedOut && !res.errorMessage && (res.code === 0 || (res.code !== null && allowExit.includes(res.code)))) { // 改动原因：三标志同时校验 fail-closed（P1-06）；业务背景：防止被终止或超时但退出码为 0 的截断结果被当作成功返回；影响范围：runGit
    return res.stdout; // 返回标准输出
  } // 结束成功分支
  const cmdPreview = `git ${args.slice(0, 4).join(" ")}`; // 构造命令预览前缀
  const stderrTrimmed = res.stderr.trim(); // 提取裁剪后的 stderr
  const rawMessage = res.errorMessage // 若已有超时/超限/启动/信号错误则保留其结构化前缀
    ? (stderrTrimmed && !res.errorMessage.includes(stderrTrimmed) ? `${res.errorMessage}: ${stderrTrimmed}` : res.errorMessage) // 按需追加非重复 stderr 详情
    : `[${cmdPreview}] 执行失败 (cwd=${cwd}): ${stderrTrimmed || "git exit non-zero"}`; // 常规非零退出保持原格式
  throw new Error(sanitizeGitErrorMessage(rawMessage)); // 统一脱敏后抛出异常
} // 结束 runGit

/**
 * 改动原因：新增并加固支持原始 Buffer stdin 的受控 Git 子进程执行器（DEC-MRP2001-03 / P1-05 / P2-01）。
 * 业务背景：支撑 Hunk `git apply` 原始字节补丁投递与 `git commit -F -` 多行/特殊字符提交说明传递。
 * 终止与释锁协议（P1-05 / P2-01）：严格区分 `terminationRequested`（已请求终止）与 `settled`（子进程已确认退出并允许释放上层仓锁）：
 * 超时或超 maxBuffer 仅先关闭管道、发送 `SIGTERM`，并在 200ms 后升级 `SIGKILL`、之后每 5000ms 周期重发 `SIGKILL` 并输出脱敏超时诊断；
 * 严禁在任何定时器中提前 `cleanupTimers()` 或提前 `reject`；仅在监听到 `exit`/`close` 确认子进程已退出（或未 spawn 启动失败触发 `error`）后才清理全部定时器并 reject 释锁。
 * 影响范围：server/git-actions.ts 与 TC-MRP2001-17/19 及 P1-05 回归单测。
 */
export function runGitWithStdin( // 以 stdin 管道执行 Git 子进程并在确认退出后才收口
  cwd: string, // Git 工作目录
  args: readonly string[], // Git 参数数组（spawn 直调无 shell 注入）
  stdin: Buffer | string, // 原始字节或 UTF-8 文本 stdin 载荷
  opts: RunGitOptions = {}, // 可选超时、允许退出码、缓冲上限与环境变量
): Promise<string> { // 返回 UTF-8 stdout 文本
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS; // 默认 15s 超时预算
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER; // 默认 32MB 输出上限
  const allowExit = opts.allowExit ?? []; // 允许按成功返回的额外退出码列表
  const stdinBuf = Buffer.isBuffer(stdin) ? stdin : Buffer.from(stdin, "utf8"); // 归一化为原始 Buffer 保真字节

  return new Promise((resolve, reject) => {
    const cmdPreview = `git ${args.slice(0, 4).join(" ")}`; // 提前构造命令预览用于预中止文案
    if (opts.signal?.aborted) { // 改动原因：支持已中止 signal 零派生拒绝（DEC-MRA001-04）；业务背景：防止取消后继续启动写子进程；影响范围：runGitWithStdin
      reject(new Error(sanitizeGitErrorMessage(`[${cmdPreview}] 执行已取消 (cwd=${cwd})`))); // 脱敏拒绝
      return; // 不派生子进程
    } // 结束预中止检查

    const child = spawnGitProcess(args, { // 经统一入口派生受控无 shell git 子进程
      cwd,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: buildGitChildEnv(opts.env), // 改动原因：默认注入 GIT_TERMINAL_PROMPT=0（DEC-MRA001-04）；业务背景：禁用终端交互提示；影响范围：runGitWithStdin
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let spawned = typeof child.pid === "number" && child.pid > 0; // 改动原因：区分未 spawn 成功与已启动子进程（P1-05）；业务背景：已启动进程收到 error 不得在确认退出前释锁；影响范围：runGitWithStdin
    let terminationRequested = false; // 与 settled 分离：记录已发起终止但尚未确认子进程退出的中间态
    let pendingTerminationError: string | null = null; // 暂存超时/超限错误直至进程退出后再 reject
    let settled = false; // 终态幂等锁：置为 true 后才允许清定时器并 settle
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null; // 200ms SIGKILL 升级定时器
    let killRetryTimer: ReturnType<typeof setInterval> | null = null; // 改动原因：将 5.2s 提前 settle 改为每 5000ms 周期重发 SIGKILL（P1-05 / P2-01）；业务背景：防止子进程未死即释锁引发同仓并发写；影响范围：runGitWithStdin
    let loggedKillRetryWarning = false; // 仅首次周期重发输出诊断告警
    let onAbort: (() => void) | null = null; // 改动原因：记录取消监听句柄用于收口清理；业务背景：支持 AbortSignal；影响范围：runGitWithStdin

    child.once("spawn", () => { // 监听 spawn 事件标记子进程已真实启动
      spawned = true; // 置位已启动标志
    }); // 结束 spawn 监听

    const cleanupTimers = (): void => { // 仅在真正 settle 时回收全部定时器，严禁在 requestTermination 中提前调用
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
      if (killRetryTimer) { // 改动原因：收口时回收周期重发 SIGKILL 定时器；业务背景：P1-05 完整定时器生命周期；影响范围：runGitWithStdin
        clearInterval(killRetryTimer); // 停止周期重发
        killRetryTimer = null; // 置空引用
      } // 结束周期定时器清理
      if (opts.signal && onAbort) { // 改动原因：收口解绑 AbortSignal 监听；业务背景：防止监听器泄漏；影响范围：runGitWithStdin
        opts.signal.removeEventListener("abort", onAbort); // 解绑监听
        onAbort = null; // 置空引用
      } // 结束监听清理
    };

    const settleResolve = (stdout: string): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve(stdout);
    };

    const settleReject = (message: string): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(new Error(sanitizeGitErrorMessage(message)));
    };

    const settleAfterTermination = (): void => { // 仅在确认子进程退出后调用的终止态收口
      settleReject(pendingTerminationError ?? `[${cmdPreview}] 子进程被主动终止 (cwd=${cwd})`);
    };

    const requestTermination = (errorMessage: string): void => { // 改动原因：彻底禁止定时器提前 settle（P1-05 / P2-01）；业务背景：发 SIGTERM -> 200ms SIGKILL -> 每 5000ms 重发 SIGKILL 直至收到 exit/close 确认退出才释锁；影响范围：runGitWithStdin
      if (settled || terminationRequested) return;
      terminationRequested = true;
      pendingTerminationError = errorMessage;
      clearTimeout(timeoutTimer);
      try {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // 忽略流已销毁异常
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        settleAfterTermination();
        return;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // 忽略已退出进程异常
      }
      killEscalationTimer = setTimeout(() => { // 200ms 后子进程仍未退出则升级 SIGKILL 并启动周期重发（绝不提前 settle）
        if (settled) return; // 已收口直接返回
        if (child.exitCode !== null || child.signalCode !== null) { // 已确认退出时立即收口
          settleAfterTermination(); // 安全收口
          return; // 结束分支
        } // 结束已退出检查
        try {
          child.kill("SIGKILL");
        } catch {
          // 忽略已退出进程异常
        }
        killRetryTimer = setInterval(() => { // 改动原因：以周期重发 SIGKILL 替代提前 settle（P1-05）；业务背景：未确认退出前保持仓锁阻断下一次同仓写；影响范围：runGitWithStdin
          if (settled) return; // 已收口忽略
          if (child.exitCode !== null || child.signalCode !== null) { // 仅当退出状态已落位才收口释锁
            settleAfterTermination(); // 确认退出后收口
            return; // 结束分支
          } // 结束退出状态检查
          if (!loggedKillRetryWarning) { // 首次周期重发输出脱敏超时诊断
            loggedKillRetryWarning = true; // 仅记一次防刷屏
            console.warn(
              sanitizeGitErrorMessage(
                `[paseo-multi-repo] [${cmdPreview}] SIGKILL 后子进程仍未确认退出，持续重发 SIGKILL 并保持持锁等待 (cwd=${cwd})`,
              ),
            ); // 输出脱敏诊断告警
          } // 结束首次告警
          try { // 周期性重发 SIGKILL
            child.kill("SIGKILL"); // 重发强杀信号
          } catch { // 忽略已退出异常
            // ignore
          } // 结束重发
        }, activeGitExecHooks.killRetryIntervalMs); // 绑定 5000ms 默认周期重试间隔
        killRetryTimer.unref?.(); // 不阻塞 Node 自然退出
      }, activeGitExecHooks.killEscalationDelayMs); // 绑定 200ms 默认升级窗口
      killEscalationTimer.unref?.();
    };

    const timeoutTimer = setTimeout(() => { // 超时仅触发受控终止，待 exit/close 确认子进程死亡后再 reject 释锁
      requestTermination(`[${cmdPreview}] 执行超时 (${timeoutMs}ms, cwd=${cwd})`); // 改动原因：不再立即 fail/cleanupTimers（P1-05）；业务背景：让 200ms SIGKILL 升级真正生效并保障释锁前进程已死；影响范围：runGitWithStdin
    }, timeoutMs);

    if (opts.signal) { // 改动原因：挂载 AbortSignal 触发运行中子进程受控终止；业务背景：与 runGitRaw/runGitBounded 一致支持取消；影响范围：runGitWithStdin
      onAbort = () => { // 取消回调
        requestTermination(`[${cmdPreview}] 执行已取消 (cwd=${cwd})`); // 发起受控终止
      }; // 结束回调
      opts.signal.addEventListener("abort", onAbort, { once: true }); // 注册一次性监听
    } // 结束取消监听挂载

    child.stdin?.on("error", () => { // 吞掉子进程提前退出产生的 EPIPE 避免未捕获流异常
      // 子进程提前关闭 stdin 属于正常竞态，由 exit/close 统一处理
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled || terminationRequested) return; // 终止等待态忽略尾包
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        requestTermination(`[${cmdPreview}] stdout 超过最大缓冲限制 (${maxBuffer} bytes, cwd=${cwd})`); // 改动原因：超限改走受控终止并等待进程退出再释锁（P1-05）；业务背景：避免超限后旧进程仍在写盘时释锁；影响范围：runGitWithStdin
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled || terminationRequested) return; // 终止等待态忽略尾包
      stderrBytes += chunk.length;
      if (stderrBytes > maxBuffer) {
        requestTermination(`[${cmdPreview}] stderr 超过最大缓冲限制 (${maxBuffer} bytes, cwd=${cwd})`); // 改动原因：超限改走受控终止并等待进程退出再释锁（P1-05）；业务背景：避免超限后旧进程仍在写盘时释锁；影响范围：runGitWithStdin
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on("error", (err) => { // 改动原因：明确区分未 spawn 成功与已启动子进程的 error 事件（P1-05）；业务背景：仅确认无存活子进程时才立即收口释锁，已启动进程出错转入受控终止等待退出；影响范围：runGitWithStdin
      const errMsg = `[${cmdPreview}] 执行失败 (cwd=${cwd}): ${err.message}`; // 构造错误说明
      if (!spawned || child.exitCode !== null || child.signalCode !== null) { // 未 spawn 成功或子进程已退出时立即收口
        settleReject(errMsg); // 清理定时器并脱敏拒绝
        return; // 结束未启动分支
      } // 结束存活状态判定
      if (!terminationRequested) { // 已启动子进程触发 error 时发起受控终止并等待 exit/close
        requestTermination(errMsg); // 转入 SIGTERM -> SIGKILL 终止等待流程
      } else if (pendingTerminationError === null) { // 补记待抛错误
        pendingTerminationError = errMsg; // 保存错误待退出后上抛
      } // 结束已启动进程 error 处理
    });

    child.on("exit", () => { // 改动原因：新增 exit 监听处理终止态立即收口（P1-05）；业务背景：确认写进程退出即释锁，避免孙进程占管道导致 close 永久阻塞；影响范围：runGitWithStdin
      if (terminationRequested) { // 正常执行仍等 close 确保输出流刷完，终止态在 exit 确认进程已死即收口
        settleAfterTermination(); // 清理定时器并 reject 释锁
      } // 结束终止态检查
    }); // 结束 exit 监听

    child.on("close", (code) => { // 正常退出等待 close 收齐 stdout/stderr 后按退出码裁定
      if (settled) return;
      if (terminationRequested) { // 改动原因：兜底处理终止态 close 到达场景（P1-05）；业务背景：确保任何路径下终止态均能安全收口；影响范围：runGitWithStdin
        settleAfterTermination(); // 清理定时器并 reject 释锁
        return; // 结束终止分支
      } // 结束终止态兜底
      if (code === 0 || (code !== null && allowExit.includes(code))) {
        settleResolve(Buffer.concat(stdoutChunks).toString("utf8")); // 改动原因：复用统一成功收口函数；业务背景：确保清定时器与 resolve 同步；影响范围：runGitWithStdin
        return;
      }
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
      settleReject(`[${cmdPreview}] 执行失败 (cwd=${cwd}, code=${String(code)}): ${stderrText || "git exit non-zero"}`); // 改动原因：复用统一脱敏拒绝函数；业务背景：满足全出口凭据脱敏；影响范围：runGitWithStdin
    });

    child.stdin?.end(stdinBuf);
  });
}

/**
 * 轻量异步并发池：限制同时执行的 Git 子进程数量（默认上限 4），
 * 保持返回数组与输入顺序一致，避免多仓场景并发创建/扫描打满句柄或 I/O。
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit = 4,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

/**
 * 展开以 `~` 或 `~/` 开头的路径到当前用户主目录，其余路径按绝对路径规范化。
 */
export function expandHomeDir(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (!trimmed) {
    throw new Error("工作区根目录路径不能为空");
  }
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

/**
 * 判断 `childPath` 是否严格位于 `parentDir` 内部（不允许等于自身或逃逸出父目录）。
 */
export function isPathInside(parentDir: string, childPath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedChild = path.resolve(childPath);
  const rel = path.relative(resolvedParent, resolvedChild);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * 安全拼接并校验多仓聚合工作区目录 `<workspaceBaseDir>/<slug>`，防止路径穿越。
 */
export function resolveSafeWorkspaceDir(workspaceBaseDir: string, slug: string): string {
  if (!isSafePathSegment(slug)) {
    throw new Error(`非法工作区 slug "${slug}"：禁止路径穿越或非法字符`);
  }
  const base = expandHomeDir(workspaceBaseDir);
  const target = path.resolve(base, slug.trim());
  if (!isPathInside(base, target)) {
    throw new Error(`安全校验失败：目标工作区路径 "${target}" 超出根目录 "${base}"`);
  }
  return target;
}

/**
 * 安全拼接并校验子仓 worktree 目录 `<rootDir>/<alias>`，防止路径穿越。
 */
export function resolveSafeWorktreeDir(rootDir: string, alias: string): string {
  if (!isSafePathSegment(alias)) {
    throw new Error(`非法仓库别名 "${alias}"：禁止路径穿越或非法字符`);
  }
  const base = path.resolve(rootDir);
  const target = path.resolve(base, alias.trim());
  if (!isPathInside(base, target)) {
    throw new Error(`安全校验失败：子仓路径 "${target}" 超出工作区根目录 "${base}"`);
  }
  return target;
}

const MAX_RESOLVE_GIT_PROJECT_DIRS = 100; // 单次批量探测上限，防止异常大列表拖慢服务端
const GIT_PROJECT_RESOLVE_TIMEOUT_MS = 3_000; // 短超时兜底，避免慢盘/网络挂载阻塞侧边栏
const GIT_PROJECT_CACHE_TTL_MS = 300_000; // 进程内 5 分钟 TTL 缓存（拓扑变更/单测会显式失效），避免频繁重复起 git 子进程
const GIT_PROJECT_MAX_CACHE_SIZE = 500; // 限制进程内缓存条目上限，防止长驻内存无限增长
const GIT_PROJECT_MAX_CONCURRENCY = 4; // 跨并发 RPC 共享的全局探测并发上限，避免多路并发叠加形成子进程峰值
const GIT_PROJECT_DEBOUNCE_MS = 20; // 短窗口合流突发目录列表，仅探测未缓存且未在途的目录差集

export interface ResolvedGitProject {
  readonly commonDir: string;
  readonly repoName: string;
}

interface GitProjectCacheEntry {
  readonly value: ResolvedGitProject | null;
  readonly expiresAt: number;
}

interface PendingGitProjectBatchEntry {
  readonly promise: Promise<ResolvedGitProject | null>;
  readonly resolve: (value: ResolvedGitProject | null) => void;
}

const gitProjectCache = new Map<string, GitProjectCacheEntry>();
const gitProjectInFlight = new Map<string, Promise<ResolvedGitProject | null>>();
const pendingGitProjectBatch = new Map<string, PendingGitProjectBatchEntry>();
let pendingGitProjectTimer: NodeJS.Timeout | null = null;
let gitProjectActiveCount = 0;
let gitProjectCacheGeneration = 0; // 每次清理递增代际令牌，阻止清理前在途探测迟到回写新缓存
const gitProjectWaitQueue: Array<() => void> = [];

/**
 * 从 `git rev-parse --path-format=absolute --git-common-dir` 输出提取真实仓库展示名：
 * - 去尾斜杠后若以 `/.git` 结尾，取其父目录 basename（如 `/path/insurance-mcp-server/.git` -> `insurance-mcp-server`）；
 * - 若裸仓以 `.git` 结尾，去掉 `.git` 后缀取 basename（如 `/repos/foo.git` -> `foo`）；
 * - 其余情况直接取 basename。
 * 原因：Paseo 对 worktree 工作区可能只暴露随机 hash 名，需通过 commonDir 还原真实项目名。
 * 业务背景：统一侧边栏“按项目分组”需要以真实 git 仓库名归并同一仓库的多个 worktree。
 * 影响范围：`resolveGitProjects` 服务端响应构造及同名纯函数单元测试。
 */
export function parseGitCommonDirRepoName(commonDir: string): string | null {
  const normalized = commonDir.trim().replace(/\\/g, "/").replace(/\/+$/, ""); // 统一斜杠并去除尾斜杠
  if (!normalized || normalized === "/" || normalized === ".git" || normalized === "/.git") {
    return null; // 空串或根目录无效结果直接返回 null
  }
  if (normalized.endsWith("/.git")) {
    const parent = normalized.slice(0, -5); // 剥离 `/.git` 后取主仓/工作树父目录名
    const base = path.posix.basename(parent);
    return base || null;
  }
  if (normalized.endsWith(".git")) {
    const baseWithExt = path.posix.basename(normalized); // 裸仓目录以 `.git` 结尾时剥离后缀
    const base = baseWithExt.slice(0, -4);
    return base || null;
  }
  const base = path.posix.basename(normalized); // 其余自定义 gitdir 取末级目录名
  return base || null;
}

/** 清空进程内 git 项目归属缓存、在途表与待合流队列，并推进代际令牌阻止迟到探测回写（仅供单测隔离使用）。 */
export function clearGitProjectCacheForTest(): void {
  gitProjectCacheGeneration += 1;
  gitProjectCache.clear();
  gitProjectInFlight.clear();
  if (pendingGitProjectTimer) {
    clearTimeout(pendingGitProjectTimer);
    pendingGitProjectTimer = null;
  }
  const leftovers = Array.from(pendingGitProjectBatch.values());
  pendingGitProjectBatch.clear();
  for (const entry of leftovers) {
    entry.resolve(null);
  }
}

function getCachedGitProject(dir: string): ResolvedGitProject | null | undefined {
  const cached = gitProjectCache.get(dir);
  if (!cached) {
    return undefined;
  }
  if (Date.now() < cached.expiresAt) {
    return cached.value; // 命中 30s TTL 缓存直接返回
  }
  gitProjectCache.delete(dir);
  return undefined;
}

async function runWithGitProjectSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (gitProjectActiveCount >= GIT_PROJECT_MAX_CONCURRENCY) {
    await new Promise<void>((resolve) => {
      gitProjectWaitQueue.push(resolve);
    });
  } else {
    gitProjectActiveCount += 1;
  }
  try {
    return await fn();
  } finally {
    const next = gitProjectWaitQueue.shift();
    if (next) {
      // 直接向队首等待者移交槽位，避免微任务间隙被新调用插队突破并发上限
      next();
    } else {
      gitProjectActiveCount -= 1;
    }
  }
}

/** 快速沿目录树向上检查是否存在 .git 标记（或裸仓 HEAD+objects），非 git 目录免起无谓 git 子进程。 */
async function hasAncestorGitMarker(dir: string): Promise<boolean> {
  let cursor = dir;
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      await fs.lstat(path.join(cursor, ".git"));
      return true;
    } catch {
      // 当前层无 .git，兼容裸仓检查 HEAD + objects
      try {
        await Promise.all([
          fs.lstat(path.join(cursor, "HEAD")),
          fs.lstat(path.join(cursor, "objects")),
        ]);
        return true;
      } catch {
        // 继续向上查找
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return false;
}

async function probeSingleGitProject(
  dir: string,
  generation: number,
): Promise<ResolvedGitProject | null> {
  if (generation === gitProjectCacheGeneration) {
    const cached = getCachedGitProject(dir);
    if (cached !== undefined) {
      return cached;
    }
  }

  const writeCache = (value: ResolvedGitProject | null): ResolvedGitProject | null => {
    if (generation !== gitProjectCacheGeneration) {
      return value; // 清理前启动的迟到探测仅完成调用方 Promise，不回写新缓存
    }
    if (gitProjectCache.size >= GIT_PROJECT_MAX_CACHE_SIZE) {
      gitProjectCache.clear(); // 超出容量上限时整体重置，避免 OOM
    }
    gitProjectCache.set(dir, {
      value,
      expiresAt: Date.now() + GIT_PROJECT_CACHE_TTL_MS,
    });
    return value;
  };

  try {
    const resolvedDir = path.resolve(dir);
    if (resolvedDir === path.parse(resolvedDir).root) {
      return writeCache(null); // 严禁对文件系统根目录执行 git 探测
    }
    const stat = await fs.stat(resolvedDir);
    if (!stat.isDirectory()) {
      return writeCache(null); // 非目录路径不触发子进程
    }
    if (!process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !(await hasAncestorGitMarker(resolvedDir))) {
      return writeCache(null); // 目录树无 .git 标记直接短路，避免对普通目录批量拉起 git 子进程
    }

    const stdout = await runGit(
      resolvedDir,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { timeoutMs: GIT_PROJECT_RESOLVE_TIMEOUT_MS },
    );
    const trimmedCommonDir = stdout.trim().replace(/[\\/]+$/, "");
    if (!trimmedCommonDir) {
      return writeCache(null);
    }
    const repoName = parseGitCommonDirRepoName(trimmedCommonDir);
    if (!repoName) {
      return writeCache(null);
    }
    return writeCache({
      commonDir: trimmedCommonDir,
      repoName,
    });
  } catch {
    // 非 git 目录、目录不存在或超时均静默回退 null 并短暂缓存，不阻塞侧边栏
    return writeCache(null);
  }
}

function startGitProjectProbe(dir: string): Promise<ResolvedGitProject | null> {
  const cached = getCachedGitProject(dir);
  if (cached !== undefined) {
    return Promise.resolve(cached);
  }
  const existing = gitProjectInFlight.get(dir);
  if (existing) {
    return existing;
  }
  const generation = gitProjectCacheGeneration;
  const promise = runWithGitProjectSlot(() => probeSingleGitProject(dir, generation)).finally(() => {
    if (gitProjectInFlight.get(dir) === promise) {
      gitProjectInFlight.delete(dir);
    }
  });
  gitProjectInFlight.set(dir, promise);
  return promise;
}

function flushPendingGitProjectBatch(): void {
  pendingGitProjectTimer = null;
  if (pendingGitProjectBatch.size === 0) {
    return;
  }
  const entries = Array.from(pendingGitProjectBatch.entries());
  pendingGitProjectBatch.clear();
  for (const [dir, entry] of entries) {
    void startGitProjectProbe(dir).then(entry.resolve, () => entry.resolve(null));
  }
}

function resolveSingleGitProject(dir: string): Promise<ResolvedGitProject | null> {
  const cached = getCachedGitProject(dir);
  if (cached !== undefined) {
    return Promise.resolve(cached);
  }
  const inFlight = gitProjectInFlight.get(dir);
  if (inFlight) {
    return inFlight;
  }
  const queued = pendingGitProjectBatch.get(dir);
  if (queued) {
    return queued.promise;
  }
  let resolveEntry!: (value: ResolvedGitProject | null) => void;
  const promise = new Promise<ResolvedGitProject | null>((resolve) => {
    resolveEntry = resolve;
  });
  pendingGitProjectBatch.set(dir, { promise, resolve: resolveEntry });
  if (!pendingGitProjectTimer) {
    pendingGitProjectTimer = setTimeout(flushPendingGitProjectBatch, GIT_PROJECT_DEBOUNCE_MS);
  }
  return promise;
}

/**
 * 批量解析多个工作区目录所属的真实 Git 仓库信息（去重并限制上限 100）。
 * 原因：前端按主机批量上报单仓工作区目录，由服务端一次返回 `commonDir` 与 `repoName` 映射。
 * 并发合流：命中 30s TTL 缓存或在途任务直接复用；仅对未缓存且未在途的目录差集做短窗口 debounce 合流，并经进程级 concurrency=4 槽位限制子进程峰值。
 * 影响范围：`multi_repo.resolve_git_projects` RPC 处理函数。
 */
export async function resolveGitProjects(
  dirs: readonly string[],
): Promise<{ projects: Record<string, ResolvedGitProject | null> }> {
  const uniqueDirs: string[] = [];
  const seen = new Set<string>();
  for (const rawDir of dirs) {
    const dir = rawDir.trim();
    if (!dir || seen.has(dir)) continue; // 忽略空目录并去重
    seen.add(dir);
    uniqueDirs.push(dir);
    if (uniqueDirs.length >= MAX_RESOLVE_GIT_PROJECT_DIRS) {
      break; // 截断至上限 100 条，防止过载
    }
  }

  const resolvedList = await Promise.all(
    uniqueDirs.map(async (dir) => {
      const info = await resolveSingleGitProject(dir);
      return [dir, info] as const;
    }),
  );

  const projects: Record<string, ResolvedGitProject | null> = {};
  for (const [dir, info] of resolvedList) {
    projects[dir] = info;
  }
  return { projects };
}
