import fs from "node:fs/promises"; // 改动原因：引入异步文件操作；业务背景：MRA-001 T2 扫描 localScanDirs 与校验 cloneBaseDir 是否为非目录文件；影响范围：server/plan-hydrator.ts
import path from "node:path"; // 改动原因：引入路径拼接与解析工具；业务背景：规范化扫描路径与提取仓库名；影响范围：server/plan-hydrator.ts
import {
  detectHasSubstantiveRequirementText, // 改动原因：引入确定性实质正文判定函数（CR-P1-10）；业务背景：禁止水合阶段轻信模型自报 hasSubstantiveText=true 绕过 D-03 强阻断；影响范围：server/plan-hydrator.ts
  evaluatePlanGate, // 改动原因：复用共享纯函数门控判定（DEC-MRA001-03）；业务背景：保证水合后输出与前端门控口径 100% 一致；影响范围：hydrateWorkspacePlan
  isSafeBranchName, // 改动原因：复用共享 Git 分支名安全校验；业务背景：拦截非法分支名并产生 invalid_branch_name；影响范围：hydrateWorkspacePlan
  SafeAliasSchema, // 改动原因：复用共享子仓别名安全校验；业务背景：拦截非法别名并产生 invalid_alias；影响范围：hydrateWorkspacePlan
  SafeSlugSchema, // 改动原因：复用共享工作区 slug 安全校验；业务背景：拦截非法 slug 并产生 invalid_slug；影响范围：hydrateWorkspacePlan
  WorkspacePlanSchema, // 改动原因：引入规划方案校验 Schema；业务背景：规范化输入并校验水合产物；影响范围：hydrateWorkspacePlan
  type MultiRepoSettings, // 改动原因：引入插件设置类型；业务背景：读取 ai.cloneBaseDir、ai.localScanDirs 与 ai.serviceCatalog；影响范围：server/plan-hydrator.ts
  type PlanBlockingIssue, // 改动原因：引入阻断条目类型；业务背景：构造精确 17 枚举阻断码明细；影响范围：server/plan-hydrator.ts
  type PlanGateDecision, // 改动原因：引入门控裁定输出类型；业务背景：返回水合与门控联合结果；影响范围：hydrateWorkspacePlan
  type WorkspacePlan, // 改动原因：引入规划方案类型；业务背景：水合入参和出参核心 DTO；影响范围：hydrateWorkspacePlan
  type WorkspacePlanRepo, // 改动原因：引入单仓规划条目类型；业务背景：四态归类与分支预检；影响范围：hydrateWorkspacePlan
} from "../shared/schema";
import {
  normalizeGitRemoteUrl, // 改动原因：复用远端 URL 归一化函数；业务背景：消除 .git/尾斜杠/SSH-SCP 写法差异以精准匹配本地仓与服务目录；影响范围：server/plan-hydrator.ts
  probeRemoteBranches, // 改动原因：复用只读零落盘远端分支探测；业务背景：为 remote_clone 仓通过单条 git ls-remote --symref 获取默认分支与远端分支列表；影响范围：hydrateWorkspacePlan
  validateGitUrl, // 改动原因：复用服务端 URL 校验入口（生产硬编码禁回环 HTTP）；业务背景：零 Git 调用拦截非法或含凭据 URL；影响范围：hydrateWorkspacePlan
  type GitCloneDeps, // 改动原因：引入 GitCloneDeps DI 类型；业务背景：允许单测注入 allowLoopbackHttpForTest 与受控 runGitRaw；影响范围：PlanHydratorDeps
} from "./git-clone";
import { expandHomeDir, runGitRaw } from "./git-exec"; // 改动原因：复用家目录展开与无 shell Git 执行器；业务背景：读取本地仓 remote.origin.url 且默认 GIT_TERMINAL_PROMPT=0；影响范围：server/plan-hydrator.ts
import { probeGitRepo, type ProjectBrowserPaseoApi, type ProjectBrowserProjectEntry } from "./project-browser"; // 改动原因：复用本地 Git 仓安全探测与已注册项目条目类型；业务背景：验证本地路径真实仓根并拒绝伪造路径；影响范围：server/plan-hydrator.ts
import { listBranches } from "./provisioner"; // 改动原因：复用既有本地分支与 worktree 占用枚举；业务背景：确定性本地分支预检零重复造轮子；影响范围：server/plan-hydrator.ts
import { sanitizeGitUrlCredentials, sanitizeRecord, sanitizeSecrets, sanitizeSeedContext } from "./secret-sanitizer"; // 改动原因：引入统一凭据脱敏器；业务背景：确保水合结果与阻断消息零凭据残留且保护结构化返工仓名/分支名；影响范围：server/plan-hydrator.ts

const DEFAULT_SCAN_MAX_DEPTH = 2; // 本地目录扫描默认最大深度 <=2（03-tech-spec §4.3）
const DEFAULT_SCAN_MAX_CONCURRENCY = 8; // 本地目录扫描默认最大并发 <=8（03-tech-spec §4.3）
const DEFAULT_SCAN_MAX_REPOS = 200; // 本地目录扫描默认最大发现仓库数 <=200（03-tech-spec §4.3）
const BRANCH_PROBE_CONCURRENCY = 4; // 本地 listBranches 与远端 ls-remote 默认最大并发 <=4（03-tech-spec §4.3）
const DEFAULT_REMOTE_PROBE_TIMEOUT_MS = 15_000; // 远端 ls-remote 默认超时 15s（03-tech-spec §4.3）

const SKIPPED_SCAN_DIR_NAMES = new Set<string>([ // 扫描 localScanDirs 时跳过的高噪声目录名
  ".git", // Git 元数据目录本身
  "node_modules", // Node 依赖目录
  ".venv", // Python 虚拟环境
  "venv", // Python 虚拟环境
  "dist", // 构建产物目录
  "build", // 构建产物目录
  "target", // Rust/Java 构建产物目录
  ".next", // Next.js 缓存目录
  ".cache", // 通用缓存目录
]); // 结束忽略目录集合

export interface PlanHydratorPaseoApi extends ProjectBrowserPaseoApi {} // 复用最小只读项目列表 Paseo API 接口

export interface ScannedLocalRepo { // 本地有界扫描发现的单条 Git 仓库索引项
  repoRoot: string; // realpath 归一化后的物理仓根路径
  repoName: string; // 仓库目录 basename
  normalizedOriginUrl: string | null; // 归一化后的 origin 远端 URL（无 origin 时为 null）
} // 结束 ScannedLocalRepo

export interface PlanHydratorDeps { // 水合预检引擎 DI 依赖接口（DEC-MRA001-08）
  paseo: PlanHydratorPaseoApi; // 宿主只读项目列表接口
  settings: MultiRepoSettings; // 当前插件设置（读取 cloneBaseDir / localScanDirs / serviceCatalog）
  listBranchesFn?: typeof listBranches; // 可选覆写本地分支枚举函数
  probeGitRepoFn?: typeof probeGitRepo; // 可选覆写本地路径探测函数
  probeRemoteBranchesFn?: typeof probeRemoteBranches; // 可选覆写远端分支探测函数
  gitCloneDeps?: GitCloneDeps; // 可选透传给 validateGitUrl / probeRemoteBranches 的克隆依赖（如测试回环 HTTP）
  runGitRawFn?: typeof runGitRaw; // 可选覆写底层只读 Git 执行器
  remoteProbeTimeoutMs?: number; // 可选远端 ls-remote 超时覆盖（默认 15s）
  signal?: AbortSignal; // 可选取消信号
} // 结束 PlanHydratorDeps

async function realpathSafe(targetPath: string): Promise<string> { // 安全求真实物理路径消除 macOS /var 软链差异
  const resolved = path.resolve(targetPath); // 先规范为绝对路径
  try { // 尝试解析符号链接
    return await fs.realpath(resolved); // 返回物理规范路径
  } catch { // 路径不存在或不可访问时回退绝对路径
    return resolved; // 返回兜底路径
  } // 结束解析
} // 结束 realpathSafe

async function runWithConcurrency<T, R>( // 通用有界并发执行器，保持输出顺序与输入一致
  items: readonly T[], // 待处理任务数组
  concurrency: number, // 最大并发数
  worker: (item: T, index: number) => Promise<R>, // 单项异步处理函数
): Promise<R[]> { // 返回按原序排列的结果数组
  if (items.length === 0) return []; // 空数组快速返回
  const limit = Math.max(1, Math.min(concurrency, items.length)); // 限制并发下限 1 且不超过总数
  const results = new Array<R>(items.length); // 预分配结果槽位
  let cursor = 0; // 共享递增游标

  const runner = async (): Promise<void> => { // 单个工作协程循环领任务
    while (cursor < items.length) { // 仍有剩余任务时持续推进
      const current = cursor; // 读取当前索引
      cursor += 1; // 原子推进游标
      results[current] = await worker(items[current]!, current); // 执行并写回对应槽位
    } // 结束领任务循环
  }; // 结束工作协程

  await Promise.all(Array.from({ length: limit }, () => runner())); // 并行拉起有界协程池
  return results; // 返回保序结果
} // 结束 runWithConcurrency

async function readNormalizedOriginUrl( // 只读获取本地 Git 仓库的规范化 origin URL
  repoRoot: string, // 本地仓库物理根路径
  execRaw: typeof runGitRaw, // 底层只读 Git 执行器
  signal?: AbortSignal, // 可选取消信号
): Promise<string | null> { // 返回归一化 URL 或 null
  try { // 读取 git config remote.origin.url
    const res = await execRaw(repoRoot, ["config", "--get", "remote.origin.url"], { // 无 shell 参数数组执行
      timeoutMs: 3_000, // 单次轻量探测 3s 超时
      signal, // 透传取消信号
    }); // 结束执行
    if (res.code !== 0) return null; // 未配置 origin 时返回 null
    const raw = res.stdout.trim(); // 清理首尾空白
    return raw ? normalizeGitRemoteUrl(raw) : null; // 归一化后返回
  } catch { // 任意探测异常保守返回 null
    return null; // 不阻断扫描流程
  } // 结束读取
} // 结束 readNormalizedOriginUrl

/**
 * 改动原因：实现本地目录有界扫描函数 `scanLocalScanDirs`（DEC-MRA001-03 / §4.3）。
 * 业务背景：严格遵守深度 `<=2`、并发 `<=8`、上限 `<=200` 预算，发现尚未注册到 Paseo 的本地 Git 仓库用于确定性归类为 `local_unregistered`。
 * 影响范围：server/plan-hydrator.ts 与 tests/plan-hydrator.test.ts。
 */
export async function scanLocalScanDirs( // 有界扫描本地候选目录发现 Git 仓库
  localScanDirs: readonly string[], // 配置的本地扫描根目录列表
  opts: { // 扫描预算与 DI 选项
    maxDepth?: number; // 最大扫描深度（默认 2）
    maxConcurrency?: number; // 最大并发数（默认 8）
    maxRepos?: number; // 最大发现仓数（默认 200）
    runGitRawFn?: typeof runGitRaw; // 可选 Git 执行器
    signal?: AbortSignal; // 可选取消信号
  } = {}, // 结束选项
): Promise<ScannedLocalRepo[]> { // 返回去重后的本地 Git 仓列表
  const maxDepth = Math.min(DEFAULT_SCAN_MAX_DEPTH, Math.max(0, opts.maxDepth ?? DEFAULT_SCAN_MAX_DEPTH)); // 硬限深度不超过 2
  const maxConcurrency = Math.min(DEFAULT_SCAN_MAX_CONCURRENCY, Math.max(1, opts.maxConcurrency ?? DEFAULT_SCAN_MAX_CONCURRENCY)); // 硬限并发不超过 8
  const maxRepos = Math.min(DEFAULT_SCAN_MAX_REPOS, Math.max(1, opts.maxRepos ?? DEFAULT_SCAN_MAX_REPOS)); // 硬限总数不超过 200
  const execRaw = opts.runGitRawFn ?? runGitRaw; // 取底层 Git 执行器

  const discoveredRoots: string[] = []; // 收集发现的物理仓根路径
  const seenDirs = new Set<string>(); // 防止符号链接或重叠扫描目录重复遍历
  const seenRepoRoots = new Set<string>(); // 防止同一仓根重复登记

  type QueueItem = { dirPath: string; depth: number }; // BFS 队列节点结构
  let currentLevel: QueueItem[] = []; // 当前层待扫描目录

  for (const rawDir of localScanDirs) { // 初始化深度 0 根目录集合
    const trimmed = rawDir.trim(); // 去除首尾空白
    if (!trimmed) continue; // 跳过空条目
    const expanded = expandHomeDir(trimmed); // 展开 ~ 前缀
    const real = await realpathSafe(expanded); // 归一化物理路径
    if (seenDirs.has(real)) continue; // 去重已登记目录
    seenDirs.add(real); // 标记已见
    currentLevel.push({ dirPath: real, depth: 0 }); // 入队第 0 层
  } // 结束根目录初始化

  while (currentLevel.length > 0 && discoveredRoots.length < maxRepos) { // 按层广度优先扫描直到达到深度或仓数上限
    if (opts.signal?.aborted) break; // 收到取消信号立即停止扫描
    const nextLevel: QueueItem[] = []; // 收集下一层候选子目录

    await runWithConcurrency(currentLevel, maxConcurrency, async (item) => { // 以 <=8 并发扫描当前层目录
      if (opts.signal?.aborted || discoveredRoots.length >= maxRepos) return; // 达上限或已取消即早退
      let entries; // 声明目录项数组
      try { // 读取目录项
        entries = await fs.readdir(item.dirPath, { withFileTypes: true }); // 获取子项类型
      } catch { // 无权限或目录不存在安全跳过
        return; // 跳过不可读目录
      } // 结束目录读取

      const hasGitMarker = entries.some((entry) => entry.name === ".git"); // 检测当前目录是否为 Git 仓根（支持目录或 worktree .git 文件）
      if (hasGitMarker) { // 命中 Git 仓根直接登记且不再向下递归其内部子目录
        if (!seenRepoRoots.has(item.dirPath) && discoveredRoots.length < maxRepos) { // 去重并检查总量上限
          seenRepoRoots.add(item.dirPath); // 标记已发现
          discoveredRoots.push(item.dirPath); // 加入结果列表
        } // 结束登记
        return; // 不扫描仓库内部目录
      } // 结束 Git 仓命中分支

      if (item.depth >= maxDepth) return; // 已达最大深度 <=2，停止向下展开

      for (const entry of entries) { // 遍历子目录准备进入下一层
        if (discoveredRoots.length >= maxRepos) break; // 提前截断
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue; // 仅展开目录或目录软链
        if (entry.name.startsWith(".") || SKIPPED_SCAN_DIR_NAMES.has(entry.name)) continue; // 跳过隐藏及依赖目录
        const childPath = path.join(item.dirPath, entry.name); // 拼接子目录路径
        const realChild = await realpathSafe(childPath); // 解析物理路径防循环软链
        if (seenDirs.has(realChild)) continue; // 已访问目录跳过
        try { // 若是软链需确认目标确为目录
          if (entry.isSymbolicLink()) { // 仅对软链补做 stat 检查
            const st = await fs.stat(realChild); // 核实软链指向目录
            if (!st.isDirectory()) continue; // 非目录软链跳过
          } // 结束软链校验
        } catch { // 悬空软链安全跳过
          continue; // 跳过悬空软链
        } // 结束软链检查
        seenDirs.add(realChild); // 标记已访问
        nextLevel.push({ dirPath: realChild, depth: item.depth + 1 }); // 加入下一层队列
      } // 结束子项遍历
    }); // 结束当前层并发扫描

    currentLevel = nextLevel; // 推进到下一层
  } // 结束层级循环

  // 对发现的仓根按 <=8 并发读取归一化 origin URL，构建匹配索引
  return runWithConcurrency(discoveredRoots.slice(0, maxRepos), maxConcurrency, async (repoRoot) => {
    const normalizedOriginUrl = await readNormalizedOriginUrl(repoRoot, execRaw, opts.signal); // 只读读取 origin 地址
    return { // 返回单条本地仓索引
      repoRoot, // 物理仓根路径
      repoName: path.basename(repoRoot), // 目录名
      normalizedOriginUrl, // 归一化远端 URL
    }; // 结束索引项
  }); // 结束扫描返回
} // 结束 scanLocalScanDirs

function hasLocalOrRemoteBranch( // 检查某分支名是否存在于本地分支或远端分支集合中（兼容 origin/<branch> 前缀）
  branchName: string, // 目标分支名
  localBranches: readonly string[], // 本地分支列表
  remoteBranches: readonly string[], // 远端分支列表（可能带 origin/ 前缀或裸名）
): boolean { // 返回是否存在
  if (localBranches.includes(branchName)) return true; // 命中本地分支
  return hasRemoteBranch(branchName, remoteBranches); // 继续检查远端分支
} // 结束 hasLocalOrRemoteBranch

function hasRemoteBranch( // 检查某分支名是否存在于远端分支列表（兼容 origin/<name> 与裸 <name>）
  branchName: string, // 目标分支名
  remoteBranches: readonly string[], // 远端分支列表
): boolean { // 返回是否存在
  return remoteBranches.some( // 精确匹配裸名或 origin/<branchName> 或任意 <remote>/<branchName>
    (rb) => rb === branchName || rb === `origin/${branchName}` || rb.endsWith(`/${branchName}`), // 兼容 listBranches 与 ls-remote 两种格式
  ); // 结束匹配
} // 结束 hasRemoteBranch

function pushUniqueIssue( // 去重追加阻断条目（同 code + repoKey 仅保留 1 条）
  issues: PlanBlockingIssue[], // 目标阻断数组
  issue: PlanBlockingIssue, // 待追加阻断项
): void { // 原地追加
  const sanitizedMessage = sanitizeSecrets(issue.message); // 强制对阻断文案执行凭据脱敏
  const exists = issues.some((item) => item.code === issue.code && item.repoKey === issue.repoKey); // 按 code + repoKey 判重
  if (!exists) { // 未存在时写入
    issues.push({ ...issue, message: sanitizedMessage }); // 追加脱敏后的阻断项
  } // 结束判重
} // 结束 pushUniqueIssue

/**
 * 改动原因：实现 MRA-001 确定性水合预检引擎 `hydrateWorkspacePlan`（DEC-MRA001-03 / CONTRACT-MRA001-02）。
 * 业务背景：绝对不信任模型猜测的路径与分支存在性，基于已注册 Projects、有界本地扫描、`serviceCatalog`、本地 `listBranches` 与 `remote_clone` 只读零落盘 `git ls-remote --symref` 输出权威四态与阻断列表，最后调用 `evaluatePlanGate` 产出确定性门控裁定。
 * 影响范围：server/plan-hydrator.ts、server/ai-planner.ts、index.server.ts 与 tests/plan-hydrator.test.ts。
 */
export async function hydrateWorkspacePlan( // 确定性水合规划方案并计算门控裁定
  rawPlan: WorkspacePlan, // 待水合方案（来自 Planner 或预览页编辑）
  autoCreate: boolean, // 当前是否开启免确认直建
  deps: PlanHydratorDeps, // 宿主接口、设置与测试 DI 接缝
): Promise<{ plan: WorkspacePlan; gate: PlanGateDecision }> { // 返回水合后的权威方案与门控
  const parsedInput = WorkspacePlanSchema.parse(rawPlan); // 先校验并规范化输入结构
  const listBranchesFn = deps.listBranchesFn ?? listBranches; // 取本地分支枚举函数
  const probeGitRepoFn = deps.probeGitRepoFn ?? probeGitRepo; // 取本地路径探测函数
  const probeRemoteBranchesFn = deps.probeRemoteBranchesFn ?? probeRemoteBranches; // 取远端分支探测函数
  const execRaw = deps.runGitRawFn ?? runGitRaw; // 取底层只读 Git 执行器
  const allowLoopbackHttpForTest = deps.gitCloneDeps?.allowLoopbackHttpForTest ?? false; // 生产缺省严格禁回环 HTTP
  const aiSettings = deps.settings.ai; // 读取 AI 设置区块

  // 1. 拉取已注册 Projects 列表并归一化物理路径与 origin URL
  const listed = (await deps.paseo.projects?.list?.().catch(() => ({ projects: [] as readonly ProjectBrowserProjectEntry[] }))) ?? { // 兼容可选 projects.list 并安全降级
    projects: [] as readonly ProjectBrowserProjectEntry[], // 默认空列表
  }; // 结束项目拉取
  const registeredRecords = await runWithConcurrency(listed.projects, DEFAULT_SCAN_MAX_CONCURRENCY, async (proj) => { // 并发归一化物理根路径与 origin
    const realRoot = await realpathSafe(proj.projectRootPath); // 解析真实项目物理仓根路径
    const normalizedOriginUrl = await readNormalizedOriginUrl(realRoot, execRaw, deps.signal); // 读取 origin URL 用于同源匹配
    return { // 返回已注册项目检索记录
      id: proj.projectId, // Paseo 项目唯一 ID
      repoRoot: realRoot, // 物理仓根
      repoName: (proj.projectDisplayName?.trim() || path.basename(realRoot)).toLowerCase(), // 规范化小写名称
      normalizedOriginUrl, // 归一化远端 URL
    }; // 结束记录
  }); // 结束项目归一化

  const registeredById = new Map(registeredRecords.map((r) => [r.id, r])); // 按 projectId 建索引
  const registeredByRoot = new Map(registeredRecords.map((r) => [r.repoRoot, r])); // 按物理仓根建索引
  const registeredByOrigin = new Map<string, (typeof registeredRecords)[number]>(); // 按归一化 origin 建索引
  const registeredByName = new Map<string, (typeof registeredRecords)[number]>(); // 按仓库小写名建索引
  for (const rec of registeredRecords) { // 填充 origin 与名称索引
    if (rec.normalizedOriginUrl && !registeredByOrigin.has(rec.normalizedOriginUrl)) { // 记录首个同源项目
      registeredByOrigin.set(rec.normalizedOriginUrl, rec); // 写入映射
    } // 结束 origin 索引
    if (!registeredByName.has(rec.repoName)) { // 记录首个同名项目
      registeredByName.set(rec.repoName, rec); // 写入映射
    } // 结束名称索引
  } // 结束索引构建

  // 2. 有界扫描 localScanDirs（深度 <=2、并发 <=8、上限 <=200）
  const scannedRepos = aiSettings.localScanDirs.length > 0 // 仅在配置了扫描目录时触发扫描
    ? await scanLocalScanDirs(aiSettings.localScanDirs, { // 执行有界扫描
        maxDepth: DEFAULT_SCAN_MAX_DEPTH, // 深度上限 2
        maxConcurrency: DEFAULT_SCAN_MAX_CONCURRENCY, // 并发上限 8
        maxRepos: DEFAULT_SCAN_MAX_REPOS, // 仓库数上限 200
        runGitRawFn: execRaw, // 注入 Git 执行器
        signal: deps.signal, // 透传取消信号
      })
    : []; // 未配置时返回空数组

  const scannedByRoot = new Map(scannedRepos.map((r) => [r.repoRoot, r])); // 按物理根建索引
  const scannedByOrigin = new Map<string, ScannedLocalRepo>(); // 按归一化 origin 建索引
  const scannedByName = new Map<string, ScannedLocalRepo>(); // 按小写目录名建索引
  for (const rec of scannedRepos) { // 填充扫描索引
    if (rec.normalizedOriginUrl && !scannedByOrigin.has(rec.normalizedOriginUrl)) { // 登记 origin
      scannedByOrigin.set(rec.normalizedOriginUrl, rec); // 写入映射
    } // 结束 origin 索引
    const lowerName = rec.repoName.toLowerCase(); // 小写目录名
    if (!scannedByName.has(lowerName)) { // 登记名称
      scannedByName.set(lowerName, rec); // 写入映射
    } // 结束名称索引
  } // 结束扫描索引构建

  // 3. 建立 serviceCatalog 辅助查找表（按 alias/name 小写索引）
  const catalogByKey = new Map<string, (typeof aiSettings.serviceCatalog)[number]>(); // 服务目录查找表
  for (const entry of aiSettings.serviceCatalog) { // 遍历配置的服务目录
    catalogByKey.set(entry.alias.toLowerCase(), entry); // 按 alias 建索引
    catalogByKey.set(entry.name.toLowerCase(), entry); // 按 name 建索引
  } // 结束服务目录索引

  // 4. 校验全局级约束：slug 与 cloneBaseDir 是否被普通文件占用
  const globalBlockingIssues: PlanBlockingIssue[] = []; // 重新生成权威全局阻断列表
  if (!SafeSlugSchema.safeParse(parsedInput.slug).success) { // 校验工作区 slug 合法性
    pushUniqueIssue(globalBlockingIssues, { // 追加非法 slug 全局阻断
      code: "invalid_slug", // 精确阻断码
      message: `工作区标识 "${parsedInput.slug}" 不合法，仅支持字母、数字、点、下划线与连字符`, // 中文提示
    }); // 结束追加
  } // 结束 slug 校验

  const cloneBaseDirExpanded = expandHomeDir(aiSettings.cloneBaseDir); // 展开克隆根目录路径
  try { // 检查 cloneBaseDir 若已存在则必须为目录
    const baseStat = await fs.stat(cloneBaseDirExpanded); // 读取路径元信息
    if (!baseStat.isDirectory()) { // 若为普通文件等非目录，产 clone_base_dir_not_directory 全局阻断
      pushUniqueIssue(globalBlockingIssues, { // 追加非目录阻断
        code: "clone_base_dir_not_directory", // 精确阻断码
        message: `克隆根目录路径已存在但不是目录: ${cloneBaseDirExpanded}`, // 中文提示
      }); // 结束追加
    } // 结束非目录判定
  } catch { // 路径不存在（ENOENT）属于正常态，后续克隆时自动创建目录
    // 不产生阻断
  } // 结束 cloneBaseDir 校验

  // 5. 逐仓执行四态归类与分支预检（并发 <=4）
  const hydratedRepos = await runWithConcurrency(parsedInput.repos, BRANCH_PROBE_CONCURRENCY, async (inputRepo): Promise<WorkspacePlanRepo> => {
    const blockingIssues: PlanBlockingIssue[] = []; // 重置该仓的权威阻断列表（绝不盲信 Planner 旧值）
    const catalogMatch = // 尝试按 alias 或 serviceName 匹配 serviceCatalog 条目
      catalogByKey.get(inputRepo.alias.trim().toLowerCase()) ?? // 优先匹配 alias
      catalogByKey.get(inputRepo.serviceName.trim().toLowerCase()) ?? // 其次匹配 serviceName
      null; // 未命中

    const candidateGitUrl = (inputRepo.gitUrl?.trim() || catalogMatch?.gitUrl?.trim() || "") || null; // 综合输入与服务目录的远端 URL
    const normalizedCandidateOrigin = candidateGitUrl ? normalizeGitRemoteUrl(candidateGitUrl) : null; // 归一化用于匹配本地已有同源仓

    // 5.1 尝试确定性定位真实本地仓根（依次检查输入 repoRoot -> catalog.localPath -> registeredById/Origin/Name -> scannedByOrigin/Name）
    let resolvedProjectId: string | null = null; // 权威已注册项目 ID
    let resolvedRepoRoot: string | null = null; // 权威本地物理仓根路径
    let resolvedSourceKind: WorkspacePlanRepo["sourceKind"] = "unresolved"; // 默认未解析

    const tryProbeLocalPath = async (rawPath: string | null | undefined): Promise<string | null> => { // 通过 probeGitRepo 核验真实仓根
      const trimmed = rawPath?.trim(); // 去除空白
      if (!trimmed) return null; // 空路径直接返回
      try { // 执行本地 Git 仓真实探测
        const probe = await probeGitRepoFn({ path: trimmed }, { paseo: deps.paseo }); // 验证目录并解析真实 git root
        if (probe.isGitRepo && probe.gitRoot) { // 确认合法 Git 仓（对齐 ProbeGitRepoOutput 字段）
          return await realpathSafe(probe.gitRoot); // 返回物理规范仓根
        } // 结束成功判定
      } catch { // 非合法路径安全忽略
        return null; // 回退其他匹配通道
      } // 结束探测捕获
      return null; // 未命中有效 Git 仓
    }; // 结束 tryProbeLocalPath

    // 先验证显式路径（inputRepo.repoRoot 与 catalogMatch.localPath）
    const probedInputRoot = await tryProbeLocalPath(inputRepo.repoRoot); // 核验 Planner 声称路径
    const probedCatalogRoot = probedInputRoot ? null : await tryProbeLocalPath(catalogMatch?.localPath); // 核验服务目录本地路径
    const verifiedExplicitRoot = probedInputRoot ?? probedCatalogRoot; // 优先采信真实探测到的仓根

    if (verifiedExplicitRoot) { // 显式路径指向真实本地 Git 仓
      const regHit = registeredByRoot.get(verifiedExplicitRoot); // 检查是否已注册到 Paseo
      if (regHit) { // 命中已注册项目
        resolvedSourceKind = "registered"; // 归类 registered
        resolvedProjectId = regHit.id; // 绑定真实项目 ID
        resolvedRepoRoot = regHit.repoRoot; // 修正为真实物理仓根
      } else { // 本地存在但未注册
        resolvedSourceKind = "local_unregistered"; // 归类 local_unregistered
        resolvedProjectId = null; // 明确置空
        resolvedRepoRoot = verifiedExplicitRoot; // 绑定真实物理仓根
      } // 结束注册核对
    } else { // 显式路径为空或伪造不可用时，按已注册项目与有界扫描结果确定性匹配
      const regByIdHit = inputRepo.projectId ? registeredById.get(inputRepo.projectId) : undefined; // 按 projectId 查找
      const regByOriginHit = normalizedCandidateOrigin ? registeredByOrigin.get(normalizedCandidateOrigin) : undefined; // 按 origin URL 查找
      const regByNameHit = // 按服务名或别名精确匹配已注册仓
        registeredByName.get(inputRepo.serviceName.trim().toLowerCase()) ??
        registeredByName.get(inputRepo.alias.trim().toLowerCase());
      const regMatch = regByIdHit ?? regByOriginHit ?? regByNameHit; // 确定性优先级

      if (regMatch) { // 核实该已注册路径在磁盘上确为合法 Git 仓
        const confirmedRoot = await tryProbeLocalPath(regMatch.repoRoot); // 二次核验物理仓存在
        if (confirmedRoot) { // 核验通过归类 registered
          resolvedSourceKind = "registered"; // 归类 registered
          resolvedProjectId = regMatch.id; // 绑定真实 projectId
          resolvedRepoRoot = confirmedRoot; // 绑定真实仓根
        } // 结束物理核验
      } // 结束已注册匹配

      if (resolvedSourceKind === "unresolved") { // 已注册未命中，继续查 localScanDirs 扫描索引
        const scanHit =
          (normalizedCandidateOrigin ? scannedByOrigin.get(normalizedCandidateOrigin) : undefined) ?? // 优先按 origin 同源匹配
          scannedByName.get(inputRepo.serviceName.trim().toLowerCase()) ?? // 其次按服务名匹配
          scannedByName.get(inputRepo.alias.trim().toLowerCase()); // 再次按别名匹配
        if (scanHit) { // 命中本地扫描目录中的未注册仓
          const regByScanRoot = registeredByRoot.get(scanHit.repoRoot); // 防漏：若刚好已注册仍归类 registered
          if (regByScanRoot) { // 归类 registered
            resolvedSourceKind = "registered"; // 已注册
            resolvedProjectId = regByScanRoot.id; // 项目 ID
            resolvedRepoRoot = regByScanRoot.repoRoot; // 仓根
          } else { // 归类 local_unregistered
            resolvedSourceKind = "local_unregistered"; // 本地未注册
            resolvedProjectId = null; // 无项目 ID
            resolvedRepoRoot = scanHit.repoRoot; // 修正为真实扫描仓根
          } // 结束扫描归类
        } // 结束扫描命中
      } // 结束未注册本地查找
    } // 结束本地定位

    // 5.2 本地均未命中时，评估远端 URL 归类 remote_clone 或 unresolved
    let normalizedGitUrl: string | null = candidateGitUrl; // 最终保留的脱敏/校验后 URL
    let urlValidationFailed = false; // 标记 URL 是否非法（非法时零 Git 探测）

    if (resolvedSourceKind === "unresolved") { // 本地未命中，进入远端评估
      if (candidateGitUrl) { // 存在候选 Git URL，先强校验再决定是否探测
        const urlCheck = validateGitUrl(candidateGitUrl, { allowLoopbackHttpForTest }); // 调用统一 URL 校验器
        if (!urlCheck.ok) { // URL 违规：绝不调用 git ls-remote，立即记精确阻断码并脱敏 URL
          resolvedSourceKind = "remote_clone"; // 仍归为远端意图以便前端引导修正 URL
          urlValidationFailed = true; // 禁止后续 Git 探测
          normalizedGitUrl = sanitizeGitUrlCredentials(candidateGitUrl); // 仅脱敏 URL 凭据，保护合法仓名不被 sk-* 正则误伤
          pushUniqueIssue(blockingIssues, { // 追加精确 URL 阻断码
            code: urlCheck.code, // credential_in_git_url 或 invalid_git_url
            message: urlCheck.message, // 中文提示
            repoKey: inputRepo.key, // 关联仓键
          }); // 结束追加
        } else { // URL 合法，进入只读远端分支探测
          resolvedSourceKind = "remote_clone"; // 归类 remote_clone
          normalizedGitUrl = urlCheck.normalizedUrl; // 保存合法规范 URL
        } // 结束 URL 校验分支
      } else { // 无本地仓且无远端 URL -> unresolved
        resolvedSourceKind = "unresolved"; // 明确未解析
        normalizedGitUrl = null; // 置空 URL
        pushUniqueIssue(blockingIssues, { // 追加 unresolved_repo 阻断
          code: "unresolved_repo", // 精确阻断码
          message: `仓库 "${inputRepo.serviceName}" 既未在本地找到，也缺少可用的远端 Git 地址`, // 中文提示
          repoKey: inputRepo.key, // 关联仓键
        }); // 结束追加
      } // 结束候选 URL 存在性判定
    } else if (candidateGitUrl) { // 本地仓若同时附带了 gitUrl，仍脱敏保留供参考
      normalizedGitUrl = sanitizeGitUrlCredentials(candidateGitUrl); // 防止含凭据 URL 原样透出且保护合法仓名
    } // 结束四态归类

    // 5.3 基础字段校验（alias 与 branch/baseBranch 语法合法性）
    if (!SafeAliasSchema.safeParse(inputRepo.alias).success) { // 校验子仓别名合法性
      pushUniqueIssue(blockingIssues, { // 追加非法别名阻断
        code: "invalid_alias", // 精确阻断码
        message: `仓库别名 "${inputRepo.alias}" 不合法`, // 中文提示
        repoKey: inputRepo.key, // 关联仓键
      }); // 结束追加
    } // 结束 alias 校验

    const isReferenceRole = inputRepo.role === "reference"; // W3：只读契约参考仓允许空目标分支或与 baseBranch 同名（detached HEAD）
    const trimmedBranch = inputRepo.branch.trim(); // 归一化目标分支名
    const branchValid = trimmedBranch === "" ? isReferenceRole : isSafeBranchName(trimmedBranch); // 检查目标分支名安全性
    if (!branchValid) { // 非法分支名立即阻断
      pushUniqueIssue(blockingIssues, { // 追加非法分支名阻断
        code: "invalid_branch_name", // 精确阻断码
        message: `目标分支名 "${trimmedBranch}" 不符合 Git 引用规范`, // 中文提示
        repoKey: inputRepo.key, // 关联仓键
      }); // 结束追加
    } // 结束目标分支校验

    let resolvedBaseBranch = inputRepo.baseBranch?.trim() || catalogMatch?.defaultBaseBranch?.trim() || null; // 初步解析基线分支（可为空由下方探测补齐）
    if (resolvedBaseBranch && !isSafeBranchName(resolvedBaseBranch)) { // 显式指定的基线分支名非法时阻断
      pushUniqueIssue(blockingIssues, { // 追加非法基线分支阻断
        code: "invalid_branch_name", // 精确阻断码
        message: `基线分支名 "${resolvedBaseBranch}" 不符合 Git 引用规范`, // 中文提示
        repoKey: inputRepo.key, // 关联仓键
      }); // 结束追加
    } // 结束基线语法校验

    // 5.4 按真实来源执行本地或远端只读分支预检（绝不沿用 Planner 伪造分支列表）
    let availableLocalBranches: string[] = []; // 重置本地分支列表
    let availableRemoteBranches: string[] = []; // 重置远端分支列表
    let remoteBranchPendingFetch = false; // 标记本地尚未 fetch 但远端 origin 已确认存在的待检出分支
    let occupiedByWorktrees: Record<string, string> = {}; // 重置 worktree 占用映射

    if ((resolvedSourceKind === "registered" || resolvedSourceKind === "local_unregistered") && resolvedRepoRoot) {
      // 本地仓确定性分支预检
      try { // 调用 listBranches 获取真实本地/远端分支与占用映射
        const branchList = await listBranchesFn(resolvedRepoRoot); // 只读枚举分支
        availableLocalBranches = branchList.localBranches; // 写入真实本地分支
        availableRemoteBranches = branchList.remoteBranches; // 写入真实远端分支
        occupiedByWorktrees = branchList.occupiedByWorktrees; // 写入真实占用映射

        const isReferenceDetached = isReferenceRole;

        if (isReferenceDetached) { // W3：只读参考仓一律以 detached HEAD 挂载 baseBranch || branch，不创建特性分支也不占用分支槽位
          if (!resolvedBaseBranch) {
            resolvedBaseBranch = trimmedBranch || branchList.defaultBranch || null;
          }
          if (!resolvedBaseBranch || !hasLocalOrRemoteBranch(resolvedBaseBranch, availableLocalBranches, availableRemoteBranches)) {
            pushUniqueIssue(blockingIssues, {
              code: "base_branch_missing",
              message: `基线分支 "${resolvedBaseBranch ?? "(未指定)"}" 在本地或远端均不存在`,
              repoKey: inputRepo.key,
            });
          }
        } else if (inputRepo.branchMode === "branch-off") { // 新建分支模式校验
          if (!resolvedBaseBranch && branchList.defaultBranch) { // 未显式指定基线时自动补齐默认分支
            resolvedBaseBranch = branchList.defaultBranch; // 补齐默认基线
          } // 结束默认基线补齐

          if (!resolvedBaseBranch || !hasLocalOrRemoteBranch(resolvedBaseBranch, availableLocalBranches, availableRemoteBranches)) { // 基线分支必须真实存在
            pushUniqueIssue(blockingIssues, { // 追加基线缺失阻断
              code: "base_branch_missing", // 精确阻断码
              message: `基线分支 "${resolvedBaseBranch ?? "(未指定)"}" 在本地或远端均不存在`, // 中文提示
              repoKey: inputRepo.key, // 关联仓键
            }); // 结束追加
          } // 结束基线存在性检查

          if (branchValid) { // 仅目标分支语法合法时检查重名与占用
            if (availableLocalBranches.includes(trimmedBranch)) { // 本地已存在同名分支
              pushUniqueIssue(blockingIssues, { // 追加本地重名阻断
                code: "target_branch_exists_local", // 精确阻断码
                message: `目标分支 "${trimmedBranch}" 本地已存在（branch-off 模式禁止覆盖已有分支）`, // 中文提示
                repoKey: inputRepo.key, // 关联仓键
              }); // 结束追加
            } // 结束本地重名检查
            if (hasRemoteBranch(trimmedBranch, availableRemoteBranches)) { // 远端已存在同名分支
              pushUniqueIssue(blockingIssues, { // 追加远端重名阻断
                code: "target_branch_exists_remote", // 精确阻断码
                message: `目标分支 "${trimmedBranch}" 远端已存在（branch-off 模式禁止重名）`, // 中文提示
                repoKey: inputRepo.key, // 关联仓键
              }); // 结束追加
            } // 结束远端重名检查
            if (trimmedBranch in occupiedByWorktrees) { // 已被其他 worktree 占用
              pushUniqueIssue(blockingIssues, { // 追加占用阻断
                code: "branch_occupied_by_worktree", // 精确阻断码
                message: `目标分支 "${trimmedBranch}" 已被工作树占用: ${occupiedByWorktrees[trimmedBranch]}`, // 中文提示
                repoKey: inputRepo.key, // 关联仓键
              }); // 结束追加
            } // 结束占用检查
          } // 结束 branch-off 目标检查
        } else { // checkout-branch 检出既有分支模式校验
          if (branchValid) { // 校验占用与存在性
            if (trimmedBranch in occupiedByWorktrees) { // 已被其他 worktree 占用
              pushUniqueIssue(blockingIssues, { // 追加占用阻断
                code: "branch_occupied_by_worktree", // 精确阻断码
                message: `待检出分支 "${trimmedBranch}" 已被其他工作树占用: ${occupiedByWorktrees[trimmedBranch]}`, // 中文提示
                repoKey: inputRepo.key, // 关联仓键
              }); // 结束追加
            } // 结束占用检查
            if (!hasLocalOrRemoteBranch(trimmedBranch, availableLocalBranches, availableRemoteBranches)) { // 本地 refs 未找到时，对已配置 origin 执行只读 ls-remote 探测（支持云端新推未 fetch 分支）
              let confirmedOnOrigin = false;
              let probeFailureMessage: string | null = null;
              const originCfg = await execRaw(resolvedRepoRoot, ["config", "--get", "remote.origin.url"], {
                timeoutMs: 3_000,
                signal: deps.signal,
              }).catch((err) => ({
                code: -1,
                stdout: "",
                stderr: "",
                killed: false,
                timedOut: false,
                errorMessage: err instanceof Error ? err.message : String(err),
              }));
              if (originCfg.killed || originCfg.timedOut || originCfg.errorMessage) {
                const detail = sanitizeSecrets(originCfg.errorMessage || originCfg.stderr.trim() || "读取 origin 配置失败");
                probeFailureMessage = `远端分支探测失败: ${detail}`;
              } else {
                const rawOriginUrl = originCfg.code === 0 ? originCfg.stdout.trim() : "";
                if (rawOriginUrl) {
                  if (
                    rawOriginUrl.startsWith("-") ||
                    rawOriginUrl.toLowerCase().startsWith("ext::") ||
                    /[\s\x00-\x1f\x7f]/.test(rawOriginUrl)
                  ) {
                    probeFailureMessage = "远端 origin 地址非法或使用禁用协议，无法探测远端分支";
                  } else {
                    const probeTimeoutMs = deps.remoteProbeTimeoutMs ?? DEFAULT_REMOTE_PROBE_TIMEOUT_MS;
                    const originValidation = validateGitUrl(rawOriginUrl, { allowLoopbackHttpForTest });
                    if (originValidation.ok) {
                      const remoteProbe = await probeRemoteBranchesFn(originValidation.normalizedUrl, {
                        timeoutMs: probeTimeoutMs,
                        signal: deps.signal,
                        deps: deps.gitCloneDeps,
                      }).catch((err) => ({
                        ok: false as const,
                        code: "remote_branch_probe_failed" as const,
                        error: err instanceof Error ? err.message : String(err),
                      }));
                      if (remoteProbe.ok) {
                        confirmedOnOrigin = remoteProbe.availableRemoteBranches.includes(trimmedBranch);
                      } else {
                        probeFailureMessage = sanitizeSecrets(remoteProbe.error || "远端分支探测失败");
                      }
                    } else {
                      // 仅当 origin 为不含 ://、:: 或 @ 的真实本机目录路径（bare/local 仓）时才允许受限 ls-remote；严禁放行含凭据 URL、http:// 或 fd:: 等非允许协议
                      const isSafeLocalPathCandidate =
                        originValidation.code !== "credential_in_git_url" &&
                        !rawOriginUrl.includes("://") &&
                        !rawOriginUrl.includes("::") &&
                        !rawOriginUrl.includes("@");
                      let isExistingLocalDir = false;
                      if (isSafeLocalPathCandidate) {
                        try {
                          const stat = await fs.stat(path.resolve(resolvedRepoRoot, rawOriginUrl));
                          isExistingLocalDir = stat.isDirectory();
                        } catch {
                          isExistingLocalDir = false;
                        }
                      }
                      if (isExistingLocalDir) {
                        const lsRes = await execRaw(
                          resolvedRepoRoot,
                          ["-c", "protocol.ext.allow=never", "ls-remote", "--heads", "origin", "--", `refs/heads/${trimmedBranch}`],
                          {
                            timeoutMs: probeTimeoutMs,
                            signal: deps.signal,
                          },
                        ).catch((err) => ({
                          code: -1,
                          stdout: "",
                          stderr: "",
                          killed: false,
                          timedOut: false,
                          errorMessage: err instanceof Error ? err.message : String(err),
                        }));
                        if (lsRes.code === 0 && !lsRes.killed && !lsRes.timedOut && !lsRes.errorMessage) {
                          const targetRefSuffix = `\trefs/heads/${trimmedBranch}`;
                          confirmedOnOrigin = lsRes.stdout
                            .split(/\r?\n/)
                            .some((line) => /^[0-9a-f]{40,64}\trefs\/heads\/.+/i.test(line.trim()) && line.trim().endsWith(targetRefSuffix));
                        } else {
                          const detail = sanitizeSecrets(lsRes.errorMessage || lsRes.stderr.trim() || `git ls-remote 退出码 ${String(lsRes.code)}`);
                          probeFailureMessage = `远端分支探测失败: ${detail}`;
                        }
                      } else {
                        probeFailureMessage = `远端 origin 地址未通过安全校验，无法探测远端分支: ${sanitizeSecrets(originValidation.message)}`;
                      }
                    }
                  }
                }
              }

              if (confirmedOnOrigin) {
                remoteBranchPendingFetch = true;
                const originRefName = `origin/${trimmedBranch}`;
                if (!availableRemoteBranches.includes(originRefName)) {
                  availableRemoteBranches = [...availableRemoteBranches, originRefName];
                }
              } else if (probeFailureMessage) {
                pushUniqueIssue(blockingIssues, {
                  code: "remote_branch_probe_failed",
                  message: probeFailureMessage,
                  repoKey: inputRepo.key,
                });
              } else {
                pushUniqueIssue(blockingIssues, { // 追加分支缺失阻断
                  code: "checkout_branch_missing", // 精确阻断码
                  message: `待检出分支 "${trimmedBranch}" 在本地与远端均不存在`, // 中文提示
                  repoKey: inputRepo.key, // 关联仓键
                }); // 结束追加
              }
            } // 结束存在性检查
          } // 结束 checkout-branch 校验
        } // 结束分支模式分支
      } catch (err) { // 本地分支枚举异常时按未解析仓降级阻断
        pushUniqueIssue(blockingIssues, { // 追加仓不可读阻断
          code: "unresolved_repo", // 阻断码
          message: sanitizeSecrets(`读取本地仓库分支失败: ${err instanceof Error ? err.message : String(err)}`), // 脱敏错误说明
          repoKey: inputRepo.key, // 关联仓键
        }); // 结束追加
      } // 结束本地分支预检
    } else if (resolvedSourceKind === "remote_clone" && normalizedGitUrl && !urlValidationFailed) {
      // 远端待克隆仓只读零落盘探测（git ls-remote --symref -- <url> HEAD refs/heads/*）
      const probe = await probeRemoteBranchesFn(normalizedGitUrl, { // 执行单次只读远端探测
        timeoutMs: deps.remoteProbeTimeoutMs ?? DEFAULT_REMOTE_PROBE_TIMEOUT_MS, // 默认 15s 超时
        signal: deps.signal, // 透传取消信号
        deps: deps.gitCloneDeps, // 透传测试 DI 选项
      }); // 结束远端探测

      if (!probe.ok) { // 探测失败：绝不把未知当可直建，统一记 remote_branch_probe_failed（或 URL 错码）
        pushUniqueIssue(blockingIssues, { // 追加远端探测失败阻断
          code: probe.code, // remote_branch_probe_failed / invalid_git_url / credential_in_git_url
          message: sanitizeSecrets(probe.error), // 脱敏中文说明
          repoKey: inputRepo.key, // 关联仓键
        }); // 结束追加
      } else { // 探测成功：按 HEAD symref 与 availableRemoteBranches 执行完整远端预检
        availableRemoteBranches = probe.availableRemoteBranches; // 写入真实远端分支清单

        const isRemoteReferenceDetached = isReferenceRole;

        if (isRemoteReferenceDetached) { // W3：远端只读参考仓一律以 detached HEAD 挂载 baseBranch || branch，不触发新建分支重名阻断
          if (!resolvedBaseBranch) {
            if (trimmedBranch) {
              resolvedBaseBranch = trimmedBranch;
            } else if (probe.defaultBranch) {
              resolvedBaseBranch = probe.defaultBranch;
            } else {
              pushUniqueIssue(blockingIssues, {
                code: "remote_default_branch_unresolved",
                message: "远端仓库未暴露默认分支 HEAD symref（可能为 detached HEAD），请在预览页手动选定基线分支",
                repoKey: inputRepo.key,
              });
            }
          }
          if (resolvedBaseBranch && !availableRemoteBranches.includes(resolvedBaseBranch)) {
            pushUniqueIssue(blockingIssues, {
              code: "base_branch_missing",
              message: `远端仓库不存在基线分支 "${resolvedBaseBranch}"`,
              repoKey: inputRepo.key,
            });
          }
        } else if (inputRepo.branchMode === "branch-off") { // 远端新建分支预检
          if (!resolvedBaseBranch) { // 未显式指定 baseBranch 时尝试使用 HEAD symref 默认分支
            if (probe.defaultBranch) { // 远端 HEAD symref 解析成功，自动补齐为默认基线
              resolvedBaseBranch = probe.defaultBranch; // 补齐默认分支名
            } else { // 远端无 HEAD symref 或 detached HEAD，且用户未显式指定 baseBranch -> remote_default_branch_unresolved
              pushUniqueIssue(blockingIssues, { // 追加默认基线无法解析阻断（TC-MRA001-12）
                code: "remote_default_branch_unresolved", // 精确阻断码
                message: "远端仓库未暴露默认分支 HEAD symref（可能为 detached HEAD），请在预览页手动选定基线分支", // 中文提示
                repoKey: inputRepo.key, // 关联仓键
              }); // 结束追加
            } // 结束 symref 判定
          } // 结束省略基线处理

          if (resolvedBaseBranch && !availableRemoteBranches.includes(resolvedBaseBranch)) { // 已确定基线但在远端 refs 中不存在
            pushUniqueIssue(blockingIssues, { // 追加基线缺失阻断
              code: "base_branch_missing", // 精确阻断码
              message: `远端仓库不存在基线分支 "${resolvedBaseBranch}"`, // 中文提示
              repoKey: inputRepo.key, // 关联仓键
            }); // 结束追加
          } // 结束远端基线检查

          if (branchValid && availableRemoteBranches.includes(trimmedBranch)) { // 远端已存在同名目标分支
            pushUniqueIssue(blockingIssues, { // 追加远端重名阻断
              code: "target_branch_exists_remote", // 精确阻断码
              message: `远端仓库已存在同名分支 "${trimmedBranch}"（branch-off 模式禁止重名）`, // 中文提示
              repoKey: inputRepo.key, // 关联仓键
            }); // 结束追加
          } // 结束远端重名检查
        } else { // 远端 checkout-branch 预检
          if (branchValid && !availableRemoteBranches.includes(trimmedBranch)) { // 待检出分支在远端不存在
            pushUniqueIssue(blockingIssues, { // 追加缺失阻断
              code: "checkout_branch_missing", // 精确阻断码
              message: `远端仓库不存在待检出分支 "${trimmedBranch}"`, // 中文提示
              repoKey: inputRepo.key, // 关联仓键
            }); // 结束追加
          } // 结束远端检出检查
        } // 结束远端分支模式判定
      } // 结束远端探测成功分支
    } // 结束四态分支预检

    const { remoteBranchPendingFetch: _stalePendingFetch, ...baseInputRepo } = inputRepo;
    void _stalePendingFetch;
    return { // 产出该仓水合后的权威对象
      ...baseInputRepo, // 继承基础描述字段（显式清除旧的 remoteBranchPendingFetch 避免重水合残留）
      sourceKind: resolvedSourceKind, // 权威四态来源
      projectId: resolvedProjectId, // 权威项目 ID
      repoRoot: resolvedRepoRoot, // 权威物理仓根
      gitUrl: normalizedGitUrl, // 校验/脱敏后的远端地址
      baseBranch: resolvedBaseBranch, // 解析或补齐后的基线分支
      branch: isReferenceRole ? (resolvedBaseBranch ?? trimmedBranch) : trimmedBranch, // W3：只读参考仓统一对齐到 baseBranch（绝不强造 feat/ 分支或与基线脱节）
      availableLocalBranches, // 真实本地分支清单
      availableRemoteBranches, // 真实远端分支清单
      ...(remoteBranchPendingFetch ? { remoteBranchPendingFetch: true } : {}), // 远端待 fetch 标记（仅本次命中时附带）
      occupiedByWorktrees, // 真实 worktree 占用映射
      blockingIssues, // 权威仓级阻断列表
    }; // 结束单仓返回
  }); // 结束并发逐仓水合

  // 6. 校验已选仓库间忽略大小写的 duplicate_alias 唯一性
  const aliasGroups = new Map<string, WorkspacePlanRepo[]>(); // 按小写 alias 分组已选仓库
  for (const repo of hydratedRepos) { // 遍历已选仓
    if (!repo.selected) continue; // 仅校验已选仓
    const lowerAlias = repo.alias.trim().toLowerCase(); // 忽略大小写归组
    if (!lowerAlias) continue; // 空别名已由 invalid_alias 覆盖
    const list = aliasGroups.get(lowerAlias) ?? []; // 读取分组列表
    list.push(repo); // 加入分组
    aliasGroups.set(lowerAlias, list); // 回写分组
  } // 结束别名分组
  for (const [, group] of aliasGroups) { // 标记所有重复别名仓
    if (group.length > 1) { // 同名数量 >1 视为冲突
      for (const dupRepo of group) { // 为每个冲突仓挂载 duplicate_alias 阻断
        pushUniqueIssue(dupRepo.blockingIssues, { // 追加重复别名阻断
          code: "duplicate_alias", // 精确阻断码
          message: `子仓别名 "${dupRepo.alias}" 与其他已选仓库重复（忽略大小写）`, // 中文提示
          repoKey: dupRepo.key, // 关联仓键
        }); // 结束追加
      } // 结束冲突标注
    } // 结束重复判定
  } // 结束别名唯一性校验

  // 7. 推导 workspaceKind 与动态全局阻断码（对齐 D-01..D-04、TC-MRA001-14/15 与 CR-P1-10）
  const selectedRepos = hydratedRepos.filter((r) => r.selected); // 计算已选仓集合
  const hasFailedExternalRefs = parsedInput.externalRefs.some((ref) => ref.status === "failed"); // 检查外链失败态
  const effectiveHasSubstantiveText = detectHasSubstantiveRequirementText( // 改动原因：从原始需求文本确定性重算实质正文标志（CR-P1-10）；业务背景：即使上游传入模型撒谎的 hasSubstantiveText=true，对纯单号/纯链接输入依然强制走 D-03 阻断；影响范围：hydrateWorkspacePlan
    parsedInput.requirementText, // 原始脱敏需求输入
    parsedInput.externalRefs, // 已登记外链列表
  ); // 结束实质正文确定性计算
  if (selectedRepos.length === 0) { // 0 选中仓记全局阻断
    pushUniqueIssue(globalBlockingIssues, { // 追加未选仓阻断
      code: "no_repos_selected", // 精确阻断码
      message: "请至少选择一个有效仓库后再创建工作区", // 中文提示
    }); // 结束追加
  } // 结束零仓检查
  if (!effectiveHasSubstantiveText && hasFailedExternalRefs && !parsedInput.externalOnlyFailedResolvedByUser) { // D-03 纯外链失败强阻断（仅可由真实实质正文或用户显式解锁 externalOnlyFailedResolvedByUser 解除）
    pushUniqueIssue(globalBlockingIssues, { // 追加纯外链失败阻断
      code: "external_only_fetch_failed", // 精确阻断码
      message: "外部需求引用读取失败且缺少实质需求正文，请手动选仓或补充需求说明后再确认", // 中文提示
    }); // 结束追加
  } // 结束 D-03 检查

  const resolvedWorkspaceKind: "single" | "multi" = // 按规则推导工作区形态
    selectedRepos.length >= 2 || parsedInput.workspaceKindLockedMulti // >=2 仓或用户手切锁定 multi 时固定 multi
      ? "multi" // 多仓模式
      : selectedRepos.length === 1 // 仅 1 仓且未锁定时默认 single（尊重原值）
        ? parsedInput.workspaceKind === "multi" ? "multi" : "single" // 保留合法单/多仓态
        : parsedInput.workspaceKind; // 0 仓保持原形态

  // 8. 统一凭据脱敏并经共享 evaluatePlanGate 产出最终权威门控裁定
  const sanitizedResult = sanitizeRecord({ // 对整个规划对象执行递归凭据脱敏
    ...parsedInput, // 保留原始非派生字段
    hasSubstantiveText: effectiveHasSubstantiveText, // 写入由原始需求文本确定性推导的实质正文标志（CR-P1-10）
    workspaceKind: resolvedWorkspaceKind, // 写入推导后的工作区形态
    repos: hydratedRepos, // 写入水合后的仓库列表
    globalBlockingIssues, // 写入权威全局阻断列表
  });
  if (parsedInput.seedContext) {
    sanitizedResult.seedContext = sanitizeSeedContext(parsedInput.seedContext);
  }
  sanitizedResult.repos = sanitizedResult.repos.map((sanitizedRepo, idx) => {
    const orig = hydratedRepos[idx]!;
    const origAutoCorrected = orig.reworkAutoCorrected;
    const restoredAutoCorrected = origAutoCorrected
      ? {
          ...(origAutoCorrected.proposedBranchMode !== undefined
            ? { proposedBranchMode: origAutoCorrected.proposedBranchMode }
            : {}),
          ...(origAutoCorrected.proposedBranch !== undefined
            ? {
                proposedBranch:
                  origAutoCorrected.proposedBranch && isSafeBranchName(origAutoCorrected.proposedBranch)
                    ? origAutoCorrected.proposedBranch
                    : origAutoCorrected.proposedBranch
                      ? sanitizeSecrets(origAutoCorrected.proposedBranch)
                      : origAutoCorrected.proposedBranch,
              }
            : {}),
          correctedBranch: isSafeBranchName(origAutoCorrected.correctedBranch)
            ? origAutoCorrected.correctedBranch
            : sanitizeSecrets(origAutoCorrected.correctedBranch),
        }
      : undefined;
    return {
      ...sanitizedRepo,
      key: orig.key,
      ...(SafeAliasSchema.safeParse(orig.alias).success ? { alias: orig.alias } : {}),
      ...(SafeAliasSchema.safeParse(orig.serviceName).success ? { serviceName: orig.serviceName } : {}),
      repoRoot: orig.repoRoot,
      gitUrl: orig.gitUrl ? sanitizeGitUrlCredentials(orig.gitUrl) : orig.gitUrl,
      ...(orig.branch && isSafeBranchName(orig.branch) ? { branch: orig.branch } : {}),
      ...(orig.baseBranch && isSafeBranchName(orig.baseBranch) ? { baseBranch: orig.baseBranch } : {}),
      ...(restoredAutoCorrected ? { reworkAutoCorrected: restoredAutoCorrected } : {}),
      availableLocalBranches: orig.availableLocalBranches.map((b) => (isSafeBranchName(b) ? b : sanitizeSecrets(b))),
      availableRemoteBranches: orig.availableRemoteBranches.map((b) => (isSafeBranchName(b) ? b : sanitizeSecrets(b))),
    };
  });
  const hydratedPlan = WorkspacePlanSchema.parse(sanitizedResult); // 重新过一遍 Schema 确保出参 100% 合法

  const gate = evaluatePlanGate(hydratedPlan, autoCreate); // 计算最终权威门控裁定
  return { plan: hydratedPlan, gate }; // 返回水合方案与门控
} // 结束 hydrateWorkspacePlan
