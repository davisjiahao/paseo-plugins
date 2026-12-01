import assert from "node:assert/strict"; // 引入 Node 严格断言库用于精确校验 Git 终态与结构化返回
import type { ChildProcess } from "node:child_process"; // 改动原因：引入 ChildProcess 类型用于受控子进程事件桩；业务背景：P1-05/P1-06 单测覆盖 5.2s 后未退出阻挡仓锁与终止态 code=0 拒绝；影响范围：tests/git-actions.test.ts
import crypto from "node:crypto"; // 引入加密模块用于独立流式 SHA-256 与 metaFingerprint 对照验证
import { EventEmitter } from "node:events"; // 改动原因：引入 EventEmitter 构造受控子进程事件桩；业务背景：P1-05 验证未收到 exit/close 前绝不提前 settle 释锁；影响范围：tests/git-actions.test.ts
import fsSync from "node:fs"; // 引入同步文件系统接口用于创建流与临时可执行 wrapper 权限
import fs from "node:fs/promises"; // 引入异步文件系统接口管理临时隔离目录与文件夹具
import os from "node:os"; // 引入系统临时目录工具
import path from "node:path"; // 引入路径工具处理跨平台拼接与 realpath 对照
import { performance } from "node:perf_hooks"; // 引入单调高精度时钟用于测量 <300ms watcher 推送延迟
import { PassThrough } from "node:stream"; // 改动原因：引入 PassThrough 构造可控子进程 stdio 流；业务背景：P1-05 受控子进程事件测试；影响范围：tests/git-actions.test.ts
import test from "node:test"; // 引入 Node 内置测试运行器
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server"; // 引入 Paseo 订阅上下文类型供 watcher 测试复用
import { // 引入 Phase 2 新增 Git 写操作引擎、流式哈希与 Amend 探测入口
  DEFAULT_MAX_DIFF_LINES, // 校验与 DiffViewer 对齐的默认行数截断上限 1500
  GIT_PUSH_TIMEOUT_MS, // 校验 Push 默认超时预算 60s
  GIT_WRITE_TIMEOUT_MS, // 校验常规写操作默认超时预算 15s
  computeRepoWorktreeHashes, // 校验批量组合 worktreeHash 与单文件同源
  computeSingleWorktreeHash, // 校验单文件流式组合 worktreeHash
  executeBatchCommit, // 执行跨仓批量提交核心处理器
  executeGitAction, // 执行单仓 8 类 Git 写操作核心处理器
  isManagedGitlinkPath, // 引入受管 gitlink 判定入口
  probeCanAmend, // 探测当前 HEAD 是否允许安全 Amend
  probeUpstreamRef, // 改动原因：引入三态 upstream 探测入口；业务背景：P1-06 直接验证 killed=true 且 code=0 必须返回 error；影响范围：tests/git-actions.test.ts
} from "../server/git-actions"; // 指向 Phase 2 新建服务端写操作模块
import { // 引入 git-engine 只读快照、Diff、严格基准分支与安全路径校验入口
  collectRepoSnapshot, // 采集单仓快照（含 6 个 Phase 2 可选字段）
  computeMetaFingerprint, // 计算 16 位元数据指纹用于跨端刷新对照
  getFileDiff, // 拉取单文件 Diff 与同源 diffHash
  getRepoChanges, // 拉取单仓变更与 Commits 列表
  getWorkspaceSummary, // 拉取工作区摘要（含 metaFingerprint）
  resolveOptionalBaseRef, // 校验严格分支 ref 解析（拒绝纯 tag/裸 SHA）
} from "../server/git-engine"; // 指向 git-engine 模块
import { // 引入底层 Git 执行器、仓锁与脱敏工具
  configureGitExecForTest, // 改动原因：引入测试专用执行器钩子；业务背景：P1-05/P1-06 注入受控子进程事件与短定时窗口；影响范围：tests/git-actions.test.ts
  runGit, // 常规 Git 执行器
  runGitBounded, // 引入有界只读 Git 执行器
  runGitRaw, // 改动原因：引入原始退出码 Git 探测执行器；业务背景：P1-05/P1-06 直接验证 runGitRaw 超时强杀与退出码 0 终止态；影响范围：tests/git-actions.test.ts
  runGitWithStdin, // 支持 Buffer stdin 的 Git 执行器
  sanitizeGitErrorMessage, // 统一错误脱敏函数
  withRepoLock, // 仓级串行互斥锁
} from "../server/git-exec"; // 指向 git-exec 模块
import { MultiRepoWatcherRegistry } from "../server/git-watcher"; // 引入 Watcher 注册中心验证 notifyWorkspace 与 urgentRerun
import { // 引入 Provisioner 元数据双写、回收与类型
  MULTI_REPO_META_FILENAME, // `.multi-repo.json` 镜像文件名常量
  type ProvisionerPaseoApi, // Mock Paseo API 接口
  type ProvisionerWorkspaceHandle, // Mock Workspace Handle 接口
  pruneRepoReviewedHashes, // 回收无改动文件已阅 key
  setBaseBranch, // 切换对比基准分支双写入口
  setFileReviewed, // 切换文件已阅标记双写入口
  writeMetaMirrorFile, // 写入 `.multi-repo.json` 镜像辅助
} from "../server/provisioner"; // 指向 provisioner 模块
import { // 引入共享元数据与摘要类型
  type MultiRepoMeta, // 多仓权威元数据类型
  MultiRepoMetaSchema, // 多仓权威元数据校验 Schema
  type RepoBinding, // 子仓绑定类型
  type WorkspaceSummary, // 工作区摘要类型
} from "../shared/schema"; // 指向 shared/schema 模块

const REAL_GIT_BIN = "/usr/bin/git"; // 固定委托真实 Git 二进制路径，供测试私有 PATH 拦截脚本转发
const repoRootByWorktree = new Map<string, string>(); // 改动原因：记录测试 worktree 规范路径到独立主仓根路径的映射；业务背景：P1-01 接入 verifyWorkspaceOwnership 后，子仓必须是合法注册的 linked worktree；影响范围：initGitRepo / createWorkspaceFixture

/**
 * 构造确定性隔离 Git 环境变量，屏蔽宿主机全局与系统配置，固定作者与 UTC 时区（对齐 04-test-plan.md §3）。
 * 原因：防止开发者本机 gitconfig（如 autocrlf/diff.noprefix/push.followTags）污染集成测试结果。
 * 业务背景：TC-MRP2001-01..19 需在完全可复现的真实 Git 环境中验证。
 * 影响范围：tests/git-actions.test.ts 全部临时仓测试。
 */
function buildIsolatedGitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv { // 返回隔离后的子进程环境变量
  return { // 合并当前环境并覆盖 Git 隔离变量
    ...process.env, // 保留基础系统变量
    TZ: "UTC", // 固定 UTC 时区
    LC_ALL: "C", // 固定 C locale 保证 Git 输出语言稳定
    GIT_CONFIG_NOSYSTEM: "1", // 禁止读取系统级 /etc/gitconfig
    GIT_CONFIG_GLOBAL: "/dev/null", // 禁止读取用户级 ~/.gitconfig
    GIT_AUTHOR_NAME: "MRP QA", // 固定作者名
    GIT_AUTHOR_EMAIL: "qa@example.invalid", // 固定作者邮箱
    GIT_COMMITTER_NAME: "MRP QA", // 固定提交者名
    GIT_COMMITTER_EMAIL: "qa@example.invalid", // 固定提交者邮箱
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", // 固定作者时间戳
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z", // 固定提交者时间戳
    ...(extra ?? {}), // 允许单用例注入私有 PATH 或特殊环境变量
  }; // 结束环境变量构造
} // 结束 buildIsolatedGitEnv

/**
 * 在临时目录下初始化真实 Git 仓库并关闭 autocrlf 与固定 diff.context=3。
 * 原因：复用统一的仓库初始化逻辑，减少测试样板代码并确保各仓初始基线确定。
 * 业务背景：覆盖普通仓、unborn 空仓与多仓场景。
 * 影响范围：tests/git-actions.test.ts。
 */
async function initGitRepo( // 初始化临时真实 Git 工作树（通过同沙箱独立主仓挂载 linked worktree）
  dir: string, // 目标工作树路径
  opts: { branch?: string; files?: Record<string, string | Buffer>; commitMessage?: string; unborn?: boolean } = {}, // 可选初始分支、文件与是否保持 unborn
): Promise<string> { // 返回 realpath 后的规范工作树目录
  const env = buildIsolatedGitEnv(); // 获取隔离 Git 环境变量
  const parentDir = path.dirname(dir); // 改动原因：在同沙箱父目录创建独立主仓；业务背景：P1-01 要求每个测试子仓为源仓库注册的真实 linked worktree；影响范围：tests/git-actions.test.ts 全部夹具
  await fs.mkdir(parentDir, { recursive: true }); // 确保父目录存在
  const originDir = path.join(parentDir, `.origin-${path.basename(dir)}-${crypto.randomUUID().slice(0, 6)}`); // 生成独占隔离主仓目录名避免跨仓串扰
  await fs.mkdir(originDir, { recursive: true }); // 创建独立主仓目录
  await runGit(originDir, ["init", "-b", "__fixture_base__"], { env }); // 在主仓初始化专用基准分支，避免占用测试目标分支名
  await runGit(originDir, ["config", "user.name", "MRP QA"], { env }); // 写入主仓作者名供初始空提交使用
  await runGit(originDir, ["config", "user.email", "qa@example.invalid"], { env }); // 写入主仓作者邮箱
  await runGit(originDir, ["commit", "--allow-empty", "-m", "fixture base"], { env }); // 创建主仓占位提交以便派生 linked worktree
  await runGit(originDir, ["worktree", "add", "--orphan", "-b", opts.branch ?? "main", dir], { env }); // 以 orphan 分支挂载真实 linked worktree（完整兼容 unborn 与独立历史）
  await runGit(dir, ["config", "core.autocrlf", "false"], { env }); // 禁用自动换行转换以保真 CRLF/LF 测试
  await runGit(dir, ["config", "diff.context", "3"], { env }); // 固定 diff 上下文行数为 3
  await runGit(dir, ["config", "user.name", "MRP QA"], { env }); // 写入仓内作者名
  await runGit(dir, ["config", "user.email", "qa@example.invalid"], { env }); // 写入仓内作者邮箱
  const files = opts.files ?? { "foo.ts": "export const a = 1;\n", "keep.txt": "keep\n" }; // 默认构造 DATA-01 基线文件
  for (const [rel, content] of Object.entries(files)) { // 逐一写入初始文件
    const full = path.join(dir, rel); // 计算目标文件绝对路径
    await fs.mkdir(path.dirname(full), { recursive: true }); // 确保上级目录存在
    await fs.writeFile(full, content); // 写入原始文本或 Buffer
  } // 结束文件写入循环
  if (!opts.unborn) { // 非 unborn 仓执行初始提交
    await runGit(dir, ["add", "-A"], { env }); // 暂存初始文件
    await runGit(dir, ["commit", "-m", opts.commitMessage ?? "initial commit"], { env }); // 生成初始 HEAD 提交
  } // 结束初始提交分支
  const realWt = await fs.realpath(dir); // 返回规范化物理工作树路径（消除 macOS /var -> /private/var 偏差）
  const realOrigin = await fs.realpath(originDir); // 规范化独立主仓根路径
  repoRootByWorktree.set(realWt, realOrigin); // 登记 worktree -> repoRoot 映射供 createWorkspaceFixture 自动装配
  return realWt; // 返回规范化工作树目录
} // 结束 initGitRepo

/**
 * 独立计算文件完整流式 SHA-256（作为 TC-13 大文件与二进制对照真值）。
 */
async function independentSha256File(filePath: string): Promise<string> { // 流式计算文件原始字节 SHA-256
  return new Promise((resolve, reject) => { // 封装流事件为 Promise
    const hash = crypto.createHash("sha256"); // 初始化 SHA-256 摘要器
    const stream = fsSync.createReadStream(filePath, { highWaterMark: 64 * 1024 }); // 以 64KB 恒定缓冲读取
    stream.on("data", (chunk) => hash.update(chunk)); // 增量更新摘要
    stream.on("error", reject); // 传递读取异常
    stream.on("end", () => resolve(hash.digest("hex"))); // 读完返回 hex 摘要
  }); // 结束 Promise 封装
} // 结束 independentSha256File

interface MockPaseoController { // 定义测试用 Mock ProvisionerPaseoApi 控制句柄
  api: ProvisionerPaseoApi; // 传入被测函数的标准 API
  getMeta: (workspaceId: string) => MultiRepoMeta; // 读取当前持久化的深拷贝元数据
  setMetaDirect: (workspaceId: string, meta: MultiRepoMeta) => void; // 测试侧直接替换元数据（模拟外部更新）
  setDirectoryDirect: (workspaceId: string, directory: string | null) => void; // 覆写宿主工作区目录绑定
  writeCount: number; // 记录 setMetadata 写入调用次数
  setWriteHook: (hook: ((workspaceId: string, patch: Record<string, unknown>, callIndex: number) => Promise<void>) | null) => void; // 注入 setMetadata 屏障或故障
  setRefreshHook: ( // 改动原因：支持注入 refresh() 自定义行为（抛错、返回空、缺目录或真实 workspaceDirectory 快照）；业务背景：P1-01 回归单测覆盖 refresh 失败/缺字段及批量后仓锁内绑定失效；影响范围：createMockPaseo
    hook: ((workspaceId: string, callIndex: number, defaultRefresh: () => Promise<{ workspaceDirectory?: string | null; directory?: string | null; metadata?: Record<string, unknown> | null } | null>) => Promise<{ workspaceDirectory?: string | null; directory?: string | null; metadata?: Record<string, unknown> | null } | null>) | null,
  ) => void; // 结束 setRefreshHook 签名
} // 结束 MockPaseoController 定义

/**
 * 构造符合 MOCK-MRP2001-01 合同的内存 ProvisionerPaseoApi（深拷贝返回、精确校验工作区、支持写屏障与故障注入）。
 */
function createMockPaseo(initialWorkspaces: Record<string, MultiRepoMeta>): MockPaseoController { // 创建内存 Mock Paseo 实例
  const store = new Map<string, MultiRepoMeta>(); // 内存存储各工作区元数据
  const dirOverrides = new Map<string, string | null>(); // 记录单测显式覆写的宿主 directory
  for (const [id, meta] of Object.entries(initialWorkspaces)) { // 深拷贝装载初始工作区
    store.set(id, structuredClone(meta)); // 避免引用共享污染
  } // 结束初始装载
  let writeHook: ((workspaceId: string, patch: Record<string, unknown>, callIndex: number) => Promise<void>) | null = null; // 可选写入钩子
  let refreshHook: ((workspaceId: string, callIndex: number, defaultRefresh: () => Promise<{ workspaceDirectory?: string | null; directory?: string | null; metadata?: Record<string, unknown> | null } | null>) => Promise<{ workspaceDirectory?: string | null; directory?: string | null; metadata?: Record<string, unknown> | null } | null>) | null = null; // 可选刷新钩子（支持 workspaceDirectory 与 directory，用于 P1-01-R2/R3 回归）
  let refreshCallCount = 0; // 记录 refresh 调用次数供单测精确在特定时机触发失效
  const controller: MockPaseoController = { // 组装控制对象
    writeCount: 0, // 初始化写入计数为 0
    getMeta(workspaceId: string): MultiRepoMeta { // 返回当前存储的深拷贝快照
      const found = store.get(workspaceId); // 查找工作区
      if (!found) throw new Error(`Mock workspace not found: ${workspaceId}`); // 未命中时显式报错
      return structuredClone(found); // 返回深拷贝防止外部篡改
    }, // 结束 getMeta
    setMetaDirect(workspaceId: string, meta: MultiRepoMeta): void { // 直接覆写内存元数据
      store.set(workspaceId, structuredClone(meta)); // 深拷贝写入
    }, // 结束 setMetaDirect
    setDirectoryDirect(workspaceId: string, directory: string | null): void { // 暴露宿主目录覆写接口
      dirOverrides.set(workspaceId, directory); // 记录覆写的宿主目录值（含 null）
    }, // 结束 setDirectoryDirect
    setWriteHook(hook): void { // 安装或清除 setMetadata 拦截钩子
      writeHook = hook; // 更新钩子引用
    }, // 结束 setWriteHook
    setRefreshHook(hook): void { // 安装或清除 refresh 拦截钩子（P1-01）
      refreshHook = hook; // 更新钩子引用
      refreshCallCount = 0; // 重置调用序号便于精准定时注入
    }, // 结束 setRefreshHook
    api: { // 实现 ProvisionerPaseoApi 契约
      workspaces: { // 工作区操作集合
        async create() { // 本测试集不触发 create，防意外调用
          throw new Error("Unexpected workspaces.create call in git-actions test"); // 拒绝未预期调用
        }, // 结束 create
        ref(workspaceId: string): ProvisionerWorkspaceHandle { // 返回指定工作区句柄
          const readLatest = () => store.get(workspaceId); // 读取最新快照辅助
          const readDirectory = () => (dirOverrides.has(workspaceId) ? dirOverrides.get(workspaceId)! : (readLatest()?.rootDir ?? null)); // 优先返回覆写目录否则回退最新 rootDir
          return { // 构造标准句柄
            id: workspaceId, // 工作区 ID
            directory: readDirectory(), // 聚合根目录
            metadata: readLatest() ? { multiRepo: structuredClone(readLatest()!) } : null, // 返回深拷贝 metadata
            async refresh() { // 模拟刷新读取最新权威 metadata 与宿主目录绑定
              const callIndex = ++refreshCallCount; // 递增刷新序号
              const defaultRefresh = async () => { // 默认刷新实现
                const latest = readLatest(); // 读取当前最新快照
                return latest ? { directory: readDirectory(), metadata: { multiRepo: structuredClone(latest) } } : null; // 返回最新目录与深拷贝 metadata
              }; // 结束默认刷新实现
              if (refreshHook) { // 若安装了单测钩子则委托钩子裁定（用于故障/空返回/锁内失效注入）
                return refreshHook(workspaceId, callIndex, defaultRefresh); // 执行注入钩子
              } // 结束钩子检查
              return defaultRefresh(); // 常规路径返回最新快照
            }, // 结束 refresh
            async setMetadata(patch: Record<string, unknown>) { // 模拟持久化写入 metadata
              const current = readLatest(); // 核验目标工作区存在
              if (!current) throw new Error(`Workspace ${workspaceId} not found`); // 拒绝未知工作区
              for (const k of Object.keys(patch)) { // 校验仅允许写入 multiRepo 键（MOCK-01）
                if (k !== "multiRepo") throw new Error(`Unexpected metadata key: ${k}`); // 拒绝越界 key
              } // 结束 key 校验
              const callIndex = ++controller.writeCount; // 递增写入计数
              if (writeHook) { // 若安装屏障或故障钩子则先执行
                await writeHook(workspaceId, patch, callIndex); // 触发注入钩子
              } // 结束钩子触发
              if (patch.multiRepo) { // 解析并持久化新元数据
                store.set(workspaceId, structuredClone(MultiRepoMetaSchema.parse(patch.multiRepo))); // 强校 Schema 后落内存
              } // 结束落盘
            }, // 结束 setMetadata
          }; // 结束句柄返回
        }, // 结束 ref
      }, // 结束 workspaces
    }, // 结束 api
  }; // 结束 controller 组装
  return controller; // 返回控制器
} // 结束 createMockPaseo

/**
 * 辅助构造单仓或多仓 MultiRepoMeta 并同步写入 `.multi-repo.json` 镜像文件。
 */
async function createWorkspaceFixture( // 构造标准工作区夹具与镜像文件
  sandbox: string, // 临时沙箱根目录
  reposInput: Array<{ id: string; alias: string; worktreePath: string; repoRoot?: string; baseBranch?: string; branch?: string }>, // 子仓列表定义
): Promise<{ rootDir: string; meta: MultiRepoMeta }> { // 返回聚合根目录与元数据
  await fs.mkdir(sandbox, { recursive: true }); // 改动原因：直接使用沙箱目录作为聚合根目录；业务背景：P1-01 要求子仓 worktreePath 严格落在 meta.rootDir 内；影响范围：createWorkspaceFixture
  const realRoot = await fs.realpath(sandbox); // 规范化聚合根目录以对齐 verifyWorkspaceOwnership 的 realpath 校验
  const repos: RepoBinding[] = reposInput.map((r) => ({ // 转换为合法 RepoBinding 数组
    id: r.id, // 子仓 ID
    projectId: `proj-${r.id}`, // 虚拟项目 ID
    alias: r.alias, // 子仓别名
    repoRoot: r.repoRoot ?? repoRootByWorktree.get(r.worktreePath) ?? r.worktreePath, // 改动原因：自动从映射表填入独立主仓根；业务背景：P1-01 使既有 19 项单测自动通过 git worktree list 所有权校验；影响范围：createWorkspaceFixture
    worktreePath: r.worktreePath, // worktree 路径
    baseBranch: r.baseBranch ?? "main", // 默认对比基准分支
    branch: r.branch ?? "main", // 当前工作树分支
  })); // 结束 RepoBinding 构造
  const meta = MultiRepoMetaSchema.parse({ // 经 Schema 校验构造权威元数据
    version: 1, // 固定版本 1
    kind: "multi-repo", // 固定多仓类型
    slug: "mrp-ws", // 合法 slug
    rootDir: realRoot, // 聚合根目录
    repos, // 子仓列表
  }); // 结束 meta 构造
  await writeMetaMirrorFile(realRoot, meta); // 写出初始 `.multi-repo.json` 镜像
  return { rootDir: realRoot, meta }; // 返回夹具信息
} // 结束 createWorkspaceFixture

/**
 * 构造测试私有 PATH 下的 Git 包装脚本（MOCK-MRP2001-05），仅拦截指定条件，其余直接转发真实 Git。
 */
async function createGitWrapperDir( // 生成临时 bin 目录与可执行 `git` 拦截脚本
  sandbox: string, // 临时沙箱根目录
  scriptBody: string, // 拦截逻辑 shell 片段（可执行前记录日志或模拟退出码）
): Promise<{ binDir: string; logFile: string; env: NodeJS.ProcessEnv }> { // 返回 bin 目录、日志路径与合并后的隔离 env
  const binDir = path.join(sandbox, `git-wrapper-${crypto.randomUUID().slice(0, 8)}`); // 独占包装脚本目录
  const logFile = path.join(binDir, "argv.log"); // 调用参数记录文件路径
  await fs.mkdir(binDir, { recursive: true }); // 创建目录
  const gitScript = path.join(binDir, "git"); // 包装脚本路径
  const content = [ // 组装 POSIX sh 包装脚本
    "#!/bin/sh", // 指定 POSIX sh 解释器
    `LOG_FILE="${logFile}"`, // 注入日志文件路径
    `REAL_GIT="${REAL_GIT_BIN}"`, // 注入真实 git 二进制路径
    scriptBody, // 拼接调用方定制拦截逻辑
    'exec "$REAL_GIT" "$@"', // 未命中拦截条件时原样转发给真实 Git
    "", // 保留尾随换行
  ].join("\n"); // 拼接完整脚本
  await fs.writeFile(gitScript, content, "utf8"); // 写入脚本内容
  fsSync.chmodSync(gitScript, 0o755); // 赋予可执行权限
  const env = buildIsolatedGitEnv({ // 构造将私有 binDir 置顶的隔离 env
    PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`, // 优先命中测试包装脚本
  }); // 结束 env 构造
  return { binDir, logFile, env }; // 返回包装环境
} // 结束 createGitWrapperDir

test("TC-MRP2001-01: 文件级 Stage/Unstage 幂等、tracked 删除与 unborn 仓边界", async (t) => { // 覆盖 AC-01 文件级暂存与取消暂存全场景
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc01-")); // 创建独占临时沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 用例结束强制清理临时目录

  const env = buildIsolatedGitEnv(); // 隔离 Git 环境变量
  const repoA = await initGitRepo(path.join(sandbox, "repo-a")); // 初始化普通仓库 A
  const repoUnborn = await initGitRepo(path.join(sandbox, "repo-unborn"), { unborn: true, files: { "init.txt": "hello\n" } }); // 初始化 unborn 空仓
  const { meta } = await createWorkspaceFixture(sandbox, [ // 组装工作区元数据
    { id: "repo-a", alias: "api", worktreePath: repoA }, // 绑定普通仓
    { id: "repo-unborn", alias: "empty", worktreePath: repoUnborn }, // 绑定 unborn 空仓
  ]); // 结束工作区构造
  const mock = createMockPaseo({ "ws-1": meta }); // 创建内存 Mock Paseo

  await fs.writeFile(path.join(repoA, "foo.ts"), "export const a = 1;\napi changed\n", "utf8"); // 修改 tracked 文件 foo.ts
  await fs.writeFile(path.join(repoA, "new.txt"), "new\n", "utf8"); // 创建 untracked 文件 new.txt

  // Stage tracked 与 untracked 文件，并验证重复 Stage 幂等
  const r1 = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "repo-a", action: "stageFile", path: "foo.ts" }, { env }); // Stage foo.ts
  assert.equal(r1.ok, true); // 断言 Stage 成功
  const r1Dup = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "repo-a", action: "stageFile", path: "foo.ts" }, { env }); // 重复 Stage foo.ts
  assert.equal(r1Dup.ok, true); // 断言重复 Stage 幂等成功
  const r2 = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "repo-a", action: "stageFile", path: "new.txt" }, { env }); // Stage untracked new.txt
  assert.equal(r2.ok, true); // 断言 Stage untracked 成功

  const porcelainStaged = await runGit(repoA, ["status", "--porcelain=v1"], { env }); // 检查真实 porcelain 状态
  assert.match(porcelainStaged, /^M  foo\.ts$/m); // 确认 foo.ts 已进入索引 M
  assert.match(porcelainStaged, /^A  new\.txt$/m); // 确认 new.txt 已进入索引 A

  // Unstage 两者并确认工作树字节不变
  const fooBefore = await fs.readFile(path.join(repoA, "foo.ts")); // 记录 Unstage 前字节
  const newBefore = await fs.readFile(path.join(repoA, "new.txt")); // 记录 Unstage 前字节
  assert.equal((await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "repo-a", action: "unstageFile", path: "foo.ts" }, { env })).ok, true); // Unstage foo.ts
  assert.equal((await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "repo-a", action: "unstageFile", path: "new.txt" }, { env })).ok, true); // Unstage new.txt
  const porcelainUnstaged = await runGit(repoA, ["status", "--porcelain=v1"], { env }); // 检查 Unstage 后状态
  assert.match(porcelainUnstaged, /^ M foo\.ts$/m); // foo.ts 回到工作树 M
  assert.match(porcelainUnstaged, /^\?\? new\.txt$/m); // new.txt 回到未跟踪 ??
  assert.deepEqual(await fs.readFile(path.join(repoA, "foo.ts")), fooBefore); // 校验 foo.ts 字节原样保留
  assert.deepEqual(await fs.readFile(path.join(repoA, "new.txt")), newBefore); // 校验 new.txt 字节原样保留

  // 已追踪文件删除的 Stage 与 Unstage
  await fs.unlink(path.join(repoA, "keep.txt")); // 删除已追踪文件 keep.txt
  assert.equal((await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "repo-a", action: "stageFile", path: "keep.txt" }, { env })).ok, true); // Stage 删除操作
  assert.match(await runGit(repoA, ["status", "--porcelain=v1"], { env }), /^D  keep\.txt$/m); // 确认索引记录 D
  assert.equal((await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "repo-a", action: "unstageFile", path: "keep.txt" }, { env })).ok, true); // Unstage 删除操作
  assert.match(await runGit(repoA, ["status", "--porcelain=v1"], { env }), /^ D keep\.txt$/m); // 确认回到工作树删除态

  // Unborn 空仓先 Stage 再 Unstage：仅移除索引条目并保留工作树未跟踪文件
  assert.equal((await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "repo-unborn", action: "stageFile", path: "init.txt" }, { env })).ok, true); // Stage unborn 文件
  assert.match(await runGit(repoUnborn, ["status", "--porcelain=v1"], { env }), /^A  init\.txt$/m); // 索引中应为 A
  assert.equal((await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "repo-unborn", action: "unstageFile", path: "init.txt" }, { env })).ok, true); // Unstage unborn 文件（走 rm --cached）
  assert.match(await runGit(repoUnborn, ["status", "--porcelain=v1"], { env }), /^\?\? init\.txt$/m); // 回到 ?? 未跟踪状态
  assert.equal(await fs.readFile(path.join(repoUnborn, "init.txt"), "utf8"), "hello\n"); // 工作树文件内容完好保留
}); // 结束 TC-MRP2001-01

test("TC-MRP2001-02: Hunk 级 Stage/Unstage/Discard 保真 CRLF、空行上下文、无尾换行且免疫 noprefix/ext-diff", async (t) => { // 覆盖 AC-02 字节级精准 Hunk 写操作
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc02-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const makeLines = (eol: string, trailingNewline: boolean) => { // 构造 40 行基础文件（第 5/35 行留空作空行上下文）
    const arr = Array.from({ length: 40 }, (_, idx) => { // 生成 L01..L40
      const n = idx + 1; // 1-based 行号
      if (n === 5 || n === 35) return ""; // 空行作为上下文行
      return `L${String(n).padStart(2, "0")}`; // 普通文本行
    }); // 结束数组构造
    return arr.join(eol) + (trailingNewline ? eol : ""); // 按参数拼接行尾与末行换行
  }; // 结束构造器

  const extDiffHitFile = path.join(sandbox, "ext-diff-hit.txt"); // 记录 diff.external 是否被意外调用的哨兵文件
  const extDiffScript = path.join(sandbox, "fake-ext-diff.sh"); // 伪造外部 diff 程序
  await fs.writeFile(extDiffScript, `#!/bin/sh\necho hit >> "${extDiffHitFile}"\nexit 0\n`, "utf8"); // 写出脚本
  fsSync.chmodSync(extDiffScript, 0o755); // 赋予执行权限

  const variants = [ // 覆盖普通 LF、CRLF 与无尾换行 3 组变体
    { name: "lf", file: "lf.txt", eol: "\n", trailing: true, modLast: false }, // 变体 1：普通 LF + 空行上下文
    { name: "crlf", file: "crlf.txt", eol: "\r\n", trailing: true, modLast: false }, // 变体 2：CRLF 保真
    { name: "noeol", file: "noeol.txt", eol: "\n", trailing: false, modLast: true }, // 变体 3：无尾换行修改第 40 行
  ] as const; // 固定变体元组

  const initFiles: Record<string, string> = {}; // 收集 3 组初始文件
  for (const v of variants) { // 写入各变体基线
    initFiles[v.file] = makeLines(v.eol, v.trailing); // 生成基线内容
  } // 结束基线收集

  const repo = await initGitRepo(path.join(sandbox, "repo"), { files: initFiles }); // 初始化仓库
  // 配置恶意 diff.noprefix=true 与 diff.external 验证服务端强制隔离
  await runGit(repo, ["config", "diff.noprefix", "true"], { env }); // 启用 noprefix 干扰配置
  await runGit(repo, ["config", "diff.external", extDiffScript], { env }); // 启用外部 diff 干扰配置

  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo }]); // 创建工作区夹具
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock Paseo

  for (const v of variants) { // 逐变体测试 Hunk 0 Stage -> Unstage -> Discard
    const baseLines = makeLines(v.eol, v.trailing).split(v.eol); // 拆分基线行
    const editedLines = [...baseLines]; // 拷贝基线行
    editedLines[5] = "changed-06"; // 修改第 6 行（制造 Hunk 0，含第 5 行空上下文）
    editedLines[v.modLast ? 39 : 35] = v.modLast ? "changed-40" : "changed-36"; // 修改第 36 或 40 行（制造 Hunk 1）
    const editedContent = editedLines.join(v.eol) + (v.trailing ? v.eol : ""); // 拼装完整工作树内容
    await fs.writeFile(path.join(repo, v.file), editedContent, "utf8"); // 写入磁盘

    const unstagedDiff = await getFileDiff(mock.api, { workspaceId: "ws-1", repoId: "r1", path: v.file, scope: "unstaged" }); // 读取 unstaged Diff
    assert.equal(unstagedDiff.hunks.length, 2, `${v.name} 应包含 2 个独立 Hunk`); // 断言 2 个 Hunk
    const targetHunkIndex = v.modLast ? 1 : 0; // 无尾换行变体直接验证末尾 Hunk（含 \ No newline at end of file）

    // 1. Stage 目标 Hunk
    const stageRes = await executeGitAction(
      mock.api,
      { workspaceId: "ws-1", repoId: "r1", action: "stageHunk", path: v.file, hunkIndex: targetHunkIndex, expectedDiffHash: unstagedDiff.diffHash },
      { env },
    ); // 执行 Hunk Stage
    assert.equal(stageRes.ok, true, `${v.name} stageHunk 失败: ${stageRes.error}`); // 断言成功

    const indexAfterStage = await runGit(repo, ["show", `:${v.file}`], { env }); // 读取暂存区 blob 内容
    if (v.modLast) { // 验证仅第 40 行进入索引，第 6 行保持原值且仍无尾换行
      assert.ok(indexAfterStage.includes("changed-40"), "末行 Hunk 应进入暂存区"); // 断言目标 Hunk 已暂存
      assert.equal(indexAfterStage.includes("changed-06"), false, "未选 Hunk 0 不得进入暂存区"); // 断言未选 Hunk 未污染
      assert.equal(indexAfterStage.endsWith("\n"), false, "无尾换行特性必须完整保留"); // 断言无尾换行保真
    } else { // 验证仅第 6 行进入索引，第 36 行保持原值且行尾风格保真
      assert.ok(indexAfterStage.includes("changed-06"), "Hunk 0 应进入暂存区"); // 断言目标 Hunk 已暂存
      assert.equal(indexAfterStage.includes("changed-36"), false, "未选 Hunk 1 不得进入暂存区"); // 断言未选 Hunk 未污染
      if (v.eol === "\r\n") { // 验证 CRLF 未被损坏
        assert.ok(indexAfterStage.includes("changed-06\r\n"), "CRLF 换行符必须原样保真"); // 断言 CRLF 保真
      } // 结束 CRLF 校验
    } // 结束 Stage 索引校验

    // 2. 从 staged Diff 执行 Unstage Hunk 0
    const stagedDiff = await getFileDiff(mock.api, { workspaceId: "ws-1", repoId: "r1", path: v.file, scope: "staged" }); // 读取 staged Diff
    assert.equal(stagedDiff.hunks.length, 1); // 此时暂存区仅 1 个 Hunk
    const unstageRes = await executeGitAction(
      mock.api,
      { workspaceId: "ws-1", repoId: "r1", action: "unstageHunk", path: v.file, hunkIndex: 0, expectedDiffHash: stagedDiff.diffHash },
      { env },
    ); // 执行 Hunk Unstage
    assert.equal(unstageRes.ok, true, `${v.name} unstageHunk 失败: ${unstageRes.error}`); // 断言成功
    const indexAfterUnstage = await runGit(repo, ["show", `:${v.file}`], { env }); // 校验索引已完全回到 HEAD
    assert.equal(indexAfterUnstage, makeLines(v.eol, v.trailing), `${v.name} Unstage 后索引应回到基线`); // 校验索引字节完全还原

    // 3. Discard 目标 Hunk，确认另一 Hunk 完整保留在工作树
    const unstagedDiff2 = await getFileDiff(mock.api, { workspaceId: "ws-1", repoId: "r1", path: v.file, scope: "unstaged" }); // 重新获取 unstaged Diff
    const discardRes = await executeGitAction(
      mock.api,
      { workspaceId: "ws-1", repoId: "r1", action: "discardHunk", path: v.file, hunkIndex: targetHunkIndex, expectedDiffHash: unstagedDiff2.diffHash },
      { env },
    ); // 执行 Hunk Discard
    assert.equal(discardRes.ok, true, `${v.name} discardHunk 失败: ${discardRes.error}`); // 断言成功
    const diskAfterDiscard = await fs.readFile(path.join(repo, v.file), "utf8"); // 读取磁盘结果
    if (v.modLast) { // 验证仅第 40 行被还原，第 6 行仍保留
      assert.equal(diskAfterDiscard.includes("changed-40"), false); // 目标 Hunk 已还原
      assert.ok(diskAfterDiscard.includes("changed-06")); // 另一 Hunk 保留
      assert.equal(diskAfterDiscard.endsWith("\n"), false); // 无尾换行保真
    } else { // 验证仅第 6 行被还原，第 36 行仍保留
      assert.equal(diskAfterDiscard.includes("changed-06"), false); // 目标 Hunk 已还原
      assert.ok(diskAfterDiscard.includes("changed-36")); // 另一 Hunk 保留
      if (v.eol === "\r\n") { // 验证 CRLF 依然保真
        assert.ok(diskAfterDiscard.includes("changed-36\r\n")); // 断言 CRLF 保真
      } // 结束 CRLF 校验
    } // 结束 Discard 校验
  } // 结束变体循环

  // 验证 diff.external 命中 0 次
  await assert.rejects(() => fs.access(extDiffHitFile), "diff.external 绝不应被触发"); // 确认哨兵文件不存在
}); // 结束 TC-MRP2001-02

test("TC-MRP2001-03: 过期 expectedDiffHash 与越界 hunkIndex 均返回 HUNK_STALE 且重读后成功", async (t) => { // 覆盖 AC-02 防过期校验
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc03-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const repo = await initGitRepo(path.join(sandbox, "repo"), { files: { "a.txt": "line1\nline2\nline3\n" } }); // 初始化仓
  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo }]); // 创建工作区
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock Paseo

  await fs.writeFile(path.join(repo, "a.txt"), "line1-v1\nline2\nline3\n", "utf8"); // 首次工作区修改
  const staleDiff = await getFileDiff(mock.api, { workspaceId: "ws-1", repoId: "r1", path: "a.txt", scope: "unstaged" }); // 获取旧 hash

  // 外部编辑覆盖工作树使旧 hash 过期
  await fs.writeFile(path.join(repo, "a.txt"), "line1-v2\nline2\nline3\n", "utf8"); // 外部修改文件
  for (const action of ["stageHunk", "discardHunk"] as const) { // 用旧 hash 调用 unstaged 写动作均报 HUNK_STALE
    const res = await executeGitAction(
      mock.api,
      { workspaceId: "ws-1", repoId: "r1", action, path: "a.txt", hunkIndex: 0, expectedDiffHash: staleDiff.diffHash },
      { env },
    ); // 执行过期请求
    assert.equal(res.ok, false); // 断言被拒
    assert.equal(res.code, "HUNK_STALE"); // 断言错误码为 HUNK_STALE
  } // 结束 unstaged 过期校验

  // 正确 hash 但 hunkIndex=99 越界同样返回 HUNK_STALE
  const freshDiff = await getFileDiff(mock.api, { workspaceId: "ws-1", repoId: "r1", path: "a.txt", scope: "unstaged" }); // 读取新 hash
  const oobRes = await executeGitAction(
    mock.api,
    { workspaceId: "ws-1", repoId: "r1", action: "stageHunk", path: "a.txt", hunkIndex: 99, expectedDiffHash: freshDiff.diffHash },
    { env },
  ); // 发送越界下标
  assert.equal(oobRes.ok, false); // 断言被拒
  assert.equal(oobRes.code, "HUNK_STALE"); // 断言错误码为 HUNK_STALE
  assert.equal(await fs.readFile(path.join(repo, "a.txt"), "utf8"), "line1-v2\nline2\nline3\n"); // 确认外部编辑基线未受损

  // 使用新 hash + 合法下标重试成功，再验证 staged 侧过期 hash 拒绝
  const retryOk = await executeGitAction(
    mock.api,
    { workspaceId: "ws-1", repoId: "r1", action: "stageHunk", path: "a.txt", hunkIndex: 0, expectedDiffHash: freshDiff.diffHash },
    { env },
  ); // 用新 hash 重试 Stage
  assert.equal(retryOk.ok, true); // 断言重试成功

  const stagedOldDiff = await getFileDiff(mock.api, { workspaceId: "ws-1", repoId: "r1", path: "a.txt", scope: "staged" }); // 取 staged 旧 hash
  await fs.writeFile(path.join(repo, "a.txt"), "line1-v3\nline2\nline3\n", "utf8"); // 修改文件
  await runGit(repo, ["add", "a.txt"], { env }); // 外部更新索引使 staged 旧 hash 过期
  const stagedStaleRes = await executeGitAction(
    mock.api,
    { workspaceId: "ws-1", repoId: "r1", action: "unstageHunk", path: "a.txt", hunkIndex: 0, expectedDiffHash: stagedOldDiff.diffHash },
    { env },
  ); // 用旧 hash 尝试 unstageHunk
  assert.equal(stagedStaleRes.ok, false); // 断言被拒
  assert.equal(stagedStaleRes.code, "HUNK_STALE"); // 断言错误码为 HUNK_STALE
}); // 结束 TC-MRP2001-03

test("TC-MRP2001-04: Hunk 资格前置优先于越界（纯 rename 含 status.renames=false、纯 chmod、超行、超 512KB、二进制）", async (t) => { // 覆盖 AC-02 与 P1-06
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc04-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const wrapper = await createGitWrapperDir(sandbox, 'echo "$*" >> "$LOG_FILE"'); // 记录全部 git 调用用于断言 apply 0 次
  const env = wrapper.env; // 使用带日志记录的隔离 env
  const repo = await initGitRepo(path.join(sandbox, "repo"), { // 初始化含多种测试样本的仓库
    files: {
      "old-rename.txt": "pure rename content\nline 2\n", // ① 纯 rename 源文件
      "chmod.sh": "#!/bin/sh\necho hi\n", // ② 纯 chmod 文件
      "many-lines.txt": "base\n", // ③ 超 1500 行但 <=512KB 文件
      "over-bytes.txt": "base\n", // ④ 超 512KB 但行数 <=1500 文件
      "bin.dat": Buffer.from([0x00, 0x01, 0x02, 0x03]), // ⑤ 含 NUL 二进制文件
      "normal.txt": "one\ntwo\n", // ⑥ 合法可见文本文件（验证越界报 HUNK_STALE）
    }, // 结束初始文件
  }); // 结束初始化

  // 设置 status.renames=false 验证服务端显式覆盖 -c status.renames=true
  await runGit(repo, ["config", "status.renames", "false"], { env }); // 在仓内关闭默认 rename 检测
  await runGit(repo, ["mv", "old-rename.txt", "new-rename.txt"], { env }); // 制造暂存的纯 100% rename
  const statusWithoutOverride = await runGit(repo, ["status", "--porcelain=v1"], { env }); // 确认不带覆盖时 Git 报 D+A
  assert.match(statusWithoutOverride, /^D  old-rename\.txt$/m); // 确认无覆盖参数看不到 R
  assert.match(statusWithoutOverride, /^A  new-rename\.txt$/m); // 确认无覆盖参数报 A

  fsSync.chmodSync(path.join(repo, "chmod.sh"), 0o755); // ② 仅修改文件可执行位（纯 chmod）
  await fs.writeFile(path.join(repo, "many-lines.txt"), Array.from({ length: DEFAULT_MAX_DIFF_LINES + 50 }, (_, i) => `l${i}`).join("\n") + "\n", "utf8"); // ③ 1550 行 <512KB
  await fs.writeFile(path.join(repo, "over-bytes.txt"), `${"A".repeat(600 * 1024)}\n`, "utf8"); // ④ 1 行 >512KB
  await fs.writeFile(path.join(repo, "bin.dat"), Buffer.from([0x00, 0xff, 0x00, 0xaa])); // ⑤ 二进制修改
  await fs.writeFile(path.join(repo, "normal.txt"), "one-edited\ntwo\n", "utf8"); // ⑥ 正常文本修改

  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo }]); // 创建工作区
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock Paseo

  await fs.writeFile(wrapper.logFile, "", "utf8"); // 清空前期准备日志，开始统计被测调用的 git apply 次数

  // ① 纯 rename（即使传越界 hunkIndex=99 与伪 hash 也必须优先返回 BINARY_OR_TRUNCATED）
  const renameRes = await executeGitAction(
    mock.api,
    { workspaceId: "ws-1", repoId: "r1", action: "unstageHunk", path: "new-rename.txt", hunkIndex: 99, expectedDiffHash: "deadbeef" },
    { env },
  ); // 请求纯 rename unstageHunk
  assert.equal(renameRes.ok, false); // 断言被拒
  assert.equal(renameRes.code, "BINARY_OR_TRUNCATED"); // 断言资格检查优先返回 BINARY_OR_TRUNCATED

  // ② 纯 chmod
  const chmodRes = await executeGitAction(
    mock.api,
    { workspaceId: "ws-1", repoId: "r1", action: "stageHunk", path: "chmod.sh", hunkIndex: 99, expectedDiffHash: "deadbeef" },
    { env },
  ); // 请求纯 chmod stageHunk
  assert.equal(chmodRes.ok, false); // 断言被拒
  assert.equal(chmodRes.code, "BINARY_OR_TRUNCATED"); // 断言返回 BINARY_OR_TRUNCATED

  // ③ 超 1500 行但 <=512KB
  const manyLinesRes = await executeGitAction(
    mock.api,
    { workspaceId: "ws-1", repoId: "r1", action: "stageHunk", path: "many-lines.txt", hunkIndex: 99, expectedDiffHash: "deadbeef" },
    { env },
  ); // 请求超行截断文件 stageHunk
  assert.equal(manyLinesRes.ok, false); // 断言被拒
  assert.equal(manyLinesRes.code, "BINARY_OR_TRUNCATED"); // 断言返回 BINARY_OR_TRUNCATED

  // ④ 超 512KB 字节截断但行数 <=1500
  const overBytesRes = await executeGitAction(
    mock.api,
    { workspaceId: "ws-1", repoId: "r1", action: "stageHunk", path: "over-bytes.txt", hunkIndex: 99, expectedDiffHash: "deadbeef" },
    { env },
  ); // 请求超字节截断文件 stageHunk
  assert.equal(overBytesRes.ok, false); // 断言被拒
  assert.equal(overBytesRes.code, "BINARY_OR_TRUNCATED"); // 断言返回 BINARY_OR_TRUNCATED

  // ⑤ 含 NUL 二进制文件
  const binRes = await executeGitAction(
    mock.api,
    { workspaceId: "ws-1", repoId: "r1", action: "stageHunk", path: "bin.dat", hunkIndex: 0, expectedDiffHash: "deadbeef" },
    { env },
  ); // 请求二进制文件 stageHunk
  assert.equal(binRes.ok, false); // 断言被拒
  assert.equal(binRes.code, "BINARY_OR_TRUNCATED"); // 断言返回 BINARY_OR_TRUNCATED

  // ⑥ 合法可见文本 + 正确 hash + hunkIndex === hunks.length 应返回 HUNK_STALE
  const normalDiff = await getFileDiff(mock.api, { workspaceId: "ws-1", repoId: "r1", path: "normal.txt", scope: "unstaged" }); // 读取合法 Diff
  const normalOobRes = await executeGitAction(
    mock.api,
    { workspaceId: "ws-1", repoId: "r1", action: "stageHunk", path: "normal.txt", hunkIndex: normalDiff.hunks.length, expectedDiffHash: normalDiff.diffHash },
    { env },
  ); // 使用恰好越界的 hunkIndex
  assert.equal(normalOobRes.ok, false); // 断言被拒
  assert.equal(normalOobRes.code, "HUNK_STALE"); // 断言返回 HUNK_STALE

  // 验证上述全部拒绝路径调用 git apply（含 --check）次数为 0
  const loggedCalls = await fs.readFile(wrapper.logFile, "utf8"); // 读取调用日志
  assert.equal(/\bapply\b/.test(loggedCalls), false, `全部拒绝组不得调用 git apply，实际日志:\n${loggedCalls}`); // 断言 apply 0 次

  // 验证文件级 Unstage（纯 rename）与 Stage（chmod/bin）仍正常可用
  assert.equal((await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "unstageFile", path: "new-rename.txt" }, { env })).ok, true); // 文件级 Unstage 纯 rename 成功
  assert.equal((await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "stageFile", path: "chmod.sh" }, { env })).ok, true); // 文件级 Stage chmod 成功
}); // 结束 TC-MRP2001-04

test("TC-MRP2001-05: Discard 保留 staged、服务端权威分类、拒目录、--literal-pathspecs 防通配符误伤、外指叶子 symlink 仅删链接", async (t) => { // 覆盖 AC-03 与 P1-01
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc05-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const sentinelPath = path.join(sandbox, "outside.txt"); // 工作树外哨兵文件
  await fs.writeFile(sentinelPath, "sentinel\n", "utf8"); // 写出哨兵内容
  const sentinelStatBefore = await fs.stat(sentinelPath); // 记录哨兵原始 inode

  const repo = await initGitRepo(path.join(sandbox, "repo"), { // 初始化含目录与通配符同名兄弟文件的仓库
    files: {
      "foo.ts": "base\n", // 混合 staged+unstaged 测试文件
      "sub/child.ts": "child-base\n", // 目录拒绝测试子文件
      "file*.ts": "star-base\n", // 含 * 字面文件名
      "file1.ts": "sibling-star-base\n", // 可被 * 误命中的兄弟文件
      "file?.ts": "qmark-base\n", // 含 ? 字面文件名
      "fileX.ts": "sibling-qmark-base\n", // 可被 ? 误命中的兄弟文件
      "file[ab].ts": "bracket-base\n", // 含 [ab] 字面文件名
      "filea.ts": "sibling-bracket-base\n", // 可被 [ab] 误命中的兄弟文件
    }, // 结束初始文件
  }); // 结束初始化

  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo }]); // 创建工作区
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock Paseo

  // 1. 同时 staged + unstaged 的 foo.ts：Discard 后工作树等于索引，staged 原样保留
  await fs.writeFile(path.join(repo, "foo.ts"), "index\n", "utf8"); // 写入索引版内容
  await runGit(repo, ["add", "foo.ts"], { env }); // 暂存索引版
  await fs.writeFile(path.join(repo, "foo.ts"), "disk\n", "utf8"); // 写入工作树版内容
  const dFoo = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "discardFile", path: "foo.ts", isUntracked: true }, { env }); // 故意伪造 isUntracked=true
  assert.equal(dFoo.ok, true); // 断言 Discard 成功
  assert.equal(await fs.readFile(path.join(repo, "foo.ts"), "utf8"), "index\n"); // 工作树还原为索引内容而非被删
  assert.equal(await runGit(repo, ["show", ":foo.ts"], { env }), "index\n"); // staged 内容完好保留

  // 2. Untracked 文件（伪造 isUntracked=false 仍由服务端按真实 status 删除）
  await fs.writeFile(path.join(repo, "new.txt"), "new\n", "utf8"); // 创建 untracked 文件
  const dNew = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "discardFile", path: "new.txt", isUntracked: false }, { env }); // 故意伪造 isUntracked=false
  assert.equal(dNew.ok, true); // 断言删除成功
  await assert.rejects(() => fs.access(path.join(repo, "new.txt"))); // 确认文件已删除

  // 3. 对目录调用 discardFile 必须返回 INVALID_PATH 且子项原样保留
  await fs.writeFile(path.join(repo, "sub/child.ts"), "child-edited\n", "utf8"); // 修改目录下子文件
  const dDir = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "discardFile", path: "sub" }, { env }); // 尝试 Discard 目录
  assert.equal(dDir.ok, false); // 断言被拒
  assert.equal(dDir.code, "INVALID_PATH"); // 断言错误码 INVALID_PATH
  assert.equal(await fs.readFile(path.join(repo, "sub/child.ts"), "utf8"), "child-edited\n"); // 子文件原样保留

  // 4. 含 */?/[ab] 字面文件名 Discard 只还原字面目标，兄弟文件原样保留
  for (const [target, sibling] of [
    ["file*.ts", "file1.ts"], // * 组
    ["file?.ts", "fileX.ts"], // ? 组
    ["file[ab].ts", "filea.ts"], // [] 组
  ] as const) { // 逐组修改目标与兄弟文件
    await fs.writeFile(path.join(repo, target), "target-dirty\n", "utf8"); // 改目标文件
    await fs.writeFile(path.join(repo, sibling), "sibling-dirty\n", "utf8"); // 改兄弟文件
    const dLit = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "discardFile", path: target }, { env }); // Discard 字面目标
    assert.equal(dLit.ok, true, `字面目标 ${target} Discard 应成功: ${dLit.error}`); // 断言成功
    assert.equal(await fs.readFile(path.join(repo, sibling), "utf8"), "sibling-dirty\n", `兄弟文件 ${sibling} 不得被通配符误还原`); // 断言兄弟文件未受波及
  } // 结束通配符隔离校验

  // 5. Untracked 外指叶子 symlink：仅删除链接自身，工作树外哨兵内容与 inode 原样保留
  const linkPath = path.join(repo, "link.txt"); // 工作树内叶子 symlink 路径
  await fs.symlink(sentinelPath, linkPath); // 指向工作树外哨兵文件
  const dLink = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "discardFile", path: "link.txt" }, { env }); // Discard 外指叶子 symlink
  assert.equal(dLink.ok, true, `外指叶子 symlink Discard 应仅删链接自身: ${dLink.error}`); // 断言成功
  await assert.rejects(() => fs.lstat(linkPath)); // 确认链接本身已消失
  assert.equal(await fs.readFile(sentinelPath, "utf8"), "sentinel\n"); // 外部哨兵内容完好
  assert.equal((await fs.stat(sentinelPath)).ino, sentinelStatBefore.ino); // 外部哨兵 inode 完好
}); // 结束 TC-MRP2001-05

test("TC-MRP2001-06: 路径越界/外仓/目录/entry-child 祖先-后代冲突拦截 + 字面通配符与外指叶子 symlink Stage/Unstage/已阅", async (t) => { // 覆盖安全边界与 P1-01
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc06-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const sentinelPath = path.join(sandbox, "outside.txt"); // 工作树外哨兵
  await fs.writeFile(sentinelPath, "sentinel\n", "utf8"); // 写入哨兵
  const outsideDir = path.join(sandbox, "outside-dir"); // 工作树外兄弟目录
  await fs.mkdir(outsideDir, { recursive: true }); // 创建兄弟目录
  await fs.writeFile(path.join(outsideDir, "outside.txt"), "secret\n", "utf8"); // 写入目录内哨兵

  const repo = await initGitRepo(path.join(sandbox, "repo"), { // 初始化测试仓库
    files: {
      "foo.ts": "v1\n", // 常规文件
      "dir/item.ts": "item\n", // 已跟踪目录子项
      "entry/child": "tracked child\n", // 索引祖先/后代冲突基线
      "file*.ts": "star\n", // * 字面文件
      "file1.ts": "s1\n", // 兄弟文件
      "file?.ts": "q\n", // ? 字面文件
      "fileX.ts": "sX\n", // 兄弟文件
      "file[ab].ts": "b\n", // [] 字面文件
      "filea.ts": "sa\n", // 兄弟文件
    }, // 结束初始文件
  }); // 结束初始化

  await fs.symlink(outsideDir, path.join(repo, "link-dir")); // 创建指向工作树外的 symlink 祖先目录
  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo }]); // 创建工作区
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock Paseo

  // 1. 越界路径、越界祖先 symlink、外仓 repoId、未知 workspaceId 拒绝
  const escapeRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "stageFile", path: "../outside.txt" }, { env }); // 相对越界
  assert.equal(escapeRes.ok, false); // 断言拒绝
  assert.equal(escapeRes.code, "INVALID_PATH"); // 断言错误码 INVALID_PATH

  const linkDirRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "stageFile", path: "link-dir/outside.txt" }, { env }); // 越界祖先 symlink
  assert.equal(linkDirRes.ok, false); // 断言拒绝
  assert.equal(linkDirRes.code, "INVALID_PATH"); // 断言错误码 INVALID_PATH

  const badRepoRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "foreign-repo", action: "stageFile", path: "foo.ts" }, { env }); // 外仓 ID
  assert.equal(badRepoRes.ok, false); // 断言拒绝
  assert.equal(badRepoRes.code, "REPO_NOT_FOUND"); // 断言错误码 REPO_NOT_FOUND

  const badWsRes = await executeGitAction(mock.api, { workspaceId: "unknown-ws", repoId: "r1", action: "stageFile", path: "foo.ts" }, { env }); // 未知工作区
  assert.equal(badWsRes.ok, false); // 断言拒绝
  assert.equal(badWsRes.code, "WORKSPACE_NOT_FOUND"); // 断言错误码 WORKSPACE_NOT_FOUND

  // 批量入口混入外仓必须在第一仓写入前拒绝
  await fs.writeFile(path.join(repo, "foo.ts"), "v2\n", "utf8"); // 改动 r1 并暂存
  await runGit(repo, ["add", "foo.ts"], { env }); // 暂存 r1
  const headBeforeBatch = (await runGit(repo, ["rev-parse", "HEAD"], { env })).trim(); // 记录 r1 HEAD
  await assert.rejects( // 断言混入外仓在写第一仓前整体拒绝
    () => executeBatchCommit(mock.api, { workspaceId: "ws-1", message: "batch", repoIds: ["r1", "foreign-repo"] }, { env }),
    /REPO_NOT_FOUND|未在工作区/,
  ); // 结束批量外仓校验
  assert.equal((await runGit(repo, ["rev-parse", "HEAD"], { env })).trim(), headBeforeBatch); // r1 未产生提交

  // 2. 已跟踪目录走 stageFile / unstageFile 返回 INVALID_PATH
  await fs.writeFile(path.join(repo, "dir/item.ts"), "item-2\n", "utf8"); // 修改子项
  const stageDirRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "stageFile", path: "dir" }, { env }); // 尝试 Stage 目录
  assert.equal(stageDirRes.ok, false); // 断言被拒
  assert.equal(stageDirRes.code, "INVALID_PATH"); // 断言返回 INVALID_PATH

  // 3. entry/child 索引祖先/后代路径冲突拦截：移走 entry 目录并在原处建普通文件 entry
  await fs.rm(path.join(repo, "entry"), { recursive: true, force: true }); // 移除工作树 entry 目录
  await fs.writeFile(path.join(repo, "entry"), "regular file replacing dir\n", "utf8"); // 在原处创建同名普通文件
  const statusConflict = await runGit(repo, ["status", "--porcelain=v1", "-uall"], { env }); // 核对 porcelain 状态
  assert.match(statusConflict, /^ D entry\/child$/m); // 存在工作树删除 entry/child
  assert.match(statusConflict, /^\?\? entry$/m); // 存在未跟踪普通文件 entry
  const treeBeforeConflict = (await runGit(repo, ["write-tree"], { env })).trim(); // 记录冲突前索引树 SHA
  const conflictRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "stageFile", path: "entry" }, { env }); // 尝试对 entry 执行单文件 Stage
  assert.equal(conflictRes.ok, false); // 断言拒绝
  assert.equal(conflictRes.code, "INVALID_PATH"); // 断言错误码 INVALID_PATH
  assert.equal((await runGit(repo, ["write-tree"], { env })).trim(), treeBeforeConflict); // 索引完全未变动

  // 4. 含 */?/[ab] 字面文件名 Stage/Unstage 仅变更字面目标，不波及兄弟文件
  for (const [target, sibling] of [
    ["file*.ts", "file1.ts"],
    ["file?.ts", "fileX.ts"],
    ["file[ab].ts", "filea.ts"],
  ] as const) { // 逐组验证
    await fs.writeFile(path.join(repo, target), "t-edit\n", "utf8"); // 修改目标
    await fs.writeFile(path.join(repo, sibling), "s-edit\n", "utf8"); // 修改兄弟
    assert.equal((await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "stageFile", path: target }, { env })).ok, true); // Stage 目标
    const st = await runGit(repo, ["status", "--porcelain=v1"], { env }); // 检查状态
    assert.ok(st.includes(` M ${sibling}`), `兄弟文件 ${sibling} 必须仍处于未暂存`); // 确认兄弟未被暂存
    assert.equal((await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "unstageFile", path: target }, { env })).ok, true); // Unstage 目标
  } // 结束字面通配符 Stage/Unstage 校验

  // 5. 外指叶子 symlink Stage/Unstage 与已阅标记：仅影响链接自身、不读外部目标
  const leafLink = path.join(repo, "leaf-link.txt"); // 创建工作树内外指叶子 symlink
  await fs.symlink(sentinelPath, leafLink); // 指向外部哨兵
  assert.equal((await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "stageFile", path: "leaf-link.txt" }, { env })).ok, true); // Stage 叶子 symlink
  const revOut = await setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "r1", path: "leaf-link.txt", reviewed: true }); // 标记叶子 symlink 已阅
  assert.equal(revOut.reviewed, true); // 断言标记成功
  assert.equal(revOut.worktreeHash?.length, 16); // 断言返回 16 位组合指纹
  assert.equal((await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "unstageFile", path: "leaf-link.txt" }, { env })).ok, true); // Unstage 叶子 symlink
  assert.equal(await fs.readFile(sentinelPath, "utf8"), "sentinel\n"); // 确认外部哨兵未被触碰
}); // 结束 TC-MRP2001-06

test("TC-MRP2001-07: withRepoLock 同仓串行互不重叠、跨仓独立推进与外部 .git/index.lock 分类 GIT_LOCKED", async (t) => { // 覆盖并发安全与锁保护
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc07-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const repoA = await initGitRepo(path.join(sandbox, "repo-a")); // 仓 A
  const repoB = await initGitRepo(path.join(sandbox, "repo-b")); // 仓 B

  // 1. 验证 withRepoLock 同仓串行且跨仓可并发推进
  const events: string[] = []; // 记录临界区进入与退出事件序列
  let releaseFirst!: () => void; // 控制任务 1 释放的屏障函数
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; }); // 任务 1 屏障 Promise

  const p1 = withRepoLock(repoA, async () => { // 仓 A 任务 1
    events.push("A1:enter"); // 记录进入
    await firstGate; // 保持持锁等待外部放行
    events.push("A1:exit"); // 记录退出
    return "A1"; // 返回结果
  }); // 结束任务 1
  const p2 = withRepoLock(repoA, async () => { // 仓 A 任务 2（应等待任务 1 退出后才进入）
    events.push("A2:enter"); // 记录进入
    events.push("A2:exit"); // 记录退出
    return "A2"; // 返回结果
  }); // 结束任务 2
  const pB = withRepoLock(repoB, async () => { // 仓 B 任务（应不受仓 A 锁阻塞立即执行）
    events.push("B1:enter"); // 记录进入
    events.push("B1:exit"); // 记录退出
    return "B1"; // 返回结果
  }); // 结束仓 B 任务

  assert.equal(await pB, "B1"); // 仓 B 在仓 A 仍持锁时即已完成
  assert.deepEqual(events, ["A1:enter", "B1:enter", "B1:exit"]); // 验证 A2 尚未进入临界区
  releaseFirst(); // 释放 A1 屏障
  assert.deepEqual(await Promise.all([p1, p2]), ["A1", "A2"]); // 等待 A1 与 A2 顺序完成
  assert.deepEqual(events, ["A1:enter", "B1:enter", "B1:exit", "A1:exit", "A2:enter", "A2:exit"]); // 确认零重叠且严格保序

  // 2. 外部 .git/index.lock 存在时返回 GIT_LOCKED 且严禁删除锁文件，释锁后重试成功
  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "ra", alias: "api", worktreePath: repoA }]); // 创建工作区
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock Paseo
  await fs.writeFile(path.join(repoA, "foo.ts"), "export const a = 2;\n", "utf8"); // 修改文件
  const gitDirRaw = (await runGit(repoA, ["rev-parse", "--git-dir"], { env })).trim(); // 改动原因：通过 git rev-parse --git-dir 定位真实 git 目录；业务背景：升级为 linked worktree 后 `.git` 是文件而非目录，需向真实 worktree gitdir 写入 index.lock；影响范围：TC-MRP2001-07
  const lockPath = path.join(path.resolve(repoA, gitDirRaw), "index.lock"); // 构造外部锁文件路径
  await fs.writeFile(lockPath, "external-lock-owner\n", { flag: "wx" }); // 独占创建外部锁
  const lockStat = await fs.stat(lockPath); // 记录锁 inode

  const lockedRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "ra", action: "stageFile", path: "foo.ts" }, { env }); // 尝试 Stage
  assert.equal(lockedRes.ok, false); // 断言被拒
  assert.equal(lockedRes.code, "GIT_LOCKED"); // 断言分类为 GIT_LOCKED
  assert.equal((await fs.stat(lockPath)).ino, lockStat.ino); // 锁 inode 原样保留
  assert.equal(await fs.readFile(lockPath, "utf8"), "external-lock-owner\n"); // 锁内容原样保留

  await fs.unlink(lockPath); // 模拟外部进程释放锁
  const retryRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "ra", action: "stageFile", path: "foo.ts" }, { env }); // 释锁后重试
  assert.equal(retryRes.ok, true); // 断言重试成功且队列未卡死
}); // 结束 TC-MRP2001-07

test("TC-MRP2001-08: 8+1 种 Amend 状态矩阵（含 backup/review 包含 HEAD 拒绝与陈旧 UI 二次拦截）", async (t) => { // 覆盖 AC-04 与 QA-01
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc08-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const env = buildIsolatedGitEnv(); // 隔离环境

  // 1. unborn 空仓 -> canAmend=false
  const unbornRepo = await initGitRepo(path.join(sandbox, "unborn"), { unborn: true }); // 创建 unborn 空仓
  const pUnborn = await probeCanAmend(unbornRepo, { env }); // 探测 Amend 资格
  assert.equal(pUnborn.hasHead, false); // 无 HEAD
  assert.equal(pUnborn.canAmend, false); // 禁止 Amend
  assert.equal(pUnborn.lastCommitMessage, undefined); // 不得返回 lastCommitMessage

  // 2. 纯本地已有首提交 -> canAmend=true
  const localRepo = await initGitRepo(path.join(sandbox, "local"), { commitMessage: "local first" }); // 创建纯本地仓
  const pLocal = await probeCanAmend(localRepo, { env }); // 探测 Amend 资格
  assert.equal(pLocal.hasHead, true); // 有 HEAD
  assert.equal(pLocal.detachedHead, false); // 非 detached
  assert.equal(pLocal.canAmend, true); // 允许 Amend
  assert.equal(pLocal.lastCommitMessage, "local first"); // 返回最近提交说明

  // 3/4/5/6/7/8/9：准备本地 bare origin 与 backup 远端
  const originBare = path.join(sandbox, "origin.git"); // 主远端 bare 仓
  const backupBare = path.join(sandbox, "backup.git"); // 备用远端 bare 仓
  await fs.mkdir(originBare, { recursive: true }); // 创建 origin bare 目录
  await fs.mkdir(backupBare, { recursive: true }); // 创建 backup bare 目录
  await runGit(originBare, ["init", "--bare", "-b", "main"], { env }); // 初始化 origin bare
  await runGit(backupBare, ["init", "--bare", "-b", "main"], { env }); // 初始化 backup bare

  const workRepo = await initGitRepo(path.join(sandbox, "work"), { commitMessage: "base commit" }); // 创建工作仓
  await runGit(workRepo, ["remote", "add", "origin", originBare], { env }); // 添加 origin 远端
  await runGit(workRepo, ["remote", "add", "backup", backupBare], { env }); // 添加 backup 远端
  await runGit(workRepo, ["push", "-u", "origin", "main"], { env }); // 推送并绑定 upstream origin/main

  // 3. 有 upstream 且已推 -> canAmend=false
  const pPushed = await probeCanAmend(workRepo, { env }); // 探测已推状态
  assert.equal(pPushed.canAmend, false); // 禁止 Amend
  assert.equal(pPushed.lastCommitMessage, undefined); // 无 lastCommitMessage

  // 4. 有 upstream 且 ahead=1 未推且未被任何远端包含 -> canAmend=true
  await fs.writeFile(path.join(workRepo, "foo.ts"), "v2\n", "utf8"); // 修改文件
  await runGit(workRepo, ["add", "foo.ts"], { env }); // 暂存
  await runGit(workRepo, ["commit", "-m", "unpushed local"], { env }); // 提交未推 commit
  const pUnpushed = await probeCanAmend(workRepo, { env }); // 探测未推状态
  assert.equal(pUnpushed.canAmend, true); // 允许 Amend
  assert.equal(pUnpushed.lastCommitMessage, "unpushed local"); // 预填说明匹配

  // 实测允许态执行 Amend：SHA 变化且提交总数不增
  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "w1", alias: "api", worktreePath: workRepo }]); // 创建工作区
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock Paseo
  const countBefore = (await runGit(workRepo, ["rev-list", "--count", "HEAD"], { env })).trim(); // 记录提交计数
  const shaBefore = (await runGit(workRepo, ["rev-parse", "HEAD"], { env })).trim(); // 记录原 SHA
  await fs.writeFile(path.join(workRepo, "foo.ts"), "v2-amended\n", "utf8"); // 追加修改
  await runGit(workRepo, ["add", "foo.ts"], { env }); // 暂存
  const amendOk = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "w1", action: "commit", message: "amended msg", amend: true }, { env }); // 执行 Amend
  assert.equal(amendOk.ok, true); // 断言成功
  assert.notEqual(amendOk.commit?.sha, shaBefore); // SHA 已更新
  assert.equal((await runGit(workRepo, ["rev-list", "--count", "HEAD"], { env })).trim(), countBefore); // 提交数不增
  assert.equal((await runGit(workRepo, ["log", "-1", "--format=%s"], { env })).trim(), "amended msg"); // 说明已更新

  // 9. QA-01 核心向量：相对 origin/main ahead=1，但 backup/review 包含当前 HEAD -> canAmend=false 且直调返回 AMEND_FORBIDDEN
  await runGit(workRepo, ["push", "backup", "HEAD:refs/heads/review"], { env }); // 推至 backup/review
  await runGit(workRepo, ["fetch", "backup"], { env }); // fetch 使 refs/remotes/backup/review 存在
  const snapBackup = await collectRepoSnapshot(meta.repos[0]!); // 通过真实快照采集验证（不依赖私有 env）
  assert.equal(snapBackup.changes.canAmend, false); // 快照必须报告 canAmend=false
  assert.equal(snapBackup.changes.lastCommitMessage, undefined); // 禁止返回 lastCommitMessage
  const forbiddenRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "w1", action: "commit", message: "try rewrite", amend: true }, { env }); // 直调 Amend
  assert.equal(forbiddenRes.ok, false); // 断言被拒
  assert.equal(forbiddenRes.code, "AMEND_FORBIDDEN"); // 断言错误码 AMEND_FORBIDDEN

  // 5 & 6. 无 upstream 分支：指向已推提交为 false，提交新本地 commit 为 true；外部推送后旧 UI 二次拒绝
  await runGit(workRepo, ["checkout", "-b", "feat/no-upstream", "origin/main"], { env }); // 从已推 origin/main 切无 upstream 分支
  assert.equal((await probeCanAmend(workRepo, { env })).canAmend, false); // 已被 origin/main 包含 -> false
  await fs.writeFile(path.join(workRepo, "keep.txt"), "local-only\n", "utf8"); // 产生本地提交
  await runGit(workRepo, ["add", "keep.txt"], { env }); // 暂存
  await runGit(workRepo, ["commit", "-m", "feat local"], { env }); // 提交
  assert.equal((await probeCanAmend(workRepo, { env })).canAmend, true); // 未被任何远端包含 -> true
  await runGit(workRepo, ["push", "origin", "feat/no-upstream"], { env }); // 模拟状态加载后外部推送
  const staleUiAmend = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "w1", action: "commit", message: "stale ui", amend: true }, { env }); // 服务端二次校验拦截
  assert.equal(staleUiAmend.ok, false); // 断言拒绝
  assert.equal(staleUiAmend.code, "AMEND_FORBIDDEN"); // 断言返回 AMEND_FORBIDDEN

  // 7 & 8. Detached HEAD（已推与未推均禁止 Amend）
  await runGit(workRepo, ["checkout", "--detach", "HEAD"], { env }); // 切至 detached HEAD（已推提交）
  const pDetPushed = await probeCanAmend(workRepo, { env }); // 探测已推 detached
  assert.equal(pDetPushed.detachedHead, true); // 标示 detached
  assert.equal(pDetPushed.canAmend, false); // 禁止 Amend
  await fs.writeFile(path.join(workRepo, "keep.txt"), "detached-unpushed\n", "utf8"); // 在 detached 态提交未推 commit
  await runGit(workRepo, ["add", "keep.txt"], { env }); // 暂存
  await runGit(workRepo, ["commit", "-m", "detached local"], { env }); // 提交
  const pDetUnpushed = await probeCanAmend(workRepo, { env }); // 探测未推 detached
  assert.equal(pDetUnpushed.detachedHead, true); // 标示 detached
  assert.equal(pDetUnpushed.canAmend, false); // 依然禁止 Amend
}); // 结束 TC-MRP2001-08

test("TC-MRP2001-09: 显式非 mirror 单分支快进 Push（--no-follow-tags、多 pushurl、mirror、pushDefault/自定义 refspec 隔离、无 remote/detached 拒绝）", async (t) => { // 覆盖 AC-05 与 P1-02
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc09-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const wrapper = await createGitWrapperDir(sandbox, 'echo "$*" >> "$LOG_FILE"'); // 审计全部 git push argv
  const env = wrapper.env; // 隔离 + 审计 env

  const originBare = path.join(sandbox, "origin.git"); // 主远端 bare
  const backupBare = path.join(sandbox, "backup.git"); // 备用远端 bare
  await fs.mkdir(originBare, { recursive: true }); // 创建目录
  await fs.mkdir(backupBare, { recursive: true }); // 创建目录
  await runGit(originBare, ["init", "--bare", "-b", "main"], { env }); // 初始化 origin bare
  await runGit(backupBare, ["init", "--bare", "-b", "main"], { env }); // 初始化 backup bare

  // 1. 无 upstream 且仅配置 origin -> 首次显式 Push 建跟踪，同时验证 --no-follow-tags 阻止 annotated tag 外推
  const repo = await initGitRepo(path.join(sandbox, "repo"), { commitMessage: "c1" }); // 初始化工作仓
  await runGit(repo, ["remote", "add", "origin", originBare], { env }); // 仅配置 origin
  await runGit(repo, ["config", "push.followTags", "true"], { env }); // 开启 push.followTags=true 陷阱
  await runGit(repo, ["tag", "-a", "v-qa-tag", "-m", "annotated tag"], { env }); // 在待推 HEAD 上创建可达 annotated tag

  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo }]); // 创建工作区
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock Paseo
  await fs.writeFile(wrapper.logFile, "", "utf8"); // 清空日志准备审计本次 push argv

  const firstPush = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "push" }, { env }); // 首次显式 Push
  assert.equal(firstPush.ok, true, `首次 Push 失败: ${firstPush.error}`); // 断言成功
  assert.equal(firstPush.push?.remote, "origin"); // 目标远端为 origin
  assert.equal(firstPush.push?.branch, "main"); // 目标分支为 main

  const pushLog1 = (await fs.readFile(wrapper.logFile, "utf8")).split("\n").filter((l) => l.startsWith("push ")); // 过滤 push argv
  assert.equal(pushLog1.length, 1); // 恰执行 1 次 push
  assert.ok(pushLog1[0]!.includes("--no-follow-tags"), "必须显式携带 --no-follow-tags"); // 校验 --no-follow-tags
  assert.ok(pushLog1[0]!.includes("--set-upstream"), "无 upstream 首次推送应建跟踪"); // 校验 --set-upstream
  assert.ok(pushLog1[0]!.includes("-- origin refs/heads/main:refs/heads/main"), "必须显式单分支非强制 refspec"); // 校验显式 refspec
  assert.equal(/(^|\s)(--force|--force-with-lease|-f|--mirror|--all)(\s|$)|\+refs\//.test(pushLog1[0]!), false); // 严禁任何强推/mirror/all/+

  const originRefsAfter1 = (await runGit(originBare, ["for-each-ref", "--format=%(refname) %(objectname)"], { env })).trim(); // 检查目的仓全部 refs
  assert.equal(originRefsAfter1.includes("refs/tags/v-qa-tag"), false, "annotated tag 绝不得被随推"); // 确认 tag 未被推送
  assert.ok(originRefsAfter1.includes("refs/heads/main ")); // 确认仅目标分支更新

  // 2. 多 pushurl 拦截：给 origin 配置两个不同有效 pushurl -> 在启动 git push 前返回 PUSH_CONFIG_UNSUPPORTED
  const multiPushRepo = await initGitRepo(path.join(sandbox, "multi-push"), { commitMessage: "mp1" }); // 独立快进夹具
  const bareA = path.join(sandbox, "bare-a.git"); // 目的仓 A
  const bareB = path.join(sandbox, "bare-b.git"); // 目的仓 B
  await fs.mkdir(bareA, { recursive: true }); // 创建目录 A
  await fs.mkdir(bareB, { recursive: true }); // 创建目录 B
  await runGit(bareA, ["init", "--bare", "-b", "main"], { env }); // 初始化 bare A
  await runGit(bareB, ["init", "--bare", "-b", "main"], { env }); // 初始化 bare B
  await runGit(multiPushRepo, ["remote", "add", "origin", bareA], { env }); // 绑定 origin -> bare A
  await runGit(multiPushRepo, ["remote", "set-url", "--add", "--push", "origin", bareA], { env }); // 添加 pushurl A
  await runGit(multiPushRepo, ["remote", "set-url", "--add", "--push", "origin", bareB], { env }); // 添加 pushurl B
  const { meta: mpMeta } = await createWorkspaceFixture(sandbox, [{ id: "mp", alias: "mp", worktreePath: multiPushRepo }]); // 构造工作区
  const mpMock = createMockPaseo({ "ws-mp": mpMeta }); // 创建 Mock
  await fs.writeFile(wrapper.logFile, "", "utf8"); // 清空日志
  const mpRes = await executeGitAction(mpMock.api, { workspaceId: "ws-mp", repoId: "mp", action: "push" }, { env }); // 尝试推送多 pushurl 仓
  assert.equal(mpRes.ok, false); // 断言拒绝
  assert.equal(mpRes.code, "PUSH_CONFIG_UNSUPPORTED"); // 断言错误码 PUSH_CONFIG_UNSUPPORTED
  assert.equal((await fs.readFile(wrapper.logFile, "utf8")).split("\n").filter((l) => l.startsWith("push ")).length, 0); // 确认未启动 git push
  assert.equal((await runGit(bareA, ["for-each-ref"], { env })).trim(), ""); // bare A 零变化
  assert.equal((await runGit(bareB, ["for-each-ref"], { env })).trim(), ""); // bare B 零变化

  // 3. 分叉目标 + remote.pushDefault=backup + remote.origin.push 自定义强推旁支 refspec -> 仍只尝试 origin/main 并返回 PUSH_REJECTED
  const clone2 = path.join(sandbox, "clone2"); // 第二克隆用于推进 origin 制造分叉
  await runGit(sandbox, ["clone", originBare, clone2], { env }); // 克隆 origin
  await runGit(clone2, ["config", "user.name", "MRP QA"], { env }); // 设作者
  await runGit(clone2, ["config", "user.email", "qa@example.invalid"], { env }); // 设邮箱
  await fs.writeFile(path.join(clone2, "remote.txt"), "remote ahead\n", "utf8"); // 写远端推进文件
  await runGit(clone2, ["add", "remote.txt"], { env }); // 暂存
  await runGit(clone2, ["commit", "-m", "remote ahead"], { env }); // 提交
  await runGit(clone2, ["push", "origin", "main"], { env }); // 推到 origin 制造分叉

  await runGit(repo, ["remote", "add", "backup", backupBare], { env }); // 加 backup 远端
  await runGit(repo, ["config", "remote.pushDefault", "backup"], { env }); // 设 pushDefault=backup 干扰
  await runGit(repo, ["config", "remote.origin.push", "+refs/heads/main:refs/heads/side-branch"], { env }); // 设自定义强推旁支 refspec 干扰
  await fs.writeFile(path.join(repo, "local-diverge.txt"), "diverge\n", "utf8"); // 本地分叉提交
  await runGit(repo, ["add", "local-diverge.txt"], { env }); // 暂存
  await runGit(repo, ["commit", "-m", "local diverge"], { env }); // 提交

  const originRefsBeforeDiv = await runGit(originBare, ["for-each-ref"], { env }); // 记录分叉前 origin refs
  const backupRefsBeforeDiv = await runGit(backupBare, ["for-each-ref"], { env }); // 记录分叉前 backup refs
  const divPush = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "push" }, { env }); // 尝试推送
  assert.equal(divPush.ok, false); // 断言被拒
  assert.equal(divPush.code, "PUSH_REJECTED"); // 断言分类 PUSH_REJECTED
  assert.equal(await runGit(originBare, ["for-each-ref"], { env }), originRefsBeforeDiv); // origin 全部 refs（含旁支）原样不变
  assert.equal(await runGit(backupBare, ["for-each-ref"], { env }), backupRefsBeforeDiv); // backup 全部 refs 原样不变

  // 4. remote.origin.mirror=true -> 不启动 git push 即返回 PUSH_CONFIG_UNSUPPORTED
  await runGit(repo, ["config", "remote.origin.mirror", "true"], { env }); // 配置 mirror=true
  await fs.writeFile(wrapper.logFile, "", "utf8"); // 清空日志
  const mirrorRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "push" }, { env }); // 尝试推送 mirror 仓
  assert.equal(mirrorRes.ok, false); // 断言拒绝
  assert.equal(mirrorRes.code, "PUSH_CONFIG_UNSUPPORTED"); // 断言错误码
  assert.equal((await fs.readFile(wrapper.logFile, "utf8")).split("\n").filter((l) => l.startsWith("push ")).length, 0); // 确认 0 次 git push

  // 5. 无 remote -> NO_UPSTREAM；仅有非 origin remote -> PUSH_CONFIG_UNSUPPORTED；detached HEAD -> PUSH_CONFIG_UNSUPPORTED
  const noRemoteRepo = await initGitRepo(path.join(sandbox, "no-remote")); // 无 remote 仓
  const onlyBackupRepo = await initGitRepo(path.join(sandbox, "only-backup")); // 仅有非 origin remote 仓
  await runGit(onlyBackupRepo, ["remote", "add", "backup", backupBare], { env }); // 仅添加 backup
  const { meta: edgeMeta } = await createWorkspaceFixture(sandbox, [ // 构造边界工作区
    { id: "nr", alias: "nr", worktreePath: noRemoteRepo }, // 无 remote 仓
    { id: "ob", alias: "ob", worktreePath: onlyBackupRepo }, // 仅 backup 仓
  ]); // 结束工作区构造
  const edgeMock = createMockPaseo({ "ws-edge": edgeMeta }); // 创建 Mock
  assert.equal((await executeGitAction(edgeMock.api, { workspaceId: "ws-edge", repoId: "nr", action: "push" }, { env })).code, "NO_UPSTREAM"); // 无 remote 返回 NO_UPSTREAM
  assert.equal((await executeGitAction(edgeMock.api, { workspaceId: "ws-edge", repoId: "ob", action: "push" }, { env })).code, "PUSH_CONFIG_UNSUPPORTED"); // 仅非 origin 无显式配置返回 PUSH_CONFIG_UNSUPPORTED
  await runGit(noRemoteRepo, ["checkout", "--detach", "HEAD"], { env }); // 切 detached HEAD
  assert.equal((await executeGitAction(edgeMock.api, { workspaceId: "ws-edge", repoId: "nr", action: "push" }, { env })).code, "PUSH_CONFIG_UNSUPPORTED"); // detached 返回 PUSH_CONFIG_UNSUPPORTED
}); // 结束 TC-MRP2001-09

test("TC-MRP2001-10: Commit & Push 分步返回、多行/16384 边界消息、无暂存拒绝与独立 Push 不增提交", async (t) => { // 覆盖 AC-04 & AC-05
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc10-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const originBare = path.join(sandbox, "origin.git"); // 远端 bare
  await fs.mkdir(originBare, { recursive: true }); // 创建目录
  await runGit(originBare, ["init", "--bare", "-b", "main"], { env }); // 初始化 bare

  const repo = await initGitRepo(path.join(sandbox, "repo")); // 初始化工作仓
  await runGit(repo, ["remote", "add", "origin", originBare], { env }); // 添加 origin
  await runGit(repo, ["push", "-u", "origin", "main"], { env }); // 推送初始基线
  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo }]); // 创建工作区
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock

  // 1. 无暂存改动拒绝 NOTHING_TO_COMMIT
  const emptyCommit = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "commit", message: "empty" }, { env }); // 无暂存提交
  assert.equal(emptyCommit.ok, false); // 断言被拒
  assert.equal(emptyCommit.code, "NOTHING_TO_COMMIT"); // 断言 NOTHING_TO_COMMIT

  // 2. 多行含特殊符号消息 + 只提交 staged 保留 unstaged + Commit & Push 成功
  await fs.writeFile(path.join(repo, "foo.ts"), "staged-v1\n", "utf8"); // 修改并暂存
  await runGit(repo, ["add", "foo.ts"], { env }); // 暂存 foo.ts
  await fs.writeFile(path.join(repo, "keep.txt"), "unstaged-keep\n", "utf8"); // 保留未暂存文件
  const multiLineMsg = "QA: stage & review\n\nbody (A) with $quotes 'and' \"double\""; // 含换行与 shell 特殊字符的提交说明
  const cpOk = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "commit", message: multiLineMsg, push: true }, { env }); // Commit & Push
  assert.equal(cpOk.ok, true); // 断言成功
  assert.equal(cpOk.commit?.ok, true); // commit 分步成功
  assert.equal(cpOk.push?.ok, true); // push 分步成功
  assert.equal((await runGit(repo, ["log", "-1", "--format=%B"], { env })).trim(), multiLineMsg); // 消息原样通过 stdin 提交
  assert.match(await runGit(repo, ["status", "--porcelain=v1"], { env }), /^ M keep\.txt$/m); // 未暂存改动仍保留

  // 3. 16384 字符边界提交 + 制造远端分叉验证 Commit 成功而 Push 失败的分步结果
  const clone2 = path.join(sandbox, "clone2"); // 第二克隆推进远端
  await runGit(sandbox, ["clone", originBare, clone2], { env }); // 克隆
  await runGit(clone2, ["config", "user.name", "MRP QA"], { env }); // 作者
  await runGit(clone2, ["config", "user.email", "qa@example.invalid"], { env }); // 邮箱
  await fs.writeFile(path.join(clone2, "remote2.txt"), "ahead\n", "utf8"); // 远端推进
  await runGit(clone2, ["add", "remote2.txt"], { env }); // 暂存
  await runGit(clone2, ["commit", "-m", "remote ahead 2"], { env }); // 提交
  await runGit(clone2, ["push", "origin", "main"], { env }); // 推至 origin

  const bareRefBefore = (await runGit(originBare, ["rev-parse", "refs/heads/main"], { env })).trim(); // 记录远端原 SHA
  await runGit(repo, ["add", "keep.txt"], { env }); // 暂存 keep.txt
  const boundaryMsg = "M".repeat(16_384); // 恰好 16384 字符消息
  const cpPartial = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "commit", message: boundaryMsg, push: true }, { env }); // 执行分步 Commit & Push
  assert.equal(cpPartial.ok, false); // 整体失败（因 Push 被拒）
  assert.equal(cpPartial.commit?.ok, true); // Commit 已成功落盘
  assert.ok(cpPartial.commit?.sha && cpPartial.commit.sha.length === 40); // 返回完整 SHA
  assert.equal(cpPartial.push?.ok, false); // Push 分步失败
  assert.equal(cpPartial.push?.code, "PUSH_REJECTED"); // 分类 PUSH_REJECTED
  assert.equal((await runGit(originBare, ["rev-parse", "refs/heads/main"], { env })).trim(), bareRefBefore); // 远端原样不变
  assert.equal((await runGit(repo, ["log", "-1", "--format=%B"], { env })).trim(), boundaryMsg); // 16384 字符原样提交

  // 4. 同步隔离远端后独立 Push：提交计数不增且远端更新
  await runGit(repo, ["pull", "--rebase", "origin", "main"], { env }); // 本地先同步远端
  const countBeforePush = (await runGit(repo, ["rev-list", "--count", "HEAD"], { env })).trim(); // 记录提交数
  const standalonePush = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "push" }, { env }); // 独立 Push
  assert.equal(standalonePush.ok, true); // 推送成功
  assert.equal((await runGit(repo, ["rev-list", "--count", "HEAD"], { env })).trim(), countBeforePush); // 提交数不增
  assert.equal((await runGit(originBare, ["rev-parse", "refs/heads/main"], { env })).trim(), (await runGit(repo, ["rev-parse", "HEAD"], { env })).trim()); // 远端同步到 HEAD
}); // 结束 TC-MRP2001-10

test("TC-MRP2001-11: BatchCommit 去重保序、B 仓 pre-commit hook 失败不回滚 A/C 且重试仅提交 B", async (t) => { // 覆盖 AC-06 跨仓批量提交
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc11-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const repoA = await initGitRepo(path.join(sandbox, "repo-a")); // A 仓
  const repoB = await initGitRepo(path.join(sandbox, "repo-b")); // B 仓
  const repoC = await initGitRepo(path.join(sandbox, "repo-c")); // C 仓
  const repoEmpty = await initGitRepo(path.join(sandbox, "repo-empty")); // 无暂存仓

  // 为 B 仓安装独占失败 pre-commit hook
  const hooksDir = path.join(sandbox, "b-hooks"); // B 仓独占 hooks 目录
  await fs.mkdir(hooksDir, { recursive: true }); // 创建目录
  const preCommitHook = path.join(hooksDir, "pre-commit"); // pre-commit 路径
  await fs.writeFile(preCommitHook, "#!/bin/sh\necho 'qa hook rejected' >&2\nexit 1\n", "utf8"); // 写出失败 hook
  fsSync.chmodSync(preCommitHook, 0o755); // 赋可执行权限
  await runGit(repoB, ["config", "core.hooksPath", hooksDir], { env }); // 仅对 B 仓生效

  for (const r of [repoA, repoB, repoC]) { // 在 A/B/C 各暂存一个改动
    await fs.writeFile(path.join(r, "foo.ts"), "batch change\n", "utf8"); // 修改文件
    await runGit(r, ["add", "foo.ts"], { env }); // 暂存
  } // 结束三仓准备

  const { meta } = await createWorkspaceFixture(sandbox, [ // 构造四仓工作区
    { id: "r-a", alias: "api", worktreePath: repoA }, // A 仓
    { id: "r-b", alias: "web", worktreePath: repoB }, // B 仓
    { id: "r-c", alias: "worker", worktreePath: repoC }, // C 仓
    { id: "r-e", alias: "idle", worktreePath: repoEmpty }, // 无暂存仓
  ]); // 结束工作区构造
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock

  // 传入带重复项的 [A, B, A, C]
  const res = await executeBatchCommit(mock.api, { workspaceId: "ws-1", message: "batch: sync", repoIds: ["r-a", "r-b", "r-a", "r-c"] }, { env }); // 执行批量提交
  assert.equal(res.allSucceeded, false); // 部分失败
  assert.equal(res.succeededCount, 2); // A 和 C 成功
  assert.equal(res.failedCount, 1); // B 失败
  assert.deepEqual(res.results.map((r) => r.repoId), ["r-a", "r-b", "r-c"]); // 去重且保持首次顺序
  assert.equal(res.results[0]?.ok, true); // A 成功
  assert.equal(res.results[1]?.ok, false); // B 失败
  assert.match(res.results[1]?.error ?? "", /qa hook rejected/); // 保留 hook 失败原因
  assert.equal(res.results[2]?.ok, true); // C 继续成功

  const shaA = res.results[0]!.sha!; // 记录 A 的提交 SHA
  const shaC = res.results[2]!.sha!; // 记录 C 的提交 SHA

  // 移除 B 仓 hook 后仅重试 B，确认 A/C SHA 不变
  await fs.unlink(preCommitHook); // 解除 hook
  const retryB = await executeBatchCommit(mock.api, { workspaceId: "ws-1", message: "batch: sync", repoIds: ["r-b"] }, { env }); // 仅重试 B
  assert.equal(retryB.allSucceeded, true); // 重试全成功
  assert.equal(retryB.succeededCount, 1); // 成功 1 仓
  assert.equal((await runGit(repoA, ["rev-parse", "HEAD"], { env })).trim(), shaA); // A SHA 未变
  assert.equal((await runGit(repoC, ["rev-parse", "HEAD"], { env })).trim(), shaC); // C SHA 未变

  // 无暂存仓返回独立失败
  const emptyRes = await executeBatchCommit(mock.api, { workspaceId: "ws-1", message: "empty", repoIds: ["r-e"] }, { env }); // 对无暂存仓提交
  assert.equal(emptyRes.allSucceeded, false); // 断言失败
  assert.equal(emptyRes.results[0]?.code, "NOTHING_TO_COMMIT"); // 断言 NOTHING_TO_COMMIT
}); // 结束 TC-MRP2001-11

test("TC-MRP2001-12: setBaseBranch 严格分支校验（同名 branch 优先于 tag、拒绝纯 tag/裸 SHA、幂等 0 写、读端对齐且不动工作树）", async (t) => { // 覆盖 AC-07 与 QA-02
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc12-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const originBare = path.join(sandbox, "origin.git"); // 远端 bare
  await fs.mkdir(originBare, { recursive: true }); // 创建目录
  await runGit(originBare, ["init", "--bare", "-b", "main"], { env }); // 初始化 bare

  const repo = await initGitRepo(path.join(sandbox, "repo"), { commitMessage: "c0" }); // 提交 c0
  const shaC0 = (await runGit(repo, ["rev-parse", "HEAD"], { env })).trim(); // 记录 c0 SHA
  await runGit(repo, ["tag", "qa-tag", shaC0], { env }); // 创建仅 tag 的对照 qa-tag
  await runGit(repo, ["tag", "dup-name", shaC0], { env }); // 创建同名 tag 指向 c0

  await fs.writeFile(path.join(repo, "foo.ts"), "c1\n", "utf8"); // 产生提交 c1
  await runGit(repo, ["add", "foo.ts"], { env }); // 暂存
  await runGit(repo, ["commit", "-m", "c1"], { env }); // 提交 c1
  const shaC1 = (await runGit(repo, ["rev-parse", "HEAD"], { env })).trim(); // 记录 c1 SHA
  await runGit(repo, ["branch", "develop", shaC1], { env }); // 创建 develop 分支指向 c1
  await runGit(repo, ["branch", "dup-name", shaC1], { env }); // 创建同名 branch dup-name 指向 c1（与同名 tag 指向不同提交！）
  await runGit(repo, ["remote", "add", "origin", originBare], { env }); // 绑定 origin
  await runGit(repo, ["push", "origin", "refs/heads/develop:refs/heads/review-base"], { env }); // 推送 origin/review-base
  await runGit(repo, ["fetch", "origin"], { env }); // fetch 生成 refs/remotes/origin/review-base

  await fs.writeFile(path.join(repo, "foo.ts"), "c2\n", "utf8"); // 产生提交 c2 作为 HEAD
  await runGit(repo, ["add", "foo.ts"], { env }); // 暂存
  await runGit(repo, ["commit", "-m", "c2"], { env }); // 提交 c2
  await fs.writeFile(path.join(repo, "dirty.txt"), "keep working tree untouched\n", "utf8"); // 工作树未提交文件

  const { rootDir, meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo, baseBranch: "main" }]); // 创建工作区
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock

  // 1. 切换到 develop 并双写 metadata + .multi-repo.json；重复同值返回 changed=false 且 0 次写
  const s1 = await setBaseBranch(mock.api, { workspaceId: "ws-1", repoId: "r1", baseBranch: "develop" }); // 切到 develop
  assert.equal(s1.changed, true); // 断言发生变更
  assert.equal(s1.baseBranch, "develop"); // 断言新值
  assert.equal(mock.writeCount, 1); // 恰写入 1 次
  const mirrorAfter1 = JSON.parse(await fs.readFile(path.join(rootDir, MULTI_REPO_META_FILENAME), "utf8")) as MultiRepoMeta; // 读磁盘镜像
  assert.equal(mirrorAfter1.repos[0]?.baseBranch, "develop"); // 镜像一致

  const s1Idem = await setBaseBranch(mock.api, { workspaceId: "ws-1", repoId: "r1", baseBranch: "develop" }); // 重复同值
  assert.equal(s1Idem.changed, false); // 幂等无变更
  assert.equal(mock.writeCount, 1); // 严格 0 次新增写

  // 2. 切换到 origin/review-base 成功
  const s2 = await setBaseBranch(mock.api, { workspaceId: "ws-1", repoId: "r1", baseBranch: "origin/review-base" }); // 切远端分支
  assert.equal(s2.changed, true); // 断言变更成功

  // 3. 同名 tag 与 branch（dup-name）：设置后 getRepoChanges 必须按 refs/heads/dup-name..HEAD 计算（仅含 c2，不含 c1）
  const sDup = await setBaseBranch(mock.api, { workspaceId: "ws-1", repoId: "r1", baseBranch: "dup-name" }); // 设为同名分支
  assert.equal(sDup.changed, true); // 成功命中 refs/heads/dup-name
  const changesDup = await getRepoChanges(mock.api, "ws-1", "r1"); // 读取真实 getRepoChanges
  const expectedLogShas = (await runGit(repo, ["log", "--format=%H", "refs/heads/dup-name..HEAD"], { env })).trim().split("\n").filter(Boolean); // 对照真实分支范围
  assert.deepEqual(changesDup.repos[0]?.commits.map((c) => c.hash), expectedLogShas); // 必须完全一致（仅 c2）
  assert.equal(expectedLogShas.length, 1); // 确认不是 tag 对照结果的 2 条

  // 4. 缺失分支、仅 tag（qa-tag）、裸 SHA（shaC0）均以 [BRANCH_NOT_FOUND] 拒绝，元数据和工作树不动
  const writesBeforeReject = mock.writeCount; // 记录拒绝前写次数
  for (const invalidBase of ["no-such-branch", "qa-tag", shaC0]) { // 逐一测试非法基准
    await assert.rejects( // 断言拒绝并携带 [BRANCH_NOT_FOUND]
      () => setBaseBranch(mock.api, { workspaceId: "ws-1", repoId: "r1", baseBranch: invalidBase }),
      /\[BRANCH_NOT_FOUND\]/,
    ); // 结束拒绝校验
  } // 结束非法基准循环
  assert.equal(mock.writeCount, writesBeforeReject); // 拒绝场景 0 次写入
  assert.equal(await fs.readFile(path.join(repo, "dirty.txt"), "utf8"), "keep working tree untouched\n"); // 工作树丝毫未动
  assert.equal((await runGit(repo, ["rev-parse", "--abbrev-ref", "HEAD"], { env })).trim(), "main"); // 当前分支未切换

  // 5. 读端 resolveOptionalBaseRef 对旧元数据植入的纯 tag 与裸 SHA 必须返回 null（绝不误当作有效范围）
  assert.equal(await resolveOptionalBaseRef(repo, "qa-tag"), null); // 拒绝纯 tag
  assert.equal(await resolveOptionalBaseRef(repo, shaC0), null); // 拒绝裸 SHA
  assert.equal(await resolveOptionalBaseRef(repo, "dup-name"), "refs/heads/dup-name"); // 同名优先返回分支 ref
}); // 结束 TC-MRP2001-12

test("TC-MRP2001-13: 7 类已阅边界 + symlink/chmod + 10MiB-1/10MiB/10MiB+1 同尺寸同 mtime 改写零漏失", async (t) => { // 覆盖 AC-08/09 与 DEC-02
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc13-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const repo = await initGitRepo(path.join(sandbox, "repo"), { // 初始化普通仓
    files: {
      "tracked.txt": "base\n", // 普通 tracked
      "bin.dat": Buffer.alloc(600 * 1024, 0x00), // 600 KiB NUL 二进制
      "del.txt": "to delete\n", // 已删文件
      "ren-old.txt": "rename body\n", // 重命名基线
      "mode.sh": "#!/bin/sh\necho 1\n", // chmod 文件
    }, // 结束初始文件
  }); // 结束初始化
  const unbornRepo = await initGitRepo(path.join(sandbox, "unborn"), { unborn: true, files: { "u.txt": "u1\n" } }); // unborn 仓

  const { meta } = await createWorkspaceFixture(sandbox, [ // 创建双仓工作区
    { id: "r1", alias: "api", worktreePath: repo }, // 主仓
    { id: "ru", alias: "unborn", worktreePath: unbornRepo }, // unborn 仓
  ]); // 结束构造
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock

  // 1. unborn Stage/Unstage 同 hash，改内容变 hash
  const uH1 = await computeSingleWorktreeHash(unbornRepo, "u.txt", { env }); // untracked hash
  await runGit(unbornRepo, ["add", "u.txt"], { env }); // Stage
  assert.equal(await computeSingleWorktreeHash(unbornRepo, "u.txt", { env }), uH1); // Stage 后 hash 不变
  await runGit(unbornRepo, ["rm", "--cached", "u.txt"], { env }); // Unstage
  assert.equal(await computeSingleWorktreeHash(unbornRepo, "u.txt", { env }), uH1); // Unstage 后 hash 不变
  await fs.writeFile(path.join(unbornRepo, "u.txt"), "u2\n", "utf8"); // 改内容
  assert.notEqual(await computeSingleWorktreeHash(unbornRepo, "u.txt", { env }), uH1); // 改内容后 hash 必变

  // 2. 普通 tracked Stage/Unstage 同 hash，改内容变 hash，并与独立流式 SHA-256 及 getRepoChanges.worktreeHashes 100% 同源
  await fs.writeFile(path.join(repo, "tracked.txt"), "edited\n", "utf8"); // 修改 tracked
  const tH1 = await computeSingleWorktreeHash(repo, "tracked.txt", { env }); // 计算 hash
  const headOidTracked = (await runGit(repo, ["rev-parse", "HEAD:tracked.txt"], { env })).trim(); // 读取 HEAD blob OID
  const wtShaTracked = await independentSha256File(path.join(repo, "tracked.txt")); // 独立流式 SHA-256
  const expectedFormula = crypto.createHash("sha256").update(`v1\x00${headOidTracked}\x00file\x00100644\x00${wtShaTracked}`, "utf8").digest("hex").slice(0, 16); // 按 03 §4.6 公式对照（模板字面量用 \x00 满足 esbuild 严格模式）
  assert.equal(tH1, expectedFormula); // 必须与规格公式逐字一致
  await runGit(repo, ["add", "tracked.txt"], { env }); // Stage
  assert.equal(await computeSingleWorktreeHash(repo, "tracked.txt", { env }), tH1); // Stage 不变
  const changesTracked = await getRepoChanges(mock.api, "ws-1", "r1"); // 读取快照 worktreeHashes
  assert.equal(changesTracked.repos[0]?.worktreeHashes?.["tracked.txt"], tH1); // 与 getRepoChanges.worktreeHashes 完全同源
  await runGit(repo, ["restore", "--staged", "tracked.txt"], { env }); // Unstage
  assert.equal(await computeSingleWorktreeHash(repo, "tracked.txt", { env }), tH1); // Unstage 不变
  await fs.writeFile(path.join(repo, "tracked.txt"), "edited-2\n", "utf8"); // 改内容
  assert.notEqual(await computeSingleWorktreeHash(repo, "tracked.txt", { env }), tH1); // 改内容必变

  // 3. 600 KiB NUL 二进制 Stage/Unstage 同 hash
  const binBuf = Buffer.alloc(600 * 1024, 0x00); // 600 KiB 全 NUL
  binBuf[100] = 0x7f; // 改动一字节
  await fs.writeFile(path.join(repo, "bin.dat"), binBuf); // 写入修改
  const bH1 = await computeSingleWorktreeHash(repo, "bin.dat", { env }); // 计算 hash
  await runGit(repo, ["add", "bin.dat"], { env }); // Stage
  assert.equal(await computeSingleWorktreeHash(repo, "bin.dat", { env }), bH1); // Stage 不变
  await runGit(repo, ["restore", "--staged", "bin.dat"], { env }); // Unstage
  assert.equal(await computeSingleWorktreeHash(repo, "bin.dat", { env }), bH1); // Unstage 不变

  // 4. 已删路径 Stage/Unstage 同 hash
  await fs.unlink(path.join(repo, "del.txt")); // 删除文件
  const dH1 = await computeSingleWorktreeHash(repo, "del.txt", { env }); // 计算已删 hash
  await runGit(repo, ["add", "del.txt"], { env }); // Stage 删除
  assert.equal(await computeSingleWorktreeHash(repo, "del.txt", { env }), dH1); // Stage 不变
  await runGit(repo, ["restore", "--staged", "del.txt"], { env }); // Unstage 删除
  assert.equal(await computeSingleWorktreeHash(repo, "del.txt", { env }), dH1); // Unstage 不变

  // 5. rename 新路径 Unstage 前后同 hash
  await runGit(repo, ["mv", "ren-old.txt", "ren-new.txt"], { env }); // 暂存 rename
  const rH1 = await computeSingleWorktreeHash(repo, "ren-new.txt", { env }); // 计算新路径 hash
  await runGit(repo, ["restore", "--staged", "ren-old.txt", "ren-new.txt"], { env }); // Unstage rename
  assert.equal(await computeSingleWorktreeHash(repo, "ren-new.txt", { env }), rH1); // Unstage 后仍同 hash

  // 6. 叶子 symlink 改外部目标内容 hash 不变，改链接文本 hash 必变；chmod 改可执行位 hash 必变
  const extTarget = path.join(sandbox, "ext-target.txt"); // 外部目标文件
  await fs.writeFile(extTarget, "ext-1\n", "utf8"); // 写外部内容
  const symPath = path.join(repo, "sym.txt"); // 叶子 symlink
  await fs.symlink(extTarget, symPath); // 创建链接
  const sH1 = await computeSingleWorktreeHash(repo, "sym.txt", { env }); // 计算链接 hash
  await fs.writeFile(extTarget, "ext-2-changed\n", "utf8"); // 修改外部文件内容
  assert.equal(await computeSingleWorktreeHash(repo, "sym.txt", { env }), sH1); // 外部文件内容改动不影响链接 hash
  await fs.unlink(symPath); // 删除旧链接
  await fs.symlink(path.join(sandbox, "other-target.txt"), symPath); // 改链接目标文本
  assert.notEqual(await computeSingleWorktreeHash(repo, "sym.txt", { env }), sH1); // 链接文本改动 hash 必变

  const mH1 = await computeSingleWorktreeHash(repo, "mode.sh", { env }); // 修改权限前 hash
  fsSync.chmodSync(path.join(repo, "mode.sh"), 0o755); // 添加可执行位
  assert.notEqual(await computeSingleWorktreeHash(repo, "mode.sh", { env }), mH1); // chmod 后 hash 必变

  // 7. DATA-08 三种大文件尺寸（10MiB-1、10MiB、10MiB+1）：Stage/Unstage 保持已阅，等长同 mtime 改写 100% 变 stale（0 漏报）
  const TEN_MIB = 10 * 1024 * 1024; // 10 MiB 常量
  const fixedDate = new Date("2026-01-01T00:00:00.000Z"); // 固定 UTC mtime
  for (const [label, size] of [
    ["10m-minus-1", TEN_MIB - 1], // 10MiB - 1
    ["10m-exact", TEN_MIB], // 10MiB 整
    ["10m-plus-1", TEN_MIB + 1], // 10MiB + 1
  ] as const) { // 逐尺寸验证
    const fname = `big-${label}.bin`; // 文件名
    const fpath = path.join(repo, fname); // 文件绝对路径
    const buf1 = Buffer.alloc(size, 0x41); // 全 'A' 缓冲区
    await fs.writeFile(fpath, buf1); // 写出初版
    await fs.utimes(fpath, fixedDate, fixedDate); // 锁定 mtime
    const stat1 = await fs.stat(fpath); // 记录初版 stat

    const rev1 = await setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "r1", path: fname, reviewed: true }); // 标为已阅
    await runGit(repo, ["add", fname], { env }); // Stage 大文件
    assert.equal(await computeSingleWorktreeHash(repo, fname, { env }), rev1.worktreeHash); // Stage 保持已阅
    await runGit(repo, ["restore", "--staged", fname], { env }); // Unstage 大文件
    assert.equal(await computeSingleWorktreeHash(repo, fname, { env }), rev1.worktreeHash); // Unstage 保持已阅

    // 等长改写末尾单字节并恢复完全相同的 mtime
    const buf2 = Buffer.alloc(size, 0x41); // 同尺寸缓冲区
    buf2[size - 1] = 0x42; // 仅改末尾 1 字节
    await fs.writeFile(fpath, buf2); // 覆写
    await fs.utimes(fpath, fixedDate, fixedDate); // 恢复完全相同 mtime
    const stat2 = await fs.stat(fpath); // 读取改写后 stat
    assert.equal(stat2.size, stat1.size); // 证实尺寸完全一致
    assert.equal(stat2.mtimeMs, stat1.mtimeMs); // 证实 mtime 完全一致

    const hashAfter = await computeSingleWorktreeHash(repo, fname, { env }); // 重算流式 hash
    assert.notEqual(hashAfter, rev1.worktreeHash, `${label} 同尺寸同 mtime 改写必须检测出变化（0 漏报）`); // 确认变 stale
    const batchMap = await computeRepoWorktreeHashes(repo, [fname], { env }); // 验证批量计算同源
    assert.equal(batchMap[fname], hashAfter); // 批算与单算完全一致
  } // 结束三尺寸验证循环
}); // 结束 TC-MRP2001-13

test("TC-MRP2001-14: 已阅持久化、无改动报 FILE_NOT_CHANGED、Commit/Discard 自动回收与 prune 镜像故障不回滚 Git 及后续恢复", async (t) => { // 覆盖 AC-08/09
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc14-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const repoA = await initGitRepo(path.join(sandbox, "repo-a"), { files: { "a1.txt": "1\n", "a2.txt": "2\n", "clean.txt": "c\n" } }); // A 仓
  const repoB = await initGitRepo(path.join(sandbox, "repo-b"), { files: { "b1.txt": "1\n" } }); // 兄弟 B 仓
  const { rootDir, meta } = await createWorkspaceFixture(sandbox, [ // 双仓工作区
    { id: "ra", alias: "api", worktreePath: repoA }, // A 仓
    { id: "rb", alias: "web", worktreePath: repoB }, // B 仓
  ]); // 结束构造
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock

  // 1. 无改动文件标已阅报 [FILE_NOT_CHANGED]
  await assert.rejects( // 断言拒绝无改动文件
    () => setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "ra", path: "clean.txt", reviewed: true }),
    /\[FILE_NOT_CHANGED\]/,
  ); // 结束无改动拒绝校验

  // 2. 双写持久化、幂等重复设置与取消、以及 Commit/Discard 自动回收并保留兄弟仓 key
  await fs.writeFile(path.join(repoA, "a1.txt"), "1-mod\n", "utf8"); // 改 A.a1
  await fs.writeFile(path.join(repoA, "a2.txt"), "2-mod\n", "utf8"); // 改 A.a2
  await fs.writeFile(path.join(repoB, "b1.txt"), "1-mod\n", "utf8"); // 改 B.b1

  const revA1 = await setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "ra", path: "a1.txt", reviewed: true }); // 标 A.a1 已阅
  const writesAfterA1 = mock.writeCount; // 记录写次数
  const revA1Dup = await setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "ra", path: "a1.txt", reviewed: true }); // 幂等重复标已阅
  assert.equal(revA1Dup.worktreeHash, revA1.worktreeHash); // 指纹一致
  assert.equal(mock.writeCount, writesAfterA1); // 幂等 0 写

  await setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "ra", path: "a2.txt", reviewed: true }); // 标 A.a2 已阅
  await setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "rb", path: "b1.txt", reviewed: true }); // 标 B.b1 已阅

  // 取消并再次取消 A.a2（验证幂等取消），再重新标回已阅供后续回收测试
  await setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "ra", path: "a2.txt", reviewed: false }); // 取消已阅
  const writesAfterUnrev = mock.writeCount; // 记录写次数
  await setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "ra", path: "a2.txt", reviewed: false }); // 重复取消幂等
  assert.equal(mock.writeCount, writesAfterUnrev); // 幂等 0 写
  await setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "ra", path: "a2.txt", reviewed: true }); // 重新标回已阅

  // Commit A.a1：自动回收 ra:a1.txt，保留 ra:a2.txt（仍有改动）与 rb:b1.txt（兄弟仓）
  await runGit(repoA, ["add", "a1.txt"], { env }); // 暂存 a1.txt
  const commitRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "ra", action: "commit", message: "commit a1" }, { env }); // 提交 a1
  assert.equal(commitRes.ok, true); // 提交成功
  assert.equal(commitRes.prunedReviewedCount, 1); // 回收 1 个 key
  assert.equal("ra:a1.txt" in mock.getMeta("ws-1").reviewedHashes, false); // ra:a1.txt 已回收
  assert.equal("ra:a2.txt" in mock.getMeta("ws-1").reviewedHashes, true); // ra:a2.txt 保留
  assert.equal("rb:b1.txt" in mock.getMeta("ws-1").reviewedHashes, true); // rb:b1.txt 保留

  // 3. 注入 pruneRepoReviewedHashes 镜像写失败（将 .multi-repo.json 替换为不可写目录）：Git Commit 保留成功、元数据补偿回旧值、故障解除后经正常 discardFile 重触发回收清理残余 key
  await fs.writeFile(path.join(repoA, "a1.txt"), "1-mod2\n", "utf8"); // 再次修改 a1
  await setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "ra", path: "a1.txt", reviewed: true }); // 标 a1 已阅
  await runGit(repoA, ["add", "a1.txt"], { env }); // 暂存 a1

  const mirrorPath = path.join(rootDir, MULTI_REPO_META_FILENAME); // 镜像文件路径
  await fs.unlink(mirrorPath); // 先删镜像文件
  await fs.mkdir(mirrorPath); // 替换为同名目录制造 rename EISDIR 故障

  const commitWithPruneFail = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "ra", action: "commit", message: "commit while mirror broken" }, { env }); // 执行提交
  assert.equal(commitWithPruneFail.ok, true); // Git 提交必须保持成功不被 prune 拖垮
  assert.equal(commitWithPruneFail.prunedReviewedCount, 0); // 回收降级返回 0
  assert.equal("ra:a1.txt" in mock.getMeta("ws-1").reviewedHashes, true); // 补偿回滚后旧 key 仍在 metadata 可观察

  // 撤销镜像故障，对同仓另一有效改动 a2.txt 执行 discardFile 触发正常回收，断言 ra:a1.txt 与 ra:a2.txt 均被清除，兄弟仓 rb:b1.txt 保留
  await fs.rmdir(mirrorPath); // 移除故障目录
  await writeMetaMirrorFile(rootDir, mock.getMeta("ws-1")); // 恢复正常镜像文件
  const discardA2 = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "ra", action: "discardFile", path: "a2.txt" }, { env }); // Discard a2.txt
  assert.equal(discardA2.ok, true); // Discard 成功
  assert.equal(discardA2.prunedReviewedCount, 2); // 一次清理残余 ra:a1.txt 与刚清空的 ra:a2.txt
  const finalMeta = mock.getMeta("ws-1"); // 读取最终 metadata
  const finalMirror = JSON.parse(await fs.readFile(mirrorPath, "utf8")) as MultiRepoMeta; // 读取最终镜像
  assert.deepEqual(finalMirror.reviewedHashes, finalMeta.reviewedHashes); // 两侧完全一致
  assert.equal("ra:a1.txt" in finalMeta.reviewedHashes, false); // 残余 key 已清除
  assert.equal("ra:a2.txt" in finalMeta.reviewedHashes, false); // 当前 key 已清除
  assert.equal("rb:b1.txt" in finalMeta.reviewedHashes, true); // 兄弟仓 key 完整保留
}); // 结束 TC-MRP2001-14

test("TC-MRP2001-15: withWorkspaceLock 串行化并发 setFileReviewed/setBaseBranch/prune + 镜像失败补偿与双失败结构化错误", async (t) => { // 覆盖并发锁与补偿
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc15-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const repoA = await initGitRepo(path.join(sandbox, "repo-a"), { files: { "f1.txt": "1\n", "f2.txt": "2\n" } }); // A 仓
  const repoB = await initGitRepo(path.join(sandbox, "repo-b")); // B 仓
  await runGit(repoB, ["branch", "develop", "main"], { env }); // 为 B 仓建 develop 分支
  await fs.writeFile(path.join(repoA, "f1.txt"), "1-mod\n", "utf8"); // 改 f1
  await fs.writeFile(path.join(repoA, "f2.txt"), "2-mod\n", "utf8"); // 改 f2

  const { rootDir, meta } = await createWorkspaceFixture(sandbox, [ // 构造双仓工作区
    { id: "ra", alias: "api", worktreePath: repoA }, // A 仓
    { id: "rb", alias: "web", worktreePath: repoB }, // B 仓
  ]); // 结束构造
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock

  // 1. 并发 setFileReviewed(A) 与 setBaseBranch(B)：通过第一次 setMetadata 屏障验证第二次尚未进入写段，释放后两项均持久化且双端一致
  let releaseWrite1!: () => void; // 第一次写屏障释放函数
  const write1Gate = new Promise<void>((resolve) => { releaseWrite1 = resolve; }); // 屏障 Promise
  let write1Entered!: () => void; // 通知测试已进入第一次写段
  const write1Started = new Promise<void>((resolve) => { write1Entered = resolve; }); // 已进入写段信号
  let concurrentOverlap = false; // 检测并发写段重叠标志
  let inWrite = false; // 当前是否在 setMetadata 中

  mock.setWriteHook(async (_wsId, _patch, callIndex) => { // 安装写屏障与重叠检测钩子
    if (inWrite) concurrentOverlap = true; // 若发生重叠立刻标记
    inWrite = true; // 置入写标志
    try { // 在首次写入时挂起等待放行
      if (callIndex === 1) { // 仅拦第一次写入
        write1Entered(); // 通知外部已进入
        await write1Gate; // 等待放行
      } // 结束首次拦截
    } finally { // 退出时清除标记
      inWrite = false; // 复位写标志
    } // 结束 finally
  }); // 结束钩子安装

  const pRev = setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "ra", path: "f1.txt", reviewed: true }); // 发起已阅写
  await write1Started; // 等待首个任务进入写段
  const pBase = setBaseBranch(mock.api, { workspaceId: "ws-1", repoId: "rb", baseBranch: "develop" }); // 并发发起切 Base
  await new Promise((r) => setTimeout(r, 30)); // 短暂让出微任务队列确认第二个调用被锁挡住
  assert.equal(mock.writeCount, 1); // 第二个写操作尚未进入 setMetadata
  releaseWrite1(); // 放行第一个写操作
  await Promise.all([pRev, pBase]); // 等待两者完成

  mock.setWriteHook(null); // 卸下钩子
  assert.equal(concurrentOverlap, false); // 严禁并发写重叠
  assert.equal(mock.writeCount, 2); // 共计恰 2 次写入
  const metaAfterConc = mock.getMeta("ws-1"); // 读内存 metadata
  const mirrorAfterConc = JSON.parse(await fs.readFile(path.join(rootDir, MULTI_REPO_META_FILENAME), "utf8")) as MultiRepoMeta; // 读镜像
  assert.deepEqual(mirrorAfterConc, metaAfterConc); // 两侧完全一致
  assert.equal(metaAfterConc.repos.find((r) => r.id === "rb")?.baseBranch, "develop"); // Base 已持久化
  assert.ok(metaAfterConc.reviewedHashes["ra:f1.txt"]); // 已阅已持久化

  // 2. 并发两个不同 key 已阅写 + prune
  await Promise.all([ // 并发提交 f2 已阅与 prune（保留 f1/f2）
    setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "ra", path: "f2.txt", reviewed: true }),
    pruneRepoReviewedHashes(mock.api, "ws-1", "ra", new Set(["f1.txt", "f2.txt"])),
  ]); // 等待完成
  assert.ok(mock.getMeta("ws-1").reviewedHashes["ra:f2.txt"]); // f2 已阅未丢失

  // 3. 镜像写失败 -> 补偿恢复旧 metadata；补偿也失败 -> 抛出明确结构化错误
  const mirrorPath = path.join(rootDir, MULTI_REPO_META_FILENAME); // 镜像路径
  const metaBeforeFail = mock.getMeta("ws-1"); // 记录故障前权威元数据
  await fs.unlink(mirrorPath); // 删除镜像文件
  await fs.mkdir(mirrorPath); // 替换为目录触发 rename 失败

  const writesBeforeSingleFail = mock.writeCount; // 记录写次数
  await assert.rejects(() => setBaseBranch(mock.api, { workspaceId: "ws-1", repoId: "rb", baseBranch: "main" })); // 镜像写失败应抛错
  assert.equal(mock.writeCount, writesBeforeSingleFail + 2); // 1 次写入 + 1 次补偿回滚
  assert.deepEqual(mock.getMeta("ws-1"), metaBeforeFail); // 补偿后 metadata 恢复旧值

  // 制造补偿写也失败（第 2 次 setMetadata 抛错）
  const baseCalls = mock.writeCount; // 记录基准调用序号
  mock.setWriteHook(async (_wsId, _patch, callIndex) => { // 仅令补偿写入抛错
    if (callIndex === baseCalls + 2) { // 命中补偿写
      throw new Error("simulated compensation failure"); // 抛出模拟补偿异常
    } // 结束判断
  }); // 结束钩子安装
  await assert.rejects( // 断言抛出含补偿失败说明的错误
    () => setBaseBranch(mock.api, { workspaceId: "ws-1", repoId: "rb", baseBranch: "main" }),
    /补偿|回滚/,
  ); // 结束双失败断言
  mock.setWriteHook(null); // 清理钩子
  await fs.rmdir(mirrorPath); // 撤销镜像故障
  await writeMetaMirrorFile(rootDir, mock.getMeta("ws-1")); // 恢复镜像
}); // 结束 TC-MRP2001-15

test("TC-MRP2001-16: MultiRepoWatcherRegistry.notifyWorkspace 在 inFlight 期间经 urgentRerun <300ms 推送新 metaFingerprint（零重复/零串扰/零残留）", async (t) => { // 覆盖 AC-13 与 QA-06
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc16-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const repoA = await initGitRepo(path.join(sandbox, "repo-a")); // 仓 A
  const { meta: meta1 } = await createWorkspaceFixture(sandbox, [{ id: "ra", alias: "api", worktreePath: repoA }]); // 工作区 1
  const { meta: meta2 } = await createWorkspaceFixture(path.join(sandbox, "ws2"), [{ id: "r2", alias: "other", worktreePath: repoA }]); // 另一工作区 2
  const mock = createMockPaseo({ "ws-1": meta1, "ws-2": meta2 }); // 装载双工作区

  const registry = new MultiRepoWatcherRegistry(); // 创建 Watcher 注册中心
  const ctrl1 = new AbortController(); // 订阅者 1 控制器
  const ctrl2 = new AbortController(); // 订阅者 2 控制器
  const ctrlOther = new AbortController(); // 另一工作区订阅者控制器
  const pushed1: WorkspaceSummary[] = []; // 订阅者 1 收到事件列表
  const pushed2: WorkspaceSummary[] = []; // 订阅者 2 收到事件列表
  const pushedOther: WorkspaceSummary[] = []; // 另一工作区收到事件列表

  const noopWatchFs = (() => ({ on() {}, close() {} })) as unknown as typeof fsSync.watch; // 静音 fs.watch 排除内核事件干扰

  // 控制首轮刷新在采到旧元数据后持住 inFlight 屏障（MOCK-MRP2001-02）
  let holdNextRefresh = false; // 是否拦截下一次 getSummary
  let releaseInFlight!: () => void; // 屏障释放函数
  let inFlightGate = Promise.resolve(); // 屏障 Promise
  let inFlightEntered!: () => void; // 通知外部首轮已进入 inFlight
  let inFlightStarted = Promise.resolve(); // 进入信号 Promise

  const controlledGetSummary = async (paseo: ProvisionerPaseoApi, workspaceId: string): Promise<WorkspaceSummary> => { // 可控摘要采集接缝
    const summary = await getWorkspaceSummary(paseo, workspaceId); // 先采到当前快照（含当前 metaFingerprint）
    if (workspaceId === "ws-1" && holdNextRefresh) { // 命中拦截点后持住 inFlight
      holdNextRefresh = false; // 单次拦截
      inFlightEntered(); // 通知已进入 inFlight
      await inFlightGate; // 保持在途状态
    } // 结束拦截
    return summary; // 返回旧快照
  }; // 结束可控采集器

  try { // 确保异常时彻底清理全部订阅与句柄
    const makeCtx = (bucket: WorkspaceSummary[], signal: AbortSignal): PluginSubscriptionContext<WorkspaceSummary> => ({ // 构造订阅上下文
      paseo: mock.api as unknown as PluginSubscriptionContext<WorkspaceSummary>["paseo"], // 绑定 Mock Paseo
      signal, // 绑定取消信号
      async push(ev) { bucket.push(ev); }, // 被动记录推送的 WorkspaceSummary
    }); // 结束上下文构造

    registry.watchWorkspace(mock.api, "ws-1", makeCtx(pushed1, ctrl1.signal), { debounceMs: 500, watchFs: noopWatchFs, getSummary: controlledGetSummary }); // 订阅 1（长 debounce 500ms 凸显 urgentRerun 绕过）
    registry.watchWorkspace(mock.api, "ws-1", makeCtx(pushed2, ctrl2.signal), { debounceMs: 500, watchFs: noopWatchFs }); // 订阅 2
    registry.watchWorkspace(mock.api, "ws-2", makeCtx(pushedOther, ctrlOther.signal), { debounceMs: 500, watchFs: noopWatchFs }); // 另工作区订阅

    // 等待初始基线快照全部送达
    const waitUntil = async (fn: () => boolean, timeoutMs = 3000) => { // 简单事件等待辅助
      const start = performance.now(); // 记录起点
      while (performance.now() - start < timeoutMs) { // 循环等待直至条件成立
        if (fn()) return; // 满足立即返回
        await new Promise((r) => setTimeout(r, 10)); // 10ms 间隔等待
      } // 结束循环
      throw new Error("waitUntil timeout"); // 超时抛错
    }; // 结束 waitUntil

    await waitUntil(() => pushed1.length >= 1 && pushed2.length >= 1 && pushedOther.length >= 1); // 等待基线完成
    const oldFp = computeMetaFingerprint(mock.getMeta("ws-1")); // 计算基线 metaFingerprint
    assert.equal(pushed1[0]?.metaFingerprint, oldFp); // 断言基线携带正确 metaFingerprint

    // 1. 空闲态触发 notifyWorkspace：更新已阅元数据后调用，验证 <300ms 收到新 metaFingerprint（不经过 500ms 防抖）
    const updatedMeta1: MultiRepoMeta = { ...mock.getMeta("ws-1"), reviewedHashes: { "ra:foo.ts": "0123456789abcdef" } }; // 仅改 reviewedHashes
    const expectedFp1 = computeMetaFingerprint(updatedMeta1); // 计算新指纹
    mock.setMetaDirect("ws-1", updatedMeta1); // 更新元数据
    const otherCountBefore = pushedOther.length; // 记录另工作区基线数

    const tIdleStart = performance.now(); // 记录空闲触发单调起点
    registry.notifyWorkspace("ws-1"); // 触发加急通知
    await waitUntil(() => pushed1.some((e) => e.metaFingerprint === expectedFp1) && pushed2.some((e) => e.metaFingerprint === expectedFp1)); // 等待双订阅收到
    const idleElapsedMs = performance.now() - tIdleStart; // 计算空闲触发推送耗时
    assert.ok(idleElapsedMs < 300, `空闲态 notifyWorkspace 推送耗时 ${idleElapsedMs.toFixed(1)}ms 必须 <300ms`); // 断言 <300ms

    // 2. 在途态（inFlight=true）触发两次 notifyWorkspace：释放屏障后经 urgentRerun 在 <300ms 立即重扫并各仅收 1 次新值
    inFlightGate = new Promise<void>((resolve) => { releaseInFlight = resolve; }); // 重建屏障
    inFlightStarted = new Promise<void>((resolve) => { inFlightEntered = resolve; }); // 重建进入信号
    holdNextRefresh = true; // 激活下一次刷新持住 inFlight

    // 先做一次中间更新触发首轮刷新并卡在 inFlight
    const midMeta: MultiRepoMeta = { ...updatedMeta1, reviewedHashes: { "ra:foo.ts": "1111111111111111" } }; // 中间态元数据
    mock.setMetaDirect("ws-1", midMeta); // 写入中间态
    registry.notifyWorkspace("ws-1"); // 触发首轮进入 inFlight
    await inFlightStarted; // 确认订阅 1 处于 inFlight=true

    // 在途期间写入最终元数据并连续调用两次 notifyWorkspace
    const finalMeta: MultiRepoMeta = { ...midMeta, reviewedHashes: { "ra:foo.ts": "2222222222222222" } }; // 最终态元数据
    const expectedFinalFp = computeMetaFingerprint(finalMeta); // 计算最终 metaFingerprint
    mock.setMetaDirect("ws-1", finalMeta); // 写入最终态
    registry.notifyWorkspace("ws-1"); // 第一次在途加急通知
    registry.notifyWorkspace("ws-1"); // 第二次在途加急通知（应合并为 1 次重跑）

    const tInFlightRelease = performance.now(); // 记录屏障释放单调起点
    releaseInFlight(); // 释放首轮屏障
    await waitUntil(() => pushed1.some((e) => e.metaFingerprint === expectedFinalFp) && pushed2.some((e) => e.metaFingerprint === expectedFinalFp)); // 等待收到最终指纹
    const inFlightElapsedMs = performance.now() - tInFlightRelease; // 计算释放至推送耗时
    assert.ok(inFlightElapsedMs < 300, `在途态 urgentRerun 推送耗时 ${inFlightElapsedMs.toFixed(1)}ms 必须 <300ms`); // 断言 <300ms

    // 稍候确认无重复推送、另一工作区 0 事件
    await new Promise((r) => setTimeout(r, 80)); // 等待潜在冗余推送
    assert.equal(pushed1.filter((e) => e.metaFingerprint === expectedFinalFp).length, 1); // 订阅 1 恰收 1 次最终值
    assert.equal(pushed2.filter((e) => e.metaFingerprint === expectedFinalFp).length, 1); // 订阅 2 恰收 1 次最终值
    assert.equal(pushedOther.length, otherCountBefore); // 另工作区 0 串扰

    // 3. 退订后零残留
    ctrl1.abort(); // 取消订阅 1
    ctrl2.abort(); // 取消订阅 2
    ctrlOther.abort(); // 取消另工作区订阅
    const countAfterAbort = pushed1.length; // 记录退订后计数
    mock.setMetaDirect("ws-1", { ...finalMeta, reviewedHashes: { "ra:foo.ts": "3333333333333333" } }); // 再次改元数据
    registry.notifyWorkspace("ws-1"); // 触发通知
    await new Promise((r) => setTimeout(r, 50)); // 稍等确认零事件
    assert.equal(pushed1.length, countAfterAbort); // 退订后 0 事件
    assert.equal(registry.activeCount, 0); // 活跃订阅归零
  } finally { // 兜底回收
    ctrl1.abort(); // 释放订阅 1
    ctrl2.abort(); // 释放订阅 2
    ctrlOther.abort(); // 释放另工作区订阅
    registry.disposeAll(); // 清理全部资源
  } // 结束 finally
}); // 结束 TC-MRP2001-16

test("TC-MRP2001-17: runGitWithStdin 字节保真、apply --check 失败零落盘与 GIT_TIMEOUT 超时预算/子进程回收", async (t) => { // 覆盖底层执行器可靠性
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc17-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  assert.equal(GIT_WRITE_TIMEOUT_MS, 15_000); // 核对常规写操作默认超时 15s
  assert.equal(GIT_PUSH_TIMEOUT_MS, 60_000); // 核对 Push 默认超时 60s

  const env = buildIsolatedGitEnv(); // 隔离环境
  const repo = await initGitRepo(path.join(sandbox, "repo"), { files: { "a.txt": "line1\r\nline2" } }); // 含 CRLF 与无尾换行样本

  // 1. runGitWithStdin 原始 Buffer stdin 字节保真（通过 hash-object --stdin 校验 SHA-1）
  const rawBuf = Buffer.from("hello\r\nno-eof-newline", "utf8"); // 含 CRLF 且无尾换行
  const oid = (await runGitWithStdin(repo, ["hash-object", "--stdin"], rawBuf, { env })).trim(); // 经 stdin 写入计算 blob OID
  const expectedOid = crypto.createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${rawBuf.length}\x00`), rawBuf])).digest("hex"); // 独立计算 Git blob SHA-1（模板字面量用 \x00 满足 esbuild 严格模式）
  assert.equal(oid, expectedOid); // 证实 stdin 零篡改原字节传递

  // 2. apply --check 失败时正式 apply 0 次且返回 HUNK_STALE
  await fs.writeFile(path.join(repo, "a.txt"), "line1-mod\r\nline2", "utf8"); // 修改文件
  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo }]); // 创建工作区
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock
  const validDiff = await getFileDiff(mock.api, { workspaceId: "ws-1", repoId: "r1", path: "a.txt", scope: "unstaged" }); // 获取合法 hash

  const checkFailWrapper = await createGitWrapperDir( // 拦截 apply --check 令其失败并记录全部 apply 调用
    sandbox,
    [
      'case "$*" in',
      '  *"apply --check"*) echo "APPLY_CHECK" >> "$LOG_FILE"; echo "error: patch failed" >&2; exit 1 ;;',
      '  *apply*) echo "APPLY_REAL" >> "$LOG_FILE" ;;',
      "esac",
    ].join("\n"),
  ); // 结束包装脚本
  const checkFailRes = await executeGitAction(
    mock.api,
    { workspaceId: "ws-1", repoId: "r1", action: "stageHunk", path: "a.txt", hunkIndex: 0, expectedDiffHash: validDiff.diffHash },
    { env: checkFailWrapper.env },
  ); // 执行 stageHunk
  assert.equal(checkFailRes.ok, false); // 断言拒绝
  assert.equal(checkFailRes.code, "HUNK_STALE"); // 断言返回 HUNK_STALE
  const applyLog = await fs.readFile(checkFailWrapper.logFile, "utf8"); // 读取调用日志
  assert.match(applyLog, /APPLY_CHECK/); // 命中了 --check
  assert.equal(applyLog.includes("APPLY_REAL"), false); // 正式 apply 调用 0 次

  // 3. 超时注入覆盖 GIT_TIMEOUT 且锁释放后可恢复
  const hangWrapper = await createGitWrapperDir( // 对 status 注入永不退出的挂起进程
    sandbox,
    'if [ "$1" = "commit" ]; then sleep 10; exit 0; fi',
  ); // 结束挂起脚本
  await runGit(repo, ["add", "a.txt"], { env }); // 暂存文件以进入 commit 命令
  const timeoutRes = await executeGitAction(
    mock.api,
    { workspaceId: "ws-1", repoId: "r1", action: "commit", message: "timeout test" },
    { env: hangWrapper.env, timeoutMs: 120 },
  ); // 以 120ms 短超时执行 commit
  assert.equal(timeoutRes.ok, false); // 断言超时失败
  assert.equal(timeoutRes.code, "GIT_TIMEOUT"); // 断言分类 GIT_TIMEOUT

  // 确认超时后仓锁已释放，后续正常操作可执行
  const afterTimeoutOk = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "commit", message: "recover ok" }, { env }); // 正常环境重试
  assert.equal(afterTimeoutOk.ok, true); // 重试成功证明锁已释放
}); // 结束 TC-MRP2001-17

test("TC-MRP2001-18: probeCanAmend 在 HEAD/上游比较/远端包含探测分别异常时 fail-closed 为 false 且 0 次 commit --amend", async (t) => { // 覆盖 fail-closed 安全性
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc18-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const originBare = path.join(sandbox, "origin.git"); // 远端 bare
  await fs.mkdir(originBare, { recursive: true }); // 创建目录
  await runGit(originBare, ["init", "--bare", "-b", "main"], { env }); // 初始化 bare

  const repo = await initGitRepo(path.join(sandbox, "repo"), { commitMessage: "c1" }); // 初始化仓
  await runGit(repo, ["remote", "add", "origin", originBare], { env }); // 绑定 origin
  await runGit(repo, ["push", "-u", "origin", "main"], { env }); // 推 c1 建立 upstream
  await fs.writeFile(path.join(repo, "foo.ts"), "c2\n", "utf8"); // 产生未推本地提交 c2（本应可 Amend）
  await runGit(repo, ["add", "foo.ts"], { env }); // 暂存
  await runGit(repo, ["commit", "-m", "c2 unpushed"], { env }); // 提交 c2

  // 确认正常情况下确实可 Amend
  assert.equal((await probeCanAmend(repo, { env })).canAmend, true); // 基线应为可 Amend

  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo }]); // 创建工作区
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock
  const headBefore = (await runGit(repo, ["rev-parse", "HEAD"], { env })).trim(); // 记录原 HEAD

  const faultCases = [ // 3 个探测故障注入点
    { name: "HEAD probe fail", match: '*"rev-parse --verify --quiet HEAD^{commit}"*' }, // 1. HEAD 探测退出 128
    { name: "upstream rev-list fail", match: '*"rev-list --count @{u}..HEAD"*' }, // 2. 上游比较探测退出 128
    { name: "remote contains fail", match: '*"branch -r --contains HEAD"*' }, // 3. 远端包含探测退出 128
  ] as const; // 结束故障清单

  for (const fc of faultCases) { // 逐一注入故障并断言 fail-closed
    const w = await createGitWrapperDir( // 构造单点故障包装脚本
      sandbox,
      [
        'case "$*" in',
        `  ${fc.match}) echo "HIT" >> "$LOG_FILE"; echo "fatal: injected probe fault" >&2; exit 128 ;;`,
        '  *"commit --amend"*) echo "AMEND_CALLED" >> "$LOG_FILE" ;;',
        "esac",
      ].join("\n"),
    ); // 结束包装构造

    const probe = await probeCanAmend(repo, { env: w.env }); // 执行探测
    assert.equal(probe.canAmend, false, `${fc.name} 必须 fail-closed 为 false`); // 断言禁用
    assert.equal(probe.lastCommitMessage, undefined, `${fc.name} 禁止返回 lastCommitMessage`); // 断言无说明

    // 经 executeGitAction 发起 Amend 必须被拒且真实 git commit --amend 调用 0 次
    await fs.writeFile(w.logFile, "", "utf8"); // 清空日志
    const actionRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "commit", message: "blocked", amend: true }, { env: w.env }); // 尝试 Amend
    assert.equal(actionRes.ok, false); // 断言拒绝
    assert.equal(actionRes.code, "AMEND_FORBIDDEN"); // 断言 AMEND_FORBIDDEN
    const logText = await fs.readFile(w.logFile, "utf8"); // 读取调用日志
    assert.equal(logText.split("\n").filter((l) => l === "HIT").length, 1, `${fc.name} 应恰好命中 1 次注入`); // 恰命中 1 次
    assert.equal(logText.includes("AMEND_CALLED"), false, "绝不可调用 git commit --amend"); // 0 次真实 Amend
  } // 结束故障点循环

  assert.equal((await runGit(repo, ["rev-parse", "HEAD"], { env })).trim(), headBefore); // HEAD 完好无损
}); // 结束 TC-MRP2001-18

test("TC-MRP2001-19: 全出口统一脱敏（URL user:pass、token-only URL、Authorization Bearer/Basic 整值遮盖）", async (t) => { // 覆盖 QA-03 与安全脱敏
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-tc19-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 自动清理

  const secrets = [ // 定义 4 个合成敏感值，所有出口均须零命中
    "qa-user:qa-pass-999", // 1. URL user:password
    "qa-only-token-888", // 2. token-only URL
    "qa-auth-secret-777", // 3. Authorization Bearer 值
    "qa-basic-secret-666", // 4. Authorization Basic 值
  ]; // 结束合成敏感清单

  const rawStderr = [ // 组装含全部 4 类合成凭据的模拟 Git stderr
    "fatal: unable to access 'https://qa-user:qa-pass-999@example.invalid/org/repo.git/': The requested URL returned error: 403", // URL user:pass
    "remote: mirror https://qa-only-token-888@example.invalid/alt.git denied", // token-only URL
    "Authorization: Bearer qa-auth-secret-777", // Bearer 认证头
    "authorization: Basic qa-basic-secret-666", // Basic 认证头（小写变体）
    "hint: authentication failed for remote origin", // 非敏感可读失败原因（必须保留）
  ].join("\n"); // 拼接完整 stderr

  // 1. 直接验证 sanitizeGitErrorMessage 纯函数出口
  const sanitized = sanitizeGitErrorMessage(rawStderr); // 执行脱敏
  for (const s of secrets) { // 确认所有明文凭据零命中
    assert.equal(sanitized.includes(s), false, `sanitizeGitErrorMessage 泄漏敏感值: ${s}`); // 断言零命中
  } // 结束零命中检查
  assert.ok(sanitized.includes("://***@example.invalid/org/repo.git/")); // 确认 user:pass 替换为 ***
  assert.ok(sanitized.includes("://***@example.invalid/alt.git")); // 确认 token-only 替换为 ***
  assert.ok(sanitized.includes("Authorization: [REDACTED]")); // 确认 Authorization 整值替换为 [REDACTED]
  assert.ok(sanitized.includes("hint: authentication failed for remote origin")); // 确认可读原因完整保留

  // 2. 注入到真实 Git 失败链路（runGit、runGitWithStdin、Commit/Push 分步、BatchCommit）全出口核验
  const env = buildIsolatedGitEnv(); // 隔离环境
  const originBare = path.join(sandbox, "origin.git"); // 远端 bare
  await fs.mkdir(originBare, { recursive: true }); // 创建目录
  await runGit(originBare, ["init", "--bare", "-b", "main"], { env }); // 初始化 bare
  const repo = await initGitRepo(path.join(sandbox, "repo")); // 初始化仓
  await runGit(repo, ["remote", "add", "origin", originBare], { env }); // 绑定 origin
  await runGit(repo, ["push", "-u", "origin", "main"], { env }); // 推送基线
  await fs.writeFile(path.join(repo, "foo.ts"), "dirty\n", "utf8"); // 改动文件
  await runGit(repo, ["add", "foo.ts"], { env }); // 暂存

  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo }]); // 创建工作区
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock

  const secretPayloadFile = path.join(sandbox, "secret-stderr.txt"); // 把合成 stderr 写临时文件供包装脚本输出
  await fs.writeFile(secretPayloadFile, `${rawStderr}\n`, "utf8"); // 写出合成 stderr

  // 2a. 拦截 push 吐出含凭据 stderr（验证 Commit & Push 分步返回脱敏）
  const pushSecretWrapper = await createGitWrapperDir( // 仅拦截 push 失败并输出合成凭据 stderr
    sandbox,
    `if [ "$1" = "push" ]; then cat "${secretPayloadFile}" >&2; exit 1; fi`,
  ); // 结束包装脚本
  const cpFail = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "commit", message: "c-secret", push: true }, { env: pushSecretWrapper.env }); // 执行 Commit & Push
  assert.equal(cpFail.ok, false); // Push 失败
  assert.equal(cpFail.commit?.ok, true); // Commit 成功
  const cpSerialized = JSON.stringify(cpFail); // 序列化全量返回（含嵌套字段）
  for (const s of secrets) { // 检查全量 JSON 零命中
    assert.equal(cpSerialized.includes(s), false, `Commit&Push 嵌套输出泄漏敏感值: ${s}`); // 断言零命中
  } // 结束检查
  assert.ok(cpSerialized.includes("Authorization: [REDACTED]")); // 断言整值脱敏存在

  // 2b. 拦截 commit（runGitWithStdin 路径）吐出含凭据 stderr（验证 BatchCommit 返回脱敏）
  await fs.writeFile(path.join(repo, "foo.ts"), "dirty2\n", "utf8"); // 再次改动
  await runGit(repo, ["add", "foo.ts"], { env }); // 暂存
  const commitSecretWrapper = await createGitWrapperDir( // 仅拦截 commit 失败并输出合成凭据 stderr
    sandbox,
    `if [ "$1" = "commit" ]; then cat "${secretPayloadFile}" >&2; exit 1; fi`,
  ); // 结束包装脚本
  const batchFail = await executeBatchCommit(mock.api, { workspaceId: "ws-1", message: "b-secret", repoIds: ["r1"] }, { env: commitSecretWrapper.env }); // 执行批量提交
  assert.equal(batchFail.allSucceeded, false); // 断言失败
  const batchSerialized = JSON.stringify(batchFail); // 序列化全量输出
  for (const s of secrets) { // 检查零命中
    assert.equal(batchSerialized.includes(s), false, `BatchCommit 输出泄漏敏感值: ${s}`); // 断言零命中
  } // 结束检查
  assert.ok(batchSerialized.includes("authentication failed for remote origin")); // 保留非敏感失败原因
}); // 结束 TC-MRP2001-19

test("CR-P1-01: 写前工作区归属校验（失效绑定/替换目录/宿主目录失配/baseDir越界 -> 4写入口均拒且零写入）", async (t) => { // 改动原因：新增 P1-01 回归单测；业务背景：防止失效绑定、被替换目录、宿主目录失配或越界 baseDir 在 4 个写入口篡改其他工作树与元数据；影响范围：executeGitAction / executeBatchCommit / setBaseBranch / setFileReviewed
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-p101-")); // 创建独占沙箱目录
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 用例结束后清理沙箱

  const env = buildIsolatedGitEnv(); // 隔离 Git 环境变量
  const wsDir = path.join(sandbox, "ws-main"); // 合法聚合根目录
  const otherDir = path.join(sandbox, "other-host-dir"); // 失配的宿主目录夹具
  const allowedBaseDir = path.join(sandbox, "allowed-base"); // 合法 baseDir 边界（不含 wsDir）
  await fs.mkdir(otherDir, { recursive: true }); // 创建失配宿主目录
  await fs.mkdir(allowedBaseDir, { recursive: true }); // 创建隔离 baseDir 目录

  const repoA = await initGitRepo(path.join(wsDir, "repo-a"), { commitMessage: "base" }); // 初始化合法 linked worktree 仓 A
  await runGit(repoA, ["branch", "develop"], { env }); // 预建真实分支 develop 供 setBaseBranch 测试（排除 BRANCH_NOT_FOUND 干扰）
  await fs.writeFile(path.join(repoA, "foo.ts"), "staged-content\n", "utf8"); // 准备已暂存改动供 batchCommit 测试
  await runGit(repoA, ["add", "foo.ts"], { env }); // 暂存 foo.ts
  await fs.writeFile(path.join(repoA, "keep.txt"), "unstaged-content\n", "utf8"); // 准备未暂存改动供 stageFile 与 setFileReviewed 测试

  const unrelatedRepo = await initGitRepo(path.join(sandbox, "unrelated-origin")); // 初始化无关仓库用于伪造失效 repoRoot 绑定
  const { rootDir, meta } = await createWorkspaceFixture(wsDir, [{ id: "r1", alias: "api", worktreePath: repoA, baseBranch: "main" }]); // 创建合法工作区夹具
  const mirrorPath = path.join(rootDir, MULTI_REPO_META_FILENAME); // 记录镜像文件路径

  const assertAllFourWriteEntriesRejectWithZeroWrites = async ( // 封装 4 写入口联合断言与零写入核验
    label: string, // 当前攻击/异常场景标签
    mock: MockPaseoController, // 当前 Mock Paseo 控制器
    targetRepoDir: string, // 被保护的真实工作树路径（校验零 Git 写入）
    extraOpts?: { baseDir?: string }, // 可选 baseDir 边界约束
  ) => { // 开始 4 入口验证
    const headBefore = (await runGit(targetRepoDir, ["rev-parse", "HEAD"], { env })).trim(); // 记录写前 HEAD SHA
    const statusBefore = await runGit(targetRepoDir, ["status", "--porcelain=v1", "-z"], { env }); // 记录写前暂存区与工作区状态
    const mirrorBefore = await fs.readFile(mirrorPath, "utf8"); // 记录写前磁盘镜像
    const writesBefore = mock.writeCount; // 记录写前 metadata 写入次数

    // 1. 单仓写入口 executeGitAction 必须返回 WORKSPACE_NOT_FOUND
    const actRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "stageFile", path: "keep.txt" }, { env, baseDir: extraOpts?.baseDir }); // 调用单仓 Stage
    assert.equal(actRes.ok, false, `${label}: executeGitAction 必须拒绝`); // 断言失败
    assert.equal(actRes.code, "WORKSPACE_NOT_FOUND", `${label}: executeGitAction 必须返回 WORKSPACE_NOT_FOUND`); // 断言受控错误码

    // 2. 跨仓批量提交 executeBatchCommit 必须以 WORKSPACE_NOT_FOUND 拒绝
    await assert.rejects( // 断言批量提交被拒
      () => executeBatchCommit(mock.api, { workspaceId: "ws-1", message: "should block", repoIds: ["r1"] }, { env, baseDir: extraOpts?.baseDir }),
      (err: unknown) => { // 校验错误码与前缀
        const e = err as { code?: string; message?: string }; // 收窄异常结构
        return e?.code === "WORKSPACE_NOT_FOUND" && /WORKSPACE_NOT_FOUND/.test(e?.message ?? ""); // 验证受控错误码与文案
      },
      `${label}: executeBatchCommit 必须返回 WORKSPACE_NOT_FOUND`,
    ); // 结束批量提交断言

    // 3. 切换基准分支 setBaseBranch 必须因所有权校验拒绝
    await assert.rejects( // 断言 setBaseBranch 被拒
      () => setBaseBranch(mock.api, { workspaceId: "ws-1", repoId: "r1", baseBranch: "develop" }, { baseDir: extraOpts?.baseDir }),
      /所有权校验失败|WORKSPACE_NOT_FOUND/,
      `${label}: setBaseBranch 必须拒绝`,
    ); // 结束 setBaseBranch 断言

    // 4. 标记已阅 setFileReviewed 必须因所有权校验拒绝
    await assert.rejects( // 断言 setFileReviewed 被拒
      () => setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "r1", path: "keep.txt", reviewed: true }, { baseDir: extraOpts?.baseDir }),
      /所有权校验失败|WORKSPACE_NOT_FOUND/,
      `${label}: setFileReviewed 必须拒绝`,
    ); // 结束 setFileReviewed 断言

    // 核验严格零写入（HEAD/索引/工作树/metadata/镜像全原样不变）
    assert.equal((await runGit(targetRepoDir, ["rev-parse", "HEAD"], { env })).trim(), headBefore, `${label}: HEAD 不得变化`); // HEAD 零写入
    assert.equal(await runGit(targetRepoDir, ["status", "--porcelain=v1", "-z"], { env }), statusBefore, `${label}: 索引与工作树状态不得变化`); // 索引与工作树零写入
    assert.equal(mock.writeCount, writesBefore, `${label}: metadata 写入次数必须为 0`); // 元数据零写入
    assert.equal(await fs.readFile(mirrorPath, "utf8"), mirrorBefore, `${label}: 磁盘镜像文件不得变化`); // 镜像文件零写入
  }; // 结束 4 入口验证辅助

  // 场景 A：失效绑定（repoRoot 指向未注册该 worktree 的无关仓库）
  const staleMeta: MultiRepoMeta = { ...meta, repos: [{ ...meta.repos[0]!, repoRoot: unrelatedRepo }] }; // 篡改 repoRoot 为未注册仓
  const mockStale = createMockPaseo({ "ws-1": staleMeta }); // 装载失效绑定夹具
  await assertAllFourWriteEntriesRejectWithZeroWrites("失效绑定", mockStale, repoA); // 校验 4 入口全拒且零写入

  // 场景 B：宿主 workspace.directory 与 meta.rootDir 失配
  const mockHostMismatch = createMockPaseo({ "ws-1": meta }); // 装载正常元数据
  mockHostMismatch.setDirectoryDirect("ws-1", otherDir); // 覆写宿主目录为另一无关目录
  await assertAllFourWriteEntriesRejectWithZeroWrites("宿主目录失配", mockHostMismatch, repoA); // 校验 4 入口全拒且零写入

  // 场景 C：baseDir 越界（meta.rootDir 不在允许的 workspaceBaseDir 内）
  const mockOutOfBase = createMockPaseo({ "ws-1": meta }); // 装载正常元数据
  await assertAllFourWriteEntriesRejectWithZeroWrites("baseDir越界", mockOutOfBase, repoA, { baseDir: allowedBaseDir }); // 传入不包含 wsDir 的 baseDir

  // 场景 D：目录被替换为指向外部仓的符号链接（替换目录）
  const swappedRepo = await initGitRepo(path.join(sandbox, "swapped-outside"), { commitMessage: "outside" }); // 外部被诱导篡改仓
  await runGit(swappedRepo, ["branch", "develop"], { env }); // 预建分支
  await fs.writeFile(path.join(swappedRepo, "foo.ts"), "outside-staged\n", "utf8"); // 准备外部仓暂存内容
  await runGit(swappedRepo, ["add", "foo.ts"], { env }); // 暂存外部仓改动
  await fs.writeFile(path.join(swappedRepo, "keep.txt"), "outside-dirty\n", "utf8"); // 准备外部仓未暂存改动
  const backupWt = path.join(sandbox, "repo-a-moved-away"); // 移走原合法目录的暂存位置
  await fs.rename(repoA, backupWt); // 移走原 worktree 目录
  await fs.symlink(swappedRepo, repoA, "dir"); // 将原路径替换为指向外部仓的符号链接
  const mockReplaced = createMockPaseo({ "ws-1": meta }); // 使用旧元数据尝试写入
  await assertAllFourWriteEntriesRejectWithZeroWrites("替换目录symlink", mockReplaced, swappedRepo); // 校验外部仓零写入且 4 入口全拒
}); // 结束 CR-P1-01

test("CR-P1-02: rename 旧路径同名目录后代冲突拒绝且索引 mode/OID 不变 + ls-files 失败报错", async (t) => { // 改动原因：新增 P1-02 回归单测；业务背景：防止 unstage rename 旧文件时连带撤销同名目录下其他已暂存文件，并禁止将 ls-files 失败静默当作空索引；影响范围：executeGitAction(unstageFile)
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-p102-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 结束后清理

  const env = buildIsolatedGitEnv(); // 隔离 Git 环境变量
  const repo = await initGitRepo(path.join(sandbox, "repo"), { // 初始化含单文件 foo 的仓库
    files: { foo: "original foo content\nline 2\nline 3\n", "keep.txt": "keep\n" }, // 构造可被识别为 rename 的足够长文本
  }); // 结束仓库初始化
  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo }]); // 创建工作区夹具
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock Paseo

  // 1. 构造 rename `foo -> bar.txt` 并在旧路径同名目录下新增并暂存 `foo/child.txt`
  await runGit(repo, ["mv", "foo", "bar.txt"], { env }); // 将文件 foo 重命名为 bar.txt 并暂存
  await fs.mkdir(path.join(repo, "foo"), { recursive: true }); // 在旧文件路径名位置创建同名目录 foo/
  await fs.writeFile(path.join(repo, "foo", "child.txt"), "child staged payload\n", "utf8"); // 在同名目录下创建子文件
  await runGit(repo, ["add", "foo/child.txt"], { env }); // 暂存同名目录下的独立子文件

  const stageBefore = await runGit(repo, ["ls-files", "--stage", "-z"], { env }); // 记录拒绝前完整索引 mode/OID 快照
  assert.ok(stageBefore.includes("bar.txt") && stageBefore.includes("foo/child.txt"), "前置索引应同时包含 bar.txt 与 foo/child.txt"); // 确认前置夹具成型

  const conflictRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "unstageFile", path: "bar.txt" }, { env }); // 尝试取消暂存 rename 目标 bar.txt
  assert.equal(conflictRes.ok, false, "旧路径存在同名目录后代时必须拒绝 unstageFile"); // 断言拒绝
  assert.equal(conflictRes.code, "INVALID_PATH", "冲突拒绝必须返回 INVALID_PATH"); // 断言错误码
  assert.equal(await runGit(repo, ["ls-files", "--stage", "-z"], { env }), stageBefore, "拒绝后全部索引条目的 mode 与 OID 必须丝毫未变"); // 校验 mode 与 OID 原样保留

  // 2. 注入 `git ls-files` 失败 -> 必须显式报错阻断，严禁退化为空索引放行
  await fs.writeFile(path.join(repo, "keep.txt"), "keep-v2\n", "utf8"); // 修改无冲突普通文件
  await runGit(repo, ["add", "keep.txt"], { env }); // 暂存 keep.txt
  const stageBeforeLsFail = await runGit(repo, ["ls-files", "--stage", "-z"], { env }); // 记录失败前索引快照
  const lsFailWrapper = await createGitWrapperDir( // 构造拦截 ls-files 报错的 Git 包装脚本
    sandbox,
    'case "$*" in *"ls-files"*) echo "fatal: injected ls-files index read failure" >&2; exit 128 ;; esac',
  ); // 结束包装脚本构造
  const lsFailRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "unstageFile", path: "keep.txt" }, { env: lsFailWrapper.env }); // 在 ls-files 故障下尝试 unstage
  assert.equal(lsFailRes.ok, false, "ls-files 失败时必须显式报错拒绝"); // 断言拒绝
  assert.equal(lsFailRes.code, "GIT_ERROR", "ls-files 读取故障应归类为 GIT_ERROR"); // 断言错误码
  assert.match(lsFailRes.error ?? "", /injected ls-files index read failure/, "应保留脱敏后的原始失败原因"); // 断言错误信息
  assert.equal(await runGit(repo, ["ls-files", "--stage", "-z"], { env }), stageBeforeLsFail, "ls-files 故障拒绝后索引不得变化"); // 确认零写入
}); // 结束 CR-P1-02

test("CR-P1-03: 三仓批量提交中仓 status 异常不中断批次，返仓1 SHA / 仓2 脱敏 GIT_ERROR / 仓3 SHA 及 2/1", async (t) => { // 改动原因：新增 P1-03 回归单测；业务背景：确保中间子仓状态读取抛错时独立捕获脱敏，不中断后续子仓提交且完整返回已提交 SHA；影响范围：executeBatchCommit
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-p103-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 结束后清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const repo1 = await initGitRepo(path.join(sandbox, "repo-1")); // 初始化仓 1
  const repo2 = await initGitRepo(path.join(sandbox, "repo-2")); // 初始化仓 2（将注入 status 128 + 凭据 stderr）
  const repo3 = await initGitRepo(path.join(sandbox, "repo-3")); // 初始化仓 3

  for (const r of [repo1, repo2, repo3]) { // 在三仓分别暂存待提交改动
    await fs.writeFile(path.join(r, "foo.ts"), "export const a = 42;\n", "utf8"); // 修改文件
    await runGit(r, ["add", "foo.ts"], { env }); // 暂存改动
  } // 结束三仓暂存

  const { meta } = await createWorkspaceFixture(sandbox, [ // 构造三仓工作区
    { id: "r1", alias: "api", worktreePath: repo1 }, // 仓 1
    { id: "r2", alias: "web", worktreePath: repo2 }, // 仓 2
    { id: "r3", alias: "worker", worktreePath: repo3 }, // 仓 3
  ]); // 结束工作区构造
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock Paseo

  const head2Before = (await runGit(repo2, ["rev-parse", "HEAD"], { env })).trim(); // 记录仓 2 写前 HEAD
  const secretToken = "p103-super-secret-token"; // 定义合成敏感 token 用于验证脱敏
  const secretPass = "p103-user:p103-pass-secret"; // 定义合成 URL 凭据用于验证脱敏
  const wrapper = await createGitWrapperDir( // 仅拦截仓 2 的 git status 命令并注入 128 + 敏感凭据 stderr
    sandbox,
    [
      `if [ "$PWD" = "${repo2}" ]; then`, // 仅针对仓 2 工作树生效
      '  case "$*" in', // 匹配 status 子命令
      `    *"status --porcelain"*) printf '%s\\n%s\\n' "fatal: unable to access 'https://${secretPass}@example.invalid/org/web.git': status broken" "Authorization: Bearer ${secretToken}" >&2; exit 128 ;;`, // 注入含凭据的 128 故障
      "  esac", // 结束命令匹配
      "fi", // 结束仓 2 限定
    ].join("\n"),
  ); // 结束包装脚本构造

  const batchRes = await executeBatchCommit(mock.api, { workspaceId: "ws-1", message: "batch: p1-03 isolation", repoIds: ["r1", "r2", "r3"] }, { env: wrapper.env }); // 执行三仓批量提交
  assert.equal(batchRes.allSucceeded, false, "部分失败时 allSucceeded 必须为 false"); // 断言非全成功
  assert.equal(batchRes.succeededCount, 2, "仓 1 与仓 3 成功计数必须为 2"); // 断言成功数 2
  assert.equal(batchRes.failedCount, 1, "仓 2 失败计数必须为 1"); // 断言失败数 1
  assert.equal(batchRes.results.length, 3, "必须完整返回全部 3 个子仓明细"); // 断言明细数 3

  assert.equal(batchRes.results[0]?.ok, true); // 仓 1 成功
  assert.equal(batchRes.results[0]?.repoId, "r1"); // 仓 1 ID 匹配
  assert.equal(batchRes.results[0]?.sha, (await runGit(repo1, ["rev-parse", "HEAD"], { env })).trim()); // 仓 1 SHA 与真实 HEAD 一致

  assert.equal(batchRes.results[1]?.ok, false); // 仓 2 失败
  assert.equal(batchRes.results[1]?.repoId, "r2"); // 仓 2 ID 匹配
  assert.equal(batchRes.results[1]?.code, "GIT_ERROR"); // 仓 2 归类为 GIT_ERROR
  assert.equal((await runGit(repo2, ["rev-parse", "HEAD"], { env })).trim(), head2Before); // 仓 2 HEAD 零写入
  const serialized = JSON.stringify(batchRes); // 序列化全量结果做脱敏审计
  assert.equal(serialized.includes(secretToken), false, "批提交返回不得泄漏 Bearer 凭据"); // 零泄漏校验
  assert.equal(serialized.includes(secretPass), false, "批提交返回不得泄漏 URL 凭据"); // 零泄漏校验
  assert.ok(serialized.includes("Authorization: [REDACTED]"), "应包含 Authorization 整值脱敏标记"); // 校验脱敏替换
  assert.ok(serialized.includes("://***@example.invalid/org/web.git"), "应包含 URL 凭据脱敏标记"); // 校验 URL 脱敏

  assert.equal(batchRes.results[2]?.ok, true); // 仓 3 仍继续提交成功
  assert.equal(batchRes.results[2]?.repoId, "r3"); // 仓 3 ID 匹配
  assert.equal(batchRes.results[2]?.sha, (await runGit(repo3, ["rev-parse", "HEAD"], { env })).trim()); // 仓 3 SHA 与真实 HEAD 一致
}); // 结束 CR-P1-03

test("CR-P1-05: 忽略 SIGTERM 子进程超时经 SIGKILL 强杀，reject 释锁瞬间 PID 已 ESRCH", async (t) => { // 改动原因：新增 P1-05 回归单测；业务背景：确保超时/超缓冲不会在子进程仍存活时提前 reject 释放仓锁；影响范围：server/git-exec.ts (runGitWithStdin / runGitBounded)
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-p105-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 结束后清理

  const repo = await initGitRepo(path.join(sandbox, "repo")); // 初始化临时仓目录
  const stubScript = path.join(sandbox, "ignore-sigterm-stub.cjs"); // 改动原因：使用 CommonJS 脚本降低 Node 启动延迟并配合 500ms 超时预算；业务背景：P1-05 确保子进程在超时触发 SIGTERM 前稳定完成 SIGTERM 监听注册与 PID 落盘；影响范围：CR-P1-05
  const pidFile = path.join(sandbox, "stub.pid"); // 子进程 PID 记录文件
  await fs.writeFile( // 写出忽略 SIGTERM 并把自身 PID 同步落盘后常驻的脚本
    stubScript,
    [
      'const fs = require("node:fs");', // 引入同步文件写入
      'if (process.env.STUB_WARMUP === "1") process.exit(0);', // 改动原因：支持夹具预热早退；业务背景：消除宿主机安全扫描对新建包装脚本首次 exec 的 400-700ms 冷启动抖动，不改任何测试超时与断言；影响范围：CR-P1-05
      'process.on("SIGTERM", () => {});', // 显式忽略 SIGTERM 迫使执行器升级至 SIGKILL
      'fs.writeFileSync(process.env.STUB_PID_FILE, String(process.pid), "utf8");', // 同步记录自身真实 PID
      "setInterval(() => {}, 1000);", // 保持进程常驻直至被 SIGKILL 强杀
      "",
    ].join("\n"),
    "utf8",
  ); // 结束 stub 写入

  const wrapper = await createGitWrapperDir( // 构造直接 exec node stub 的 git 包装脚本（PID 即子进程自身）
    sandbox,
    `exec "${process.execPath}" "${stubScript}"`,
  ); // 结束包装脚本构造
  await runGitRaw(repo, ["--version"], { env: { ...wrapper.env, STUB_WARMUP: "1" }, timeoutMs: 5_000 }); // 改动原因：预热新建包装脚本消除首启冷扫抖动；业务背景：确保 500ms 超时预算内 stub 稳定落盘 PID 并注册 SIGTERM 忽略器；影响范围：CR-P1-05

  // 1. 验证 runGitWithStdin 在 withRepoLock 下超时后，catch 释锁瞬间 PID 已彻底退出（ESRCH）
  const pidFile1 = `${pidFile}.stdin`; // 独立 PID 文件 1
  const env1 = { ...wrapper.env, STUB_PID_FILE: pidFile1 }; // 注入 PID 文件路径
  let stdinErr: unknown = null; // 捕获超时异常
  let pidAliveImmediatelyAfterUnlock1 = true; // 记录释锁瞬间存活探针结果
  const start1 = performance.now(); // 记录起始时间
  try { // 在仓锁内执行必然超时的 runGitWithStdin
    await withRepoLock(repo, () => runGitWithStdin(repo, ["commit", "-F", "-"], "msg\n", { env: env1, timeoutMs: 500 })); // 触发 500ms 超时 + 200ms SIGKILL（预留充足启动时间确保已安装 SIGTERM 忽略器）
  } catch (err) { // 仓锁已在此刻释放
    stdinErr = err; // 保存异常
    const pid = Number.parseInt((await fs.readFile(pidFile1, "utf8")).trim(), 10); // 立即读取子进程 PID
    assert.ok(Number.isInteger(pid) && pid > 0, "stub 必须已写入有效 PID"); // 确认 stub 已启动
    try { // 不做任何等待，立即向该 PID 发 0 信号探测存活
      process.kill(pid, 0); // 若仍存活说明提前释锁
      pidAliveImmediatelyAfterUnlock1 = true; // 存活标记
    } catch (killErr) { // 预期立即收到 ESRCH
      assert.equal((killErr as NodeJS.ErrnoException).code, "ESRCH", "runGitWithStdin 释锁瞬间子进程必须已完全终止"); // 断言 ESRCH
      pidAliveImmediatelyAfterUnlock1 = false; // 确认已死
    } // 结束存活探测
  } // 结束 try/catch
  const elapsed1 = performance.now() - start1; // 计算总耗时
  assert.ok(stdinErr instanceof Error && /超时/.test(stdinErr.message), "runGitWithStdin 必须抛出超时错误"); // 校验超时报错
  assert.equal(pidAliveImmediatelyAfterUnlock1, false, "runGitWithStdin reject 瞬间子进程绝不可仍存活"); // 确认零残留
  assert.ok(elapsed1 >= 650, `预期等待超时(500ms)+SIGKILL(200ms)，实际仅 ${Math.round(elapsed1)}ms`); // 确认未提前在 SIGTERM 瞬间 reject

  // 2. 验证 runGitBounded 在 withRepoLock 下超时后，catch 释锁瞬间 PID 同样已彻底退出（ESRCH）
  const pidFile2 = `${pidFile}.bounded`; // 独立 PID 文件 2
  const env2 = { ...wrapper.env, STUB_PID_FILE: pidFile2 }; // 注入 PID 文件路径
  let boundedErr: unknown = null; // 捕获超时异常
  let pidAliveImmediatelyAfterUnlock2 = true; // 记录释锁瞬间存活探针结果
  const start2 = performance.now(); // 记录起始时间
  try { // 在仓锁内执行必然超时的 runGitBounded
    await withRepoLock(repo, () => runGitBounded(repo, ["diff"], { env: env2, timeoutMs: 500 })); // 触发 500ms 超时 + 200ms SIGKILL
  } catch (err) { // 仓锁已在此刻释放
    boundedErr = err; // 保存异常
    const pid = Number.parseInt((await fs.readFile(pidFile2, "utf8")).trim(), 10); // 立即读取子进程 PID
    assert.ok(Number.isInteger(pid) && pid > 0, "stub 必须已写入有效 PID"); // 确认 stub 已启动
    try { // 不做任何等待，立即探测存活
      process.kill(pid, 0); // 探测 PID 存活
      pidAliveImmediatelyAfterUnlock2 = true; // 存活标记
    } catch (killErr) { // 预期立即 ESRCH
      assert.equal((killErr as NodeJS.ErrnoException).code, "ESRCH", "runGitBounded 释锁瞬间子进程必须已完全终止"); // 断言 ESRCH
      pidAliveImmediatelyAfterUnlock2 = false; // 确认已死
    } // 结束存活探测
  } // 结束 try/catch
  const elapsed2 = performance.now() - start2; // 计算总耗时
  assert.ok(boundedErr instanceof Error && /超时/.test(boundedErr.message), "runGitBounded 必须抛出超时错误"); // 校验超时报错
  assert.equal(pidAliveImmediatelyAfterUnlock2, false, "runGitBounded reject 瞬间子进程绝不可仍存活"); // 确认零残留
  assert.ok(elapsed2 >= 650, `预期等待超时(500ms)+SIGKILL(200ms)，实际仅 ${Math.round(elapsed2)}ms`); // 确认未提前 reject
}); // 结束 CR-P1-05

test("CR-P1-06: upstream 定位与 git config 探测失败 fail-closed 禁 Amend / 拒 Push 零写入", async (t) => { // 改动原因：新增 P1-06 回归单测；业务背景：防止将 upstream 定位或 pushRemote 配置读取故障误判为未配置而放行 Amend 或误推 origin；影响范围：probeCanAmend / executeGitAction(commit amend / push)
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-p106-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 结束后清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const originBare = path.join(sandbox, "origin.git"); // 隔离远端 bare 仓
  await fs.mkdir(originBare, { recursive: true }); // 创建 bare 目录
  await runGit(originBare, ["init", "--bare", "-b", "main"], { env }); // 初始化 bare 仓

  const repo = await initGitRepo(path.join(sandbox, "repo"), { commitMessage: "c1" }); // 初始化工作仓
  await runGit(repo, ["remote", "add", "origin", originBare], { env }); // 绑定 origin
  await runGit(repo, ["push", "-u", "origin", "main"], { env }); // 推送基线 c1
  await fs.writeFile(path.join(repo, "foo.ts"), "c2 local unpushed\n", "utf8"); // 构造本地未推提交
  await runGit(repo, ["add", "foo.ts"], { env }); // 暂存
  await runGit(repo, ["commit", "-m", "c2 unpushed"], { env }); // 提交 c2（正常态可 Amend 也可 Push）

  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo }]); // 创建工作区夹具
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock Paseo
  const headBefore = (await runGit(repo, ["rev-parse", "HEAD"], { env })).trim(); // 记录写前 HEAD SHA
  const originRefsBefore = await runGit(originBare, ["for-each-ref"], { env }); // 记录写前远端 refs

  // 基线确认：无故障时 probeCanAmend 确实允许 Amend
  assert.equal((await probeCanAmend(repo, { env })).canAmend, true, "基线未推提交正常态应允许 Amend"); // 排除测试本身永远 false 的假阳性

  // 1. 注入 `rev-parse --abbrev-ref --symbolic-full-name @{u}` 非标准错误 -> 必须 fail-closed 禁 Amend 且 0 次 commit --amend
  const upstreamFaultWrapper = await createGitWrapperDir( // 构造拦截 @{u} 定位故障的包装脚本
    sandbox,
    [
      'case "$*" in',
      '  *"rev-parse --abbrev-ref --symbolic-full-name @{u}"*) echo "UPSTREAM_HIT" >> "$LOG_FILE"; echo "fatal: corrupted packed-refs during upstream probe" >&2; exit 128 ;;',
      '  *"commit --amend"*) echo "AMEND_CALLED" >> "$LOG_FILE" ;;',
      "esac",
    ].join("\n"),
  ); // 结束包装构造

  const faultProbe = await probeCanAmend(repo, { env: upstreamFaultWrapper.env }); // 执行探测
  assert.equal(faultProbe.canAmend, false, "upstream 定位异常必须 fail-closed 禁用 Amend"); // 断言禁用
  assert.equal(faultProbe.lastCommitMessage, undefined, "禁用态不得返回 lastCommitMessage"); // 断言无说明

  await fs.writeFile(upstreamFaultWrapper.logFile, "", "utf8"); // 清空日志
  const blockedAmend = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "commit", message: "blocked amend", amend: true }, { env: upstreamFaultWrapper.env }); // 尝试 Amend
  assert.equal(blockedAmend.ok, false); // 断言被拒
  assert.equal(blockedAmend.code, "AMEND_FORBIDDEN"); // 断言返回 AMEND_FORBIDDEN
  const amendLog = await fs.readFile(upstreamFaultWrapper.logFile, "utf8"); // 读取拦截日志
  assert.equal(amendLog.split("\n").filter((l) => l === "UPSTREAM_HIT").length, 1, "应恰好命中 1 次 upstream 故障注入"); // 验证命中
  assert.equal(amendLog.includes("AMEND_CALLED"), false, "严禁发起任何 git commit --amend"); // 验证零写调用
  assert.equal((await runGit(repo, ["rev-parse", "HEAD"], { env })).trim(), headBefore, "HEAD 不得变化"); // 验证零写入

  // 2. 注入 `git config --get branch.main.pushRemote` 故障 -> 必须 fail-closed 拒 Push 且 0 次 git push 与远端零写入
  const configFaultWrapper = await createGitWrapperDir( // 构造拦截 pushRemote 配置读取故障的包装脚本
    sandbox,
    [
      'case "$*" in',
      '  *"config --get branch.main.pushRemote"*) echo "CONFIG_HIT" >> "$LOG_FILE"; echo "fatal: unable to read repo config file" >&2; exit 128 ;;',
      '  "push "*) echo "PUSH_CALLED" >> "$LOG_FILE" ;;',
      "esac",
    ].join("\n"),
  ); // 结束包装构造

  const blockedPush = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "push" }, { env: configFaultWrapper.env }); // 尝试 Push
  assert.equal(blockedPush.ok, false, "git config 探测失败必须 fail-closed 拒绝 Push"); // 断言拒绝
  assert.equal(blockedPush.code, "GIT_ERROR", "配置读取故障应归类为 GIT_ERROR 而非误选 origin"); // 断言错误码
  const pushLog = await fs.readFile(configFaultWrapper.logFile, "utf8"); // 读取拦截日志
  assert.equal(pushLog.split("\n").filter((l) => l === "CONFIG_HIT").length, 1, "应恰好命中 1 次 config 故障注入"); // 验证命中
  assert.equal(pushLog.includes("PUSH_CALLED"), false, "严禁发起任何 git push"); // 确认 0 次 push
  assert.equal(await runGit(originBare, ["for-each-ref"], { env }), originRefsBefore, "远端 refs 必须严格零写入"); // 确认远端零变化
}); // 结束 CR-P1-06

test("CR-P1-08: 真实 Git submodule 160000 gitlink 计算 HEAD 指纹、已阅与改 HEAD 转 stale，普通目录仍拒绝", async (t) => { // 改动原因：新增 P1-08 回归单测；业务背景：按设计文档 03:661 支持受管子模块 gitlink 已阅指纹与变更失效检测，同时严守普通目录拒绝边界；影响范围：isManagedGitlinkPath / setFileReviewed / getRepoChanges
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-p108-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 结束后清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  // 1. 准备真实本地子模块源仓库
  const subOrigin = path.join(sandbox, "sub-origin"); // 子模块源仓库路径
  await fs.mkdir(subOrigin, { recursive: true }); // 创建子模块源目录
  await runGit(subOrigin, ["init", "-b", "main"], { env }); // 初始化子模块源仓
  await runGit(subOrigin, ["config", "user.name", "MRP QA"], { env }); // 配置作者
  await runGit(subOrigin, ["config", "user.email", "qa@example.invalid"], { env }); // 配置邮箱
  await fs.writeFile(path.join(subOrigin, "sub.txt"), "sub v1\n", "utf8"); // 写入子模块初始文件
  await runGit(subOrigin, ["add", "sub.txt"], { env }); // 暂存
  await runGit(subOrigin, ["commit", "-m", "sub v1"], { env }); // 提交 v1

  // 2. 在受管主仓挂载真实 mode 160000 子模块并创建普通目录对照
  const repo = await initGitRepo(path.join(sandbox, "repo"), { commitMessage: "parent base" }); // 初始化主仓工作树
  await runGit(repo, ["-c", "protocol.file.allow=always", "submodule", "add", subOrigin, "libs/sub"], { env }); // 添加真实本地 submodule（gitlink 160000）
  await runGit(repo, ["commit", "-m", "add submodule libs/sub"], { env }); // 提交 gitlink 至主仓 HEAD
  await fs.mkdir(path.join(repo, "plain-dir"), { recursive: true }); // 创建普通非子模块目录
  await fs.writeFile(path.join(repo, "plain-dir", "note.txt"), "plain\n", "utf8"); // 写入普通目录内文件

  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo }]); // 创建工作区夹具
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock Paseo

  // 3. 验证受管 gitlink 识别与普通目录拒绝
  assert.equal(await isManagedGitlinkPath(repo, "libs/sub"), true, "真实 submodule 必须识别为受管 mode 160000 gitlink"); // 校验 gitlink 为 true
  assert.equal(await isManagedGitlinkPath(repo, "plain-dir"), false, "普通目录严禁识别为 gitlink"); // 校验普通目录为 false
  await assert.rejects( // 普通目录调用 setFileReviewed 必须被拒绝且 0 写入
    () => setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "r1", path: "plain-dir", reviewed: true }),
    /目录|常规文件|FILE_NOT_CHANGED|不支持/,
    "普通目录必须被 setFileReviewed 拒绝",
  ); // 结束普通目录拒绝断言
  assert.equal(mock.writeCount, 0, "普通目录被拒后 metadata 写入次数必须为 0"); // 确认零写入

  // 4. 推进子模块 HEAD（v2）使主仓出现 gitlink 改动，标记已阅并在 getRepoChanges 验证 reviewed 状态
  const subDir = path.join(repo, "libs", "sub"); // 子模块工作目录
  await fs.writeFile(path.join(subDir, "sub.txt"), "sub v2\n", "utf8"); // 修改子模块内容
  await runGit(subDir, ["add", "sub.txt"], { env }); // 暂存子模块改动
  await runGit(subDir, ["commit", "-m", "sub v2"], { env }); // 提交子模块新 HEAD v2

  const reviewedRes = await setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "r1", path: "libs/sub", reviewed: true }); // 对 gitlink 标记已阅
  assert.equal(reviewedRes.reviewed, true); // 断言标记成功
  assert.match(reviewedRes.worktreeHash ?? "", /^[0-9a-f]{16}$/, "gitlink 必须产出合法 16 位 hex worktreeHash"); // 校验指纹格式

  const changesReviewed = await getRepoChanges(mock.api, "ws-1", "r1"); // 拉取单仓变更快照
  const repoSnap1 = changesReviewed.repos[0]; // 取出主仓快照
  assert.ok(repoSnap1?.unstaged.some((f) => f.path === "libs/sub"), "getRepoChanges.unstaged 必须包含已变更的 libs/sub gitlink 条目"); // 确认条目存在
  const snapHash1 = repoSnap1?.worktreeHashes?.["libs/sub"]; // 读取快照中的 gitlink 指纹
  const storedReviewedHash = mock.getMeta("ws-1").reviewedHashes["r1:libs/sub"]; // 读取持久化已阅指纹
  assert.equal(snapHash1, reviewedRes.worktreeHash, "快照 worktreeHashes 必须与 setFileReviewed 返回值同源一致"); // 校验同源指纹
  assert.equal(storedReviewedHash, snapHash1, "刚标记已阅的 gitlink 持久化指纹应与当前快照一致（即 reviewed 状态）"); // 校验已阅态

  // 5. 再次推进子模块 HEAD（v3）改变 gitlink HEAD OID -> 自动转为 stale（新快照指纹与已阅指纹不等）
  await fs.writeFile(path.join(subDir, "sub.txt"), "sub v3\n", "utf8"); // 再次修改子模块
  await runGit(subDir, ["add", "sub.txt"], { env }); // 暂存
  await runGit(subDir, ["commit", "-m", "sub v3"], { env }); // 提交新 HEAD v3

  const changesStale = await getRepoChanges(mock.api, "ws-1", "r1"); // 再次拉取单仓变更快照
  const repoSnap2 = changesStale.repos[0]; // 取出更新后的主仓快照
  assert.ok(repoSnap2?.unstaged.some((f) => f.path === "libs/sub"), "改 HEAD 后 getRepoChanges 仍应包含 libs/sub"); // 确认条目存在
  const snapHash2 = repoSnap2?.worktreeHashes?.["libs/sub"]; // 读取改 HEAD 后的新 gitlink 指纹
  assert.match(snapHash2 ?? "", /^[0-9a-f]{16}$/, "改 HEAD 后仍应产出合法 16 位 hex worktreeHash"); // 校验格式
  assert.notEqual(snapHash2, storedReviewedHash, "子模块 HEAD 变化后当前指纹必须与原已阅指纹不等（自动转 stale）"); // 校验自动转 stale
}); // 结束 CR-P1-08

test("CR-P1-01-R2: 同路径替换普通真实 Git 目录 + refresh 失败/返回空 + 锁内/批量后仓绑定失效均零写入", async (t) => { // 改动原因：补齐 R2 P1-01 全部 3 项精确回归覆盖；业务背景：验证双向 worktree 身份核验、strictRefresh 严格拒绝与锁内复验闭环；影响范围：server/provisioner.ts / server/git-actions.ts
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-p101-r2-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 结束后清理

  const env = buildIsolatedGitEnv(); // 隔离 Git 环境
  const wsDir = path.join(sandbox, "ws-r2"); // 聚合根目录
  const repoA = await initGitRepo(path.join(wsDir, "repo-a"), { commitMessage: "base-a" }); // 初始化合法 linked worktree 仓 A
  await runGit(repoA, ["branch", "develop"], { env }); // 预建真实分支 develop
  await fs.writeFile(path.join(repoA, "foo.ts"), "staged-a\n", "utf8"); // 准备暂存改动
  await runGit(repoA, ["add", "foo.ts"], { env }); // 暂存 foo.ts
  await fs.writeFile(path.join(repoA, "keep.txt"), "dirty-a\n", "utf8"); // 准备未暂存改动

  const { rootDir, meta } = await createWorkspaceFixture(wsDir, [{ id: "r1", alias: "api", worktreePath: repoA, baseBranch: "main" }]); // 创建工作区夹具
  const mirrorPath = path.join(rootDir, MULTI_REPO_META_FILENAME); // 记录镜像路径

  const assertFourEntriesZeroWrite = async ( // 复用 4 写入口拒绝与零写入校验辅助
    label: string, // 场景名称
    mock: MockPaseoController, // Mock 控制器
    targetDir: string, // 被保护真实目录
  ) => { // 开始校验
    const headBefore = (await runGit(targetDir, ["rev-parse", "HEAD"], { env })).trim(); // 记录 HEAD
    const statusBefore = await runGit(targetDir, ["status", "--porcelain=v1", "-z"], { env }); // 记录状态
    const mirrorBefore = await fs.readFile(mirrorPath, "utf8"); // 记录镜像
    const writesBefore = mock.writeCount; // 记录写计数

    const actRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "stageFile", path: "keep.txt" }, { env }); // 1. executeGitAction
    assert.equal(actRes.ok, false, `${label}: executeGitAction 必须拒绝`); // 断言失败
    assert.equal(actRes.code, "WORKSPACE_NOT_FOUND", `${label}: 必须返回 WORKSPACE_NOT_FOUND`); // 断言受控码

    await assert.rejects( // 2. executeBatchCommit
      () => executeBatchCommit(mock.api, { workspaceId: "ws-1", message: "blocked", repoIds: ["r1"] }, { env }),
      (err: unknown) => (err as { code?: string })?.code === "WORKSPACE_NOT_FOUND",
      `${label}: executeBatchCommit 必须返回 WORKSPACE_NOT_FOUND`,
    );

    await assert.rejects( // 3. setBaseBranch
      () => setBaseBranch(mock.api, { workspaceId: "ws-1", repoId: "r1", baseBranch: "develop" }),
      /所有权校验失败|WORKSPACE_NOT_FOUND/,
      `${label}: setBaseBranch 必须拒绝`,
    );

    await assert.rejects( // 4. setFileReviewed
      () => setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "r1", path: "keep.txt", reviewed: true }),
      /所有权校验失败|WORKSPACE_NOT_FOUND/,
      `${label}: setFileReviewed 必须拒绝`,
    );

    assert.equal((await runGit(targetDir, ["rev-parse", "HEAD"], { env })).trim(), headBefore, `${label}: HEAD 零写入`); // HEAD 不变
    assert.equal(await runGit(targetDir, ["status", "--porcelain=v1", "-z"], { env }), statusBefore, `${label}: status 零写入`); // 索引工作树不变
    assert.equal(mock.writeCount, writesBefore, `${label}: metadata 零写入`); // metadata 不变
    assert.equal(await fs.readFile(mirrorPath, "utf8"), mirrorBefore, `${label}: 磁盘镜像零写入`); // 镜像不变
  }; // 结束 4 入口验证

  // 场景 1：refresh() 抛出异常（即使缓存 handle.metadata 与 handle.directory 有效）-> 4 写入口全拒且零写入
  const mockRefreshThrow = createMockPaseo({ "ws-1": meta }); // 装载正常元数据
  mockRefreshThrow.setRefreshHook(async () => { // 注入 refresh 抛错
    throw new Error("host daemon unreachable during refresh"); // 模拟刷新拒绝
  }); // 结束注入
  await assertFourEntriesZeroWrite("refresh抛错", mockRefreshThrow, repoA); // 校验全拒零写入

  // 场景 2：refresh() 返回 null（即使缓存 handle.metadata 与 handle.directory 有效）-> 4 写入口全拒且零写入
  const mockRefreshNull = createMockPaseo({ "ws-1": meta }); // 装载正常元数据
  mockRefreshNull.setRefreshHook(async () => null); // 注入 refresh 返回空
  await assertFourEntriesZeroWrite("refresh返回空", mockRefreshNull, repoA); // 校验全拒零写入

  // 场景 3：原 linked worktree 目录被移走，并在同路径放置另一个真实普通 Git 目录（非 symlink，源仓登记仍存在！）-> 双向身份核验阻断且零写入
  const movedBackup = path.join(sandbox, "repo-a-original-moved"); // 移走原 worktree 的临时位置
  await fs.rename(repoA, movedBackup); // 移走原 linked worktree（源仓 worktree list 仍保留该路径条目！）
  await fs.mkdir(repoA, { recursive: true }); // 在完全相同的物理路径创建真实普通目录（绝非 symlink）
  await runGit(repoA, ["init", "-b", "main"], { env }); // 初始化为独立的普通 Git 仓库（.git 为目录）
  await runGit(repoA, ["config", "user.name", "MRP QA"], { env }); // 配置作者
  await runGit(repoA, ["config", "user.email", "qa@example.invalid"], { env }); // 配置邮箱
  await fs.writeFile(path.join(repoA, "foo.ts"), "impostor-base\n", "utf8"); // 写入伪装仓基线
  await fs.writeFile(path.join(repoA, "keep.txt"), "impostor-keep\n", "utf8"); // 写入伪装仓文件
  await runGit(repoA, ["add", "-A"], { env }); // 暂存
  await runGit(repoA, ["commit", "-m", "impostor init"], { env }); // 提交
  await runGit(repoA, ["branch", "develop"], { env }); // 伪装仓也建同名分支 develop
  await fs.writeFile(path.join(repoA, "foo.ts"), "impostor-staged\n", "utf8"); // 准备伪装仓暂存改动
  await runGit(repoA, ["add", "foo.ts"], { env }); // 暂存
  await fs.writeFile(path.join(repoA, "keep.txt"), "impostor-dirty\n", "utf8"); // 准备伪装仓脏文件
  const porcelainAfterSwap = await runGit(meta.repos[0]!.repoRoot, ["worktree", "list", "--porcelain"], { env }); // 确认源仓登记仍含该路径（复现 R2 攻击前提）
  assert.ok(porcelainAfterSwap.includes(repoA), "前置条件：源仓 worktree list 仍保留原路径登记"); // 验证攻击前提真实成立
  assert.equal((await fs.lstat(repoA)).isSymbolicLink(), false, "前置条件：替换目录必须是真实普通目录而非 symlink"); // 验证非 symlink
  const mockPlainDirSwap = createMockPaseo({ "ws-1": meta }); // 装载原元数据
  await assertFourEntriesZeroWrite("同路径替换普通Git目录", mockPlainDirSwap, repoA); // 校验 4 入口全拒且伪装普通仓零写入

  // 场景 4：批量提交后仓在锁内复验时绑定失效（r1 提交成功后、r2 拿锁复验时 r2 被移出绑定）-> r1 保留 SHA，r2 拒绝且零写入
  const wsBatchDir = path.join(sandbox, "ws-batch-r2"); // 独立双仓批量工作区
  const batchR1 = await initGitRepo(path.join(wsBatchDir, "repo-1"), { commitMessage: "b1-base" }); // 仓 1
  const batchR2 = await initGitRepo(path.join(wsBatchDir, "repo-2"), { commitMessage: "b2-base" }); // 仓 2
  for (const dir of [batchR1, batchR2]) { // 两仓均暂存待提交改动
    await fs.writeFile(path.join(dir, "foo.ts"), "batch-staged\n", "utf8"); // 修改文件
    await runGit(dir, ["add", "foo.ts"], { env }); // 暂存
  } // 结束暂存
  const { meta: batchMeta } = await createWorkspaceFixture(wsBatchDir, [ // 构造双仓元数据
    { id: "r1", alias: "api", worktreePath: batchR1 }, // 仓 1
    { id: "r2", alias: "web", worktreePath: batchR2 }, // 仓 2
  ]); // 结束构造
  const mockBatch = createMockPaseo({ "ws-b": batchMeta }); // 创建双仓 Mock
  const r1HeadBefore = (await runGit(batchR1, ["rev-parse", "HEAD"], { env })).trim(); // 记录仓 1 写前 HEAD
  const r2HeadBefore = (await runGit(batchR2, ["rev-parse", "HEAD"], { env })).trim(); // 记录仓 2 写前 HEAD
  const r2StatusBefore = await runGit(batchR2, ["status", "--porcelain=v1", "-z"], { env }); // 记录仓 2 写前 status
  mockBatch.setRefreshHook(async (_wsId, _callIdx, defaultRefresh) => { // 当检测到 r1 已推进 HEAD 后，令 r2 锁内复验时失去绑定
    const r1HeadNow = (await runGit(batchR1, ["rev-parse", "HEAD"], { env })).trim(); // 实时探测 r1 是否已完成提交
    if (r1HeadNow !== r1HeadBefore) { // r1 已提交，模拟 r2 写入前工作区绑定被移除 r2
      const shrunk: MultiRepoMeta = { ...batchMeta, repos: [batchMeta.repos[0]!] }; // 仅保留 r1，移除 r2 绑定
      return { directory: batchMeta.rootDir, metadata: { multiRepo: structuredClone(shrunk) } }; // 返回失效后的最新绑定
    } // 结束中途失效模拟
    return defaultRefresh(); // r1 写入前返回正常完整绑定
  }); // 结束 refreshHook 注入

  const batchRes = await executeBatchCommit(mockBatch.api, { workspaceId: "ws-b", message: "batch: r2 invalidated mid-run", repoIds: ["r1", "r2"] }, { env }); // 执行批量提交
  assert.equal(batchRes.allSucceeded, false); // 非全成功
  assert.equal(batchRes.succeededCount, 1, "仓 1 提交成功应保留"); // 仓 1 成功
  assert.equal(batchRes.failedCount, 1, "仓 2 锁内绑定失效应失败"); // 仓 2 失败
  assert.equal(batchRes.results[0]?.ok, true); // r1 成功
  assert.equal(batchRes.results[0]?.sha, (await runGit(batchR1, ["rev-parse", "HEAD"], { env })).trim()); // r1 SHA 准确
  assert.equal(batchRes.results[1]?.ok, false); // r2 被拦截
  assert.equal(batchRes.results[1]?.code, "WORKSPACE_NOT_FOUND", "后仓锁内绑定失效应返回 WORKSPACE_NOT_FOUND"); // 受控码准确
  assert.equal((await runGit(batchR2, ["rev-parse", "HEAD"], { env })).trim(), r2HeadBefore, "r2 HEAD 必须严格零写入"); // r2 零提交
  assert.equal(await runGit(batchR2, ["status", "--porcelain=v1", "-z"], { env }), r2StatusBefore, "r2 暂存区必须严格零写入"); // r2 零修改

  // 场景 5：单仓 executeGitAction 锁前合法但等锁期间绑定被失效 -> 取得写锁后复验拒绝且零写入
  let releaseBlocker!: () => void; // 占位锁释放器
  let blockerEntered!: () => void; // 通知外部占位锁已持有
  const blockerEnteredPromise = new Promise<void>((resolve) => { blockerEntered = resolve; }); // 等待进入锁
  const blockerDone = withRepoLock(batchMeta.repos[1]!.repoRoot, async () => { // 抢先持有 r2 仓锁
    blockerEntered(); // 通知外层开始派发 executeGitAction
    await new Promise<void>((resolve) => { releaseBlocker = resolve; }); // 阻塞至外层完成绑定失效注入
  }); // 结束占位锁
  await blockerEnteredPromise; // 确保锁已被占用
  const mockSingleLock = createMockPaseo({ "ws-s": batchMeta }); // 构造单仓锁内复验夹具
  const pendingAction = executeGitAction(mockSingleLock.api, { workspaceId: "ws-s", repoId: "r2", action: "commit", message: "blocked in lock" }, { env }); // 锁前校验通过后排队等锁
  await new Promise((r) => setTimeout(r, 40)); // 等待锁前校验完成并进入锁队列
  mockSingleLock.setDirectoryDirect("ws-s", path.join(sandbox, "host-changed-while-waiting")); // 在等锁期间变更宿主目录绑定
  releaseBlocker(); // 释放占位锁，放行 executeGitAction 进入锁内复验
  await blockerDone; // 等待占位锁结束
  const singleLockRes = await pendingAction; // 接收单仓写结果
  assert.equal(singleLockRes.ok, false, "等锁期间宿主绑定失效必须在锁内复验被拒"); // 断言拒绝
  assert.equal(singleLockRes.code, "WORKSPACE_NOT_FOUND", "锁内复验失败必须返回 WORKSPACE_NOT_FOUND"); // 断言受控码
  assert.equal((await runGit(batchR2, ["rev-parse", "HEAD"], { env })).trim(), r2HeadBefore, "锁内复验拒绝后 r2 HEAD 必须零写入"); // 验证零写入
}); // 结束 CR-P1-01-R2

test("CR-P1-01-R3: strictRefresh 快照含合法 metadata 但缺有效 directory 时严禁回退缓存 handle.directory 且零写入，并兼容 Paseo 0.18.1 workspaceDirectory", async (t) => { // 改动原因：补齐 R3 定向复核剩余 P1-01 缺目录回退漏洞回归；业务背景：防止 refresh() 仅返回合法 metadata、缺少有效目录时错误信任缓存 handle.directory 放行写入，同时验证真实 Paseo 0.18.1 workspaceDirectory 字段零误杀；影响范围：server/provisioner.ts / server/git-actions.ts
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-p101-r3-")); // 创建独占测试沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 结束后自动清理沙箱

  const env = buildIsolatedGitEnv(); // 隔离 Git 环境防止污染全局配置
  const wsDir = path.join(sandbox, "ws-r3"); // 聚合工作区根目录
  const repoA = await initGitRepo(path.join(wsDir, "repo-a"), { commitMessage: "r3-base" }); // 初始化合法 linked worktree 子仓
  await runGit(repoA, ["branch", "develop"], { env }); // 预建真实分支 develop 供 setBaseBranch 测试
  await fs.writeFile(path.join(repoA, "foo.ts"), "r3-staged\n", "utf8"); // 准备暂存改动供批量提交测试
  await runGit(repoA, ["add", "foo.ts"], { env }); // 暂存 foo.ts
  await fs.writeFile(path.join(repoA, "keep.txt"), "r3-dirty\n", "utf8"); // 准备未暂存改动供 stageFile 与 setFileReviewed 测试

  const { rootDir, meta } = await createWorkspaceFixture(wsDir, [{ id: "r1", alias: "api", worktreePath: repoA, baseBranch: "main" }]); // 构造标准工作区夹具与 .multi-repo.json 镜像
  const mirrorPath = path.join(rootDir, MULTI_REPO_META_FILENAME); // 记录磁盘镜像文件路径

  const assertAllFourWriteEntriesRejected = async ( // 封装 4 写入口拒绝与零写入断言辅助
    label: string, // 子场景标签
    refreshedPayload: { workspaceDirectory?: string | null; directory?: string | null; metadata?: Record<string, unknown> | null }, // 注入的 refresh() 返回快照
  ) => { // 开始断言该缺目录子场景
    const mock = createMockPaseo({ "ws-1": meta }); // 装载正常元数据（此时 handle.directory 仍保留旧合法 rootDir！）
    assert.equal(mock.api.workspaces.ref("ws-1").directory, rootDir, `${label}: 前置条件 handle.directory 必须仍保留旧合法目录`); // 确认攻击前置条件成立
    mock.setRefreshHook(async () => structuredClone(refreshedPayload)); // 注入含合法 metadata 但缺有效目录的刷新快照

    const headBefore = (await runGit(repoA, ["rev-parse", "HEAD"], { env })).trim(); // 记录写前 HEAD
    const statusBefore = await runGit(repoA, ["status", "--porcelain=v1", "-z"], { env }); // 记录写前索引与工作树状态
    const mirrorBefore = await fs.readFile(mirrorPath, "utf8"); // 记录写前镜像内容
    const writesBefore = mock.writeCount; // 记录写前 metadata 写入次数

    const actRes = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "stageFile", path: "keep.txt" }, { env }); // 1. 单仓写入口 executeGitAction
    assert.equal(actRes.ok, false, `${label}: executeGitAction 必须拒绝`); // 断言单仓写被拒
    assert.equal(actRes.code, "WORKSPACE_NOT_FOUND", `${label}: executeGitAction 必须返回 WORKSPACE_NOT_FOUND`); // 断言受控错误码

    await assert.rejects( // 2. 批量提交入口 executeBatchCommit
      () => executeBatchCommit(mock.api, { workspaceId: "ws-1", message: "r3 blocked", repoIds: ["r1"] }, { env }), // 尝试批量提交
      (err: unknown) => (err as { code?: string })?.code === "WORKSPACE_NOT_FOUND", // 断言受控错误码
      `${label}: executeBatchCommit 必须返回 WORKSPACE_NOT_FOUND`, // 断言说明
    ); // 结束批量提交断言

    await assert.rejects( // 3. setBaseBranch 写入口
      () => setBaseBranch(mock.api, { workspaceId: "ws-1", repoId: "r1", baseBranch: "develop" }), // 尝试切换基准分支
      /所有权校验失败/, // 断言因所有权校验失败拒绝
      `${label}: setBaseBranch 必须拒绝`, // 断言说明
    ); // 结束 setBaseBranch 断言

    await assert.rejects( // 4. setFileReviewed 写入口
      () => setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "r1", path: "keep.txt", reviewed: true }), // 尝试标记文件已阅
      /所有权校验失败/, // 断言因所有权校验失败拒绝
      `${label}: setFileReviewed 必须拒绝`, // 断言说明
    ); // 结束 setFileReviewed 断言

    assert.equal((await runGit(repoA, ["rev-parse", "HEAD"], { env })).trim(), headBefore, `${label}: Git HEAD 必须零写入`); // 验证 HEAD 未变
    assert.equal(await runGit(repoA, ["status", "--porcelain=v1", "-z"], { env }), statusBefore, `${label}: Git status 必须零写入`); // 验证工作树与暂存区未变
    assert.equal(mock.writeCount, writesBefore, `${label}: metadata 必须零写入`); // 验证宿主 metadata 未变
    assert.equal(await fs.readFile(mirrorPath, "utf8"), mirrorBefore, `${label}: .multi-repo.json 镜像必须零写入`); // 验证磁盘镜像未变
  }; // 结束 4 入口零写入断言辅助

  // 场景 1：refresh() 仅返回合法 metadata、完全缺少 directory 与 workspaceDirectory 字段
  await assertAllFourWriteEntriesRejected("缺少directory键", { metadata: { multiRepo: structuredClone(meta) } }); // 校验缺键拒绝

  // 场景 2：refresh() 返回合法 metadata + directory: undefined
  await assertAllFourWriteEntriesRejected("directory为undefined", { directory: undefined, metadata: { multiRepo: structuredClone(meta) } }); // 校验 undefined 拒绝

  // 场景 3：refresh() 返回合法 metadata + directory: "" 与纯空白字符串
  await assertAllFourWriteEntriesRejected("directory为空串", { directory: "", metadata: { multiRepo: structuredClone(meta) } }); // 校验空串拒绝
  await assertAllFourWriteEntriesRejected("directory为空白串", { directory: "   ", metadata: { multiRepo: structuredClone(meta) } }); // 校验空白串拒绝

  // 场景 4：refresh() 返回合法 metadata + workspaceDirectory: ""（真实字段为空串时同样拒绝）
  await assertAllFourWriteEntriesRejected("workspaceDirectory为空串", { workspaceDirectory: "", metadata: { multiRepo: structuredClone(meta) } }); // 校验真实字段空串拒绝

  // 场景 5：真实 Paseo 0.18.1 PaseoWorkspace 快照仅返回 workspaceDirectory（无 directory 键），且缓存 handle.directory 为 null -> 写路径正常放行无误杀
  const mockRealSdkShape = createMockPaseo({ "ws-1": meta }); // 装载正常元数据
  mockRealSdkShape.setDirectoryDirect("ws-1", null); // 刻意将缓存 handle.directory 置为 null，证明只采信本次刷新快照
  mockRealSdkShape.setRefreshHook(async () => ({ workspaceDirectory: rootDir, metadata: { multiRepo: structuredClone(meta) } })); // 模拟真实 @getpaseo/client 0.18.1 返回结构
  const okStage = await executeGitAction(mockRealSdkShape.api, { workspaceId: "ws-1", repoId: "r1", action: "stageFile", path: "keep.txt" }, { env }); // 执行真实写操作
  assert.equal(okStage.ok, true, "真实 Paseo 0.18.1 workspaceDirectory 快照应正常放行写入"); // 验证零误杀
}); // 结束 CR-P1-01-R3

test("CR-P1-05-R2: 受控子进程超过 5.2s 重试窗口未退出前持续持锁阻挡同仓第二次写 + runGitRaw 超时强杀 ESRCH", async (t) => { // 改动原因：补齐 R2 P1-05 / P2-01 回归单测；业务背景：验证绝不在周期重发 SIGKILL 定时器中提前 settle 释锁，并直接覆盖 runGitRaw 强杀路径；影响范围：server/git-exec.ts
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-p105-r2-")); // 创建独占沙箱
  t.after(async () => { // 无论成败均恢复生产默认钩子并清理沙箱
    configureGitExecForTest(); // 恢复默认 spawn 与 200ms/5000ms 定时间隔
    await fs.rm(sandbox, { recursive: true, force: true }); // 删除临时沙箱
  }); // 结束清理钩子

  const repo = await initGitRepo(path.join(sandbox, "repo")); // 初始化临时仓库路径

  // 1. 受控子进程事件单测：覆盖超过原 5.2s 窗口（多次周期重发 SIGKILL）未 emit exit 前，withRepoLock 严格阻挡同仓第二次写
  const createControlledChild = () => { // 构造可控 ChildProcess 事件桩
    const ee = new EventEmitter() as EventEmitter & { // 模拟 ChildProcess 关键属性与方法
      pid: number; // 模拟已成功 spawn 的正整数 PID
      exitCode: number | null; // 退出码（未退出前保持 null）
      signalCode: NodeJS.Signals | null; // 信号码（未退出前保持 null）
      stdin: PassThrough; // 可写 stdin 管道
      stdout: PassThrough; // 可读 stdout 管道
      stderr: PassThrough; // 可读 stderr 管道
      signals: Array<NodeJS.Signals | number | undefined>; // 记录收到的全部 kill 信号序列
      kill: (sig?: NodeJS.Signals | number) => boolean; // 记录信号但不自动 emit exit
    }; // 结束类型定义
    ee.pid = 424242; // 标示已成功派生子进程
    ee.exitCode = null; // 尚未退出
    ee.signalCode = null; // 尚未因信号退出
    ee.stdin = new PassThrough(); // 创建 stdin
    ee.stdout = new PassThrough(); // 创建 stdout
    ee.stderr = new PassThrough(); // 创建 stderr
    ee.signals = []; // 初始化信号记录
    ee.kill = (sig?: NodeJS.Signals | number) => { // 模拟内核暂未回报退出的顽固进程
      ee.signals.push(sig); // 记录收到的信号
      return true; // 模拟信号投递
    }; // 结束 kill 桩
    return ee; // 返回事件桩
  }; // 结束构造辅助

  const fakeChild1 = createControlledChild(); // 第一个持锁写操作对应的受控子进程（runGitWithStdin）
  const fakeChild2 = createControlledChild(); // 第二个受控子进程（runGitRaw）
  let spawnIndex = 0; // 记录 spawn 序号
  configureGitExecForTest({ // 注入受控 spawn 与极短重试周期（25ms 升级 + 30ms 周期重发，模拟跨越 5.2s 多轮重发）
    killEscalationDelayMs: 25, // 测试用短升级窗口
    killRetryIntervalMs: 30, // 测试用短周期重发窗口
    spawnFn: (() => { // 按顺序分发假子进程
      const idx = ++spawnIndex; // 递增序号
      return (idx === 1 ? fakeChild1 : fakeChild2) as unknown as ChildProcess; // 返回对应事件桩
    }) as unknown as typeof import("node:child_process").spawn, // 类型适配
  }); // 结束钩子注入

  let firstSettled = false; // 标记第一个持锁写是否已 settle
  let secondStarted = false; // 标记同仓第二次写是否已获锁开始执行
  const firstLockedWrite = withRepoLock(repo, () => // 第一次同仓写：runGitWithStdin 超时但不立即退出
    runGitWithStdin(repo, ["commit", "-F", "-"], "msg\n", { timeoutMs: 20 }), // 20ms 超时
  ).then(
    () => { firstSettled = true; return "resolved"; },
    (err) => { firstSettled = true; return err as Error; },
  ); // 捕获首次结果

  const secondLockedWrite = withRepoLock(repo, async () => { // 同仓排队的第二次写：在第一次子进程真正退出前绝不可启动
    secondStarted = true; // 记录获得仓锁时刻
    return "second-write-ok"; // 返回成功标记
  }); // 结束第二次写排队

  // 等待 160ms（远超 timeout 20ms + 升级 25ms + 3 轮周期重发 90ms），断言仍持续发 SIGKILL 且绝未提前 settle 或放行第二次写
  await new Promise((r) => setTimeout(r, 160)); // 推进超过多轮周期重发窗口
  assert.equal(fakeChild1.signals[0], "SIGTERM", "超时首次必须先发 SIGTERM"); // 断言首信号 SIGTERM
  const sigkillCount = fakeChild1.signals.filter((s) => s === "SIGKILL").length; // 统计 SIGKILL 次数
  assert.ok(sigkillCount >= 3, `跨越多轮重试周期应持续重发 SIGKILL（实际收到 ${sigkillCount} 次）`); // 断言周期重发
  assert.equal(firstSettled, false, "在收到子进程 exit/close 确认前绝不可提前 settle"); // 断言未提前 settle
  assert.equal(secondStarted, false, "持锁子进程未确认退出前必须持续阻挡同仓第二次写"); // 断言第二次写被阻挡

  // 已启动子进程在未退出前收到 error 事件也不得提前释锁
  fakeChild1.emit("error", new Error("transient signal error while alive")); // 注入已启动进程的 error 事件
  await new Promise((r) => setTimeout(r, 20)); // 给微任务队列机会
  assert.equal(firstSettled, false, "已启动子进程未退出前触发 error 也不得提前释锁"); // 断言仍未释锁
  assert.equal(secondStarted, false, "第二次写仍必须处于阻挡态"); // 断言仍被阻挡

  // 手动确认子进程真正退出 -> 立刻 settle 释锁并放行第二次写
  fakeChild1.signalCode = "SIGKILL"; // 设置内核退出信号状态
  fakeChild1.emit("exit", null, "SIGKILL"); // 发出进程退出确认事件
  const firstOutcome = await firstLockedWrite; // 等待首次写收口
  const secondOutcome = await secondLockedWrite; // 等待第二次写获锁完成
  assert.ok(firstOutcome instanceof Error && /超时/.test(firstOutcome.message), "首次写退出确认后应抛出超时错误"); // 校验超时异常
  assert.equal(secondStarted, true, "首次子进程退出确认后应立即释锁放行第二次写"); // 断言已放行
  assert.equal(secondOutcome, "second-write-ok"); // 校验第二次写成功

  // 2. 受控事件验证 runGitRaw 同样绝不提前 settle，直到 exit 才 resolve
  let rawSettled = false; // 标记 runGitRaw 是否提前 resolve
  const rawPromise = runGitRaw(repo, ["rev-parse", "@{u}"], { timeoutMs: 20 }).then((res) => { // 发起受控 runGitRaw
    rawSettled = true; // 记录 resolve 时刻
    return res; // 返回原始结果
  }); // 结束发起
  await new Promise((r) => setTimeout(r, 140)); // 等待跨越升级与多轮周期重发
  assert.equal(rawSettled, false, "runGitRaw 在未收到 exit/close 确认前绝不可提前 resolve"); // 断言未提前 resolve
  assert.ok(fakeChild2.signals.filter((s) => s === "SIGKILL").length >= 2, "runGitRaw 应持续周期重发 SIGKILL"); // 断言重发
  fakeChild2.signalCode = "SIGKILL"; // 设置退出信号
  fakeChild2.emit("exit", null, "SIGKILL"); // 触发退出确认
  const rawRes = await rawPromise; // 获取最终结果
  assert.equal(rawRes.killed, true); // 断言 killed=true
  assert.equal(rawRes.timedOut, true); // 断言 timedOut=true
  assert.equal(rawRes.signal, "SIGKILL"); // 断言信号

  // 3. 恢复真实原生 spawn，直接调用 runGitRaw 验证真实忽略 SIGTERM 子进程超时强杀且返回瞬间 PID 已 ESRCH
  configureGitExecForTest(); // 恢复原生 spawn 与生产默认 200ms/5000ms
  const stubScript = path.join(sandbox, "raw-ignore-sigterm.cjs"); // 真实忽略 SIGTERM 脚本
  const rawPidFile = path.join(sandbox, "raw-stub.pid"); // PID 文件
  await fs.writeFile( // 写出脚本
    stubScript,
    [
      'const fs = require("node:fs");',
      'if (process.env.STUB_WARMUP === "1") process.exit(0);', // 改动原因：支持夹具预热早退；业务背景：消除新建脚本首次执行冷启动抖动，不改 500ms 超时与任何断言；影响范围：CR-P1-05-R2
      'process.on("SIGTERM", () => {});',
      'fs.writeFileSync(process.env.STUB_PID_FILE, String(process.pid), "utf8");',
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
    "utf8",
  ); // 结束脚本写入
  const wrapper = await createGitWrapperDir(sandbox, `exec "${process.execPath}" "${stubScript}"`); // 包装为 git
  await runGitRaw(repo, ["--version"], { env: { ...wrapper.env, STUB_WARMUP: "1" }, timeoutMs: 5_000 }); // 改动原因：预热新建包装脚本消除首启冷扫抖动；业务背景：确保 500ms 超时触发前 stub 已完成 PID 落盘与 SIGTERM 忽略注册；影响范围：CR-P1-05-R2
  const realRawRes = await runGitRaw(repo, ["status"], { env: { ...wrapper.env, STUB_PID_FILE: rawPidFile }, timeoutMs: 500 }); // 直接调用 runGitRaw 超时强杀
  const realPid = Number.parseInt((await fs.readFile(rawPidFile, "utf8")).trim(), 10); // 读取真实子进程 PID
  assert.equal(realRawRes.killed, true, "真实 runGitRaw 超时强杀必须返回 killed=true"); // 校验 killed
  assert.equal(realRawRes.timedOut, true, "真实 runGitRaw 超时强杀必须返回 timedOut=true"); // 校验 timedOut
  assert.match(realRawRes.errorMessage ?? "", /超时/, "必须返回脱敏超时错误说明"); // 校验 errorMessage
  assert.throws( // 立即探测 PID 必须已 ESRCH
    () => process.kill(realPid, 0),
    (err: unknown) => (err as NodeJS.ErrnoException).code === "ESRCH",
    "runGitRaw 返回瞬间忽略 SIGTERM 的真实子进程必须已被 SIGKILL 杀灭（ESRCH）",
  ); // 结束 ESRCH 断言
}); // 结束 CR-P1-05-R2

test("CR-P1-06-R2: killed=true 或带 errorMessage 与 code=0 同时成立时，probeUpstreamRef 禁 Amend 且 Push 零写入", async (t) => { // 改动原因：补齐 R2 P1-06 回归单测；业务背景：防止子进程在终止过程中返回退出码 0 导致采信截断输出或误落入 origin 推送；影响范围：probeUpstreamRef / readOptionalGitConfig / resolveExplicitPushTarget
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-p106-r2-")); // 创建独占沙箱
  t.after(async () => { // 清理钩子与沙箱
    configureGitExecForTest(); // 恢复默认执行钩子
    await fs.rm(sandbox, { recursive: true, force: true }); // 清理临时目录
  }); // 结束清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const originBare = path.join(sandbox, "origin.git"); // 隔离 bare 远端
  await fs.mkdir(originBare, { recursive: true }); // 创建 bare 目录
  await runGit(originBare, ["init", "--bare", "-b", "main"], { env }); // 初始化 bare 远端

  const repo = await initGitRepo(path.join(sandbox, "repo"), { commitMessage: "c1" }); // 初始化工作仓
  await runGit(repo, ["remote", "add", "origin", originBare], { env }); // 绑定 origin
  await runGit(repo, ["push", "-u", "origin", "main"], { env }); // 推送 c1
  await fs.writeFile(path.join(repo, "foo.ts"), "c2 unpushed\n", "utf8"); // 本地新改动
  await runGit(repo, ["add", "foo.ts"], { env }); // 暂存
  await runGit(repo, ["commit", "-m", "c2 unpushed"], { env }); // 提交本地未推 c2

  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo }]); // 创建工作区夹具
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock Paseo
  const headBefore = (await runGit(repo, ["rev-parse", "HEAD"], { env })).trim(); // 记录写前 HEAD
  const originRefsBefore = await runGit(originBare, ["for-each-ref"], { env }); // 记录远端写前 refs

  // 构造捕获 SIGTERM 后主动以退出码 0 退出的真实子进程脚本（必然产生 killed: true + timedOut: true + code: 0！）
  const termExitZeroScript = path.join(sandbox, "sigterm-exit-zero.cjs"); // 脚本路径
  await fs.writeFile( // 写出脚本：收到 SIGTERM 时按环境变量输出并 exit(0)
    termExitZeroScript,
    [
      'if (process.env.STUB_WARMUP === "1") process.exit(0);', // 改动原因：支持夹具预热早退；业务背景：消除新建包装脚本首次执行冷扫延迟导致未注册 SIGTERM 处理器即被默认终止；影响范围：CR-P1-06-R2
      'process.on("SIGTERM", () => {',
      '  if (process.env.EXIT_ZERO_STDOUT) process.stdout.write(process.env.EXIT_ZERO_STDOUT);',
      "  process.exit(0);",
      "});",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
    "utf8",
  ); // 结束脚本写出

  // 1. 探测 @{u} 在超时终止过程中返回 code=0 与非空输出 -> probeUpstreamRef 必须返回 error，probeCanAmend 必须禁用 Amend
  const upstreamTermZeroWrapper = await createGitWrapperDir( // 拦截 @{u} 探测
    sandbox,
    [
      'case "$*" in',
      `  *"rev-parse --abbrev-ref --symbolic-full-name @{u}"*) echo "UPSTREAM_TERM0" >> "$LOG_FILE"; EXIT_ZERO_STDOUT="origin/main\n" exec "${process.execPath}" "${termExitZeroScript}" ;;`,
      '  *"commit --amend"*) echo "AMEND_CALLED" >> "$LOG_FILE" ;;',
      "esac",
    ].join("\n"),
  ); // 结束包装构造
  await runGitRaw(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { env: { ...upstreamTermZeroWrapper.env, STUB_WARMUP: "1" }, timeoutMs: 5_000 }); // 改动原因：预热 upstream 包装脚本消除首次执行冷扫抖动；业务背景：确保 800ms 超时触发前子进程已稳定注册 SIGTERM->exit(0) 处理器；影响范围：CR-P1-06-R2

  const rawCheck1 = await runGitRaw(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { env: upstreamTermZeroWrapper.env, timeoutMs: 800 }); // 改动原因：预留 800ms 充足启动窗口确保子进程稳定安装 SIGTERM 处理器后再超时；业务背景：消除并发测试下 Node 启动抖动导致未安装处理器即被默认 SIGTERM 终止；影响范围：CR-P1-06-R2
  assert.equal(rawCheck1.killed, true, "前置验证：runGitRaw 必须返回 killed=true"); // 确认 killed=true
  assert.equal(rawCheck1.code, 0, "前置验证：子进程响应 SIGTERM 主动 exit(0) 使 code=0 与 killed=true 同时成立"); // 确认 code=0

  const upstreamProbe = await probeUpstreamRef(repo, { env: upstreamTermZeroWrapper.env, timeoutMs: 800 }); // 调用 probeUpstreamRef
  assert.equal(upstreamProbe.status, "error", "killed=true 且 code=0 时 probeUpstreamRef 必须 fail-closed 返回 error"); // 断言 error
  const amendProbe = await probeCanAmend(repo, { env: upstreamTermZeroWrapper.env, timeoutMs: 800 }); // 调用 probeCanAmend
  assert.equal(amendProbe.canAmend, false, "killed=true 且 code=0 时必须禁用 Amend"); // 断言禁 Amend

  await fs.writeFile(upstreamTermZeroWrapper.logFile, "", "utf8"); // 清空拦截日志
  const blockedAmend = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "commit", message: "blocked", amend: true }, { env: upstreamTermZeroWrapper.env, timeoutMs: 800 }); // 尝试 Amend
  assert.equal(blockedAmend.ok, false); // 断言被拒
  assert.equal(blockedAmend.code, "AMEND_FORBIDDEN"); // 断言 AMEND_FORBIDDEN
  assert.equal((await fs.readFile(upstreamTermZeroWrapper.logFile, "utf8")).includes("AMEND_CALLED"), false, "严禁调用 git commit --amend"); // 零调用
  assert.equal((await runGit(repo, ["rev-parse", "HEAD"], { env })).trim(), headBefore, "HEAD 必须零写入"); // 零写入

  // 2. 探测 `config --get branch.main.pushRemote` 在超时终止过程中返回 code=0 与空串 -> 绝不落入 origin，必须报错拒绝 Push 且零写入
  const configTermZeroWrapper = await createGitWrapperDir( // 拦截 pushRemote 配置探测
    sandbox,
    [
      'case "$*" in',
      `  *"config --get branch.main.pushRemote"*) echo "CONFIG_TERM0" >> "$LOG_FILE"; EXIT_ZERO_STDOUT="" exec "${process.execPath}" "${termExitZeroScript}" ;;`,
      '  "push "*) echo "PUSH_CALLED" >> "$LOG_FILE" ;;',
      "esac",
    ].join("\n"),
  ); // 结束包装构造
  await runGitRaw(repo, ["config", "--get", "branch.main.pushRemote"], { env: { ...configTermZeroWrapper.env, STUB_WARMUP: "1" }, timeoutMs: 5_000 }); // 改动原因：预热 config 包装脚本消除首次执行冷扫抖动；业务背景：确保 800ms 超时触发前子进程已稳定注册 SIGTERM->exit(0) 处理器；影响范围：CR-P1-06-R2

  const rawCheck2 = await runGitRaw(repo, ["config", "--get", "branch.main.pushRemote"], { env: configTermZeroWrapper.env, timeoutMs: 800 }); // 预留充足启动窗口确保命中 SIGTERM->exit(0)
  assert.equal(rawCheck2.killed, true); // 确认 killed=true
  assert.equal(rawCheck2.code, 0); // 确认 code=0
  assert.equal(rawCheck2.stdout, ""); // 确认空串

  await fs.writeFile(configTermZeroWrapper.logFile, "", "utf8"); // 清空日志
  const blockedPush = await executeGitAction(mock.api, { workspaceId: "ws-1", repoId: "r1", action: "push" }, { env: configTermZeroWrapper.env, timeoutMs: 800 }); // 尝试 Push
  assert.equal(blockedPush.ok, false, "config 探测 killed=true + code=0 + 空串绝不可落入 origin，必须拒绝 Push"); // 断言拒绝
  assert.equal(blockedPush.code, "GIT_TIMEOUT", "超时终止应归类为 GIT_TIMEOUT"); // 断言超时码
  const pushLog = await fs.readFile(configTermZeroWrapper.logFile, "utf8"); // 读取拦截日志
  assert.equal(pushLog.includes("CONFIG_TERM0"), true, "应命中 pushRemote 配置探测注入"); // 确认命中
  assert.equal(pushLog.includes("PUSH_CALLED"), false, "严禁发起任何 git push"); // 零 push
  assert.equal(await runGit(originBare, ["for-each-ref"], { env }), originRefsBefore, "远端 refs 必须严格零写入"); // 远端零变化

  // 3. 额外验证非 killed 但带 errorMessage（如外部信号终止并附带 code=0）时同样拒绝
  configureGitExecForTest({ // 注入发出 close(0, "SIGTERM") 的受控子进程（runGitRaw 产生 killed=false, code=0, errorMessage!=undefined）
    spawnFn: (() => {
      const ee = new EventEmitter() as EventEmitter & { pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null; stdout: PassThrough; stderr: PassThrough; kill: () => boolean };
      ee.pid = 515151;
      ee.exitCode = 0;
      ee.signalCode = "SIGTERM";
      ee.stdout = new PassThrough();
      ee.stderr = new PassThrough();
      ee.kill = () => true;
      setImmediate(() => {
        ee.stdout.end("origin/main\n");
        ee.emit("close", 0, "SIGTERM");
      });
      return ee as unknown as ChildProcess;
    }) as unknown as typeof import("node:child_process").spawn,
  });
  const signalErrProbe = await probeUpstreamRef(repo, { env }); // 触发带 errorMessage 且 code=0 的探测
  assert.equal(signalErrProbe.status, "error", "带 errorMessage 且 code=0 时 probeUpstreamRef 必须返回 error"); // 断言拒绝
}); // 结束 CR-P1-06-R2

test("CR-P1-08-R2: 已暂存 mode 160000 的未初始化空子模块目录严格回退 MISSING，绝不误读父仓 HEAD", async (t) => { // 改动原因：补齐 R2 P1-08 回归单测；业务背景：未初始化空子模块目录不含 .git，必须通过 GIT_CEILING_DIRECTORIES 与 --show-toplevel 双重校验阻断向上发现父仓 HEAD；影响范围：computeSingleWorktreeHash / setFileReviewed
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrp2001-p108-r2-")); // 创建独占沙箱
  t.after(async () => fs.rm(sandbox, { recursive: true, force: true })); // 结束后清理

  const env = buildIsolatedGitEnv(); // 隔离环境
  const repo = await initGitRepo(path.join(sandbox, "repo"), { commitMessage: "parent head commit" }); // 初始化主仓工作树
  const parentHeadSha = (await runGit(repo, ["rev-parse", "HEAD"], { env })).trim(); // 读取父仓当前 HEAD SHA 作为反例对照
  assert.match(parentHeadSha, /^[0-9a-f]{40}$/, "父仓必须具有 40 位合法 HEAD SHA"); // 确认父仓 SHA 有效

  // 构造已暂存 mode 160000 的未初始化空子模块目录（目录存在但无自身 .git）
  const fakeSubCommitOid = "1111111111111111111111111111111111111111"; // 合法 40 位 hex 索引 gitlink OID
  await runGit(repo, ["update-index", "--add", "--cacheinfo", `160000,${fakeSubCommitOid},libs/uninit-sub`], { env }); // 在索引写入 mode 160000 gitlink 条目
  await fs.mkdir(path.join(repo, "libs", "uninit-sub"), { recursive: true }); // 创建对应未初始化空子模块目录（不含 .git）

  const { meta } = await createWorkspaceFixture(sandbox, [{ id: "r1", alias: "api", worktreePath: repo }]); // 创建工作区夹具
  const mock = createMockPaseo({ "ws-1": meta }); // 创建 Mock Paseo

  assert.equal(await isManagedGitlinkPath(repo, "libs/uninit-sub", { env }), true, "已暂存 mode 160000 必须识别为受管 gitlink"); // 确认 gitlink 识别

  // 独立按规格 03:661 公式计算期望 MISSING 哈希与错误父仓 HEAD 哈希
  const expectedMissingHash = crypto // 规格期望值：HEAD 无该条目(MISSING) + wtKind=other + wtMode=160000 + wtHash=MISSING
    .createHash("sha256")
    .update("v1\x00MISSING\x00other\x00160000\x00MISSING", "utf8")
    .digest("hex")
    .slice(0, 16); // 取前 16 位 hex
  const wrongParentHeadHash = crypto // 若误向上发现父仓 HEAD 得到的错误值
    .createHash("sha256")
    .update(`v1\x00MISSING\x00other\x00160000\x00${parentHeadSha}`, "utf8")
    .digest("hex")
    .slice(0, 16); // 取前 16 位 hex
  assert.notEqual(expectedMissingHash, wrongParentHeadHash, "前置校验：MISSING 哈希与父仓 HEAD 哈希必须不同"); // 确保区分度

  const singleHash = await computeSingleWorktreeHash(repo, "libs/uninit-sub", { env }); // 直接调用单文件指纹函数
  assert.equal(singleHash, expectedMissingHash, "未初始化空子模块必须严格按 MISSING 计算 worktreeHash"); // 断言等于 MISSING
  assert.notEqual(singleHash, wrongParentHeadHash, "严禁将父仓 HEAD SHA 算入未初始化子模块指纹"); // 断言不等于父仓 HEAD

  const reviewedRes = await setFileReviewed(mock.api, { workspaceId: "ws-1", repoId: "r1", path: "libs/uninit-sub", reviewed: true }); // 调用 setFileReviewed 入口验证端到端同源
  assert.equal(reviewedRes.reviewed, true); // 标记成功
  assert.equal(reviewedRes.worktreeHash, expectedMissingHash, "setFileReviewed 产出的指纹必须严格等于 MISSING 规则计算值"); // 断言等于 MISSING
  assert.notEqual(reviewedRes.worktreeHash, wrongParentHeadHash, "setFileReviewed 严禁误用父仓 HEAD SHA"); // 断言不等于父仓 HEAD
}); // 结束 CR-P1-08-R2
