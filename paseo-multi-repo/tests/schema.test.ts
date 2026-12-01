import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BranchListSchema,
  BatchCommitInputSchema, // 引入 Phase 2 跨仓批量提交入参 Schema（TC-MRP2001-27）
  BatchCommitOutputSchema, // 引入 Phase 2 跨仓批量提交出参 Schema（TC-MRP2001-27）
  BrowseDirectoryInputSchema, // 引入目录浏览入参 Schema 校验 MRW-001 契约边界
  BrowseDirectoryOutputSchema, // 引入目录浏览出参 Schema 校验 MRW-001 契约结构
  CommitMessageSchema, // 引入 Phase 2 提交说明边界校验 Schema（TC-MRP2001-27）
  CreateWorkspaceInputSchema,
  FileDiffSchema,
  GitActionErrorCodeSchema, // 引入 Phase 2 受控错误码枚举 Schema（TC-MRP2001-27）
  GitActionInputSchema, // 引入 Phase 2 单仓 Git 写操作入参 Schema（TC-MRP2001-27）
  GitActionOutputSchema, // 引入 Phase 2 单仓 Git 写操作出参 Schema（TC-MRP2001-27）
  ListMultiRepoWorkspacesInputSchema,
  ListMultiRepoWorkspacesOutputSchema,
  MultiRepoMetaSchema,
  MultiRepoSettingsSchema,
  PreArchiveCheckSchema,
  ProbeGitRepoInputSchema, // 引入 Git 探测入参 Schema 校验空白与超长路径拦截
  ProbeGitRepoOutputSchema, // 引入 Git 探测出参 Schema 校验错误码枚举
  RegisterProjectInputSchema, // 引入项目注册入参 Schema 校验 useGitRoot 默认值
  RegisterProjectOutputSchema, // 引入项目注册出参 Schema 校验幂等与切根标志
  RepoBindingSchema,
  RepoChangesItemSchema, // 引入单仓变更条目 Schema 校验 6 个 Phase 2 可选字段（TC-MRP2001-27）
  RepoChangesSchema,
  RepositorySetSchema,
  SafeAliasSchema,
  SafeBranchNameSchema,
  SafeRelativeRepoPathSchema, // 引入仓库内相对路径 Schema 校验越界/绝对路径/NUL 拦截（TC-MRP2001-27）
  SafeSlugSchema,
  SetBaseBranchInputSchema, // 引入 Phase 2 切换对比基准入参 Schema（TC-MRP2001-27）
  SetBaseBranchOutputSchema, // 引入 Phase 2 切换对比基准出参 Schema（TC-MRP2001-27）
  SetFileReviewedInputSchema, // 引入 Phase 2 文件已阅标记入参 Schema（TC-MRP2001-27）
  SetFileReviewedOutputSchema, // 引入 Phase 2 文件已阅标记出参 Schema（TC-MRP2001-27）
  WorkspaceSummarySchema,
  pluginSettings,
} from "../shared/schema";
import {
  attachRepoRpc,
  batchCommitRpc, // 引入 Phase 2 独立具名跨仓批量提交 RPC（TC-MRP2001-27）
  browseDirectoryRpc, // 引入目录浏览独立具名 RPC 契约
  createWorkspaceRpc,
  detachRepoRpc,
  getFileDiffRpc,
  getRepoChangesRpc,
  getWorkspaceSummaryRpc,
  gitActionRpc, // 引入 Phase 2 独立具名单仓写操作 RPC（TC-MRP2001-27）
  listBranchesRpc,
  listMultiRepoWorkspacesRpc,
  multiRepoContracts,
  preArchiveCheckRpc,
  probeGitRepoRpc, // 引入 Git 探测独立具名 RPC 契约
  registerProjectRpc, // 引入项目注册独立具名 RPC 契约
  setBaseBranchRpc, // 引入 Phase 2 独立具名切换对比基准 RPC（TC-MRP2001-27）
  setFileReviewedRpc, // 引入 Phase 2 独立具名文件已阅 RPC（TC-MRP2001-27）
  watchSummarySubscription,
} from "../shared/rpc";
import {
  expandHomeDir,
  mapWithConcurrency,
  resolveSafeWorkspaceDir,
  resolveSafeWorktreeDir,
} from "../server/git-exec";
import contribute from "../index.server"; // 改动原因：引入服务端插件入口用于校验 Phase 2 四个新 RPC 已真实接线注册（TC-MRP2001-27）；业务背景：防止契约导出与服务端注册脱节；影响范围：tests/schema.test.ts

test("shared/schema: 核心模型与默认值校验通过", () => {
  const settings = MultiRepoSettingsSchema.parse({});
  assert.equal(settings.workspaceBaseDir, "~/.paseo/multi-workspaces");
  assert.deepEqual(settings.repositorySets, []);
  assert.equal(pluginSettings.scope, "host");
  assert.match(pluginSettings.id, /^[a-z][a-z0-9_-]*$/);

  const set = RepositorySetSchema.parse({
    id: "set-core",
    name: "订单+支付联调",
    defaultBaseBranch: "main",
    repos: [
      { projectId: "p1", repoRoot: "/tmp/order", alias: "order-svc" },
      { projectId: "p2", repoRoot: "/tmp/pay", alias: "pay-svc", defaultBaseBranch: "develop" },
    ],
  });
  assert.equal(set.repos.length, 2);

  const binding = RepoBindingSchema.parse({
    id: "repo-1",
    projectId: "p1",
    alias: "order-svc",
    repoRoot: "/tmp/order",
    worktreePath: "/tmp/ws/order-svc",
    baseBranch: "main",
    branch: "feat/pay",
  });
  assert.equal(binding.alias, "order-svc");

  const meta = MultiRepoMetaSchema.parse({
    version: 1,
    kind: "multi-repo",
    slug: "pay-refactor",
    rootDir: "/tmp/ws",
    setId: "set-core",
    repos: [binding],
  });
  assert.deepEqual(meta.reviewedHashes, {});

  BranchListSchema.parse({
    defaultBranch: "main",
    localBranches: ["main", "feat/a"],
    remoteBranches: ["origin/main"],
    occupiedByWorktrees: { main: "/tmp/order" },
  });

  PreArchiveCheckSchema.parse({
    workspaceId: "ws-1",
    allSafe: false,
    repos: [
      {
        repoId: "repo-1",
        alias: "order-svc",
        worktreePath: "/tmp/ws/order-svc",
        branch: "feat/pay",
        dirtyCount: 1,
        untrackedCount: 0,
        unpushedCount: 2,
        unpushedUnknown: false,
        detachedHead: false,
        unreachableCommit: false,
        submoduleInitialized: false,
        sensitiveIgnoredCount: 1,
        ownershipValid: true,
        safeToRemove: false,
      },
    ],
  });

  WorkspaceSummarySchema.parse({
    workspaceId: "ws-1",
    slug: "pay-refactor",
    rootDir: "/tmp/ws",
    repos: [
      {
        repoId: "repo-1",
        alias: "order-svc",
        branch: "feat/pay",
        baseBranch: "main",
        worktreePath: "/tmp/ws/order-svc",
        stagedCount: 1,
        unstagedCount: 0,
        untrackedCount: 0,
        changedFiles: 1,
        additions: 10,
        deletions: 2,
        unpushedCount: 1,
        fingerprint: "abc",
      },
    ],
    totalChangedFiles: 1,
    totalAdditions: 10,
    totalDeletions: 2,
    updatedAt: "2026-11-29T00:00:00.000Z",
  });

  RepoChangesSchema.parse({
    workspaceId: "ws-1",
    repos: [
      {
        repoId: "repo-1",
        alias: "order-svc",
        branch: "feat/pay",
        baseBranch: "main",
        staged: [{ path: "src/a.ts", oldPath: null, status: "modified", additions: 3, deletions: 1, isBinary: false }],
        unstaged: [{ path: "new.txt", oldPath: null, status: "untracked", additions: 5, deletions: 0, isBinary: false }],
        commits: [{ hash: "1234567", shortHash: "1234567", subject: "init", author: "dev", date: "2026-11-29T00:00:00Z" }],
        fingerprint: "fp1",
        error: null,
      },
    ],
  });

  FileDiffSchema.parse({
    repoId: "repo-1",
    path: "src/a.ts",
    scope: "staged",
    commitSha: null,
    isBinary: false,
    truncated: false,
    totalLines: 2,
    diffHash: "sha256:deadbeef",
    hunks: [
      {
        header: "@@ -1,1 +1,1 @@",
        oldStart: 1,
        oldCount: 1,
        newStart: 1,
        newCount: 1,
        lines: [
          { kind: "remove", oldLineNumber: 1, newLineNumber: null, content: "old" },
          { kind: "add", oldLineNumber: null, newLineNumber: 1, content: "new" },
        ],
        split: [
          {
            old: { lineNumber: 1, kind: "remove", content: "old" },
            new: { lineNumber: 1, kind: "add", content: "new" },
          },
        ],
      },
    ],
    error: null,
  });
});

test("shared/schema 与 git-exec: 拦截路径穿越与非法 slug/alias/branch", () => {
  const badSegments = ["", " ", "..", ".", "../escape", "a/b", "a\\b", "-leading", ".hidden", "foo..bar"];
  for (const bad of badSegments) {
    assert.equal(SafeSlugSchema.safeParse(bad).success, false, `slug 应拒绝: ${JSON.stringify(bad)}`);
    assert.equal(SafeAliasSchema.safeParse(bad).success, false, `alias 应拒绝: ${JSON.stringify(bad)}`);
    assert.throws(() => resolveSafeWorkspaceDir("/tmp/multi-base", bad));
    assert.throws(() => resolveSafeWorktreeDir("/tmp/multi-base/ws", bad));
  }

  for (const good of ["pay-v2", "svc_order.api", "A1-test"]) {
    assert.equal(SafeSlugSchema.safeParse(good).success, true);
    assert.equal(SafeAliasSchema.safeParse(good).success, true);
  }

  const badBranches = ["", "-flag", "feat..main", "feat//a", "a@{b}", "a.lock", "a b", "feat/"];
  for (const branch of badBranches) {
    assert.equal(SafeBranchNameSchema.safeParse(branch).success, false, `branch 应拒绝: ${JSON.stringify(branch)}`);
  }
  assert.equal(SafeBranchNameSchema.safeParse("feat/pay-v2").success, true);

  assert.equal(expandHomeDir("~"), os.homedir());
  assert.equal(expandHomeDir("~/multi-ws"), path.join(os.homedir(), "multi-ws"));
  assert.equal(resolveSafeWorkspaceDir("/tmp/base", "demo"), path.resolve("/tmp/base/demo"));
  assert.equal(resolveSafeWorktreeDir("/tmp/base/demo", "api"), path.resolve("/tmp/base/demo/api"));

  const parsedInput = CreateWorkspaceInputSchema.safeParse({
    title: "Demo",
    slug: "../evil",
    repos: [
      {
        projectId: "p1",
        repoRoot: "/tmp/r1",
        alias: "svc",
        baseBranch: "main",
        branch: "feat/demo",
      },
    ],
  });
  assert.equal(parsedInput.success, false);
});

test("shared/rpc: 一期 10 个契约均符合 SDK 命名规则且 shared 保持打包隔离", async () => {
  const contracts = [
    listBranchesRpc,
    listMultiRepoWorkspacesRpc,
    createWorkspaceRpc,
    attachRepoRpc,
    detachRepoRpc,
    preArchiveCheckRpc,
    getWorkspaceSummaryRpc,
    watchSummarySubscription,
    getRepoChangesRpc,
    getFileDiffRpc,
  ];
  assert.equal(contracts.length, 10);
  assert.equal(Object.keys(multiRepoContracts).length, 10);
  for (const c of contracts) {
    assert.match(c.name, /^[a-z][a-z0-9._-]*$/);
  }

  const listInput = ListMultiRepoWorkspacesInputSchema.parse({ workspaceIds: ["ws-1"] });
  assert.deepEqual(listInput.workspaceIds, ["ws-1"]);
  const listOutput = ListMultiRepoWorkspacesOutputSchema.parse({ workspaces: [] });
  assert.deepEqual(listOutput.workspaces, []);

  const sharedDir = path.resolve(import.meta.dirname, "../shared");
  const files = await fs.readdir(sharedDir);
  for (const file of files) {
    if (!file.endsWith(".ts")) continue;
    const content = await fs.readFile(path.join(sharedDir, file), "utf8");
    assert.equal(/from\s+["'](?:node:|react|\.\.\/(?:server|client))/.test(content), false, `${file} 禁止导入隔离层模块`);
  }
});

test("git-exec: mapWithConcurrency 严格限制最大并发且保持结果顺序", async () => {
  let active = 0;
  let peak = 0;
  const items = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  const results = await mapWithConcurrency(items, 4, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 15));
    active--;
    return n * 10;
  });

  assert.ok(peak <= 4, `峰值并发 ${peak} 不得超过 4`);
  assert.ok(peak >= 2, `峰值并发 ${peak} 应实际并发执行`);
  assert.deepEqual(results, items.map((n) => n * 10));
});

test("MRW-001 shared/schema & rpc: 新增 3 个项目浏览/探测/注册契约与默认值及边界校验", () => { // 验证 CONTRACT-01..03 共享契约独立导出与边界
  assert.equal(Object.keys(multiRepoContracts).length, 10); // 确认一期聚合契约仍保持 10 项不破坏既有接口
  for (const rpc of [browseDirectoryRpc, probeGitRepoRpc, registerProjectRpc]) { // 校验 3 个独立具名 RPC 名称均符合 SDK 命名规则
    assert.match(rpc.name, /^multi_repo\.[a-z][a-z0-9_]*$/); // 严格匹配 multi_repo.<snake_case>
  } // 结束名称校验
  assert.equal(browseDirectoryRpc.name, "multi_repo.browse_directory"); // 核对浏览目录 RPC 传输名
  assert.equal(probeGitRepoRpc.name, "multi_repo.probe_git_repo"); // 核对探测 Git 仓 RPC 传输名
  assert.equal(registerProjectRpc.name, "multi_repo.register_project"); // 核对注册项目 RPC 传输名

  const browseInput = BrowseDirectoryInputSchema.parse({}); // 校验 browse 入参默认值
  assert.equal(browseInput.showHidden, false); // 默认跳过隐藏目录
  assert.equal(browseInput.limit, 200); // 默认上限 200
  assert.equal(BrowseDirectoryInputSchema.safeParse({ path: "/tmp\0bad" }).success, false); // 拒绝含 NUL 路径
  assert.equal(BrowseDirectoryInputSchema.safeParse({ limit: 201 }).success, false); // 拒绝超 200 上限

  BrowseDirectoryOutputSchema.parse({ // 校验 browse 出参完整结构
    currentPath: "/Users/dev", // 当前路径
    parentPath: "/Users", // 上级路径
    sep: "/", // 分隔符
    quickRoots: [{ label: "主目录 (~)", path: "/Users/dev" }], // 快捷根列表
    entries: [{ name: "repo-a", path: "/Users/dev/repo-a", isGitRepo: true }], // 目录条目
    truncated: false, // 截断标记
    errorCode: null, // 错误码
    message: null, // 错误提示
  }); // 结束 browse 出参校验

  assert.equal(ProbeGitRepoInputSchema.safeParse({ path: "  " }).success, false); // 拒绝空白路径
  assert.equal(ProbeGitRepoInputSchema.safeParse({ path: "/tmp\0x" }).success, false); // 拒绝含 NUL 路径
  ProbeGitRepoOutputSchema.parse({ // 校验 probe 出参结构与枚举
    inputPath: "/Users/dev/repo-a/src", // 输入路径
    resolvedPath: "/Users/dev/repo-a/src", // 规范路径
    exists: true, // 存在标志
    isDirectory: true, // 目录标志
    isGitRepo: true, // Git 仓标志
    isSubdirectory: true, // 子目录标志
    gitRoot: "/Users/dev/repo-a", // 仓根路径
    repoName: "repo-a", // 仓库名
    defaultBranch: "main", // 默认分支
    alreadyRegistered: false, // 已注册标志
    existingProjectId: null, // 已有项目 ID
    errorCode: null, // 错误码
    message: null, // 提示文案
  }); // 结束 probe 出参校验

  const regInput = RegisterProjectInputSchema.parse({ path: " /Users/dev/repo-a " }); // 校验 register 入参 trim 与默认值
  assert.equal(regInput.path, "/Users/dev/repo-a"); // 自动去除首尾空白
  assert.equal(regInput.useGitRoot, true); // 默认允许子目录自动回退仓根
  assert.equal(RegisterProjectInputSchema.safeParse({ path: "/tmp\0x" }).success, false); // 拒绝含 NUL 路径
  RegisterProjectOutputSchema.parse({ // 校验 register 出参结构
    projectId: "proj-1", // 项目 ID
    displayName: "repo-a", // 展示名
    rootPath: "/Users/dev/repo-a", // 规范根路径
    alreadyRegistered: false, // 是否已注册
    resolvedFromSubdirectory: true, // 是否来自子目录解析
  }); // 结束 register 出参校验
}); // 结束 MRW-001 共享契约测试

test("TC-MRP2001-27: Phase 2 四新 RPC 独立导出、10 项基线零破坏、边界校验与向后兼容扩展", () => { // 验证 CONTRACT-MRP2001-01..05 共享契约与兼容约束
  assert.deepEqual(Object.keys(multiRepoContracts), [ // 强校验一期聚合契约 10 个键顺序与数量完全不变
    "listBranches", // 1. 列出分支
    "listMultiRepoWorkspaces", // 2. 列出多仓工作区
    "createWorkspace", // 3. 创建工作区
    "attachRepo", // 4. 追加子仓
    "detachRepo", // 5. 移除子仓
    "preArchiveCheck", // 6. 归档安全预检
    "getWorkspaceSummary", // 7. 工作区摘要
    "watchSummary", // 8. 摘要订阅
    "getRepoChanges", // 9. 变更明细
    "getFileDiff", // 10. 单文件 Diff
  ]); // 结束一期 10 项基线强校

  const phase2Rpcs = [gitActionRpc, batchCommitRpc, setBaseBranchRpc, setFileReviewedRpc]; // 收集 4 个 Phase 2 独立具名 RPC
  for (const rpc of phase2Rpcs) { // 逐一校验传输名均符合 Paseo SDK 命名规则
    assert.match(rpc.name, /^multi_repo\.[a-z][a-z0-9_]*$/); // 校验 multi_repo.<snake_case> 格式
  } // 结束命名校验循环
  assert.equal(gitActionRpc.name, "multi_repo.git_action"); // 核对单仓 Git 写操作传输名
  assert.equal(batchCommitRpc.name, "multi_repo.batch_commit"); // 核对跨仓批量提交传输名
  assert.equal(setBaseBranchRpc.name, "multi_repo.set_base_branch"); // 核对切换对比基准传输名
  assert.equal(setFileReviewedRpc.name, "multi_repo.set_file_reviewed"); // 核对文件已阅标记传输名

  assert.equal(GitActionErrorCodeSchema.options.length, 15); // 核对 15 个统一受控错误码枚举完整无遗漏
  for (const badPath of ["", "/abs/path.ts", "\\win\\path.ts", "C:\\a.ts", "a\0b.ts", "x".repeat(4097)]) { // 覆盖相对路径非法输入边界
    assert.equal(SafeRelativeRepoPathSchema.safeParse(badPath).success, false, `非法相对路径应被拒绝: ${JSON.stringify(badPath)}`); // 断言非法路径均被拒绝
  } // 结束非法路径遍历
  assert.equal(SafeRelativeRepoPathSchema.safeParse("src/file*.ts").success, true); // 合法含通配符字面路径应通过 Schema 校验

  assert.equal(CommitMessageSchema.safeParse("   \n\t ").success, false); // 空白提交说明应被拒绝
  assert.equal(CommitMessageSchema.safeParse("a".repeat(16_384)).success, true); // 16384 字符边界应通过
  assert.equal(CommitMessageSchema.safeParse("a".repeat(16_385)).success, false); // 16385 字符越界应被拒绝

  const commitIn = GitActionInputSchema.parse({ // 校验 commit 动作默认值与必填字段
    workspaceId: "ws-1", // 工作区 ID
    repoId: "repo-1", // 子仓 ID
    action: "commit", // 提交动作
    message: "feat: stage & commit", // 提交说明
  }); // 结束 commit 入参解析
  assert.equal(commitIn.action, "commit"); // 校验动作判别字面量
  assert.equal(commitIn.amend, false); // 默认非 amend
  assert.equal(commitIn.push, false); // 默认不顺带 push
  assert.equal( // 校验 stageHunk 拒绝负数 hunkIndex
    GitActionInputSchema.safeParse({
      workspaceId: "ws-1", // 工作区 ID
      repoId: "repo-1", // 子仓 ID
      action: "stageHunk", // Hunk 暂存动作
      path: "foo.ts", // 文件路径
      hunkIndex: -1, // 非法负索引
      expectedDiffHash: "0123456789abcdef", // 合法哈希
    }).success,
    false,
  ); // 结束负数 hunkIndex 校验

  const splitOut = GitActionOutputSchema.parse({ // 校验 Commit & Push 分步半成功结构化出参
    ok: false, // 总体未完全成功
    action: "commit", // 动作类型
    repoId: "repo-1", // 子仓 ID
    commit: { ok: true, sha: "1234567890abcdef", shortSha: "1234567" }, // 本地提交已落盘
    push: { ok: false, remote: "origin", branch: "main", code: "PUSH_REJECTED", error: "non-fast-forward" }, // 远端快进推送被拒
    prunedReviewedCount: 1, // 已自动回收的已阅计数
    code: "PUSH_REJECTED", // 顶层归因错误码
    error: "non-fast-forward", // 顶层脱敏错误信息
  }); // 结束分步出参解析
  assert.equal(splitOut.commit?.ok, true); // 验证 commit 分步成功保留
  assert.equal(splitOut.push?.code, "PUSH_REJECTED"); // 验证 push 分步失败码保留

  assert.equal(BatchCommitInputSchema.safeParse({ workspaceId: "ws-1", message: "ok", repoIds: [] }).success, false); // 0 个仓被拒
  assert.equal( // 51 个仓越界被拒
    BatchCommitInputSchema.safeParse({
      workspaceId: "ws-1", // 工作区 ID
      message: "ok", // 合法说明
      repoIds: Array.from({ length: 51 }, (_, i) => `r-${i}`), // 51 个子仓超出上限
    }).success,
    false,
  ); // 结束 51 仓越界校验
  const batchOut = BatchCommitOutputSchema.parse({ // 校验批量提交结构化出参
    workspaceId: "ws-1", // 工作区 ID
    allSucceeded: false, // 部分失败
    succeededCount: 1, // 成功数
    failedCount: 1, // 失败数
    results: [ // 逐仓结果明细
      { repoId: "r-a", alias: "api", ok: true, sha: "aaaa", shortSha: "aaaa" }, // A 仓成功
      { repoId: "r-b", alias: "web", ok: false, code: "GIT_ERROR", error: "hook failed" }, // B 仓失败
    ], // 结束逐仓列表
  }); // 结束批量出参解析
  assert.equal(batchOut.results.length, 2); // 断言结果长度

  assert.equal(SetBaseBranchInputSchema.safeParse({ workspaceId: "ws-1", repoId: "r-a", baseBranch: "-bad" }).success, false); // 拒绝非法分支名
  const sampleMeta = MultiRepoMetaSchema.parse({ // 构造最小合法 MultiRepoMeta 用于输出契约测试
    version: 1, // 固定版本 1
    kind: "multi-repo", // 固定多仓类型
    slug: "ws-slug", // 工作区 slug
    rootDir: "/tmp/ws-slug", // 聚合根目录
    repos: [], // 子仓列表
  }); // 结束样本元数据构造
  SetBaseBranchOutputSchema.parse({ // 校验 setBaseBranch 出参
    workspaceId: "ws-1", // 工作区 ID
    repoId: "r-a", // 子仓 ID
    baseBranch: "develop", // 新基准分支
    changed: true, // 是否产生变更
    meta: sampleMeta, // 最新元数据快照
  }); // 结束 setBaseBranch 出参校验

  assert.equal(SetFileReviewedInputSchema.safeParse({ workspaceId: "ws-1", repoId: "r-a", path: "/abs", reviewed: true }).success, false); // 拒绝绝对路径
  SetFileReviewedOutputSchema.parse({ // 校验 setFileReviewed 出参
    workspaceId: "ws-1", // 工作区 ID
    repoId: "r-a", // 子仓 ID
    path: "foo.ts", // 文件相对路径
    reviewed: true, // 已阅标记
    worktreeHash: "0123456789abcdef", // 16 位组合指纹
    reviewedHashes: { "r-a:foo.ts": "0123456789abcdef" }, // 最新已阅映射
  }); // 结束 setFileReviewed 出参校验

  // 校验 RepoChangesItemSchema 6 个可选字段兼容旧响应、新响应与类型错误拦截
  const legacyRepoItem = RepoChangesItemSchema.parse({ // 缺省全部 6 个新字段的旧响应
    repoId: "r-1", // 子仓 ID
    alias: "api", // 别名
    branch: "main", // 当前分支
    baseBranch: "main", // 基准分支
    staged: [], // 空暂存
    unstaged: [], // 空未暂存
    commits: [], // 空提交
    fingerprint: "fp-old", // 旧指纹
    error: null, // 无错误
  }); // 结束旧响应解析
  assert.equal(legacyRepoItem.canAmend, undefined); // 旧响应缺省字段保持 undefined
  const phase2RepoItem = RepoChangesItemSchema.parse({ // 带齐 6 个可选字段的新响应
    ...legacyRepoItem, // 复用基础字段
    canAmend: true, // 允许 Amend
    amendDisabledReason: undefined, // 可选原因省略
    hasHead: true, // 存在 HEAD
    detachedHead: false, // 非 detached
    lastCommitMessage: "feat: init", // 最近提交说明
    worktreeHashes: { "foo.ts": "0123456789abcdef" }, // 流式组合指纹映射
  }); // 结束新响应解析
  assert.equal(phase2RepoItem.canAmend, true); // 断言新字段解析正确
  assert.equal(RepoChangesItemSchema.safeParse({ ...legacyRepoItem, canAmend: "yes" }).success, false); // 类型错误应被拒绝

  // 校验 WorkspaceSummarySchema 可选 metaFingerprint 兼容旧响应、新响应与类型错误拦截
  const legacySummary = WorkspaceSummarySchema.parse({ // 缺省 metaFingerprint 的旧摘要
    workspaceId: "ws-1", // 工作区 ID
    slug: "ws-slug", // slug
    rootDir: "/tmp/ws-slug", // 根目录
    repos: [], // 子仓摘要
    totalChangedFiles: 0, // 变更文件总数
    totalAdditions: 0, // 新增行总数
    totalDeletions: 0, // 删除行总数
    updatedAt: "2026-11-30T00:00:00.000Z", // 更新时间
  }); // 结束旧摘要解析
  assert.equal(legacySummary.metaFingerprint, undefined); // 缺省时为 undefined
  const phase2Summary = WorkspaceSummarySchema.parse({ ...legacySummary, metaFingerprint: "fedcba9876543210" }); // 新摘要含 16 位 metaFingerprint
  assert.equal(phase2Summary.metaFingerprint, "fedcba9876543210"); // 断言新字段解析正确
  assert.equal(WorkspaceSummarySchema.safeParse({ ...legacySummary, metaFingerprint: 123 }).success, false); // 非字符串类型应被拒绝

  // 改动原因：补充校验 index.server.ts 真实注册 4 个 Phase 2 独立 RPC 且不改动一期 10 项基线（TC-MRP2001-27）；业务背景：仿 project-browser.test.ts 构造假 PluginServerContext 核对 handler 接线；影响范围：tests/schema.test.ts
  const registeredRpcNames = new Set<string>(); // 记录通过 server.handle 注册的全部契约名称
  const fakeServer = { // 构造满足 index.server.ts contribute 最小接口的假服务端上下文
    registerSettings() { // 模拟插件设置注册句柄
      return { // 返回就绪设置句柄
        async read() { // 返回默认空设置
          return { status: "ready" as const, revision: "1", values: {} }; // 由 extractSettings 补默认值
        }, // 结束 read 模拟
        subscribe() { // 返回空取消函数
          return () => {}; // 无需触发推送
        }, // 结束 subscribe 模拟
      }; // 结束设置句柄
    }, // 结束 registerSettings 模拟
    handle(contract: { name: string }) { // 捕获每个已注册的 RPC/订阅名称
      registeredRpcNames.add(contract.name); // 记录契约传输名
    }, // 结束 handle 捕获
    addHook() { // 模拟生命周期 Hook 注册
      return () => {}; // 返回空注销函数
    }, // 结束 addHook 模拟
  }; // 结束假 server 构造
  const cleanup = contribute(fakeServer as unknown as Parameters<typeof contribute>[0]); // 执行真实服务端入口完成全量接线
  try { // 确保无论断言成功与否都释放注册资源
    assert.equal(Object.keys(multiRepoContracts).length, 10); // 复核一期聚合契约仍严格保持 10 项
    assert.ok(registeredRpcNames.has(gitActionRpc.name), "index.server.ts 必须注册 multi_repo.git_action"); // 校验单仓写操作 RPC 已接线
    assert.ok(registeredRpcNames.has(batchCommitRpc.name), "index.server.ts 必须注册 multi_repo.batch_commit"); // 校验跨仓批量提交 RPC 已接线
    assert.ok(registeredRpcNames.has(setBaseBranchRpc.name), "index.server.ts 必须注册 multi_repo.set_base_branch"); // 校验切换对比基准 RPC 已接线
    assert.ok(registeredRpcNames.has(setFileReviewedRpc.name), "index.server.ts 必须注册 multi_repo.set_file_reviewed"); // 校验文件已阅标记 RPC 已接线
  } finally { // 释放插件生命周期句柄
    cleanup(); // 回收 watcher 与 hooks
  } // 结束服务端注册核验
}); // 结束 TC-MRP2001-27 契约测试
