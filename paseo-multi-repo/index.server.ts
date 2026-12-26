import type { PluginServerContext, PluginSettingsState, PluginTurnOutcome } from "@getpaseo/plugin/server";
import {
  aiCancelJobRpc, // 改动原因：引入 MRA-001 取消活跃 AI 任务独立 RPC 契约；业务背景：T2/T3 共用注册 multi_repo.ai_cancel_job；影响范围：index.server.ts
  aiPlanHydrateRpc, // 改动原因：引入 MRA-001 预览水合与门控重算独立 RPC 契约；业务背景：T2 注册 multi_repo.ai_plan_hydrate；影响范围：index.server.ts
  aiPlanWatchSubscription, // 改动原因：引入 MRA-001 AI 规划流独立订阅契约；业务背景：T2 注册 multi_repo.ai_plan_watch；影响范围：index.server.ts
  aiProvisionWatchSubscription, // 改动原因：引入 MRA-001 T3 落盘与 Lead 联动实时流独立订阅契约（CONTRACT-MRA001-03）；业务背景：挂载 multi_repo.ai_provision_watch；影响范围：index.server.ts
  aiResendLeadRpc, // 改动原因：引入 MRA-001 T3 分界点后幂等重发 Lead 首条消息独立 RPC 契约（CONTRACT-MRA001-05）；业务背景：挂载 multi_repo.ai_resend_lead；影响范围：index.server.ts
  attachRepoRpc,
  batchCommitRpc, // 改动原因：引入 Phase 2 跨仓批量提交独立 RPC 契约；业务背景：注册 multi_repo.batch_commit；影响范围：index.server.ts
  browseDirectoryRpc, // 引入目录浏览独立 RPC 契约，供前端 AddProjectModal 浏览主机目录
  createWorkspaceRpc,
  detachRepoRpc,
  dropPendingMemberRpc,
  getAssistantSummaryRpc, // 余光（paseo-yuguang）v1.1 个人助理只读摘要 RPC（fail-open）
  getExternalTaskFeedRpc,
  getExternalWatchBindingsRpc,
  getFileDiffRpc,
  getRepoChangesRpc,
  getRepoPrFeedbackRpc,
  getWorkspaceSummaryRpc,
  gitActionRpc, // 改动原因：引入 Phase 2 单仓 8 类 Git 写操作独立 RPC 契约；业务背景：注册 multi_repo.git_action；影响范围：index.server.ts
  inspectSingleWorkspaceArchiveRpc, // 改动原因：引入单仓 / linked worktree 归档只读预检独立 RPC 契约；业务背景：支撑单仓安全归档确认弹窗实时检查 Git 脏状态与会话数；影响范围：index.server.ts
  listBranchesRpc,
  listMultiRepoWorkspacesRpc,
  preArchiveCheckRpc,
  preDetachCheckRpc, // 改动原因：引入 MRS-001 移除成员前安全预检独立 RPC（CONTRACT-MRS001-03）；业务背景：T1 仅注册 preDetachCheckRpc 不提前注册 T2/T4 契约；影响范围：index.server.ts
  preUpgradeCheckRpc, // 改动原因：引入 MRS-001 单仓升级前只读权威预检独立 RPC（CONTRACT-MRS001-07）；业务背景：T4-A 注册 multi_repo.pre_upgrade_check；影响范围：index.server.ts
  probeGitRepoRpc, // 引入 Git 探测独立 RPC 契约，供前端防抖实时校验路径
  registerProjectRpc, // 引入本地 Git 项目注册独立 RPC 契约，供三处入口现场注册项目
  requestExternalTaskOpenRpc,
  resolveGitProjectsRpc, // 注册服务端 git 归属项目批量解析只读 RPC
  retryPendingMemberRpc,
  retryUpgradeHandoffRpc, // 改动原因：引入 MRS-001 升级 Handoff 幂等重试独立 RPC（CONTRACT-MRS001-05）；业务背景：T4-A 注册 multi_repo.retry_upgrade_handoff；影响范围：index.server.ts
  setBaseBranchRpc, // 改动原因：引入 Phase 2 切换对比基准独立 RPC 契约；业务背景：注册 multi_repo.set_base_branch；影响范围：index.server.ts
  setFileReviewedRpc, // 改动原因：引入 Phase 2 文件已阅标记独立 RPC 契约；业务背景：注册 multi_repo.set_file_reviewed；影响范围：index.server.ts
  upgradeToMultiRepoRpc, // 改动原因：引入 MRS-001 存量单仓升级多仓独立 RPC（CONTRACT-MRS001-05）；业务背景：T4-A 注册 multi_repo.upgrade_to_multi_repo；影响范围：index.server.ts
  watchExternalTaskFeedSubscription,
  watchSummarySubscription,
  watchTopologySubscription, // 改动原因：引入 MRS-001 全局轻量拓扑变更订阅契约（CONTRACT-MRS001-06）；业务背景：T2 注册零 FS Watcher 实时拓扑推送；影响范围：index.server.ts
  startAiSessionPlanningRpc, // MRA-002：秒建空多仓并启动只读规划会话 RPC
  getPlanningStateRpc, // MRA-002：查询规划阶段与后台建仓实时进度 RPC
  supplementPlanningRequirementRpc, // MRA-002：补充需求正文并重算纯外链阻断 RPC
  approveAndCommitPlanRpc, // MRA-002：确认提案并立即返回后台建仓 RPC
  assistantPlanWorkspaceRpc, // 常驻个人助理受限空多仓规划入口 RPC
  assistantQueryWorkspaceRpc, // 常驻个人助理受限只读查询入口 RPC
  assistantGetRepoStandardsRpc, // V2：常驻个人助理逐仓规范受控取回与核对 RPC
  assistantManageProjectRpc, // V2：常驻个人助理受控项目管理 RPC
  assistantRouteTaskRpc, // V2：常驻个人助理结构化四路路由 RPC
  assistantWatchEventsSubscription, // V2：常驻个人助理关键事件原生订阅流
  cancelBatchAttachRpc, // MRA-002：取消进行中后台建仓 RPC
  abandonEmptyWorkspaceRpc, // MRA-002：放弃未建仓空多仓工作区 RPC
  unlockPlanningSessionRpc, // 跳过拉仓并原子解锁当前规划会话 RPC
  retryPlanningSessionRpc, // MRA-002：重试失败的规划或开发 Lead 会话 RPC
  recommendExternalProjectRpc, // Task-First Wave 1：开工确认卡推荐外部项目只读 RPC
  watchPlanningProgressSubscription, // MRA-002：规划态与建仓进度实时订阅
} from "./shared/rpc";
import {
  createBotRpc,
  createBotSessionRpc,
  listBotsAndTeamsRpc,
  updateBotRpc,
} from "./shared/bots-teams";
import {
  BotsRpcClient,
  createPaseoBotSession,
} from "./server/bots-rpc-client";
import {
  createLocalBot,
  loadBotsAndTeamsSnapshot,
  updateBotEntry,
} from "./server/bots-teams-store";
import {
  DEFAULT_MULTI_REPO_SETTINGS,
  type MultiRepoMeta,
  MultiRepoMetaSchema,
  type MultiRepoSettings,
  MultiRepoSettingsSchema,
  type AssistantGetRepoStandardsInput,
  type AssistantManageProjectInput,
  type AssistantPlanWorkspaceInput,
  type AssistantQueryWorkspaceInput,
  type AssistantRouteCreatedVia,
  type StartAiSessionPlanningInput,
  pluginSettings,
} from "./shared/schema";
import { createCachedMcpReadonlyVerifier, registerAgentBridge } from "./server/agent-bridge"; // 改动原因：引入服务端实例级 MCP 只读核验器工厂（CR-P1-07）；业务背景：为生产 plan 模式提供受服务端控制、绑定实际 MCP 实例配置的只读能力核验正向来源；影响范围：index.server.ts
import { AiJobRegistry, isVerifiedEnforcedPermissionGateMode, runAiPlanJob } from "./server/ai-planner"; // 改动原因：引入服务端可信强制权限门控核验函数（CR-P0-01）；业务背景：确保 agent.open.before 与 ai-planner 共用可信 (providerId, modeId) 口径；影响范围：index.server.ts
import { // 改动原因：移除未使用的 AiProvisionerPaseoApi 强转导入（QA-P1-02）；业务背景：直接透传真实 context.paseo 消除双重类型断言；影响范围：index.server.ts
  LeadResendCache, // 分界点后 Lead 重发 10 分钟 TTL 缓存
  resendLeadInitialPrompt, // 分界点后幂等重发首条 Lead 消息处理器
  runAiProvisionJob, // ProvisionCommitPoint 三步解耦落盘编排入口
} from "./server/ai-provisioner"; // 指向 T3 新增服务端落盘编排模块
import {
  AiSessionPlanningRegistry,
  type AiSessionPlanningPaseoApi,
  abandonEmptyWorkspace,
  approveAndCommitPlan,
  cancelBatchAttach,
  getPlanningState,
  retryPlanningSession,
  startAiSessionPlanning,
  supplementPlanningRequirement,
  unlockPlanningSession,
  watchPlanningProgress,
} from "./server/ai-session-planning";
import {
  AssistantRouteRegistry,
  assistantGetRepoStandards,
  assistantManageProject,
  assistantPlanWorkspace,
  assistantQueryWorkspace,
  assistantRouteTask,
  watchAssistantEvents,
} from "./server/assistant-route";
import {
  appendEventToOutbox,
  computeDerivedProjectStage,
  defaultAssistantEventHub,
  evaluateAcceptanceReadiness,
  isV2ManagedAssistantWorkspace,
} from "./server/assistant-events";
import { deliverAndPersistAssistantEvent } from "./server/ai-session-planning";
import { AssistantSummaryClient } from "./server/assistant-summary-client";
import { ClaimBridgeError, startClaimBridge } from "./server/claim-bridge";
import {
  EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT,
  ExternalTaskFeedReader,
  type ExternalTaskFeedSnapshot,
} from "./server/external-task-feed-reader";
import { writeExternalTaskOpenRequest } from "./server/external-task-open-request-writer";
import { loadExternalWatchBindings } from "./server/external-watch-state";
import { recommendExternalProject } from "./server/external-kickoff-client";
import { executeBatchCommit, executeGitAction } from "./server/git-actions"; // 改动原因：引入 Phase 2 单仓写操作与跨仓批量提交处理器；业务背景：接入服务端 RPC 路由；影响范围：index.server.ts
import { getFileDiff, getRepoChanges, getWorkspaceSummary } from "./server/git-engine";
import { resolveGitProjects } from "./server/git-exec"; // 复用 git-exec 轻探测与 30s TTL 缓存实现
import { MultiRepoWatcherRegistry } from "./server/git-watcher";
import { redactSecrets } from "./server/handoff-bridge"; // 改动原因：引入统一凭据脱敏纯函数供升级/重试 RPC 边界异常兜底清洗（P1-05 F3）；业务背景：确保任意异常越过 RPC 出口绝不泄露 Bearer/token/api_key/cookie/password 原值；影响范围：index.server.ts
import { MultiRepoIndex, defaultMultiRepoIndex, subscribeWorkspaceTopologyEvents } from "./server/multi-repo-index"; // 改动原因：引入内存拓扑事件订阅入口供 watchTopologySubscription 消费；业务背景：CONTRACT-MRS001-06 零额外 FS Watcher；影响范围：index.server.ts
import { dropPendingMember, retryPendingMember } from "./server/pending-members";
import { getRepoPrFeedback } from "./server/pr-feedback";
import { hydrateWorkspacePlan } from "./server/plan-hydrator"; // 改动原因：移除未使用的 PlanHydratorPaseoApi 强转导入（QA-P0-01）；业务背景：直接透传真实 paseo 由编译器校验契约；影响范围：index.server.ts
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
  preDetachCheck, // 改动原因：引入移除成员前安全预检服务端处理器；业务背景：接线 multi_repo.pre_detach_check；影响范围：index.server.ts
  preUpgradeCheck, // 改动原因：引入原生单仓升级前只读权威预检服务端处理器；业务背景：接线 multi_repo.pre_upgrade_check；影响范围：index.server.ts
  retryUpgradeHandoff, // 改动原因：引入升级 Handoff 幂等重试服务端处理器；业务背景：接线 multi_repo.retry_upgrade_handoff；影响范围：index.server.ts
  setBaseBranch, // 改动原因：引入 Phase 2 切换对比基准元数据处理器；业务背景：接入 multi_repo.set_base_branch；影响范围：index.server.ts
  setFileReviewed, // 改动原因：引入 Phase 2 文件已阅元数据处理器；业务背景：接入 multi_repo.set_file_reviewed；影响范围：index.server.ts
  upgradeSingleWorkspaceToMultiRepo, // 改动原因：引入原生单仓升级多仓服务端处理器；业务背景：接线 multi_repo.upgrade_to_multi_repo；影响范围：index.server.ts
  type ProvisionerPaseoApi,
} from "./server/provisioner";
import { inspectSingleWorkspaceArchive } from "./server/single-workspace-archive"; // 改动原因：引入单仓 / linked worktree 归档只读预检处理器；业务背景：独立文件解耦多仓 provisioner.ts；影响范围：index.server.ts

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
  const aiJobRegistry = new AiJobRegistry(); // 改动原因：创建 MRA-001 活跃 AI 任务注册表（CONTRACT-MRA001-04）；业务背景：统一管理 ai_plan_watch 与 ai_provision_watch 取消、分界点前/后语义与插件卸载清理；影响范围：index.server.ts
  const planningRegistry = new AiSessionPlanningRegistry(); // 创建 MRA-002 空多仓会话规划与后台建仓任务注册表
  const assistantRouteRegistry = new AssistantRouteRegistry(); // 创建常驻个人助理多仓路由并发单飞去重注册表
  const assistantEventHub = defaultAssistantEventHub; // V2：与 provisioner/pending-members/agent-bridge 共用同一事件中心（R06），防止挂仓与订阅分流漏事件
  const leadResendCache = new LeadResendCache(); // 改动原因：创建 MRA-001 T3 分界点后 Lead 重发内存缓存（10 分钟 TTL，上限 50）；业务背景：支撑 ai_resend_lead 幂等重发与 dispose 统一清理；影响范围：index.server.ts
  const externalTaskFeedReader = new ExternalTaskFeedReader(); // Phase B2：定时（30s）安全只读加载外部任务源并维护内存缓存
  externalTaskFeedReader.start();
  const botsRpcClient = new BotsRpcClient();
  botsRpcClient.warmup(); // 启动阶段非阻塞预热本地 Daemon 长连接，避免侧栏 Bot `+` 首击冷启动
  const assistantSummaryClient = new AssistantSummaryClient();
  assistantSummaryClient.warmup(); // 启动阶段非阻塞预热本机余光（paseo-yuguang）只读摘要 RPC 连接
  const multiRepoIndex: MultiRepoIndex = defaultMultiRepoIndex;
  let cachedSettings: MultiRepoSettings = DEFAULT_MULTI_REPO_SETTINGS;

  // 若宿主上下文携带 paseo 引用，启动时非阻塞预热内存索引
  let latestPaseo: AiSessionPlanningPaseoApi | undefined = (
    server as unknown as { paseo?: AiSessionPlanningPaseoApi }
  ).paseo;
  let hasWarmedUp = false;
  const warmupOnce = (paseo: AiSessionPlanningPaseoApi) => {
    if (hasWarmedUp) return;
    if (typeof (paseo as { workspaces?: { list?: unknown } }).workspaces?.list !== "function") {
      return;
    }
    hasWarmedUp = true;
    void multiRepoIndex.warmupInBackground(paseo as unknown as ProvisionerPaseoApi);
  };
  const capturePaseo = (paseo: unknown) => {
    if (!paseo) return;
    latestPaseo = paseo as AiSessionPlanningPaseoApi;
    warmupOnce(latestPaseo);
  };
  if (latestPaseo) {
    warmupOnce(latestPaseo);
  }
  // Paseo 0.22 contribute(server) 不注入 server.paseo（且无 server.subscribe，全部订阅复用 server.handle 重载）；统一包装捕获回调 context.paseo
  const handleRpc = ((
    contract: Parameters<PluginServerContext["handle"]>[0],
    handler: (input: unknown, context: { paseo?: unknown }) => unknown,
  ) => {
    (
      server.handle as unknown as (
        c: unknown,
        h: (i: unknown, ctx: { paseo?: unknown }) => unknown,
      ) => void
    )(contract, (input, context) => {
      capturePaseo(context?.paseo);
      return handler(input, context);
    });
  }) as PluginServerContext["handle"];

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

  handleRpc(listBranchesRpc, async (input) => {
    return listBranches(input.repoRoot);
  });

  async function executeStartAiSessionPlanning(
    paseo: AiSessionPlanningPaseoApi,
    input: StartAiSessionPlanningInput,
  ) {
    try {
      if (
        input &&
        typeof input === "object" &&
        "assistantOrigin" in input &&
        (input as Record<string, unknown>).assistantOrigin !== undefined
      ) {
        throw new Error(
          "[ASSISTANT_ORIGIN_FORBIDDEN] 普通多仓规划 RPC 禁止传入 assistantOrigin，请改用个人助理专用入口 assistant_plan_workspace",
        );
      }
      const settings = await readLatestSettings();
      return await startAiSessionPlanning(paseo, settings, input, {
        registry: planningRegistry,
        index: multiRepoIndex,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "启动空多仓规划失败");
      throw new Error(redactSecrets(msg));
    }
  }

  async function executeAssistantPlanWorkspace(
    paseo: AiSessionPlanningPaseoApi,
    input: AssistantPlanWorkspaceInput,
    createdVia: AssistantRouteCreatedVia,
  ) {
    try {
      const settings = await readLatestSettings();
      return await assistantPlanWorkspace(paseo, settings, input, {
        planningRegistry,
        routeRegistry: assistantRouteRegistry,
        index: multiRepoIndex,
        assistantEventHub,
        createdVia,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "启动个人助理多仓规划失败");
      throw new Error(redactSecrets(msg));
    }
  }

  async function executeAssistantQueryWorkspace(
    paseo: AiSessionPlanningPaseoApi,
    input: AssistantQueryWorkspaceInput,
  ) {
    try {
      return await assistantQueryWorkspace(paseo, input, {
        planningRegistry,
        routeRegistry: assistantRouteRegistry,
        index: multiRepoIndex,
        assistantEventHub,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "查询个人助理多仓状态失败");
      throw new Error(redactSecrets(msg));
    }
  }

  async function executeAssistantGetRepoStandards(
    paseo: AiSessionPlanningPaseoApi,
    input: AssistantGetRepoStandardsInput,
  ) {
    try {
      return await assistantGetRepoStandards(paseo, input, {
        planningRegistry,
        routeRegistry: assistantRouteRegistry,
        index: multiRepoIndex,
        assistantEventHub,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "加载或核对逐仓规范失败");
      throw new Error(redactSecrets(msg));
    }
  }

  async function executeAssistantManageProject(
    paseo: AiSessionPlanningPaseoApi,
    input: AssistantManageProjectInput,
  ) {
    try {
      const settings = await readLatestSettings();
      return await assistantManageProject(paseo, settings, input, {
        planningRegistry,
        routeRegistry: assistantRouteRegistry,
        index: multiRepoIndex,
        assistantEventHub,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "执行项目管理操作失败");
      throw new Error(redactSecrets(msg));
    }
  }

  handleRpc(listMultiRepoWorkspacesRpc, async (input, { paseo }) => {
    return listMultiRepoWorkspaces(
      paseo as unknown as ProvisionerPaseoApi,
      input,
      multiRepoIndex,
    );
  });

  handleRpc(createWorkspaceRpc, async (input, { paseo }) => {
    const settings = await readLatestSettings();
    return createMultiRepoWorkspace(
      paseo as unknown as ProvisionerPaseoApi,
      settings,
      input,
      multiRepoIndex,
    );
  });

  handleRpc(attachRepoRpc, async (input, { paseo }) => { // 改动原因：接线支持同源去重与审计日志的 attachRepoRpc；业务背景：CONTRACT-MRS001-02；影响范围：index.server.ts
    const settings = await readLatestSettings();
    return attachRepo(paseo as unknown as ProvisionerPaseoApi, input, {
      baseDir: settings.workspaceBaseDir,
      index: multiRepoIndex,
      assistantEventHub,
      actor: { type: "human" }, // RPC 入口显式标记为人工操作来源
    });
  });

  handleRpc(preDetachCheckRpc, async (input, { paseo }) => { // 改动原因：注册 MRS-001 移除成员前安全预检 RPC（CONTRACT-MRS001-03）；业务背景：供 UI 预检双维度 Git 安全与活跃会话/终端；影响范围：index.server.ts
    return preDetachCheck(paseo as unknown as ProvisionerPaseoApi, input); // 执行只读安全预检
  }); // 结束 preDetachCheckRpc 接线

  handleRpc(detachRepoRpc, async (input, { paseo }) => { // 改动原因：接线支持锁内复验/强删别名/终端告警确认与冻结提交序的 detachRepoRpc；业务背景：CONTRACT-MRS001-04；影响范围：index.server.ts
    const settings = await readLatestSettings();
    return detachRepo(paseo as unknown as ProvisionerPaseoApi, input, {
      baseDir: settings.workspaceBaseDir,
      index: multiRepoIndex,
      assistantEventHub,
      actor: { type: "human" }, // RPC 入口显式标记为人工操作来源
    });
  });

  handleRpc(preArchiveCheckRpc, async (input, { paseo }) => {
    const settings = await readLatestSettings();
    return preArchiveCheck(paseo as unknown as ProvisionerPaseoApi, input.workspaceId, {
      baseDir: settings.workspaceBaseDir,
    });
  });

  // 改动原因：注册单仓 / linked worktree 归档只读预检 RPC；业务背景：直接透传真实宿主 paseo 由编译器校验契约，无双重类型断言；影响范围：index.server.ts
  handleRpc(inspectSingleWorkspaceArchiveRpc, async (input, { paseo }) => { // 处理 multi_repo.inspect_single_workspace_archive 请求
    return inspectSingleWorkspaceArchive(paseo, input.workspaceId); // 执行只读 Git 脏状态与活跃会话检查
  }); // 结束 inspectSingleWorkspaceArchiveRpc 接线

  // 改动原因：注册 MRS-001 存量原生单仓升级前只读权威预检 RPC（CONTRACT-MRS001-07）；业务背景：供 T4 升级向导实时读取脏状态/HEAD/建议分支/候选会话；影响范围：index.server.ts
  handleRpc(preUpgradeCheckRpc, async (input, { paseo }) => { // 处理 multi_repo.pre_upgrade_check 请求
    return preUpgradeCheck(paseo as unknown as ProvisionerPaseoApi, input); // 执行只读权威预检
  }); // 结束 preUpgradeCheckRpc 接线

  // 改动原因：注册 MRS-001 存量原生单仓升级多仓 RPC 并在 RPC 边界统一脱敏未捕获异常（CONTRACT-MRS001-05 / P1-05 F3）；业务背景：锁内复验并原子新建多仓后在独立容错边界执行 Handoff，且防止任意异常泄露凭据；影响范围：index.server.ts
  handleRpc(upgradeToMultiRepoRpc, async (input, { paseo }) => { // 处理 multi_repo.upgrade_to_multi_repo 请求
    try { // 在 RPC 边界统一捕获并脱敏异常
      const settings = await readLatestSettings(); // 读取最新工作区根目录配置
      return await upgradeSingleWorkspaceToMultiRepo( // 执行原生单仓升级多仓并显式 await 以便 catch 拦截异步拒绝
        paseo as unknown as ProvisionerPaseoApi, // 透传宿主 paseo 上下文
        settings, // 透传工作区配置
        input, // 透传升级参数
        { // 传入受管目录与多仓内存索引
          baseDir: settings.workspaceBaseDir, // 受管根目录
          index: multiRepoIndex, // 同步刷新内存拓扑索引
        }, // 结束选项
      ); // 结束调用
    } catch (err) { // 统一清洗越界 RPC 异常中的敏感凭据
      const msg = err instanceof Error ? err.message : String(err ?? "升级多仓工作区失败"); // 提取异常文本
      throw new Error(redactSecrets(msg)); // 脱敏后重新上抛并保留业务错误码前缀
    } // 结束 RPC 异常脱敏
  }); // 结束 upgradeToMultiRepoRpc 接线

  // 改动原因：注册 MRS-001 升级 Handoff 幂等重试 RPC 并在 RPC 边界统一脱敏未捕获异常（CONTRACT-MRS001-05 / P1-05 F3）；业务背景：锁内严格核验持久化源绑定并断点续传，同时封堵任意异常凭据泄露；影响范围：index.server.ts
  handleRpc(retryUpgradeHandoffRpc, async (input, { paseo }) => { // 处理 multi_repo.retry_upgrade_handoff 请求
    try { // 在 RPC 边界统一捕获并脱敏异常
      const settings = await readLatestSettings(); // 读取最新工作区根目录配置
      return await retryUpgradeHandoff(paseo as unknown as ProvisionerPaseoApi, input, { // 执行幂等重试并显式 await 以便 catch 拦截异步拒绝
        baseDir: settings.workspaceBaseDir, // 透传受管目录用于写前所有权校验
        index: multiRepoIndex, // 同步刷新内存拓扑索引
      }); // 结束调用
    } catch (err) { // 统一清洗越界 RPC 异常中的敏感凭据
      const msg = err instanceof Error ? err.message : String(err ?? "重试升级交接失败"); // 提取异常文本
      throw new Error(redactSecrets(msg)); // 脱敏后重新上抛并保留 [UPGRADE_SOURCE_MISMATCH] 等错误码前缀
    } // 结束 RPC 异常脱敏
  }); // 结束 retryUpgradeHandoffRpc 接线

  handleRpc(getWorkspaceSummaryRpc, async (input, { paseo }) => {
    return getWorkspaceSummary(paseo as unknown as ProvisionerPaseoApi, input.workspaceId);
  });

  handleRpc(getRepoChangesRpc, async (input, { paseo }) => {
    return getRepoChanges(paseo as unknown as ProvisionerPaseoApi, input.workspaceId, input.repoId);
  });

  handleRpc(getFileDiffRpc, async (input, { paseo }) => {
    return getFileDiff(paseo as unknown as ProvisionerPaseoApi, input);
  });

  // 批量解析单仓工作区目录的真实 Git 仓库归属（带 30s TTL 缓存，非 git 返回 null）
  handleRpc(resolveGitProjectsRpc, async (input) => {
    return resolveGitProjects(input.dirs);
  });

  // MRW-001：注册本地目录浏览 RPC，透传目标 daemon 的 paseo 引用以动态计算高频项目快捷根
  handleRpc(browseDirectoryRpc, async (input, { paseo }) => { // 处理 multi_repo.browse_directory 请求
    return browseDirectory(input, { paseo: paseo as unknown as ProjectBrowserPaseoApi }); // 透传宿主 paseo 上下文
  }); // 结束 browseDirectoryRpc 接线

  // MRW-001：注册 Git 仓库探测 RPC，透传 paseo 引用比对已注册项目清单
  handleRpc(probeGitRepoRpc, async (input, { paseo }) => { // 处理 multi_repo.probe_git_repo 请求
    return probeGitRepo(input, { paseo: paseo as unknown as ProjectBrowserPaseoApi }); // 透传宿主 paseo 上下文
  }); // 结束 probeGitRepoRpc 接线

  // MRW-001：注册本地 Git 项目注册 RPC，执行前置探测、幂等查重与显式 --home 注册
  handleRpc(registerProjectRpc, async (input, { paseo }) => { // 处理 multi_repo.register_project 请求
    return registerProject(input, { paseo: paseo as unknown as ProjectBrowserPaseoApi }); // 透传宿主 paseo 上下文
  }); // 结束 registerProjectRpc 接线

  // MRP2-001：注册单仓 8 类 Git 写操作 RPC，透传 baseDir 供归属校验，成功或 Commit&Push 本地提交落盘后立即加急通知 Watcher
  handleRpc(gitActionRpc, async (input, { paseo }) => { // 处理 multi_repo.git_action 请求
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
  handleRpc(batchCommitRpc, async (input, { paseo }) => { // 处理 multi_repo.batch_commit 请求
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
  handleRpc(setBaseBranchRpc, async (input, { paseo }) => { // 处理 multi_repo.set_base_branch 请求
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
  handleRpc(setFileReviewedRpc, async (input, { paseo }) => { // 处理 multi_repo.set_file_reviewed 请求
    const settings = await readLatestSettings(); // 改动原因：读取最新工作区根目录配置；业务背景：P1-01 供 setFileReviewed 写前校验工作区归属；影响范围：setFileReviewedRpc
    const result = await setFileReviewed(paseo as unknown as ProvisionerPaseoApi, input, { // 执行已阅哈希计算与双写
      baseDir: settings.workspaceBaseDir, // 透传受管工作区根目录
      index: multiRepoIndex, // 同步更新进程内多仓内存索引
    }); // 结束 setFileReviewed 执行
    watcherRegistry.notifyWorkspace(input.workspaceId); // 经 urgentRerun <300ms 同步全部订阅端已阅态
    return result; // 返回已阅状态与最新映射
  }); // 结束 setFileReviewedRpc 接线

  handleRpc(watchSummarySubscription, (input, context) => {
    watcherRegistry.watchWorkspace(
      context.paseo as unknown as ProvisionerPaseoApi,
      input.workspaceId,
      context,
    );
  });

  // 改动原因：注册 MRA-001 T2 AI 规划与水合实时流订阅（CONTRACT-MRA001-01 / QA-P0-01）；业务背景：消除 as unknown as 双重类型断言，直接透传真实 context.paseo 由 TypeScript 守护 SDK 契约；影响范围：index.server.ts
  handleRpc(aiPlanWatchSubscription, async (input, context) => { // 处理 multi_repo.ai_plan_watch 订阅
    const settings = await readLatestSettings(); // 读取最新插件设置（含 ai 配置与 repoSets）
    await runAiPlanJob(input, context, { // 启动受控只读 PlannerJob 并在推完终态后自然关流
      paseo: context.paseo, // 直接透传真实宿主 PaseoApi，杜绝绕开 SDK 字段类型检查
      settings, // 透传最新插件设置
      registry: aiJobRegistry, // 绑定任务注册表支持取消与单活跃互斥
    }); // 结束规划任务执行
  }); // 结束 aiPlanWatchSubscription 接线

  // 改动原因：注册 MRA-001 T2 确定性方案水合与门控重算只读 RPC（CONTRACT-MRA001-02）；业务背景：支撑预览页编辑后 250ms 防抖重新核验本地与远端分支冲突；影响范围：index.server.ts
  handleRpc(aiPlanHydrateRpc, async (input, { paseo }) => { // 处理 multi_repo.ai_plan_hydrate 请求
    const settings = await readLatestSettings(); // 读取最新插件设置（含 cloneBaseDir / localScanDirs / serviceCatalog）
    return hydrateWorkspacePlan(input.plan, input.autoCreate, { // 执行确定性水合预检并返回最新方案与门控
      paseo, // 改动原因：消除双重断言直接透传真实宿主 PaseoApi（QA-P0-01）；业务背景：确保 projects.list 字段受编译期校验；影响范围：index.server.ts
      settings, // 透传最新插件设置
    }); // 结束水合执行
  }); // 结束 aiPlanHydrateRpc 接线

  // 改动原因：注册 MRA-001 T2 幂等取消活跃 AI 任务独立 RPC（CONTRACT-MRA001-04）；业务背景：允许客户端在规划或落盘分界点前/后按 jobId 安全取消并接收精确状态反馈；影响范围：index.server.ts
  handleRpc(aiCancelJobRpc, async (input) => { // 处理 multi_repo.ai_cancel_job 请求
    return aiJobRegistry.cancel(input.jobId); // 按 jobId 幂等触发取消并返回 cancelling / post_commit_lead_only / not_found_or_finished
  }); // 结束 aiCancelJobRpc 接线

  // 改动原因：注册 MRA-001 T3 落盘编排与 Lead 联动实时流订阅（CONTRACT-MRA001-03 / QA-P1-02）；业务背景：消除 as unknown as 双重断言直接透传真实 context.paseo 校验 SDK 契约；影响范围：index.server.ts
  handleRpc(aiProvisionWatchSubscription, async (input, context) => { // 处理 multi_repo.ai_provision_watch 订阅
    const settings = await readLatestSettings(); // 读取最新插件设置（含 workspaceBaseDir 与 ai 配置）
    await runAiProvisionJob(input, context, { // 启动 ProvisionJob 并在推完唯一终态后自然关流
      paseo: context.paseo, // 直接透传真实宿主 PaseoApi，杜绝 provider/snapshot 字段错配
      settings, // 透传最新插件设置
      registry: aiJobRegistry, // 绑定统一任务注册表以保证分界点前/后取消与 dispose 一致性
      resendCache: leadResendCache, // 绑定 Lead 首条消息重发缓存
      index: multiRepoIndex, // 绑定多仓内存索引以便多仓建区后即时同步
    }); // 结束落盘编排执行
  }); // 结束 aiProvisionWatchSubscription 接线

  // 改动原因：注册 MRA-001 T3 分界点后单点幂等重发 Lead 首条消息 RPC（CONTRACT-MRA001-05 / QA-P1-02）；业务背景：直接透传真实 paseo 消除双重断言；影响范围：index.server.ts
  handleRpc(aiResendLeadRpc, async (input, { paseo }) => { // 处理 multi_repo.ai_resend_lead 请求
    return resendLeadInitialPrompt(input, { // 执行三元组校验与并发去重幂等重发
      paseo, // 直接透传真实宿主 PaseoApi（仅使用 agents.ref）
      resendCache: leadResendCache, // 传入重发缓存实例
    }); // 结束重发调用
  }); // 结束 aiResendLeadRpc 接线

  // 改动原因：注册 MRS-001 零 FS Watcher 全局拓扑变更订阅（CONTRACT-MRS001-06 / DEC-MRS001-03）；业务背景：供侧栏顶层单一订阅实时失效多仓查询缓存并在退订时即时释放 listener；影响范围：index.server.ts
  handleRpc(watchTopologySubscription, (_input, context) => { // 同步返回 void 保持订阅长连接直至 signal.abort
    const unsubscribe = subscribeWorkspaceTopologyEvents((event) => { // 仅订阅进程内 MultiRepoIndex 内存事件，零额外 FS Watcher
      if (context.signal.aborted) { // 订阅已取消时直接忽略残留事件
        return; // 终止推送
      } // 结束取消态判断
      void context.push(event).catch(() => {}); // 异步推送结构化 TopologyChangedEvent，单次断连异常不污染事件总线
    }); // 结束内存总线订阅
    if (context.signal.aborted) { // 注册瞬间已中止时立即清理防止 listener 泄漏
      unsubscribe(); // 立即释放 listener
      return; // 结束处理
    } // 结束即时中止保护
    context.signal.addEventListener("abort", unsubscribe, { once: true }); // 退订或断开时即时移除 listener 保证零泄漏
  }); // 结束 watchTopologySubscription 接线

  // MRA-002：注册 7 个空多仓会话规划与后台建仓 RPC + 1 个实时进度 Subscription
  handleRpc(startAiSessionPlanningRpc, async (input, { paseo }) => {
    return await executeStartAiSessionPlanning(paseo as unknown as AiSessionPlanningPaseoApi, input);
  });

  // 常驻个人助理受限多仓规划与只读查询 RPC（复用官方通道与 startAiSessionPlanning，强制来源隔离与幂等单飞）
  handleRpc(assistantPlanWorkspaceRpc, async (input, { paseo }) => {
    return await executeAssistantPlanWorkspace(
      paseo as unknown as AiSessionPlanningPaseoApi,
      input,
      "daemon-rpc",
    );
  });

  handleRpc(assistantRouteTaskRpc, async (input, { paseo }) => {
    try {
      const settings = await readLatestSettings();
      return await assistantRouteTask(
        paseo as unknown as AiSessionPlanningPaseoApi,
        settings,
        input,
        {
          planningRegistry,
          routeRegistry: assistantRouteRegistry,
          index: multiRepoIndex,
          assistantEventHub,
          createdVia: "daemon-rpc",
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "个人助理路由失败");
      throw new Error(redactSecrets(msg));
    }
  });

  handleRpc(assistantQueryWorkspaceRpc, async (input, { paseo }) => {
    return await executeAssistantQueryWorkspace(paseo as unknown as AiSessionPlanningPaseoApi, input);
  });

  handleRpc(assistantGetRepoStandardsRpc, async (input, { paseo }) => {
    return await executeAssistantGetRepoStandards(paseo as unknown as AiSessionPlanningPaseoApi, input);
  });

  handleRpc(assistantManageProjectRpc, async (input, { paseo }) => {
    return await executeAssistantManageProject(paseo as unknown as AiSessionPlanningPaseoApi, input);
  });

  handleRpc(assistantWatchEventsSubscription, async (input, context) => {
    // 遵循 @getpaseo/plugin 订阅契约：初始化/来源核验异常必须 reject 拒绝订阅（严禁吞错）；
    // 建立成功后挂起至 context.signal 中止，防止 Promise 提前 settle 导致宿主过早关闭订阅。
    await watchAssistantEvents(
      context.paseo as unknown as AiSessionPlanningPaseoApi,
      input,
      context,
      {
        planningRegistry,
        routeRegistry: assistantRouteRegistry,
        index: multiRepoIndex,
        assistantEventHub,
      },
    );
    if (context.signal.aborted) return;
    await new Promise<void>((resolve) => {
      context.signal.addEventListener("abort", () => resolve(), { once: true });
    });
  });

  handleRpc(getPlanningStateRpc, async (input, { paseo }) => {
    try {
      return await getPlanningState(paseo as unknown as AiSessionPlanningPaseoApi, input, {
        registry: planningRegistry,
        index: multiRepoIndex,
        assistantEventHub,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "查询规划状态失败");
      throw new Error(redactSecrets(msg));
    }
  });

  handleRpc(supplementPlanningRequirementRpc, async (input, { paseo }) => {
    try {
      return await supplementPlanningRequirement(paseo as unknown as AiSessionPlanningPaseoApi, input, {
        registry: planningRegistry,
        index: multiRepoIndex,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "补充需求说明失败");
      throw new Error(redactSecrets(msg));
    }
  });

  handleRpc(approveAndCommitPlanRpc, async (input, { paseo }) => {
    try {
      const settings = await readLatestSettings();
      return await approveAndCommitPlan(paseo as unknown as AiSessionPlanningPaseoApi, settings, input, {
        registry: planningRegistry,
        index: multiRepoIndex,
        notifications: server.notifications,
        assistantEventHub,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "提交后台建仓失败");
      throw new Error(redactSecrets(msg));
    }
  });

  handleRpc(cancelBatchAttachRpc, async (input, { paseo }) => {
    try {
      return await cancelBatchAttach(paseo as unknown as AiSessionPlanningPaseoApi, input, {
        registry: planningRegistry,
        index: multiRepoIndex,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "取消后台建仓失败");
      throw new Error(redactSecrets(msg));
    }
  });

  handleRpc(abandonEmptyWorkspaceRpc, async (input, { paseo }) => {
    try {
      const settings = await readLatestSettings();
      return await abandonEmptyWorkspace(paseo as unknown as AiSessionPlanningPaseoApi, settings, input, {
        registry: planningRegistry,
        index: multiRepoIndex,
        notifications: server.notifications,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "放弃空多仓失败");
      throw new Error(redactSecrets(msg));
    }
  });

  handleRpc(unlockPlanningSessionRpc, async (input, { paseo }) => {
    try {
      const settings = await readLatestSettings();
      return await unlockPlanningSession(paseo as unknown as AiSessionPlanningPaseoApi, settings, input, {
        registry: planningRegistry,
        index: multiRepoIndex,
        notifications: server.notifications,
        assistantEventHub,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "解锁规划会话失败");
      throw new Error(redactSecrets(msg));
    }
  });

  handleRpc(retryPlanningSessionRpc, async (input, { paseo }) => {
    try {
      const settings = await readLatestSettings();
      return await retryPlanningSession(paseo as unknown as AiSessionPlanningPaseoApi, settings, input, {
        registry: planningRegistry,
        index: multiRepoIndex,
        assistantEventHub,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "重试会话失败");
      throw new Error(redactSecrets(msg));
    }
  });

  // 余光（paseo-yuguang）v1.1 个人助理只读摘要 RPC（彻底 fail-open，严禁异常态伪造 0 待办）
  handleRpc(getAssistantSummaryRpc, async (input) => {
    try {
      return await assistantSummaryClient.getSummary(input);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "读取个人助理摘要失败");
      return {
        installState: "unavailable" as const,
        summary: null,
        reason: redactSecrets(msg).slice(0, 240) || "读取个人助理摘要失败",
      };
    }
  });

  // Task-First Wave 1：开工确认卡自动推荐外部项目（fail-open，异常时返回 available=false 不阻断开工）
  handleRpc(recommendExternalProjectRpc, async (input) => {
    try {
      return await recommendExternalProject(input);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "推荐外部项目失败");
      return {
        available: false,
        recommendedProjectAlias: null,
        confidence: "none" as const,
        matchedRepos: [],
        availableProjects: [],
        reason: redactSecrets(msg),
      };
    }
  });

  handleRpc(watchPlanningProgressSubscription, (input, context) => {
    void watchPlanningProgress(context.paseo as unknown as AiSessionPlanningPaseoApi, input, context, {
      registry: planningRegistry,
      index: multiRepoIndex,
    }).catch(() => {});
  });

  // Phase 2：注册单仓局部重试与占位移除 RPC
  handleRpc(retryPendingMemberRpc, async (input, { paseo }) => {
    try {
      const settings = await readLatestSettings();
      const result = await retryPendingMember(paseo as unknown as ProvisionerPaseoApi, input, {
        baseDir: settings.workspaceBaseDir,
        index: multiRepoIndex,
        assistantEventHub,
        actor: { type: "human" },
      });
      watcherRegistry.notifyWorkspace(input.workspaceId);
      return result;
    } catch (err) {
      if (input?.workspaceId) {
        watcherRegistry.notifyWorkspace(input.workspaceId);
      }
      const msg = err instanceof Error ? err.message : String(err ?? "重试成员挂回失败");
      throw new Error(redactSecrets(msg));
    }
  });

  handleRpc(dropPendingMemberRpc, async (input, { paseo }) => {
    try {
      const settings = await readLatestSettings();
      const result = await dropPendingMember(paseo as unknown as ProvisionerPaseoApi, input, {
        baseDir: settings.workspaceBaseDir,
        index: multiRepoIndex,
        actor: { type: "human" },
      });
      watcherRegistry.notifyWorkspace(input.workspaceId);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "移除占位成员失败");
      throw new Error(redactSecrets(msg));
    }
  });

  // Phase 3：注册按需拉取单仓 PR Checks & Review 评论反馈 RPC（无后台定时轮询）
  handleRpc(getRepoPrFeedbackRpc, async (input, { paseo }) => {
    return getRepoPrFeedback(paseo as unknown as ProvisionerPaseoApi, input);
  });

  // Bots 聚合读取与维护 RPC（直连 @oliexe/paseo-bots，缺失时回退本地目录，错误出口统一脱敏）
  handleRpc(listBotsAndTeamsRpc, async () => {
    try {
      return await loadBotsAndTeamsSnapshot();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "读取 Bots 快照失败");
      throw new Error(redactSecrets(msg));
    }
  });

  handleRpc(createBotRpc, async (input) => {
    try {
      return await createLocalBot(input);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "创建 Bot 失败");
      throw new Error(redactSecrets(msg));
    }
  });

  handleRpc(updateBotRpc, async (input) => {
    try {
      return await updateBotEntry(input);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "更新 Bot 配置失败");
      throw new Error(redactSecrets(msg));
    }
  });

  // 经 paseo-bots 统一闭环创建 Bot 会话（仅 4 类精确宿主不可用原文返回 fallback，其他异常一律返回脱敏 error）
  handleRpc(createBotSessionRpc, async (input) => {
    try {
      return await createPaseoBotSession(input, { client: botsRpcClient });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "新建 Bot 会话失败");
      return {
        status: "error" as const,
        errorCode: "RPC_ERROR",
        error: redactSecrets(msg).replace(/\s+/g, " ").trim() || "新建 Bot 会话失败",
      };
    }
  });

  // 只读投影 external-task-watch/*.json（fail-open，仅返回安全单号映射）
  handleRpc(getExternalWatchBindingsRpc, async () => {
    try {
      return await loadExternalWatchBindings();
    } catch {
      return { byWorkspaceId: {}, byAgentId: {} };
    }
  });

  // Phase B2：只读返回外部任务源最新缓存快照（fail-open，文件缺失或校验失败均返回空列表）
  handleRpc(getExternalTaskFeedRpc, async () => {
    try {
      return await externalTaskFeedReader.getSnapshot();
    } catch {
      return EMPTY_EXTERNAL_TASK_FEED_SNAPSHOT;
    }
  });

  // Phase B2：订阅外部任务源变更流（连接即推送当前快照，后续仅指纹变化时推送，退订自动清理）
  handleRpc(watchExternalTaskFeedSubscription, (_input, context) => {
    const pushSnapshot = (snapshot: ExternalTaskFeedSnapshot) => {
      if (context.signal.aborted) return;
      void context.push(snapshot).catch(() => {});
    };
    const unsubscribe = externalTaskFeedReader.subscribe(pushSnapshot);
    void externalTaskFeedReader.getSnapshot().then(pushSnapshot).catch(() => {});
    if (context.signal.aborted) {
      unsubscribe();
      return;
    }
    context.signal.addEventListener("abort", unsubscribe, { once: true });
  });

  // Phase B2：点击外部任务卡片后原子写入目标插件打开信箱（fail-open，错误脱敏不抛异常）
  handleRpc(requestExternalTaskOpenRpc, async (input) => {
    try {
      const result = await writeExternalTaskOpenRequest(input);
      if (result.ok) {
        return { ok: true, requestId: result.requestId };
      }
      return { ok: false, reason: result.reason, error: result.error };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? "写入外部任务打开请求失败");
      return {
        ok: false,
        reason: "write_failed",
        error: redactSecrets(msg),
      };
    }
  });

  const mcpReadonlyVerifier = createCachedMcpReadonlyVerifier(); // 改动原因：创建进程级带实例配置指纹缓存的 MCP 只读核验器（CR-P1-07）；业务背景：生产 plan 模式按实际 MCP Server 配置实时核验工具只读注解，无法证明者默认剥离；影响范围：index.server.ts
  const removeOpenBeforeHook = registerAgentBridge(server, multiRepoIndex, { // 改动原因：合并向 agent.open.before 透传 MRA-001 AI 只读核验器/门控核验器与 MRS-001 通知通道/最新配置读取器；业务背景：保证 Planner 只读隔离与 Lead T2/T3 受管操作及桌面通知同时生效；影响范围：index.server.ts
    getAiSettings: () => cachedSettings.ai, // 返回最新缓存的 AI 工作区配置
    verifyMcpServerReadonly: mcpReadonlyVerifier, // 绑定实际宿主 MCP Server 实例的只读能力核验正向来源
    verifyEnforcedPermissionGate: (providerId, modeId) => isVerifiedEnforcedPermissionGateMode(providerId, modeId), // 严格复核 (providerId, modeId) 强制权限拦截能力
    notifications: server.notifications, // 注入宿主通知通道
    readLatestSettings, // 注入最新工作区配置读取器
    planningRegistry, // 注入 MRA-002 会话规划注册表供 multi_repo_submit_plan 推送实时更新
    planningDeps: { assistantEventHub },
  }); // 结束 agent-bridge 注册

  type BoundExecutorHookTransition =
    | { readonly kind: "turn"; readonly turnId: string | null; readonly outcome: PluginTurnOutcome }
    | { readonly kind: "archived" };

  const syncBoundExecutorStatus = async (
    paseo: unknown,
    agent: { readonly id?: string; readonly workspaceId?: string | null },
    transition: BoundExecutorHookTransition,
  ) => {
    if (!agent?.id || !agent?.workspaceId) return;
    const cached = multiRepoIndex.get(agent.workspaceId);
    if (cached && (!isV2ManagedAssistantWorkspace(cached) || !cached.projectState)) return;
    if (cached && !cached.projectState?.members.some((m) => m.executor?.agentId === agent.id)) return;

    const { persistWorkspaceMetaWithRollback, readWorkspaceMultiRepoMeta, withWorkspaceLock } = await import(
      "./server/provisioner"
    );
    const typedPaseo = paseo as unknown as AiSessionPlanningPaseoApi;
    let evtToDeliver: ReturnType<typeof appendEventToOutbox>["event"] | undefined;
    const updatedMeta = await withWorkspaceLock(agent.workspaceId, async () => {
      let handle: Awaited<ReturnType<typeof readWorkspaceMultiRepoMeta>>["handle"];
      let meta: MultiRepoMeta;
      try {
        ({ handle, meta } = await readWorkspaceMultiRepoMeta(typedPaseo, agent.workspaceId!, {
          strictRefresh: true,
        }));
      } catch {
        // 非多仓工作区或已归档删除时静默退出，不影响普通单仓生命周期
        return null;
      }
      if (!isV2ManagedAssistantWorkspace(meta) || !meta.projectState) return null;
      const matched = meta.projectState.members.find((m) => m.executor?.agentId === agent.id);
      if (!matched || !matched.executor) return null;

      let nextStatus: "completed" | "failed" | "stopped";
      let outcomeKind: "completed" | "failed" | "canceled" | "archived";
      let executorSummary: string;
      let executorLastError: string | undefined;
      let eventSummary: string;
      const eventPayload: Record<string, unknown> = {
        repoAlias: matched.alias,
        agentId: agent.id,
      };
      let dedupSuffix: string;

      if (transition.kind === "archived") {
        if (matched.executor.status === "stopped" && matched.executor.summary === "会话已归档停止") {
          return null;
        }
        nextStatus = "stopped";
        outcomeKind = "archived";
        executorSummary = "会话已归档停止";
        executorLastError = matched.executor.lastError;
        eventSummary = `子仓 ${matched.alias} 执行者 (${agent.id}) 已归档停止`;
        dedupSuffix = `archived:${meta.projectState.revision + 1}`;
      } else {
        const { outcome, turnId } = transition;
        if (turnId) eventPayload.turnId = turnId;
        if (outcome.kind === "completed") {
          nextStatus = "completed";
          outcomeKind = "completed";
          executorSummary = "回合结束（未自动验收）";
          executorLastError = undefined;
          eventSummary = `子仓 ${matched.alias} 执行者 (${agent.id}) 已结束回合（未自动验收）`;
          dedupSuffix = `completed:${turnId ?? meta.projectState.revision + 1}`;
        } else if (outcome.kind === "failed") {
          nextStatus = "failed";
          outcomeKind = "failed";
          const cleanErrMsg = redactSecrets(outcome.error?.message || "执行回合失败").replace(/\s+/g, " ").trim().slice(0, 420);
          const cleanErrCode =
            typeof outcome.error?.code === "string" && outcome.error.code.trim()
              ? redactSecrets(outcome.error.code.trim()).slice(0, 80)
              : undefined;
          executorLastError = (cleanErrCode ? `[${cleanErrCode}] ${cleanErrMsg}` : cleanErrMsg).slice(0, 500);
          executorSummary = `回合失败：${executorLastError}`.slice(0, 500);
          eventSummary = `子仓 ${matched.alias} 执行者 (${agent.id}) 回合失败：${executorLastError.slice(0, 200)}`;
          eventPayload.errorMessage = cleanErrMsg;
          if (cleanErrCode) eventPayload.errorCode = cleanErrCode;
          dedupSuffix = `failed:${turnId ?? meta.projectState.revision + 1}`;
        } else {
          nextStatus = "stopped";
          outcomeKind = "canceled";
          const cleanReason = redactSecrets(outcome.reason || "回合已取消").replace(/\s+/g, " ").trim().slice(0, 400);
          executorSummary = `回合已取消：${cleanReason}`.slice(0, 500);
          executorLastError = undefined;
          eventSummary = `子仓 ${matched.alias} 执行者 (${agent.id}) 回合已取消：${cleanReason.slice(0, 200)}`;
          eventPayload.cancelReason = cleanReason;
          dedupSuffix = `canceled:${turnId ?? meta.projectState.revision + 1}`;
        }
      }

      eventPayload.status = nextStatus;
      eventPayload.outcomeKind = outcomeKind;

      const nowIso = new Date().toISOString();
      const members = meta.projectState.members.map((m) =>
        m.executor && m.executor.agentId === agent.id
          ? {
              ...m,
              executor: {
                ...m.executor,
                status: nextStatus,
                summary: executorSummary,
                ...(executorLastError ? { lastError: executorLastError } : { lastError: undefined }),
                updatedAt: nowIso,
              },
              updatedAt: nowIso,
            }
          : m,
      );
      let nextStateDraft = {
        ...meta.projectState,
        revision: meta.projectState.revision + 1,
        members,
        updatedAt: nowIso,
      };
      if (
        nextStateDraft.acceptanceStatus === "verified" &&
        !evaluateAcceptanceReadiness(meta, nextStateDraft).ok
      ) {
        nextStateDraft = {
          ...nextStateDraft,
          acceptanceStatus: "unverified",
        };
      }
      const nextState = {
        ...nextStateDraft,
        stage: computeDerivedProjectStage(meta, nextStateDraft),
      };
      const withState = { ...meta, projectState: nextState };
      const appended = appendEventToOutbox(
        withState,
        {
          dedupKey: `executor_hook:${agent.workspaceId}:${agent.id}:${dedupSuffix}`,
          kind: "executor_updated",
          workspaceId: agent.workspaceId!,
          summary: eventSummary,
          payload: eventPayload,
        },
        nowIso,
      );
      if (!appended.duplicate) evtToDeliver = appended.event;
      const nextMeta = { ...withState, assistantEvents: appended.outbox };
      await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, `agentHook:${outcomeKind}`);
      multiRepoIndex.set(agent.workspaceId!, nextMeta);
      return nextMeta;
    });
    if (updatedMeta && evtToDeliver) {
      await deliverAndPersistAssistantEvent(typedPaseo, agent.workspaceId, updatedMeta, evtToDeliver, {
        assistantEventHub,
        index: multiRepoIndex,
      });
    }
  };

  const removeTurnAfterHook = server.addHook("agent.turn.after", async (payload, { paseo }) => {
    capturePaseo(paseo);
    try {
      await syncBoundExecutorStatus(paseo, payload.agent, {
        kind: "turn",
        turnId: payload.turnId ?? null,
        outcome: payload.outcome,
      });
    } catch (err) {
      console.warn(
        "[paseo-multi-repo] agent.turn.after 同步执行者状态失败:",
        redactSecrets(err instanceof Error ? err.message : String(err)),
      );
    }
  });

  const removeAgentArchiveHook = server.addHook("agent.archive.after", async (payload, { paseo }) => {
    capturePaseo(paseo);
    try {
      await syncBoundExecutorStatus(paseo, payload.agent, { kind: "archived" });
    } catch (err) {
      console.warn(
        "[paseo-multi-repo] agent.archive.after 同步执行者归档状态失败:",
        redactSecrets(err instanceof Error ? err.message : String(err)),
      );
    }
  });

  const removeCaptureOpenHook = server.addHook("agent.open.before", async (_payload, { paseo }) => {
    capturePaseo(paseo);
  });

  const removeCaptureTurnHook = server.addHook("agent.turn.before", async (_payload, { paseo }) => {
    capturePaseo(paseo);
  });

  const removeCreateHook = server.addHook("workspace.create.after", async ({ workspace }, { paseo }) => {
    capturePaseo(paseo);
    const parsed = MultiRepoMetaSchema.safeParse(workspace.metadata?.multiRepo);
    if (parsed.success) {
      multiRepoIndex.set(workspace.id, parsed.data);
    }
    void multiRepoIndex.warmupInBackground(paseo as unknown as ProvisionerPaseoApi);
  });

  const removeArchiveHook = server.addHook("workspace.archive.after", async (payload, { paseo }) => {
    capturePaseo(paseo);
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

  // 挂载跨插件免宿主升级原子文件信箱桥接消费端（复用与 RPC 完全一致的执行函数；路径异常自动降级不阻断插件启动）
  const claimBridge = startClaimBridge({
    execute: async (input) => {
      if (!latestPaseo) {
        throw new ClaimBridgeError(
          "PASEO_NOT_READY",
          "多仓插件尚未获取宿主 Paseo 上下文，请先打开多仓面板或任意会话后重试",
        );
      }
      return await executeStartAiSessionPlanning(latestPaseo, input);
    },
    executeAssistantPlan: async (input) => {
      if (!latestPaseo) {
        throw new ClaimBridgeError(
          "PASEO_NOT_READY",
          "多仓插件尚未获取宿主 Paseo 上下文，请先打开多仓面板或任意会话后重试",
        );
      }
      return await executeAssistantPlanWorkspace(latestPaseo, input, "claim-bridge");
    },
    executeAssistantQuery: async (input) => {
      if (!latestPaseo) {
        throw new ClaimBridgeError(
          "PASEO_NOT_READY",
          "多仓插件尚未获取宿主 Paseo 上下文，请先打开多仓面板或任意会话后重试",
        );
      }
      return await executeAssistantQueryWorkspace(latestPaseo, input);
    },
    executeAssistantStandards: async (input) => {
      if (!latestPaseo) {
        throw new ClaimBridgeError(
          "PASEO_NOT_READY",
          "多仓插件尚未获取宿主 Paseo 上下文，请先打开多仓面板或任意会话后重试",
        );
      }
      return await executeAssistantGetRepoStandards(latestPaseo, input);
    },
    executeAssistantManage: async (input) => {
      if (!latestPaseo) {
        throw new ClaimBridgeError(
          "PASEO_NOT_READY",
          "多仓插件尚未获取宿主 Paseo 上下文，请先打开多仓面板或任意会话后重试",
        );
      }
      return await executeAssistantManageProject(latestPaseo, input);
    },
  });

  return () => {
    externalTaskFeedReader.stop();
    assistantSummaryClient.dispose();
    botsRpcClient.dispose();
    claimBridge.stop();
    assistantRouteRegistry.disposeAll();
    assistantEventHub.disposeAll();
    removeTurnAfterHook();
    removeAgentArchiveHook();
    removeCaptureTurnHook();
    removeCaptureOpenHook();
    planningRegistry.disposeAll(); // 插件卸载时中止 MRA-002 活跃后台建仓任务并释放订阅监听器
    aiJobRegistry.disposeAll(); // 改动原因：插件卸载时中止所有活跃 AI 规划与落盘任务并触发回收；业务背景：MRA-001 T2/T3 资源防泄漏；影响范围：index.server.ts
    leadResendCache.clear(); // 改动原因：插件卸载时清空分界点后 Lead 重发内存缓存；业务背景：MRA-001 T3 避免跨生命周期残留提示词缓存；影响范围：index.server.ts
    watcherRegistry.disposeAll();
    removeOpenBeforeHook();
    removeCreateHook();
    removeArchiveHook();
    unsubscribeSettings();
    multiRepoIndex.clear();
  };
}
