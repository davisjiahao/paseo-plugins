// 改动原因：新增单仓 / linked worktree 服务端归档预检 TDD 单测；业务背景：验证真实 Git 仓与 worktree 夹具下的脏改动、未跟踪、未推送、无上游、非 Git 目录、目录缺失、会话统计与异常报错；影响范围：server/single-workspace-archive.ts
import assert from "node:assert/strict"; // 引入严格断言库校验服务端预检返回结构
import fs from "node:fs/promises"; // 引入异步文件系统创建真实临时测试夹具
import os from "node:os"; // 引入系统临时目录定位能力
import path from "node:path"; // 引入路径拼接工具构造临时仓与 worktree 路径
import test from "node:test"; // 引入 Node 内置测试运行器与仓内其余单测保持一致
import { runGit } from "../server/git-exec"; // 复用仓内无 shell Git 执行器构造真实 Git 测试夹具
import {
  inspectSingleWorkspaceArchive, // 待实现的服务端单仓归档只读预检主函数
  type InspectSingleWorkspacePaseoApi, // 待实现的服务端最小 PaseoApi 类型契约
} from "../server/single-workspace-archive"; // 指向新建服务端模块

// 改动原因：构造带隔离配置的 Git 执行辅助函数；业务背景：确保测试提交不依赖宿主机全局 git user/gpg 配置；影响范围：本测试文件全部 Git 夹具
async function git(cwd: string, args: readonly string[]): Promise<string> { // 在指定目录执行隔离环境 Git 命令
  return runGit(cwd, args, { // 复用 runGit 防止 shell 注入
    env: { // 构造纯净隔离环境变量
      ...process.env, // 继承基础 PATH 等系统变量
      GIT_AUTHOR_NAME: "Test User", // 固定提交作者名
      GIT_AUTHOR_EMAIL: "test@example.com", // 固定提交作者邮箱
      GIT_COMMITTER_NAME: "Test User", // 固定提交者名
      GIT_COMMITTER_EMAIL: "test@example.com", // 固定提交者邮箱
      GIT_CONFIG_NOSYSTEM: "1", // 禁止读取系统级 gitconfig
      GIT_CONFIG_GLOBAL: "/dev/null", // 禁止读取宿主机全局 gitconfig 防 GPG 签名干扰
    }, // 结束隔离环境配置
  }); // 结束 runGit 调用
} // 结束 git 辅助函数

// 改动原因：构造真实 bare origin + 主仓 + linked worktree 夹具工厂；业务背景：高保真验证 upstream/unpushed/dirty/untracked 与 worktree 判定；影响范围：本测试文件 Git 场景用例
async function createGitFixture(tempRoot: string): Promise<{ // 返回远端裸仓与主仓绝对路径
  readonly bareDir: string; // 模拟远端 origin 裸仓目录
  readonly mainDir: string; // 本地主仓目录
}> { // 结束返回类型
  const bareDir = path.join(tempRoot, "origin.git"); // 远端裸仓路径
  const mainDir = path.join(tempRoot, "main-repo"); // 本地主仓路径
  await fs.mkdir(bareDir, { recursive: true }); // 创建裸仓目录
  await fs.mkdir(mainDir, { recursive: true }); // 创建主仓目录
  await git(bareDir, ["init", "--bare", "-b", "main"]); // 初始化 main 默认分支裸仓
  await git(mainDir, ["init", "-b", "main"]); // 初始化本地 main 分支主仓
  await git(mainDir, ["remote", "add", "origin", bareDir]); // 绑定 origin 远端
  await fs.writeFile(path.join(mainDir, "README.md"), "hello\n", "utf8"); // 写入初始受跟踪文件
  await git(mainDir, ["add", "README.md"]); // 暂存初始文件
  await git(mainDir, ["commit", "-m", "init"]); // 生成初始提交
  await git(mainDir, ["push", "-u", "origin", "main"]); // 推送主分支并建立 upstream 跟踪
  return { bareDir, mainDir }; // 返回夹具路径
} // 结束 createGitFixture

// 改动原因：构造可配置工作区与会话快照的 PaseoApi 轻量替身（支持自定义页大小、游标故障、缺能力与请求参数捕获）；业务背景：隔离测试服务端 workspace 解析、多页 agents 翻页边界与 includeBackground 透传；影响范围：本测试文件全部用例
function createMockPaseo(options: { // 接受工作区与会话替身列表
  readonly workspaces: ReadonlyArray<{ // 模拟宿主工作区快照
    readonly id: string; // 工作区 ID
    readonly workspaceDirectory?: string; // 真实 Paseo 协议字段
    readonly projectRootPath: string; // 所属项目根目录
    readonly workspaceKind: "directory" | "worktree" | "checkout" | "local_checkout"; // 真实 Paseo 协议工作区类型
    readonly name: string; // 工作区名称
    readonly title?: string | null; // 工作区可选自定义标题
    readonly gitRuntime?: { readonly currentBranch?: string | null } | null; // 真实 Paseo 协议 git 运行态
  }>; // 结束工作区列表类型
  readonly agents?: ReadonlyArray<{ // 模拟宿主 FetchAgentsEntry 结构（支持翻页）
    readonly id: string; // 会话 ID
    readonly workspaceId?: string; // 所属工作区 ID
    readonly status: "initializing" | "idle" | "running" | "error" | "closed"; // 会话运行状态
    readonly archivedAt?: string | null; // 归档时间戳（非空表示已归档）
    readonly background?: boolean; // 是否为后台隐藏会话（P1-S5 验证）
  }>; // 结束会话列表类型
  readonly omitAgentsCapability?: boolean; // 是否模拟宿主缺失 agents.list 能力（P1-S4）
  readonly agentPageSize?: number; // 可选每页大小以在少量夹具下触发真实翻页（P1-S4）
  readonly recordedAgentListOptions?: Array<Record<string, unknown>>; // 可选捕获每次 agents.list 入参（P1-S5）
  readonly customAgentsList?: InspectSingleWorkspacePaseoApi["agents"]; // 可选自定义 agents 命名空间注入游标异常
}): InspectSingleWorkspacePaseoApi { // 返回符合服务端最小契约的替身对象
  const byId = new Map(options.workspaces.map((ws) => [ws.id, ws])); // 按 workspaceId 建索引
  const allAgents = options.agents ?? []; // 缺省为空会话列表
  return { // 返回模拟 PaseoApi
    workspaces: { // 模拟工作区命名空间
      ref(workspaceId: string) { // 返回按 ID 绑定的句柄
        const found = byId.get(workspaceId) ?? null; // 查询目标工作区
        return { // 返回句柄最小实现
          id: workspaceId, // 句柄 ID
          directory: found?.workspaceDirectory ?? found?.projectRootPath ?? null, // 句柄目录
          current: () => found, // 返回缓存快照
          refresh: async () => found, // 返回刷新后的快照
        }; // 结束句柄对象
      }, // 结束 ref
      async list() { // 模拟工作区列表查询
        return { // 返回全量工作区条目
          entries: [...options.workspaces], // 复制条目数组
          pageInfo: { hasMore: false, nextCursor: null }, // 单页结束
        }; // 结束返回值
      }, // 结束 list
    }, // 结束 workspaces
    ...(options.omitAgentsCapability // 按需省略 agents.list 能力验证 fail-closed
      ? {} // 不注入 agents 字段
      : { // 注入可观测或自定义 agents 命名空间
          agents: options.customAgentsList ?? { // 模拟会话命名空间
            async list(opts) { // 支持分页拉取与后台选项验证
              options.recordedAgentListOptions?.push({ ...(opts ?? {}) }); // 记录原始入参供断言
              const includeBackground = Boolean((opts as { includeBackground?: boolean } | undefined)?.includeBackground); // 解析后台会话可见性
              const visibleAgents = includeBackground ? allAgents : allAgents.filter((a) => !a.background); // 模拟 0.18.2 默认过滤后台会话
              const limit = options.agentPageSize ?? opts?.page?.limit ?? 100; // 支持测试固定小页以验证多页聚合
              const offset = opts?.page?.cursor ? Number.parseInt(opts.page.cursor, 10) : 0; // 解析分页偏移
              const slice = visibleAgents.slice(offset, offset + limit); // 切取当前页
              const nextOffset = offset + slice.length; // 计算下一页偏移
              const hasMore = nextOffset < visibleAgents.length; // 是否还有下一页
              return { // 返回符合 FetchAgentsEntry 嵌套 agent 结构的响应
                entries: slice.map((agent) => ({ agent })), // 包装为宿主真实 `{ agent }` 条目格式
                pageInfo: { // 返回分页信息
                  hasMore, // 是否有后续页
                  nextCursor: hasMore ? String(nextOffset) : null, // 下一页游标
                }, // 结束 pageInfo
              }; // 结束返回值
            }, // 结束 list
          }, // 结束 agents
        }), // 结束 agents 能力开关
  }; // 结束模拟 PaseoApi
} // 结束 createMockPaseo

test("inspectSingleWorkspaceArchive: 干净 linked worktree（有上游、无改动、无运行会话）返回无风险", async () => { // 验证干净 worktree 低风险结论
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-single-archive-clean-")); // 创建独立临时目录
  try { // 确保测试结束清理临时目录
    const { mainDir } = await createGitFixture(tempRoot); // 创建带 origin 的真实主仓
    const wtDir = path.join(tempRoot, "wt-clean"); // 定义干净 worktree 路径
    await git(mainDir, ["worktree", "add", "-b", "feat/clean", wtDir, "main"]); // 创建独立分支 linked worktree
    await git(wtDir, ["push", "-u", "origin", "feat/clean"]); // 推送分支并建立 upstream 跟踪

    const paseo = createMockPaseo({ // 构造干净 worktree 宿主快照
      workspaces: [ // 单工作区配置
        {
          id: "ws-clean", // 工作区 ID
          workspaceDirectory: wtDir, // worktree 目录
          projectRootPath: mainDir, // 源项目目录
          workspaceKind: "worktree", // 标记为 linked worktree
          name: "wt-clean", // 名称
          title: "干净工作树", // 标题
        },
      ],
      agents: [ // 仅包含已归档会话
        { id: "ag-archived", workspaceId: "ws-clean", status: "idle", archivedAt: "2026-12-01T00:00:00Z" },
      ],
    }); // 结束 mock 构造

    const result = await inspectSingleWorkspaceArchive(paseo, "ws-clean"); // 执行只读预检
    assert.equal(result.workspaceId, "ws-clean"); // 校验工作区 ID
    assert.equal(result.workspaceTitle, "干净工作树"); // 校验展示标题
    assert.equal(result.isLinkedWorktree, true); // 校验识别为 linked worktree
    assert.equal(result.directoryExists, true); // 校验目录存在
    assert.equal(result.isGitRepo, true); // 校验识别为 Git 仓
    assert.equal(result.branch, "feat/clean"); // 校验当前分支名
    assert.equal(result.dirtyCount, 0); // 校验无已跟踪改动
    assert.equal(result.untrackedCount, 0); // 校验无未跟踪文件
    assert.equal(result.unpushedCount, 0); // 校验无未推送提交
    assert.equal(result.hasUpstream, true); // 校验存在上游跟踪分支
    assert.equal(result.unarchivedAgentCount, 0); // 校验已归档会话不计入
    assert.equal(result.runningAgentCount, 0); // 校验无运行中会话
    assert.equal(result.hasRisk, false); // 校验无任何风险
    assert.equal(result.requiresRiskAck, false); // 校验无需高危二次勾选
    assert.deepEqual(result.warnings, []); // 校验无风险警告条目
  } finally { // 清理临时目录
    await fs.rm(tempRoot, { recursive: true, force: true }); // 删除测试夹具
  } // 结束 finally
}); // 结束干净 worktree 用例

test("inspectSingleWorkspaceArchive: linked worktree 覆盖脏改动、未跟踪文件、未推送提交与运行中/未归档会话统计", async () => { // 验证综合高危 worktree 检测
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-single-archive-dirty-")); // 创建临时目录
  try { // 确保退出清理
    const { mainDir } = await createGitFixture(tempRoot); // 创建基础 Git 夹具
    const wtDir = path.join(tempRoot, "wt-dirty"); // 定义脏 worktree 路径
    await git(mainDir, ["worktree", "add", "-b", "feat/dirty", wtDir, "main"]); // 创建 worktree
    await git(wtDir, ["push", "-u", "origin", "feat/dirty"]); // 建立 upstream 跟踪

    // 1. 生成 2 条未推送本地提交
    await fs.writeFile(path.join(wtDir, "c1.txt"), "commit-1\n", "utf8"); // 写入第 1 个提交文件
    await git(wtDir, ["add", "c1.txt"]); // 暂存第 1 个文件
    await git(wtDir, ["commit", "-m", "local commit 1"]); // 本地提交 1
    await fs.writeFile(path.join(wtDir, "c2.txt"), "commit-2\n", "utf8"); // 写入第 2 个提交文件
    await git(wtDir, ["add", "c2.txt"]); // 暂存第 2 个文件
    await git(wtDir, ["commit", "-m", "local commit 2"]); // 本地提交 2

    // 2. 制造 2 个已跟踪脏文件（其中 README.md 同时 staged + unstaged，应去重计为 1 个文件）
    await fs.writeFile(path.join(wtDir, "README.md"), "staged-change\n", "utf8"); // 修改已跟踪文件
    await git(wtDir, ["add", "README.md"]); // 暂存该修改
    await fs.writeFile(path.join(wtDir, "README.md"), "staged-and-unstaged\n", "utf8"); // 再次修改制造 MM 状态
    await fs.writeFile(path.join(wtDir, "c1.txt"), "unstaged-change\n", "utf8"); // 修改第 2 个已跟踪文件

    // 3. 制造 2 个未跟踪新文件（含子目录内文件以验证 -uall）
    await fs.mkdir(path.join(wtDir, "nested"), { recursive: true }); // 创建嵌套子目录
    await fs.writeFile(path.join(wtDir, "nested", "u1.txt"), "u1\n", "utf8"); // 子目录未跟踪文件 1
    await fs.writeFile(path.join(wtDir, "nested", "u2.txt"), "u2\n", "utf8"); // 子目录未跟踪文件 2

    const paseo = createMockPaseo({ // 构造包含多状态会话的宿主快照
      workspaces: [ // 目标工作区
        {
          id: "ws-dirty", // 工作区 ID
          workspaceDirectory: wtDir, // 脏 worktree 路径
          projectRootPath: mainDir, // 主仓路径
          workspaceKind: "worktree", // linked worktree 类型
          name: "wt-dirty", // 名称
          title: null, // 空标题应回退 name
        },
      ],
      agents: [ // 混入运行中、初始化中、空闲、已归档与其他工作区会话
        { id: "ag-1", workspaceId: "ws-dirty", status: "running", archivedAt: null }, // 计入未归档 + 运行中
        { id: "ag-2", workspaceId: "ws-dirty", status: "initializing", archivedAt: null }, // 计入未归档 + 运行中
        { id: "ag-3", workspaceId: "ws-dirty", status: "idle", archivedAt: null }, // 仅计入未归档
        { id: "ag-4", workspaceId: "ws-dirty", status: "running", archivedAt: "2026-12-01T01:00:00Z" }, // 已归档不计入
        { id: "ag-other", workspaceId: "ws-other", status: "running", archivedAt: null }, // 其他工作区不计入
      ],
    }); // 结束 mock 构造

    const result = await inspectSingleWorkspaceArchive(paseo, "ws-dirty"); // 执行只读预检
    assert.equal(result.workspaceTitle, "wt-dirty"); // 空 title 回退 name
    assert.equal(result.isLinkedWorktree, true); // 确认 linked worktree
    assert.equal(result.isGitRepo, true); // 确认 Git 仓库
    assert.equal(result.branch, "feat/dirty"); // 确认当前分支
    assert.equal(result.dirtyCount, 2); // README.md (MM 去重为 1) + c1.txt = 2
    assert.equal(result.untrackedCount, 2); // -uall 展开子目录精确统计 2 个未跟踪文件
    assert.equal(result.unpushedCount, 2); // 相对 upstream 有 2 个未推送提交
    assert.equal(result.hasUpstream, true); // 已配置 upstream
    assert.equal(result.unarchivedAgentCount, 3); // 3 个未归档会话
    assert.equal(result.runningAgentCount, 2); // running + initializing 共 2 个运行中会话
    assert.equal(result.hasRisk, true); // 存在风险
    assert.equal(result.requiresRiskAck, true); // 高危 linked worktree 必须要求勾选确认
    assert.ok(result.warnings.some((w) => w.includes("2") && w.includes("未提交"))); // 含未提交明细
    assert.ok(result.warnings.some((w) => w.includes("2") && w.includes("未跟踪"))); // 含未跟踪明细
    assert.ok(result.warnings.some((w) => w.includes("2") && w.includes("未推送"))); // 含未推送明细
    assert.ok(result.warnings.some((w) => w.includes("2") && w.includes("运行中"))); // 含运行中会话明细
  } finally { // 清理临时目录
    await fs.rm(tempRoot, { recursive: true, force: true }); // 删除夹具
  } // 结束 finally
}); // 结束综合高危用例

test("inspectSingleWorkspaceArchive: 无上游跟踪分支的 linked worktree 触发 hasUpstream=false 与 requiresRiskAck=true", async () => { // 验证无上游分支门禁
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-single-archive-noup-")); // 创建临时目录
  try { // 确保退出清理
    const { mainDir } = await createGitFixture(tempRoot); // 创建基础 Git 夹具
    const wtDir = path.join(tempRoot, "wt-no-upstream"); // 定义无上游 worktree 路径
    await git(mainDir, ["worktree", "add", "-b", "feat/local-only", wtDir, "main"]); // 未 push 无 upstream
    await fs.writeFile(path.join(wtDir, "local.txt"), "only-local\n", "utf8"); // 新增本地提交验证 unpushedCount
    await git(wtDir, ["add", "local.txt"]); // 暂存文件
    await git(wtDir, ["commit", "-m", "local only commit"]); // 本地提交

    const paseo = createMockPaseo({ // 构造无上游 worktree 宿主快照
      workspaces: [
        {
          id: "ws-noup", // 工作区 ID
          workspaceDirectory: wtDir, // 无上游 worktree 路径
          projectRootPath: mainDir, // 源主仓路径
          workspaceKind: "worktree", // linked worktree
          name: "wt-no-upstream", // 名称
          title: "无上游分支", // 标题
        },
      ],
    }); // 结束 mock

    const result = await inspectSingleWorkspaceArchive(paseo, "ws-noup"); // 执行预检
    assert.equal(result.isGitRepo, true); // 是 Git 仓
    assert.equal(result.hasUpstream, false); // 无 upstream
    assert.equal(result.unpushedCount, 1); // 相对远端未推送提交为 1
    assert.equal(result.hasRisk, true); // 标记有风险
    assert.equal(result.requiresRiskAck, true); // linked worktree 无上游必须二次勾选
    assert.ok(result.warnings.some((w) => w.includes("上游"))); // 含无上游中文告警
  } finally { // 清理临时目录
    await fs.rm(tempRoot, { recursive: true, force: true }); // 删除夹具
  } // 结束 finally
}); // 结束无上游用例

test("inspectSingleWorkspaceArchive: 非 Git 普通本地目录与目录缺失安全降级不报错", async () => { // 验证非 Git 目录与缺失目录
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-single-archive-nongit-")); // 创建临时目录
  try { // 确保退出清理
    const plainDir = path.join(tempRoot, "plain-notes"); // 普通非 Git 目录
    await fs.mkdir(plainDir, { recursive: true }); // 创建普通目录
    const missingDir = path.join(tempRoot, "does-not-exist"); // 不存在的目录路径

    const paseo = createMockPaseo({ // 构造两个工作区
      workspaces: [
        {
          id: "ws-plain", // 普通非 Git 目录工作区
          workspaceDirectory: plainDir, // 真实存在目录
          projectRootPath: plainDir, // 同目录
          workspaceKind: "directory", // 普通目录类型
          name: "plain-notes", // 名称
          title: "普通目录", // 标题
        },
        {
          id: "ws-missing", // 目录已不存在的工作区
          workspaceDirectory: missingDir, // 缺失路径
          projectRootPath: tempRoot, // 父目录
          workspaceKind: "worktree", // 标记为 worktree
          name: "missing-wt", // 名称
          title: "缺失目录", // 标题
        },
      ],
    }); // 结束 mock

    const plainRes = await inspectSingleWorkspaceArchive(paseo, "ws-plain"); // 预检非 Git 目录
    assert.equal(plainRes.isLinkedWorktree, false); // 非 worktree
    assert.equal(plainRes.directoryExists, true); // 目录存在
    assert.equal(plainRes.isGitRepo, false); // 非 Git 仓
    assert.equal(plainRes.dirtyCount, 0); // 全部 Git 计数归零
    assert.equal(plainRes.untrackedCount, 0); // 未跟踪归零
    assert.equal(plainRes.unpushedCount, 0); // 未推送归零
    assert.equal(plainRes.hasUpstream, false); // 无上游
    assert.equal(plainRes.hasRisk, false); // 普通空非 Git 目录无风险
    assert.equal(plainRes.requiresRiskAck, false); // 无需高危勾选

    const missingRes = await inspectSingleWorkspaceArchive(paseo, "ws-missing"); // 预检缺失目录
    assert.equal(missingRes.isLinkedWorktree, true); // 识别 worktree 类型
    assert.equal(missingRes.directoryExists, false); // 识别目录不存在
    assert.equal(missingRes.isGitRepo, false); // 目录缺失不判为 Git 仓
    assert.equal(missingRes.dirtyCount, 0); // 计数归零
    assert.equal(missingRes.requiresRiskAck, false); // 无 git/运行会话高危项
    assert.ok(missingRes.warnings.some((w) => w.includes("不存在"))); // 提示目录不存在
  } finally { // 清理临时目录
    await fs.rm(tempRoot, { recursive: true, force: true }); // 删除夹具
  } // 结束 finally
}); // 结束非 Git 与缺失目录用例

test("inspectSingleWorkspaceArchive: 普通 local_checkout 存在脏改动时展示风险但不触发 worktree 删目录勾选", async () => { // 验证普通本地仓与 worktree 语义区分
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-single-archive-checkout-")); // 创建临时目录
  try { // 确保退出清理
    const { mainDir } = await createGitFixture(tempRoot); // 创建主仓
    await fs.writeFile(path.join(mainDir, "README.md"), "dirty-checkout\n", "utf8"); // 制造脏改动

    const paseo = createMockPaseo({ // 构造普通 local_checkout 工作区
      workspaces: [
        {
          id: "ws-checkout", // 工作区 ID
          workspaceDirectory: mainDir, // 主仓目录
          projectRootPath: mainDir, // 主仓根目录
          workspaceKind: "local_checkout", // 非 worktree 普通本地目录
          name: "main-repo", // 名称
          title: "主仓目录", // 标题
        },
      ],
    }); // 结束 mock

    const res = await inspectSingleWorkspaceArchive(paseo, "ws-checkout"); // 执行预检
    assert.equal(res.isLinkedWorktree, false); // 非 linked worktree
    assert.equal(res.dirtyCount, 1); // 检测到 1 个脏文件
    assert.equal(res.hasRisk, true); // 仍提示存在未提交改动风险
    assert.equal(res.requiresRiskAck, false); // 不删磁盘目录因此不触发 worktree 强删勾选
  } finally { // 清理临时目录
    await fs.rm(tempRoot, { recursive: true, force: true }); // 删除夹具
  } // 结束 finally
}); // 结束普通 checkout 用例

test("inspectSingleWorkspaceArchive: 未知 workspaceId 抛出明确错误触发前端 fail-closed", async () => { // 验证未知 ID 报错
  const paseo = createMockPaseo({ workspaces: [] }); // 构造空工作区宿主替身
  await assert.rejects( // 断言必须抛错
    () => inspectSingleWorkspaceArchive(paseo, "ws-nonexistent"), // 传入不存在的工作区 ID
    /未找到工作区/, // 校验明确中文错误信息
  ); // 结束 rejects 断言
}); // 结束未知 workspaceId 用例

test("P0-S2: 损坏的 linked worktree（移除 gitdir HEAD）必须 fail-closed 抛错而非静默判为非 Git", async () => { // 验证损坏 worktree 阻止静默归档
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-single-archive-corrupt-wt-")); // 创建独立临时目录
  try { // 确保退出清理
    const { mainDir } = await createGitFixture(tempRoot); // 创建真实主仓
    const wtDir = path.join(tempRoot, "wt-corrupt"); // 定义 linked worktree 目录
    await git(mainDir, ["worktree", "add", "-b", "feat/corrupt", wtDir, "main"]); // 创建 linked worktree
    await fs.writeFile(path.join(wtDir, "untracked.txt"), "keep-me\n", "utf8"); // 写入未跟踪文件验证绝不能静默放行
    const gitdir = (await git(wtDir, ["rev-parse", "--git-dir"])).trim(); // 解析 worktree 独立 gitdir 路径
    await fs.rm(path.join(gitdir, "HEAD"), { force: true }); // 移走 gitdir HEAD 制造损坏的 linked worktree

    const paseo = createMockPaseo({ // 构造工作区快照
      workspaces: [
        {
          id: "ws-corrupt-wt", // 工作区 ID
          workspaceDirectory: wtDir, // 损坏的 worktree 目录
          projectRootPath: mainDir, // 主仓目录
          workspaceKind: "worktree", // linked worktree 类型
          name: "wt-corrupt", // 名称
        },
      ],
    }); // 结束 mock

    await assert.rejects( // 必须 fail-closed 抛错，绝不能返回 isGitRepo: false
      () => inspectSingleWorkspaceArchive(paseo, "ws-corrupt-wt"), // 执行预检
      /损坏|不可读取/, // 校验明确中文错误提示
    ); // 结束 rejects 断言
  } finally { // 清理临时目录
    await fs.rm(tempRoot, { recursive: true, force: true }); // 删除夹具
  } // 结束 finally
}); // 结束损坏 linked worktree 反例

test("P0-S2: 存在 .git 标记但元数据损坏的普通目录及 unborn/detached 分支校验", async () => { // 验证带 .git 标记损坏仓抛错与空仓/游离 HEAD 正常分支
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-single-archive-corrupt-dotgit-")); // 创建临时目录
  try { // 确保退出清理
    const brokenDir = path.join(tempRoot, "broken-dotgit"); // 构造带 .git 标记的损坏仓库
    await fs.mkdir(path.join(brokenDir, ".git"), { recursive: true }); // 创建残缺 .git 目录（缺少 HEAD/objects）
    const unbornDir = path.join(tempRoot, "unborn-repo"); // 构造新空仓（unborn HEAD）
    await fs.mkdir(unbornDir, { recursive: true }); // 创建空仓目录
    await git(unbornDir, ["init", "-b", "empty-branch"]); // 初始化空分支尚无提交
    const { mainDir } = await createGitFixture(tempRoot); // 创建有提交的主仓
    const headSha = (await git(mainDir, ["rev-parse", "HEAD"])).trim(); // 读取主仓提交 SHA
    const detachedDir = path.join(tempRoot, "wt-detached"); // 构造 detached HEAD worktree
    await git(mainDir, ["worktree", "add", "--detach", detachedDir, headSha]); // 检出游离 HEAD

    const paseo = createMockPaseo({ // 构造三个测试工作区
      workspaces: [
        {
          id: "ws-broken-dotgit", // 带 .git 标记的损坏普通目录
          workspaceDirectory: brokenDir, // 目录含 .git
          projectRootPath: brokenDir, // 根目录
          workspaceKind: "local_checkout", // 普通本地目录类型（非 worktree）
          name: "broken-dotgit", // 名称
        },
        {
          id: "ws-unborn", // 空仓工作区
          workspaceDirectory: unbornDir, // 空仓路径
          projectRootPath: unbornDir, // 根目录
          workspaceKind: "local_checkout", // 本地目录
          name: "unborn-repo", // 名称
        },
        {
          id: "ws-detached", // 游离 HEAD worktree
          workspaceDirectory: detachedDir, // 游离 worktree 路径
          projectRootPath: mainDir, // 主仓路径
          workspaceKind: "worktree", // linked worktree
          name: "wt-detached", // 名称
        },
      ],
    }); // 结束 mock

    await assert.rejects( // 带 .git 标记但无法识别为合法 Git 仓时必须 fail-closed 抛错
      () => inspectSingleWorkspaceArchive(paseo, "ws-broken-dotgit"), // 预检残缺 .git 目录
      /损坏|不可读取|探测 Git/, // 校验明确错误提示
    ); // 结束 rejects

    const unbornRes = await inspectSingleWorkspaceArchive(paseo, "ws-unborn"); // 预检正常 unborn HEAD 空仓
    assert.equal(unbornRes.isGitRepo, true); // 合法空仓应识别为 Git 仓
    assert.equal(unbornRes.branch, "empty-branch"); // 保留空仓初始分支名
    assert.equal(unbornRes.hasUpstream, false); // 无 upstream

    const detachedRes = await inspectSingleWorkspaceArchive(paseo, "ws-detached"); // 预检正常 detached HEAD
    assert.equal(detachedRes.isGitRepo, true); // 识别为 Git 仓
    assert.equal(detachedRes.branch, `detached@${headSha.slice(0, 7)}`); // 保留 detached 短 SHA 格式
    assert.equal(detachedRes.hasUpstream, false); // 游离 HEAD 无 upstream
    assert.equal(detachedRes.requiresRiskAck, true); // worktree 无 upstream 触发高危勾选
  } finally { // 清理临时目录
    await fs.rm(tempRoot, { recursive: true, force: true }); // 删除夹具
  } // 结束 finally
}); // 结束 .git 标记与预期分支状态用例

test("P0-S3: submodule 配置 ignore=all 时修改子模块已跟踪文件仍必须检出 dirtyCount>=1 与 requiresRiskAck=true", async () => { // 验证 --ignore-submodules=none 覆盖 ignore=all
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-single-archive-submodule-")); // 创建临时目录
  try { // 确保退出清理
    const subOriginDir = path.join(tempRoot, "sub-origin"); // 创建子模块源仓
    await fs.mkdir(subOriginDir, { recursive: true }); // 创建子模块目录
    await git(subOriginDir, ["init", "-b", "main"]); // 初始化子模块源仓
    await fs.writeFile(path.join(subOriginDir, "sub.txt"), "initial\n", "utf8"); // 写入子模块受跟踪文件
    await git(subOriginDir, ["add", "sub.txt"]); // 暂存文件
    await git(subOriginDir, ["commit", "-m", "sub init"]); // 提交子模块初始版本

    const { mainDir } = await createGitFixture(tempRoot); // 创建主仓
    await git(mainDir, ["-c", "protocol.file.allow=always", "submodule", "add", subOriginDir, "nested"]); // 添加子模块 nested
    await git(mainDir, ["commit", "-m", "add submodule"]); // 提交主仓子模块引用
    await git(mainDir, ["push", "origin", "main"]); // 推送主仓

    const wtDir = path.join(tempRoot, "wt-sub"); // 创建 linked worktree
    await git(mainDir, ["worktree", "add", "-b", "feat/sub", wtDir, "main"]); // 创建 worktree
    await git(wtDir, ["push", "-u", "origin", "feat/sub"]); // 建立 upstream
    await git(wtDir, ["-c", "protocol.file.allow=always", "submodule", "update", "--init"]); // 在 worktree 中初始化子模块
    await git(wtDir, ["config", "submodule.nested.ignore", "all"]); // 显式配置 ignore=all 模拟隐藏子模块改动
    await fs.writeFile(path.join(wtDir, "nested", "sub.txt"), "dirty-submodule-change\n", "utf8"); // 修改子模块已跟踪文件

    const paseo = createMockPaseo({ // 构造 worktree 快照
      workspaces: [
        {
          id: "ws-sub", // 工作区 ID
          workspaceDirectory: wtDir, // worktree 目录
          projectRootPath: mainDir, // 主仓目录
          workspaceKind: "worktree", // linked worktree
          name: "wt-sub", // 名称
        },
      ],
    }); // 结束 mock

    const res = await inspectSingleWorkspaceArchive(paseo, "ws-sub"); // 执行预检
    assert.ok(res.dirtyCount >= 1, `配置 submodule.nested.ignore=all 后仍应检出 dirtyCount>=1，实际=${res.dirtyCount}`); // 必须检出子模块脏改动
    assert.equal(res.requiresRiskAck, true); // 高危 worktree 必须要求勾选确认
  } finally { // 清理临时目录
    await fs.rm(tempRoot, { recursive: true, force: true }); // 删除夹具
  } // 结束 finally
}); // 结束 submodule ignore=all 反例

test("P1-S4 & P1-S5: agents 多页汇总、includeBackground=true 后台会话纳入、缺失能力与异常游标/超限 fail-closed", async () => { // 验证分页完整性与后台会话统计
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-single-archive-agents-")); // 创建临时目录
  try { // 确保退出清理
    const { mainDir } = await createGitFixture(tempRoot); // 创建干净主仓
    const wtDir = path.join(tempRoot, "wt-agents"); // 创建干净 linked worktree
    await git(mainDir, ["worktree", "add", "-b", "feat/agents", wtDir, "main"]); // 创建 worktree
    await git(wtDir, ["push", "-u", "origin", "feat/agents"]); // 建立 upstream

    // 1. 验证真实多页（至少 2 页）汇总 + includeBackground=true 传入且后台运行会话计入
    const recordedOptions: Array<Record<string, unknown>> = []; // 捕获请求参数
    const pagedPaseo = createMockPaseo({ // 构造每页 2 条共 3 页的多页数据
      workspaces: [
        {
          id: "ws-paged", // 工作区 ID
          workspaceDirectory: wtDir, // 干净 worktree
          projectRootPath: mainDir, // 主仓目录
          workspaceKind: "worktree", // linked worktree
          name: "wt-agents", // 名称
        },
      ],
      agents: [ // 第 1 页为空闲会话，第 2 页含后台运行中会话
        { id: "ag-p1", workspaceId: "ws-paged", status: "idle", archivedAt: null, background: false }, // 第 1 页普通空闲会话
        { id: "ag-other", workspaceId: "ws-other", status: "idle", archivedAt: null, background: false }, // 第 1 页他仓会话
        { id: "ag-bg-run", workspaceId: "ws-paged", status: "running", archivedAt: null, background: true }, // 第 2 页后台运行中会话
        { id: "ag-bg-idle", workspaceId: "ws-paged", status: "idle", archivedAt: null, background: true }, // 第 2 页后台空闲会话
      ],
      agentPageSize: 2, // 强制 2 页翻页
      recordedAgentListOptions: recordedOptions, // 捕获每次 list 入参
    }); // 结束 mock

    const pagedRes = await inspectSingleWorkspaceArchive(pagedPaseo, "ws-paged"); // 执行预检
    assert.equal(recordedOptions.length, 2); // 确认真实请求了 2 页
    assert.ok(recordedOptions.every((opt) => opt.includeBackground === true), "每页 agents.list 必须显式传入 includeBackground: true"); // P1-S5 断言
    assert.equal(pagedRes.unarchivedAgentCount, 3); // 1 普通 + 2 后台 = 3 个未归档会话
    assert.equal(pagedRes.runningAgentCount, 1); // 后台 running 会话必须计入 runningAgentCount
    assert.equal(pagedRes.requiresRiskAck, true); // 干净 worktree 因后台 running 会话必须升级高危勾选

    // 2. 缺失 agents.list 能力必须 fail-closed 抛错而非返回 0
    const noCapPaseo = createMockPaseo({ // 构造缺失 agents 能力的宿主
      workspaces: [
        {
          id: "ws-nocap", // 工作区 ID
          workspaceDirectory: wtDir, // 路径
          projectRootPath: mainDir, // 主仓
          workspaceKind: "worktree", // worktree
          name: "wt-nocap", // 名称
        },
      ],
      omitAgentsCapability: true, // 移除 agents.list 能力
    }); // 结束 mock
    await assert.rejects( // 缺能力必须抛错
      () => inspectSingleWorkspaceArchive(noCapPaseo, "ws-nocap"), // 执行预检
      /会话列表|agents\.list/, // 校验错误信息
    ); // 结束 rejects

    // 3. hasMore=true 但 nextCursor 为空必须 fail-closed 抛错
    const emptyCursorPaseo = createMockPaseo({
      workspaces: [{ id: "ws-empty-cur", workspaceDirectory: wtDir, projectRootPath: mainDir, workspaceKind: "worktree", name: "wt" }],
      customAgentsList: {
        async list() {
          return { entries: [], pageInfo: { hasMore: true, nextCursor: null } }; // hasMore 为真但缺游标
        },
      },
    });
    await assert.rejects(() => inspectSingleWorkspaceArchive(emptyCursorPaseo, "ws-empty-cur"), /游标/); // 必须抛错

    // 4. 重复游标（游标环路）必须 fail-closed 抛错
    const dupCursorPaseo = createMockPaseo({
      workspaces: [{ id: "ws-dup-cur", workspaceDirectory: wtDir, projectRootPath: mainDir, workspaceKind: "worktree", name: "wt" }],
      customAgentsList: {
        async list(opts) {
          return {
            entries: [],
            pageInfo: { hasMore: true, nextCursor: opts?.page?.cursor ? "c1" : "c1" }, // 第 2 页重复返回 c1
          };
        },
      },
    });
    await assert.rejects(() => inspectSingleWorkspaceArchive(dupCursorPaseo, "ws-dup-cur"), /重复.*游标/); // 必须抛错

    // 5. 超过 50 页上限仍 hasMore=true 必须 fail-closed 抛错
    let pageCounter = 0; // 记录请求页数
    const overflowPaseo = createMockPaseo({
      workspaces: [{ id: "ws-overflow", workspaceDirectory: wtDir, projectRootPath: mainDir, workspaceKind: "worktree", name: "wt" }],
      customAgentsList: {
        async list() {
          pageCounter += 1; // 递增唯一游标
          return { entries: [], pageInfo: { hasMore: true, nextCursor: `page-${pageCounter}` } }; // 永远返回还有下一页
        },
      },
    });
    await assert.rejects(() => inspectSingleWorkspaceArchive(overflowPaseo, "ws-overflow"), /上限/); // 必须抛错禁止返回截断计数
  } finally { // 清理临时目录
    await fs.rm(tempRoot, { recursive: true, force: true }); // 删除夹具
  } // 结束 finally
}); // 结束 P1-S4 & P1-S5 用例

test("P0-S2: 嵌套在合法父仓子目录中的残缺空 .git 必须被 --show-toplevel/--git-dir 拦截并 fail-closed 抛错", async () => { // 验证嵌套残缺 .git 穿透父仓拦截（覆盖 local_checkout 与 worktree 两种 kind）
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-single-archive-nested-dotgit-")); // 创建独立临时目录
  try { // 确保退出清理
    const { mainDir } = await createGitFixture(tempRoot); // 创建完整带上游的合法父仓
    const nestedBrokenDir = path.join(mainDir, "packages", "nested-broken"); // 在合法父仓内部构造子目录
    await fs.mkdir(path.join(nestedBrokenDir, ".git"), { recursive: true }); // 在子目录内放入残缺空 .git 目录

    const paseo = createMockPaseo({ // 构造同路径下 local_checkout 与 worktree 两种工作区快照
      workspaces: [
        {
          id: "ws-nested-checkout", // 普通本地目录工作区 ID
          workspaceDirectory: nestedBrokenDir, // 指向含残缺 .git 的父仓子目录
          projectRootPath: nestedBrokenDir, // 根目录
          workspaceKind: "local_checkout", // 普通本地目录类型
          name: "nested-checkout", // 名称
        },
        {
          id: "ws-nested-worktree", // linked worktree 工作区 ID
          workspaceDirectory: nestedBrokenDir, // 指向含残缺 .git 的父仓子目录
          projectRootPath: mainDir, // 父仓路径
          workspaceKind: "worktree", // linked worktree 类型
          name: "nested-worktree", // 名称
        },
      ],
    }); // 结束 mock 构造

    await assert.rejects( // local_checkout 命中残缺嵌套 .git 必须 fail-closed 抛错，绝不能被父仓掩盖放行
      () => inspectSingleWorkspaceArchive(paseo, "ws-nested-checkout"), // 执行预检
      /损坏|祖先|元数据|掩盖/, // 校验明确中文阻塞报错
    ); // 结束 local_checkout 断言
    await assert.rejects( // worktree 命中残缺嵌套 .git 同样必须 fail-closed 抛错
      () => inspectSingleWorkspaceArchive(paseo, "ws-nested-worktree"), // 执行预检
      /损坏|祖先|元数据|掩盖/, // 校验明确中文阻塞报错
    ); // 结束 worktree 断言
  } finally { // 清理临时目录
    await fs.rm(tempRoot, { recursive: true, force: true }); // 删除夹具
  } // 结束 finally
}); // 结束嵌套残缺 .git 穿透拦截用例

test("P0-S2: 配置 upstream 后远端跟踪引用被删（[gone]）必须正常成功返回 hasUpstream=false 与保守风险提示", async () => { // 验证 [gone] 上游不阻断预检并降级为无有效上游风险提示
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-single-archive-gone-upstream-")); // 创建独立临时目录
  try { // 确保退出清理
    const { mainDir } = await createGitFixture(tempRoot); // 创建带 origin 的真实主仓
    const wtDir = path.join(tempRoot, "wt-gone"); // 定义 linked worktree 路径
    await git(mainDir, ["worktree", "add", "-b", "feat/gone", wtDir, "main"]); // 创建 worktree 分支
    await git(wtDir, ["push", "-u", "origin", "feat/gone"]); // 推送并建立 upstream 跟踪配置
    await git(wtDir, ["update-ref", "-d", "refs/remotes/origin/feat/gone"]); // 删除远端跟踪引用制造 [gone] 状态

    const paseo = createMockPaseo({ // 构造工作区快照
      workspaces: [
        {
          id: "ws-gone-wt", // 工作区 ID
          workspaceDirectory: wtDir, // worktree 目录
          projectRootPath: mainDir, // 主仓路径
          workspaceKind: "worktree", // linked worktree 类型
          name: "wt-gone", // 名称
        },
      ],
    }); // 结束 mock 构造

    const result = await inspectSingleWorkspaceArchive(paseo, "ws-gone-wt"); // 执行预检，必须正常返回而非抛错阻塞
    assert.equal(result.isGitRepo, true); // 确认为合法 Git 仓
    assert.equal(result.branch, "feat/gone"); // 正确识别当前分支
    assert.equal(result.hasUpstream, false); // 已失效的 [gone] 上游归类为 hasUpstream=false
    assert.equal(result.hasRisk, true); // 触发风险提示
    assert.equal(result.requiresRiskAck, true); // worktree 场景触发二次风险勾选
    assert.ok( // 校验保守风险提示包含「未配置或已失效上游跟踪分支」
      result.warnings.some((w) => w.includes("未配置或已失效上游跟踪分支")),
      `预期包含失效上游保守告警，实际 warnings=${JSON.stringify(result.warnings)}`,
    ); // 结束告警校验
    assert.ok( // P1-S5：校验服务端返回包含保守会话边界披露
      typeof result.sessionScopeNote === "string" && result.sessionScopeNote.includes("归档会同时停止该工作区下全部会话（含后台及宿主内部会话）"),
      `预期服务端返回 sessionScopeNote 保守披露，实际=${String(result.sessionScopeNote)}`,
    ); // 结束 P1-S5 披露校验
  } finally { // 清理临时目录
    await fs.rm(tempRoot, { recursive: true, force: true }); // 删除夹具
  } // 结束 finally
}); // 结束 [gone] 上游与 P1-S5 用例
