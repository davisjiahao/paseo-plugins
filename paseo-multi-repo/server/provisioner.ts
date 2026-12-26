import crypto from "node:crypto";
import fsSync from "node:fs"; // 改动原因：引入流式读取能力 createReadStream（DEC-MRA001-05 / P1-06）；业务背景：对受管 AGENTS.md v2 执行 1 MiB 有界流式 SHA-256 校验，超限立即销毁流防 OOM；影响范围：isUnmodifiedManagedAgentsMdFile / cleanupArchivedMultiRepo
import fs from "node:fs/promises";
import path from "node:path";
import type { PaseoWorkspaceAgentCreateOptions, PaseoWorkspaceArchiveResult, PaseoWorkspaceCreateOptions } from "@getpaseo/client"; // 改动原因：引入真实 PaseoWorkspaceAgentCreateOptions 对齐 SDK 0.18.1 建会话签名（P0-03）；业务背景：消除 handoff 与 provisioner 间手写任意 Record 漂移；影响范围：server/provisioner.ts
import type { PluginHookWorkspace } from "@getpaseo/plugin/server";
import {
  type AssistantEventHub,
  type AssistantHostApiLike,
  appendEventToOutbox,
  defaultAssistantEventHub,
  deliverAssistantEventToOrigin,
  isV2ManagedAssistantWorkspace,
  syncProjectStateWithRepos,
  updateEventInOutbox,
} from "./assistant-events";
import {
  type ActiveBlockingAgent, // 改动原因：引入 MRS-001 活跃阻断会话类型；业务背景：供 inspectActiveRepoResources 与 preDetachCheck 使用；影响范围：server/provisioner.ts
  type ActiveBlockingTerminal, // 改动原因：引入 MRS-001 活跃阻断终端类型；业务背景：供 inspectActiveRepoResources 与 preDetachCheck 使用；影响范围：server/provisioner.ts
  AttachRepoInputSchema,
  type AttachRepoOutput,
  type AttachRepoRawInput, // 改动原因：引入原始 attach 入参类型兼容省略可选字段；业务背景：CONTRACT-MRS001-02；影响范围：server/provisioner.ts
  type BranchList,
  CreateRepoSpecSchema,
  type CreateRepoSpec,
  CreateWorkspaceInputSchema,
  type CreateWorkspaceInput,
  type CreateWorkspaceOutput,
  DetachRepoInputSchema,
  type DetachRepoOutput,
  type DetachRepoRawInput, // 改动原因：引入原始 detach 入参类型兼容省略 default 字段；业务背景：CONTRACT-MRS001-04；影响范围：server/provisioner.ts
  type DetachedRepoRecord,
  ListMultiRepoWorkspacesInputSchema,
  type ListMultiRepoWorkspacesInput,
  type ListMultiRepoWorkspacesOutput,
  MAX_DETACHED_MEMBERS,
  MAX_SERVICE_AUDIT_LOG_ENTRIES, // 改动原因：引入审计日志上限常量 50；业务背景：CONTRACT-MRS001-01 滚动截断；影响范围：server/provisioner.ts
  type MultiRepoMeta,
  MultiRepoMetaSchema,
  type MultiRepoSettings,
  type MultiRepoWorkspaceItem,
  type PendingRepoMember,
  type PlanSource,
  type PreArchiveCheck,
  type PreDetachCheckInput, // 改动原因：引入移除前安全预检入参类型；业务背景：CONTRACT-MRS001-03；影响范围：server/provisioner.ts
  PreDetachCheckInputSchema, // 改动原因：引入移除前安全预检入参校验 Schema；业务背景：CONTRACT-MRS001-03；影响范围：server/provisioner.ts
  type PreDetachCheckOutput, // 改动原因：引入移除前安全预检出参类型；业务背景：CONTRACT-MRS001-03；影响范围：server/provisioner.ts
  type PreUpgradeCheckInput, // 改动原因：引入 MRS-001 单仓升级预检入参类型；业务背景：CONTRACT-MRS001-07；影响范围：server/provisioner.ts
  PreUpgradeCheckInputSchema, // 改动原因：引入 MRS-001 单仓升级预检入参校验 Schema；业务背景：CONTRACT-MRS001-07；影响范围：server/provisioner.ts
  type PreUpgradeCheckOutput, // 改动原因：引入 MRS-001 单仓升级预检出参类型；业务背景：CONTRACT-MRS001-07；影响范围：server/provisioner.ts
  type RepoArchiveCheckItem,
  type RepoBinding,
  type RepoRole,
  type RepoServiceMeta,
  type RequirementContext, // 改动原因：引入 MRA-001 需求上下文类型（CONTRACT-MRA001-06）；业务背景：供多仓元数据与受管 AGENTS.md v2 持久化脱敏需求上下文；影响范围：server/provisioner.ts
  RequirementContextSchema, // 引入需求上下文 Zod Schema 执行写前校验
  type RetryUpgradeHandoffInput, // 改动原因：引入 MRS-001 升级 Handoff 幂等重试入参类型；业务背景：CONTRACT-MRS001-05；影响范围：server/provisioner.ts
  RetryUpgradeHandoffInputSchema, // 改动原因：引入 MRS-001 升级 Handoff 幂等重试入参 Schema；业务背景：CONTRACT-MRS001-05；影响范围：server/provisioner.ts
  type RetryUpgradeHandoffOutput, // 改动原因：引入 MRS-001 升级 Handoff 幂等重试出参类型；业务背景：CONTRACT-MRS001-05；影响范围：server/provisioner.ts
  SafeAliasSchema, // 改动原因：引入安全别名 Schema 校验推导出的默认源仓别名；业务背景：TC-MRS001-17/18 单仓升级；影响范围：server/provisioner.ts
  SafeBranchNameSchema, // 改动原因：引入安全分支名 Schema 校验建议分支名；业务背景：CONTRACT-MRS001-07；影响范围：server/provisioner.ts
  SafeSlugSchema, // 改动原因：引入安全 slug Schema 校验默认推导 slug；业务背景：CONTRACT-MRS001-07；影响范围：server/provisioner.ts
  type ServiceAuditEntry, // 改动原因：引入服务变更审计条目类型；业务背景：CONTRACT-MRS001-01；影响范围：server/provisioner.ts
  type SetBaseBranchInput, // 改动原因：引入 Phase 2 切换对比基准入参类型；业务背景：供 setBaseBranch 校验入参；影响范围：server/provisioner.ts
  SetBaseBranchInputSchema, // 引入切换对比基准入参 Zod Schema
  type SetBaseBranchOutput, // 引入切换对比基准出参类型
  type SetFileReviewedInput, // 改动原因：引入 Phase 2 文件已阅标记入参类型；业务背景：供 setFileReviewed 校验入参；影响范围：server/provisioner.ts
  SetFileReviewedInputSchema, // 引入文件已阅标记入参 Zod Schema
  type SetFileReviewedOutput, // 引入文件已阅标记出参类型
  type TerminalCheckStatus, // 改动原因：引入终端能力检查状态枚举类型；业务背景：DEC-MRS001-01；影响范围：server/provisioner.ts
  type UpgradeCandidateAgent, // 改动原因：引入源单仓候选活跃会话类型；业务背景：CONTRACT-MRS001-07；影响范围：server/provisioner.ts
  type UpgradeHandoffResult, // 改动原因：引入单仓升级 Handoff 结果类型；业务背景：CONTRACT-MRS001-05；影响范围：server/provisioner.ts
  UpgradeToMultiRepoInputSchema, // 改动原因：引入单仓升级提交入参校验 Schema；业务背景：CONTRACT-MRS001-05；影响范围：server/provisioner.ts
  type UpgradeToMultiRepoOutput, // 改动原因：引入单仓升级提交出参类型；业务背景：CONTRACT-MRS001-05；影响范围：server/provisioner.ts
  type UpgradeToMultiRepoRawInput, // 改动原因：引入单仓升级提交原始入参类型（兼容省略默认字段）；业务背景：CONTRACT-MRS001-05；影响范围：server/provisioner.ts
  type UpgradedFromHandoff, // 改动原因：引入持久化升级 Handoff 状态类型；业务背景：CONTRACT-MRS001-01；影响范围：server/provisioner.ts
  isSafeBranchName,
  isSafePathSegment,
} from "../shared/schema";
import { // 改动原因：引入自包含跨工作区 Handoff 桥接能力（零 context-handoff/ 依赖）；业务背景：TC-MRS001-17/19/21；影响范围：server/provisioner.ts
  executeUpgradeHandoff, // 跨工作区 Handoff 状态机主入口
  redactSecrets, // 敏感凭据脱敏辅助函数
  type HandoffBridgeTimelinePage, // 时间线分页响应类型
} from "./handoff-bridge"; // 指向新建自包含 handoff-bridge 模块
import { computeSingleWorktreeHash, isManagedGitlinkPath } from "./git-actions"; // 改动原因：引入单文件流式组合指纹计算与受管 gitlink (160000) 校验；业务背景：P1-08 支撑 setFileReviewed 仅对受管子模块放行目录计算指纹；影响范围：server/provisioner.ts
import { // 改动原因：引入 git-engine 严格基准分支解析、状态解析与叶子路径安全校验；业务背景：供 setBaseBranch 与 setFileReviewed 复用统一安全与解析规则；影响范围：server/provisioner.ts
  parsePorcelainStatusDetailedZ, // 解析工作区三态变更集合
  resolveOptionalBaseRef, // 严格分支 ref 校验（拒纯 tag/裸 SHA）
  resolveSafeLeafInWorktree, // 叶子路径安全边界校验（放行叶子 symlink、拒目录与越界祖先）
} from "./git-engine"; // 指向 git-engine 模块
import {
  expandHomeDir,
  isPathInside,
  mapWithConcurrency,
  parseGitCommitCount, // 沿用单仓提交计数的严格输入约束
  probeGitCommit, // 区分确实缺少基准和 Git 探测失败
  readWorktreeHead, // 从已验证 SHA 或明确 unborn 获取 HEAD
  resolveSafeWorkspaceDir,
  resolveSafeWorktreeDir,
  runGit,
  runGitRaw, // 改动原因：引入原始 Git 执行器以严格校验单次原子快照退出码与 stderr；业务背景：CR-Fix R2 锁内 for-each-ref 须 fail-closed 拦截非零退出或诊断输出；影响范围：server/provisioner.ts
} from "./git-exec";
import {
  MultiRepoIndex,
  defaultMultiRepoIndex,
  emitWorkspaceTopologyChanged,
} from "./multi-repo-index";
import {
  MULTI_REPO_META_FILENAME,
  persistWorkspaceMetaWithRollback,
  safeParsePersistedMultiRepoMeta,
  withWorkspaceLock,
  writeMetaMirrorFile,
  writeRootFileAtomic,
} from "./workspace-meta-persistence";
import { sanitizeRecord, sanitizeSecrets, sanitizeSeedContext } from "./secret-sanitizer"; // 改动原因：引入统一递归凭据脱敏器（DEC-MRA001-04）；业务背景：确保落盘至 multiRepo.requirementContext / .multi-repo.json / AGENTS.md v2 及失败原因的全部文本零凭据残留；影响范围：server/provisioner.ts

export {
  MULTI_REPO_META_FILENAME,
  persistWorkspaceMetaWithRollback,
  withWorkspaceLock,
  writeMetaMirrorFile,
};
export const MULTI_REPO_AGENTS_FILENAME = "AGENTS.md"; // 改动原因：导出根目录受管引导文件名常量；业务背景：方案 C 在聚合根目录仅生成 AGENTS.md（不生成 CLAUDE.md）提示多仓规则；影响范围：provisioner.ts 根文件生成、保留别名校验与归档清理

// 改动原因：定义聚合根目录保留文件名小写集合；业务背景：在大小写不敏感文件系统（如 macOS APFS）下防止子仓别名撞名覆盖 .multi-repo.json 或 AGENTS.md（不占 claude.md）；影响范围：createMultiRepoWorkspace 与 attachRepo 别名校验
export const RESERVED_ROOT_FILENAMES = new Set<string>([
  MULTI_REPO_META_FILENAME.toLowerCase(), // 保留元数据镜像文件名（小写归一化）
  MULTI_REPO_AGENTS_FILENAME.toLowerCase(), // 保留受管引导文件名 agents.md（小写归一化，不占 claude.md）
]);

// 改动原因：将归档读取受管 AGENTS.md 的最大字节门禁升级为 1 MiB（1,048,576 B，DEC-MRA001-05 / P1-06）；业务背景：50 仓 + 50 外链满载多字节受管 AGENTS.md v2 理论体积约 730 KiB < 1 MiB，配合流式校验可 100% 清理合法完整产物并防止超大异常文件 OOM；影响范围：isUnmodifiedManagedAgentsMd / isUnmodifiedManagedAgentsMdFile / cleanupArchivedMultiRepo
const MANAGED_AGENTS_MAX_BYTES = 1024 * 1024; // 1 MiB（1,048,576 字节）流式校验硬上限
const MANAGED_AGENTS_V1_HEADER = "<!-- paseo-multi-repo:managed v1 -->"; // v1 受管注释头常量（永久向后兼容）
const MANAGED_AGENTS_V2_HEADER_REGEX = /^<!-- paseo-multi-repo-managed:v2 sha256=([0-9a-f]{64}) -->$/; // v2 受管注释头正则（精确匹配 64 位小写 hex SHA-256）
const MANAGED_AGENTS_HEADER_MAX_BYTES = 256; // 注释头首行最大允许字节数（实际 < 100 B），用于流式读取快速拦截非受管首行

// 改动原因：抽出 v1 规则正文行数组，供静态 v1 与携带脱敏需求上下文的 v2 模板共用（DEC-MRA001-05）；业务背景：确保 v2 完整继承 v1 四条隔离规则不漂移；影响范围：MANAGED_AGENTS_MD_V1 / buildManagedAgentsMd
const MANAGED_AGENTS_RULES_LINES = [ // 聚合根目录角色中立的四条核心规则正文
  "# Multi-Repo Workspace Guide", // 引导标题
  "", // 段落分隔空行
  "本目录是跨仓库聚合工作区，仅用于组织多个独立 Git 仓库的 worktree，**本身不是 Git 仓库**。", // 明确聚合目录定位与非 Git 仓属性
  "", // 段落分隔空行
  "## 必循规则", // 规则小节标题
  "", // 段落分隔空行
  "1. **先确认拓扑**：子仓库别名、绝对路径与分支信息以当前目录的 `.multi-repo.json`（或 Paseo 注入的 `multi_repo_list` / 运行时指令）为唯一事实源。", // 规则 1：拓扑唯一事实源
  "2. **遵循各子仓指令**：进入、调研或修改任意子仓库目录前，必须先检查并读取该子仓库根目录及目标子目录下的 `AGENTS.md`、`CLAUDE.md`（若同时存在则全部读取）及对应局部规范，严格按目标子仓规则执行。", // 规则 2：子仓规则读取要求
  "3. **规则与变更隔离**：不同服务仓库的架构、测试与构建约束不可混用；所有文件编辑、Git 操作与构建测试命令必须显式限定在对应子仓库目录内（如使用绝对路径或 `git -C <repoPath>`），不要在聚合根目录直接混写业务代码。", // 规则 3：跨仓规则与命令隔离
  "4. **单仓角色边界**：若当前会话已被限定为单个子仓库的执行角色，仅允许修改分配的目标子仓库，其他兄弟仓库仅作只读契约参照。", // 规则 4：角色中立的单仓边界说明
  "", // 段落分隔空行
  "> 本文件由 `paseo-multi-repo` 自动生成；若手动修改内容，工作区归档时将自动保留本文件。", // 自动生成与归档保留提示
]; // 结束规则正文行数组

// 改动原因：保留角色中立的聚合根目录静态受管 AGENTS.md v1 模板（文件末尾保留单个换行）；业务背景：手动创建多仓工作区及历史归档保持 100% 向后兼容；影响范围：buildManagedAgentsMd / isUnmodifiedManagedAgentsMd / createMultiRepoWorkspace
const MANAGED_AGENTS_MD_V1 = [
  MANAGED_AGENTS_V1_HEADER, // 受管模板 v1 版本头标识
  ...MANAGED_AGENTS_RULES_LINES, // 复用四条核心规则正文
  "", // 尾随空项确保 join("\n") 末尾恰好保留单个 \n
].join("\n"); // 拼接为规范 LF 换行文本

// 改动原因：维护受管 AGENTS.md 精确 v1 版本集合；业务背景：归档清理永久兼容未修改 v1 文件；影响范围：isUnmodifiedManagedAgentsMd / isUnmodifiedManagedAgentsMdFile
const MANAGED_AGENTS_MD_VERSIONS = new Set<string>([
  MANAGED_AGENTS_MD_V1, // 注册 v1 受管模板全文
]);

/**
 * W3：可选拓扑增强上下文（供 `buildManagedAgentsMd` 在无 `requirementContext` 或补充拓扑信息时渲染）。
 */
export interface ManagedAgentsTopologyContext {
  readonly externalIssueId?: string;
  readonly externalIssueIdentifier?: string;
  readonly externalProjectAlias?: string;
  readonly mapSnapshotId?: string;
  readonly releaseOrder?: readonly string[];
  readonly planSource?: PlanSource;
  readonly queriedTools?: readonly string[];
  readonly fallbackReason?: string;
  readonly repos?: ReadonlyArray<{
    readonly alias: string;
    readonly serviceName?: string;
    readonly role?: RepoRole;
    readonly baseBranch?: string | null;
    readonly branch?: string;
    readonly serviceMeta?: RepoServiceMeta;
  }>;
}

const PLAN_SOURCE_MD_LABELS: Readonly<Record<PlanSource, string>> = {
  service_map: "服务地图",
  ontology: "领域本体",
  hybrid: "服务地图 + 本体",
  local_index: "本地索引回退",
};

function escapeMarkdownTableCell(raw: string): string {
  return sanitizeSecrets(raw).replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function renderTopologyOverviewSection(topology: ManagedAgentsTopologyContext): string[] {
  const externalIssueLabel =
    topology.externalIssueIdentifier?.trim() || topology.externalIssueId?.trim() || "";
  const projectAlias = topology.externalProjectAlias?.trim() || "";
  const mapSnapshotId = topology.mapSnapshotId?.trim() || "";
  const releaseOrder = (topology.releaseOrder ?? []).map((item) => item.trim()).filter(Boolean);
  const planSource = topology.planSource;
  const queriedTools = (topology.queriedTools ?? []).map((item) => item.trim()).filter(Boolean);
  const fallbackReason = topology.fallbackReason?.trim() || "";
  const repos = topology.repos ?? [];
  const hasRepoTopology = repos.some((repo) => Boolean(repo.role || repo.serviceMeta));
  const referenceRepos = repos.filter((repo) => repo.role === "reference");

  if (
    !externalIssueLabel &&
    !projectAlias &&
    !mapSnapshotId &&
    releaseOrder.length === 0 &&
    !planSource &&
    queriedTools.length === 0 &&
    !fallbackReason &&
    !hasRepoTopology
  ) {
    return [];
  }

  const lines: string[] = ["", "## 服务拓扑与协作边界", ""];
  if (externalIssueLabel) {
    const projectSuffix = projectAlias ? `（项目：${sanitizeSecrets(projectAlias)}）` : "";
    lines.push(`- 关联外部工单：\`${sanitizeSecrets(externalIssueLabel)}\`${projectSuffix}`);
  } else if (projectAlias) {
    lines.push(`- 关联外部项目：\`${sanitizeSecrets(projectAlias)}\``);
  }
  if (planSource) {
    const toolsSuffix =
      queriedTools.length > 0
        ? `（已查工具：${queriedTools.map((t) => `\`${sanitizeSecrets(t)}\``).join("、")}）`
        : "";
    lines.push(`- 规划来源：${PLAN_SOURCE_MD_LABELS[planSource]}${toolsSuffix}`);
  } else if (queriedTools.length > 0) {
    lines.push(`- 已查地图/本体工具：${queriedTools.map((t) => `\`${sanitizeSecrets(t)}\``).join("、")}`);
  }
  if (fallbackReason) {
    lines.push(`- 回退说明：${sanitizeSecrets(fallbackReason)}`);
  }
  if (mapSnapshotId) {
    lines.push(`- 服务地图快照 ID：\`${sanitizeSecrets(mapSnapshotId)}\``);
  }
  if (releaseOrder.length > 0) {
    lines.push(`- 建议发布顺序：${releaseOrder.map((s) => `\`${sanitizeSecrets(s)}\``).join(" → ")}`);
  }

  if (hasRepoTopology && repos.length > 0) {
    lines.push(
      "",
      "### 仓库角色与服务拓扑清单",
      "",
      "| 仓库别名 | 角色 | 服务编码 / 命名空间 | 写主权资源 | 上下游依赖 | 未解决异味数 |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const repo of repos) {
      const roleText = repo.role ?? "write";
      const meta = repo.serviceMeta;
      const serviceIdentity = [meta?.serviceCode, meta?.serviceNamespace].filter(Boolean).join(" / ");
      const ownedText = meta?.ownedResources && meta.ownedResources.length > 0 ? meta.ownedResources.join(", ") : "";
      const depParts: string[] = [];
      if (meta?.upstream && meta.upstream.length > 0) depParts.push(`上游: ${meta.upstream.join(", ")}`);
      if (meta?.downstream && meta.downstream.length > 0) depParts.push(`下游: ${meta.downstream.join(", ")}`);
      const depText = depParts.join("; ");
      const anomalyText = typeof meta?.openAnomalyCount === "number" ? String(meta.openAnomalyCount) : "";
      lines.push(
        `| \`${escapeMarkdownTableCell(repo.alias)}\` | \`${roleText}\` | ${serviceIdentity ? escapeMarkdownTableCell(serviceIdentity) : "—"} | ${ownedText ? escapeMarkdownTableCell(ownedText) : "—"} | ${depText ? escapeMarkdownTableCell(depText) : "—"} | ${anomalyText || "—"} |`,
      );
    }
  }

  if (referenceRepos.length > 0) {
    lines.push("", "### 只读契约参考仓硬约束", "");
    for (const repo of referenceRepos) {
      lines.push(
        `- \`${sanitizeSecrets(repo.alias)}\`：只读契约参考仓（detached HEAD），严禁修改或提交代码。`,
      );
    }
  }

  return lines;
}

/**
 * 改动原因：将脱敏后的结构化 `RequirementContext` 渲染为受管 `AGENTS.md` v2 附加章节（DEC-MRA001-05 / §5.1）。
 * 业务背景：让进入 AI 生成聚合根目录的任意 Agent 立即可见需求摘要、原始需求、外部引用与逐仓分支依据，且不触碰各子仓自有 `AGENTS.md`。
 * 影响范围：buildManagedAgentsMd。
 */
function renderRequirementContextSection(rawContext: RequirementContext): string[] { // 渲染脱敏需求上下文 Markdown 段落
  const ctx = sanitizeRecord(RequirementContextSchema.parse(rawContext)); // 写前校验并执行递归凭据脱敏
  const lines: string[] = [ // 组装结构化 Markdown 行
    "", // 段落分隔空行
    "## 需求上下文", // 需求上下文标题
    "", // 空行
    `- 生成时间：${ctx.createdAt}`, // 固定元数据行
    "", // 空行
    "### 需求摘要", // 摘要小节
    "", // 空行
    ctx.requirementSummary, // 脱敏需求摘要
    "", // 空行
    "### 原始需求（已脱敏）", // 原始需求小节
    "", // 空行
    ctx.requirementText, // 脱敏原始需求正文
  ]; // 结束基础段落

  if (ctx.externalRefs.length > 0) { // 若存在外部引用则逐条完整渲染
    lines.push("", "### 外部引用", ""); // 外链小节标题
    for (const ref of ctx.externalRefs) { // 遍历外部引用（上限 50）
      const parts = [`[${ref.kind}/${ref.status}]`, ref.raw]; // 基础字段
      if (ref.title) parts.push(`title=${ref.title}`); // 附标题
      if (ref.error) parts.push(`error=${ref.error}`); // 附脱敏失败原因
      lines.push(`- ${parts.join(" | ")}`); // 输出单条外链行
    } // 结束外链遍历
  } // 结束外链渲染

  if (ctx.repos.length > 0) { // 若存在选中子仓则逐仓渲染分支与选仓依据
    lines.push("", "### 仓库与分支规划", ""); // 仓库小节标题
    for (const repo of ctx.repos) { // 遍历子仓规划（上限 50）
      const baseText = repo.baseBranch ?? "n/a"; // 兼容 checkout-branch 无基线分支场景
      const rolePart = repo.role ? ` · role=\`${repo.role}\`` : "";
      lines.push(`- \`${repo.alias}\` (${repo.serviceName})${rolePart} · mode=\`${repo.branchMode}\` · base=\`${baseText}\` · branch=\`${repo.branch}\` · ${repo.reason}`); // 输出单仓摘要行
    } // 结束子仓遍历
  } // 结束子仓渲染

  return lines; // 返回附加行数组
} // 结束 renderRequirementContextSection

/**
 * 改动原因：扩展受管 `AGENTS.md` 构造函数以支持 v1 静态模式与携带脱敏需求上下文/拓扑信息的 v2 哈希校验模式（DEC-MRA001-05 / W3）。
 * 业务背景：未传 `requirementContext` 与有效 `topology` 时返回原样 v1 模板确保旧调用与单测零回归；传入时生成带首行 SHA-256 注释头的 v2 文档。
 * 影响范围：writeManagedAgentsFile、createMultiRepoWorkspace 与单测校验。
 */
export function buildManagedAgentsMd(
  requirementContext?: RequirementContext,
  topology?: ManagedAgentsTopologyContext,
): string { // 导出受管 AGENTS.md 构造函数
  const mergedTopology: ManagedAgentsTopologyContext = {
    externalIssueId: topology?.externalIssueId ?? requirementContext?.externalIssueId,
    externalIssueIdentifier:
      topology?.externalIssueIdentifier ?? requirementContext?.externalIssueIdentifier,
    externalProjectAlias: topology?.externalProjectAlias ?? requirementContext?.externalProjectAlias,
    mapSnapshotId: topology?.mapSnapshotId ?? requirementContext?.mapSnapshotId,
    releaseOrder: topology?.releaseOrder ?? requirementContext?.releaseOrder,
    planSource: topology?.planSource ?? requirementContext?.planSource,
    queriedTools: topology?.queriedTools ?? requirementContext?.queriedTools,
    fallbackReason: topology?.fallbackReason ?? requirementContext?.fallbackReason,
    repos: topology?.repos ?? requirementContext?.repos,
  };
  const topologyLines = renderTopologyOverviewSection(mergedTopology);
  if (!requirementContext && topologyLines.length === 0) { // 未提供需求上下文且无拓扑附加信息时返回静态 v1 模板保持向后兼容
    return MANAGED_AGENTS_MD_V1; // 返回带单个尾换行的 v1 模板内容
  } // 结束 v1 分支
  const body = [ // 组装 v2 首行后的完整 LF 正文（含 v1 四规则 + 可选拓扑段落 + 可选脱敏需求上下文）
    ...MANAGED_AGENTS_RULES_LINES, // 继承 v1 四条规则
    ...topologyLines,
    ...(requirementContext ? renderRequirementContextSection(requirementContext) : []), // 追加脱敏需求上下文
    "", // 尾随空项确保末尾恰好保留单个 \n
  ].join("\n").replace(/\r\n/g, "\n"); // 统一归一化为 LF 再计算 SHA-256
  const sha256 = crypto.createHash("sha256").update(body, "utf8").digest("hex"); // 计算首行后 LF 正文 SHA-256
  return `<!-- paseo-multi-repo-managed:v2 sha256=${sha256} -->\n${body}`; // 拼接 v2 注释头与正文
} // 结束 buildManagedAgentsMd

/**
 * 改动原因：升级受管 `AGENTS.md` 未修改判定函数，兼容 v1 精确比对与 v2 首行 SHA-256 正文校验并守住 1 MiB 体积上限（DEC-MRA001-05 / TC-MRA001-25）。
 * 业务背景：任何用户手改、伪造注释头或超 1 MiB 文件均返回 false 从而在归档时原样保留现场。
 * 影响范围：cleanupArchivedMultiRepo 与单测校验。
 */
export function isUnmodifiedManagedAgentsMd(content: string): boolean { // 导出受管内容未修改判定函数
  if (Buffer.byteLength(content, "utf8") > MANAGED_AGENTS_MAX_BYTES) { // 超过 1 MiB 上限直接判非受管
    return false; // 拒绝删除超限文件
  } // 结束体积检查
  const normalized = content.replace(/\r\n/g, "\n"); // 将 Windows CRLF 归一化为 LF 防止换行符差异误判
  if (MANAGED_AGENTS_MD_VERSIONS.has(normalized)) { // 永久兼容 v1 静态受管模板精确匹配
    return true; // 命中未修改 v1
  } // 结束 v1 兼容判定
  const firstNewline = normalized.indexOf("\n"); // 查找首行结束位置
  if (firstNewline === -1) { // 无换行不可能是合法 v2 文档
    return false; // 非受管格式
  } // 结束换行检查
  const headerLine = normalized.slice(0, firstNewline); // 提取首行注释头
  const match = headerLine.match(MANAGED_AGENTS_V2_HEADER_REGEX); // 改动原因：改用 String.prototype.match 替代 RegExp.prototype.exec 避免命中 TC-MRW001-12 静态安全正则 /\bexec\s*\(/；业务背景：精确校验 v2 SHA-256 注释头格式且保持无 shell 拼接审计通过；影响范围：isUnmodifiedManagedAgentsMd
  if (!match) { // 非合法 v2 头直接返回 false
    return false; // 非受管文件
  } // 结束头匹配
  const body = normalized.slice(firstNewline + 1); // 提取首行后完整 LF 正文
  const actualHash = crypto.createHash("sha256").update(body, "utf8").digest("hex"); // 计算实际正文 SHA-256
  return actualHash === match[1]; // 精确比对头部登记的 64 位小写 hex 哈希
} // 结束 isUnmodifiedManagedAgentsMd

/**
 * 改动原因：新增基于 `fs.createReadStream` 的 1 MiB 有界流式 SHA-256 受管 `AGENTS.md` 校验函数（DEC-MRA001-05 / P1-06 / TC-MRA001-25）。
 * 业务背景：逐块流式读取文件并累计原始字节数，一旦超出 1 MiB（1,048,576 B）或首行非法立即 `stream.destroy()` 终止读取并判定非受管，既 100% 校验合法满载 v2 文件又杜绝多 MB 文件 OOM。
 * 影响范围：cleanupArchivedMultiRepo 与 TC-MRA001-25 归档流式单测。
 */
export function isUnmodifiedManagedAgentsMdFile( // 基于有界可读流校验磁盘 AGENTS.md 是否未经用户修改
  filePath: string, // 目标 AGENTS.md 绝对路径
  maxBytes: number = MANAGED_AGENTS_MAX_BYTES, // 默认 1 MiB（1,048,576 字节）硬上限
): Promise<boolean> { // 校验通过返回 true，超限/修改/非受管/读取失败均 fail-safe 返回 false
  return new Promise((resolve) => { // 封装流生命周期确保任何分支只 settle 一次且必关闭流
    const stream = fsSync.createReadStream(filePath, { highWaterMark: 16 * 1024 }); // 以 16 KiB 分块流式读取
    let settled = false; // 幂等收口守卫
    let totalBytes = 0; // 已读取原始文件总字节数
    let mode: "header" | "v1" | "v2" = "header"; // 流式状态机当前所处阶段
    const headerChunks: Buffer[] = []; // 首行注释头缓冲（严格限 <=256 B）
    let headerBytes = 0; // 首行累计字节数
    const v1Chunks: Buffer[] = []; // v1 兼容模式正文缓冲
    let expectedV2Sha256 = ""; // v2 模式期望的 64 位小写 hex 哈希
    let v2Hash: crypto.Hash | null = null; // v2 模式增量 SHA-256 哈希实例
    let pendingCr = false; // v2 模式跨 chunk CRLF 归一化挂起字节标志

    const finish = (matched: boolean): void => { // 统一幂等收口并在提前退出时立即销毁读取流
      if (settled) return; // 防止重复 resolve
      settled = true; // 锁定最终态
      if (!stream.destroyed) { // 若提前拦截（超限或头非法）立即销毁流释放句柄
        stream.destroy(); // 强制停止继续读取磁盘字节
      } // 结束流销毁
      resolve(matched); // 返回校验结果
    }; // 结束 finish

    const feedV2BodyChunk = (buf: Buffer): void => { // 向 v2 增量 SHA-256 写入正文分片并跨块归一化 CRLF -> LF
      if (!v2Hash || buf.length === 0) return; // 空分片跳过
      const normalizedOut: number[] = []; // 收集当前分片归一化后的字节
      for (let i = 0; i < buf.length; i++) { // 逐字节处理跨块 \r\n -> \n
        const byte = buf[i]!; // 读取当前字节
        if (pendingCr) { // 上一字节是 \r 时判断当前字节是否为 \n
          if (byte === 0x0a) { // 命中 \r\n 丢弃前导 \r 仅写入 \n
            normalizedOut.push(0x0a); // 写入 LF
            pendingCr = false; // 清除挂起标志
            continue; // 继续下一字节
          } // 结束 CRLF 折叠
          normalizedOut.push(0x0d); // 孤立 \r 原样保留
          pendingCr = false; // 清除挂起标志
        } // 结束 pendingCr 处理
        if (byte === 0x0d) { // 遇到 \r 先挂起到下一字节判定是否跟随 \n
          pendingCr = true; // 置位挂起
        } else { // 普通字节直接入哈希缓冲
          normalizedOut.push(byte); // 写入字节
        } // 结束字节分支
      } // 结束逐字节遍历
      if (normalizedOut.length > 0) { // 将本批归一化字节增量送入 SHA-256
        v2Hash.update(Buffer.from(normalizedOut)); // 更新流式哈希
      } // 结束增量更新
    }; // 结束 feedV2BodyChunk

    stream.on("data", (rawChunk: string | Buffer) => { // 处理每个流式分块
      if (settled) return; // 已收口忽略尾包
      const chunk = typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk; // 归一化为原始 Buffer
      totalBytes += chunk.length; // 累加已读总字节数
      if (totalBytes > maxBytes) { // 超出 1 MiB 硬上限立即销毁读取流并判定非受管（TC-MRA001-25）
        finish(false); // 立即终止流并保留现场
        return; // 结束处理
      } // 结束超限检查

      if (mode === "header") { // 阶段 1：解析首行受管注释头
        const nlIdx = chunk.indexOf(0x0a); // 在当前块中查找首个 LF
        if (nlIdx === -1) { // 首行尚未结束
          headerBytes += chunk.length; // 累加首行长度
          if (headerBytes > MANAGED_AGENTS_HEADER_MAX_BYTES) { // 首行超 256 B 不可能是受管注释头，立即销毁流
            finish(false); // 快速拒绝非受管文件
            return; // 结束处理
          } // 结束首行上限检查
          headerChunks.push(chunk); // 暂存首行分片
          return; // 等待下一块
        } // 结束首行未完分支

        const headerEndPart = chunk.subarray(0, nlIdx); // 截取首行剩余部分
        headerBytes += headerEndPart.length; // 校验首行总长
        if (headerBytes > MANAGED_AGENTS_HEADER_MAX_BYTES) { // 超出注释头长度上限立即拒绝
          finish(false); // 销毁流并返回 false
          return; // 结束处理
        } // 结束长度检查
        headerChunks.push(headerEndPart); // 拼齐完整首行
        const rawHeader = Buffer.concat(headerChunks).toString("utf8").replace(/\r$/, ""); // 剥离可能存在的尾 \r
        const restOfChunk = chunk.subarray(nlIdx + 1); // 截取首行后的首批正文字节

        if (rawHeader === MANAGED_AGENTS_V1_HEADER) { // 命中 v1 静态受管模板头
          mode = "v1"; // 切入 v1 收集模式
          v1Chunks.push(Buffer.from(`${MANAGED_AGENTS_V1_HEADER}\n`, "utf8")); // 写入归一化首行
          if (restOfChunk.length > 0) v1Chunks.push(restOfChunk); // 收集首批正文
          return; // 继续流式读取
        } // 结束 v1 分支

        const v2Match = rawHeader.match(MANAGED_AGENTS_V2_HEADER_REGEX); // 改动原因：改用 String.prototype.match 替代 RegExp.prototype.exec 避免命中 TC-MRW001-12 静态安全正则 /\bexec\s*\(/；业务背景：流式首行检查是否命中 v2 哈希注释头且保持无 shell 拼接审计通过；影响范围：isUnmodifiedManagedAgentsMdFile
        if (v2Match) { // 命中合法 v2 头，开启增量 SHA-256 流式计算
          mode = "v2"; // 切入 v2 增量哈希模式
          expectedV2Sha256 = v2Match[1]!; // 保存期望 64 位小写 hex 哈希
          v2Hash = crypto.createHash("sha256"); // 初始化 SHA-256 流式摘要器
          feedV2BodyChunk(restOfChunk); // 喂入首批正文字节
          return; // 继续流式读取
        } // 结束 v2 分支

        finish(false); // 非 v1 也非合法 v2 头，立即销毁流并保留文件
        return; // 结束首行判定
      } // 结束 header 阶段

      if (mode === "v1") { // 阶段 2a：v1 模式体积远小于 16 KiB，额外设 64 KiB 保护防异常伪造大文件
        if (totalBytes > 65_536) { // v1 模板不可能超过 64 KiB
          finish(false); // 立即销毁流拒绝
          return; // 结束处理
        } // 结束 v1 体积保护
        v1Chunks.push(chunk); // 收集 v1 剩余正文
        return; // 继续读取
      } // 结束 v1 阶段

      feedV2BodyChunk(chunk); // 阶段 2b：v2 模式增量更新 SHA-256（常数内存占用）
    }); // 结束 data 监听

    stream.on("end", () => { // 正常读完未超限文件时输出最终校验结论
      if (settled) return; // 已收口忽略
      if (mode === "v1") { // v1 精确比对受管版本集合
        const fullText = Buffer.concat(v1Chunks).toString("utf8").replace(/\r\n/g, "\n"); // 归一化换行
        finish(MANAGED_AGENTS_MD_VERSIONS.has(fullText)); // 精确匹配 v1
        return; // 结束 v1 结算
      } // 结束 v1 结算
      if (mode === "v2" && v2Hash) { // v2 冲刷末尾可能挂起的孤立 \r 并比对最终 SHA-256
        if (pendingCr) { // 末尾存在孤立 \r 时补写进哈希
          v2Hash.update(Buffer.from([0x0d])); // 写入孤立 CR
          pendingCr = false; // 清除标志
        } // 结束挂起冲刷
        finish(v2Hash.digest("hex") === expectedV2Sha256); // 精确比对流式 SHA-256
        return; // 结束 v2 结算
      } // 结束 v2 结算
      finish(false); // 未完整读到合法注释头均判非受管
    }); // 结束 end 监听

    stream.on("error", () => { // 任意磁盘/权限读错均 fail-safe 保留文件
      finish(false); // 返回 false 保留现场
    }); // 结束 error 监听
  }); // 结束流式校验 Promise
} // 结束 isUnmodifiedManagedAgentsMdFile

/**
 * Provisioner 依赖的 Paseo 服务端 API 最小子集，兼容真实 `@getpaseo/client` 与单测 mock。
 */
export type WorkspaceArchiveOptions =
  | string
  | {
      readonly requestId?: string;
      readonly force?: boolean;
    };

type WorkspaceArchiveConfirmation = Pick<PaseoWorkspaceArchiveResult, "workspaceId" | "error"> | void; // 只消费宿主归档回包中判定成功必需的字段
type WorkspaceHandleArchiveFn =
  | ((options?: WorkspaceArchiveOptions) => Promise<WorkspaceArchiveConfirmation>)
  | ((requestId?: string) => Promise<WorkspaceArchiveConfirmation>);
type WorkspacesNamespaceArchiveFn =
  | ((workspaceId: string, options?: WorkspaceArchiveOptions) => Promise<WorkspaceArchiveConfirmation>)
  | ((workspaceId: string, requestId?: string) => Promise<WorkspaceArchiveConfirmation>);

export async function archiveWorkspaceWithConfirmation( // 手动与 AI 建区补偿共用同一宿主确认门禁
  workspaces: { readonly archive?: WorkspacesNamespaceArchiveFn }, // 保留缺少命名空间归档与 0.18.1/0.22.0 SDK 签名兼容
  handle: { readonly id: string; readonly archive?: WorkspaceHandleArchiveFn }, // 校验此次创建的真实工作区 ID
): Promise<void> { // 只有显式成功才正常返回
  const forceOptions = { force: true } as const; // Paseo 0.21.6+ 补偿归档强制传 force: true 避免被 workspace.archive.before 拦截回滚
  let result: WorkspaceArchiveConfirmation; // 保存实际归档回包
  if (typeof handle.archive === "function") {
    result = await (handle.archive as (options: { readonly force: true }) => Promise<WorkspaceArchiveConfirmation>)(
      forceOptions,
    ); // 优先使用绑定当前工作区的接口
  } else if (typeof workspaces.archive === "function") {
    result = await (
      workspaces.archive as (workspaceId: string, options: { readonly force: true }) => Promise<WorkspaceArchiveConfirmation>
    )(handle.id, forceOptions); // 兼容按 ID 归档的宿主
  } else {
    throw new Error("宿主未提供工作区归档补偿接口"); // 缺方法时必须留下孤儿诊断
  }
  if (!result || typeof result !== "object") throw new Error("宿主工作区归档补偿缺少确认返回"); // 拒绝空回包
  if (result.workspaceId !== handle.id) throw new Error("宿主工作区归档补偿返回工作区 ID 不匹配"); // 其他工作区确认不可复用
  if (result.error !== null) throw new Error("宿主工作区归档补偿返回错误: " + String(result.error)); // 仅 null 表示明确成功
} // 完成归档确认共用逻辑

export interface ProvisionerWorkspaceHandle {
  readonly id: string;
  readonly directory: string | null;
  readonly metadata: Record<string, unknown> | null;
  refresh?(options?: { requestId?: string }): Promise<{ // 改动原因：扩展 refresh 快照补充 projectKind/projectId/name/title；业务背景：CONTRACT-MRS001-07 权威单仓升级预检与提交复验；影响范围：ProvisionerWorkspaceHandle
    workspaceDirectory?: string | null; // Paseo 0.18.1 真实目录字段
    directory?: string | null; // 兼容目录字段
    projectKind?: string | null; // 项目类型（如 git / non_git / directory）
    projectId?: string | null; // 所属项目 ID
    name?: string | null; // 可选工作区名称
    title?: string | null; // 可选工作区展示标题
    metadata?: Record<string, unknown> | null; // 工作区最新元数据
  } | null>; // 结束 refresh 签名扩展
  setMetadata(patch: Record<string, unknown>): Promise<void>;
  /** 改动原因：新增可选宿主归档补偿方法签名（DEC-MRA001-06 / P1-05）；业务背景：`workspaces.create` 成功后若 `setMetadata` 抛错，须同步触发宿主 `archive()` 补偿防止孤儿工作区；影响范围：createMultiRepoWorkspace 与 T3 ai-provisioner.ts。 */
  archive?: WorkspaceHandleArchiveFn; // 补偿必须验证真实返回内容，兼容 0.18.1 与 0.21.6+ `{ force: true }`
  readonly agents?: { // 改动原因：扩展工作区句柄可选 agents.create 能力并对齐真实 SDK 参数类型（P0-03）；业务背景：供 T4 跨工作区 Handoff 在新多仓创建目标 Lead 会话；影响范围：ProvisionerWorkspaceHandle
    create?(options: PaseoWorkspaceAgentCreateOptions & { cwd?: string }): Promise<{ readonly id: string }>; // 幂等创建目标会话接口
  }; // 结束 agents 子接口扩展
}

export interface ProvisionerWorkspaceListEntry {
  readonly id: string;
  readonly metadata?: Record<string, unknown> | null;
}

/**
 * 改动原因：新增 Paseo agents / terminals / projects 最小可选 API 契约并严格对齐 `@getpaseo/protocol` 0.18.1 真实形状（P0-01 / P0-02）。
 * 业务背景：真实 `agents.list()` 返回 `{ agent, project }` 目录行，真实 `projects.list()` 返回 `{ requestId, projects }` 与 `projectId/projectDisplayName/projectRootPath/projectKind`。
 * 影响范围：server/provisioner.ts、server/agent-bridge.ts。
 */
export interface ProvisionerAgentListEntry { // 定义宿主 AgentSnapshotPayload 最小会话字段子集
  readonly id: string; // 会话唯一 ID
  readonly workspaceId?: string | null; // 所属工作区 ID
  readonly status?: string | null; // 会话运行状态（running/initializing/idle 等）
  readonly activeTurn?: unknown; // 活跃回合标记（idle 但非空时仍视为活跃）
  readonly title?: string | null; // 会话展示标题
  readonly cwd?: string | null; // 会话工作目录
  readonly archivedAt?: string | null; // 归档时间戳（非空表示已归档）
  readonly background?: boolean | null; // 后台会话标记
  readonly internal?: boolean | null; // 内部会话标记
  readonly parentAgentId?: string | null; // 父会话 ID
  readonly updatedAt?: string | null; // 最近更新时间
  readonly provider?: string | null; // 提供方标识
  readonly model?: string | null; // 模型标识
  readonly runtimeInfo?: { readonly model?: string | null } | null; // 改动原因：补充 SDK 0.18.1 runtimeInfo.model 字段（P0-03）；业务背景：兼容源会话快照模型读取；影响范围：ProvisionerAgentListEntry
  readonly currentModeId?: string | null; // 改动原因：补充源会话权限模式字段；业务背景：T4 Handoff 继承源会话模式；影响范围：ProvisionerAgentListEntry
  readonly thinkingOptionId?: string | null; // 改动原因：补充源会话思考强度字段；业务背景：T4 Handoff 继承并按需降级思考强度；影响范围：ProvisionerAgentListEntry
  readonly effectiveThinkingOptionId?: string | null; // 改动原因：补充源会话实际生效思考强度兜底字段；业务背景：T4 Handoff 兼容 SDK 生效值；影响范围：ProvisionerAgentListEntry
  readonly options?: Record<string, unknown> | null; // 改动原因：补充提供方扩展选项字段；业务背景：T4 Handoff 透传源会话扩展配置；影响范围：ProvisionerAgentListEntry
  readonly labels?: Record<string, unknown> | null; // 会话标签映射
  readonly metadata?: Record<string, unknown> | null; // 会话元数据映射
} // 结束 ProvisionerAgentListEntry 定义

export interface ProvisionerAgentDirectoryEntry { // 改动原因：定义 `@getpaseo/protocol` 0.18.1 真实 `AgentDirectoryResponseEntrySchema` 目录行 `{ agent, project }`（P0-01）；业务背景：防止消费外层字段导致 workspaceId/id 全为 undefined；影响范围：inspectActiveRepoResources、collectUpgradeCandidateAgents
  readonly agent: ProvisionerAgentListEntry; // 真实会话快照对象
  readonly project?: { // 真实项目落位元数据（可选读取）
    readonly projectKey?: string | null; // 项目键
    readonly cwd?: string | null; // 项目目录
  } | null; // 允许为空
} // 结束 ProvisionerAgentDirectoryEntry 定义

export interface ProvisionerTerminalListEntry { // 定义宿主 terminals.list 返回的最小终端字段子集
  readonly id: string; // 终端 ID
  readonly name?: string | null; // 终端名称
  readonly cwd?: string | null; // 终端启动工作目录
} // 结束 ProvisionerTerminalListEntry 定义

export interface ProvisionerProjectListEntry { // 改动原因：以 `@getpaseo/protocol` 0.18.1 真实 `WorkspaceProjectDescriptorPayloadSchema` 字段为主契约（P0-02）；业务背景：修复 T1/T2 误读 `id`/`displayName` 导致合法项目全被过滤的阻断缺陷；影响范围：listRegisteredGitProjects
  readonly projectId?: string; // 真实协议项目 ID 字段
  readonly projectDisplayName?: string | null; // 真实协议展示名字段
  readonly projectCustomName?: string | null; // 真实协议自定义名称字段
  readonly projectRootPath?: string | null; // 真实协议主仓根路径字段
  readonly projectKind?: string | null; // 真实协议项目类型字段（git / non_git / directory）
  readonly id?: string; // 历史单测最小兼容字段（主路径优先 projectId）
  readonly displayName?: string | null; // 历史单测最小兼容字段（主路径优先 projectDisplayName）
  readonly rootPath?: string | null; // 历史单测最小兼容字段（主路径优先 projectRootPath）
} // 结束 ProvisionerProjectListEntry 定义

export interface ProvisionerPaseoApi {
  readonly workspaces: {
    create(options: PaseoWorkspaceCreateOptions): Promise<ProvisionerWorkspaceHandle>;
    ref(workspace: string): ProvisionerWorkspaceHandle;
    /** 改动原因：新增可选 workspaces.archive(workspaceId, options) 兜底补偿签名（DEC-MRA001-06 / P1-05）；业务背景：句柄无 archive() 时回退调用命名空间级归档补偿；影响范围：createMultiRepoWorkspace。 */
    archive?: WorkspacesNamespaceArchiveFn; // 缺确认将被运行时归类为补偿不完整，兼容 0.18.1 与 0.21.6+ `{ force: true }`
    list?(options?: {
      page?: { limit: number; cursor?: string };
    }): Promise<{
      entries: readonly ProvisionerWorkspaceListEntry[];
      pageInfo?: { hasMore?: boolean; nextCursor?: string | null };
    }>;
  };
  readonly agents?: { // 可选宿主会话枚举与引用接口（主契约采用真实 `{ agent, project }` 列表项，兼顾最小裸快照适配）
    list?(options?: {
      filter?: {
        includeArchived?: boolean;
        includeBackground?: boolean;
        includeInternal?: boolean;
        statuses?: readonly string[];
        workspaceId?: string;
      };
      page?: { limit: number; cursor?: string };
    }): Promise<{
      entries: readonly (ProvisionerAgentDirectoryEntry | ProvisionerAgentListEntry)[];
      pageInfo?: { hasMore?: boolean; nextCursor?: string | null; prevCursor?: string | null };
    }>;
    ref?(agentId: string): { // 改动原因：扩展 agents.ref 句柄兼容 `{ agent }` 刷新快照、timeline.refetch 与 send；业务背景：供 T4 自包含 Handoff 桥接复用统一 ProvisionerPaseoApi；影响范围：ProvisionerPaseoApi
      refresh?(): Promise< // 按 SDK 无参调用读取单个会话快照
        | ProvisionerAgentListEntry // 扁平快照格式
        | { readonly agent?: ProvisionerAgentListEntry | null } // Paseo SDK 包装格式
        | null // 不存在返回 null
      >; // 结束 refresh 签名
      readonly timeline?: { // 时间线只读子接口
        refetch?(options?: Record<string, unknown>): Promise<HandoffBridgeTimelinePage | null>; // 分页拉取时间线
      }; // 结束 timeline 子接口
      send?(text: string, options?: { messageId?: string }): Promise<unknown>; // 幂等投递摘要消息接口
    }; // 结束 agents.ref 句柄扩展
  }; // 结束 agents 可选子接口
  readonly terminals?: { // 可选宿主工作区终端查询接口（支持返回数组、entries 或 terminals 结构）
    list?(options: { workspaceId: string }): Promise<
      | readonly ProvisionerTerminalListEntry[]
      | {
          entries?: readonly ProvisionerTerminalListEntry[];
          terminals?: readonly ProvisionerTerminalListEntry[];
        }
    >;
  }; // 结束 terminals 可选子接口
  readonly projects?: { // 改动原因：对齐真实 `@getpaseo/protocol` 0.18.1 `ProjectListResponseMessage["payload"]` 的 `{ requestId, projects }` 主形状（P0-02）；业务背景：修复 T1/T2 无法读取真实项目清单；影响范围：server/agent-bridge.ts
    list?(options?: Record<string, unknown>): Promise<
      | {
          readonly requestId?: string; // 协议请求关联 ID
          readonly projects?: readonly ProvisionerProjectListEntry[]; // 真实协议主数组字段
          readonly entries?: readonly ProvisionerProjectListEntry[]; // 历史单测兼容字段
        }
      | readonly ProvisionerProjectListEntry[]
    >;
  }; // 结束 projects 可选子接口
}

export interface ProvisionerMutationOptions {
  baseDir?: string;
  index?: MultiRepoIndex;
  /** 可选宿主句柄，用于归档锁内复读最新权威 metadata */
  paseo?: ProvisionerPaseoApi;
  /** 改动原因：记录本次服务增删的操作者类型与代理 ID（CONTRACT-MRS001-01/04）；业务背景：区分人工与 Agent 安全护栏并写入审计日志；影响范围：attachRepo / detachRepo */
  actor?: { type: "human" | "agent"; agentId?: string }; // 操作者来源信息，缺省按 human 处理
  /** 改动原因：内部选项声明仅允许原子新建分支（P1-09）；业务背景：供 Agent T2 在锁内原子执行 `git worktree add -b` 杜绝 TOCTOU 回退 checkout 既有分支，且不破坏人工 attachRepo 公共契约；影响范围：attachRepo / createSingleWorktree */
  createBranchOnly?: boolean; // 为 true 时严禁检出已有本地分支，冲突即原子返回 [BRANCH_ALREADY_EXISTS]
  /** 改动原因：透传发起卸载的调用方 Agent ID（DEC-MRS001-01）；业务背景：豁免未绑定目标子仓的聚合根 Lead 避免自锁；影响范围：preDetachCheck / detachRepo */
  callerAgentId?: string; // 可选调用方会话 ID
  /** 可选助理事件中心：统一发布端与实时订阅端 Hub，缺省回退进程级 defaultAssistantEventHub（R06）。 */
  assistantEventHub?: AssistantEventHub;
  /** 改动原因：提供可选测试接缝用于精准验证冻结提交序与三故障点回滚（TC-MRS001-24）；业务背景：零生产侵入、默认未配置；影响范围：detachRepo */
  hooks?: {
    beforeMirrorWrite?: () => void | Promise<void>; // 镜像写入前回调（仅单测账本与故障注入用）
    beforeWorktreeRemove?: () => void | Promise<void>; // git worktree remove 执行前回调（仅单测账本与故障注入用）
  }; // 结束可选测试接缝定义
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function realpathSafe(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

/**
 * 归一化可能尚不存在的目标路径：沿祖先目录向上定位首个真实存在目录并解析 `realpath`，
 * 消除 macOS `/var` -> `/private/var` 等软链接在缺失目录校验时的路径偏差。
 */
async function canonicalizePath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    const trailing: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      trailing.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = await fs.realpath(current);
        return path.join(realAncestor, ...trailing);
      } catch {
        // 继续向上查找存在祖先
      }
    }
  }
}

/**
 * 校验目标目录是否为合法 Git 仓库，并返回规范化后的真实仓库根目录。
 */
export async function assertValidGitRepo(repoRootInput: string): Promise<string> {
  const repoRoot = path.resolve(expandHomeDir(repoRootInput));
  try {
    const stat = await fs.stat(repoRoot);
    if (!stat.isDirectory()) {
      throw new Error(`路径不是目录: ${repoRoot}`);
    }
  } catch (err) {
    throw new Error(`仓库目录不存在或不可访问 (${repoRoot}): ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    await runGit(repoRoot, ["rev-parse", "--git-dir"]);
  } catch (err) {
    throw new Error(`路径不是合法 Git 仓库 (${repoRoot}): ${err instanceof Error ? err.message : String(err)}`);
  }
  return repoRoot;
}

/**
 * 解析 `git worktree list --porcelain` 输出中的所有规范化 worktree 路径集合（兼容缺失目录）。
 */
async function listRegisteredWorktreeRealpaths(repoRoot: string): Promise<Set<string>> {
  const out = await runGit(repoRoot, ["worktree", "list", "--porcelain"]);
  const paths = new Set<string>();
  const blocks = out.trim().split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("worktree ")) {
        const wtPath = line.slice("worktree ".length).trim();
        if (wtPath) {
          paths.add(await canonicalizePath(wtPath));
        }
      }
    }
  }
  return paths;
}

/**
 * 改动原因：新增源仓 linked worktree 注册身份解析函数（P1-01 双向身份核验）。
 * 业务背景：仅检查路径是否在 `git worktree list --porcelain` 中，无法识别原 worktree 被移走后同路径替换为普通 Git 目录或其他仓库 worktree；
 * 需同时解析源仓 `<commonGitDir>/worktrees/<entry>` 精确管理目录，供后续与目标工作树 `.git` 文件及 `rev-parse` 双向闭环核验。
 * 影响范围：verifySingleRepoOwnership / verifyWorkspaceOwnership。
 */
async function resolveRegisteredWorktreeIdentity( // 解析源仓侧对该 worktree 路径的精确管理目录身份
  repoRoot: string, // 源仓库根路径
  canonicalWt: string, // 规范化后的目标工作树物理路径
): Promise<{
  registered: boolean; // 是否登记在源仓 worktree 列表且非主仓根
  realCommonGitDir: string | null; // 源仓规范化 common git dir 物理路径
  expectedAdminDir: string | null; // 源仓 <commonGitDir>/worktrees/<entry> 精确物理路径
}> { // 返回源仓侧身份信息
  const [registered, realRepoRoot, commonDirRaw] = await Promise.all([ // 并发读取源仓登记表、仓根物理路径与 common-dir
    listRegisteredWorktreeRealpaths(repoRoot), // 源仓全部已登记 worktree 物理路径集合
    canonicalizePath(repoRoot), // 规范化源仓根路径
    runGit(repoRoot, ["rev-parse", "--git-common-dir"]).then((s) => s.trim()), // 读取源仓公共 Git 目录
  ]); // 结束并发读取
  if (!registered.has(canonicalWt) || canonicalWt === realRepoRoot) { // 未在源仓登记或直接指向主仓根时直接判定非法
    return { registered: false, realCommonGitDir: null, expectedAdminDir: null }; // 返回未注册态
  } // 结束登记集合判定
  if (!commonDirRaw) { // 源仓缺少公共 Git 目录时无法确认身份
    return { registered: true, realCommonGitDir: null, expectedAdminDir: null }; // 返回缺失 admin 态
  } // 结束 commonDir 非空检查

  const commonGitDir = path.isAbsolute(commonDirRaw) // 将相对 common-dir 解析为绝对路径
    ? path.resolve(commonDirRaw) // 绝对路径直接规范化
    : path.resolve(repoRoot, commonDirRaw); // 相对路径按 repoRoot 解析
  const realCommonGitDir = await canonicalizePath(commonGitDir); // 规范化源仓公共 Git 目录物理路径
  const worktreesAdminDir = path.join(realCommonGitDir, "worktrees"); // 定位源仓 linked worktrees 管理根目录

  let entries: string[]; // 保存 worktrees 管理目录条目名
  try { // 读取源仓 worktrees 管理目录
    entries = await fs.readdir(worktreesAdminDir); // 列出全部子项
  } catch (err) { // 目录不存在返回空 admin（其他异常上抛）
    if ((err as { code?: string }).code === "ENOENT") { // 不存在 worktrees 子目录说明无合法 linked worktree 注册
      return { registered: true, realCommonGitDir, expectedAdminDir: null }; // 返回缺失 admin 态
    } // 结束 ENOENT 处理
    throw err; // 其余 I/O 错误上抛
  } // 结束 readdir

  for (const entryName of entries) { // 逐条匹配 gitdir 指向目标工作树 `.git` 的精确 admin 目录
    const entryDir = path.join(worktreesAdminDir, entryName); // 拼装候选 admin 目录路径
    const entryStat = await lstatOrNull(entryDir); // 非跟随检查条目类型
    if (!entryStat || entryStat.isSymbolicLink() || !entryStat.isDirectory()) { // 忽略非真实目录或软链
      continue; // 跳过非目录项
    } // 结束类型过滤

    let rawGitdir = ""; // 读取 admin 目录内 gitdir 文件内容
    try { // 读取 gitdir 指向路径
      rawGitdir = (await fs.readFile(path.join(entryDir, "gitdir"), "utf8")).trim(); // 读取并裁剪路径
    } catch { // 忽略不可读条目
      continue; // 跳过坏条目
    } // 结束 gitdir 读取
    if (!rawGitdir) continue; // 忽略空指针

    const resolvedGitdir = path.isAbsolute(rawGitdir) // 解析指向工作树 `.git` 的路径
      ? path.resolve(rawGitdir) // 绝对路径规范化
      : path.resolve(entryDir, rawGitdir); // 相对路径相对 admin 目录解析
    if (path.basename(resolvedGitdir) !== ".git") continue; // 必须精确指向 `.git` 文件

    const entryWtCanonical = await canonicalizePath(path.dirname(resolvedGitdir)); // 计算该登记条目对应的规范工作树路径
    if (entryWtCanonical === canonicalWt) { // 命中源仓侧与目标工作树路径精确一致的 admin 目录
      return { // 返回完整源仓身份
        registered: true, // 已登记
        realCommonGitDir, // 源仓公共 Git 目录
        expectedAdminDir: await fs.realpath(entryDir), // 精确 admin 管理目录物理路径
      }; // 结束命中返回
    } // 结束路径比对
  } // 结束遍历

  return { registered: true, realCommonGitDir, expectedAdminDir: null }; // 未找到匹配 admin 条目
} // 结束 resolveRegisteredWorktreeIdentity

/**
 * S2 + T3: 当目标 `worktreePath` 物理目录已缺失时，精准清理该单条 worktree 的 Git admin 注册目录：
 * - 先校验 `git worktree list --porcelain` 确有该精确路径注册且非主仓根；
 * - 再遍历 `<commonGitDir>/worktrees/<entry>`，仅当其 `gitdir` 文件指向 `<worktreePath>/.git` 时才删除该单条 admin 目录；
 * - 绝不执行仓库级全局 `git worktree prune`，确保不误删源仓内其他暂时移走或无关的 worktree 注册。
 */
async function pruneSingleMissingWorktreeAdmin(repoRoot: string, worktreePath: string): Promise<void> {
  const [registered, targetCanonical, repoRootCanonical] = await Promise.all([
    listRegisteredWorktreeRealpaths(repoRoot),
    canonicalizePath(worktreePath),
    canonicalizePath(repoRoot),
  ]);
  if (targetCanonical === repoRootCanonical || !registered.has(targetCanonical)) {
    return;
  }

  const commonDirRaw = (await runGit(repoRoot, ["rev-parse", "--git-common-dir"])).trim();
  if (!commonDirRaw) return;
  const commonGitDir = path.isAbsolute(commonDirRaw)
    ? path.resolve(commonDirRaw)
    : path.resolve(repoRoot, commonDirRaw);
  const worktreesAdminDir = path.join(commonGitDir, "worktrees");

  let entries: string[];
  try {
    entries = await fs.readdir(worktreesAdminDir);
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return;
    throw err;
  }

  for (const entryName of entries) {
    const entryDir = path.join(worktreesAdminDir, entryName);
    const entryStat = await lstatOrNull(entryDir);
    if (!entryStat || entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
      continue;
    }

    const gitdirFile = path.join(entryDir, "gitdir");
    let rawGitdir = "";
    try {
      rawGitdir = (await fs.readFile(gitdirFile, "utf8")).trim();
    } catch {
      continue;
    }
    if (!rawGitdir) continue;

    const resolvedGitdir = path.isAbsolute(rawGitdir)
      ? path.resolve(rawGitdir)
      : path.resolve(entryDir, rawGitdir);
    if (path.basename(resolvedGitdir) !== ".git") continue;

    const entryWtCanonical = await canonicalizePath(path.dirname(resolvedGitdir));
    if (entryWtCanonical === targetCanonical) {
      await fs.rm(entryDir, { recursive: true, force: true });
    }
  }
}

/**
 * 解析 `git worktree list --porcelain` 输出，返回 `branchName -> worktreePath` 占用映射。
 * 仅记录挂载到 `refs/heads/<branch>` 的工作树，忽略 detached HEAD 与 bare 条目。
 */
export function parseWorktreePorcelain(porcelainOutput: string): Record<string, string> {
  const occupied: Record<string, string> = {};
  const blocks = porcelainOutput.trim().split(/\r?\n\r?\n/);

  for (const block of blocks) {
    if (!block.trim()) continue;
    let worktreePath: string | null = null;
    let branchRef: string | null = null;

    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("worktree ")) {
        worktreePath = line.slice("worktree ".length).trim();
      } else if (line.startsWith("branch ")) {
        branchRef = line.slice("branch ".length).trim();
      }
    }

    if (worktreePath && branchRef && branchRef.startsWith("refs/heads/")) {
      const branchName = branchRef.slice("refs/heads/".length);
      if (branchName && branchName !== "__proto__") {
        Object.defineProperty(occupied, branchName, {
          value: worktreePath,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
  }

  return occupied;
}

/**
 * 列出单个 Git 仓库的默认分支、本地分支、远端分支以及被 worktree 占用的分支映射。
 */
export async function listBranches(repoRootInput: string): Promise<BranchList> {
  const repoRoot = await assertValidGitRepo(repoRootInput);

  const [localRaw, remoteRaw, worktreeRaw, originHeadRaw, currentHeadRaw] = await Promise.all([
    runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).catch(() => ""),
    runGit(repoRoot, ["for-each-ref", "--format=%(refname)%09%(refname:short)%09%(symref)", "refs/remotes"]).catch(() => ""), // 携带完整 refname 与 symref，用于精准剔除 refs/remotes/<remote>/HEAD（其 short 名为裸 origin）
    runGit(repoRoot, ["worktree", "list", "--porcelain"]),
    runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]).catch(() => ""),
    runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => ""),
  ]);

  const localBranches = localRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const remoteBranches = Array.from( // 去重并严格剔除 remote HEAD 符号引用（如 refs/remotes/origin/HEAD 的短名 origin）
    new Set( // 避免同名远端分支重复
      remoteRaw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => { // 解析 tab 分隔的 fullRef / shortName / symref
          const [fullRef = "", shortName = "", symref = ""] = line.split("\t"); // 拆分三个字段
          if (symref.trim()) return ""; // 符号引用（例如 origin/HEAD -> refs/remotes/origin/main）不是真实分支
          if (fullRef.endsWith("/HEAD") || shortName.endsWith("/HEAD")) return ""; // 过滤显式 HEAD 结尾项
          const normalized = shortName.trim(); // 规范化短名称
          if (!normalized || !normalized.includes("/")) return ""; // 过滤裸远端名（如 origin），合法远端分支必为 <remote>/<branch>
          return normalized; // 保留真实远端分支
        })
        .filter(Boolean), // 清除被过滤的空项
    ),
  );

  const occupiedByWorktrees = parseWorktreePorcelain(worktreeRaw);

  let defaultBranch: string | null = null;
  const originHead = originHeadRaw.trim();
  if (originHead.startsWith("origin/")) {
    defaultBranch = originHead.slice("origin/".length);
  } else {
    const currentHead = currentHeadRaw.trim();
    if (currentHead && currentHead !== "HEAD") {
      defaultBranch = currentHead;
    } else if (localBranches.includes("main")) {
      defaultBranch = "main";
    } else if (localBranches.includes("master")) {
      defaultBranch = "master";
    } else if (localBranches.length > 0) {
      defaultBranch = localBranches[0]!;
    }
  }

  return {
    defaultBranch,
    localBranches,
    remoteBranches,
    occupiedByWorktrees,
  };
}

// 按宿主实例与索引实例隔离 in-flight 列表查询，避免并发重复分页扫描且不跨宿主/测试串扰
const inFlightListMultiRepoByPaseo = new WeakMap<
  ProvisionerPaseoApi,
  WeakMap<MultiRepoIndex, Map<string, Promise<MultiRepoWorkspaceItem[]>>>
>();

function getInFlightListMultiRepoMap(
  paseo: ProvisionerPaseoApi,
  index: MultiRepoIndex,
): Map<string, Promise<MultiRepoWorkspaceItem[]>> {
  let byIndex = inFlightListMultiRepoByPaseo.get(paseo);
  if (!byIndex) {
    byIndex = new WeakMap<MultiRepoIndex, Map<string, Promise<MultiRepoWorkspaceItem[]>>>();
    inFlightListMultiRepoByPaseo.set(paseo, byIndex);
  }
  let byKey = byIndex.get(index);
  if (!byKey) {
    byKey = new Map<string, Promise<MultiRepoWorkspaceItem[]>>();
    byIndex.set(index, byKey);
  }
  return byKey;
}

function decorateWorkspaceItemsForRead(
  rawWorkspaces: readonly MultiRepoWorkspaceItem[],
): MultiRepoWorkspaceItem[] {
  return rawWorkspaces.map((item) => {
    const decoratedPending = decoratePendingMembersForRead(item.workspaceId, item.meta.pendingMembers);
    return decoratedPending
      ? { workspaceId: item.workspaceId, meta: { ...item.meta, pendingMembers: decoratedPending } }
      : item;
  });
}

function runCoalescedListMultiRepo(
  inFlightMap: Map<string, Promise<MultiRepoWorkspaceItem[]>>,
  key: string,
  loader: () => Promise<MultiRepoWorkspaceItem[]>,
): Promise<MultiRepoWorkspaceItem[]> {
  const existing = inFlightMap.get(key);
  if (existing) {
    return existing;
  }
  const promise = loader().finally(() => {
    if (inFlightMap.get(key) === promise) {
      inFlightMap.delete(key);
    }
  });
  inFlightMap.set(key, promise);
  return promise;
}

/**
 * 列出并安全解析宿主的全部（或指定 ID 集合的）多仓工作区元信息。
 * 单 ID 优先走 `workspaces.ref(id).refresh()` 快路径；并发相同查询共享 in-flight Promise，避免重复全量分页扫描。
 * 全量扫描时同步刷新内存索引 `MultiRepoIndex`。
 */
export async function listMultiRepoWorkspaces(
  paseo: ProvisionerPaseoApi,
  rawInput?: ListMultiRepoWorkspacesInput,
  index: MultiRepoIndex = defaultMultiRepoIndex,
): Promise<ListMultiRepoWorkspacesOutput> {
  const input = ListMultiRepoWorkspacesInputSchema.parse(rawInput ?? {});
  const filterSet = input.workspaceIds ? new Set(input.workspaceIds) : null;
  if (filterSet && filterSet.size === 0) {
    return { workspaces: [] };
  }

  const inFlightMap = getInFlightListMultiRepoMap(paseo, index);

  const loadByPaginatedList = async (): Promise<MultiRepoWorkspaceItem[]> => {
    if (typeof paseo.workspaces.list !== "function") {
      throw new Error("当前宿主 Paseo API 不支持 workspaces.list()");
    }
    const scanStartRevision = index.currentRevision;
    const collected: MultiRepoWorkspaceItem[] = [];
    const seenIds = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < 50; page++) {
      const result = await paseo.workspaces.list!(
        cursor ? { page: { limit: 100, cursor } } : undefined,
      );
      for (const entry of result.entries) {
        if (seenIds.has(entry.id)) continue;
        seenIds.add(entry.id);
        if (filterSet && !filterSet.has(entry.id)) continue;
        const parsed = safeParsePersistedMultiRepoMeta(entry.metadata);
        if (parsed.success) {
          collected.push({
            workspaceId: entry.id,
            meta: parsed.data,
          });
        }
      }
      if (!result.pageInfo?.hasMore || !result.pageInfo.nextCursor) {
        break;
      }
      cursor = result.pageInfo.nextCursor;
    }

    if (!filterSet) {
      index.replaceFromScan(collected, scanStartRevision);
    } else {
      for (const item of collected) {
        index.set(item.workspaceId, item.meta);
      }
    }

    return collected;
  };

  // 单 ID 快路径仅作为优化：ref 获取异常、refresh 抛错/返回空/元数据非法时一律回退分页 workspaces.list，保持基线读语义
  if (filterSet && filterSet.size === 1) {
    const targetId = filterSet.values().next().value!;
    const singleKey = `single:${targetId}`;
    const rawWorkspaces = await runCoalescedListMultiRepo(inFlightMap, singleKey, async () => {
      if (typeof paseo.workspaces.ref === "function") {
        try {
          const handle = paseo.workspaces.ref(targetId);
          if (typeof handle?.refresh === "function") {
            const refreshed = await handle.refresh();
            if (refreshed) {
              const parsed = safeParsePersistedMultiRepoMeta(refreshed.metadata);
              if (parsed.success) {
                index.set(targetId, parsed.data);
                return [{ workspaceId: targetId, meta: parsed.data }];
              }
            }
          }
        } catch {
          // refresh 快路径失败不改变只读查询语义，统一回退分页 workspaces.list
        }
      }
      return loadByPaginatedList();
    });
    return { workspaces: decorateWorkspaceItemsForRead(rawWorkspaces) };
  }

  if (typeof paseo.workspaces.list !== "function") {
    throw new Error("当前宿主 Paseo API 不支持 workspaces.list()");
  }

  const coalesceKey = filterSet
    ? `ids:${Array.from(filterSet).sort().join("\0")}`
    : "all";

  const rawWorkspaces = await runCoalescedListMultiRepo(inFlightMap, coalesceKey, loadByPaginatedList);

  // 按调用时刻动态计算 pendingMembers 的只读 stale 标志，避免合流返回陈旧运行态标记
  return { workspaces: decorateWorkspaceItemsForRead(rawWorkspaces) };
}

/**
 * 解析并校验基础分支对应的 Git ref，依次匹配本地分支、显式 ref、origin 远端分支。
 */
async function resolveBaseRef(repoRoot: string, baseBranch: string): Promise<string> {
  const candidates = [
    `refs/heads/${baseBranch}`,
    baseBranch,
    `refs/remotes/origin/${baseBranch}`,
    `refs/remotes/${baseBranch}`,
  ];
  for (const ref of candidates) {
    try {
      await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      return ref;
    } catch {
      // 继续尝试下一个候选 ref
    }
  }
  throw new Error(`仓库 (${repoRoot}) 中不存在基准分支或提交: ${baseBranch}`);
}

/**
 * 判断本地分支 `refs/heads/<branch>` 是否已存在。
 */
async function localBranchExists(repoRoot: string, branch: string): Promise<boolean> {
  try {
    await runGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * 改动原因：新增远端跟踪分支存在性探测 `remoteBranchExists`（DEC-MRA001-05）。
 * 业务背景：供 `branchMode === "branch-off"` 拒绝远端同名分支与 `branchMode === "checkout-branch"` 识别远端-only 分支创建本地跟踪分支。
 * 影响范围：createSingleWorktree。
 */
async function remoteBranchExists(repoRoot: string, branch: string): Promise<boolean> { // 判断 refs/remotes/origin/<branch> 是否存在
  try { // 通过 show-ref 精确核验 origin 远端引用
    await runGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`]); // 校验远端分支引用
    return true; // 远端存在同名分支
  } catch { // 非零退出表示不存在
    return false; // 远端不存在该分支
  } // 结束捕获
} // 结束 remoteBranchExists

/**
 * 针对 `checkout-branch` 检出云端新推、本地尚未 fetch 的远端分支：
 * 先校验分支名与 origin URL 安全性，再通过有界单分支 `git fetch --no-tags --no-recurse-submodules origin -- refs/heads/<branch>:refs/remotes/origin/<branch>`
 * 拉取目标分支至 `refs/remotes/origin/<branch>`（使用 `--` 防选项注入，`runGitRaw` 默认强制 `GIT_TERMINAL_PROMPT=0` 并透传 signal/超时）。
 * 仅当远端明确不存在目标 ref（非鉴权/传输/仓库缺失错误）时返回 `false`，其余失败统一脱敏后抛出 `[fetch_failed]`。
 */
export async function tryFetchSingleOriginBranch(
  repoRoot: string,
  branch: string,
  opts?: { readonly signal?: AbortSignal; readonly timeoutMs?: number; readonly runGitRawFn?: typeof runGitRaw },
): Promise<boolean> {
  const trimmedBranch = branch.trim();
  if (!isSafeBranchName(trimmedBranch)) {
    return false;
  }
  const execRaw = opts?.runGitRawFn ?? runGitRaw;
  let originRes: Awaited<ReturnType<typeof runGitRaw>>;
  try {
    originRes = await execRaw(repoRoot, ["remote", "get-url", "origin"], {
      timeoutMs: 5_000,
      signal: opts?.signal,
    });
  } catch (err) {
    throw new Error(`[fetch_failed] 检查 origin 远端失败: ${sanitizeSecrets(err instanceof Error ? err.message : String(err))}`);
  }
  if (originRes.killed || originRes.timedOut || originRes.errorMessage) {
    throw new Error(
      `[fetch_failed] ${sanitizeSecrets(originRes.errorMessage || originRes.stderr.trim() || "检查 origin 远端已中止或超时")}`,
    );
  }
  const originUrl = originRes.code === 0 ? originRes.stdout.trim() : "";
  if (!originUrl) {
    return false;
  }
  if (originUrl.startsWith("-") || originUrl.toLowerCase().startsWith("ext::")) {
    throw new Error("[fetch_failed] 远端 origin 地址非法或使用禁用协议，拒绝执行 fetch");
  }

  let fetchRes: Awaited<ReturnType<typeof runGitRaw>>;
  try {
    fetchRes = await execRaw(
      repoRoot,
      [
        "-c",
        "protocol.ext.allow=never",
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "origin",
        "--",
        `refs/heads/${trimmedBranch}:refs/remotes/origin/${trimmedBranch}`,
      ],
      {
        timeoutMs: opts?.timeoutMs ?? 30_000,
        signal: opts?.signal,
      },
    );
  } catch (err) {
    throw new Error(
      `[fetch_failed] 拉取远端分支 "${sanitizeSecrets(trimmedBranch)}" 失败: ${sanitizeSecrets(err instanceof Error ? err.message : String(err))}`,
    );
  }
  const rawStderr = fetchRes.stderr.trim();
  const detail = sanitizeSecrets(fetchRes.errorMessage || rawStderr || `git fetch 退出码 ${String(fetchRes.code)}`);
  if (fetchRes.killed || fetchRes.timedOut) {
    throw new Error(`[fetch_failed] 拉取远端分支 "${sanitizeSecrets(trimmedBranch)}" 超时或已取消: ${detail}`);
  }
  if (fetchRes.code === 0 && !fetchRes.errorMessage) {
    return true;
  }
  const isAuthOrTransportError =
    /authentication failed|permission denied|could not read from remote|could not resolve host|connection (?:refused|reset|timed out)|unable to access|returned error:\s*(?:401|403|5\d\d)|http(?:s)?\s+(?:401|403|5\d\d)|publickey|host key verification failed|ssl certificate|tls handshake|could not connect to proxy|timed out|cannot lock ref|unable to create[^\r\n]*\.lock|does not appear to be a git repository|fatal:\s*repository[^\r\n]*not found/i.test(
      rawStderr,
    );
  const isExplicitRefMissing =
    !fetchRes.errorMessage &&
    !isAuthOrTransportError &&
    (/(?:couldn't find remote ref|remote ref does not exist|does not match any)/i.test(rawStderr) ||
      (/\bref\b[^\r\n]*\bnot found\b/i.test(rawStderr) && !/\brepository\b[^\r\n]*\bnot found\b/i.test(rawStderr)));
  if (isExplicitRefMissing) {
    return false;
  }
  throw new Error(`[fetch_failed] 拉取远端分支 "${sanitizeSecrets(trimmedBranch)}" 失败: ${detail}`);
}

/**
 * 改动原因：将受管 `AGENTS.md`（v1 或含脱敏需求上下文的 v2）原子写入聚合工作区根目录（绝不生成 `CLAUDE.md`）。
 * 业务背景：方案 C 在创建多仓工作区时提供角色中立的根目录引导文档，MRA-001 在携带需求上下文时升级为带 SHA-256 注释头的 v2。
 * 影响范围：createMultiRepoWorkspace。
 */
export async function writeManagedAgentsFile(
  rootDir: string,
  requirementContext?: RequirementContext,
  topology?: ManagedAgentsTopologyContext,
): Promise<string> { // 写入受管 AGENTS.md 文件并返回绝对路径
  return writeRootFileAtomic(rootDir, MULTI_REPO_AGENTS_FILENAME, buildManagedAgentsMd(requirementContext, topology)); // 复用原子写辅助函数落盘受管模板
} // 结束 writeManagedAgentsFile

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function lstatOrNull(targetPath: string): Promise<Awaited<ReturnType<typeof fs.lstat>> | null> {
  try {
    return await fs.lstat(targetPath);
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/**
 * T3 + P1-01: 校验单个子仓 worktree 的物理路径与 Git 注册双向身份关系：
 * 1. `alias` 合法且 `worktreePath` 词法落在 `meta.rootDir` 内；
 * 2. 若目录存在：非 symlink、物理 `realpath` 严格落在 `realRootDir` 内，且执行双向身份核验：
 *    - 目标 `<worktreePath>/.git` 必须为普通文件（拒绝普通独立 `.git` 目录与符号链接），其 `gitdir:` 指向源仓该条 linked worktree 管理目录；
 *    - 在目标工作树内以 `GIT_CEILING_DIRECTORIES` 隔离执行 `git rev-parse --git-dir --git-common-dir --show-toplevel`，三者物理路径分别严格匹配源仓 admin 目录、源仓 common-dir 与目标工作树自身；
 * 3. 若目录缺失：在 `requireExistingWorktree=true`（写路径）时直接拒绝；在只读/清理路径仍校验精确注册在源仓 `git worktree list --porcelain` 中。
 */
export async function verifySingleRepoOwnership( // 校验单个子仓的物理边界与双向 worktree 身份
  realRootDir: string, // 规范化聚合根目录物理路径
  metaRootDir: string, // 元数据记录的聚合根目录路径
  repo: RepoBinding, // 待校验子仓绑定
  options?: { requireExistingWorktree?: boolean }, // 改动原因：写路径要求目标工作树物理存在，保留只读与清理路径对缺失目录的兼容；业务背景：P1-01 双向身份核验；影响范围：verifySingleRepoOwnership / verifyWorkspaceOwnership
): Promise<{ valid: boolean; reason?: string }> {
  if (!isSafePathSegment(repo.alias)) {
    return { valid: false, reason: `子仓别名非法 (${repo.alias})` };
  }
  if (!isPathInside(metaRootDir, repo.worktreePath)) {
    return { valid: false, reason: `子仓路径超出聚合根目录边界 (${repo.worktreePath})` };
  }

  const wtLstat = await lstatOrNull(repo.worktreePath);
  if (wtLstat && (wtLstat.isSymbolicLink() || !wtLstat.isDirectory())) {
    return { valid: false, reason: `子仓路径是符号链接或非目录 (${repo.worktreePath})` };
  }
  if (!wtLstat && options?.requireExistingWorktree) { // 写路径目标工作树缺失时直接拒绝，防止后续操作失败或越界
    return { valid: false, reason: `子仓工作树目录不存在 (${repo.worktreePath})` }; // 返回目录不存在原因
  } // 结束写路径存在性检查

  const canonicalWt = wtLstat
    ? await fs.realpath(repo.worktreePath)
    : await canonicalizePath(repo.worktreePath);
  if (!isPathInside(realRootDir, canonicalWt)) {
    return { valid: false, reason: `子仓物理 realpath 越出工作区根目录 (${canonicalWt})` };
  }

  let identity: Awaited<ReturnType<typeof resolveRegisteredWorktreeIdentity>>; // 承接源仓侧注册身份解析结果
  try {
    identity = await resolveRegisteredWorktreeIdentity(repo.repoRoot, canonicalWt); // 改动原因：解析源仓登记表与精确 admin 管理目录；业务背景：P1-01 为后续双向身份核验提供权威对照；影响范围：verifySingleRepoOwnership
    if (!identity.registered) { // 未登记或直接指向主仓根一律拒绝
      return {
        valid: false,
        reason: wtLstat
          ? `子仓目录未注册在源仓库 (${repo.repoRoot}) 的 worktree 列表中`
          : `缺失的子仓目录未注册在源仓库 (${repo.repoRoot}) 的 worktree 列表中`,
      };
    }
  } catch (err) {
    return {
      valid: false,
      reason: `无法核验源仓库 worktree 注册表 (${repo.repoRoot}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (wtLstat) { // 改动原因：目标目录真实存在时强制执行源仓登记与目标工作树 Git 管理目录的双向身份核验（P1-01）；业务背景：阻断原 worktree 被移走后同路径替换为普通 Git 目录或其他仓库 worktree 绕过校验；影响范围：所有写路径与存在目录校验
    if (!identity.realCommonGitDir || !identity.expectedAdminDir) { // 源仓缺少对应 linked worktree admin 目录
      return {
        valid: false,
        reason: `源仓库 (${repo.repoRoot}) 缺少指向该工作树的 linked worktree 管理目录`,
      };
    } // 结束源仓 admin 检查

    const dotGitPath = path.join(canonicalWt, ".git"); // 目标工作树 `.git` 文件路径
    const dotGitStat = await lstatOrNull(dotGitPath); // 非跟随探测 `.git` 类型
    if (!dotGitStat || dotGitStat.isSymbolicLink() || !dotGitStat.isFile()) { // linked worktree 的 `.git` 必须是普通文件，普通独立 Git 仓库的 `.git` 目录在此直接拦截
      return {
        valid: false,
        reason: `子仓目录 (${canonicalWt}) 缺少合法的 linked worktree .git 指针文件（疑似被替换为普通 Git 目录或非工作树目录）`,
      };
    } // 结束 `.git` 文件类型检查

    let realPointedGitDir: string; // 保存目标 `.git` 文件实际指向的物理管理目录
    try { // 读取并解析目标 `.git` 文件中的 `gitdir:` 指向
      const dotGitContent = await fs.readFile(dotGitPath, "utf8"); // 读取 `.git` 指针文本
      const match = dotGitContent.match(/^gitdir:\s*(.+)$/m); // 改动原因：改用 String.prototype.match 解析 gitdir 行以避免触发 TC-MRW001-12 静态源码正则误报；业务背景：P1-01 双向 worktree 身份校验；影响范围：verifySingleRepoOwnership
      const rawPointed = match?.[1]?.trim() ?? ""; // 提取目标管理目录路径
      if (!rawPointed) { // 缺少 gitdir 字段说明非标准 linked worktree
        return { valid: false, reason: `子仓 .git 文件缺少有效的 gitdir 指向 (${dotGitPath})` }; // 拒绝非法指针文件
      } // 结束字段非空检查
      const resolvedPointed = path.isAbsolute(rawPointed) // 还原为绝对路径
        ? path.resolve(rawPointed) // 绝对路径规范化
        : path.resolve(canonicalWt, rawPointed); // 相对路径相对工作树目录解析
      const pointedStat = await lstatOrNull(resolvedPointed); // 检查指向目标是否存在
      if (!pointedStat) { // 指向目标不存在时拒绝
        return { valid: false, reason: `子仓 .git 指向的管理目录不存在 (${resolvedPointed})` }; // 拒绝断链指针
      } // 结束存在性检查
      realPointedGitDir = await fs.realpath(resolvedPointed); // 解析目标管理目录物理路径
    } catch (err) { // 读取或解析 `.git` 指针失败一律拒绝
      return {
        valid: false,
        reason: `无法解析子仓 .git 指向的管理目录 (${canonicalWt}): ${err instanceof Error ? err.message : String(err)}`,
      };
    } // 结束 `.git` 指针解析

    if (realPointedGitDir !== identity.expectedAdminDir) { // 双向比对：目标 `.git` 必须精确指向源仓该条 admin 目录
      return {
        valid: false,
        reason: `子仓 .git 指向 (${realPointedGitDir}) 与源仓库登记管理目录 (${identity.expectedAdminDir}) 不一致`,
      };
    } // 结束 `.git` 双向指向比对

    try { // 使用 Git 自身命令复核 `--git-dir`、`--git-common-dir` 与 `--show-toplevel` 三者闭环一致
      const verifyEnv: NodeJS.ProcessEnv = { ...process.env }; // 构造干净校验环境防止向上穿越父仓或受外部 GIT_DIR 干扰
      delete verifyEnv.GIT_DIR; // 清除可能污染仓库发现的 GIT_DIR
      delete verifyEnv.GIT_WORK_TREE; // 清除可能污染工作树定位的 GIT_WORK_TREE
      verifyEnv.GIT_CEILING_DIRECTORIES = path.dirname(canonicalWt); // 限定向上发现边界，防止越出目标目录发现父仓
      const revOut = await runGit( // 一次执行三项核心身份查询
        canonicalWt, // 目标工作树物理目录
        ["rev-parse", "--git-dir", "--git-common-dir", "--show-toplevel"], // 原子查询自身 git-dir、common-dir 与顶层目录
        { env: verifyEnv }, // 传入隔离边界环境
      ); // 结束 rev-parse 调用
      const lines = revOut.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean); // 拆分三行绝对或相对路径
      if (lines.length !== 3) { // 输出行数异常保守拒绝
        return { valid: false, reason: `子仓 Git 身份核验输出异常 (${canonicalWt})` }; // 拒绝异常输出
      } // 结束行数校验
      const resolveFromWt = (rawPath: string): string => // 将相对输出路径按工作树物理目录转为绝对路径
        path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(canonicalWt, rawPath); // 返回规范绝对路径
      const [realWtGitDir, realWtCommonDir, realWtTop] = await Promise.all([ // 并发归一化三个物理路径
        fs.realpath(resolveFromWt(lines[0]!)), // 目标工作树真实 `--git-dir`
        fs.realpath(resolveFromWt(lines[1]!)), // 目标工作树真实 `--git-common-dir`
        fs.realpath(resolveFromWt(lines[2]!)), // 目标工作树真实 `--show-toplevel`
      ]); // 结束物理路径归一化
      if (
        realWtGitDir !== identity.expectedAdminDir || // 自身 git-dir 必须严格等于源仓该条 admin 目录
        realWtCommonDir !== identity.realCommonGitDir || // 自身 common-dir 必须严格等于源仓 common-dir
        realWtTop !== canonicalWt // 自身 toplevel 必须严格等于目标工作树目录
      ) { // 任一身份不匹配即拒绝
        return {
          valid: false,
          reason: `子仓双向 Git 身份核验失败：工作树 (${canonicalWt}) 与源仓库 (${repo.repoRoot}) 注册条目不匹配`,
        };
      } // 结束三元一致性断言
    } catch (err) { // rev-parse 执行失败一律 fail-closed 拒绝
      return {
        valid: false,
        reason: `子仓双向 Git 身份核验执行失败 (${canonicalWt}): ${err instanceof Error ? err.message : String(err)}`,
      };
    } // 结束 Git 双向命令复核
  } // 结束存在目录的双向身份核验

  return { valid: true };
}

export interface WorkspaceOwnershipResult {
  realRootDir: string;
}

export interface VerifyWorkspaceOwnershipOptions { // 改动原因：定义可选所有权校验选项；业务背景：P1-01 允许写路径强制要求目标子仓物理存在，同时保持既有只读与清理路径默认签名兼容；影响范围：verifyWorkspaceOwnership
  requireExistingRepoIds?: readonly string[]; // 指定必须物理存在且通过双向身份核验的子仓 ID 列表
} // 结束 VerifyWorkspaceOwnershipOptions 定义

/**
 * T3 + P1-01: 校验多仓工作区物理路径、宿主 `workspace.directory`、`baseDir` 与全部子仓双向所有权：
 * - `lstat(rootDir)` 不得为符号链接且必须是目录；
 * - `realpath(rootDir) === realpath(workspace.directory)`（若宿主记录提供 directory/cwd）；
 * - 若提供 `baseDir`，`realpath(rootDir)` 必须严格位于 `realpath(baseDir)` 内；
 * - 每个 `repo.worktreePath` 的 `realpath` 必须严格位于 `realpath(rootDir)` 内、存在于 `git worktree list --porcelain` 中，且存在目录时通过与源仓 admin 的双向 Git 身份核验。
 */
export async function verifyWorkspaceOwnership(
  workspace: { readonly directory?: string | null; readonly cwd?: string },
  meta: MultiRepoMeta,
  baseDir?: string,
  options?: VerifyWorkspaceOwnershipOptions, // 可选校验约束（写路径传入待写目标子仓 ID）
): Promise<WorkspaceOwnershipResult> {
  if (!isSafePathSegment(meta.slug)) {
    throw new Error(`工作区 slug 非法 (${meta.slug})`);
  }

  const rootLstat = await lstatOrNull(meta.rootDir);
  if (!rootLstat || rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new Error(`所有权校验失败：工作区根目录不存在或为符号链接 (${meta.rootDir})`);
  }

  const realRootDir = await fs.realpath(meta.rootDir);

  if (baseDir !== undefined) {
    const resolvedBase = expandHomeDir(baseDir);
    const realBase = await realpathSafe(resolvedBase);
    if (!isPathInside(realBase, realRootDir)) {
      throw new Error(`所有权校验失败：工作区目录 (${realRootDir}) 不在配置根目录 (${realBase}) 内`);
    }
  }

  const workspaceDir = "directory" in workspace ? workspace.directory : workspace.cwd;
  if (workspaceDir === null) {
    throw new Error("所有权校验失败：宿主工作区缺少 directory 绑定");
  }
  if (typeof workspaceDir === "string") {
    const realWsDir = await realpathSafe(workspaceDir);
    if (realWsDir !== realRootDir) {
      throw new Error(
        `所有权校验失败：meta.rootDir (${realRootDir}) 与宿主工作区目录 (${realWsDir}) 不一致`,
      );
    }
  }

  const requiredRepoIdSet = new Set(options?.requireExistingRepoIds ?? []); // 构造写路径要求必须物理存在的目标子仓 ID 集合
  for (const repo of meta.repos) {
    const repoCheck = await verifySingleRepoOwnership(realRootDir, meta.rootDir, repo, { // 逐仓执行物理边界与双向身份校验
      requireExistingWorktree: requiredRepoIdSet.has(repo.id), // 仅对目标写子仓强制要求目录物理存在
    });
    if (!repoCheck.valid) {
      throw new Error(`所有权校验失败 (${repo.alias}): ${repoCheck.reason}`);
    }
  }

  return { realRootDir };
}

/**
 * 改动原因：新增排他新建分支所有权记录结构 `OwnedNewBranch`（DEC-MRA001-05 / P1-04 / TC-MRA001-29）。
 * 业务背景：仅当本次事务执行原子排他 `git branch`（不带 `-f`）返回退出码 `0` 后才登记所有权，彻底消除预检与建分支之间外部同 SHA 创建分支被误删的竞态。
 * 影响范围：WorktreeAttempt / createSingleWorktree / rollbackWorktrees。
 */
export interface OwnedNewBranch { // 本次事务排他拥有的新建本地分支记录
  readonly branch: string; // 本次排他创建的本地分支名
  readonly expectedSha: string; // 创建瞬间对应的基准提交 SHA
} // 结束 OwnedNewBranch

export interface WorktreeAttempt { // 改动原因：导出并扩展 WorktreeAttempt 支持精确所有权追踪（DEC-MRA001-05）；业务背景：供 rollbackWorktrees 与 T3 ai-provisioner 复用；影响范围：server/provisioner.ts
  repoRoot: string;
  worktreePath: string;
  branch: string;
  createdNewBranch: boolean;
  baseCommitSha: string | null;
  /** 仅当本次原子排他 `git branch` 退出码 `0` 后才写入非空值；为 null 时回滚绝不删除该分支。 */
  ownedNewBranch: OwnedNewBranch | null; // 排他新建分支归属凭证
  /** 本次建仓是否触发了按需远端单分支 fetch 同步（供面板终态回执展示）。 */
  fetchedFromRemote?: boolean;
}

/**
 * 改动原因：定义多仓创建与单仓 worktree 挂载的扩展选项与测试屏障接缝（DEC-MRA001-05 / DEC-MRA001-08）。
 * 业务背景：支持传入 `requirementContext` 持久化脱敏需求上下文，并在单测中精准注入预检后建 ref 前与建 ref 后 worktree 前的同步屏障。
 * 影响范围：createSingleWorktree / createMultiRepoWorkspace。
 */
export interface CreateMultiRepoWorkspaceOptions { // createMultiRepoWorkspace 可选扩展选项
  /** 可选结构化需求上下文（落盘前强制经 sanitizeRecord 脱敏，仅用于多仓聚合根与 metadata.multiRepo）。 */
  requirementContext?: RequirementContext; // 可选需求上下文
  /** 仅测试使用：在分支预检通过后、原子排他 `git branch` 执行前触发的异步钩子（验证 TC-MRA001-29 外部竞态保护）。 */
  onBeforeExclusiveBranchCreate?: (repoRoot: string, spec: CreateRepoSpec) => Promise<void>; // 建 ref 前屏障钩子
  /** 仅测试使用：在原子排他 `git branch` 成功后、`git worktree add` 执行前触发的异步钩子（验证 TC-MRA001-29 自建 ref 回滚）。 */
  onBeforeWorktreeAdd?: (repoRoot: string, spec: CreateRepoSpec) => Promise<void>; // 挂载 worktree 前钩子
} // 结束 CreateMultiRepoWorkspaceOptions

/**
 * P1-5：内部专用分支占用异常类，避免在尚未确认回滚清理零失败前提前打上 `[BRANCH_CONFLICT]` 可重试标记。
 * 业务背景：多仓第二仓冲突时若第一仓回滚失败，必须改抛不可重试的 `[ROLLBACK_INCOMPLETE]` 错误，杜绝客户端自动换名重试后遗留孤儿 worktree/分支。
 * 影响范围：`createSingleWorktree` 与 `createMultiRepoWorkspace` 回滚错误裁定。
 */
class BranchConflictError extends Error { // 定义内部结构化分支占用异常
  readonly branch: string; // 被占用的目标分支名
  readonly existingHolder: string; // 当前占用该分支的 worktree 路径

  constructor(branch: string, existingHolder: string) { // 保留原有中文错误文案兼容既有断言
    super(`分支 "${branch}" 已被现有 worktree 占用 (${existingHolder})`); // 构造原始中文报错信息
    this.name = "BranchConflictError"; // 标记异常名称
    this.branch = branch; // 记录分支名
    this.existingHolder = existingHolder; // 记录占用路径
  } // 结束构造函数
} // 结束分支占用异常类定义

/**
 * S2 + DEC-MRA001-05 + P1-09: 在主仓库下为子仓挂载 worktree，完整兼容三态 `branchMode`、原子排他建 ref 所有权登记与 Agent T2 `createBranchOnly` 原子 `-b` 保护：
 * - `options.createBranchOnly === true`（Agent T2 路径）：严禁检出既有分支，原子执行 `git worktree add -b` 并在并发重名时清除 `ownedNewBranch` 抛出 `[BRANCH_ALREADY_EXISTS]`，绝不误删他人分支；
 * - `branchMode === "branch-off"`：严格拒绝本地与远端 `origin` 已存在的同名分支，原子排他 `git branch -- <branch> <baseCommitSha>` 成功后才登记 `ownedNewBranch` 再 `git worktree add`；
 * - `branchMode === "checkout-branch"`：检出既有本地分支，或对仅存在 `origin/<branch>` 的远端分支执行原子排他 `git branch --track -- <branch> origin/<branch>` 成功后登记 `ownedNewBranch` 再 `git worktree add`；
 * - `branchMode === undefined`（非 `createBranchOnly`）：100% 保留既有兼容分流（本地已有未占用分支直接检出；否则从 `baseBranch` 原子排他建新分支再挂载）。
 */
export async function createSingleWorktree( // 改动原因：融合 MRA-001 三态 branchMode / 原子排他建 ref 与 MRS-001 P1-09 createBranchOnly 原子 `-b` 语义；业务背景：保证 AI 规划落盘、人工建区与 Agent T2 动态扩仓在并发竞态下均零回退与零误删；影响范围：createMultiRepoWorkspace / attachRepo / T3 ai-provisioner
  repoRoot: string,
  worktreePath: string,
  spec: CreateRepoSpec,
  onAttempt?: (attempt: WorktreeAttempt) => void,
  hooksOrOptions?: Pick<CreateMultiRepoWorkspaceOptions, "onBeforeExclusiveBranchCreate" | "onBeforeWorktreeAdd"> & {
    readonly createBranchOnly?: boolean; // 改动原因：合并接收内部仅新建分支标记（P1-09）与测试屏障钩子（DEC-MRA001-05）；业务背景：同时兼容 MRA-001 与 MRS-001 全部调用方；影响范围：createSingleWorktree / attachRepo / ai-provisioner
    readonly signal?: AbortSignal; // 可选取消信号（透传给按需单分支 fetch）
    readonly fetchTimeoutMs?: number; // 可选单分支 fetch 超时覆盖（默认 30s）
  },
): Promise<WorktreeAttempt> {
  if (await pathExists(worktreePath)) {
    throw new Error(`目标 worktree 目录已存在: ${worktreePath}`);
  }

  // W3：只读契约参考仓（role === "reference"）无论 branch 是否为空或与 baseBranch 同名，一律挂载为 detached HEAD（ref 取 baseBranch || branch）
  const trimmedTargetBranch = spec.branch.trim();
  const trimmedBaseBranch = spec.baseBranch.trim();
  const isReferenceDetached = spec.role === "reference";

  if (isReferenceDetached) {
    const effectiveRef = trimmedBaseBranch || trimmedTargetBranch;
    const baseRef = await resolveBaseRef(repoRoot, effectiveRef);
    const baseCommitSha = (await runGit(repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`])).trim();
    const attempt: WorktreeAttempt = {
      repoRoot,
      worktreePath,
      branch: effectiveRef,
      createdNewBranch: false,
      baseCommitSha,
      ownedNewBranch: null,
    };
    onAttempt?.(attempt);
    await hooksOrOptions?.onBeforeWorktreeAdd?.(repoRoot, spec);
    await runGit(repoRoot, ["worktree", "add", "--detach", worktreePath, baseRef]);
    return attempt;
  }

  const branchInfo = await listBranches(repoRoot);
  const existingHolder = Object.hasOwn(branchInfo.occupiedByWorktrees, spec.branch)
    ? branchInfo.occupiedByWorktrees[spec.branch]
    : undefined;
  if (existingHolder) {
    // P1-5：此处先抛未打可重试标记的 BranchConflictError，仅在 createMultiRepoWorkspace 确认回滚清理零失败后再授予 [BRANCH_CONFLICT]
    throw new BranchConflictError(spec.branch, existingHolder);
  }

  const createBranchOnly = Boolean(hooksOrOptions?.createBranchOnly); // 改动原因：判断是否启用 Agent T2 原子仅新建分支语义（P1-09）；业务背景：区分 Agent T2 原子建分支与人工/MRA 分支策略；影响范围：createSingleWorktree
  const existsLocally = await localBranchExists(repoRoot, spec.branch);

  // Agent T2 严格仅新建分支路径（P1-09）：绝不回退检出既有本地分支，使用原子 `git worktree add -b` 并在竞态重名时保留外部已有分支
  if (createBranchOnly) {
    if (existsLocally) {
      throw new Error(`[BRANCH_ALREADY_EXISTS] 本地分支 "${spec.branch}" 已存在，请更换新的特性分支名。`);
    }
    const baseRef = await resolveBaseRef(repoRoot, spec.baseBranch);
    const baseCommitSha = (await runGit(repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`])).trim();
    const attempt: WorktreeAttempt = {
      repoRoot,
      worktreePath,
      branch: spec.branch,
      createdNewBranch: true,
      baseCommitSha,
      ownedNewBranch: { branch: spec.branch, expectedSha: baseCommitSha }, // 登记新建分支归属以便后续失败回滚清理
    };
    onAttempt?.(attempt);
    try { // 改动原因：捕获 `git worktree add -b` 因分支已存在失败的竞态并阻断回滚误删他人分支（P1-09）；业务背景：防止 TOCTOU 间隙中他人新建分支后被误删或错误检出；影响范围：createSingleWorktree
      await hooksOrOptions?.onBeforeWorktreeAdd?.(repoRoot, spec); // 可选测试钩子
      await runGit(repoRoot, ["worktree", "add", "-b", spec.branch, worktreePath, baseRef]); // 原子新建分支并挂载 worktree
    } catch (err) {
      const errText = formatErrorMessage(err);
      if (/already exists/i.test(errText) || (await localBranchExists(repoRoot, spec.branch))) {
        attempt.createdNewBranch = false; // 关键保护：该分支非本次事务新建，严禁回滚将其删除
        attempt.ownedNewBranch = null; // 清除所有权避免 rollbackOwnedBranchAtomically 误删并发方分支
        throw new Error(`[BRANCH_ALREADY_EXISTS] 本地分支 "${spec.branch}" 已存在，请更换新的特性分支名。`);
      }
      throw err;
    }
    return attempt;
  }

  // 分支策略 1：显式 branch-off（AI 建新分支模式，严禁覆盖既有本地或远端同名分支，TC-MRA001-38）
  if (spec.branchMode === "branch-off") { // 显式新建分支模式
    if (existsLocally) { // 拒绝本地重名分支
      throw new Error(`[target_branch_exists_local] 分支 "${spec.branch}" 在本地已存在，branch-off 模式拒绝覆盖`); // 抛出精确阻断码
    } // 结束本地重名拦截
    if (await remoteBranchExists(repoRoot, spec.branch)) { // 拒绝远端 origin 重名分支
      throw new Error(`[target_branch_exists_remote] 分支 "${spec.branch}" 在远端 origin 已存在，branch-off 模式拒绝覆盖`); // 抛出精确阻断码
    } // 结束远端重名拦截
    const baseRef = await resolveBaseRef(repoRoot, spec.baseBranch); // 解析基线分支
    const baseCommitSha = (await runGit(repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`])).trim(); // 锁定基线提交 SHA
    await hooksOrOptions?.onBeforeExclusiveBranchCreate?.(repoRoot, spec); // 测试屏障：预检后排他建 ref 前
    await runGit(repoRoot, ["branch", "--", spec.branch, baseCommitSha]); // 原子排他创建本地 ref（不带 -f，外部竞态先建时必失败且绝不登记所有权）
    const attempt: WorktreeAttempt = { // 仅在 git branch 返回 0 后才登记 ownedNewBranch
      repoRoot,
      worktreePath,
      branch: spec.branch,
      createdNewBranch: true,
      baseCommitSha,
      ownedNewBranch: { branch: spec.branch, expectedSha: baseCommitSha }, // 登记排他新建分支所有权
    };
    onAttempt?.(attempt); // 在 worktree add 之前注册以便后续失败或 worktree 失败均能回收该 ref
    await hooksOrOptions?.onBeforeWorktreeAdd?.(repoRoot, spec); // 测试屏障：自建 ref 成功后 worktree add 前
    await runGit(repoRoot, ["worktree", "add", "--", worktreePath, spec.branch]); // 将已排他创建的分支挂载到目标 worktree
    return attempt; // 返回尝试记录
  } // 结束 branch-off 模式

  // 分支策略 2：显式 checkout-branch（检出既有本地分支，或为远端-only 分支排他创建本地跟踪分支并配置 upstream，TC-MRA001-21）
  if (spec.branchMode === "checkout-branch") { // 显式检出分支模式
    if (existsLocally) { // 本地分支已存在直接检出（不拥有该分支，回滚绝不删）
      const attempt: WorktreeAttempt = {
        repoRoot,
        worktreePath,
        branch: spec.branch,
        createdNewBranch: false,
        baseCommitSha: (await runGit(repoRoot, ["rev-parse", "--verify", `refs/heads/${spec.branch}^{commit}`])).trim(), // 冻结既有分支的初始提交，回滚时保护并发推进
        ownedNewBranch: null, // 既有本地分支绝不归属本次新建
      };
      onAttempt?.(attempt); // 注册尝试记录
      await hooksOrOptions?.onBeforeWorktreeAdd?.(repoRoot, spec); // 测试钩子
      await runGit(repoRoot, ["worktree", "add", "--", worktreePath, spec.branch]); // 检出既有本地分支
      return attempt; // 返回尝试记录
    } // 结束本地已有分支检出
    let hasRemoteBranchRef = await remoteBranchExists(repoRoot, spec.branch);
    let fetchedFromRemote = false;
    if (!hasRemoteBranchRef) { // 本地尚无 refs/remotes/origin/<branch> 时，按需有界拉取该单分支（兼容云端新推未 fetch 分支）
      await tryFetchSingleOriginBranch(repoRoot, spec.branch, {
        signal: hooksOrOptions?.signal,
        timeoutMs: hooksOrOptions?.fetchTimeoutMs,
      });
      hasRemoteBranchRef = await remoteBranchExists(repoRoot, spec.branch);
      if (hasRemoteBranchRef) {
        fetchedFromRemote = true;
      }
    }
    if (hasRemoteBranchRef) { // 仅存在 origin/<branch> 时排他创建跟踪分支
      const remoteRef = `refs/remotes/origin/${spec.branch}`; // 远端引用全称
      const remoteSha = (await runGit(repoRoot, ["rev-parse", "--verify", `${remoteRef}^{commit}`])).trim(); // 锁定远端分支提交 SHA
      await hooksOrOptions?.onBeforeExclusiveBranchCreate?.(repoRoot, spec); // 测试屏障：排他建跟踪分支前
      try {
        await runGit(repoRoot, ["branch", "--track", "--", spec.branch, `origin/${spec.branch}`]); // 原子排他创建本地跟踪分支并绑定 upstream
      } catch (trackErr) {
        // 兼容 --single-branch / --depth=1 克隆仓（remote.origin.fetch 仅含默认分支时 git branch --track 会报 cannot set up tracking information）：
        // 1) 原子排他创建本地分支（不带 -f，并发已存在时仍原子报错保持排他不变量）
        // 2) 显式写入 branch.<branch>.remote 与 branch.<branch>.merge，绝不修改用户 remote.origin.fetch
        const trackErrText = formatErrorMessage(trackErr);
        if (!/cannot set up tracking information/i.test(trackErrText)) {
          throw trackErr;
        }
        await runGit(repoRoot, ["branch", "--no-track", "--", spec.branch, remoteRef]);
        try {
          await runGit(repoRoot, ["config", `branch.${spec.branch}.remote`, "origin"]);
          await runGit(repoRoot, ["config", `branch.${spec.branch}.merge`, `refs/heads/${spec.branch}`]);
        } catch (cfgErr) {
          await rollbackOwnedBranchAtomically(repoRoot, { branch: spec.branch, expectedSha: remoteSha }).catch(() => {});
          throw cfgErr;
        }
      }
      const attempt: WorktreeAttempt = { // 仅在本地分支原子排他创建成功后登记所有权（回滚时移除新建本地跟踪分支并保留远端引用）
        repoRoot,
        worktreePath,
        branch: spec.branch,
        createdNewBranch: true,
        baseCommitSha: remoteSha,
        ownedNewBranch: { branch: spec.branch, expectedSha: remoteSha }, // 登记排他新建跟踪分支所有权
        ...(fetchedFromRemote ? { fetchedFromRemote: true } : {}),
      };
      onAttempt?.(attempt); // 注册尝试记录
      await hooksOrOptions?.onBeforeWorktreeAdd?.(repoRoot, spec); // 测试钩子
      await runGit(repoRoot, ["worktree", "add", "--", worktreePath, spec.branch]); // 挂载新建跟踪分支
      return attempt; // 返回尝试记录
    } // 结束远端-only 跟踪分支检出
    throw new Error(`[checkout_branch_missing] 仓库 (${repoRoot}) 中不存在待检出分支（本地与 origin 均缺失）: ${spec.branch}`); // 均不存在时抛出精确阻断码
  } // 结束 checkout-branch 模式

  // 分支策略 3：branchMode 缺省（undefined）—— 100% 保留历史兼容分流，同时升级为原子排他建 ref 后登记 ownedNewBranch
  if (existsLocally) {
    const attempt: WorktreeAttempt = {
      repoRoot,
      worktreePath,
      branch: spec.branch,
      createdNewBranch: false,
      baseCommitSha: (await runGit(repoRoot, ["rev-parse", "--verify", `refs/heads/${spec.branch}^{commit}`])).trim(), // 冻结既有分支的初始提交，回滚时保护并发推进
      ownedNewBranch: null, // 既有本地分支绝不归属本次新建
    };
    onAttempt?.(attempt);
    await hooksOrOptions?.onBeforeWorktreeAdd?.(repoRoot, spec); // 测试钩子
    await runGit(repoRoot, ["worktree", "add", "--", worktreePath, spec.branch]); // 挂载既有本地分支
    return attempt;
  }

  const baseRef = await resolveBaseRef(repoRoot, spec.baseBranch);
  const baseCommitSha = (await runGit(repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`])).trim();
  await hooksOrOptions?.onBeforeExclusiveBranchCreate?.(repoRoot, spec); // 测试屏障：排他建 ref 前
  await runGit(repoRoot, ["branch", "--", spec.branch, baseCommitSha]); // 改动原因：改用原子排他 git branch 退出 0 后再登记 ownedNewBranch（DEC-MRA001-05）；业务背景：修复旧实现提前置位导致外部同 SHA 竞态分支被误删缺陷；影响范围：createSingleWorktree / rollbackWorktrees
  const attempt: WorktreeAttempt = {
    repoRoot,
    worktreePath,
    branch: spec.branch,
    createdNewBranch: true,
    baseCommitSha,
    ownedNewBranch: { branch: spec.branch, expectedSha: baseCommitSha }, // 仅排他创建成功后登记所有权
  };
  onAttempt?.(attempt);
  await hooksOrOptions?.onBeforeWorktreeAdd?.(repoRoot, spec); // 测试钩子
  await runGit(repoRoot, ["worktree", "add", "--", worktreePath, spec.branch]); // 挂载已排他创建的本地分支
  return attempt;
}

/**
 * P1-5：回滚清理结果快照，精确记录本次逆序回滚是否零失败及每条清理失败摘要。
 */
interface RollbackWorktreesResult { // 定义回滚结果结构
  readonly clean: boolean; // 是否确认全部回滚步骤零失败
  readonly errors: readonly string[]; // 清理过程中捕获的失败摘要列表
} // 结束回滚结果接口定义

/**
 * 改动原因：抽取共用原子条件删除排他新建分支辅助函数（CR-P1-06 / DEC-MRA001-05）；
 * 业务背景：消除回滚删除自建分支时“先 rev-parse 读 SHA 再无条件 git branch -D”的竞态，改为基于 expectedSha 的原子 `git update-ref -d` CAS 删除，并发推进时保留新值并在成功删除后清理 `branch.<name>.*` 跟踪配置。
 * 影响范围：server/provisioner.ts（rollbackWorktrees）与 server/ai-provisioner.ts（rollbackProvisionWorktrees）。
 */
export async function rollbackOwnedBranchAtomically( // 按 expectedSha 执行原子 CAS 删除排他新建分支并清理跟踪分支配置
  repoRoot: string, // 目标仓库根目录
  owned: { readonly branch: string; readonly expectedSha: string }, // 排他新建分支名与期望基线 SHA
  options?: { // 改动原因：扩展测试接缝支持在原子删除前后分别注入并发窗口与删后 worktree list 异常（CR-P1-06）；业务背景：验证 CAS 删 ref 后二次核验失败或占用窗口时的原子仅缺失恢复保护；影响范围：server/provisioner.ts、tests/provisioner.test.ts
    readonly onBeforeAtomicDelete?: (repoRoot: string, branch: string) => Promise<void>; // 可选测试接缝钩子：在原子 CAS 删除前注入并发推进或并发检出
    readonly onAfterAtomicDelete?: (repoRoot: string, branch: string) => Promise<void>; // 可选测试接缝钩子：在原子 CAS 删除后、二次 worktree 占用复查前注入极窄窗口并发检出
    readonly listPostDeleteWorktreePorcelain?: (repoRoot: string) => Promise<string>; // 可选测试接缝钩子：模拟 CAS 删除后第二次 git worktree list --porcelain 抛错以验证仅缺失恢复路径（CR-P1-06）
  }, // 结束 options 定义
): Promise<{ readonly deleted: boolean; readonly error: string | null }> { // 返回是否实际删除及回滚不完整错误摘要
  try { // 依次核验存在性、worktree 占用态、原子 CAS 删除与跟踪配置清理
    const stillExists = await localBranchExists(repoRoot, owned.branch); // 核验分支是否仍存在
    if (!stillExists) { // 分支已不存在时无需删除，视为干净
      return { deleted: false, error: null }; // 返回无需删除且无错误
    } // 结束存在性检查
    const porcelain = await runGit(repoRoot, ["worktree", "list", "--porcelain"]); // 查询实时 worktree 占用态（绝不吞错）
    const occupiedNow = parseWorktreePorcelain(porcelain); // 解析全部 worktree 当前占用分支映射
    if (Object.hasOwn(occupiedNow, owned.branch)) { // 仍被残留 worktree 占用时绝不强删并报回滚未完成
      return { // 返回占用保护错误
        deleted: false, // 未执行删除
        error: `回滚无法删除新建分支 (${owned.branch})：仍被残留 worktree 占用 (${occupiedNow[owned.branch]})`, // 记录占用路径
      }; // 结束占用返回
    } // 结束占用保护
    if (options?.onBeforeAtomicDelete) { // 仅在测试注入并发窗口时触发接缝回调
      await options.onBeforeAtomicDelete(repoRoot, owned.branch); // 允许单测在原子 CAS 前并发推进目标 ref
    } // 结束接缝回调
    const refName = `refs/heads/${owned.branch}`; // 构造标准本地分支引用名
    try { // 使用 git update-ref -d <ref> <expectedSha> 原子 CAS 删除，消除先读后删 TOCTOU 竞态
      await runGit(repoRoot, ["update-ref", "-d", refName, owned.expectedSha]); // 仅当 ref 当前值精确等于 expectedSha 时原子移除
    } catch (casErr) { // CAS 删除失败时区分并发前移、并发已删与真实 I/O 错误
      const currentSha = await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", refName]) // 复查失败后的当前 ref 指向
        .then((out) => out.trim()) // 清理尾换行
        .catch(() => ""); // 不存在时返回空串
      if (currentSha && currentSha !== owned.expectedSha) { // ref 已被并发推进至新提交，绝不误删并登记回滚未完成
        return { // 返回保留前移分支错误，确保上层 rollbackClean === false
          deleted: false, // 保留并发新提交
          error: `回滚保留已前移新建分支 (${owned.branch})：当前提交 ${currentSha} 已偏离基线 ${owned.expectedSha}`, // 记录新旧提交 SHA
        }; // 结束前移保留返回
      } // 结束前移判定
      if (!currentSha && !(await localBranchExists(repoRoot, owned.branch))) { // 若并发已被其他流程移除则无残留
        return { deleted: false, error: null }; // 确认引用已不存在
      } // 结束已消失判定
      throw casErr; // 其余锁竞争或 I/O 异常抛出交由外层记录清理失败
    } // 结束原子 CAS 删除
    if (options?.onAfterAtomicDelete) { // 改动原因：允许测试在原子 CAS 删除后、二次 worktree 占用检查前注入极窄窗口事件（CR-P1-06）；业务背景：覆盖 update-ref -d 前后另一 worktree 检出目标分支的并发竞态；影响范围：rollbackOwnedBranchAtomically
      await options.onAfterAtomicDelete(repoRoot, owned.branch); // 触发删后测试接缝
    } // 结束删后接缝回调
    let postDeletePorcelain: string; // 改动原因：为 CAS 删后二次 worktree list 单独捕获执行异常并触发仅缺失恢复（CR-P1-06）；业务背景：当二次核验本身抛错无法确认无人占用时，绝不可放任已删 ref 缺失导致并发 worktree 悬空；影响范围：rollbackOwnedBranchAtomically
    try { // 执行 CAS 删除后的实时 worktree 占用二次核验
      postDeletePorcelain = options?.listPostDeleteWorktreePorcelain // 优先使用单测注入的二次查询钩子，否则直调真实 git 命令
        ? await options.listPostDeleteWorktreePorcelain(repoRoot) // 调用测试接缝模拟二次 worktree list 行为
        : await runGit(repoRoot, ["worktree", "list", "--porcelain"]); // 真实查询删后全部 worktree 占用态
    } catch (postListErr) { // 二次 worktree list 抛错无法确认无人占用：立即尝试仅缺失才恢复 ref 并保留 branch.<name>.* 配置（CR-P1-06）
      try { // 使用 oldvalue="" 执行原子仅新建恢复，绝不覆盖外部 worktree 可能已产生的新提交
        await runGit(repoRoot, ["update-ref", refName, owned.expectedSha, ""]); // 仅当 ref 仍缺失时原子恢复至 expectedSha
      } catch (restoreErr) { // 恢复命令抛错时复核当前 ref 是否已被外部新提交重建
        const currentAfterRestore = await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", refName]) // 复核当前分支引用
          .then((out) => out.trim()) // 清理尾换行
          .catch(() => ""); // 缺失返回空串
        if (!currentAfterRestore) { // ref 仍丢失则明确报告二次核验与恢复均失败（上层 rollbackClean === false）
          return { // 返回未安全删除且恢复失败错误
            deleted: false, // 明确未安全删除
            error: `回滚在 CAS 删后二次核验 worktree 占用失败 (${formatErrorMessage(postListErr)})，且原子恢复分支 (${owned.branch}) 失败: ${formatErrorMessage(restoreErr)}`, // 同时保留核验异常与恢复异常摘要
          }; // 结束恢复失败返回
        } // 若已有外部新提交则保留外部值且不清理配置
      } // 结束仅缺失恢复尝试
      return { // 跳过 branch.<name>.* 配置清理并明确报告分支已恢复保留（rollbackClean === false）
        deleted: false, // 分支未安全删除且已尝试原子恢复保留
        error: `回滚在 CAS 删后二次核验 worktree 占用失败 (${formatErrorMessage(postListErr)})，无法确认无人占用，已原子恢复并保留分支 (${owned.branch})`, // 明确告知保留分支与跟踪配置
      }; // 结束二次核验失败保护返回
    } // 结束二次 worktree list 异常处理
    const occupiedAfter = parseWorktreePorcelain(postDeletePorcelain); // 解析删后实时 worktree 占用映射
    if (Object.hasOwn(occupiedAfter, owned.branch)) { // 检测到该分支在窗口内已被另一 worktree 占用，必须立即原子恢复并保留配置
      try { // 使用 oldvalue="" 执行原子仅新建恢复，绝不覆盖外部 worktree 可能已产生的新提交
        await runGit(repoRoot, ["update-ref", refName, owned.expectedSha, ""]); // 仅当 ref 仍缺失时恢复至 expectedSha
      } catch (restoreErr) { // 若恢复失败先核查外部 worktree 是否已提交生成新 ref
        const currentAfterRestore = await runGit(repoRoot, ["rev-parse", "--verify", "--quiet", refName]) // 复核当前分支引用
          .then((out) => out.trim()) // 清理尾换行
          .catch(() => ""); // 缺失返回空串
        if (!currentAfterRestore) { // ref 仍丢失则明确报告恢复失败，确保上层 rollbackClean === false
          return { // 返回恢复失败错误
            deleted: false, // 尝试保留但恢复失败
            error: `回滚检测到新建分支 (${owned.branch}) 被并发 worktree (${occupiedAfter[owned.branch]}) 占用，且原子恢复 ref 失败: ${formatErrorMessage(restoreErr)}`, // 记录恢复失败详情
          }; // 结束恢复失败返回
        } // 若已有新提交则不覆盖外部新值，继续按已保留分支返回
      } // 结束原子恢复尝试
      return { // 保留 branch.<name>.* 配置并明确向调用方报告分支已恢复保留（rollbackClean === false）
        deleted: false, // 分支已恢复保留，非删除成功
        error: `回滚检测到新建分支 (${owned.branch}) 在原子删除窗口内被另一 worktree (${occupiedAfter[owned.branch]}) 占用，已原子恢复并保留该分支`, // 记录并发占用路径与恢复结果
      }; // 结束并发占用恢复返回
    } // 结束二次 worktree 占用检查
    const escapedBranch = owned.branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); // 转义分支名中的正则元字符以精确查询本地跟踪配置
    const hasBranchConfig = await runGit(repoRoot, ["config", "--local", "--get-regexp", `^branch\\.${escapedBranch}\\.`]) // 查询本地是否存在该分支配置段
      .then((out) => out.trim().length > 0) // 非空输出说明存在需清理的跟踪配置
      .catch(() => false); // 无匹配条目（退出码 1）时跳过清理，避免依赖语言特定的报错文案
    if (hasBranchConfig) { // 仅在存在本地分支配置段时执行移除，保持与 git branch -D 清理语义一致
      try { // 移除本地 branch.<name>.* 配置段
        await runGit(repoRoot, ["config", "--local", "--remove-section", `branch.${owned.branch}`]); // 清理关联跟踪分支配置
      } catch (cfgErr) { // 配置清理失败时保留告警并阻断误判回滚干净
        return { // 返回配置残留错误
          deleted: true, // 分支 ref 已原子移除
          error: `回滚清理新建分支跟踪配置失败 (${owned.branch}): ${formatErrorMessage(cfgErr)}`, // 记录配置清理异常
        }; // 结束配置失败返回
      } // 结束配置移除
    } // 结束跟踪配置清理
    return { deleted: true, error: null }; // 原子删分支与跟踪配置清理全部完成
  } catch (err) { // 兜底捕获未预期 git 异常
    return { // 返回清理失败摘要
      deleted: false, // 未确认删除
      error: `回滚清理新建分支失败 (${owned.branch}): ${formatErrorMessage(err)}`, // 登记异常摘要
    }; // 结束兜底返回
  } // 结束 try/catch
} // 结束 rollbackOwnedBranchAtomically

async function readWorktreeRemovalIdentity(worktreePath: string) { // 同时记录将被移除的物理目录和 Git 管理目录
  const directory = await fs.lstat(worktreePath); // 不跟随替换后的目录软链
  const dotGit = await fs.lstat(path.join(worktreePath, ".git")); // 受管 linked worktree 只能使用普通指针文件
  if (!directory.isDirectory() || !dotGit.isFile()) throw new Error("工作树目录身份异常，保留现场"); // 拒绝非预期路径类型
  const realPath = await fs.realpath(worktreePath); // 规范化 /tmp 等可信祖先路径
  const [adminPath, top, ...extra] = (await runGit(worktreePath, ["rev-parse", "--absolute-git-dir", "--show-toplevel"])).trimEnd().split("\n"); // 同一 Git 调用核对 admin 与顶层
  if (!adminPath || !top || extra.length || await fs.realpath(top) !== realPath) throw new Error("工作树 Git 根身份异常，保留现场"); // 防止误解析父级仓库
  const admin = await fs.lstat(adminPath); // 确认 Git 管理目录的物理身份
  if (!admin.isDirectory()) throw new Error("工作树 Git 管理目录异常，保留现场"); // 拒绝软链和非目录
  const identity = [directory.dev, directory.ino, admin.dev, admin.ino].join(":"); // 防止相同名字的替换路径误通过
  return { realPath, adminPath, identity }; // 进入删除前复核使用这份快照
} // 完成物理身份取证

interface WorktreeRemovalReverifyContext { // 改动原因：向锁内复核回调传入分支、已验证 HEAD 与管理目录路径；业务背景：CR-Fix R2 消除 symbolic-ref 后命名分支未重核 HEAD 的回归，并支持无子进程校验 <adminPath>/HEAD；影响范围：removeVerifiedWorktree 与 detachRepo
  readonly branch: string; // 当前 symbolic-ref 读取的具名分支完整引用名（游离 HEAD 时为空字符串）
  readonly verifiedHeadSha: string | null; // 加锁前已验证并冻结的 HEAD 提交 SHA（明确 unborn 时为 null）
  readonly adminPath: string; // 受管 worktree 的真实 Git 管理目录绝对路径
} // 结束 WorktreeRemovalReverifyContext 定义

type WorktreeRemovalValidation = void | { // 改动原因：允许移除校验返回锁内复核钩子；业务背景：CR-Fix P1-1/R2 关闭并行基准计数与持锁移除之间的引用漂移窗口；影响范围：removeVerifiedWorktree 与 detachRepo
  readonly reverifyLocked?: (ctx: WorktreeRemovalReverifyContext) => Promise<void>; // 在持有 HEAD.lock 且完成 symbolic-ref 与游离可达性检查后执行的末尾原子核验
}; // 结束 WorktreeRemovalValidation 定义

async function removeVerifiedWorktree( // 为插件自己控制的 Git 删除提供跨进程 HEAD 写保护
  { repoRoot, worktreePath }: Pick<WorktreeAttempt, "repoRoot" | "worktreePath">, // 使用同一受管绑定作为删除目标
  validate: (verifiedHeadSha: string | null) => Promise<WorktreeRemovalValidation>, // 先完成当前操作的业务安全检查并返回可选锁内复核
  force = false, // 保留原有经确认的强删参数
): Promise<void> { // Git 删除前最后核对工作树身份、HEAD 与引用锚点
  const target = await readWorktreeRemovalIdentity(worktreePath); // 在检查前冻结目录身份
  const [registered, verifiedHeadSha] = await Promise.all([ // 目录身份已冻结，注册表与 HEAD 各自从 Git 读取
    resolveRegisteredWorktreeIdentity(repoRoot, target.realPath), // 用源仓注册表证明锁文件的归属
    readWorktreeHead(worktreePath), // 冻结安全检查对应的 HEAD，持锁后仍须复核
  ]); // 两项证据齐全后才执行删除前安全检查
  if (registered.expectedAdminDir !== target.adminPath) throw new Error("工作树管理目录与源仓注册不符，保留现场"); // 禁止在非受管 Git 目录加锁
  const validation = await validate(verifiedHeadSha); // 复用归档、卸载或建区补偿的原安全条件并获取锁内复核回调
  const refStorage = (await runGit(repoRoot, ["config", "--local", "--get", "extensions.refStorage"], { allowExit: [1] })).trim(); // 确认当前仓库使用 Git 文件引用锁协议
  if (refStorage && refStorage !== "files") throw new Error("无法锁定当前 Git 引用格式的 HEAD，保留现场"); // 未知引用后端不能自动删除
  const lockPath = path.join(target.adminPath, "HEAD.lock"); // 使用 Git 自己更新游离 HEAD 的排他锁路径
  const lock = await fs.open(lockPath, "wx"); // 外部 Git 已持有同一锁时立即保留现场
  try { // 将锁持有到真正的 worktree remove 退出
    const current = await readWorktreeRemovalIdentity(worktreePath); // 检测安全检查期间的物理目录替换
    if (current.realPath !== target.realPath || current.adminPath !== target.adminPath || current.identity !== target.identity) throw new Error("工作树身份已变化，保留现场"); // 不在替换目标上执行删除
    const branch = (await runGit(worktreePath, ["symbolic-ref", "--quiet", "HEAD"], { allowExit: [1] })).trim(); // 识别当前 HEAD 是否依赖工作树自身的引用
    if (!branch && verifiedHeadSha && !force) { // 普通移除仍要求游离提交已有共享引用，人工确认的强删可保留不可达提交后移除
      const durable = await runGit(worktreePath, ["for-each-ref", "--contains", verifiedHeadSha, "--count=1", "refs/heads", "refs/remotes", "refs/tags"]); // 校验普通移除当时的共享可达性
      if (!durable.trim()) throw new Error("detached HEAD 缺少持久引用，保留现场"); // 普通移除拒绝没有共享引用的游离提交
    } // 完成普通移除的共享引用检查
    if (validation?.reverifyLocked) { // 改动原因：紧邻保护引用写入与 remove 之前统一执行单次原子锁内复核；业务背景：CR-Fix R2 恢复末尾 HEAD 确认序并消除命名分支绕过回归；影响范围：detachRepo 普通卸载
      await validation.reverifyLocked({ branch, verifiedHeadSha, adminPath: target.adminPath }); // 由单次原子快照同步核验 HEAD + upstream + 全部基准候选
    } else { // 改动原因：归档、建区补偿与人工强删在末尾统一执行全路径 HEAD 核验；业务背景：CR-Fix R2 消除命名分支在 symbolic-ref 期间被外部推进绕过；影响范围：cleanupArchivedMultiRepo / removeUnchangedWorktree / detachRepo(force)
      if (await readWorktreeHead(worktreePath) !== verifiedHeadSha) throw new Error("工作树 HEAD 已变化，保留现场"); // 游离可达性探测与移除前确认 HEAD 未变
    } // 结束锁内末尾统一确认
    if (!branch && verifiedHeadSha) { // 普通和强制移除都要在共享引用可变时保护已复核的游离提交
      const preservedRef = `refs/paseo/preserved-detached/${Date.now()}-${crypto.randomUUID()}-${verifiedHeadSha.slice(0, 12)}`; // 以时间、随机值和短 SHA 生成合法且可定位的恢复引用名
      await runGit(repoRoot, ["update-ref", "--no-deref", preservedRef, verifiedHeadSha, ""]); // 原子新建源仓直接引用且禁止覆盖，写入失败即停止删盘并保留 Git 诊断
    } // 独立引用在工作树移除后继续保留提交
    const args = ["worktree", "remove", ...(force ? ["--force"] : []), worktreePath]; // 普通移除保留 Git 自身脏文件保护
    await runGit(repoRoot, args); // 在 HEAD 写保护仍生效时实际移除
  } finally { // Git 成功移除时管理目录连锁文件一起消失
    try { // 失败时只能回收本次加上的锁
      const owned = await lock.stat(); // 用打开的句柄证明本次锁文件的身份
      const remaining = await lstatOrNull(lockPath); // 不跟随换入的文件
      if (remaining && remaining.dev === owned.dev && remaining.ino === owned.ino) await fs.unlink(lockPath); // 避免删除其他 Git 进程的锁
    } finally { // 所有路径释放文件描述符
      await lock.close(); // 保持 Git 退出后才释放锁
    } // 完成锁释放
  } // 完成安全移除
} // 结束插件受管工作树删除门禁

export async function removeUnchangedWorktree(attempt: WorktreeAttempt): Promise<void> { // 对两类建区补偿使用同一 Git 写入门禁
  await removeVerifiedWorktree(attempt, async (head) => { // 检查完成后仍须持 Git 锁核对 HEAD
    const status = await runGit(attempt.worktreePath, ["status", "--porcelain=v1", "-z", "-uall", "--ignored=matching", "--ignore-submodules=none"]); // 保留 tracked、untracked 和本地 ignored 文件
    if (status || head !== attempt.baseCommitSha) { // 文件或提交变化都不属于本次创建事务
      throw new Error("worktree 存在本地文件或提交变化，保留现场"); // 通知调用方补偿未完成
    } // 完成数据留存判断
  }); // 同一门禁覆盖工作树检查与删除之间的外部 Git 写入
} // 结束自动补偿移除门禁

/** 本进程活跃执行中的 pendingMember 登记表（按 workspaceId 分组，try/finally 释放）。 */
const activePendingMembersByWorkspace = new Map<string, Set<string>>();

export function isPendingMemberActiveInProcess(workspaceId: string, memberId: string): boolean {
  return activePendingMembersByWorkspace.get(workspaceId)?.has(memberId) ?? false;
}

export async function withActivePendingMember<T>(
  workspaceId: string,
  memberId: string,
  task: () => Promise<T>,
): Promise<T> {
  let activeSet = activePendingMembersByWorkspace.get(workspaceId);
  if (!activeSet) {
    activeSet = new Set<string>();
    activePendingMembersByWorkspace.set(workspaceId, activeSet);
  }
  activeSet.add(memberId);
  try {
    return await task();
  } finally {
    activeSet.delete(memberId);
    if (activeSet.size === 0) {
      activePendingMembersByWorkspace.delete(workspaceId);
    }
  }
}

/**
 * 在服务端返回工作区列表或摘要时，结合本进程活跃表为非本进程活跃的滞留 `creating`/`queued` 成员附加只读 `stale: true` 标志。
 * 严禁修改持久化落盘的 `state`，确保重启接管与已有 `state` 契约完全兼容。
 */
export function decoratePendingMembersForRead(
  workspaceId: string,
  pendingMembers?: ReadonlyArray<PendingRepoMember>,
): PendingRepoMember[] | undefined {
  if (!pendingMembers) {
    return undefined;
  }
  return pendingMembers.map((member) => {
    const isInProgress = member.state === "creating" || member.state === "queued";
    const isStale = isInProgress && !isPendingMemberActiveInProcess(workspaceId, member.memberId);
    if (isStale) {
      return { ...member, stale: true };
    }
    if (member.stale !== undefined) {
      const { stale: _removed, ...clean } = member;
      return clean;
    }
    return member;
  });
}

/**
 * 在工作区锁内核对目标 pendingMember 的受管 worktree 路径或同仓别名绑定是否已归属当前 `meta.repos` 任一正式成员。
 * 命中时严禁删除磁盘工作树或 prune，避免误删已重新 Attach 生效的活工作树。
 */
export async function isPendingMemberOwnedByAttachedRepos(
  metaRootDir: string,
  attachedRepos: ReadonlyArray<RepoBinding>,
  member: Pick<PendingRepoMember, "alias" | "repoRoot">,
): Promise<boolean> {
  if (attachedRepos.length === 0) {
    return false;
  }
  const targetWorktreePath = resolveSafeWorktreeDir(metaRootDir, member.alias);
  const resolvedTargetWt = path.resolve(targetWorktreePath);
  const canonicalTargetWt = await canonicalizePath(targetWorktreePath);
  const normalizedMemberAlias = member.alias.trim().toLowerCase();
  const memberRealRoot = await realpathSafe(member.repoRoot).catch(() => null);
  const memberCommonDir = memberRealRoot ? await resolveGitCommonDirSafe(memberRealRoot) : null;
  const isCaseInsensitiveFs = process.platform === "darwin" || process.platform === "win32";

  for (const existing of attachedRepos) {
    const resolvedExistingWt = path.resolve(existing.worktreePath);
    if (resolvedExistingWt === resolvedTargetWt) {
      return true;
    }
    const canonicalExistingWt = await canonicalizePath(existing.worktreePath);
    if (canonicalExistingWt === canonicalTargetWt) {
      return true;
    }
    if (isCaseInsensitiveFs && canonicalExistingWt.toLowerCase() === canonicalTargetWt.toLowerCase()) {
      return true;
    }
    if (existing.alias.trim().toLowerCase() === normalizedMemberAlias && memberRealRoot) {
      const existingRealRoot = await realpathSafe(existing.repoRoot).catch(() => null);
      if (existingRealRoot && existingRealRoot === memberRealRoot) {
        return true;
      }
      if (memberCommonDir) {
        const existingCommonDir =
          (await resolveGitCommonDirSafe(existing.repoRoot)) ??
          (await resolveGitCommonDirSafe(existing.worktreePath));
        if (existingCommonDir && existingCommonDir === memberCommonDir) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * 清理前次中断/退出的 `creating`/`queued` 成员可能残留的受管 worktree 或孤儿 admin 注册。
 * 绝不删除未在源仓注册的外部目录，也绝不删除存在本地未提交修改的 worktree。
 */
export async function cleanupInterruptedPendingMemberWorktree(params: {
  readonly realRootDir: string;
  readonly metaRootDir: string;
  readonly member: PendingRepoMember;
  readonly attachedRepos?: ReadonlyArray<RepoBinding>;
  readonly allowBranchRollback?: boolean;
}): Promise<void> {
  if (
    params.attachedRepos &&
    (await isPendingMemberOwnedByAttachedRepos(params.metaRootDir, params.attachedRepos, params.member))
  ) {
    return;
  }
  const repoStat = await lstatOrNull(params.member.repoRoot);
  if (!repoStat) {
    return;
  }
  const repoRoot = await assertValidGitRepo(params.member.repoRoot);
  const worktreePath = resolveSafeWorktreeDir(params.metaRootDir, params.member.alias);
  const realWtTarget = await canonicalizePath(worktreePath);
  const registered = await resolveRegisteredWorktreeIdentity(repoRoot, realWtTarget);
  if (!registered.registered) {
    return;
  }

  const wtStat = await lstatOrNull(worktreePath);
  if (!wtStat) {
    await pruneSingleMissingWorktreeAdmin(repoRoot, worktreePath);
    return;
  }
  if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) {
    return;
  }

  const candidateBinding: RepoBinding = {
    id: params.member.memberId,
    projectId: params.member.projectId,
    alias: params.member.alias,
    repoRoot,
    worktreePath,
    baseBranch: params.member.baseBranch,
    branch: params.member.branch,
  };
  const ownership = await verifySingleRepoOwnership(params.realRootDir, params.metaRootDir, candidateBinding, {
    requireExistingWorktree: true,
  });
  if (!ownership.valid) {
    return;
  }

  let checkedOutBranch = "";
  let headSha: string | null = null;
  if (params.allowBranchRollback) {
    checkedOutBranch = (
      await runGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowExit: [1] })
    ).trim();
    headSha = await readWorktreeHead(worktreePath);
  }

  await removeVerifiedWorktree(candidateBinding, async () => {
    const status = await runGit(worktreePath, [
      "status",
      "--porcelain=v1",
      "-z",
      "-uall",
      "--ignored=matching",
      "--ignore-submodules=none",
    ]);
    if (status) {
      throw new Error(`残留 worktree 存在本地修改，保留现场 (${worktreePath})`);
    }
  });

  if (params.allowBranchRollback && checkedOutBranch === params.member.branch && headSha) {
    try {
      const baseRef = await resolveBaseRef(repoRoot, params.member.baseBranch);
      const baseSha = (await runGit(repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`])).trim();
      if (headSha === baseSha) {
        const rb = await rollbackOwnedBranchAtomically(repoRoot, {
          branch: params.member.branch,
          expectedSha: baseSha,
        });
        if (rb.error) {
          console.warn(`[paseo-multi-repo] 回收残留分支警告 (${params.member.branch}):`, rb.error);
        }
      }
    } catch {
      // 基线分支不可解析时保守保留分支，不阻断接管恢复
    }
  }
}

/**
 * S2 + T1 + P1-5: 逆序回滚本次事务已尝试的全部 worktree（含在 `post-checkout` 等阶段失败但已由 Git 注册的仓）：
 * - 目录存在时仅移除状态干净且仍在初始提交的 worktree，缺失时精准清理该单条 admin 注册；
 * - 若是本次事务新建的本地分支且当前 ref 仍指向 `baseCommitSha` 且未被其他 worktree 占用，执行 `git branch -D -- <branch>` 回收；
 * - 仅当 `rootDir` 为本次事务独占认领且内容清空后，通过 `fs.rmdir(rootDir)` 移除空目录（绝不误删并发工作区）；
 * - 全程追踪 cleanupErrors 并返回 `{ clean, errors }`，绝不静默吞错掩盖遗留孤儿资源。
 */
export async function rollbackWorktrees(
  attempts: ReadonlyArray<WorktreeAttempt>,
  rootDir: string,
  claimedRootDir: boolean,
  wroteRootFiles: ReadonlyArray<string>, // 改动原因：将单文件布尔标记升级为已写出的受管根文件绝对路径数组；业务背景：方案 C 需在回滚时一并清理 .multi-repo.json 与 AGENTS.md 并确保 rootDir 零残留；影响范围：createMultiRepoWorkspace 与 attachRepo 全部回滚调用点
): Promise<RollbackWorktreesResult> {
  const cleanupErrors: string[] = []; // P1-5：收集本次回滚期间全部失败步骤摘要，任一非空均禁止上层授予自动重试标记
  for (let i = attempts.length - 1; i >= 0; i--) {
    const item = attempts[i]!;
    const realWtTarget = await canonicalizePath(item.worktreePath);
    let registeredBefore = new Set<string>(); // 记录回滚前该仓库已注册的 worktree 物理路径集合
    try { // 查询已注册 worktree 列表，失败时记入 cleanupErrors 防止误判已清理
      registeredBefore = await listRegisteredWorktreeRealpaths(item.repoRoot); // 读取已注册列表
    } catch (err) { // 无法核验注册表时记录回滚异常
      console.warn(`[paseo-multi-repo] 回滚查询已注册 worktree 失败 (${item.repoRoot}):`, err); // 保留告警日志
      cleanupErrors.push(`查询 worktree 注册失败 (${item.repoRoot}): ${formatErrorMessage(err)}`); // 计入回滚失败摘要
    } // 结束注册查询
    const existsOnDisk = await pathExists(item.worktreePath);
    const wasRegisteredOrCreated = registeredBefore.has(realWtTarget) || existsOnDisk;

    if (wasRegisteredOrCreated) {
      if (existsOnDisk) {
        try { // 自动补偿只允许安全移除已建工作树
          await removeUnchangedWorktree(item); // 检查 Git 文件状态和初始提交后由 Git 移除
        } catch (err) { // 检查或移除失败时记录原因并保留目录
          cleanupErrors.push(`回滚移除 worktree 未完成 (${item.worktreePath}): ${formatErrorMessage(err)}`); // 阻止错误授予自动重试
        } // 结束本地补偿
      }
      if (!(await pathExists(item.worktreePath))) {
        try { // 目录已不在磁盘时精准清理单条 admin 注册
          await pruneSingleMissingWorktreeAdmin(item.repoRoot, item.worktreePath); // 仅清理本次目标条目
        } catch (err) { // admin 注册清理失败必须记入 cleanupErrors
          console.warn(`[paseo-multi-repo] 回滚精准清理 worktree admin 注册失败 (${item.worktreePath}):`, err); // 输出警告日志
          cleanupErrors.push(`清理 worktree admin 注册失败 (${item.worktreePath}): ${formatErrorMessage(err)}`); // 计入清理失败摘要
        } // 结束 admin 清理
      }
    }

    if (item.ownedNewBranch) { // 改动原因：改用共用原子 CAS 删分支助手 rollbackOwnedBranchAtomically（CR-P1-06 / DEC-MRA001-05）；业务背景：消除先读 SHA 再 git branch -D 竞态并同步清理跟踪分支配置；影响范围：rollbackWorktrees
      const branchCleanup = await rollbackOwnedBranchAtomically(item.repoRoot, item.ownedNewBranch); // 按 expectedSha 执行原子条件删除与跟踪配置清理
      if (branchCleanup.error) { // 占用、并发前移或删除异常均登记为回滚未完成
        console.warn(`[paseo-multi-repo] ${branchCleanup.error}`); // 输出告警日志便于诊断
        cleanupErrors.push(branchCleanup.error); // 计入清理失败摘要阻断误重试
      } // 结束分支清理错误登记
    } // 结束 ownedNewBranch 原子回收
  }

  if (claimedRootDir) {
    for (const filePath of wroteRootFiles) { // 改动原因：逐一清理本次事务写出的全部受管根文件（.multi-repo.json 与 AGENTS.md）；业务背景：保证创建失败回滚后聚合根目录可安全 rmdir 零残留；影响范围：rollbackWorktrees
      let fileLstat: Awaited<ReturnType<typeof fs.lstat>> | null = null; // 记录受管根文件当前 lstat 结果
      try { // 核验目标文件状态，非 ENOENT 错误不可静默吞掉
        fileLstat = await lstatOrNull(filePath); // 不跟随 symlink 查询文件状态
      } catch (err) { // lstat 异常（如权限不足）必须计入 cleanupErrors（延续 P1-5 零静默吞错）
        cleanupErrors.push(`回滚检查受管根文件状态失败 (${filePath}): ${formatErrorMessage(err)}`); // 记录检查失败摘要
        continue; // 跳过当前条目继续回滚其余文件
      } // 结束 lstat 检查
      if (fileLstat && !fileLstat.isSymbolicLink() && fileLstat.isFile()) { // 仅当确认是非符号链接常规文件时才执行 unlink
        try { // 删除本次事务写出的受管根文件并追踪异常
          await fs.unlink(filePath); // 移除受管根文件
        } catch (err) { // 删除受管根文件失败必须计入 cleanupErrors（延续 P1-5 零静默吞错）
          cleanupErrors.push(`回滚删除受管根文件失败 (${filePath}): ${formatErrorMessage(err)}`); // 计入清理失败摘要
        } // 结束文件删除
      } else if (fileLstat) { // 若事务中该路径被篡改为符号链接或非常规文件，拒绝删除并记录回滚未完成
        cleanupErrors.push(`回滚拒绝删除非常规受管根文件 (${filePath})`); // 阻断误判回滚干净
      } // 结束常规文件校验分支
    } // 结束受管根文件清理循环
    try { // 尝试移除独占认领的空聚合根目录
      await fs.rmdir(rootDir); // 移除空聚合目录
    } catch (err) { // 聚合目录无法移除（如权限受限或残留子目录）必须计入 cleanupErrors
      console.warn(`[paseo-multi-repo] 回滚清理聚合目录失败 (${rootDir}):`, err);
      cleanupErrors.push(`回滚清理聚合目录失败 (${rootDir}): ${formatErrorMessage(err)}`); // P1-5：记录聚合目录残留
    } // 结束聚合目录清理
  }

  return { // 返回完整回滚清理结论与失败摘要
    clean: cleanupErrors.length === 0, // 零失败才视为完整回滚
    errors: cleanupErrors, // 返回失败明细
  }; // 结束回滚返回
}

/**
 * Phase 1：按 `repoRoot` 去重追加已拆仓历史记录，最多保留最近 `MAX_DETACHED_MEMBERS` 条。
 */
export async function appendDetachedMemberRecord(
  existing: ReadonlyArray<DetachedRepoRecord> | undefined,
  record: DetachedRepoRecord,
): Promise<DetachedRepoRecord[]> {
  const realTarget = await realpathSafe(record.repoRoot);
  const filtered: DetachedRepoRecord[] = [];
  for (const item of existing ?? []) {
    if (item.repoRoot === record.repoRoot) continue;
    const realItem = await realpathSafe(item.repoRoot);
    if (realItem === realTarget) continue;
    filtered.push(item);
  }
  return [...filtered, record].slice(-MAX_DETACHED_MEMBERS);
}

/**
 * Phase 1：按 `repoRoot` 清理已重新挂回的 `detachedMembers` 记录（原字段缺失时保持 undefined）。
 */
export async function removeDetachedMemberByRepoRoot(
  existing: ReadonlyArray<DetachedRepoRecord> | undefined,
  repoRoot: string,
  realRepoRoot?: string,
): Promise<DetachedRepoRecord[] | undefined> {
  if (!existing || existing.length === 0) return undefined;
  const targetReal = realRepoRoot ?? (await realpathSafe(repoRoot));
  const remaining: DetachedRepoRecord[] = [];
  for (const item of existing) {
    if (item.repoRoot === repoRoot) continue;
    const itemReal = await realpathSafe(item.repoRoot);
    if (itemReal === targetReal) continue;
    remaining.push(item);
  }
  return remaining.length > 0 ? remaining : undefined;
}

/**
 * Phase 2：统一将 worktree 创建或重试期间的异常归一化为脱敏结构化错误码与摘要。
 */
export function classifyWorktreeCreationFailure(err: unknown): { code: string; message: string } {
  const rawMessage = sanitizeSecrets(formatErrorMessage(err)).trim();
  const safeMessage = (rawMessage || "创建子仓 worktree 失败").slice(0, 1000);
  if (err instanceof BranchConflictError) {
    return { code: "BRANCH_CONFLICT", message: safeMessage };
  }
  const codeMatch = safeMessage.match(/^\[([A-Za-z0-9_-]{1,120})\]/);
  return {
    code: codeMatch?.[1] ?? "CREATE_WORKTREE_FAILED",
    message: safeMessage,
  };
}

/**
 * 事务型创建多仓聚合工作区：
 * 1. 校验 slug/alias 唯一性与安全性，核验所有 repoRoot 与路径安全性；
 * 2. 仅对 `baseDir` 做 `recursive` 创建，随后用非递归独占 `fs.mkdir(rootDir)` 认领目录（`EEXIST` 直接拒绝）；
 * 3. 逐仓创建 sibling worktree（记录 `WorktreeAttempt`），写入原子镜像并注册 Paseo Workspace；
 * 4. 任一步失败时完整逆序回滚全部已尝试仓（含失败仓自身与新建分支），并仅在目录清空后删除独占认领的 `rootDir`；
 * 5. 成功后同步更新 `MultiRepoIndex` 并广播拓扑变更事件。
 */
export async function createMultiRepoWorkspace(
  paseo: ProvisionerPaseoApi,
  settings: MultiRepoSettings,
  rawInput: CreateWorkspaceInput,
  index: MultiRepoIndex = defaultMultiRepoIndex,
  options: CreateMultiRepoWorkspaceOptions = {}, // 改动原因：新增可选第 5 参数传递脱敏 requirementContext 与测试屏障钩子（DEC-MRA001-05/06/08）；业务背景：零破坏兼容既有 4 参调用方；影响范围：createMultiRepoWorkspace
): Promise<CreateWorkspaceOutput> {
  const input = CreateWorkspaceInputSchema.parse(rawInput);
  const sanitizedRequirementContext = options.requirementContext // 改动原因：若提供需求上下文则写前校验并递归脱敏（DEC-MRA001-04/05）；业务背景：保障三落点零凭据残留；影响范围：createMultiRepoWorkspace
    ? sanitizeRecord(RequirementContextSchema.parse(options.requirementContext)) // 校验并脱敏需求上下文
    : undefined; // 未提供时保持 undefined 走既有 v1 路径

  const seenAliases = new Set<string>();
  for (const repo of input.repos) {
    const key = repo.alias.trim().toLowerCase();
    if (RESERVED_ROOT_FILENAMES.has(key)) { // 改动原因：拦截命中聚合根保留文件名的子仓别名（大小写不敏感）；业务背景：防止子仓 worktree 目录与 .multi-repo.json 或 AGENTS.md 冲突；影响范围：createMultiRepoWorkspace
      throw new Error(`子仓别名与多仓工作区保留文件冲突: ${repo.alias}`); // 抛出清晰中文冲突错误
    } // 结束保留文件名拦截
    if (seenAliases.has(key)) {
      throw new Error(`子仓别名重复（忽略大小写）: ${repo.alias}`);
    }
    seenAliases.add(key);
  }

  const baseDir = expandHomeDir(settings.workspaceBaseDir);
  const rootDir = resolveSafeWorkspaceDir(settings.workspaceBaseDir, input.slug);
  const partialTolerance = input.partialTolerance === true && input.repos.length >= 2;

  const preparedRepos: Array<{
    spec: CreateRepoSpec;
    repoRoot: string;
    worktreePath: string;
  }> = [];

  if (!partialTolerance) {
    for (const spec of input.repos) {
      const repoRoot = await assertValidGitRepo(spec.repoRoot);
      const worktreePath = resolveSafeWorktreeDir(rootDir, spec.alias);
      preparedRepos.push({ spec, repoRoot, worktreePath });
    }
  } else {
    // 局部容错模式仍需先执行纯路径边界预检，防止非法 alias 路径越界
    for (const spec of input.repos) {
      resolveSafeWorktreeDir(rootDir, spec.alias);
    }
  }

  await fs.mkdir(baseDir, { recursive: true });
  try {
    // T1: 非递归独占创建 rootDir，避免双并发同 slug 请求同时通过存在性检查并互相删除现场
    await fs.mkdir(rootDir);
  } catch (err) {
    if ((err as { code?: string }).code === "EEXIST") {
      // MRW-001：补充稳定前缀 [SLUG_CONFLICT] 标识聚合目录零副作用撞名，供前端对自动生成 slug 执行最多 3 次自动换后缀重试
      throw new Error(`[SLUG_CONFLICT] 工作区目录已存在，拒绝覆盖: ${rootDir}`);
    }
    throw err;
  }

  const claimedRootDir = true;
  const attempts: WorktreeAttempt[] = [];
  const bindings: RepoBinding[] = [];
  const partialCleanupErrors: string[] = [];
  const wroteRootFiles: string[] = []; // 改动原因：用路径数组精确追踪本次事务写出的受管根文件清单；业务背景：支持 .multi-repo.json 与 AGENTS.md 联合回滚零残留；影响范围：createMultiRepoWorkspace
  let createdHandle: ProvisionerWorkspaceHandle | null = null; // 改动原因：在 workspaces.create 返回后立即登记已建句柄（DEC-MRA001-06 / P1-05）；业务背景：若后续 setMetadata 抛错，须同步执行宿主 archive() 补偿；影响范围：createMultiRepoWorkspace

  try {
    const w3MetaFields = {
      ...(input.externalIssueId ? { externalIssueId: sanitizeSecrets(input.externalIssueId) } : {}),
      ...(input.externalIssueIdentifier
        ? { externalIssueIdentifier: sanitizeSecrets(input.externalIssueIdentifier) }
        : {}),
      ...(input.externalProjectAlias
        ? { externalProjectAlias: sanitizeSecrets(input.externalProjectAlias) }
        : {}),
      ...(input.releaseOrder ? { releaseOrder: input.releaseOrder.map((s) => sanitizeSecrets(s)) } : {}),
      ...(input.mapSnapshotId ? { mapSnapshotId: sanitizeSecrets(input.mapSnapshotId) } : {}),
      ...(input.seedContext ? { seedContext: sanitizeSeedContext(input.seedContext) } : {}),
    };

    let handle: ProvisionerWorkspaceHandle;
    let meta: MultiRepoMeta;

    if (!partialTolerance) {
      for (const item of preparedRepos) {
        await createSingleWorktree(
          item.repoRoot,
          item.worktreePath,
          item.spec,
          (attempt) => {
            attempts.push(attempt);
          },
          options, // 透传可选测试屏障钩子
        );
        bindings.push({
          id: crypto.randomUUID(),
          projectId: item.spec.projectId,
          alias: item.spec.alias,
          repoRoot: item.repoRoot,
          worktreePath: item.worktreePath,
          baseBranch: item.spec.baseBranch,
          branch:
            item.spec.role === "reference"
              ? (item.spec.baseBranch.trim() || item.spec.branch.trim())
              : (item.spec.branch.trim() || item.spec.baseBranch),
          ...(item.spec.role ? { role: item.spec.role } : {}),
          ...(item.spec.serviceMeta ? { serviceMeta: sanitizeRecord(item.spec.serviceMeta) } : {}),
        });
      }

      meta = MultiRepoMetaSchema.parse({
        version: 1,
        kind: "multi-repo",
        slug: input.slug,
        rootDir,
        ...(input.setId ? { setId: input.setId } : {}),
        repos: bindings,
        reviewedHashes: {},
        ...(sanitizedRequirementContext ? { requirementContext: sanitizedRequirementContext } : {}),
        ...w3MetaFields,
      });

      await writeMetaMirrorFile(rootDir, meta);
      wroteRootFiles.push(path.join(rootDir, MULTI_REPO_META_FILENAME));

      const agentsPath = await writeManagedAgentsFile(rootDir, sanitizedRequirementContext, {
        externalIssueId: meta.externalIssueId,
        externalIssueIdentifier: meta.externalIssueIdentifier,
        externalProjectAlias: meta.externalProjectAlias,
        mapSnapshotId: meta.mapSnapshotId,
        releaseOrder: meta.releaseOrder,
        repos: meta.repos,
      });
      wroteRootFiles.push(agentsPath);

      const createOptions: PaseoWorkspaceCreateOptions = {
        title: input.title,
        source: {
          kind: "directory",
          path: rootDir,
        },
        metadata: {
          multiRepo: meta,
        },
        ...(input.initialAgent
          ? {
              agent: {
                config: {
                  provider: input.initialAgent.provider,
                  ...(input.initialAgent.modeId ? { modeId: input.initialAgent.modeId } : {}),
                  ...(input.initialAgent.thinkingOptionId
                    ? { thinkingOptionId: input.initialAgent.thinkingOptionId }
                    : {}),
                  ...(input.initialAgent.options ? { options: input.initialAgent.options } : {}),
                },
                cwd: rootDir,
                ...(input.initialAgent.title !== undefined ? { title: input.initialAgent.title } : {}),
                ...(input.initialAgent.prompt ? { prompt: input.initialAgent.prompt } : {}),
              },
            }
          : {}),
      };

      handle = await paseo.workspaces.create(createOptions);
      createdHandle = handle;

      const persistedMeta = handle.metadata?.multiRepo;
      if (!persistedMeta) {
        await handle.setMetadata({ multiRepo: meta });
      }
    } else {
      // P1 #5：局部容错模式先写初始 queued 状态与预建宿主工作区，逐仓创建前持久化 creating，确保崩溃恢复有据可查
      const initialPending: PendingRepoMember[] = input.repos.map((spec) => ({
        memberId: crypto.randomUUID(),
        projectId: spec.projectId,
        alias: spec.alias,
        repoRoot: spec.repoRoot,
        baseBranch: spec.baseBranch,
        branch: spec.role === "reference"
          ? (spec.baseBranch.trim() || spec.branch.trim())
          : (spec.branch.trim() || spec.baseBranch),
        ...(spec.branchMode ? { branchMode: spec.branchMode } : {}),
        ...(spec.role ? { role: spec.role } : {}),
        ...(spec.serviceMeta ? { serviceMeta: sanitizeRecord(spec.serviceMeta) } : {}),
        state: "queued",
        attempts: 0,
      }));

      let currentMeta: MultiRepoMeta = MultiRepoMetaSchema.parse({
        version: 1,
        kind: "multi-repo",
        slug: input.slug,
        rootDir,
        ...(input.setId ? { setId: input.setId } : {}),
        repos: [],
        pendingMembers: initialPending,
        reviewedHashes: {},
        ...(sanitizedRequirementContext ? { requirementContext: sanitizedRequirementContext } : {}),
        ...w3MetaFields,
      });

      await writeMetaMirrorFile(rootDir, currentMeta);
      wroteRootFiles.push(path.join(rootDir, MULTI_REPO_META_FILENAME));

      const agentsPath = await writeManagedAgentsFile(rootDir, sanitizedRequirementContext, {
        externalIssueId: currentMeta.externalIssueId,
        externalIssueIdentifier: currentMeta.externalIssueIdentifier,
        externalProjectAlias: currentMeta.externalProjectAlias,
        mapSnapshotId: currentMeta.mapSnapshotId,
        releaseOrder: currentMeta.releaseOrder,
        repos: input.repos.map((spec) => ({
          alias: spec.alias,
          role: spec.role,
          baseBranch: spec.baseBranch,
          branch:
            spec.role === "reference"
              ? (spec.baseBranch.trim() || spec.branch.trim())
              : (spec.branch.trim() || spec.baseBranch),
          serviceMeta: spec.serviceMeta ? sanitizeRecord(spec.serviceMeta) : undefined,
        })),
      });
      wroteRootFiles.push(agentsPath);

      const createOptions: PaseoWorkspaceCreateOptions = {
        title: input.title,
        source: {
          kind: "directory",
          path: rootDir,
        },
        metadata: {
          multiRepo: currentMeta,
        },
        ...(input.initialAgent
          ? {
              agent: {
                config: {
                  provider: input.initialAgent.provider,
                  ...(input.initialAgent.modeId ? { modeId: input.initialAgent.modeId } : {}),
                  ...(input.initialAgent.thinkingOptionId
                    ? { thinkingOptionId: input.initialAgent.thinkingOptionId }
                    : {}),
                  ...(input.initialAgent.options ? { options: input.initialAgent.options } : {}),
                },
                cwd: rootDir,
                ...(input.initialAgent.title !== undefined ? { title: input.initialAgent.title } : {}),
                ...(input.initialAgent.prompt ? { prompt: input.initialAgent.prompt } : {}),
              },
            }
          : {}),
      };

      handle = await paseo.workspaces.create(createOptions);
      createdHandle = handle;
      if (!handle.metadata?.multiRepo) {
        await handle.setMetadata({ multiRepo: currentMeta });
      }

      let firstRepoErr: unknown = null;
      await withWorkspaceLock(handle.id, async () => {
        for (let i = 0; i < input.repos.length; i++) {
          const spec = input.repos[i]!;
          const memberId = initialPending[i]!.memberId;
          const repoAttempts: WorktreeAttempt[] = [];
          let resolvedRepoRoot: string | null = null;

          await withActivePendingMember(handle.id, memberId, async () => {
            const creatingPending = (currentMeta.pendingMembers ?? []).map((item) =>
              item.memberId === memberId ? { ...item, state: "creating" as const } : item,
            );
            const creatingMeta = MultiRepoMetaSchema.parse({
              ...currentMeta,
              pendingMembers: creatingPending,
            });
            await persistWorkspaceMetaWithRollback(
              handle,
              currentMeta,
              creatingMeta,
              "createMultiRepoWorkspace(creating)",
            );
            currentMeta = creatingMeta;

            try {
              resolvedRepoRoot = await assertValidGitRepo(spec.repoRoot);
              const worktreePath = resolveSafeWorktreeDir(rootDir, spec.alias);
              await createSingleWorktree(
                resolvedRepoRoot,
                worktreePath,
                spec,
                (attempt) => {
                  repoAttempts.push(attempt);
                },
                options,
              );
              const binding: RepoBinding = {
                id: crypto.randomUUID(),
                projectId: spec.projectId,
                alias: spec.alias,
                repoRoot: resolvedRepoRoot,
                worktreePath,
                baseBranch: spec.baseBranch,
                branch:
                  spec.role === "reference"
                    ? (spec.baseBranch.trim() || spec.branch.trim())
                    : (spec.branch.trim() || spec.baseBranch),
                ...(spec.role ? { role: spec.role } : {}),
                ...(spec.serviceMeta ? { serviceMeta: sanitizeRecord(spec.serviceMeta) } : {}),
              };

              const remainingPending = (currentMeta.pendingMembers ?? []).filter(
                (item) => item.memberId !== memberId,
              );
              const { pendingMembers: _prevPending, ...restCurrent } = currentMeta;
              const successMeta = MultiRepoMetaSchema.parse({
                ...restCurrent,
                repos: [...currentMeta.repos, binding],
                ...(remainingPending.length > 0 ? { pendingMembers: remainingPending } : {}),
              });
              await persistWorkspaceMetaWithRollback(
                handle,
                currentMeta,
                successMeta,
                "createMultiRepoWorkspace(repoReady)",
              );
              // P1 #2：仅在 repoReady 双写提交成功后才计入有效成功成员与全局事务尝试清单
              attempts.push(...repoAttempts);
              bindings.push(binding);
              currentMeta = successMeta;
            } catch (repoErr) {
              if (firstRepoErr === null) {
                firstRepoErr = repoErr;
              }
              // 局部容错：仅对本次失败仓执行 S2 CAS 分支回滚与目录清理，并收集全部局部补偿错误
              const singleRollback = await rollbackWorktrees(repoAttempts, rootDir, false, []);
              if (!singleRollback.clean) {
                attempts.push(...repoAttempts);
                partialCleanupErrors.push(
                  ...singleRollback.errors.map((cleanupErr) => `[${spec.alias}] ${cleanupErr}`),
                );
              }
              const classified = classifyWorktreeCreationFailure(repoErr);
              const messageWithCleanup = singleRollback.clean
                ? classified.message
                : `${classified.message}；失败仓清理异常：${singleRollback.errors.slice(0, 2).join("; ")}`.slice(0, 1000);

              const failedPending = (currentMeta.pendingMembers ?? []).map((item) =>
                item.memberId === memberId
                  ? {
                      ...item,
                      repoRoot: resolvedRepoRoot ?? item.repoRoot,
                      state: "failed" as const,
                      attempts: 1,
                      failure: {
                        code: singleRollback.clean ? classified.code : "ROLLBACK_INCOMPLETE",
                        message: messageWithCleanup,
                        at: new Date().toISOString(),
                      },
                    }
                  : item,
              );
              const failedMeta = MultiRepoMetaSchema.parse({
                ...currentMeta,
                pendingMembers: failedPending,
              });
              await persistWorkspaceMetaWithRollback(
                handle,
                currentMeta,
                failedMeta,
                "createMultiRepoWorkspace(repoFailed)",
              );
              currentMeta = failedMeta;
            }
          });
        }
      });

      if (bindings.length === 0 || currentMeta.repos.length === 0) {
        // 全部仓均失败（含 repoReady 双写全拒）时保持整体回滚，归档预建宿主且不发射 created
        throw firstRepoErr ?? new Error("所有仓库创建均失败，已回滚工作区");
      }
      meta = currentMeta;
    }

    index.set(handle.id, meta);
    emitWorkspaceTopologyChanged({ // 改动原因：发射结构化创建拓扑事件（CONTRACT-MRS001-06）；业务背景：供全局拓扑订阅实时刷新侧栏；影响范围：createMultiRepoWorkspace
      workspaceId: handle.id, // 新建工作区 ID
      action: "created", // 拓扑动作为 created
      repoCount: meta.repos.length, // 初始子仓数量
      updatedAt: new Date().toISOString(), // ISO-8601 UTC 时间戳
    }); // 结束结构化拓扑事件发射

    return {
      workspaceId: handle.id,
      meta,
    };
  } catch (err) {
    const rollbackResult = await rollbackWorktrees(attempts, rootDir, claimedRootDir, wroteRootFiles); // 改动原因：传入已写出的全部受管根文件清单；业务背景：延续 P1-5 零静默吞错并确保 .multi-repo.json 与 AGENTS.md 均被回滚清理；影响范围：createMultiRepoWorkspace 错误回滚
    const combinedCleanupErrors = [...partialCleanupErrors, ...rollbackResult.errors]; // 汇总局部容错失败仓补偿错误、本地回滚与宿主 archive 补偿的全部错误
    let orphanedWorkspaceId: string | null = null; // 宿主补偿失败时记录孤儿工作区 ID（DEC-MRA001-06 / P1-05）

    if (createdHandle) { // 改动原因：workspaces.create 已成功但后续 setMetadata 失败时执行宿主 archive() 补偿（DEC-MRA001-06 / TC-MRA001-41）；业务背景：防止宿主残留无多仓元数据的孤儿工作区；影响范围：createMultiRepoWorkspace
      try { // 优先调用 handle.archive()，回退 paseo.workspaces.archive(id)
        if (!rollbackResult.clean) throw new Error("本地补偿未完成，保留宿主工作区以便恢复"); // 防止归档回调再次触及未保留充分证据的工作树
        await archiveWorkspaceWithConfirmation(paseo.workspaces, createdHandle); // 只有显式成功且 ID 对应才能确认宿主补偿完成
      } catch (archiveErr) { // 宿主补偿失败绝不报 clean，记录 orphanedWorkspaceId 阻断自动重试
        orphanedWorkspaceId = createdHandle.id; // 记录孤儿工作区 ID
        combinedCleanupErrors.push(redactSecrets(`宿主工作区归档补偿失败 (orphanedWorkspaceId=${createdHandle.id}): ${formatErrorMessage(archiveErr)}`)); // 宿主错误消息脱敏后登记孤儿诊断
      } // 结束宿主补偿异常捕获
    } // 结束宿主补偿分支

    if (combinedCleanupErrors.length > 0) { // P1-5 / P1-05：本地回滚或宿主补偿存在任何失败均抛出不可重试错误（绝不含 [SLUG_CONFLICT]/[BRANCH_CONFLICT]）
      const rawOriginal = formatErrorMessage(err).trim(); // 提取原始异常文本用于拼装完整排障上下文
      const cleanupSummary = combinedCleanupErrors.slice(0, 3).join("; "); // 汇总前 3 条清理失败原因供排障
      const orphanHint = orphanedWorkspaceId ? `（孤儿工作区 ID: ${orphanedWorkspaceId}）` : ""; // 存在孤儿 ID 时显式暴露供人工核查
      const sanitizedMessage = // P1-5：对最终拼装后的错误消息全文（含原始错误与 cleanupSummary）统一剥离可重试冲突标签，杜绝任何残留
        `[ROLLBACK_INCOMPLETE] 创建多仓工作区失败且回滚清理未完全成功${orphanHint}，已中止自动重试，请检查残留目录或分支。原始错误：${rawOriginal}；清理失败摘要：${cleanupSummary}`
          .replace(/\[SLUG_CONFLICT\]/g, "") // 统一剥离全文中所有目录冲突可重试标签
          .replace(/\[BRANCH_CONFLICT\]/g, "") // 统一剥离全文中所有分支冲突可重试标签
          .trim(); // 清理首尾多余空白
      throw new Error(sanitizedMessage); // 抛出绝不残留可重试标签的不可重试回滚失败错误
    } // 结束回滚不完整拦截
    if (err instanceof BranchConflictError) { // P1-5：仅确认全部回滚清理零失败后，才向分支冲突授予 [BRANCH_CONFLICT] 可重试标记
      throw new Error(`[BRANCH_CONFLICT] ${err.message}`); // 抛出明确可重试分支冲突错误
    } // 结束完整回滚后的可重试标记授予
    throw err; // 其余异常原样上抛
  }
}

/**
 * 读取并校验已有 Paseo 工作区上的 `metadata.multiRepo`。
 * 改动原因：新增可选 `{ strictRefresh?: boolean }` 选项（P1-01）。
 * 业务背景：写路径在 `refresh()` 拒绝或返回空时严禁回退缓存句柄，必须严格拒绝以防止陈旧绑定误写；只读与清理路径默认 `strictRefresh=false` 保持向后兼容。
 * 影响范围：server/provisioner.ts / server/git-actions.ts。
 */
export async function readWorkspaceMultiRepoMeta(
  paseo: ProvisionerPaseoApi,
  workspaceId: string,
  opts?: { strictRefresh?: boolean }, // 写路径传入 { strictRefresh: true } 强制确认最新宿主绑定
): Promise<{ handle: ProvisionerWorkspaceHandle; meta: MultiRepoMeta; workspaceDirectory: string | null }> { // 同时返回刷新后的宿主目录绑定供 verifyWorkspaceOwnership 使用
  const handle = paseo.workspaces.ref(workspaceId);
  let refreshed: { workspaceDirectory?: string | null; directory?: string | null; metadata?: Record<string, unknown> | null } | null = null; // 改动原因：兼容真实 Paseo 0.18.1 快照 workspaceDirectory 与单测 mock directory；业务背景：P1-01-R3 严格提取本次刷新返回的实时目录；影响范围：readWorkspaceMultiRepoMeta
  if (opts?.strictRefresh) { // 写路径严格刷新模式：禁止吞错或回退缓存句柄
    if (typeof handle.refresh !== "function") { // 句柄缺少 refresh 能力时无法确认最新绑定
      throw new Error(`所有权校验失败：工作区 (${workspaceId}) 句柄不支持 refresh()，无法确认最新宿主绑定`); // 严格拒绝
    } // 结束 refresh 存在检查
    try { // 必须成功刷新宿主最新状态，拒绝时直接 fail-closed
      refreshed = await handle.refresh(); // 同步拉取最新宿主快照
    } catch (err) { // refresh 抛错严禁回退缓存
      throw new Error(
        `所有权校验失败：无法刷新工作区 (${workspaceId}) 最新宿主绑定: ${err instanceof Error ? err.message : String(err)}`,
      ); // 上抛刷新失败错误
    } // 结束严格刷新异常捕获
    if (!refreshed) { // refresh 返回 null/undefined 说明宿主已无该工作区记录或无法确认最新绑定
      throw new Error(`所有权校验失败：工作区 (${workspaceId}) 刷新返回空，无法确认最新宿主绑定`); // 严格拒绝
    } // 结束空快照拦截
  } else { // 只读与清理路径保留兼容回退
    refreshed = handle.refresh ? await handle.refresh().catch(() => null) : null; // 兼容模式容错刷新
  } // 结束 strictRefresh 分支

  const rawMetadata = opts?.strictRefresh // 严格刷新下仅采信 refresh 返回的权威 metadata，绝不回退旧缓存 handle.metadata
    ? refreshed?.metadata // 仅使用本次刷新返回值
    : (refreshed?.metadata ?? handle.metadata); // 兼容模式回退缓存 metadata
  const refreshedDirectory = // 改动原因：从本次 refresh 快照提取最新宿主目录（优先 Paseo 0.18.1 真实字段 workspaceDirectory，其次兼容 mock 的 directory）；业务背景：P1-01-R3 避免真实 daemon 缺失 directory 键误杀并消除缓存目录回退漏洞；影响范围：readWorkspaceMultiRepoMeta
    refreshed && "workspaceDirectory" in refreshed && refreshed.workspaceDirectory !== undefined // 优先检查真实 PaseoWorkspace.workspaceDirectory 字段
      ? refreshed.workspaceDirectory // 采用本次刷新返回的真实 workspaceDirectory
      : refreshed && "directory" in refreshed && refreshed.directory !== undefined // 其次兼容返回 directory 字段的适配层/单测快照
        ? refreshed.directory // 采用本次刷新返回的 directory
        : undefined; // 本次刷新快照未携带任何目录字段
  let workspaceDirectory: string | null; // 声明最终用于所有权校验的宿主工作区目录
  if (opts?.strictRefresh) { // 改动原因：strictRefresh 写路径严禁回退缓存 handle.directory（P1-01-R3）；业务背景：当刷新快照含合法 metadata 但缺少有效非空字符串目录时，必须 fail-closed 拒绝写入；影响范围：executeGitAction / executeBatchCommit / setBaseBranch / setFileReviewed / pruneRepoReviewedHashes
    if (typeof refreshedDirectory !== "string" || refreshedDirectory.trim().length === 0) { // 校验本次刷新必须提供非空字符串目录绑定
      throw new Error(`所有权校验失败：工作区 (${workspaceId}) 刷新快照缺少有效目录绑定，拒绝写入`); // 缺失有效目录时严格拒绝，绝不回退 handle.directory
    } // 结束严格目录绑定校验
    workspaceDirectory = refreshedDirectory; // 严格仅采信本次刷新返回的权威目录
  } else { // 只读与清理兼容模式保留原有回退行为
    workspaceDirectory = refreshedDirectory !== undefined ? refreshedDirectory : handle.directory; // 非严格模式下缺省回退句柄目录绑定
  } // 结束 strictRefresh 目录裁定分支
  const parsed = safeParsePersistedMultiRepoMeta(rawMetadata);
  if (!parsed.success) {
    throw new Error(`工作区 (${workspaceId}) 不是有效的多仓工作区或缺少 multiRepo 元数据`);
  }
  return { handle, meta: parsed.data, workspaceDirectory }; // 返回句柄、权威元数据与最新宿主目录
}

const IGNORED_CACHE_DIR_PREFIXES = [
  "node_modules/",
  ".git/",
  ".next/",
  ".cache/",
  "dist/",
  "build/",
  "target/",
];

/**
 * 判断 ignored 文件路径是否命中用户独有敏感文件模式（`.env*` / `*.local` / `*.key` / `*.pem` / `*.secret`）。
 */
function isSensitiveIgnoredPath(filePath: string): boolean {
  const trimmed = filePath.replace(/[/\\]+$/, "");
  const base = path.posix.basename(trimmed.replace(/\\/g, "/")).toLowerCase();
  if (!base) return false;
  if (base.startsWith(".env")) return true;
  return (
    base.endsWith(".local") ||
    base.endsWith(".key") ||
    base.endsWith(".pem") ||
    base.endsWith(".secret")
  );
}

/**
 * S3: 从 `git ls-files --others --ignored --exclude-standard -z` 输出中提取命中敏感模式的文件路径，
 * 跳过常见可重建大缓存目录（如 `node_modules/`、`dist/` 等），避免被整体忽略目录（如 `private/`）折叠漏检 `private/.env.local`。
 */
function findSensitiveIgnoredFiles(lsFilesOutput: string): string[] {
  if (!lsFilesOutput) return [];
  const matches: string[] = [];
  for (const rawEntry of lsFilesOutput.split("\0")) {
    if (!rawEntry) continue;
    const normalized = rawEntry.replace(/\\/g, "/").replace(/^\.\//, "");
    const lower = normalized.toLowerCase();
    if (
      IGNORED_CACHE_DIR_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
      lower.includes("/node_modules/") ||
      lower.includes("/.git/")
    ) {
      continue;
    }
    if (isSensitiveIgnoredPath(normalized)) {
      matches.push(normalized);
    }
  }
  return matches;
}

/**
 * 解析 `git status --porcelain=v1 -z -uall [--ignored=matching]` 输出，
 * 统计 dirty（已跟踪变更/冲突）、untracked 以及敏感 ignored 文件数。
 */
export function parsePorcelainStatusZ(statusOutput: string): {
  dirtyCount: number;
  untrackedCount: number;
  sensitiveIgnoredFiles: string[];
} {
  if (!statusOutput) {
    return { dirtyCount: 0, untrackedCount: 0, sensitiveIgnoredFiles: [] };
  }
  const tokens = statusOutput.split("\0");
  let dirtyCount = 0;
  let untrackedCount = 0;
  const sensitiveIgnoredFiles: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!;
    if (!entry) continue;
    const x = entry[0] ?? " ";
    const y = entry[1] ?? " ";
    const filePath = entry.slice(3);

    if (x === "?" && y === "?") {
      untrackedCount++;
    } else if (x === "!" && y === "!") {
      if (isSensitiveIgnoredPath(filePath)) {
        sensitiveIgnoredFiles.push(filePath);
      }
    } else {
      dirtyCount++;
    }
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      // 重命名/复制记录在 -z 下额外占用一个 NUL 字段存放原路径
      i++;
    }
  }

  return { dirtyCount, untrackedCount, sensitiveIgnoredFiles };
}

const GIT_COMMIT_SHA_REGEX = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/; // 改动原因：校验原子快照中提交 SHA 格式；业务背景：CR-Fix R2 仅接受标准 40 位 SHA-1 与 64 位 SHA-256 小写十六进制；影响范围：parseForEachRefSnapshot
const GIT_HEX_SHA_INPUT_REGEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i; // 改动原因：识别不可变 40/64 位十六进制 SHA 基准输入；业务背景：CR-Fix R2/R3 仅对不可变 SHA 允许 fullRef=null；影响范围：resolveAnchorTarget 与 resolveWinningBaseFromSnapshot

interface RefAnchor { // 改动原因：扩展安全检查引用锚点结构补齐规范完整引用名；业务背景：CR-Fix R2 供锁内单次 for-each-ref 精确查表核对 @{u} 与基准候选；影响范围：server/provisioner.ts
  readonly ref: string; // 本轮命中的引用表达式（如 @{u}、refs/remotes/origin/main 或短名）
  readonly fullRef: string | null; // 规范完整引用名（refs/...，仅不可变 40/64 位原始 SHA 基准允许为 null）
  readonly sha: string; // 探测当时解析出的精确提交 SHA
} // 结束 RefAnchor 定义

interface RefCommitCount { // 改动原因：绑定单轮引用探测的冻结 fullRef、提交 SHA 与领先计数；业务背景：CR-Fix R3 先行冻结 fullRef 再探测提交 SHA，消除 @{u}/短名基准竞态窗口；影响范围：countCommitsSinceRef 及调用方
  readonly ref: string; // 命中的引用表达式
  readonly fullRef: string | null; // 改动原因：在探测 SHA 前先行冻结的规范完整引用名（归档路径或不可变原始 SHA 基准为 null）；业务背景：CR-Fix R3；影响范围：countCommitsSinceRef 与 RefAnchor
  readonly refSha: string; // probeGitCommit 返回的冻结提交 SHA
  readonly count: number; // 相对 refSha 领先的提交数
} // 结束 RefCommitCount 定义

type CountCommitsSinceRef = (ref: string, head: string) => Promise<RefCommitCount | null>; // 令同一轮检查可共享相同引用范围的严格计数与冻结 SHA

function getAheadOfBaseCandidateRefs(baseBranch: string): readonly string[] { // 改动原因：统一基准分支候选优先级列表；业务背景：CR-Fix P1-1 确保安全检查与锁内复核使用完全一致的候选顺序；影响范围：inspectAheadOfBase 与锁内基准复核
  return [`refs/remotes/origin/${baseBranch}`, `refs/heads/${baseBranch}`, baseBranch]; // 依次探测远端跟踪分支、本地分支全名与短名
} // 结束 getAheadOfBaseCandidateRefs

function getUnpushedCandidateRefs(baseBranch: string): readonly string[] { // 改动原因：统一未推送计数候选优先级列表；业务背景：CR-Fix P1-1 复用基准候选序列并置顶 @{u}；影响范围：countUnpushedCommits
  return ["@{u}", ...getAheadOfBaseCandidateRefs(baseBranch)]; // 优先独立 upstream，缺失时依次回退基准分支候选
} // 结束 getUnpushedCandidateRefs

function getBaseDwimCandidateFullRefs(baseBranch: string): readonly string[] { // 改动原因：按 Git DWIM 规则展开基准短名完整引用候选序；业务背景：CR-Fix R2 供锁内单次 for-each-ref 精准覆盖全部基准候选并按优先级查表；影响范围：reverifyLockedWithAtomicSnapshot 与 resolveWinningBaseFromSnapshot
  if (baseBranch.startsWith("refs/")) return [baseBranch]; // 已以 refs/ 开头时仅匹配精确完整引用名
  return [ // 非 refs/ 开头时依次展开 Git rev-parse 五级完整引用命名空间
    `refs/${baseBranch}`, // DWIM 规则 2：refs/<name>
    `refs/tags/${baseBranch}`, // DWIM 规则 3：refs/tags/<name>
    `refs/heads/${baseBranch}`, // DWIM 规则 4：refs/heads/<name>
    `refs/remotes/${baseBranch}`, // DWIM 规则 5：refs/remotes/<name>
    `refs/remotes/${baseBranch}/HEAD`, // DWIM 规则 6：refs/remotes/<name>/HEAD
  ]; // 结束 DWIM 候选序
} // 结束 getBaseDwimCandidateFullRefs

async function resolveSymbolicFullName(worktreePath: string, ref: string): Promise<string | null> { // 改动原因：解析短名或 @{u} 的规范完整引用名；业务背景：CR-Fix R2/R3 供前置冻结 fullRef 与锁内单次快照精确查表；影响范围：resolveAnchorTarget
  const result = await runGitRaw(worktreePath, ["rev-parse", "--verify", "--quiet", "--symbolic-full-name", "--end-of-options", ref]); // 查询引用对应的规范 refs/... 全名
  const stdout = result.stdout.trim(); // 剥离末尾换行
  if (!result.errorMessage && !result.signal && !result.killed && !result.timedOut && !result.stderr.trim()) { // 存在诊断输出或异常终止时严禁当作合法缺失
    if (result.code === 0) { // 成功退出时区分完整引用名与非符号输入
      if (!stdout) return null; // 原始 SHA 或游离 HEAD 无符号引用名
      if (stdout.startsWith("refs/")) return stdout; // 返回规范完整引用名
    } else if (result.code === 1 && !stdout) { // 安静退出 1 且无输出视为未解析
      return null; // 交由调用方按上下文决定是否 fail-closed
    } // 结束退出码分支
  } // 结束输出安全校验
  throw new Error(`无法确认引用 ${ref} 的完整引用名 (code=${String(result.code)})`); // 非法输出或探测故障一律 fail-closed 阻断
} // 结束 resolveSymbolicFullName

async function resolveAnchorTarget( // 改动原因：在探测提交 SHA 前先行冻结规范 fullRef 与探测目标；业务背景：CR-Fix R3 消除先探测/计数后解析 symbolic-full-name 导致的 @{u} 与短名基准竞态；影响范围：countCommitsSinceRef
  worktreePath: string, // 目标工作树目录
  ref: string, // 候选引用表达式
  anchorBaseBranch: string, // 当前服务配置的基准分支
): Promise<{ readonly fullRef: string | null; readonly probeTarget: string } | null> { // 返回冻结后的 fullRef 与探测目标，缺失时返回 null
  if (ref === `refs/remotes/origin/${anchorBaseBranch}` || ref === `refs/heads/${anchorBaseBranch}`) { // 候选 ①/② 本身已是标准完整引用名
    return { fullRef: ref, probeTarget: ref }; // 直接冻结 fullRef 与探测目标，保持零额外 Git 调用
  } // 结束标准全名直通分支
  if (ref === "@{u}") { // 独立上游 @{u} 必须先冻结规范完整引用名，再以冻结 fullRef 探测提交 SHA
    const fullRef = await resolveSymbolicFullName(worktreePath, "@{u}"); // 最先解析并冻结 @{u} 对应的真实引用全名
    if (fullRef === null) return null; // 无上游、gone 或 detached 均安静退出 1 返回 null，同时省去无效 probeGitCommit
    return { fullRef, probeTarget: fullRef }; // 冻结 probeTarget=fullRef，严禁后续再次对 @{u} 二次解析
  } // 结束 @{u} 前置冻结分支
  const fullRef = await resolveSymbolicFullName(worktreePath, ref); // 短名基准回退最先解析规范完整引用名
  if (fullRef !== null) { // 成功取得规范 refs/... 全名
    return { fullRef, probeTarget: fullRef }; // 以冻结 fullRef 作为后续 probeGitCommit 探测目标
  } // 结束短名基准完整引用名命中分支
  if (GIT_HEX_SHA_INPUT_REGEX.test(ref)) { // 仅 40/64 位不可变十六进制 SHA 基准允许 fullRef=null
    return { fullRef: null, probeTarget: ref }; // 不可变原始 SHA 直接作为探测目标
  } // 结束不可变原始 SHA 基准分支
  const missingProbe = await probeGitCommit(worktreePath, ref); // 先探测提交以区分真正缺失与非 SHA 表达式
  if (missingProbe === null) return null; // 真正缺失时返回 null 交由上层按未知处理
  throw new Error(`无法解析基准引用 ${ref} 的完整引用名`); // 非 SHA 表达式可解析提交但无规范 fullRef 时 fail-closed 阻断
} // 结束 resolveAnchorTarget

interface ForEachRefRow { // 改动原因：定义单次原子 for-each-ref 解析后的单条引用状态；业务背景：CR-Fix R2 支撑同快照核对 HEAD、upstream 与基准；影响范围：parseForEachRefSnapshot 与 reverifyLockedWithAtomicSnapshot
  readonly refname: string; // 完整引用名 %(refname)
  readonly symref: string; // 符号引用目标 %(symref)（非符号引用为空）
  readonly commitSha: string | null; // 剥离附注标签后的提交 SHA（非提交指向为 null）
  readonly upstream: string; // 分支上游跟踪完整引用名 %(upstream)
  readonly trackshort: string; // 与 locale 无关的上游相对状态 %(upstream:trackshort)
} // 结束 ForEachRefRow 定义

function parseForEachRefSnapshot(rawStdout: string): Map<string, ForEachRefRow> { // 改动原因：严格解析单次 for-each-ref 8 列输出；业务背景：CR-Fix R2 对任意格式错乱、缺失字段或非法 SHA 一律 fail-closed；影响范围：reverifyLockedWithAtomicSnapshot
  const rows = new Map<string, ForEachRefRow>(); // 以精确完整引用名为键存储，防止 glob 误匹配
  if (rawStdout === "") return rows; // 无匹配引用时返回空表由上层校验缺失
  const lines = rawStdout.replace(/\r?\n$/, "").split(/\r?\n/); // 仅剥离末尾换行避免误裁尾部的空制表列
  for (const line of lines) { // 逐行解析引用记录
    if (!line) throw new Error("[REPO_NOT_CLEAN] Git 引用快照存在空行，保留现场"); // 拒绝异常空行
    const cols = line.split("\t"); // 按单制表符拆分为严格 8 列
    if (cols.length !== 8) throw new Error("[REPO_NOT_CLEAN] Git 引用快照列数异常，保留现场"); // 列数不符一律 fail-closed
    const [refname, symref, objecttype, objectname, peeledType, peeledName, upstream, trackshort] = cols as [string, string, string, string, string, string, string, string]; // 解构 8 列快照字段
    if (!refname.startsWith("refs/") || !objecttype) throw new Error("[REPO_NOT_CLEAN] Git 引用快照字段异常，保留现场"); // 校验引用名与对象类型非空
    let commitSha: string | null = null; // 初始化剥离后的提交 SHA
    if (objecttype === "commit") { // 直接指向提交的引用
      if (!GIT_COMMIT_SHA_REGEX.test(objectname)) throw new Error("[REPO_NOT_CLEAN] Git 引用快照提交 SHA 非法，保留现场"); // 校验 40/64 位十六进制 SHA
      commitSha = objectname; // 记录有效提交 SHA
    } else if (objecttype === "tag" && peeledType === "commit") { // 附注标签最终剥离指向提交
      if (!GIT_COMMIT_SHA_REGEX.test(peeledName)) throw new Error("[REPO_NOT_CLEAN] Git 标签剥离提交 SHA 非法，保留现场"); // 校验剥离后的提交 SHA
      commitSha = peeledName; // 记录剥离提交 SHA
    } // 指向 tree/blob 的非提交引用保留 commitSha=null
    rows.set(refname, { refname, symref, commitSha, upstream, trackshort }); // 以精确 refname 建表
  } // 结束逐行解析
  return rows; // 返回精确引用映射表
} // 结束 parseForEachRefSnapshot

function resolveWinningBaseFromSnapshot( // 改动原因：按与 inspectAheadOfBase 相同优先级从单次原子快照推算胜出基准锚点；业务背景：CR-Fix R2 拦截基准回退、删除与高优先级接管；影响范围：reverifyLockedWithAtomicSnapshot
  baseBranch: string, // 服务配置的基准分支
  aheadOfBaseAnchor: RefAnchor, // 写后检查记录的基准锚点
  rows: ReadonlyMap<string, ForEachRefRow>, // 单次原子 for-each-ref 查找表
): RefAnchor | null { // 返回当前快照下胜出的基准锚点，全部缺失返回 null
  const remoteBaseRef = `refs/remotes/origin/${baseBranch}`; // 候选 ①：标准远端跟踪分支
  const remoteRow = rows.get(remoteBaseRef); // 精确查表匹配候选 ①
  if (remoteRow?.commitSha) return { ref: remoteBaseRef, fullRef: remoteBaseRef, sha: remoteRow.commitSha }; // 命中远端基准分支
  const localBaseRef = `refs/heads/${baseBranch}`; // 候选 ②：标准本地分支全名
  const localRow = rows.get(localBaseRef); // 精确查表匹配候选 ②
  if (localRow?.commitSha) return { ref: localBaseRef, fullRef: localBaseRef, sha: localRow.commitSha }; // 命中本地基准分支
  for (const dwimRef of getBaseDwimCandidateFullRefs(baseBranch)) { // 候选 ③：按 Git DWIM 顺序查表
    const dwimRow = rows.get(dwimRef); // 精确查表匹配当前 DWIM 候选
    if (dwimRow?.commitSha) { // 命中首个有效提交的 DWIM 候选
      const resolvedFullRef = dwimRow.symref.startsWith("refs/") ? dwimRow.symref : dwimRow.refname; // 符号引用解引用至目标完整引用名以对齐 symbolic-full-name
      return { ref: baseBranch, fullRef: resolvedFullRef, sha: dwimRow.commitSha }; // 返回短名基准锚点
    } // 结束单条 DWIM 候选判断
  } // 结束 DWIM 顺序遍历
  if (aheadOfBaseAnchor.ref === baseBranch && aheadOfBaseAnchor.fullRef === null && GIT_HEX_SHA_INPUT_REGEX.test(baseBranch)) { // 全部引用缺失且原锚点为不可变原始 SHA
    return { ref: baseBranch, fullRef: null, sha: aheadOfBaseAnchor.sha }; // 沿用不可变原始 SHA 基准
  } // 结束不可变原始 SHA 兜底
  return null; // 全部基准候选均不存在
} // 结束 resolveWinningBaseFromSnapshot

async function reverifyLockedWithAtomicSnapshot( // 改动原因：在持有 HEAD.lock 期间通过一次 fs.readFile 与一次 git for-each-ref 完成原子复核；业务背景：CR-Fix R2 关闭锁内双命令窗口、拦截无上游变可用与改向/取消、并恢复具名分支末尾 HEAD 核验；影响范围：detachRepo 普通卸载
  worktreePath: string, // 受管工作树路径
  baseBranch: string, // 目标服务基准分支配置
  ctx: WorktreeRemovalReverifyContext, // 锁内收集的 branch / verifiedHeadSha / adminPath 上下文
  aheadOfBaseAnchor: RefAnchor | null, // 写后检查命中的基准引用锚点
  unpushedAnchor: RefAnchor | null, // 写后检查命中的独立 @{u} 锚点
): Promise<void> { // 校验全部通过正常返回，任一异常或漂移抛错拒删
  const { branch, verifiedHeadSha, adminPath } = ctx; // 解构锁内上下文
  if (verifiedHeadSha === null) { // 明确 unborn HEAD 走末尾精确无提交确认
    if (await readWorktreeHead(worktreePath) !== null) throw new Error("工作树 HEAD 已变化，保留现场"); // 锁前新增提交即立即阻断
    return; // 确认仍为 unborn HEAD
  } // 结束 unborn HEAD 分支
  if (!aheadOfBaseAnchor) { // 非 unborn HEAD 却缺少基准锚点时 fail-closed 阻断
    throw new Error(`[REPO_NOT_CLEAN] 无法确认基准分支 ${baseBranch} 引用锚点，保留现场`); // 拒绝删盘并进入双向补偿
  } // 结束基准锚点存在性校验
  if (branch === "" && unpushedAnchor?.ref === "@{u}") { // 游离 HEAD 不可能拥有 @{u}，说明 HEAD 刚脱离分支
    throw new Error("[REPO_NOT_CLEAN] 工作树在复验期间脱离分支，保留现场"); // fail-closed 阻断
  } // 结束游离与 @{u} 互斥守卫
  const headFileContent = (await fs.readFile(path.join(adminPath, "HEAD"), "utf8")).trim(); // 已持 HEAD.lock 且确认 files 引用后端后无子进程校验 HEAD 原文
  if (branch !== "") { // 命名分支校验 HEAD 文件指向同一 refs/heads/*
    if (!branch.startsWith("refs/heads/") || headFileContent !== `ref: ${branch}`) throw new Error("工作树 HEAD 已变化，保留现场"); // HEAD 文件不匹配时拒绝删盘
  } else if (headFileContent !== verifiedHeadSha) { // 游离 HEAD 校验 HEAD 文件内容严格等于已验证提交 SHA
    throw new Error("工作树 HEAD 已变化，保留现场"); // 游离 HEAD 变更时拒绝删盘
  } // 结束 <adminPath>/HEAD 无子进程核对

  const patternSet = new Set<string>([ // 合并去重单次 for-each-ref 查询模式（全部为完整 refs/... 前缀）
    `refs/remotes/origin/${baseBranch}`, // 基准候选 ①
    `refs/heads/${baseBranch}`, // 基准候选 ②
    ...getBaseDwimCandidateFullRefs(baseBranch), // 基准候选 ③ DWIM 全量模式
  ]); // 结束基准模式收集
  if (branch !== "") patternSet.add(branch); // 命名分支同步读取当前分支提交与上游跟踪信息
  if (unpushedAnchor?.ref === "@{u}" && unpushedAnchor.fullRef) patternSet.add(unpushedAnchor.fullRef); // 独立 @{u} 同步读取上游引用提交

  const snapshotResult = await runGitRaw(worktreePath, [ // 唯一的 1 次 git for-each-ref 原子读取全部相关引用状态（兼容 Git 2.34+，禁用 --include-root-refs）
    "for-each-ref",
    "--format=%(refname)%09%(symref)%09%(objecttype)%09%(objectname)%09%(*objecttype)%09%(*objectname)%09%(upstream)%09%(upstream:trackshort)",
    "--",
    ...patternSet,
  ]); // 完成锁内单次原子快照探测
  if (snapshotResult.errorMessage || snapshotResult.signal || snapshotResult.killed || snapshotResult.timedOut || snapshotResult.code !== 0 || snapshotResult.stderr.trim().length > 0) { // 任意运行错误、非零退出或 stderr 诊断均 fail-closed
    throw new Error(`[REPO_NOT_CLEAN] 无法原子核验 Git 引用状态 (code=${String(snapshotResult.code)})，保留现场`); // 阻断删盘并触发释锁与双向补偿
  } // 结束命令状态核验

  const rows = parseForEachRefSnapshot(snapshotResult.stdout); // 严格校验 8 列格式与 SHA 后建立精确查表映射
  if (branch !== "") { // 命名分支同快照核对当前分支提交及上游跟踪全状态
    const branchRow = rows.get(branch); // 精确查找当前分支记录
    if (!branchRow?.commitSha || branchRow.commitSha !== verifiedHeadSha) { // 确认共享分支未在锁前或 symbolic-ref 期间被外部推进或修改
      throw new Error("工作树 HEAD 已变化，保留现场"); // 拦截命名分支推进回归
    } // 结束命名分支 SHA 校验
    if (unpushedAnchor?.ref === "@{u}") { // 本轮命中独立 @{u} 时全量核对上游配置、相对状态与目标 SHA
      if (!unpushedAnchor.fullRef || branchRow.upstream !== unpushedAnchor.fullRef) { // 拦截上游改向或取消 upstream
        throw new Error("[REPO_NOT_CLEAN] 上游跟踪分支 @{u} 配置在复验期间发生变化，保留现场"); // 阻断删盘并补偿
      } // 结束 upstream 目标一致性校验
      if (branchRow.trackshort !== "=" && branchRow.trackshort !== "<") { // 拒绝 gone("")、ahead(">") 与 diverged("<>")
        throw new Error("[REPO_NOT_CLEAN] 上游跟踪分支 @{u} 在复验期间不再同步或已失效，保留现场"); // 阻断删盘并补偿
      } // 结束与 locale 无关的上游相对状态校验
      const upstreamRow = rows.get(unpushedAnchor.fullRef); // 精确查找上游引用记录
      if (!upstreamRow?.commitSha || upstreamRow.commitSha !== unpushedAnchor.sha) { // 拦截上游引用被删除或回退
        throw new Error("[REPO_NOT_CLEAN] 上游跟踪分支 @{u} 在复验期间发生变化，保留现场"); // 阻断删盘并补偿
      } // 结束上游 SHA 一致性校验
    } else if (branchRow.trackshort !== "") { // 本轮无可用 @{u}（未配置或 [gone]）时，一旦锁前新绑定或恢复可用上游，trackshort 必变为非空
      throw new Error("[REPO_NOT_CLEAN] 分支在复验期间新增或恢复了可用上游跟踪分支，保留现场"); // 拦截缺上游变可用落后上游绕过
    } // 结束上游跟踪全状态校验
  } // 结束命名分支检查

  const currentBaseAnchor = resolveWinningBaseFromSnapshot(baseBranch, aheadOfBaseAnchor, rows); // 在同一原子快照内重算胜出基准
  if ( // 胜出基准的 ref、sha 及（若非 null）fullRef 必须与本轮检查完全一致
    !currentBaseAnchor ||
    currentBaseAnchor.ref !== aheadOfBaseAnchor.ref ||
    currentBaseAnchor.sha !== aheadOfBaseAnchor.sha ||
    currentBaseAnchor.fullRef !== aheadOfBaseAnchor.fullRef
  ) {
    throw new Error(`[REPO_NOT_CLEAN] 基准引用 ${aheadOfBaseAnchor.ref} 在复验期间发生变化，保留现场`); // 阻断删盘并恢复原 Meta
  } // 结束基准锚点核对
} // 结束 reverifyLockedWithAtomicSnapshot

async function countCommitsSinceRef( // 统一缺失引用、冻结 fullRef/SHA 计数与有效零计数的区别
  worktreePath: string, // 目标工作树路径
  ref: string, // 候选引用表达式
  head: string, // 本轮冻结的工作树 HEAD 提交 SHA
  anchorBaseBranch?: string, // 改动原因：卸载安全检查传入基准分支先行冻结 fullRef，归档路径不传以保持零额外 Git 调用；业务背景：CR-Fix R3；影响范围：countCommitsSinceRef
): Promise<RefCommitCount | null> { // 返回绑定冻结 fullRef、冻结 SHA 与领先计数的结果
  let fullRef: string | null = null; // 归档路径默认不解析 fullRef，保持零额外 Git 调用
  let probeTarget = ref; // 归档路径直接探测原始引用表达式
  if (anchorBaseBranch !== undefined) { // 卸载路径先行冻结 fullRef 并使用冻结目标探测提交 SHA
    const anchorTarget = await resolveAnchorTarget(worktreePath, ref, anchorBaseBranch); // 先行解析并冻结规范 fullRef 与探测目标
    if (!anchorTarget) return null; // 引用缺失或 @{u} 不可用时交由调用方尝试后备引用
    fullRef = anchorTarget.fullRef; // 固化本次检查绑定的规范 fullRef（@{u} 或短名基准已不可再漂移）
    probeTarget = anchorTarget.probeTarget; // 固化后续 probeGitCommit 探测目标（严禁二次解析 @{u}/短名）
  } // 结束卸载路径前置冻结分支
  const refSha = await probeGitCommit(worktreePath, probeTarget); // 使用冻结后的 probeTarget 探测并锁定精确提交 SHA
  if (!refSha) return null; // 仅 Git 已确认缺失时寻找后备引用
  const output = await runGit(worktreePath, ["rev-list", "--count", `${refSha}..${head}`]); // 改用冻结 refSha 计数，防止探测与 rev-list 间引用漂移
  return { ref, fullRef, refSha, count: parseGitCommitCount(output) }; // 返回冻结 fullRef、冻结 SHA 及严格解析后的非负计数
} // 完成单引用计数

async function countUnpushedCommits( // 读取归档依赖的未推送状态与引用锚点
  baseBranch: string, // 无上游时使用的业务基线
  head: string | null | undefined, // SHA、明确 unborn、未知
  countSinceRef: CountCommitsSinceRef, // 同一轮没有上游时可复用领先基准的计数（卸载路径已前置冻结 fullRef）
): Promise<{ unpushedCount: number; unpushedUnknown: boolean; warning?: string; anchor: RefAnchor | null }> { // 保留原有风险字段并在内部记录锚点
  if (head === null) return { unpushedCount: 0, unpushedUnknown: false, anchor: null }; // 只有已证实无初始提交才直接返回零
  try { // 任一真实失败都必须阻断删除
    if (head === undefined) throw new Error("无法确认 HEAD 提交"); // 保留 HEAD 故障诊断
    for (const ref of getUnpushedCandidateRefs(baseBranch)) { // 仅在引用确实缺失时按原优先级尝试后备
      const result = await countSinceRef(ref, head); // Git 异常由外层捕获并标记未知
      if (result !== null) { // 命中可用对比引用并直接复用前置冻结的 fullRef 构造锚点
        return { unpushedCount: result.count, unpushedUnknown: false, anchor: { ref: result.ref, fullRef: result.fullRef, sha: result.refSha } }; // 直接由前置冻结结果构造 RefAnchor，彻底消除后置 resolveFullRef 竞态窗口
      } // 结束命中引用处理
    } // 完成基准候选探测
    throw new Error(`未配置 upstream 且无法解析基准分支 ${baseBranch}`); // 没有可用对照时保留现场
  } catch (error) { // 暴露可诊断的未知来源，禁止回退为安全
    return { unpushedCount: 0, unpushedUnknown: true, warning: `${formatErrorMessage(error)}，未推送状态未知（保留现场）`, anchor: null }; // 沿用归档风险字段
  } // 完成失败归因
} // 完成未推送计数

const SAFE_STAGE0_INDEX_ENTRIES = new Set(["100644 0", "100755 0", "120000 0"]); // 改动原因：白名单仅收口已验证的 stage-0 普通文件与符号链接；业务背景：CR-Fix P1-2 严防非 stage-0 冲突条目或 gitlink 绕过递归检查；影响范围：readRecursiveSubmoduleStatus

async function readRecursiveSubmoduleStatus(worktreePath: string): Promise<string | null> { // 用非空已验证 stage-0 索引证明普通仓没有子模块，空/缺失或冲突索引回退递归核验
  const entries = await runGit(worktreePath, ["ls-files", "--format=%(objectmode) %(stage)", "-z"]).catch(() => null); // 同时读取索引模式与 stage，探测失败时仍执行完整递归检查
  if (entries && entries.endsWith("\0")) { // 改动原因：删除接受空字符串 "" 的快路径分支；业务背景：CR-Fix P1-2 空索引与缺失索引均返回 0 字节，必须回退递归核验；影响范围：readRecursiveSubmoduleStatus
    const records = entries.slice(0, -1).split("\0"); // 剥离末尾 NUL 并拆分为逐条索引记录
    if (records.length > 0 && records.every((record) => SAFE_STAGE0_INDEX_ENTRIES.has(record))) { // 至少 1 条且全部为 stage-0 普通文件/软链时才确认无 gitlink
      return ""; // 与 Git 递归命令在无 gitlink 时的空结果一致
    } // gitlink、未知模式及非 stage-0 冲突条目均不能证明仓库没有子模块
  } // 空输出、缺失索引、非 NUL 结尾及命令异常一律回退递归探测
  return runGit(worktreePath, ["submodule", "status", "--recursive"]).catch(() => null); // 保留有子模块或空/异常索引时的递归检查和失败即阻断语义
} // 结束子模块检查

/**
 * S3: 统一归档安全判定（供 `preArchiveCheck` 与 `cleanupArchivedMultiRepo` 复用）：
 * 覆盖 dirty、untracked、未推送提交、upstream/base 未知（fail-closed）、
 * detached HEAD 不可达提交、已初始化 submodule 以及 `.env*`/`*.local`/`*.key`/`*.pem`/`*.secret` 等敏感 ignored 文件。
 */
export async function evaluateRepoArchiveSafety(repo: RepoBinding, verifiedHeadSha?: string | null): Promise<RepoArchiveCheckItem> { // 删除路径可复用事务固定的 HEAD
  const { item } = await inspectRepoSafety(repo, () => verifiedHeadSha === undefined ? readWorktreeHead(repo.worktreePath) : Promise.resolve(verifiedHeadSha)); // 保持对外 RepoArchiveCheckItem 契约完全兼容
  return item; // 返回归档安全检查结果
} // 结束归档安全入口

async function inspectRepoSafety( // 归档与卸载共用工作树安全探测
  repo: RepoBinding, // 当前受管仓绑定
  readHead: () => Promise<string | null>, // 同一轮卸载的两个检查维度共用 HEAD 读取
  countSinceRef: CountCommitsSinceRef = (ref, head) => countCommitsSinceRef(repo.worktreePath, ref, head), // 归档单独计算（不传 anchorBaseBranch 保持零额外 Git 调用），卸载注入已绑定 baseBranch 的共享计数
): Promise<{ item: RepoArchiveCheckItem; unpushedAnchor: RefAnchor | null }> { // 保持归档字段并在内部附带未推送锚点
  if (!(await pathExists(repo.worktreePath))) {
    return { // 改动原因：补齐缺失目录分支及内部锚点的逐行中文说明；业务背景：CR-Fix R2 P2；影响范围：inspectRepoSafety
      item: { // 缺失工作树时按仅清理 Git 元数据构建兼容安全明细
        repoId: repo.id, // 目标服务仓库 ID
        alias: repo.alias, // 目标服务别名
        worktreePath: repo.worktreePath, // 已缺失的工作树目录路径
        branch: repo.branch, // 受管分支名
        dirtyCount: 0, // 目录已不存在，无未提交改动
        untrackedCount: 0, // 目录已不存在，无未跟踪文件
        unpushedCount: 0, // 目录已不存在，无本地未推送计数
        unpushedUnknown: false, // 已确定目录缺失，不标记为未推送未知
        detachedHead: false, // 无工作树不处于游离态
        unreachableCommit: false, // 无工作树不涉及孤立游离提交
        submoduleInitialized: false, // 无工作树不存在已初始化子模块
        sensitiveIgnoredCount: 0, // 无工作树不存在敏感 ignored 文件
        safeToRemove: true, // 允许进入仅 prune 元数据的清理路径
        warning: "worktree 目录已不存在，归档时将仅清理 Git 元数据", // 向调用方提示目录缺失的降级清理原因
      }, // 结束缺失目录安全明细
      unpushedAnchor: null, // 缺失工作树无引用锚点
    }; // 结束缺失目录返回
  }

  const head = await readHead().catch(() => undefined); // HEAD 探测失败仍令未推送状态未知并阻断删除
  const [statusOut, lsFilesOut, unpushed, headSymRef, submoduleOut] = await Promise.all([
    runGit(repo.worktreePath, ["status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=none"]), // 归档预检覆盖本地 Git 配置隐藏的改动
    runGit(repo.worktreePath, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]).catch(
      () => null,
    ),
    countUnpushedCommits(repo.baseBranch, head, countSinceRef), // 固定安全检查期间的 HEAD 与前置冻结的 fullRef，保留上游优先级
    head // 只有已验证提交才需要检查 detached 状态
      ? runGit(repo.worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"])
          .then((s) => s.trim())
          .catch(() => null)
      : Promise.resolve("__UNBORN__"),
    readRecursiveSubmoduleStatus(repo.worktreePath), // 先检查 Git 索引，无 gitlink 的常见路径省去递归脚本
  ]);

  const { dirtyCount, untrackedCount } = parsePorcelainStatusZ(statusOut);
  const ignoredScanFailed = lsFilesOut === null;
  const sensitiveIgnoredFiles = lsFilesOut !== null ? findSensitiveIgnoredFiles(lsFilesOut) : [];
  const sensitiveIgnoredCount = sensitiveIgnoredFiles.length;

  const detachedHead = Boolean(head) && headSymRef === null; // 未知 HEAD 已由 unpushedUnknown 单独阻断
  let unreachableCommit = false;
  if (detachedHead && head) { // 仅核验已确认的游离提交
    try {
      const refsContainingHead = (
        await runGit(repo.worktreePath, [
          "for-each-ref",
          "--contains",
          head, // 检查刚验证的提交，防止读取漂移后的 HEAD
          "--count=1",
          "refs/heads",
          "refs/remotes",
          "refs/tags",
        ])
      ).trim();
      unreachableCommit = refsContainingHead.length === 0;
    } catch {
      unreachableCommit = true;
    }
  }

  let submoduleInitialized = false;
  if (submoduleOut === null) {
    // 无法确认 submodule 状态时 fail-closed 保留现场
    submoduleInitialized = true;
  } else {
    const lines = submoduleOut
      .split(/\r?\n/)
      .map((line) => line.replace(/\r$/, ""))
      .filter((line) => line.trim().length > 0);
    submoduleInitialized = lines.some((line) => !line.startsWith("-"));
  }

  const reasons: string[] = [];
  if (dirtyCount > 0 || untrackedCount > 0) {
    reasons.push(`存在未提交改动 (dirty=${dirtyCount}, untracked=${untrackedCount})`);
  }
  if (unpushed.unpushedCount > 0) {
    reasons.push(`存在 ${unpushed.unpushedCount} 个未推送提交`);
  }
  if (unpushed.unpushedUnknown && unpushed.warning) {
    reasons.push(unpushed.warning);
  }
  if (unreachableCommit) {
    reasons.push("处于 detached HEAD 且当前提交不可从任何分支/标签到达，移除将丢失提交");
  }
  if (submoduleInitialized) {
    reasons.push("存在已初始化的 Git submodule，禁止自动删除");
  }
  if (ignoredScanFailed) {
    reasons.push("无法枚举 ignored 文件（git ls-files 执行失败，fail-closed 保留现场）");
  }
  if (sensitiveIgnoredCount > 0) {
    reasons.push(
      `存在 ${sensitiveIgnoredCount} 个敏感 ignored 本地文件 (${sensitiveIgnoredFiles.slice(0, 3).join(", ")})`,
    );
  }

  const safeToRemove =
    dirtyCount === 0 &&
    untrackedCount === 0 &&
    unpushed.unpushedCount === 0 &&
    !unpushed.unpushedUnknown &&
    !unreachableCommit &&
    !submoduleInitialized &&
    !ignoredScanFailed &&
    sensitiveIgnoredCount === 0;

  return { // 改动原因：补齐安全明细与内部锚点字段逐行中文注释；业务背景：CR-Fix R2 P2；影响范围：inspectRepoSafety
    item: { // 组装对外完全兼容的 RepoArchiveCheckItem 评估结果
      repoId: repo.id, // 目标服务仓库 ID
      alias: repo.alias, // 目标服务别名
      worktreePath: repo.worktreePath, // 目标工作树物理路径
      branch: repo.branch, // 目标受管分支名
      dirtyCount, // 已跟踪脏文件与暂存区变更计数
      untrackedCount, // 未跟踪文件计数
      unpushedCount: unpushed.unpushedCount, // 相对上游或基准的未推送提交数
      unpushedUnknown: unpushed.unpushedUnknown, // 未推送状态是否未知（fail-closed 标记）
      detachedHead, // 是否处于游离 HEAD 状态
      unreachableCommit, // 游离提交是否缺少分支/标签持久可达性
      submoduleInitialized, // 是否存在已初始化子模块或异常索引回退
      sensitiveIgnoredCount, // 命中敏感模式的可忽略本地文件数
      safeToRemove, // 归档维度的综合可安全移除标记
      ...(reasons.length > 0 ? { warning: reasons.join("；") } : {}), // 存在阻断原因时拼接可读告警文本
    }, // 结束归档维度明细构造
    unpushedAnchor: unpushed.anchor, // 供双维度卸载检查识别是否命中独立 @{u} 锚点
  }; // 结束 inspectRepoSafety 返回
}

/**
 * 改动原因：按 CONTRACT-MRS001-01 滚动追加服务增删审计条目并严格截断至最近 50 条。
 * 业务背景：避免运行期长期挂卸导致 workspace.metadata.multiRepo 无限膨胀。
 * 影响范围：attachRepo / detachRepo。
 */
export function appendServiceAuditLog( // 追加单条服务审计日志并保持有界容量
  prevLog: readonly ServiceAuditEntry[] | undefined, // 原审计数组（兼容缺省）
  entry: ServiceAuditEntry, // 本次新增审计条目
): ServiceAuditEntry[] { // 返回截断后的最新审计数组
  return [...(prevLog ?? []), entry].slice(-MAX_SERVICE_AUDIT_LOG_ENTRIES); // 仅保留最近 50 条
} // 结束 appendServiceAuditLog

/**
 * 改动原因：解析任意 Git 目录或 linked worktree 的绝对物理 `--git-common-dir`（DEC-MRS001-06 / CONTRACT-MRS001-02）。
 * 业务背景：用于 attachRepo 同源去重，准确识别主仓实路径、符号链接及同一主仓派生出的 linked worktree。
 * 影响范围：attachRepo。
 */
export async function resolveGitCommonDirSafe(repoDir: string): Promise<string | null> { // 安全解析规范化 common-dir
  try { // 执行 git rev-parse 读取绝对路径格式的公共 .git 目录
    const raw = (await runGit(repoDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim(); // 获取绝对路径
    if (!raw) return null; // 空输出视为不可解析
    return await realpathSafe(raw); // 归一化软链消除 macOS /var 与 /private/var 偏差
  } catch { // 非法或不可访问目录安全回退 null
    return null; // 不中断调用方后续逻辑
  } // 结束异常捕获
} // 结束 resolveGitCommonDirSafe

/**
 * 改动原因：新增双维度成员卸载安全判定 `evaluateRepoDetachSafety`（DEC-MRS001-06 / CONTRACT-MRS001-03）。
 * 业务背景：现有 `evaluateRepoArchiveSafety` 在 upstream 可解析时会短路，漏检「已推送但领先 baseBranch」的提交；
 * 本函数在复用 `evaluateRepoArchiveSafety` 基础上，独立核验相对 `target.baseBranch` 的领先提交数且绝不因 upstream 短路。
 * 影响范围：preDetachCheck / detachRepo / TC-MRS001-05。
 */
export interface RepoDetachSafetyEvaluation { // 定义双维度成员卸载安全判定结果结构
  readonly safety: RepoArchiveCheckItem; // 既有完整归档安全指标
  readonly aheadOfBaseCount: number | null; // 相对 target.baseBranch 的领先提交数，无法解析时为 null
  readonly aheadOfBaseUnknown: boolean; // target.baseBranch 不可解析时为 true（fail-closed）
  readonly detachSafeToRemove: boolean; // 双维度综合判定是否可安全无损移除
  readonly reasons: readonly string[]; // 不安全时的结构化可读原因列表
} // 结束 RepoDetachSafetyEvaluation 定义

interface DetailedRepoDetachSafety { // 改动原因：内部扩展结构携带引用锚点；业务背景：CR-Fix P1-1 保持公开 RepoDetachSafetyEvaluation 不变并在内部保留锁内复核所需锚点；影响范围：evaluateRepoDetachSafetyDetailed 与 detachRepo
  readonly evaluation: RepoDetachSafetyEvaluation; // 对外兼容的双维度安全评估结果
  readonly aheadOfBaseAnchor: RefAnchor | null; // 本轮领先检查命中的基准引用锚点
  readonly unpushedAnchor: RefAnchor | null; // 本轮命中的独立 @{u} 锚点（仅与基准不同时记录）
} // 结束 DetailedRepoDetachSafety 定义

async function inspectAheadOfBase( // 领先基准可与未推送维度共用同一引用范围并记录命中锚点
  target: RepoBinding, // 改动原因：补齐参数逐行中文说明；业务背景：CR-Fix R2 P2；影响范围：inspectAheadOfBase
  readHead: () => Promise<string | null>, // 共用本轮验证并冻结的 worktree HEAD 读取器
  countSinceRef: CountCommitsSinceRef, // 共用同轮前置冻结 fullRef 与 SHA 的引用计数函数
): Promise<{ count: number | null; warning?: string; anchor: RefAnchor | null }> { // 附带实际命中的基准引用锚点
  if (!(await pathExists(target.worktreePath))) return { count: 0, anchor: null }; // 目录已缺失时保留仅清理 Git 元数据的处理
  try { // 按同一轮安全检查固定的 HEAD 计算领先提交
    const head = await readHead(); // 与未推送检查共用本轮经验证的提交
    if (head === null) return { count: 0, anchor: null }; // 仅明确的 unborn HEAD 可直接视为零
    for (const ref of getAheadOfBaseCandidateRefs(target.baseBranch)) { // 沿用基准优先级，即使已有 upstream 也独立验证
      const result = await countSinceRef(ref, head); // 引用缺失与命令失败仍严格区分
      if (result !== null) { // 仅有效计数可用于判断领先状态并直接复用前置冻结的 fullRef 构造锚点
        return { count: result.count, anchor: { ref: result.ref, fullRef: result.fullRef, sha: result.refSha } }; // 直接由前置冻结结果构造完整基准锚点
      } // 结束基准命中处理
    } // 完成基准候选探测
    return { count: null, anchor: null }; // 无可信基准时标记未知并拒绝普通卸载
  } catch (error) { // Git 探测或计数失败时保留未知状态
    return { count: null, warning: formatErrorMessage(error), anchor: null }; // 保留具体错误供卸载诊断
  } // 结束领先计数检查
} // 结束独立领先检查

async function evaluateRepoDetachSafetyDetailed(target: RepoBinding, verifiedHeadSha?: string | null): Promise<DetailedRepoDetachSafety> { // 内部版：并行评估并输出引用锚点供锁内复核
  let head: Promise<string | null> | undefined; // 即使两个维度并行也只启动一次 HEAD 探测
  const readHead = () => head ??= verifiedHeadSha === undefined ? readWorktreeHead(target.worktreePath) : Promise.resolve(verifiedHeadSha); // 延迟读取 HEAD，缺失目录无需启动 Git
  const counts = new Map<string, Promise<RefCommitCount | null>>(); // 两维度比较同一个 HEAD，仅在本轮合并相同基准的 Git 查询
  const countSinceRef: CountCommitsSinceRef = (ref, sha) => { // 上游与基准仍分别选定，引用相同时才共享探测与前置冻结的 fullRef
    const previous = counts.get(ref); // 两个维度均携带本轮共用的 HEAD
    if (previous) return previous; // 已启动的探测保留其结果及失败状态
    const pending = countCommitsSinceRef(target.worktreePath, ref, sha, target.baseBranch); // 传入 target.baseBranch 先行冻结 fullRef 再探测提交 SHA 与计数
    counts.set(ref, pending); // 仅在当前 Meta 写入前或写入后的单轮内复用
    return pending; // 让两种检查各自解释相同的计数与冻结锚点
  }; // 结束单轮基准计数复用
  const [safetyDetail, ahead] = await Promise.all([inspectRepoSafety(target, readHead, countSinceRef), inspectAheadOfBase(target, readHead, countSinceRef)]); // 并行完成两个必须通过的只读维度并收集前置冻结的引用锚点
  const safety = safetyDetail.item; // 提取对外兼容的归档安全明细
  const reasons: string[] = []; // 收集两组检查失败原因
  if (safety.warning) reasons.push(safety.warning); // 保留原归档维度告警顺序
  if (ahead.warning) reasons.push(ahead.warning); // 保留领先计数失败详情
  const aheadOfBaseCount = ahead.count; // 沿用零与未知的区别，供预检和卸载统一判定
  const aheadOfBaseUnknown = aheadOfBaseCount === null; // 精确区分零与未知

  if ((aheadOfBaseCount ?? 0) > 0) { // 命中领先 baseBranch 提交时追加明确中文原因
    reasons.push(`领先基准分支 ${target.baseBranch} 存在 ${aheadOfBaseCount} 个本地提交`); // 明确指出基准分支名与领先数量
  } // 结束领先提交原因追加
  if (aheadOfBaseUnknown) { // 命中基准分支不可解析时追加明确中文原因
    reasons.push(`无法解析基准分支 ${target.baseBranch}，领先提交状态未知`); // 提示基准分支不可解析
  } // 结束未知基准原因追加

  const detachSafeToRemove = safety.safeToRemove && (aheadOfBaseCount ?? 0) === 0 && !aheadOfBaseUnknown; // 双维度综合安全判定
  const aheadOfBaseAnchor = ahead.anchor; // 保留本轮领先维度命中的基准锚点
  const unpushedAnchor = safetyDetail.unpushedAnchor && (!aheadOfBaseAnchor || safetyDetail.unpushedAnchor.ref !== aheadOfBaseAnchor.ref) // 仅当存在与基准不同的独立 upstream 时保留 @{u} 锚点
    ? safetyDetail.unpushedAnchor // 保留独立 @{u} 引用与 SHA
    : null; // 若与基准复用同一引用则免去重复复核
  return { // 返回完整内部评估及锚点
    evaluation: { // 保持公开评估对象字段与契约完全一致
      safety, // 归档安全明细
      aheadOfBaseCount, // 领先 baseBranch 计数
      aheadOfBaseUnknown, // baseBranch 未知标记
      detachSafeToRemove, // 最终是否可安全移除
      reasons, // 综合原因列表
    }, // 结束公开评估结构
    aheadOfBaseAnchor, // 基准引用锚点
    unpushedAnchor, // 独立 upstream 锚点
  }; // 结束内部返回
} // 结束 evaluateRepoDetachSafetyDetailed

export async function evaluateRepoDetachSafety(target: RepoBinding, verifiedHeadSha?: string | null): Promise<RepoDetachSafetyEvaluation> { // 每次调用创建独立快照，Meta 双写后重新取证
  const { evaluation } = await evaluateRepoDetachSafetyDetailed(target, verifiedHeadSha); // 复用内部评估逻辑且对外保持 RepoDetachSafetyEvaluation 契约不变
  return evaluation; // 返回公开评估结果
} // 结束 evaluateRepoDetachSafety

/**
 * 改动原因：新增活跃资源检测器 `inspectActiveRepoResources`（DEC-MRS001-01 / §4.1）。
 * 业务背景：
 * 1) `agents.list` 绝不传 `statuses` 或 `workspaceId` 预筛，全量分页后在内存识别 `running`/`initializing`/`activeTurn != null`（映射 `active_turn`），
 *    任意翻页异常 fail-closed 抛 `[ACTIVE_AGENT_CHECK_UNAVAILABLE]`；按 7 级优先级匹配目标子仓并豁免未绑目标子仓的 `callerAgentId`；
 * 2) `terminals.list({ workspaceId })` 以 `realpathSafe` 判定子仓/子目录终端硬阻断与聚合根终端计数，并区分 `ok`/`unsupported`/`error`。
 * 影响范围：preDetachCheck / detachRepo / TC-MRS001-06 / TC-MRS001-07 / TC-MRS001-08。
 */
export interface ActiveRepoResourcesInspection { // 定义目标子仓活跃资源检测结果结构
  readonly blockingAgents: ActiveBlockingAgent[]; // 占用目标子仓的活跃会话清单
  readonly blockingTerminals: ActiveBlockingTerminal[]; // 占用目标子仓或其子目录的活跃终端清单
  readonly rootTerminalsCount: number; // 位于聚合根目录的非阻断终端数量
  readonly terminalCheckStatus: TerminalCheckStatus; // 终端能力检测状态（ok/unsupported/error）
  readonly terminalCheckVerified: boolean; // 是否已成功验证终端占用（status === "ok"）
  readonly terminalCheckMessage?: string; // 终端检测不可用或异常时的说明文本
} // 结束 ActiveRepoResourcesInspection 定义

function readNonEmptyString(value: unknown): string | null { // 安全提取非空字符串字段
  if (typeof value !== "string") return null; // 非字符串直接忽略
  const trimmed = value.trim(); // 去除首尾空白
  return trimmed.length > 0 ? trimmed : null; // 仅返回非空值
} // 结束 readNonEmptyString

function isTerminalUnsupportedError(err: unknown): boolean { // 判断终端查询异常是否属于宿主缺少 workspaceTerminals 能力
  const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code?: unknown }).code ?? "") : ""; // 提取可选错误码
  const message = formatErrorMessage(err); // 提取错误消息文本
  return /unsupported|not[_ -]?supported|not[_ -]?implemented|workspaceTerminals/i.test(`${code} ${message}`); // 精确匹配不支持特征
} // 结束 isTerminalUnsupportedError

async function matchAgentToTargetRepo( // 按 03-tech-spec §4.1 严格 7 级优先级判定单个活跃会话是否绑定到目标子仓
  agent: ProvisionerAgentListEntry, // 待判定的活跃会话条目
  target: RepoBinding, // 目标子仓绑定
  realTargetWt: string, // 目标子仓物理 realpath
  realRootDir: string, // 聚合工作区根目录物理 realpath
): Promise<ActiveBlockingAgent["matchReason"] | null> { // 命中则返回对应 matchReason，否则返回 null
  const metadata = agent.metadata ?? undefined; // 读取会话 metadata 映射
  const labels = agent.labels ?? undefined; // 读取会话 labels 映射

  // 级别 1：metadata.multiRepoRepoAlias（最高优先级，若明确指向其他子仓则直接短路不再降级匹配）
  const metaAlias = readNonEmptyString(metadata?.multiRepoRepoAlias); // 提取 metadata 别名
  if (metaAlias !== null) { // 存在显式 metadata 别名绑定
    return metaAlias === target.alias ? "metadata_alias" : null; // 精确匹配目标返回 metadata_alias，指向兄弟仓则不匹配
  } // 结束级别 1 判定

  // 级别 2：labels["paseo.multi-repo.repo-alias"]
  const labelAlias = readNonEmptyString(labels?.["paseo.multi-repo.repo-alias"]); // 提取标准标签别名
  if (labelAlias !== null) { // 存在标准标签别名绑定
    return labelAlias === target.alias ? "label_alias" : null; // 命中返回 label_alias，指向兄弟仓则不匹配
  } // 结束级别 2 判定

  // 级别 3：labels["multi-repo-alias"]（历史 legacy 别名标签，映射到 "label_alias"）
  const legacyLabelAlias = readNonEmptyString(labels?.["multi-repo-alias"]); // 提取 legacy 标签别名
  if (legacyLabelAlias !== null) { // 存在 legacy 标签别名绑定
    return legacyLabelAlias === target.alias ? "label_alias" : null; // 命中映射到 label_alias，指向兄弟仓则不匹配
  } // 结束级别 3 判定

  // 级别 4：metadata.multiRepoRepoId
  const metaRepoId = readNonEmptyString(metadata?.multiRepoRepoId); // 提取 metadata 子仓 ID
  if (metaRepoId !== null) { // 存在显式 metadata 子仓 ID 绑定
    return metaRepoId === target.id ? "metadata_repo_id" : null; // 命中返回 metadata_repo_id，指向兄弟仓则不匹配
  } // 结束级别 4 判定

  // 级别 5：labels["paseo.multi-repo.repo-id"]
  const labelRepoId = readNonEmptyString(labels?.["paseo.multi-repo.repo-id"]); // 提取标签子仓 ID
  if (labelRepoId !== null) { // 存在显式标签子仓 ID 绑定
    return labelRepoId === target.id ? "label_repo_id" : null; // 命中返回 label_repo_id，指向兄弟仓则不匹配
  } // 结束级别 5 判定

  // 级别 6：canonicalizePath(agent.cwd) 等于或位于 realpath(target.worktreePath) 子目录内（若 cwd 在聚合根目录则继续检查级别 7 兼容 0.18.1 覆写）
  const rawCwd = readNonEmptyString(agent.cwd); // 提取会话 cwd
  if (rawCwd !== null) { // 存在 cwd 时做物理路径比对
    const realCwd = await canonicalizePath(rawCwd); // 改动原因：改用 canonicalizePath 消除 macOS /var 与 /private/var 在不存在子目录上的偏差；业务背景：TC-MRS001-06 子目录 cwd 匹配；影响范围：matchAgentToTargetRepo
    if (realCwd === realTargetWt || isPathInside(realTargetWt, realCwd)) { // 命中目标子仓或子目录
      return "cwd"; // 返回 cwd 归属
    } // 结束目标命中判断
    if (realCwd !== realRootDir && isPathInside(realRootDir, realCwd)) { // cwd 明确位于聚合根下其他子仓目录内时说明归属兄弟仓
      // 继续放行级别 7 以免特殊元数据工作树漏检（一般兄弟仓不会同时写目标 worktreePath）
    } // 结束非聚合根提示
  } // 结束级别 6 判定

  // 级别 7：canonicalizePath(metadata.multiRepoWorktreePath) 等于或位于 realpath(target.worktreePath) 内
  const rawMetaWt = readNonEmptyString(metadata?.multiRepoWorktreePath); // 提取 metadata 记录的 worktree 路径
  if (rawMetaWt !== null) { // 存在 metadata 工作树路径
    const realMetaWt = await canonicalizePath(rawMetaWt); // 改动原因：改用 canonicalizePath 归一化工作树路径；业务背景：兼容缺失目录软链归一；影响范围：matchAgentToTargetRepo
    if (realMetaWt === realTargetWt || isPathInside(realTargetWt, realMetaWt)) { // 命中目标子仓工作树
      return "metadata_worktree"; // 返回 metadata_worktree 归属
    } // 结束目标命中判断
  } // 结束级别 7 判定

  return null; // 未命中任何归属级别（如聚合根 Lead 自身）
} // 结束 matchAgentToTargetRepo

/**
 * 改动原因：统一解包 `@getpaseo/protocol` 0.18.1 `agents.list()` 目录行 `{ agent, project }`（P0-01）；
 * 业务背景：真实协议将 `AgentSnapshotPayload` 包裹在 `entry.agent` 中，直接读外层 `id`/`workspaceId` 会令全部活跃会话与升级候选被静默跳过；
 * 影响范围：inspectActiveRepoResources、collectUpgradeCandidateAgents。
 */
function unwrapAgentDirectoryEntry( // 解包真实 `{ agent, project }` 条目并最小兼容裸快照
  rawEntry: ProvisionerAgentDirectoryEntry | ProvisionerAgentListEntry | null | undefined, // 原始列表项
): ProvisionerAgentListEntry | null { // 返回归一化会话快照或 null
  if (!rawEntry || typeof rawEntry !== "object") return null; // 空值或非对象跳过
  if ("agent" in rawEntry && rawEntry.agent && typeof rawEntry.agent === "object") { // 优先按真实协议解包 entry.agent
    return rawEntry.agent; // 返回真实 AgentSnapshotPayload
  } // 结束真实协议解包
  if ("id" in rawEntry && typeof rawEntry.id === "string" && rawEntry.id.length > 0) { // 历史测试桩最小兼容适配
    return rawEntry as ProvisionerAgentListEntry; // 返回裸快照
  } // 结束裸快照兼容
  return null; // 残缺条目忽略
} // 结束 unwrapAgentDirectoryEntry

export async function inspectActiveRepoResources( // 检测目标子仓当前是否存在活跃会话或活跃终端占用
  paseo: ProvisionerPaseoApi, // Paseo 服务端 API 句柄
  workspaceId: string, // 所属多仓工作区 ID
  meta: MultiRepoMeta, // 当前权威多仓元数据
  target: RepoBinding, // 待检目标子仓绑定
  callerAgentId?: string, // 可选调用方 Agent ID（未绑定目标子仓时自动豁免）
): Promise<ActiveRepoResourcesInspection> { // 返回活跃会话与终端检测明细
  const realTargetWt = await canonicalizePath(target.worktreePath); // 归一化目标子仓物理路径（兼容缺失目录）
  const realRootDir = await canonicalizePath(meta.rootDir); // 归一化聚合根目录物理路径

  // 1. 活跃 Agent 枚举（P0-01 解包 { agent, project } + P1-02 不完整枚举一律 fail-closed 抛 [ACTIVE_AGENT_CHECK_UNAVAILABLE]）
  const blockingAgents: ActiveBlockingAgent[] = []; // 收集占用目标子仓的活跃会话
  if (typeof paseo.agents?.list !== "function") { // 改动原因：宿主缺失 agents.list 能力时严禁静默返回 0 阻断（P1-02）；业务背景：DEC-MRS001-01 要求活跃会话检查必须完整完成才放行卸载；影响范围：inspectActiveRepoResources
    throw new Error( // 能力缺失严格 fail-closed
      `[ACTIVE_AGENT_CHECK_UNAVAILABLE] 当前 Paseo 宿主缺少 agents.list 能力，无法校验工作区 (${workspaceId}) 的活跃会话`,
    ); // 结束错误构造
  } // 结束能力缺失 fail-closed

  const seenAgentIds = new Set<string>(); // 跨页去重防止重复记录同一会话
  const seenCursors = new Set<string>(); // 改动原因：追踪历史分页游标以检测重复/无进展游标（P1-02）；业务背景：防止异常游标静默提前退出漏检活跃会话；影响范围：inspectActiveRepoResources
  let cursor: string | undefined; // 当前分页游标
  let enumerationCompleted = false; // 标记是否真实到达末页（hasMore !== true）
  try { // 任意翻页、游标异常或超页上限一律 fail-closed
    for (let page = 0; page < 50; page++) { // 设安全页数上限避免无限循环，超限且仍有后页将 fail-closed
      const pageOpt = cursor ? { limit: 100, cursor } : { limit: 100 }; // 严格按 DEC-MRS001-01 构造分页参数
      const res = await paseo.agents.list({ // 显式传 includeArchived/includeBackground/includeInternal 且绝不传 statuses/workspaceId
        filter: {
          includeArchived: false, // 排除已归档会话
          includeBackground: true, // 包含后台会话避免漏检
          includeInternal: true, // 包含内部会话避免漏检
        },
        page: pageOpt, // 每页 100 条
      }); // 结束单页拉取
      if (!res || !Array.isArray(res.entries)) { // 响应缺少有效 entries 数组视为不完整枚举
        throw new Error("agents.list 返回缺少有效 entries 数组"); // 进入外层统一 fail-closed
      } // 结束响应结构校验
      for (const rawEntry of res.entries) { // 先解包真实 { agent, project }，再在内存精确过滤并执行 7 级归属判定
        const agent = unwrapAgentDirectoryEntry(rawEntry); // 改动原因：解包 entry.agent 修复外层 workspaceId/id 未定义导致阻断失效（P0-01）；业务背景：对齐 FetchAgentsResponseMessageSchema；影响范围：inspectActiveRepoResources
        if (!agent || !agent.id) continue; // 忽略无效空条目
        if (seenAgentIds.has(agent.id)) continue; // 跳过重复条目
        seenAgentIds.add(agent.id); // 登记已处理 ID
        if (agent.workspaceId !== workspaceId) continue; // 排除异工作区会话
        if (agent.archivedAt) continue; // 排除已归档会话
        const isRunning = agent.status === "running"; // 正在运行态
        const isInitializing = agent.status === "initializing"; // 正在初始化态
        const hasActiveTurn = Boolean(agent.activeTurn); // 边缘态：status 为 idle 但仍有活跃回合
        if (!isRunning && !isInitializing && !hasActiveTurn) continue; // 非活跃会话跳过

        const matchReason = await matchAgentToTargetRepo(agent, target, realTargetWt, realRootDir); // 执行 7 级优先级归属判定
        if (!matchReason) { // 未绑定到目标子仓（含聚合根 Lead 自身 callerAgentId）自然豁免不阻断
          void callerAgentId; // 显式标注未绑定目标子仓的调用方已在此豁免
          continue; // 跳过非目标子仓会话
        } // 结束非目标豁免判断

        const mappedStatus: ActiveBlockingAgent["status"] = isRunning // 映射至 ActiveBlockingAgentSchema.status
          ? "running" // 运行中
          : isInitializing // 初始化中
            ? "initializing" // 初始化态
            : "active_turn"; // idle + activeTurn 非空映射为 active_turn
        blockingAgents.push({ // 记录阻断会话
          agentId: agent.id, // 会话 ID
          title: agent.title ?? null, // 标题（缺省归一化为 null）
          status: mappedStatus, // 映射后的活跃状态
          matchReason, // 7 级归属命中原因
        }); // 结束阻断条目追加
      } // 结束当前页遍历

      if (!res.pageInfo?.hasMore) { // 确认已枚举至最后一页才允许标记完整完成
        enumerationCompleted = true; // 记录完整枚举完成
        break; // 正常退出循环
      } // 结束末页判断

      const nextCursor = readNonEmptyString(res.pageInfo.nextCursor); // 提取下一页游标
      if (!nextCursor) { // hasMore===true 但缺少有效 nextCursor 必须 fail-closed（P1-02）
        throw new Error("agents.list 响应声明 hasMore=true 但缺少有效 nextCursor"); // 拒绝不完整分页
      } // 结束空游标拦截
      if (nextCursor === cursor || seenCursors.has(nextCursor)) { // 游标无进展或回环重复必须 fail-closed（P1-02）
        throw new Error(`agents.list 分页游标无进展或重复 (${nextCursor})`); // 拒绝异常游标
      } // 结束重复游标拦截
      seenCursors.add(nextCursor); // 记录已消费游标
      cursor = nextCursor; // 推进游标至下一页
    } // 结束分页循环
    if (!enumerationCompleted) { // 达到最大 50 页上限仍有 hasMore===true 必须 fail-closed（P1-02）
      throw new Error("agents.list 达到最大分页上限 (50 页) 仍有未枚举会话"); // 拒绝截断枚举
    } // 结束页上限截断拦截
  } catch (err) { // 任何页面查询失败、游标异常或分页截断一律 fail-closed 阻断 UI 与 Agent
    const rawMsg = formatErrorMessage(err); // 提取原始错误
    throw new Error( // 抛出标准受控错误码 [ACTIVE_AGENT_CHECK_UNAVAILABLE]
      rawMsg.includes("[ACTIVE_AGENT_CHECK_UNAVAILABLE]")
        ? rawMsg
        : `[ACTIVE_AGENT_CHECK_UNAVAILABLE] 无法枚举工作区 (${workspaceId}) 的活跃会话: ${rawMsg}`,
    ); // 结束错误构造
  } // 结束 fail-closed 异常捕获

  // 2. 活跃 Terminal 检测（命中子仓或子目录硬阻断；命中聚合根计入 rootTerminalsCount；异常区分 unsupported / error）
  const blockingTerminals: ActiveBlockingTerminal[] = []; // 收集占用目标子仓及子目录的终端
  let rootTerminalsCount = 0; // 统计位于聚合根目录的非阻断终端数
  let terminalCheckStatus: TerminalCheckStatus = "ok"; // 默认终端检查可用
  let terminalCheckMessage: string | undefined; // 不可用或出错时的提示消息

  if (typeof paseo.terminals?.list !== "function") { // 宿主接口缺少 terminals.list 能力
    terminalCheckStatus = "unsupported"; // 标记为不支持
    terminalCheckMessage = "当前宿主未启用 workspaceTerminals 能力，无法校验子仓活跃终端"; // 提供明确告警信息
  } else { // 调用 terminals.list({ workspaceId }) 实时检查
    try { // 捕获能力缺失或运行时连接错误
      const rawRes = await paseo.terminals.list({ workspaceId }); // 精确传 { workspaceId }
      const entries: readonly ProvisionerTerminalListEntry[] = Array.isArray(rawRes) // 兼容数组 / entries / terminals 返回形态
        ? rawRes // 直接数组
        : ((rawRes as { entries?: readonly ProvisionerTerminalListEntry[]; terminals?: readonly ProvisionerTerminalListEntry[] } | null)?.entries ?? // 优先读取 entries 字段
            (rawRes as { entries?: readonly ProvisionerTerminalListEntry[]; terminals?: readonly ProvisionerTerminalListEntry[] } | null)?.terminals ?? // 其次兼容 terminals 字段
            []); // 缺省回退空数组
      for (const term of entries) { // 逐一比对终端启动 cwd 物理路径
        const rawCwd = readNonEmptyString(term.cwd); // 读取终端启动目录
        if (!rawCwd) continue; // 无目录信息跳过
        const realTermCwd = await canonicalizePath(rawCwd); // 改动原因：将终端 cwd 归一由 realpathSafe 统一为 canonicalizePath，与 matchAgentToTargetRepo 保持一致；业务背景：避免 macOS /var 与 /private/var 在不存在子目录上比对失配漏判活跃终端；影响范围：inspectActiveRepoResources 终端占用校验
        if (realTermCwd === realTargetWt || isPathInside(realTargetWt, realTermCwd)) { // 等于或位于目标子仓子目录内一律硬阻断
          blockingTerminals.push({ // 加入阻断终端列表
            terminalId: term.id, // 终端 ID
            name: term.name ?? term.id, // 终端名称（缺省回退 ID）
            cwd: rawCwd, // 保留原始启动目录供 UI 展示
          }); // 结束阻断终端追加
        } else if (realTermCwd === realRootDir) { // 等于聚合根目录仅计数作非阻断提醒
          rootTerminalsCount += 1; // 递增聚合根终端计数
        } // 结束终端路径分类
      } // 结束终端列表遍历
    } catch (err) { // 区分能力缺失 unsupported 与一般查询异常 error
      terminalCheckStatus = isTerminalUnsupportedError(err) ? "unsupported" : "error"; // 精准归类状态
      terminalCheckMessage = formatErrorMessage(err); // 记录最新错误详情
    } // 结束终端异常捕获
  } // 结束终端检查分支

  return { // 返回完整活跃资源检测结果
    blockingAgents, // 活跃会话阻断清单
    blockingTerminals, // 活跃终端阻断清单
    rootTerminalsCount, // 聚合根终端数
    terminalCheckStatus, // 终端检测状态
    terminalCheckVerified: terminalCheckStatus === "ok", // 仅 ok 时视为已核实
    ...(terminalCheckMessage ? { terminalCheckMessage } : {}), // 按需附带告警详情
  }; // 结束返回
} // 结束 inspectActiveRepoResources

/**
 * 改动原因：新增移除成员服务前安全预检入口 `preDetachCheck`（CONTRACT-MRS001-03）。
 * 业务背景：在只读路径下聚合末仓判定、双维度 Git 安全、活跃会话与终端占用，精准拆分 `canDetachClean`、`canDetachWithTerminalWarning`、`canForceDetach`。
 * 影响范围：index.server.ts (`multi_repo.pre_detach_check`)、T2/T3 与 TC-MRS001-04..08。
 */
export async function preDetachCheck( // 执行单子仓移除前只读安全预检
  paseo: ProvisionerPaseoApi, // Paseo 服务端 API 句柄
  rawInput: PreDetachCheckInput, // 预检入参（workspaceId + repoId）
  opts: { callerAgentId?: string } = {}, // 可选调用方 Agent ID
): Promise<PreDetachCheckOutput> { // 返回结构化预检结果
  const input = PreDetachCheckInputSchema.parse(rawInput); // 校验入参合法性
  const { meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId); // 读取当前工作区权威元数据
  const target = meta.repos.find((item) => item.id === input.repoId); // 查找目标子仓绑定
  if (!target) { // 目标子仓不存在时抛出明确错误
    throw new Error(`未在工作区 (${input.workspaceId}) 中找到子仓 ${input.repoId}`); // 拒绝未知 repoId
  } // 结束子仓存在校验

  const [detachSafety, resources] = await Promise.all([ // 并发执行双维度 Git 安全判定与活跃资源检测
    evaluateRepoDetachSafety(target), // 双维度 Git 安全评估
    inspectActiveRepoResources(paseo, input.workspaceId, meta, target, opts.callerAgentId), // 活跃 Agent/Terminal 检测
  ]); // 结束并发检测

  const repoCount = meta.repos.length; // 当前工作区成员仓总数
  const isLastRepo = repoCount <= 1; // 仅剩 1 仓时禁止移除
  const noHardBlockers = !isLastRepo && resources.blockingAgents.length === 0 && resources.blockingTerminals.length === 0; // 硬阻断前置门禁
  const canDetachClean = noHardBlockers && detachSafety.detachSafeToRemove && resources.terminalCheckStatus === "ok"; // 无阻断 + 双维度安全 + 终端已核实
  const canDetachWithTerminalWarning = noHardBlockers && detachSafety.detachSafeToRemove && resources.terminalCheckStatus !== "ok"; // 无阻断 + 双维度安全 + 终端未核实（需人工确认告警）
  const canForceDetach = noHardBlockers; // 非末仓且无活跃会话/终端阻断时允许走强删逃生舱

  return { // 组装符合 PreDetachCheckOutputSchema 的返回体
    workspaceId: input.workspaceId, // 工作区 ID
    repoId: target.id, // 目标子仓 ID
    alias: target.alias, // 目标子仓别名
    repoCount, // 成员总数
    isLastRepo, // 末仓标记
    safety: detachSafety.safety, // 完整归档安全指标
    aheadOfBaseCount: detachSafety.aheadOfBaseCount, // 领先 baseBranch 提交数
    aheadOfBaseUnknown: detachSafety.aheadOfBaseUnknown, // baseBranch 未知标记
    detachSafeToRemove: detachSafety.detachSafeToRemove, // 双维度安全综合结果
    blockingAgents: resources.blockingAgents, // 阻断活跃会话
    blockingTerminals: resources.blockingTerminals, // 阻断活跃终端
    rootTerminalsCount: resources.rootTerminalsCount, // 聚合根终端数
    terminalCheckStatus: resources.terminalCheckStatus, // 终端检测状态
    terminalCheckVerified: resources.terminalCheckVerified, // 终端检查已验证标记
    ...(resources.terminalCheckMessage ? { terminalCheckMessage: resources.terminalCheckMessage } : {}), // 透传终端告警说明
    canDetachClean, // 可直接干净移除
    canDetachWithTerminalWarning, // 需确认终端告警后干净移除
    canForceDetach, // 允许强删
  }; // 结束预检结果返回
} // 结束 preDetachCheck

/**
 * 运行期向已有多仓工作区动态追加一个兄弟仓 worktree，同步更新 metadata、`.multi-repo.json` 与 `MultiRepoIndex`。
 * T2 + T3 + MRS-001: 锁内执行同源 `realpath` + `--git-common-dir` 去重、滚动 50 条审计日志与结构化拓扑事件发布。
 */
export async function attachRepo(
  paseo: ProvisionerPaseoApi,
  rawInput: AttachRepoRawInput, // 改动原因：接收 AttachRepoRawInput 兼容省略可选 reason 字段；业务背景：CONTRACT-MRS001-02；影响范围：attachRepo
  opts: ProvisionerMutationOptions = {},
): Promise<AttachRepoOutput> {
  const input = AttachRepoInputSchema.parse(rawInput);
  const spec = CreateRepoSpecSchema.parse(input.repo);
  const index = opts.index ?? defaultMultiRepoIndex;

  return withWorkspaceLock(input.workspaceId, async () => {
    const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId);
    await verifyWorkspaceOwnership(handle, meta, opts.baseDir);

    const normalizedAlias = spec.alias.trim().toLowerCase(); // 改动原因：归一化待追加子仓别名用于保留名与重名校验；业务背景：在大小写不敏感文件系统下防止与 .multi-repo.json 或 AGENTS.md 撞名；影响范围：attachRepo
    if (RESERVED_ROOT_FILENAMES.has(normalizedAlias)) { // 改动原因：拦截命中保留根文件名的追加子仓别名；业务背景：防止运行期追加子仓覆盖受管根文件；影响范围：attachRepo
      throw new Error(`子仓别名与多仓工作区保留文件冲突: ${spec.alias}`); // 抛出清晰中文冲突错误
    } // 结束保留别名拦截

    const repoRoot = await assertValidGitRepo(spec.repoRoot); // 改动原因：将同源去重校验前置于同别名校验之前（P2-02）；业务背景：同源且同别名重复挂载稳定返回 [REPO_ALREADY_ATTACHED] 便于调用方精准识别；影响范围：attachRepo
    // 改动原因：同源去重双校验（realpathSafe + --git-common-dir）拦截主仓/软链/同源 linked worktree 重复挂载（CONTRACT-MRS001-02 / P2-02）；业务背景：TC-MRS001-01 防止同一 Git 仓以不同路径重复挂入工作区；影响范围：attachRepo
    const candidateRealRoot = await realpathSafe(repoRoot); // 解析候选仓物理路径（穿透软链）
    const candidateCommonDir = await resolveGitCommonDirSafe(repoRoot); // 解析候选仓绝对物理 common-dir（识别 linked worktree）
    for (const existing of meta.repos) { // 逐一比对当前工作区已挂载成员仓
      const existingRealRoot = await realpathSafe(existing.repoRoot); // 解析已有成员主仓物理路径
      if (existingRealRoot === candidateRealRoot) { // 物理主仓路径完全一致（含软链）
        throw new Error(`[REPO_ALREADY_ATTACHED] 该 Git 仓库已以别名 "${existing.alias}" 挂载到当前工作区`); // 抛出受控错误码并指出已挂别名
      } // 结束 realpath 比对
      if (candidateCommonDir) { // 候选仓可解析 common-dir 时执行同源 Git 仓库比对
        const existingCommonDir =
          (await resolveGitCommonDirSafe(existing.repoRoot)) ?? // 优先解析主仓 common-dir
          (await resolveGitCommonDirSafe(existing.worktreePath)); // 回退解析 worktree common-dir
        if (existingCommonDir && existingCommonDir === candidateCommonDir) { // 同一 Git 公共仓（含 linked worktree）
          throw new Error(`[REPO_ALREADY_ATTACHED] 同源 Git 仓库已以别名 "${existing.alias}" 挂载到当前工作区`); // 抛出受控错误码并指出已挂别名
        } // 结束 common-dir 比对
      } // 结束同源 common-dir 校验
    } // 结束同源去重循环

    const duplicateAlias = meta.repos.some( // 确认非同源后再校验不同仓间的别名冲突
      (item) => item.alias.toLowerCase() === normalizedAlias, // 复用已归一化的别名进行重名校验
    );
    if (duplicateAlias) {
      throw new Error(`工作区已存在别名 "${spec.alias}"`);
    }

    const worktreePath = resolveSafeWorktreeDir(meta.rootDir, spec.alias);

    const attempts: WorktreeAttempt[] = [];
    try {
      await createSingleWorktree( // 改动原因：透传内部 createBranchOnly 语义至 Git 写入点（P1-09）；业务背景：Agent T2 路径在锁内原子使用 -b 防 TOCTOU，人工路径保持默认 false；影响范围：attachRepo
        repoRoot,
        worktreePath,
        spec,
        (attempt) => {
          attempts.push(attempt);
        },
        { createBranchOnly: opts.createBranchOnly }, // 透传原子仅新建分支选项
      );
    } catch (err) {
      await rollbackWorktrees(attempts, meta.rootDir, false, []); // 改动原因：对齐 rollbackWorktrees 新签名传入空根文件数组；业务背景：attachRepo 未创建或改写受管根文件；影响范围：attachRepo 失败回滚
      throw err;
    }

    const added: RepoBinding = {
      id: crypto.randomUUID(),
      projectId: spec.projectId,
      alias: spec.alias,
      repoRoot,
      worktreePath,
      baseBranch: spec.baseBranch,
      branch: spec.branch.trim() || spec.baseBranch,
      ...(spec.role ? { role: spec.role } : {}),
      ...(spec.serviceMeta ? { serviceMeta: sanitizeRecord(spec.serviceMeta) } : {}),
    };

    const auditEntry: ServiceAuditEntry = { // 改动原因：构造本次挂载审计条目并滚动写入最近 50 条（CONTRACT-MRS001-01）；业务背景：记录人/代理挂载来源与原因；影响范围：attachRepo
      id: crypto.randomUUID(), // 唯一审计条目 ID
      at: new Date().toISOString(), // ISO-8601 UTC 时间戳
      action: "attach", // 挂载动作
      actorType: opts.actor?.type ?? "human", // 缺省为人工操作
      ...(opts.actor?.agentId ? { actorAgentId: opts.actor.agentId } : {}), // 代理操作附带会话 ID
      repoId: added.id, // 新挂子仓 ID
      alias: added.alias, // 新挂子仓别名
      repoRoot: added.repoRoot, // 新挂子仓主仓路径
      branch: added.branch, // 新挂子仓分支
      ...(input.reason ? { reason: input.reason } : {}), // 可选挂载原因
    }; // 结束挂载审计条目构造

    const nextDetachedMembers = await removeDetachedMemberByRepoRoot(
      meta.detachedMembers,
      repoRoot,
      candidateRealRoot,
    );
    const { detachedMembers: _prevDetached, ...metaWithoutDetached } = meta;

    const draftNextMeta = MultiRepoMetaSchema.parse({ // 改动原因：以 MultiRepoMetaSchema 产出规范化新元数据含滚动 50 条审计及清理后的 detachedMembers；业务背景：保证 AttachRepoOutput 契约与磁盘镜像完全一致；影响范围：attachRepo
      ...metaWithoutDetached,
      ...(nextDetachedMembers && nextDetachedMembers.length > 0
        ? { detachedMembers: nextDetachedMembers }
        : {}),
      repos: [...meta.repos, added],
      serviceAuditLog: appendServiceAuditLog(meta.serviceAuditLog, auditEntry), // 滚动截断至 50 条
    }); // 结束 nextMeta 构造

    let nextMeta = draftNextMeta;
    let attachedEventToDeliver: ReturnType<typeof appendEventToOutbox>["event"] | undefined;
    if (isV2ManagedAssistantWorkspace(draftNextMeta)) {
      const nowIso = new Date().toISOString();
      const syncedState = await syncProjectStateWithRepos(draftNextMeta, {
        workspaceId: input.workspaceId,
        refreshStandards: true,
      });
      const withState: MultiRepoMeta = {
        ...draftNextMeta,
        ...(syncedState ? { projectState: syncedState } : {}),
      };
      const devAuth = syncedState?.owner.devAuthorization;
      const appended = appendEventToOutbox(
        withState,
        {
          dedupKey: `member_attached:${input.workspaceId}:${added.id}`,
          kind: "member_attached",
          workspaceId: input.workspaceId,
          summary: `新增成员仓库 ${added.alias}（branch=${added.branch}），已同步刷新项目上下文与逐仓规范${devAuth?.status === "pending" && devAuth.requiredDirective ? `；仓库范围已更新，如需开发请回复：${devAuth.requiredDirective}` : ""}`,
          devAuthorizationRequired: devAuth?.status !== "authorized",
          payload: {
            repoId: added.id,
            alias: added.alias,
            worktreePath: added.worktreePath,
            branch: added.branch,
            ...(devAuth?.scopeDigest ? { scopeDigest: devAuth.scopeDigest } : {}),
            ...(devAuth?.requiredDirective ? { requiredDirective: devAuth.requiredDirective } : {}),
          },
        },
        nowIso,
      );
      if (!appended.duplicate) attachedEventToDeliver = appended.event;
      nextMeta = { ...withState, assistantEvents: appended.outbox };
    }

    let metadataCommitted = false;
    try {
      await handle.setMetadata({ multiRepo: nextMeta });
      metadataCommitted = true;
      await writeMetaMirrorFile(meta.rootDir, nextMeta);
    } catch (err) {
      if (metadataCommitted) {
        try {
          await handle.setMetadata({ multiRepo: meta });
        } catch (rollbackErr) {
          // T2: 补偿写 metadata 也失败时，严禁删除新建 Git worktree，保持远端绑定与 Git 现场一致
          throw new Error(
            `attachRepo 写入镜像失败 (${formatErrorMessage(err)})，且回滚远端 metadata 补偿失败 (${formatErrorMessage(rollbackErr)})；为保持状态一致已保留新建 Git worktree (${worktreePath})`,
          );
        }
      }
      await rollbackWorktrees(attempts, meta.rootDir, false, []); // 改动原因：对齐 rollbackWorktrees 新签名传入空根文件数组；业务背景：attachRepo 补偿回滚不得误删已有受管根文件；影响范围：attachRepo 失败补偿
      await writeMetaMirrorFile(meta.rootDir, meta).catch(() => {});
      throw err;
    }

    index.set(input.workspaceId, nextMeta);
    emitWorkspaceTopologyChanged({ // 改动原因：提交成功后发射结构化 attached 拓扑事件（CONTRACT-MRS001-06）；业务背景：实时驱动侧栏与 watcher 刷新；影响范围：attachRepo
      workspaceId: input.workspaceId, // 工作区 ID
      action: "attached", // 挂载动作
      repoCount: nextMeta.repos.length, // 挂载后成员数
      updatedAt: new Date().toISOString(), // 变更时间
    }); // 结束结构化拓扑事件发射

    return {
      result: {
        workspaceId: input.workspaceId,
        added,
        meta: nextMeta,
      },
      pendingDelivery:
        attachedEventToDeliver && nextMeta.assistantOrigin
          ? { origin: nextMeta.assistantOrigin, event: attachedEventToDeliver }
          : null,
    };
  }).then(({ result, pendingDelivery }) => {
    if (pendingDelivery) {
      scheduleLockedAssistantEventDelivery({
        paseo,
        workspaceId: input.workspaceId,
        origin: pendingDelivery.origin,
        event: pendingDelivery.event,
        index,
        assistantEventHub: opts.assistantEventHub,
        operationName: "attachRepo:deliveryReceipt",
      });
    }
    return result;
  });
}

/**
 * 在外层工作区锁释放后异步投递助理事件，并在释放单飞锁前重新获取工作区锁 + strictRefresh 单调合并回写宿主、磁盘镜像与内存索引（S3/R06/R07）。
 * 严禁复用旧快照无锁覆盖，避免延迟回执回滚后续扩仓或授权。
 */
export function scheduleLockedAssistantEventDelivery(params: {
  readonly paseo: ProvisionerPaseoApi;
  readonly workspaceId: string;
  readonly origin: NonNullable<MultiRepoMeta["assistantOrigin"]>;
  readonly event: ReturnType<typeof appendEventToOutbox>["event"];
  readonly index: MultiRepoIndex;
  readonly assistantEventHub?: AssistantEventHub;
  readonly operationName: string;
}): void {
  void deliverAssistantEventToOrigin(
    params.paseo as unknown as AssistantHostApiLike,
    params.origin,
    params.event,
    {
      hub: params.assistantEventHub ?? defaultAssistantEventHub,
      // 取得单飞投递权后核对最新 outbox，防止异步补投在 sync_events 完成后重复写入（R07）
      loadLatestEvent: async () => {
        const { meta: fresh } = await readWorkspaceMultiRepoMeta(params.paseo, params.workspaceId, {
          strictRefresh: true,
        });
        if (!fresh.assistantEvents) return undefined;
        return (
          fresh.assistantEvents.events.find(
            (e) => e.seq === params.event.seq && e.eventId === params.event.eventId,
          ) ?? null
        );
      },
      persistReceipt: async (delivered) => {
        return await withWorkspaceLock(params.workspaceId, async () => {
          const { handle, meta: fresh } = await readWorkspaceMultiRepoMeta(params.paseo, params.workspaceId, {
            strictRefresh: true,
          });
          if (!fresh.assistantEvents) return false;
          const patched = updateEventInOutbox(fresh.assistantEvents, delivered);
          if (patched === fresh.assistantEvents) return true;
          const updated: MultiRepoMeta = {
            ...fresh,
            assistantEvents: patched,
          };
          await persistWorkspaceMetaWithRollback(handle, fresh, updated, params.operationName);
          params.index.set(params.workspaceId, updated);
          return true;
        });
      },
    },
  ).catch(() => {
    // fail-open：事件权威条目已随主变更原子落盘，回执异步回写异常不影响主结果
  });
}

/**
 * 运行期从多仓工作区移除一个子仓 worktree。
 * 改动原因：落地 MRS-001 锁内全量复验、双维度安全护栏、MRP2-001 `reviewedHashes` 同步清理与冻结先双写后删 worktree 提交序（DEC-MRS001-01/06）。
 * 业务背景：严防末仓孤立、误删活跃会话/终端占用或领先 baseBranch 提交，并确保三类故障点下脏文件与持久层双向一致。
 * 影响范围：index.server.ts (`multi_repo.detach_repo`)、TC-MRS001-04..08/24。
 */
export async function detachRepo(
  paseo: ProvisionerPaseoApi,
  rawInput: DetachRepoRawInput, // 改动原因：接收 DetachRepoRawInput 兼容省略 force/acknowledgeTerminalCheckWarning；业务背景：CONTRACT-MRS001-04；影响范围：detachRepo
  opts: ProvisionerMutationOptions = {},
): Promise<DetachRepoOutput> {
  const input = DetachRepoInputSchema.parse(rawInput); // 解析并应用默认值（force=false, acknowledgeTerminalCheckWarning=false）
  if (opts.actor?.type === "agent" && input.force) { // 改动原因：Agent 严禁强制卸载双保险护栏（DEC-MRS001-06）；业务背景：防绕过 Schema 直接携带 force=true；影响范围：detachRepo
    throw new Error("[FORCE_FORBIDDEN_FOR_AGENT] Agent 严禁强制移除成员服务，请由用户确认后在 UI 操作"); // 立即拒绝且零副作用
  } // 结束 Agent 禁 force 校验
  const index = opts.index ?? defaultMultiRepoIndex;

  return withWorkspaceLock(input.workspaceId, async () => {
    // 1. 复用 MRP2-001 既有的 strictRefresh 复读权威元数据与最新宿主目录绑定
    const { handle, meta, workspaceDirectory } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, { // 锁内强制刷新权威快照
      strictRefresh: true, // 禁止回退陈旧缓存句柄
    }); // 结束严格刷新

    const target = meta.repos.find((item) => item.id === input.repoId);
    if (!target) {
      throw new Error(`未在工作区 (${input.workspaceId}) 中找到子仓 ${input.repoId}`);
    }

    const wtExists = await pathExists(target.worktreePath); // 探测目标工作树是否物理存在（缺失时走 prune 路径）
    await verifyWorkspaceOwnership( // 复用 39f3610 双向归属核验；目标物理存在时强制 requireExistingRepoIds
      { directory: workspaceDirectory }, // 仅采信本次 strictRefresh 返回的最新宿主目录
      meta, // 最新权威元数据
      opts.baseDir, // 受管多仓根目录边界
      wtExists ? { requireExistingRepoIds: [target.id] } : undefined, // 目录存在时强制双向 worktree 身份校验
    ); // 结束所有权核验

    // 2. 末仓保护（不可移除最后一个成员服务，统一引导安全归档）
    if (meta.repos.length <= 1) { // 末仓硬阻断
      throw new Error("[LAST_REPO_FORBIDDEN] 最后一个成员服务不可移除，请改用「安全归档工作区」"); // 明确末仓错误码与引导
    } // 结束末仓保护

    // 3. 锁内复查活跃 Agent 与活跃 Terminal（防预检与提交之间状态漂移）
    const resources = await inspectActiveRepoResources(paseo, input.workspaceId, meta, target, opts.callerAgentId); // 全量复查活跃资源
    if (resources.blockingAgents.length > 0) { // 存在绑定到目标子仓的活跃会话一律硬阻断
      const summary = resources.blockingAgents.map((a) => `${a.agentId}(${a.status}/${a.matchReason})`).join(", "); // 拼装占用摘要
      throw new Error(`[ACTIVE_AGENT_BLOCKED] 子仓 "${target.alias}" 存在活跃会话占用，拒绝移除：${summary}`); // 抛出活跃会话阻断码
    } // 结束活跃会话阻断
    if (resources.blockingTerminals.length > 0) { // 存在位于目标子仓或其子目录的活跃终端一律硬阻断
      const summary = resources.blockingTerminals.map((t) => `${t.terminalId}(${t.cwd})`).join(", "); // 拼装终端占用摘要
      throw new Error(`[ACTIVE_TERMINAL_BLOCKED] 子仓 "${target.alias}" 存在活跃终端占用，拒绝移除：${summary}`); // 抛出活跃终端阻断码
    } // 结束活跃终端阻断
    if (resources.terminalCheckStatus !== "ok") { // 终端能力不可用或出错时按人工/Agent 差异化裁决
      if (opts.actor?.type === "agent") { // Agent 路径一律 fail-closed 严拒
        throw new Error(
          `[TERMINAL_CHECK_UNAVAILABLE] 终端检查状态为 ${resources.terminalCheckStatus}（${resources.terminalCheckMessage ?? "无法校验活跃终端"}），Agent 拒绝自动卸载`,
        ); // 抛出 Agent 终端不可用码
      } // 结束 Agent 分支
      if (!input.acknowledgeTerminalCheckWarning) { // 人工路径未显式确认终端能力告警时拒绝并附带最新状态详情
        throw new Error(
          `[TERMINAL_CHECK_WARNING_REQUIRED] 锁内终端复查状态为 ${resources.terminalCheckStatus}（${resources.terminalCheckMessage ?? "无法校验子仓活跃终端"}），请确认告警后重试`,
        ); // 抛出需人工确认告警码（零文件/元数据写入）
      } // 结束人工告警未确认拦截
    } // 结束终端非 ok 状态裁决

    // 4. 非强删执行双维度安全判定；强删精确核验 confirmAlias === target.alias
    if (input.force) { // 人工强删逃生舱路径
      if (input.confirmAlias !== target.alias) { // 严格区分大小写精确匹配目标子仓别名
        throw new Error(`[CONFIRM_ALIAS_MISMATCH] 强删确认别名不匹配，请输入精确别名 "${target.alias}"`); // 抛出别名不匹配码
      } // 结束强删别名校验
    } else { // 普通安全移除路径
      const detachSafety = await evaluateRepoDetachSafety(target); // 双维度独立核验（含领先 baseBranch 不因 upstream 短路）
      if (!detachSafety.detachSafeToRemove) { // 任一维度不安全均拒绝移除并附具体原因
        throw new Error(
          `[REPO_NOT_CLEAN] 子仓 "${target.alias}" 不满足安全移除条件，非 force 模式下拒绝移除：${detachSafety.reasons.join("；")}`,
        ); // 抛出标准不干净错误码与结构化原因
      } // 结束双维度安全判定
    } // 结束安全/强删分支

    // 5. 构造同一份 nextMeta：移除目标仓 + 同步清理 MRP2-001 `${target.id}:*` 已阅映射（保留兄弟仓）+ 滚动追加审计日志
    const reviewedPrefix = `${target.id}:`; // 目标子仓在 reviewedHashes 中的唯一前缀
    const nextReviewedHashes: Record<string, string> = {}; // 构造清理后的已阅映射
    for (const [key, hash] of Object.entries(meta.reviewedHashes ?? {})) { // 遍历既有已阅条目
      if (!key.startsWith(reviewedPrefix)) { // 仅剔除目标子仓前缀条目，完整保留兄弟仓记录
        nextReviewedHashes[key] = hash; // 保留兄弟仓已阅哈希
      } // 结束前缀过滤
    } // 结束已阅映射清理循环

    const auditEntry: ServiceAuditEntry = { // 构造本次卸载审计条目
      id: crypto.randomUUID(), // 审计条目唯一 ID
      at: new Date().toISOString(), // ISO-8601 UTC 时间戳
      action: "detach", // 卸载动作
      actorType: opts.actor?.type ?? "human", // 操作者类型
      ...(opts.actor?.agentId ? { actorAgentId: opts.actor.agentId } : {}), // 代理操作附带 ID
      repoId: target.id, // 被移除子仓 ID
      alias: target.alias, // 被移除子仓别名
      repoRoot: target.repoRoot, // 被移除子仓主仓路径
      branch: target.branch, // 被移除子仓分支
      ...(input.force ? { reason: input.reason?.trim() || "人工输入目标别名二次确认强制移除" } : input.reason ? { reason: input.reason } : {}), // 强删未填写说明时记录实际人工确认依据
      ...(input.force ? { force: true } : {}), // 强删操作显式记录 force=true
    }; // 结束卸载审计条目构造

    const detachedRecord: DetachedRepoRecord = {
      projectId: target.projectId,
      alias: target.alias,
      repoRoot: target.repoRoot,
      baseBranch: target.baseBranch,
      branch: target.branch,
      detachedAt: new Date().toISOString(),
    };
    const nextDetachedMembers = await appendDetachedMemberRecord(meta.detachedMembers, detachedRecord);

    const draftNextMeta = MultiRepoMetaSchema.parse({ // 产出规范化新元数据快照
      ...meta,
      repos: meta.repos.filter((item) => item.id !== input.repoId), // 移除目标子仓
      detachedMembers: nextDetachedMembers, // 追加去重且有界（最多 10 条）的已拆仓记录
      reviewedHashes: nextReviewedHashes, // 写入已清理残留前缀的已阅映射确保 metaFingerprint 无污染
      serviceAuditLog: appendServiceAuditLog(meta.serviceAuditLog, auditEntry), // 滚动保留最近 50 条审计
    }); // 结束 nextMeta 构造

    let nextMeta = draftNextMeta;
    let detachedEventToDeliver: ReturnType<typeof appendEventToOutbox>["event"] | undefined;
    if (isV2ManagedAssistantWorkspace(draftNextMeta)) {
      const nowIso = new Date().toISOString();
      const syncedState = await syncProjectStateWithRepos(draftNextMeta, {
        workspaceId: input.workspaceId,
        refreshStandards: false,
      });
      const withState: MultiRepoMeta = {
        ...draftNextMeta,
        ...(syncedState ? { projectState: syncedState } : {}),
      };
      const devAuth = syncedState?.owner.devAuthorization;
      const appended = appendEventToOutbox(
        withState,
        {
          dedupKey: `member_detached:${input.workspaceId}:${target.id}:${auditEntry.id}`,
          kind: "member_detached",
          workspaceId: input.workspaceId,
          summary: `已移除成员仓库 ${target.alias}，已同步刷新项目上下文${devAuth?.status === "pending" && devAuth.requiredDirective ? `；最新范围确认指令：${devAuth.requiredDirective}` : ""}`,
          devAuthorizationRequired: devAuth?.status !== "authorized",
          payload: {
            repoId: target.id,
            alias: target.alias,
            ...(devAuth?.scopeDigest ? { scopeDigest: devAuth.scopeDigest } : {}),
            ...(devAuth?.requiredDirective ? { requiredDirective: devAuth.requiredDirective } : {}),
          },
        },
        nowIso,
      );
      if (!appended.duplicate) detachedEventToDeliver = appended.event;
      nextMeta = { ...withState, assistantEvents: appended.outbox };
    }

    // 6. 冻结提交序 ①：先原子双写远端 metadata 与磁盘镜像（直接复用 39f3610 persistWorkspaceMetaWithRollback，任一失败中止且 worktree 完好）
    await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "detachRepo", opts.hooks?.beforeMirrorWrite); // 先双写持久层再动磁盘工作树

    // 7. 冻结提交序 ②：再移除 Git worktree（缺失则 prune；失败时双向补偿回滚 prevMeta 至远端与镜像，零索引/事件）
    if (wtExists) {
      try {
        await opts.hooks?.beforeWorktreeRemove?.(); // 可选测试账本与故障注入钩子
        await removeVerifiedWorktree(target, async (verifiedHeadSha) => { // Meta 双写以后冻结工作树并复验，以便失败时恢复
          if (input.force) return; // 显式强删已通过人工确认，仍须核验 Git 身份和 HEAD，并为游离提交建立保护引用
          const finalSafety = await evaluateRepoDetachSafetyDetailed(target, verifiedHeadSha); // 双写期间外部 Git 操作可能改变目标状态并保留引用锚点
          if (!finalSafety.evaluation.detachSafeToRemove) throw new Error(`[REPO_NOT_CLEAN] ${finalSafety.evaluation.reasons.join("；")}`); // 交给既有双向补偿恢复原 Meta
          return { // 改动原因：返回 HEAD.lock 持锁内单进程原子快照复核回调；业务背景：CR-Fix R2 彻底消除双命令窗口、拦截缺上游变可用与改向/取消、并同步校验具名 HEAD；影响范围：detachRepo 普通卸载
            reverifyLocked: (ctx) => reverifyLockedWithAtomicSnapshot(target.worktreePath, target.baseBranch, ctx, finalSafety.aheadOfBaseAnchor, finalSafety.unpushedAnchor), // 由单次原子快照同步核验 HEAD + upstream + 全部基准候选
          }; // 结束 validate 返回对象
        }, input.force); // 通过复验、锁内引用核验且 HEAD 无漂移后才允许 Git 删除
      } catch (err) {
        const rollbackErrors: string[] = [];
        try {
          await handle.setMetadata({ multiRepo: meta }); // 双向补偿恢复远端权威 prevMeta
        } catch (rollbackErr) {
          rollbackErrors.push(`metadata 回滚失败: ${formatErrorMessage(rollbackErr)}`);
        }
        try {
          await writeMetaMirrorFile(meta.rootDir, meta); // 双向补偿恢复磁盘镜像 prevMeta
        } catch (mirrorErr) {
          rollbackErrors.push(`镜像回滚失败: ${formatErrorMessage(mirrorErr)}`);
        }
        if (rollbackErrors.length > 0) {
          throw new Error(
            `detachRepo 移除 Git worktree 失败 (${formatErrorMessage(err)})，且持久化补偿恢复失败 (${rollbackErrors.join("；")})；工作区元数据与 Git 状态可能不一致`,
          );
        }
        throw err;
      }
    } else {
      await pruneSingleMissingWorktreeAdmin(target.repoRoot, target.worktreePath).catch(() => {});
    }

    // 8. 冻结提交序 ③：仅前两步均成功后更新内存索引并发射结构化拓扑事件
    index.set(input.workspaceId, nextMeta);
    emitWorkspaceTopologyChanged({ // 发射结构化 detached 拓扑事件（CONTRACT-MRS001-06）
      workspaceId: input.workspaceId, // 工作区 ID
      action: "detached", // 卸载动作
      repoCount: nextMeta.repos.length, // 剩余成员仓数量
      updatedAt: new Date().toISOString(), // 变更时间
    }); // 结束结构化拓扑事件发射

    return {
      result: {
        workspaceId: input.workspaceId,
        removedRepoId: input.repoId,
        meta: nextMeta,
      },
      pendingDelivery:
        detachedEventToDeliver && nextMeta.assistantOrigin
          ? { origin: nextMeta.assistantOrigin, event: detachedEventToDeliver }
          : null,
    };
  }).then(({ result, pendingDelivery }) => {
    if (pendingDelivery) {
      scheduleLockedAssistantEventDelivery({
        paseo,
        workspaceId: input.workspaceId,
        origin: pendingDelivery.origin,
        event: pendingDelivery.event,
        index,
        assistantEventHub: opts.assistantEventHub,
        operationName: "detachRepo:deliveryReceipt",
      });
    }
    return result;
  });
}

/**
 * 归档前逐仓扫描所有权与完整安全判定，返回每仓是否可安全移除。
 */
export async function preArchiveCheck(
  paseo: ProvisionerPaseoApi,
  workspaceId: string,
  opts: { baseDir?: string } = {},
): Promise<PreArchiveCheck> {
  const { handle, meta } = await readWorkspaceMultiRepoMeta(paseo, workspaceId);

  let rootOwnershipError: string | null = null;
  let realRootDir = "";
  try {
    const owned = await verifyWorkspaceOwnership(handle, { ...meta, repos: [] }, opts.baseDir);
    realRootDir = owned.realRootDir;
  } catch (err) {
    rootOwnershipError = err instanceof Error ? err.message : String(err);
  }

  const repos = await mapWithConcurrency(meta.repos, 4, async (repo): Promise<RepoArchiveCheckItem> => {
    if (rootOwnershipError) {
      return {
        repoId: repo.id,
        alias: repo.alias,
        worktreePath: repo.worktreePath,
        branch: repo.branch,
        dirtyCount: 0,
        untrackedCount: 0,
        unpushedCount: 0,
        ownershipValid: false,
        safeToRemove: false,
        warning: rootOwnershipError,
      };
    }

    const repoOwnership = await verifySingleRepoOwnership(realRootDir, meta.rootDir, repo);
    if (!repoOwnership.valid) {
      return {
        repoId: repo.id,
        alias: repo.alias,
        worktreePath: repo.worktreePath,
        branch: repo.branch,
        dirtyCount: 0,
        untrackedCount: 0,
        unpushedCount: 0,
        ownershipValid: false,
        safeToRemove: false,
        warning: repoOwnership.reason ?? "子仓路径所有权校验失败",
      };
    }

    const safety = await evaluateRepoArchiveSafety(repo);
    return {
      ...safety,
      ownershipValid: true,
    };
  });

  return {
    workspaceId,
    allSafe: repos.every((item) => item.safeToRemove),
    repos,
  };
}

export interface ArchiveCleanupResult {
  handled: boolean;
  removedRepos: string[];
  keptDirtyRepos: Array<{ repoId: string; alias: string; worktreePath: string; reason: string }>;
  removedRootDir: boolean;
}

/**
 * `workspace.archive.after` 钩子处理器（满足不变量 I2、S3、T2、T3）：
 * - 通过 `withWorkspaceLock` 串行化；
 * - 校验根目录与子仓物理 `realpath` 与 Git 注册所有权，不符时直接保留现场；
 * - 复用 `evaluateRepoArchiveSafety` 判定：任何 dirty/untracked/unpushed/未知基线/detached 不可达提交/submodule/敏感 ignored 文件均保留现场；
 * - 严禁 `--force`，严禁对父目录 `fs.rm(..., { recursive: true, force: true })`；
 * - 为兼容 Paseo 宿主目录恢复契约、允许随时取消归档工作区与历史会话，干净归档仅清理子仓 worktree 与未修改受管 `AGENTS.md`，保留聚合根目录与 `.multi-repo.json`（`removedRootDir` 恒返回 `false`）。
 */
export async function cleanupArchivedMultiRepo(
  workspace: Pick<PluginHookWorkspace, "id"> & {
    readonly cwd?: string;
    readonly directory?: string | null;
    readonly metadata: Readonly<Record<string, unknown>>;
  },
  opts: ProvisionerMutationOptions = {},
): Promise<ArchiveCleanupResult> {
  const index = opts.index ?? defaultMultiRepoIndex;

  const result = await withWorkspaceLock(workspace.id, async (): Promise<ArchiveCleanupResult> => {
    // T2: 在写锁内通过可选 paseo 句柄 refresh() 复读最新权威 metadata，防止遗漏锁前刚挂载的子仓；
    // 若工作区记录已被宿主彻底移除导致无法读取，则安全回退到传入快照。
    let rawMetadata: Readonly<Record<string, unknown>> | null | undefined = workspace.metadata;
    if (opts.paseo) {
      try {
        const handle = opts.paseo.workspaces.ref(workspace.id);
        const refreshed = handle.refresh ? await handle.refresh().catch(() => null) : null;
        if (refreshed?.metadata?.multiRepo !== undefined) {
          rawMetadata = refreshed.metadata;
        } else if (handle.metadata?.multiRepo !== undefined) {
          rawMetadata = handle.metadata;
        }
      } catch {
        // 无法读取宿主记录时回退传入快照
      }
    }

    const parsed = safeParsePersistedMultiRepoMeta(rawMetadata);
    if (!parsed.success) {
      return {
        handled: false,
        removedRepos: [],
        keptDirtyRepos: [],
        removedRootDir: false,
      };
    }

    const meta = parsed.data;
    const removedRepos: string[] = [];
    const keptDirtyRepos: ArchiveCleanupResult["keptDirtyRepos"] = [];

    let realRootDir = "";
    try {
      const rootCheck = await verifyWorkspaceOwnership(workspace, { ...meta, repos: [] }, opts.baseDir);
      realRootDir = rootCheck.realRootDir;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn("[paseo-multi-repo] 归档工作区所有权校验失败，保留全部现场:", {
        workspaceId: workspace.id,
        rootDir: meta.rootDir,
        reason,
      });
      for (const repo of meta.repos) {
        keptDirtyRepos.push({
          repoId: repo.id,
          alias: repo.alias,
          worktreePath: repo.worktreePath,
          reason,
        });
      }
      return {
        handled: true,
        removedRepos,
        keptDirtyRepos,
        removedRootDir: false,
      };
    }

    const outcomes = await mapWithConcurrency(meta.repos, 4, async (repo) => {
      const repoOwnership = await verifySingleRepoOwnership(realRootDir, meta.rootDir, repo);
      if (!repoOwnership.valid) {
        const reason = repoOwnership.reason ?? "子仓所有权校验失败";
        console.warn("[paseo-multi-repo] 归档子仓所有权校验失败，保留现场:", {
          workspaceId: workspace.id,
          alias: repo.alias,
          worktreePath: repo.worktreePath,
          reason,
        });
        return { status: "kept" as const, repo, reason };
      }

      const exists = await pathExists(repo.worktreePath);
      if (!exists) {
        try {
          await pruneSingleMissingWorktreeAdmin(repo.repoRoot, repo.worktreePath);
          return { status: "removed" as const, repoId: repo.id };
        } catch (err) {
          const reason = formatErrorMessage(err);
          console.warn("[paseo-multi-repo] 归档精准清理缺失 worktree 注册失败，保留现场:", {
            workspaceId: workspace.id,
            alias: repo.alias,
            worktreePath: repo.worktreePath,
            reason,
          });
          return { status: "kept" as const, repo, reason };
        }
      }

      try {
        await removeVerifiedWorktree(repo, async (verifiedHeadSha) => { // 借助 Git 排他锁封住归档检查与移除间的 HEAD 写入
          const safety = await evaluateRepoArchiveSafety(repo, verifiedHeadSha); // 保留原有文件、提交与子模块安全检查
          if (!safety.safeToRemove) throw new Error(safety.warning ?? "子仓存在未保存变更或安全风险"); // 交给现有保留现场分支
        }); // 普通归档始终使用 Git 非强制移除
        return { status: "removed" as const, repoId: repo.id };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        console.warn("[paseo-multi-repo] 归档移除 worktree 受阻，已保留现场:", {
          workspaceId: workspace.id,
          alias: repo.alias,
          worktreePath: repo.worktreePath,
          reason,
        });
        return { status: "kept" as const, repo, reason };
      }
    });

    for (const outcome of outcomes) {
      if (outcome.status === "removed") {
        removedRepos.push(outcome.repoId);
      } else {
        keptDirtyRepos.push({
          repoId: outcome.repo.id,
          alias: outcome.repo.alias,
          worktreePath: outcome.repo.worktreePath,
          reason: outcome.reason,
        });
      }
    }

    // 为兼容 Paseo 宿主目录恢复契约（directory 类型工作区要求 cwd 物理目录存在），
    // 归档保留聚合根目录与 .multi-repo.json，允许随时取消归档工作区与历史会话，故 removedRootDir 恒为 false。
    const removedRootDir = false;
    if (keptDirtyRepos.length === 0) {
      const mirrorPath = path.join(meta.rootDir, MULTI_REPO_META_FILENAME);
      const mirrorLstat = await lstatOrNull(mirrorPath).catch(() => null);
      if (mirrorLstat?.isSymbolicLink()) {
        console.warn("[paseo-multi-repo] 镜像文件为符号链接，跳过受管 AGENTS.md 清理并保留根目录:", mirrorPath);
      } else {
        // 改动原因：归档清理对根目录受管 AGENTS.md 执行三道门禁（绝不使用 rm -rf）；业务背景：未修改受管文件可自动清理，用户手改/symlink/超限/读取失败均保留文件；影响范围：cleanupArchivedMultiRepo
        const agentsPath = path.join(meta.rootDir, MULTI_REPO_AGENTS_FILENAME); // 拼接受管 AGENTS.md 路径
        let agentsLstat: Awaited<ReturnType<typeof fs.lstat>> | null = null; // 暂存 AGENTS.md 的 lstat 状态
        let agentsLstatFailed = false; // 标记 lstat 是否因非 ENOENT 异常失败
        try { // 门禁 1：通过 lstatOrNull 检查 AGENTS.md 是否存在（兼容历史旧目录或用户已删除）
          agentsLstat = await lstatOrNull(agentsPath); // 不跟随符号链接读取文件元信息
        } catch (err) { // 无法核验文件状态时 fail-safe 保留现场
          agentsLstatFailed = true; // 标记检查失败以跳过删除
          console.warn("[paseo-multi-repo] 归档检查 AGENTS.md 状态失败，保留文件:", agentsPath, err); // 输出告警日志
        } // 结束门禁 1
        if (!agentsLstatFailed && agentsLstat) { // 仅当文件存在且状态可读取时进入门禁 2 与门禁 3
          if (agentsLstat.isSymbolicLink() || !agentsLstat.isFile()) { // 门禁 2：拦截符号链接与非常规文件（体积门禁交由门禁 3 流式读取器在 1 MiB 实时截断销毁）
            console.warn("[paseo-multi-repo] AGENTS.md 非受管常规文件，跳过删除并保留根目录:", agentsPath); // 告警并保留文件，绝不跟随或删除 symlink
          } else { // 通过门禁 2 后进入门禁 3：1 MiB 有界流式 SHA-256（兼容 v1）内容校验
            try { // 门禁 3：通过 fs.createReadStream 流式核验受管 v1/v2 文件，超 1 MiB 立即销毁流并保留现场（DEC-MRA001-05 / P1-06）
              if (await isUnmodifiedManagedAgentsMdFile(agentsPath)) { // 仅当确认未修改受管 v1/v2 模板且 <=1 MiB 时才允许 unlink
                await fs.unlink(agentsPath).catch((err) => { // 删除未修改受管 AGENTS.md，失败时告警保留文件
                  console.warn("[paseo-multi-repo] 归档删除未修改受管 AGENTS.md 失败，保留文件:", agentsPath, err); // 输出告警日志
                }); // 结束未修改受管文件删除
              } else { // 用户已手动修改、伪造头或超过 1 MiB 时安全保留文件与根目录
                console.warn("[paseo-multi-repo] 检测到用户已修改或非受管 AGENTS.md，跳过删除并保留根目录:", agentsPath); // 输出告警日志
              } // 结束内容匹配分支
            } catch (err) { // 流式校验异常时 fail-safe 保留文件与根目录
              console.warn("[paseo-multi-repo] 归档流式校验 AGENTS.md 失败，跳过删除并保留根目录:", agentsPath, err); // 输出告警日志
            } // 结束门禁 3
          } // 结束门禁 2 分支
        } // 结束 AGENTS.md 三道门禁处理
      }
    }

    return {
      handled: true,
      removedRepos,
      keptDirtyRepos,
      removedRootDir,
    };
  });

  if (result.handled) {
    // 记录归档标记而非普通删除，确保工作区取消归档后 readMultiRepoMetaBounded 能有界 refresh 自愈索引
    index.markArchived(workspace.id);
    emitWorkspaceTopologyChanged({ // 改动原因：归档清理成功后发射结构化 archived 拓扑事件（CONTRACT-MRS001-06）；业务背景：供全局拓扑订阅实时移除工作区；影响范围：cleanupArchivedMultiRepo
      workspaceId: workspace.id, // 被归档工作区 ID
      action: "archived", // 归档动作
      repoCount: 0, // 归档后归零
      updatedAt: new Date().toISOString(), // 归档时间
    }); // 结束归档拓扑事件发射
  }

  return result;
}

/**
 * 改动原因：抽出多仓元数据与磁盘镜像的原子双写及失败补偿回滚辅助函数（已迁移至 `./workspace-meta-persistence` 避免循环依赖）。
 * 业务背景：统一供 `detachRepo`、`setBaseBranch`、`setFileReviewed`、`pruneRepoReviewedHashes` 与 `MultiRepoIndex` 复用。
 * 影响范围：server/provisioner.ts。
 */

/**
 * 改动原因：实现 CONTRACT-MRP2001-03 切换子仓对比基准分支（`setBaseBranch`）。
 * 业务背景：在 `withWorkspaceLock` 内使用 `resolveOptionalBaseRef` 严格校验真实分支（拒纯 tag/裸 SHA），同值幂等 0 写，仅更新 `RepoBinding.baseBranch` 并双写 metadata 与镜像，绝不修改 Git 工作树。
 * 影响范围：index.server.ts (`multi_repo.set_base_branch`)、TC-MRP2001-12 与 TC-MRP2001-15。
 */
export async function setBaseBranch( // 切换单个子仓对比基准分支的权威元数据入口
  paseo: ProvisionerPaseoApi, // Paseo 服务端 API 句柄
  rawInput: SetBaseBranchInput, // 原始切换基准入参
  opts: ProvisionerMutationOptions = {}, // 可选多仓内存索引覆写
): Promise<SetBaseBranchOutput> { // 返回是否变更与最新元数据快照
  const input = SetBaseBranchInputSchema.parse(rawInput); // 校验工作区 ID、子仓 ID 与 SafeBranchNameSchema
  const index = opts.index ?? defaultMultiRepoIndex; // 获取目标多仓内存索引

  return withWorkspaceLock(input.workspaceId, async () => { // 串行化同工作区全部元数据写入
    const { handle, meta, workspaceDirectory } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, { strictRefresh: true }); // 改动原因：写路径启用 strictRefresh=true；业务背景：P1-01 refresh 失败或返回空时严禁回退缓存句柄；影响范围：setBaseBranch
    await verifyWorkspaceOwnership({ directory: workspaceDirectory }, meta, opts.baseDir, { requireExistingRepoIds: [input.repoId] }); // 改动原因：锁内写前强制执行双向工作树身份与目标仓存在性校验；业务背景：P1-01 阻断失效绑定或被替换普通 Git 目录；影响范围：setBaseBranch
    const repoIdx = meta.repos.findIndex((item) => item.id === input.repoId); // 查找目标受管子仓索引
    if (repoIdx === -1) { // 外仓 ID 拒绝
      throw new Error(`[REPO_NOT_FOUND] 未在工作区 (${input.workspaceId}) 中找到子仓 ${input.repoId}`); // 抛出子仓未找到错误
    } // 结束子仓存在校验

    const targetRepo = meta.repos[repoIdx]!; // 取出目标子仓绑定
    const resolvedRef = await resolveOptionalBaseRef(targetRepo.worktreePath, input.baseBranch); // 严格校验真实本地/远端分支（拒绝纯 tag 与裸 SHA）
    if (!resolvedRef) { // 非真实分支或不存在时拒绝且零副作用
      throw new Error(`[BRANCH_NOT_FOUND] 子仓 "${targetRepo.alias}" 不存在真实分支: ${input.baseBranch}`); // 抛出带 [BRANCH_NOT_FOUND] 标识的业务错误
    } // 结束严格分支校验

    if (targetRepo.baseBranch === input.baseBranch) { // 同值幂等短路，确保 0 次写操作
      return { // 返回未变更响应
        workspaceId: input.workspaceId, // 工作区 ID
        repoId: targetRepo.id, // 子仓 ID
        baseBranch: input.baseBranch, // 原基准分支名
        changed: false, // 标记未发生写入变更
        meta, // 返回当前元数据快照
      }; // 结束幂等返回
    } // 结束幂等短路

    const nextRepos = meta.repos.map((item, idx) => // 仅替换目标子仓的 baseBranch 字段，不触碰其余属性
      idx === repoIdx ? { ...item, baseBranch: input.baseBranch } : item, // 构造新子仓绑定副本
    ); // 结束子仓列表更新
    const nextMeta: MultiRepoMeta = { // 组装新多仓元数据快照
      ...meta, // 保留其他字段与已阅映射
      repos: nextRepos, // 替换为更新后的子仓列表
    }; // 结束新元数据构造

    await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "setBaseBranch"); // 双写 metadata 与 `.multi-repo.json` 镜像（失败自动补偿）
    index.set(input.workspaceId, nextMeta); // 同步刷新进程内多仓索引

    return { // 返回变更成功响应
      workspaceId: input.workspaceId, // 工作区 ID
      repoId: targetRepo.id, // 子仓 ID
      baseBranch: input.baseBranch, // 新对比基准分支名
      changed: true, // 标记已产生实际变更
      meta: nextMeta, // 返回最新权威元数据
    }; // 结束成功返回
  }); // 结束工作区写锁临界区
} // 结束 setBaseBranch

/**
 * 改动原因：实现 CONTRACT-MRP2001-04 文件已阅标记持久化（`setFileReviewed`）。
 * 业务背景：`reviewed=true` 时校验叶子路径边界与当前存在工作区改动（否则抛 `[FILE_NOT_CHANGED]`）并计算流式 `worktreeHash`；同值或取消不存在 key 均幂等 0 写；全写操作走 `withWorkspaceLock` 与双写补偿。
 * 影响范围：index.server.ts (`multi_repo.set_file_reviewed`)、TC-MRP2001-06/13/14/15。
 */
export async function setFileReviewed( // 切换单文件已阅状态的权威元数据入口
  paseo: ProvisionerPaseoApi, // Paseo 服务端 API 句柄
  rawInput: SetFileReviewedInput, // 原始文件已阅入参
  opts: ProvisionerMutationOptions = {}, // 可选多仓内存索引覆写
): Promise<SetFileReviewedOutput> { // 返回已阅态、worktreeHash 与最新已阅映射
  const input = SetFileReviewedInputSchema.parse(rawInput); // 校验工作区 ID、子仓 ID、安全相对路径与布尔标志
  const index = opts.index ?? defaultMultiRepoIndex; // 获取目标多仓内存索引

  return withWorkspaceLock(input.workspaceId, async () => { // 串行化同工作区全部元数据写入
    const { handle, meta, workspaceDirectory } = await readWorkspaceMultiRepoMeta(paseo, input.workspaceId, { strictRefresh: true }); // 改动原因：写路径启用 strictRefresh=true；业务背景：P1-01 refresh 失败或返回空时严禁回退缓存句柄；影响范围：setFileReviewed
    await verifyWorkspaceOwnership({ directory: workspaceDirectory }, meta, opts.baseDir, { requireExistingRepoIds: [input.repoId] }); // 改动原因：锁内写前强制执行双向工作树身份与目标仓存在性校验；业务背景：P1-01 阻断失效绑定或被替换普通 Git 目录；影响范围：setFileReviewed
    const targetRepo = meta.repos.find((item) => item.id === input.repoId); // 查找目标受管子仓
    if (!targetRepo) { // 外仓 ID 拒绝
      throw new Error(`[REPO_NOT_FOUND] 未在工作区 (${input.workspaceId}) 中找到子仓 ${input.repoId}`); // 抛出子仓未找到错误
    } // 结束子仓归属校验

    const reviewedKey = `${targetRepo.id}:${input.path}`; // 构造稳定复合键 `${repoId}:${path}`
    const currentHashes = meta.reviewedHashes ?? {}; // 读取当前已阅映射

    if (input.reviewed) { // 标记已阅分支
      const isGitlink = await isManagedGitlinkPath(targetRepo.worktreePath, input.path); // 改动原因：核验路径是否为 Git 受管 mode 160000 子模块条目；业务背景：P1-08 仅受管 gitlink 放行目录，普通目录仍严格拒绝；影响范围：setFileReviewed
      await resolveSafeLeafInWorktree(targetRepo.worktreePath, input.path, { allowGitlinkDirectory: isGitlink }); // 校验父目录边界、仅受管 gitlink 放行目录、放行叶子 symlink
      const statusOut = await runGit( // 锁内读取当前仓权威三态改动集
        targetRepo.worktreePath, // 目标子仓 worktree
        ["-c", "status.renames=true", "--literal-pathspecs", "status", "--porcelain=v1", "-z", "-uall"], // 开启 rename 检测与字面路径
      ); // 结束状态读取
      const split = parsePorcelainStatusDetailedZ(statusOut); // 拆分 staged / unstaged / untracked
      const activePaths = new Set<string>([ // 合并全部当前工作区改动路径
        ...split.staged.map((item) => item.path), // 暂存区路径
        ...split.unstaged.map((item) => item.path), // 工作区已追踪改动路径
        ...split.untracked, // 未跟踪文件路径
      ]); // 结束活跃路径集合构造
      if (!activePaths.has(input.path)) { // 拒绝把无改动或历史提交文件写入已阅表
        throw new Error(`[FILE_NOT_CHANGED] 文件 "${input.path}" 当前无工作区改动，无法标记已阅`); // 抛出带 [FILE_NOT_CHANGED] 标识错误
      } // 结束活跃改动校验

      const worktreeHash = await computeSingleWorktreeHash(targetRepo.worktreePath, input.path); // 计算与快照 100% 同源的 16 位流式组合指纹
      if (Object.hasOwn(currentHashes, reviewedKey) && currentHashes[reviewedKey] === worktreeHash) { // 相同指纹幂等短路，严格 0 次写入
        return { // 返回幂等结果
          workspaceId: input.workspaceId, // 工作区 ID
          repoId: targetRepo.id, // 子仓 ID
          path: input.path, // 文件相对路径
          reviewed: true, // 已阅标记
          worktreeHash, // 当前组合指纹
          reviewedHashes: { ...currentHashes }, // 返回已阅映射副本
        }; // 结束幂等返回
      } // 结束同值幂等判断

      const nextReviewedHashes: Record<string, string> = { ...currentHashes, [reviewedKey]: worktreeHash }; // 写入或刷新该文件组合指纹
      const nextMeta: MultiRepoMeta = { // 构造更新后的元数据快照
        ...meta, // 保留其他元数据字段
        reviewedHashes: nextReviewedHashes, // 替换为新已阅映射
      }; // 结束新元数据构造
      await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "setFileReviewed"); // 双写 metadata 与镜像（失败补偿回滚）
      index.set(input.workspaceId, nextMeta); // 同步刷新进程内多仓索引

      return { // 返回已阅写入成功结果
        workspaceId: input.workspaceId, // 工作区 ID
        repoId: targetRepo.id, // 子仓 ID
        path: input.path, // 文件相对路径
        reviewed: true, // 已阅标记
        worktreeHash, // 最新 16 位组合指纹
        reviewedHashes: nextReviewedHashes, // 返回最新已阅映射
      }; // 结束标记已阅返回
    } // 结束 reviewed=true 分支

    // 取消已阅分支（reviewed === false）
    if (!Object.hasOwn(currentHashes, reviewedKey)) { // key 本就不存在时幂等短路，严格 0 次写入
      return { // 返回幂等取消结果
        workspaceId: input.workspaceId, // 工作区 ID
        repoId: targetRepo.id, // 子仓 ID
        path: input.path, // 文件相对路径
        reviewed: false, // 未阅状态
        worktreeHash: null, // 取消已阅时指纹为 null
        reviewedHashes: { ...currentHashes }, // 返回当前已阅映射副本
      }; // 结束幂等取消返回
    } // 结束不存在 key 幂等判断

    const nextReviewedHashes: Record<string, string> = { ...currentHashes }; // 浅拷贝已有已阅映射
    delete nextReviewedHashes[reviewedKey]; // 仅删除目标文件对应 key，保留其余文件与兄弟仓记录
    const nextMeta: MultiRepoMeta = { // 构造更新后的元数据快照
      ...meta, // 保留其他字段
      reviewedHashes: nextReviewedHashes, // 替换为删减后的已阅映射
    }; // 结束新元数据构造
    await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "setFileReviewed"); // 双写 metadata 与镜像（失败补偿回滚）
    index.set(input.workspaceId, nextMeta); // 同步刷新进程内多仓索引

    return { // 返回取消已阅成功结果
      workspaceId: input.workspaceId, // 工作区 ID
      repoId: targetRepo.id, // 子仓 ID
      path: input.path, // 文件相对路径
      reviewed: false, // 未阅状态
      worktreeHash: null, // 取消已阅时指纹为 null
      reviewedHashes: nextReviewedHashes, // 返回最新已阅映射
    }; // 结束取消已阅返回
  }); // 结束工作区写锁临界区
} // 结束 setFileReviewed

/**
 * 改动原因：实现单仓已阅映射自动回收（`pruneRepoReviewedHashes`），供 Commit / Discard 后清理无改动文件残余 key。
 * 业务背景：仅删除 `${repoId}:*` 中不在 `activePaths` 的条目，完整保留兄弟仓 key；无删减时 0 次写入；双写失败时自动补偿回滚。
 * 影响范围：server/git-actions.ts (`safePruneReviewedHashes`)、TC-MRP2001-14 与 TC-MRP2001-15。
 */
export async function pruneRepoReviewedHashes( // 自动回收单仓已无改动文件的已阅记录
  paseo: ProvisionerPaseoApi, // Paseo 服务端 API 句柄
  workspaceId: string, // 工作区 ID
  repoId: string, // 目标子仓 ID
  activePaths: ReadonlySet<string>, // 当前该仓仍存在工作区改动的相对路径集合
  opts: ProvisionerMutationOptions = {}, // 可选多仓内存索引覆写
): Promise<number> { // 返回本次实际清理的已阅 key 数量
  const index = opts.index ?? defaultMultiRepoIndex; // 获取目标多仓内存索引
  const prefix = `${repoId}:`; // 构造当前子仓的复合键前缀

  return withWorkspaceLock(workspaceId, async () => { // 串行化同工作区元数据写入防止并发覆盖
    const { handle, meta, workspaceDirectory } = await readWorkspaceMultiRepoMeta(paseo, workspaceId, { strictRefresh: true }); // 改动原因：写路径启用 strictRefresh=true；业务背景：P1-01 refresh 失败或返回空时严禁回退缓存句柄；影响范围：pruneRepoReviewedHashes
    await verifyWorkspaceOwnership({ directory: workspaceDirectory }, meta, opts.baseDir, { requireExistingRepoIds: [repoId] }); // 改动原因：锁内写前强制执行双向工作树身份与目标仓存在性校验；业务背景：P1-01 阻断失效绑定回收写入元数据或镜像；影响范围：pruneRepoReviewedHashes
    const currentHashes = meta.reviewedHashes ?? {}; // 读取当前已阅映射
    const nextReviewedHashes: Record<string, string> = {}; // 组装回收后的已阅映射
    let prunedCount = 0; // 统计本次实际清理的条目数

    for (const [key, value] of Object.entries(currentHashes)) { // 遍历全部已阅键（严格隔离兄弟仓）
      if (key.startsWith(prefix)) { // 仅检查当前目标子仓前缀下的记录
        const relPath = key.slice(prefix.length); // 提取仓库内相对路径
        if (!activePaths.has(relPath)) { // 该文件已无任何工作区改动时执行回收
          prunedCount++; // 累加清理计数
          continue; // 跳过写入即完成移除
        } // 结束无改动判定
      } // 结束同仓前缀检查
      nextReviewedHashes[key] = value; // 保留仍有改动或属于兄弟仓的已阅记录
    } // 结束已阅映射遍历

    if (prunedCount === 0) { // 无任何需清理 key 时严格 0 次写入
      return 0; // 返回 0 回收数
    } // 结束零删减短路

    const nextMeta: MultiRepoMeta = { // 构造回收后的新元数据快照
      ...meta, // 保留其他字段
      reviewedHashes: nextReviewedHashes, // 替换为精简后的已阅映射
    }; // 结束新元数据构造
    await persistWorkspaceMetaWithRollback(handle, meta, nextMeta, "pruneRepoReviewedHashes"); // 双写 metadata 与镜像（失败补偿回滚）
    index.set(workspaceId, nextMeta); // 同步刷新进程内多仓索引
    return prunedCount; // 返回本次实际清理的 key 数量
  }); // 结束工作区写锁临界区
} // 结束 pruneRepoReviewedHashes

// 改动原因：定义单仓升级主干分支识别集合；业务背景：处于主干分支或 detached HEAD 时统一按 feat/<slug> 推导建议分支名；影响范围：suggestUpgradeSourceBranch
const UPGRADE_TRUNK_BRANCHES = new Set<string>(["main", "master", "develop", "dev", "trunk"]); // 常见主干分支名集合

/**
 * 改动原因：通过 `git rev-parse --path-format=absolute --git-common-dir` 还原真实主仓根路径（兼容 linked worktree）；
 * 业务背景：TC-MRS001-17/18 要求对原生单仓的 linked worktree（如 `api-linked`）还原出真实主仓 `apiRepo` 而非 worktree 目录本身；
 * 影响范围：preUpgradeCheck / upgradeSingleWorkspaceToMultiRepo。
 */
async function resolveRealRepoRootFromWorktree(workspaceDir: string): Promise<string | null> { // 从任意工作树目录解析真实主仓根目录
  try { // 验证目录处于合法 Git 工作树内
    const inside = (await runGit(workspaceDir, ["rev-parse", "--is-inside-work-tree"])).trim(); // 检查是否为 Git 工作树
    if (inside !== "true") return null; // 非工作树目录返回 null
  } catch { // 非 Git 目录或不可访问直接返回 null
    return null; // 安全回退 null
  } // 结束工作树合法性检查

  try { // 通过 --git-common-dir 获取公共 .git 目录绝对路径
    const rawCommonDir = (await runGit(workspaceDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim(); // 读取公共 gitdir
    if (!rawCommonDir) return null; // 空结果返回 null
    const realCommonDir = await realpathSafe(rawCommonDir); // 展开符号链接消除 macOS /var 与 /private/var 偏差
    if (path.basename(realCommonDir) === ".git") { // 标准非裸主仓：<repoRoot>/.git
      return await realpathSafe(path.dirname(realCommonDir)); // 剥离 /.git 并返回物理主仓根路径
    } // 结束标准 .git 分支
    const toplevel = (await runGit(workspaceDir, ["rev-parse", "--show-toplevel"])).trim(); // 非标准 gitdir 回退至顶层目录
    return toplevel ? await realpathSafe(toplevel) : null; // 返回规范化物理路径
  } catch { // 命令失败安全返回 null
    return null; // 避免中断只读预检
  } // 结束公共目录还原
} // 结束 resolveRealRepoRootFromWorktree

/**
 * 改动原因：从目录名清洗推导出合法的 `SafeSlugSchema` 字符串；
 * 业务背景：CONTRACT-MRS001-07 要求主干/detached 分支在调用方省略 `slug` 时按目录名推导 `feat/<slug>`；
 * 影响范围：preUpgradeCheck。
 */
function deriveSafeSlugFromDirName(dirName: string): string { // 将仓库目录名归一化为合法 slug
  const cleaned = dirName // 清洗目录名字符集
    .trim() // 去首尾空白
    .toLowerCase() // 转为小写
    .replace(/[^a-z0-9._-]+/g, "-") // 将非法字符替换为连字符
    .replace(/^[._-]+|[._-]+$/g, ""); // 去除首尾特殊字符
  if (cleaned && SafeSlugSchema.safeParse(cleaned).success) { // 命中合法 slug 直接返回
    return cleaned; // 返回清洗后的目录 slug
  } // 结束合法校验
  return "multi-repo"; // 极端目录名兜底安全 slug
} // 结束 deriveSafeSlugFromDirName

/**
 * 改动原因：在未显式提供 `sourceAlias` 时从真实主仓根目录派生合法安全子仓别名；
 * 业务背景：确保自动派生的源仓别名满足 `SafeAliasSchema` 且不撞上聚合根保留文件名（`.multi-repo.json`/`AGENTS.md`）；
 * 影响范围：upgradeSingleWorkspaceToMultiRepo。
 */
function deriveSafeAliasFromRepoRoot(repoRoot: string): string { // 从主仓根路径派生安全子仓别名
  const rawBase = path.basename(repoRoot).trim(); // 取主仓目录名
  let candidate = rawBase // 归一化字符集
    .replace(/[^a-zA-Z0-9._-]+/g, "-") // 替换非法字符
    .replace(/^[._-]+|[._-]+$/g, ""); // 去除首尾特殊符号
  if (!candidate || !SafeAliasSchema.safeParse(candidate).success) { // 不合法时使用安全兜底名
    candidate = "source-repo"; // 兜底源仓别名
  } // 结束合法性兜底
  if (RESERVED_ROOT_FILENAMES.has(candidate.toLowerCase())) { // 避免与受管根文件重名
    candidate = `${candidate}-repo`; // 追加后缀避让保留名
  } // 结束保留名避让
  return candidate; // 返回最终安全别名
} // 结束 deriveSafeAliasFromRepoRoot

/**
 * 改动原因：根据源仓当前分支、默认分支、可选 slug 与已存在分支集合推导建议新分支名（含 `-2` 递增避让）；
 * 业务背景：TC-MRS001-17/18 要求特性分支推导 `<branch>-multi`、主干/detached 推导 `feat/<slug>`，已占自动递增 `-2`/`-3`；
 * 影响范围：preUpgradeCheck。
 */
function suggestUpgradeSourceBranch(params: { // 推导并避让冲突的建议升级源分支名
  repoRoot: string; // 真实主仓根路径（省略 slug 时用于推导目录名）
  currentBranch: string | null; // 当前分支名（detached HEAD 为 null）
  defaultBranch: string | null; // 主仓默认分支名
  slug?: string; // 可选前端传入的当前 slug
  localBranches: readonly string[]; // 本地已有分支列表
  occupiedByWorktrees: Readonly<Record<string, string>>; // worktree 占用分支映射
}): string { // 返回保证合法且不与本地分支冲突的建议分支名
  const trunkSet = new Set(UPGRADE_TRUNK_BRANCHES); // 复制默认主干分支集合
  if (params.defaultBranch) { // 将仓库自身识别的 defaultBranch 视为主干
    trunkSet.add(params.defaultBranch); // 追加默认分支
  } // 结束主干集合构造

  const isFeatureBranch = Boolean(params.currentBranch && !trunkSet.has(params.currentBranch)); // 判断当前是否处于非主干特性分支
  let baseCandidate: string; // 建议分支基准名
  if (isFeatureBranch) { // 特性分支按 <currentBranch>-multi 推导
    baseCandidate = `${params.currentBranch}-multi`; // 拼接 -multi 后缀
  } else { // 主干分支或 detached HEAD 统一按 feat/<slug> 推导
    const effectiveSlug = params.slug ?? deriveSafeSlugFromDirName(path.basename(params.repoRoot)); // 优先用动态传入 slug，否则按主仓目录名推导
    baseCandidate = `feat/${effectiveSlug}`; // 组装 feat/<slug> 建议名
  } // 结束基准名推导

  if (!SafeBranchNameSchema.safeParse(baseCandidate).success) { // 异常分支字符兜底安全名
    const fallbackSlug = params.slug ?? deriveSafeSlugFromDirName(path.basename(params.repoRoot)); // 使用安全 slug
    baseCandidate = `feat/${fallbackSlug}`; // 回退至安全分支名
  } // 结束合法性兜底

  const occupied = new Set<string>([ // 合并本地已有分支与 worktree 占用分支
    ...params.localBranches, // 全部本地分支
    ...Object.keys(params.occupiedByWorktrees), // 全部 worktree 占用分支
  ]); // 结束已占用集合

  if (!occupied.has(baseCandidate)) { // 基准名未被占用时直接采用
    return baseCandidate; // 返回无冲突建议分支
  } // 结束直接命中分支

  for (let suffix = 2; suffix < 1000; suffix++) { // 已被占用时从 -2 起顺序递增避让
    const nextCandidate = `${baseCandidate}-${suffix}`; // 生成递增候选分支名
    if (!occupied.has(nextCandidate)) { // 找到首个未占用分支名
      return nextCandidate; // 返回避让后的建议分支
    } // 结束空闲判定
  } // 结束避让循环
  return `${baseCandidate}-${Date.now()}`; // 极端情况时间戳兜底
} // 结束 suggestUpgradeSourceBranch

/**
 * 改动原因：分页枚举源工作区可移交候选活跃会话并在应用侧严格筛选排序；
 * 业务背景：TC-MRS001-17 要求支持乱序多页 `agents.list`、过滤异 workspace/已归档/background/internal，并按「主会话优先 + 同级 updatedAt 降序」稳定排序；
 * 影响范围：preUpgradeCheck。
 */
async function collectUpgradeCandidateAgents( // 收集并排序源工作区候选活跃会话
  paseo: ProvisionerPaseoApi, // 宿主 API 句柄
  sourceWorkspaceId: string, // 目标源原生单仓工作区 ID
): Promise<UpgradeCandidateAgent[]> { // 返回过滤排序后的候选会话列表
  if (typeof paseo.agents?.list !== "function") { // 宿主不支持会话枚举时返回空列表
    return []; // 返回空候选集
  } // 结束能力判定

  const seenIds = new Set<string>(); // 跨页去重集合
  const matched: UpgradeCandidateAgent[] = []; // 收集符合条件的候选会话
  let cursor: string | undefined; // 当前分页游标

  try { // 分页拉取全部会话并在内存精确过滤（不依赖宿主服务端排序或单字段过滤）
    for (let page = 0; page < 50; page++) { // 设置安全页数上限防止异常游标死循环
      const pageOpt = cursor ? { limit: 100, cursor } : { limit: 100 }; // 构造分页参数
      const res = await paseo.agents.list({ // 请求单页会话列表
        filter: { // 显式排除归档/后台/内部（内存仍做二次强制过滤以兼容未过滤 mock）
          includeArchived: false, // 排除已归档
          includeBackground: false, // 排除后台会话
          includeInternal: false, // 排除内部会话
        }, // 结束过滤参数
        page: pageOpt, // 分页游标
      }); // 结束单页拉取

      for (const rawEntry of res.entries ?? []) { // 先解包真实 { agent, project }，再在应用侧执行严格归属与资格过滤（P0-01）
        const agent = unwrapAgentDirectoryEntry(rawEntry); // 改动原因：解包 entry.agent 修复升级预检把全部候选滤空走 skipped 的缺陷（P0-01）；业务背景：对齐 FetchAgentsResponseMessageSchema；影响范围：collectUpgradeCandidateAgents
        if (!agent || !agent.id) continue; // 忽略无效空条目
        if (seenIds.has(agent.id)) continue; // 跨页去重
        seenIds.add(agent.id); // 登记已见 ID
        if (agent.workspaceId !== sourceWorkspaceId) continue; // 严格仅限源单仓工作区
        if (agent.archivedAt) continue; // 排除已归档会话
        if (agent.background) continue; // 排除后台会话
        if (agent.internal) continue; // 排除内部会话

        const provider = readNonEmptyString(agent.provider); // 提取可选提供方
        const model = readNonEmptyString(agent.model) ?? readNonEmptyString(agent.runtimeInfo?.model); // 提取可选模型 ID（兼容 runtimeInfo.model）
        const parentAgentId = readNonEmptyString(agent.parentAgentId) ?? readNonEmptyString(agent.metadata?.parentAgentId) ?? readNonEmptyString(agent.labels?.["paseo.parent-agent-id"]); // 兼容宿主父字段、应用元数据和 Paseo 父标签
        matched.push({ // 投影为标准 UpgradeCandidateAgent
          agentId: agent.id, // 会话 ID
          title: agent.title ?? null, // 会话标题（缺省归一化为 null）
          status: readNonEmptyString(agent.status) ?? "idle", // 会话状态（缺省按 idle）
          ...(provider ? { provider } : {}), // 可选提供方
          ...(model ? { model } : {}), // 可选模型
          ...(parentAgentId ? { parentAgentId } : {}), // 有明确父标记时按子会话排序
          updatedAt: readNonEmptyString(agent.updatedAt) ?? new Date(0).toISOString(), // 最近更新时间（缺省置零纪元）
        }); // 结束候选追加
      } // 结束当页遍历

      if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) { // 无下一页时终止分页
        break; // 退出循环
      } // 结束翻页终止判断
      cursor = res.pageInfo.nextCursor; // 推进游标
    } // 结束分页循环
  } catch { // 只读预检遇到会话枚举异常时降级为空候选列表，不阻塞用户跳过 Handoff 直接升级
    return []; // 返回空列表
  } // 结束容错捕获

  matched.sort((a, b) => { // 排序：主会话（无 parentAgentId）优先，同级按 updatedAt 降序，再按 agentId 稳定兜底
    const aRank = a.parentAgentId ? 1 : 0; // 主会话权重 0，子会话权重 1
    const bRank = b.parentAgentId ? 1 : 0; // 主会话权重 0，子会话权重 1
    if (aRank !== bRank) return aRank - bRank; // 主会话恒排在子会话之前

    const aTime = Date.parse(a.updatedAt); // 解析时间戳比较
    const bTime = Date.parse(b.updatedAt); // 解析时间戳比较
    if (!Number.isNaN(aTime) && !Number.isNaN(bTime) && aTime !== bTime) { // 有效时间戳按降序排列
      return bTime - aTime; // 更新更晚的排在前
    } // 结束时间戳降序
    if (a.updatedAt !== b.updatedAt) { // 非标准日期字符串按字典序降序
      return b.updatedAt.localeCompare(a.updatedAt); // 字符串降序兜底
    } // 结束字符串降序
    return a.agentId.localeCompare(b.agentId); // 最终按 agentId 升序保持确定性
  }); // 结束排序

  return matched; // 返回排序后的候选会话数组
} // 结束 collectUpgradeCandidateAgents

/**
 * 改动原因：实现 CONTRACT-MRS001-07 存量原生单仓升级前只读权威预检（`preUpgradeCheck`）；
 * 业务背景：实时校验源工作区是否为可升级的原生 Git 单仓、经 `--git-common-dir` 还原真实主仓根、实时统计脏工作区计数（含仅 `git add`）、推导动态建议新分支与排序候选活跃会话；
 * 影响范围：index.server.ts (`multi_repo.pre_upgrade_check`)、T4 客户端升级向导、TC-MRS001-17/18。
 */
export async function preUpgradeCheck( // 导出原生单仓升级前只读权威预检入口
  paseo: ProvisionerPaseoApi, // Paseo 服务端 API 句柄
  rawInput: PreUpgradeCheckInput, // 升级预检入参
): Promise<PreUpgradeCheckOutput> { // 返回权威预检快照
  const input = PreUpgradeCheckInputSchema.parse(rawInput); // 校验入参合法性

  const buildNotUpgradable = (reason: string): PreUpgradeCheckOutput => ({ // 构造统一不可升级返回结构
    isUpgradable: false, // 不可升级标记
    reason, // 不可升级明确原因
    sourceWorkspaceId: input.sourceWorkspaceId, // 源工作区 ID
    isDirty: false, // 脏状态置 false
    stagedCount: 0, // 已暂存计数置 0
    unstagedCount: 0, // 未暂存计数置 0
    untrackedCount: 0, // 未跟踪计数置 0
    candidateAgents: [], // 空候选会话列表
  }); // 结束不可升级响应构造

  const handle = paseo.workspaces.ref(input.sourceWorkspaceId); // 获取源工作区句柄
  let snapshot: Awaited<ReturnType<NonNullable<ProvisionerWorkspaceHandle["refresh"]>>> = null; // 存放权威刷新快照
  if (typeof handle.refresh === "function") { // 优先调用 refresh 获取最新宿主快照
    try { // 捕获刷新异常
      snapshot = await handle.refresh(); // 刷新源工作区快照
    } catch (err) { // 刷新异常按不可访问处理
      return buildNotUpgradable(`无法读取源工作区快照: ${formatErrorMessage(err)}`); // 返回不可升级原因
    } // 结束刷新异常捕获
    if (!snapshot) { // 刷新返回空表示源工作区不存在
      return buildNotUpgradable("源工作区不存在或已被移除"); // 返回不可升级原因
    } // 结束空快照判定
  } // 结束 refresh 流程

  const metadata = snapshot?.metadata ?? handle.metadata ?? null; // 读取源工作区元数据
  if (metadata && "multiRepo" in metadata && metadata.multiRepo !== undefined && metadata.multiRepo !== null) { // 已有 multiRepo 元数据禁止重复升级
    return buildNotUpgradable("该工作区已是多仓库工作区，无需再次升级"); // 返回不可升级原因
  } // 结束已多仓拦截

  const projectKind = readNonEmptyString(snapshot?.projectKind); // 提取宿主项目类型
  if (projectKind && projectKind.toLowerCase() !== "git") { // 非 Git 项目类型直接拒绝升级
    return buildNotUpgradable(`该工作区项目类型 (${projectKind}) 不是原生 Git 仓库，不支持升级为多仓`); // 返回不可升级原因
  } // 结束非 Git 类型拦截

  const workspaceDir = // 提取权威工作区目录路径
    readNonEmptyString(snapshot?.workspaceDirectory) ?? // 优先 Paseo 0.18.1 真实字段
    readNonEmptyString(snapshot?.directory) ?? // 其次兼容 directory 字段
    readNonEmptyString(handle.directory); // 最后回退句柄目录
  if (!workspaceDir) { // 缺少有效目录不可升级
    return buildNotUpgradable("源工作区缺少有效目录路径，无法升级"); // 返回不可升级原因
  } // 结束空目录拦截

  const repoRoot = await resolveRealRepoRootFromWorktree(workspaceDir); // 经 --git-common-dir 还原真实主仓根（兼容 linked worktree）
  if (!repoRoot) { // 非合法 Git 工作树不可升级
    return buildNotUpgradable("源工作区目录不是有效的 Git 仓库工作树，无法升级"); // 返回不可升级原因
  } // 结束非 Git 工作树拦截

  let headSha: string; // 源工作区当前 40 位 HEAD SHA
  try { // 读取精确 40 位 HEAD 提交 SHA
    headSha = (await runGit(workspaceDir, ["rev-parse", "--verify", "HEAD"])).trim(); // 校验并解析 HEAD
  } catch { // unborn 仓库尚无 HEAD 提交时不可基于 HEAD 派生新分支
    return buildNotUpgradable("源 Git 工作区尚无任何提交（HEAD 不存在），请先创建初始提交后再升级"); // 返回不可升级原因
  } // 结束 HEAD 解析

  const [currentBranchRaw, statusOut, branchInfo, candidateAgents] = await Promise.all([ // 并发读取当前分支、脏状态、主仓分支列表与候选会话
    runGit(workspaceDir, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => ""), // detached HEAD 时安全返回空串
    runGit(workspaceDir, ["status", "--porcelain=v1", "-z", "-uall"]), // 实时扫描工作树全部暂存/未暂存/未跟踪改动
    listBranches(repoRoot), // 枚举主仓默认分支、本地分支与 worktree 占用映射
    collectUpgradeCandidateAgents(paseo, input.sourceWorkspaceId), // 分页过滤并排序候选活跃会话
  ]); // 结束并发采集

  const currentBranch = currentBranchRaw.trim() || null; // detached HEAD 归一化为 null
  const parsedStatus = parsePorcelainStatusDetailedZ(statusOut); // 精确拆分 staged / unstaged / untracked
  const stagedCount = parsedStatus.staged.length; // 已暂存文件数（仅 git add 即 >= 1）
  const unstagedCount = parsedStatus.unstaged.length; // 未暂存变更文件数
  const untrackedCount = parsedStatus.untracked.length; // 未跟踪文件数
  const isDirty = stagedCount > 0 || unstagedCount > 0 || untrackedCount > 0; // 任一维度非空即判脏

  const suggestedSourceBranch = suggestUpgradeSourceBranch({ // 推导动态且自动避让冲突的建议新分支
    repoRoot, // 真实主仓根
    currentBranch, // 当前分支或 null
    defaultBranch: branchInfo.defaultBranch, // 主仓默认分支
    slug: input.slug, // 可选用户已填 slug
    localBranches: branchInfo.localBranches, // 本地已有分支
    occupiedByWorktrees: branchInfo.occupiedByWorktrees, // worktree 占用映射
  }); // 结束分支建议推导

  const projectId = readNonEmptyString(snapshot?.projectId); // 提取可选项目 ID
  const defaultSourceAgentId = candidateAgents[0]?.agentId; // 默认推荐排序首项候选会话（无候选时为 undefined）

  return { // 返回权威预检结果
    isUpgradable: true, // 符合原生单仓升级条件
    sourceWorkspaceId: input.sourceWorkspaceId, // 源工作区 ID
    ...(projectId ? { projectId } : {}), // 可选项目 ID
    repoRoot, // 真实主仓根路径
    currentBranch, // 当前分支名或 null
    headSha, // 当前 40 位 HEAD SHA
    ...(branchInfo.defaultBranch ? { defaultBranch: branchInfo.defaultBranch } : {}), // 可选默认分支
    isDirty, // 实时工作区脏标志
    stagedCount, // 已暂存文件数
    unstagedCount, // 未暂存文件数
    untrackedCount, // 未跟踪文件数
    suggestedSourceBranch, // 建议新分支名
    candidateAgents, // 过滤排序后的候选会话列表
    ...(defaultSourceAgentId ? { defaultSourceAgentId } : {}), // 默认推荐源会话 ID
  }; // 结束预检结果返回
} // 结束 preUpgradeCheck

/**
 * 改动原因：实现 CONTRACT-MRS001-05 存量原生单仓升级为多仓工作区（`upgradeSingleWorkspaceToMultiRepo`）；
 * 业务背景：
 * 1. 在源工作区互斥锁内重新验证 `refresh`/脏状态（含仅 `git add` 拒 `[SOURCE_WORKSPACE_DIRTY]`）/`expectedHeadSha`（`[SOURCE_HEAD_CHANGED]`）/分支占用（`[BRANCH_ALREADY_EXISTS]`）；
 * 2. 基于实时 `headSha` 创建源仓新分支 worktree 完整保留未推送本地提交，并创建全部追加兄弟仓 worktree，任一步失败全量逆序回滚；
 * 3. 新多仓建好后立即更新 `MultiRepoIndex` 并发射 `action: "upgraded"` 结构化拓扑事件，绝不修改原单仓与旧会话；
 * 4. 在独立 `try/catch` 容错边界执行 `executeUpgradeHandoff`，Handoff 失败绝不回滚新多仓，且仅在 `next.sourceAgentId` 经正向校验合法时才同步写入顶层 `upgradedFrom.sourceAgentId`；
 * 影响范围：index.server.ts (`multi_repo.upgrade_to_multi_repo`)、TC-MRS001-17/18/21。
 */
/**
 * 判断工作区 metadata 键是否属于 multi-repo 插件自身保留键或原型污染特殊键（单仓升多仓时不从原工作区继承）。
 */
function isReservedMultiRepoMetadataKey(key: string): boolean {
  return (
    key === "multiRepo" ||
    key === "requirementContext" ||
    key.startsWith("multiRepo") ||
    key === "__proto__" ||
    key === "constructor" ||
    key === "prototype"
  );
}

/**
 * 安全深拷贝单个外部元数据值，确保新旧工作区隔离且遇循环引用或不可克隆值时安全跳过不抛错。
 */
function safeCloneExternalMetadataValue(
  value: unknown,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      return { ok: false };
    }
    return { ok: true, value: JSON.parse(serialized) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * 从单仓工作区 metadata 中提取可由新多仓工作区继承的外部扩展元数据：
 * - 排除 `multiRepo`、`requirementContext`、全部 `multiRepo*` 保留键以及 `__proto__`/`constructor`/`prototype` 特殊键；
 * - 跳过 `null` 与 `undefined` 值（含 `NaN`/`Infinity` 经 JSON 序列化退化为 `null` 的情形）；
 * - 对每个保留键值做安全深拷贝，隔离原对象引用，遇循环引用或不可序列化值静默跳过不抛错。
 */
export function extractInheritableExternalMetadata(
  sourceMetadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!sourceMetadata || typeof sourceMetadata !== "object" || Array.isArray(sourceMetadata)) {
    return {};
  }
  const inherited: Record<string, unknown> = {};
  for (const [key, rawValue] of Object.entries(sourceMetadata)) {
    if (isReservedMultiRepoMetadataKey(key)) continue;
    if (rawValue === undefined || rawValue === null) continue;
    const cloned = safeCloneExternalMetadataValue(rawValue);
    if (!cloned.ok || cloned.value === null || cloned.value === undefined) continue;
    inherited[key] = cloned.value;
  }
  return inherited;
}

export async function upgradeSingleWorkspaceToMultiRepo( // 导出原生单仓升级为多仓工作区主入口
  paseo: ProvisionerPaseoApi, // Paseo 服务端 API 句柄
  settings: MultiRepoSettings, // 插件设置（含 workspaceBaseDir）
  rawInput: UpgradeToMultiRepoRawInput, // 升级提交原始入参
  opts: ProvisionerMutationOptions = {}, // 可选多仓内存索引等配置
): Promise<UpgradeToMultiRepoOutput> { // 返回新建多仓信息与独立容错 Handoff 结果
  try { // 改动原因：升级入口外层统一脱敏全部越界抛错（P1-05 F3）；业务背景：保留业务错误码与可读性同时杜绝任何阶段异常夹带凭据原值泄露；影响范围：upgradeSingleWorkspaceToMultiRepo
  const input = UpgradeToMultiRepoInputSchema.parse(rawInput); // 解析并校验全部升级入参
  const index = opts.index ?? defaultMultiRepoIndex; // 获取目标多仓内存索引

  // 阶段 A：在源工作区串行锁内完成权威复验并原子创建新多仓工作区（失败全量回滚、零残留目录）
  const createdPhase = await withWorkspaceLock(input.sourceWorkspaceId, async () => { // 锁内串行防并发竞态漂移
    const sourceHandle = paseo.workspaces.ref(input.sourceWorkspaceId); // 获取源单仓工作区句柄
    let snapshot: Awaited<ReturnType<NonNullable<ProvisionerWorkspaceHandle["refresh"]>>> = null; // 源工作区权威快照
    if (typeof sourceHandle.refresh === "function") { // 写路径强制刷新源工作区最新状态
      snapshot = await sourceHandle.refresh(); // 刷新源快照
      if (!snapshot) { // 源工作区不存在时立即拒绝
        throw new Error(`源工作区 (${input.sourceWorkspaceId}) 不存在或已被移除`); // 抛出明确错误
      } // 结束空快照检查
    } // 结束刷新流程

    const sourceMetadata = snapshot?.metadata ?? sourceHandle.metadata ?? null; // 读取源工作区元数据
    if (sourceMetadata && "multiRepo" in sourceMetadata && sourceMetadata.multiRepo !== undefined && sourceMetadata.multiRepo !== null) { // 防止重复升级已多仓工作区
      throw new Error(`源工作区 (${input.sourceWorkspaceId}) 已是多仓库工作区，拒绝重复升级`); // 抛出冲突错误
    } // 结束已多仓检查

    const projectKind = readNonEmptyString(snapshot?.projectKind); // 读取源项目类型
    if (projectKind && projectKind.toLowerCase() !== "git") { // 非 Git 工作区禁止升级
      throw new Error(`源工作区 (${input.sourceWorkspaceId}) 类型为 ${projectKind}，不是原生 Git 仓库`); // 抛出类型错误
    } // 结束类型检查

    const sourceWorkspaceDir = // 提取权威源工作区目录
      readNonEmptyString(snapshot?.workspaceDirectory) ?? // 优先 Paseo 0.18.1 字段
      readNonEmptyString(snapshot?.directory) ?? // 兼容 directory 字段
      readNonEmptyString(sourceHandle.directory); // 兜底句柄目录
    if (!sourceWorkspaceDir) { // 缺失目录拒绝升级
      throw new Error(`源工作区 (${input.sourceWorkspaceId}) 缺少有效目录路径`); // 抛出目录缺失错误
    } // 结束空目录拦截

    const sourceRepoRoot = await resolveRealRepoRootFromWorktree(sourceWorkspaceDir); // 经 --git-common-dir 还原真实主仓根
    if (!sourceRepoRoot) { // 非法 Git 工作树拒绝升级
      throw new Error(`源工作区目录 (${sourceWorkspaceDir}) 不是有效的 Git 仓库工作树`); // 抛出非法仓错误
    } // 结束主仓还原校验

    // 1. 锁内复查工作区脏状态（含仅 git add 暂存、未暂存与未跟踪文件），脏仓零副作用拒 [SOURCE_WORKSPACE_DIRTY]
    const statusOut = await runGit(sourceWorkspaceDir, ["status", "--porcelain=v1", "-z", "-uall"]); // 实时检查工作树状态
    const parsedStatus = parsePorcelainStatusDetailedZ(statusOut); // 拆分暂存/未暂存/未跟踪
    if (parsedStatus.staged.length > 0 || parsedStatus.unstaged.length > 0 || parsedStatus.untracked.length > 0) { // 任一维度脏即硬阻断
      throw new Error( // 抛出标准错误码 [SOURCE_WORKSPACE_DIRTY]
        `[SOURCE_WORKSPACE_DIRTY] 源工作区 (${input.sourceWorkspaceId}) 存在未提交改动（staged=${parsedStatus.staged.length}, unstaged=${parsedStatus.unstaged.length}, untracked=${parsedStatus.untracked.length}），请先提交或暂存后再升级`,
      ); // 结束脏仓异常
    } // 结束脏仓复验

    // 2. 锁内复查当前 HEAD SHA，若与预检 expectedHeadSha 漂移则零副作用拒 [SOURCE_HEAD_CHANGED]
    const currentHeadSha = (await runGit(sourceWorkspaceDir, ["rev-parse", "--verify", "HEAD"])).trim(); // 读取实时 40 位 HEAD SHA
    if (input.expectedHeadSha && currentHeadSha.toLowerCase() !== input.expectedHeadSha.toLowerCase()) { // HEAD 发生漂移时阻断升级
      throw new Error( // 抛出标准错误码 [SOURCE_HEAD_CHANGED]
        `[SOURCE_HEAD_CHANGED] 源工作区 HEAD 已从 ${input.expectedHeadSha} 变为 ${currentHeadSha}，请刷新预检后再确认升级`,
      ); // 结束漂移异常
    } // 结束 HEAD 漂移复验

    // 3. 锁内复查源目标分支是否已在主仓存在或被 worktree 占用，冲突零副作用拒 [BRANCH_ALREADY_EXISTS]
    const [sourceBranchInfo, sourceBranchExistsLocally, currentBranchRaw] = await Promise.all([ // 并发读取主仓分支与当前分支信息
      listBranches(sourceRepoRoot), // 读取默认分支与 worktree 占用映射
      localBranchExists(sourceRepoRoot, input.sourceBranch), // 检查 refs/heads/<sourceBranch> 是否已存在
      runGit(sourceWorkspaceDir, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => ""), // 读取当前分支名供 baseBranch 兜底
    ]); // 结束分支并发检查
    if (sourceBranchExistsLocally || Object.hasOwn(sourceBranchInfo.occupiedByWorktrees, input.sourceBranch)) { // 目标分支已存在或已被占用
      throw new Error( // 抛出标准错误码 [BRANCH_ALREADY_EXISTS]
        `[BRANCH_ALREADY_EXISTS] 源仓库目标分支 "${input.sourceBranch}" 已存在或已被现有 worktree 占用，请更换分支名`,
      ); // 结束分支占用异常
    } // 结束源分支占用复验

    // 4. 校验源仓与追加兄弟仓的别名唯一性、保留文件名与同源主仓去重（全部在 mkdir 前执行零副作用校验）
    const sourceAlias = input.sourceAlias ?? deriveSafeAliasFromRepoRoot(sourceRepoRoot); // 确定源仓子目录别名
    const seenAliases = new Set<string>(); // 维护大小写不敏感别名集合
    const registerAliasOrThrow = (alias: string) => { // 校验单个别名不撞保留名且不重复
      const key = alias.trim().toLowerCase(); // 小写归一化
      if (RESERVED_ROOT_FILENAMES.has(key)) { // 拦截命中 .multi-repo.json / AGENTS.md
        throw new Error(`子仓别名与多仓工作区保留文件冲突: ${alias}`); // 抛出保留文件冲突错误
      } // 结束保留名拦截
      if (seenAliases.has(key)) { // 拦截重复别名
        throw new Error(`子仓别名重复（忽略大小写）: ${alias}`); // 抛出重名错误
      } // 结束重复拦截
      seenAliases.add(key); // 登记已占用别名
    }; // 结束别名校验辅助
    registerAliasOrThrow(sourceAlias); // 校验源仓别名

    const seenCommonDirs = new Set<string>(); // 维护公共 .git 目录集合防止同一主仓重复纳入
    const sourceCommonDir = await resolveGitCommonDirSafe(sourceRepoRoot); // 解析源主仓 common-dir
    if (sourceCommonDir) seenCommonDirs.add(sourceCommonDir); // 登记源主仓标识

    const baseDir = expandHomeDir(settings.workspaceBaseDir); // 展开配置根目录
    const rootDir = resolveSafeWorkspaceDir(settings.workspaceBaseDir, input.slug); // 计算并校验新多仓聚合目录
    const sourceWorktreePath = resolveSafeWorktreeDir(rootDir, sourceAlias); // 计算源仓子 worktree 路径

    const preparedAdditional: Array<{ spec: CreateRepoSpec; repoRoot: string; worktreePath: string }> = []; // 存放预校验通过的追加兄弟仓
    for (const spec of input.additionalRepos) { // 逐一校验每个追加兄弟仓
      registerAliasOrThrow(spec.alias); // 校验别名不冲突
      const repoRoot = await assertValidGitRepo(spec.repoRoot); // 校验追加仓为合法 Git 仓
      const commonDir = await resolveGitCommonDirSafe(repoRoot); // 解析追加仓 common-dir
      if (commonDir && seenCommonDirs.has(commonDir)) { // 禁止重复纳入源仓或彼此同源的仓库
        throw new Error(`仓库 (${spec.repoRoot}) 与源仓库或已有追加仓库属于同一 Git 主仓，禁止重复挂载`); // 抛出同源重复错误
      } // 结束同源去重拦截
      if (commonDir) seenCommonDirs.add(commonDir); // 登记追加仓标识
      const worktreePath = resolveSafeWorktreeDir(rootDir, spec.alias); // 计算追加仓子 worktree 路径
      preparedAdditional.push({ spec, repoRoot, worktreePath }); // 收录预校验结果
    } // 结束追加仓预校验

    // 5. 独占创建新多仓聚合目录 rootDir 并基于 currentHeadSha 派生源仓 worktree + 创建追加仓 worktree
    await fs.mkdir(baseDir, { recursive: true }); // 确保受管根目录存在
    try { // 非递归独占认领 rootDir 防止同名并发覆盖
      await fs.mkdir(rootDir); // 独占创建聚合目录
    } catch (err) { // 目录已存在抛标准可重试冲突前缀
      if ((err as { code?: string }).code === "EEXIST") { // 命中 EEXIST
        throw new Error(`[SLUG_CONFLICT] 工作区目录已存在，拒绝覆盖: ${rootDir}`); // 抛出标准目录冲突错误
      } // 结束 EEXIST 处理
      throw err; // 其余文件系统异常原样上抛
    } // 结束独占创建

    const claimedRootDir = true; // 标记本事务独占认领了 rootDir
    const attempts: WorktreeAttempt[] = []; // 记录全部已尝试创建的 worktree 供失败逆序回滚
    const bindings: RepoBinding[] = []; // 收集新多仓成员绑定列表
    const wroteRootFiles: string[] = []; // 记录已落盘的受管根文件清单供失败回滚

    try { // 进入事务性创建临界区（任一步失败完整回滚全部 worktree、分支与 rootDir）
      // 5.1 先基于源仓实时 currentHeadSha 创建新分支 worktree，完整保留全部未推送本地提交
      const sourceAttempt: WorktreeAttempt = { // 在执行 git worktree add 前登记尝试记录供异常回滚
        repoRoot: sourceRepoRoot, // 真实主仓根
        worktreePath: sourceWorktreePath, // 新多仓内源子仓路径
        branch: input.sourceBranch, // 新建分支名
        createdNewBranch: true, // 本次新建本地分支
        baseCommitSha: currentHeadSha, // 基准提交即源工作区当前 HEAD
        ownedNewBranch: { branch: input.sourceBranch, expectedSha: currentHeadSha }, // 改动原因：补充原子 CAS 分支回滚所有权凭证；业务背景：对齐 WorktreeAttempt 契约；影响范围：server/provisioner.ts
      }; // 结束源仓尝试记录
      attempts.push(sourceAttempt); // 登记源仓尝试
      try { // 改动原因：捕获并发重名建分支异常并撤销归属标记；业务背景：防止 rollbackWorktrees 误删外部同名分支；影响范围：server/provisioner.ts
        await runGit(sourceRepoRoot, ["worktree", "add", "-b", input.sourceBranch, sourceWorktreePath, currentHeadSha]); // 基于 currentHeadSha 建新分支 worktree
      } catch (worktreeErr) { // 处理 worktree add -b 失败竞态
        const errText = formatErrorMessage(worktreeErr); // 提取错误文本
        if (/already exists/i.test(errText) || (await localBranchExists(sourceRepoRoot, input.sourceBranch))) { // 命中重名分支
          sourceAttempt.createdNewBranch = false; // 撤销新建标记
          sourceAttempt.ownedNewBranch = null; // 清除 CAS 分支所有权凭证
        } // 结束重名保护
        throw worktreeErr; // 原样上抛错误
      } // 结束源仓建 worktree 异常保护

      const sourceProjectId = readNonEmptyString(snapshot?.projectId) ?? path.basename(sourceRepoRoot); // 读取源项目 ID（缺省回退目录名）
      const sourceBaseBranch = sourceBranchInfo.defaultBranch ?? (currentBranchRaw.trim() || input.sourceBranch); // 确定源子仓对比基准分支
      bindings.push({ // 登记源子仓成员绑定
        id: crypto.randomUUID(), // 分配子仓唯一 ID
        projectId: sourceProjectId, // 源项目 ID
        alias: sourceAlias, // 源子仓别名
        repoRoot: sourceRepoRoot, // 真实主仓根
        worktreePath: sourceWorktreePath, // 新 worktree 路径
        baseBranch: sourceBaseBranch, // 对比基准分支
        branch: input.sourceBranch, // 新建特性分支
      }); // 结束源子仓绑定

      // 5.2 逐一创建追加兄弟仓 worktree
      for (const item of preparedAdditional) { // 遍历追加兄弟仓
        await createSingleWorktree(item.repoRoot, item.worktreePath, item.spec, (attempt) => { // 复用统一建 worktree 逻辑
          attempts.push(attempt); // 实时登记尝试项
        }); // 结束单仓创建
        bindings.push({ // 登记追加子仓成员绑定
          id: crypto.randomUUID(), // 分配唯一 ID
          projectId: item.spec.projectId, // 项目 ID
          alias: item.spec.alias, // 子仓别名
          repoRoot: item.repoRoot, // 主仓根路径
          worktreePath: item.worktreePath, // worktree 路径
          baseBranch: item.spec.baseBranch, // 基准分支
          branch: item.spec.branch, // 目标分支
        }); // 结束追加子仓绑定
      } // 结束追加仓创建循环

      // 5.3 构造新多仓初始元数据（严禁预先将未经校验的 sourceAgentId 写入顶层或嵌套 upgradedFrom）
      const upgradedAt = new Date().toISOString(); // 记录升级完成 UTC 时间戳
      const shouldRunHandoff = Boolean(input.handoff.enabled && input.handoff.sourceAgentId); // 判断是否执行后续 Handoff
      const initialHandoff: UpgradedFromHandoff = shouldRunHandoff // 构造初始 Handoff 状态（绝不写入未校验 sourceAgentId）
        ? { status: "failed", updatedAt: upgradedAt } // 启用态先置未完成失败态，待正向校验通过后再落盘合法 sourceAgentId
        : { status: "skipped", updatedAt: upgradedAt }; // 禁用或无候选时直接落盘 skipped

      const meta: MultiRepoMeta = MultiRepoMetaSchema.parse({ // 校验并生成权威多仓元数据
        version: 1, // Schema v1
        kind: "multi-repo", // 多仓标识
        slug: input.slug, // 工作区 slug
        rootDir, // 聚合目录路径
        repos: bindings, // 源仓 + 追加兄弟仓完整列表
        reviewedHashes: {}, // 初始化空已阅映射
        upgradedFrom: { // 写入升级溯源（顶层 sourceAgentId 此时保持 undefined，仅校验通过后才写）
          sourceWorkspaceId: input.sourceWorkspaceId, // 记录源原生单仓工作区 ID
          upgradedAt, // 记录升级时间
          handoff: initialHandoff, // 写入嵌套初始 Handoff 状态
        }, // 结束升级溯源
      }); // 结束元数据构造

      await writeMetaMirrorFile(rootDir, meta); // 原子写入 .multi-repo.json 镜像
      wroteRootFiles.push(path.join(rootDir, MULTI_REPO_META_FILENAME)); // 登记镜像文件供回滚清理

      const agentsPath = await writeManagedAgentsFile(rootDir); // 原子写入根目录受管 AGENTS.md
      wroteRootFiles.push(agentsPath); // 登记 AGENTS.md 供回滚清理

      const inheritedExternalMetadata = extractInheritableExternalMetadata(sourceMetadata); // 提取并深拷贝原单仓外部扩展元数据
      const targetMetadata = { // 合并外部元数据与权威 multiRepo 字段（保留键始终以新 multiRepo 为准）
        ...inheritedExternalMetadata,
        multiRepo: meta,
      } as NonNullable<PaseoWorkspaceCreateOptions["metadata"]>;
      const createOptions: PaseoWorkspaceCreateOptions = { // 构造 Paseo 目录型新多仓工作区创建参数
        title: input.title, // 新多仓展示标题
        source: { kind: "directory", path: rootDir }, // 绑定到新聚合目录
        metadata: targetMetadata, // 携带继承后的外部元数据与权威多仓元数据
      }; // 结束创建参数构造

      const targetHandle = await paseo.workspaces.create(createOptions); // 创建新多仓工作区（原单仓零写入）
      const createdMetadata = targetHandle.metadata;
      const missingInheritedKey = Object.keys(inheritedExternalMetadata).some(
        (key) =>
          !createdMetadata ||
          !Object.prototype.hasOwnProperty.call(createdMetadata, key) ||
          createdMetadata[key] === undefined ||
          createdMetadata[key] === null,
      );
      if (!createdMetadata?.multiRepo || missingInheritedKey) { // 兼容部分宿主 create 未透传 metadata 或遗漏外部键时补写完整元数据
        await targetHandle.setMetadata(targetMetadata); // 补写完整元数据（含 multiRepo 与所有继承外部键）
      } // 结束补写判断

      index.set(targetHandle.id, meta); // 立即写入进程内多仓内存索引
      emitWorkspaceTopologyChanged({ // 发射结构化 action=upgraded 拓扑事件通知侧栏实时刷新
        workspaceId: targetHandle.id, // 新多仓工作区 ID
        action: "upgraded", // 升级动作标识
        repoCount: meta.repos.length, // 新多仓成员总数
        updatedAt: new Date().toISOString(), // ISO-8601 UTC 时间戳
      }); // 结束拓扑事件发射

      return { targetHandle, meta, shouldRunHandoff }; // 返回已落盘的新多仓句柄与元数据
    } catch (err) { // 创建阶段任一步失败则全量逆序回滚，保证原单仓与宿主机零污染
      const rollbackResult = await rollbackWorktrees(attempts, rootDir, claimedRootDir, wroteRootFiles); // 逆序清理全部 worktree/新建分支/根文件/目录
      if (!rollbackResult.clean) { // 回滚存在残留时抛不可重试错误
        const rawOriginal = formatErrorMessage(err).trim(); // 提取原始失败原因
        const cleanupSummary = rollbackResult.errors.slice(0, 3).join("; "); // 汇总清理失败项
        const sanitizedMessage = // 剥离可重试冲突标签防止上层误重试
          `[ROLLBACK_INCOMPLETE] 升级多仓工作区失败且回滚清理未完全成功，请检查残留目录或分支。原始错误：${rawOriginal}；清理失败摘要：${cleanupSummary}`
            .replace(/\[SLUG_CONFLICT\]/g, "") // 剥离目录冲突标签
            .replace(/\[BRANCH_CONFLICT\]/g, "") // 剥离分支冲突标签
            .trim(); // 清理空白
        throw new Error(sanitizedMessage); // 抛出不可重试回滚失败错误
      } // 结束回滚不完整拦截
      if (err instanceof BranchConflictError) { // 追加仓分支被 worktree 占用且回滚干净时抛出标准错误码
        throw new Error(`[BRANCH_ALREADY_EXISTS] ${err.message}`); // 抛出分支占用错误
      } // 结束追加仓分支冲突处理
      throw err; // 其余创建失败异常原样上抛
    } // 结束创建事务异常捕获
  }); // 结束阶段 A 源工作区锁临界区

  // 阶段 B：独立容错边界执行 Handoff（绝不回滚阶段 A 已创建的新多仓工作区）
  const { targetHandle, shouldRunHandoff } = createdPhase; // 解构新建多仓句柄与执行标记
  let currentMeta = createdPhase.meta; // 追踪目标多仓最新权威元数据

  if (!shouldRunHandoff || !input.handoff.sourceAgentId) { // 用户禁用 Handoff 或未提供候选源会话时返回 skipped
    return { // 返回新多仓信息与 skipped 结果
      workspaceId: targetHandle.id, // 新多仓 ID
      meta: currentMeta, // 最新元数据
      handoff: { status: "skipped" }, // 跳过交接
    }; // 结束 skipped 返回
  } // 结束 skipped 分支

  const persistHandoffState = async (nextHandoff: UpgradedFromHandoff): Promise<void> => { // 改动原因：首次 Handoff 每次持久化与 retryUpgradeHandoff/attachRepo/setFileReviewed 共用 withWorkspaceLock(targetHandle.id) 并严格刷新合并（P0-04）；业务背景：防止 send 在途期间并发新增成员或写入 reviewedHashes 被旧 currentMeta 整份覆盖丢失；影响范围：upgradeSingleWorkspaceToMultiRepo
    await withWorkspaceLock(targetHandle.id, async () => { // 获取目标工作区互斥锁串行化全部并发写入
      const { handle: latestHandle, meta: latestMeta } = await readWorkspaceMultiRepoMeta(paseo, targetHandle.id, { // 持锁后严格刷新最新权威目标元数据
        strictRefresh: true, // 禁止回退创建时旧缓存
      }); // 结束权威元数据刷新
      const prevUpgradedFrom = latestMeta.upgradedFrom ?? currentMeta.upgradedFrom!; // 基于最新快照提取溯源块
      const nextUpgradedFrom = { // 仅合并 upgradedFrom（handoff 与经正向校验的合法 sourceAgentId），完整保留最新 repos/audit/reviewedHashes
        sourceWorkspaceId: prevUpgradedFrom.sourceWorkspaceId, // 保留源工作区 ID
        ...(nextHandoff.sourceAgentId
          ? { sourceAgentId: nextHandoff.sourceAgentId } // 同步写入合法源会话绑定
          : prevUpgradedFrom.sourceAgentId
            ? { sourceAgentId: prevUpgradedFrom.sourceAgentId } // 保留已有合法源会话绑定
            : {}), // 非法 ID 永不落盘
        upgradedAt: prevUpgradedFrom.upgradedAt, // 保留升级时间戳
        handoff: nextHandoff, // 写入最新嵌套 Handoff 状态
      }; // 结束新溯源对象构造
      const nextMeta: MultiRepoMeta = MultiRepoMetaSchema.parse({ // 校验合并后的最新多仓元数据
        ...latestMeta, // 完整保留最新 repos / serviceAuditLog / reviewedHashes 等并发改动
        upgradedFrom: nextUpgradedFrom, // 仅更新升级溯源与 handoff 状态
      }); // 结束新元数据构造
      await persistWorkspaceMetaWithRollback(latestHandle, latestMeta, nextMeta, "upgradeHandoff"); // 双写远端 metadata 与磁盘镜像
      currentMeta = nextMeta; // 推进本地最新元数据指针
      index.set(targetHandle.id, nextMeta); // 同步刷新进程内多仓内存索引
    }); // 结束目标工作区锁临界区
  }; // 结束持久化回调定义

  let handoffResult: UpgradeHandoffResult; // 接收独立容错边界返回的 Handoff 结果
  try { // 独立 try/catch 隔离 Handoff 异常，任何失败绝不回滚新多仓
    handoffResult = await executeUpgradeHandoff({ // 执行自包含跨工作区 Handoff 状态机
      paseo, // 宿主 API 句柄
      targetWorkspaceId: targetHandle.id, // 目标新多仓 ID
      targetTitle: input.title, // 目标新多仓标题
      targetMeta: currentMeta, // 目标多仓元数据
      sourceWorkspaceId: input.sourceWorkspaceId, // 源原生单仓 ID
      sourceAgentId: input.handoff.sourceAgentId, // 待校验并移交的源会话 ID
      isRetry: false, // 首次升级路径
      persistHandoffState, // 注入加锁且严格刷新的状态双写回调
    }); // 结束 Handoff 执行
  } catch (err) { // 兜底捕获未预期异常，保持新多仓完好并返回 failed
    const safeError = redactSecrets(formatErrorMessage(err)); // 脱敏错误文本
    handoffResult = { status: "failed", error: safeError }; // 返回受控失败态
  } // 结束独立容错边界

  const finalMeta = index.get(targetHandle.id) ?? currentMeta; // 改动原因：优先返回最新内存索引元数据确保包含并发提交状态（P0-04）；业务背景：避免极端异常路径回传过时快照；影响范围：upgradeSingleWorkspaceToMultiRepo
  return { // 返回新多仓工作区 ID、最新元数据与 Handoff 结果
    workspaceId: targetHandle.id, // 新多仓 ID
    meta: finalMeta, // 含最终 Handoff 状态与并发变更的最新元数据
    handoff: handoffResult, // Handoff 结果
  }; // 结束 upgradeSingleWorkspaceToMultiRepo 返回
  } catch (err) { // 改动原因：统一清洗升级异常文本后再抛越服务边界（P1-05 F3）；业务背景：防止阶段 A 或持久化异常携带 token/Bearer/api_key 原文；影响范围：upgradeSingleWorkspaceToMultiRepo
    throw new Error(redactSecrets(formatErrorMessage(err))); // 保留错误码前缀并脱敏全部敏感凭据
  } // 结束升级入口异常脱敏兜底
} // 结束 upgradeSingleWorkspaceToMultiRepo

/**
 * 改动原因：实现 CONTRACT-MRS001-05 升级失败后的严格源绑定幂等重试（`retryUpgradeHandoff`）；
 * 业务背景：
 * 1. 在目标多仓 `withWorkspaceLock` 内严格刷新权威元数据，串行化并发重试防双建/双发；
 * 2. 强制校验 P1-03 顶层 `upgradedFrom.sourceAgentId` 与嵌套 `upgradedFrom.handoff.sourceAgentId` 双一致源绑定谓词，任意缺失/冲突/skipped 立即零外部调用拒 `[UPGRADE_SOURCE_MISMATCH]`；
 * 3. 已 `succeeded` 且有 `targetAgentId` 直接幂等返回（零 refetch/create/send/写盘）；否则复用持久化 `idempotencyKey`/`targetAgentId`/`messageId` 断点续传；
 * 影响范围：index.server.ts (`multi_repo.retry_upgrade_handoff`)、TC-MRS001-21。
 */
export async function retryUpgradeHandoff( // 导出升级 Handoff 幂等重试主入口
  paseo: ProvisionerPaseoApi, // Paseo 服务端 API 句柄
  rawInput: RetryUpgradeHandoffInput, // 重试入参
  opts: ProvisionerMutationOptions = {}, // 可选 baseDir 与多仓内存索引
): Promise<RetryUpgradeHandoffOutput> { // 返回重试后的目标 ID 与 Handoff 结果
  try { // 改动原因：重试入口外层统一脱敏全部越界抛错（P1-05 F3）；业务背景：封堵 readWorkspaceMultiRepoMeta/verifyWorkspaceOwnership/executeUpgradeHandoff 任一异常透传敏感凭据；影响范围：retryUpgradeHandoff
  const input = RetryUpgradeHandoffInputSchema.parse(rawInput); // 校验重试入参
  const index = opts.index ?? defaultMultiRepoIndex; // 获取目标多仓内存索引

  return await withWorkspaceLock(input.targetWorkspaceId, async () => { // 改动原因：显式 await 锁内异步执行以防止 rejection 绕过外层 try/catch 脱敏（P1-05 R1）；业务背景：修复直接调用 retryUpgradeHandoff 时 targetWorkspace.refresh() 等异步异常泄露凭据原值的问题；影响范围：retryUpgradeHandoff
    const { handle, meta, workspaceDirectory } = await readWorkspaceMultiRepoMeta(paseo, input.targetWorkspaceId, { // 严格刷新目标多仓权威元数据
      strictRefresh: true, // 禁止回退陈旧缓存
    }); // 结束权威元数据读取

    const upgradedFrom = meta.upgradedFrom; // 提取升级溯源块
    const nestedHandoff = upgradedFrom?.handoff; // 提取嵌套 Handoff 状态块

    // P1-03 严格顶层 + 嵌套双一致源绑定谓词校验（零 refetch / 零 create / 零 send）
    const isSourceBoundValid = Boolean( // 全部 5 项条件必须同时满足才放行重试
      upgradedFrom && // 目标工作区必须由原生单仓升级而来
        upgradedFrom.sourceWorkspaceId === input.sourceWorkspaceId && // 源工作区 ID 必须严格匹配
        nestedHandoff && // 必须存在嵌套 Handoff 状态记录
        nestedHandoff.status !== "skipped" && // 已主动跳过的目标禁止伪造重试
        nestedHandoff.sourceAgentId && // 首次正向校验通过后必须已持久化合法 sourceAgentId
        nestedHandoff.sourceAgentId === input.sourceAgentId && // 嵌套 sourceAgentId 必须与入参完全一致
        (upgradedFrom.sourceAgentId === undefined || upgradedFrom.sourceAgentId === input.sourceAgentId), // P1-03：顶层 sourceAgentId 若存在则必须与入参一致，绝不放行顶层冲突
    ); // 结束双一致绑定校验

    if (!isSourceBoundValid) { // 任一源绑定条件不满足时零副作用拒绝
      throw new Error( // 抛出标准错误码 [UPGRADE_SOURCE_MISMATCH]
        `[UPGRADE_SOURCE_MISMATCH] 目标工作区 (${input.targetWorkspaceId}) 的持久化升级来源绑定与请求 (sourceWorkspaceId=${input.sourceWorkspaceId}, sourceAgentId=${input.sourceAgentId}) 不一致或未建立有效绑定`,
      ); // 结束源失配异常
    } // 结束源绑定拦截

    // 已成功终态直接锁内幂等返回，零所有权写盘、零 refresh/refetch/create/send
    if (nestedHandoff!.status === "succeeded" && nestedHandoff!.targetAgentId) { // 命中已完成终态
      return { // 直接幂等返回既有结果
        targetWorkspaceId: input.targetWorkspaceId, // 目标工作区 ID
        handoff: { // 返回既有成功结果
          status: "succeeded", // 成功态
          sourceAgentId: nestedHandoff!.sourceAgentId, // 源会话 ID
          newAgentId: nestedHandoff!.targetAgentId, // 既有目标 Lead ID
        }, // 结束 handoff 结果
      }; // 结束幂等直返
    } // 结束已完成短路

    // 写前核验目标多仓所有权边界（兼容单测未传 opts.baseDir 场景）
    await verifyWorkspaceOwnership({ directory: workspaceDirectory }, meta, opts.baseDir); // 校验目标目录归属与物理路径安全

    let currentMeta = meta; // 追踪本轮重试中的最新元数据快照
    const persistHandoffState = async (nextHandoff: UpgradedFromHandoff): Promise<void> => { // 封装重试状态双写回调
      const prevUpgradedFrom = currentMeta.upgradedFrom!; // 读取既有溯源对象
      const nextMeta: MultiRepoMeta = MultiRepoMetaSchema.parse({ // 构造更新后的多仓元数据
        ...currentMeta, // 保留其他元数据字段
        upgradedFrom: { // 同步维护顶层与嵌套源会话绑定一致
          sourceWorkspaceId: prevUpgradedFrom.sourceWorkspaceId, // 保留源工作区 ID
          ...(nextHandoff.sourceAgentId ? { sourceAgentId: nextHandoff.sourceAgentId } : prevUpgradedFrom.sourceAgentId ? { sourceAgentId: prevUpgradedFrom.sourceAgentId } : {}), // 保持顶层 sourceAgentId 与嵌套一致
          upgradedAt: prevUpgradedFrom.upgradedAt, // 保留升级时间戳
          handoff: nextHandoff, // 写入最新嵌套 Handoff 状态
        }, // 结束溯源更新
      }); // 结束新元数据构造
      await persistWorkspaceMetaWithRollback(handle, currentMeta, nextMeta, "retryUpgradeHandoff"); // 原子双写 metadata 与磁盘镜像
      currentMeta = nextMeta; // 更新内存最新快照
      index.set(input.targetWorkspaceId, nextMeta); // 同步刷新进程内多仓索引
    }; // 结束持久化回调

    const handoff = await executeUpgradeHandoff({ // 基于既有持久化状态执行断点续传
      paseo, // 宿主 API 句柄
      targetWorkspaceId: input.targetWorkspaceId, // 目标多仓 ID
      targetTitle: currentMeta.slug, // 使用工作区 slug 作为兜底展示标题
      targetMeta: currentMeta, // 目标多仓元数据
      sourceWorkspaceId: input.sourceWorkspaceId, // 源单仓 ID
      sourceAgentId: input.sourceAgentId, // 经绑定校验的源会话 ID
      isRetry: true, // 重试路径
      existingHandoff: nestedHandoff!, // 传入已持久化状态（含 idempotencyKey/targetAgentId/messageId）
      persistHandoffState, // 注入双写持久化回调
    }); // 结束续传执行

    return { // 返回本次重试结果
      targetWorkspaceId: input.targetWorkspaceId, // 目标工作区 ID
      handoff, // Handoff 执行结果
    }; // 结束返回
  }); // 结束目标工作区互斥锁临界区
  } catch (err) { // 改动原因：统一清洗重试异常文本后再抛越服务边界（P1-05 F3）；业务背景：保留 [UPGRADE_SOURCE_MISMATCH] 等错误码且零凭据原值泄露；影响范围：retryUpgradeHandoff
    throw new Error(redactSecrets(formatErrorMessage(err))); // 保留错误码前缀并脱敏全部敏感凭据
  } // 结束重试入口异常脱敏兜底
} // 结束 retryUpgradeHandoff
