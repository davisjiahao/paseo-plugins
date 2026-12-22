import crypto from "node:crypto"; // 引入随机 UUID 生成子仓绑定 ID 与唯一消息标识
import fs from "node:fs/promises"; // 引入异步文件系统操作执行目录创建、受管 AGENTS.md 落盘与回滚清理
import path from "node:path"; // 引入跨平台路径拼接与安全边界工具
import type { // 改动原因：引入完整真实 Paseo 客户端 SDK 契约类型（QA-P1-02 / 全量 SDK 契约巡检）；业务背景：让 AiProvisionerPaseoApi 直接对齐真实 PaseoApi 并消除 index.server.ts 双重类型断言；影响范围：server/ai-provisioner.ts、index.server.ts
  PaseoAgentCreateOptions, // 顶层 agents.create 真实入参类型
  PaseoAgentSendOptions, // agent.send 真实选项类型（含 messageId）
  PaseoProviderAvailabilityResult, // providers.listAvailable 真实返回类型（含 provider / available）
  PaseoProviderModelsResult, // providers.listModels 真实返回类型（用于补齐 provider/model）
  PaseoProviderSnapshotResult, // providers.snapshot 真实返回类型（含 entries[].provider 与 models）
  PaseoWorkspaceAgentCreateOptions, // 工作区级 agents.create 真实入参类型
  PaseoWorkspaceArchiveResult, // 工作区归档返回契约类型
  PaseoWorkspaceCreateOptions, // 工作区创建入参契约类型
} from "@getpaseo/client"; // 从真实客户端 SDK 导入
import { // 引入共享 MRA-001 与多仓核心 Schema 与门控纯函数
  AiProvisionWatchInputSchema, // 落盘订阅入参 Schema
  AiResendLeadInputSchema, // 重发 Lead 消息入参 Schema
  MultiRepoMetaSchema, // 多仓聚合元数据 Schema
  RequirementContextSchema, // 结构化需求上下文持久化 Schema
  evaluatePlanGate, // 共享门控裁定函数（兜底重算）
  type AiProvisionEvent, // 落盘流事件联合类型
  type AiProvisionWatchInput, // 落盘订阅入参类型
  type AiResendLeadInput, // 重发 Lead 消息入参类型
  type AiResendLeadOutput, // 重发 Lead 消息出参类型
  type MultiRepoMeta, // 多仓元数据接口类型
  type MultiRepoSettings, // 插件设置类型
  type PlanGateDecision, // 门控裁定结果类型
  type RepoBinding, // 子仓绑定类型
  type RequirementContext, // 需求上下文类型
  type WorkspacePlan, // 规划方案类型
  type WorkspacePlanRepo, // 规划单仓类型
} from "../shared/schema"; // 指向共享契约模块
import type { AiJobRegistry } from "./ai-planner"; // 复用 T2 活跃任务注册表管理取消与分界点状态
import { // 复用 T1 安全克隆、注册错误类与远端 fetch 同步
  CloneRegisterError, // 克隆成功但注册失败保留目录专用错误类
  cloneRepoToBaseDir, // 原子克隆并注册项目函数
  fetchRepoOrigin, // 无交互远端 origin 同步函数
  type GitCloneDeps, // 克隆与 fetch DI 依赖接口
} from "./git-clone"; // 指向 T1 克隆模块
import { // 复用受控无 shell Git 执行器与路径安全校验工具
  expandHomeDir, // 展开 ~ 前缀为真实家目录
  readWorktreeHead, // 记录原生工作树检查前后的 HEAD
  mapWithConcurrency, // 有界并发执行器（fetch 并发 <=4）
  resolveSafeWorkspaceDir, // 解析防路径穿越的聚合工作区目录
  resolveSafeWorktreeDir, // 解析防路径穿越的子仓 worktree 目录
  runGit, // 受控无 shell Git 命令执行器
} from "./git-exec"; // 指向底层 Git 工具模块
import { // 复用进程内多仓内存索引与拓扑变更事件发射器
  MultiRepoIndex, // 内存索引类
  defaultMultiRepoIndex, // 默认进程级索引单例
  emitWorkspaceTopologyChanged, // 拓扑变更通知函数
} from "./multi-repo-index"; // 指向多仓索引模块
import { // 复用 T2 确定性水合与门控重算引擎
  hydrateWorkspacePlan, // 分界点前预检与回滚后自动重水合函数
  type PlanHydratorDeps, // 水合引擎 DI 依赖接口
  type PlanHydratorPaseoApi, // 水合只读项目查询 API 接口
} from "./plan-hydrator"; // 指向 T2 水合模块
import { // 复用既有 PASEO_HOME fail-closed 项目注册实现
  registerProject, // 本地 Git 仓库幂等注册函数
  type ProjectBrowserDeps, // 项目注册 DI 依赖接口
  type ProjectBrowserProjectEntry, // 项目条目接口
} from "./project-browser"; // 指向 MRW-001 项目浏览器模块
import { // 复用 T1 扩展底座原语（原子排他建 ref、受管 AGENTS.md v2、镜像落盘与分支枚举）
  MULTI_REPO_AGENTS_FILENAME, // 聚合根受管 AGENTS.md 文件名常量
  MULTI_REPO_META_FILENAME, // 聚合根 .multi-repo.json 文件名常量
  archiveWorkspaceWithConfirmation, // 与手动建区共用宿主归档确认
  buildManagedAgentsMd, // 生成带 SHA-256 注释头的受管 AGENTS.md v2 内容
  createSingleWorktree, // 三态 branchMode + 原子排他建 ref 挂载单仓 worktree
  listBranches, // 读取本地/远端分支与 worktree 占用映射
  parseWorktreePorcelain, // 解析 git worktree list --porcelain 输出
  rollbackOwnedBranchAtomically, // 改动原因：复用共用原子 CAS 分支回滚助手（CR-P1-06）；业务背景：统一两条回滚路径的原子删 ref 与跟踪配置清理语义；影响范围：server/ai-provisioner.ts
  writeMetaMirrorFile, // 原子写入 .multi-repo.json 镜像文件
  type CreateMultiRepoWorkspaceOptions, // 复用测试屏障钩子类型
  type ProvisionerPaseoApi, // 复用 Provisioner 宿主最小接口
  type ProvisionerWorkspaceHandle, // 复用工作区句柄最小接口
  removeUnchangedWorktree, // 与手动建区共用安全补偿，保留新增文件和前移提交
  type WorktreeAttempt, // 复用排他新建分支所有权记录结构
} from "./provisioner"; // 指向 T1 底座模块
import { inspectGitState } from "./single-workspace-archive"; // 原生单仓补偿沿用归档预检的 Git 判定
import { sanitizeRecord, sanitizeSecrets } from "./secret-sanitizer"; // 复用统一凭据脱敏器保证全链路零密文残留

const FETCH_MAX_CONCURRENCY = 4; // 全仓 git fetch 最大并发数 <=4（03-tech-spec §4.3）
const LEAD_CREATE_TIMEOUT_MS = 30_000; // Lead 会话创建默认超时 30s（03-tech-spec §4.3）
const LEAD_SEND_TIMEOUT_MS = 20_000; // Lead 首条消息投递默认超时 20s（03-tech-spec §4.3）
const LEAD_RESEND_TTL_MS = 10 * 60 * 1000; // 分界点后 Lead 重发缓存 TTL 10 分钟（03-tech-spec §5.1）
const LEAD_RESEND_MAX_ENTRIES = 50; // 重发缓存最大条目上限 50（03-tech-spec §5.1）

const RESERVED_ROOT_FILENAMES = new Set<string>([ // 聚合根保留文件名集合（小写归一化防大小写不敏感撞名）
  MULTI_REPO_META_FILENAME.toLowerCase(), // .multi-repo.json
  MULTI_REPO_AGENTS_FILENAME.toLowerCase(), // agents.md
]); // 结束保留名集合

/** 显式传入 activeTurnBehavior: "queue" 投递消息；若旧宿主拒绝非 Agent queue 参数则回退省略该字段。 */
async function sendWithQueueBehavior(
  sendFn: (text: string, options?: PaseoAgentSendOptions) => Promise<void>,
  text: string,
  options: Omit<PaseoAgentSendOptions, "activeTurnBehavior">,
): Promise<void> {
  try {
    await sendFn(text, { ...options, activeTurnBehavior: "queue" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/needs an agent sender|sourceAgentId|activeTurnBehavior/i.test(msg)) {
      throw err;
    }
    await sendFn(text, options);
  }
}

/**
 * 改动原因：定义 MRA-001 T3 落盘编排器所需的最小 Lead Agent 句柄接口（DEC-MRA001-06）。
 * 业务背景：兼容真实 `@getpaseo/client` `PaseoAgentHandle` 与单测 Mock，支持按固定 `messageId` 幂等投递首条需求消息。
 * 影响范围：server/ai-provisioner.ts 与 tests/ai-provisioner.test.ts。
 */
export interface AiProvisionerAgentHandle { // 改动原因：对齐真实 PaseoAgentHandle.send 契约（QA-P1-02）；业务背景：消除 index.server.ts 双重类型断言并保持固定 messageId 幂等投递；影响范围：server/ai-provisioner.ts、index.server.ts
  readonly id: string; // Lead Agent 唯一 ID
  send(text: string, options?: PaseoAgentSendOptions): Promise<void>; // 按可选 messageId 投递消息（严格匹配 PaseoAgentSendOptions）
} // 结束 AiProvisionerAgentHandle

/**
 * 改动原因：扩展工作区句柄接口以兼容真实 SDK `archive()` 返回对象及 `agents.create()` 创建唯一 Lead（DEC-MRA001-06 / QA-P1-02）。
 * 业务背景：支持窗口期宿主归档补偿并校验 `result.error === null`，以及越过分界点后解耦创建 Lead 会话。
 * 影响范围：server/ai-provisioner.ts、index.server.ts。
 */
export interface AiProvisionerWorkspaceHandle extends Omit<ProvisionerWorkspaceHandle, "archive"> { // 改动原因：严格对齐真实 SDK 归档返回契约（CR-P1-05）；业务背景：移除 void 放宽，强制校验 error === null 与 workspaceId；影响范围：server/ai-provisioner.ts、tests/ai-provisioner.test.ts
  archive?(requestId?: string): Promise<PaseoWorkspaceArchiveResult>; // 严格返回真实 PaseoWorkspaceArchiveResult 确认体（移除 | void）
  readonly agents?: { // 工作区内创建 Agent 命名空间
    create(options: PaseoWorkspaceAgentCreateOptions): Promise<AiProvisionerAgentHandle>; // 在该工作区创建会话（严格对齐 PaseoWorkspaceAgentCreateOptions）
  }; // 结束 agents
} // 结束 AiProvisionerWorkspaceHandle

/**
 * 改动原因：按真实 `@getpaseo/client` `PaseoApi` 契约定义 MRA-001 T3 落盘编排器最小宿主 API 子集（QA-P1-02 / CR-P1-05）。
 * 业务背景：真实 `listAvailable` 返回 `{ providers: [{ provider, available }] }`，`snapshot` 返回 `{ entries: [{ provider, status, enabled, models }] }`，`listModels` 返回 `{ models }`，`archive` 返回完整 `PaseoWorkspaceArchiveResult`。
 * 影响范围：server/ai-provisioner.ts、index.server.ts 与 tests/ai-provisioner.test.ts。
 */
export interface AiProvisionerPaseoApi { // 落盘编排器最小宿主 API
  readonly workspaces: { // 工作区操作命名空间
    create(options: PaseoWorkspaceCreateOptions): Promise<AiProvisionerWorkspaceHandle>; // 创建单仓原生 worktree 或多仓目录工作区
    ref(workspaceId: string): AiProvisionerWorkspaceHandle; // 按 ID 引用工作区句柄
    archive?(workspaceId: string, requestId?: string): Promise<PaseoWorkspaceArchiveResult>; // 严格返回真实 PaseoWorkspaceArchiveResult 确认体（移除 | void，CR-P1-05）
    list?: ProvisionerPaseoApi["workspaces"]["list"]; // 可选列表查询
  }; // 结束 workspaces
  readonly agents: { // Agent 操作命名空间
    ref(agentId: string): AiProvisionerAgentHandle; // 按 ID 引用已创建 Lead 会话用于幂等重发
    create?(options: PaseoAgentCreateOptions): Promise<AiProvisionerAgentHandle>; // 兜底直接创建 Agent（对齐 PaseoAgentCreateOptions）
  }; // 结束 agents
  readonly projects?: { // 项目查询命名空间（供水合与项目注册复用）
    list?(): Promise<{ projects: readonly ProjectBrowserProjectEntry[] }>; // 列举已注册项目
  }; // 结束 projects
  readonly providers?: { // Provider 探测命名空间（严格对齐真实 PaseoProviderActions 契约）
    listAvailable?(): Promise<Pick<PaseoProviderAvailabilityResult, "providers">>; // 查询可用 Provider（元素字段为 provider / available）
    snapshot?(): Promise<Pick<PaseoProviderSnapshotResult, "entries">>; // 可选快照通道（真实键名为 entries，元素字段为 provider / status / enabled / models）
    listModels?(provider: string): Promise<Pick<PaseoProviderModelsResult, "models">>; // 可选单 Provider 模型清单查询以补齐 provider/model
  }; // 结束 providers
  readonly config?: { // 宿主配置命名空间
    get?(): Promise<{ // 读取 agentProfiles（对齐 PaseoConfigActions.get）
      config: { // 配置载体
        agentProfiles?: ReadonlyArray<{ // Profile 条目子集
          id: string; // Profile ID
          name?: string; // 名称
          provider: string; // 关联 Provider ID
          model?: string | null; // 可选模型名（对齐真实 MutableDaemonConfig 可空类型）
          modeId?: string | null; // 可选模式 ID
          thinkingOptionId?: string | null; // 可选思考深度
          options?: Record<string, unknown> | null; // 可选扩展配置
        }>; // 结束条目
      }; // 结束 config
    }>; // 结束 get
  }; // 结束 config
} // 结束 AiProvisionerPaseoApi

/**
 * 改动原因：定义单条分界点后 Lead 重发缓存记录结构（CONTRACT-MRA001-05 / TC-MRA001-35）。
 * 业务背景：固定保存 `(workspaceId, leadAgentId, messageId)` 对应的已脱敏首条需求 Prompt 与并发在途 Promise，保障 10 分钟 TTL 内幂等重发且绝不建第二个 Lead。
 * 影响范围：LeadResendCache、runAiProvisionJob、resendLeadInitialPrompt。
 */
export interface LeadResendRecord { // 单条重发记录结构
  readonly workspaceId: string; // 已提交工作区 ID
  readonly leadAgentId: string; // 已创建唯一 Lead Agent ID
  readonly messageId: string; // 固定幂等消息 ID
  readonly prompt: string; // 已脱敏的首条需求提示词
  readonly createdAtMs: number; // 创建时间戳毫秒数
} // 结束 LeadResendRecord

/**
 * 改动原因：实现 10 分钟 TTL / 上限 50 条的内存重发缓存 `LeadResendCache`（03-tech-spec §5.1 / TC-MRA001-35）。
 * 业务背景：配合 `ai_resend_lead` 校验三元组匹配与过期状态，并对并发重复点击同键重发进行在途请求合并。
 * 影响范围：server/ai-provisioner.ts 与 index.server.ts。
 */
export class LeadResendCache { // 分界点后 Lead 首条消息重发缓存
  private readonly records = new Map<string, LeadResendRecord>(); // 按三元组键存储有效重发记录
  private readonly inFlight = new Map<string, Promise<AiResendLeadOutput>>(); // 并发同键在途重发去重映射
  private readonly ttlMs: number; // 记录生存时间毫秒数
  private readonly maxEntries: number; // 最大容量上限
  private readonly nowFn: () => number; // 时钟函数（支持单测注入假时钟）

  constructor(opts: { ttlMs?: number; maxEntries?: number; nowFn?: () => number } = {}) { // 构造重发缓存实例
    this.ttlMs = opts.ttlMs ?? LEAD_RESEND_TTL_MS; // 默认 10 分钟 TTL
    this.maxEntries = opts.maxEntries ?? LEAD_RESEND_MAX_ENTRIES; // 默认上限 50 条
    this.nowFn = opts.nowFn ?? (() => Date.now()); // 默认系统毫秒时钟
  } // 结束构造函数

  private makeKey(workspaceId: string, leadAgentId: string, messageId: string): string { // 构造精确三元组缓存键
    return `${workspaceId}\0${leadAgentId}\0${messageId}`; // 使用 NUL 分隔避免任意字段碰撞
  } // 结束 makeKey

  private pruneExpired(): void { // 惰性淘汰所有超期记录
    const now = this.nowFn(); // 读取当前时间戳
    for (const [key, rec] of this.records.entries()) { // 遍历全部记录
      if (now - rec.createdAtMs > this.ttlMs) { // 超过 TTL 即淘汰
        this.records.delete(key); // 删除过期项
      } // 结束超期判定
    } // 结束遍历
  } // 结束 pruneExpired

  set(record: LeadResendRecord): void { // 写入一条已脱敏重发记录并维持上限 50
    this.pruneExpired(); // 先清理已过期条目
    const key = this.makeKey(record.workspaceId, record.leadAgentId, record.messageId); // 生成三元组键
    this.records.delete(key); // 先删后插保持最新插入序
    while (this.records.size >= this.maxEntries) { // 超出上限时淘汰最早条目
      const oldestKey = this.records.keys().next().value; // 取最旧键
      if (oldestKey === undefined) break; // 防御空态
      this.records.delete(oldestKey); // 淘汰最旧记录
    } // 结束容量裁剪
    this.records.set(key, record); // 存入新记录
  } // 结束 set

  get(workspaceId: string, leadAgentId: string, messageId: string): LeadResendRecord | null { // 按三元组查询未过期记录
    const key = this.makeKey(workspaceId, leadAgentId, messageId); // 生成三元组键
    const rec = this.records.get(key); // 查找记录
    if (!rec) return null; // 不存在返回 null
    if (this.nowFn() - rec.createdAtMs > this.ttlMs) { // 过期立即移除并拒绝
      this.records.delete(key); // 清理过期项
      return null; // 返回 null 标识过期
    } // 结束过期检查
    return rec; // 返回有效记录
  } // 结束 get

  coalesce( // 合并并发同三元组重发请求，避免重复同时触达宿主 send
    workspaceId: string, // 工作区 ID
    leadAgentId: string, // Lead Agent ID
    messageId: string, // 固定消息 ID
    executor: () => Promise<AiResendLeadOutput>, // 实际执行器
  ): Promise<AiResendLeadOutput> { // 返回共享结果 Promise
    const key = this.makeKey(workspaceId, leadAgentId, messageId); // 生成三元组键
    const existing = this.inFlight.get(key); // 查找在途请求
    if (existing) return existing; // 同键并发复用同一在途 Promise
    const promise = executor().finally(() => { // 执行完毕后自动清理在途标记
      this.inFlight.delete(key); // 移除在途项
    }); // 结束包装
    this.inFlight.set(key, promise); // 登记在途请求
    return promise; // 返回共享 Promise
  } // 结束 coalesce

  clear(): void { // 插件卸载时清空全部重发缓存
    this.records.clear(); // 清空记录表
    this.inFlight.clear(); // 清空在途表
  } // 结束 clear
} // 结束 LeadResendCache

/**
 * 改动原因：定义 `ai-provisioner.ts` 完整 DI 依赖与故障注入屏障接口（DEC-MRA001-08 / MOCK-MRA001-05）。
 * 业务背景：允许单测与隔离 E2E 精准注入注册、fetch 前屏障、排他建 ref 前/后屏障、create 至 setMetadata 窗口屏障与重发缓存。
 * 影响范围：runAiProvisionJob、index.server.ts 与 tests/ai-provisioner.test.ts。
 */
export interface AiProvisionerDeps { // ProvisionJob DI 依赖接口
  paseo: AiProvisionerPaseoApi; // 宿主 API
  settings: MultiRepoSettings; // 最新插件设置
  registry?: AiJobRegistry; // 活跃任务注册表（负责取消与分界点状态）
  resendCache?: LeadResendCache; // 分界点后重发缓存实例
  index?: MultiRepoIndex; // 多仓内存索引实例（默认进程单例）
  cloneRepoFn?: typeof cloneRepoToBaseDir; // 可选覆写克隆函数
  fetchRepoFn?: typeof fetchRepoOrigin; // 可选覆写远端 fetch 函数
  registerProjectFn?: typeof registerProject; // 可选覆写本地仓注册函数
  listBranchesFn?: typeof listBranches; // 可选覆写分支枚举函数
  hydratePlanFn?: (plan: WorkspacePlan, autoCreate: boolean) => Promise<{ plan: WorkspacePlan; gate: PlanGateDecision }>; // 可选覆写水合引擎
  gitCloneDeps?: GitCloneDeps; // 透传给克隆/fetch/水合的 DI 依赖（含测试回环开关）
  projectBrowserDeps?: ProjectBrowserDeps; // 透传给 registerProject 的 DI 依赖
  hydratorDeps?: Partial<PlanHydratorDeps>; // 透传给默认水合引擎的额外依赖
  leadCreateTimeoutMs?: number; // 可选 Lead 创建超时覆写（默认 30s）
  leadSendTimeoutMs?: number; // 可选 Lead 投递超时覆写（默认 20s）
  nowFn?: () => Date; // 可选时钟注入
  /** 仅测试使用：在每仓发起 fetch 前触发（用于验证 TC-MRA001-30 上游漂移二次重核）。 */
  onBeforeFetch?: (repo: { key: string; alias: string; repoRoot: string }) => Promise<void>; // fetch 前屏障
  /** 仅测试使用：预检后、原子排他建 ref 前触发（用于验证 TC-MRA001-29 外部同 SHA 竞态）。 */
  onBeforeExclusiveBranchCreate?: CreateMultiRepoWorkspaceOptions["onBeforeExclusiveBranchCreate"]; // 排他建 ref 前屏障
  /** 仅测试使用：排他建 ref 成功后、git worktree add 前触发（用于验证 TC-MRA001-26/27/29）。 */
  onBeforeWorktreeAdd?: CreateMultiRepoWorkspaceOptions["onBeforeWorktreeAdd"]; // worktree 前屏障
  /** 仅测试使用：workspaces.create 返回 ID 后、setMetadata 完成前触发（用于验证 TC-MRA001-41 窗口取消与补偿）。 */
  onAfterWorkspaceCreateBeforeMetadata?: (workspaceId: string, handle: AiProvisionerWorkspaceHandle) => Promise<void>; // 窗口屏障
  /** 仅测试使用：Lead 创建后、send 发起前触发（用于验证 TC-MRA001-34 分界点后取消）。 */
  onBeforeLeadSend?: (workspaceId: string, leadAgentId: string, messageId: string) => Promise<void>; // send 前屏障
} // 结束 AiProvisionerDeps

/**
 * 改动原因：服务端复刻与 `client/sidebar/sidebar-model.ts` 完全同源的前导 `[alias]` 标题冲突检测（DEC-MRA001-06 / TC-MRA001-32）。
 * 业务背景：确保服务端零导入 client 模块前提下，多仓 Lead 会话标题绝不因前导 `[子仓alias]` 被侧边栏误分入子仓分组。
 * 影响范围：resolveSafeLeadTitle 与 tests/ai-provisioner.test.ts。
 */
export function findConflictingLeadTitleRepoAlias( // 检测 Lead 标题前导方括号是否唯一命中某已知子仓别名
  title: string | null | undefined, // 待检标题
  repos: ReadonlyArray<Pick<RepoBinding, "alias">>, // 当前多仓工作区子仓列表
): string | null { // 唯一命中时返回冲突别名，否则返回 null
  const validAliases = new Set(repos.map((r) => r.alias).filter((a) => a.length > 0)); // 提取合法非空别名集
  if (typeof title !== "string" || validAliases.size === 0) return null; // 空标题或无子仓无冲突
  const hits = new Set<string>(); // 收集前导连续方括号命中的合法子仓别名
  let rest = title.trimStart(); // 去除开头空白
  while (rest.startsWith("[")) { // 仅在紧邻前导方括号序列内扫描
    const match = /^\[([^\[\]]+)\]\s*/.exec(rest); // 匹配单个闭合 [token]
    if (!match) break; // 遇到非标准方括号立即停止
    const token = match[1]!.trim(); // 提取括号内 token
    if (token.length > 0 && validAliases.has(token)) { // 区分大小写精确比对已知别名
      hits.add(token); // 登记命中
    } // 结束命中判断
    rest = rest.slice(match[0].length); // 前进到下一段
  } // 结束循环
  return hits.size === 1 ? (hits.values().next().value ?? null) : null; // 仅唯一命中单子仓时判定冲突
} // 结束 findConflictingLeadTitleRepoAlias

function resolveSafeLeadTitle( // 生成经脱敏且防 MSG-001 子仓前缀冲突的 Lead 会话标题
  rawTitle: string, // 方案原始标题
  workspaceKind: "single" | "multi", // 工作区形态
  repos: ReadonlyArray<Pick<RepoBinding, "alias">>, // 子仓别名清单
): string { // 返回安全 Lead 标题
  const clean = sanitizeSecrets(rawTitle).trim() || "AI 需求主控会话"; // 脱敏并兜底非空标题
  if (workspaceKind === "multi" && findConflictingLeadTitleRepoAlias(clean, repos) !== null) { // 命中单子仓前导 [alias] 时自动前置非方括号主控前缀消除误归组
    return `需求主控：${clean}`; // 不以 [ 开头，100% 避免触发侧边栏子仓标题匹配
  } // 结束冲突规避
  return clean; // 无冲突直接返回脱敏标题
} // 结束 resolveSafeLeadTitle

function buildLeadInitialPrompt( // 构造发往 Lead 会话的首条脱敏需求上下文 Prompt
  ctx: RequirementContext, // 已脱敏需求上下文
  workspaceKind: "single" | "multi", // 工作区形态
  rootDir: string, // 工作区目录
): string { // 返回完整脱敏首条消息文本
  const lines: string[] = [ // 组装结构化提示词行
    `已为你准备好${workspaceKind === "multi" ? "多仓库聚合" : "单仓库"}工作区（目录：\`${rootDir}\`），请作为主控 Lead 基于以下需求上下文开展分析与实施：`, // 角色与目录说明
    "", // 空行
    "## 需求摘要", // 摘要段
    ctx.requirementSummary, // 脱敏摘要
    "", // 空行
    "## 原始需求（已脱敏）", // 正文段
    ctx.requirementText, // 脱敏正文
  ]; // 结束头部

  if (ctx.externalRefs.length > 0) { // 若存在外部引用则逐条说明读取状态
    lines.push("", "## 外部引用"); // 外链段标题
    for (const ref of ctx.externalRefs) { // 遍历外链
      const statusLabel = ref.status === "fetched" ? "已读取" : "读取失败"; // 中文状态标签
      const detail = [ref.raw, ref.title ? `标题=${ref.title}` : "", ref.error ? `原因=${ref.error}` : ""].filter(Boolean).join(" | "); // 拼接详情
      lines.push(`- [${ref.kind}/${statusLabel}] ${detail}`); // 输出单条外链
    } // 结束外链遍历
  } // 结束外链段

  if (ctx.repos.length > 0) { // 输出已准备好的仓库、分支模式与选仓理由
    lines.push("", "## 已就绪仓库与分支"); // 仓库段标题
    for (const repo of ctx.repos) { // 遍历仓列表
      const baseDesc = repo.baseBranch ? `，基线 \`${repo.baseBranch}\`` : ""; // 基线说明
      lines.push(`- \`${repo.alias}\`（${repo.serviceName}）：分支 \`${repo.branch}\`（模式 \`${repo.branchMode}\`${baseDesc}）—— ${repo.reason}`); // 输出单仓信息
    } // 结束遍历
  } // 结束仓库段

  return sanitizeSecrets(lines.join("\n")); // 出口再次强制脱敏确保零密文残留
} // 结束 buildLeadInitialPrompt

function formatErrorMessage(err: unknown): string { // 统一提取并脱敏未知异常文本
  const raw = err instanceof Error ? err.message : String(err); // 提取原始消息
  return sanitizeSecrets(raw); // 强制经过凭据脱敏
} // 结束 formatErrorMessage

async function pathExists(targetPath: string): Promise<boolean> { // 判断磁盘路径是否存在（含断链）
  try { // 尝试 lstat
    await fs.lstat(targetPath); // 不跟随软链探测存在性
    return true; // 存在
  } catch { // ENOENT 等返回 false
    return false; // 不存在
  } // 结束探测
} // 结束 pathExists

async function lstatOrNull(targetPath: string): Promise<Awaited<ReturnType<typeof fs.lstat>> | null> { // 读取 lstat，仅 ENOENT 返回 null，其余异常上抛防吞错
  try { // 执行 lstat
    return await fs.lstat(targetPath); // 返回状态
  } catch (err) { // 检查错误码
    if ((err as { code?: string }).code === "ENOENT") return null; // 不存在返回 null
    throw err; // 权限不足等真实异常上抛
  } // 结束读取
} // 结束 lstatOrNull

async function canonicalizePath(targetPath: string): Promise<string> { // 归一化路径物理 realpath（路径缺失时向上归一化父目录）
  const resolved = path.resolve(targetPath); // 先取绝对路径
  try { // 直接求 realpath
    return await fs.realpath(resolved); // 返回物理路径
  } catch { // 路径尚不存在时尝试归一化父目录
    const parent = path.dirname(resolved); // 取父目录
    try { // 归一化父目录
      return path.join(await fs.realpath(parent), path.basename(resolved)); // 拼接规范路径
    } catch { // 父目录也不存在则回退绝对路径
      return resolved; // 返回兜底路径
    } // 结束父目录归一化
  } // 结束归一化
} // 结束 canonicalizePath

async function listRegisteredWorktreeRealpaths(repoRoot: string): Promise<Set<string>> { // 列出指定仓库当前所有已注册 worktree 的物理路径集合
  const porcelain = await runGit(repoRoot, ["worktree", "list", "--porcelain"]); // 读取标准 porcelain 列表
  const result = new Set<string>(); // 结果集
  for (const line of porcelain.split(/\r?\n/)) { // 逐行解析
    if (!line.startsWith("worktree ")) continue; // 仅关注 worktree 行
    const wtPath = line.slice("worktree ".length).trim(); // 提取路径
    if (wtPath) { // 非空路径做 realpath 归一化
      result.add(await canonicalizePath(wtPath)); // 加入集合
    } // 结束归一化
  } // 结束行遍历
  return result; // 返回物理路径集合
} // 结束 listRegisteredWorktreeRealpaths

async function pruneSingleMissingWorktreeAdmin(repoRoot: string, targetWorktreePath: string): Promise<void> { // 仅精准清理已缺失目标 worktree 的单条 admin 注册（绝不跑全局 prune）
  const commonDirRaw = (await runGit(repoRoot, ["rev-parse", "--git-common-dir"])).trim(); // 定位公共 .git 目录
  const commonGitDir = path.isAbsolute(commonDirRaw) ? commonDirRaw : path.resolve(repoRoot, commonDirRaw); // 解析为绝对路径
  const worktreesAdminDir = path.join(commonGitDir, "worktrees"); // 定位 .git/worktrees 管理目录
  if (!(await pathExists(worktreesAdminDir))) return; // 无管理目录无需处理
  const canonicalTarget = await canonicalizePath(targetWorktreePath); // 目标 worktree 规范路径
  const entries = await fs.readdir(worktreesAdminDir, { withFileTypes: true }); // 读取单条管理子目录
  for (const entry of entries) { // 逐条匹配 gitdir 指向
    if (!entry.isDirectory()) continue; // 仅检查目录
    const entryDir = path.join(worktreesAdminDir, entry.name); // 单条管理目录路径
    const gitdirFile = path.join(entryDir, "gitdir"); // 读取 gitdir 指向文件
    let gitdirRaw = ""; // 暂存内容
    try { // 读取 gitdir 内容
      gitdirRaw = (await fs.readFile(gitdirFile, "utf8")).trim(); // 读文本
    } catch { // 无法读取跳过
      continue; // 跳过该条
    } // 结束读取
    if (!gitdirRaw) continue; // 空文件跳过
    const resolvedGitFile = path.isAbsolute(gitdirRaw) ? gitdirRaw : path.resolve(entryDir, gitdirRaw); // 解析指向的 .git 文件路径
    const wtRootFromAdmin = await canonicalizePath(path.dirname(resolvedGitFile)); // 反推对应 worktree 目录
    if (wtRootFromAdmin === canonicalTarget) { // 精确命中本次目标目录才移除该条管理目录
      await fs.rm(entryDir, { recursive: true, force: true }); // 仅删命中单条 admin
    } // 结束命中处理
  } // 结束遍历
} // 结束 pruneSingleMissingWorktreeAdmin

async function localBranchExists(repoRoot: string, branch: string): Promise<boolean> { // 判断本地 refs/heads/<branch> 是否存在
  try { // 执行 show-ref 校验
    await runGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]); // 退出 0 表示存在
    return true; // 存在
  } catch { // 非 0 表示不存在
    return false; // 不存在
  } // 结束检查
} // 结束 localBranchExists

async function rollbackProvisionWorktrees( // 逆序回滚本次 ProvisionJob 已尝试的全部 worktree、排他新建分支与聚合根文件
  attempts: ReadonlyArray<WorktreeAttempt>, // 已尝试挂载的 worktree 列表
  rootDir: string | null, // 多仓聚合根目录（单仓时为 null）
  claimedRootDir: boolean, // 是否由本次事务独占认领 rootDir
  wroteRootFiles: ReadonlyArray<string>, // 本次写出的聚合根文件列表
): Promise<{ clean: boolean; errors: string[] }> { // 返回零吞错回滚结果
  const cleanupErrors: string[] = []; // 汇总全部清理失败明细

  for (let i = attempts.length - 1; i >= 0; i -= 1) { // 严格逆序回滚 worktree 与排他新建分支
    const item = attempts[i]!; // 取出当前仓记录
    const realWtTarget = await canonicalizePath(item.worktreePath); // 归一化 worktree 物理路径
    let registeredBefore = new Set<string>(); // 记录回滚前已注册列表
    try { // 读取已注册 worktree 列表
      registeredBefore = await listRegisteredWorktreeRealpaths(item.repoRoot); // 查询已注册项
    } catch (err) { // 查询异常记入 cleanupErrors
      cleanupErrors.push(`查询 worktree 注册失败 (${item.repoRoot}): ${formatErrorMessage(err)}`); // 登记错误
    } // 结束查询

    const existsOnDisk = await pathExists(item.worktreePath); // 检查目录是否在盘
    const wasRegisteredOrCreated = registeredBefore.has(realWtTarget) || existsOnDisk; // 判定是否需清理 worktree

    if (wasRegisteredOrCreated) { // 仅清理确实已建或已注册的 worktree
      if (existsOnDisk) { // 本地目录可能已经接收了用户工作
        try { // 由共享补偿门禁验证现有内容
          await removeUnchangedWorktree(item); // 只移除未变化的本次 worktree
        } catch (err) { // 无法确认安全时保留工作树
          cleanupErrors.push(`回滚移除 worktree 未完成 (${item.worktreePath}): ${formatErrorMessage(err)}`); // 记入 AI 建区补偿失败
        } // 结束写入前检查及移除
      } // 结束已存在目录的补偿
      if (!(await pathExists(item.worktreePath))) { // 目录已消失时精准清理该条 admin 注册
        try { // 单条精准清理
          await pruneSingleMissingWorktreeAdmin(item.repoRoot, item.worktreePath); // 仅删该条 admin
        } catch (err) { // 清理失败登记错误
          cleanupErrors.push(`清理 worktree admin 注册失败 (${item.worktreePath}): ${formatErrorMessage(err)}`); // 登记错误
        } // 结束 admin 清理
      } // 结束缺失目录分支
    } // 结束 worktree 清理

    if (item.ownedNewBranch) { // 改动原因：改用共用原子 CAS 分支回收助手 rollbackOwnedBranchAtomically（CR-P1-06 / TC-MRA001-29）；业务背景：消除先读 SHA 再 branch -D 的竞态并确保并发推进 ref 时保留新值；影响范围：rollbackProvisionWorktrees
      const branchCleanup = await rollbackOwnedBranchAtomically(item.repoRoot, item.ownedNewBranch); // 执行基于 expectedSha 的原子条件删除与跟踪配置清理
      if (branchCleanup.error) { // 任一占用、并发前移或删除失败均计入 cleanupErrors
        cleanupErrors.push(branchCleanup.error); // 登记回滚未完成摘要
      } // 结束分支清理错误登记
    } // 结束 ownedNewBranch 分支
  } // 结束逆序遍历

  if (claimedRootDir && rootDir) { // 清理本次独占认领聚合根下的受管文件与空目录
    for (const filePath of wroteRootFiles) { // 逐一移除写出的 .multi-repo.json 与 AGENTS.md
      let fileLstat: Awaited<ReturnType<typeof fs.lstat>> | null = null; // 文件状态
      try { // 读取 lstat
        fileLstat = await lstatOrNull(filePath); // 不跟随软链检查
      } catch (err) { // 异常登记
        cleanupErrors.push(`回滚检查受管根文件状态失败 (${filePath}): ${formatErrorMessage(err)}`); // 登记错误
        continue; // 继续清理下一文件
      } // 结束检查
      if (fileLstat && !fileLstat.isSymbolicLink() && fileLstat.isFile()) { // 仅删除常规文件
        try { // 执行 unlink
          await fs.unlink(filePath); // 移除根文件
        } catch (err) { // 删除失败登记
          cleanupErrors.push(`回滚删除受管根文件失败 (${filePath}): ${formatErrorMessage(err)}`); // 登记错误
        } // 结束删除
      } else if (fileLstat) { // 被篡改为非常规文件拒绝删除并记不完整
        cleanupErrors.push(`回滚拒绝删除非常规受管根文件 (${filePath})`); // 登记错误
      } // 结束类型判定
    } // 结束受管文件循环
    try { // 仅当目录清空时由 rmdir 移除独占聚合根目录
      await fs.rmdir(rootDir); // 移除空目录
    } catch (err) { // 移除失败登记错误
      cleanupErrors.push(`回滚清理聚合目录失败 (${rootDir}): ${formatErrorMessage(err)}`); // 登记错误
    } // 结束目录清理
  } // 结束独占目录清理

  return { clean: cleanupErrors.length === 0, errors: cleanupErrors }; // 返回完整清理结果
} // 结束 rollbackProvisionWorktrees

async function compensateHostWorkspaceArchive( // 改动原因：收紧宿主归档补偿确认校验（CR-P1-05）；业务背景：仅当返回对象严格满足 res.error === null 且 res.workspaceId === createdHandle.id 时判补偿成功，缺确认/ID不符/非null错误一律判失败并保留 orphanedWorkspaceId；影响范围：server/ai-provisioner.ts
  paseo: AiProvisionerPaseoApi, // 宿主 API
  createdHandle: AiProvisionerWorkspaceHandle, // 已创建的工作区句柄
  checkNativeWorktree: boolean, // 单仓由宿主删除，调用前在插件侧检查磁盘
): Promise<{ ok: boolean; error: string | null }> { // 返回补偿成败与脱敏错误
  try { // 优先调用 handle.archive()，缺失时回退 paseo.workspaces.archive(id)
    if (checkNativeWorktree) { // 补偿可绕过 UI，直接保护被宿主管理的原生单仓
      const directory = createdHandle.directory; // 仅检查宿主返回的工作区目标
      if (!directory || !path.isAbsolute(directory)) throw new Error("无法确定原生工作树目录，保留工作区"); // 缺少绝对路径时不能确认安全
      const info = await lstatOrNull(directory); // 只将 ENOENT 视为已无磁盘内容
      if (info) { // 存在的目录必须通过独立 Git 检查
        if (!info.isDirectory()) throw new Error("原生工作树路径类型异常，保留工作区"); // 保留软链或非目录现场
        const top = (await runGit(directory, ["rev-parse", "--show-toplevel"])).trim(); // 避免向上查找到无关 Git 仓库
        if (await fs.realpath(top) !== await fs.realpath(directory)) throw new Error("原生工作树 Git 根身份无法确认"); // 必须准确命中即将归档的目录
        const verifiedHeadSha = await readWorktreeHead(directory); // 在安全探测前记录目标提交
        const state = await inspectGitState(directory, null); // 同时检查已跟踪、未跟踪和上游领先
        if (state.dirtyCount || state.untrackedCount || state.unpushedCount) throw new Error("原生工作树存在本地改动或未推送提交，保留工作区"); // 自动补偿不可强制放行
        const current = await fs.lstat(directory); // 复核安全检查前后的物理工作树
        if (!current.isDirectory() || current.dev !== info.dev || current.ino !== info.ino || await readWorktreeHead(directory) !== verifiedHeadSha) { // Git 写入或目录替换发生在安全探测期间
          throw new Error("原生工作树身份或 HEAD 已变化，保留工作区"); // 明确记录漂移原因
        } // 完成原生目标复验
        throw new Error("宿主未提供原生工作树原子删除保护，保留工作区"); // 即使复验通过也不能让未协调的宿主删除现存工作树
      } // 完成原生工作树磁盘检查
    } // 结束单仓补偿预检
    await archiveWorkspaceWithConfirmation(paseo.workspaces, createdHandle); // 对不存在的原生工作树和已本地清理的多仓核对宿主确认
    return { ok: true, error: null }; // 唯一确认路径：返回对象有效、ID 一致且 error === null
  } catch (err) { // 归档抛错绝不报 clean
    return { ok: false, error: sanitizeSecrets(`宿主工作区归档补偿异常 (orphanedWorkspaceId=${createdHandle.id}): ${formatErrorMessage(err)}`) }; // 返回脱敏异常
  } // 结束异常捕获
} // 结束 compensateHostWorkspaceArchive

function formatProviderModel(providerId: string | null | undefined, model?: string | null): string { // 改动原因：防御空值/非字符串入参避免触发 undefined.trim() 崩溃（QA-P1-02）；业务背景：统一拼装 Paseo SDK 所需的 provider/model 标识；影响范围：resolveLeadAgentConfig
  const cleanProvider = typeof providerId === "string" ? providerId.trim() : ""; // 空值防御后再清理 Provider ID 空白
  if (!cleanProvider) return ""; // 空 Provider 返回空串交由调用方走 create_failed 兜底
  const cleanModel = typeof model === "string" ? model.trim() : ""; // 防御性清理模型名空白
  if (!cleanModel) return cleanProvider; // 无模型名直接返回 Provider ID
  if (cleanProvider.includes("/")) return cleanProvider; // Provider 已含斜杠直接返回
  if (cleanModel.startsWith(`${cleanProvider}/`)) return cleanModel; // 模型已带前缀直接返回
  return `${cleanProvider}/${cleanModel}`; // 拼装标准 provider/model 格式
} // 结束 formatProviderModel

function pickDefaultModelFromList( // 改动原因：从真实 SDK 模型清单提取默认模型 ID（QA-P1-02 / 全量 SDK 契约巡检）；业务背景：listAvailable 不含 models，需从 snapshot.entries 或 listModels 补齐 "provider/model"；影响范围：resolveLeadAgentConfig
  models: ReadonlyArray<{ id: string; isDefault?: boolean; isSelectable?: boolean }> | undefined, // 模型列表
): string | null { // 返回选中的模型 ID 或 null
  if (!models || models.length === 0) return null; // 无模型清单返回 null
  const explicitDefault = models.find((m) => m.isDefault === true && m.isSelectable !== false && typeof m.id === "string" && m.id.trim().length > 0); // 优先默认且可选模型
  if (explicitDefault) return explicitDefault.id.trim(); // 返回默认模型
  const selectable = models.find((m) => m.isSelectable !== false && typeof m.id === "string" && m.id.trim().length > 0); // 次选首个可选模型
  if (selectable) return selectable.id.trim(); // 返回可选模型
  const first = models.find((m) => typeof m.id === "string" && m.id.trim().length > 0); // 兜底首个有效 ID
  return first ? first.id.trim() : null; // 返回兜底结果
} // 结束 pickDefaultModelFromList

async function resolveLeadAgentConfig( // 改动原因：对齐真实 SDK provider/available 与 snapshot.entries 契约并增加空值防御（QA-P1-02）；业务背景：按按次覆写 -> 插件设置 -> 可用 Profile -> 默认可用 Provider 解析 Lead 配置，杜绝 firstProvider.id undefined 崩溃；影响范围：server/ai-provisioner.ts
  paseo: AiProvisionerPaseoApi, // 宿主 API
  settings: MultiRepoSettings, // 插件设置
  overrideProfileId?: string, // 可选按次覆写 Profile ID
): Promise< // 返回解析后的 config 或失败原因及可选回退告警
  | {
      ok: true; // 解析成功
      config: { // 标准化 PaseoAgentConfig
        provider: string; // provider/model
        modeId?: string; // 可选模式
        thinkingOptionId?: string; // 可选思考深度
        options?: Record<string, unknown>; // 可选扩展项
      }; // 结束 config
      fallbackWarning: string | null; // 首选 Profile 失效回退时的中文告警
    }
  | { ok: false; error: string } // 无可用 Provider 或无法解析有效配置时返回失败原因
> {
  const snapshotModelsByProvider = new Map<string, ReadonlyArray<{ id: string; isDefault?: boolean; isSelectable?: boolean }>>(); // 缓存 snapshot.entries 中的模型列表供默认模型补齐
  const availableProviderIds: string[] = []; // 按宿主返回顺序记录全部真实可用的 Provider ID
  const seenProviderIds = new Set<string>(); // 去重集合

  const recordAvailableProvider = (rawProvider: unknown): void => { // 统一校验非空并登记可用 Provider ID
    if (typeof rawProvider !== "string") return; // 跳过非法字段防 undefined 污染
    const clean = rawProvider.trim(); // 去除首尾空白
    if (!clean || seenProviderIds.has(clean)) return; // 跳过空串与重复项
    seenProviderIds.add(clean); // 登记去重
    availableProviderIds.push(clean); // 保留有序列表
  }; // 结束 recordAvailableProvider

  const snapshotRes = paseo.providers?.snapshot // 可选拉取快照以获取真实 entries[].models（单次拉取供模型补齐与 listAvailable 缺省回退复用）
    ? await paseo.providers.snapshot().catch(() => null) // 容错读取快照
    : null; // 无 snapshot 接口置空
  for (const entry of snapshotRes?.entries ?? []) { // 索引快照中的真实 entries[].provider 与 models
    if (typeof entry.provider !== "string" || !entry.provider.trim()) continue; // 跳过非法条目
    const pid = entry.provider.trim(); // 规范化 Provider ID
    if (entry.models && entry.models.length > 0) { // 记录该 Provider 的模型列表
      snapshotModelsByProvider.set(pid, entry.models); // 写入模型缓存
    } // 结束模型登记
  } // 结束快照遍历

  if (paseo.providers?.listAvailable) { // 优先调用真实 listAvailable 并按 { provider, available } 过滤（QA-P1-02）
    const avail = await paseo.providers.listAvailable().catch(() => ({ providers: [] })); // 读取可用清单
    for (const item of avail.providers ?? []) { // 逐项按真实契约筛选
      if (item && item.available === true) { // 仅采信 available === true 的项
        recordAvailableProvider(item.provider); // 严格读取真实字段 item.provider（不再读 item.id）
      } // 结束可用判定
    } // 结束 listAvailable 遍历
  } else if (snapshotRes?.entries) { // 兜底读取 snapshot.entries
    for (const entry of snapshotRes.entries) { // 过滤启用且状态非 unavailable 的 Provider
      if (entry.enabled !== false && entry.status !== "unavailable") { // 校验启用与可用状态
        recordAvailableProvider(entry.provider); // 读取真实字段 entry.provider
      } // 结束状态判定
    } // 结束快照遍历
  } // 结束 Provider 读取

  if (availableProviderIds.length === 0) { // 0 可用 Provider 无法创建 Lead
    return { ok: false, error: "当前没有可用的 AI Provider，无法创建 Lead 会话" }; // 返回清晰失败说明
  } // 结束 0 Provider 守卫

  const resolveModelForProvider = async (providerId: string, explicitModel?: string | null): Promise<string | null> => { // 按显式模型 -> snapshot.entries -> listModels 顺序解析模型名
    const cleanExplicit = typeof explicitModel === "string" ? explicitModel.trim() : ""; // 校验显式模型
    if (cleanExplicit) return cleanExplicit; // 命中显式模型直接返回
    const fromSnapshot = pickDefaultModelFromList(snapshotModelsByProvider.get(providerId)); // 从快照提取默认模型
    if (fromSnapshot) return fromSnapshot; // 命中快照默认模型直接返回
    if (typeof paseo.providers?.listModels === "function") { // 兜底按单 Provider 调用 listModels
      const modelsRes = await paseo.providers.listModels(providerId).catch(() => null); // 容错拉取模型清单
      const fromList = pickDefaultModelFromList(modelsRes?.models); // 提取默认模型
      if (fromList) return fromList; // 返回查到的默认模型
    } // 结束 listModels 兜底
    return null; // 未获取到模型返回 null
  }; // 结束 resolveModelForProvider

  const configRes = await paseo.config?.get?.().catch(() => ({ config: { agentProfiles: [] } })); // 读取宿主 agentProfiles
  const allProfiles = configRes?.config?.agentProfiles ?? []; // 提取 Profiles
  const profileById = new Map(allProfiles.map((p) => [p.id, p])); // 按 ID 建映射

  const preferredProfileId = overrideProfileId ?? settings.ai.leadProfileId ?? null; // 解析首选 Profile ID
  let fallbackWarning: string | null = null; // 收集回退告警

  const pickProfileConfig = async (profile: (typeof allProfiles)[number]) => { // 将宿主 Profile 转换为标准 AgentConfig（自动补齐缺失 model）
    const defaultModel = await resolveModelForProvider(profile.provider, profile.model); // 解析模型（含 snapshot / listModels 兜底）
    const formattedProvider = formatProviderModel(profile.provider, defaultModel); // 拼装 provider/model
    if (!formattedProvider) return null; // 防御性拦截空 Provider
    return { // 构造标准 config
      provider: formattedProvider, // 标准 provider/model 标识
      ...(profile.modeId ? { modeId: profile.modeId } : {}), // 透传可选 modeId
      ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}), // 透传可选 thinkingOptionId
      ...(profile.options ? { options: profile.options } : {}), // 透传可选 provider options
    }; // 结束 config 构造
  }; // 结束转换函数

  if (preferredProfileId) { // 优先匹配用户指定或配置的 Lead Profile
    const preferred = profileById.get(preferredProfileId); // 查找首选 Profile
    if (preferred && seenProviderIds.has(preferred.provider)) { // 首选 Profile 有效且 Provider 可用
      const cfg = await pickProfileConfig(preferred); // 构造配置
      if (cfg) return { ok: true, config: cfg, fallbackWarning: null }; // 直接使用首选 Profile
    } // 结束命中判断
    fallbackWarning = `首选 Lead Profile "${preferredProfileId}" 已失效或对应 Provider 不可用，已自动回退到可用配置`; // 记录回退告警（lead_profile_fallback）
  } // 结束首选检查

  const fallbackProfile = allProfiles.find((p) => seenProviderIds.has(p.provider)); // 其次回退至任意可用 Profile
  if (fallbackProfile) { // 命中可用备选 Profile
    const cfg = await pickProfileConfig(fallbackProfile); // 构造配置
    if (cfg) return { ok: true, config: cfg, fallbackWarning }; // 返回备选配置
  } // 结束备选检查

  const firstProviderId = availableProviderIds[0]; // 最后兜底使用首个真实可用 Provider（已保证非空字符串）
  const fallbackModel = firstProviderId ? await resolveModelForProvider(firstProviderId, null) : null; // 提取默认模型以拼装 provider/model
  const formattedFallback = formatProviderModel(firstProviderId, fallbackModel); // 格式化最终 Provider 标识
  if (!formattedFallback) { // 极端空值保护：绝不抛 TypeError，返回结构化失败走 completed(create_failed)
    return { ok: false, error: "无法解析有效的默认 Lead Provider 标识" }; // 返回结构化失败
  } // 结束空值保护
  return { // 返回兜底配置
    ok: true, // 成功
    config: { provider: formattedFallback }, // 构造最小合规 config
    fallbackWarning, // 携带可能存在的告警
  }; // 结束返回
} // 结束 resolveLeadAgentConfig

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> { // 通用异步超时包装器并清理定时器防句柄泄漏
  let timer: ReturnType<typeof setTimeout> | null = null; // 定时器引用
  try { // 与超时 Promise 竞速
    return await Promise.race([ // 竞速执行
      promise, // 实际异步任务
      new Promise<never>((_, reject) => { // 超时拒绝分支
        timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs); // 到时抛错
      }), // 结束超时构造
    ]); // 结束 race
  } finally { // 无论成败立即清理定时器
    if (timer !== null) clearTimeout(timer); // 释放定时器句柄
  } // 结束清理
} // 结束 withTimeout

function hasOriginRemoteBranch(remoteBranches: readonly string[], branchName: string): boolean { // 兼容 listBranches 返回 origin/<name> 与裸分支名两种格式
  const clean = branchName.replace(/^origin\//, ""); // 归一化去除可能存在的前导 origin/
  return remoteBranches.includes(clean) || remoteBranches.includes(`origin/${clean}`); // 任一格式命中即视为远端存在
} // 结束 hasOriginRemoteBranch

async function checkPostFetchBranchConflicts( // fetch 完成后、建 ref/worktree 前基于最新本地+origin refs 执行二次分支重核（TC-MRA001-30）
  resolvedRepos: ReadonlyArray<{ key: string; alias: string; repoRoot: string; branchMode: "branch-off" | "checkout-branch"; baseBranch: string | null; branch: string }>, // 已就绪仓库清单
  listBranchesFn: typeof listBranches, // 分支枚举函数
): Promise<{ conflictRepoKey: string; message: string } | null> { // 无冲突返回 null，否则返回首个冲突仓与脱敏原因
  for (const repo of resolvedRepos) { // 逐仓读取最新 refs 快照
    const info = await listBranchesFn(repo.repoRoot); // 枚举最新本地分支、origin 远端分支与 worktree 占用
    const holder = Object.hasOwn(info.occupiedByWorktrees, repo.branch) ? info.occupiedByWorktrees[repo.branch] : undefined; // 检查 worktree 占用
    if (holder) { // 目标分支已被其他 worktree 占用
      return { conflictRepoKey: repo.key, message: `fetch 后重核发现分支 "${repo.branch}" 已被现有 worktree 占用 (${holder})` }; // 返回冲突
    } // 结束占用拦截

    if (repo.branchMode === "branch-off") { // 新建分支模式：严禁本地或远端 origin 已存在同名分支，且基线必须存在
      if (info.localBranches.includes(repo.branch)) { // 本地已存在同名分支
        return { conflictRepoKey: repo.key, message: `fetch 后重核发现本地已存在同名分支 "${repo.branch}"（branch-off 模式拒绝覆盖）` }; // 返回本地冲突
      } // 结束本地重名检查
      if (hasOriginRemoteBranch(info.remoteBranches, repo.branch)) { // 远端 origin 已存在同名分支（TC-MRA001-30 核心断言）
        return { conflictRepoKey: repo.key, message: `fetch 后重核发现远端 origin 已存在同名分支 "${repo.branch}"（远端已发生漂移）` }; // 返回远端漂移冲突
      } // 结束远端重名检查
      if (repo.baseBranch) { // 指定基线分支时核验本地或 origin 至少一侧存在
        const hasBase = info.localBranches.includes(repo.baseBranch) || hasOriginRemoteBranch(info.remoteBranches, repo.baseBranch); // 检查基线存在性
        if (!hasBase) { // 基线已从远端与本地消失
          return { conflictRepoKey: repo.key, message: `fetch 后重核发现基线分支 "${repo.baseBranch}" 在本地与 origin 均不存在` }; // 返回基线缺失冲突
        } // 结束基线检查
      } // 结束可选基线检查
    } else { // checkout-branch 模式：待检出分支必须在本地或 origin 存在
      const hasTarget = info.localBranches.includes(repo.branch) || hasOriginRemoteBranch(info.remoteBranches, repo.branch); // 检查待检出分支存在性
      if (!hasTarget) { // 分支已被删除或不存在
        return { conflictRepoKey: repo.key, message: `fetch 后重核发现待检出分支 "${repo.branch}" 在本地与 origin 均不存在` }; // 返回检出缺失冲突
      } // 结束存在性检查
    } // 结束模式分支
  } // 结束逐仓遍历
  return null; // 全部仓库通过二次重核
} // 结束 checkPostFetchBranchConflicts

/**
 * 改动原因：实现 MRA-001 T3 `ProvisionCommitPoint` 三步解耦落盘编排入口 `runAiProvisionJob`（DEC-MRA001-05/06 / CONTRACT-MRA001-03）。
 * 业务背景：严格串行编排预检 → 克隆/注册 → 全仓 `git fetch` → 二次分支重核 → 单/多仓建区与元数据持久化（窗口期失败/取消触发本地回滚 + 宿主 `archive()` 补偿并自动重水合）→ 越过分界点置 `committed=true` → 建唯一 Lead（无 prompt + `MSG-001` 主控标签 + 标题防冲突）→ 固定 `messageId` 投递首条脱敏需求消息。
 * 影响范围：server/ai-provisioner.ts、index.server.ts 与 tests/ai-provisioner.test.ts。
 */
export async function runAiProvisionJob( // 执行一次完整的 AI 工作区落盘与 Lead 联动订阅任务
  rawInput: AiProvisionWatchInput, // 落盘订阅入参
  context: { // 订阅输出流与外部断连取消信号
    push: (event: AiProvisionEvent) => Promise<void>; // 推送脱敏落盘事件
    signal: AbortSignal; // 客户端断连或插件停止信号
  }, // 结束 context
  deps: AiProvisionerDeps, // 宿主 API、设置与 DI 接缝
): Promise<void> { // 推完唯一终态事件（completed 或 rolled_back）后自然关流
  const input = AiProvisionWatchInputSchema.parse(rawInput); // 入口强校验入参结构
  const nowFn = deps.nowFn ?? (() => new Date()); // 取时钟函数
  const cloneRepoFn = deps.cloneRepoFn ?? cloneRepoToBaseDir; // 取安全克隆函数
  const fetchRepoFn = deps.fetchRepoFn ?? fetchRepoOrigin; // 取远端 fetch 函数
  const registerProjectFn = deps.registerProjectFn ?? registerProject; // 取项目注册函数
  const listBranchesFn = deps.listBranchesFn ?? listBranches; // 取分支枚举函数
  const multiRepoIndex = deps.index ?? defaultMultiRepoIndex; // 取多仓内存索引
  const leadCreateTimeoutMs = deps.leadCreateTimeoutMs ?? LEAD_CREATE_TIMEOUT_MS; // Lead 创建超时
  const leadSendTimeoutMs = deps.leadSendTimeoutMs ?? LEAD_SEND_TIMEOUT_MS; // Lead 投递超时

  const hydratePlan = async (plan: WorkspacePlan): Promise<{ plan: WorkspacePlan; gate: PlanGateDecision }> => { // 统一水合调用封装
    if (deps.hydratePlanFn) { // 优先走注入覆写
      return deps.hydratePlanFn(plan, false); // 执行注入水合
    } // 结束覆写分支
    return hydrateWorkspacePlan(plan, false, { // 调用默认确定性水合引擎
      paseo: deps.paseo satisfies PlanHydratorPaseoApi, // 改动原因：消除 as unknown as 双重断言（CR-P1-05）；业务背景：以 satisfies 直接受编译期校验透传只读项目查询 API；影响范围：server/ai-provisioner.ts
      settings: deps.settings, // 透传插件设置
      listBranchesFn, // 复用分支枚举函数
      ...(deps.gitCloneDeps ? { gitCloneDeps: deps.gitCloneDeps } : {}), // 透传克隆 DI（含测试回环开关）
      ...(deps.hydratorDeps ?? {}), // 透传额外水合 DI
    }); // 结束默认水合
  }; // 结束 hydratePlan 封装

  let terminalEmitted = false; // 保证整个订阅至多推送 1 条终态事件
  const safePush = async (event: AiProvisionEvent): Promise<void> => { // 统一递归脱敏并推送事件
    const isTerminal = event.type === "completed" || event.type === "rolled_back"; // 判断是否为终态事件
    if (terminalEmitted) return; // 终态后严禁再推任何事件
    if (isTerminal) terminalEmitted = true; // 锁定终态标记
    if (context.signal.aborted && !isTerminal) return; // 订阅已断开时跳过非终态噪声
    try { // 递归脱敏后推送到订阅端
      await context.push(sanitizeRecord(event)); // 零凭据推送
    } catch { // 客户端断连时静默吸收 push 异常，确保回滚或已提交收尾继续完成
      // 忽略断连写异常
    } // 结束推送捕获
  }; // 结束 safePush

  let committed = false; // 标记是否已越过 ProvisionCommitPoint（建区与 metadata 均已确认成功）
  let postCommitCancelled = false; // 标记分界点后是否收到取消 Lead 信号
  let resolvePostCommitCancel!: () => void; // 分界点后取消竞速 Promise 触发器
  const postCommitCancelPromise = new Promise<void>((resolve) => { resolvePostCommitCancel = resolve; }); // 构造可被取消事件唤醒的 Promise
  const jobAbortController = new AbortController(); // 本任务协作取消控制器

  if (deps.registry) { // 注册活跃任务并阻止同 jobId 并发双建
    const reg = deps.registry.register({ // 登记 provision 任务
      jobId: input.jobId, // 任务 ID
      kind: "provision", // 落盘任务类型
      abortController: jobAbortController, // 绑定取消控制器
      isPostCommit: () => committed, // 暴露实时分界点状态供 ai_cancel_job 返回 cancelling 或 post_commit_lead_only
      onPostCommitCancel: () => { // 分界点后取消仅作用于 Lead 投递，绝不回滚工作区
        postCommitCancelled = true; // 置位分界点后取消标记
        resolvePostCommitCancel(); // 唤醒正在等待的 send 竞速
      }, // 结束分界点后取消钩子
    }); // 结束注册
    if (!reg.ok) { // 重复 jobId 直接以 preflight_blocked 终态安全退出，不影响原在途任务
      const fallbackGate = evaluatePlanGate(input.plan, false); // 计算兜底门控
      await safePush({ // 推送唯一终态并关流
        type: "rolled_back", // 终态类型
        jobId: input.jobId, // 任务 ID
        reason: "preflight_blocked", // 重复任务拒止原因
        failedRepoKey: null, // 无特定失败仓
        message: "相同任务 ID 已在执行中，已忽略重复提交", // 中文说明
        rollbackClean: true, // 零副作用
        orphanedWorkspaceId: null, // 无孤儿工作区
        cleanupErrors: [], // 无清理错误
        preservedClonedPaths: [], // 无克隆目录
        rehydratedPlan: sanitizeRecord(input.plan), // 脱敏返回原方案
        rehydratedGate: fallbackGate, // 返回兜底门控
      }); // 结束推送
      return; // 直接退出且不注销原任务
    } // 结束重复拦截
  } // 结束注册表接入

  const onExternalAbort = (): void => { // 订阅断连仅在分界点前触发本地回滚取消；越过分界点后绝不回滚工作区（TC-MRA001-31）
    if (!committed && !jobAbortController.signal.aborted) { // 分界点前断连触发取消回滚
      jobAbortController.abort(); // 触发中止
    } // 结束分界点前判定
  }; // 结束外部中止监听
  if (context.signal.aborted) { // 启动时已断连立即同步
    onExternalAbort(); // 触发处理
  } else { // 绑定一次性监听
    context.signal.addEventListener("abort", onExternalAbort, { once: true }); // 监听订阅断连
  } // 结束监听绑定

  const isPreCommitAborted = (): boolean => !committed && jobAbortController.signal.aborted; // 统一判定是否处于分界点前取消态

  const initialSelectedCount = input.plan.repos.filter((r) => r.selected).length; // 统计初始选中仓数用于进度展示
  const emitProgress = async ( // 便捷推送阶段进度事件
    stage: Extract<AiProvisionEvent, { type: "progress" }>["stage"], // 当前落盘阶段
    message: string, // 进度文案
    completedRepos: number, // 已完成仓数
    totalRepos: number, // 总仓数
    repoKey?: string, // 可选当前仓库 key
  ): Promise<void> => {
    await safePush({ // 构造并推送进度事件
      type: "progress", // 进度事件类型
      jobId: input.jobId, // 任务 ID
      stage, // 阶段枚举
      ...(repoKey ? { repoKey } : {}), // 透传当前仓库 key
      message: sanitizeSecrets(message), // 脱敏文案
      completedRepos, // 已完成数
      totalRepos, // 总数
      timestamp: nowFn().toISOString(), // ISO 时间戳
    }); // 结束推送
  }; // 结束 emitProgress

  const emitWarning = async ( // 便捷推送非阻断告警事件
    code: Extract<AiProvisionEvent, { type: "warning" }>["code"], // 告警码
    message: string, // 告警文案
  ): Promise<void> => {
    await safePush({ // 推送脱敏告警
      type: "warning", // 告警类型
      jobId: input.jobId, // 任务 ID
      code, // 告警码
      message: sanitizeSecrets(message), // 脱敏文案
    }); // 结束推送
  }; // 结束 emitWarning

  // 事务过程可变状态（用于分界点前统一逆序回滚与宿主归档补偿）
  const preservedClonedPathsSet = new Set<string>(); // 保留已成功克隆/复用的公共仓物理路径（回滚绝不删除）
  const attempts: WorktreeAttempt[] = []; // 记录全部已尝试挂载的 worktree 与排他新建分支凭证
  const wroteRootFiles: string[] = []; // 记录多仓聚合根本次写出的 .multi-repo.json 与 AGENTS.md
  let claimedRootDir = false; // 标记多仓聚合根目录是否由本次事务独占创建
  let multiRootDir: string | null = null; // 记录多仓聚合根目录路径
  let createdHandle: AiProvisionerWorkspaceHandle | null = null; // workspaces.create 返回后立即登记句柄，用于窗口期宿主补偿
  let rollbackExecuted = false; // 改动原因：为 rollbackAndEmit 增加单次幂等守卫（CR-P1-04）；业务背景：防止内层已回滚或顶层异常兜底重复执行回滚/归档补偿；影响范围：runAiProvisionJob
  let preCommitFailureReason: Extract<AiProvisionEvent, { type: "rolled_back" }>["reason"] = "preflight_blocked"; // 改动原因：跟踪分界点前当前阶段默认回滚原因码（CR-P1-04）；业务背景：顶层 catch 捕获未预期异常时按所在阶段给出准确结构化 reason；影响范围：runAiProvisionJob
  let activeRepoKey: string | null = null; // 改动原因：记录当前正在处理的仓库 key（CR-P1-04）；业务背景：顶层未预期异常兜底时透传对应 failedRepoKey；影响范围：runAiProvisionJob
  let effectiveWorkspaceKind: "single" | "multi" = input.plan.workspaceKindLockedMulti || input.plan.workspaceKind === "multi" || initialSelectedCount >= 2 ? "multi" : "single"; // 改动原因：提升工作区形态至顶层作用域（CR-P1-04）；业务背景：分界点后顶层 catch 兜底发 completed 终态时可读取最终形态；影响范围：runAiProvisionJob
  let committedWorkspaceId = ""; // 改动原因：提升已提交工作区 ID 至顶层作用域（CR-P1-04）；业务背景：分界点后异常兜底绝不回滚并准确保留工作区坐标；影响范围：runAiProvisionJob
  let committedRootDir = ""; // 改动原因：提升已提交工作区根目录至顶层作用域（CR-P1-04）；业务背景：分界点后异常兜底准确保留根目录；影响范围：runAiProvisionJob
  let committedRepoBindings: RepoBinding[] = []; // 改动原因：提升多仓绑定列表至顶层作用域（CR-P1-04）；业务背景：保持与工作区提交态同步；影响范围：runAiProvisionJob
  let committedLeadAgentId: string | null = null; // 改动原因：记录已创建唯一 Lead ID 供分界点后异常兜底保留（CR-P1-04）；业务背景：确保 Lead 已建后若后续代码抛出未预期异常仍保留原 ID 与重发能力；影响范围：runAiProvisionJob
  let committedLeadMessageId: string | null = null; // 改动原因：记录固定 Lead 消息 ID 供分界点后异常兜底保留（CR-P1-04）；业务背景：维持分界点后三元组完整；影响范围：runAiProvisionJob

  const rollbackAndEmit = async ( // 分界点前统一执行本地回滚 + 宿主 archive() 补偿 + 自动重水合并推 rolled_back 终态
    reason: Extract<AiProvisionEvent, { type: "rolled_back" }>["reason"], // 精确失败/取消原因码
    failedRepoKey: string | null, // 触发失败的仓库 key
    message: string, // 脱敏失败说明
  ): Promise<void> => {
    if (rollbackExecuted || terminalEmitted || committed) return; // 改动原因：单次幂等与分界点保护守卫（CR-P1-04）；业务背景：杜绝重复回滚或分界点后误回滚；影响范围：runAiProvisionJob
    rollbackExecuted = true; // 立即置位确保整个生命周期至多执行一次回滚补偿
    const localRb = await rollbackProvisionWorktrees(attempts, multiRootDir, claimedRootDir, wroteRootFiles); // 逆序清理本地 worktree/排他分支/聚合根
    const cleanupErrors: string[] = [...localRb.errors]; // 汇总本地与宿主补偿全部失败项
    let orphanedWorkspaceId: string | null = null; // 宿主补偿失败时记录孤儿工作区 ID（TC-MRA001-41）

    if (createdHandle) { // workspaces.create 已返回 ID 但尚未越过分界点时必须执行宿主 archive() 补偿
      const compRes = localRb.clean // 本地现场已保留时同步保留宿主工作区入口
        ? await compensateHostWorkspaceArchive(deps.paseo, createdHandle, effectiveWorkspaceKind === "single") // 本地安全后才能调用宿主归档
        : { ok: false, error: "本地补偿未完成，保留宿主工作区以便恢复" }; // 避免宿主归档触发后置清理再次碰触风险数据
      if (!compRes.ok) { // 补偿失败绝不谎报 clean，明确回传 orphanedWorkspaceId
        orphanedWorkspaceId = createdHandle.id; // 暴露孤儿工作区 ID 引导人工核查
        cleanupErrors.push(compRes.error ?? `宿主工作区归档补偿失败 (${createdHandle.id})`); // 记入清理失败摘要
      } // 结束补偿失败处理
    } // 结束宿主补偿分支

    let rehydratedPlan: WorkspacePlan = sanitizeRecord(input.plan); // 重水合方案兜底
    let rehydratedGate: PlanGateDecision = evaluatePlanGate(rehydratedPlan, false); // 重水合门控兜底
    try { // 回滚后自动调用 hydrateWorkspacePlan 核实磁盘与远端实时落态（支持用户直接重试）
      const hydrated = await hydratePlan(input.plan); // 执行重新水合
      rehydratedPlan = hydrated.plan; // 更新最新方案
      rehydratedGate = hydrated.gate; // 更新最新门控
    } catch { // 重水合偶发异常时回退脱敏方案与本地门控计算，确保 rolled_back 终态必达
      // 保留上方安全兜底值
    } // 结束重水合异常兜底

    await safePush({ // 推送唯一 rolled_back 终态事件
      type: "rolled_back", // 回滚终态类型
      jobId: input.jobId, // 任务 ID
      reason, // 精确原因码
      failedRepoKey, // 失败仓 key
      message: sanitizeSecrets(message), // 脱敏失败文案
      rollbackClean: cleanupErrors.length === 0 && orphanedWorkspaceId === null, // 仅零清理错误且无孤儿工作区时才可报 clean
      orphanedWorkspaceId, // 孤儿工作区 ID 或 null
      cleanupErrors: cleanupErrors.map((e) => sanitizeSecrets(e)), // 脱敏清理明细
      preservedClonedPaths: [...preservedClonedPathsSet], // 已保留的有效公共克隆目录清单
      rehydratedPlan, // 重水合后的最新方案
      rehydratedGate, // 重水合后的最新门控
    }); // 结束推送
  }; // 结束 rollbackAndEmit

  try { // 进入受控全链路编排生命周期
    // 步骤 0：首条进度事件 <=1s 立即推送
    await emitProgress("preflight", "正在预检工作区规划方案与仓库状态…", 0, initialSelectedCount); // 首条 progress
    if (isPreCommitAborted()) { // 检查早取消
      await rollbackAndEmit("cancelled", null, "工作区创建已取消"); // 推送取消回滚终态
      return; // 退出
    } // 结束取消检查

    // 步骤 1.0：确定性预检水合（含选仓校验、URL 校验、本地/远端分支预检与 cloneBaseDir 校验）
    const preflight = await hydratePlan(input.plan); // 执行权威预检水合
    if (isPreCommitAborted()) { // 预检期间取消立即返回
      await rollbackAndEmit("cancelled", null, "工作区创建在预检阶段已取消"); // 推送取消回滚
      return; // 退出
    } // 结束取消检查

    const preflightPlan = preflight.plan; // 预检后权威方案
    const selectedPlanRepos = preflightPlan.repos.filter((r) => r.selected); // 提取全部已选仓
    if (!preflight.gate.canConfirm || preflight.gate.totalBlockingCount > 0 || selectedPlanRepos.length === 0) { // 任一阻断项即以 preflight_blocked 拦截，零写入
      const firstRepoBlocking = selectedPlanRepos.find((r) => r.blockingIssues.length > 0); // 定位首个阻断仓
      const firstMsg = firstRepoBlocking?.blockingIssues[0]?.message ?? preflightPlan.globalBlockingIssues[0]?.message ?? "规划方案存在未解除阻断项，已停止创建"; // 提取阻断说明
      await safePush({ // 零副作用直推 preflight_blocked 终态（复用当前预检水合结果避免重复水合）
        type: "rolled_back", // 终态类型
        jobId: input.jobId, // 任务 ID
        reason: "preflight_blocked", // 预检阻断码
        failedRepoKey: firstRepoBlocking?.key ?? null, // 首个阻断仓 key
        message: sanitizeSecrets(firstMsg), // 脱敏说明
        rollbackClean: true, // 零写入必 clean
        orphanedWorkspaceId: null, // 无孤儿
        cleanupErrors: [], // 无清理错
        preservedClonedPaths: [], // 无克隆目录
        rehydratedPlan: preflightPlan, // 返回最新预检方案
        rehydratedGate: preflight.gate, // 返回最新预检门控
      }); // 结束推送
      return; // 零写入退出
    } // 结束预检门控

    const totalRepos = selectedPlanRepos.length; // 锁定最终选中仓库总数
    effectiveWorkspaceKind = // 改动原因：写入已提升的顶层工作区形态变量（CR-P1-04）；业务背景：保持单/多仓形态对顶层 catch 可见；影响范围：runAiProvisionJob
      totalRepos >= 2 || preflightPlan.workspaceKindLockedMulti || preflightPlan.workspaceKind === "multi"
        ? "multi" // 多仓聚合模式（含 1 仓手切 multi，TC-MRA001-23）
        : "single"; // 单仓原生 worktree 模式（TC-MRA001-22）

    // 多仓模式下前置校验别名不命中聚合根保留文件（.multi-repo.json / AGENTS.md）
    if (effectiveWorkspaceKind === "multi") { // 仅多仓需要校验聚合根保留名
      for (const repo of selectedPlanRepos) { // 逐仓核验别名
        if (RESERVED_ROOT_FILENAMES.has(repo.alias.trim().toLowerCase())) { // 命中保留文件名提前阻断
          await rollbackAndEmit("preflight_blocked", repo.key, `子仓别名 "${repo.alias}" 与多仓工作区保留文件冲突`); // 推送阻断
          return; // 退出
        } // 结束命中判断
      } // 结束别名检查
    } // 结束多仓别名检查

    // 步骤 1.1：串行处理 remote_clone（克隆+注册）与 local_unregistered（注册），确保逐仓进度可见
    interface ResolvedProvisionRepo { // 克隆/注册后的规范单仓上下文
      readonly key: string; // 仓 key
      readonly alias: string; // 子仓别名
      readonly serviceName: string; // 服务名
      readonly projectId: string; // 已注册项目 ID
      readonly repoRoot: string; // 规范物理仓根路径
      readonly branchMode: "branch-off" | "checkout-branch"; // 显式分支模式
      readonly baseBranch: string | null; // 基线分支
      readonly branch: string; // 目标分支
      readonly reason: string; // 选仓理由
    } // 结束 ResolvedProvisionRepo

    const resolvedRepos: ResolvedProvisionRepo[] = []; // 按原始顺序收集就绪仓库
    const effectiveProjectBrowserDeps: ProjectBrowserDeps = { // 组装 registerProject 依赖（保持 PASEO_HOME fail-closed）
      paseo: deps.paseo satisfies ProjectBrowserDeps["paseo"], // 改动原因：消除 as unknown as 双重断言（CR-P1-05）；业务背景：利用 satisfies 直接校验 AiProvisionerPaseoApi 满足 ProjectBrowserPaseoApi；影响范围：server/ai-provisioner.ts
      ...(deps.projectBrowserDeps ?? {}), // 合并测试注入覆写
    }; // 结束注册依赖组装

    for (let i = 0; i < selectedPlanRepos.length; i += 1) { // 串行处理每个选中仓的来源就绪
      const repo: WorkspacePlanRepo = selectedPlanRepos[i]!; // 当前仓
      activeRepoKey = repo.key; // 改动原因：记录当前处理仓库 key（CR-P1-04）；业务背景：未预期异常兜底可精准回报失败仓；影响范围：runAiProvisionJob
      preCommitFailureReason = repo.sourceKind === "remote_clone" ? "clone_failed" : "register_failed"; // 改动原因：同步阶段默认回滚码（CR-P1-04）；业务背景：兜底异常准确映射克隆/注册阶段；影响范围：runAiProvisionJob
      if (isPreCommitAborted()) { // 每仓开始前检查取消信号
        await rollbackAndEmit("cancelled", repo.key, "工作区创建在准备仓库阶段已取消"); // 回滚并重水合
        return; // 退出
      } // 结束取消检查

      if (repo.sourceKind === "remote_clone") { // 远端仓库：先安全克隆再注册项目
        await emitProgress("cloning", `正在克隆远程仓库 ${repo.serviceName} (${repo.alias})…`, i, totalRepos, repo.key); // 推送克隆进度
        try { // 执行原子安全克隆与项目注册
          const cloneRes = await cloneRepoFn( // 调用 cloneRepoToBaseDir
            { // 克隆入参
              gitUrl: repo.gitUrl!, // 已过预检的无凭据远端地址
              cloneBaseDir: deps.settings.ai.cloneBaseDir, // 公共克隆目录
              signal: jobAbortController.signal, // 透传取消信号（取消时 SIGTERM 并删 .tmp-*）
              register: true, // 自动注册为 Paseo Project
            }, // 结束入参
            { // 透传克隆 DI
              ...(deps.gitCloneDeps ?? {}), // 合并外部注入
              projectBrowserDeps: deps.gitCloneDeps?.projectBrowserDeps ?? effectiveProjectBrowserDeps, // 透传项目注册依赖
            }, // 结束 DI
          ); // 结束克隆调用
          if (cloneRes.cloned || cloneRes.reusedExisting) { // 登记已保留的公共克隆目录（回滚绝不删除）
            preservedClonedPathsSet.add(cloneRes.repoRoot); // 加入保留清单
          } // 结束目录登记
          await emitProgress("registering", `已就绪并注册远程仓库 ${repo.alias}`, i + 1, totalRepos, repo.key); // 推送注册完成进度
          if (!cloneRes.projectId) { // 防御注册结果缺 projectId
            throw new CloneRegisterError("项目注册未返回有效 projectId", cloneRes.repoRoot); // 保留目录并归类 register_failed
          } // 结束防空校验
          resolvedRepos.push({ // 加入就绪清单
            key: repo.key, // key
            alias: repo.alias, // 别名
            serviceName: repo.serviceName, // 服务名
            projectId: cloneRes.projectId, // 项目 ID
            repoRoot: cloneRes.repoRoot, // 物理仓根
            branchMode: repo.branchMode, // 显式分支模式
            baseBranch: repo.baseBranch, // 基线分支
            branch: repo.branch, // 目标分支
            reason: repo.reason, // 选仓依据
          }); // 结束入队
        } catch (err) { // 精确区分取消、CloneRegisterError 与克隆失败
          if (err instanceof CloneRegisterError) { // 克隆成功但注册失败：保留公共仓并报 register_failed（TC-MRA001-28）
            preservedClonedPathsSet.add(err.preservedClonedPath); // 记录保留的公共仓路径
            await rollbackAndEmit("register_failed", repo.key, err.message); // 回滚并重水合为 local_unregistered
            return; // 退出
          } // 结束注册失败分支
          if (isPreCommitAborted()) { // 若因主动取消中断克隆，归类 cancelled
            await rollbackAndEmit("cancelled", repo.key, `克隆仓库 ${repo.alias} 已取消`); // 回滚
            return; // 退出
          } // 结束取消分支
          await rollbackAndEmit("clone_failed", repo.key, formatErrorMessage(err)); // 其余归类 clone_failed
          return; // 退出
        } // 结束克隆异常捕获
      } else if (repo.sourceKind === "local_unregistered") { // 本地未注册仓：仅注册不克隆（TC-MRA001-20/28）
        await emitProgress("registering", `正在注册本地仓库 ${repo.alias}…`, i, totalRepos, repo.key); // 推送注册进度
        try { // 复用 registerProject 执行 Fail-Closed 幂等注册
          const regRes = await registerProjectFn({ path: repo.repoRoot!, useGitRoot: true }, effectiveProjectBrowserDeps); // 执行项目注册
          resolvedRepos.push({ // 加入就绪清单
            key: repo.key, // key
            alias: repo.alias, // 别名
            serviceName: repo.serviceName, // 服务名
            projectId: regRes.projectId, // 注册得到的项目 ID
            repoRoot: await canonicalizePath(regRes.rootPath), // 归一化 registerProject 返回的权威物理仓根路径
            branchMode: repo.branchMode, // 显式分支模式
            baseBranch: repo.baseBranch, // 基线分支
            branch: repo.branch, // 目标分支
            reason: repo.reason, // 选仓依据
          }); // 结束入队
        } catch (err) { // 注册失败归类 register_failed
          if (isPreCommitAborted()) { // 取消优先归类 cancelled
            await rollbackAndEmit("cancelled", repo.key, `注册本地仓库 ${repo.alias} 已取消`); // 回滚
            return; // 退出
          } // 结束取消判断
          await rollbackAndEmit("register_failed", repo.key, `注册本地仓库 ${repo.alias} 失败: ${formatErrorMessage(err)}`); // 回滚并重水合
          return; // 退出
        } // 结束异常捕获
      } else { // 已注册仓库：直接归一化真实仓根路径
        const realRoot = await canonicalizePath(repo.repoRoot!); // 归一化物理根路径
        resolvedRepos.push({ // 加入就绪清单
          key: repo.key, // key
          alias: repo.alias, // 别名
          serviceName: repo.serviceName, // 服务名
          projectId: repo.projectId!, // 已有项目 ID
          repoRoot: realRoot, // 物理仓根
          branchMode: repo.branchMode, // 显式分支模式
          baseBranch: repo.baseBranch, // 基线分支
          branch: repo.branch, // 目标分支
          reason: repo.reason, // 选仓依据
        }); // 结束入队
      } // 结束来源分支
    } // 结束来源就绪循环

    // 步骤 1.2：全仓 git fetch（并发 <=4），必须在创建任意 worktree 之前全部完成（TC-MRA001-21/24/30）
    if (isPreCommitAborted()) { // fetch 前检查取消
      await rollbackAndEmit("cancelled", null, "工作区创建在同步远端前已取消"); // 回滚
      return; // 退出
    } // 结束取消检查
    await emitProgress("fetching", `正在同步全部 ${totalRepos} 个仓库的远端引用…`, 0, totalRepos); // 推送 fetching 阶段开始

    const fetchAbortController = new AbortController(); // 子取消控制器：任一仓 fetch 失败或外层取消时联动中止其余 fetch
    const forwardToFetch = (): void => { // 转发外层取消到 fetch
      if (!fetchAbortController.signal.aborted) fetchAbortController.abort(); // 中止在途 fetch
    }; // 结束转发
    jobAbortController.signal.addEventListener("abort", forwardToFetch, { once: true }); // 监听外层取消

    let fetchedCount = 0; // 已完成 fetch 仓数
    let firstFetchFailure: { repoKey: string; message: string } | null = null; // 首个 fetch 失败记录

    try { // 有界并发执行全仓 origin 同步
      await mapWithConcurrency(resolvedRepos, FETCH_MAX_CONCURRENCY, async (repo) => { // 最大并发 <=4
        if (fetchAbortController.signal.aborted || isPreCommitAborted()) return; // 已中止则早退
        try { // 执行单仓 fetch 前屏障与远端同步
          if (deps.onBeforeFetch) { // 可选测试屏障：验证上游漂移（TC-MRA001-30）
            await deps.onBeforeFetch({ key: repo.key, alias: repo.alias, repoRoot: repo.repoRoot }); // 触发屏障
          } // 结束测试屏障
          await fetchRepoFn(repo.repoRoot, { // 调用 fetchRepoOrigin（无 origin 纯本地仓自动安全跳过）
            signal: fetchAbortController.signal, // 绑定取消信号
            deps: deps.gitCloneDeps, // 透传克隆 DI（含 runGitRawFn 与 env）
          }); // 结束 fetch
          fetchedCount += 1; // 递增完成数
          await emitProgress("fetching", `已同步仓库 ${repo.alias} 的远端引用`, fetchedCount, totalRepos, repo.key); // 推送单仓完成进度
        } catch (err) { // 捕获单仓 fetch 失败并记录首个失败仓
          if (!firstFetchFailure) { // 仅保留首个触发失败的仓库定位信息
            firstFetchFailure = { repoKey: repo.key, message: formatErrorMessage(err) }; // 记录失败详情
          } // 结束首错记录
          if (!fetchAbortController.signal.aborted) { // 立即中止其余在途 fetch
            fetchAbortController.abort(); // 联动取消
          } // 结束中止
        } // 结束单仓异常捕获
      }); // 结束并发 fetch
    } finally { // 解除外层监听防泄漏
      jobAbortController.signal.removeEventListener("abort", forwardToFetch); // 移除监听
    } // 结束 fetch 块

    if (isPreCommitAborted()) { // 若因主动取消中断 fetch，归类 cancelled
      await rollbackAndEmit("cancelled", null, "同步远端引用阶段已取消"); // 回滚
      return; // 退出
    } // 结束取消判断
    if (firstFetchFailure !== null) { // 任一仓 fetch 失败立即回滚并重水合（TC-MRA001-24）
      const failure = firstFetchFailure as { repoKey: string; message: string }; // 收窄首个失败记录类型
      await rollbackAndEmit("fetch_failed", failure.repoKey, failure.message); // 推送 fetch_failed 回滚终态
      return; // 退出
    } // 结束 fetch 失败拦截

    // 步骤 1.3：fetch 后、建 ref/worktree 前基于最新 refs 二次分支重核（TC-MRA001-30）
    activeRepoKey = null; // 改动原因：重置单仓上下文（CR-P1-04）；业务背景：进入全仓 fetch 后重核阶段；影响范围：runAiProvisionJob
    preCommitFailureReason = "fetch_failed"; // 改动原因：标记二次分支重核阶段兜底原因码（CR-P1-04）；业务背景：防止未预期异常归类失真；影响范围：runAiProvisionJob
    const postFetchConflict = await checkPostFetchBranchConflicts(resolvedRepos, listBranchesFn); // 执行全仓二次重核
    if (postFetchConflict) { // 发现漂移冲突立即拦截，0 建 ref / 0 worktree / 0 workspace / 0 Lead
      await rollbackAndEmit("post_fetch_branch_conflict", postFetchConflict.conflictRepoKey, postFetchConflict.message); // 回滚并重水合暴露阻断码
      return; // 退出
    } // 结束二次重核拦截

    // 构造全脱敏结构化 RequirementContext 供单仓 metadata 或多仓三落点共用
    const sanitizedRequirementContext: RequirementContext = RequirementContextSchema.parse( // 强校验并递归脱敏
      sanitizeRecord({ // 脱敏全部文本字段
        version: 1, // 固定版本 1
        createdAt: nowFn().toISOString(), // 生成时间
        requirementText: preflightPlan.requirementText, // 原始需求正文
        requirementSummary: preflightPlan.requirementSummary, // 需求摘要
        externalRefs: preflightPlan.externalRefs, // 外部引用列表
        repos: resolvedRepos.map((r) => ({ // 逐仓规划明细
          alias: r.alias, // 别名
          serviceName: r.serviceName, // 服务名
          branchMode: r.branchMode, // 显式分支模式
          baseBranch: r.baseBranch, // 基线分支
          branch: r.branch, // 目标分支
          reason: r.reason, // 选仓理由
        })), // 结束仓列表映射
      }), // 结束脱敏入参
    ); // 结束 RequirementContext 构造

    // 步骤 1.4：按 single / multi 执行建区与 metadata 持久化，两者均确认成功才越过 ProvisionCommitPoint
    if (effectiveWorkspaceKind === "single") { // 单仓原生 worktree 路径：仅写 workspace.metadata.requirementContext，绝不触碰业务仓任何文件（TC-MRA001-22）
      const singleRepo = resolvedRepos[0]!; // 唯一选中仓
      activeRepoKey = singleRepo.key; // 改动原因：记录单仓上下文供顶层异常兜底定位（CR-P1-04）；业务背景：窗口异常可精确指向失败仓；影响范围：runAiProvisionJob
      preCommitFailureReason = "workspace_create_failed"; // 改动原因：进入单仓建区阶段（CR-P1-04）；业务背景：建区前未预期异常按 workspace_create_failed 归类；影响范围：runAiProvisionJob
      if (isPreCommitAborted()) { // 建区前检查取消
        await rollbackAndEmit("cancelled", singleRepo.key, "单仓工作区创建已取消"); // 取消回滚
        return; // 退出
      } // 结束取消检查

      await emitProgress("creating_workspace", `正在创建单仓工作区 ${preflightPlan.title}…`, 0, 1, singleRepo.key); // 推送单仓建区进度
      const singleSource = // 严格构造与 MRW-001 一致的原生 worktree source（不传 agent 保持三步解耦）
        singleRepo.branchMode === "checkout-branch"
          ? { // 检出既有本地或远端分支模式
              kind: "worktree" as const, // 原生 worktree 类型
              cwd: singleRepo.repoRoot, // 物理仓根
              projectId: singleRepo.projectId, // 项目 ID
              action: "checkout" as const, // 检出动作
              refName: singleRepo.branch, // 目标分支名
              worktreeSlug: preflightPlan.slug, // 透传安全 slug
            } // 结束 checkout 源
          : { // 新建分支模式（同时传 refName 与 baseBranch 兼容宿主契约）
              kind: "worktree" as const, // 原生 worktree 类型
              cwd: singleRepo.repoRoot, // 物理仓根
              projectId: singleRepo.projectId, // 项目 ID
              action: "branch-off" as const, // 新建分支动作
              refName: singleRepo.baseBranch ?? "HEAD", // 宿主读取的基线 refName
              baseBranch: singleRepo.baseBranch ?? "HEAD", // 兼容字段
              branchName: singleRepo.branch, // 新建分支名
              worktreeSlug: preflightPlan.slug, // 透传安全 slug
            }; // 结束 branch-off 源

      let handle: AiProvisionerWorkspaceHandle; // 暂存新建工作区句柄
      const singleCreateOptions = { // 改动原因：以 satisfies 替代 as 强转校验单仓建区请求体（CR-P1-05）；业务背景：消除类型逃逸由编译期直接守护 PaseoWorkspaceCreateOptions 契约；影响范围：server/ai-provisioner.ts
        title: sanitizeSecrets(preflightPlan.title), // 脱敏工作区标题
        source: singleSource, // 原生 worktree 源
        metadata: { // 原生携带脱敏需求上下文
          requirementContext: sanitizedRequirementContext, // 写入单仓唯一落点
        }, // 结束 metadata
      } satisfies PaseoWorkspaceCreateOptions; // 严格满足 SDK 建区契约
      try { // 调用宿主原生 workspaces.create（严禁耦合 agent）
        handle = await deps.paseo.workspaces.create(singleCreateOptions); // 执行建区
      } catch (err) { // 建区本身失败尚无 createdHandle，回滚并重水合
        await rollbackAndEmit("workspace_create_failed", singleRepo.key, `创建单仓工作区失败: ${formatErrorMessage(err)}`); // 推送回滚终态
        return; // 退出
      } // 结束建区捕获

      createdHandle = handle; // 立即登记已建工作区句柄，窗口内任意失败/取消均触发宿主 archive() 补偿（TC-MRA001-41）
      preCommitFailureReason = "metadata_persist_failed"; // 改动原因：建区已返回但尚未确认提交，进入元数据确认窗口（CR-P1-04）；业务背景：若屏障或中间逻辑抛未预期异常，顶层 catch 必走归档补偿并归类 metadata_persist_failed；影响范围：runAiProvisionJob
      if (deps.onAfterWorkspaceCreateBeforeMetadata) { // 可选测试屏障：验证 create -> setMetadata 窗口取消与补偿
        await deps.onAfterWorkspaceCreateBeforeMetadata(handle.id, handle); // 触发窗口屏障
      } // 结束屏障

      if (isPreCommitAborted()) { // 窗口内收到取消信号：触发宿主 archive() 补偿并回滚
        await rollbackAndEmit("cancelled", singleRepo.key, "单仓工作区在元数据确认前已取消"); // 触发补偿回滚
        return; // 退出
      } // 结束窗口取消判定

      if (!handle.metadata?.requirementContext) { // 若宿主未原生持久化 metadata，执行 setMetadata 兜底并推送 metadata_fallback_applied 告警（TC-MRA001-22）
        try { // 补写单仓需求上下文
          await handle.setMetadata({ requirementContext: sanitizedRequirementContext }); // 补写 metadata
          await emitWarning("metadata_fallback_applied", "宿主未在建区时原生持久化需求上下文，已通过 setMetadata 兜底写入"); // 推送兜底告警
        } catch (err) { // 补写失败触发宿主 archive() 补偿，补偿失败报 orphanedWorkspaceId（TC-MRA001-41）
          await rollbackAndEmit("metadata_persist_failed", singleRepo.key, `单仓需求上下文持久化失败: ${formatErrorMessage(err)}`); // 推送补偿回滚终态
          return; // 退出
        } // 结束补写捕获
      } // 结束兜底补写

      if (isPreCommitAborted()) { // 补写完成后、越过分界点前最后一次检查取消
        await rollbackAndEmit("cancelled", singleRepo.key, "单仓工作区在提交分界点前已取消"); // 触发宿主补偿回滚
        return; // 退出
      } // 结束最终窗口取消检查

      committedWorkspaceId = handle.id; // 锁定已提交工作区 ID
      committedRootDir = handle.directory ?? singleRepo.repoRoot; // 锁定工作区目录
    } else { // 多仓聚合模式（含 1 仓显式切 multi，TC-MRA001-23）：写入聚合根三落点，绝不修改各子仓源码内 AGENTS.md
      activeRepoKey = null; // 改动原因：重置仓上下文并进入多仓 worktree 阶段（CR-P1-04）；业务背景：确保多仓未预期异常准确归类 worktree_failed；影响范围：runAiProvisionJob
      preCommitFailureReason = "worktree_failed"; // 标记多仓工作树阶段兜底原因码
      const baseDir = expandHomeDir(deps.settings.workspaceBaseDir); // 展开受管工作区根目录
      const rootDir = resolveSafeWorkspaceDir(deps.settings.workspaceBaseDir, preflightPlan.slug); // 计算防穿越聚合根目录
      multiRootDir = rootDir; // 记录聚合根路径供回滚使用

      try { // 准备根目录并以非递归独占 mkdir 认领聚合目录
        await fs.mkdir(baseDir, { recursive: true }); // 确保受管根目录存在
        await fs.mkdir(rootDir); // 非递归独占创建，防并发同 slug 互相覆盖
        claimedRootDir = true; // 登记独占认领权
      } catch (err) { // 聚合目录创建失败（如 EEXIST）直接回滚重水合
        const msg = (err as { code?: string }).code === "EEXIST" ? `工作区目录已存在，拒绝覆盖: ${rootDir}` : formatErrorMessage(err); // 友好说明
        await rollbackAndEmit("worktree_failed", null, msg); // 回滚重水合
        return; // 退出
      } // 结束目录创建

      const bindings: RepoBinding[] = []; // 收集子仓绑定元数据
      for (let i = 0; i < resolvedRepos.length; i += 1) { // 逐仓排他建 ref 并挂载 sibling worktree
        const repo = resolvedRepos[i]!; // 当前仓
        if (isPreCommitAborted()) { // 每仓挂载前检查分界点前取消（TC-MRA001-27）
          await rollbackAndEmit("cancelled", repo.key, `创建工作树前已取消 (${repo.alias})`); // 逆序回滚已建仓
          return; // 退出
        } // 结束取消检查

        await emitProgress("creating_worktrees", `正在为 ${repo.alias} 创建 worktree (${repo.branch})…`, i, totalRepos, repo.key); // 推送 worktree 进度
        const worktreePath = resolveSafeWorktreeDir(rootDir, repo.alias); // 计算子仓安全 worktree 路径
        try { // 委托 T1 createSingleWorktree（三态 branchMode + 原子排他建 ref + ownedNewBranch 所有权登记）
          const effectiveBaseBranch = repo.baseBranch ?? repo.branch; // checkout-branch 省略 baseBranch 时回退目标分支名以满足 CreateRepoSpec/RepoBinding 非空契约
          await createSingleWorktree( // 挂载单仓 worktree
            repo.repoRoot, // 物理仓根
            worktreePath, // 目标 worktree 路径
            { // 显式传入 branchMode（绝不依赖缺省兼容分流）
              projectId: repo.projectId, // 项目 ID
              alias: repo.alias, // 子仓别名
              repoRoot: repo.repoRoot, // 仓根
              branchMode: repo.branchMode, // 显式分支模式
              baseBranch: effectiveBaseBranch, // 非空基准分支名
              branch: repo.branch, // 目标分支
            }, // 结束 spec
            (attempt) => { // 在排他建 ref 成功后、worktree add 前即刻登记尝试记录用于逆序回滚
              attempts.push(attempt); // 登记回滚清单
            }, // 结束 onAttempt
            { // 透传测试屏障钩子与取消信号
              signal: jobAbortController.signal,
              ...(deps.onBeforeExclusiveBranchCreate ? { onBeforeExclusiveBranchCreate: deps.onBeforeExclusiveBranchCreate } : {}), // 排他建 ref 前屏障
              ...(deps.onBeforeWorktreeAdd ? { onBeforeWorktreeAdd: deps.onBeforeWorktreeAdd } : {}), // worktree add 前屏障
            }, // 结束 hooks
          ); // 结束 createSingleWorktree
        } catch (err) { // 任一仓挂载失败或取消均触发逆序回滚
          if (isPreCommitAborted()) { // 取消优先归类 cancelled
            await rollbackAndEmit("cancelled", repo.key, `创建工作树 ${repo.alias} 期间已取消`); // 逆序回滚
            return; // 退出
          } // 结束取消判定
          await rollbackAndEmit("worktree_failed", repo.key, `为仓库 ${repo.alias} 创建 worktree 失败: ${formatErrorMessage(err)}`); // 逆序回滚并重水合
          return; // 退出
        } // 结束异常捕获

        bindings.push({ // 追加成功挂载的子仓绑定
          id: crypto.randomUUID(), // 生成唯一绑定 ID
          projectId: repo.projectId, // 项目 ID
          alias: repo.alias, // 别名
          repoRoot: repo.repoRoot, // 物理仓根
          worktreePath, // worktree 路径
          baseBranch: repo.baseBranch ?? repo.branch, // 非空基线分支名（与 CreateRepoSpec 保持一致）
          branch: repo.branch, // 目标分支
        }); // 结束绑定追加
      } // 结束逐仓 worktree 循环

      if (isPreCommitAborted()) { // 全部 worktree 挂载完成后、落盘根文件前再次检查取消（TC-MRA001-27）
        await rollbackAndEmit("cancelled", null, "多仓工作树创建后已取消"); // 逆序回滚全部已建 worktree 与自建分支
        return; // 退出
      } // 结束取消检查

      const meta: MultiRepoMeta = MultiRepoMetaSchema.parse({ // 构造完整多仓聚合元数据（落点 1 & 2）
        version: 1, // 固定版本 1
        kind: "multi-repo", // 多仓标识
        slug: preflightPlan.slug, // 工作区 slug
        rootDir, // 聚合根目录
        repos: bindings, // 子仓绑定清单
        reviewedHashes: {}, // 初始空已阅表
        requirementContext: sanitizedRequirementContext, // 嵌入脱敏需求上下文
      }); // 结束元数据构造

      try { // 写出聚合根 .multi-repo.json 与受管 AGENTS.md v2（绝不触碰各子仓源码内 AGENTS.md）
        await writeMetaMirrorFile(rootDir, meta); // 落点 2：原子写出 .multi-repo.json
        wroteRootFiles.push(path.join(rootDir, MULTI_REPO_META_FILENAME)); // 登记待回滚根文件
        const agentsPath = path.join(rootDir, MULTI_REPO_AGENTS_FILENAME); // 定位聚合根 AGENTS.md
        await fs.writeFile(agentsPath, buildManagedAgentsMd(sanitizedRequirementContext), "utf8"); // 落点 3：写出带 SHA-256 注释头的受管 AGENTS.md v2
        wroteRootFiles.push(agentsPath); // 登记待回滚根文件
      } catch (err) { // 根文件落盘异常触发完整本地回滚
        await rollbackAndEmit("worktree_failed", null, `写出聚合根文件失败: ${formatErrorMessage(err)}`); // 回滚重水合
        return; // 退出
      } // 结束根文件落盘

      await emitProgress("creating_workspace", `正在注册多仓工作区 ${preflightPlan.title}…`, totalRepos, totalRepos); // 推送创建工作区进度
      preCommitFailureReason = "workspace_create_failed"; // 改动原因：进入多仓宿主建区阶段（CR-P1-04）；业务背景：建区前未预期异常归类 workspace_create_failed；影响范围：runAiProvisionJob
      let handle: AiProvisionerWorkspaceHandle; // 暂存新建工作区句柄
      const multiCreateOptions = { // 改动原因：以 satisfies 替代 as 强转校验多仓建区请求体（CR-P1-05）；业务背景：消除类型逃逸由编译期直接守护 PaseoWorkspaceCreateOptions 契约；影响范围：server/ai-provisioner.ts
        title: sanitizeSecrets(preflightPlan.title), // 脱敏工作区标题
        source: { // 目录源指向聚合根
          kind: "directory", // 目录类型
          path: rootDir, // 聚合根目录
        }, // 结束 source
        metadata: { // 落点 1：workspace.metadata.multiRepo
          multiRepo: meta, // 持久化完整多仓与需求上下文
        }, // 结束 metadata
      } satisfies PaseoWorkspaceCreateOptions; // 严格满足 SDK 建区契约
      try { // 步骤 1：创建目录型工作区（严禁耦合 agent 参数）
        handle = await deps.paseo.workspaces.create(multiCreateOptions); // 创建多仓目录工作区
      } catch (err) { // workspaces.create 本身失败：仅本地回滚，无孤儿工作区（TC-MRA001-31）
        await rollbackAndEmit("workspace_create_failed", null, `创建多仓工作区失败: ${formatErrorMessage(err)}`); // 回滚重水合
        return; // 退出
      } // 结束建区捕获

      createdHandle = handle; // 立即登记已建句柄，窗口内失败/取消均触发本地回滚 + 宿主 archive() 补偿（TC-MRA001-41）
      preCommitFailureReason = "metadata_persist_failed"; // 改动原因：建区已返回进入元数据确认窗口（CR-P1-04）；业务背景：窗口内任意未预期异常统一经顶层 catch 走本地回滚 + 宿主归档补偿；影响范围：runAiProvisionJob
      if (deps.onAfterWorkspaceCreateBeforeMetadata) { // 可选测试屏障：验证窗口取消与宿主补偿
        await deps.onAfterWorkspaceCreateBeforeMetadata(handle.id, handle); // 触发窗口屏障
      } // 结束屏障

      if (isPreCommitAborted()) { // 窗口内取消：本地回滚 + 宿主归档补偿
        await rollbackAndEmit("cancelled", null, "多仓工作区在元数据确认前已取消"); // 触发补偿回滚
        return; // 退出
      } // 结束窗口取消检查

      if (!handle.metadata?.multiRepo) { // 若宿主未原生保存 metadata.multiRepo，通过 setMetadata 兜底补写
        try { // 补写多仓元数据
          await handle.setMetadata({ multiRepo: meta }); // 持久化多仓与需求上下文
          await emitWarning("metadata_fallback_applied", "宿主未在建区时原生持久化多仓元数据，已通过 setMetadata 兜底写入"); // 推送兜底告警
        } catch (err) { // 补写失败触发本地回滚 + 宿主 archive() 补偿（TC-MRA001-41）
          await rollbackAndEmit("metadata_persist_failed", null, `多仓元数据持久化失败: ${formatErrorMessage(err)}`); // 触发补偿回滚
          return; // 退出
        } // 结束补写捕获
      } // 结束兜底补写

      if (isPreCommitAborted()) { // 补写完成后、越过分界点前最后检查取消
        await rollbackAndEmit("cancelled", null, "多仓工作区在提交分界点前已取消"); // 触发补偿回滚
        return; // 退出
      } // 结束最终窗口检查

      multiRepoIndex.set(handle.id, meta); // 同步写入多仓内存索引
      emitWorkspaceTopologyChanged({ // 改动原因：适配 MRS-001 结构化 TopologyChangedEvent 契约（CONTRACT-MRS001-06）；业务背景：MRA-001 建区落盘后同步广播创建事件；影响范围：server/ai-provisioner.ts
        workspaceId: handle.id, // 新建多仓工作区 ID
        action: "created", // 建区拓扑动作
        repoCount: bindings.length, // 成员子仓数量
        updatedAt: new Date().toISOString(), // ISO-8601 UTC 时间戳
      }); // 广播结构化拓扑变更
      committedWorkspaceId = handle.id; // 锁定已提交工作区 ID
      committedRootDir = rootDir; // 锁定聚合根目录
      committedRepoBindings = bindings; // 锁定子仓绑定列表供 Lead 标题冲突校验
    } // 结束单/多仓建区分支

    // ================= 越过 ProvisionCommitPoint（此后严禁回滚工作区） =================
    committed = true; // 置位分界点标志并联动 AiJobRegistry 切换至 post_commit_lead_only 语义
    await safePush({ // 立即推送 committed 事件告知前端工作区已安全落盘
      type: "committed", // 提交分界点事件
      jobId: input.jobId, // 任务 ID
      workspaceId: committedWorkspaceId, // 新建工作区 ID
      workspaceKind: effectiveWorkspaceKind, // 工作区形态
      rootDir: committedRootDir, // 工作区目录
    }); // 结束 committed 推送

    // 若用户关闭启动 Lead，直接以 skipped 完成并关流（TC-MRA001-23/32）
    if (!input.startLead) { // 不启动 Lead 会话
      await safePush({ // 推送完成终态
        type: "completed", // 完成终态
        jobId: input.jobId, // 任务 ID
        workspaceId: committedWorkspaceId, // 工作区 ID
        workspaceKind: effectiveWorkspaceKind, // 形态
        rootDir: committedRootDir, // 目录
        leadStatus: "skipped", // 跳过 Lead
        leadAgentId: null, // 无 Agent ID
        leadMessageId: null, // 无消息 ID
        leadWarning: null, // 无告警
      }); // 结束推送
      return; // 正常结束
    } // 结束跳过 Lead 分支

    // 若刚越过分界点即收到取消，跳过建/发 Lead 且绝不回滚工作区
    if (postCommitCancelled) { // 分界点后取消
      await safePush({ // 推送完成终态并带告警
        type: "completed", // 完成终态
        jobId: input.jobId, // 任务 ID
        workspaceId: committedWorkspaceId, // 工作区 ID
        workspaceKind: effectiveWorkspaceKind, // 形态
        rootDir: committedRootDir, // 目录
        leadStatus: "send_cancelled", // 标记取消
        leadAgentId: null, // 未建 Lead
        leadMessageId: null, // 未发消息
        leadWarning: "工作区已创建完成，已取消自动启动 Lead 会话", // 非阻断告警
      }); // 结束推送
      return; // 正常结束
    } // 结束分界点后早取消检查

    // 步骤 2（分界点后解耦）：将 Lead 配置解析与创建完整包裹在分界点后异常兜底内（QA-P1-02 / TC-MRA001-32/33）
    await emitProgress("creating_lead", "正在创建工作区主控 Lead 会话…", totalRepos, totalRepos); // 推送创建 Lead 进度
    let leadHandle: AiProvisionerAgentHandle; // 暂存唯一新建 Lead 句柄
    try { // 改动原因：扩大分界点后异常兜底覆盖 resolveLeadAgentConfig 与 agents.create 全链路（QA-P1-02）；业务背景：确保任意解析或创建异常均稳定推送 completed(create_failed) 且绝不中断订阅流、绝不回滚已提交工作区；影响范围：runAiProvisionJob
      const leadConfigRes = await resolveLeadAgentConfig(deps.paseo, deps.settings, input.leadProfileIdOverride); // 解析 Lead Profile/Provider 配置
      if (!leadConfigRes.ok) { // 无可用 Provider -> create_failed（绝不回滚工作区）
        await safePush({ // 推送完成终态并带告警
          type: "completed", // 完成终态
          jobId: input.jobId, // 任务 ID
          workspaceId: committedWorkspaceId, // 工作区 ID
          workspaceKind: effectiveWorkspaceKind, // 形态
          rootDir: committedRootDir, // 目录
          leadStatus: "create_failed", // 建 Lead 失败
          leadAgentId: null, // 无 Agent ID
          leadMessageId: null, // 无消息 ID
          leadWarning: sanitizeSecrets(`工作区已创建完成，但 Lead 会话未创建：${leadConfigRes.error}`), // 非阻断告警
        }); // 结束推送
        return; // 结束
      } // 结束配置失败判断

      if (leadConfigRes.fallbackWarning) { // 首选 Lead Profile 失效时推送非阻断回退告警
        await emitWarning("lead_profile_fallback", leadConfigRes.fallbackWarning); // 推送回退告警
      } // 结束回退告警

      const safeLeadTitle = resolveSafeLeadTitle(preflightPlan.title, effectiveWorkspaceKind, committedRepoBindings); // 生成防 MSG-001 [alias] 冲突的安全 Lead 标题
      const leadCreatePayload: PaseoWorkspaceAgentCreateOptions = // 改动原因：使用真实 PaseoWorkspaceAgentCreateOptions 强类型约束 Lead 创建入参（QA-P1-02）；业务背景：编译期确保无 prompt 且字段对齐宿主 SDK；影响范围：runAiProvisionJob
        effectiveWorkspaceKind === "multi"
          ? { // 多仓主控 Lead：带 multiRepoRole="lead" 与标准主控 labels，零任何子仓标记
              config: leadConfigRes.config, // Provider/Model/Mode 配置
              title: safeLeadTitle, // 防冲突脱敏标题
              metadata: { // 主控角色元数据（零子仓键）
                multiRepoRole: "lead", // 声明 Lead 角色
                multiRepoWorkspaceId: committedWorkspaceId, // 绑定多仓工作区 ID
              }, // 结束 metadata
              labels: { // MSG-001 标准主控标签（零子仓键）
                "paseo.multi-repo.role": "lead", // 标准角色标签
                "paseo.multi-repo.workspace-id": committedWorkspaceId, // 标准工作区 ID 标签
              }, // 结束 labels
            } // 结束多仓 Lead 参数
          : { // 单仓原生工作区 Lead：不写 multiRepo 标记
              config: leadConfigRes.config, // Provider/Model/Mode 配置
              title: safeLeadTitle, // 脱敏标题
              metadata: { // 单仓 AI 主控标记
                aiWorkspaceRole: "lead", // 仅作单仓主控标识
              }, // 结束 metadata
            }; // 结束单仓 Lead 参数

      const wsRef = deps.paseo.workspaces.ref(committedWorkspaceId); // 引用已提交工作区
      if (wsRef.agents?.create) { // 优先调用工作区级 agents.create
        leadHandle = await withTimeout( // 施加 30s 创建超时
          wsRef.agents.create(leadCreatePayload), // 创建唯一 Lead
          leadCreateTimeoutMs, // 默认 30s
          "创建 Lead 会话超时", // 超时说明
        ); // 结束创建
      } else if (deps.paseo.agents.create) { // 兜底调用顶层 agents.create 并显式附聚合根 cwd
        leadHandle = await withTimeout( // 施加 30s 超时
          deps.paseo.agents.create({ ...leadCreatePayload, cwd: committedRootDir }), // 透传工作区目录
          leadCreateTimeoutMs, // 默认 30s
          "创建 Lead 会话超时", // 超时说明
        ); // 结束兜底创建
      } else { // 宿主未暴露创建接口
        throw new Error("宿主未暴露创建 Lead 会话的 agents.create 接口"); // 抛错转 create_failed
      } // 结束创建分发
    } catch (err) { // Lead 解析或创建任意失败：绝不回滚工作区、绝不中断订阅流，稳定推送 completed(create_failed)（QA-P1-02 / TC-MRA001-33）
      await safePush({ // 推送完成终态
        type: "completed", // 完成终态
        jobId: input.jobId, // 任务 ID
        workspaceId: committedWorkspaceId, // 工作区 ID
        workspaceKind: effectiveWorkspaceKind, // 形态
        rootDir: committedRootDir, // 目录
        leadStatus: "create_failed", // 建 Lead 失败态
        leadAgentId: null, // 无 Agent ID
        leadMessageId: null, // 无消息 ID
        leadWarning: sanitizeSecrets(`工作区已创建完成，但 Lead 会话创建失败：${formatErrorMessage(err)}`), // 非阻断脱敏告警
      }); // 结束推送
      return; // 正常结束
    } // 结束 Lead 解析与创建异常捕获

    const leadAgentId = leadHandle.id; // 锁定唯一 Lead Agent ID
    const leadMessageId = `mra-lead-${input.jobId}`; // 派生固定幂等 messageId（CONTRACT-MRA001-05）
    committedLeadAgentId = leadAgentId; // 改动原因：同步记录已建唯一 Lead ID 至顶层作用域（CR-P1-04）；业务背景：若后续意外抛错，分界点后兜底仍保留原 ID 与重发能力；影响范围：runAiProvisionJob
    committedLeadMessageId = leadMessageId; // 改动原因：同步记录固定 messageId 至顶层作用域（CR-P1-04）；业务背景：确保分界点后兜底终态三元组完整；影响范围：runAiProvisionJob
    await safePush({ // 推送 lead_created 事件（严格位于 committed 之后、send 之前）
      type: "lead_created", // Lead 已建事件
      jobId: input.jobId, // 任务 ID
      workspaceId: committedWorkspaceId, // 工作区 ID
      leadAgentId, // 唯一 Lead ID
    }); // 结束 lead_created 推送

    // 步骤 3（分界点后解耦）：先写入重发缓存，再使用固定 messageId 投递脱敏首条需求消息（TC-MRA001-32/34/35）
    const leadPrompt = buildLeadInitialPrompt(sanitizedRequirementContext, effectiveWorkspaceKind, committedRootDir); // 构造脱敏首条需求提示词
    deps.resendCache?.set({ // 在发送前先行缓存，确保 send 失败或取消后均可立即幂等重发
      workspaceId: committedWorkspaceId, // 工作区 ID
      leadAgentId, // 唯一 Lead ID
      messageId: leadMessageId, // 固定幂等消息 ID
      prompt: leadPrompt, // 脱敏消息全文
      createdAtMs: nowFn().getTime(), // 登记时间戳用于 10 分钟 TTL 校验
    }); // 结束缓存写入

    await emitProgress("sending_lead_prompt", "正在向 Lead 会话发送脱敏需求上下文…", totalRepos, totalRepos); // 推送投递进度
    if (deps.onBeforeLeadSend) { // 可选测试屏障：验证 send 前触发分界点后取消
      await deps.onBeforeLeadSend(committedWorkspaceId, leadAgentId, leadMessageId); // 触发屏障
    } // 结束屏障

    if (postCommitCancelled) { // send 前已被取消：绝不回滚，返回 send_cancelled 与重发三元组（TC-MRA001-34）
      await safePush({ // 推送完成终态
        type: "completed", // 完成终态
        jobId: input.jobId, // 任务 ID
        workspaceId: committedWorkspaceId, // 工作区 ID
        workspaceKind: effectiveWorkspaceKind, // 形态
        rootDir: committedRootDir, // 目录
        leadStatus: "send_cancelled", // 投递已取消
        leadAgentId, // 保留唯一 Lead ID
        leadMessageId, // 保留固定 messageId 供后续重发
        leadWarning: "工作区与 Lead 会话已就绪，首条需求消息发送已取消，可随时点击重发", // 非阻断告警
      }); // 结束推送
      return; // 正常结束
    } // 结束发前取消判断

    try { // 发起固定 messageId 投递并与分界点后取消信号及 20s 超时竞速
      const sendTask = withTimeout( // 施加 20s 投递超时
        sendWithQueueBehavior(
          (text, opts) => leadHandle.send(text, opts),
          leadPrompt,
          { messageId: leadMessageId },
        ), // 幂等投递首条脱敏需求消息（显式 queue 防误打断）
        leadSendTimeoutMs, // 默认 20s
        "向 Lead 发送首条需求消息超时", // 超时说明
      ); // 结束 sendTask 包装
      sendTask.catch(() => {}); // 防止取消竞速胜出后底层滞留 send 产生未捕获 rejection

      const raceOutcome = await Promise.race([ // 与分界点后取消信号竞速
        sendTask.then(() => "sent" as const), // 投递成功分支
        postCommitCancelPromise.then(() => "cancelled" as const), // 主动取消分支
      ]); // 结束竞速

      if (raceOutcome === "cancelled" || postCommitCancelled) { // 发送期间收到分界点后取消（TC-MRA001-34）
        await safePush({ // 推送完成终态，保留唯一 Lead 与固定 messageId
          type: "completed", // 完成终态
          jobId: input.jobId, // 任务 ID
          workspaceId: committedWorkspaceId, // 工作区 ID
          workspaceKind: effectiveWorkspaceKind, // 形态
          rootDir: committedRootDir, // 目录
          leadStatus: "send_cancelled", // 发送取消态
          leadAgentId, // 唯一 Lead ID
          leadMessageId, // 固定 messageId
          leadWarning: "工作区与 Lead 会话已就绪，首条需求消息发送已取消，可点击重发", // 非阻断告警
        }); // 结束推送
        return; // 正常结束
      } // 结束取消分支

      await safePush({ // 全链路成功完成
        type: "completed", // 完成终态
        jobId: input.jobId, // 任务 ID
        workspaceId: committedWorkspaceId, // 工作区 ID
        workspaceKind: effectiveWorkspaceKind, // 形态
        rootDir: committedRootDir, // 目录
        leadStatus: "sent", // 首条消息已送达
        leadAgentId, // 唯一 Lead ID
        leadMessageId, // 固定 messageId
        leadWarning: null, // 无告警
      }); // 结束完成推送
    } catch (err) { // 投递失败：绝不回滚工作区，返回 send_failed 与重发三元组（TC-MRA001-34/35）
      await safePush({ // 推送完成终态
        type: "completed", // 完成终态
        jobId: input.jobId, // 任务 ID
        workspaceId: committedWorkspaceId, // 工作区 ID
        workspaceKind: effectiveWorkspaceKind, // 形态
        rootDir: committedRootDir, // 目录
        leadStatus: "send_failed", // 发送失败态
        leadAgentId, // 保留唯一 Lead ID
        leadMessageId, // 保留固定 messageId
        leadWarning: sanitizeSecrets(`工作区与 Lead 会话已就绪，但首条需求消息未送达：${formatErrorMessage(err)}`), // 非阻断脱敏告警
      }); // 结束推送
    } // 结束投递捕获
  } catch (err) { // 改动原因：补全顶层未预期异常统一分流兜底（CR-P1-04）；业务背景：严禁未捕获异常直接关流遗留宿主孤儿或本地树，分界点前统一走一次本地回滚+宿主归档补偿+重水合+rolled_back，分界点后绝不回滚并推送保留工作区的 completed 终态；影响范围：runAiProvisionJob
    if (!committed) { // 分界点前未预期异常：单次幂等回滚、宿主归档补偿、重水合并推结构化 rolled_back 终态
      const fallbackReason = isPreCommitAborted() ? "cancelled" : preCommitFailureReason; // 取消优先，否则按当前阶段归类
      await rollbackAndEmit(fallbackReason, activeRepoKey, `工作区落盘发生未预期异常: ${formatErrorMessage(err)}`); // 幂等执行完整回滚与重水合
    } else if (!terminalEmitted) { // 分界点后未预期异常：绝不回滚已提交工作区，推送保留工作区的 completed 终态
      const fallbackLeadStatus = postCommitCancelled // 依据是否已建 Lead 与取消态推导最准确非阻断状态
        ? "send_cancelled" // 分界点后已取消 Lead 发送
        : committedLeadAgentId !== null // Lead 已创建则归为发送失败以便用户重发
          ? "send_failed" // 保留原 Lead 与固定 messageId
          : "create_failed"; // 尚未创建 Lead 则归为创建失败
      await safePush({ // 推送唯一保留工作区的 completed 终态
        type: "completed", // 完成终态（绝不触发回滚）
        jobId: input.jobId, // 任务 ID
        workspaceId: committedWorkspaceId, // 保留已提交工作区 ID
        workspaceKind: effectiveWorkspaceKind, // 保留工作区形态
        rootDir: committedRootDir, // 保留工作区根目录
        leadStatus: fallbackLeadStatus, // 非阻断 Lead 状态
        leadAgentId: committedLeadAgentId, // 保留唯一 Lead ID（若已建）
        leadMessageId: committedLeadMessageId, // 保留固定消息 ID（若已建）
        leadWarning: sanitizeSecrets(`工作区已创建完成，但后续 Lead 处理发生未预期异常：${formatErrorMessage(err)}`), // 非阻断脱敏告警
      }); // 结束分界点后异常兜底推送
    } // 结束分界点前后统一分流
  } finally { // 无论成功、回滚或异常，均清理监听并注销活跃任务注册表句柄
    context.signal.removeEventListener("abort", onExternalAbort); // 移除外部断连监听
    deps.registry?.finish(input.jobId); // 从注册表注销任务，后续取消返回 not_found_or_finished
  } // 结束 finally 收尾
} // 结束 runAiProvisionJob

/**
 * 改动原因：实现分界点后单点幂等重发 Lead 首条需求消息 RPC 处理器 `resendLeadInitialPrompt`（CONTRACT-MRA001-05 / TC-MRA001-35）。
 * 业务背景：严格校验 `(workspaceId, leadAgentId, messageId)` 三元组与 10 分钟 TTL，并发同键请求合并去重，仅调用 `paseo.agents.ref(leadAgentId).send(prompt, { messageId })` 绝不新建第二个 Lead。
 * 影响范围：server/ai-provisioner.ts、index.server.ts 与 tests/ai-provisioner.test.ts。
 */
export async function resendLeadInitialPrompt( // 幂等重发已创建唯一 Lead 的首条脱敏需求消息
  rawInput: AiResendLeadInput, // 重发入参三元组
  deps: { // 宿主 API 与重发缓存依赖
    paseo: Pick<AiProvisionerPaseoApi, "agents">; // 仅需 agents.ref（严禁调用 agents.create）
    resendCache: LeadResendCache; // 重发缓存实例
    sendTimeoutMs?: number; // 可选发送超时覆写（默认 20s）
  }, // 结束 deps
): Promise<AiResendLeadOutput> { // 返回结构化重发结果
  const input = AiResendLeadInputSchema.parse(rawInput); // 入口校验三元组非空合法
  const record = deps.resendCache.get(input.workspaceId, input.leadAgentId, input.messageId); // 按精确三元组查询未过期缓存
  if (!record) { // 错键或超过 10 分钟 TTL 一律拒绝且零投递
    return { // 返回拒绝结果
      sent: false, // 未投递
      leadAgentId: input.leadAgentId, // 回显 Lead ID
      messageId: input.messageId, // 回显消息 ID
      error: "未找到匹配的重发记录或记录已超过 10 分钟有效期，请直接在 Lead 会话中发送消息", // 中文提示
    }; // 结束返回
  } // 结束缓存命中判断

  const timeoutMs = deps.sendTimeoutMs ?? LEAD_SEND_TIMEOUT_MS; // 投递超时预算
  return deps.resendCache.coalesce(input.workspaceId, input.leadAgentId, input.messageId, async () => { // 合并并发同键重发请求
    try { // 复用原唯一 Lead 与原固定 messageId 投递原脱敏 Prompt
      const agentHandle = deps.paseo.agents.ref(record.leadAgentId); // 仅按既有 ID 引用 Lead，绝不建第二个 Lead
      await withTimeout( // 施加 20s 投递超时
        sendWithQueueBehavior(
          (text, opts) => agentHandle.send(text, opts),
          record.prompt,
          { messageId: record.messageId },
        ), // 固定 messageId 幂等投递（显式 queue 防误打断）
        timeoutMs, // 默认 20s
        "重发 Lead 首条需求消息超时", // 超时说明
      ); // 结束投递
      return { // 返回投递成功
        sent: true, // 已送达
        leadAgentId: record.leadAgentId, // Lead ID
        messageId: record.messageId, // 固定消息 ID
        error: null, // 无错误
      }; // 结束返回
    } catch (err) { // 投递失败返回脱敏错误文本
      return { // 返回投递失败
        sent: false, // 未送达
        leadAgentId: record.leadAgentId, // Lead ID
        messageId: record.messageId, // 固定消息 ID
        error: sanitizeSecrets(`重发首条需求消息失败：${formatErrorMessage(err)}`), // 脱敏错误说明
      }; // 结束返回
    } // 结束异常捕获
  }); // 结束并发合并
} // 结束 resendLeadInitialPrompt
