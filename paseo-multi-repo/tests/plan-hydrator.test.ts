import assert from "node:assert/strict"; // 改动原因：引入严格断言库；业务背景：验证 MRA-001 T2 确定性水合预检引擎 TC-MRA001-11/12/13；影响范围：tests/plan-hydrator.test.ts
import { spawn } from "node:child_process"; // 改动原因：引入子进程派生；业务背景：驱动本机临时 git-http-backend CGI 提供零放宽 file:// 的回环远端仓；影响范围：tests/plan-hydrator.test.ts
import fs from "node:fs/promises"; // 改动原因：引入异步文件操作；业务背景：构造隔离 Git 仓库、扫描目录与非目录 cloneBaseDir 夹具；影响范围：tests/plan-hydrator.test.ts
import http from "node:http"; // 改动原因：引入本机 HTTP 服务；业务背景：绑定 127.0.0.1:0 搭建回环临时 Git HTTP 上游测试真实 ls-remote --symref；影响范围：tests/plan-hydrator.test.ts
import os from "node:os"; // 改动原因：引入临时目录定位；业务背景：保证所有测试夹具隔离在 os.tmpdir()；影响范围：tests/plan-hydrator.test.ts
import path from "node:path"; // 改动原因：引入路径拼接工具；业务背景：构造多层级扫描目录与仓库路径；影响范围：tests/plan-hydrator.test.ts
import { performance } from "node:perf_hooks"; // 改动原因：引入单调时钟；业务背景：计量 TC-MRA001-13 本地 1 仓与 10 仓水合耗时 <=3000ms；影响范围：tests/plan-hydrator.test.ts
import test from "node:test"; // 改动原因：引入 Node 原生测试运行器；业务背景：执行 T2 水合引擎单测与集成测试；影响范围：tests/plan-hydrator.test.ts
import { runGit, runGitRaw } from "../server/git-exec"; // 改动原因：复用底层 Git 执行器；业务背景：初始化真实本地/远端仓库并拦截记录 ls-remote argv；影响范围：tests/plan-hydrator.test.ts
import { hydrateWorkspacePlan, scanLocalScanDirs, type PlanHydratorPaseoApi } from "../server/plan-hydrator"; // 改动原因：引入待测水合与有界扫描核心入口；业务背景：TDD 先红后绿验证 T2 水合引擎；影响范围：tests/plan-hydrator.test.ts
import { DEFAULT_MULTI_REPO_SETTINGS, WorkspacePlanSchema, type MultiRepoSettings, type WorkspacePlan } from "../shared/schema"; // 改动原因：引入共享 Schema 与默认设置；业务背景：构造严格合规的 WorkspacePlan 与设置输入；影响范围：tests/plan-hydrator.test.ts

/**
 * 改动原因：创建带真实提交、分支与可选 origin 远端的本地 Git 仓库测试夹具（DATA-MRA001-03）。
 * 业务背景：支撑 TC-MRA001-11/12/13 的真实本地分支枚举、worktree 占用与 origin URL 匹配测试。
 * 影响范围：tests/plan-hydrator.test.ts。
 */
async function initLocalRepo( // 初始化真实本地测试 Git 仓库
  repoDir: string, // 目标仓库路径
  opts: { // 仓库初始化选项
    defaultBranch?: string; // 默认分支名
    extraLocalBranches?: string[]; // 额外本地分支
    remoteUrl?: string; // 可选 origin URL
    extraRemoteBranches?: string[]; // 通过本地 bare 远端推送的远端分支
    occupiedBranch?: { branch: string; worktreeDir: string }; // 可选创建已占用 worktree 的分支
    bareDir?: string; // 可选配套本地 bare 远端目录
  } = {}, // 结束选项
): Promise<{ repoRoot: string }> { // 返回归一化物理仓根路径
  const defaultBranch = opts.defaultBranch ?? "main"; // 默认分支名取 main
  await fs.mkdir(repoDir, { recursive: true }); // 创建仓库目录
  await runGit(repoDir, ["init", "-b", defaultBranch]); // 初始化 Git 仓库
  await runGit(repoDir, ["config", "user.name", "MRA Hydrator Test"]); // 设置提交用户名
  await runGit(repoDir, ["config", "user.email", "hydrator@example.invalid"]); // 设置提交邮箱
  await fs.writeFile(path.join(repoDir, "README.md"), `# ${path.basename(repoDir)}\n`, "utf8"); // 写入说明文件
  await runGit(repoDir, ["add", "README.md"]); // 暂存文件
  await runGit(repoDir, ["commit", "-m", "initial commit"]); // 提交初始快照

  if (opts.bareDir) { // 若指定了本地 bare 远端则推送并同步 refs/remotes/origin/*
    await fs.mkdir(opts.bareDir, { recursive: true }); // 创建 bare 目录
    await runGit(opts.bareDir, ["init", "--bare"]); // 初始化 bare 仓
    await runGit(repoDir, ["remote", "add", "origin", opts.bareDir]); // 绑定本地 bare 为 origin
    await runGit(repoDir, ["push", "-u", "origin", defaultBranch]); // 推送默认分支
    for (const remoteOnly of opts.extraRemoteBranches ?? []) { // 创建并推送仅存在远端的分支
      await runGit(repoDir, ["checkout", "-b", remoteOnly, defaultBranch]); // 从默认分支切出临时分支
      await fs.writeFile(path.join(repoDir, `${remoteOnly.replace(/[^\w.-]+/g, "_")}.txt`), `${remoteOnly}\n`, "utf8"); // 写入差异内容
      await runGit(repoDir, ["add", "."]); // 暂存差异
      await runGit(repoDir, ["commit", "-m", `remote ${remoteOnly}`]); // 提交差异
      await runGit(repoDir, ["push", "-u", "origin", remoteOnly]); // 推送到远端
      await runGit(repoDir, ["checkout", defaultBranch]); // 切回默认分支
      await runGit(repoDir, ["branch", "-D", remoteOnly]); // 删除本地分支保留 refs/remotes/origin/<branch>
    } // 结束远端分支创建
    await runGit(repoDir, ["fetch", "origin"]); // 同步远端引用
  } else if (opts.remoteUrl) { // 仅配置模拟 origin URL（不推送）
    await runGit(repoDir, ["remote", "add", "origin", opts.remoteUrl]); // 设置 origin 地址
  } // 结束远端配置

  for (const branch of opts.extraLocalBranches ?? []) { // 创建额外本地分支
    await runGit(repoDir, ["branch", branch, defaultBranch]); // 基于默认分支创建
  } // 结束本地分支循环

  if (opts.occupiedBranch) { // 按需为指定分支创建占用 worktree
    await fs.mkdir(path.dirname(opts.occupiedBranch.worktreeDir), { recursive: true }); // 创建 worktree 父目录
    await runGit(repoDir, ["worktree", "add", "-b", opts.occupiedBranch.branch, opts.occupiedBranch.worktreeDir, defaultBranch]); // 建 worktree 占用该分支
  } // 结束 worktree 占用创建

  return { repoRoot: await fs.realpath(repoDir) }; // 返回规范化物理路径
} // 结束 initLocalRepo

/**
 * 改动原因：创建本地临时 bare 远端仓并托管于回环 `git-http-backend`（DATA-MRA001-04）。
 * 业务背景：覆盖 TC-MRA001-12 真实 `git ls-remote --symref -- <url> HEAD refs/heads/*` 正常 symref、detached HEAD、无 HEAD 与 401/断链/超时探测。
 * 影响范围：tests/plan-hydrator.test.ts。
 */
async function createBareHttpRemote( // 初始化 bare 远端并配置 HEAD 状态
  sandbox: string, // 沙箱目录
  relBarePath: string, // 相对 bare 路径
  opts: { // 远端配置项
    defaultBranch: string; // 默认分支
    extraBranches?: string[]; // 额外分支
    headMode?: "symref" | "detached" | "missing_head"; // HEAD 状态模式
  }, // 结束配置项
): Promise<{ bareDir: string; branchShas: Record<string, string> }> { // 返回 bare 路径和各分支 SHA
  const bareDir = path.join(sandbox, "remotes", relBarePath); // 计算 bare 目录
  const seedDir = path.join(sandbox, "seeds", relBarePath.replace(/[^\w.-]+/g, "_")); // 计算种子目录
  await fs.mkdir(path.dirname(bareDir), { recursive: true }); // 创建父目录
  await fs.mkdir(seedDir, { recursive: true }); // 创建种子目录
  await runGit(sandbox, ["init", "--bare", bareDir]); // 初始化 bare 仓
  await runGit(seedDir, ["init", "-b", opts.defaultBranch]); // 初始化默认分支
  await runGit(seedDir, ["config", "user.name", "MRA Remote"]); // 配置提交者
  await runGit(seedDir, ["config", "user.email", "remote@example.invalid"]); // 配置邮箱
  await fs.writeFile(path.join(seedDir, "README.md"), `# ${relBarePath}\n`, "utf8"); // 写入 README
  await runGit(seedDir, ["add", "."]); // 暂存
  await runGit(seedDir, ["commit", "-m", "init"]); // 提交
  await runGit(seedDir, ["remote", "add", "origin", bareDir]); // 绑定远端
  await runGit(seedDir, ["push", "-u", "origin", opts.defaultBranch]); // 推送默认分支

  const branchShas: Record<string, string> = {}; // 记录分支 SHA
  branchShas[opts.defaultBranch] = (await runGit(seedDir, ["rev-parse", "HEAD"])).trim(); // 保存默认分支 SHA

  for (const extra of opts.extraBranches ?? []) { // 创建并推送带不同 SHA 的额外分支
    await runGit(seedDir, ["checkout", "-b", extra, opts.defaultBranch]); // 切出新分支
    await fs.writeFile(path.join(seedDir, `${extra.replace(/[^\w.-]+/g, "_")}.txt`), `${extra}\n`, "utf8"); // 写入差异内容
    await runGit(seedDir, ["add", "."]); // 暂存
    await runGit(seedDir, ["commit", "-m", `add ${extra}`]); // 提交
    await runGit(seedDir, ["push", "-u", "origin", extra]); // 推送
    branchShas[extra] = (await runGit(seedDir, ["rev-parse", "HEAD"])).trim(); // 保存该分支 SHA
  } // 结束额外分支循环

  const headMode = opts.headMode ?? "symref"; // 默认使用标准 HEAD symref
  if (headMode === "detached") { // 构造 detached HEAD（仅对象 ID 无 symref）
    await fs.writeFile(path.join(bareDir, "HEAD"), `${branchShas[opts.defaultBranch]}\n`, "utf8"); // 写裸提交 SHA
  } else if (headMode === "missing_head") { // 构造指向不存在分支的无效 HEAD（ls-remote 不返回 refs/heads symref）
    await runGit(bareDir, ["symbolic-ref", "HEAD", "refs/heads/non-existent-unborn-branch"]); // 指向未诞生分支
  } else { // 标准 symref 指向 defaultBranch
    await runGit(bareDir, ["symbolic-ref", "HEAD", `refs/heads/${opts.defaultBranch}`]); // 绑定默认分支 symref
  } // 结束 HEAD 模式配置

  await runGit(bareDir, ["config", "http.uploadpack", "true"]); // 允许只读 upload-pack
  return { bareDir, branchShas }; // 返回结果
} // 结束 createBareHttpRemote

async function startLoopbackGitServer(projectRoot: string): Promise<{ // 启动回环临时 Git HTTP 服务
  baseUrl: string; // 服务基址
  close: () => Promise<void>; // 关闭服务方法
}> { // 结束返回类型
  const gitExecPath = (await runGit(projectRoot, ["--exec-path"])).trim(); // 解析 git-core 目录
  const httpBackendBin = path.join(gitExecPath, "git-http-backend"); // 定位 git-http-backend

  const server = http.createServer((req, res) => { // 构造 HTTP 请求处理器
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1"); // 解析请求 URL
    if (parsed.pathname.startsWith("/auth-401/")) { // 模拟 401 鉴权失败端点
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Hydrator"' }); // 返回 401 头
      res.end("Unauthorized"); // 结束响应
      return; // 终止处理
    } // 结束 401 分支
    if (parsed.pathname.startsWith("/disconnect/")) { // 模拟连接中断端点
      req.socket.destroy(); // 立即断开连接
      return; // 终止处理
    } // 结束断链分支
    if (parsed.pathname.startsWith("/hang/")) { // 模拟延迟挂起端点
      const timer = setTimeout(() => { // 延迟返回超时
        if (!res.writableEnded) { // 检查未结束再写
          res.writeHead(504); // 504 超时
          res.end("timeout"); // 结束响应
        } // 结束检查
      }, 10_000); // 10s 延迟
      timer.unref?.(); // 不阻塞进程退出
      res.on("close", () => clearTimeout(timer)); // 响应关闭后清理定时器
      return; // 终止处理
    } // 结束挂起分支

    const cgiEnv: NodeJS.ProcessEnv = { // 构造 CGI 环境变量
      ...process.env, // 继承基础环境
      GIT_PROJECT_ROOT: projectRoot, // 限定仅导出临时 remotes 目录
      GIT_HTTP_EXPORT_ALL: "1", // 导出所有测试 bare 仓
      PATH_INFO: parsed.pathname, // 路径信息
      QUERY_STRING: parsed.search.slice(1), // 查询串
      REQUEST_METHOD: req.method ?? "GET", // HTTP 方法
      CONTENT_TYPE: req.headers["content-type"] ?? "", // 内容类型
      REMOTE_ADDR: "127.0.0.1", // 本机地址
    }; // 结束 CGI 环境

    const child = spawn(httpBackendBin, [], { env: cgiEnv, stdio: ["pipe", "pipe", "pipe"] }); // 启动 CGI 进程
    req.pipe(child.stdin); // 透传请求体
    const chunks: Buffer[] = []; // 收集 CGI 响应
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk)); // 累加响应字节
    child.on("close", () => { // CGI 结束后拆头写回 HTTP 响应
      const raw = Buffer.concat(chunks); // 拼接完整输出
      const sepCrlf = raw.indexOf("\r\n\r\n"); // 查找 CRLF 头分隔
      const sepLf = raw.indexOf("\n\n"); // 查找 LF 头分隔
      const sepIdx = sepCrlf >= 0 ? sepCrlf : sepLf; // 择优定位分隔符
      const sepLen = sepCrlf >= 0 ? 4 : 2; // 计算分隔符字节长
      const headerText = sepIdx >= 0 ? raw.subarray(0, sepIdx).toString("utf8") : ""; // 解析头文本
      const body = sepIdx >= 0 ? raw.subarray(sepIdx + sepLen) : raw; // 提取正文
      let status = 200; // 默认状态码 200
      const headers: Record<string, string> = {}; // 收集响应头
      for (const line of headerText.split(/\r?\n/)) { // 逐行解析 CGI 响应头
        const idx = line.indexOf(":"); // 查找冒号
        if (idx <= 0) continue; // 跳过非头行
        const key = line.slice(0, idx).trim(); // 头名
        const val = line.slice(idx + 1).trim(); // 头值
        if (key.toLowerCase() === "status") { // 转换 Status 头为状态码
          const parsedCode = Number.parseInt(val.split(" ")[0] ?? "200", 10); // 解析数字状态码
          if (!Number.isNaN(parsedCode)) status = parsedCode; // 写入状态码
        } else { // 常规头直接写入
          headers[key] = val; // 记录响应头
        } // 结束分支
      } // 结束头解析
      if (!res.writableEnded) { // 安全写回响应
        res.writeHead(status, headers); // 写状态码与响应头
        res.end(body); // 写正文并结束
      } // 结束写回
    }); // 结束 CGI 退出监听
  }); // 结束 HTTP 服务创建

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve())); // 监听随机回环端口
  const addr = server.address(); // 读取监听地址
  assert.ok(addr && typeof addr !== "string"); // 断言获取端口对象
  return { // 返回服务控制句柄
    baseUrl: `http://127.0.0.1:${addr.port}`, // 回环基址
    close: () => new Promise<void>((resolve) => server.close(() => resolve())), // 关闭函数
  }; // 结束返回
} // 结束 startLoopbackGitServer

function makeBasePlan(overrides: Partial<WorkspacePlan> = {}): WorkspacePlan { // 构造最小合法 WorkspacePlan 辅助函数
  return WorkspacePlanSchema.parse({ // 经正式 Schema 校验输出
    requirementText: "为订单与账单服务实现跨仓特性", // 需求正文
    requirementSummary: "订单与账单服务跨仓特性摘要", // 需求摘要
    hasSubstantiveText: true, // 包含实质正文
    externalOnlyFailedResolvedByUser: false, // 初始未人工解除
    externalRefs: [], // 无外链
    title: "订单账单联动", // 标题
    slug: "order-billing-sync", // 合法 slug
    workspaceKind: "multi", // 多仓模式
    workspaceKindLockedMulti: false, // 未锁定
    repos: [], // 由各用例覆盖
    globalBlockingIssues: [], // 初始无全局阻断
    warnings: [], // 初始无告警
    ...overrides, // 合并用例覆写
  }); // 结束校验返回
} // 结束 makeBasePlan

function makeSettings(overrides: Partial<MultiRepoSettings["ai"]> = {}): MultiRepoSettings { // 构造测试插件设置
  return { // 合并默认设置与 AI 局部覆写
    ...DEFAULT_MULTI_REPO_SETTINGS, // 保留默认根字段
    ai: { // 覆写 AI 配置
      ...DEFAULT_MULTI_REPO_SETTINGS.ai, // 默认 AI 字段
      ...overrides, // 用例覆写字段
    }, // 结束 ai 字段
  }; // 结束设置返回
} // 结束 makeSettings

function makeMockPaseo(projects: Array<{ id: string; path: string; name?: string }>): PlanHydratorPaseoApi { // 构造最小项目列表 Paseo API 桩（映射到 ProjectBrowserProjectEntry）
  return { // 仅暴露 projects.list 只读能力
    projects: { // 项目命名空间
      async list() { // 返回已注册项目清单
        return { // 转换为标准 ProjectBrowserProjectEntry 结构
          projects: projects.map((p) => ({ // 映射各字段
            projectId: p.id, // 项目 ID
            projectRootPath: p.path, // 项目根目录
            projectDisplayName: p.name, // 项目展示名
            projectKind: "git" as const, // Git 项目标记
          })), // 结束映射
        }; // 结束返回对象
      }, // 结束 list
    }, // 结束 projects
  }; // 结束桩对象
} // 结束 makeMockPaseo

test("TC-MRA001-11: 四态归类、真实路径修正、违规 URL 零 Git 调用拦截与本地扫描边界", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mra-hyd-11-")); // 创建隔离沙箱
  t.after(async () => { // 结束自动清理沙箱
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // 递归删除临时目录
  }); // 结束清理钩子

  const repoA = await initLocalRepo(path.join(sandbox, "registered", "orders"), { remoteUrl: "https://git.example.invalid/org/orders.git" }); // A：已注册本地仓
  const scanRoot = path.join(sandbox, "scan"); // 本地扫描根目录
  const repoB = await initLocalRepo(path.join(scanRoot, "team", "billing"), { remoteUrl: "https://git.example.invalid/org/billing.git" }); // B：扫描深度=2 未注册本地仓
  const repoTooDeep = await initLocalRepo(path.join(scanRoot, "l1", "l2", "l3-too-deep")); // 深度=3 超限仓库应被扫描边界跳过
  assert.ok(repoTooDeep.repoRoot); // 仅消除未使用警告

  const scanned = await scanLocalScanDirs([scanRoot], { maxDepth: 2, maxConcurrency: 8, maxRepos: 200 }); // 执行有界扫描
  assert.equal(scanned.some((r) => r.repoRoot === repoB.repoRoot), true); // 断言深度<=2 仓被发现
  assert.equal(scanned.some((r) => r.repoRoot === repoTooDeep.repoRoot), false); // 断言深度>2 仓不被越界扫描

  let probeRemoteCalls = 0; // 统计远端探测调用次数
  const settings = makeSettings({ // 配置本地扫描目录与克隆基址
    cloneBaseDir: path.join(sandbox, "clones"), // 合法未存在克隆根目录
    localScanDirs: [scanRoot], // 注入本地扫描目录
  }); // 结束设置
  const paseo = makeMockPaseo([{ id: "proj-orders", path: repoA.repoRoot, name: "orders" }]); // 注册 A 仓

  const plan = makeBasePlan({ // 构造含 A/B/C/D 四类仓及伪报路径的输入方案
    repos: [
      { // A：已注册仓
        key: "r-a", selected: true, serviceName: "orders", alias: "orders", sourceKind: "unresolved",
        projectId: null, repoRoot: path.join(repoA.repoRoot, "subdir-fake"), gitUrl: "https://git.example.invalid/org/orders.git",
        branchMode: "branch-off", baseBranch: "main", branch: "feat/mra-11", reason: "订单服务",
        availableLocalBranches: [], availableRemoteBranches: [], occupiedByWorktrees: {}, blockingIssues: [],
      },
      { // B：本地未注册仓（Planner 伪报错误路径，由扫描按目录/origin 修正真实 Git 根）
        key: "r-b", selected: true, serviceName: "billing", alias: "billing", sourceKind: "unresolved",
        projectId: null, repoRoot: "/non-existent/hallucinated/billing", gitUrl: "https://git.example.invalid/org/billing.git",
        branchMode: "branch-off", baseBranch: "main", branch: "feat/mra-11", reason: "账单服务",
        availableLocalBranches: [], availableRemoteBranches: [], occupiedByWorktrees: {}, blockingIssues: [],
      },
      { // C：无凭据合法 HTTPS 远端待克隆仓
        key: "r-c", selected: true, serviceName: "shipping", alias: "shipping", sourceKind: "remote_clone",
        projectId: null, repoRoot: null, gitUrl: "https://git.example.invalid/org/shipping.git",
        branchMode: "branch-off", baseBranch: "main", branch: "feat/mra-11", reason: "物流服务",
        availableLocalBranches: [], availableRemoteBranches: [], occupiedByWorktrees: {}, blockingIssues: [],
      },
      { // D：既无本地仓又无 URL 的未知仓（Planner 伪报分支存在应被清除）
        key: "r-d", selected: true, serviceName: "unknown-svc", alias: "unknown-svc", sourceKind: "registered",
        projectId: "fake-id", repoRoot: "/non-existent/unknown", gitUrl: null,
        branchMode: "branch-off", baseBranch: "main", branch: "feat/mra-11", reason: "未知服务",
        availableLocalBranches: ["main"], availableRemoteBranches: ["main"], occupiedByWorktrees: {}, blockingIssues: [],
      },
    ], // 结束四仓数组
  }); // 结束输入方案

  const res = await hydrateWorkspacePlan(plan, false, { // 调用真实水合引擎（仅对 C 注入确定性远端 refs 桩）
    paseo, // 注入项目桩
    settings, // 注入设置
    probeRemoteBranchesFn: async (url) => { // 确定性远端 refs 响应（M03）
      probeRemoteCalls += 1; // 计数远端探测
      assert.equal(url, "https://git.example.invalid/org/shipping.git"); // 断言仅合法 C 触发探测
      return { ok: true, defaultBranch: "main", availableRemoteBranches: ["main"], branchShas: { main: "a".repeat(40) }, headSha: "a".repeat(40) }; // 返回确定性远端 refs
    }, // 结束远端探测桩
  }); // 结束水合调用

  const byKey = new Map(res.plan.repos.map((r) => [r.key, r])); // 按 key 建立索引方便断言
  assert.equal(byKey.get("r-a")!.sourceKind, "registered"); // A 归类为 registered
  assert.equal(byKey.get("r-a")!.projectId, "proj-orders"); // A 绑定真实项目 ID
  assert.equal(byKey.get("r-a")!.repoRoot, repoA.repoRoot); // A 修正为真实 Git 仓根
  assert.equal(byKey.get("r-b")!.sourceKind, "local_unregistered"); // B 归类为 local_unregistered
  assert.equal(byKey.get("r-b")!.projectId, null); // B 未注册无 projectId
  assert.equal(byKey.get("r-b")!.repoRoot, repoB.repoRoot); // B 修正为真实扫描 Git 根
  assert.equal(byKey.get("r-c")!.sourceKind, "remote_clone"); // C 归类为 remote_clone
  assert.equal(probeRemoteCalls, 1); // C 恰探测 1 次
  assert.equal(byKey.get("r-d")!.sourceKind, "unresolved"); // D 归类为 unresolved
  assert.equal(byKey.get("r-d")!.projectId, null); // D 清空伪造 projectId
  assert.equal(byKey.get("r-d")!.repoRoot, null); // D 清空伪造路径
  assert.deepEqual(byKey.get("r-d")!.availableLocalBranches, []); // D 清空伪造分支列表
  assert.equal(byKey.get("r-d")!.blockingIssues.some((i) => i.code === "unresolved_repo"), true); // D 产 unresolved_repo 阻断

  // E：违规 URL 矩阵（credential_in_git_url 与 invalid_git_url），均断言零 Git 探测调用
  const badUrlSamples: Array<{ url: string; expectedCode: "credential_in_git_url" | "invalid_git_url" }> = [
    { url: "https://example.invalid/a.git?access_token=SYNTH_TOKEN_999", expectedCode: "credential_in_git_url" }, // 凭据 query
    { url: "https://user:pass123@example.invalid/a.git", expectedCode: "credential_in_git_url" }, // HTTPS userinfo
    { url: "file:///etc/passwd", expectedCode: "invalid_git_url" }, // 禁用 file:// 协议
    { url: "-oProxyCommand=evil", expectedCode: "invalid_git_url" }, // 前导短横线参数注入
    { url: "https://example.invalid/a.git#frag", expectedCode: "invalid_git_url" }, // fragment 拦截
  ]; // 结束违规样本集

  for (const sample of badUrlSamples) { // 逐一校验每个违规 URL
    let gitCallsForBadUrl = 0; // 统计违规 URL 的远端 Git 调用次数
    const badRes = await hydrateWorkspacePlan(
      makeBasePlan({
        repos: [
          {
            key: "r-e", selected: true, serviceName: "bad-svc", alias: "bad-svc", sourceKind: "remote_clone",
            projectId: null, repoRoot: null, gitUrl: sample.url,
            branchMode: "branch-off", baseBranch: "main", branch: "feat/x", reason: "",
            availableLocalBranches: [], availableRemoteBranches: [], occupiedByWorktrees: {}, blockingIssues: [],
          },
        ],
      }),
      true,
      {
        paseo: makeMockPaseo([]),
        settings,
        probeRemoteBranchesFn: async () => {
          gitCallsForBadUrl += 1; // 若被调用则计数，下方断言其必须为 0
          return { ok: true, defaultBranch: "main", availableRemoteBranches: ["main"], branchShas: {}, headSha: null };
        },
      },
    );
    assert.equal(gitCallsForBadUrl, 0, `违规 URL ${sample.url} 严禁触发任何 Git 调用`); // 断言 0 次 Git 调用
    assert.equal(badRes.plan.repos[0]!.blockingIssues.some((i) => i.code === sample.expectedCode), true); // 断言精确阻断码
    assert.equal(badRes.gate.targetState, "PreviewBlocked"); // 断言阻断免确认
    assert.equal(JSON.stringify(badRes).includes("SYNTH_TOKEN_999"), false); // 断言合成凭据已脱敏零残留
    assert.equal(JSON.stringify(badRes).includes("pass123"), false); // 断言密码已脱敏零残留
  } // 结束违规 URL 遍历
});

test("TC-MRA001-12: 本地分支阻断矩阵、非目录 cloneBaseDir 与回环真实 git ls-remote --symref 预检", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mra-hyd-12-")); // 创建隔离沙箱
  t.after(async () => { // 自动回收沙箱
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // 清理临时文件
  }); // 结束清理钩子

  const bareLocal = path.join(sandbox, "local-bare.git"); // 供本地仓测试 refs/remotes/origin/* 的本地 bare
  const localRepo = await initLocalRepo(path.join(sandbox, "local-orders"), { // 构造含本地重名/远端重名/占用分支的本地仓
    defaultBranch: "main", // 默认分支
    extraLocalBranches: ["feat/local-dup"], // 本地已存在分支
    extraRemoteBranches: ["feat/remote-dup", "release/remote-only"], // 仅远端存在分支
    occupiedBranch: { branch: "feat/occupied", worktreeDir: path.join(sandbox, "wt-occupied") }, // 已被 worktree 占用分支
    bareDir: bareLocal, // 绑定本地 bare
  }); // 结束本地仓初始化

  const paseoLocal = makeMockPaseo([{ id: "proj-local", path: localRepo.repoRoot, name: "local-orders" }]); // 注册本地仓
  const baseSettings = makeSettings({ cloneBaseDir: path.join(sandbox, "clones") }); // 默认设置

  // 1) 本地矩阵全部阻断码 + 非法 slug/alias/重复 alias + cloneBaseDir 非目录
  const plainFileAsCloneDir = path.join(sandbox, "not-a-dir-file"); // 创建普通文件充当非法 cloneBaseDir
  await fs.writeFile(plainFileAsCloneDir, "occupied", "utf8"); // 写入文件

  const matrixRes = await hydrateWorkspacePlan(
    makeBasePlan({
      slug: "BAD SLUG!", // 触发 invalid_slug
      repos: [
        { // branch-off 本地重名 + 基线缺失
          key: "r1", selected: true, serviceName: "s1", alias: "dup-alias", sourceKind: "registered",
          projectId: "proj-local", repoRoot: localRepo.repoRoot, gitUrl: null,
          branchMode: "branch-off", baseBranch: "missing-base", branch: "feat/local-dup", reason: "",
          availableLocalBranches: [], availableRemoteBranches: [], occupiedByWorktrees: {}, blockingIssues: [],
        },
        { // branch-off 远端重名 + 重复 alias（忽略大小写）
          key: "r2", selected: true, serviceName: "s2", alias: "DUP-ALIAS", sourceKind: "registered",
          projectId: "proj-local", repoRoot: localRepo.repoRoot, gitUrl: null,
          branchMode: "branch-off", baseBranch: "main", branch: "feat/remote-dup", reason: "",
          availableLocalBranches: [], availableRemoteBranches: [], occupiedByWorktrees: {}, blockingIssues: [],
        },
        { // checkout-branch 已被 worktree 占用
          key: "r3", selected: true, serviceName: "s3", alias: "svc-3", sourceKind: "registered",
          projectId: "proj-local", repoRoot: localRepo.repoRoot, gitUrl: null,
          branchMode: "checkout-branch", baseBranch: null, branch: "feat/occupied", reason: "",
          availableLocalBranches: [], availableRemoteBranches: [], occupiedByWorktrees: {}, blockingIssues: [],
        },
        { // checkout-branch 分支缺失 + 非法 alias
          key: "r4", selected: true, serviceName: "s4", alias: "../bad", sourceKind: "registered",
          projectId: "proj-local", repoRoot: localRepo.repoRoot, gitUrl: null,
          branchMode: "checkout-branch", baseBranch: null, branch: "feat/does-not-exist", reason: "",
          availableLocalBranches: [], availableRemoteBranches: [], occupiedByWorktrees: {}, blockingIssues: [],
        },
        { // 非法分支名
          key: "r5", selected: true, serviceName: "s5", alias: "svc-5", sourceKind: "registered",
          projectId: "proj-local", repoRoot: localRepo.repoRoot, gitUrl: null,
          branchMode: "branch-off", baseBranch: "main", branch: "feat..bad", reason: "",
          availableLocalBranches: [], availableRemoteBranches: [], occupiedByWorktrees: {}, blockingIssues: [],
        },
      ],
    }),
    true,
    {
      paseo: paseoLocal,
      settings: makeSettings({ cloneBaseDir: plainFileAsCloneDir }), // 传入非目录 cloneBaseDir
    },
  );

  assert.equal(matrixRes.plan.globalBlockingIssues.some((i) => i.code === "invalid_slug"), true); // 断言 invalid_slug
  assert.equal(matrixRes.plan.globalBlockingIssues.some((i) => i.code === "clone_base_dir_not_directory"), true); // 断言 clone_base_dir_not_directory
  const mByKey = new Map(matrixRes.plan.repos.map((r) => [r.key, r])); // 索引各仓结果
  assert.equal(mByKey.get("r1")!.blockingIssues.some((i) => i.code === "base_branch_missing"), true); // 断言基线缺失
  assert.equal(mByKey.get("r1")!.blockingIssues.some((i) => i.code === "target_branch_exists_local"), true); // 断言本地重名
  assert.equal(mByKey.get("r2")!.blockingIssues.some((i) => i.code === "target_branch_exists_remote"), true); // 断言远端重名
  assert.equal(mByKey.get("r2")!.blockingIssues.some((i) => i.code === "duplicate_alias"), true); // 断言重复 alias
  assert.equal(mByKey.get("r3")!.blockingIssues.some((i) => i.code === "branch_occupied_by_worktree"), true); // 断言 worktree 占用
  assert.equal(mByKey.get("r4")!.blockingIssues.some((i) => i.code === "checkout_branch_missing"), true); // 断言待检出分支缺失
  assert.equal(mByKey.get("r4")!.blockingIssues.some((i) => i.code === "invalid_alias"), true); // 断言非法 alias
  assert.equal(mByKey.get("r5")!.blockingIssues.some((i) => i.code === "invalid_branch_name"), true); // 断言非法分支名
  assert.equal(matrixRes.gate.targetState, "PreviewBlocked"); // 断言阻断免确认

  // 2) 回环真实 git ls-remote --symref -- <url> HEAD refs/heads/* 探测测试（零克隆、零注册）
  const normalRemote = await createBareHttpRemote(sandbox, "shipping.git", { // 正常 symref 指向 develop，同时有 main（不同 SHA）与 feat/existing
    defaultBranch: "develop", // 默认 symref 为 develop
    extraBranches: ["main", "feat/existing"], // 额外分支
    headMode: "symref", // 标准 symref
  }); // 结束正常远端创建
  await createBareHttpRemote(sandbox, "shipping-detached.git", { // detached HEAD 远端仓
    defaultBranch: "main", // 主分支
    extraBranches: ["develop"], // 额外分支
    headMode: "detached", // 裸 SHA detached HEAD
  }); // 结束 detached 远端创建
  await createBareHttpRemote(sandbox, "shipping-nohead.git", { // 无有效 HEAD symref 远端仓
    defaultBranch: "main", // 主分支
    headMode: "missing_head", // 指向未诞生分支
  }); // 结束无 HEAD 远端创建

  const httpServer = await startLoopbackGitServer(path.join(sandbox, "remotes")); // 启动回环 Git HTTP 服务
  t.after(async () => { // 测试结束停服释放端口
    await httpServer.close(); // 关闭 HTTP 服务
  }); // 结束停服钩子

  const capturedGitCalls: Array<{ args: readonly string[]; promptEnv: string | undefined }> = []; // 捕获真实 ls-remote argv 与环境变量
  const spyRunGitRaw: typeof runGitRaw = async (cwd, args, opts) => { // 包装真实 runGitRaw 记录参数
    capturedGitCalls.push({ args: [...args], promptEnv: opts?.env?.GIT_TERMINAL_PROMPT }); // 记录调用 argv
    return runGitRaw(cwd, args, opts); // 转发真实 Git 执行
  }; // 结束包装器

  const emptyPaseo = makeMockPaseo([]); // 空已注册项目列表（shipping 从未克隆也未注册）
  const shippingUrl = `${httpServer.baseUrl}/shipping.git`; // 正常远端地址

  // 2a) 省略 baseBranch：从 ref: refs/heads/develop HEAD 解析默认基线 develop 并放行 autoCreate
  const omittedBaseRes = await hydrateWorkspacePlan(
    makeBasePlan({
      workspaceKind: "single",
      repos: [
        {
          key: "ship-1", selected: true, serviceName: "shipping", alias: "shipping", sourceKind: "remote_clone",
          projectId: null, repoRoot: null, gitUrl: shippingUrl,
          branchMode: "branch-off", baseBranch: null, branch: "feat/new-ship", reason: "物流服务",
          availableLocalBranches: [], availableRemoteBranches: [], occupiedByWorktrees: {}, blockingIssues: [],
        },
      ],
    }),
    true,
    {
      paseo: emptyPaseo,
      settings: baseSettings,
      gitCloneDeps: { allowLoopbackHttpForTest: true, runGitRawFn: spyRunGitRaw },
    },
  );
  assert.equal(omittedBaseRes.plan.repos[0]!.baseBranch, "develop"); // 断言自动补齐为 HEAD symref 解析出的 develop
  assert.equal(omittedBaseRes.plan.repos[0]!.availableRemoteBranches.includes("main"), true); // 断言返回全部远端分支
  assert.equal(omittedBaseRes.plan.repos[0]!.availableRemoteBranches.includes("develop"), true); // 断言包含 develop
  assert.equal(omittedBaseRes.plan.repos[0]!.blockingIssues.length, 0); // 断言无阻断
  assert.equal(omittedBaseRes.gate.targetState, "Provisioning"); // 断言免确认直建通过
  assert.deepEqual(capturedGitCalls[0]!.args, [
    "-c",
    "protocol.file.allow=never",
    "-c",
    "protocol.ext.allow=never",
    "ls-remote",
    "--symref",
    "--",
    shippingUrl,
    "HEAD",
    "refs/heads/*",
  ]); // 断言精确单条只读 ls-remote 命令参数（含禁止 file/ext 协议）
  assert.notEqual(normalRemote.branchShas.develop, normalRemote.branchShas.main); // 确认 develop 与 main SHA 确实不同

  // 2b) 显式选择 main 基线，且测试目标同名分支 feat/existing -> target_branch_exists_remote
  const dupRemoteRes = await hydrateWorkspacePlan(
    makeBasePlan({
      workspaceKind: "single",
      repos: [
        {
          key: "ship-2", selected: true, serviceName: "shipping", alias: "shipping", sourceKind: "remote_clone",
          projectId: null, repoRoot: null, gitUrl: shippingUrl,
          branchMode: "branch-off", baseBranch: "main", branch: "feat/existing", reason: "",
          availableLocalBranches: [], availableRemoteBranches: [], occupiedByWorktrees: {}, blockingIssues: [],
        },
      ],
    }),
    true,
    { paseo: emptyPaseo, settings: baseSettings, gitCloneDeps: { allowLoopbackHttpForTest: true } },
  );
  assert.equal(dupRemoteRes.plan.repos[0]!.baseBranch, "main"); // 保留显式基线 main
  assert.equal(dupRemoteRes.plan.repos[0]!.blockingIssues.some((i) => i.code === "target_branch_exists_remote"), true); // 断言远端目标重名阻断
  assert.equal(dupRemoteRes.gate.targetState, "PreviewBlocked"); // 断言阻断免确认

  // 2c) detached HEAD 与无 HEAD 省略 baseBranch -> remote_default_branch_unresolved，手选 main 后恢复确认
  for (const variant of ["shipping-detached.git", "shipping-nohead.git"]) { // 遍历两种无 symref 远端
    const varUrl = `${httpServer.baseUrl}/${variant}`; // 构造回环地址
    const unresolvedRes = await hydrateWorkspacePlan(
      makeBasePlan({
        workspaceKind: "single",
        repos: [
          {
            key: "ship-u", selected: true, serviceName: "shipping", alias: "shipping", sourceKind: "remote_clone",
            projectId: null, repoRoot: null, gitUrl: varUrl,
            branchMode: "branch-off", baseBranch: null, branch: "feat/new-ship", reason: "",
            availableLocalBranches: [], availableRemoteBranches: [], occupiedByWorktrees: {}, blockingIssues: [],
          },
        ],
      }),
      true,
      { paseo: emptyPaseo, settings: baseSettings, gitCloneDeps: { allowLoopbackHttpForTest: true } },
    );
    assert.equal(unresolvedRes.plan.repos[0]!.blockingIssues.some((i) => i.code === "remote_default_branch_unresolved"), true, `${variant} 应报 remote_default_branch_unresolved`); // 断言精确阻断码
    assert.equal(unresolvedRes.gate.targetState, "PreviewBlocked"); // 断言阻断免确认
    assert.equal(unresolvedRes.gate.canConfirm, false); // 断言禁确认

    // 手动选定合法基线 main 后重新水合，恢复可确认
    const manualBasePlan = { ...unresolvedRes.plan, repos: [{ ...unresolvedRes.plan.repos[0]!, baseBranch: "main" }] }; // 人工指定基线 main
    const recoveredRes = await hydrateWorkspacePlan(manualBasePlan, false, {
      paseo: emptyPaseo,
      settings: baseSettings,
      gitCloneDeps: { allowLoopbackHttpForTest: true },
    });
    assert.equal(recoveredRes.plan.repos[0]!.blockingIssues.length, 0); // 断言阻断清零
    assert.equal(recoveredRes.gate.canConfirm, true); // 断言恢复人工确认
    assert.equal(recoveredRes.gate.targetState, "PreviewReady"); // 断言进入 PreviewReady
  } // 结束 detached / missing_head 验证

  // 2d) 401 鉴权失败 / 断链 / 超时 -> remote_branch_probe_failed 且阻断免确认
  for (const faultPath of ["/auth-401/shipping.git", "/disconnect/shipping.git", "/hang/shipping.git"]) { // 遍历三类网络/鉴权故障
    const faultRes = await hydrateWorkspacePlan(
      makeBasePlan({
        workspaceKind: "single",
        repos: [
          {
            key: "ship-f", selected: true, serviceName: "shipping", alias: "shipping", sourceKind: "remote_clone",
            projectId: null, repoRoot: null, gitUrl: `${httpServer.baseUrl}${faultPath}`,
            branchMode: "branch-off", baseBranch: "main", branch: "feat/new", reason: "",
            availableLocalBranches: [], availableRemoteBranches: [], occupiedByWorktrees: {}, blockingIssues: [],
          },
        ],
      }),
      true,
      {
        paseo: emptyPaseo,
        settings: baseSettings,
        remoteProbeTimeoutMs: 400, // 测试缩短超时快速验证 hang 分支
        gitCloneDeps: { allowLoopbackHttpForTest: true },
      },
    );
    assert.equal(faultRes.plan.repos[0]!.blockingIssues.some((i) => i.code === "remote_branch_probe_failed"), true, `${faultPath} 应报 remote_branch_probe_failed`); // 断言探测失败阻断码
    assert.equal(faultRes.gate.targetState, "PreviewBlocked"); // 断言阻断免确认
  } // 结束故障分支验证

  // 验证整个水合过程零克隆（cloneBaseDir 未被创建）
  await assert.rejects(() => fs.stat(path.join(sandbox, "clones"))); // 断言无磁盘克隆落盘
});

test("TC-MRA001-13: 1 仓与 10 个真实本地仓水合耗时均 <= 3000ms", async (t) => {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-mra-hyd-13-")); // 创建隔离沙箱
  t.after(async () => { // 自动清理沙箱
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // 清理临时目录
  }); // 结束清理钩子

  const repos: Array<{ id: string; path: string; name: string }> = []; // 收集 10 个真实本地仓
  for (let i = 0; i < 10; i += 1) { // 初始化 10 个真实 Git 仓
    const name = `svc-${i + 1}`; // 仓名
    const { repoRoot } = await initLocalRepo(path.join(sandbox, "repos", name)); // 创建仓
    repos.push({ id: `proj-${i + 1}`, path: repoRoot, name }); // 登记已注册项目
  } // 结束 10 仓初始化

  const paseo = makeMockPaseo(repos); // 构造项目列表桩
  const settings = makeSettings({ cloneBaseDir: path.join(sandbox, "clones") }); // 构造设置

  for (const count of [1, 10]) { // 分别计量 1 仓与 10 仓真实本地水合耗时
    const slice = repos.slice(0, count); // 截取仓数
    const plan = makeBasePlan({ // 构造待水合方案
      workspaceKind: count === 1 ? "single" : "multi",
      repos: slice.map((r, idx) => ({
        key: `k-${idx}`, selected: true, serviceName: r.name, alias: r.name, sourceKind: "registered",
        projectId: r.id, repoRoot: r.path, gitUrl: null,
        branchMode: "branch-off", baseBranch: "main", branch: "feat/perf-check", reason: "性能测试",
        availableLocalBranches: [], availableRemoteBranches: [], occupiedByWorktrees: {}, blockingIssues: [],
      })),
    }); // 结束方案构造

    const startMs = performance.now(); // 记录单调起始时间
    const out = await hydrateWorkspacePlan(plan, false, { paseo, settings }); // 执行真实本地水合
    const elapsedMs = performance.now() - startMs; // 计算耗时
    assert.equal(out.gate.totalBlockingCount, 0); // 断言零阻断
    assert.ok(elapsedMs <= 3000, `${count} 仓本地水合耗时 ${elapsedMs.toFixed(1)}ms 超过 3000ms 预算`); // 断言 <=3000ms
  } // 结束性能对照循环
});
