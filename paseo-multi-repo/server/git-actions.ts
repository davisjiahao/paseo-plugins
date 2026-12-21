import crypto from "node:crypto"; // 引入加密模块用于原始 Diff 指纹与流式组合 worktreeHash 计算
import fsSync from "node:fs"; // 引入同步 fs 接口以 64KB 恒定内存创建只读文件流
import fs from "node:fs/promises"; // 引入异步 fs 接口用于 lstat、readlink 与叶子 symlink 安全删除
import path from "node:path"; // 改动原因：引入路径工具构造 GIT_CEILING_DIRECTORIES 与规范路径比对；业务背景：P1-08 防止未初始化子模块目录向上发现父仓 HEAD；影响范围：computeWorktreeHashWithHeadOid
import { // 引入 Phase 2 共享契约 Schema 与类型定义
  type BatchCommitInput, // 跨仓批量提交入参类型
  BatchCommitInputSchema, // 跨仓批量提交入参 Zod Schema
  type BatchCommitOutput, // 跨仓批量提交出参类型
  type BatchCommitRepoResult, // 跨仓批量提交单仓明细类型
  type GitActionErrorCode, // 15 个统一受控错误码联合类型
  GitActionInputSchema, // 单仓 8 类 Git 写操作判别联合 Schema
  type GitActionOutput, // 单仓 Git 写操作出参类型
  type GitActionRawInput, // 允许省略默认值的单仓 Git 写操作原始入参类型
  type RepoBinding, // 子仓绑定元数据类型
} from "../shared/schema"; // 指向共享 Schema 模块
import { // 引入 git-engine 路径安全校验、状态解析与 Diff 上限常量
  MAX_UNTRACKED_DIFF_BYTES, // 512KB Diff 字节截断上限常量（与 getFileDiff 对齐）
  parsePorcelainStatusDetailedZ, // 解析 git status --porcelain=v1 -z -uall 为 staged/unstaged/untracked
  resolveSafeLeafInWorktree, // 叶子路径安全边界校验（仅校父目录 realpath、拒目录、放行叶子 symlink）
} from "./git-engine"; // 指向 git-engine 模块
import { // 引入底层 Git 执行器、仓锁、并发池与统一脱敏函数
  mapWithConcurrency, // 有界并发池（批量哈希上限 8）
  runGit, // 常规受控 Git 执行器
  runGitBounded, // 有界流式 Git 执行器（含原始 stdoutBuffer）
  runGitRaw, // 改动原因：引入原始退出码 Git 探测执行器；业务背景：P1-06 精确区分正常缺项与超时/故障并严格 fail-closed；影响范围：probeUpstreamRef / readOptionalGitConfig / resolveExplicitPushTarget
  runGitWithStdin, // 支持原始 Buffer stdin 与超时回收的 Git 执行器
  sanitizeGitErrorMessage, // 统一错误脱敏函数（URL user:pass / token-only / Authorization）
  withRepoLock, // 按 realpath 归一化的仓级串行互斥锁
} from "./git-exec"; // 指向 git-exec 模块
import { // 引入 Provisioner 元数据读取、归属校验与已阅 key 自动回收入口
  type ProvisionerPaseoApi, // Paseo 服务端最小 API 接口
  pruneRepoReviewedHashes, // Commit/Discard 后自动回收无改动文件已阅 key
  readWorkspaceMultiRepoMeta, // 读取多仓工作区权威元数据
  verifyWorkspaceOwnership, // 改动原因：引入写前工作区及子仓所有权校验；业务背景：P1-01 阻断失效绑定或目录被替换引发跨工作树误写；影响范围：executeGitAction / executeBatchCommit
} from "./provisioner"; // 指向 provisioner 模块

/** Phase 2 默认 Hunk Diff 行数截断上限（与 DiffViewer 默认 1500 行对齐，防止盲写不可见 Hunk）。 */
export const DEFAULT_MAX_DIFF_LINES = 1500; // 改动原因：导出与前端对齐的默认行数上限；业务背景：Hunk 资格前置判定需拦截超行截断文件；影响范围：git-actions 与 TC-MRP2001-04

/** 常规 Git 写操作默认超时预算（15s，覆盖 Stage/Unstage/Discard/Commit）。 */
export const GIT_WRITE_TIMEOUT_MS = 15_000; // 改动原因：导出常规写操作超时预算常量；业务背景：对齐 03-tech-spec §4.9 超时契约；影响范围：git-actions 与 TC-MRP2001-17

/** 远端 Git Push 默认超时预算（60s，覆盖网络推送与远端 hook 耗时）。 */
export const GIT_PUSH_TIMEOUT_MS = 60_000; // 改动原因：导出远端 Push 长超时预算常量；业务背景：对齐 03-tech-spec §4.9 超时契约；影响范围：git-actions 与 TC-MRP2001-17

const MAX_COMMIT_MESSAGE_PREVIEW_CHARS = 16_384; // Amend 预填最近提交说明的最大截断长度（与 CommitMessageSchema 上限对齐）
const LS_TREE_PATH_CHUNK_SIZE = 200; // 批量调用 git ls-tree 的单批路径数上限，防止超长 argv 触发 E2BIG
const STREAM_HASH_HIGH_WATER_MARK = 64 * 1024; // 流式 SHA-256 恒定 64KB 内存缓冲区大小（零大文件 OOM）

/**
 * 改动原因：定义 Phase 2 统一受控业务错误类，显式绑定 15 项受控错误码并强制脱敏消息。
 * 业务背景：避免调用方依赖易碎 stderr 文本匹配，并确保所有上抛异常均经过凭据脱敏。
 * 影响范围：server/git-actions.ts 及调用方异常处理。
 */
export class GitActionError extends Error { // 导出受控 Git 写操作业务错误类
  readonly code: GitActionErrorCode; // 结构化受控错误码

  constructor(code: GitActionErrorCode, message: string) { // 构造时统一执行错误脱敏
    super(sanitizeGitErrorMessage(message)); // 对外暴露脱敏后的错误说明
    this.name = "GitActionError"; // 标记错误类名
    this.code = code; // 保存结构化错误码
  } // 结束构造函数
} // 结束 GitActionError 类定义

/**
 * 可选 Git 写操作执行选项（供服务端常规调用与集成测试注入隔离 env / 短超时使用）。
 */
export interface GitActionExecutionOptions { // 定义写操作执行选项接口
  baseDir?: string; // 改动原因：新增可选受管工作区根目录配置；业务背景：P1-01 供 verifyWorkspaceOwnership 核验 rootDir 位于 baseDir 边界内；影响范围：executeGitAction / executeBatchCommit / safePruneReviewedHashes
  env?: NodeJS.ProcessEnv; // 可选隔离环境变量（测试用于屏蔽宿主机 gitconfig 或注入包装脚本）
  timeoutMs?: number; // 可选常规写操作超时覆写（默认 15_000ms）
  pushTimeoutMs?: number; // 可选 Push 操作超时覆写（默认 60_000ms）
  maxDiffLines?: number; // 可选 Hunk Diff 行数截断上限覆写（默认 1500）
} // 结束执行选项接口

/**
 * 改动原因：新增三态 upstream 探测结果联合类型（P1-06）。
 * 业务背景：显式区分“已配置 upstream”、“正常未配置 upstream”与“探测超时/执行故障”，避免将故障误当作无 upstream 放行 Amend。
 * 影响范围：probeUpstreamRef、probeCanAmend 与 collectRepoSnapshot。
 */
export type UpstreamRefProbeResult = // 导出三态 upstream 探测结果类型
  | { readonly status: "configured"; readonly ref: string } // 已明确配置 upstream 分支引用
  | { readonly status: "none" } // Git 明确回报当前分支未配置 upstream
  | { readonly status: "error"; readonly message: string }; // 超时或执行故障（一律 fail-closed）

/**
 * `probeCanAmend` 探测结果快照，供 `collectRepoSnapshot` 透出前端及 `commit(amend=true)` 服务端二次拦截复用。
 */
export interface AmendProbeResult { // 定义 Amend 资格探测结果结构
  hasHead: boolean; // 当前仓库是否存在至少一个 HEAD 提交（unborn 空仓为 false）
  detachedHead: boolean; // 当前仓库是否处于 detached HEAD 状态
  canAmend: boolean; // 当前 HEAD 是否允许安全执行 Amend（异常一律 fail-closed 为 false）
  amendDisabledReason?: string; // 禁止 Amend 时的中文原因说明
  lastCommitMessage?: string; // 仅 canAmend === true 时返回的最近一次提交说明（截断至 16384 字符）
} // 结束 AmendProbeResult 定义

/**
 * 将底层异常归类为 Phase 2 受控错误码并统一执行凭据脱敏。
 */
function classifyGitError( // 将任意异常归类为受控错误码与脱敏文案
  err: unknown, // 捕获的原始异常
  opts: { fallback?: GitActionErrorCode; isPush?: boolean } = {}, // 可选兜底码与是否为 Push 场景
): { code: GitActionErrorCode; message: string } { // 返回受控码与脱敏错误说明
  if (err instanceof GitActionError) { // 已知受控业务错误直接复用原错误码
    return { code: err.code, message: sanitizeGitErrorMessage(err.message) }; // 返回脱敏文案
  } // 结束 GitActionError 透传
  const message = sanitizeGitErrorMessage(err instanceof Error ? err.message : String(err)); // 统一执行敏感凭据脱敏
  if (/执行超时|ETIMEDOUT/i.test(message)) { // 识别子进程超时
    return { code: "GIT_TIMEOUT", message }; // 归类为 GIT_TIMEOUT
  } // 结束超时识别
  if (/index\.lock|Unable to create .*\.lock|Another git process seems to be running/i.test(message)) { // 识别外部进程占用 Git 锁文件
    return { code: "GIT_LOCKED", message }; // 归类为 GIT_LOCKED（严禁自动删锁）
  } // 结束锁冲突识别
  if ( // Push 场景识别远端拒绝 / non-fast-forward
    opts.isPush &&
    /non-fast-forward|fetch first|failed to push some refs|\[rejected\]|\[remote rejected\]|pre-receive hook declined/i.test(message)
  ) { // 命中远端拒绝模式
    return { code: "PUSH_REJECTED", message }; // 归类为 PUSH_REJECTED
  } // 结束 Push 拒绝识别
  return { code: opts.fallback ?? "GIT_ERROR", message }; // 其余归类为兜底错误码
} // 结束 classifyGitError

/**
 * 使用 64KB 恒定内存流式计算常规文件的原始内容 SHA-256 hex（不设 >10MB 降级，确保任意大小文件 0 漏失）。
 */
function streamFileSha256(filePath: string): Promise<string> { // 流式计算文件原始字节 SHA-256
  return new Promise((resolve, reject) => { // 封装流事件为 Promise
    const hash = crypto.createHash("sha256"); // 初始化 SHA-256 哈希实例
    const stream = fsSync.createReadStream(filePath, { highWaterMark: STREAM_HASH_HIGH_WATER_MARK }); // 以 64KB 固定缓冲流式读取避免大文件 OOM
    stream.on("data", (chunk) => { // 逐块喂入哈希器（原始 Buffer 不做 UTF-8 解码）
      hash.update(chunk); // 增量更新摘要
    }); // 结束 data 监听
    stream.on("error", reject); // 传递文件读取异常
    stream.on("end", () => { // 流读完后输出完整 64 位小写 hex
      resolve(hash.digest("hex")); // 返回完整 hex 摘要
    }); // 结束 end 监听
  }); // 结束 Promise 封装
} // 结束 streamFileSha256

/**
 * 批量读取 `HEAD` 下指定路径集合的 blob/gitlink OID 映射与受管 gitlink (160000) 集合（使用 `--literal-pathspecs` 支持字面通配符路径）。
 */
async function batchResolveHeadOids( // 批量查询 HEAD 树中的路径 OID 与 gitlink 标记
  worktreePath: string, // 子仓 worktree 路径
  relPaths: readonly string[], // 待查询相对路径列表
  gitOpts: { env?: NodeJS.ProcessEnv; timeoutMs?: number }, // Git 执行选项
): Promise<{ hasHead: boolean; oids: Map<string, string>; headGitlinks: Set<string> }> { // 返回是否存在 HEAD、路径->OID 映射与 HEAD gitlink 集合
  const oids = new Map<string, string>(); // 初始化结果映射
  const headGitlinks = new Set<string>(); // 改动原因：记录 HEAD 中 mode 160000 的受管 gitlink 路径；业务背景：P1-08 仅对受管子模块放行目录指纹计算；影响范围：computeSingleWorktreeHash / computeRepoWorktreeHashes / isManagedGitlinkPath
  let hasHead = false; // 标记当前仓库是否存在 HEAD 提交
  try { // 先校验是否存在 HEAD 提交
    await runGit(worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], gitOpts); // 探测 HEAD 提交
    hasHead = true; // 确认存在 HEAD
  } catch { // unborn 空仓或异常时跳过 ls-tree
    return { hasHead: false, oids, headGitlinks }; // 返回无 HEAD 标记
  } // 结束 HEAD 探测

  if (relPaths.length === 0) { // 空路径列表直接返回
    return { hasHead: true, oids, headGitlinks }; // 返回空映射
  } // 结束空列表短路

  for (let offset = 0; offset < relPaths.length; offset += LS_TREE_PATH_CHUNK_SIZE) { // 按每批 200 条分片防命令行超长
    const chunk = relPaths.slice(offset, offset + LS_TREE_PATH_CHUNK_SIZE); // 取当前分片路径
    const out = await runGit( // 以 --literal-pathspecs -z 精确查询当前分片的 HEAD OID
      worktreePath, // 目标 worktree
      ["--literal-pathspecs", "ls-tree", "-z", "HEAD", "--", ...chunk], // 全局禁用通配符展开
      gitOpts, // 透传环境与超时配置
    ).catch(() => ""); // 单批失败时回退空串（未命中路径视为 MISSING）
    if (!out) continue; // 无输出跳过解析
    for (const record of out.split("\0")) { // 按 NUL 分隔解析每条 ls-tree 记录
      if (!record) continue; // 忽略末尾空项
      const tabIdx = record.indexOf("\t"); // 定位元数据与路径之间的 Tab 分隔符
      if (tabIdx === -1) continue; // 格式异常跳过
      const metaPart = record.slice(0, tabIdx); // 形如 "100644 blob <40-hex-oid>" 或 "160000 commit <40-hex-oid>"
      const entryPath = record.slice(tabIdx + 1); // 原始字面相对路径
      const parts = metaPart.split(" "); // 拆分 mode / type / oid
      const mode = parts[0]?.trim(); // 提取 Git 条目模式
      const type = parts[1]?.trim(); // 提取 Git 对象类型
      const oid = parts[2]?.trim(); // 提取 40 位对象 OID
      if (entryPath && oid) { // 记录有效映射
        oids.set(entryPath, oid); // 写入路径->OID 映射表
        if (mode === "160000" || type === "commit") { // 识别 HEAD 中的受管子模块 gitlink
          headGitlinks.add(entryPath); // 登记受管 gitlink 路径
        } // 结束 gitlink 识别
      } // 结束有效条目写入
    } // 结束分片记录遍历
  } // 结束分片循环

  return { hasHead, oids, headGitlinks }; // 返回批量 HEAD OID 与 gitlink 查询结果
} // 结束 batchResolveHeadOids

/**
 * 改动原因：新增索引阶段受管 gitlink (mode 160000) 批量探测函数（P1-08）。
 * 业务背景：覆盖尚未提交到 HEAD 但已暂存到索引的子模块条目，防止新加子模块无法计算已阅指纹。
 * 影响范围：isManagedGitlinkPath / computeSingleWorktreeHash / computeRepoWorktreeHashes。
 */
async function batchResolveIndexGitlinks( // 批量查询索引中 mode 为 160000 的受管 gitlink 集合
  worktreePath: string, // 子仓 worktree 路径
  relPaths: readonly string[], // 待查询相对路径列表
  gitOpts: { env?: NodeJS.ProcessEnv; timeoutMs?: number }, // Git 执行选项
): Promise<Set<string>> { // 返回索引中确认为 160000 的路径集合
  const indexGitlinks = new Set<string>(); // 初始化索引 gitlink 集合
  if (relPaths.length === 0) return indexGitlinks; // 空列表短路

  for (let offset = 0; offset < relPaths.length; offset += LS_TREE_PATH_CHUNK_SIZE) { // 分片查询防止超长参数
    const chunk = relPaths.slice(offset, offset + LS_TREE_PATH_CHUNK_SIZE); // 取当前分片
    const out = await runGit( // 查询指定路径的索引 stage 条目
      worktreePath, // 目标 worktree
      ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...chunk], // 全局禁用通配符并 NUL 分隔
      gitOpts, // 透传环境与超时
    ).catch(() => ""); // 查询失败保守返回空集合（绝不误放行普通目录）
    if (!out) continue; // 无输出跳过
    for (const record of out.split("\0")) { // 逐条解析 `<mode> <oid> <stage>\t<path>`
      if (!record) continue; // 忽略尾空项
      const tabIdx = record.indexOf("\t"); // 定位元数据与路径分隔 Tab
      if (tabIdx === -1) continue; // 跳过非法格式
      const metaPart = record.slice(0, tabIdx); // 提取 `<mode> <oid> <stage>`
      const entryPath = record.slice(tabIdx + 1); // 提取字面路径
      const mode = metaPart.split(" ")[0]?.trim(); // 提取索引条目的 mode
      if (entryPath && mode === "160000") { // 严格匹配 Git gitlink mode 160000
        indexGitlinks.add(entryPath); // 登记索引中的受管 gitlink
      } // 结束 mode 判定
    } // 结束条目遍历
  } // 结束分片循环

  return indexGitlinks; // 返回受管 gitlink 集合
} // 结束 batchResolveIndexGitlinks

/**
 * 改动原因：导出单路径受管 gitlink (mode 160000) 校验函数（P1-08）。
 * 业务背景：核验 `ls-tree HEAD` 与 `ls-files --stage` 中是否存在 mode `160000` 精确记录，确保仅受管子模块在已阅路径校验放行目录，普通目录与 Discard 拒绝行为零放宽。
 * 影响范围：server/provisioner.ts (`setFileReviewed`) 与 server/git-actions.ts。
 */
export async function isManagedGitlinkPath( // 判定路径是否为 Git 确认的 mode 160000 受管子模块
  worktreePath: string, // 子仓 worktree 路径
  relPath: string, // 待校验相对路径
  opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }, // 可选 Git 执行选项
): Promise<boolean> { // 仅确认 mode 160000 时返回 true
  const gitOpts = { env: opts?.env, timeoutMs: opts?.timeoutMs ?? GIT_WRITE_TIMEOUT_MS }; // 组装选项
  const [{ headGitlinks }, indexGitlinks] = await Promise.all([ // 并发核验 HEAD 与索引两处记录
    batchResolveHeadOids(worktreePath, [relPath], gitOpts), // 查询 HEAD ls-tree
    batchResolveIndexGitlinks(worktreePath, [relPath], gitOpts), // 查询索引 ls-files --stage
  ]); // 结束并发核验
  return headGitlinks.has(relPath) || indexGitlinks.has(relPath); // 任一处确认为 160000 即受管 gitlink
} // 结束 isManagedGitlinkPath

/**
 * 计算单个路径的工作区侧三元组并按 `03-tech-spec.md §4.6` 公式组装 16 位 `worktreeHash`。
 */
async function computeWorktreeHashWithHeadOid( // 结合已知 headOid 计算单文件 16 位组合指纹
  worktreePath: string, // 子仓 worktree 路径
  relPath: string, // 仓库内相对路径
  headOid: string, // 预查询好的 HEAD OID（或 "UNBORN" / "MISSING"）
  gitOpts: { env?: NodeJS.ProcessEnv; timeoutMs?: number }, // Git 执行选项
  isManagedGitlink = false, // 改动原因：显式标示是否已由 Git 确认为 mode 160000 受管 gitlink；业务背景：P1-08 仅对受管子模块放行目录并读取子模块 HEAD；影响范围：computeSingleWorktreeHash / computeRepoWorktreeHashes
): Promise<string> { // 返回 16 位 hex 组合指纹
  const leaf = await resolveSafeLeafInWorktree(worktreePath, relPath, { allowGitlinkDirectory: isManagedGitlink }); // 校验父目录真路径边界；仅受管 gitlink 放行目录，普通目录依然拒绝
  let wtKind: string; // 工作区条目类型
  let wtMode: string; // 工作区条目权限模式
  let wtHash: string; // 工作区条目内容摘要

  if (leaf.kind === "missing") { // 已删除文件
    wtKind = "deleted"; // 标记已删除类型
    wtMode = "0"; // 已删除模式固定 "0"
    wtHash = "MISSING"; // 已删除内容摘要固定 "MISSING"
  } else if (leaf.kind === "symlink") { // 叶子符号链接：仅读取链接目标文本，绝不读取外部目标文件
    wtKind = "symlink"; // 标记符号链接类型
    wtMode = "120000"; // Git 符号链接标准模式
    const linkTarget = await fs.readlink(leaf.absPath); // 读取符号链接自身指向文本
    wtHash = crypto.createHash("sha256").update(linkTarget, "utf8").digest("hex"); // 对链接文本求 SHA-256
  } else if (leaf.kind === "file") { // 常规文件：统一 64KB 流式 SHA-256（无 >10MB 降级）
    const st = await fs.lstat(leaf.absPath); // 读取精确权限位以捕获 chmod 变更
    wtKind = "file"; // 标记常规文件类型
    wtMode = (st.mode & 0o111) !== 0 ? "100755" : "100644"; // 区分可执行位与普通文件位
    wtHash = await streamFileSha256(leaf.absPath); // 全文件流式 SHA-256 确保大文件同尺寸同 mtime 改写 0 漏失
  } else { // 受管 gitlink 子模块条目（经 resolveSafeLeafInWorktree 核实路径在 realBase 内）
    wtKind = "other"; // 标记其他类型
    wtMode = "160000"; // gitlink 模式
    // 改动原因：通过 GIT_CEILING_DIRECTORIES + `--show-toplevel` 双重校验阻断未初始化空子模块向上发现父仓 HEAD（P1-08）；业务背景：对齐规格 03:661，未初始化或缺少独立子仓 HEAD 必须严格回退 MISSING；影响范围：computeSingleWorktreeHash / computeRepoWorktreeHashes
    wtHash = await (async (): Promise<string> => { // 封装子模块独立 HEAD 边界解析
      try { // 任何解析异常一律安全回退 MISSING
        const realLeafDir = await fs.realpath(leaf.absPath); // 归一化子模块叶子物理目录
        const realParentWt = await fs.realpath(worktreePath).catch(() => path.resolve(worktreePath)); // 归一化父仓物理目录
        const ceilingDirs = Array.from( // 组合叶子父目录与父仓根作为 Git 向上发现天花板，阻断越界发现父仓
          new Set([path.dirname(realLeafDir), path.dirname(leaf.absPath), realParentWt, path.resolve(worktreePath)]),
        ).join(path.delimiter); // 按平台路径分隔符拼接
        const subEnv: NodeJS.ProcessEnv = { // 基于调用方环境构造隔离边界环境变量
          ...(gitOpts.env ?? process.env), // 保留调用方隔离设置
          GIT_CEILING_DIRECTORIES: ceilingDirs, // 严格截停向上目录查找
        }; // 结束环境对象构造
        delete subEnv.GIT_DIR; // 防止外部 GIT_DIR 强制指向父仓
        delete subEnv.GIT_WORK_TREE; // 防止外部 GIT_WORK_TREE 强制指向父仓
        const out = await runGit(realLeafDir, ["rev-parse", "--show-toplevel", "HEAD"], { // 原子读取子仓顶层路径与 HEAD 提交
          ...gitOpts, // 沿用原超时设置
          env: subEnv, // 注入截停边界环境
        }); // 结束 rev-parse 执行
        const lines = out.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean); // 拆分两行输出
        if (lines.length !== 2) return "MISSING"; // 输出形态异常回退 MISSING
        const realTop = await fs.realpath(lines[0]!); // 归一化探测到的仓库顶层物理路径
        const subHead = lines[1]!; // 提取子模块 HEAD 提交哈希
        if (realTop !== realLeafDir || !/^[0-9a-f]{40,64}$/i.test(subHead)) { // 双重校验：顶层必须严格等于叶子目录且 HEAD 为合法提交 SHA
          return "MISSING"; // 非独立子仓或无合法 HEAD 一律回退 MISSING
        } // 结束双重边界校验
        return subHead; // 返回已确认属于该子模块的真实 HEAD SHA
      } catch { // 未初始化空子模块被 ceiling 截停或无提交时严格回退 MISSING
        return "MISSING"; // 回退规格规定的 MISSING 哨兵值
      } // 结束异常捕获
    })(); // 立即求值子模块 HEAD 指纹
  } // 结束类型分流

  return crypto // 按 03-tech-spec §4.6 权威公式拼装并截取前 16 位 hex
    .createHash("sha256") // 创建 SHA-256 摘要器
    .update(`v1\x00${headOid}\x00${wtKind}\x00${wtMode}\x00${wtHash}`, "utf8") // 使用 NUL 分隔五元组防拼接碰撞
    .digest("hex") // 输出 64 位小写 hex
    .slice(0, 16); // 取前 16 位作为稳定紧凑指纹
} // 结束 computeWorktreeHashWithHeadOid

/**
 * 改动原因：计算单个工作区变更文件的 16 位流式组合 `worktreeHash`（DEC-MRP2001-02 / P1-08）。
 * 业务背景：供 `setFileReviewed` 持久化已阅基线，确保 Stage/Unstage 0 误失效、任意大小常规文件改写 0 漏失，并支持受管 gitlink (160000) 子模块 HEAD 指纹。
 * 影响范围：server/provisioner.ts (`setFileReviewed`) 与 TC-MRP2001-13。
 */
export async function computeSingleWorktreeHash( // 计算单文件组合 worktreeHash
  worktreePath: string, // 子仓 worktree 路径
  relPath: string, // 仓库内相对路径
  opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }, // 可选 Git 执行选项
): Promise<string> { // 返回 16 位 hex 组合指纹
  const gitOpts = { env: opts?.env, timeoutMs: opts?.timeoutMs ?? GIT_WRITE_TIMEOUT_MS }; // 组装 Git 执行选项
  const [{ hasHead, oids, headGitlinks }, indexGitlinks] = await Promise.all([ // 并发查询 HEAD OID 与受管 gitlink 身份
    batchResolveHeadOids(worktreePath, [relPath], gitOpts), // 查询 HEAD OID 与 HEAD gitlink
    batchResolveIndexGitlinks(worktreePath, [relPath], gitOpts), // 查询索引 gitlink
  ]); // 结束并发查询
  const headOid = !hasHead ? "UNBORN" : (oids.get(relPath) ?? "MISSING"); // 按 unborn / missing / blobOid 归一化
  const isGitlink = headGitlinks.has(relPath) || indexGitlinks.has(relPath); // 仅 Git 确认为 160000 时放行目录计算子模块 HEAD
  return computeWorktreeHashWithHeadOid(worktreePath, relPath, headOid, gitOpts, isGitlink); // 组合工作区流式哈希返回 16 位指纹
} // 结束 computeSingleWorktreeHash

/**
 * 改动原因：批量计算单仓全部工作区变更文件的 `worktreeHashes` 映射（一次 `ls-tree` + 一次 `ls-files --stage` + 并发上限 8 流式哈希）。
 * 业务背景：供 `collectRepoSnapshot` 随 `getRepoChanges` 一次性透出前端，与 `computeSingleWorktreeHash` 100% 同源，并支持受管子模块 gitlink (P1-08)。
 * 影响范围：server/git-engine.ts (`collectRepoSnapshot`) 与 TC-MRP2001-13。
 */
export async function computeRepoWorktreeHashes( // 批量计算单仓所有变更文件的组合 worktreeHash
  worktreePath: string, // 子仓 worktree 路径
  relPaths: readonly string[], // 变更相对路径列表
  opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }, // 可选 Git 执行选项
): Promise<Record<string, string>> { // 返回 path -> 16 位 worktreeHash 映射
  const uniquePaths = Array.from(new Set(relPaths)).sort(); // 去重并按字典序稳定排序
  if (uniquePaths.length === 0) return {}; // 无变更路径直接返回空对象

  const gitOpts = { env: opts?.env, timeoutMs: opts?.timeoutMs ?? GIT_WRITE_TIMEOUT_MS }; // 组装 Git 执行选项
  const [{ hasHead, oids, headGitlinks }, indexGitlinks] = await Promise.all([ // 并发批量查询 HEAD OID 与受管 gitlink 集合
    batchResolveHeadOids(worktreePath, uniquePaths, gitOpts), // 一次批量查询全部 HEAD OID
    batchResolveIndexGitlinks(worktreePath, uniquePaths, gitOpts), // 一次批量识别索引 160000 子模块
  ]); // 结束批量查询
  const entries = await mapWithConcurrency(uniquePaths, 8, async (relPath) => { // 并发上限 8 流式哈希防句柄耗尽
    const headOid = !hasHead ? "UNBORN" : (oids.get(relPath) ?? "MISSING"); // 计算该路径 HEAD OID
    const isGitlink = headGitlinks.has(relPath) || indexGitlinks.has(relPath); // 仅受管 160000 子模块放行目录
    try { // 单路径异常局部降级跳过，不拖垮整个快照
      const hash = await computeWorktreeHashWithHeadOid(worktreePath, relPath, headOid, gitOpts, isGitlink); // 计算组合指纹
      return [relPath, hash] as const; // 返回键值对
    } catch { // 忽略个别普通目录/不可读条目
      return null; // 跳过异常路径
    } // 结束单路径容错
  }); // 结束并发计算

  const result: Record<string, string> = {}; // 组装最终结果字典
  for (const item of entries) { // 写入所有成功条目
    if (item) { // 过滤失败空项
      result[item[0]] = item[1]; // 绑定路径与 16 位组合指纹
    } // 结束非空判断
  } // 结束遍历
  return result; // 返回同源 worktreeHashes 映射
} // 结束 computeRepoWorktreeHashes

/**
 * 改动原因：导出三态 upstream 探测函数 `probeUpstreamRef`（P1-06）。
 * 业务背景：强制使用 `LC_ALL=C` 与 `runGitRaw` 区分“已配置”、“正常未配置（code=128 且标准无 upstream 英文文案）”与“超时/执行故障”，杜绝故障静默降级为无 upstream。
 * 影响范围：probeCanAmend 与 server/git-engine.ts (`collectRepoSnapshot`)。
 */
export async function probeUpstreamRef( // 三态探测当前分支是否配置 upstream
  worktreePath: string, // 子仓 worktree 路径
  opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }, // 可选 Git 执行选项
): Promise<UpstreamRefProbeResult> { // 返回 configured / none / error 三态
  const mergedEnv: NodeJS.ProcessEnv = { // 保留调用方隔离环境并强制 LC_ALL=C 稳定英文错误匹配
    ...(opts?.env ?? process.env), // 透传隔离环境变量或当前进程环境
    LC_ALL: "C", // 强制标准英文文案避免多语言本地化误判
  }; // 结束 env 组装
  const res = await runGitRaw( // 执行原始退出码探测
    worktreePath, // 目标工作树
    ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], // 查询当前分支上游跟踪引用
    { env: mergedEnv, timeoutMs: opts?.timeoutMs ?? GIT_WRITE_TIMEOUT_MS }, // 透传环境与超时
  ); // 结束原始执行
  if (res.killed || res.timedOut || Boolean(res.errorMessage)) { // 改动原因：先拦截被终止、超时或带执行错误的结果再解释退出码（P1-06）；业务背景：子进程在终止过程中可能返回退出码 0，绝不可采信截断输出；影响范围：probeUpstreamRef
    return { // 严格 fail-closed 返回故障态
      status: "error", // 标记探测故障
      message: res.errorMessage ?? sanitizeGitErrorMessage(res.stderr.trim() || "upstream 探测被终止或发生执行故障"), // 附带脱敏诊断消息
    }; // 结束故障返回
  } // 结束终止与执行故障前置拦截
  if (res.code === 0) { // 未被终止且无执行错误时才按成功解释退出码 0
    const ref = res.stdout.trim(); // 去除首尾空白
    if (ref.length > 0) { // 非空引用视为已配置
      return { status: "configured", ref }; // 返回已配置态
    } // 结束非空判断
    return { status: "error", message: "git rev-parse @{u} 返回空结果" }; // 异常空输出保守按故障处理
  } // 结束成功分支
  if ( // 无 upstream 例外仅接受未终止、无执行错误、code=128 且 stderr 明确命中 Git 未配置 upstream 诊断
    !res.killed &&
    !res.timedOut &&
    !res.errorMessage &&
    res.code === 128 &&
    /no upstream configured for branch|does not point to a branch|no such branch/i.test(res.stderr)
  ) { // 确认属于正常未配置 upstream
    return { status: "none" }; // 返回正常未配置态
  } // 结束正常未配置判定
  return { // 其余非 0 失败或配置损坏全部归类为探测故障（fail-closed）
    status: "error", // 标记故障态
    message: res.errorMessage ?? sanitizeGitErrorMessage(res.stderr.trim() || "无法探测 upstream 状态"), // 附带脱敏诊断消息
  }; // 结束故障返回
} // 结束 probeUpstreamRef

/**
 * 改动原因：精准探测当前仓库 HEAD 是否允许安全 Amend（异常一律 fail-closed 为 false，防止改写已推公共历史）。
 * 业务背景：覆盖 8+1 种状态矩阵（含 backup/review 非 upstream 远端与 P1-06 upstream 探测故障 fail-closed）。
 * 影响范围：server/git-engine.ts (`collectRepoSnapshot`)、server/git-actions.ts (`commit(amend=true)`) 与 TC-MRP2001-08/18。
 */
export async function probeCanAmend( // 精准探测当前 HEAD 的安全 Amend 资格
  worktreePath: string, // 子仓 worktree 路径
  opts?: { // 改动原因：支持透传三态 upstreamProbe 预探测结果；业务背景：P1-06 禁止将 upstream 探测故障误判为无 upstream；影响范围：probeCanAmend / collectRepoSnapshot
    env?: NodeJS.ProcessEnv; // 可选自定义环境变量
    timeoutMs?: number; // 可选超时毫秒数
    skipCommitMessage?: boolean; // 摘要路径跳过读取提交说明
    precomputed?: { // 可选预采集基础状态，未传时保持原探测逻辑不变
      hasHead: boolean; // 是否存在 HEAD 提交
      isNamedBranch: boolean; // 是否位于具名本地分支
      upstreamProbe: UpstreamRefProbeResult; // 三态 upstream 探测结果
      remoteContainsHeadProbe?: { ok: true; output: string } | { ok: false }; // 改动原因：支持复用 collectRepoSnapshot 阶段 1 并发采集的 git branch -r --contains HEAD 结果；业务背景：消除干净仓摘要采集的第二轮串行 git fork，保障高并发与高负载下 watcher 推送 <300ms；影响范围：probeCanAmend / collectRepoSnapshot
    }; // 结束 precomputed 类型定义
  }, // 结束 opts 类型定义
): Promise<AmendProbeResult> { // 返回包含 5 项状态与原因的探测结果
  const gitOpts = { env: opts?.env, timeoutMs: opts?.timeoutMs ?? GIT_WRITE_TIMEOUT_MS }; // 组装 Git 执行选项

  // 1-3. 优先复用调用方已并发采集的 HEAD / symbolic-ref / 三态 upstreamProbe，未传入时并发探测
  const [hasHead, isNamedBranch, upstreamProbe] = opts?.precomputed // 命中预采集状态时零子进程直接解构
    ? [opts.precomputed.hasHead, opts.precomputed.isNamedBranch, opts.precomputed.upstreamProbe] // 直接复用三项预探测结果
    : await Promise.all([ // 第一轮并发只读探测
        runGit(worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], gitOpts) // 验证 HEAD 指向有效 commit
          .then(() => true) // 成功表示存在 HEAD
          .catch(() => false), // 无 HEAD 或探测故障一律 fail-closed
        runGit(worktreePath, ["symbolic-ref", "--quiet", "HEAD"], gitOpts) // 检查 HEAD 是否指向具名分支符号引用
          .then(() => true) // 成功表示位于具名本地分支
          .catch(() => false), // 处于 detached HEAD 或异常一律按非具名分支处理
        probeUpstreamRef(worktreePath, gitOpts), // P1-06：使用三态探针区分 configured / none / error
      ]); // 结束第一轮并发探测

  if (!hasHead) { // 无 HEAD 提交（unborn 空仓或探针故障）一律 fail-closed
    return { // 返回无 HEAD 禁用态（绝不返回 lastCommitMessage）
      hasHead: false, // 标示无可用 HEAD
      detachedHead: false, // 非 detached 态
      canAmend: false, // 保守禁用 Amend
      amendDisabledReason: "当前仓库尚无提交记录", // 中文禁用原因
    }; // 结束无 HEAD 返回
  } // 结束 HEAD 检查

  if (!isNamedBranch) { // detached HEAD 无论是否已推均禁止 Amend
    return { // 返回 detached 禁用态
      hasHead: true, // 存在 HEAD 提交
      detachedHead: true, // 标示 detached HEAD
      canAmend: false, // 禁止 Amend
      amendDisabledReason: "处于 Detached HEAD 状态，禁止 Amend", // 中文禁用原因
    }; // 结束 detached 返回
  } // 结束 detached 检查

  if (upstreamProbe.status === "error") { // P1-06：upstream 定位本身超时或失败必须 fail-closed 严禁当成未配置继续放行
    return { // 返回保守禁用态
      hasHead: true, // 存在 HEAD
      detachedHead: false, // 非 detached
      canAmend: false, // 保守禁用 Amend
      amendDisabledReason: "无法确认远端状态，已保守禁用 Amend", // 中文保守提示
    }; // 结束故障禁用返回
  } // 结束 upstream 故障拦截

  const hasUpstream = upstreamProbe.status === "configured"; // 仅明确探测为 configured 时才视为存在 upstream

  if (hasUpstream) { // 已配置 upstream 时先校验未推计数，ahead === 0 直接短路返回 false
    try { // 执行精确 @{u}..HEAD 计数命令
      const countOut = (await runGit(worktreePath, ["rev-list", "--count", "@{u}..HEAD"], gitOpts)).trim(); // 计算相对 upstream 的 ahead 数
      const unpushedVsUpstream = Number.parseInt(countOut, 10); // 解析为整数
      if (Number.isNaN(unpushedVsUpstream)) { // 解析异常时 fail-closed
        return { // 返回保守禁用态
          hasHead: true, // 存在 HEAD
          detachedHead: false, // 非 detached
          canAmend: false, // 保守禁用
          amendDisabledReason: "无法确认远端状态，已保守禁用 Amend", // 中文禁用原因
        }; // 结束解析异常返回
      } // 结束 NaN 检查
      if (unpushedVsUpstream === 0) { // HEAD 已推送到 upstream 时直接短路返回 false 省一次 branch -r 扫描
        return { // 返回已推送禁用态
          hasHead: true, // 存在 HEAD
          detachedHead: false, // 非 detached
          canAmend: false, // 禁止改写已推送提交
          amendDisabledReason: "最新提交已推送至远端，禁止 Amend", // 中文禁用原因
        }; // 结束已推短路返回
      } // 结束 ahead=0 短路
    } catch { // rev-list 探测异常必须 fail-closed 绝不放行
      return { // 返回保守禁用态
        hasHead: true, // 存在 HEAD
        detachedHead: false, // 非 detached
        canAmend: false, // 保守禁用
        amendDisabledReason: "无法确认远端状态，已保守禁用 Amend", // 中文禁用原因
      }; // 结束故障 fail-closed 返回
    } // 结束 upstream 计数校验
  } // 结束 hasUpstream 分支

  // 4. 扫描全部远端跟踪分支是否包含 HEAD（拦截 backup/review 等非 upstream 远端已包含当前提交的 QA-01 向量）
  try { // 执行或复用全远端分支包含检查
    let remoteBranchesContainingHead: string; // 保存包含 HEAD 的远端分支列表输出
    if (opts?.precomputed?.remoteContainsHeadProbe) { // 改动原因：优先复用阶段 1 并发预探测的 branch -r --contains HEAD 结果；业务背景：消除阶段 2 串行等待同时保持异常 fail-closed 语义完全一致；影响范围：probeCanAmend
      if (!opts.precomputed.remoteContainsHeadProbe.ok) { // 预探测失败时抛出异常进入统一 fail-closed 分支
        throw new Error("remote branch contains HEAD probe failed"); // 触发保守禁用
      } // 结束失败检查
      remoteBranchesContainingHead = opts.precomputed.remoteContainsHeadProbe.output.trim(); // 复用已采集结果
    } else { // 未预探测时按原逻辑实时执行
      remoteBranchesContainingHead = (await runGit(worktreePath, ["branch", "-r", "--contains", "HEAD"], gitOpts)).trim(); // 查询包含 HEAD 的远端分支列表
    } // 结束预探测分支
    if (remoteBranchesContainingHead.length > 0) { // 只要任意远端跟踪分支包含 HEAD 即禁止 Amend
      return { // 返回已推送禁用态
        hasHead: true, // 存在 HEAD
        detachedHead: false, // 非 detached
        canAmend: false, // 禁止改写已被远端包含的提交
        amendDisabledReason: "最新提交已推送至远端，禁止 Amend", // 中文禁用原因
      }; // 结束远端包含禁用返回
    } // 结束非空判断
  } catch { // 远端包含探测异常必须 fail-closed 绝不放行
    return { // 返回保守禁用态
      hasHead: true, // 存在 HEAD
      detachedHead: false, // 非 detached
      canAmend: false, // 保守禁用
      amendDisabledReason: "无法确认远端状态，已保守禁用 Amend", // 中文禁用原因
    }; // 结束故障 fail-closed 返回
  } // 结束全远端包含扫描

  // 5. 全部安全校验通过后才读取最近提交说明供前端 Amend 预填（截断至 16384 字符）
  if (opts?.skipCommitMessage) { // 改动原因：摘要路径跳过提交说明读取；业务背景：WorkspaceSummary 无需 lastCommitMessage，减少多余 git log 子进程；影响范围：probeCanAmend / getWorkspaceSummary
    return { // 返回允许 Amend 态（省略提交说明）
      hasHead: true, // 存在 HEAD
      detachedHead: false, // 非 detached
      canAmend: true, // 允许安全 Amend
    }; // 结束摘要模式返回
  } // 结束 skipCommitMessage 短路
  try { // 读取 HEAD 完整提交说明
    const rawMsg = await runGit(worktreePath, ["log", "-1", "--format=%B", "HEAD"], gitOpts); // 提取原始提交正文
    const lastCommitMessage = rawMsg.replace(/(?:\r?\n)+$/, "").slice(0, MAX_COMMIT_MESSAGE_PREVIEW_CHARS); // 去除 Git 附加尾换行并按上限截断
    return { // 返回允许 Amend 态
      hasHead: true, // 存在 HEAD
      detachedHead: false, // 非 detached
      canAmend: true, // 允许安全 Amend
      lastCommitMessage, // 透出预填提交说明
    }; // 结束允许返回
  } catch { // 读取提交说明异常时保守回退禁用态
    return { // 返回保守禁用态
      hasHead: true, // 存在 HEAD
      detachedHead: false, // 非 detached
      canAmend: false, // 保守禁用
      amendDisabledReason: "无法确认远端状态，已保守禁用 Amend", // 中文禁用原因
    }; // 结束读取失败返回
  } // 结束提交说明读取
} // 结束 probeCanAmend

/**
 * 在仓锁内读取完整 porcelain 状态（强制开启 `-c status.renames=true` 与 `--literal-pathspecs`）及索引路径集合。
 */
async function readAuthoritativeRepoStatus( // 读取仓锁内权威变更状态与索引路径表
  worktreePath: string, // 子仓 worktree 路径
  gitOpts: { env?: NodeJS.ProcessEnv; timeoutMs?: number }, // Git 执行选项
) { // 返回拆分后的状态与索引路径集合
  const [statusOut, lsFilesOut] = await Promise.all([ // 并发读取完整 status 与索引文件清单
    runGit(worktreePath, ["-c", "status.renames=true", "--literal-pathspecs", "status", "--porcelain=v1", "-z", "-uall"], gitOpts), // 强制开启 rename 检测并关闭通配符
    runGit(worktreePath, ["--literal-pathspecs", "ls-files", "-z"], gitOpts), // 改动原因：移除静默 .catch(()=>"")；业务背景：P1-02 索引枚举失败时必须中止写操作，绝不能当作空索引绕过祖先/后代冲突检查；影响范围：readAuthoritativeRepoStatus
  ]); // 结束并发读取
  const split = parsePorcelainStatusDetailedZ(statusOut); // 拆分 staged / unstaged / untracked
  const indexPaths = lsFilesOut ? lsFilesOut.split("\0").filter(Boolean) : []; // 解析 NUL 分隔的索引路径数组
  return { split, indexPaths }; // 返回权威状态快照
} // 结束 readAuthoritativeRepoStatus

/**
 * 检测目标单文件路径是否与索引或 status 中任意其他条目构成祖先/后代路径冲突（如 `entry` 与 `entry/child`）。
 */
function hasAncestorOrDescendantPathConflict( // 检查目录/文件类型替换引发的祖先/后代路径冲突
  targetPath: string, // 目标操作路径
  indexPaths: readonly string[], // 索引内现有路径
  split: ReturnType<typeof parsePorcelainStatusDetailedZ>, // 当前 status 全部路径
): boolean { // 存在任意祖先或后代冲突返回 true
  const allPaths = new Set<string>([ // 合并索引与全部变更路径
    ...indexPaths, // 索引路径
    ...split.staged.map((e) => e.path), // staged 新路径
    ...split.staged.map((e) => e.oldPath).filter((p): p is string => Boolean(p)), // staged 旧路径
    ...split.unstaged.map((e) => e.path), // unstaged 路径
    ...split.untracked, // untracked 路径
  ]); // 结束路径集合构造
  const targetPrefix = `${targetPath}/`; // 目标路径作为目录前缀
  for (const p of allPaths) { // 逐条检查是否存在祖先或后代包含关系
    if (p === targetPath) continue; // 跳过自身精确匹配
    if (p.startsWith(targetPrefix) || targetPath.startsWith(`${p}/`)) { // 命中后代或祖先冲突
      return true; // 立即报告冲突阻断写入
    } // 结束前后缀检查
  } // 结束遍历
  return false; // 无祖先/后代冲突
} // 结束 hasAncestorOrDescendantPathConflict

/**
 * 检测原始 diff 文本头部（首个 `@@ ` 之前）是否包含 Git 二进制补丁标记。
 */
function hasBinaryDiffHeader(rawStdout: string): boolean { // 检查 diff 文件头是否标示二进制
  const lines = rawStdout.replace(/\r\n/g, "\n").split("\n"); // 拆分行用于扫描文件头
  for (const line of lines) { // 逐行检查直至首个 Hunk 头
    if (line.startsWith("@@ ")) return false; // 进入正文 Hunk 后停止检查防误判代码内容
    if ((line.startsWith("Binary files ") && line.endsWith(" differ")) || line === "GIT binary patch") { // 命中 Git 二进制头标记
      return true; // 确认为二进制补丁
    } // 结束二进制标记检查
  } // 结束循环
  return false; // 非二进制补丁
} // 结束 hasBinaryDiffHeader

/**
 * 统计原始 diff 行数（与 `parseUnifiedDiff` 同口径：CRLF 归一化后剔除末尾尾换行空项）。
 */
function countRawDiffLines(rawStdout: string): number { // 计算与 DiffViewer 完全一致的 diff 总行数
  if (!rawStdout) return 0; // 空输出为 0 行
  const lines = rawStdout.replace(/\r\n/g, "\n").split("\n"); // 归一化 CRLF 并按 LF 拆分
  if (lines.length > 0 && lines[lines.length - 1] === "") { // 剔除尾换行引入的空尾元素
    lines.pop(); // 移除尾空项
  } // 结束尾项处理
  return lines.length; // 返回精确总行数
} // 结束 countRawDiffLines

/**
 * 按原始字节（不解码、不剥离 `\r`、完整保留 `\ No newline at end of file`）切分文件头与各 Hunk 块。
 */
function splitRawDiffBuffer(buf: Buffer): { fileHeader: Buffer; hunks: Buffer[] } { // 字节级无损切分 diff 头与 Hunk 数组
  const hunkOffsets: number[] = []; // 记录每个 `@@ ` 行的字节起始偏移
  let lineStart = 0; // 当前行起始字节偏移
  while (lineStart < buf.length) { // 线性扫描全部换行位置
    const nlIdx = buf.indexOf(0x0a, lineStart); // 查找下一个 LF 字节 (0x0a)
    const lineEnd = nlIdx === -1 ? buf.length : nlIdx + 1; // 计算当前行结束偏移（含 LF）
    if ( // 判断当前行是否以 ASCII `@@ ` (0x40 0x40 0x20) 开头
      lineStart + 2 < buf.length &&
      buf[lineStart] === 0x40 &&
      buf[lineStart + 1] === 0x40 &&
      buf[lineStart + 2] === 0x20
    ) { // 命中 Hunk 头起始偏移
      hunkOffsets.push(lineStart); // 记录该 Hunk 起始位置
    } // 结束 Hunk 头检查
    lineStart = lineEnd; // 推进至下一行起点
  } // 结束扫描

  if (hunkOffsets.length === 0) { // 无任何 @@ Hunk 块（如纯 chmod / 纯 rename）
    return { fileHeader: buf, hunks: [] }; // 返回空 Hunk 列表
  } // 结束空 Hunk 处理

  const fileHeader = buf.subarray(0, hunkOffsets[0]!); // 首个 @@ 之前全部原始字节作为补丁文件头
  const hunks: Buffer[] = []; // 收集各 Hunk 原始字节切片
  for (let i = 0; i < hunkOffsets.length; i++) { // 按相邻偏移切出每个完整 Hunk
    const start = hunkOffsets[i]!; // 当前 Hunk 起点
    const end = i + 1 < hunkOffsets.length ? hunkOffsets[i + 1]! : buf.length; // 下一 Hunk 起点或缓冲区末尾
    hunks.push(buf.subarray(start, end)); // 保留全部原始字节（含 CRLF 与 \ No newline）
  } // 结束切片循环
  return { fileHeader, hunks }; // 返回文件头与原始字节 Hunk 切片数组
} // 结束 splitRawDiffBuffer

/**
 * 收集目标子仓当前仍存在工作区改动的相对路径集合（供 Commit / Discard 后自动回收 `reviewedHashes`）。
 */
async function collectActiveChangedPathSet( // 采集子仓剩余改动路径集合
  worktreePath: string, // 子仓 worktree 路径
  gitOpts: { env?: NodeJS.ProcessEnv; timeoutMs?: number }, // Git 执行选项
): Promise<Set<string>> { // 返回仍存在改动的文件相对路径 Set
  const statusOut = await runGit( // 以标准参数读取最新工作区状态
    worktreePath, // 目标 worktree
    ["-c", "status.renames=true", "--literal-pathspecs", "status", "--porcelain=v1", "-z", "-uall"], // 完整展开所有未跟踪与重命名条目
    gitOpts, // 透传环境与超时配置
  ); // 结束状态读取
  const split = parsePorcelainStatusDetailedZ(statusOut); // 拆分三态变更
  return new Set<string>([ // 合并全部活跃变更路径
    ...split.staged.map((e) => e.path), // 暂存区变更路径
    ...split.unstaged.map((e) => e.path), // 工作区变更路径
    ...split.untracked, // 未跟踪文件路径
  ]); // 返回活跃路径集合
} // 结束 collectActiveChangedPathSet

/**
 * 安全调用 `pruneRepoReviewedHashes`：回收失败时仅输出告警并返回 0，绝不回滚已成功的 Git Commit/Discard。
 */
async function safePruneReviewedHashes( // 容错执行已阅 key 回收
  paseo: ProvisionerPaseoApi, // Paseo API 句柄
  workspaceId: string, // 工作区 ID
  repoId: string, // 子仓 ID
  worktreePath: string, // 子仓 worktree 路径
  gitOpts: { env?: NodeJS.ProcessEnv; timeoutMs?: number }, // Git 执行选项
  baseDir?: string, // 改动原因：透传受管工作区根目录；业务背景：P1-01 供 pruneRepoReviewedHashes 执行写前归属校验；影响范围：safePruneReviewedHashes
): Promise<number> { // 返回成功清理的 key 数量（失败降级返回 0）
  try { // 先读取剩余活跃路径再执行加锁回收
    const activePaths = await collectActiveChangedPathSet(worktreePath, gitOpts); // 采集当前仍存在改动的路径集合
    return await pruneRepoReviewedHashes(paseo, workspaceId, repoId, activePaths, { baseDir }); // 清理已无改动文件的已阅记录并复用归属边界
  } catch (err) { // 回收失败仅记录脱敏告警，绝不回滚已成功的 Git 写操作
    console.warn("[paseo-multi-repo] 自动回收 reviewedHashes 失败（已保留 Git 写结果）:", { // 结构化告警日志（不含文件内容）
      workspaceId, // 工作区 ID
      repoId, // 子仓 ID
      error: sanitizeGitErrorMessage(err instanceof Error ? err.message : String(err)), // 脱敏后的错误摘要
    }); // 结束告警输出
    return 0; // 降级返回 0 计数
  } // 结束容错捕获
} // 结束 safePruneReviewedHashes

/**
 * 改动原因：新增显式区分正常缺项与执行故障的 `readOptionalGitConfig`（P1-06）。
 * 业务背景：仅在 `code === 1 && !killed && stderr.trim() === ""` 时视为配置键不存在返回 `null`，超时/被杀/配置损坏或非 1 失败一律抛错 fail-closed 阻断 Push。
 * 影响范围：resolveExplicitPushTarget。
 */
async function readOptionalGitConfig( // 精确读取可选 Git 配置项，严格区分缺项与执行故障
  worktreePath: string, // 子仓 worktree 路径
  key: string, // Git 配置键名
  gitOpts: { env?: NodeJS.ProcessEnv; timeoutMs?: number }, // Git 执行选项
  extraArgs: readonly string[] = [], // 额外标志（如 ["--bool"]）
): Promise<string | null> { // 存在返回裁剪值，正常缺项返回 null，故障抛错
  const res = await runGitRaw(worktreePath, ["config", ...extraArgs, "--get", key], gitOpts); // 执行原始退出码探测
  if (res.killed || res.timedOut || Boolean(res.errorMessage)) { // 改动原因：先拦截 killed/timedOut/errorMessage 再解释 code（P1-06）；业务背景：防止被终止子进程返回 code=0 与空串导致 pushRemote 误落入 origin；影响范围：readOptionalGitConfig
    const rawMsg = res.errorMessage ?? sanitizeGitErrorMessage(res.stderr.trim() || `读取 Git 配置 ${key} 被终止或失败`); // 拼装脱敏故障诊断
    const { code, message } = classifyGitError(new Error(rawMsg), { isPush: true }); // 归类为 GIT_TIMEOUT / GIT_LOCKED / GIT_ERROR
    throw new GitActionError(code, message); // fail-closed 立即阻断推送
  } // 结束终止与执行故障前置拦截
  if (res.code === 0) { // 未被终止且无错误时才按存在解释退出码 0
    return res.stdout.trim(); // 返回配置值
  } // 结束命中分支
  if (res.code === 1 && res.stderr.trim() === "") { // Git 约定仅未故障、code=1 且无 stderr 属于正常缺项
    return null; // 正常缺项返回 null
  } // 结束缺项分支
  const rawMsg = res.errorMessage ?? sanitizeGitErrorMessage(res.stderr.trim() || `读取 Git 配置 ${key} 失败`); // 拼装脱敏诊断信息
  const { code, message } = classifyGitError(new Error(rawMsg), { isPush: true }); // 归类为 GIT_TIMEOUT / GIT_LOCKED / GIT_ERROR
  throw new GitActionError(code, message); // 故障一律 fail-closed 上抛阻断后续推送
} // 结束 readOptionalGitConfig

/**
 * 显式唯一解析推送目标远端与分支，强制拦截 detached HEAD、mirror 远端、多 pushurl、无远端配置及任何配置读取故障（P1-06）。
 */
async function resolveExplicitPushTarget( // 唯一解析受支持的非 mirror 单分支快进推送目标
  worktreePath: string, // 子仓 worktree 路径
  gitOpts: { env?: NodeJS.ProcessEnv; timeoutMs?: number }, // Git 执行选项
): Promise<{ curBranch: string; remote: string; targetBranch: string; needSetUpstream: boolean }> { // 返回确定性推送参数
  // 1. 解析当前分支名（先拦截 killed/timedOut/errorMessage，再区分正常 Detached HEAD 与执行故障）
  const symRes = await runGitRaw(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"], gitOpts); // 改用 runGitRaw 区分 Detached HEAD 与探测故障
  if (symRes.killed || symRes.timedOut || Boolean(symRes.errorMessage)) { // 改动原因：先拦截终止或执行错误再解释退出码（P1-06）；业务背景：阻断终止态 code=0 截断分支名；影响范围：resolveExplicitPushTarget
    const { code, message } = classifyGitError(new Error(symRes.errorMessage ?? symRes.stderr), { isPush: true }); // 归类超时或故障
    throw new GitActionError(code, message); // fail-closed 阻断推送
  } // 结束终止与故障前置拦截
  if (symRes.code !== 0) { // 非 0 退出需细分正常 detached 与执行故障
    if (symRes.code === 1 && symRes.stderr.trim() === "") { // 标准 Detached HEAD 静默退出码 1
      throw new GitActionError("PUSH_CONFIG_UNSUPPORTED", "当前处于 Detached HEAD 状态，不支持从面板推送"); // 返回配置不支持错误码
    } // 结束 Detached 分支
    const { code, message } = classifyGitError(new Error(symRes.errorMessage ?? symRes.stderr), { isPush: true }); // 归类超时或故障
    throw new GitActionError(code, message); // fail-closed 阻断推送
  } // 结束 symbolic-ref 检查
  const curBranch = symRes.stdout.trim(); // 提取当前具名分支名
  if (!curBranch) { // 空分支名兜底拒绝
    throw new GitActionError("PUSH_CONFIG_UNSUPPORTED", "无法确定当前分支，不支持从面板推送"); // 拒绝推送
  } // 结束空串检查

  // 2. 读取已配置远端清单与当前分支 upstream / pushRemote 配置（P1-06：任意探测故障一律报错，绝不静默当成缺项）
  const [remotesRaw, branchPushRemoteRaw, branchRemoteRaw, branchMergeRaw] = await Promise.all([ // 并发读取远端列表与分支推送配置
    runGit(worktreePath, ["remote"], gitOpts), // 改动原因：移除 .catch(()=>"")；业务背景：P1-06 远端枚举故障严禁伪装成空远端；影响范围：resolveExplicitPushTarget
    readOptionalGitConfig(worktreePath, `branch.${curBranch}.pushRemote`, gitOpts), // 当前分支专属 pushRemote（缺项返回 null，故障抛错）
    readOptionalGitConfig(worktreePath, `branch.${curBranch}.remote`, gitOpts), // 当前分支 upstream remote（缺项返回 null，故障抛错）
    readOptionalGitConfig(worktreePath, `branch.${curBranch}.merge`, gitOpts), // 当前分支 upstream merge ref（缺项返回 null，故障抛错）
  ]); // 结束配置读取

  const remotes = remotesRaw // 规范化远端名列表
    .split(/\r?\n/) // 按行拆分
    .map((line) => line.trim()) // 去除空白
    .filter(Boolean); // 过滤空行
  const branchPushRemote = (branchPushRemoteRaw ?? "").trim(); // 规范化 pushRemote
  const branchRemote = (branchRemoteRaw ?? "").trim(); // 规范化 upstream remote
  const branchMerge = (branchMergeRaw ?? "").trim(); // 规范化 upstream merge

  let remote = ""; // 解析出的唯一目标远端名
  let usedPushRemote = false; // 标记是否使用了独立 pushRemote
  if (branchPushRemote) { // 优先级 1：branch.<cur>.pushRemote
    remote = branchPushRemote; // 选用显式 pushRemote
    usedPushRemote = true; // 标记走独立 pushRemote（不附加 --set-upstream）
  } else if (branchRemote) { // 优先级 2：branch.<cur>.remote
    remote = branchRemote; // 选用当前分支 upstream 远端
  } else { // 优先级 3：回退校验 origin
    if (remotes.length === 0) { // 未配置任何远端时返回 NO_UPSTREAM
      throw new GitActionError("NO_UPSTREAM", "当前仓库未配置任何远端（git remote 为空）"); // 返回无上游远端错误码
    } // 结束空远端检查
    if (remotes.includes("origin")) { // 存在 origin 时唯一选用 origin
      remote = "origin"; // 选用默认 origin
    } else { // 仅存在非 origin 或多远端无法唯一确定时拒绝
      throw new GitActionError("PUSH_CONFIG_UNSUPPORTED", "未配置 upstream 且不存在 origin 远端，无法唯一确定推送目标"); // 返回配置不支持错误码
    } // 结束 origin 校验
  } // 结束远端解析

  // 3. 校验目标 remote 存在、非 mirror 且去重后恰好仅有 1 个唯一 pushurl
  if (!remotes.includes(remote)) { // 阻断裸 URL 或未注册远端名
    throw new GitActionError("PUSH_CONFIG_UNSUPPORTED", `目标远端 "${remote}" 未在 git remote 中注册，拒绝推送`); // 拒绝非法远端
  } // 结束远端注册校验

  const mirrorRaw = await readOptionalGitConfig(worktreePath, `remote.${remote}.mirror`, gitOpts, ["--bool"]); // P1-06：读取 mirror 配置，故障直接 fail-closed 抛错
  const mirrorVal = (mirrorRaw ?? "").trim().toLowerCase(); // 归一化布尔文本
  if (mirrorVal === "true") { // 严禁对 mirror 远端发起推送（防止清空远端 refs）
    throw new GitActionError("PUSH_CONFIG_UNSUPPORTED", `远端 "${remote}" 启用了 mirror 模式，禁止从面板推送`); // 拦截 mirror 配置
  } // 结束 mirror 拦截

  const pushUrlsRaw = await runGit(worktreePath, ["remote", "get-url", "--push", "--all", remote], gitOpts); // P1-06：移除 .catch(()=>"")，读取 pushurl 故障直接 fail-closed 阻断推送
  const uniquePushUrls = Array.from( // 去重有效 pushurl
    new Set( // 去重重复相同 URL
      pushUrlsRaw
        .split(/\r?\n/) // 按行拆分
        .map((line) => line.trim()) // 去除空白
        .filter(Boolean), // 过滤空行
    ),
  ); // 结束 pushurl 去重
  if (uniquePushUrls.length !== 1) { // 空 pushurl 或多 pushurl 一律拒绝（零 git push 调用）
    throw new GitActionError("PUSH_CONFIG_UNSUPPORTED", `远端 "${remote}" 存在多个或空的 pushurl，不支持从面板推送`); // 拦截多目的地推送
  } // 结束唯一 pushurl 校验

  // 4. 解析单一目标分支与是否需要 --set-upstream
  const hasUpstreamConfig = Boolean(branchRemote && branchMerge && branchMerge.startsWith("refs/heads/")); // 判断是否已配置合法分支 upstream
  let targetBranch = curBranch; // 默认推送到同名远端分支
  let needSetUpstream = false; // 默认不附加 --set-upstream
  if (hasUpstreamConfig && remote === branchRemote) { // 已配置 upstream 且目标远端一致
    targetBranch = branchMerge.slice("refs/heads/".length); // 推送至 upstream 对应的分支名
    needSetUpstream = false; // 已有 upstream 无需重设
  } else { // 未配置 upstream 或走独立 pushRemote
    targetBranch = curBranch; // 目标分支使用当前本地分支名
    needSetUpstream = !hasUpstreamConfig && !usedPushRemote; // 仅在无 upstream 且非独立 pushRemote 时首次建跟踪
  } // 结束目标分支解析

  return { curBranch, remote, targetBranch, needSetUpstream }; // 返回经过完整校验的显式单分支推送参数
} // 结束 resolveExplicitPushTarget

/**
 * 执行显式单分支非强制快进 Push（禁 `--force`/`--mirror`/`--all`/`+refspec`，强制 `--no-follow-tags`）。
 */
async function executePushStepLocked( // 在仓锁内执行显式单分支快进推送
  worktreePath: string, // 子仓 worktree 路径
  opts?: GitActionExecutionOptions, // 可选环境与超时配置
): Promise<{ ok: true; remote: string; branch: string } | { ok: false; remote?: string; branch?: string; code: GitActionErrorCode; error: string }> { // 返回结构化 Push 分步结果
  const configOpts = { env: opts?.env, timeoutMs: opts?.timeoutMs ?? GIT_WRITE_TIMEOUT_MS }; // 前置配置读取超时（15s）
  const pushOpts = { env: opts?.env, timeoutMs: opts?.pushTimeoutMs ?? GIT_PUSH_TIMEOUT_MS }; // 远端网络推送超时（60s）

  let target: { curBranch: string; remote: string; targetBranch: string; needSetUpstream: boolean }; // 暂存校验后的推送目标
  try { // 先完成全部非 mirror / 唯一 pushurl / 分支校验，失败不启动 git push
    target = await resolveExplicitPushTarget(worktreePath, configOpts); // 解析唯一目标
  } catch (err) { // 分类并返回结构化失败
    const { code, message } = classifyGitError(err, { isPush: true }); // 分类脱敏
    return { ok: false, code, error: message }; // 返回前置校验失败（0 次 git push）
  } // 结束前置校验

  const pushArgs = [ // 组装严格单分支显式非强制 refspec 推送参数（argv[0] 为 push 便于审计）
    "push", // 子命令
    "--no-follow-tags", // 强制禁止 push.followTags=true 顺带推送 annotated tags
    ...(target.needSetUpstream ? ["--set-upstream"] : []), // 仅无 upstream 首次推送时建跟踪
    "--", // 显式选项结束符防止参数注入
    target.remote, // 唯一目标远端名
    `refs/heads/${target.curBranch}:refs/heads/${target.targetBranch}`, // 显式非强制单分支 refspec（严禁前导 +）
  ]; // 结束推送参数组装

  try { // 执行显式单分支快进推送
    await runGit(worktreePath, pushArgs, pushOpts); // 启动受控 git push 子进程
    return { ok: true, remote: target.remote, branch: target.targetBranch }; // 返回推送成功结果
  } catch (err) { // 捕获远端拒绝、超时或认证失败并统一脱敏
    const { code, message } = classifyGitError(err, { isPush: true }); // 分类脱敏
    return { ok: false, remote: target.remote, branch: target.targetBranch, code, error: message }; // 返回分步失败结果
  } // 结束推送执行
} // 结束 executePushStepLocked

const REFERENCE_REPO_WRITE_REJECT_MESSAGE = "只读契约参考仓（reference / detached HEAD），禁止执行修改、暂存、提交或推送操作";
const REFERENCE_REPO_BATCH_SKIP_MESSAGE = "只读契约参考仓（reference / detached HEAD），已安全跳过批量提交";

function buildReferenceRepoRejectedOutput(
  action: GitActionOutput["action"],
  repoId: string,
): GitActionOutput {
  if (action === "commit") {
    return {
      ok: false,
      action,
      repoId,
      commit: { ok: false, code: "NOTHING_TO_COMMIT", error: REFERENCE_REPO_WRITE_REJECT_MESSAGE },
      code: "NOTHING_TO_COMMIT",
      error: REFERENCE_REPO_WRITE_REJECT_MESSAGE,
    };
  }
  if (action === "push") {
    return {
      ok: false,
      action,
      repoId,
      push: { ok: false, code: "PUSH_CONFIG_UNSUPPORTED", error: REFERENCE_REPO_WRITE_REJECT_MESSAGE },
      code: "PUSH_CONFIG_UNSUPPORTED",
      error: REFERENCE_REPO_WRITE_REJECT_MESSAGE,
    };
  }
  return {
    ok: false,
    action,
    repoId,
    code: "INVALID_PATH",
    error: REFERENCE_REPO_WRITE_REJECT_MESSAGE,
  };
}

/**
 * 在仓锁内执行单仓 Commit / Amend 逻辑（供 `executeGitAction(commit)` 与 `executeBatchCommit` 复用）。
 */
async function executeCommitStepLocked( // 在仓锁内执行单仓提交并回收已阅记录
  paseo: ProvisionerPaseoApi, // Paseo API 句柄
  workspaceId: string, // 工作区 ID
  repo: RepoBinding, // 目标子仓绑定
  message: string, // 校验通过的提交说明
  amend: boolean, // 是否执行 Amend
  opts?: GitActionExecutionOptions, // 可选环境与超时配置
): Promise<{
  ok: boolean;
  skipped?: boolean;
  sha?: string;
  shortSha?: string;
  prunedReviewedCount?: number;
  code?: GitActionErrorCode;
  error?: string;
}> { // 返回结构化 Commit 分步结果
  // W3：锁内纵深防御，严禁在只读契约参考仓（detached HEAD）产生孤立提交
  if (repo.role === "reference") {
    return {
      ok: false,
      skipped: true,
      code: "NOTHING_TO_COMMIT",
      error: REFERENCE_REPO_WRITE_REJECT_MESSAGE,
    };
  }
  const gitOpts = { env: opts?.env, timeoutMs: opts?.timeoutMs ?? GIT_WRITE_TIMEOUT_MS }; // 组装写操作选项

  try { // 改动原因：将前置状态读取与 Amend 探针全部纳入独立 try/catch（P1-03）；业务背景：防止批量提交中某仓状态读取超时/失败抛穿循环并丢失前序 SHA 与广播；影响范围：executeCommitStepLocked / executeBatchCommit
    if (amend) { // Amend 必须由服务端在仓锁内强制二次校验资格（忽略前端陈旧 UI 状态）
      const probe = await probeCanAmend(repo.worktreePath, gitOpts); // 重跑完整 Amend 安全探针
      if (!probe.canAmend) { // 不满足资格立即返回 AMEND_FORBIDDEN，0 次 git commit --amend
        return { // 返回受控拒绝
          ok: false, // 失败
          code: "AMEND_FORBIDDEN", // 受控错误码
          error: probe.amendDisabledReason ?? "当前提交不允许 Amend", // 中文原因
        }; // 结束 Amend 拒绝
      } // 结束资格判断
    } else { // 非 Amend 常规提交先核验暂存区非空
      const { split } = await readAuthoritativeRepoStatus(repo.worktreePath, gitOpts); // 读取权威暂存状态（兼容 unborn 空仓与纯 chmod）
      if (split.staged.length === 0) { // 无任何已暂存条目时拒绝空提交
        return { // 返回 NOTHING_TO_COMMIT
          ok: false, // 失败
          code: "NOTHING_TO_COMMIT", // 受控错误码
          error: "暂存区没有可提交的改动", // 中文原因
        }; // 结束空暂存拒绝
      } // 结束暂存检查
    } // 结束前置分支

    // 通过 stdin `-F -` 传递原始多行提交说明（零 shell/argv 转义问题）
    const commitArgs = ["commit", ...(amend ? ["--amend"] : []), "-F", "-"]; // 构造 commit 参数（argv[0] 为 commit）
    await runGitWithStdin(repo.worktreePath, commitArgs, Buffer.from(message, "utf8"), gitOpts); // 经 stdin 字节保真投递提交说明
    const [shaRaw, shortShaRaw] = await Promise.all([ // 读取新提交完整 SHA 与短 SHA
      runGit(repo.worktreePath, ["rev-parse", "HEAD"], gitOpts), // 40 位完整 SHA
      runGit(repo.worktreePath, ["rev-parse", "--short", "HEAD"], gitOpts), // 展示用短 SHA
    ]); // 结束 SHA 读取
    const sha = shaRaw.trim(); // 规范化完整 SHA
    const shortSha = shortShaRaw.trim(); // 规范化短 SHA
    const prunedReviewedCount = await safePruneReviewedHashes( // 自动回收无改动已阅 key（失败不回滚 Commit）
      paseo,
      workspaceId,
      repo.id,
      repo.worktreePath,
      gitOpts,
      opts?.baseDir, // 透传 baseDir 供归属边界校验
    ); // 结束已阅回收
    return { ok: true, sha, shortSha, prunedReviewedCount }; // 返回提交成功分步结果
  } catch (err) { // 捕获前置状态读取、pre-commit hook、锁占用或超时并统一脱敏分类
    const { code, message: errMsg } = classifyGitError(err); // 统一分类脱敏
    return { ok: false, code, error: errMsg }; // 返回提交失败结果
  } // 结束单仓提交执行
} // 结束 executeCommitStepLocked

/**
 * 改动原因：实现 CONTRACT-MRP2001-01 单仓 8 类 Git 写操作核心执行器。
 * 业务背景：覆盖文件级 Stage/Unstage/Discard、Hunk 级 Stage/Unstage/Discard、单仓 Commit/Amend/Commit&Push 与独立 Push。
 * 影响范围：index.server.ts (`multi_repo.git_action`) 与 TC-MRP2001-01..10, 14, 17, 18, 19。
 */
export async function executeGitAction( // 单仓 Git 写操作统一入口
  paseo: ProvisionerPaseoApi, // Paseo 服务端 API 句柄
  rawInput: GitActionRawInput, // 原始 RPC 入参
  opts?: GitActionExecutionOptions, // 可选执行选项（供测试注入隔离环境或短超时）
): Promise<GitActionOutput> { // 返回结构化写操作出参
  const input = GitActionInputSchema.parse(rawInput); // 严格按判别联合 Schema 校验并补全默认值
  const gitOpts = { env: opts?.env, timeoutMs: opts?.timeoutMs ?? GIT_WRITE_TIMEOUT_MS }; // 组装常规写操作 Git 选项

  // 1. 锁前校验工作区真实所有权与子仓归属（P1-01：严格刷新宿主绑定 + 双向工作树身份核验）
  let repo: RepoBinding | undefined; // 目标子仓绑定
  try { // 读取权威多仓工作区元数据并核验真实物理归属
    const { meta, workspaceDirectory } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, { strictRefresh: true }); // 改动原因：写路径启用 strictRefresh=true 禁止回退缓存句柄；业务背景：P1-01 refresh 失败或返回空时严格拒绝；影响范围：executeGitAction
    await verifyWorkspaceOwnership({ directory: workspaceDirectory }, meta, opts?.baseDir, { requireExistingRepoIds: [input.repoId] }); // P1-01：写前强制核验宿主目录、根目录非软链、baseDir 与双向工作树身份
    repo = meta.repos.find((r) => r.id === input.repoId); // 精确匹配受管子仓
  } catch (err) { // 工作区不存在、刷新失败或所有权校验失败统一返回 WORKSPACE_NOT_FOUND 且零写入
    return { // 返回 WORKSPACE_NOT_FOUND
      ok: false, // 失败
      action: input.action, // 回显动作
      repoId: input.repoId, // 回显子仓 ID
      code: "WORKSPACE_NOT_FOUND", // 受控错误码
      error: sanitizeGitErrorMessage(err instanceof Error ? err.message : `工作区 (${input.workspaceId}) 不存在或不是有效的多仓工作区`), // 脱敏返回具体拒绝原因
    }; // 结束工作区缺失/归属拒绝返回
  } // 结束工作区与归属校验

  if (!repo) { // repoId 不属于该多仓工作区
    return { // 返回 REPO_NOT_FOUND
      ok: false, // 失败
      action: input.action, // 回显动作
      repoId: input.repoId, // 回显子仓 ID
      code: "REPO_NOT_FOUND", // 受控错误码
      error: `未在工作区 (${input.workspaceId}) 中找到子仓 ${input.repoId}`, // 中文说明
    }; // 结束外仓拦截返回
  } // 结束归属校验

  const targetRepo = repo; // 收窄为非空子仓绑定

  // W3：锁前强拦截只读契约参考仓的所有写动作，杜绝在 detached HEAD 写入或提交
  if (targetRepo.role === "reference") {
    return buildReferenceRepoRejectedOutput(input.action, targetRepo.id);
  }

  // 2. 涉及 path 的 6 类操作前置执行安全叶子路径校验（拒目录与越界祖先，放行叶子 symlink）
  if ("path" in input) { // 仅对带 path 参数的 6 类文件/Hunk 写动作执行路径检查
    try { // 校验父目录 realpath 边界且拒绝目录本身
      await resolveSafeLeafInWorktree(targetRepo.worktreePath, input.path); // 执行叶子安全校验
    } catch (err) { // 越界或目录路径统一归类为 INVALID_PATH
      return { // 返回受控路径拒绝
        ok: false, // 失败
        action: input.action, // 回显动作
        repoId: targetRepo.id, // 回显子仓 ID
        code: "INVALID_PATH", // 受控错误码
        error: sanitizeGitErrorMessage(err instanceof Error ? err.message : String(err)), // 脱敏说明
      }; // 结束路径拒绝返回
    } // 结束路径校验异常捕获
  } // 结束前置路径检查

  // 3. 全部 8 类写操作严格在同仓串行锁内执行，且在取得写锁后再次复验工作区双向归属（防锁前到锁内 TOCTOU 替换）
  return withRepoLock(targetRepo.repoRoot, async (): Promise<GitActionOutput> => { // 进入仓级互斥临界区
    const wt = targetRepo.worktreePath; // 当前子仓物理工作树路径

    // 改动原因：取得写锁后再次严格刷新并复验双向工作树身份与子仓绑定一致性（P1-01）；业务背景：消除等待仓锁期间工作树被替换、宿主目录变更或绑定失效的 TOCTOU 窗口；影响范围：executeGitAction
    let lockedRepoBinding: RepoBinding;
    try { // 锁内复验最新宿主绑定与双向工作树身份
      const lockedLoaded = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, { strictRefresh: true }); // 锁内严格刷新最新权威元数据
      await verifyWorkspaceOwnership({ directory: lockedLoaded.workspaceDirectory }, lockedLoaded.meta, opts?.baseDir, { requireExistingRepoIds: [targetRepo.id] }); // 锁内再次核验完整物理边界与双向工作树身份
      const lockedRepo = lockedLoaded.meta.repos.find((r) => r.id === targetRepo.id); // 确认目标子仓仍在最新绑定中
      if (!lockedRepo || lockedRepo.repoRoot !== targetRepo.repoRoot || lockedRepo.worktreePath !== targetRepo.worktreePath) { // 目标子仓被移除或路径绑定发生变化
        return { // 锁内绑定失配直接拒绝且零写入
          ok: false, // 失败
          action: input.action, // 回显动作
          repoId: targetRepo.id, // 回显子仓 ID
          code: "WORKSPACE_NOT_FOUND", // 受控错误码
          error: `锁内归属复验失败：子仓 (${targetRepo.id}) 绑定已失效或发生变化`, // 中文说明
        }; // 结束锁内失配返回
      } // 结束绑定一致性比对
      lockedRepoBinding = lockedRepo;
    } catch (err) { // 锁内刷新失败或双向身份核验失败立即拒绝且零写入
      return { // 返回受控 WORKSPACE_NOT_FOUND
        ok: false, // 失败
        action: input.action, // 回显动作
        repoId: targetRepo.id, // 回显子仓 ID
        code: "WORKSPACE_NOT_FOUND", // 受控错误码
        error: sanitizeGitErrorMessage(err instanceof Error ? err.message : `锁内工作区归属复验失败 (${input.workspaceId})`), // 脱敏详情
      }; // 结束锁内校验失败返回
    } // 结束锁内归属复验

    // W3：锁内再次复核参考仓角色，防止锁前到锁内期间角色变更造成 TOCTOU 越权写入
    if (lockedRepoBinding.role === "reference") {
      return buildReferenceRepoRejectedOutput(input.action, lockedRepoBinding.id);
    }

    try { // 捕获锁内意外 Git 异常并统一分类脱敏
      if (input.action === "stageFile" || input.action === "unstageFile" || input.action === "discardFile") { // 分支 A：3 类文件级写操作
        const { split, indexPaths } = await readAuthoritativeRepoStatus(wt, gitOpts); // 锁内读取权威完整状态与索引清单
        if (hasAncestorOrDescendantPathConflict(input.path, indexPaths, split)) { // 拦截目录/文件替换引发的祖先或后代路径冲突
          return { // 返回 INVALID_PATH 且零写入
            ok: false, // 失败
            action: input.action, // 回显动作
            repoId: targetRepo.id, // 回显子仓 ID
            code: "INVALID_PATH", // 受控错误码
            error: `路径 "${input.path}" 与当前索引/工作区中的祖先或后代条目存在冲突，已拒绝单文件写操作`, // 中文说明
          }; // 结束冲突拒绝
        } // 结束祖先/后代冲突检查

        if (input.action === "stageFile") { // A1：文件级 Stage（幂等）
          const unstagedMatches = split.unstaged.filter((e) => e.path === input.path); // 精确匹配 unstaged 单条目
          const isUntracked = split.untracked.includes(input.path); // 精确匹配 untracked 单条目
          const isAlreadyStaged = split.staged.some((e) => e.path === input.path); // 检查是否已暂存（用于幂等）
          if (unstagedMatches.length > 1) { // 异常多条目匹配拒绝
            return { ok: false, action: input.action, repoId: targetRepo.id, code: "INVALID_PATH", error: `路径 "${input.path}" 匹配多条记录，已拒绝` }; // 返回 INVALID_PATH
          } // 结束多条目保护
          if (unstagedMatches.length === 0 && !isUntracked) { // 不在待暂存集合时检查幂等或拒绝
            if (isAlreadyStaged) { // 已在暂存区且无工作区残留改动：幂等返回成功
              return { ok: true, action: input.action, repoId: targetRepo.id }; // 幂等成功
            } // 结束幂等短路
            return { ok: false, action: input.action, repoId: targetRepo.id, code: "INVALID_PATH", error: `路径 "${input.path}" 不在待暂存变更集中` }; // 不在变更集返回 INVALID_PATH
          } // 结束匹配校验
          await runGit(wt, ["--literal-pathspecs", "add", "--", input.path], gitOpts); // 全局禁用通配符执行单文件精确暂存
          return { ok: true, action: input.action, repoId: targetRepo.id }; // 返回 Stage 成功
        } // 结束 stageFile

        if (input.action === "unstageFile") { // A2：文件级 Unstage（兼容 unborn 空仓、staged rename 与幂等）
          const stagedMatches = split.staged.filter((e) => e.path === input.path); // 精确匹配 staged 单条目
          if (stagedMatches.length > 1) { // 异常多条目匹配拒绝
            return { ok: false, action: input.action, repoId: targetRepo.id, code: "INVALID_PATH", error: `路径 "${input.path}" 匹配多条暂存记录，已拒绝` }; // 返回 INVALID_PATH
          } // 结束多条目保护
          if (stagedMatches.length === 0) { // 不在暂存区时检查幂等或拒绝
            const isWorktreeChanged = split.unstaged.some((e) => e.path === input.path) || split.untracked.includes(input.path); // 检查是否已处于未暂存/未跟踪态
            if (isWorktreeChanged) { // 已取消暂存：幂等返回成功
              return { ok: true, action: input.action, repoId: targetRepo.id }; // 幂等成功
            } // 结束幂等短路
            return { ok: false, action: input.action, repoId: targetRepo.id, code: "INVALID_PATH", error: `路径 "${input.path}" 不在暂存区变更集中` }; // 不在变更集返回 INVALID_PATH
          } // 结束匹配校验
          const stagedEntry = stagedMatches[0]!; // 取唯一匹配暂存条目
          const restoreTargets = stagedEntry.status === "renamed" && stagedEntry.oldPath // 改动原因：提前构造实际传给 Git 的全部路径（含 rename oldPath）；业务背景：P1-02 必须在调用 restore 前逐一检测每条路径的祖先/后代冲突，防止旧名目录子项被连带撤销；影响范围：unstageFile
            ? [stagedEntry.oldPath, input.path] // rename 场景覆盖旧名与新名
            : [input.path]; // 非 rename 仅包含目标路径
          for (const targetPath of restoreTargets) { // 对实际将传入 Git 的每一条路径执行祖先/后代冲突校验
            if (hasAncestorOrDescendantPathConflict(targetPath, indexPaths, split)) { // 任一路径存在祖先/后代冲突立即阻断且零写入
              return { // 返回受控 INVALID_PATH
                ok: false, // 失败
                action: input.action, // 回显动作
                repoId: targetRepo.id, // 回显子仓 ID
                code: "INVALID_PATH", // 受控错误码
                error: `路径 "${targetPath}" 与当前索引/工作区中的祖先或后代条目存在冲突，已拒绝取消暂存`, // 中文冲突说明
              }; // 结束冲突拦截
            } // 结束冲突判断
          } // 结束全路径冲突遍历
          let hasHead = false; // 检查是否存在 HEAD 以区分 restore --staged 与 unborn rm --cached
          try { // 探测 HEAD 提交
            await runGit(wt, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], gitOpts); // 验证 HEAD 存在
            hasHead = true; // 存在 HEAD
          } catch { // unborn 空仓走 rm --cached
            hasHead = false; // 无 HEAD
          } // 结束 HEAD 探测
          if (hasHead) { // 常规仓库执行 restore --staged
            await runGit(wt, ["--literal-pathspecs", "restore", "--staged", "--", ...restoreTargets], gitOpts); // 精确取消暂存
          } else { // unborn 空仓仅从索引移除并完整保留工作树文件
            await runGit(wt, ["--literal-pathspecs", "rm", "--cached", "--", input.path], gitOpts); // 从索引移除未提交条目
          } // 结束 unborn 分流
          return { ok: true, action: input.action, repoId: targetRepo.id }; // 返回 Unstage 成功
        } // 结束 unstageFile

        // A3：文件级 Discard（严格以服务端 status 为准忽略客户端 isUntracked；叶子 symlink 仅删链接自身；tracked 仅还原工作树不动 staged）
        const isUntracked = split.untracked.includes(input.path); // 服务端权威判定是否为 untracked
        const unstagedMatches = split.unstaged.filter((e) => e.path === input.path); // 服务端权威判定是否为 tracked unstaged
        if (unstagedMatches.length > 1) { // 多条目保护
          return { ok: false, action: input.action, repoId: targetRepo.id, code: "INVALID_PATH", error: `路径 "${input.path}" 匹配多条工作区记录，已拒绝` }; // 返回 INVALID_PATH
        } // 结束多条目检查

        if (isUntracked) { // Untracked 路径：经 resolveSafeLeafInWorktree 核验后仅 unlink 自身（不跟随外部目标）
          const leaf = await resolveSafeLeafInWorktree(wt, input.path); // 再次在锁内核验叶子类型
          if (leaf.kind !== "file" && leaf.kind !== "symlink") { // 拒绝目录或已不存在文件
            return { ok: false, action: input.action, repoId: targetRepo.id, code: "INVALID_PATH", error: `路径 "${input.path}" 不是可删除的常规文件或符号链接` }; // 返回 INVALID_PATH
          } // 结束叶子类型检查
          await fs.unlink(leaf.absPath); // 对叶子 symlink 仅删除链接自身，绝不跟随删除外部文件
        } else if (unstagedMatches.length === 1) { // Tracked 工作区改动：仅从索引还原工作树，完整保留 staged
          await runGit(wt, ["--literal-pathspecs", "checkout", "--", input.path], gitOpts); // 仅还原工作树不动暂存区
        } else { // 非工作区待还原条目拒绝
          return { ok: false, action: input.action, repoId: targetRepo.id, code: "INVALID_PATH", error: `路径 "${input.path}" 当前没有可还原的工作区改动` }; // 返回 INVALID_PATH
        } // 结束 Discard 分流

        const prunedReviewedCount = await safePruneReviewedHashes(paseo, input.workspaceId, targetRepo.id, wt, gitOpts, opts?.baseDir); // 自动回收无改动文件已阅 key 并透传 baseDir 校验归属
        return { ok: true, action: input.action, repoId: targetRepo.id, prunedReviewedCount }; // 返回 Discard 成功与回收计数
      } // 结束文件级 3 类动作

      if (input.action === "stageHunk" || input.action === "unstageHunk" || input.action === "discardHunk") { // 分支 B：3 类 Hunk 级写操作
        const { split, indexPaths } = await readAuthoritativeRepoStatus(wt, gitOpts); // 锁内读取强制 rename 权威状态与索引清单
        if (hasAncestorOrDescendantPathConflict(input.path, indexPaths, split)) { // 拦截祖先/后代冲突
          return { ok: false, action: input.action, repoId: targetRepo.id, code: "INVALID_PATH", error: `路径 "${input.path}" 存在索引祖先/后代路径冲突` }; // 返回 INVALID_PATH
        } // 结束冲突检查

        const isStagedScope = input.action === "unstageHunk"; // 区分 staged 与 unstaged 目标作用域
        const scopeMatches = (isStagedScope ? split.staged : split.unstaged).filter((e) => e.path === input.path); // 精确匹配目标作用域单一条目
        if (scopeMatches.length !== 1) { // 不在目标作用域或匹配异常返回 INVALID_PATH
          return { ok: false, action: input.action, repoId: targetRepo.id, code: "INVALID_PATH", error: `路径 "${input.path}" 未精确命中目标作用域单一条目` }; // 返回 INVALID_PATH
        } // 结束作用域精确匹配
        const matchedEntry = scopeMatches[0]!; // 取出唯一匹配条目

        // 第一步：前置文件资格与完整可见性判定（命中一律先返回 BINARY_OR_TRUNCATED，优先于 expectedDiffHash 与 hunkIndex 校验）
        if (isStagedScope && matchedEntry.status === "renamed" && matchedEntry.oldPath) { // 检测暂存 rename 旧路径冲突与纯 100% rename
          if (hasAncestorOrDescendantPathConflict(matchedEntry.oldPath, indexPaths, split)) { // 改动原因：同步检查 rename 旧路径祖先/后代冲突；业务背景：P1-02 阻断对冲突旧路径执行 Hunk Unstage；影响范围：unstageHunk
            return { ok: false, action: input.action, repoId: targetRepo.id, code: "INVALID_PATH", error: `路径 "${matchedEntry.oldPath}" 存在索引祖先/后代路径冲突` }; // 零写入拦截
          } // 结束旧路径冲突检查
          const renameCheck = await runGitBounded( // 用双路径 diff --cached -M 检测 rename 是否存在文本 Hunk
            wt, // 工作树路径
            ["--literal-pathspecs", "-c", "diff.noprefix=false", "diff", "--no-ext-diff", "--cached", "-M", "--", matchedEntry.oldPath, input.path], // 双路径隔离 noprefix 与 ext-diff
            { maxBytes: MAX_UNTRACKED_DIFF_BYTES, env: gitOpts.env, timeoutMs: gitOpts.timeoutMs }, // 同源 512KB 上限
          ); // 结束双路径 rename 探测
          const renameSplit = splitRawDiffBuffer(renameCheck.stdoutBuffer); // 字节级检查是否存在 @@ Hunk
          if (renameSplit.hunks.length === 0) { // 纯 100% rename 无任何文本 Hunk
            return { ok: false, action: input.action, repoId: targetRepo.id, code: "BINARY_OR_TRUNCATED", error: "纯重命名变更无文本 Hunk，请使用文件级操作" }; // 优先返回 BINARY_OR_TRUNCATED
          } // 结束纯 rename 拦截
        } // 结束 rename 前置检查

        const diffArgs = [ // 组装与 getFileDiff 100% 同源的原始 diff 命令参数
          "--literal-pathspecs", // 禁用 pathspec 通配符与 magic
          "-c", // 显式覆盖用户 gitconfig
          "diff.noprefix=false", // 强制输出标准 a/ b/ 前缀供 git apply -p1 使用
          "diff", // diff 子命令
          "--no-ext-diff", // 强制禁用外部 diff 程序
          "-M", // 开启重命名检测
          ...(isStagedScope ? ["--cached"] : []), // unstageHunk 读取暂存区 diff
          "--", // 路径分隔符
          input.path, // 字面目标路径
        ]; // 结束 diff 参数构造
        const bounded = await runGitBounded(wt, diffArgs, { // 以 512KB 字节上限拉取原始 stdout Buffer
          maxBytes: MAX_UNTRACKED_DIFF_BYTES, // 512KB 截断上限
          env: gitOpts.env, // 透传隔离环境
          timeoutMs: gitOpts.timeoutMs, // 透传超时
        }); // 结束原始 diff 读取

        const maxDiffLines = opts?.maxDiffLines ?? DEFAULT_MAX_DIFF_LINES; // 读取有效行数上限（默认 1500）
        if ( // 任意一项资格或完整性不满足均优先返回 BINARY_OR_TRUNCATED（零 git apply 调用）
          bounded.hasNullByte || // 原始流含 NUL 字节
          bounded.truncatedByBytes || // 超 512KB 字节截断
          hasBinaryDiffHeader(bounded.stdout) || // Git 头部标示二进制文件
          countRawDiffLines(bounded.stdout) > maxDiffLines // 超过前端默认渲染行数上限（防盲写不可见 Hunk）
        ) { // 命中不可 Hunk 操作条件
          return { // 返回 BINARY_OR_TRUNCATED
            ok: false, // 失败
            action: input.action, // 回显动作
            repoId: targetRepo.id, // 回显子仓 ID
            code: "BINARY_OR_TRUNCATED", // 受控错误码
            error: "二进制文件或超出完整预览上限的文件不支持 Hunk 级操作，请改用文件级操作", // 中文说明
          }; // 结束资格拒绝
        } // 结束可见性门禁

        const { fileHeader, hunks } = splitRawDiffBuffer(bounded.stdoutBuffer); // 原始字节切分文件头与 Hunk 切片
        if (hunks.length === 0) { // 纯 chmod 或无内容 Hunk 同样优先返回 BINARY_OR_TRUNCATED
          return { // 返回 BINARY_OR_TRUNCATED
            ok: false, // 失败
            action: input.action, // 回显动作
            repoId: targetRepo.id, // 回显子仓 ID
            code: "BINARY_OR_TRUNCATED", // 受控错误码
            error: "当前文件仅有元数据/权限变更且无文本 Hunk，请改用文件级操作", // 中文说明
          }; // 结束零 Hunk 拒绝
        } // 结束零 Hunk 检查

        // 第二步：新鲜度（rawDiffHash）与下标校验（失败返回 HUNK_STALE）
        const rawDiffHash = crypto.createHash("sha256").update(bounded.stdoutBuffer).digest("hex").slice(0, 16); // 基于完整原始字节计算同源 16 位指纹
        if (rawDiffHash !== input.expectedDiffHash || input.hunkIndex < 0 || input.hunkIndex >= hunks.length) { // 指纹失配或下标越界
          return { // 返回 HUNK_STALE 引导前端自动刷新 Diff
            ok: false, // 失败
            action: input.action, // 回显动作
            repoId: targetRepo.id, // 回显子仓 ID
            code: "HUNK_STALE", // 受控错误码
            error: "文件内容已更新或 Hunk 索引已过期，请刷新 Diff 后重试", // 中文说明
          }; // 结束过期拒绝
        } // 结束新鲜度与下标校验

        // 第三步：拼接原始字节补丁 -> apply --check 预检 -> 正式 apply
        const patchBuf = Buffer.concat([fileHeader, hunks[input.hunkIndex]!]); // 完整保留 CRLF、空行上下文与 \ No newline
        const applyFlags = input.action === "stageHunk" // 按动作确定 git apply 目标区与方向
          ? ["--cached"] // stageHunk 写入暂存区
          : input.action === "unstageHunk" // unstageHunk 反向撤出暂存区
            ? ["--cached", "-R"] // 暂存区反向应用
            : ["-R"]; // discardHunk 反向还原工作树

        try { // 先跑 --check 验证补丁可无损干净应用（失败零落盘）
          await runGitWithStdin(wt, ["apply", "--check", ...applyFlags], patchBuf, gitOpts); // 原子预检
        } catch (err) { // --check 失败归类为 HUNK_STALE（超时/锁冲突保留原受控码）
          const { code, message } = classifyGitError(err, { fallback: "HUNK_STALE" }); // 区分超时/锁与补丁过期
          return { ok: false, action: input.action, repoId: targetRepo.id, code, error: message }; // 返回预检失败且 0 次正式 apply
        } // 结束 --check 预检

        await runGitWithStdin(wt, ["apply", ...applyFlags], patchBuf, gitOpts); // 预检通过后正式应用补丁

        if (input.action === "discardHunk") { // Hunk Discard 后若文件已无剩余改动则自动回收已阅 key
          const prunedReviewedCount = await safePruneReviewedHashes(paseo, input.workspaceId, targetRepo.id, wt, gitOpts, opts?.baseDir); // 自动回收已阅记录并透传 baseDir
          return { ok: true, action: input.action, repoId: targetRepo.id, prunedReviewedCount }; // 返回成功与回收数
        } // 结束 discardHunk 回收
        return { ok: true, action: input.action, repoId: targetRepo.id }; // 返回 stageHunk/unstageHunk 成功
      } // 结束 Hunk 级 3 类动作

      if (input.action === "commit") { // 分支 C：单仓提交（支持未推 Amend 与分步 Commit & Push）
        const commitStep = await executeCommitStepLocked(paseo, input.workspaceId, lockedRepoBinding, input.message, input.amend, opts); // 先执行本地提交步骤
        if (!commitStep.ok) { // 提交失败直接返回结构化失败（不触发 Push）
          return { // 返回提交失败报文
            ok: false, // 整体失败
            action: "commit", // 回显动作
            repoId: targetRepo.id, // 回显子仓 ID
            commit: { ok: false, code: commitStep.code, error: commitStep.error }, // 提交分步失败详情
            code: commitStep.code, // 顶层受控码
            error: commitStep.error, // 顶层脱敏文案
          }; // 结束提交失败返回
        } // 结束提交失败分支

        const commitSummary = { ok: true, sha: commitStep.sha, shortSha: commitStep.shortSha }; // 组装成功的提交分步结果
        if (!input.push) { // 仅本地提交不顺带 Push
          return { // 返回纯提交成功报文
            ok: true, // 整体成功
            action: "commit", // 回显动作
            repoId: targetRepo.id, // 回显子仓 ID
            commit: commitSummary, // 提交分步结果
            prunedReviewedCount: commitStep.prunedReviewedCount, // 自动回收计数
          }; // 结束纯提交返回
        } // 结束非 Push 返回

        const pushStep = await executePushStepLocked(wt, opts); // 提交成功后在同锁内执行显式单分支快进 Push
        if (pushStep.ok) { // Commit 与 Push 双成功
          return { // 返回全成功报文
            ok: true, // 整体成功
            action: "commit", // 回显动作
            repoId: targetRepo.id, // 回显子仓 ID
            commit: commitSummary, // 提交成功结果
            push: { ok: true, remote: pushStep.remote, branch: pushStep.branch }, // 推送成功结果
            prunedReviewedCount: commitStep.prunedReviewedCount, // 自动回收计数
          }; // 结束双成功返回
        } // 结束双成功分支

        return { // Commit 成功而 Push 失败：明确分步半成功报文，不回滚本地提交
          ok: false, // 整体标记未完全成功
          action: "commit", // 回显动作
          repoId: targetRepo.id, // 回显子仓 ID
          commit: commitSummary, // 明示本地提交已落盘及 SHA
          push: { ok: false, remote: pushStep.remote, branch: pushStep.branch, code: pushStep.code, error: pushStep.error }, // 明示推送分步失败与原因
          prunedReviewedCount: commitStep.prunedReviewedCount, // 保留已阅回收计数
          code: pushStep.code, // 顶层透出推送错误码
          error: pushStep.error, // 顶层透出脱敏推送错误
        }; // 结束分步半成功返回
      } // 结束 commit 动作

      // 分支 D：单仓独立显式 Push
      const pushStep = await executePushStepLocked(wt, opts); // 在仓锁内执行显式单分支快进推送
      if (pushStep.ok) { // 独立推送成功
        return { // 返回成功报文
          ok: true, // 整体成功
          action: "push", // 回显动作
          repoId: targetRepo.id, // 回显子仓 ID
          push: { ok: true, remote: pushStep.remote, branch: pushStep.branch }, // 推送成功详情
        }; // 结束独立推送成功返回
      } // 结束成功判断

      return { // 独立推送失败
        ok: false, // 整体失败
        action: "push", // 回显动作
        repoId: targetRepo.id, // 回显子仓 ID
        push: { ok: false, remote: pushStep.remote, branch: pushStep.branch, code: pushStep.code, error: pushStep.error }, // 推送失败详情
        code: pushStep.code, // 顶层错误码
        error: pushStep.error, // 顶层脱敏文案
      }; // 结束独立推送失败返回
    } catch (err) { // 兜底捕获仓锁内未预期 Git 异常并统一分类脱敏
      const { code, message } = classifyGitError(err); // 统一分类脱敏
      return { ok: false, action: input.action, repoId: targetRepo.id, code, error: message }; // 返回结构化失败
    } // 结束异常兜底
  }); // 结束仓锁临界区
} // 结束 executeGitAction

/**
 * 改动原因：实现 CONTRACT-MRP2001-02 跨仓批量提交核心处理器（写前全仓归属校验、去重保序、逐仓独立执行不跨仓回滚）。
 * 业务背景：允许开发者一次为多个已暂存子仓写入统一提交说明，某仓 pre-commit hook 或空暂存失败时保留其余仓成果。
 * 影响范围：index.server.ts (`multi_repo.batch_commit`) 与 TC-MRP2001-06/11/19。
 */
export async function executeBatchCommit( // 跨仓批量提交统一入口
  paseo: ProvisionerPaseoApi, // Paseo 服务端 API 句柄
  rawInput: BatchCommitInput, // 原始批量提交入参
  opts?: GitActionExecutionOptions, // 可选执行选项
): Promise<BatchCommitOutput> { // 返回逐仓明细与汇总计数
  const input = BatchCommitInputSchema.parse(rawInput); // 校验入参（message 边界与 1..50 仓限制）
  let meta: Awaited<ReturnType<typeof readWorkspaceMultiRepoMeta>>["meta"]; // 保存权威多仓元数据
  let workspaceDirectory: string | null; // 保存最新宿主工作区目录
  try { // 读取权威元数据并在任何仓写入前完成完整工作区归属校验（P1-01：严格刷新 + 双向身份核验）
    const loaded = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, { strictRefresh: true }); // 改动原因：批量写路径启用 strictRefresh=true；业务背景：P1-01 refresh 失败或返回空时严禁回退缓存；影响范围：executeBatchCommit
    meta = loaded.meta; // 取出元数据
    workspaceDirectory = loaded.workspaceDirectory; // 取出宿主目录
    await verifyWorkspaceOwnership({ directory: workspaceDirectory }, meta, opts?.baseDir, { requireExistingRepoIds: input.repoIds }); // 首仓写入前校验宿主目录、baseDir 与全部受管子仓双向 worktree 身份
  } catch (err) { // 绑定失效、刷新失败、目录被替换或工作区不存在时零写入拒绝
    throw new GitActionError( // 抛出受控 WORKSPACE_NOT_FOUND
      "WORKSPACE_NOT_FOUND", // 错误码
      `[WORKSPACE_NOT_FOUND] ${sanitizeGitErrorMessage(err instanceof Error ? err.message : String(err))}`, // 脱敏详情
    ); // 结束异常构造
  } // 结束写前归属校验

  // 1. 去重保序，并在写入第一仓前验证全部 repoIds 均归属于当前工作区（杜绝部分写入后才发现外仓 ID）
  const repoMap = new Map<string, RepoBinding>(meta.repos.map((r) => [r.id, r])); // 构建子仓 ID 快速查找表
  const uniqueRepos: RepoBinding[] = []; // 按首次出现顺序保存去重后的目标子仓
  const seen = new Set<string>(); // 去重集合
  for (const repoId of input.repoIds) { // 逐项校验归属与去重
    if (seen.has(repoId)) continue; // 跳过重复项并保持首次出现顺序
    seen.add(repoId); // 记录已处理 ID
    const found = repoMap.get(repoId); // 查找目标子仓
    if (!found) { // 发现任一外仓 ID 在写入任何仓前立即整体拒绝
      throw new GitActionError("REPO_NOT_FOUND", `[REPO_NOT_FOUND] 未在工作区 (${input.workspaceId}) 中找到子仓 ${repoId}`); // 抛出受控外仓错误
    } // 结束归属检查
    uniqueRepos.push(found); // 加入待提交队列
  } // 结束前置去重与归属验证

  // 2. 逐仓独立拿仓锁执行非 amend、非 push 的常规 Commit（P1-03：每仓独立捕获脱敏并续跑后续仓，绝不跨仓回滚或丢失前序 SHA）
  const results: BatchCommitRepoResult[] = []; // 收集逐仓执行明细
  let succeededCount = 0; // 统计成功子仓数
  let failedCount = 0; // 统计失败子仓数

  for (const repo of uniqueRepos) { // 按去重后顺序逐仓独立执行
    // W3：只读契约参考仓（reference / detached HEAD）安全跳过批量提交，严禁在 detached HEAD 上误提交
    if (repo.role === "reference") {
      failedCount++;
      results.push({
        repoId: repo.id,
        alias: repo.alias,
        ok: false,
        skipped: true,
        code: "NOTHING_TO_COMMIT",
        error: REFERENCE_REPO_BATCH_SKIP_MESSAGE,
      });
      continue;
    }
    let step: Awaited<ReturnType<typeof executeCommitStepLocked>>; // 承接单仓提交结果
    try { // P1-03 + P1-01：每仓拿锁后先复验最新绑定与双向工作树身份，失败独立归类不丢失前序仓 SHA 且确保当前后仓零写入
      step = await withRepoLock(repo.repoRoot, async () => { // 每仓独立获取自身仓锁
        // 改动原因：批量提交逐仓拿锁后复验最新宿主绑定与双向工作树身份（P1-01）；业务背景：防止前仓提交后、后仓写前发生绑定失效、刷新失败或目录替换导致后仓误写；影响范围：executeBatchCommit
        let lockedRole = repo.role;
        try { // 锁内严格刷新并校验当前子仓归属
          const lockedLoaded = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, { strictRefresh: true }); // 锁内严格刷新最新元数据与宿主目录
          await verifyWorkspaceOwnership({ directory: lockedLoaded.workspaceDirectory }, lockedLoaded.meta, opts?.baseDir, { requireExistingRepoIds: [repo.id] }); // 锁内再次核验工作区与当前子仓双向身份
          const lockedRepo = lockedLoaded.meta.repos.find((r) => r.id === repo.id); // 核对当前子仓仍绑定在最新元数据中
          if (!lockedRepo || lockedRepo.repoRoot !== repo.repoRoot || lockedRepo.worktreePath !== repo.worktreePath) { // 绑定变更或子仓已移除
            throw new GitActionError("WORKSPACE_NOT_FOUND", `锁内归属复验失败：子仓 (${repo.id}) 绑定已失效或发生变化`); // 以受控码拒绝后仓写入
          } // 结束绑定一致性比对
          lockedRole = lockedRepo.role;
        } catch (ownershipErr) { // 锁内归属或刷新失败统一归类为 WORKSPACE_NOT_FOUND 且后仓零写入
          if (ownershipErr instanceof GitActionError) throw ownershipErr; // 保留已有受控错误
          throw new GitActionError( // 包装为受控 WORKSPACE_NOT_FOUND
            "WORKSPACE_NOT_FOUND", // 受控错误码
            ownershipErr instanceof Error ? ownershipErr.message : `锁内工作区归属复验失败 (${input.workspaceId})`, // 原始原因（由 GitActionError 统一脱敏）
          ); // 结束包装
        } // 结束锁内归属复验
        if (lockedRole === "reference") {
          return {
            ok: false,
            skipped: true,
            code: "NOTHING_TO_COMMIT" as const,
            error: REFERENCE_REPO_BATCH_SKIP_MESSAGE,
          };
        }
        return executeCommitStepLocked(paseo, input.workspaceId, { ...repo, role: lockedRole }, input.message, false, opts); // 复验通过后执行常规非 amend 非 push 提交
      }); // 结束单仓执行
    } catch (err) { // 兜底捕获仓锁、锁内归属校验或子步骤未预期异常并归类脱敏
      const { code, message: errMsg } = classifyGitError(err); // 统一分类与凭据脱敏（GitActionError 保留原受控码）
      step = { ok: false, code, error: errMsg }; // 记为当前仓失败并继续执行后续仓库
    } // 结束单仓异常隔离
    if (step.ok) { // 记录成功子仓明细
      succeededCount++; // 递增成功计数
      results.push({ // 追加成功记录
        repoId: repo.id, // 子仓 ID
        alias: repo.alias, // 子仓别名
        ok: true, // 提交成功
        sha: step.sha, // 完整 SHA
        shortSha: step.shortSha, // 短 SHA
      }); // 结束成功条目
    } else { // 记录失败子仓明细并继续推进其余子仓
      failedCount++; // 递增失败计数
      results.push({ // 追加失败记录
        repoId: repo.id, // 子仓 ID
        alias: repo.alias, // 子仓别名
        ok: false, // 提交失败
        ...(step.skipped ? { skipped: true } : {}), // W3：锁内参考仓跳过同样透出 skipped 标记，供重试集排除
        code: step.code, // 受控错误码
        error: step.error, // 脱敏错误原因
      }); // 结束失败条目
    } // 结束单仓结果统计
  } // 结束逐仓循环

  return { // 返回完整批量提交汇总结果
    workspaceId: input.workspaceId, // 工作区 ID
    allSucceeded: failedCount === 0, // 全部成功标志
    succeededCount, // 成功数
    failedCount, // 失败数
    results, // 按去重顺序排列的逐仓明细
  }; // 结束返回
} // 结束 executeBatchCommit
