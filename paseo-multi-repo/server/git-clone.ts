import crypto from "node:crypto"; // 改动原因：引入 SHA-256 计算异源同名仓确定性 6 位短哈希与临时目录唯一后缀；业务背景：DEC-MRA001-04 异源不覆写规则；影响范围：server/git-clone.ts
import fs from "node:fs/promises"; // 改动原因：引入异步文件操作执行目录校验、原子 rename 与半成品清理；业务背景：DEC-MRA001-04 原子安全克隆；影响范围：server/git-clone.ts
import os from "node:os"; // 改动原因：引入系统临时目录作为只读 ls-remote 的无副作用 cwd；业务背景：保证水合探测零磁盘写入；影响范围：server/git-clone.ts
import path from "node:path"; // 改动原因：引入跨平台路径拼接工具；业务背景：构造 cloneBaseDir 下目标与临时目录；影响范围：server/git-clone.ts
import {
  type GitUrlValidationResult, // 引入共享基础 URL 校验联合类型
  inspectGitUrlQueryAndFragment, // 复用共享 `?`/`#` 与凭据查询键检查逻辑
  validateGitUrlBase, // 复用共享生产基线 URL 校验逻辑
} from "../shared/schema";
import { expandHomeDir, runGitRaw } from "./git-exec"; // 改动原因：复用受控无 shell Git 执行器与家目录展开；业务背景：保证 GIT_TERMINAL_PROMPT=0、AbortSignal 与 SIGKILL 回收；影响范围：server/git-clone.ts
import { type ProjectBrowserDeps, registerProject } from "./project-browser"; // 改动原因：复用已有 PASEO_HOME fail-closed 项目注册实现；业务背景：DEC-MRA001-04 不重复造注册逻辑；影响范围：server/git-clone.ts
import { sanitizeSecrets } from "./secret-sanitizer"; // 改动原因：引入统一凭据脱敏函数；业务背景：保证所有克隆/探测/注册错误出口零密文残留；影响范围：server/git-clone.ts

const DEFAULT_LS_REMOTE_TIMEOUT_MS = 15_000; // 远端分支只读探测默认超时 15s（03-tech-spec §4.3）
const DEFAULT_CLONE_TIMEOUT_MS = 120_000; // 远端克隆默认超时 120s（03-tech-spec §4.3）
const DEFAULT_FETCH_TIMEOUT_MS = 30_000; // 远端 fetch 默认超时 30s（03-tech-spec §4.3）

/**
 * 改动原因：定义服务端 URL 校验结果类型（在共享结果上允许测试回环 HTTP 返回 `protocol: "http"`）。
 * 业务背景：生产环境硬编码 `allowLoopbackHttpForTest = false`，仅测试 DI 放行本机回环临时 Git HTTP 上游。
 * 影响范围：validateGitUrl、probeRemoteBranches、cloneRepoToBaseDir。
 */
export type ServerGitUrlValidationResult = // 服务端 Git URL 校验结果类型
  | GitUrlValidationResult // 兼容共享校验结果
  | { ok: true; normalizedUrl: string; protocol: "http" }; // 仅测试 DI 回环 HTTP 放行分支

/**
 * 改动原因：定义 `git-clone.ts` 的测试 DI 接缝（DEC-MRA001-08，零生产后门）。
 * 业务背景：允许单测/集成测试注入 `allowLoopbackHttpForTest`、自定义 `runGitRawFn` 与隔离 `projectBrowserDeps`。
 * 影响范围：probeRemoteBranches、cloneRepoToBaseDir、fetchRepoOrigin。
 */
export interface GitCloneDeps { // 克隆与远端探测依赖注入接口
  /** 仅限测试夹具显式注入；生产路径未传入时硬编码 false，严禁开放为设置项或环境变量。 */
  allowLoopbackHttpForTest?: boolean; // 是否仅对 127.0.0.1/localhost/::1 回环 HTTP 放行
  /** 可选自定义底层 Git 执行器，用于单测捕获 argv 或注入受控响应。 */
  runGitRawFn?: typeof runGitRaw; // 覆写 runGitRaw
  /** 透传给 `registerProject` 的项目注册依赖。 */
  projectBrowserDeps?: ProjectBrowserDeps; // 项目注册 DI 依赖
  /** 可选额外环境变量（仍强制保留 GIT_TERMINAL_PROMPT=0）。 */
  env?: NodeJS.ProcessEnv; // 子进程环境变量
} // 结束 GitCloneDeps

/**
 * 改动原因：定义只读零落盘远端分支探测结果结构（DEC-MRA001-03 / P1-07）。
 * 业务背景：单次 `git ls-remote --symref -- <url> HEAD refs/heads/*` 同时返回默认分支 symref、全部远端分支列表与分支 SHA，区分探测失败与 detached/无 HEAD。
 * 影响范围：probeRemoteBranches 与 T2 server/plan-hydrator.ts。
 */
export type ProbeRemoteBranchesResult = // 远端分支只读探测返回联合类型
  | { // 探测成功分支（defaultBranch 为 null 表示远端无 HEAD symref 或 detached HEAD）
      ok: true; // 探测成功
      defaultBranch: string | null; // 由 ref: refs/heads/<name> HEAD 解析出的默认分支名
      availableRemoteBranches: string[]; // 远端全部 refs/heads/* 分支名列表
      branchShas: Record<string, string>; // 远端分支名 -> 提交 SHA 映射
      headSha: string | null; // 远端 HEAD 指向的提交 SHA（若存在）
    } // 结束成功分支
  | { // 探测失败或 URL 校验失败分支
      ok: false; // 探测失败
      code: "invalid_git_url" | "credential_in_git_url" | "remote_branch_probe_failed"; // 精确阻断码
      error: string; // 经 sanitizeSecrets 脱敏后的中文说明
    }; // 结束失败分支

/**
 * 改动原因：定义克隆成功但项目注册失败的专用错误类（TC-MRA001-28）。
 * 业务背景：保留已原子落盘的有效公共克隆目录并向调用方暴露 `preservedClonedPath`，便于回滚后重水合识别为 `local_unregistered` 且重试时零重克隆。
 * 影响范围：cloneRepoToBaseDir 与 T3 server/ai-provisioner.ts。
 */
export class CloneRegisterError extends Error { // 克隆后注册失败专用异常类
  readonly code = "register_failed" as const; // 稳定失败原因码
  readonly preservedClonedPath: string; // 已保留的有效公共仓物理根路径

  constructor(message: string, preservedClonedPath: string) { // 构造脱敏异常并携带保留路径
    super(sanitizeSecrets(message)); // 对错误文案强制执行凭据脱敏
    this.name = "CloneRegisterError"; // 设置错误类名
    this.preservedClonedPath = preservedClonedPath; // 保存公共仓路径
  } // 结束构造函数
} // 结束 CloneRegisterError

export interface CloneRepoInput { // 克隆仓库入参结构
  gitUrl: string; // 目标远端仓库地址
  cloneBaseDir: string; // 公共克隆根目录（支持 ~ 展开）
  timeoutMs?: number; // 可选克隆超时毫秒数（默认 120s）
  signal?: AbortSignal; // 可选取消信号
  /** 是否在克隆/复用后自动调用 `registerProject` 注册到当前 Paseo 实例（默认 true）。 */
  register?: boolean; // 是否执行项目注册
} // 结束 CloneRepoInput

export interface CloneRepoResult { // 克隆或复用成功结果结构
  repoRoot: string; // 规范化后的物理仓根路径
  repoName: string; // 提取的仓库名称
  reusedExisting: boolean; // 是否复用既有同源目录
  cloned: boolean; // 本次是否执行了真实 git clone
  projectId: string | null; // 注册成功或幂等复用得到的项目 ID（register=false 时为 null）
  alreadyRegistered: boolean; // 项目是否原本已注册
} // 结束 CloneRepoResult

export interface FetchRepoOriginResult { // 远端 fetch 执行结果结构
  fetched: boolean; // 是否实际执行了 git fetch origin
  skippedNoOrigin: boolean; // 是否因仓库未配置 origin 远端而安全跳过
} // 结束 FetchRepoOriginResult

const LOOPBACK_HOSTS = new Set<string>(["127.0.0.1", "localhost", "::1", "[::1]"]); // 仅允许在测试 DI 放行的回环主机名白名单

/**
 * 改动原因：提供服务端 Git URL 校验入口 `validateGitUrl`（DEC-MRA001-04）。
 * 业务背景：生产路径硬编码 `allowLoopbackHttpForTest = false` 完全委托 `validateGitUrlBase`；仅测试显式注入 `allowLoopbackHttpForTest: true` 时放行无凭据、无 `?`/`#` 的回环 HTTP 地址。
 * 影响范围：probeRemoteBranches、cloneRepoToBaseDir 及 T2 水合引擎。
 */
export function validateGitUrl( // 服务端 Git URL 校验包装器
  raw: string, // 待校验 Git 地址
  opts?: { allowLoopbackHttpForTest?: boolean }, // 仅测试注入的回环 HTTP 开关
): ServerGitUrlValidationResult { // 返回校验结果
  const allowLoopback = opts?.allowLoopbackHttpForTest === true; // 生产缺省严格为 false
  if (allowLoopback && typeof raw === "string" && raw.toLowerCase().startsWith("http://")) { // 仅测试显式放行且为 http:// 时检查回环边界
    if (/[\s\x00-\x1f\x7f]/.test(raw) || raw.startsWith("-")) { // 依然拦截空白、控制字符与前导短横线
      return { ok: false, code: "invalid_git_url", message: "Git 仓库地址格式非法" }; // 拒绝非法字符
    } // 结束字符检查
    const qfCheck = inspectGitUrlQueryAndFragment(raw); // 依然严格拦截任意 `?`/`#` 与凭据 query
    if (!qfCheck.ok) { // 命中 query/fragment 直接拒绝
      return qfCheck; // 返回精确错误码
    } // 结束 query/fragment 检查
    const authority = raw.slice("http://".length).split("/")[0] ?? ""; // 提取 authority
    if (authority.includes("@")) { // 依然严格拦截任意内嵌 userinfo 凭据
      return { ok: false, code: "credential_in_git_url", message: "Git 仓库地址禁止内嵌凭据" }; // 拦截凭据
    } // 结束 userinfo 检查
    try { // 使用标准 URL 解析器核验回环主机与非空路径
      const parsed = new URL(raw); // 解析 URL
      const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, ""); // 校验非空仓库路径
      if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) && cleanPath && !cleanPath.includes("..")) { // 仅放行回环主机
        return { ok: true, normalizedUrl: raw, protocol: "http" }; // 测试回环放行
      } // 结束回环判定
    } catch { // URL 语法非法转入拒绝
      // 交由下方统一返回 invalid_git_url
    } // 结束解析捕获
    return { ok: false, code: "invalid_git_url", message: "测试回环模式仅允许合法 127.0.0.1/localhost HTTP Git 地址" }; // 非回环 HTTP 拒绝
  } // 结束测试回环分支
  return validateGitUrlBase(raw); // 生产路径全部委托共享基线校验
} // 结束 validateGitUrl

/**
 * 改动原因：实现远端 Git URL 规范化函数 `normalizeGitRemoteUrl`（DEC-MRA001-04）。
 * 业务背景：消除尾斜杠、`.git` 后缀、主机大小写及 SCP/SSH 等价写法差异，用于同源复用判定与异源 `<shortHash6>` 确定性计算。
 * 影响范围：cloneRepoToBaseDir、T2 水合引擎与单测。
 */
export function normalizeGitRemoteUrl(raw: string): string { // 将合法 Git 远端地址归一化为稳定比对键
  const trimmed = raw.trim(); // 去除首尾空白
  const stripSuffix = (p: string): string => p.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, ""); // 规范化路径并剥离末尾 .git

  const scpMatch = /^(?:[^/:@\s]+@)?([a-zA-Z0-9.-]+):([^\s?#]+)$/.exec(trimmed); // 识别 SCP 风格（排除带 :// 的标准 URL）
  if (scpMatch && !trimmed.includes("://")) { // 转换为统一 ssh://host/path 形式
    const host = scpMatch[1]!.toLowerCase(); // 主机名小写归一化
    const repoPath = stripSuffix(scpMatch[2]!); // 路径归一化
    return `ssh://${host}/${repoPath}`; // 返回规范化 SSH 键
  } // 结束 SCP 归一化

  try { // 标准 URL 归一化（https://、ssh://、测试回环 http://）
    const parsed = new URL(trimmed); // 解析 URL
    const scheme = parsed.protocol.replace(/:$/, "").toLowerCase(); // 小写协议名
    const host = parsed.hostname.toLowerCase(); // 小写主机名
    const portPart = parsed.port ? `:${parsed.port}` : ""; // 保留显式端口避免本地不同端口冲突
    const repoPath = stripSuffix(parsed.pathname); // 剥离首尾斜杠与 .git 后缀
    return `${scheme}://${host}${portPart}/${repoPath}`; // 返回稳定规范化地址
  } catch { // 兜底返回去除尾斜杠与 .git 的小写文本
    return trimmed.replace(/\/+$/g, "").replace(/\.git$/i, "").toLowerCase(); // 安全兜底
  } // 结束 URL 归一化
} // 结束 normalizeGitRemoteUrl

/**
 * 改动原因：从 Git 远端 URL 提取安全的本地目录basename（DEC-MRA001-04）。
 * 业务背景：用于在 `cloneBaseDir` 下生成可读默认目录名（如 `orders`），并对异常字符做安全过滤防目录穿越。
 * 影响范围：cloneRepoToBaseDir。
 */
export function extractRepoNameFromUrl(raw: string): string { // 提取安全仓库目录名
  const normalized = normalizeGitRemoteUrl(raw); // 先做规范化去除 .git 与尾斜杠
  const segments = normalized.split("/").filter(Boolean); // 按斜杠切分路径段
  const last = segments[segments.length - 1] ?? "repo"; // 取末段作为仓库名
  const cleaned = last.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/\.+/g, "."); // 过滤不安全字符并消除连续点号
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith(".") || cleaned.startsWith("-")) { // 防止隐藏目录或非法前缀
    return "repo"; // 回退安全默认名
  } // 结束合法性兜底
  return cleaned.slice(0, 64); // 限制最大长度 64
} // 结束 extractRepoNameFromUrl

/**
 * 改动原因：实现只读零落盘远端分支探测 `probeRemoteBranches`（DEC-MRA001-03 / P1-07）。
 * 业务背景：对尚未本地克隆的 `remote_clone` 仓库，严格通过单条 `git ls-remote --symref -- <url> HEAD refs/heads/*` 同时获取默认分支 symref 与全部远端分支头。
 * 影响范围：server/git-clone.ts、T2 server/plan-hydrator.ts 与 TC-MRA001-12/17。
 */
export async function probeRemoteBranches( // 只读探测远端仓库默认分支与分支列表
  url: string, // 待探测远端仓库地址
  opts: { timeoutMs?: number; signal?: AbortSignal; deps?: GitCloneDeps } = {}, // 超时、取消信号与 DI 选项
): Promise<ProbeRemoteBranchesResult> { // 返回结构化探测结果
  const validation = validateGitUrl(url, { allowLoopbackHttpForTest: opts.deps?.allowLoopbackHttpForTest ?? false }); // 调用 Git 前强校验 URL
  if (!validation.ok) { // 非法或含凭据 URL 立即零子进程拦截
    return { ok: false, code: validation.code, error: validation.message }; // 返回精确阻断码
  } // 结束前置 URL 校验

  const execRaw = opts.deps?.runGitRawFn ?? runGitRaw; // 取注入或默认底层执行器
  const res = await execRaw( // 以只读单条 ls-remote 命令获取 HEAD symref 与全部 refs/heads/*，显式禁用 file/ext 协议（CR P2）
    os.tmpdir(), // 固定使用系统临时目录避免任何业务目录依赖
    ["-c", "protocol.file.allow=never", "-c", "protocol.ext.allow=never", "ls-remote", "--symref", "--", url, "HEAD", "refs/heads/*"], // 严格禁用危险协议并带 -- 分隔符杜绝选项注入
    { // 传入超时、取消与环境（runGitRaw 自动注入 GIT_TERMINAL_PROMPT=0）
      timeoutMs: opts.timeoutMs ?? DEFAULT_LS_REMOTE_TIMEOUT_MS, // 默认 15s 超时
      signal: opts.signal, // 透传取消信号
      disableUnsafeProtocols: true, // 启用底层执行器协议受限标记
      ...(opts.deps?.env ? { env: opts.deps.env } : {}), // 可选测试环境变量
    }, // 结束选项
  ); // 结束 ls-remote 执行

  if (res.killed || res.timedOut || res.errorMessage || res.code !== 0) { // 非零退出、超时或中止统一归类 remote_branch_probe_failed
    const detail = res.errorMessage || res.stderr.trim() || `git ls-remote 退出码 ${String(res.code)}`; // 构造原始错误详情
    return { // 返回脱敏探测失败结果
      ok: false, // 探测失败
      code: "remote_branch_probe_failed", // 精确阻断码
      error: sanitizeSecrets(`远端分支探测失败: ${detail}`), // 强制脱敏防凭据泄漏
    }; // 结束失败返回
  } // 结束失败判定

  let defaultBranch: string | null = null; // 由 ref: refs/heads/<name>\tHEAD 解析出的默认分支
  let headSha: string | null = null; // 远端 HEAD 指向的提交 SHA
  const availableRemoteBranches: string[] = []; // 远端全部 refs/heads/* 分支名列表
  const branchShas: Record<string, string> = {}; // 远端分支提交 SHA 映射
  const seenBranches = new Set<string>(); // 去重集合

  for (const rawLine of res.stdout.split(/\r?\n/)) { // 逐行解析 ls-remote --symref 输出
    const line = rawLine.trim(); // 去除行尾空白
    if (!line) continue; // 跳过空行
    const symrefMatch = /^ref:\s+refs\/heads\/([^\t]+)\tHEAD$/.exec(line); // 匹配 HEAD 符号引用行
    if (symrefMatch) { // 提取默认分支名
      defaultBranch = symrefMatch[1]!.trim(); // 记录 symref 指向的默认分支
      continue; // 处理下一行
    } // 结束 symref 匹配
    const headObjMatch = /^([0-9a-f]{40,64})\tHEAD$/i.exec(line); // 匹配 HEAD 对象提交 SHA 行
    if (headObjMatch) { // 记录 HEAD SHA（detached HEAD 时仅存在此行而无 symref）
      headSha = headObjMatch[1]!.toLowerCase(); // 统一小写 SHA
      continue; // 处理下一行
    } // 结束 HEAD 对象匹配
    const branchMatch = /^([0-9a-f]{40,64})\trefs\/heads\/(.+)$/i.exec(line); // 匹配远端分支头行
    if (branchMatch) { // 记录分支名与对应提交 SHA
      const sha = branchMatch[1]!.toLowerCase(); // 提交 SHA
      const branchName = branchMatch[2]!.trim(); // 分支名
      if (branchName && !seenBranches.has(branchName)) { // 去重保序登记
        seenBranches.add(branchName); // 标记已见
        availableRemoteBranches.push(branchName); // 加入分支列表
        branchShas[branchName] = sha; // 登记提交 SHA
      } // 结束去重登记
    } // 结束分支头匹配
  } // 结束逐行解析

  return { // 返回完整只读探测结果
    ok: true, // 探测成功
    defaultBranch, // 无 symref 或 detached HEAD 时为 null
    availableRemoteBranches, // 远端分支清单
    branchShas, // 分支 SHA 映射
    headSha, // HEAD 提交 SHA
  }; // 结束探测返回
} // 结束 probeRemoteBranches

/**
 * 改动原因：检测目标目录是否已存在同源有效 Git 仓库（DEC-MRA001-04）。
 * 业务背景：支撑 `cloneRepoToBaseDir` 同源复用与异源 `-<shortHash6>` 消歧，避免重复克隆或覆盖已有目录。
 * 影响范围：cloneRepoToBaseDir。
 */
async function inspectExistingCloneDir( // 探测目录存在性与 origin 同源状态
  dirPath: string, // 候选目标目录
  normalizedTargetUrl: string, // 目标远端规范化 URL
  execRaw: typeof runGitRaw, // 底层 Git 执行器
  env?: NodeJS.ProcessEnv, // 可选环境
): Promise<"missing" | "same_origin" | "different"> { // 返回目录三态判定
  try { // 检查目录是否存在
    const stat = await fs.lstat(dirPath); // 读取路径元信息
    if (!stat.isDirectory() || stat.isSymbolicLink()) { // 非目录或符号链接视为异源占用不复用
      return "different"; // 拒绝复用
    } // 结束目录类型检查
  } catch (err) { // 不存在返回 missing
    if ((err as { code?: string }).code === "ENOENT") { // 确认目录尚不存在
      return "missing"; // 可直接落位
    } // 结束 ENOENT 检查
    return "different"; // 其他读取异常保守按占用处理
  } // 结束存在性检查

  const insideRes = await execRaw(dirPath, ["rev-parse", "--is-inside-work-tree"], { // 核实是否为有效 Git 工作树
    timeoutMs: 10_000, // 10s 本地探测预算
    ...(env ? { env } : {}), // 透传环境
  }); // 结束工作树检查
  if (insideRes.code !== 0 || insideRes.stdout.trim() !== "true") { // 非合法 Git 仓库视为异源占用
    return "different"; // 拒绝复用
  } // 结束工作树合法性检查

  const originRes = await execRaw(dirPath, ["remote", "get-url", "origin"], { // 读取既有目录 origin 远端地址
    timeoutMs: 10_000, // 10s 本地探测预算
    ...(env ? { env } : {}), // 透传环境
  }); // 结束 origin 查询
  if (originRes.code !== 0 || !originRes.stdout.trim()) { // 无 origin 视为异源
    return "different"; // 拒绝复用
  } // 结束 origin 检查

  return normalizeGitRemoteUrl(originRes.stdout.trim()) === normalizedTargetUrl ? "same_origin" : "different"; // 比对规范化远端地址
} // 结束 inspectExistingCloneDir

/**
 * 改动原因：实现原子安全克隆与注册复用 `cloneRepoToBaseDir`（DEC-MRA001-04 / TC-MRA001-18..20/28/37）。
 * 业务背景：严格前置 URL 校验与 `cloneBaseDir` 目录校验，采用 `.tmp-*` 临时目录克隆 + 失败彻底清理 + 成功原子 rename，同源复用、异源 `<repoName>-<shortHash6>` 消歧，注册失败保留有效目录。
 * 影响范围：server/git-clone.ts 与 T3 server/ai-provisioner.ts。
 */
export async function cloneRepoToBaseDir( // 安全克隆远端仓至公共目录并按需注册项目
  input: CloneRepoInput, // 克隆入参
  deps: GitCloneDeps = {}, // 可选测试 DI 依赖
): Promise<CloneRepoResult> { // 返回克隆/复用及注册结果
  const validation = validateGitUrl(input.gitUrl, { allowLoopbackHttpForTest: deps.allowLoopbackHttpForTest ?? false }); // 前置强校验 URL
  if (!validation.ok) { // 非法或含凭据 URL 立即拒止，0 子进程 0 落盘
    throw new Error(`[${validation.code}] ${validation.message}`); // 抛出带精确阻断码的脱敏错误
  } // 结束 URL 校验

  const baseDir = expandHomeDir(input.cloneBaseDir); // 展开 ~ 为真实绝对路径
  try { // 检查 cloneBaseDir 是否已存在且为合法目录
    const baseStat = await fs.lstat(baseDir); // 读取元信息
    if (!baseStat.isDirectory()) { // 若指向普通文件等非目录直接报 clone_base_dir_not_directory（TC-MRA001-20）
      throw new Error(`[clone_base_dir_not_directory] 克隆根目录不是有效目录: ${baseDir}`); // 精确错误码
    } // 结束非目录拦截
  } catch (err) { // 仅当 ENOENT 时自动创建根目录，其余错误原样抛出
    if ((err as { code?: string }).code === "ENOENT") { // 尚不存在则创建
      await fs.mkdir(baseDir, { recursive: true }); // 创建公共克隆根目录
    } else { // 已抛出 clone_base_dir_not_directory 或权限异常直接上抛
      throw err; // 向上传播错误
    } // 结束错误分支
  } // 结束 cloneBaseDir 检查

  const execRaw = deps.runGitRawFn ?? runGitRaw; // 选定底层 Git 执行器
  const repoName = extractRepoNameFromUrl(input.gitUrl); // 提取默认仓库目录名
  const normalizedTarget = normalizeGitRemoteUrl(input.gitUrl); // 规范化目标远端 URL
  const shortHash6 = crypto.createHash("sha256").update(normalizedTarget, "utf8").digest("hex").slice(0, 6); // 计算异源消歧 6 位短哈希

  const primaryDir = path.join(baseDir, repoName); // 首选落位目录 <cloneBaseDir>/<repoName>
  const primaryState = await inspectExistingCloneDir(primaryDir, normalizedTarget, execRaw, deps.env); // 检查首选目录状态

  let finalDir = primaryDir; // 最终落位目录
  let reusedExisting = false; // 是否命中同源复用
  if (primaryState === "same_origin") { // 同源目录已存在直接复用（0 次新克隆）
    finalDir = primaryDir; // 绑定首选目录
    reusedExisting = true; // 标记复用
  } else if (primaryState === "different") { // 首选目录已被异源仓占用，启用 <repoName>-<shortHash6> 消歧
    const hashedDir = path.join(baseDir, `${repoName}-${shortHash6}`); // 异源消歧目录
    const hashedState = await inspectExistingCloneDir(hashedDir, normalizedTarget, execRaw, deps.env); // 检查消歧目录状态
    if (hashedState === "same_origin") { // 消歧目录已存在且同源直接复用
      finalDir = hashedDir; // 绑定消歧目录
      reusedExisting = true; // 标记复用
    } else if (hashedState === "missing") { // 消歧目录空闲可原子落位
      finalDir = hashedDir; // 绑定消歧目录
    } else { // 极端碰撞情况拒绝覆盖
      throw new Error(`[clone_failed] 克隆目标目录已被其他内容占用，拒绝覆盖: ${hashedDir}`); // 安全拒绝
    } // 结束消歧目录判定
  } // 结束落位目录解析

  if (!reusedExisting) { // 未命中复用时在同级创建 .tmp-* 临时目录执行原子克隆
    const tempDir = path.join(baseDir, `.tmp-${repoName}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`); // 构造同目录临时路径确保 rename 原子性
    try { // 执行无交互 git clone，失败/超时/取消彻底清理 .tmp-*
      const cloneRes = await execRaw( // 派生受控无 shell git clone，显式禁用 file/ext 协议（CR P2）
        baseDir, // 以公共克隆根目录作为 cwd
        ["-c", "protocol.file.allow=never", "-c", "protocol.ext.allow=never", "clone", "--progress", "--", input.gitUrl, tempDir], // 严格禁用危险协议并带 -- 分隔符防选项注入
        { // 注入 120s 默认超时、AbortSignal 与环境（runGitRaw 自动保证 GIT_TERMINAL_PROMPT=0）
          timeoutMs: input.timeoutMs ?? DEFAULT_CLONE_TIMEOUT_MS, // 默认 120s
          signal: input.signal, // 透传取消信号
          disableUnsafeProtocols: true, // 启用底层执行器协议受限标记
          ...(deps.env ? { env: deps.env } : {}), // 可选测试环境
        }, // 结束执行选项
      ); // 结束 clone 执行
      if (cloneRes.killed || cloneRes.timedOut || cloneRes.errorMessage || cloneRes.code !== 0) { // 任一异常归类 clone_failed
        const detail = cloneRes.errorMessage || cloneRes.stderr.trim() || `git clone 退出码 ${String(cloneRes.code)}`; // 提取原始失败原因
        throw new Error(`[clone_failed] 克隆仓库失败: ${sanitizeSecrets(detail)}`); // 脱敏抛出
      } // 结束失败判定
      await fs.rename(tempDir, finalDir); // 克隆成功后原子重命名为最终目录
    } catch (err) { // 克隆或 rename 失败务必清理半成品临时目录，绝不残留 .tmp-*
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {}); // 尽力彻底清理半成品
      if (err instanceof Error && err.message.includes("[clone_failed]")) { // 保留已分类脱敏错误
        throw err; // 原样上抛
      } // 结束已分类判断
      const msg = err instanceof Error ? err.message : String(err); // 提取错误消息
      throw new Error(`[clone_failed] 克隆仓库落盘失败: ${sanitizeSecrets(msg)}`); // 统一归类 clone_failed 并脱敏
    } // 结束原子克隆异常清理
  } // 结束新建克隆分支

  const realFinalDir = await fs.realpath(finalDir); // 归一化最终落盘目录物理路径
  let projectId: string | null = null; // 项目 ID（register=false 时保持 null）
  let alreadyRegistered = false; // 是否原已注册

  if (input.register !== false) { // 默认复用 registerProject 完成 Fail-Closed 项目注册
    try { // 注册失败时绝不删除已成功落盘的公共仓目录（TC-MRA001-28）
      const regRes = await registerProject({ path: realFinalDir, useGitRoot: true }, deps.projectBrowserDeps); // 幂等注册项目
      projectId = regRes.projectId; // 记录项目 ID
      alreadyRegistered = regRes.alreadyRegistered; // 记录是否幂等命中
    } catch (err) { // 抛出专用 CloneRegisterError 携带保留目录路径
      const rawMsg = err instanceof Error ? err.message : String(err); // 提取原始错误
      throw new CloneRegisterError(`仓库已克隆但注册项目失败: ${rawMsg}`, realFinalDir); // 保留目录并脱敏抛出
    } // 结束注册异常捕获
  } // 结束可选注册

  return { // 返回完整克隆与注册结果
    repoRoot: realFinalDir, // 规范化物理路径
    repoName, // 仓库名
    reusedExisting, // 是否复用
    cloned: !reusedExisting, // 是否真实执行克隆
    projectId, // 项目 ID
    alreadyRegistered, // 是否原已注册
  }; // 结束克隆返回
} // 结束 cloneRepoToBaseDir

/**
 * 改动原因：实现远端 origin 同步函数 `fetchRepoOrigin`（DEC-MRA001-04 / DEC-MRA001-05）。
 * 业务背景：在 `ProvisionJob` 建 worktree 前刷新所有选中仓远端 refs，防止远端漂移导致分支冲突；未配置 origin 的纯本地仓安全跳过，fetch 失败脱敏抛出 `[fetch_failed]`。
 * 影响范围：server/git-clone.ts 与 T3 server/ai-provisioner.ts。
 */
export async function fetchRepoOrigin( // 同步指定本地仓的 origin 远端引用
  repoRoot: string, // 目标本地仓库根路径
  opts: { timeoutMs?: number; signal?: AbortSignal; deps?: GitCloneDeps } = {}, // 超时、取消与 DI 选项
): Promise<FetchRepoOriginResult> { // 返回 fetch 执行结果
  const execRaw = opts.deps?.runGitRawFn ?? runGitRaw; // 选定底层 Git 执行器
  const remoteCheck = await execRaw(repoRoot, ["remote", "get-url", "origin"], { // 先探测仓库是否配置了 origin 远端
    timeoutMs: 10_000, // 10s 本地查询预算
    signal: opts.signal, // 透传取消信号
    ...(opts.deps?.env ? { env: opts.deps.env } : {}), // 可选测试环境
  }); // 结束 origin 查询
  if (remoteCheck.code !== 0 || !remoteCheck.stdout.trim()) { // 纯本地无 origin 仓安全跳过不报错
    if (remoteCheck.killed || remoteCheck.timedOut) { // 若因中止或超时失败仍须归类 fetch_failed
      throw new Error(`[fetch_failed] ${sanitizeSecrets(remoteCheck.errorMessage || "检查 origin 远端已中止或超时")}`); // 抛出中止/超时错
    } // 结束中止检查
    return { fetched: false, skippedNoOrigin: true }; // 安全跳过无 origin 仓
  } // 结束无 origin 分支

  const fetchRes = await execRaw(repoRoot, ["fetch", "--prune", "origin"], { // 执行无交互 origin 引用同步
    timeoutMs: opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS, // 默认 30s 超时
    signal: opts.signal, // 透传取消信号
    ...(opts.deps?.env ? { env: opts.deps.env } : {}), // 可选测试环境
  }); // 结束 fetch 执行
  if (fetchRes.killed || fetchRes.timedOut || fetchRes.errorMessage || fetchRes.code !== 0) { // fetch 任一失败统一归类 fetch_failed 并脱敏
    const detail = fetchRes.errorMessage || fetchRes.stderr.trim() || `git fetch 退出码 ${String(fetchRes.code)}`; // 提取原始错误
    throw new Error(`[fetch_failed] 同步远端 origin 失败: ${sanitizeSecrets(detail)}`); // 脱敏抛出
  } // 结束失败检查

  return { fetched: true, skippedNoOrigin: false }; // 返回成功同步结果
} // 结束 fetchRepoOrigin
