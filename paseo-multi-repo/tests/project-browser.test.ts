import assert from "node:assert/strict"; // 引入严格断言库用于校验服务端浏览、探测与注册行为
import { execFile as nodeExecFile } from "node:child_process"; // 引入真实 execFile 用于构造真实 Git 夹具与混合替身
import fs from "node:fs/promises"; // 引入异步文件系统用于构造隔离临时目录与符号链接夹具
import os from "node:os"; // 引入系统信息用于定位临时根目录与测试主机名
import path from "node:path"; // 引入路径工具用于跨平台拼接与规范化校验
import test from "node:test"; // 引入 Node 原生测试框架组织 T1 单测与集成测
import { promisify } from "node:util"; // 引入 promisify 包装原生 execFile 便于 DI 委托
import contribute from "../index.server"; // 引入服务端插件入口以验证真实 RPC 注册与接线（TC-MRW001-06）
import { runGit } from "../server/git-exec"; // 复用既有安全 Git 执行器初始化真实临时 Git 仓库
import { // 引入待测项目浏览、探测与注册核心模块及 DI 类型（TDD RED：实现前将触发失败）
  browseDirectory, // 目录浏览核心实现
  probeGitRepo, // Git 仓库探测与双卷根校验核心实现
  registerProject, // Fail-Closed 项目注册核心实现
  type ProjectBrowserDeps, // 依赖注入选项类型
  type ProjectBrowserExecFileFn, // execFile DI 函数类型
  type ProjectBrowserFsApi, // fs DI 接口类型
  type ProjectBrowserPaseoApi, // Paseo API 最小子集 DI 类型
  type ProjectBrowserProjectEntry, // 已注册项目条目类型
} from "../server/project-browser"; // 指向新增服务端模块路径
import { // 引入 3 个新增具名 RPC 与既有聚合契约以校验接线与边界（TC-MRW001-06）
  browseDirectoryRpc, // 目录浏览 RPC 契约
  multiRepoContracts, // 一期 10 项聚合契约集合
  probeGitRepoRpc, // Git 探测 RPC 契约
  registerProjectRpc, // 项目注册 RPC 契约
} from "../shared/rpc"; // 指向共享 RPC 契约模块

const execFileAsync = promisify(nodeExecFile); // 将原生 execFile 转为 Promise，供集成测试真实执行 git 命令

/**
 * 在临时沙箱目录初始化带首个提交的真实 Git 仓库（DATA-MRW001-01），并可按需挂接本地 bare origin。
 */
async function initRealGitRepo( // 定义真实 Git 夹具构造函数，覆盖单测与集成测多类场景
  dir: string, // 目标仓库路径
  defaultBranch = "main", // 初始分支名，默认 main
): Promise<string> { // 返回经 realpath 规范化后的绝对路径
  await fs.mkdir(dir, { recursive: true }); // 创建目标仓库目录
  await runGit(dir, ["init", "-b", defaultBranch]); // 初始化指定默认分支的 Git 仓库
  await runGit(dir, ["config", "user.name", "MRW Test User"]); // 配置局部提交者名称避免依赖全局配置
  await runGit(dir, ["config", "user.email", "mrw-test@example.com"]); // 配置局部提交者邮箱保证提交可重复
  await fs.writeFile(path.join(dir, "README.md"), `# ${path.basename(dir)}\n`, "utf8"); // 写入初始文件形成有效工作树
  await runGit(dir, ["add", "README.md"]); // 暂存初始文件
  await runGit(dir, ["-c", "core.hooksPath=/dev/null", "commit", "-m", "initial commit"]); // 屏蔽全局 git hook 提交首个 commit，防止外部后台日志写入与测试清理竞态
  return await fs.realpath(dir); // 返回消除系统软链接（如 macOS /var -> /private/var）后的规范路径
} // 结束真实 Git 仓初始化函数

/**
 * 清理测试临时沙箱目录（附带有限次重试，防止 macOS 索引器或异步文件写入导致瞬态 ENOTEMPTY）。
 */
async function cleanupSandbox(sandbox: string): Promise<void> { // 定义健壮的临时目录清理辅助函数
  await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); // 递归删除并在瞬态 ENOTEMPTY 时短重试
} // 结束临时目录清理函数

/**
 * 构造可捕获 `index.server.ts` 注册 handler 的轻量假 PluginServerContext（TC-MRW001-06）。
 */
function createFakePluginServer() { // 创建假服务端上下文用于验证真实 RPC 接线与输入输出 Schema
  const handlers = new Map<string, (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>>(); // 记录按 RPC 名称注册的处理函数
  const contracts = new Map<string, { input: { parse: (v: unknown) => unknown }; output: { parse: (v: unknown) => unknown } }>(); // 记录各 RPC 契约用于执行输入输出 Schema 校验
  const server = { // 构造满足 index.server.ts contribute 入口最小调用面的假上下文
    registerSettings() { // 模拟 Host 级插件设置注册句柄
      return { // 返回只读设置句柄
        async read() { // 返回就绪的默认设置状态
          return { status: "ready" as const, revision: "1", values: {} }; // 交由 extractSettings 填充默认值
        }, // 结束 read 模拟
        subscribe() { // 返回空清理函数
          return () => {}; // 无需推送变更
        }, // 结束 subscribe 模拟
      }; // 结束设置句柄对象
    }, // 结束 registerSettings 模拟
    handle(contract: { name: string; input: { parse: (v: unknown) => unknown }; output?: { parse: (v: unknown) => unknown } }, fn: (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>) { // 捕获通过 server.handle 注册的 RPC
      handlers.set(contract.name, fn); // 按契约名保存实际 handler
      if (contract.output) { // 仅 RPC 契约具备 output Schema（订阅契约为 event）
        contracts.set(contract.name, { input: contract.input, output: contract.output }); // 保存输入输出校验器
      } // 结束 output 判断
    }, // 结束 handle 捕获
    addHook() { // 模拟生命周期 Hook 注册
      return () => {}; // 返回空清理函数
    }, // 结束 addHook 模拟
  }; // 结束假 server 对象

  async function invokeRpc(name: string, rawInput: unknown, paseo: ProjectBrowserPaseoApi): Promise<unknown> { // 通过真实输入输出 Schema 校验调用已注册 RPC handler
    const handler = handlers.get(name); // 查找已注册处理函数
    const contract = contracts.get(name); // 查找对应契约
    assert.ok(handler, `RPC ${name} 必须已在 index.server.ts 中注册`); // 断言目标 RPC 已接线
    assert.ok(contract, `RPC ${name} 必须携带输入输出 Schema`); // 断言存在完整契约
    const parsedInput = contract.input.parse(rawInput); // 先用真实 Zod Input Schema 校验与补默认值
    const rawOutput = await handler(parsedInput, { paseo }); // 执行真实已注册 handler
    return contract.output.parse(rawOutput); // 再用真实 Zod Output Schema 校验返回值结构
  } // 结束 RPC 调用辅助函数

  return { server, handlers, invokeRpc }; // 导出假 server 与测试调用器
} // 结束假 PluginServerContext 构造

/**
 * 创建内存可变的模拟 Paseo Projects API（MOCK-MRW001-02）。
 */
function createMockPaseoApi(initialProjects: ProjectBrowserProjectEntry[] = []): { // 构造可控项目列表替身
  api: ProjectBrowserPaseoApi; // 暴露给被测模块的最小 Paseo API
  projects: ProjectBrowserProjectEntry[]; // 允许测试在运行时追加或重置已注册项目
} { // 返回替身与可变列表引用
  const projects = [...initialProjects]; // 浅拷贝初始列表确保用例间不共享引用
  const api: ProjectBrowserPaseoApi = { // 实现最小 projects.list 接口
    projects: { // 项目命名空间
      async list() { // 返回当前快照副本
        return { projects: [...projects] }; // 避免被测代码意外修改测试状态
      }, // 结束 list 实现
    }, // 结束 projects 命名空间
  }; // 结束 api 对象
  return { api, projects }; // 返回替身封装
} // 结束模拟 Paseo API 构造

test("TC-MRW001-06: index.server.ts 正确接线 3 个新 RPC 且保持 multiRepoContracts 为既有 10 项", async (t) => { // 验证服务端集成接线与 Schema 边界
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrw001-tc06-")); // 创建隔离临时目录
  t.after(async () => { // 用例结束自动清理临时目录
    await cleanupSandbox(sandbox); // 彻底移除沙箱目录（含瞬态 ENOTEMPTY 重试）
  }); // 结束清理注册

  const repoDir = await initRealGitRepo(path.join(sandbox, "demo-repo")); // 初始化真实 Git 仓供 RPC 冒烟调用
  const fake = createFakePluginServer(); // 构造假 PluginServerContext
  const cleanup = contribute(fake.server as unknown as Parameters<typeof contribute>[0]); // 执行真实服务端入口注册全部 RPC
  t.after(() => { // 测试结束后释放插件注册句柄
    cleanup(); // 清理 watcher 与 hook
  }); // 结束清理注册

  assert.equal(Object.keys(multiRepoContracts).length, 10); // 强断言既有聚合契约仍严格为 10 项（DEC-MRW001-01）
  assert.ok(fake.handlers.has(browseDirectoryRpc.name)); // 确认 browse_directory 已接线
  assert.ok(fake.handlers.has(probeGitRepoRpc.name)); // 确认 probe_git_repo 已接线
  assert.ok(fake.handlers.has(registerProjectRpc.name)); // 确认 register_project 已接线

  const browseDefaults = browseDirectoryRpc.input.parse({}); // 校验 browse_directory 默认入参
  assert.equal(browseDefaults.showHidden, false); // 默认不展示隐藏目录
  assert.equal(browseDefaults.limit, 200); // 默认截断上限 200
  const registerDefaults = registerProjectRpc.input.parse({ path: repoDir }); // 校验 register_project 默认入参
  assert.equal(registerDefaults.useGitRoot, true); // 默认允许子目录回退仓根注册

  assert.equal(browseDirectoryRpc.input.safeParse({ limit: 0 }).success, false); // limit 下界 < 1 必须拒绝
  assert.equal(browseDirectoryRpc.input.safeParse({ limit: 201 }).success, false); // limit 上界 > 200 必须拒绝
  assert.equal(browseDirectoryRpc.input.safeParse({ query: "a".repeat(257) }).success, false); // query 超过 256 字符必须拒绝
  assert.equal(probeGitRepoRpc.input.safeParse({ path: "   " }).success, false); // probe 空白路径必须拒绝
  assert.equal(probeGitRepoRpc.input.safeParse({ path: "x".repeat(4097) }).success, false); // probe 超长路径必须拒绝
  assert.equal(registerProjectRpc.input.safeParse({ path: "   " }).success, false); // register 空白路径必须拒绝
  assert.equal(registerProjectRpc.input.safeParse({ path: "x".repeat(4097) }).success, false); // register 超长路径必须拒绝

  const mockPaseo = createMockPaseoApi([ // 预置已注册项目以便 register_project 通过幂等路径完成端到端接线验证
    { projectId: "proj-demo-1", projectDisplayName: "demo-repo", projectRootPath: repoDir, projectKind: "git" }, // 已注册的测试仓
  ]); // 结束 mockPaseo 构造

  const browsed = (await fake.invokeRpc(browseDirectoryRpc.name, { path: sandbox }, mockPaseo.api)) as { // 调用已注册 browse_directory handler
    entries: Array<{ name: string; isGitRepo: boolean }>; // 目录项类型收窄
    errorCode: string | null; // 错误码类型收窄
  }; // 结束调用
  assert.equal(browsed.errorCode, null); // 浏览沙箱目录无错误
  assert.ok(browsed.entries.some((item) => item.name === "demo-repo" && item.isGitRepo)); // 正确识别 demo-repo 为 Git 仓

  const probed = (await fake.invokeRpc(probeGitRepoRpc.name, { path: repoDir }, mockPaseo.api)) as { // 调用已注册 probe_git_repo handler
    isGitRepo: boolean; // 是否 Git 仓
    alreadyRegistered: boolean; // 是否已注册
    existingProjectId: string | null; // 已注册 ID
  }; // 结束调用
  assert.equal(probed.isGitRepo, true); // 确认识别为合法 Git 仓
  assert.equal(probed.alreadyRegistered, true); // 确认命中已注册清单
  assert.equal(probed.existingProjectId, "proj-demo-1"); // 确认返回原项目 ID

  const registered = (await fake.invokeRpc(registerProjectRpc.name, { path: repoDir }, mockPaseo.api)) as { // 调用已注册 register_project handler
    projectId: string; // 返回项目 ID
    alreadyRegistered: boolean; // 幂等标志
  }; // 结束调用
  assert.equal(registered.projectId, "proj-demo-1"); // 幂等复用既有 ID
  assert.equal(registered.alreadyRegistered, true); // 标记为已注册
}); // 结束 TC-MRW001-06 用例

test("TC-MRW001-07: 目录浏览支持默认主目录、查询过滤、隐藏开关、快捷根裁剪及错误码映射", async (t) => { // 验证 CONTRACT-01 全部浏览规则
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrw001-tc07-")); // 创建隔离测试沙箱
  t.after(async () => { // 测试结束后清理沙箱
    await cleanupSandbox(sandbox); // 递归删除临时目录（含瞬态重试）
  }); // 结束清理注册

  const fakeHome = await fs.realpath(await fs.mkdir(path.join(sandbox, "home"), { recursive: true }).then(() => path.join(sandbox, "home"))); // 构造可控主目录
  const browseRoot = path.join(fakeHome, "work"); // 构造待浏览目录
  await fs.mkdir(browseRoot, { recursive: true }); // 创建待浏览根目录
  await fs.mkdir(path.join(browseRoot, "AlphaRepo", ".git"), { recursive: true }); // 构造带 .git 的可见目录
  await fs.mkdir(path.join(browseRoot, "plain-dir"), { recursive: true }); // 构造普通非 Git 目录
  await fs.mkdir(path.join(browseRoot, "node_modules"), { recursive: true }); // 构造默认应跳过的 node_modules
  await fs.mkdir(path.join(browseRoot, ".secret-dir"), { recursive: true }); // 构造自定义隐藏目录
  await fs.mkdir(path.join(browseRoot, ".git"), { recursive: true }); // 构造即使 showHidden=true 也应跳过的 .git
  const regularFile = path.join(browseRoot, "notes.txt"); // 构造普通文件路径
  await fs.writeFile(regularFile, "hello", "utf8"); // 写入普通文件验证过滤与 not_directory 错误
  await fs.symlink(path.join(browseRoot, "missing-target"), path.join(browseRoot, "broken-link")); // 构造坏符号链接验证静默跳过

  // 准备 6 个存在父目录与 5 个常见代码目录，验证项目父目录最多 4 个、总 quickRoots 最多 8 个且去重
  const parentDirs: string[] = []; // 收集构造的父目录列表
  for (let i = 1; i <= 6; i++) { // 创建 6 个不同父目录验证前 4 高频截断
    const pDir = path.join(sandbox, `org-${i}`); // 构造父目录路径
    await fs.mkdir(path.join(pDir, `repo-${i}`), { recursive: true }); // 创建子仓目录
    parentDirs.push(await fs.realpath(pDir)); // 记录规范化父目录路径
  } // 结束父目录创建循环
  for (const commonName of ["Desktop", "Projects", "code", "workspace", "dev", "src"]) { // 创建 6 个常见代码目录（projects 留空不存在）
    await fs.mkdir(path.join(fakeHome, commonName), { recursive: true }); // 创建存在的常见代码目录
  } // 结束常见目录创建循环

  const mockPaseo = createMockPaseoApi([ // 按不同频次注册项目以验证高频父目录排序与最多 4 个上限
    { projectId: "p1", projectRootPath: path.join(parentDirs[0]!, "r1"), projectKind: "git" }, // org-1 频次 3
    { projectId: "p2", projectRootPath: path.join(parentDirs[0]!, "r2"), projectKind: "git" }, // org-1 频次 3
    { projectId: "p3", projectRootPath: path.join(parentDirs[0]!, "r3"), projectKind: "git" }, // org-1 频次 3
    { projectId: "p4", projectRootPath: path.join(parentDirs[1]!, "r1"), projectKind: "git" }, // org-2 频次 2
    { projectId: "p5", projectRootPath: path.join(parentDirs[1]!, "r2"), projectKind: "git" }, // org-2 频次 2
    { projectId: "p6", projectRootPath: path.join(parentDirs[2]!, "r1"), projectKind: "git" }, // org-3 频次 2
    { projectId: "p7", projectRootPath: path.join(parentDirs[2]!, "r2"), projectKind: "git" }, // org-3 频次 2
    { projectId: "p8", projectRootPath: path.join(parentDirs[3]!, "r1"), projectKind: "git" }, // org-4 频次 2
    { projectId: "p9", projectRootPath: path.join(parentDirs[3]!, "r2"), projectKind: "git" }, // org-4 频次 2
    { projectId: "p10", projectRootPath: path.join(parentDirs[4]!, "r1"), projectKind: "git" }, // org-5 频次 1（应被前 4 截断）
    { projectId: "p11", projectRootPath: path.join(parentDirs[5]!, "r1"), projectKind: "git" }, // org-6 频次 1（应被前 4 截断）
    { projectId: "p12", projectRootPath: path.join(sandbox, "missing-parent", "r"), projectKind: "git" }, // 不存在的父目录（不得进入 quickRoots）
  ]); // 结束项目列表构造

  const deps: ProjectBrowserDeps = { // 注入测试主目录与项目列表
    homedir: () => fakeHome, // 绑定可控主目录
    paseo: mockPaseo.api, // 注入模拟 Paseo API
  }; // 结束 DI 配置

  const defaultHomeRes = await browseDirectory({}, deps); // 省略 path 应默认进入 homedir()
  assert.equal(defaultHomeRes.currentPath, fakeHome); // 校验当前目录等于测试主目录
  assert.equal(defaultHomeRes.parentPath, path.dirname(fakeHome)); // 校验上级目录计算正确
  assert.equal(defaultHomeRes.sep, path.sep); // 校验路径分隔符
  assert.equal(defaultHomeRes.errorCode, null); // 校验无错误
  assert.ok(defaultHomeRes.quickRoots.length <= 8, `quickRoots 数量 ${defaultHomeRes.quickRoots.length} 不得超过 8`); // 校验快捷根总数上限 8
  assert.equal(defaultHomeRes.quickRoots[0]?.path, fakeHome); // 首位必须是主目录 ~
  const quickPaths = defaultHomeRes.quickRoots.map((q) => q.path); // 提取全部快捷根路径用于去重与包含校验
  assert.equal(new Set(quickPaths).size, quickPaths.length); // 校验快捷根严格去重
  const includedOrgParents = parentDirs.filter((d) => quickPaths.includes(d)); // 统计入选的项目父目录数量
  assert.equal(includedOrgParents.length, 4); // 校验项目高频父目录严格截断为前 4 个
  assert.equal(quickPaths.includes(parentDirs[4]!), false); // 低频第 5 个父目录不得出现
  assert.equal(quickPaths.includes(path.join(sandbox, "missing-parent")), false); // 不存在的目录不得出现

  const defaultList = await browseDirectory({ path: browseRoot }, deps); // 默认浏览夹具目录
  assert.deepEqual( // 校验仅返回可见非 node_modules 目录且准确标记 isGitRepo
    defaultList.entries.map((e) => ({ name: e.name, isGitRepo: e.isGitRepo })), // 映射名称与 Git 标志
    [ // 期望按名称排序的目录项
      { name: "AlphaRepo", isGitRepo: true }, // 带 .git 标记的可见目录
      { name: "plain-dir", isGitRepo: false }, // 普通可见目录
    ], // 结束期望列表
  ); // 结束断言

  const queriedLower = await browseDirectory({ path: browseRoot, query: "alpharepo" }, deps); // 小写查询测试大小写不敏感
  const queriedUpper = await browseDirectory({ path: browseRoot, query: "ALPHAREPO" }, deps); // 大写查询测试大小写不敏感
  assert.deepEqual(queriedLower.entries.map((e) => e.name), ["AlphaRepo"]); // 小写命中 AlphaRepo
  assert.deepEqual(queriedUpper.entries.map((e) => e.name), ["AlphaRepo"]); // 大写命中 AlphaRepo

  const withHidden = await browseDirectory({ path: browseRoot, showHidden: true }, deps); // 开启 showHidden 浏览
  const hiddenNames = withHidden.entries.map((e) => e.name); // 提取返回目录名列表
  assert.equal(hiddenNames.includes(".secret-dir"), true); // 自定义隐藏目录可见
  assert.equal(hiddenNames.includes(".git"), false); // showHidden=true 时仍必须跳过 .git

  const missingRes = await browseDirectory({ path: path.join(browseRoot, "no-such-dir") }, deps); // 浏览不存在路径
  assert.equal(missingRes.errorCode, "not_found"); // 映射 not_found
  assert.ok(missingRes.message && missingRes.message.length > 0); // 返回可读中文提示

  const fileRes = await browseDirectory({ path: regularFile }, deps); // 浏览普通文件
  assert.equal(fileRes.errorCode, "not_directory"); // 映射 not_directory
  assert.ok(fileRes.message && fileRes.message.length > 0); // 返回可读中文提示

  for (const code of ["EACCES", "EPERM"] as const) { // 分别注入 EACCES 与 EPERM 验证均映射 permission_denied（P2）
    const deniedPath = path.join(browseRoot, `denied-${code}`); // 构造被拒路径
    const injectedFs: ProjectBrowserFsApi = { // 构造仅对目标路径抛权限错误的 fs 替身（MOCK-MRW001-04）
      stat: async (p) => { // 拦截目标路径 stat
        if (path.resolve(p) === path.resolve(deniedPath)) { // 命中注入目标路径
          const err = new Error(`permission denied: ${code}`) as NodeJS.ErrnoException; // 构造系统权限错误
          err.code = code; // 设置对应错误码
          throw err; // 抛出注入异常
        } // 结束路径判断
        return fs.stat(p); // 其余路径委托真实 fs.stat
      }, // 结束 stat 替身
      realpath: (p) => fs.realpath(p), // 委托真实 realpath
      readdir: (p, opts) => fs.readdir(p, opts as { withFileTypes: true }), // 委托真实 readdir
      access: (p) => fs.access(p), // 委托真实 access
    }; // 结束注入 fs 替身
    const deniedRes = await browseDirectory({ path: deniedPath }, { ...deps, fs: injectedFs }); // 执行权限拒绝浏览
    assert.equal(deniedRes.errorCode, "permission_denied", `${code} 必须映射为 permission_denied`); // 断言统一映射 permission_denied
    assert.ok(deniedRes.message && deniedRes.message.length > 0); // 断言返回非空中文提示
  } // 结束权限错误循环
}); // 结束 TC-MRW001-07 用例

test("TC-MRW001-08: 551 子目录大目录截断、并发峰值 <=16、零 Git 子进程与 SSD <500ms 实测", async (t) => { // 验证大目录容量、并发上限与性能指标
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrw001-tc08-")); // 创建本地 SSD 临时父目录（DATA-MRW001-02）
  t.after(async () => { // 清理 551 子目录夹具
    await cleanupSandbox(sandbox); // 删除沙箱目录（含瞬态重试）
  }); // 结束清理注册

  await Promise.all( // 并行创建 d000..d550 共 551 个可见子目录加快夹具初始化
    Array.from({ length: 551 }, (_, idx) => // 生成 551 个目录索引
      fs.mkdir(path.join(sandbox, `d${String(idx).padStart(3, "0")}`), { recursive: true }), // 创建子目录
    ), // 结束索引数组
  ); // 结束目录创建
  await fs.mkdir(path.join(sandbox, "d010", ".git"), { recursive: true }); // 在可见前 200 条内放置 .git 标记
  await fs.mkdir(path.join(sandbox, ".hidden-extra"), { recursive: true }); // 放置隐藏目录验证默认跳过
  await fs.mkdir(path.join(sandbox, ".git"), { recursive: true }); // 放置 .git 目录验证跳过
  await fs.mkdir(path.join(sandbox, "node_modules"), { recursive: true }); // 放置 node_modules 验证跳过
  await fs.writeFile(path.join(sandbox, "plain.txt"), "data", "utf8"); // 放置普通文件验证跳过
  await fs.symlink(path.join(sandbox, "does-not-exist"), path.join(sandbox, "d000-broken-link")); // 放置坏软链接验证静默跳过

  let execFileCalls = 0; // 记录 execFile 调用次数，验证浏览目录绝不启动 Git 子进程
  const trackingExecFile: ProjectBrowserExecFileFn = async () => { // 替身 execFile
    execFileCalls++; // 累加调用计数
    throw new Error("browseDirectory 严禁调用 execFile"); // 若被误调立即失败
  }; // 结束替身定义

  let activeAccess = 0; // 记录当前并发中的 fs.access 数量
  let peakAccess = 0; // 记录整个浏览过程 fs.access 并发峰值
  const gatedFs: ProjectBrowserFsApi = { // 构造带可控微小延迟屏障的 fs 替身测量真实并发峰值（MOCK-MRW001-04）
    stat: (p) => fs.stat(p), // 委托真实 stat
    realpath: (p) => fs.realpath(p), // 委托真实 realpath
    readdir: (p, opts) => fs.readdir(p, opts as { withFileTypes: true }), // 委托真实 readdir
    access: async (p) => { // 包装 fs.access 统计并发峰值
      activeAccess++; // 进入并发计数 +1
      peakAccess = Math.max(peakAccess, activeAccess); // 更新并发峰值
      try { // 确保异常路径也递减并发计数
        await new Promise((resolve) => setTimeout(resolve, 2)); // 注入 2ms 屏障使并发池充分打满以验证上限
        return await fs.access(p); // 执行真实 access 探测 .git
      } finally { // 释放并发槽位
        activeAccess--; // 退出并发计数 -1
      } // 结束 finally
    }, // 结束 access 包装
  }; // 结束 gatedFs 替身

  const gatedRes = await browseDirectory( // 带并发探针浏览 551 个子目录
    { path: sandbox }, // 省略 limit 使用默认 200
    { fs: gatedFs, execFile: trackingExecFile, homedir: () => sandbox }, // 注入带屏障 fs 与禁用 execFile
  ); // 结束调用
  assert.equal(gatedRes.entries.length, 200); // 默认最多返回 200 条
  assert.equal(gatedRes.truncated, true); // 551 > 200 必须标记 truncated=true
  assert.equal(gatedRes.entries.find((e) => e.name === "d010")?.isGitRepo, true); // 验证 d010 的 .git 标记准确
  assert.equal(gatedRes.entries.find((e) => e.name === "d011")?.isGitRepo, false); // 验证普通目录 isGitRepo=false
  assert.ok(peakAccess <= 16, `fs.access 并发峰值 ${peakAccess} 不得超过 16`); // 强断言并发度 <= 16
  assert.ok(peakAccess >= 2, `fs.access 并发峰值 ${peakAccess} 应实际并发执行`); // 确认确为并发池而非全串行
  assert.equal(execFileCalls, 0); // 强断言 browseDirectory 零次调用 execFile

  const limitOne = await browseDirectory( // 传入 limit=1 验证显式截断边界
    { path: sandbox, limit: 1 }, // 限制仅返回 1 条
    { execFile: trackingExecFile, homedir: () => sandbox }, // 注入禁用 execFile
  ); // 结束调用
  assert.equal(limitOne.entries.length, 1); // 严格返回 1 条
  assert.equal(limitOne.truncated, true); // 仍有更多目录故 truncated=true

  const queryOne = await browseDirectory( // 按精确名称过滤到单条目录（即使位于第 550 条）
    { path: sandbox, query: "d550" }, // 检索末尾目录 d550
    { execFile: trackingExecFile, homedir: () => sandbox }, // 注入禁用 execFile
  ); // 结束调用
  assert.deepEqual(queryOne.entries.map((e) => e.name), ["d550"]); // 精确命中 d550
  assert.equal(queryOne.truncated, false); // 过滤结果仅 1 条故 truncated=false

  // 去掉探测屏障，在本地真实 SSD 上单独计时默认浏览 551 子目录单次请求耗时（验收 <500ms）
  const startedAt = performance.now(); // 记录真实 SSD 浏览起始高精度时间
  const ssdRes = await browseDirectory( // 执行无屏障真实文件系统浏览
    { path: sandbox }, // 默认 200 截断
    { execFile: trackingExecFile, homedir: () => sandbox }, // 仅禁 execFile，fs 全部走真实磁盘
  ); // 结束调用
  const elapsedMs = performance.now() - startedAt; // 计算单次请求耗时（毫秒）
  assert.equal(ssdRes.entries.length, 200); // 校验无屏障结果完整
  assert.equal(ssdRes.truncated, true); // 校验截断标志
  assert.equal(execFileCalls, 0); // 校验零子进程
  assert.ok( // 断言本地 SSD 单次响应耗时严格 < 500ms
    elapsedMs < 500, // NFR 阈值 500ms
    `551 子目录本地 SSD 浏览耗时 ${elapsedMs.toFixed(2)}ms 超过 500ms 阈值 (host=${os.hostname()}, platform=${process.platform})`, // 输出机器与实测耗时便于落盘证据
  ); // 结束性能断言
  console.info(`[TC-MRW001-08] 551 dirs SSD browseDirectory elapsed=${elapsedMs.toFixed(2)}ms host=${os.hostname()} arch=${process.arch}`); // 打印实测耗时供验收报告采集
}); // 结束 TC-MRW001-08 用例

test("TC-MRW001-09: probeGitRepo 精准探测仓根、子目录、~、软链幂等、默认分支优先级及双卷根拦截", async (t) => { // 验证 CONTRACT-02 全量探测逻辑
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrw001-tc09-")); // 创建隔离沙箱
  t.after(async () => { // 用例结束自动清理
    await cleanupSandbox(sandbox); // 删除临时沙箱（含瞬态重试）
  }); // 结束清理注册

  const fakeHome = await fs.realpath(await fs.mkdir(path.join(sandbox, "home"), { recursive: true }).then(() => path.join(sandbox, "home"))); // 构造可控主目录
  const repoWithOrigin = await initRealGitRepo(path.join(fakeHome, "repo-origin"), "main"); // 构造带远端 origin 的真实仓库
  const bareOrigin = path.join(sandbox, "bare-origin.git"); // 构造本地 bare origin 路径
  await fs.mkdir(bareOrigin, { recursive: true }); // 创建 bare 目录
  await runGit(bareOrigin, ["init", "--bare", "-b", "main"]); // 初始化 bare 远端
  await runGit(repoWithOrigin, ["remote", "add", "origin", bareOrigin]); // 关联本地 origin
  await runGit(repoWithOrigin, ["push", "-u", "origin", "main"]); // 推送 main 至 origin
  await runGit(repoWithOrigin, ["checkout", "-b", "feature/local-work"]); // 切换本地 HEAD 至不同于 origin/HEAD 的分支
  await runGit(repoWithOrigin, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]); // 设置 origin/HEAD 指向 main 验证远端优先

  const nestedDir = path.join(repoWithOrigin, "src", "nested"); // 构造 Git 子目录路径
  await fs.mkdir(nestedDir, { recursive: true }); // 创建子目录
  const repoSymlink = path.join(sandbox, "link-to-repo"); // 构造指向仓根的软链接路径
  await fs.symlink(repoWithOrigin, repoSymlink); // 创建仓根软链接验证 realpath 幂等匹配

  const repoNoOrigin = await initRealGitRepo(path.join(sandbox, "repo-no-origin"), "develop"); // 构造无 origin/HEAD 的仓库验证回退当前 HEAD
  const nonGitDir = await fs.realpath(await fs.mkdir(path.join(sandbox, "not-a-git"), { recursive: true }).then(() => path.join(sandbox, "not-a-git"))); // 构造非 Git 目录
  const regularFile = path.join(sandbox, "file.txt"); // 构造普通文件路径
  await fs.writeFile(regularFile, "plain", "utf8"); // 写入普通文件

  const rootSymlink = path.join(sandbox, "link-to-fs-root"); // 构造指向文件系统卷根 `/` 的符号链接（P1-04）
  const fsRoot = path.parse(sandbox).root; // 获取当前平台卷根（POSIX 为 `/`）
  await fs.symlink(fsRoot, rootSymlink); // 创建指向卷根的软链接

  const mockPaseo = createMockPaseoApi([ // 将 repoWithOrigin 预置为已注册项目
    { projectId: "proj-origin-1", projectDisplayName: "repo-origin", projectRootPath: repoWithOrigin, projectKind: "git" }, // 已注册仓
  ]); // 结束 mockPaseo

  const recordedGitCalls: Array<{ file: string; args: readonly string[]; timeout?: number }> = []; // 记录全部 git 执行参数以验证超时与零调用
  const trackingRealExecFile: ProjectBrowserExecFileFn = async (file, args, options) => { // 包装真实 execFile 并记录调用明细
    recordedGitCalls.push({ file, args: [...args], timeout: options.timeout }); // 记录可执行名、参数数组与超时配置
    const res = await execFileAsync(file, [...args], { ...options, encoding: "utf8" }); // 委托真实子进程执行
    return { stdout: String(res.stdout), stderr: String(res.stderr) }; // 返回标准输出与错误输出
  }; // 结束包装函数

  const deps: ProjectBrowserDeps = { // 组装默认 DI 依赖
    homedir: () => fakeHome, // 绑定可控主目录
    paseo: mockPaseo.api, // 注入项目清单替身
    execFile: trackingRealExecFile, // 注入带记录的真实 execFile
  }; // 结束 DI 组装

  // 1. 探测仓根（同时校验 origin/HEAD 优先于当前 HEAD，且 rev-parse 限时 3000ms）
  const rootProbe = await probeGitRepo({ path: repoWithOrigin }, deps); // 探测带 origin 的仓根
  assert.equal(rootProbe.exists, true); // 路径存在
  assert.equal(rootProbe.isDirectory, true); // 是目录
  assert.equal(rootProbe.isGitRepo, true); // 是 Git 仓
  assert.equal(rootProbe.isSubdirectory, false); // 非子目录
  assert.equal(rootProbe.gitRoot, repoWithOrigin); // 仓根一致
  assert.equal(rootProbe.repoName, "repo-origin"); // 仓库名为末级目录名
  assert.equal(rootProbe.defaultBranch, "main"); // 优先取 origin/HEAD (main) 而非当前 HEAD (feature/local-work)
  assert.equal(rootProbe.alreadyRegistered, true); // 命中已注册清单
  assert.equal(rootProbe.existingProjectId, "proj-origin-1"); // 返回既有 projectId
  assert.equal(rootProbe.errorCode, null); // 无错误码
  const revParseCall = recordedGitCalls.find((c) => c.args.includes("--show-toplevel")); // 查找 rev-parse 调用记录
  assert.ok(revParseCall, "应记录 rev-parse --show-toplevel 调用"); // 确认存在调用记录
  assert.equal(revParseCall.timeout, 3000); // 校验 rev-parse 限时 3000ms

  // 2. 探测 Git 子目录与 ~ 路径展开
  const subProbe = await probeGitRepo({ path: "~/repo-origin/src/nested" }, deps); // 通过 ~ 相对路径探测子目录
  assert.equal(subProbe.isGitRepo, true); // 识别为 Git 仓
  assert.equal(subProbe.isSubdirectory, true); // 准确标记为子目录
  assert.equal(subProbe.gitRoot, repoWithOrigin); // 归一化到真实仓根
  assert.equal(subProbe.resolvedPath, await fs.realpath(nestedDir)); // resolvedPath 为子目录规范路径
  assert.equal(subProbe.alreadyRegistered, true); // 通过仓根命中已注册
  assert.equal(subProbe.existingProjectId, "proj-origin-1"); // 返回原项目 ID

  // 3. 通过指向仓根的软链接探测，验证 realpath 幂等识别已注册
  const linkProbe = await probeGitRepo({ path: repoSymlink }, deps); // 探测软链接别名
  assert.equal(linkProbe.isGitRepo, true); // 识别为 Git 仓
  assert.equal(linkProbe.isSubdirectory, false); // 软链指向仓根本体故非子目录
  assert.equal(linkProbe.gitRoot, repoWithOrigin); // 归一化为真实物理路径
  assert.equal(linkProbe.alreadyRegistered, true); // 幂等识别已注册
  assert.equal(linkProbe.existingProjectId, "proj-origin-1"); // 返回既有项目 ID

  // 4. 缺少 origin/HEAD 时回退当前 HEAD (develop)
  const noOriginProbe = await probeGitRepo({ path: repoNoOrigin }, deps); // 探测无远端仓库
  assert.equal(noOriginProbe.isGitRepo, true); // 识别为 Git 仓
  assert.equal(noOriginProbe.defaultBranch, "develop"); // 回退至当前 HEAD 分支 develop
  assert.equal(noOriginProbe.alreadyRegistered, false); // 未在清单中
  assert.equal(noOriginProbe.existingProjectId, null); // 无已有项目 ID

  // 5. 异常路径映射：非 Git、缺失路径、普通文件、无权限
  const nonGitProbe = await probeGitRepo({ path: nonGitDir }, deps); // 探测非 Git 目录
  assert.equal(nonGitProbe.errorCode, "not_git_repo"); // 返回 not_git_repo
  assert.equal(nonGitProbe.isGitRepo, false); // 标记非 Git 仓

  const missingProbe = await probeGitRepo({ path: path.join(sandbox, "absent") }, deps); // 探测缺失路径
  assert.equal(missingProbe.errorCode, "not_found"); // 返回 not_found
  assert.equal(missingProbe.exists, false); // 标记不存在

  const fileProbe = await probeGitRepo({ path: regularFile }, deps); // 探测普通文件
  assert.equal(fileProbe.errorCode, "not_directory"); // 返回 not_directory
  assert.equal(fileProbe.isDirectory, false); // 标记非目录

  const deniedFs: ProjectBrowserFsApi = { // 构造对指定路径抛 EACCES 的 fs 替身
    stat: async () => { // 统一抛权限拒绝
      const err = new Error("EACCES") as NodeJS.ErrnoException; // 构造权限异常
      err.code = "EACCES"; // 赋值 EACCES
      throw err; // 抛出异常
    }, // 结束 stat
    realpath: (p) => fs.realpath(p), // 委托真实 realpath
    readdir: (p, opts) => fs.readdir(p, opts as { withFileTypes: true }), // 委托真实 readdir
    access: (p) => fs.access(p), // 委托真实 access
  }; // 结束替身
  const deniedProbe = await probeGitRepo({ path: nonGitDir }, { ...deps, fs: deniedFs }); // 探测无权限路径
  assert.equal(deniedProbe.errorCode, "permission_denied"); // 映射 permission_denied

  // 6. 卷根与指向卷根的符号链接均返回 root_forbidden 且零次启动 Git（P1-04）
  const callsBeforeRoot = recordedGitCalls.length; // 记录卷根校验前的 git 调用数
  const directRootProbe = await probeGitRepo({ path: fsRoot }, deps); // 直接探测卷根 `/`
  assert.equal(directRootProbe.errorCode, "root_forbidden"); // 返回 root_forbidden
  assert.equal(directRootProbe.isGitRepo, false); // 不可判定为可注册 Git 仓
  assert.equal(recordedGitCalls.length, callsBeforeRoot, "直接探测卷根必须零次启动 Git"); // 断言未触发 Git

  const symlinkRootProbe = await probeGitRepo({ path: rootSymlink }, deps); // 探测指向卷根的符号链接别名
  assert.equal(symlinkRootProbe.errorCode, "root_forbidden"); // 经 realpath 后识别为卷根并返回 root_forbidden
  assert.equal(symlinkRootProbe.isGitRepo, false); // 不可注册
  assert.equal(recordedGitCalls.length, callsBeforeRoot, "探测指向卷根的符号链接必须零次启动 Git"); // 断言未触发 Git

  // 7. 探测替身模拟 git rev-parse 返回卷根 `/` 时同样拦截为 root_forbidden（二次卷根校验）
  const rootReturningGit: ProjectBrowserExecFileFn = async (_file, args) => { // 构造返回卷根的 git 替身
    if (args.includes("--show-toplevel")) { // 拦截 show-toplevel 调用
      return { stdout: `${fsRoot}\n`, stderr: "" }; // 伪造返回卷根 `/`
    } // 结束拦截
    return { stdout: "", stderr: "" }; // 其余命令返回空
  }; // 结束替身
  const gitRootForbiddenProbe = await probeGitRepo({ path: nonGitDir }, { ...deps, execFile: rootReturningGit }); // 用替身执行探测
  assert.equal(gitRootForbiddenProbe.errorCode, "root_forbidden"); // 二次校验命中卷根并返回 root_forbidden
  assert.equal(gitRootForbiddenProbe.gitRoot, null); // 拒绝暴露卷根作为合法 gitRoot
}); // 结束 TC-MRW001-09 用例

test("TC-MRW001-10: registerProject Fail-Closed 前置校验、子目录切根注册与幂等查重", async (t) => { // 验证 CONTRACT-03 前置拦截与幂等
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrw001-tc10-")); // 创建隔离沙箱
  t.after(async () => { // 清理测试沙箱
    await cleanupSandbox(sandbox); // 删除目录（含瞬态重试）
  }); // 结束清理注册

  const repoDir = await initRealGitRepo(path.join(sandbox, "svc-order"), "main"); // 创建真实未注册 Git 仓
  const nestedDir = path.join(repoDir, "src", "api"); // 创建仓内子目录
  await fs.mkdir(nestedDir, { recursive: true }); // 写入子目录
  const repoLink = path.join(sandbox, "svc-order-link"); // 创建指向仓根的软链接
  await fs.symlink(repoDir, repoLink); // 建立软链接
  const nonGitDir = path.join(sandbox, "plain-folder"); // 创建非 Git 目录
  await fs.mkdir(nonGitDir, { recursive: true }); // 写入非 Git 目录
  const regularFile = path.join(sandbox, "readme.txt"); // 创建普通文件
  await fs.writeFile(regularFile, "x", "utf8"); // 写入普通文件
  const fsRoot = path.parse(sandbox).root; // 获取卷根路径
  const rootLink = path.join(sandbox, "root-alias"); // 创建指向卷根的软链接
  await fs.symlink(fsRoot, rootLink); // 建立卷根软链接

  const mockPaseo = createMockPaseoApi([]); // 初始无已注册项目
  const cliCalls: Array<{ file: string; args: readonly string[] }> = []; // 记录全部 Paseo CLI 注册调用
  const hybridExecFile: ProjectBrowserExecFileFn = async (file, args, options) => { // 集成测试替身：git 走真实进程，paseo CLI 走假响应（MOCK-MRW001-01）
    if (file === "git") { // Git 探测委托真实 git 命令
      const res = await execFileAsync(file, [...args], { ...options, encoding: "utf8" }); // 运行真实 git
      return { stdout: String(res.stdout), stderr: String(res.stderr) }; // 返回真实输出
    } // 结束 git 分支
    cliCalls.push({ file, args: [...args] }); // 记录 Paseo 注册 CLI 调用
    const targetPath = args[args.indexOf("create") + 1] ?? ""; // 提取传给 project create 的目标路径
    return { // 返回模拟的 Paseo CLI JSON 响应
      stdout: JSON.stringify({ projectId: "proj-new-order", name: "svc-order", path: targetPath }), // 标准响应结构
      stderr: "", // 无 stderr
    }; // 结束假响应
  }; // 结束混合替身

  const deps: ProjectBrowserDeps = { // 构造注册依赖
    paseo: mockPaseo.api, // 注入项目清单替身
    execFile: hybridExecFile, // 注入混合执行器
    env: { ...process.env, PASEO_HOME: path.join(sandbox, "paseo-home") }, // 提供有效 PASEO_HOME
  }; // 结束依赖构造

  // 1. 所有非法/禁用目标均 fail-closed 抛错且注册 CLI 调用为 0
  const rejectedCases: Array<{ label: string; input: { path: string; useGitRoot?: boolean }; overrideExec?: ProjectBrowserExecFileFn }> = [ // 枚举全部前置拒绝场景
    { label: "非 Git 目录", input: { path: nonGitDir } }, // 非 Git 目录拒绝
    { label: "缺失路径", input: { path: path.join(sandbox, "missing") } }, // 缺失路径拒绝
    { label: "普通文件", input: { path: regularFile } }, // 文件路径拒绝
    { label: "文件系统卷根", input: { path: fsRoot } }, // 直接卷根拒绝
    { label: "指向卷根的符号链接", input: { path: rootLink } }, // 符号链接卷根拒绝
    { // 探测替身返回卷根同样拒绝
      label: "rev-parse 返回卷根替身", // 用例标签
      input: { path: nonGitDir }, // 任意存在目录
      overrideExec: async (file, args) => { // 伪造 git 返回卷根
        if (file === "git" && args.includes("--show-toplevel")) { // 拦截 show-toplevel
          return { stdout: `${fsRoot}\n`, stderr: "" }; // 返回卷根
        } // 结束拦截
        cliCalls.push({ file, args: [...args] }); // 若误调 CLI 记入计数触发断言失败
        return { stdout: "{}", stderr: "" }; // 兜底返回
      }, // 结束覆写
    }, // 结束返回卷根用例
    { label: "useGitRoot=false 的 Git 子目录", input: { path: nestedDir, useGitRoot: false } }, // 禁用自动切根时拒绝子目录
  ]; // 结束用例集合

  for (const item of rejectedCases) { // 逐项断言抛错且零 CLI 调用
    await assert.rejects( // 必须抛出明确业务错误
      () => registerProject(item.input, item.overrideExec ? { ...deps, execFile: item.overrideExec } : deps), // 执行注册
      /./, // 必须为非空错误消息
      `${item.label} 必须被 fail-closed 拦截`, // 断言说明
    ); // 结束 rejects 断言
  } // 结束前置拒绝循环
  assert.equal(cliCalls.length, 0, "全部前置拦截场景下注册 CLI 调用总数必须为 0"); // 强断言零 CLI 调用

  // 2. 默认注册 Git 子目录 -> 仅向 CLI 传规范化 gitRoot，返回 resolvedFromSubdirectory=true
  const created = await registerProject({ path: nestedDir }, deps); // 默认 useGitRoot=true 注册子目录
  assert.equal(created.projectId, "proj-new-order"); // 返回 CLI 创建的 ID
  assert.equal(created.rootPath, repoDir); // 输出规范化仓库根路径
  assert.equal(created.alreadyRegistered, false); // 首次注册标记 false
  assert.equal(created.resolvedFromSubdirectory, true); // 标记由子目录切根解析
  assert.equal(cliCalls.length, 1); // 仅触发一次 CLI 调用
  assert.equal(cliCalls[0]?.args[cliCalls[0].args.indexOf("create") + 1], repoDir); // 传给 CLI 的路径必须是规范化仓根而非子目录

  // 3. 更新清单后，通过仓根或软链接再次注册均幂等返回原 ID 且不再启动 CLI
  mockPaseo.projects.push({ projectId: "proj-new-order", projectDisplayName: "svc-order", projectRootPath: repoDir, projectKind: "git" }); // 同步清单为已注册
  const againByRoot = await registerProject({ path: repoDir }, deps); // 通过仓根重复注册
  assert.equal(againByRoot.projectId, "proj-new-order"); // 返回原 ID
  assert.equal(againByRoot.alreadyRegistered, true); // 标记已注册
  assert.equal(againByRoot.resolvedFromSubdirectory, false); // 非子目录

  const againByLink = await registerProject({ path: repoLink }, deps); // 通过软链接重复注册
  assert.equal(againByLink.projectId, "proj-new-order"); // 幂等返回原 ID
  assert.equal(againByLink.alreadyRegistered, true); // 标记已注册
  assert.equal(cliCalls.length, 1, "幂等命中后注册 CLI 调用总数必须仍为 1"); // 强断言未产生新 CLI 调用
}); // 结束 TC-MRW001-10 用例

test("TC-MRW001-11: registerProject 路由、缺/空 PASEO_HOME 阻断、PASEO_CLI 回退与 CLI 异常/超时重试幂等", async (t) => { // 验证 DEC-MRW001-02 与 CLI 故障处理
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrw001-tc11-")); // 创建隔离沙箱
  t.after(async () => { // 清理测试目录
    await cleanupSandbox(sandbox); // 删除沙箱（含瞬态重试）
  }); // 结束清理注册

  const repoDir = await initRealGitRepo(path.join(sandbox, "svc-pay"), "main"); // 创建真实 Git 仓
  const mockPaseo = createMockPaseoApi([]); // 初始未注册
  const capturedCalls: Array<{ file: string; args: readonly string[]; env?: NodeJS.ProcessEnv; timeout?: number; windowsHide?: boolean }> = []; // 记录每次 CLI 调用完整参数与选项

  let nextCliResponder: (file: string, args: readonly string[]) => Promise<{ stdout: string; stderr: string }> = async () => ({ // 可切换的 CLI 响应控制器
    stdout: JSON.stringify({ projectId: "proj-pay-1", name: "svc-pay", path: repoDir }), // 默认成功响应
    stderr: "", // 空 stderr
  }); // 结束默认控制器

  const mockExecFile: ProjectBrowserExecFileFn = async (file, args, options) => { // 混合执行器：git 走真实，CLI 走受控替身
    if (file === "git") { // Git 命令委托真实执行
      const res = await execFileAsync(file, [...args], { ...options, encoding: "utf8" }); // 真实 git
      return { stdout: String(res.stdout), stderr: String(res.stderr) }; // 返回输出
    } // 结束 git 分支
    capturedCalls.push({ // 记录 CLI 调用所有关键选项
      file, // 可执行文件名
      args: [...args], // 参数数组副本
      env: options.env ? { ...options.env } : undefined, // 子进程 env 副本
      timeout: options.timeout, // 超时毫秒数
      windowsHide: options.windowsHide, // Windows 隐藏窗口选项
    }); // 结束记录
    return await nextCliResponder(file, args); // 执行当前测试用例注入的响应行为
  }; // 结束执行器

  // 1. 缺失或纯空白 PASEO_HOME 必须 fail-closed 抛错且 CLI 调用为 0（P1-01）
  for (const badHome of [undefined, "", "   \t\n"]) { // 遍历缺失与空白 PASEO_HOME
    const envCopy: NodeJS.ProcessEnv = { PATH: process.env.PATH }; // 构造隔离 env
    if (badHome !== undefined) envCopy.PASEO_HOME = badHome; // 按例设置空白值
    await assert.rejects( // 必须立即阻止注册
      () => registerProject({ path: repoDir }, { paseo: mockPaseo.api, execFile: mockExecFile, env: envCopy }), // 调用注册
      /PASEO_HOME/, // 报错明确指出缺少 PASEO_HOME
    ); // 结束断言
  } // 结束 badHome 循环
  assert.equal(capturedCalls.length, 0, "缺失/空白 PASEO_HOME 时 CLI 调用数必须为 0"); // 强断言零 CLI 调用

  // 2. 注入 PASEO_HOME、PASEO_CLI、PASEO_HOST：验证显式 --home、独立 argv、15s 超时、windowsHide 及环境副本剥离 PASEO_HOST
  const tmpPaseoHome = path.join(sandbox, "isolated-home"); // 测试隔离 home 目录
  const injectedEnv: NodeJS.ProcessEnv = { // 模拟插件进程环境
    PATH: process.env.PATH, // 保留 PATH
    PASEO_HOME: tmpPaseoHome, // 注入目标 daemon home
    PASEO_CLI: "/custom/bin/paseo-cli", // 注入自定义 CLI 路径
    PASEO_HOST: "https://remote.example.test", // 注入可能导致 TARGET_AMBIGUOUS 的 PASEO_HOST
  }; // 结束环境构造
  const res1 = await registerProject({ path: repoDir }, { paseo: mockPaseo.api, execFile: mockExecFile, env: injectedEnv }); // 执行首次注册
  assert.equal(res1.projectId, "proj-pay-1"); // 返回创建 ID
  assert.equal(capturedCalls.length, 1); // 记录 1 次 CLI 调用
  const firstCall = capturedCalls[0]!; // 读取首次调用详情
  assert.equal(firstCall.file, "/custom/bin/paseo-cli"); // 使用配置的 PASEO_CLI
  assert.deepEqual(firstCall.args, ["--home", tmpPaseoHome, "project", "create", repoDir, "--json"]); // 独立 argv 传参
  assert.equal(firstCall.timeout, 15_000); // 15 秒超时
  assert.equal(firstCall.windowsHide, true); // 隐藏窗口标志
  assert.equal(firstCall.env?.PASEO_HOST, undefined); // 子进程环境副本已删除 PASEO_HOST
  assert.equal(injectedEnv.PASEO_HOST, "https://remote.example.test"); // 原进程环境未被篡改

  // 3. 缺省 PASEO_CLI 时回退默认 "paseo"
  const envWithoutCli: NodeJS.ProcessEnv = { PATH: process.env.PATH, PASEO_HOME: tmpPaseoHome }; // 省略 PASEO_CLI
  await registerProject({ path: repoDir }, { paseo: mockPaseo.api, execFile: mockExecFile, env: envWithoutCli }); // 执行注册
  assert.equal(capturedCalls[1]?.file, "paseo"); // 回退默认 paseo 命令

  // 4. 模拟非零退出、超时、坏 JSON、缺 projectId、缺 path，全部明确失败
  const failureResponders: Array<{ label: string; fn: typeof nextCliResponder }> = [ // 枚举全部 CLI 故障模式
    { // 非零退出码
      label: "非零退出", // 场景名
      fn: async () => { // 模拟退出码 1
        const err = new Error("Command failed") as Error & { code?: number; stderr?: string }; // 构造错误对象
        err.code = 1; // 非零退出码
        err.stderr = "daemon rejected project"; // 错误详情
        throw err; // 抛出故障
      }, // 结束模拟
    }, // 结束非零场景
    { // 执行超时
      label: "超时", // 场景名
      fn: async () => { // 模拟 killed + ETIMEDOUT
        const err = new Error("timed out") as Error & { killed?: boolean; code?: string }; // 构造超时错误
        err.killed = true; // 标记超时终止
        err.code = "ETIMEDOUT"; // 标记超时码
        throw err; // 抛出超时
      }, // 结束模拟
    }, // 结束超时场景
    { // 坏 JSON 输出
      label: "坏 JSON", // 场景名
      fn: async () => ({ stdout: "{not-valid-json", stderr: "" }), // 返回损坏 JSON
    }, // 结束坏 JSON 场景
    { // 缺少 projectId
      label: "缺 projectId", // 场景名
      fn: async () => ({ stdout: JSON.stringify({ name: "svc-pay", path: repoDir }), stderr: "" }), // 缺失 ID
    }, // 结束缺 ID 场景
    { // 缺少 path
      label: "缺 path", // 场景名
      fn: async () => ({ stdout: JSON.stringify({ projectId: "proj-x", name: "svc-pay" }), stderr: "" }), // 缺失路径
    }, // 结束缺路径场景
  ]; // 结束故障集合

  for (const scenario of failureResponders) { // 逐一验证故障明确抛错
    nextCliResponder = scenario.fn; // 切换故障控制器
    await assert.rejects( // 必须抛出明确错误
      () => registerProject({ path: repoDir }, { paseo: mockPaseo.api, execFile: mockExecFile, env: envWithoutCli }), // 触发注册
      /./, // 非空错误信息
      `CLI ${scenario.label} 必须抛出明确错误`, // 断言说明
    ); // 结束断言
  } // 结束故障循环

  // 5. 模拟 CLI 写入成功但回包超时，重试前清单已更新 -> 幂等返回原 ID 且零二次 CLI 调用
  const callsBeforeTimeout = capturedCalls.length; // 记录超时前调用数
  nextCliResponder = async () => { // 模拟超时但后台已落库
    mockPaseo.projects.push({ projectId: "proj-written-before-timeout", projectDisplayName: "svc-pay", projectRootPath: repoDir, projectKind: "git" }); // 模拟 daemon 侧已落库
    const err = new Error("ETIMEDOUT") as Error & { killed?: boolean }; // 构造回包超时错误
    err.killed = true; // 标记超时
    throw err; // 首次抛出超时
  }; // 结束模拟
  await assert.rejects(() => registerProject({ path: repoDir }, { paseo: mockPaseo.api, execFile: mockExecFile, env: envWithoutCli })); // 首次因超时失败
  assert.equal(capturedCalls.length, callsBeforeTimeout + 1); // 首次执行了一次 CLI

  const retryRes = await registerProject({ path: repoDir }, { paseo: mockPaseo.api, execFile: mockExecFile, env: envWithoutCli }); // 原地重试注册
  assert.equal(retryRes.projectId, "proj-written-before-timeout"); // 幂等返回已写入 ID
  assert.equal(retryRes.alreadyRegistered, true); // 标记已注册
  assert.equal(capturedCalls.length, callsBeforeTimeout + 1, "回包超时后重试命中清单不得触发第二次 CLI 调用"); // 强断言零二次 CLI
}); // 结束 TC-MRW001-11 用例

test("P1-6 回归: 输入目录首次 realpath 成功但 Git 返回仓根的二次 realpath 失败时返回对应错误码且 Paseo CLI 调用为 0", async (t) => { // 覆盖 CR P1-6 安全契约缺口
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrw001-p1-6-")); // 创建隔离沙箱
  t.after(async () => { // 测试结束后清理沙箱
    await cleanupSandbox(sandbox); // 删除临时目录
  }); // 结束清理注册

  const repoDir = await initRealGitRepo(path.join(sandbox, "svc-p16"), "main"); // 创建真实 Git 仓
  const subDir = path.join(repoDir, "packages", "core"); // 创建仓内子目录
  await fs.mkdir(subDir, { recursive: true }); // 落盘子目录
  const mockPaseo = createMockPaseoApi([]); // 空已注册列表

  let cliCalls = 0; // 统计 Paseo CLI 调用次数（必须始终为 0）
  const trackingExecFile: ProjectBrowserExecFileFn = async (file, args, options) => { // 混合执行器：git 走真实，paseo CLI 记数
    if (file === "git") { // Git 走真实命令返回 repoDir
      const res = await execFileAsync(file, [...args], { ...options, encoding: "utf8" }); // 运行真实 git
      return { stdout: String(res.stdout), stderr: String(res.stderr) }; // 返回真实输出
    } // 结束 git 分支
    cliCalls += 1; // 若误调用 Paseo CLI 立即累加触发断言失败
    return { stdout: "{}", stderr: "" }; // 占位返回
  }; // 结束执行器

  const cases: ReadonlyArray<{ readonly errCode: string; readonly expectedProbeCode: string }> = [ // 覆盖 EACCES 与 ENOENT 两类二次 realpath 失败
    { errCode: "EACCES", expectedProbeCode: "permission_denied" }, // 权限拒绝 -> permission_denied
    { errCode: "ENOENT", expectedProbeCode: "not_found" }, // 目录瞬态缺失 -> not_found
  ]; // 结束场景表

  for (const item of cases) { // 逐项验证 probeGitRepo 与 registerProject 均严格拦截
    let realpathCount = 0; // 记录当前用例内 realpath 调用次数
    const failingSecondRealpathFs: ProjectBrowserFsApi = { // 构造首次 realpath 成功、第二次（Git 仓根）失败的 fs DI
      stat: (p) => fs.stat(p), // 透传真实 stat
      realpath: async (p) => { // 精准拦截第二次 realpath
        realpathCount += 1; // 计数自增
        if (realpathCount === 2) { // 第二次即对 git rev-parse --show-toplevel 返回仓根的 realpath 校验
          const err = Object.assign(new Error(`simulated ${item.errCode} on gitRoot`), { code: item.errCode }); // 模拟文件系统错误
          throw err; // 抛出异常验证绝不回退词法路径
        } // 结束第二次拦截
        return fs.realpath(p); // 第一次（输入目录）正常返回真实物理路径
      }, // 结束 realpath
      readdir: (p) => fs.readdir(p, { withFileTypes: true }), // 透传 readdir
      access: (p) => fs.access(p), // 透传 access
    }; // 结束 fs DI

    const probe = await probeGitRepo({ path: subDir }, { fs: failingSecondRealpathFs, paseo: mockPaseo.api, execFile: trackingExecFile }); // 探测子目录
    assert.equal(probe.isGitRepo, false); // 严禁判定为合法 Git 仓
    assert.equal(probe.gitRoot, null); // 严禁回退词法路径暴露 gitRoot
    assert.equal(probe.errorCode, item.expectedProbeCode); // 必须映射为对应结构化错误码

    realpathCount = 0; // 复位计数供 registerProject 独立验证
    await assert.rejects( // registerProject 必须立即抛出含对应错误码的异常
      () =>
        registerProject(
          { path: subDir }, // 输入子目录
          {
            fs: failingSecondRealpathFs, // 注入二次 realpath 失败 fs
            paseo: mockPaseo.api, // 空项目清单
            execFile: trackingExecFile, // 追踪 CLI 调用
            env: { ...process.env, PASEO_HOME: path.join(sandbox, "paseo-home") }, // 提供合法 PASEO_HOME
          },
        ),
      new RegExp(`\\[${item.expectedProbeCode}\\]`), // 断言抛出对应错误码
    ); // 结束 rejects 断言
  } // 结束场景循环

  assert.equal(cliCalls, 0, "Git 仓根二次 realpath 失败时 Paseo CLI 调用次数必须严格为 0"); // 核心断言：零 CLI 调用
}); // 结束 P1-6 回归测试

test("TC-MRW001-12: 含空格/引号/shell 元字符路径安全传递 argv、拒绝 NUL 路径且不泄露敏感值", async (t) => { // 验证命令注入防护、NUL 拦截与敏感值脱敏
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "mrw001-tc12-")); // 创建隔离沙箱
  t.after(async () => { // 清理测试目录
    await cleanupSandbox(sandbox); // 删除沙箱（含瞬态重试）
  }); // 结束清理注册

  // 创建含空格、单引号与 shell 元字符的合法字面目录名（严禁被 shell 解释执行）
  const trickyName = "repo 'quoted' $(echo pwned);&"; // 含空格、引号、命令替换与分号元字符
  const trickyRepo = await initRealGitRepo(path.join(sandbox, trickyName), "main"); // 初始化真实 Git 仓
  const mockPaseo = createMockPaseoApi([]); // 空已注册列表

  const recorded: Array<{ file: string; args: readonly string[]; shell?: unknown }> = []; // 记录每次 execFile 参数与选项
  const safeExecFile: ProjectBrowserExecFileFn = async (file, args, options) => { // 检查是否误传 shell 选项并记录 argv
    recorded.push({ file, args: [...args], shell: (options as Record<string, unknown>).shell }); // 记录调用明细
    if (file === "git") { // Git 走真实 execFile
      const res = await execFileAsync(file, [...args], { ...options, encoding: "utf8" }); // 真实执行 git
      return { stdout: String(res.stdout), stderr: String(res.stderr) }; // 返回真实输出
    } // 结束 git 分支
    return { // 模拟 CLI 成功返回
      stdout: JSON.stringify({ projectId: "proj-tricky", name: trickyName, path: trickyRepo }), // 返回字面路径
      stderr: "", // 空 stderr
    }; // 结束模拟返回
  }; // 结束 safeExecFile

  const probeRes = await probeGitRepo({ path: trickyRepo }, { paseo: mockPaseo.api, execFile: safeExecFile }); // 探测含特殊字符路径
  assert.equal(probeRes.isGitRepo, true); // 准确探测成功
  assert.equal(probeRes.gitRoot, trickyRepo); // 仓根保持字面一致

  const regRes = await registerProject( // 注册含特殊字符路径
    { path: trickyRepo }, // 输入含特殊字符路径
    { paseo: mockPaseo.api, execFile: safeExecFile, env: { PATH: process.env.PATH, PASEO_HOME: path.join(sandbox, "home") } }, // 注入有效 PASEO_HOME
  ); // 结束调用
  assert.equal(regRes.projectId, "proj-tricky"); // 注册成功

  // 断言所有调用均以独立 argv 元素传递路径，且均未启用 shell
  for (const call of recorded) { // 遍历全部子进程记录
    assert.equal(call.shell, undefined, `execFile(${call.file}) 不得传入 shell 选项`); // 强断言无 shell 启动
  } // 结束遍历
  const gitTopCall = recorded.find((c) => c.file === "git" && c.args.includes("--show-toplevel")); // 定位 git 探测调用
  assert.ok(gitTopCall && gitTopCall.args.includes(trickyRepo), "规范路径必须作为独立 argv 元素传给 git"); // 验证独立 argv
  const cliCreateCall = recorded.find((c) => c.file === "paseo" && c.args.includes("create")); // 定位 CLI 注册调用
  assert.ok(cliCreateCall && cliCreateCall.args.includes(trickyRepo), "规范路径必须作为独立 argv 元素传给 paseo CLI"); // 验证独立 argv

  // 含 NUL (\0) 的路径必须在启动任何子进程前直接拒绝
  const countBeforeNul = recorded.length; // 记录测试前调用次数
  await assert.rejects(() => browseDirectory({ path: `${trickyRepo}\0evil` }, { execFile: safeExecFile })); // browse 拒绝 NUL
  await assert.rejects(() => probeGitRepo({ path: `${trickyRepo}\0evil` }, { execFile: safeExecFile })); // probe 拒绝 NUL
  await assert.rejects(() => registerProject({ path: `${trickyRepo}\0evil` }, { execFile: safeExecFile, env: { PASEO_HOME: sandbox } })); // register 拒绝 NUL
  assert.equal(recorded.length, countBeforeNul, "含 NUL 的路径必须在启动子进程前拒绝"); // 强断言零子进程

  // 以合成敏感标记验证异常文案与错误摘要绝不泄露敏感凭据
  const syntheticSecret = "SYNTHETIC_SECRET_TOKEN_9f8e7d6c5b"; // 合成敏感标记用于检测泄露
  const secretLeakExecFile: ProjectBrowserExecFileFn = async (file, args, options) => { // 模拟 CLI stderr 混入敏感值的故障
    if (file === "git") { // Git 走真实命令
      const res = await execFileAsync(file, [...args], { ...options, encoding: "utf8" }); // 执行真实 git
      return { stdout: String(res.stdout), stderr: String(res.stderr) }; // 返回真实输出
    } // 结束 git 分支
    const err = new Error(`request failed Authorization: Bearer ${syntheticSecret}`) as Error & { stderr?: string }; // 模拟含敏感凭据的错误
    err.stderr = `token=${syntheticSecret} failed`; // stderr 亦包含合成敏感值
    throw err; // 抛出故障
  }; // 结束模拟
  await assert.rejects( // 断言抛出的业务错误已脱敏不包含合成敏感值
    () =>
      registerProject( // 触发注册失败
        { path: trickyRepo }, // 合法仓库路径
        { // 注入含敏感环境变量与故障执行器
          paseo: mockPaseo.api, // 空清单
          execFile: secretLeakExecFile, // 注入泄露模拟执行器
          env: { PATH: process.env.PATH, PASEO_HOME: path.join(sandbox, "home"), PASEO_AUTH_TOKEN: syntheticSecret }, // 注入敏感 env
        }, // 结束依赖
      ), // 结束调用
    (err: unknown) => { // 自定义断言回调检查错误文本
      const msg = err instanceof Error ? err.message : String(err); // 提取错误文本
      assert.equal(msg.includes(syntheticSecret), false, "错误消息严禁泄露敏感凭据值"); // 强断言不含敏感标记
      return true; // 校验通过
    }, // 结束回调
  ); // 结束 rejects 断言

  // 验证 git-exec.ts 与 provisioner.ts 的分支/worktree 参数全链路走 execFile 独立 argv（无 shell 拼接执行风险）
  const probeMarkerFile = path.join(sandbox, "shell-injection-marker.txt"); // 构造命令注入探针文件路径
  const maliciousBranchArg = `$(touch "${probeMarkerFile}")`; // 构造含命令替换的恶意分支名参数
  await runGit(trickyRepo, ["rev-parse", "--verify", "--quiet", `refs/heads/${maliciousBranchArg}`], { allowExit: [1, 128] }); // 通过 runGit 独立 argv 传入含 shell 元字符的分支名
  await assert.rejects(() => fs.access(probeMarkerFile), "runGit 独立 argv 传递分支参数严禁触发 shell 命令执行"); // 强断言探针文件绝未被创建
  const gitExecSrc = await fs.readFile(path.resolve(import.meta.dirname, "../server/git-exec.ts"), "utf8"); // 读取 git-exec.ts 源码核验执行方式
  const provisionerSrc = await fs.readFile(path.resolve(import.meta.dirname, "../server/provisioner.ts"), "utf8"); // 读取 provisioner.ts 源码核验分支调用方式
  assert.match(gitExecSrc, /(?:execFile|spawn)\(\s*"git",\s*\[\.\.\.args\]/, "git-exec.ts 必须经 execFile/spawn(\"git\", [...args]) 传递独立 argv"); // 改动原因：P1-05 将 git-exec.ts 统一升级为无 shell 的 spawn(\"git\", [...args]) 以支持受控强杀；业务背景：保持独立 argv 无命令注入等价校验；影响范围：TC-MRW001-12
  assert.equal(/\bshell\s*:\s*true\b/.test(gitExecSrc), false, "git-exec.ts 严禁开启 shell: true"); // 断言 git-exec.ts 未开启 shell
  assert.equal(/\bexec\s*\(/.test(gitExecSrc), false, "git-exec.ts 严禁使用 shell 字符串拼接 exec()"); // 断言无 exec() 调用
  assert.equal(/\bexec\s*\(|\bshell\s*:\s*true\b/.test(provisionerSrc), false, "provisioner.ts 严禁使用 shell 拼接执行分支命令"); // 断言 provisioner.ts 无 shell 拼接
  assert.match(provisionerSrc, /runGit\([^)]*,\s*\["worktree",\s*"add"/, "provisioner.ts 创建 worktree 与分支必须通过 runGit 独立 argv 数组"); // 断言 worktree/分支参数走 runGit 独立 argv
}); // 结束 TC-MRW001-12 用例
