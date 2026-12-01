import { spawn } from "node:child_process"; // 改动原因：引入无 shell 子进程启动能力（CR-P1-07）；业务背景：用于按实际 stdio MCP Server 配置执行只读工具清单探针；影响范围：server/agent-bridge.ts
import crypto from "node:crypto"; // 改动原因：引入哈希工具（CR-P1-07）；业务背景：为实际 MCP Server 实例配置生成只读核验缓存指纹，绑定具体实例且绝不泄露凭据原文；影响范围：server/agent-bridge.ts
import fs from "node:fs/promises";
import path from "node:path";
import type { PaseoAgentCreateOptions, PaseoApi } from "@getpaseo/client";
import {
  type AgentToolContext,
  type AgentToolDefinition,
  defineAgentTool,
  type PluginHookAgent,
  type PluginServerContext,
  type PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { type AiWorkspaceSettings, type MultiRepoMeta, MultiRepoMetaSchema, type RepoBinding } from "../shared/schema"; // 改动原因：引入 AiWorkspaceSettings 类型；业务背景：MRA-001 T2 读取 readonlyMcpServers 白名单供 ai-planner 过滤外部 MCP；影响范围：server/agent-bridge.ts
import { isPathInside } from "./git-exec";
import { getRepoChanges, getWorkspaceSummary } from "./git-engine";
import { MultiRepoIndex, defaultMultiRepoIndex } from "./multi-repo-index";
import { MULTI_REPO_META_FILENAME, type ProvisionerPaseoApi } from "./provisioner";
import { sanitizeSecrets } from "./secret-sanitizer"; // 改动原因：引入统一脱敏器（CR-P1-07）；业务背景：对 MCP 只读探针错误原因脱敏避免头/环境变量凭据外泄；影响范围：server/agent-bridge.ts

const MULTI_REPO_TOOL_NAMES = new Set([
  "multi_repo_list",
  "multi_repo_git_status",
  "multi_repo_spawn_service_agent",
  "multi_repo_open_terminal",
]);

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
 * S8: 读取工作区 `metadata.multiRepo`（供 Tool 执行期使用）。
 */
async function readMultiRepoMetaForWorkspace(
  paseo: Pick<PaseoApi, "workspaces">,
  workspaceId: string | null,
  index: MultiRepoIndex = defaultMultiRepoIndex,
): Promise<MultiRepoMeta | null> {
  if (!workspaceId) return null;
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

  if (index.isWarmed || !handle.refresh) {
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

  // 改动原因：补强防提权判定，未显式声明 lead 但携带子仓提示即锁定为 service-worker；业务背景：防止 CLI/手工建会话漏传 role 在聚合根提权为 Lead；影响范围：agent.open.before 角色判定与工具边界
  const isWorkerMarked =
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
  ].join("\n");
}

function buildWorkerInstruction(meta: MultiRepoMeta, target: RepoBinding): string {
  const siblings = meta.repos.filter((repo) => repo.id !== target.id);
  const siblingLines =
    siblings.length > 0
      ? siblings.map(
          (s) => `- ${s.alias}: path="${s.worktreePath}", branch="${s.branch}"（仅限只读参照）`,
        )
      : ["- （当前无其他兄弟仓库）"];

  return [
    `[Multi-Repo Worker: ${target.alias}] 当前会话角色为多仓工作区子仓 "${target.alias}" 的 Service Worker。`,
    `允许写入范围严格限定在目标子仓绝对路径: ${target.worktreePath}（branch=${target.branch}, baseBranch=${target.baseBranch}；即使进程 cwd 位于聚合父目录，一切文件编辑与构建测试命令也必须显式定位到 ${target.worktreePath}）。`,
    `开发前必读规则：即使进程 cwd 位于聚合父目录，在分析或修改代码前也必须先检查并读取 \`${target.worktreePath}/AGENTS.md\`、\`${target.worktreePath}/CLAUDE.md\`（两者并存时全部读取）及待操作子目录的局部规则文件，全程严格遵循该仓规范，不得以父目录或其他兄弟仓规则替代。`, // 改动原因：方案 C 补强 Worker 目标子仓必读规则绝对路径提示；业务背景：聚合根 cwd 覆写场景下需显式指向目标子仓 AGENTS.md/CLAUDE.md 并严禁跨仓规则混用；影响范围：buildWorkerInstruction 纯同步输出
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

function createMultiRepoTools(index: MultiRepoIndex = defaultMultiRepoIndex): {
  listTool: AgentToolDefinition;
  gitStatusTool: AgentToolDefinition;
  spawnWorkerTool: AgentToolDefinition;
  openTerminalTool: AgentToolDefinition;
} {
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

  return {
    listTool,
    gitStatusTool,
    spawnWorkerTool,
    openTerminalTool,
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

export interface AgentOpenBeforeOptions { // 改动原因：扩展 agent.open.before 可选配置对象（CR-P0-01 / CR-P1-07）；业务背景：注入最新 AI 设置读取器、服务端实例级 MCP 只读核验器、强制权限门控核验器与剥离审计回调；影响范围：createAgentOpenBeforeHandler / registerAgentBridge / index.server.ts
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
  tools = createMultiRepoTools(index),
  options?: AgentOpenBeforeOptions, // 改动原因：追加可选第三参数注入 AI 设置读取器与剥离审计钩子（完全向后兼容）；业务背景：MRA-001 T2；影响范围：createAgentOpenBeforeHandler
) {
  const leadTools: AgentToolDefinition[] = [
    tools.listTool,
    tools.gitStatusTool,
    tools.spawnWorkerTool,
    tools.openTerminalTool,
  ];
  const workerTools: AgentToolDefinition[] = [tools.listTool];

  return async (
    request: PluginSessionOpenRequest,
    paseo: Pick<PaseoApi, "workspaces">,
  ): Promise<PluginSessionOpenRequest | undefined> => {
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
            PASEO_MULTI_REPO_ROLE: "service-worker",
            ...(markers.repoAliasHint ? { PASEO_MULTI_REPO_ALIAS: markers.repoAliasHint } : {}),
            ...(markers.repoIdHint ? { PASEO_MULTI_REPO_REPO_ID: markers.repoIdHint } : {}),
          },
          tools: [...preservedTools, ...workerTools],
        };
      }
      // 不变量 I3：普通单仓工作区或未命中/超时且无 Worker 标记时直接返回 undefined，零干扰透传
      return undefined;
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
            PASEO_MULTI_REPO_ROLE: "service-worker",
            PASEO_MULTI_REPO_ROOT: meta.rootDir,
            PASEO_MULTI_REPO_MANIFEST: manifestPath,
            ...(markers.repoAliasHint ? { PASEO_MULTI_REPO_ALIAS: markers.repoAliasHint } : {}),
            ...(markers.repoIdHint ? { PASEO_MULTI_REPO_REPO_ID: markers.repoIdHint } : {}),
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

    const [normCwd, normRootDir] = await Promise.all([
      realpathSafe(request.cwd),
      realpathSafe(meta.rootDir),
    ]);

    // S1: 仅当 normCwd === normRootDir 且无 Worker / 非 Lead 标记时才授予 Lead 工具
    if (normCwd === normRootDir && !markers.hasNonLeadRoleMarker) {
      return {
        ...request,
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), buildLeadInstruction(meta)],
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
  options?: AgentOpenBeforeOptions, // 改动原因：透传 AgentOpenBeforeOptions 供 index.server.ts 注入 AI 设置读取器；业务背景：MRA-001 T2；影响范围：registerAgentBridge
): () => void {
  const handleOpenBefore = createAgentOpenBeforeHandler(index, undefined, options); // 透传可选配置构建处理器
  return server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    return handleOpenBefore(request, paseo);
  });
}
