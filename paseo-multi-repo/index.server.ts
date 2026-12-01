import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import {
  attachRepoRpc,
  batchCommitRpc, // 改动原因：引入 Phase 2 跨仓批量提交独立 RPC 契约；业务背景：注册 multi_repo.batch_commit；影响范围：index.server.ts
  browseDirectoryRpc, // 引入目录浏览独立 RPC 契约，供前端 AddProjectModal 浏览主机目录
  createWorkspaceRpc,
  detachRepoRpc,
  getFileDiffRpc,
  getRepoChangesRpc,
  getWorkspaceSummaryRpc,
  gitActionRpc, // 改动原因：引入 Phase 2 单仓 8 类 Git 写操作独立 RPC 契约；业务背景：注册 multi_repo.git_action；影响范围：index.server.ts
  listBranchesRpc,
  listMultiRepoWorkspacesRpc,
  preArchiveCheckRpc,
  probeGitRepoRpc, // 引入 Git 仓库探测独立 RPC 契约，供前端防抖实时校验路径
  registerProjectRpc, // 引入本地 Git 项目注册独立 RPC 契约，供三处入口现场注册项目
  resolveGitProjectsRpc, // 注册服务端 git 归属项目批量解析只读 RPC
  setBaseBranchRpc, // 改动原因：引入 Phase 2 切换对比基准独立 RPC 契约；业务背景：注册 multi_repo.set_base_branch；影响范围：index.server.ts
  setFileReviewedRpc, // 改动原因：引入 Phase 2 文件已阅标记独立 RPC 契约；业务背景：注册 multi_repo.set_file_reviewed；影响范围：index.server.ts
  watchSummarySubscription,
} from "./shared/rpc";
import {
  DEFAULT_MULTI_REPO_SETTINGS,
  MultiRepoMetaSchema,
  type MultiRepoSettings,
  MultiRepoSettingsSchema,
  pluginSettings,
} from "./shared/schema";
import { registerAgentBridge } from "./server/agent-bridge";
import { executeBatchCommit, executeGitAction } from "./server/git-actions"; // 改动原因：引入 Phase 2 单仓写操作与跨仓批量提交处理器；业务背景：接入服务端 RPC 路由；影响范围：index.server.ts
import { getFileDiff, getRepoChanges, getWorkspaceSummary } from "./server/git-engine";
import { resolveGitProjects } from "./server/git-exec"; // 复用 git-exec 轻探测与 30s TTL 缓存实现
import { MultiRepoWatcherRegistry } from "./server/git-watcher";
import { MultiRepoIndex, defaultMultiRepoIndex } from "./server/multi-repo-index";
import { // 引入 MRW-001 服务端项目浏览/探测/注册处理器及 Paseo API 类型
  browseDirectory, // 目录浏览处理函数
  probeGitRepo, // Git 仓库探测处理函数
  registerProject, // 本地项目 Fail-Closed 注册处理函数
  type ProjectBrowserPaseoApi, // 目标实例项目查询最小 API 类型
} from "./server/project-browser"; // 指向新增服务端模块
import {
  attachRepo,
  cleanupArchivedMultiRepo,
  createMultiRepoWorkspace,
  detachRepo,
  listBranches,
  listMultiRepoWorkspaces,
  preArchiveCheck,
  setBaseBranch, // 改动原因：引入 Phase 2 切换对比基准元数据处理器；业务背景：接入 multi_repo.set_base_branch；影响范围：index.server.ts
  setFileReviewed, // 改动原因：引入 Phase 2 文件已阅元数据处理器；业务背景：接入 multi_repo.set_file_reviewed；影响范围：index.server.ts
  type ProvisionerPaseoApi,
} from "./server/provisioner";

function extractSettings(
  state: PluginSettingsState<typeof MultiRepoSettingsSchema>,
): MultiRepoSettings {
  if (state.status !== "ready") return DEFAULT_MULTI_REPO_SETTINGS;
  const parsed = MultiRepoSettingsSchema.safeParse(state.values);
  return parsed.success ? parsed.data : DEFAULT_MULTI_REPO_SETTINGS;
}

/**
 * Paseo 服务端插件入口（Wave 1 + Wave 2）：
 * - Host 设置与 Provisioner 核心 RPC + 归档安全清理 Hook
 * - `MultiRepoIndex` 本地内存索引与 `agent.open.before` 角色判别/防提权桥接
 * - 多仓只读 Diff/Changes/Summary RPC 与基于真实 `gitDir` 的拓扑感知 Watcher 订阅
 */
export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(pluginSettings);
  const watcherRegistry = new MultiRepoWatcherRegistry();
  const multiRepoIndex: MultiRepoIndex = defaultMultiRepoIndex;
  let cachedSettings: MultiRepoSettings = DEFAULT_MULTI_REPO_SETTINGS;

  // 若宿主上下文携带 paseo 引用，启动时非阻塞预热内存索引
  const maybeStartupPaseo = (server as unknown as { paseo?: ProvisionerPaseoApi }).paseo;
  if (maybeStartupPaseo) {
    void multiRepoIndex.warmupInBackground(maybeStartupPaseo);
  }

  void settingsHandle
    .read()
    .then((state) => {
      cachedSettings = extractSettings(state);
    })
    .catch((err) => {
      console.warn("[paseo-multi-repo] 初始读取设置失败，使用默认配置:", err);
    });

  const unsubscribeSettings = settingsHandle.subscribe((state) => {
    cachedSettings = extractSettings(state);
  });

  async function readLatestSettings(): Promise<MultiRepoSettings> {
    try {
      const state = await settingsHandle.read();
      cachedSettings = extractSettings(state);
    } catch {
      // 读取异常时沿用最近一次有效缓存
    }
    return cachedSettings;
  }

  server.handle(listBranchesRpc, async (input) => {
    return listBranches(input.repoRoot);
  });

  server.handle(listMultiRepoWorkspacesRpc, async (input, { paseo }) => {
    return listMultiRepoWorkspaces(
      paseo as unknown as ProvisionerPaseoApi,
      input,
      multiRepoIndex,
    );
  });

  server.handle(createWorkspaceRpc, async (input, { paseo }) => {
    const settings = await readLatestSettings();
    return createMultiRepoWorkspace(
      paseo as unknown as ProvisionerPaseoApi,
      settings,
      input,
      multiRepoIndex,
    );
  });

  server.handle(attachRepoRpc, async (input, { paseo }) => {
    const settings = await readLatestSettings();
    return attachRepo(paseo as unknown as ProvisionerPaseoApi, input, {
      baseDir: settings.workspaceBaseDir,
      index: multiRepoIndex,
    });
  });

  server.handle(detachRepoRpc, async (input, { paseo }) => {
    const settings = await readLatestSettings();
    return detachRepo(paseo as unknown as ProvisionerPaseoApi, input, {
      baseDir: settings.workspaceBaseDir,
      index: multiRepoIndex,
    });
  });

  server.handle(preArchiveCheckRpc, async (input, { paseo }) => {
    const settings = await readLatestSettings();
    return preArchiveCheck(paseo as unknown as ProvisionerPaseoApi, input.workspaceId, {
      baseDir: settings.workspaceBaseDir,
    });
  });

  server.handle(getWorkspaceSummaryRpc, async (input, { paseo }) => {
    return getWorkspaceSummary(paseo as unknown as ProvisionerPaseoApi, input.workspaceId);
  });

  server.handle(getRepoChangesRpc, async (input, { paseo }) => {
    return getRepoChanges(paseo as unknown as ProvisionerPaseoApi, input.workspaceId, input.repoId);
  });

  server.handle(getFileDiffRpc, async (input, { paseo }) => {
    return getFileDiff(paseo as unknown as ProvisionerPaseoApi, input);
  });

  // 批量解析单仓工作区目录的真实 Git 仓库归属（带 30s TTL 缓存，非 git 返回 null）
  server.handle(resolveGitProjectsRpc, async (input) => {
    return resolveGitProjects(input.dirs);
  });

  // MRW-001：注册本地目录浏览 RPC，透传目标 daemon 的 paseo 引用以动态计算高频项目快捷根
  server.handle(browseDirectoryRpc, async (input, { paseo }) => { // 处理 multi_repo.browse_directory 请求
    return browseDirectory(input, { paseo: paseo as unknown as ProjectBrowserPaseoApi }); // 透传宿主 paseo 上下文
  }); // 结束 browseDirectoryRpc 接线

  // MRW-001：注册 Git 仓库探测 RPC，透传 paseo 引用比对已注册项目清单
  server.handle(probeGitRepoRpc, async (input, { paseo }) => { // 处理 multi_repo.probe_git_repo 请求
    return probeGitRepo(input, { paseo: paseo as unknown as ProjectBrowserPaseoApi }); // 透传宿主 paseo 上下文
  }); // 结束 probeGitRepoRpc 接线

  // MRW-001：注册本地 Git 项目注册 RPC，执行前置探测、幂等查重与显式 --home 注册
  server.handle(registerProjectRpc, async (input, { paseo }) => { // 处理 multi_repo.register_project 请求
    return registerProject(input, { paseo: paseo as unknown as ProjectBrowserPaseoApi }); // 透传宿主 paseo 上下文
  }); // 结束 registerProjectRpc 接线

  // MRP2-001：注册单仓 8 类 Git 写操作 RPC，透传 baseDir 供归属校验，成功或 Commit&Push 本地提交落盘后立即加急通知 Watcher
  server.handle(gitActionRpc, async (input, { paseo }) => { // 处理 multi_repo.git_action 请求
    const settings = await readLatestSettings(); // 改动原因：读取最新工作区根目录配置；业务背景：P1-01 供 executeGitAction 写前执行完整 verifyWorkspaceOwnership；影响范围：gitActionRpc
    const result = await executeGitAction(paseo as unknown as ProvisionerPaseoApi, input, { // 执行仓锁保护的单仓写操作
      baseDir: settings.workspaceBaseDir, // 透传受管工作区根目录用于归属边界校验
    }); // 结束单仓写操作调用
    if (result.ok || result.commit?.ok) { // 全成功或 Commit&Push 半成功（本地已提交）均触发加急广播
      watcherRegistry.notifyWorkspace(input.workspaceId); // 经 urgentRerun <300ms 刷新全部订阅端
    } // 结束写后通知判定
    return result; // 返回结构化写操作结果
  }); // 结束 gitActionRpc 接线

  // MRP2-001：注册跨仓批量提交 RPC，透传 baseDir 供写前归属校验，至少有 1 仓提交成功时触发工作区加急通知
  server.handle(batchCommitRpc, async (input, { paseo }) => { // 处理 multi_repo.batch_commit 请求
    const settings = await readLatestSettings(); // 改动原因：读取最新工作区根目录配置；业务背景：P1-01 供 executeBatchCommit 首仓写入前校验全部子仓归属；影响范围：batchCommitRpc
    const result = await executeBatchCommit(paseo as unknown as ProvisionerPaseoApi, input, { // 执行逐仓独立批量提交
      baseDir: settings.workspaceBaseDir, // 透传受管工作区根目录用于归属边界校验
    }); // 结束批量提交调用
    if (result.succeededCount > 0) { // 任一子仓提交成功即推送摘要与已阅回收状态
      watcherRegistry.notifyWorkspace(input.workspaceId); // 触发加急通知
    } // 结束成功仓通知判定
    return result; // 返回逐仓明细汇总
  }); // 结束 batchCommitRpc 接线

  // MRP2-001：注册切换对比基准分支 RPC，透传 baseDir 校验归属，仅实际变更时加急广播新 metaFingerprint
  server.handle(setBaseBranchRpc, async (input, { paseo }) => { // 处理 multi_repo.set_base_branch 请求
    const settings = await readLatestSettings(); // 改动原因：读取最新工作区根目录配置；业务背景：P1-01 供 setBaseBranch 写前校验宿主目录与根目录边界；影响范围：setBaseBranchRpc
    const result = await setBaseBranch(paseo as unknown as ProvisionerPaseoApi, input, { // 执行严格分支校验与双写
      baseDir: settings.workspaceBaseDir, // 透传受管工作区根目录
      index: multiRepoIndex, // 同步更新进程内多仓内存索引
    }); // 结束 setBaseBranch 执行
    if (result.changed) { // 仅非幂等实际变更时广播新 metaFingerprint
      watcherRegistry.notifyWorkspace(input.workspaceId); // 驱动双端即时刷新 Base 与 Commits
    } // 结束变更判定
    return result; // 返回切换结果与最新元数据
  }); // 结束 setBaseBranchRpc 接线

  // MRP2-001：注册文件已阅标记 RPC，透传 baseDir 校验归属，写后加急广播新 metaFingerprint 实现跨客户端同步
  server.handle(setFileReviewedRpc, async (input, { paseo }) => { // 处理 multi_repo.set_file_reviewed 请求
    const settings = await readLatestSettings(); // 改动原因：读取最新工作区根目录配置；业务背景：P1-01 供 setFileReviewed 写前校验工作区归属；影响范围：setFileReviewedRpc
    const result = await setFileReviewed(paseo as unknown as ProvisionerPaseoApi, input, { // 执行已阅哈希计算与双写
      baseDir: settings.workspaceBaseDir, // 透传受管工作区根目录
      index: multiRepoIndex, // 同步更新进程内多仓内存索引
    }); // 结束 setFileReviewed 执行
    watcherRegistry.notifyWorkspace(input.workspaceId); // 经 urgentRerun <300ms 同步全部订阅端已阅态
    return result; // 返回已阅状态与最新映射
  }); // 结束 setFileReviewedRpc 接线

  server.handle(watchSummarySubscription, (input, context) => {
    watcherRegistry.watchWorkspace(
      context.paseo as unknown as ProvisionerPaseoApi,
      input.workspaceId,
      context,
    );
  });

  const removeOpenBeforeHook = registerAgentBridge(server, multiRepoIndex);

  const removeCreateHook = server.addHook("workspace.create.after", async ({ workspace }, { paseo }) => {
    const parsed = MultiRepoMetaSchema.safeParse(workspace.metadata?.multiRepo);
    if (parsed.success) {
      multiRepoIndex.set(workspace.id, parsed.data);
    }
    void multiRepoIndex.warmupInBackground(paseo as unknown as ProvisionerPaseoApi);
  });

  const removeArchiveHook = server.addHook("workspace.archive.after", async (payload, { paseo }) => {
    try {
      const settings = await readLatestSettings();
      await cleanupArchivedMultiRepo(payload.workspace, {
        baseDir: settings.workspaceBaseDir,
        index: multiRepoIndex,
        paseo: paseo as unknown as ProvisionerPaseoApi,
      });
    } catch (err) {
      console.warn("[paseo-multi-repo] workspace.archive.after 清理失败:", err);
    }
  });

  return () => {
    watcherRegistry.disposeAll();
    removeOpenBeforeHook();
    removeCreateHook();
    removeArchiveHook();
    unsubscribeSettings();
    multiRepoIndex.clear();
  };
}
