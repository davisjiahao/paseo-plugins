import { spawn } from "node:child_process"; // 改动原因：引入无 shell 子进程启动能力（CR-P1-07）；业务背景：用于按实际 stdio MCP Server 配置执行只读工具清单探针；影响范围：server/agent-bridge.ts
import crypto from "node:crypto"; // 改动原因：同时引入哈希与 randomUUID（CR-P1-07 / DEC-MRS001-03）；业务背景：用于 MCP 实例缓存指纹生成及通知去重 nonce key；影响范围：server/agent-bridge.ts
import fs from "node:fs/promises";
import path from "node:path";
import type { PaseoAgentCreateOptions, PaseoApi } from "@getpaseo/client";
import {
  type AgentToolContext,
  type AgentToolDefinition,
  defineAgentTool,
  type PluginHookAgent,
  type PluginNotifications, // 改动原因：引入通知通道接口类型供 T2/T3 提交后非致命发送通知；业务背景：DEC-MRS001-03；影响范围：server/agent-bridge.ts
  type PluginServerContext,
  type PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  type AiWorkspaceSettings, // 改动原因：引入 AiWorkspaceSettings 类型；业务背景：MRA-001 T2 读取 readonlyMcpServers 白名单供 ai-planner 过滤外部 MCP；影响范围：server/agent-bridge.ts
  type AssistantProjectEvent,
  type AssistantProjectState,
  DEFAULT_MULTI_REPO_SETTINGS, // 改动原因：缺省配置回退值用于取 workspaceBaseDir；业务背景：T2/T3 调用 attachRepo/detachRepo 归属校验；影响范围：server/agent-bridge.ts
  isSafeBranchName, // 改动原因：校验自动生成特性分支名合法性；业务背景：CONTRACT-MRS001-T2 分支对齐与避冲突后缀；影响范围：server/agent-bridge.ts
  isSafePathSegment, // 改动原因：校验自动推导子仓别名路径安全；业务背景：CONTRACT-MRS001-T2 自动别名生成；影响范围：server/agent-bridge.ts
  type MultiRepoMeta,
  MultiRepoMetaSchema,
  type MultiRepoSettings, // 改动原因：引入宿主配置类型以透传 readLatestSettings；业务背景：IMP-MRS001-03；影响范围：server/agent-bridge.ts
  PlanQueriedToolsSchema,
  PlanSourceSchema,
  type PreDetachCheckOutput, // 改动原因：引入移除预检结构化详情类型透出至 T3 拒绝响应；业务背景：CONTRACT-MRS001-T3；影响范围：server/agent-bridge.ts
  ReleaseOrderSchema,
  type RepoBinding,
  type RepoExecutorState,
  RepoRoleSchema,
  RepoServiceMetaSchema,
  resolveWorkspacePlanningPhase, // 迁移规划/Lead 交接会话指针时同步发射最新阶段事件
  SafeAliasSchema, // 改动原因：T2/T3 别名入参复用共享安全别名 Schema；业务背景：CONTRACT-MRS001-T2/T3；影响范围：server/agent-bridge.ts
  SafeBranchNameSchema, // 改动原因：T2 分支入参复用共享安全分支 Schema；业务背景：CONTRACT-MRS001-T2；影响范围：server/agent-bridge.ts
} from "../shared/schema";
import {
  type AiSessionPlanningDeps,
  type AiSessionPlanningPaseoApi,
  type AiSessionPlanningRegistry,
  archiveAgentWithConfirmation,
  buildFlatAssistantRouteMetadata,
  defaultAiSessionPlanningRegistry,
  deliverAndPersistAssistantEvent,
  isLeadInitialSendUnknownError,
  sendInitialWithQueueBehavior,
  submitPlanningProposal,
} from "./ai-session-planning";
import {
  appendEventToOutbox,
  computeDerivedProjectStage,
  computeDevAuthorizationScopeDigest,
  defaultAssistantEventHub,
  evaluateAcceptanceReadiness,
  isV2ManagedAssistantWorkspace,
  resolveAssistantLedMode,
  syncProjectStateWithRepos,
} from "./assistant-events";
import { isPathInside, mapWithConcurrency, runGit } from "./git-exec"; // 改动原因：复用 mapWithConcurrency（并发 <=4）与 runGit 探测默认分支/common-dir；业务背景：CONTRACT-MRS001-T1/T2；影响范围：server/agent-bridge.ts
import { getRepoChanges, getWorkspaceSummary } from "./git-engine";
import { MultiRepoIndex, defaultMultiRepoIndex } from "./multi-repo-index";
import {
  attachRepo, // 改动原因：复用 T1 锁内同源去重与审计落盘的 attachRepo 处理器；业务背景：CONTRACT-MRS001-T2；影响范围：server/agent-bridge.ts
  detachRepo, // 改动原因：复用 T1 全护栏与冻结提交序的 detachRepo 处理器；业务背景：CONTRACT-MRS001-T3；影响范围：server/agent-bridge.ts
  listBranches, // 改动原因：T1 includeBranches=true 复用权威分支列表枚举；业务背景：CONTRACT-MRS001-T1；影响范围：server/agent-bridge.ts
  MULTI_REPO_META_FILENAME,
  preDetachCheck, // 改动原因：T3 卸载被拒时返回结构化 PreDetachCheckOutput details；业务背景：CONTRACT-MRS001-T3；影响范围：server/agent-bridge.ts
  type ProvisionerPaseoApi,
  type ProvisionerProjectListEntry, // 改动原因：引入已注册项目清单项类型；业务背景：CONTRACT-MRS001-T1/T2；影响范围：server/agent-bridge.ts
  readWorkspaceMultiRepoMeta,
} from "./provisioner";
import { hasVerifiableRepoStandards, loadRepoStandardsForMember } from "./repo-standards";
import { sanitizeSecrets } from "./secret-sanitizer"; // 改动原因：引入统一脱敏器（CR-P1-07）；业务背景：对 MCP 只读探针错误原因脱敏避免头/环境变量凭据外泄；影响范围：server/agent-bridge.ts
import { persistWorkspaceMetaWithRollback, withWorkspaceLock } from "./workspace-meta-persistence"; // 交接后继迁移 planningSession/devLeadSession 指针时复用工作区互斥锁与原子双写

const MULTI_REPO_TOOL_NAMES = new Set([
  "multi_repo_list",
  "multi_repo_git_status",
  "multi_repo_spawn_service_agent",
  "multi_repo_open_terminal",
  "multi_repo_list_projects", // 改动原因：将 T1 纳入受管多仓工具名集合确保 Worker 剥离历史预载工具（DEC-MRS001-02）；业务背景：TC-MRS001-09；影响范围：MULTI_REPO_TOOL_NAMES
  "multi_repo_attach_service", // 改动原因：将 T2 纳入受管多仓工具名集合确保 Worker 剥离历史预载工具（DEC-MRS001-02）；业务背景：TC-MRS001-09；影响范围：MULTI_REPO_TOOL_NAMES
  "multi_repo_detach_service", // 改动原因：将 T3 纳入受管多仓工具名集合确保 Worker 剥离历史预载工具（DEC-MRS001-02）；业务背景：TC-MRS001-09；影响范围：MULTI_REPO_TOOL_NAMES
  "multi_repo_submit_plan", // 改动原因：纳入 MRA-002 只读规划提案提交工具，确保普通 Lead/Worker 不误继承；影响范围：MULTI_REPO_TOOL_NAMES
]);

const PROJECT_PROBE_CONCURRENCY = 4; // 改动原因：冻结 T1 项目默认分支探测最大并发上限为 4（CONTRACT-MRS001-T1）；业务背景：TC-MRS001-10 防多项目并发打满子进程；影响范围：multi_repo_list_projects
const MAX_NOTIFICATION_DATA_BYTES = 1024; // 改动原因：冻结桌面通知 data 载荷 UTF-8 字节上限 1024B（DEC-MRS001-03）；业务背景：TC-MRS001-24 对齐 Paseo 协议约束；影响范围：sendLifecycleNotification
const RESERVED_AGENT_ALIASES = new Set([".multi-repo.json", "agents.md", "claude.md", ".git"]); // 改动原因：自动推导子仓别名时避开聚合根受管保留文件名；业务背景：防止 T2 自动别名撞车受管根文件；影响范围：suggestAgentRepoAlias

/**
 * 改动原因：定义 agent-bridge 可选外部依赖（通知通道与最新配置读取器）；业务背景：由 index.server.ts 注入且保持旧测试无参调用向后兼容（IMP-MRS001-03）；影响范围：createAgentOpenBeforeHandler / registerAgentBridge。
 */
interface SessionLinkMigrationState {
  readonly inFlight: Map<string, Promise<void>>;
  readonly completed: Set<string>;
}

function createSessionLinkMigrationState(): SessionLinkMigrationState {
  return { inFlight: new Map(), completed: new Set() };
}

/** 进程内 project_led 旧派工工具的按 (workspaceId, repoId) 单飞占位集合，防并发创建多名执行者（R04）。 */
const inFlightProjectLedSpawns = new Set<string>();

export interface AgentBridgeOptions { // 导出桥接可选项供服务端入口与测试注入
  notifications?: PluginNotifications; // 宿主通知发送接口（缺省时降级仅返回 notice）
  readLatestSettings?: () => Promise<MultiRepoSettings>; // 读取最新 Host 配置（缺省回退 DEFAULT_MULTI_REPO_SETTINGS）
  planningRegistry?: AiSessionPlanningRegistry; // MRA-002 会话规划内存注册表
  planningDeps?: AiSessionPlanningDeps; // MRA-002 会话规划可选测试 DI 依赖
  projectsMemoryRootDir?: string; // 可选隔离测试覆盖项目记忆根目录
  /** @internal 仅限 createAgentOpenBeforeHandler 与 createMultiRepoTools 共享会话迁移幂等去重状态。 */
  migrationState?: SessionLinkMigrationState;
} // 结束 AgentBridgeOptions 定义

const HANDOFF_FROM_AGENT_LABEL = "context-handoff.from-agent";
const MIGRATE_SESSION_LINK_TIMEOUT_MS = 1000;
const MAX_MIGRATED_LINK_CACHE_SIZE = 256;

function getAgentLabels(agent: PluginHookAgent | PluginSessionOpenRequest): Readonly<Record<string, unknown>> | undefined {
  if (!("labels" in agent)) return undefined;
  const raw = (agent as { labels?: unknown }).labels;
  return raw && typeof raw === "object" ? (raw as Readonly<Record<string, unknown>>) : undefined;
}

/**
 * 权威判定当前会话是否为已通过 `unlockPlanningSession` 解锁的规划会话（含 `context-handoff` 继承后继）。
 * 即使宿主不支持清理旧 `labels`（如 `@getpaseo/client@0.18.1`）导致 `planning-readonly` 标签残留，
 * 只要 Meta 已处于 `ready` + `planningSession.status === "unlocked"`，必须放行避免误锁。
 */
function isUnlockedPlanningSessionAgent(
  agentId: string,
  labels: Readonly<Record<string, unknown>> | undefined,
  meta?: MultiRepoMeta | null,
): boolean {
  if (!meta) return false;
  if (resolveWorkspacePlanningPhase(meta) !== "ready") return false;
  if (meta.planningSession?.status !== "unlocked") return false;
  const unlockedAgentId = meta.planningSession.agentId;
  const fromAgentId = getStringField(labels, HANDOFF_FROM_AGENT_LABEL);
  if (unlockedAgentId && (agentId === unlockedAgentId || fromAgentId === unlockedAgentId)) return true;
  const devLeadId = meta.devLeadSession?.agentId;
  if (devLeadId && (agentId === devLeadId || fromAgentId === devLeadId)) return true;
  return false;
}

/**
 * 判别当前 Agent 是否为 MRA-002 空多仓只读规划会话（`planning-readonly`）。
 * 用于在写工具 `execute` 入口硬拦截禁止越权修改代码、建终端或增删服务。
 * 同步覆盖 `context-handoff` 新建后继场景（`labels["context-handoff.from-agent"] === meta.planningSession.agentId`）；
 * 当工作区已进入 `ready` 且 `planningSession.status === "unlocked"` 时权威返回 `false`。
 */
function isPlanningReadonlyAgent(agent: PluginHookAgent, meta?: MultiRepoMeta | null): boolean {
  const labels = getAgentLabels(agent);
  if (isUnlockedPlanningSessionAgent(agent.id, labels, meta)) return false;
  const metaRole = getStringField(agent.metadata, "multiRepoRole");
  if (metaRole === "planning-readonly") return true;
  const labelRole =
    getStringField(labels, "multiRepo.role") ?? getStringField(labels, "paseo.multi-repo.role");
  if (labelRole === "planning-readonly") return true;
  const activePlanningAgentId =
    meta?.planningSession?.agentId &&
    meta.planningSession.status !== "archived" &&
    meta.planningSession.status !== "unlocked"
      ? meta.planningSession.agentId
      : null;
  if (activePlanningAgentId) {
    if (activePlanningAgentId === agent.id) return true;
    // new-session 交接后继仍锁在只读规划门控内，避免因角色标记缺失绕过写工具拦截
    const fromAgentId = getStringField(labels, HANDOFF_FROM_AGENT_LABEL);
    if (fromAgentId === activePlanningAgentId) return true;
  }
  return false;
}

type SessionLinkMigrationTarget = "planning" | "devLead";

function needsHandoffSessionLinkMigration(
  meta: MultiRepoMeta | null | undefined,
  fromAgentId: string | null,
  newAgentId: string,
  target: SessionLinkMigrationTarget,
): boolean {
  if (!meta || !fromAgentId || !newAgentId || fromAgentId === newAgentId) return false;
  if (target === "planning") {
    return Boolean(
      meta.planningSession?.agentId &&
        meta.planningSession.status !== "archived" &&
        meta.planningSession.status !== "unlocked" &&
        meta.planningSession.agentId === fromAgentId,
    );
  }
  return Boolean(meta.devLeadSession?.agentId && meta.devLeadSession.agentId === fromAgentId);
}

function rememberMigratedLink(cache: Set<string>, key: string): void {
  if (cache.size >= MAX_MIGRATED_LINK_CACHE_SIZE) {
    const oldest = cache.values().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.add(key);
}

/**
 * 幂等、有界、fail-open 地将 `context-handoff` 新建后继的 `agentId` 写回指定的 `planningSession` 或 `devLeadSession`，
 * 保持原 `status`/`createdAt` 等状态字段不变，避免右侧规划面板按钮指向已归档旧会话。
 */
async function migrateHandoffSessionLink(
  paseo: Pick<PaseoApi, "workspaces">,
  workspaceId: string,
  fallbackMeta: MultiRepoMeta,
  fromAgentId: string,
  newAgentId: string,
  target: SessionLinkMigrationTarget,
  ctx: {
    index: MultiRepoIndex;
    planningRegistry: AiSessionPlanningRegistry;
    inFlight: Map<string, Promise<void>>;
    completed: Set<string>;
  },
): Promise<void> {
  if (!needsHandoffSessionLinkMigration(fallbackMeta, fromAgentId, newAgentId, target)) return;
  const dedupKey = `${workspaceId}:${target}:${fromAgentId}->${newAgentId}`;
  if (ctx.completed.has(dedupKey)) return;
  const existing = ctx.inFlight.get(dedupKey);
  if (existing) {
    await existing;
    return;
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  const work = withWorkspaceLock(workspaceId, async () => {
    const handle = paseo.workspaces.ref(workspaceId);
    if (!handle || typeof handle.setMetadata !== "function") return;
    let latestMeta: MultiRepoMeta;
    if (typeof handle.refresh === "function") {
      const refreshed = await handle.refresh().catch(() => null);
      const refreshedParsed = MultiRepoMetaSchema.safeParse(refreshed?.metadata?.multiRepo);
      if (refreshedParsed.success) {
        latestMeta = refreshedParsed.data;
      } else {
        const handleParsed = MultiRepoMetaSchema.safeParse(handle.metadata?.multiRepo);
        if (!handleParsed.success) {
          // fail-open：refresh 失败或返回无效 metadata 且 handle.metadata 也未通过校验时，禁止拿过期 fallbackMeta 覆写并发变更
          return;
        }
        latestMeta = handleParsed.data;
      }
    } else {
      // 仅在无 handle.refresh 的轻量桩对象上才回退索引或入锁前快照
      latestMeta = ctx.index.get(workspaceId) ?? fallbackMeta;
    }

    const nextPlanningSession =
      target === "planning" &&
      latestMeta.planningSession?.agentId &&
      latestMeta.planningSession.status !== "archived" &&
      latestMeta.planningSession.status !== "unlocked" &&
      latestMeta.planningSession.agentId === fromAgentId
        ? { ...latestMeta.planningSession, agentId: newAgentId }
        : latestMeta.planningSession;
    const nextDevLeadSession =
      target === "devLead" &&
      latestMeta.devLeadSession?.agentId &&
      latestMeta.devLeadSession.agentId === fromAgentId
        ? { ...latestMeta.devLeadSession, agentId: newAgentId }
        : latestMeta.devLeadSession;

    if (nextPlanningSession === latestMeta.planningSession && nextDevLeadSession === latestMeta.devLeadSession) {
      rememberMigratedLink(ctx.completed, dedupKey);
      return;
    }

    const nextProjectState =
      target === "devLead" &&
      nextDevLeadSession !== latestMeta.devLeadSession &&
      latestMeta.projectState?.owner.mode === "project_led" &&
      latestMeta.projectState.owner.ownerAgentId === fromAgentId
        ? {
            ...latestMeta.projectState,
            owner: {
              ...latestMeta.projectState.owner,
              ownerAgentId: newAgentId,
            },
          }
        : latestMeta.projectState;

    const nextMeta: MultiRepoMeta = {
      ...latestMeta,
      ...(nextPlanningSession ? { planningSession: nextPlanningSession } : {}),
      ...(nextDevLeadSession ? { devLeadSession: nextDevLeadSession } : {}),
      ...(nextProjectState ? { projectState: nextProjectState } : {}),
    };
    await persistWorkspaceMetaWithRollback(handle, latestMeta, nextMeta, "migrateHandoffSessionLink");
    ctx.index.set(workspaceId, nextMeta);
    rememberMigratedLink(ctx.completed, dedupKey);
    ctx.planningRegistry.emit({
      workspaceId,
      type: "session_updated",
      planningPhase: resolveWorkspacePlanningPhase(nextMeta),
      repos: nextMeta.repos,
      ...(nextMeta.planningSession ? { planningSession: nextMeta.planningSession } : {}),
      ...(nextMeta.pendingPlan ? { pendingPlan: nextMeta.pendingPlan } : {}),
      ...(nextMeta.batchProgress ? { batchProgress: nextMeta.batchProgress } : {}),
      ...(nextMeta.devLeadSession ? { devLeadSession: nextMeta.devLeadSession } : {}),
      updatedAt: new Date().toISOString(),
    });
  })
    .catch(() => {
      // fail-open：指针迁移失败不阻断会话打开或规划提案提交
    })
    .finally(() => {
      ctx.inFlight.delete(dedupKey);
    });

  ctx.inFlight.set(dedupKey, work);
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, MIGRATE_SESSION_LINK_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const PLANNING_READONLY_FORBIDDEN_MSG =
  "[PLANNING_READONLY_FORBIDDEN] 当前工作区尚未确认建仓（无已挂载业务子仓），暂不支持子仓派发、子仓终端或动态增删挂载仓；如需挂载代码仓请先调用 multi_repo_submit_plan 提交提案并确认建仓（常规排查命令、外部 MCP、浏览器或提单等非改业务源码操作不受本限制）。";

const OPEN_BEFORE_META_TIMEOUT_MS = 150;

/**
 * 容错归一化路径：解析 `realpath` 以对齐 macOS `/var` -> `/private/var` 等软链接差异，失败时回退 `path.resolve`。
 */
async function realpathSafe(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

/**
 * 判断 `targetCwd` 是否等于 `repoWorktreePath` 或位于其子目录下。
 */
function isCwdMatchingRepo(normCwd: string, normRepoPath: string): boolean {
  return normCwd === normRepoPath || isPathInside(normRepoPath, normCwd);
}

/**
 * S8/S6: 读取工作区 `metadata.multiRepo`（供 Tool 执行期使用；传 `fresh: true` 时强制优先经宿主 `handle.refresh()` 复读权威状态，防止索引滞后放过已吊销授权）。
 */
async function readMultiRepoMetaForWorkspace(
  paseo: Pick<PaseoApi, "workspaces">,
  workspaceId: string | null,
  index: MultiRepoIndex = defaultMultiRepoIndex,
  opts?: { readonly fresh?: boolean },
): Promise<MultiRepoMeta | null> {
  if (!workspaceId) return null;

  if (opts?.fresh) {
    const handle = paseo.workspaces.ref(workspaceId);
    if (handle?.refresh) {
      const refreshed = await handle.refresh().catch(() => null);
      const refreshedRaw = refreshed?.metadata?.multiRepo;
      if (refreshedRaw !== undefined) {
        const parsed = MultiRepoMetaSchema.safeParse(refreshedRaw);
        if (parsed.success) {
          index.set(workspaceId, parsed.data);
          return parsed.data;
        }
      }
    }
    const directRaw = handle?.metadata?.multiRepo;
    if (directRaw !== undefined) {
      const parsed = MultiRepoMetaSchema.safeParse(directRaw);
      if (parsed.success) {
        index.set(workspaceId, parsed.data);
        return parsed.data;
      }
    }
    return index.get(workspaceId) ?? null;
  }

  const cached = index.get(workspaceId);
  if (cached) return cached;

  const handle = paseo.workspaces.ref(workspaceId);
  let rawMultiRepo = handle.metadata?.multiRepo;
  if (rawMultiRepo === undefined && handle.refresh) {
    const refreshed = await handle.refresh().catch(() => null);
    rawMultiRepo = refreshed?.metadata?.multiRepo ?? handle.metadata?.multiRepo;
  }
  if (!rawMultiRepo) return null;
  const parsed = MultiRepoMetaSchema.safeParse(rawMultiRepo);
  if (parsed.success) {
    index.set(workspaceId, parsed.data);
    return parsed.data;
  }
  return null;
}

/**
 * S8: `agent.open.before` 严格有界快查（<200ms 总预算）：
 * 1. 先查 `MultiRepoIndex`（O(1), <1ms）；
 * 2. 未命中时先读 `handle.metadata?.multiRepo`；若仍未命中且索引尚未预热，后台触发非阻塞预热，
 *    并对单次 `handle.refresh()` 套 `150ms` `Promise.race` 超时预算。
 */
async function readMultiRepoMetaBounded(
  paseo: Pick<PaseoApi, "workspaces">,
  workspaceId: string | null,
  index: MultiRepoIndex,
  timeoutMs = OPEN_BEFORE_META_TIMEOUT_MS,
): Promise<MultiRepoMeta | null> {
  if (!workspaceId) return null;

  const indexed = index.get(workspaceId);
  if (indexed) return indexed;

  const handle = paseo.workspaces.ref(workspaceId);
  const directRaw = handle.metadata?.multiRepo;
  if (directRaw !== undefined) {
    const parsed = MultiRepoMetaSchema.safeParse(directRaw);
    if (parsed.success) {
      index.set(workspaceId, parsed.data);
      return parsed.data;
    }
    return null;
  }

  void index.warmupInBackground(paseo as unknown as ProvisionerPaseoApi);

  // 仅未曾归档且已完成预热的普通单仓（或无 refresh 能力）走 0ms 短路；
  // 若工作区曾归档清理过，取消归档后需绕过 isWarmed 走下方 150ms 有界 refresh 回读并自愈索引。
  if (!handle.refresh || (!index.wasArchived(workspaceId) && index.isWarmed)) {
    return null;
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const refreshed = await Promise.race([
      handle.refresh().catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    const refreshedRaw = refreshed?.metadata?.multiRepo;
    if (refreshedRaw === undefined) return null;
    const parsed = MultiRepoMetaSchema.safeParse(refreshedRaw);
    if (parsed.success) {
      index.set(workspaceId, parsed.data);
      return parsed.data;
    }
    return null;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * 按 `cwd` 判定命中了哪个子仓 worktree（精确命中或子目录匹配）。
 */
async function matchRepoByCwd(cwd: string, repos: readonly RepoBinding[]): Promise<RepoBinding | null> {
  const normCwd = await realpathSafe(cwd);
  for (const repo of repos) {
    const normRepoPath = await realpathSafe(repo.worktreePath);
    if (isCwdMatchingRepo(normCwd, normRepoPath)) {
      return repo;
    }
  }
  return null;
}

function getStringField(obj: Readonly<Record<string, unknown>> | undefined, key: string): string | null {
  const val = obj?.[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

interface RoleMarkers {
  isReferenceReadonlyMarked: boolean;
  isWorkerMarked: boolean;
  hasNonLeadRoleMarker: boolean;
  // 改动原因：保留分源仓位标记字段；业务背景：供 resolveTargetRepoForWorker 按 CONTRACT-MSG001-06 与前端 CONTRACT-MSG001-01 完全同序选仓；影响范围：extractRoleMarkers 与 resolveTargetRepoForWorker
  metaRepoAlias: string | null;
  labelRepoAlias: string | null;
  legacyLabelRepoAlias: string | null;
  metaRepoId: string | null;
  labelRepoId: string | null;
  repoIdHint: string | null;
  repoAliasHint: string | null;
  worktreePathHint: string | null;
}

function extractRoleMarkers(request: PluginSessionOpenRequest): RoleMarkers {
  const metaRole = getStringField(request.metadata, "multiRepoRole");
  const labelRole =
    getStringField(request.labels, "paseo.multi-repo.role") ??
    getStringField(request.labels, "multi-repo-role");
  const envRole = getStringField(request.env, "PASEO_MULTI_REPO_ROLE");

  // 改动原因：分源提取五类显式仓位字段；业务背景：消除提前合并导致的标准/旧键 alias 与 metadata repoId 选仓顺位分歧（RISK-MSG001-06）；影响范围：extractRoleMarkers / resolveTargetRepoForWorker
  const metaRepoAlias = getStringField(request.metadata, "multiRepoRepoAlias");
  const labelRepoAlias = getStringField(request.labels, "paseo.multi-repo.repo-alias");
  const legacyLabelRepoAlias = getStringField(request.labels, "multi-repo-alias");
  const metaRepoId = getStringField(request.metadata, "multiRepoRepoId");
  const labelRepoId = getStringField(request.labels, "paseo.multi-repo.repo-id");

  // 改动原因：提取显式 lead 声明标志；业务背景：允许显式 lead 会话附带仓位上下文而不被误降级为 Worker（CONTRACT-MSG001-06）；影响范围：isWorkerMarked 判定
  const isExplicitLead = metaRole === "lead" || labelRole === "lead" || envRole === "lead";
  // 改动原因：判断请求是否携带任意显式子仓定位标记；业务背景：仅带 repo-alias / repo-id 未传 role 时也必须 fail-closed 视为 Worker 防提权（RISK-MSG001-01）；影响范围：isWorkerMarked 与 hasNonLeadRoleMarker
  const hasRepoHint = Boolean(
    metaRepoAlias || labelRepoAlias || legacyLabelRepoAlias || metaRepoId || labelRepoId,
  );

  // 改动原因：补强防提权判定，未显式声明 lead 但携带子仓提示或 reference-readonly 标记即锁定为非 Lead；业务背景：防止 CLI/手工建会话或只读参考仓提权为 Lead；影响范围：agent.open.before 角色判定与工具边界
  const isReferenceReadonlyMarked =
    metaRole === "reference-readonly" ||
    labelRole === "reference-readonly" ||
    envRole === "reference-readonly" ||
    request.metadata?.multiRepoReadonly === true;
  const isWorkerMarked =
    isReferenceReadonlyMarked ||
    metaRole === "service-worker" ||
    labelRole === "service-worker" ||
    (!isExplicitLead && hasRepoHint);
  const hasNonLeadRoleMarker =
    isWorkerMarked ||
    (metaRole !== null && metaRole !== "lead") ||
    (labelRole !== null && labelRole !== "lead") ||
    (envRole !== null && envRole !== "lead");

  // 改动原因：保留聚合 repoIdHint / repoAliasHint 字段；业务背景：供元数据不可用或仓位无效时的 fail-closed 提示与 env 透出复用；影响范围：fail-closed 分支输出
  const repoIdHint = metaRepoId ?? labelRepoId;
  const repoAliasHint = metaRepoAlias ?? labelRepoAlias ?? legacyLabelRepoAlias;
  const worktreePathHint = getStringField(request.metadata, "multiRepoWorktreePath");

  return {
    isReferenceReadonlyMarked,
    isWorkerMarked,
    hasNonLeadRoleMarker,
    metaRepoAlias,
    labelRepoAlias,
    legacyLabelRepoAlias,
    metaRepoId,
    labelRepoId,
    repoIdHint,
    repoAliasHint,
    worktreePathHint,
  };
}

async function resolveTargetRepoForWorker(
  request: PluginSessionOpenRequest,
  meta: MultiRepoMeta,
  markers: RoleMarkers,
): Promise<RepoBinding | null> {
  // 改动原因：第 1 顺位按 metadata.multiRepoRepoAlias 匹配子仓；业务背景：严格对齐前端 CONTRACT-MSG001-01 第 1 步，无效值自动顺延；影响范围：Worker 目标仓绑定
  if (markers.metaRepoAlias) {
    const byMetaAlias = meta.repos.find((r) => r.alias === markers.metaRepoAlias);
    if (byMetaAlias) return byMetaAlias;
  }
  // 改动原因：第 2 顺位按 labels["paseo.multi-repo.repo-alias"] 匹配子仓；业务背景：保证标准 label alias 优先于 metadata.multiRepoRepoId，杜绝前后端展示与绑定分歧（RISK-MSG001-06）；影响范围：Worker 目标仓绑定
  if (markers.labelRepoAlias) {
    const byLabelAlias = meta.repos.find((r) => r.alias === markers.labelRepoAlias);
    if (byLabelAlias) return byLabelAlias;
  }
  // 改动原因：第 3 顺位按兼容旧键 labels["multi-repo-alias"] 匹配子仓；业务背景：与前端同序位于 metadata.multiRepoRepoId 之前，避免旧标签冲突失真；影响范围：Worker 目标仓绑定
  if (markers.legacyLabelRepoAlias) {
    const byLegacyAlias = meta.repos.find((r) => r.alias === markers.legacyLabelRepoAlias);
    if (byLegacyAlias) return byLegacyAlias;
  }
  // 改动原因：第 4 顺位按 metadata.multiRepoRepoId 匹配子仓；业务背景：对齐前端第 4 步，无效 ID 继续顺延下一顺位；影响范围：Worker 目标仓绑定
  if (markers.metaRepoId) {
    const byMetaId = meta.repos.find((r) => r.id === markers.metaRepoId);
    if (byMetaId) return byMetaId;
  }
  // 改动原因：第 5 顺位按 labels["paseo.multi-repo.repo-id"] 匹配子仓；业务背景：完成 5 级显式仓位标签与前端严格同序对齐；影响范围：Worker 目标仓绑定
  if (markers.labelRepoId) {
    const byLabelId = meta.repos.find((r) => r.id === markers.labelRepoId);
    if (byLabelId) return byLabelId;
  }
  // 改动原因：第 6 顺位按 request.cwd 目录边界匹配子仓 worktreePath；业务背景：显式标签缺失或全部无效时回退至当前工作目录匹配；影响范围：Worker 目标仓绑定
  const byCwd = await matchRepoByCwd(request.cwd, meta.repos);
  if (byCwd) return byCwd;
  // 改动原因：第 7 顺位按 metadata.multiRepoWorktreePath 目录边界匹配子仓；业务背景：兜底宿主覆写 cwd 为聚合根但保留目标 worktree 路径的场景；影响范围：Worker 目标仓绑定
  if (markers.worktreePathHint) {
    const byHintPath = await matchRepoByCwd(markers.worktreePathHint, meta.repos);
    if (byHintPath) return byHintPath;
  }
  return null;
}

function buildLeadInstruction(meta: MultiRepoMeta): string {
  const lines = meta.repos.map((repo) => {
    const rel = path.relative(meta.rootDir, repo.worktreePath) || repo.alias;
    return `- ${repo.alias}: rel="${rel}", path="${repo.worktreePath}", branch="${repo.branch}", baseBranch="${repo.baseBranch}"`;
  });

  return [
    `[Multi-Repo Lead] 当前工作区是多仓聚合工作区 (slug=${meta.slug})，聚合根目录: ${meta.rootDir}`,
    "子仓库拓扑如下：",
    ...lines,
    "协同规范：",
    "1. 跨服务需求应先在本层对齐接口契约（DTO/API/事件结构），再使用 `multi_repo_spawn_service_agent` 按 `repoAlias` 派发隔离的子仓 Service Worker 执行具体代码改动与单仓自测；",
    "2. 可通过 `multi_repo_list`、`multi_repo_git_status` 与 `multi_repo_open_terminal` 查看各子仓拓扑、实时 Git 变更或在指定子仓打开终端。",
    "3. 规则隔离：由于当前进程 cwd 位于聚合根目录，宿主不会自动加载各子仓规则；调研子仓或派发 Service Worker 时，必须先读取并要求遵循目标子仓的 `AGENTS.md`、`CLAUDE.md`（若存在）及待操作子目录局部规则，严禁以父目录或其他兄弟仓规则替代。", // 改动原因：方案 C 补强 Lead 规则隔离提示；业务背景：多仓聚合根 cwd 下宿主不会自动加载各子仓规则，需提醒 Lead 调研与派发时显式读取目标子仓规范；影响范围：buildLeadInstruction 纯同步输出
    "4. 动态拓扑与服务增删：可通过 `multi_repo_list_projects`、`multi_repo_attach_service` 与 `multi_repo_detach_service` 动态扩缩容成员服务；当前服务拓扑以实时 `multi_repo_list` 或工具最新返回的 `repos[]` 为准，严禁尝试触发会话 `reload()`。", // 改动原因：MRS-001 T2 提示 Lead 以实时 multi_repo_list 为拓扑权威并禁 reload（DEC-MRS001-02）；业务背景：1-repo 原地扩缩容后同回合不刷新会话；影响范围：buildLeadInstruction
  ].join("\n");
}

function buildReferenceReadonlyInstruction(meta: MultiRepoMeta, target: RepoBinding): string {
  const memberStandards = meta.projectState?.members.find((m) => m.repoId === target.id)?.standards;
  const standardsBlock = memberStandards
    ? [
        `受控逐仓规范索引（trustBoundary=${memberStandards.trustBoundary}, grantsPermissions=false，仅作规范数据不赋权；digest=${memberStandards.digest}）：`,
        ...(memberStandards.entries.length > 0
          ? memberStandards.entries.map((doc) => `- ${doc.relativePath} (sha256=${doc.sha256.slice(0, 12)})`)
          : ["- （未发现仓内规范文件）"]),
      ]
    : [];

  return [
    `[Multi-Repo Reference Readonly: ${target.alias}] 当前子仓 "${target.alias}" 为只读参考仓（path=${target.worktreePath}, branch=${target.branch}）。`,
    "严格只读约束：严禁修改、新建、删除任何目录或文件，严禁执行写入/提交/变分支命令，严禁二次派发子 Agent。",
    ...standardsBlock,
  ].join("\n");
}

function buildWorkerInstruction(meta: MultiRepoMeta, target: RepoBinding): string {
  if (target.role === "reference") {
    return buildReferenceReadonlyInstruction(meta, target);
  }
  const siblings = meta.repos.filter((repo) => repo.id !== target.id);
  const siblingLines =
    siblings.length > 0
      ? siblings.map(
          (s) => `- ${s.alias}: path="${s.worktreePath}", branch="${s.branch}"（仅限只读参照）`,
        )
      : ["- （当前无其他兄弟仓库）"];

  const memberStandards = meta.projectState?.members.find((m) => m.repoId === target.id)?.standards;
  const standardsBlock = memberStandards
    ? [
        `受控逐仓规范索引（trustBoundary=${memberStandards.trustBoundary}, grantsPermissions=false，仅作规范数据不赋权；digest=${memberStandards.digest}）：`,
        ...(memberStandards.entries.length > 0
          ? memberStandards.entries.map((doc) => `- ${doc.relativePath} (sha256=${doc.sha256.slice(0, 12)})`)
          : ["- （未发现仓内规范文件，请核对项目 README 与测试入口）"]),
        ...(memberStandards.thresholdsSummary.length > 0
          ? ["适用门槛摘要：", ...memberStandards.thresholdsSummary.slice(0, 8).map((t) => `- ${t}`)]
          : []),
      ]
    : [];

  return [
    `[Multi-Repo Worker: ${target.alias}] 当前会话角色为多仓工作区子仓 "${target.alias}" 的 Service Worker。`,
    `允许写入范围严格限定在目标子仓绝对路径: ${target.worktreePath}（branch=${target.branch}, baseBranch=${target.baseBranch}；即使进程 cwd 位于聚合父目录，一切文件编辑与构建测试命令也必须显式定位到 ${target.worktreePath}）。`,
    `开发前必读规则：即使进程 cwd 位于聚合父目录，在分析或修改代码前也必须先检查并读取 \`${target.worktreePath}/AGENTS.md\`、\`${target.worktreePath}/CLAUDE.md\`（两者并存时全部读取）及待操作子目录的局部规则文件，全程严格遵循该仓规范，不得以父目录或其他兄弟仓规则替代。`, // 改动原因：方案 C 补强 Worker 目标子仓必读规则绝对路径提示；业务背景：聚合根 cwd 覆写场景下需显式指向目标子仓 AGENTS.md/CLAUDE.md 并严禁跨仓规则混用；影响范围：buildWorkerInstruction 纯同步输出
    ...standardsBlock,
    "兄弟仓清单（兄弟仓仅作接口/契约只读参照，严禁修改其文件，严禁二次派发子 Agent）：",
    ...siblingLines,
  ].join("\n");
}

/**
 * P1-3：清除请求继承的 PASEO_MULTI_REPO_TARGET_CWD 环境变量。
 * 原因：在 fail-closed 降级路径下，尚未经 meta.repos 核验出可信 RepoBinding，必须剥离父进程或请求侧透传的目标目录变量防止误导写入。
 * 业务背景：确保仅在命中受信 RepoBinding 时才向外发布 PASEO_MULTI_REPO_TARGET_CWD。
 * 影响范围：`createAgentOpenBeforeHandler` 全部 3 处 fail-closed 降级分支。
 */
function stripTargetCwdEnv( // 从环境变量副本中移除 PASEO_MULTI_REPO_TARGET_CWD
  env: Readonly<Record<string, string>> | undefined, // 原始请求环境变量
): Record<string, string> { // 返回不含 PASEO_MULTI_REPO_TARGET_CWD 的新环境变量对象
  const cleaned: Record<string, string> = { ...(env ?? {}) }; // 浅拷贝避免修改调用方原始对象
  delete cleaned.PASEO_MULTI_REPO_TARGET_CWD; // 显式清除可能继承的目标可写目录变量
  return cleaned; // 返回净化后的环境变量集合
} // 结束 stripTargetCwdEnv

/**
 * P1-3：构造 fail-closed 只读安全降级系统指令（严禁将不可信 worktreePathHint 作为允许写入范围）。
 * 原因：元数据不可用或全链未匹配有效子仓时，绝不能把请求侧未校验的路径提示发布为可写目录。
 * 业务背景：保证无受信 RepoBinding 时严格锁定只读降级模式，阻止越界写与二次派发。
 * 影响范围：`createAgentOpenBeforeHandler` 全部 fail-closed 分支。
 */
function buildFailClosedWorkerInstruction( // 构造无受信子仓时的只读安全降级指令
  aliasHint: string | null, // 可选子仓别名提示（仅用于标识会话标签，不授权写入）
): string { // 返回只读安全降级系统提示词
  const targetLabel = aliasHint ?? "unknown"; // 无提示时统一标记为 unknown
  return [
    `[Multi-Repo Worker: ${targetLabel}] 当前会话已锁定为 Service Worker（fail-closed 模式）。`, // 保留 Worker 与 fail-closed 标识
    "由于工作区元数据不可用或目标子仓未通过受信拓扑核验，当前处于只读安全降级模式，严禁修改任何目录文件，严禁二次派发子 Agent。", // P1-3：统一强制只读降级，不引用不可信路径
  ].join("\n");
} // 结束 buildFailClosedWorkerInstruction

function requireMultiRepoWorkspace(agent: PluginHookAgent): string {
  if (!agent.workspaceId) {
    throw new Error("当前 Agent 未绑定任何工作区，无法使用 multi_repo_* 工具");
  }
  return agent.workspaceId;
}

function isValidProviderModel(value: string): boolean {
  const trimmed = value.trim();
  const sep = trimmed.indexOf("/");
  if (sep <= 0 || sep === trimmed.length - 1) return false;
  return trimmed.slice(0, sep).trim().length > 0 && trimmed.slice(sep + 1).trim().length > 0;
}

/**
 * S1: 严格规范化 `provider` 为 SDK `parseProviderModel` 要求的 `"provider/model"` 格式：
 * - 若入参已含 `/` 且合法，直接采用；
 * - 若入参为裸 provider（无 `/`），仅当与父 Agent 实时 `provider` 一致且存在 `model` 时自动补全为 `"provider/model"`；
 * - 未传参时取父 Agent 实时 `provider/model`；无法构成合法格式时直接拒绝。
 */
async function resolveNormalizedProviderModel(
  rawInputProvider: string | undefined,
  paseo: PaseoApi,
  agent: PluginHookAgent,
): Promise<{ ok: true; providerModel: string } | { ok: false; error: string }> {
  const requested = rawInputProvider?.trim() ?? "";

  if (requested.includes("/")) {
    if (!isValidProviderModel(requested)) {
      return {
        ok: false,
        error: `非法 provider 格式 "${requested}"：必须符合 "provider/model" 格式`,
      };
    }
    return { ok: true, providerModel: requested };
  }

  let liveProvider = agent.provider?.trim() ?? "";
  let liveModel = "";
  try {
    const refreshed = await paseo.agents.ref(agent.id).refresh();
    const snapshot = refreshed?.agent;
    if (snapshot?.provider) {
      liveProvider = snapshot.provider.trim();
    }
    if (snapshot?.model) {
      liveModel = snapshot.model.trim();
    }
  } catch {
    // 刷新失败时继续校验已有字段，禁止静默透传裸 provider
  }

  if (requested) {
    if (liveProvider === requested && liveModel) {
      const candidate = `${requested}/${liveModel}`;
      if (isValidProviderModel(candidate)) {
        return { ok: true, providerModel: candidate };
      }
    }
    return {
      ok: false,
      error: `provider "${requested}" 缺少 "/model" 后缀，且无法从父 Agent (${liveProvider || "unknown"}) 自动补全合法的 "provider/model" 格式`,
    };
  }

  if (isValidProviderModel(liveProvider)) {
    return { ok: true, providerModel: liveProvider };
  }

  if (liveProvider && liveModel) {
    const candidate = `${liveProvider}/${liveModel}`;
    if (isValidProviderModel(candidate)) {
      return { ok: true, providerModel: candidate };
    }
  }

  return {
    ok: false,
    error: `无法解析父 Agent 的合法 "provider/model" 配置（当前 provider="${liveProvider}"，model="${liveModel}"），拒绝创建子 Agent`,
  };
}

function extractErrorCode(message: string): string { // 改动原因：从受控异常文本提取 `[CODE]` 前缀供 T2/T3 结构化返回；业务背景：CONTRACT-MRS001-T2/T3；影响范围：server/agent-bridge.ts
  const match = message.match(/^\[([A-Z0-9_]+)\]/); // 匹配标准错误码前缀
  return match?.[1] ?? "UNKNOWN_ERROR"; // 未匹配时返回兜底码
} // 结束 extractErrorCode

async function resolveGitCommonDirSafe(repoDir: string): Promise<string | null> { // 改动原因：安全解析绝对规范化 --git-common-dir 识别软链与 linked worktree 同源性；业务背景：CONTRACT-MRS001-T1 同源 alreadyAttached 标注；影响范围：multi_repo_list_projects
  try { // 执行绝对路径 common-dir 查询
    const raw = (await runGit(repoDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim(); // 调用 git rev-parse
    if (!raw) return null; // 空输出返回 null
    return await realpathSafe(raw); // 归一化实路径消除软链差异
  } catch { // 非法仓或探测失败静默回退 null
    return null; // 返回 null
  } // 结束 try/catch
} // 结束 resolveGitCommonDirSafe

async function detectProjectDefaultBranch(repoRoot: string): Promise<string | null> { // 改动原因：轻量探测已注册 Git 项目默认分支；业务背景：CONTRACT-MRS001-T1/T2 默认 baseBranch 与项目发现；影响范围：server/agent-bridge.ts
  try { // 优先读 origin/HEAD
    const originHead = (await runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])).trim(); // 查询远端 HEAD 符号引用
    if (originHead) { // 命中远端默认分支
      return originHead.startsWith("origin/") ? originHead.slice("origin/".length) : originHead; // 剥离 origin/ 前缀
    } // 结束非空判定
  } catch { // 无 origin/HEAD 时回退
    // 忽略异常继续探测本地 HEAD
  } // 结束 origin/HEAD 查询

  try { // 回退读取当前本地 HEAD 分支名
    const currentHead = (await runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).trim(); // 读取当前检出分支
    if (currentHead && currentHead !== "HEAD") { // 排除 detached HEAD
      return currentHead; // 返回当前分支名
    } // 结束非 detached 判定
  } catch { // 异常时继续兜底
    // 忽略异常继续遍历本地分支
  } // 结束本地 HEAD 查询

  try { // 最终回退扫描 refs/heads（main -> master -> 首分支）
    const refsRaw = await runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]); // 列出本地分支
    const branches = refsRaw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean); // 清洗分支列表
    if (branches.includes("main")) return "main"; // 优先 main
    if (branches.includes("master")) return "master"; // 其次 master
    return branches[0] ?? null; // 回退首个分支或 null
  } catch { // 失败返回 null
    return null; // 返回 null
  } // 结束兜底查询
} // 结束 detectProjectDefaultBranch

async function localBranchExists(repoRoot: string, branch: string): Promise<boolean> { // 改动原因：检查目标本地分支是否已存在；业务背景：CONTRACT-MRS001-T2 强制新建特性分支禁复用已有分支；影响范围：multi_repo_attach_service
  try { // 验证 refs/heads/<branch> 是否存在
    await runGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]); // 精确检查本地分支 ref
    return true; // 存在则返回 true
  } catch { // 不存在或失败返回 false
    return false; // 返回 false
  } // 结束 try/catch
} // 结束 localBranchExists

function isProtectedBranchName(branch: string, defaultBranch: string | null): boolean { // 改动原因：判定分支是否属于受保护主干（defaultBranch/main/master/develop/release/*）；业务背景：CONTRACT-MRS001-T2 拒绝 Agent 直检受保护主干；影响范围：multi_repo_attach_service
  const trimmed = branch.trim(); // 去除首尾空白
  if (trimmed === "main" || trimmed === "master" || trimmed === "develop") { // 固定受保护主干清单
    return true; // 命中受保护主干
  } // 结束固定清单判断
  if (defaultBranch && trimmed === defaultBranch.trim()) { // 动态命中当前仓库默认分支
    return true; // 命中受保护主干
  } // 结束默认分支判断
  if (trimmed.startsWith("release/")) { // 命中 release/* 发布分支前缀
    return true; // 命中受保护主干
  } // 结束 release/* 判断
  return false; // 允许作为特性分支
} // 结束 isProtectedBranchName

function suggestAgentRepoAlias(rawName: string, usedAliases: readonly string[]): string { // 改动原因：为 T2 省略 alias 的自动挂载生成安全唯一子仓别名；业务背景：CONTRACT-MRS001-T2 避开重名与聚合根保留文件名；影响范围：multi_repo_attach_service
  const usedLower = new Set(usedAliases.map((item) => item.trim().toLowerCase()).filter(Boolean)); // 构造大小写不敏感已用别名集合
  const cleaned = rawName // 清洗原始目录名或项目名
    .trim() // 去空白
    .toLowerCase() // 统一小写
    .replace(/[^a-z0-9._-]+/g, "-") // 替换非法路径字符为连字符
    .replace(/\.{2,}/g, "-") // 消除连续点号防止目录穿越
    .replace(/^[._-]+/, "") // 去除前导非字母数字
    .replace(/-+$/, "") // 去除尾部连字符
    .slice(0, 64); // 限制最大长度 64
  const base = isSafePathSegment(cleaned) ? cleaned : "service"; // 非法清洗结果安全回退 service
  if (!usedLower.has(base.toLowerCase()) && !RESERVED_AGENT_ALIASES.has(base.toLowerCase())) { // 基准名可用且非保留名
    return base; // 直接返回基准别名
  } // 结束基准别名检查
  for (let i = 2; i < 1000; i++) { // 冲突时依次追加 -2..-999 后缀
    const suffix = `-${i}`; // 生成递增后缀
    const prefix = base.slice(0, Math.max(1, 64 - suffix.length)).replace(/-+$/, "") || "service"; // 截断保留长度预算
    const candidate = `${prefix}${suffix}`; // 拼接候选别名
    if (isSafePathSegment(candidate) && !usedLower.has(candidate.toLowerCase()) && !RESERVED_AGENT_ALIASES.has(candidate.toLowerCase())) { // 校验安全且唯一
      return candidate; // 返回可用候选别名
    } // 结束候选校验
  } // 结束冲突循环
  return `${base.slice(0, 56)}-${Date.now().toString(36).slice(-6)}`; // 极端兜底唯一别名
} // 结束 suggestAgentRepoAlias

async function resolveDefaultAttachBranch( // 改动原因：为 T2 省略 branch 时自动对齐当前工作区需求分支并在冲突时追后缀；业务背景：CONTRACT-MRS001-T2 强制新建非主干特性分支；影响范围：multi_repo_attach_service
  meta: MultiRepoMeta, // 当前工作区权威多仓元数据
  repoRoot: string, // 目标仓库实路径
  defaultBranch: string | null, // 目标仓库探测出的默认分支
): Promise<string> { // 返回非受保护且本地不存在的新特性分支名
  const existingFeatureBranch = meta.repos // 优先复用工作区已有子仓的非主干需求分支名
    .map((repo) => repo.branch.trim()) // 提取子仓分支名
    .find((branch) => branch.length > 0 && isSafeBranchName(branch) && !isProtectedBranchName(branch, defaultBranch)); // 排除受保护主干
  const fallbackSlugBranch = `feat/${meta.slug}`; // 无可用需求分支时回退 feat/<slug>
  const baseBranchName = existingFeatureBranch ?? (isProtectedBranchName(fallbackSlugBranch, defaultBranch) ? `feat/${meta.slug}-service` : fallbackSlugBranch); // 确定基准目标分支名

  if (isSafeBranchName(baseBranchName) && !isProtectedBranchName(baseBranchName, defaultBranch) && !(await localBranchExists(repoRoot, baseBranchName))) { // 基准名未冲突直接采用
    return baseBranchName; // 返回对齐后的分支名
  } // 结束基准名检查

  for (let i = 2; i < 1000; i++) { // 冲突时自动追加 -2..-999 后缀
    const candidate = `${baseBranchName}-${i}`; // 构造避冲突分支名
    if (isSafeBranchName(candidate) && !isProtectedBranchName(candidate, defaultBranch) && !(await localBranchExists(repoRoot, candidate))) { // 校验合法且未占用
      return candidate; // 返回可用新分支名
    } // 结束候选校验
  } // 结束避冲突循环

  return `feat/${meta.slug}-${crypto.randomUUID().slice(0, 8)}`; // 极端兜底随机特性分支
} // 结束 resolveDefaultAttachBranch

/**
 * 改动原因：抽出统一的正向 Lead 归属判定供 `agent.open.before` 与 Tool `execute` 复用（P1-03）；
 * 业务背景：`PluginHookAgent` 契约不提供 `labels`，且任何显式 role 均不得绕过 `cwd === meta.rootDir` 边界校验；缺上下文/非聚合根/子仓/Worker 一律拒绝；
 * 影响范围：assertLeadCallerForLifecycleTool、createAgentOpenBeforeHandler。
 */
async function evaluatePositiveLeadAuthority( // 统一正向 Lead 归属判定（open hook 与 tool dispatch 共享唯一事实源）
  subject: { // 统一输入视图
    readonly agentId?: string | null; // 可选调用方 Agent ID（用于识别已解锁的原规划会话、唯一独立项目主控及其 handoff 后继）
    readonly parentAgentId?: string | null; // 可选父 Agent ID（用于拒绝子 Agent 冒充唯一主控）
    readonly cwd?: string | null; // 调用方当前工作目录（必填正向归属依据）
    readonly metadata?: Readonly<Record<string, unknown>> | null; // 会话元数据
    readonly labels?: Readonly<Record<string, unknown>> | null; // 可选标签（open hook 提供；tool dispatch 仅作否定检查，绝不用于绕过 cwd）
    readonly env?: Readonly<Record<string, string>> | null; // 可选环境变量（open hook 提供）
  }, // 结束输入视图
  meta: MultiRepoMeta, // 当前工作区权威元数据
  workspaceId?: string | null, // 可选工作区 ID（用于实时重算 project_led 授权范围摘要）
): Promise<{ readonly allowed: boolean; readonly reason?: string }> { // 返回是否允许作为 Lead 及拒绝原因
  const rawCwd = typeof subject.cwd === "string" ? subject.cwd.trim() : ""; // 读取并修剪工作目录
  if (!rawCwd) { // 缺少 cwd 归属上下文一律 fail-closed 拒绝
    return { allowed: false, reason: "[LEAD_ONLY_TOOL] 缺少当前会话工作目录归属上下文，拒绝执行服务拓扑操作。" }; // 拒绝缺上下文调用
  } // 结束空 cwd 检查

  const ledMode = resolveAssistantLedMode(meta);
  // V2：默认 assistant_led 模式下 Hermes 为唯一项目主控，严禁给研发工作区内任何会话授予第二 Lead 角色与工具
  if (ledMode === "assistant_led") {
    return {
      allowed: false,
      reason: "[ASSISTANT_LED_NO_SECOND_LEAD] 当前工作区由 Hermes 个人助理作为唯一项目主控，不向工作区内会话授予第二 Lead 权限。",
    };
  }

  // S6：project_led 模式下严格要求已 ready + 仅允许已激活唯一独立项目主控（含非子 Agent 的 handoff 后继）且最新开发授权范围有效
  if (ledMode === "project_led") {
    if (resolveWorkspacePlanningPhase(meta) !== "ready") {
      return {
        allowed: false,
        reason: "[DEV_AUTHORIZATION_REQUIRED] [PROJECT_LED_UNIQUE_LEAD_REQUIRED] project_led 模式工作区尚未就绪并完成开发授权，禁止普通会话获取主控权限。",
      };
    }
    const uniqueLeadId =
      meta.devLeadSession?.status === "active" && meta.devLeadSession.agentId?.trim()
        ? meta.devLeadSession.agentId.trim()
        : null;
    const ownerAgentId = meta.projectState?.owner.ownerAgentId?.trim() || null;
    const callerId = typeof subject.agentId === "string" && subject.agentId.trim() ? subject.agentId.trim() : null;
    const fromAgentId = getStringField(subject.labels ?? undefined, HANDOFF_FROM_AGENT_LABEL);
    const isSubagent = Boolean(
      subject.parentAgentId || getStringField(subject.labels ?? undefined, "paseo.parent-agent-id"),
    );

    const effectiveWorkspaceId =
      (typeof workspaceId === "string" && workspaceId.trim() ? workspaceId.trim() : null) ??
      getStringField(subject.metadata ?? undefined, "multiRepoWorkspaceId");
    const devAuth = meta.projectState?.owner.devAuthorization;
    const currentScopeDigest = effectiveWorkspaceId
      ? computeDevAuthorizationScopeDigest(effectiveWorkspaceId, meta)
      : null;
    const isAuthValid =
      devAuth?.status === "authorized" &&
      Boolean(devAuth.verifiedScopeDigest) &&
      (currentScopeDigest === null || devAuth.verifiedScopeDigest === currentScopeDigest);

    const matchesUniqueLead =
      Boolean(uniqueLeadId) &&
      Boolean(callerId) &&
      !isSubagent &&
      (callerId === uniqueLeadId || (Boolean(fromAgentId) && fromAgentId === uniqueLeadId)) &&
      (!ownerAgentId ||
        ownerAgentId === uniqueLeadId ||
        callerId === ownerAgentId ||
        (Boolean(fromAgentId) && fromAgentId === ownerAgentId));

    if (!matchesUniqueLead) {
      if (!isAuthValid && !uniqueLeadId) {
        return {
          allowed: false,
          reason: "[DEV_AUTHORIZATION_REQUIRED] [PROJECT_LED_UNIQUE_LEAD_REQUIRED] project_led 模式尚未完成开发授权并启动唯一独立项目主控，禁止普通根会话冒充 Lead。",
        };
      }
      return {
        allowed: false,
        reason: "[PROJECT_LED_UNIQUE_LEAD_REQUIRED] project_led 模式仅允许已激活的唯一独立项目主控执行此操作，禁止普通根会话冒充 Lead。",
      };
    }

    if (!isAuthValid) {
      return {
        allowed: false,
        reason: "[DEV_AUTHORIZATION_REQUIRED] 当前工作区开发授权已失效或仓库范围已变化，请先经个人助理重新完成开发授权后再执行派工或拓扑操作。",
      };
    }
  }

  const isUnlockedSession = Boolean(
    subject.agentId && isUnlockedPlanningSessionAgent(subject.agentId, subject.labels ?? undefined, meta),
  );
  const rawMetaRole = getStringField(subject.metadata ?? undefined, "multiRepoRole"); // 读取元数据角色
  const rawLabelRole = // 读取标签角色（仅用于校验，不用于绕过 cwd）
    getStringField(subject.labels ?? undefined, "paseo.multi-repo.role") ??
    getStringField(subject.labels ?? undefined, "multiRepo.role") ??
    getStringField(subject.labels ?? undefined, "multi-repo-role");
  const rawEnvRole = getStringField(subject.env ?? undefined, "PASEO_MULTI_REPO_ROLE"); // 读取环境变量角色
  const metaRole = isUnlockedSession && rawMetaRole === "planning-readonly" ? null : rawMetaRole;
  const labelRole = isUnlockedSession && rawLabelRole === "planning-readonly" ? null : rawLabelRole;
  const envRole = isUnlockedSession && rawEnvRole === "planning-readonly" ? null : rawEnvRole;
  const isExplicitLead = metaRole === "lead" || labelRole === "lead" || envRole === "lead"; // 是否显式声明 lead
  const hasRepoHint = Boolean( // 是否携带任意子仓定位标记
    getStringField(subject.metadata ?? undefined, "multiRepoRepoAlias") ||
      getStringField(subject.metadata ?? undefined, "multiRepoRepoId") ||
      getStringField(subject.metadata ?? undefined, "multiRepoWorktreePath") ||
      getStringField(subject.labels ?? undefined, "paseo.multi-repo.repo-alias") ||
      getStringField(subject.labels ?? undefined, "multi-repo-alias") ||
      getStringField(subject.labels ?? undefined, "paseo.multi-repo.repo-id"),
  ); // 结束子仓标记检查

  if (metaRole === "service-worker" || labelRole === "service-worker" || envRole === "service-worker") { // 显式 Service Worker 一律拒绝
    return { allowed: false, reason: "[LEAD_ONLY_TOOL] 仅多仓 Lead 会话可执行此服务拓扑操作，Service Worker 禁止调用。" }; // 返回拒绝说明
  } // 结束显式 Worker 拒绝
  if (!isExplicitLead && hasRepoHint) { // 未显式声明 lead 但携带子仓标记按 fail-closed 拒绝
    return { allowed: false, reason: "[LEAD_ONLY_TOOL] 当前会话绑定了子仓标记且非显式 Lead，禁止执行服务拓扑操作。" }; // 返回拒绝说明
  } // 结束子仓标记拒绝
  if (
    (metaRole !== null && metaRole !== "lead") ||
    (labelRole !== null && labelRole !== "lead") ||
    (envRole !== null && envRole !== "lead")
  ) { // 任何非 lead 角色标记一律拒绝
    return { allowed: false, reason: "[LEAD_ONLY_TOOL] 当前会话角色不是 Lead，禁止执行服务拓扑操作。" }; // 返回拒绝说明
  } // 结束非 lead 角色拒绝

  // 严禁任何显式 lead 标记绕过 cwd 校验：必须确认不在任意子仓内且规范化 cwd 严格等于聚合根 meta.rootDir
  const inSubRepo = await matchRepoByCwd(rawCwd, meta.repos); // 检查是否位于任一子仓 worktree 内
  if (inSubRepo) { // 处于子仓目录一律拒绝
    return { allowed: false, reason: `[LEAD_ONLY_TOOL] 当前会话目录位于子仓 "${inSubRepo.alias}"，禁止执行服务拓扑操作。` }; // 返回子仓拒绝说明
  } // 结束子仓目录拒绝

  const [normCwd, normRootDir] = await Promise.all([ // 并发归一化 cwd 与聚合根物理路径
    realpathSafe(rawCwd), // 归一化会话目录
    realpathSafe(meta.rootDir), // 归一化聚合根目录
  ]); // 结束路径归一化
  if (normCwd !== normRootDir) { // 正向归属判定：仅当规范化 cwd 严格等于当前聚合根目录才放行
    return { allowed: false, reason: "[LEAD_ONLY_TOOL] 当前会话目录未位于当前多仓聚合根目录，拒绝执行服务拓扑操作。" }; // 返回非聚合根拒绝说明
  } // 结束正向聚合根校验

  return { allowed: true }; // 全部正向归属与角色检查通过
} // 结束 evaluatePositiveLeadAuthority

async function assertLeadCallerForLifecycleTool( // 改动原因：复用统一正向 Lead 归属判定，彻底收紧 dispatch 权限边界与 open hook 对齐（P1-03 / S6）；业务背景：DEC-MRS001-02 防提权双保险；影响范围：multi_repo_spawn_service_agent / open_terminal / list_projects / attach_service / detach_service
  agent: PluginHookAgent, // 调用方 Agent 元数据（正式契约含 cwd 与 metadata，不含保证存在的 labels）
  meta: MultiRepoMeta, // 当前工作区权威元数据
  workspaceId?: string | null, // 工作区 ID（用于核验最新开发授权范围摘要）
): Promise<string | null> { // 允许调用返回 null，拒绝返回中文错误说明
  const maybeRuntimeLabels = // 仅检测运行时可能附带的 labels 中的否定标记，绝不依赖其放行
    "labels" in agent && (agent as { labels?: unknown }).labels && typeof (agent as { labels?: unknown }).labels === "object"
      ? ((agent as { labels?: Readonly<Record<string, unknown>> }).labels ?? undefined)
      : undefined; // 无 labels 时为 undefined
  const decision = await evaluatePositiveLeadAuthority( // 复用与 agent.open.before 完全一致的正向 Lead 判定
    {
      agentId: agent.id, // 识别已解锁的原规划会话、唯一独立项目主控及其 handoff 后继
      parentAgentId: agent.parentAgentId, // 拒绝子 Agent 冒充唯一主控
      cwd: agent.cwd, // 正向核验 cwd === meta.rootDir
      metadata: agent.metadata, // 核验正式契约 metadata
      labels: maybeRuntimeLabels, // 仅用于拒绝非 Lead/Worker 标签
    },
    meta,
    workspaceId ?? agent.workspaceId,
  ); // 结束统一判定
  return decision.allowed ? null : (decision.reason ?? "[LEAD_ONLY_TOOL] 仅当前多仓聚合根 Lead 可执行此操作。"); // 透传明确中文拒绝说明
} // 结束 assertLeadCallerForLifecycleTool

async function listRegisteredGitProjects( // 改动原因：按 `@getpaseo/protocol` 0.18.1 真实 `{ requestId, projects }` 与 `projectId/projectDisplayName/projectRootPath/projectKind` 构建白名单（P0-02）；业务背景：CONTRACT-MRS001-T1/T2 统一白名单权威来源，修复正常宿主合法项目全部被排除；影响范围：multi_repo_list_projects / multi_repo_attach_service
  paseo: ProvisionerPaseoApi, // Paseo 服务端 API
): Promise<Array<{ id: string; displayName: string; repoRoot: string }>> { // 返回归一化后的已注册 Git 项目数组
  const raw = await paseo.projects?.list?.(); // 查询当前 Host 注册项目
  const entries: readonly ProvisionerProjectListEntry[] = Array.isArray(raw) // 主路径优先读取真实协议 `raw.projects`，最小兼容数组与旧 `raw.entries`
    ? raw // 兼容直接数组形态
    : raw && "projects" in raw && Array.isArray(raw.projects) // 真实 `@getpaseo/protocol` 0.18.1 `{ requestId, projects }` 主路径
      ? raw.projects // 读取权威 projects 数组
      : raw && "entries" in raw && Array.isArray(raw.entries) // 历史单测最小兼容路径
        ? raw.entries // 读取兼容 entries 数组
        : []; // 无能力或空响应回退空数组

  const result: Array<{ id: string; displayName: string; repoRoot: string }> = []; // 收集有效 Git 项目
  for (const entry of entries) { // 过滤仅保留 projectKind === "git" 且含合法项目 ID 与权威根目录的条目
    if (entry.projectKind !== "git") continue; // 严格排除 non_git / directory 等非 Git 项目
    const projectId = (entry.projectId ?? entry.id ?? "").trim(); // 主路径读取真实协议 projectId（兼容旧 id）
    const repoRoot = (entry.projectRootPath ?? entry.rootPath ?? "").trim(); // 读取服务端权威项目根路径
    if (!projectId || !repoRoot) continue; // 跳过残缺条目
    const displayName = // 优先读取 projectCustomName / projectDisplayName（兼容旧 displayName），兜底目录名与 ID
      (entry.projectCustomName ?? entry.projectDisplayName ?? entry.displayName ?? "").trim() ||
      path.basename(repoRoot) ||
      projectId;
    result.push({ // 追加规范化项目项
      id: projectId, // 权威项目 ID
      displayName, // 规范展示名
      repoRoot, // 权威主仓路径
    }); // 结束追加
  } // 结束遍历
  return result; // 返回过滤后的 Git 项目列表
} // 结束 listRegisteredGitProjects

function buildBoundedNotificationData( // 改动原因：构造严格 <= 1024 UTF-8 字节的通知 data 载荷（DEC-MRS001-03）；业务背景：满足 Paseo notifications.send 协议硬限与 TC-MRS001-24 断言；影响范围：sendLifecycleNotification
  payload: { workspaceId: string; action: "attach" | "detach"; alias: string; branch: string; actorAgentId: string }, // 原始通知数据
): Record<string, string> { // 返回保证 JSON UTF-8 长度 <= 1024B 的纯键值对象
  const full: Record<string, string> = { // 优先携带完整定位字段
    workspaceId: payload.workspaceId, // 工作区 ID
    action: payload.action, // 动作类型
    alias: payload.alias, // 子仓别名
    branch: payload.branch, // 目标分支
    actorAgentId: payload.actorAgentId, // 发起 Agent ID
  }; // 结束完整对象构造
  if (Buffer.byteLength(JSON.stringify(full), "utf8") <= MAX_NOTIFICATION_DATA_BYTES) { // 未超 1024B 直接返回
    return full; // 返回完整数据
  } // 结束上限检查
  const compact: Record<string, string> = { // 超限时缩减至核心标识并截断长字段
    workspaceId: payload.workspaceId.slice(0, 128), // 截断工作区 ID
    action: payload.action, // 动作类型
    alias: payload.alias.slice(0, 64), // 截断子仓别名
    branch: payload.branch.slice(0, 128), // 截断分支名
  }; // 结束精简对象
  if (Buffer.byteLength(JSON.stringify(compact), "utf8") <= MAX_NOTIFICATION_DATA_BYTES) { // 精简后满足上限直接返回
    return compact; // 返回精简数据
  } // 结束二次检查
  return { workspaceId: payload.workspaceId.slice(0, 128), action: payload.action }; // 最终兜底极简载荷
} // 结束 buildBoundedNotificationData

async function sendLifecycleNotification( // 改动原因：在主状态提交成功后发送非致命桌面通知（DEC-MRS001-03）；业务背景：key 含 randomUUID 防 60s/同毫秒去重，失败仅写日志与 notice 绝不回滚；影响范围：multi_repo_attach_service / multi_repo_detach_service
  notifications: PluginNotifications | undefined, // 可选宿主通知通道
  params: { // 通知内容参数
    workspaceId: string; // 目标工作区 ID
    action: "attach" | "detach"; // 增删动作
    alias: string; // 目标子仓别名
    branch: string; // 目标分支
    reason: string; // 业务原因
    actorAgentId: string; // 发起 Lead ID
  }, // 结束参数定义
): Promise<string> { // 返回供工具写入结果的中文 notice 文本
  if (!notifications) { // 未注入通知通道时直接返回成功提示
    return `服务 "${params.alias}" ${params.action === "attach" ? "挂载" : "移除"}已提交（当前环境未配置通知通道，无需 reload）。`; // 返回无通知通道提示
  } // 结束通道判空

  const nonce = crypto.randomUUID(); // 生成唯一 UUID 防同毫秒及 60s 窗口去重
  const key = `multi-repo:${params.action}:${params.workspaceId}:${params.alias}:${nonce}`; // 构造唯一通知键
  const data = buildBoundedNotificationData({ // 构造严格 <= 1024B 的结构化 data
    workspaceId: params.workspaceId, // 工作区 ID
    action: params.action, // 动作
    alias: params.alias, // 子仓别名
    branch: params.branch, // 分支名
    actorAgentId: params.actorAgentId, // 发起 Agent ID
  }); // 结束 data 构造
  const title = params.action === "attach" ? `多仓工作区已新增服务：${params.alias}` : `多仓工作区已移除服务：${params.alias}`; // 通知标题
  const body = `${params.action === "attach" ? "Lead 已新增服务" : "Lead 已安全移除服务"} "${params.alias}"（分支 ${params.branch}），原因：${params.reason.slice(0, 120)}`; // 通知摘要正文

  try { // 非致命发送桌面通知
    const sendRes = await notifications.send({ // 调用 Paseo 通知接口
      title, // 标题
      body, // 正文
      key, // 含 randomUUID 的去重键
      open: { type: "workspace", workspaceId: params.workspaceId }, // 点击直达目标工作区
      data, // <= 1024B 附加数据
    }); // 结束发送
    const status = (sendRes as { readonly status: string; readonly reason?: string }).status;
    if (status === "suppressed") {
      const reason = (sendRes as { readonly reason?: string }).reason ?? "focused";
      console.info(
        `[paseo-multi-repo] ${params.action} 服务 "${params.alias}" 桌面通知已被宿主静默抑制（reason=${reason}，非错误）`,
      );
      return `服务 "${params.alias}" ${params.action === "attach" ? "挂载" : "移除"}已提交，桌面通知状态：suppressed（当前聚焦中，非错误，无需 reload）。`;
    }
    return `服务 "${params.alias}" ${params.action === "attach" ? "挂载" : "移除"}已提交，桌面通知状态：${status}（无需 reload）。`; // 返回成功 notice
  } catch (err) { // 通知发送失败绝不回滚已提交状态，仅记录告警日志并透出降级 notice
    const errMsg = err instanceof Error ? err.message : String(err); // 提取错误消息
    console.warn(`[paseo-multi-repo] ${params.action} 服务 "${params.alias}" 桌面通知发送失败（已降级，不影响已提交状态）:`, err); // 写入服务端告警日志
    return `服务 "${params.alias}" ${params.action === "attach" ? "挂载" : "移除"}已提交，但桌面通知发送失败（已降级，不影响已提交状态）：${errMsg}`; // 返回降级 notice
  } // 结束异常捕获
} // 结束 sendLifecycleNotification

// 改动原因：独立定义 T3 严格入参 Schema（CONTRACT-MRS001-T3）；业务背景：在真实 Tool 入口即直接拒收多余 force 与 acknowledgeTerminalCheckWarning，绝不静默剥离；影响范围：multi_repo_detach_service
const DetachServiceToolInputSchema = z // 构造严格模式入参校验器
  .object({ // 仅允许 repoAlias 与 reason 两个字段
    repoAlias: SafeAliasSchema.describe("待移除子仓库别名"), // 安全子仓别名
    reason: z.string().trim().min(1, "移除原因不能为空").max(500, "移除原因不能超过 500 字").describe("移除服务的业务原因（1-500 字）"), // 必填移除原因
  }) // 结束字段声明
  .strict(); // 严格模式：多余字段（含 force 与 acknowledgeTerminalCheckWarning）直接失败

// 改动原因：独立定义 T2 入参 Schema（CONTRACT-MRS001-T2）；业务背景：同时支持真实 Tool 分发校验与 handler 兜底校验；影响范围：multi_repo_attach_service
const AttachServiceToolInputSchema = z.object({ // 定义挂载服务工具入参
  projectId: z.string().trim().min(1, "projectId 不能为空").describe("当前 Host 已注册的 Git 项目 ID"), // 已注册 Git 项目 ID
  reason: z.string().trim().min(1, "挂载原因不能为空").max(500, "挂载原因不能超过 500 字").describe("新增服务的业务原因（1-500 字）"), // 必填挂载原因
  alias: SafeAliasSchema.optional().describe("可选：子仓库目录别名，省略则自动推导"), // 可选安全别名
  baseBranch: SafeBranchNameSchema.optional().describe("可选：基准分支，省略默认取项目默认分支"), // 可选基准分支
  branch: SafeBranchNameSchema.optional().describe("可选：新建特性分支名，省略自动对齐工作区需求分支，禁止受保护主干"), // 可选新特性分支
}); // 结束 AttachServiceToolInputSchema 定义

function createMultiRepoTools(
  index: MultiRepoIndex = defaultMultiRepoIndex,
  options: AgentBridgeOptions = {}, // 改动原因：接收通知与设置依赖供 T2/T3 工具复用（IMP-MRS001-03）；业务背景：支持 index.server.ts 注入与单测隔离；影响范围：createMultiRepoTools
): {
  listTool: AgentToolDefinition;
  gitStatusTool: AgentToolDefinition;
  spawnWorkerTool: AgentToolDefinition;
  openTerminalTool: AgentToolDefinition;
  listProjectsTool: AgentToolDefinition; // 改动原因：新增 T1 项目发现工具导出；业务背景：CONTRACT-MRS001-T1；影响范围：createMultiRepoTools 返回结构
  attachServiceTool: AgentToolDefinition; // 改动原因：新增 T2 挂载服务工具导出；业务背景：CONTRACT-MRS001-T2；影响范围：createMultiRepoTools 返回结构
  detachServiceTool: AgentToolDefinition; // 改动原因：新增 T3 安全移除服务工具导出；业务背景：CONTRACT-MRS001-T3；影响范围：createMultiRepoTools 返回结构
  submitPlanTool: AgentToolDefinition; // 改动原因：新增 MRA-002 只读规划提案提交工具导出；影响范围：createMultiRepoTools 返回结构
} {
  const migrationState = options.migrationState ?? createSessionLinkMigrationState();
  const listTool = defineAgentTool({
    name: "multi_repo_list",
    title: "List Multi-Repo Repositories",
    description: "列出当前多仓聚合工作区下的所有子仓库别名、分支、基准分支与绝对 worktree 路径。",
    input: z.object({}),
    async execute(_input, { agent, paseo }: AgentToolContext) {
      const workspaceId = requireMultiRepoWorkspace(agent);
      const meta = await readMultiRepoMetaForWorkspace(paseo, workspaceId, index);
      if (!meta) {
        return {
          isError: true,
          text: `工作区 (${workspaceId}) 不是多仓工作区。`,
        };
      }
      const repos = meta.repos.map((r) => ({
        id: r.id,
        alias: r.alias,
        branch: r.branch,
        baseBranch: r.baseBranch,
        worktreePath: r.worktreePath,
        repoRoot: r.repoRoot,
      }));
      return {
        text: JSON.stringify({ workspaceId, slug: meta.slug, rootDir: meta.rootDir, repos }, null, 2),
        structuredContent: { workspaceId, slug: meta.slug, rootDir: meta.rootDir, repos },
      };
    },
  });

  const gitStatusTool = defineAgentTool({
    name: "multi_repo_git_status",
    title: "Multi-Repo Git Status",
    description:
      "查询多仓工作区实时 Git 变更状态：传入 repoAlias 返回该子仓的 Staged/Unstaged/Untracked/Commits 明细；不传则返回全部子仓变更摘要。",
    input: z.object({
      repoAlias: z.string().min(1).optional().describe("可选：目标子仓别名，不传则查询全部子仓摘要"),
    }),
    async execute(input, { agent, paseo }: AgentToolContext) {
      const workspaceId = requireMultiRepoWorkspace(agent);
      const api = paseo as unknown as ProvisionerPaseoApi;
      if (input.repoAlias) {
        const meta = await readMultiRepoMetaForWorkspace(paseo, workspaceId, index);
        if (!meta) {
          return { isError: true, text: `工作区 (${workspaceId}) 不是多仓工作区。` };
        }
        const target = meta.repos.find((r) => r.alias === input.repoAlias);
        if (!target) {
          return {
            isError: true,
            text: `未找到别名为 "${input.repoAlias}" 的子仓库（可用别名：${meta.repos.map((r) => r.alias).join(", ")}）`,
          };
        }
        const changes = await getRepoChanges(api, workspaceId, target.id);
        return {
          text: JSON.stringify(changes, null, 2),
          structuredContent: changes,
        };
      }

      const summary = await getWorkspaceSummary(api, workspaceId);
      return {
        text: JSON.stringify(summary, null, 2),
        structuredContent: summary,
      };
    },
  });

  const spawnWorkerTool = defineAgentTool({
    name: "multi_repo_spawn_service_agent",
    title: "Spawn Multi-Repo Service Agent",
    description:
      "在指定子仓库的隔离 worktree 内启动一个 Service Worker 子 Agent，并归属当前聚合工作区与当前 Lead 父子关系。",
    input: z.object({
      repoAlias: z.string().min(1).describe("目标子仓库别名（如 svc-a）"),
      title: z.string().trim().min(1).max(100).describe("子 Agent 标题（自动添加 [<alias>] 前缀）"),
      prompt: z.string().min(1).describe("发给子仓 Worker 的完整任务指令与验收要求"),
      provider: z.string().min(1).optional().describe("可选 provider 或 provider/model；默认继承当前 Lead"),
      modeId: z.string().optional().describe("可选模式 ID"),
      thinkingOptionId: z.string().optional().describe("可选思考档位 ID"),
    }),
    async execute(input, { agent, paseo }: AgentToolContext) {
      const workspaceId = requireMultiRepoWorkspace(agent);
      const meta = await readMultiRepoMetaForWorkspace(paseo, workspaceId, index, { fresh: true });
      if (!meta) {
        return { isError: true, text: `工作区 (${workspaceId}) 不是多仓工作区。` };
      }
      if (isPlanningReadonlyAgent(agent, meta)) {
        return {
          isError: true,
          text: PLANNING_READONLY_FORBIDDEN_MSG,
          structuredContent: { ok: false, code: "PLANNING_READONLY_FORBIDDEN", message: PLANNING_READONLY_FORBIDDEN_MSG },
        };
      }
      const roleError = await assertLeadCallerForLifecycleTool(agent, meta, workspaceId);
      if (roleError) {
        return {
          isError: true,
          text: roleError,
          structuredContent: { ok: false, code: extractErrorCode(roleError), message: roleError },
        };
      }
      const target = meta.repos.find((r) => r.alias === input.repoAlias);
      if (!target) {
        return {
          isError: true,
          text: `未找到别名为 "${input.repoAlias}" 的子仓库（可用别名：${meta.repos.map((r) => r.alias).join(", ")}）`,
        };
      }
      if (target.role === "reference") {
        return {
          isError: true,
          text: `[REFERENCE_REPO_READONLY] 子仓 "${target.alias}" 为只读参考仓，禁止创建可写 Service Worker。`,
          structuredContent: { ok: false, code: "REFERENCE_REPO_READONLY", repoAlias: target.alias },
        };
      }

      const providerRes = await resolveNormalizedProviderModel(input.provider, paseo, agent);
      if (!providerRes.ok) {
        return {
          isError: true,
          text: providerRes.error,
        };
      }

      const prefixedTitle = input.title.startsWith(`[${target.alias}]`)
        ? input.title
        : `[${target.alias}] ${input.title}`;

      // 普通非助理多仓工作区保持原有旧链不变
      if (!isV2ManagedAssistantWorkspace(meta)) {
        // S1: 显式写入持久化 metadata 与 labels，防止 Paseo 0.18.1 覆写 cwd 回聚合父目录时发生 Worker 越权提权为 Lead
        const createOptions = {
          config: {
            provider: providerRes.providerModel,
            ...(input.modeId ? { modeId: input.modeId } : {}),
            ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
          },
          cwd: target.worktreePath,
          parent: agent.id,
          workspaceId,
          title: prefixedTitle,
          prompt: input.prompt,
          metadata: {
            multiRepoRole: "service-worker",
            multiRepoRepoId: target.id,
            multiRepoRepoAlias: target.alias,
            multiRepoWorktreePath: target.worktreePath,
          },
          labels: {
            "paseo.multi-repo.role": "service-worker",
            "paseo.multi-repo.repo-id": target.id,
            "paseo.multi-repo.repo-alias": target.alias,
          },
        } as PaseoAgentCreateOptions & { workspaceId: string };

        const created = await paseo.agents.create(createOptions);
        // S1: Paseo 0.18.1 绑定 workspaceId 创建 Agent 时可能将实际进程 cwd 覆写为聚合根目录，
        // 返回值必须诚实反映宿主实际 cwd（回退 meta.rootDir），并单独透出目标子仓 targetWorktreePath。
        const actualCwd =
          typeof created.cwd === "string" && created.cwd.trim().length > 0
            ? created.cwd
            : meta.rootDir;
        const result = {
          agentId: created.id,
          workspaceId,
          repoId: target.id,
          repoAlias: target.alias,
          cwd: actualCwd,
          targetWorktreePath: target.worktreePath,
          title: prefixedTitle,
        };
        return {
          text: `已在子仓 "${target.alias}" 创建 Service Worker (${created.id}): ${prefixedTitle}（目标子仓路径: ${target.worktreePath}，实际进程 cwd: ${actualCwd}）`,
          structuredContent: result,
        };
      }

      // R04：助理受管 project_led 主控调用旧派工工具必须复用同等逐仓可核规范、授权范围核验、单飞互斥与唯一执行者落盘绑定
      const typedPaseo = paseo as unknown as AiSessionPlanningPaseoApi;
      const projectsMemoryRootDir = options.projectsMemoryRootDir ?? options.planningDeps?.projectsMemoryRootDir;
      const spawnKey = `${workspaceId}\0${target.id}`;

      const lock1 = await withWorkspaceLock(workspaceId, async () => {
        const { meta: lockedMeta } = await readWorkspaceMultiRepoMeta(typedPaseo, workspaceId, { strictRefresh: true });
        if (isPlanningReadonlyAgent(agent, lockedMeta)) {
          return {
            ok: false as const,
            code: "PLANNING_READONLY_FORBIDDEN",
            text: PLANNING_READONLY_FORBIDDEN_MSG,
          };
        }
        const lockedRoleErr = await assertLeadCallerForLifecycleTool(agent, lockedMeta, workspaceId);
        if (lockedRoleErr) {
          return {
            ok: false as const,
            code: extractErrorCode(lockedRoleErr),
            text: lockedRoleErr,
          };
        }
        const lockedTarget = lockedMeta.repos.find((r) => r.alias === input.repoAlias);
        if (!lockedTarget) {
          return {
            ok: false as const,
            code: "REPO_NOT_IN_WORKSPACE",
            text: `[REPO_NOT_IN_WORKSPACE] 子仓 "${input.repoAlias}" 不在已确认工作区成员中`,
          };
        }
        if (lockedTarget.role === "reference") {
          return {
            ok: false as const,
            code: "REFERENCE_REPO_READONLY",
            text: `[REFERENCE_REPO_READONLY] 子仓 "${lockedTarget.alias}" 为只读参考仓，禁止创建可写 Service Worker。`,
          };
        }

        const existingMember = lockedMeta.projectState?.members.find((m) => m.repoId === lockedTarget.id);
        const loadedStandards = await loadRepoStandardsForMember(lockedTarget, {
          previous: existingMember?.standards,
          includeExcerpts: false,
          projectsMemoryRootDir,
        });
        if (!hasVerifiableRepoStandards(loadedStandards.snapshot)) {
          return {
            ok: false as const,
            code: "STANDARDS_UNVERIFIABLE",
            text: `[STANDARDS_UNVERIFIABLE] 子仓 "${lockedTarget.alias}" 规范目录不可访问或缺少真实可核规范依据（status=${loadedStandards.snapshot.status}），禁止创建执行者`,
          };
        }

        const lockedExisting = existingMember?.executor;
        if (lockedExisting?.agentId && lockedExisting.status !== "stopped") {
          return {
            ok: false as const,
            code: "EXECUTOR_ALREADY_BOUND",
            text: `[EXECUTOR_ALREADY_BOUND] 子仓 "${lockedTarget.alias}" 已有活跃执行者 (${lockedExisting.agentId})，禁止重复创建`,
          };
        }
        if (inFlightProjectLedSpawns.has(spawnKey)) {
          return {
            ok: false as const,
            code: "EXECUTOR_ALREADY_BOUND",
            text: `[EXECUTOR_ALREADY_BOUND] 子仓 "${lockedTarget.alias}" 已有在途执行者创建，禁止并发重复派工`,
          };
        }

        inFlightProjectLedSpawns.add(spawnKey);
        return {
          ok: true as const,
          preMeta: lockedMeta,
          preScopeDigest: computeDevAuthorizationScopeDigest(workspaceId, lockedMeta),
          target: lockedTarget,
          loadedStandards,
        };
      });

      if (!lock1.ok) {
        return {
          isError: true,
          text: lock1.text,
          structuredContent: { ok: false, code: lock1.code, repoAlias: input.repoAlias, message: lock1.text },
        };
      }

      let newlySpawnedAgentId: string | null = null;
      let bindingPersisted = false;
      try {
        const promptSha256 = crypto.createHash("sha256").update(input.prompt, "utf8").digest("hex");
        const dispatchId = `lead_disp_${crypto
          .createHash("sha256")
          .update(`${workspaceId}:${lock1.target.id}:${lock1.preScopeDigest}:${lock1.loadedStandards.snapshot.digest}:${promptSha256}`)
          .digest("hex")
          .slice(0, 20)}`;

        // R04：先创建空会话（不随 create 附带 prompt），待复核绑定与索引落盘后再发送首任务，杜绝首回合早于索引完成丢失结果
        const createOptions = {
          config: {
            provider: providerRes.providerModel,
            ...(input.modeId ? { modeId: input.modeId } : {}),
            ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
          },
          cwd: lock1.target.worktreePath,
          parent: agent.id,
          workspaceId,
          title: prefixedTitle,
          metadata: {
            multiRepoRole: "service-worker",
            multiRepoWorkspaceId: workspaceId,
            multiRepoRepoId: lock1.target.id,
            multiRepoRepoAlias: lock1.target.alias,
            multiRepoWorktreePath: lock1.target.worktreePath,
            multiRepoStandardsDigest: lock1.loadedStandards.snapshot.digest,
            ...buildFlatAssistantRouteMetadata(lock1.preMeta),
          },
          labels: {
            "paseo.multi-repo.role": "service-worker",
            "paseo.multi-repo.workspace-id": workspaceId,
            "paseo.multi-repo.repo-id": lock1.target.id,
            "paseo.multi-repo.repo-alias": lock1.target.alias,
          },
        } as PaseoAgentCreateOptions & { workspaceId: string };

        const created = await paseo.agents.create(createOptions);
        newlySpawnedAgentId = created.id;

        let boundExecutor!: RepoExecutorState;
        await withWorkspaceLock(workspaceId, async () => {
          const { handle, meta: lockedMeta } = await readWorkspaceMultiRepoMeta(typedPaseo, workspaceId, {
            strictRefresh: true,
          });
          const lockedRoleErr = await assertLeadCallerForLifecycleTool(agent, lockedMeta, workspaceId);
          if (lockedRoleErr) {
            throw new Error(lockedRoleErr);
          }
          const currentScopeDigest = computeDevAuthorizationScopeDigest(workspaceId, lockedMeta);
          if (currentScopeDigest !== lock1.preScopeDigest) {
            throw new Error(
              "[DEV_AUTHORIZATION_REQUIRED] 锁内复核发现仓库范围或开发授权已变更，已中止绑定并回收新建执行者",
            );
          }
          if (!lockedMeta.repos.some((r) => r.id === lock1.target.id)) {
            throw new Error(`[REPO_NOT_IN_WORKSPACE] 子仓 "${lock1.target.alias}" 在派工期间已被移除，已中止绑定`);
          }
          const lockedExisting = lockedMeta.projectState?.members.find((m) => m.repoId === lock1.target.id)?.executor;
          if (lockedExisting?.agentId && lockedExisting.status !== "stopped" && lockedExisting.agentId !== created.id) {
            throw new Error(
              `[EXECUTOR_ALREADY_BOUND] 子仓 "${lock1.target.alias}" 已有活跃执行者 (${lockedExisting.agentId})，禁止覆盖`,
            );
          }

          const nowIso = new Date().toISOString();
          const synced = await syncProjectStateWithRepos(lockedMeta, {
            workspaceId,
            refreshStandards: false,
            projectsMemoryRootDir,
          });
          if (!synced) {
            throw new Error("[PROJECT_STATE_MISSING] 缺少项目状态，无法绑定执行者");
          }

          boundExecutor = {
            agentId: created.id,
            role: "service-worker",
            status: "bound",
            cwd: lock1.target.worktreePath,
            boundAt: nowIso,
            updatedAt: nowIso,
            standardsDigest: lock1.loadedStandards.snapshot.digest,
            standardsVerified: true,
            taskDelivery: {
              dispatchId,
              status: "not_dispatched",
              deliveryChannel: "agent_send",
              clientMessageId: dispatchId,
              promptSha256,
            },
          };

          const nextMembers = synced.members.map((m) =>
            m.repoId === lock1.target.id
              ? {
                  ...m,
                  standards: lock1.loadedStandards.snapshot,
                  executor: boundExecutor,
                  updatedAt: nowIso,
                }
              : m,
          );
          const nextStateDraft: AssistantProjectState = {
            ...synced,
            members: nextMembers,
            updatedAt: nowIso,
          };
          const nextState: AssistantProjectState = {
            ...nextStateDraft,
            stage: computeDerivedProjectStage(lockedMeta, nextStateDraft),
          };
          const nextMeta: MultiRepoMeta = { ...lockedMeta, projectState: nextState };
          await persistWorkspaceMetaWithRollback(handle, lockedMeta, nextMeta, "agentBridge:spawnServiceAgent");
          // 先完成持久化与索引发布，再释放工作区锁发送首任务，保证 agent.turn.after 立即可认领且不互等
          index.set(workspaceId, nextMeta);
        });
        bindingPersisted = true;

        // 绑定已落盘，后续发信异常不得回收已绑定会话
        newlySpawnedAgentId = null;
        let sendError: unknown;
        let sendOk = false;
        const agentHandle = paseo.agents?.ref?.(created.id);
        if (typeof agentHandle?.send !== "function") {
          sendError = new Error("[EXECUTOR_TASK_DELIVERY_FAILED] 宿主未暴露 agents.ref().send()，无法发送首任务");
        } else {
          try {
            await sendInitialWithQueueBehavior((msg, opts) => agentHandle.send!(msg, opts), input.prompt, dispatchId);
            sendOk = true;
          } catch (err) {
            sendError = err;
          }
        }

        const deliveryStatus: "dispatched" | "delivery_unknown" | "failed" = sendOk
          ? "dispatched"
          : isLeadInitialSendUnknownError(sendError)
            ? "delivery_unknown"
            : "failed";
        const sendErrText = sendError
          ? sanitizeSecrets(sendError instanceof Error ? sendError.message : String(sendError)).slice(0, 400)
          : undefined;

        const TERMINAL_STATUSES = new Set<RepoExecutorState["status"]>(["failed", "completed", "stopped"]);
        let eventToDeliver: AssistantProjectEvent | undefined;
        const updatedMeta = await withWorkspaceLock(workspaceId, async () => {
          const { handle, meta: lockedMeta } = await readWorkspaceMultiRepoMeta(typedPaseo, workspaceId, {
            strictRefresh: true,
          });
          const nowIso = new Date().toISOString();
          const currentMember = lockedMeta.projectState?.members.find((m) => m.repoId === lock1.target.id);
          const currentExec = currentMember?.executor?.agentId === created.id ? currentMember.executor : boundExecutor;
          const alreadyTerminal = TERMINAL_STATUSES.has(currentExec.status);
          const nextStatus: RepoExecutorState["status"] = alreadyTerminal
            ? currentExec.status
            : sendOk
              ? "running"
              : deliveryStatus === "delivery_unknown"
                ? "bound"
                : "failed";

          const nextTaskDelivery = {
            dispatchId,
            status: deliveryStatus,
            deliveryChannel: "agent_send" as const,
            clientMessageId: dispatchId,
            promptSha256,
            ...(sendOk ? { dispatchedAt: nowIso } : {}),
            ...(sendErrText ? { error: sendErrText } : {}),
          };
          boundExecutor = {
            ...currentExec,
            status: nextStatus,
            updatedAt: nowIso,
            taskDelivery: nextTaskDelivery,
          };

          const synced = await syncProjectStateWithRepos(lockedMeta, {
            workspaceId,
            refreshStandards: false,
            projectsMemoryRootDir,
          });
          if (!synced) {
            throw new Error("[PROJECT_STATE_MISSING] 缺少项目状态，无法回写派单回执");
          }
          const nextMembers = synced.members.map((m) =>
            m.repoId === lock1.target.id
              ? {
                  ...m,
                  standards: lock1.loadedStandards.snapshot,
                  executor: boundExecutor,
                  updatedAt: nowIso,
                }
              : m,
          );
          let nextStateDraft: AssistantProjectState = {
            ...synced,
            members: nextMembers,
            updatedAt: nowIso,
          };
          const currentScopeDigest = computeDevAuthorizationScopeDigest(workspaceId, lockedMeta);
          if (
            nextStateDraft.acceptanceStatus === "verified" &&
            !evaluateAcceptanceReadiness(lockedMeta, nextStateDraft, currentScopeDigest).ok
          ) {
            nextStateDraft = { ...nextStateDraft, acceptanceStatus: "unverified" };
          }
          const nextState: AssistantProjectState = {
            ...nextStateDraft,
            stage: computeDerivedProjectStage(lockedMeta, nextStateDraft),
          };
          const withState: MultiRepoMeta = { ...lockedMeta, projectState: nextState };
          let nextMeta: MultiRepoMeta = withState;
          // 首回合若已由 agent.turn.after 写入终态事件，则不再追加滞后的 running 事件
          if (!alreadyTerminal) {
            const appended = appendEventToOutbox(
              withState,
              {
                dedupKey: `executor_bound:${workspaceId}:${lock1.target.id}:${created.id}:${dispatchId}`,
                kind: "executor_updated",
                workspaceId,
                summary: sendOk
                  ? `项目主控已为子仓 ${lock1.target.alias} 绑定并派发任务至执行者 (${created.id})，规范摘要已核验`
                  : `项目主控已绑定子仓 ${lock1.target.alias} 执行者 (${created.id})，首任务投递${deliveryStatus === "delivery_unknown" ? "状态未知待对账" : "失败"}：${sendErrText ?? "未知错误"}`,
                requiresUserConfirmation: false,
                devAuthorizationRequired: false,
                payload: {
                  repoAlias: lock1.target.alias,
                  agentId: created.id,
                  role: "service-worker",
                  readonly: false,
                  status: nextStatus,
                  taskDispatched: sendOk,
                  dispatchId,
                  deliveryStatus,
                  standardsDigest: lock1.loadedStandards.snapshot.digest,
                  ...(sendErrText ? { errorMessage: sendErrText } : {}),
                },
              },
              nowIso,
            );
            if (!appended.duplicate) eventToDeliver = appended.event;
            nextMeta = { ...withState, assistantEvents: appended.outbox };
          }
          await persistWorkspaceMetaWithRollback(handle, lockedMeta, nextMeta, "agentBridge:spawnServiceAgentSend");
          index.set(workspaceId, nextMeta);
          return nextMeta;
        });

        if (eventToDeliver) {
          await deliverAndPersistAssistantEvent(typedPaseo, workspaceId, updatedMeta, eventToDeliver, {
            assistantEventHub: options.planningDeps?.assistantEventHub ?? defaultAssistantEventHub,
            index,
          }).catch(() => {});
        }

        const actualCwd =
          typeof created.cwd === "string" && created.cwd.trim().length > 0
            ? created.cwd
            : lock1.preMeta.rootDir;
        if (!sendOk) {
          const code =
            deliveryStatus === "delivery_unknown"
              ? "EXECUTOR_TASK_DELIVERY_UNKNOWN"
              : "EXECUTOR_TASK_DELIVERY_FAILED";
          const msg = `[${code}] 执行者 (${created.id}) 已绑定，但首任务发送${deliveryStatus === "delivery_unknown" ? "回执未知（请先对账勿重建）" : "失败"}：${sendErrText ?? "未知错误"}`;
          return {
            isError: true,
            text: msg,
            structuredContent: {
              ok: false,
              code,
              agentId: created.id,
              workspaceId,
              repoId: lock1.target.id,
              repoAlias: lock1.target.alias,
              cwd: actualCwd,
              targetWorktreePath: lock1.target.worktreePath,
              standardsDigest: lock1.loadedStandards.snapshot.digest,
              boundExecutor,
              message: msg,
            },
          };
        }

        const result = {
          agentId: created.id,
          workspaceId,
          repoId: lock1.target.id,
          repoAlias: lock1.target.alias,
          cwd: actualCwd,
          targetWorktreePath: lock1.target.worktreePath,
          title: prefixedTitle,
          standardsDigest: lock1.loadedStandards.snapshot.digest,
          boundExecutor,
        };
        return {
          text: `已在子仓 "${lock1.target.alias}" 创建并绑定 Service Worker (${created.id}): ${prefixedTitle}（目标子仓路径: ${lock1.target.worktreePath}，实际进程 cwd: ${actualCwd}）`,
          structuredContent: result,
        };
      } catch (err) {
        let msg = sanitizeSecrets(err instanceof Error ? err.message : String(err ?? "派发执行者失败"));
        if (!bindingPersisted && newlySpawnedAgentId) {
          const archiveRes = await archiveAgentWithConfirmation(paseo, newlySpawnedAgentId);
          if (!archiveRes.confirmed) {
            msg = `[EXECUTOR_CLEANUP_UNCONFIRMED] ${msg}；新建空会话 (${newlySpawnedAgentId}) 回收未确认（${archiveRes.error ?? "未知错误"}）`;
          }
        }
        return {
          isError: true,
          text: msg,
          structuredContent: {
            ok: false,
            code: extractErrorCode(msg),
            repoAlias: lock1.target.alias,
            ...(newlySpawnedAgentId ? { unconfirmedAgentId: newlySpawnedAgentId } : {}),
            message: msg,
          },
        };
      } finally {
        inFlightProjectLedSpawns.delete(spawnKey);
      }
    },
  });

  const openTerminalTool = defineAgentTool({
    name: "multi_repo_open_terminal",
    title: "Open Multi-Repo Terminal",
    description: "在指定子仓库的 worktree 目录下创建一个属于当前多仓工作区的交互终端。",
    input: z.object({
      repoAlias: z.string().min(1).describe("目标子仓库别名"),
      name: z.string().optional().describe("可选终端标签名"),
      command: z.string().optional().describe("可选启动命令"),
      args: z.array(z.string()).optional().describe("可选命令参数"),
    }),
    async execute(input, { agent, paseo }: AgentToolContext) {
      const workspaceId = requireMultiRepoWorkspace(agent);
      const meta = await readMultiRepoMetaForWorkspace(paseo, workspaceId, index, { fresh: true });
      if (!meta) {
        return { isError: true, text: `工作区 (${workspaceId}) 不是多仓工作区。` };
      }
      if (isPlanningReadonlyAgent(agent, meta)) {
        return {
          isError: true,
          text: PLANNING_READONLY_FORBIDDEN_MSG,
          structuredContent: { ok: false, code: "PLANNING_READONLY_FORBIDDEN", message: PLANNING_READONLY_FORBIDDEN_MSG },
        };
      }
      const roleError = await assertLeadCallerForLifecycleTool(agent, meta, workspaceId);
      if (roleError) {
        return {
          isError: true,
          text: roleError,
          structuredContent: { ok: false, code: extractErrorCode(roleError), message: roleError },
        };
      }
      const target = meta.repos.find((r) => r.alias === input.repoAlias);
      if (!target) {
        return {
          isError: true,
          text: `未找到别名为 "${input.repoAlias}" 的子仓库（可用别名：${meta.repos.map((r) => r.alias).join(", ")}）`,
        };
      }
      // R12：助理受管只读参考仓严格拒绝打开终端或执行终端命令（仅允许只读查询）
      if (target.role === "reference" && isV2ManagedAssistantWorkspace(meta)) {
        return {
          isError: true,
          text: `[REFERENCE_REPO_READONLY] 子仓 "${target.alias}" 为只读参考仓，禁止打开终端或执行终端命令（仅允许只读查询）。`,
          structuredContent: {
            ok: false,
            code: "REFERENCE_REPO_READONLY",
            repoAlias: target.alias,
            readonly: true,
          },
        };
      }

      const terminal = await paseo.terminals.create({
        workspaceId,
        cwd: target.worktreePath,
        name: input.name ?? target.alias,
        ...(input.command ? { command: input.command } : {}),
        ...(input.args ? { args: input.args } : {}),
      });
      const result = {
        terminalId: terminal.id,
        workspaceId,
        repoAlias: target.alias,
        cwd: target.worktreePath,
      };
      return {
        text: `已在子仓 "${target.alias}" (${target.worktreePath}) 打开终端 (${terminal.id})`,
        structuredContent: result,
      };
    },
  });

  const listProjectsTool = defineAgentTool({ // 改动原因：实现 CONTRACT-MRS001-T1 `multi_repo_list_projects`；业务背景：供容器 Lead 发现当前 Host 已注册 Git 项目、默认分支与同源已挂载状态；影响范围：server/agent-bridge.ts
    name: "multi_repo_list_projects", // 契约工具名
    title: "List Registered Git Projects", // 工具标题
    description: "列出当前 Host 已注册的 Git 项目，并发探测默认分支（可选含本地/远端分支列表），并标注是否已挂载到当前多仓工作区。", // 工具描述
    input: z.object({ // 声明入参 Schema
      includeBranches: z.boolean().default(false).describe("可选：是否一并返回 localBranches 与 remoteBranches（默认 false）"), // 可选是否展开完整分支列表
    }), // 结束入参定义
    async execute(rawInput, { agent, paseo }: AgentToolContext) { // 执行项目发现
      const workspaceId = requireMultiRepoWorkspace(agent); // 校验工作区绑定
      const meta = await readMultiRepoMetaForWorkspace(paseo, workspaceId, index, { fresh: true }); // 读取当前多仓权威元数据
      if (!meta) { // 非多仓工作区直接拒收
        return { isError: true, text: `工作区 (${workspaceId}) 不是多仓工作区。` }; // 返回错误
      } // 结束非多仓校验
      if (!isPlanningReadonlyAgent(agent, meta)) { // 允许 planning-readonly 会话调用只读项目发现工具
        const roleError = await assertLeadCallerForLifecycleTool(agent, meta, workspaceId); // 兜底角色校验防 Worker 越权直调
        if (roleError) { // 非 Lead 直接拒绝
          return { isError: true, text: roleError, structuredContent: { ok: false, code: "LEAD_ONLY_TOOL", message: roleError } }; // 零副作用拒绝
        } // 结束角色校验
      } // 结束 planning-readonly 放行判断

      const includeBranches = Boolean((rawInput as { includeBranches?: boolean } | undefined)?.includeBranches); // 解析是否需要返回完整分支列表
      const api = paseo as unknown as ProvisionerPaseoApi; // 转为服务端接口视图
      const gitProjects = await listRegisteredGitProjects(api); // 仅获取 projectKind==="git" 的已注册项目

      // 预先建立当前工作区已挂载成员的 realpath 与 --git-common-dir 映射，用于 O(1) 同源标注
      const attachedByRealRoot = new Map<string, string>(); // 物理主仓路径 -> 已挂别名
      const attachedByCommonDir = new Map<string, string>(); // 物理 common-dir -> 已挂别名
      await mapWithConcurrency(meta.repos, PROJECT_PROBE_CONCURRENCY, async (repo) => { // 同样受 <=4 并发保护解析已挂仓身份
        const realRoot = await realpathSafe(repo.repoRoot); // 解析已挂主仓物理路径
        attachedByRealRoot.set(realRoot, repo.alias); // 登记主仓映射
        const commonDir = (await resolveGitCommonDirSafe(repo.repoRoot)) ?? (await resolveGitCommonDirSafe(repo.worktreePath)); // 解析已挂仓 common-dir
        if (commonDir) { // 成功解析时登记同源映射
          attachedByCommonDir.set(commonDir, repo.alias); // 登记 common-dir 映射
        } // 结束 common-dir 登记
      }); // 结束已挂仓身份预计算

      // 并发上限严格 <= 4 探测每个项目的默认分支（或完整分支列表）及同源挂载标记
      const projects = await mapWithConcurrency(gitProjects, PROJECT_PROBE_CONCURRENCY, async (project) => { // 按并发度 4 探测各已注册 Git 项目
        const candidateRealRoot = await realpathSafe(project.repoRoot); // 归一化候选项目实路径
        const candidateCommonDir = await resolveGitCommonDirSafe(project.repoRoot); // 解析候选项目 common-dir（识别 linked worktree）
        const attachedAlias = // 按 realpath 与 common-dir 双维度匹配已挂载别名
          attachedByRealRoot.get(candidateRealRoot) ?? // 先比对主仓物理路径（含软链）
          (candidateCommonDir ? attachedByCommonDir.get(candidateCommonDir) : undefined); // 再比对同源 common-dir
        const alreadyAttached = Boolean(attachedAlias); // 是否已挂载至当前工作区

        if (includeBranches) { // 需要完整分支列表时复用 listBranches
          const branchInfo = await listBranches(project.repoRoot).catch(async () => ({ // 探测失败时降级仅探默认分支
            defaultBranch: await detectProjectDefaultBranch(project.repoRoot), // 回退默认分支探测
            localBranches: [] as string[], // 空本地分支数组
            remoteBranches: [] as string[], // 空远端分支数组
          })); // 结束降级处理
          return { // 返回带分支清单的项目条目
            projectId: project.id, // 项目 ID
            displayName: project.displayName, // 展示名
            repoRoot: project.repoRoot, // 项目根目录
            defaultBranch: branchInfo.defaultBranch, // 默认分支
            alreadyAttached, // 同源已挂载标记
            ...(attachedAlias ? { attachedAlias } : {}), // 命中时返回已挂载别名
            localBranches: branchInfo.localBranches, // 本地分支数组
            remoteBranches: branchInfo.remoteBranches, // 远端分支数组
          }; // 结束条目构造
        } // 结束 includeBranches=true 分支

        const defaultBranch = await detectProjectDefaultBranch(project.repoRoot); // 默认轻量模式仅探测 defaultBranch
        return { // 返回轻量项目条目
          projectId: project.id, // 项目 ID
          displayName: project.displayName, // 展示名
          repoRoot: project.repoRoot, // 项目根目录
          defaultBranch, // 默认分支
          alreadyAttached, // 同源已挂载标记
          ...(attachedAlias ? { attachedAlias } : {}), // 命中时返回已挂载别名
        }; // 结束轻量条目构造
      }); // 结束受限并发项目探测

      return { // 返回结构化项目列表
        text: JSON.stringify({ projects }, null, 2), // JSON 文本输出
        structuredContent: { projects }, // 结构化载荷
      }; // 结束返回
    }, // 结束 execute
  }); // 结束 listProjectsTool 定义

  const attachServiceTool = defineAgentTool({ // 改动原因：实现 CONTRACT-MRS001-T2 `multi_repo_attach_service`；业务背景：供容器 Lead 安全动态挂载已注册 Git 服务、强制新特性分支、写审计并发非致命通知；影响范围：server/agent-bridge.ts
    name: "multi_repo_attach_service", // 契约工具名
    title: "Attach Multi-Repo Service", // 工具标题
    description: "将当前 Host 已注册的 Git 项目作为新服务挂载到当前多仓工作区（强制新建非主干特性分支，不触发 reload）。", // 工具描述
    input: AttachServiceToolInputSchema, // 绑定标准入参 Schema
    async execute(rawInput, { agent, paseo }: AgentToolContext) { // 执行动态服务挂载
      const parsedInput = AttachServiceToolInputSchema.safeParse(rawInput); // handler 内兜底校验入参合法性（含 reason 1..500）
      if (!parsedInput.success) { // 入参非法直接拒绝
        const msg = parsedInput.error.issues.map((issue) => issue.message).join("；") || "入参校验失败"; // 拼接中文错误说明
        return { isError: true, text: msg, structuredContent: { ok: false, code: "INVALID_INPUT", message: msg } }; // 零副作用拒绝
      } // 结束入参校验
      const input = parsedInput.data; // 取出规范化后的入参

      const workspaceId = requireMultiRepoWorkspace(agent); // 校验工作区绑定
      const meta = await readMultiRepoMetaForWorkspace(paseo, workspaceId, index, { fresh: true }); // 读取当前工作区权威元数据
      if (!meta) { // 非多仓工作区直接拒收
        return { isError: true, text: `工作区 (${workspaceId}) 不是多仓工作区。` }; // 返回错误
      } // 结束非多仓校验
      if (isPlanningReadonlyAgent(agent, meta)) {
        return {
          isError: true,
          text: PLANNING_READONLY_FORBIDDEN_MSG,
          structuredContent: { ok: false, code: "PLANNING_READONLY_FORBIDDEN", message: PLANNING_READONLY_FORBIDDEN_MSG },
        };
      }
      const roleError = await assertLeadCallerForLifecycleTool(agent, meta, workspaceId); // 兜底角色校验防 Worker 越权调用
      if (roleError) { // 非 Lead 直接拒绝
        return { isError: true, text: roleError, structuredContent: { ok: false, code: "LEAD_ONLY_TOOL", message: roleError } }; // 零副作用拒绝
      } // 结束角色校验

      const api = paseo as unknown as ProvisionerPaseoApi; // 转为服务端 API 视图
      const gitProjects = await listRegisteredGitProjects(api); // 获取当前 Host 权威已注册 Git 项目白名单
      const project = gitProjects.find((item) => item.id === input.projectId); // 仅按 projectId 精确命中已注册 Git 项目（拒裸路径与非 Git）
      if (!project) { // 未在当前 Host 注册或非 Git 项目一律拒绝
        const msg = `[PROJECT_NOT_REGISTERED] 项目 "${input.projectId}" 未在当前 Host 注册为 Git 项目，请先在 Paseo 中注册后再挂载。`; // 构造标准错误码文本
        return { isError: true, text: msg, structuredContent: { ok: false, code: "PROJECT_NOT_REGISTERED", message: msg } }; // 零副作用零通知拒绝
      } // 结束白名单校验

      const defaultBranch = await detectProjectDefaultBranch(project.repoRoot); // 探测项目默认分支
      const baseBranch = input.baseBranch ?? defaultBranch ?? "main"; // 省略 baseBranch 时默认取项目默认分支（空仓兜底 main）

      let targetBranch: string; // 待创建的新特性分支名
      if (input.branch) { // 显式指定目标分支时严格校验受保护主干与本地已存在分支
        if (isProtectedBranchName(input.branch, defaultBranch)) { // 禁止受保护主干（defaultBranch/main/master/develop/release/*）
          const msg = `[PROTECTED_BRANCH_FORBIDDEN] 禁止 Agent 直接检出受保护分支 "${input.branch}"，请改用新的特性分支名（如 feat/...）。`; // 构造受保护分支错误码
          return { isError: true, text: msg, structuredContent: { ok: false, code: "PROTECTED_BRANCH_FORBIDDEN", message: msg } }; // 零副作用拒绝
        } // 结束受保护主干拦截
        if (await localBranchExists(project.repoRoot, input.branch)) { // 禁止复用已存在的本地分支
          const msg = `[BRANCH_ALREADY_EXISTS] 本地分支 "${input.branch}" 已存在，请更换新的特性分支名。`; // 构造已存在分支错误码
          return { isError: true, text: msg, structuredContent: { ok: false, code: "BRANCH_ALREADY_EXISTS", message: msg } }; // 零副作用拒绝
        } // 结束已存在分支拦截
        targetBranch = input.branch; // 校验通过采用显式分支名
      } else { // 省略 branch 时自动对齐当前工作区需求分支并在冲突时自动追加后缀
        targetBranch = await resolveDefaultAttachBranch(meta, project.repoRoot, defaultBranch); // 生成对齐且无冲突的新特性分支名
      } // 结束目标分支解析

      const targetAlias = input.alias ?? suggestAgentRepoAlias(path.basename(project.repoRoot) || project.displayName || project.id, meta.repos.map((r) => r.alias)); // 省略 alias 时自动生成安全唯一别名
      const settings = options.readLatestSettings ? await options.readLatestSettings() : DEFAULT_MULTI_REPO_SETTINGS; // 读取最新受管工作区根目录配置

      try { // 调用 T1 锁内安全挂载逻辑（含同源去重、原子双写、滚动审计、更新索引与发射拓扑事件）
        const attached = await attachRepo( // 执行核心挂载
          api, // 服务端 API
          { // 构造 AttachRepoRawInput
            workspaceId, // 工作区 ID
            repo: { // 目标子仓配置
              projectId: project.id, // 服务端权威项目 ID
              repoRoot: project.repoRoot, // 服务端权威主仓路径
              alias: targetAlias, // 安全唯一别名
              baseBranch, // 基准分支
              branch: targetBranch, // 新特性分支
            }, // 结束子仓配置
            reason: input.reason, // 写入滚动审计的业务原因
          }, // 结束入参
          { // 构造突变选项
            baseDir: settings.workspaceBaseDir, // 受管工作区根目录
            index, // 同步更新进程内索引
            actor: { type: "agent", agentId: agent.id }, // 显式标记 Agent 来源与会话 ID
            createBranchOnly: true, // 改动原因：Agent T2 路径强制锁内原子仅新建分支防 TOCTOU 回退检出既有分支（P1-09）；业务背景：CONTRACT-MRS001-T2 强制新建非主干特性分支；影响范围：attachServiceTool
          }, // 结束选项
        ); // 结束 attachRepo 调用

        const notice = await sendLifecycleNotification(options.notifications, { // 仅在主状态已提交后非致命发送通知（失败绝不回滚）
          workspaceId, // 工作区 ID
          action: "attach", // 挂载动作
          alias: attached.added.alias, // 新挂别名
          branch: attached.added.branch, // 新建分支
          reason: input.reason, // 业务原因
          actorAgentId: agent.id, // 发起 Lead ID
        }); // 结束通知发送

        const payload = { // 组装 CONTRACT-MRS001-T2 约定输出（绝不调用 reload）
          workspaceId, // 工作区 ID
          added: attached.added, // 新增成员绑定
          repos: attached.meta.repos, // 最新全量拓扑数组
          notice, // 非致命通知与状态提示
        }; // 结束载荷组装
        return { // 返回成功结果
          text: JSON.stringify(payload, null, 2), // JSON 文本
          structuredContent: payload, // 结构化载荷
        }; // 结束返回
      } catch (err) { // 业务拒绝或挂载失败绝不发送通知
        const message = err instanceof Error ? err.message : String(err); // 提取异常文本
        const code = extractErrorCode(message); // 提取标准错误码
        return { // 返回受控错误结果
          isError: true, // 标记错误
          text: message, // 透传原始含错误码文本
          structuredContent: { ok: false, code, message }, // 结构化错误响应
        }; // 结束错误返回
      } // 结束异常捕获
    }, // 结束 execute
  }); // 结束 attachServiceTool 定义

  const detachServiceTool = defineAgentTool({ // 改动原因：实现 CONTRACT-MRS001-T3 `multi_repo_detach_service`；业务背景：严格 .strict() 禁 force/acknowledgeTerminalCheckWarning + handler 双保险 + 实时全护栏与非致命通知；影响范围：server/agent-bridge.ts
    name: "multi_repo_detach_service", // 契约工具名
    title: "Detach Multi-Repo Service", // 工具标题
    description: "从当前多仓工作区安全移除指定成员服务（严禁 force 与跳过终端检查，受末仓/活跃会话/终端/Git 安全护栏保护，不触发 reload）。", // 工具描述
    input: DetachServiceToolInputSchema, // 绑定 .strict() 严格入参 Schema
    async execute(rawInput, { agent, paseo }: AgentToolContext) { // 执行安全移除
      // handler 层双保险：即使调用方绕过 Zod Schema 直调 execute，也立即拒收任何 force 字段
      const rawRecord = rawInput && typeof rawInput === "object" ? (rawInput as Record<string, unknown>) : null; // 检查原始入参对象
      if (rawRecord && Object.prototype.hasOwnProperty.call(rawRecord, "force") && rawRecord.force !== undefined) { // 拦截任意显式传入的 force 字段
        const msg = "[FORCE_FORBIDDEN_FOR_AGENT] Agent 严禁强制移除成员服务，请由用户确认后在 UI 操作"; // 标准禁止强删错误码
        return { // 零副作用拒绝
          isError: true, // 标记错误
          text: msg, // 错误文本
          structuredContent: { ok: false, code: "FORCE_FORBIDDEN_FOR_AGENT", message: msg }, // 结构化错误
        }; // 结束拒绝
      } // 结束 force 双保险拦截

      const parsedInput = DetachServiceToolInputSchema.safeParse(rawInput); // handler 内再经 .strict() 校验防绕过传入多余字段或非法 reason
      if (!parsedInput.success) { // 校验失败立即拒绝
        const msg = parsedInput.error.issues.map((issue) => issue.message).join("；") || "入参校验失败"; // 拼接错误说明
        return { isError: true, text: msg, structuredContent: { ok: false, code: "INVALID_INPUT", message: msg } }; // 零副作用拒绝
      } // 结束二次校验
      const input = parsedInput.data; // 取出严格校验后的入参

      const workspaceId = requireMultiRepoWorkspace(agent); // 校验工作区绑定
      const meta = await readMultiRepoMetaForWorkspace(paseo, workspaceId, index, { fresh: true }); // 读取当前权威元数据
      if (!meta) { // 非多仓工作区直接拒收
        return { isError: true, text: `工作区 (${workspaceId}) 不是多仓工作区。` }; // 返回错误
      } // 结束非多仓校验
      if (isPlanningReadonlyAgent(agent, meta)) {
        return {
          isError: true,
          text: PLANNING_READONLY_FORBIDDEN_MSG,
          structuredContent: { ok: false, code: "PLANNING_READONLY_FORBIDDEN", message: PLANNING_READONLY_FORBIDDEN_MSG },
        };
      }
      const roleError = await assertLeadCallerForLifecycleTool(agent, meta, workspaceId); // 兜底角色校验防 Worker 越权直调
      if (roleError) { // 非 Lead 直接拒绝
        return { isError: true, text: roleError, structuredContent: { ok: false, code: "LEAD_ONLY_TOOL", message: roleError } }; // 零副作用拒绝
      } // 结束角色校验

      const target = meta.repos.find((repo) => repo.alias === input.repoAlias); // 按别名查找目标成员仓
      if (!target) { // 未找到目标子仓直接拒绝
        const msg = `未找到别名为 "${input.repoAlias}" 的子仓库（可用别名：${meta.repos.map((r) => r.alias).join(", ")}）`; // 构造可读错误
        return { isError: true, text: msg, structuredContent: { ok: false, code: "REPO_NOT_FOUND", message: msg } }; // 零副作用拒绝
      } // 结束目标查找

      const api = paseo as unknown as ProvisionerPaseoApi; // 转为服务端 API 视图
      const settings = options.readLatestSettings ? await options.readLatestSettings() : DEFAULT_MULTI_REPO_SETTINGS; // 读取受管工作区根目录配置

      try { // 固定 force: false、acknowledgeTerminalCheckWarning: false 调用 T1 核心安全卸载
        const detached = await detachRepo( // 执行带锁全护栏卸载
          api, // 服务端 API
          { // 固定不可覆盖的安全入参
            workspaceId, // 工作区 ID
            repoId: target.id, // 目标子仓 ID
            force: false, // 严格固定禁止强删
            acknowledgeTerminalCheckWarning: false, // 严格固定禁止跳过终端能力告警
            reason: input.reason, // 写入审计日志的业务原因
          }, // 结束入参
          { // 构造 Agent 突变选项
            baseDir: settings.workspaceBaseDir, // 受管工作区根目录
            index, // 同步更新进程内索引
            actor: { type: "agent", agentId: agent.id }, // 显式标记 Agent 操作者触发终端非 ok fail-closed
            callerAgentId: agent.id, // 透传调用方 Lead ID 用于聚合根豁免
          }, // 结束选项
        ); // 结束 detachRepo 调用

        const notice = await sendLifecycleNotification(options.notifications, { // 主状态已提交后非致命发送通知（失败绝不回滚）
          workspaceId, // 工作区 ID
          action: "detach", // 卸载动作
          alias: target.alias, // 被移除子仓别名
          branch: target.branch, // 被移除子仓分支
          reason: input.reason, // 业务原因
          actorAgentId: agent.id, // 发起 Lead ID
        }); // 结束通知发送

        const payload = { // 组装 CONTRACT-MRS001-T3 成功输出（绝不调用 reload）
          ok: true, // 成功标志
          workspaceId, // 工作区 ID
          removedAlias: target.alias, // 已移除子仓别名
          removedRepoId: detached.removedRepoId, // 已移除子仓 ID
          repos: detached.meta.repos, // 最新全量剩余拓扑
          notice, // 通知与状态说明
        }; // 结束载荷组装
        return { // 返回成功结果
          text: JSON.stringify(payload, null, 2), // JSON 文本
          structuredContent: payload, // 结构化载荷
        }; // 结束返回
      } catch (err) { // 任一安全护栏拒绝时补充结构化 details（PreDetachCheckOutput）且零通知
        const message = err instanceof Error ? err.message : String(err); // 提取错误消息
        const code = extractErrorCode(message); // 提取标准错误码
        const details: PreDetachCheckOutput | undefined = await preDetachCheck( // 尽力查询结构化预检详情供 Lead 汇报用户
          api, // 服务端 API
          { workspaceId, repoId: target.id }, // 目标工作区与子仓
          { callerAgentId: agent.id }, // 保持与卸载一致的调用方豁免语义
        ).catch(() => undefined); // 若因枚举失败本身无法预检则安全省略 details
        const payload = { // 组装 CONTRACT-MRS001-T3 失败输出
          ok: false, // 失败标志
          code, // 标准错误码
          message, // 详细错误原因
          ...(details ? { details } : {}), // 透出完整 PreDetachCheckOutput 供 Lead 汇报
        }; // 结束失败载荷
        return { // 返回受控错误结果
          isError: true, // 标记错误
          text: message, // 透传含错误码消息文本
          structuredContent: payload, // 结构化拒绝载荷
        }; // 结束错误返回
      } // 结束异常捕获
    }, // 结束 execute
  }); // 结束 detachServiceTool 定义

  // MRA-002：只读规划会话提交仓库提案并水合落盘至 pendingPlan
  const submitPlanTool = defineAgentTool({
    name: "multi_repo_submit_plan",
    title: "Submit Multi-Repo Planning Proposal",
    description: "在空多仓只读规划会话中提交或更新建议仓库提案（将自动水合分支与来源并推送到右侧规划面板）。",
    input: z.object({
      summary: z.string().max(4000).optional().describe("规划方案摘要说明"),
      warnings: z.array(z.string()).optional().describe("可选非阻断提示列表"),
      releaseOrder: ReleaseOrderSchema.optional().describe("按上下游拓扑建议的发布顺序（<=50）"),
      mapSnapshotId: z.string().trim().min(1).max(128).optional().describe("服务地图快照 ID"),
      planSource: PlanSourceSchema.describe(
        "规划来源（必填）：service_map=仅服务地图 / ontology=仅领域本体 / hybrid=服务地图+本体 / local_index=回退本地仓库索引（开启硬门禁时将被拒收）",
      ),
      queriedTools: PlanQueriedToolsSchema.optional().describe(
        "实际调用的服务地图/本体只读工具名列表（如 resolveWorkspaceBlueprint、getServiceCard；来源非 local_index 时至少填 1 项）",
      ),
      fallbackReason: z
        .string()
        .trim()
        .max(500)
        .optional()
        .describe("回退本地仓库索引的原因说明（planSource=local_index 时必填；hybrid 可选保留）"),
      repos: z
        .array(
          z.object({
            key: z.string().optional(),
            selected: z.boolean().optional(),
            serviceName: z.string().optional(),
            alias: z.string().min(1).describe("建议子仓目录别名"),
            sourceKind: z.enum(["registered", "local_unregistered", "remote_clone", "unresolved"]).optional(),
            projectId: z.string().nullable().optional(),
            repoRoot: z.string().nullable().optional(),
            gitUrl: z.string().nullable().optional(),
            branchMode: z.enum(["branch-off", "checkout-branch"]).optional(),
            baseBranch: z.string().nullable().optional(),
            branch: z.string().optional().describe("建议工作特性分支名（role=reference 可省略或与 baseBranch 同名）"),
            reason: z.string().optional().describe("选仓理由"),
            role: RepoRoleSchema.optional().describe("仓库角色：write(写主权) / reference(只读参考) / downstream-verify(下游回归)"),
            serviceMeta: RepoServiceMetaSchema.optional().describe("服务地图与领域本体元数据"),
          }),
        )
        .max(50)
        .describe("建议接入的多仓列表"),
    }),
    async execute(rawInput, { agent, paseo }: AgentToolContext) {
      const workspaceId = requireMultiRepoWorkspace(agent);
      const settings = options.readLatestSettings ? await options.readLatestSettings() : DEFAULT_MULTI_REPO_SETTINGS;
      const planningRegistry =
        options.planningRegistry ?? options.planningDeps?.registry ?? defaultAiSessionPlanningRegistry;
      try {
        const res = await submitPlanningProposal(
          paseo as unknown as AiSessionPlanningPaseoApi,
          settings,
          workspaceId,
          rawInput,
          {
            ...options.planningDeps,
            notifications: options.planningDeps?.notifications ?? options.notifications,
            registry: planningRegistry,
            index,
          },
        );
        const fromAgentId = getStringField(getAgentLabels(agent), HANDOFF_FROM_AGENT_LABEL);
        if (needsHandoffSessionLinkMigration(res.meta, fromAgentId, agent.id, "planning")) {
          await migrateHandoffSessionLink(paseo, workspaceId, res.meta, fromAgentId!, agent.id, "planning", {
            index,
            planningRegistry,
            inFlight: migrationState.inFlight,
            completed: migrationState.completed,
          });
        }
        return {
          text: JSON.stringify(
            {
              ok: true,
              workspaceId: res.workspaceId,
              planningPhase: res.planningPhase,
              planVersion: res.pendingPlan.planVersion,
              externalLinkBlocked: res.pendingPlan.externalLinkBlocked ?? false,
              repoCount: res.pendingPlan.repos.length,
            },
            null,
            2,
          ),
          structuredContent: {
            ok: true,
            workspaceId: res.workspaceId,
            planningPhase: res.planningPhase,
            pendingPlan: res.pendingPlan,
          },
        };
      } catch (err) {
        const message = sanitizeSecrets(err instanceof Error ? err.message : String(err));
        return {
          isError: true,
          text: message,
          structuredContent: { ok: false, code: extractErrorCode(message), message },
        };
      }
    },
  });

  return {
    listTool,
    gitStatusTool,
    spawnWorkerTool,
    openTerminalTool,
    listProjectsTool, // 改动原因：导出 T1 工具供 Lead 注入；业务背景：DEC-MRS001-02；影响范围：createMultiRepoTools
    attachServiceTool, // 改动原因：导出 T2 工具供 Lead 注入；业务背景：DEC-MRS001-02；影响范围：createMultiRepoTools
    detachServiceTool, // 改动原因：导出 T3 工具供 Lead 注入；业务背景：DEC-MRS001-02；影响范围：createMultiRepoTools
    submitPlanTool, // 改动原因：导出 MRA-002 提案提交工具供 planning-readonly 注入；影响范围：createMultiRepoTools
  };
}

export interface PlannerMcpFilterAudit { // 改动原因：定义 ai-planner 外部 MCP 过滤审计结构（DEC-MRA001-02 / P1-01）；业务背景：记录被 Fail-Closed 剥离与保留的外部 MCP Server 及其原因，供测试取证与运行期可观测；影响范围：server/agent-bridge.ts
  agentId: string; // 当前打开会话的 Agent ID
  strippedServers: string[]; // 被剥离的外部 MCP Server 名称清单
  retainedServers: string[]; // 通过严格谓词核验保留的外部 MCP Server 名称清单
  reasons: Record<string, string>; // 每个被剥离 Server 的原因说明
} // 结束 PlannerMcpFilterAudit

export type PlannerMcpServerConfig = PluginSessionOpenRequest["mcpServers"][string]; // 改动原因：导出单个 MCP Server 配置契约别名（CR-P1-07）；业务背景：供服务端实例级只读核验器精确绑定实际宿主 MCP Server 配置；影响范围：server/agent-bridge.ts、index.server.ts

export interface McpToolMetadataLike { // 改动原因：定义 MCP tools/list 单条工具最小注解契约（CR-P1-07）；业务背景：基于标准 MCP annotations.readOnlyHint/destructiveHint 做 Fail-Closed 纯只读判定；影响范围：server/agent-bridge.ts
  readonly name: string; // 工具名称
  readonly annotations?: { // MCP 工具行为注解
    readonly readOnlyHint?: boolean; // 显式声明只读工具
    readonly destructiveHint?: boolean; // 显式声明破坏性写工具
  } | null; // 注解可缺省（缺省视为未证明只读）
} // 结束 McpToolMetadataLike

export interface McpReadonlyVerificationResult { // 改动原因：定义单台 MCP Server 只读能力核验结果（CR-P1-07）；业务背景：为 agent.open.before 与审计日志提供结构化核验依据；影响范围：server/agent-bridge.ts、index.server.ts
  readonly verifiedReadonly: boolean; // 是否已证明该实例全部工具纯只读且无破坏性
  readonly reason: string; // 脱敏后的核验结论或拒绝原因码
  readonly toolCount: number; // 实际核验的工具总数
} // 结束 McpReadonlyVerificationResult

export type McpServerReadonlyVerifier = ( // 改动原因：为服务端实例级 MCP 只读核验器补充可选 sessionId 上下文以禁止跨会话永久复用正结果（CR-P1-07）；业务背景：每次新建 Planner 会话必须执行新鲜只读探测，防止远端或本地 MCP 服务原址换版新增写工具后绕过隔离；影响范围：server/agent-bridge.ts、index.server.ts
  serverName: string, // MCP Server 名称
  config: PlannerMcpServerConfig, // 实际宿主传入的 MCP Server 实例配置
  context?: { readonly sessionId?: string }, // 可选当前 Planner 会话标识，严禁跨会话复用缓存正结果
) => Promise<McpReadonlyVerificationResult>; // 返回核验结论

export interface AgentOpenBeforeOptions extends AgentBridgeOptions { // 改动原因：合并 MRA-001 与 MRS-001 的桥接可选项（继承 AgentBridgeOptions）；业务背景：同时支持 AI 规划只读 MCP 核验、强制权限门控以及 MRS-001 通知与最新配置读取，向后兼容旧签名；影响范围：createAgentOpenBeforeHandler / registerAgentBridge / index.server.ts
  getAiSettings?: () => AiWorkspaceSettings | Promise<AiWorkspaceSettings>; // 可选读取最新 AI 设置（获取 readonlyMcpServers）
  onPlannerMcpStripped?: (info: PlannerMcpFilterAudit) => void; // 可选剥离审计回调
  verifyMcpServerReadonly?: McpServerReadonlyVerifier; // 改动原因：生产 plan 模式服务端控制的实例级 MCP 只读能力核验正向来源（CR-P1-07）；业务背景：按实际 MCP Server 配置与工具注解判定纯只读，无法证明者默认剥离；影响范围：createAgentOpenBeforeHandler
  verifyEnforcedPermissionGate?: (providerId: string, modeId: string) => boolean; // 改动原因：服务端复核 (providerId, modeId) 是否经单独核验具备强制权限拦截（CR-P0-01）；业务背景：杜绝仅凭模式名或未核验 metadata 放行混合读写 MCP；影响范围：createAgentOpenBeforeHandler
} // 结束 AgentOpenBeforeOptions

const MCP_READONLY_PROBE_TIMEOUT_MS = 5_000; // 单台 MCP 实例只读探针默认超时 5s（防挂死会话打开）
const MCP_READONLY_CACHE_TTL_MS = 60_000; // 按实例配置指纹缓存只读核验结果 60s
const MCP_TOOLS_LIST_MAX_PAGES = 10; // tools/list 最大分页扫描页数，超限保守 Fail-Closed

/**
 * 改动原因：新增确定性 MCP 工具注解纯只读判定函数（CR-P1-07 / DEC-MRA001-02）；
 * 业务背景：只有当实例返回非空完整工具清单且每个工具均显式声明 `annotations.readOnlyHint === true` 且 `annotations.destructiveHint !== true` 时，才认可该 MCP Server 为纯只读；任意未注解、混合读写、空列表或分页截断一律 Fail-Closed 拒绝。
 * 影响范围：server/agent-bridge.ts 与 tests/agent-bridge.test.ts。
 */
export function evaluateMcpToolsReadonly( // 对一组 MCP 工具元数据执行 Fail-Closed 纯只读判定
  tools: ReadonlyArray<McpToolMetadataLike> | null | undefined, // tools/list 返回的工具集合
  hasMorePages = false, // 是否因超出分页上限仍有未检视工具
): McpReadonlyVerificationResult { // 返回核验结论
  if (hasMorePages) { // 未完整穷举工具清单时无法排除隐藏写工具，严格 Fail-Closed
    return { verifiedReadonly: false, reason: "tools_list_paginated_truncated", toolCount: tools?.length ?? 0 }; // 返回分页截断拒绝
  } // 结束分页截断检查
  if (!Array.isArray(tools) || tools.length === 0) { // 空工具清单或非法载荷无法证明纯只读
    return { verifiedReadonly: false, reason: "empty_or_invalid_tools_list", toolCount: 0 }; // 返回空列表拒绝
  } // 结束空清单检查
  const nonReadonlyTools: string[] = []; // 记录未证明纯只读的工具名
  for (const tool of tools) { // 逐项校验工具行为注解
    const isReadonly = tool?.annotations?.readOnlyHint === true && tool?.annotations?.destructiveHint !== true; // 必须显式只读且非破坏性
    if (!isReadonly) { // 命中混合写、破坏性或未注解工具
      nonReadonlyTools.push(typeof tool?.name === "string" && tool.name.trim() ? tool.name.trim() : "unknown_tool"); // 收集违规工具名
    } // 结束单项判定
  } // 结束工具遍历
  if (nonReadonlyTools.length > 0) { // 存在任一非纯只读工具 -> 整台 Server Fail-Closed 剥离
    return { // 返回混合/未注解拒绝
      verifiedReadonly: false, // 不通过纯只读核验
      reason: `mixed_or_unannotated_tools:${nonReadonlyTools.slice(0, 5).join(",")}`, // 脱敏记录前 5 个非只读工具名
      toolCount: tools.length, // 记录扫描总数
    }; // 结束拒绝返回
  } // 结束违规检查
  return { verifiedReadonly: true, reason: "all_tools_annotated_readonly", toolCount: tools.length }; // 全部工具显式证明纯只读
} // 结束 evaluateMcpToolsReadonly

function buildMcpConfigFingerprint(serverName: string, config: PlannerMcpServerConfig): string { // 生成绑定具体 MCP 实例配置的不可逆 SHA-256 指纹（绝不暴露凭据）
  const canonical = // 按类型归一化实例关键配置字段（排序键值保证确定性）
    config.type === "stdio"
      ? {
          serverName, // Server 名称
          type: config.type, // stdio 传输
          command: config.command, // 可执行命令
          args: config.args ?? [], // 启动参数
          env: Object.entries(config.env ?? {}).sort(([a], [b]) => a.localeCompare(b)), // 环境变量键值（参与哈希防同命令不同凭据/目标复用缓存）
        }
      : {
          serverName, // Server 名称
          type: config.type, // http/sse 传输
          url: config.url, // 远端端点
          headers: Object.entries(config.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)), // 请求头键值（参与哈希）
        };
  return crypto.createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex"); // 输出不可逆指纹
} // 结束 buildMcpConfigFingerprint

function parseJsonRpcResponsePayload(contentType: string, rawBody: string): Record<string, unknown> | null { // 解析 MCP HTTP 返回的 JSON 或 SSE data 帧中的首个 JSON-RPC 响应对象
  const trimmed = rawBody.trim(); // 清理首尾空白
  if (!trimmed) return null; // 空响应返回 null
  if (contentType.toLowerCase().includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) { // 兼容 Streamable HTTP 的 SSE 响应格式
    const lines = trimmed.split(/\r?\n/); // 按行拆分 SSE 帧
    for (const line of lines) { // 逐行提取 data: JSON 载荷
      if (!line.startsWith("data:")) continue; // 跳过非数据行
      const dataStr = line.slice(5).trim(); // 取出 JSON 字符串
      if (!dataStr || dataStr === "[DONE]") continue; // 跳过空数据与结束标记
      try { // 尝试解析单帧 JSON
        const parsed = JSON.parse(dataStr) as unknown; // 解析 JSON-RPC 帧
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) { // 命中对象响应
          const rec = parsed as Record<string, unknown>; // 转为键值记录
          if ("result" in rec || "error" in rec) return rec; // 返回首个带 result/error 的响应帧
        } // 结束对象判断
      } catch { // 忽略非 JSON SSE 行
        // 继续尝试下一行
      } // 结束单行捕获
    } // 结束 SSE 扫描
    return null; // 未找到有效 JSON-RPC 响应
  } // 结束 SSE 分支
  try { // 标准 application/json 响应直接解析
    const parsed = JSON.parse(trimmed) as unknown; // 解析响应体
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) { // 确认对象结构
      return parsed as Record<string, unknown>; // 返回 JSON-RPC 对象
    } // 结束对象校验
  } catch { // 非法 JSON 返回 null
    return null; // 解析失败
  } // 结束 JSON 解析
  return null; // 非对象载荷返回 null
} // 结束 parseJsonRpcResponsePayload

function extractToolsPageFromRpcResult(rpcResponse: Record<string, unknown> | null): { // 从 JSON-RPC tools/list 响应提取工具数组与分页游标
  ok: boolean; // 是否合法结果
  tools: McpToolMetadataLike[]; // 本页工具清单
  nextCursor: string | null; // 下一页游标
} { // 结束返回类型
  if (!rpcResponse || "error" in rpcResponse) { // 响应缺失或返回 JSON-RPC error
    return { ok: false, tools: [], nextCursor: null }; // 返回失败
  } // 结束错误判定
  const result = rpcResponse.result; // 提取 result 对象
  if (!result || typeof result !== "object" || Array.isArray(result)) { // result 非对象
    return { ok: false, tools: [], nextCursor: null }; // 返回失败
  } // 结束 result 校验
  const resultRec = result as Record<string, unknown>; // 转为记录读取字段
  if (!Array.isArray(resultRec.tools)) { // 缺少 tools 数组
    return { ok: false, tools: [], nextCursor: null }; // 返回失败
  } // 结束 tools 校验
  const tools: McpToolMetadataLike[] = []; // 收集本页规范化工具元数据
  for (const rawTool of resultRec.tools) { // 逐项提取名称与注解
    if (!rawTool || typeof rawTool !== "object" || Array.isArray(rawTool)) { // 畸形工具项直接判无效
      return { ok: false, tools: [], nextCursor: null }; // 保守失败
    } // 结束项校验
    const toolRec = rawTool as Record<string, unknown>; // 读取工具对象
    const rawAnnotations = toolRec.annotations && typeof toolRec.annotations === "object" && !Array.isArray(toolRec.annotations)
      ? (toolRec.annotations as Record<string, unknown>)
      : null; // 读取可选注解对象
    tools.push({ // 追加规范工具元数据
      name: typeof toolRec.name === "string" ? toolRec.name : "", // 工具名
      annotations: rawAnnotations
        ? {
            readOnlyHint: rawAnnotations.readOnlyHint === true ? true : rawAnnotations.readOnlyHint === false ? false : undefined, // 严格仅认布尔值
            destructiveHint: rawAnnotations.destructiveHint === true ? true : rawAnnotations.destructiveHint === false ? false : undefined, // 严格仅认布尔值
          }
        : null, // 缺失注解置 null
    }); // 结束追加
  } // 结束工具遍历
  const rawNextCursor = resultRec.nextCursor; // 改动原因：严格对齐 MCP 2025-03-26 分页协议，仅允许省略（undefined）或非空字符串游标，显式 nextCursor: null 立即判协议异常 Fail-Closed（CR-P1-07）；业务背景：防止服务端返回显式 null 或非字符串游标被误当作末页放行而漏检后续页写工具；影响范围：extractToolsPageFromRpcResult
  let nextCursor: string | null = null; // 默认仅在省略 nextCursor（undefined）时视为无下一页
  if (rawNextCursor !== undefined) { // 只要响应携带了 nextCursor 字段（含显式 null），就必须为非空字符串
    if (typeof rawNextCursor !== "string" || rawNextCursor.length === 0) { // 显式 null、数字、对象、布尔或空串均按协议异常 Fail-Closed 剥离整台 Server（CR-P1-07）
      return { ok: false, tools: [], nextCursor: null }; // 拒绝非法分页游标
    } // 结束非法类型拒绝
    nextCursor = rawNextCursor; // 记录合法非空字符串游标
  } // 结束游标合法性校验
  return { ok: true, tools, nextCursor }; // 返回合法分页结果
} // 结束 extractToolsPageFromRpcResult

async function probeHttpMcpServerReadonly( // 针对 Streamable HTTP MCP 实例执行 initialize + tools/list 只读注解探针（CR-P1-07）
  config: Extract<PlannerMcpServerConfig, { type: "http" }>, // HTTP MCP 实例配置
  timeoutMs: number, // 超时毫秒预算
): Promise<McpReadonlyVerificationResult> { // 返回核验结论
  const controller = new AbortController(); // 有界超时控制器
  const timer = setTimeout(() => controller.abort(), timeoutMs); // 超时自动中止请求
  try { // 执行 MCP HTTP 握手与 tools/list 拉取
    const baseHeaders: Record<string, string> = { // 合并宿主配置的请求头与标准 JSON-RPC 头
      ...(config.headers ?? {}), // 透传宿主配置的鉴权/自定义头
      "Content-Type": "application/json", // JSON-RPC 请求体类型
      Accept: "application/json, text/event-stream", // 兼容 JSON 与 SSE 响应
    }; // 结束基础头
    const postRpc = async (payload: Record<string, unknown>, sessionId: string | null): Promise<{ sessionId: string | null; response: Record<string, unknown> | null; okStatus: boolean }> => { // 发送单次 JSON-RPC POST
      const headers = sessionId ? { ...baseHeaders, "Mcp-Session-Id": sessionId } : baseHeaders; // 携带会话 ID（如有）
      const res = await fetch(config.url, { // 发起有界超时请求
        method: "POST", // MCP Streamable HTTP 标准方法
        headers, // 请求头
        body: JSON.stringify(payload), // 序列化 JSON-RPC 载荷
        signal: controller.signal, // 绑定超时信号
      }); // 结束 fetch
      const nextSessionId = res.headers.get("mcp-session-id") ?? sessionId; // 记录服务端签发的会话 ID
      const text = await res.text(); // 读取响应体文本
      return { // 返回解析结果
        sessionId: nextSessionId, // 透传最新会话 ID
        response: parseJsonRpcResponsePayload(res.headers.get("content-type") ?? "", text), // 解析 JSON-RPC 响应
        okStatus: res.ok, // 记录 HTTP 2xx 状态
      }; // 结束返回
    }; // 结束 postRpc

    const initRes = await postRpc( // 1. 发送 MCP initialize 握手
      {
        jsonrpc: "2.0", // 协议版本
        id: 1, // 握手请求 ID
        method: "initialize", // MCP 初始化方法
        params: {
          protocolVersion: "2025-03-26", // MCP 协议版本
          capabilities: {}, // 客户端最小只读探针能力
          clientInfo: { name: "paseo-multi-repo-mcp-verifier", version: "1.0.0" }, // 探针身份标识
        },
      },
      null, // 初始无会话 ID
    ); // 结束 initialize
    if (!initRes.okStatus || !initRes.response || "error" in initRes.response) { // 握手失败严格 Fail-Closed
      return { verifiedReadonly: false, reason: "http_mcp_initialize_failed", toolCount: 0 }; // 返回失败
    } // 结束握手校验
    if (initRes.response.id !== 1) { // 改动原因：严格校验 HTTP JSON-RPC initialize 响应 id 匹配预期请求 ID（CR-P1-07）；业务背景：防止错乱/伪造/缺失 id 的响应污染握手结论；影响范围：probeHttpMcpServerReadonly
      return { verifiedReadonly: false, reason: "http_mcp_initialize_id_mismatch", toolCount: 0 }; // id 缺失或不相等立即 Fail-Closed 剥离
    } // 结束 initialize id 校验

    // 2. 尽力发送 notifications/initialized（不阻断主流程）
    await postRpc({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }, initRes.sessionId).catch(() => undefined); // 忽略通知无响应体

    // 3. 分页拉取全部 tools/list（上限 MCP_TOOLS_LIST_MAX_PAGES）
    const allTools: McpToolMetadataLike[] = []; // 汇总全部工具
    let cursor: string | null = null; // 分页游标
    let hasMorePages = false; // 截断标记
    for (let page = 0; page < MCP_TOOLS_LIST_MAX_PAGES; page += 1) { // 有界分页循环
      const expectedRequestId = 2 + page; // 记录本页 tools/list 预期 JSON-RPC 请求 ID（CR-P1-07）
      const listRes = await postRpc( // 发送 tools/list
        {
          jsonrpc: "2.0", // 协议版本
          id: expectedRequestId, // 递增请求 ID
          method: "tools/list", // 拉取工具元数据清单
          params: cursor ? { cursor } : {}, // 附带游标
        },
        initRes.sessionId, // 透传会话 ID
      ); // 结束 tools/list
      if (!listRes.okStatus) { // HTTP 非 2xx 严格 Fail-Closed
        return { verifiedReadonly: false, reason: "http_mcp_tools_list_http_error", toolCount: allTools.length }; // 返回失败
      } // 结束状态码检查
      if (!listRes.response || listRes.response.id !== expectedRequestId) { // 改动原因：严格校验每页 HTTP JSON-RPC 响应 id 精确等于 expectedRequestId（CR-P1-07）；业务背景：防止失序、错配或缺失 id 的旧响应导致仅凭部分只读清单放行；影响范围：probeHttpMcpServerReadonly
        return { verifiedReadonly: false, reason: "http_mcp_tools_list_id_mismatch", toolCount: allTools.length }; // id 缺失或不匹配一律 Fail-Closed 剥离
      } // 结束 tools/list id 校验
      const parsed = extractToolsPageFromRpcResult(listRes.response); // 提取本页工具与下一页游标
      if (!parsed.ok) { // 返回格式非法严格 Fail-Closed
        return { verifiedReadonly: false, reason: "http_mcp_tools_list_invalid_payload", toolCount: allTools.length }; // 返回失败
      } // 结束载荷校验
      allTools.push(...parsed.tools); // 累积本页工具
      cursor = parsed.nextCursor; // 更新游标
      if (!cursor) break; // 已拉取完毕
      if (page === MCP_TOOLS_LIST_MAX_PAGES - 1) { // 达到最大页数仍有游标，保守标记截断
        hasMorePages = true; // 触发 Fail-Closed
      } // 结束截断判定
    } // 结束分页循环

    return evaluateMcpToolsReadonly(allTools, hasMorePages); // 依据完整注解清单做最终纯只读判定
  } catch (err) { // 任意网络/超时异常严格 Fail-Closed 且脱敏错误
    return {
      verifiedReadonly: false, // 失败保守剥离
      reason: `http_mcp_probe_error:${sanitizeSecrets(err instanceof Error ? err.message : String(err)).slice(0, 120)}`, // 脱敏错误摘要
      toolCount: 0, // 未获取完整工具集
    }; // 结束失败返回
  } finally { // 无条件释放超时定时器
    clearTimeout(timer); // 清理定时器防句柄泄漏
  } // 结束 finally
} // 结束 probeHttpMcpServerReadonly

async function probeStdioMcpServerReadonly( // 针对 Stdio MCP 实例执行无 shell 子进程 initialize + tools/list 只读探针（CR-P1-07）
  config: Extract<PlannerMcpServerConfig, { type: "stdio" }>, // Stdio MCP 实例配置
  timeoutMs: number, // 超时毫秒预算
): Promise<McpReadonlyVerificationResult> { // 返回核验结论
  return new Promise<McpReadonlyVerificationResult>((resolve) => { // 封装短生命周期子进程 JSON-RPC 交互
    let settled = false; // 保证单次结算
    let child: ReturnType<typeof spawn> | null = null; // 保存子进程句柄用于强杀回收
    let stdoutBuffer = ""; // 行缓冲收集 JSON-RPC 响应
    const pendingWaiters = new Map<number, (msg: Record<string, unknown>) => void>(); // 按 JSON-RPC id 路由响应

    const finish = (result: McpReadonlyVerificationResult): void => { // 统一结算并强杀清理子进程与定时器
      if (settled) return; // 幂等防重入
      settled = true; // 锁定结算态
      clearTimeout(timer); // 清理超时定时器
      pendingWaiters.clear(); // 清空等待回调
      if (child && !child.killed) { // 终止临时探针子进程防孤儿进程泄漏
        try { // 先发 SIGTERM 优雅退出
          child.kill("SIGTERM"); // 请求子进程退出
        } catch { // 忽略已退出异常
          // 忽略
        } // 结束终止尝试
      } // 结束子进程清理
      resolve(result); // 返回核验结论
    }; // 结束 finish

    const timer = setTimeout(() => { // 硬超时兜底确保不阻塞会话打开
      finish({ verifiedReadonly: false, reason: "stdio_mcp_probe_timeout", toolCount: 0 }); // 超时 Fail-Closed
    }, timeoutMs); // 结束定时器

    try { // 以 shell: false 启动目标 MCP Server 子进程
      child = spawn(config.command, config.args ?? [], { // 直接传入命令与参数数组防命令注入
        env: { ...process.env, ...(config.env ?? {}) }, // 透传宿主配置的实例环境变量
        stdio: ["pipe", "pipe", "ignore"], // 仅通过 stdin/stdout 通信
        shell: false, // 禁止经 shell 解析
      }); // 结束 spawn
    } catch (err) { // 启动失败严格 Fail-Closed
      finish({
        verifiedReadonly: false, // 失败保守剥离
        reason: `stdio_mcp_spawn_error:${sanitizeSecrets(err instanceof Error ? err.message : String(err)).slice(0, 120)}`, // 脱敏原因
        toolCount: 0, // 零工具
      }); // 结束失败结算
      return; // 立即返回
    } // 结束 spawn 捕获

    child.on("error", (err) => { // 捕获子进程运行错误
      finish({
        verifiedReadonly: false, // Fail-Closed
        reason: `stdio_mcp_process_error:${sanitizeSecrets(err.message).slice(0, 120)}`, // 脱敏错误
        toolCount: 0, // 零工具
      }); // 结束错误结算
    }); // 结束 error 监听

    child.on("close", () => { // 子进程在拿到完整工具清单前提前退出
      finish({ verifiedReadonly: false, reason: "stdio_mcp_closed_prematurely", toolCount: 0 }); // 提前退出 Fail-Closed
    }); // 结束 close 监听

    child.stdout?.setEncoding("utf8"); // 以 UTF-8 解码标准输出
    child.stdout?.on("data", (chunk: string) => { // 逐行解析换行分隔 JSON-RPC 帧
      stdoutBuffer += chunk; // 追加缓冲
      let newlineIdx = stdoutBuffer.indexOf("\n"); // 查找行尾分隔符
      while (newlineIdx !== -1) { // 循环消费完整行
        const line = stdoutBuffer.slice(0, newlineIdx).trim(); // 取出单行文本
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1); // 截断剩余缓冲
        newlineIdx = stdoutBuffer.indexOf("\n"); // 查找下一行
        if (!line) continue; // 跳过空行
        try { // 解析单行 JSON-RPC 消息
          const parsed = JSON.parse(line) as unknown; // 解析 JSON
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) { // 确认对象
            const rec = parsed as Record<string, unknown>; // 转为键值记录
            const id = typeof rec.id === "number" ? rec.id : null; // 提取数字请求 ID
            if (id !== null && pendingWaiters.has(id)) { // 命中等待中的请求
              const cb = pendingWaiters.get(id)!; // 取出回调
              pendingWaiters.delete(id); // 移除已完成等待
              cb(rec); // 投递响应
            } // 结束响应分发
          } // 结束对象判断
        } catch { // 忽略非 JSON 启动日志行
          // 继续读取下一行
        } // 结束单行解析
      } // 结束行消费循环
    }); // 结束 stdout 监听

    const sendRpc = (id: number, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => // 发送请求并等待同 ID 响应
      new Promise<Record<string, unknown>>((res, rej) => { // 返回响应 Promise
        pendingWaiters.set(id, res); // 注册响应回调
        const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`; // 拼装换行分隔 JSON-RPC 帧
        child?.stdin?.write(payload, (writeErr) => { // 写入子进程标准输入
          if (writeErr) { // 写入失败立即拒绝
            pendingWaiters.delete(id); // 清理等待项
            rej(writeErr); // 传递写入异常
          } // 结束写错处理
        }); // 结束 stdin.write
      }); // 结束 sendRpc

    void (async () => { // 顺序执行 initialize -> notifications/initialized -> tools/list
      try { // 执行标准 MCP 探针握手
        const initResp = await sendRpc(1, "initialize", { // 1. 发送 initialize
          protocolVersion: "2025-03-26", // MCP 协议版本
          capabilities: {}, // 最小能力集
          clientInfo: { name: "paseo-multi-repo-mcp-verifier", version: "1.0.0" }, // 客户端标识
        }); // 结束 initialize
        if ("error" in initResp) { // 握手错误 Fail-Closed
          finish({ verifiedReadonly: false, reason: "stdio_mcp_initialize_failed", toolCount: 0 }); // 返回失败
          return; // 退出
        } // 结束握手校验

        child?.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`); // 2. 发送初始化完成通知

        const allTools: McpToolMetadataLike[] = []; // 累积所有工具元数据
        let cursor: string | null = null; // 分页游标
        let hasMorePages = false; // 分页截断标志
        for (let page = 0; page < MCP_TOOLS_LIST_MAX_PAGES; page += 1) { // 3. 分页拉取 tools/list
          const listResp = await sendRpc(2 + page, "tools/list", cursor ? { cursor } : {}); // 发送 tools/list
          const parsed = extractToolsPageFromRpcResult(listResp); // 提取本页工具
          if (!parsed.ok) { // 返回非法 Fail-Closed
            finish({ verifiedReadonly: false, reason: "stdio_mcp_tools_list_invalid_payload", toolCount: allTools.length }); // 返回失败
            return; // 退出
          } // 结束合法性校验
          allTools.push(...parsed.tools); // 追加工具
          cursor = parsed.nextCursor; // 更新游标
          if (!cursor) break; // 拉取完成
          if (page === MCP_TOOLS_LIST_MAX_PAGES - 1) { // 超过分页上限保守 Fail-Closed
            hasMorePages = true; // 置位截断标记
          } // 结束截断判定
        } // 结束分页循环

        finish(evaluateMcpToolsReadonly(allTools, hasMorePages)); // 按完整注解清单得出最终纯只读结论
      } catch (err) { // 交互异常保守 Fail-Closed
        finish({
          verifiedReadonly: false, // Fail-Closed
          reason: `stdio_mcp_probe_error:${sanitizeSecrets(err instanceof Error ? err.message : String(err)).slice(0, 120)}`, // 脱敏错误
          toolCount: 0, // 零工具
        }); // 结束异常结算
      } // 结束 try/catch
    })(); // 启动异步探针流程
  }); // 结束 Promise
} // 结束 probeStdioMcpServerReadonly

/**
 * 改动原因：提供绑定实际宿主 MCP Server 实例配置的纯只读能力探针（CR-P1-07）；
 * 业务背景：生产 plan 模式无强制权限门控时，由服务端按实际传入的 `McpServerConfig`（stdio/http）实时核验全部工具注解，纯只读白名单保留、混合读写或无法证明者一律 Fail-Closed 剥离。
 * 影响范围：server/agent-bridge.ts、index.server.ts 与 tests/agent-bridge.test.ts。
 */
export async function probeMcpServerReadonlyCapability( // 对单台 MCP Server 实例执行只读能力核验
  _serverName: string, // Server 名称（用于审计定位）
  config: PlannerMcpServerConfig, // 实际宿主传入的 MCP Server 实例配置
  options?: { readonly timeoutMs?: number }, // 可选超时预算
): Promise<McpReadonlyVerificationResult> { // 返回结构化核验结果
  const timeoutMs = options?.timeoutMs ?? MCP_READONLY_PROBE_TIMEOUT_MS; // 确定有界超时毫秒
  if (config.type === "http") { // Streamable HTTP MCP 走有界 HTTP JSON-RPC 探针
    return probeHttpMcpServerReadonly(config, timeoutMs); // 执行 HTTP 探针
  } // 结束 HTTP 分支
  if (config.type === "stdio") { // Stdio MCP 走无 shell 短生命周期子进程探针
    return probeStdioMcpServerReadonly(config, timeoutMs); // 执行 Stdio 探针
  } // 结束 Stdio 分支
  return { verifiedReadonly: false, reason: "unsupported_mcp_transport_for_readonly_probe", toolCount: 0 }; // 其余传输（如旧式 sse）无法证明纯只读一律 Fail-Closed 剥离
} // 结束 probeMcpServerReadonlyCapability

/**
 * 改动原因：取消跨会话复用正结果缓存，改为绑定单次 Planner 会话新鲜探测的实例级 MCP 只读核验器（CR-P1-07）；
 * 业务背景：防止服务在配置不变的情况下原址换版新增写工具时，因跨会话缓存复用旧正结果而绕过 Fail-Closed 剥离；同会话内按 (sessionId, configFingerprint) 去重，新会话或无 sessionId 一律实时重探。
 * 影响范围：index.server.ts 与 server/agent-bridge.ts。
 */
export function createCachedMcpReadonlyVerifier(options?: { // 创建按单次 Planner 会话隔离的实例级 MCP 只读核验器
  readonly ttlMs?: number; // 同会话内去重有效时长毫秒数（默认 60s，绝不跨会话复用）
  readonly timeoutMs?: number; // 单次探针超时毫秒数（默认 5s）
  readonly probeFn?: McpServerReadonlyVerifier; // 可选测试注入探针实现
}): McpServerReadonlyVerifier { // 返回可复用的服务端核验器函数
  const ttlMs = options?.ttlMs ?? MCP_READONLY_CACHE_TTL_MS; // 同会话内去重有效时长
  const probeFn: McpServerReadonlyVerifier = options?.probeFn ?? ((name, cfg) => probeMcpServerReadonlyCapability(name, cfg, { timeoutMs: options?.timeoutMs })); // 默认走真实实例探针
  const sessionScopedCache = new Map<string, { readonly expiresAt: number; readonly result: McpReadonlyVerificationResult }>(); // 仅绑定单次 Planner 会话 ID 的有界去重映射

  return async ( // 对单台 MCP Server 实例执行绑定会话的新鲜探测
    serverName: string, // Server 名称
    config: PlannerMcpServerConfig, // 实例配置
    context?: { readonly sessionId?: string }, // 当前 Planner 会话上下文
  ): Promise<McpReadonlyVerificationResult> => { // 返回核验结果
    const sessionId = context?.sessionId?.trim() ?? ""; // 提取当前会话 ID
    const now = Date.now(); // 当前时间戳
    if (!sessionId) { // 未提供会话 ID 时严禁任何正结果缓存，直接执行实时新鲜探测（CR-P1-07）
      return probeFn(serverName, config, context); // 返回新鲜探测结果
    } // 结束无会话直探分支
    const sessionKey = `${sessionId}::${buildMcpConfigFingerprint(serverName, config)}`; // 仅在同一次 Planner 会话内按配置指纹去重，严禁跨会话复用正结果
    const cached = sessionScopedCache.get(sessionKey); // 查询同会话去重项
    if (cached && cached.expiresAt > now) { // 仅限同会话未过期时复用
      return cached.result; // 返回同会话去重结果
    } // 结束同会话命中
    const result = await probeFn(serverName, config, context); // 新会话一律执行真实新鲜实例探针，识别服务原址换版
    if (sessionScopedCache.size >= 64) { // 定期清理过期项防止长期运行内存增长
      for (const [k, v] of sessionScopedCache.entries()) { // 扫描过期缓存
        if (v.expiresAt <= now) sessionScopedCache.delete(k); // 移除过期项
      } // 结束过期清理
      if (sessionScopedCache.size >= 64) { // 仍超限时淘汰最早写入键
        const oldestKey = sessionScopedCache.keys().next().value; // 取队首键
        if (oldestKey !== undefined) sessionScopedCache.delete(oldestKey); // 淘汰最早项
      } // 结束容量兜底
    } // 结束有界维护
    sessionScopedCache.set(sessionKey, { expiresAt: now + ttlMs, result }); // 仅写入当前会话作用域去重表
    return result; // 返回核验结果
  }; // 结束返回函数
} // 结束 createCachedMcpReadonlyVerifier

function readStringArrayField(record: Readonly<Record<string, unknown>> | undefined, key: string): string[] | null { // 改动原因：从 metadata 安全读取字符串数组；业务背景：避免畸形 metadata 导致运行时异常或绕过校验；影响范围：server/agent-bridge.ts
  const val = record?.[key]; // 读取指定字段
  if (!Array.isArray(val)) return null; // 非数组返回 null
  return val.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((s) => s.trim()); // 仅保留非空字符串
} // 结束 readStringArrayField

function isAiPlannerRequest(request: PluginSessionOpenRequest): boolean { // 改动原因：统一识别 MRA-001 后台只读 PlannerAgent 打开请求；业务背景：无论来自 metadata 或 labels，均在最高优先级进入 Fail-Closed 隔离分支，防止落入 Lead/Worker 授予分支；影响范围：createAgentOpenBeforeHandler
  return (
    getStringField(request.metadata, "multiRepoRole") === "ai-planner" || // metadata 主标记
    request.labels?.["paseo.multi-repo.role"] === "ai-planner" // label 辅助标记
  ); // 结束识别判定
} // 结束 isAiPlannerRequest

function isPlanningReadonlyRequest(request: PluginSessionOpenRequest): boolean { // 识别 MRA-002 空多仓只读规划会话
  return (
    request.labels?.["multiRepo.role"] === "planning-readonly" ||
    request.labels?.["paseo.multi-repo.role"] === "planning-readonly" ||
    getStringField(request.metadata, "multiRepoRole") === "planning-readonly"
  );
}

function isPlanningSessionOrHandoffRequest(request: PluginSessionOpenRequest, meta: MultiRepoMeta): boolean {
  if (
    !meta.planningSession?.agentId ||
    meta.planningSession.status === "archived" ||
    meta.planningSession.status === "unlocked"
  ) {
    return false;
  }
  if (meta.planningSession.agentId === request.agentId) return true;
  const fromAgentId = getStringField(getAgentLabels(request), HANDOFF_FROM_AGENT_LABEL);
  return fromAgentId === meta.planningSession.agentId;
}

function buildUnlockedReadyInstruction(meta: MultiRepoMeta): string {
  return [
    `[Multi-Repo Ready] 当前工作区 (slug=${meta.slug}, 根目录: ${meta.rootDir}) 已跳过拉仓并解锁为常规执行态（当前已挂载 ${meta.repos.length} 个子仓库）。`,
    "原只读规划护栏已解除，可正常执行命令、外部 MCP、提单与常规协作任务；若后续需要修改业务代码，可按需通过侧栏或 `multi_repo_attach_service` 挂载子仓库（当前拓扑以 `multi_repo_list` 为准）。",
  ].join("\n");
}

function buildPlanningReadonlyInstruction(requireServiceMapSource = false): string {
  const sourceLine = requireServiceMapSource
    ? "【硬性必查门禁已开启】必须先通过 `pcc` 调用服务地图/本体只读工具（`resolveWorkspaceBlueprint`，缺失时组合 `resolveOntologyEntity(includeBlastRadius=true)` + `getServiceCard` + `getBlastRadius` + `resolveSymbolOwner` + `listServiceAnomalies`；有 PRD 链接时可只读查阅 `Cooper`）；禁止以 `planSource=\"local_index\"` 回退（服务端将 `[SERVICE_MAP_SOURCE_REQUIRED]` 拒收）。"
    : "优先通过已挂载的服务地图/本体只读 MCP 工具（如 `pcc`：`resolveWorkspaceBlueprint`，缺失时组合调用 `resolveOntologyEntity(includeBlastRadius=true)` + `getServiceCard` + `getBlastRadius` + `resolveSymbolOwner` + `listServiceAnomalies`；有 PRD 链接时可只读查阅 `Cooper`）分析影响面与写主权；若工具不可用或失败可回退本地仓库索引，但须申报 `planSource=\"local_index\"` 并必填 `fallbackReason`。";
  const submitLine = requireServiceMapSource
    ? "完成规划后调用 `multi_repo_submit_plan` 提交结构化提案，必填 `planSource`（禁止 `local_index`）与 `queriedTools`（至少 1 个实际调用工具），为各仓标注 `role`（`write` / `reference` / `downstream-verify`）与 `serviceMeta`，并在顶层填写 `releaseOrder` 与 `mapSnapshotId`。"
    : "完成规划后调用 `multi_repo_submit_plan` 提交结构化提案，必填 `planSource`、命中地图/本体时必填 `queriedTools`、回退本地索引时必填 `fallbackReason`，为各仓标注 `role`（`write` / `reference` / `downstream-verify`）与 `serviceMeta`，并在顶层填写 `releaseOrder` 与 `mapSnapshotId`。";
  // 改动原因：在 planning-readonly 每轮注入的 system prompt 中同步前置 grilling 门禁，与 buildPlanningInitialPrompt 和 ~/AGENTS.md 保持一致；影响范围：buildPlanningReadonlyInstruction
  const grillingLine =
    "前置需求拷问门禁（`grilling`）：完成只读影响面查证后，凡需求模糊或涉及跨仓协作、建表/DDL、新 MQ Topic/消费组、新状态机/定时对账任务、预估 `>=300` 行改动（即使已附完整 PRD），写设计契约或调 `multi_repo_submit_plan` 前须先走 `grilling` 只读拷问（每轮 1–2 题，锁定 `<=10` 行 `Decision Brief` 与 `Out of Scope / Non-Goals` 并获用户确认；用户明示跳过、小修或已锁 `Decision Brief` 除外），并在提案 `summary` 中保留已确认的 `Non-Goals`。";
  return [
    "[Multi-Repo Planning] 当前处于空多仓工作区需求规划与排查阶段（尚未挂载业务子仓）。",
    "未确认建仓前请勿直接修改目标业务仓源码或创建/推送业务代码分支；查日志、跑排查命令、调用外部 MCP/浏览器、提报 RDS/运维工单或更新 Melos 等非修改业务源码的操作在用户授权下均可正常执行，无需先确认建仓或新开会话。",
    sourceLine,
    "防踩坑：① 通过 `pcc` 调用 `mcp-osim` 实例的 `resolveWorkspaceBlueprint` / `getServiceCard` / `getBlastRadius` 等工具时，schema 默认 `env=\"prod\"` 会报 `INVALID_ARGUMENT: 当前实例仅支持查询 env=[osim]`，**必须显式传 `env: \"osim\"`**；② 服务编码（如 `svc:strategic-manhattan-oppenheimer-wechat_gateway`）与仓库目录名（`manhattan-oppenheimer-wechat-gateway`）可能不一致，首次未命中须改用 `gitRepo` 或响应中的 `suggestions` 二次检索，切勿单次未命中即判定不可用。",
    grillingLine,
    submitLine,
  ].join("\n");
}

function buildAiPlannerReadonlyInstruction(): string { // 改动原因：构造 ai-planner 强制只读护栏提示词；业务背景：配合空 cwd、权限全 deny 与工具/MCP 剥离构成纵深防御；影响范围：createAgentOpenBeforeHandler
  return [ // 多行只读安全约束
    "[Multi-Repo AI Planner] 当前会话已锁定为后台只读规划模式（Fail-Closed）。",
    "严禁修改任何本地文件、执行写入类命令、调用未授权外部写工具或创建工作区；仅允许使用当前保留的只读上下文产出结构化规划 JSON。",
  ].join("\n"); // 拼接为规范指令
} // 结束 buildAiPlannerReadonlyInstruction

/**
 * 改动原因：实现 `ai-planner` 外部 MCP Server 严格 Fail-Closed 过滤函数 `filterPlannerMcpServers`（DEC-MRA001-02 / P1-01）。
 * 业务背景：即使某外部 MCP Server 名称出现在 `ai.readonlyMcpServers` 白名单中，也仅当「(a) 当前 Planner 会话运行在经验证的强制权限拦截模式 ∨ (b) 该 Server 经纯只读能力核验无免审批写能力」时才允许保留；凡白名单外或无法证明纯只读且无强制权限拦截的混合能力 Server 一律剥离。
 * 影响范围：createAgentOpenBeforeHandler 与 tests/agent-bridge.test.ts。
 */
export function filterPlannerMcpServers( // 对 Planner 会话的候选 mcpServers 执行 Fail-Closed 过滤
  mcpServers: PluginSessionOpenRequest["mcpServers"], // 原始外部 MCP Server 映射
  policy: { // 隔离策略上下文
    readonlyWhitelist: readonly string[]; // 允许候选的外部 MCP 白名单名称
    enforcedPermissionGate: boolean; // 条件 (a)：是否运行在经验证的强制权限拦截模式
    verifiedReadonlyServers: readonly string[]; // 条件 (b)：经纯只读能力核验通过的 Server 名称集合
  }, // 结束策略参数
): { // 返回过滤后映射与剥离明细
  filtered: PluginSessionOpenRequest["mcpServers"]; // 保留的 MCP Server 映射
  strippedServers: string[]; // 被剥离 Server 名列表
  retainedServers: string[]; // 保留 Server 名列表
  reasons: Record<string, string>; // 剥离原因字典
} { // 结束返回类型
  const whitelistSet = new Set(policy.readonlyWhitelist.map((s) => s.trim()).filter(Boolean)); // 构造白名单集合
  const verifiedReadonlySet = new Set(policy.verifiedReadonlyServers.map((s) => s.trim()).filter(Boolean)); // 构造纯只读核验集合
  const filtered: PluginSessionOpenRequest["mcpServers"] = {}; // 保留映射
  const strippedServers: string[] = []; // 被剥离清单
  const retainedServers: string[] = []; // 保留清单
  const reasons: Record<string, string> = {}; // 原因明细

  for (const [serverName, config] of Object.entries(mcpServers ?? {})) { // 逐台核验候选外部 MCP Server
    if (!whitelistSet.has(serverName)) { // 非白名单 Server 直接 Fail-Closed 剥离
      strippedServers.push(serverName); // 记录剥离
      reasons[serverName] = "not_in_readonly_whitelist"; // 标注原因：不在白名单
      continue; // 跳过保留
    } // 结束白名单判定

    const satisfiesConditionA = policy.enforcedPermissionGate === true; // 条件 (a)：存在经验证的强制权限拦截（写工具必触发 permission_requested 全量 deny）
    const satisfiesConditionB = verifiedReadonlySet.has(serverName); // 条件 (b)：该 Server 经纯只读能力核验（所有工具声明只读/无免审批写能力）

    if (!satisfiesConditionA && !satisfiesConditionB) { // 两个条件均不满足：含混合写能力或无法证明纯只读 -> Fail-Closed 剥离整台 Server（P1-01）
      strippedServers.push(serverName); // 记录剥离
      reasons[serverName] = "unverified_mixed_or_writable_without_permission_gate"; // 标注原因：无强制权限门控且未通过纯只读核验
      continue; // 严禁仅凭白名单名放行
    } // 结束 P1-01 严格保留谓词判定

    filtered[serverName] = config; // 通过严格保留谓词，保留该 Server
    retainedServers.push(serverName); // 记录保留
  } // 结束逐台核验

  return { filtered, strippedServers, retainedServers, reasons }; // 返回过滤结果与审计明细
} // 结束 filterPlannerMcpServers

/**
 * 创建 `agent.open.before` 核心判定逻辑（独立导出便于单元测试直测返回载荷、超时预算与防提权边界）。
 */
export function createAgentOpenBeforeHandler(
  index: MultiRepoIndex = defaultMultiRepoIndex,
  tools?: ReturnType<typeof createMultiRepoTools>, // 改动原因：保留可选延迟构造并联合 MRA-001 与 MRS-001 选项；业务背景：兼容旧三参/两参测试同时注入 AI 只读 MCP 过滤与 T2/T3 通知/设置依赖；影响范围：createAgentOpenBeforeHandler
  options: AgentOpenBeforeOptions = {}, // 改动原因：统一接纳 MRA-001 规划隔离钩子与 MRS-001 通知/配置依赖；业务背景：确保双侧能力在同一 hook 中完整协同；影响范围：createAgentOpenBeforeHandler
) {
  const migrationState = options.migrationState ?? createSessionLinkMigrationState();
  const planningRegistry =
    options.planningRegistry ?? options.planningDeps?.registry ?? defaultAiSessionPlanningRegistry;
  const resolvedTools = tools ?? createMultiRepoTools(index, { ...options, migrationState }); // 改动原因：缺省时以最新 index 与 options 构造 7 个多仓工具并共享交接迁移去重状态；业务背景：DEC-MRS001-02；影响范围：createAgentOpenBeforeHandler
  const leadTools: AgentToolDefinition[] = [
    resolvedTools.listTool,
    resolvedTools.gitStatusTool,
    resolvedTools.spawnWorkerTool,
    resolvedTools.openTerminalTool,
    resolvedTools.listProjectsTool, // 改动原因：向全部容器 Lead（含 1-repo）统一注入 T1 项目发现工具；业务背景：DEC-MRS001-02；影响范围：leadTools
    resolvedTools.attachServiceTool, // 改动原因：向全部容器 Lead（含 1-repo）统一注入 T2 动态挂载工具；业务背景：DEC-MRS001-02；影响范围：leadTools
    resolvedTools.detachServiceTool, // 改动原因：向全部容器 Lead（含 1-repo）统一注入 T3 安全卸载工具；业务背景：DEC-MRS001-02；影响范围：leadTools
  ];
  const workerTools: AgentToolDefinition[] = [resolvedTools.listTool]; // Service Worker 严格仅保留只读 multi_repo_list
  const planningReadonlyTools: AgentToolDefinition[] = [
    resolvedTools.submitPlanTool,
    resolvedTools.listTool,
    resolvedTools.listProjectsTool,
  ];

  const readRequireServiceMapSource = async (): Promise<boolean> => {
    try {
      if (options.getAiSettings) {
        const ai = await options.getAiSettings();
        return ai?.requireServiceMapSource === true;
      }
      if (options.readLatestSettings) {
        const latest = await options.readLatestSettings();
        return latest?.ai?.requireServiceMapSource === true;
      }
    } catch {
      return false;
    }
    return false;
  };

  const buildPlanningReadonlyResponse = async (
    request: PluginSessionOpenRequest,
  ): Promise<PluginSessionOpenRequest> => {
    const requireServiceMapSource = await readRequireServiceMapSource();
    const preservedNonMultiRepoTools = request.tools.filter(
      (tool) => !MULTI_REPO_TOOL_NAMES.has(tool.name) && !tool.name.startsWith("multi_repo_"),
    );
    return {
      ...request,
      appendSystemPrompt: [
        ...(request.appendSystemPrompt ?? []),
        buildPlanningReadonlyInstruction(requireServiceMapSource),
      ],
      env: {
        ...stripTargetCwdEnv(request.env),
        PASEO_MULTI_REPO_ROLE: "planning-readonly",
      },
      tools: [...preservedNonMultiRepoTools, ...planningReadonlyTools],
    };
  };

  const scheduleSessionLinkMigration = (
    paseo: Pick<PaseoApi, "workspaces">,
    meta: MultiRepoMeta,
    request: PluginSessionOpenRequest,
    target: SessionLinkMigrationTarget,
  ): void => {
    // 拦截后台/历史/子 Agent 会话，防止误改写规划或开发 Lead 会话指针
    const labels = getAgentLabels(request);
    if (
      request.background === true ||
      request.purpose === "history" ||
      getStringField(labels, "paseo.session-role") === "subagent"
    ) {
      return;
    }
    const fromAgentId = getStringField(labels, HANDOFF_FROM_AGENT_LABEL);
    if (!request.workspaceId || !needsHandoffSessionLinkMigration(meta, fromAgentId, request.agentId, target)) return;
    // 热路径非阻塞：有界异步 + 幂等去重 + fail-open 迁移规划/Lead 会话指针
    void migrateHandoffSessionLink(paseo, request.workspaceId, meta, fromAgentId!, request.agentId, target, {
      index,
      planningRegistry,
      inFlight: migrationState.inFlight,
      completed: migrationState.completed,
    }).catch(() => {});
  };

  return async (
    request: PluginSessionOpenRequest,
    paseo: Pick<PaseoApi, "workspaces">,
  ): Promise<PluginSessionOpenRequest | undefined> => {
    // MRA-002：拦截空多仓只读规划会话（planning-readonly），剥离写工具并注入只读工具；
    // 若 Meta 已解锁为 ready+unlocked（即使旧 labels 残留），权威兜底放行为常规执行态
    if (isPlanningReadonlyRequest(request)) {
      const requestLabels = getAgentLabels(request);
      const meta = request.workspaceId
        ? await readMultiRepoMetaBounded(paseo, request.workspaceId, index)
        : null;
      if (meta && isUnlockedPlanningSessionAgent(request.agentId, requestLabels, meta)) {
        // 与 tool execute 期口径对齐：先经 evaluatePositiveLeadAuthority 复核目录与角色归属，未通过时落入下方 Worker/fail-closed 判定链
        const leadAuthority = await evaluatePositiveLeadAuthority(
          {
            agentId: request.agentId,
            cwd: request.cwd,
            metadata: request.metadata,
            labels: request.labels,
            env: request.env,
          },
          meta,
          request.workspaceId,
        );
        if (leadAuthority.allowed) {
          const preservedTools = request.tools.filter((tool) => !MULTI_REPO_TOOL_NAMES.has(tool.name));
          const manifestPath = path.join(meta.rootDir, MULTI_REPO_META_FILENAME);
          scheduleSessionLinkMigration(paseo, meta, request, "devLead");
          return {
            ...request,
            appendSystemPrompt: [
              ...(request.appendSystemPrompt ?? []),
              meta.repos.length === 0 ? buildUnlockedReadyInstruction(meta) : buildLeadInstruction(meta),
            ],
            env: {
              ...stripTargetCwdEnv(request.env),
              PASEO_MULTI_REPO_ROLE: "lead",
              PASEO_MULTI_REPO_ROOT: meta.rootDir,
              PASEO_MULTI_REPO_MANIFEST: manifestPath,
            },
            tools: [...preservedTools, ...leadTools],
          };
        }
      } else {
        const fromAgentId = getStringField(requestLabels, HANDOFF_FROM_AGENT_LABEL);
        if (fromAgentId && meta) {
          scheduleSessionLinkMigration(paseo, meta, request, "planning");
        }
        return await buildPlanningReadonlyResponse(request);
      }
    }

    // 改动原因：最高优先级拦截 MRA-001 ai-planner 会话，早于任何多仓 Lead/Worker 判别（DEC-MRA001-02 / P1-01）；业务背景：剥离全部 multi_repo_* 插件工具，并对外部 MCP Server 强制执行白名单 + (强制权限拦截 ∨ 纯只读核验) Fail-Closed 过滤；影响范围：createAgentOpenBeforeHandler
    if (isAiPlannerRequest(request)) { // 命中后台只读 PlannerAgent 角色
      const preservedNonMultiRepoTools = request.tools.filter( // 剥离全部 multi_repo_* 插件工具（含既有与未来前缀工具）
        (tool) => !MULTI_REPO_TOOL_NAMES.has(tool.name) && !tool.name.startsWith("multi_repo_"), // 双重前缀与集合过滤确保零残留
      ); // 结束工具过滤

      const metaWhitelist = readStringArrayField(request.metadata, "multiRepoReadonlyMcpServers"); // 读取 Planner metadata 声明的白名单
      let settingsWhitelist: string[] = []; // 默认空白名单（Fail-Closed）
      if (!metaWhitelist && options?.getAiSettings) { // 若 metadata 未携带则尝试从最新插件设置读取
        try { // 安全读取插件 AI 设置
          const aiSettings = await options.getAiSettings(); // 读取配置
          settingsWhitelist = aiSettings.readonlyMcpServers ?? []; // 取配置白名单
        } catch { // 读取异常保守退回空白名单
          settingsWhitelist = []; // Fail-Closed
        } // 结束配置读取
      } // 结束白名单解析

      const plannerModeId = getStringField(request.metadata, "multiRepoPlannerModeId") ?? ""; // 改动原因：读取规划会话声明的 modeId 用于复核强制权限门控（CR-P0-01）；业务背景：禁止无视 providerId/modeId 仅凭布尔标记放行混合读写 MCP；影响范围：createAgentOpenBeforeHandler
      const rawEnforcedFlag = request.metadata?.multiRepoEnforcedPermissionGate === true; // 读取上游声明的强制权限门控标记
      const enforcedPermissionGate = rawEnforcedFlag && ( // 改动原因：仅当服务端核验器明确证实该 (provider, modeId) 具备强制权限拦截时才置真（CR-P0-01）；业务背景：未知或未单独核验的组合即使 metadata 置 true 也必须 Fail-Closed 视为 false，强制剥离混合读写 MCP；影响范围：createAgentOpenBeforeHandler
        typeof options?.verifyEnforcedPermissionGate === "function"
          ? plannerModeId.length > 0 && options.verifyEnforcedPermissionGate(request.provider, plannerModeId) // 经服务端强制权限能力表复核
          : false // 未注入经单独核验的强制权限能力确认源时一律保守 Fail-Closed（绝不轻信裸 metadata 布尔值）
      ); // 结束条件 (a) 严格复核

      const effectiveWhitelist = metaWhitelist ?? settingsWhitelist; // 确定生效的白名单候选列表
      const effectiveWhitelistSet = new Set(effectiveWhitelist.map((s) => s.trim()).filter(Boolean)); // 构造白名单查找集合
      let verifiedReadonlyServers: string[] = []; // 经服务端核验的纯只读 Server 列表（条件 b）
      if (typeof options?.verifyMcpServerReadonly === "function") { // 改动原因：生产 plan 模式下由服务端按实际 MCP 实例配置核验只读工具注解（CR-P1-07）；业务背景：为真实 plan 模式提供受服务端控制、绑定实际 MCP 实例的只读核验正向来源，杜绝白名单纯只读 Server 恒被剥离；影响范围：createAgentOpenBeforeHandler
        if (!enforcedPermissionGate) { // 仅在未满足条件 (a) 时需逐台核验白名单候选的纯只读能力
          const probeTasks = Object.entries(request.mcpServers ?? {}) // 仅对白名单内实际存在的 MCP Server 实例并发执行只读探针
            .filter(([serverName]) => effectiveWhitelistSet.has(serverName)) // 非白名单直接跳过，节省探针开销且必被剥离
            .map(async ([serverName, config]) => { // 对单台白名单实例执行核验
              try { // 异常一律按 Fail-Closed 视作未通过
                const ver = await options.verifyMcpServerReadonly!(serverName, config, { sessionId: request.agentId }); // 改动原因：向核验器传入本次 Planner 会话 agentId 禁止跨会话复用正结果（CR-P1-07）；业务背景：新会话必定重新探测，及时识别原址换版新增写工具；影响范围：createAgentOpenBeforeHandler
                return ver.verifiedReadonly ? serverName : null; // 仅明确证明纯只读才加入正向集合
              } catch { // 核验异常保守视为非纯只读
                return null; // Fail-Closed
              } // 结束异常捕获
            }); // 结束并发映射
          const probeResults = await Promise.all(probeTasks); // 等待白名单实例核验完成
          verifiedReadonlyServers = probeResults.filter((name): name is string => name !== null); // 汇总通过纯只读核验的 Server 名称
        } // 结束条件 (b) 实例探针
      } else { // 未注入实例探针时（如纯单元测试）仅读取上游注入的已核验列表（默认空集合 Fail-Closed）
        verifiedReadonlyServers = readStringArrayField(request.metadata, "multiRepoVerifiedReadonlyMcpServers") ?? []; // 回退显式 DI 列表
      } // 结束条件 (b) 解析

      const mcpFilterResult = filterPlannerMcpServers(request.mcpServers, { // 执行 P1-01 严格 Fail-Closed 外部 MCP 过滤
        readonlyWhitelist: effectiveWhitelist, // 使用解析出的白名单
        enforcedPermissionGate, // 传入经严格核验的条件 (a)
        verifiedReadonlyServers, // 传入绑定实例核验的条件 (b)
      }); // 结束外部 MCP 过滤

      if (mcpFilterResult.strippedServers.length > 0 && options?.onPlannerMcpStripped) { // 有剥离行为时通知审计回调
        options.onPlannerMcpStripped({ // 推送结构化剥离审计记录
          agentId: request.agentId, // 代理 ID
          strippedServers: mcpFilterResult.strippedServers, // 被剥离 Server 清单
          retainedServers: mcpFilterResult.retainedServers, // 保留 Server 清单
          reasons: mcpFilterResult.reasons, // 剥离原因字典
        }); // 结束审计通知
      } // 结束审计回调

      return { // 返回加固后的只读 Planner 打开请求，绝不透传给后续 Lead/Worker 分支
        ...request, // 保留基础会话元数据
        appendSystemPrompt: [ // 追加只读护栏提示词
          ...(request.appendSystemPrompt ?? []), // 保留原有追加提示词
          buildAiPlannerReadonlyInstruction(), // 注入强制只读指令
        ], // 结束提示词拼接
        env: { // 清理继承的 TARGET_CWD 并锁定角色环境变量
          ...stripTargetCwdEnv(request.env), // 剥离可能继承的子仓写目录变量
          PASEO_MULTI_REPO_ROLE: "ai-planner", // 标记规划器只读角色
        }, // 结束 env 构造
        tools: preservedNonMultiRepoTools, // 仅保留非 multi_repo_* 工具
        mcpServers: mcpFilterResult.filtered, // 仅保留通过 P1-01 严格核验的外部 MCP Server
      }; // 结束 ai-planner 返回
    } // 结束 ai-planner 拦截分支

    const markers = extractRoleMarkers(request);
    const meta = await readMultiRepoMetaBounded(paseo, request.workspaceId, index);
    const preservedTools = request.tools.filter((tool) => !MULTI_REPO_TOOL_NAMES.has(tool.name));

    // S1 + S8 + P1-3: 已标记为 service-worker 的 Agent 即使元数据不可用也必须 fail-closed 只读降级，绝不发布不可信可写目录或保留继承 TARGET_CWD
    if (!meta) {
      if (markers.isWorkerMarked) {
        return {
          ...request,
          appendSystemPrompt: [
            ...(request.appendSystemPrompt ?? []),
            buildFailClosedWorkerInstruction(markers.repoAliasHint), // P1-3：仅传 aliasHint，声明只读安全降级且不透出不可信 worktreePathHint
          ],
          env: {
            ...stripTargetCwdEnv(request.env), // P1-3：剥离继承的 PASEO_MULTI_REPO_TARGET_CWD 且绝不写入 markers.worktreePathHint
            PASEO_MULTI_REPO_ROLE: markers.isReferenceReadonlyMarked ? "reference-readonly" : "service-worker",
            ...(markers.isReferenceReadonlyMarked ? { PASEO_MULTI_REPO_READONLY: "1" } : {}),
            ...(markers.repoAliasHint ? { PASEO_MULTI_REPO_ALIAS: markers.repoAliasHint } : {}),
            ...(markers.repoIdHint ? { PASEO_MULTI_REPO_REPO_ID: markers.repoIdHint } : {}),
          },
          tools: [...preservedTools, ...workerTools],
        };
      }
      // 不变量 I3：普通单仓工作区或未命中/超时且无 Worker 标记时直接返回 undefined，零干扰透传
      return undefined;
    }

    // MRA-002：即使交接后继或原地切 Provider 后丢失角色标记，只要命中未归档 planningSession（含 from-agent 后继）仍锁死规划门控
    if (isPlanningSessionOrHandoffRequest(request, meta)) {
      scheduleSessionLinkMigration(paseo, meta, request, "planning");
      return await buildPlanningReadonlyResponse(request);
    }

    const manifestPath = path.join(meta.rootDir, MULTI_REPO_META_FILENAME);

    if (markers.isWorkerMarked) {
      const targetRepo = await resolveTargetRepoForWorker(request, meta, markers);
      if (!targetRepo) {
        return {
          ...request,
          appendSystemPrompt: [
            ...(request.appendSystemPrompt ?? []),
            buildFailClosedWorkerInstruction(markers.repoAliasHint), // P1-3：全链未命中受信 RepoBinding 时严格只读降级，不透出伪造路径
          ],
          env: {
            ...stripTargetCwdEnv(request.env), // P1-3：清除继承的 PASEO_MULTI_REPO_TARGET_CWD，绝不发布未核验路径
            PASEO_MULTI_REPO_ROLE: markers.isReferenceReadonlyMarked ? "reference-readonly" : "service-worker",
            ...(markers.isReferenceReadonlyMarked ? { PASEO_MULTI_REPO_READONLY: "1" } : {}),
            PASEO_MULTI_REPO_ROOT: meta.rootDir,
            PASEO_MULTI_REPO_MANIFEST: manifestPath,
            ...(markers.repoAliasHint ? { PASEO_MULTI_REPO_ALIAS: markers.repoAliasHint } : {}),
            ...(markers.repoIdHint ? { PASEO_MULTI_REPO_REPO_ID: markers.repoIdHint } : {}),
          },
          tools: [...preservedTools, ...workerTools],
        };
      }

      if (targetRepo.role === "reference" || markers.isReferenceReadonlyMarked) {
        return {
          ...request,
          appendSystemPrompt: [
            ...(request.appendSystemPrompt ?? []),
            buildReferenceReadonlyInstruction(meta, targetRepo),
          ],
          env: {
            ...stripTargetCwdEnv(request.env),
            PASEO_MULTI_REPO_ROLE: "reference-readonly",
            PASEO_MULTI_REPO_READONLY: "1",
            PASEO_MULTI_REPO_ALIAS: targetRepo.alias,
            PASEO_MULTI_REPO_REPO_ID: targetRepo.id,
            PASEO_MULTI_REPO_ROOT: meta.rootDir,
            PASEO_MULTI_REPO_MANIFEST: manifestPath,
          },
          tools: [...preservedTools, ...workerTools],
        };
      }

      return {
        ...request,
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), buildWorkerInstruction(meta, targetRepo)],
        env: {
          ...request.env,
          PASEO_MULTI_REPO_ROLE: "service-worker",
          PASEO_MULTI_REPO_ALIAS: targetRepo.alias,
          PASEO_MULTI_REPO_REPO_ID: targetRepo.id,
          PASEO_MULTI_REPO_TARGET_CWD: targetRepo.worktreePath,
          PASEO_MULTI_REPO_ROOT: meta.rootDir,
          PASEO_MULTI_REPO_MANIFEST: manifestPath,
        },
        tools: [...preservedTools, ...workerTools],
      };
    }

    const matchedRepo = await matchRepoByCwd(request.cwd, meta.repos);
    if (matchedRepo) {
      if (matchedRepo.role === "reference") {
        return {
          ...request,
          appendSystemPrompt: [
            ...(request.appendSystemPrompt ?? []),
            buildReferenceReadonlyInstruction(meta, matchedRepo),
          ],
          env: {
            ...stripTargetCwdEnv(request.env),
            PASEO_MULTI_REPO_ROLE: "reference-readonly",
            PASEO_MULTI_REPO_READONLY: "1",
            PASEO_MULTI_REPO_ALIAS: matchedRepo.alias,
            PASEO_MULTI_REPO_REPO_ID: matchedRepo.id,
            PASEO_MULTI_REPO_ROOT: meta.rootDir,
            PASEO_MULTI_REPO_MANIFEST: manifestPath,
          },
          tools: [...preservedTools, ...workerTools],
        };
      }
      // 不变量 I4：命中子仓 -> Service Worker，仅暴露只读 multi_repo_list，严禁暴露 spawn 工具
      return {
        ...request,
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), buildWorkerInstruction(meta, matchedRepo)],
        env: {
          ...request.env,
          PASEO_MULTI_REPO_ROLE: "service-worker",
          PASEO_MULTI_REPO_ALIAS: matchedRepo.alias,
          PASEO_MULTI_REPO_REPO_ID: matchedRepo.id,
          PASEO_MULTI_REPO_TARGET_CWD: matchedRepo.worktreePath,
          PASEO_MULTI_REPO_ROOT: meta.rootDir,
          PASEO_MULTI_REPO_MANIFEST: manifestPath,
        },
        tools: [...preservedTools, ...workerTools],
      };
    }

    // S1 + P1-03 + S6: 与 Tool dispatch 复用同一正向 Lead 归属判定，仅当 normCwd === normRootDir 且满足模式/唯一主控/授权约束时授予 Lead 工具
    const leadAuthority = await evaluatePositiveLeadAuthority( // 调用统一正向 Lead 判定
      {
        agentId: request.agentId, // 识别已解锁的原规划会话、唯一独立项目主控及其 handoff 后继
        cwd: request.cwd, // 会话启动目录
        metadata: request.metadata, // 会话元数据
        labels: request.labels, // 会话标签
        env: request.env, // 会话环境变量
      },
      meta,
      request.workspaceId,
    ); // 结束统一正向判定
    if (leadAuthority.allowed) { // 仅正向判定通过才授予 Lead 工具与提示词并迁移 devLeadSession 指针
      scheduleSessionLinkMigration(paseo, meta, request, "devLead");
      const isUnlockedEmpty =
        resolveWorkspacePlanningPhase(meta) === "ready" &&
        meta.planningSession?.status === "unlocked" &&
        meta.repos.length === 0;
      return {
        ...request,
        appendSystemPrompt: [
          ...(request.appendSystemPrompt ?? []),
          isUnlockedEmpty ? buildUnlockedReadyInstruction(meta) : buildLeadInstruction(meta),
        ],
        env: {
          ...request.env,
          PASEO_MULTI_REPO_ROLE: "lead",
          PASEO_MULTI_REPO_ROOT: meta.rootDir,
          PASEO_MULTI_REPO_MANIFEST: manifestPath,
        },
        tools: [...preservedTools, ...leadTools],
      };
    }

    if (markers.hasNonLeadRoleMarker) {
      return {
        ...request,
        appendSystemPrompt: [
          ...(request.appendSystemPrompt ?? []),
          buildFailClosedWorkerInstruction(markers.repoAliasHint), // P1-3：非 Lead 角色降级分支同样严格只读且不透出不可信路径
        ],
        env: {
          ...stripTargetCwdEnv(request.env), // P1-3：剥离可能继承的 PASEO_MULTI_REPO_TARGET_CWD 防止未核验可写目录泄漏
          PASEO_MULTI_REPO_ROLE: "service-worker",
          PASEO_MULTI_REPO_ROOT: meta.rootDir,
          PASEO_MULTI_REPO_MANIFEST: manifestPath,
        },
        tools: [...preservedTools, ...workerTools],
      };
    }

    if (preservedTools.length !== request.tools.length) {
      return {
        ...request,
        tools: preservedTools,
      };
    }

    return undefined;
  };
}

/**
 * 在 Paseo PluginServerContext 上注册 `agent.open.before` 角色判别与多仓工具桥。
 */
export function registerAgentBridge(
  server: PluginServerContext,
  index: MultiRepoIndex = defaultMultiRepoIndex,
  options: AgentOpenBeforeOptions = {}, // 改动原因：合并透传 MRA-001 规划隔离选项与 MRS-001 通知/配置依赖（CR-P0-01 / CR-P1-07 / IMP-MRS001-03）；业务背景：同时为 Planner 提供只读 MCP 核验并为 Lead T2/T3 提供通知与配置读取；影响范围：registerAgentBridge
): () => void {
  const handleOpenBefore = createAgentOpenBeforeHandler(index, undefined, { // 改动原因：合并显式 options 与默认 server.notifications；业务背景：保留全部 MRA-001 钩子且确保即使省略 notifications 也能自动使用宿主通知通道；影响范围：registerAgentBridge
    ...options, // 保留 getAiSettings / onPlannerMcpStripped / verifyMcpServerReadonly / verifyEnforcedPermissionGate / readLatestSettings
    notifications: options.notifications ?? server.notifications, // 优先采用显式注入，缺省回退 server.notifications
  }); // 结束处理器构造
  return server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    return handleOpenBefore(request, paseo);
  });
}
