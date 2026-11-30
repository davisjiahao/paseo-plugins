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
import { type MultiRepoMeta, MultiRepoMetaSchema, type RepoBinding } from "../shared/schema";
import { isPathInside } from "./git-exec";
import { getRepoChanges, getWorkspaceSummary } from "./git-engine";
import { MultiRepoIndex, defaultMultiRepoIndex } from "./multi-repo-index";
import { MULTI_REPO_META_FILENAME, type ProvisionerPaseoApi } from "./provisioner";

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

/**
 * 创建 `agent.open.before` 核心判定逻辑（独立导出便于单元测试直测返回载荷、超时预算与防提权边界）。
 */
export function createAgentOpenBeforeHandler(
  index: MultiRepoIndex = defaultMultiRepoIndex,
  tools = createMultiRepoTools(index),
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
): () => void {
  const handleOpenBefore = createAgentOpenBeforeHandler(index);
  return server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    return handleOpenBefore(request, paseo);
  });
}
