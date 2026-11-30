import type { PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import {
  attachRepoRpc,
  browseDirectoryRpc, // 引入目录浏览独立 RPC 契约，供前端 AddProjectModal 浏览主机目录
  createWorkspaceRpc,
  detachRepoRpc,
  getFileDiffRpc,
  getRepoChangesRpc,
  getWorkspaceSummaryRpc,
  listBranchesRpc,
  listMultiRepoWorkspacesRpc,
  preArchiveCheckRpc,
  probeGitRepoRpc, // 引入 Git 仓库探测独立 RPC 契约，供前端防抖实时校验路径
  registerProjectRpc, // 引入本地 Git 项目注册独立 RPC 契约，供三处入口现场注册项目
  resolveGitProjectsRpc, // 注册服务端 git 归属项目批量解析只读 RPC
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
