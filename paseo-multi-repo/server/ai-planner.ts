import fs from "node:fs/promises"; // 改动原因：引入异步文件操作；业务背景：MRA-001 T2 创建 Planner 空临时 cwd、核对空目录并在 finally 彻底回收；影响范围：server/ai-planner.ts
import os from "node:os"; // 改动原因：引入系统临时目录定位；业务背景：隔离后台 PlannerAgent 运行目录防止触碰业务仓；影响范围：server/ai-planner.ts
import path from "node:path"; // 改动原因：引入路径拼接工具；业务背景：构造空临时目录前缀与提取目录名；影响范围：server/ai-planner.ts
import type { // 改动原因：引入真实 Paseo 客户端 SDK 契约类型（QA-P0-01）；业务背景：直接对齐 @getpaseo/client 运行时返回与入参结构，消除 index.server.ts 双重类型断言；影响范围：server/ai-planner.ts、index.server.ts
  PaseoAgentCreateOptions, // 真实 agents.create 入参契约
  PaseoAgentHandle, // 真实 Agent 句柄契约
  PaseoAgentTimelineEvent, // 真实 timeline 订阅事件契约
  PaseoAgentUpdate, // 真实 agent_update 订阅事件契约
  PaseoProviderAvailabilityResult, // 真实 providers.listAvailable 返回契约（含 provider / available）
  PaseoProviderModelsResult, // 真实 providers.listModels 返回契约（用于补齐 provider/model）
  PaseoProviderModesResult, // 真实 providers.listModes 返回契约（modes 为可选数组）
  PaseoProviderSnapshotResult, // 真实 providers.snapshot 返回契约（含 entries[].provider 与 models）
} from "@getpaseo/client"; // 从宿主插件依赖的真实 SDK 类型导入
import { z } from "zod"; // 改动原因：引入 Zod 校验模型原始规划 JSON；业务背景：双轨 JSON 提取后做结构验证与 1 次结构修复；影响范围：server/ai-planner.ts
import {
  AiPlanWatchInputSchema, // 改动原因：复用规划订阅入参校验 Schema；业务背景：入口强校验 1..20000 字符与 timeoutMs 范围；影响范围：runAiPlanJob
  detectHasSubstantiveRequirementText, // 改动原因：引入确定性实质正文判定纯函数（CR-P1-10）；业务背景：从原始需求文本权威推导 hasSubstantiveText，防止模型撒谎绕过 D-03；影响范围：normalizePlannerOutput
  ExternalRefSchema, // 改动原因：复用外链引用校验 Schema；业务背景：校验模型返回的外链状态结构；影响范围：PlannerRawOutputSchema
  RepoBranchModeSchema, // 改动原因：复用分支模式枚举；业务背景：校验模型建议的分支模式；影响范围：PlannerRawOutputSchema
  RepoSourceKindSchema, // 改动原因：复用仓库来源四态枚举；业务背景：兼容模型建议来源字段（最终仍由水合引擎覆写）；影响范围：PlannerRawOutputSchema
  WorkspacePlanSchema, // 改动原因：复用工作区规划方案 Schema；业务背景：规范化规划输出供水合引擎消费；影响范围：normalizePlannerOutput
  type AiCancelJobOutput, // 改动原因：引入取消任务出参类型；业务背景：供 AiJobRegistry.cancel 返回强类型状态；影响范围：AiJobRegistry
  type AiPlanEvent, // 改动原因：引入规划流事件判别联合；业务背景：向订阅端推送强类型进度/告警/终态事件；影响范围：runAiPlanJob
  type AiPlanWatchInput, // 改动原因：引入规划入参类型；业务背景：声明 runAiPlanJob 参数签名；影响范围：runAiPlanJob
  type MultiRepoSettings, // 改动原因：引入插件设置类型；业务背景：读取 ai 配置与 repoSets；影响范围：server/ai-planner.ts
  type PlanGateDecision, // 改动原因：引入门控裁定类型；业务背景：声明水合回调返回结构；影响范围：AiPlannerDeps
  type RepositorySet, // 改动原因：引入仓库组类型；业务背景：构造 <=24KB 轻量仓库索引；影响范围：buildBoundedRepoIndex
  type ServiceCatalogEntry, // 改动原因：引入服务目录项类型；业务背景：构造 <=24KB 轻量仓库索引；影响范围：buildBoundedRepoIndex
  type WorkspacePlan, // 改动原因：引入规划方案类型；业务背景：贯穿 Planner -> Hydrator 传递；影响范围：server/ai-planner.ts
} from "../shared/schema";
import { hydrateWorkspacePlan, type PlanHydratorDeps } from "./plan-hydrator"; // 改动原因：接入确定性水合预检引擎；业务背景：Planner 产出 JSON 后立即执行权威水合与门控计算；影响范围：runAiPlanJob
import type { ProjectBrowserProjectEntry } from "./project-browser"; // 改动原因：复用已注册项目条目类型（projectId / projectRootPath / projectDisplayName）；业务背景：与 Paseo SDK 和 plan-hydrator 保持完全一致；影响范围：server/ai-planner.ts
import { sanitizeRecord, sanitizeSecrets } from "./secret-sanitizer"; // 改动原因：接入统一凭据脱敏器；业务背景：确保所有日志、Prompt、事件与错误零凭据残留；影响范围：server/ai-planner.ts

const MAX_REPO_INDEX_BYTES = 24_576; // 有界轻量仓库索引硬上限 24KB（24576 UTF-8 bytes，TC-MRA001-05）
const DEFAULT_PLAN_TIMEOUT_MS = 90_000; // PlannerAgent 默认硬超时 90s（03-tech-spec §4.3）

/**
 * 改动原因：定义明确禁止用于 PlannerAgent 的全权/可写/未验证模式黑名单（DEC-MRA001-02 / GAP-01）。
 * 业务背景：严禁省略 modeId、选用免审批模式或将未验证名称如 Codex 的 auto-review（实测具有 workspace-write 权限）当作只读依据。
 * 影响范围：classifyProviderMode。
 */
const REJECTED_PLANNER_MODE_IDS = new Set<string>([ // 显式拒绝的危险或未验证模式 ID（全小写比对）
  "", // 省略或空模式禁止放行
  "full-access", // 完全免审批权限
  "bypasspermissions", // 跳过权限检查
  "auto", // 自动批准编辑与命令
  "yolo", // 无确认全权模式
  "accept-edits", // 自动批准文件编辑
  "auto-review", // GAP-01 实证：Codex auto-review 具备 workspace-write 权限，非纯只读
  "default", // 普通默认交互模式未经强制只读证明时不作为自动只读依据
]); // 结束拒绝模式集合

export interface ProviderModeDescriptor { // Provider 模式描述符最小结构
  id: string; // 模式唯一 ID
  label?: string; // 展示名称
  description?: string; // 模式说明
  enforcesPermissionGate?: boolean; // 可选字段（仅作描述保留，严禁无视可信能力表直接信任，CR-P0-01）
} // 结束 ProviderModeDescriptor

export interface VerifiedProviderModePolicy { // 改动原因：补齐 verified 显式布尔标志并收紧能力条目类型契约（CR-P0-01）；业务背景：杜绝原型链继承属性或畸形能力记录绕过只读模式核验；影响范围：server/ai-planner.ts、server/agent-bridge.ts、index.server.ts
  readonly verified: boolean; // 显式核验布尔值，仅严格为 true 才允许放行
  readonly kind: "readonly" | "plan" | "enforced_approval"; // 经单独核验的模式安全分级
  readonly enforcesPermissionGate: boolean; // 是否经单独明确核验确认每次写工具必经 permission_requested 拦截（条件 a）
  readonly priority: number; // 同 Provider 择优优先级
} // 结束 VerifiedProviderModePolicy

export type VerifiedProviderModeTable = Readonly<Record<string, Readonly<Record<string, VerifiedProviderModePolicy>>>>; // 按 normalizedProviderId -> normalizedModeId 索引的服务端可信能力表

/**
 * 改动原因：建立受服务端严格控制的默认可信 `(providerId, modeId)` 能力表（CR-P0-01 / DEC-MRA001-02 / GAP-01）；
 * 业务背景：只有经单独核验确认具备只读隔离语义的 `(providerId, modeId)` 组合允许放行；默认所有内置组合均置 `enforcesPermissionGate: false`，迫使白名单内混合读写 MCP 在未单独证明强制权限拦截时一律剥离。
 * 影响范围：classifyProviderMode 与 isVerifiedEnforcedPermissionGateMode。
 */
const DEFAULT_VERIFIED_PROVIDER_MODES: VerifiedProviderModeTable = { // 默认经核验的 (providerId, modeId) 安全能力表
  antigravity: { // Antigravity CLI 经 GAP-01 实证的只读模式集合
    plan: { verified: true, kind: "plan", enforcesPermissionGate: false, priority: 20 }, // Plan 只读规划模式（显式 verified=true，不假定强制审批门控）
    "read-only": { verified: true, kind: "readonly", enforcesPermissionGate: false, priority: 30 }, // 只读模式（显式 verified=true，不假定强制审批门控）
  }, // 结束 antigravity
  "better-paseo-antigravity": { // 底层复用官方 agy acp CLI，实测与 antigravity 暴露一致的只读模式集合
    plan: { verified: true, kind: "plan", enforcesPermissionGate: false, priority: 20 }, // Plan 只读规划模式（显式 verified=true，不假定强制审批门控）
    "read-only": { verified: true, kind: "readonly", enforcesPermissionGate: false, priority: 30 }, // 只读模式（显式 verified=true，不假定强制审批门控）
  }, // 结束 better-paseo-antigravity
  claude: { // Claude Code 原生只读模式集合
    plan: { verified: true, kind: "plan", enforcesPermissionGate: false, priority: 20 }, // Claude 原生 Plan 模式（显式 verified=true，不假定强制审批门控）
    "read-only": { verified: true, kind: "readonly", enforcesPermissionGate: false, priority: 30 }, // 只读模式（显式 verified=true）
  }, // 结束 claude
  codex: { // Codex 仅在未来显式暴露 read-only 沙箱模式时放行（auto/auto-review/full-access 一律拒绝）
    "read-only": { verified: true, kind: "readonly", enforcesPermissionGate: false, priority: 30 }, // 只读模式（显式 verified=true）
  }, // 结束 codex
}; // 结束 DEFAULT_VERIFIED_PROVIDER_MODES

export function normalizePlannerProviderId(providerId: string): string { // 规范化 Provider ID（剥离可选 /model 后缀并转小写，CR-P0-01）
  const trimmed = (providerId ?? "").trim(); // 清理首尾空白
  if (!trimmed) return ""; // 空串直接返回
  const slashIdx = trimmed.indexOf("/"); // 查找 provider/model 分隔符
  const base = slashIdx >= 0 ? trimmed.slice(0, slashIdx).trim() : trimmed; // 提取基础 Provider 名称
  return base.toLowerCase(); // 统一小写比对
} // 结束 normalizePlannerProviderId

export interface ProviderModeClassification { // 只读模式分类结果
  verified: boolean; // 是否通过 Fail-Closed 白名单核验
  enforcesPermissionGate: boolean; // 是否运行在经单独核验的强制权限拦截模式（每次写工具必触发 permission_requested 且全量 deny）
  kind: "readonly" | "plan" | "enforced_approval" | "rejected"; // 模式安全分级
  priority: number; // 优先级（数值越大越优先）
} // 结束 ProviderModeClassification

function lookupOwnVerifiedModePolicy( // 改动原因：两级能力表查询严格使用 Object.prototype.hasOwnProperty.call（CR-P0-01）；业务背景：阻断 providerId="toString" / modeId="constructor" 等原型链继承属性命中 truthy；影响范围：classifyProviderMode
  table: VerifiedProviderModeTable | undefined, // 待查询的两级能力表
  normalizedProvider: string, // 已规范化的 Provider 键名
  lowerId: string, // 已规范化的模式 ID 键名
): { readonly found: boolean; readonly entry: unknown } { // 返回是否命中自有键及原始条目值
  if (!table || typeof table !== "object" || Array.isArray(table)) { // 仅接受普通对象能力表
    return { found: false, entry: undefined }; // 非法表直接未命中
  } // 结束表类型检查
  if (!Object.prototype.hasOwnProperty.call(table, normalizedProvider)) { // 第一级严格校验自有属性，拒绝原型链属性
    return { found: false, entry: undefined }; // 第一级未命中
  } // 结束第一级自有属性校验
  const providerModes: unknown = table[normalizedProvider]; // 取出第一级自有映射
  if (!providerModes || typeof providerModes !== "object" || Array.isArray(providerModes)) { // 校验第二级容器为普通对象
    return { found: false, entry: undefined }; // 非对象容器拒绝
  } // 结束第二级容器校验
  if (!Object.prototype.hasOwnProperty.call(providerModes, lowerId)) { // 第二级严格校验自有属性，拒绝 constructor/valueOf 等继承属性
    return { found: false, entry: undefined }; // 第二级未命中
  } // 结束第二级自有属性校验
  return { found: true, entry: (providerModes as Record<string, unknown>)[lowerId] }; // 仅返回两级均自有命中的原始条目
} // 结束 lookupOwnVerifiedModePolicy

function isValidVerifiedProviderModePolicy(entry: unknown): entry is VerifiedProviderModePolicy { // 改动原因：严格校验能力条目全部字段类型与取值域（CR-P0-01）；业务背景：防止缺失或畸形 verified/kind/priority/enforcesPermissionGate 绕过 Fail-Closed；影响范围：classifyProviderMode
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) { // 能力条目必须是非空非数组对象
    return false; // 拒绝非对象条目
  } // 结束对象检查
  const rec = entry as Record<string, unknown>; // 收窄为键值记录进行自有属性类型校验
  if (!Object.prototype.hasOwnProperty.call(rec, "verified") || typeof rec.verified !== "boolean") { // 必须具备布尔类型自有属性 verified
    return false; // 畸形或缺失 verified 立即拒绝
  } // 结束 verified 校验
  if (!Object.prototype.hasOwnProperty.call(rec, "enforcesPermissionGate") || typeof rec.enforcesPermissionGate !== "boolean") { // 必须具备布尔类型自有属性 enforcesPermissionGate
    return false; // 畸形 enforcesPermissionGate 立即拒绝
  } // 结束 enforcesPermissionGate 校验
  if (!Object.prototype.hasOwnProperty.call(rec, "priority") || typeof rec.priority !== "number" || !Number.isFinite(rec.priority)) { // 必须具备有限数值类型自有属性 priority
    return false; // 畸形 priority（含 NaN/Infinity/字符串）立即拒绝
  } // 结束 priority 校验
  if (!Object.prototype.hasOwnProperty.call(rec, "kind")) { // 必须具备自有属性 kind
    return false; // 缺失 kind 立即拒绝
  } // 结束 kind 存在性检查
  const validKind = // 仅接受经白名单定义的安全分级（enforced_approval 仅允许与 enforcesPermissionGate===true 配套）
    rec.kind === "readonly" || rec.kind === "plan" || (rec.kind === "enforced_approval" && rec.enforcesPermissionGate === true); // 校验 kind 合法取值域
  return validKind; // 返回严格字段校验结论
} // 结束 isValidVerifiedProviderModePolicy

/**
 * 改动原因：重构 `classifyProviderMode` 严格按可信 `(providerId, modeId)` 与经验证能力表判定（CR-P0-01 / DEC-MRA001-02 / GAP-01）；
 * 业务背景：严禁忽略 `providerId` 仅凭 mode 名称（如任意 Provider 的 `read-only` / `plan` / `ask` / `strict-approval`）、原型链继承属性或畸形能力记录置 `verified=true` / `enforcesPermissionGate=true`；未知或畸形组合一律 Fail-Closed 拒绝。
 * 影响范围：server/ai-planner.ts、server/agent-bridge.ts 与 tests/ai-planner.test.ts。
 */
export function classifyProviderMode( // 按可信 (providerId, modeId) 能力表执行 Fail-Closed 只读安全分级
  providerId: string, // 必填 Provider ID（参与严格联合查表，不可省略）
  mode: ProviderModeDescriptor | null | undefined, // 待评估的模式描述符
  verifiedProviderModes?: VerifiedProviderModeTable, // 可选服务端控制的经单独核验能力扩展表
): ProviderModeClassification { // 返回结构化分级结果
  const normalizedProvider = normalizePlannerProviderId(providerId); // 规范化 Provider 标识
  const rawId = mode?.id?.trim() ?? ""; // 规范化模式 ID
  const lowerId = rawId.toLowerCase(); // 小写比对避免大小写绕过

  if (!normalizedProvider || !rawId || REJECTED_PLANNER_MODE_IDS.has(lowerId)) { // 空 Provider、空模式或命中危险黑名单立即拒绝
    return { verified: false, enforcesPermissionGate: false, kind: "rejected", priority: 0 }; // 返回拒绝
  } // 结束基础黑名单检查

  const overrideLookup = lookupOwnVerifiedModePolicy(verifiedProviderModes, normalizedProvider, lowerId); // 优先两级自有键查服务端显式注入能力表（CR-P0-01）
  const resolvedLookup = overrideLookup.found // 若扩展表显式覆写该组合则直接采信该条目（畸形或 verified=false 时 Fail-Closed 不回退默认表）
    ? overrideLookup // 使用扩展表自有命中条目
    : lookupOwnVerifiedModePolicy(DEFAULT_VERIFIED_PROVIDER_MODES, normalizedProvider, lowerId); // 否则两级自有键查默认可信能力表
  if (!resolvedLookup.found || !isValidVerifiedProviderModePolicy(resolvedLookup.entry) || resolvedLookup.entry.verified !== true) { // 未命中自有键、字段类型非法或 verified!==true 一律 Fail-Closed 拒绝（CR-P0-01）
    return { verified: false, enforcesPermissionGate: false, kind: "rejected", priority: 0 }; // 拒绝未知、继承或畸形能力条目
  } // 结束严格能力条目校验

  const policy = resolvedLookup.entry; // 收窄为已通过全部字段校验的合法能力策略
  return { // 返回严格绑定可信能力表的安全分级
    verified: true, // 通过可信 (providerId, modeId) 核验
    enforcesPermissionGate: policy.enforcesPermissionGate === true, // 仅当该 (providerId, modeId) 经单独核验具备强制权限拦截时才为 true
    kind: policy.kind, // 经校验的合法安全分级
    priority: policy.priority, // 经校验的有限数值优先级
  }; // 结束返回
} // 结束 classifyProviderMode

/**
 * 改动原因：导出服务端强制权限门控核验助手供 `agent-bridge` 复核（CR-P0-01）；
 * 业务背景：确保 `agent.open.before` 与 `ai-planner` 共用同一份可信 `(providerId, modeId)` 能力口径，杜绝 metadata 伪造或未核验组合放行混合读写 MCP。
 * 影响范围：server/ai-planner.ts、server/agent-bridge.ts、index.server.ts。
 */
export function isVerifiedEnforcedPermissionGateMode( // 复核 (providerId, modeId) 是否经单独核验具备强制权限拦截
  providerId: string, // Provider ID（可含 /model 后缀）
  modeId: string, // 实际运行的模式 ID
  verifiedProviderModes?: VerifiedProviderModeTable, // 可选服务端显式核验能力表
): boolean { // 仅明确核验通过时返回 true
  const cls = classifyProviderMode(providerId, { id: modeId }, verifiedProviderModes); // 复用统一可信分类器
  return cls.verified && cls.enforcesPermissionGate === true; // 双重确认已核验且具备强制权限拦截
} // 结束 isVerifiedEnforcedPermissionGateMode

export interface AiJobHandle { // 注册表内单条活跃 AI 任务句柄
  jobId: string; // 任务唯一 ID
  kind: "plan" | "provision"; // 任务类别（T2 用 plan，T3 复用 provision）
  abortController: AbortController; // 协作取消控制器
  isPostCommit?: () => boolean; // 可选分界点判断（T3 ProvisionJob 越过分界点后仅中止 Lead）
  onPostCommitCancel?: () => void; // 可选分界点后取消钩子
} // 结束 AiJobHandle

/**
 * 改动原因：实现服务端内存活跃 AI 任务注册表 `AiJobRegistry`（CONTRACT-MRA001-04 / TC-MRA001-08, 10）。
 * 业务背景：集中管理活跃 PlanJob/ProvisionJob 的生命周期、单活跃 PlanJob 互斥防并发竞态、按 `jobId` 幂等取消及插件 dispose 全量回收。
 * 影响范围：server/ai-planner.ts、index.server.ts 及后续 T3 server/ai-provisioner.ts。
 */
export class AiJobRegistry { // 进程内活跃 AI 任务注册表
  private readonly jobs = new Map<string, AiJobHandle>(); // 按 jobId 存储活跃任务
  private activePlanJobId: string | null = null; // 跟踪当前唯一活跃 PlanJob ID

  register(handle: AiJobHandle): { ok: true } | { ok: false; reason: "duplicate_job_id" } { // 注册新任务并维护单活跃 PlanJob 互斥
    if (this.jobs.has(handle.jobId)) { // 同 jobId 重复提交拒绝并发双建（TC-MRA001-10）
      return { ok: false, reason: "duplicate_job_id" }; // 拦截重复任务
    } // 结束重复检查

    if (handle.kind === "plan" && this.activePlanJobId && this.activePlanJobId !== handle.jobId) { // 启动新 PlanJob 前自动中止旧活跃 PlanJob
      const prev = this.jobs.get(this.activePlanJobId); // 查找旧任务
      if (prev && !prev.abortController.signal.aborted) { // 幂等中止旧任务
        prev.abortController.abort(); // 触发旧任务取消清理（兼容 0 参 AbortController.abort）
      } // 结束旧任务中止
    } // 结束单活跃互斥

    this.jobs.set(handle.jobId, handle); // 登记新任务
    if (handle.kind === "plan") { // 更新当前活跃规划任务指针
      this.activePlanJobId = handle.jobId; // 记录最新规划任务 ID
    } // 结束指针更新
    return { ok: true }; // 注册成功
  } // 结束 register

  cancel(jobId: string): AiCancelJobOutput { // 按 jobId 执行幂等取消并返回标准状态（CONTRACT-MRA001-04）
    const entry = this.jobs.get(jobId); // 查找活跃任务
    if (!entry) { // 不存在或已达终态
      return { jobId, accepted: false, state: "not_found_or_finished" }; // 返回未找到/已结束
    } // 结束缺省判定

    if (entry.isPostCommit?.()) { // 分界点后取消仅作用于 Lead 阶段（T3 预留）
      entry.onPostCommitCancel?.(); // 触发分界点后钩子
      if (!entry.abortController.signal.aborted) { // 幂等中止 Lead
        entry.abortController.abort(); // 触发取消信号
      } // 结束信号触发
      return { jobId, accepted: true, state: "post_commit_lead_only" }; // 返回仅取消 Lead 状态
    } // 结束分界点后分支

    if (!entry.abortController.signal.aborted) { // 幂等中止，重复调用不会重复触发清理
      entry.abortController.abort(); // 触发取消信号
    } // 结束中止触发
    return { jobId, accepted: true, state: "cancelling" }; // 返回取消中
  } // 结束 cancel

  finish(jobId: string): void { // 任务达终态后注销句柄
    this.jobs.delete(jobId); // 从注册表移除
    if (this.activePlanJobId === jobId) { // 清理当前活跃规划任务指针
      this.activePlanJobId = null; // 置空指针
    } // 结束指针清理
  } // 结束 finish

  getActivePlanJobId(): string | null { // 读取当前活跃 PlanJob ID（便于观测与测试）
    return this.activePlanJobId; // 返回活跃 ID 或 null
  } // 结束 getActivePlanJobId

  disposeAll(): void { // 插件卸载时中止所有活跃任务并清空注册表
    for (const entry of this.jobs.values()) { // 遍历全部活跃任务
      if (!entry.abortController.signal.aborted) { // 尚未中止的任务触发中止
        entry.abortController.abort(); // 触发取消以执行 finally 回收
      } // 结束检查
    } // 结束遍历
    this.jobs.clear(); // 清空注册表
    this.activePlanJobId = null; // 重置活跃规划指针
  } // 结束 disposeAll
} // 结束 AiJobRegistry

export interface BoundedRepoIndexInput { // 有界轻量仓库索引输入结构
  projects: ReadonlyArray<ProjectBrowserProjectEntry>; // 已注册项目列表（与 Paseo SDK 字段一致）
  repoSets: ReadonlyArray<RepositorySet>; // 仓库组配置
  localScanDirs: readonly string[]; // 本地扫描目录列表
  serviceCatalog: ReadonlyArray<ServiceCatalogEntry>; // 服务目录列表
  plannerInstructions: string; // 自定义规划指令
  maxBytes?: number; // 可选字节预算覆写（硬上限 24576B）
} // 结束 BoundedRepoIndexInput

/**
 * 改动原因：实现严格 `<=24KB`（24576 UTF-8 bytes）有界轻量仓库索引构造器 `buildBoundedRepoIndex`（DEC-MRA001-02 / TC-MRA001-05）。
 * 业务背景：只注入项目轻量元数据、RepoSets 关系、扫描目录与服务目录（零源码读取），超出 24KB 时确定性裁剪并附总数与按需只读提示，避免 100+ 仓环境 Prompt 膨胀。
 * 影响范围：server/ai-planner.ts 与 tests/ai-planner.test.ts。
 */
export function buildBoundedRepoIndex( // 构造严格受限于 <=24KB 的轻量仓库索引文本
  input: BoundedRepoIndexInput, // 轻量元数据输入
): { text: string; bytes: number; truncated: boolean } { // 返回序列化文本、实际 UTF-8 字节数与截断标志
  const budgetBytes = Math.min(MAX_REPO_INDEX_BYTES, Math.max(512, input.maxBytes ?? MAX_REPO_INDEX_BYTES)); // 硬锁上限 <=24576B

  const projectItems = input.projects.map((p) => ({ // 仅抽取轻量字段，绝不包含源码或敏感凭据
    id: p.projectId, // 项目 ID
    name: sanitizeSecrets((p.projectDisplayName?.trim() || path.basename(p.projectRootPath)).slice(0, 80)), // 脱敏并限长名称
    path: sanitizeSecrets(p.projectRootPath.slice(0, 200)), // 脱敏并限长路径
  })); // 结束项目抽取

  const repoSetItems = input.repoSets.map((set) => ({ // 抽取仓库组与成员关系
    name: sanitizeSecrets(set.name.slice(0, 80)), // 仓库组名称
    repos: set.repos.map((r) => ({ // 成员精简映射
      projectId: r.projectId, // 关联项目 ID
      alias: r.alias, // 子仓别名
      base: r.defaultBaseBranch, // 默认基线
    })), // 结束成员映射
  })); // 结束仓库组抽取

  const catalogItems = input.serviceCatalog.map((c) => ({ // 抽取服务目录轻量字段
    alias: c.alias, // 别名
    name: sanitizeSecrets(c.name.slice(0, 80)), // 服务名
    desc: sanitizeSecrets(c.description.slice(0, 120)), // 裁剪过长多字节描述
    gitUrl: c.gitUrl ? sanitizeSecrets(c.gitUrl.slice(0, 200)) : undefined, // 脱敏远端 URL
    base: c.defaultBaseBranch, // 默认基线
  })); // 结束服务目录抽取

  const scanDirs = input.localScanDirs.map((d) => sanitizeSecrets(d.slice(0, 200))); // 脱敏扫描目录列表
  const instructions = sanitizeSecrets(input.plannerInstructions.trim().slice(0, 1500)); // 脱敏并限长用户自定义指令

  const render = (pCount: number, sCount: number, cCount: number, truncated: boolean): string => { // 确定性渲染索引 JSON 块
    const payload = { // 构造精简可读结构
      totals: { // 始终保留全量总数统计供模型感知
        projects: projectItems.length, // 已注册项目总数
        repoSets: repoSetItems.length, // 仓库组总数
        serviceCatalog: catalogItems.length, // 服务目录总数
      }, // 结束总数统计
      ...(truncated ? { note: `索引已按 24KB 预算截断（仅展示部分条目），请按需结合服务目录与只读工具推断其余仓库，总项目数 ${projectItems.length}` } : {}), // 截断提示
      ...(instructions ? { plannerInstructions: instructions } : {}), // 附加自定义指令
      localScanDirs: scanDirs, // 扫描目录列表
      projects: projectItems.slice(0, pCount), // 裁剪后的项目清单
      repoSets: repoSetItems.slice(0, sCount), // 裁剪后的仓库组清单
      serviceCatalog: catalogItems.slice(0, cCount), // 裁剪后的服务目录清单
    }; // 结束载体构造
    return JSON.stringify(payload); // 使用紧凑 JSON 序列化节省字节预算
  }; // 结束渲染器

  let pLimit = projectItems.length; // 初始项目配额
  let sLimit = repoSetItems.length; // 初始仓库组配额
  let cLimit = catalogItems.length; // 初始服务目录配额
  let text = render(pLimit, sLimit, cLimit, false); // 尝试完整渲染
  let truncated = false; // 截断标志

  if (Buffer.byteLength(text, "utf8") > budgetBytes) { // 超出 24KB 预算时执行渐进二分裁剪
    truncated = true; // 标记已发生截断
    while (Buffer.byteLength(render(pLimit, sLimit, cLimit, true), "utf8") > budgetBytes) { // 逐轮缩减直到落入预算
      if (cLimit > 0 && cLimit >= pLimit && cLimit >= sLimit) { // 优先减半较大列表
        cLimit = Math.floor(cLimit / 2); // 缩减服务目录
      } else if (pLimit > 0 && pLimit >= sLimit) { // 缩减项目清单
        pLimit = Math.floor(pLimit / 2); // 减半项目数
      } else if (sLimit > 0) { // 缩减仓库组清单
        sLimit = Math.floor(sLimit / 2); // 减半仓库组数
      } else { // 所有列表归零仍超限时（极端超长 scanDirs/instructions），硬截断字节保安全
        break; // 跳出交由下方硬截断
      } // 结束缩减分支
    } // 结束裁剪循环
    text = render(pLimit, sLimit, cLimit, true); // 生成最终截断文本
    if (Buffer.byteLength(text, "utf8") > budgetBytes) { // 极端兜底硬截断（按 UTF-8 字符边界截断）
      const fallbackText = JSON.stringify({ // 退化为最小摘要对象
        totals: { projects: projectItems.length, repoSets: repoSetItems.length, serviceCatalog: catalogItems.length }, // 保留总数
        note: `索引已按 24KB 预算截断，请按需使用只读信息规划，总项目数 ${projectItems.length}`, // 截断说明
      }); // 结束最小摘要
      text = fallbackText.slice(0, budgetBytes); // 保底不超过预算
    } // 结束极端兜底
  } // 结束超限裁剪

  return { text, bytes: Buffer.byteLength(text, "utf8"), truncated }; // 返回索引结果与精确 UTF-8 字节数
} // 结束 buildBoundedRepoIndex

const PlannerRawRepoSchema = z.object({ // 模型原始输出中的宽松单仓 Schema（服务端水合会覆盖路径/来源/分支列表）
  key: z.string().min(1).max(128).optional(), // 可选仓键（缺省自动补齐）
  selected: z.boolean().default(true), // 默认勾选
  serviceName: z.string().trim().min(1).max(120), // 服务名必填
  alias: z.string().trim().min(1).max(64).optional(), // 可选别名（缺省由 serviceName 派生）
  sourceKind: RepoSourceKindSchema.optional(), // 可选来源（最终由水合权威覆写）
  projectId: z.string().min(1).nullable().optional(), // 可选项目 ID
  repoRoot: z.string().min(1).nullable().optional(), // 可选本地路径
  gitUrl: z.string().max(2048).nullable().optional(), // 可选远端 URL
  branchMode: RepoBranchModeSchema.default("branch-off"), // 默认 branch-off
  baseBranch: z.string().max(200).nullable().optional(), // 可选基线分支
  branch: z.string().trim().min(1).max(200), // 目标工作分支名必填
  reason: z.string().max(600).default(""), // 选仓理由
}); // 结束 PlannerRawRepoSchema

const PlannerRawOutputSchema = z.object({ // 模型原始规划 JSON 顶层 Schema
  requirementSummary: z.string().max(4000), // 需求摘要
  hasSubstantiveText: z.boolean(), // 是否存在实质需求正文
  externalRefs: z.array(ExternalRefSchema).max(50).default([]), // 外部引用读取状态
  title: z.string().trim().min(1).max(120), // 建议工作区标题
  slug: z.string().trim().min(1).max(64), // 建议工作区 slug
  workspaceKind: z.enum(["single", "multi"]).optional(), // 可选单/多仓形态
  repos: z.array(PlannerRawRepoSchema).max(50), // 推荐仓库列表（上限 50）
  warnings: z.array(z.string()).default([]), // 可选非阻断告警
}); // 结束 PlannerRawOutputSchema

export type PlannerRawOutput = z.output<typeof PlannerRawOutputSchema>; // 导出原始规划输出类型

/**
 * 改动原因：实现双轨 JSON 提取器 `extractPlanJson`（DEC-MRA001-02 / TC-MRA001-06）。
 * 业务背景：因 ACP Provider 不支持 `outputSchema`，需先尝试直接 `JSON.parse`，再提取末尾 fenced JSON 代码块（含容错最外层花括号块），并用 `PlannerRawOutputSchema` 强校验。
 * 影响范围：server/ai-planner.ts 与 tests/ai-planner.test.ts。
 */
export function extractPlanJson( // 从模型自然语言/Markdown 输出中双轨提取并校验规划 JSON
  rawText: string, // 模型原始输出文本
): { ok: true; data: PlannerRawOutput } | { ok: false; error: string } { // 返回解析成功对象或可读错误摘要
  const trimmed = rawText.trim(); // 清理首尾空白
  if (!trimmed) { // 空输出直接判失败
    return { ok: false, error: "Planner 返回空响应" }; // 返回空输出错误
  } // 结束空检查

  const candidates: string[] = []; // 按优先级收集候选 JSON 串
  candidates.push(trimmed); // 轨道 1：整段直接 JSON.parse

  // 轨道 2：提取所有 fenced 代码块并优先校验最后一个代码块（模型常先解释再在末尾给最终 JSON）
  const fencedRegex = /```(?:json)?\s*([\s\S]*?)```/gi; // 匹配 ```json ... ``` 或 ``` ... ```
  const fencedMatches: string[] = []; // 收集全部代码块正文
  let match: RegExpExecArray | null; // 正则游标
  while ((match = fencedRegex.exec(trimmed)) !== null) { // 遍历匹配项
    const inner = match[1]?.trim(); // 提取块内文本
    if (inner) fencedMatches.push(inner); // 登记非空块
  } // 结束代码块收集
  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) { // 倒序加入，优先末尾块
    candidates.push(fencedMatches[i]!); // 推入候选队列
  } // 结束倒序加入

  // 轨道 2 兜底：若存在外层 `{ ... }` 结构也作为末级候选
  const firstBrace = trimmed.indexOf("{"); // 首个左花括号
  const lastBrace = trimmed.lastIndexOf("}"); // 末个右花括号
  if (firstBrace >= 0 && lastBrace > firstBrace) { // 存在完整对象括号对
    const slice = trimmed.slice(firstBrace, lastBrace + 1); // 截取外层对象文本
    if (!candidates.includes(slice)) candidates.push(slice); // 去重加入
  } // 结束花括号提取

  let lastError = "未找到合法的 JSON 对象"; // 记录最具体的失败原因供 1 次修复提示使用
  for (const candidate of candidates) { // 依次尝试解析并过 Zod Schema
    try { // 尝试 JSON.parse
      const parsedJson = JSON.parse(candidate); // 解析 JSON
      const validated = PlannerRawOutputSchema.safeParse(parsedJson); // 执行结构校验
      if (validated.success) { // 命中合法规划结构
        return { ok: true, data: validated.data }; // 立即返回
      } // 结束校验成功
      lastError = validated.error.issues.map((i) => `${i.path.join(".") || "root"}: ${i.message}`).join("; "); // 拼接字段校验失败摘要
    } catch (err) { // JSON 语法错误记录并尝试下一个候选
      lastError = err instanceof Error ? err.message : String(err); // 记录语法错误
    } // 结束单候选捕获
  } // 结束候选遍历

  return { ok: false, error: sanitizeSecrets(lastError) }; // 全部候选失败返回脱敏错误
} // 结束 extractPlanJson

function normalizePlannerOutput(raw: PlannerRawOutput, requirementText: string): WorkspacePlan { // 将校验通过的原始输出转换为标准 WorkspacePlan 交给水合引擎
  const selectedCount = raw.repos.filter((r) => r.selected).length; // 统计选中仓数量
  const inferredKind: "single" | "multi" = raw.workspaceKind ?? (selectedCount >= 2 ? "multi" : "single"); // 推断默认工作区形态
  const deterministicHasSubstantiveText = detectHasSubstantiveRequirementText(requirementText, raw.externalRefs); // 改动原因：从原始需求文本确定性判定实质正文标志，不再轻信模型自报 raw.hasSubstantiveText（CR-P1-10）；业务背景：防止纯单号/纯链接且外链失败时被模型撒谎绕过 D-03 强阻断；影响范围：normalizePlannerOutput
  return WorkspacePlanSchema.parse( // 经标准 Schema 构造脱敏初始方案
    sanitizeRecord({ // 全字段脱敏
      requirementText, // 原始脱敏需求文本
      requirementSummary: raw.requirementSummary, // 需求摘要
      hasSubstantiveText: deterministicHasSubstantiveText, // 确定性实质正文标记（CR-P1-10）
      externalOnlyFailedResolvedByUser: false, // 初始严格为 false（防模型绕过 D-03）
      externalRefs: raw.externalRefs, // 外链状态列表
      title: raw.title, // 建议标题
      slug: raw.slug, // 建议 slug
      workspaceKind: inferredKind, // 初步工作区形态
      workspaceKindLockedMulti: false, // 初始未人工锁定 multi
      repos: raw.repos.map((r, idx) => ({ // 规范化逐仓字段，分支列表与阻断置空由水合权威填充
        key: r.key ?? `repo-${idx + 1}`, // 保证稳定唯一 key
        selected: r.selected, // 勾选态
        serviceName: r.serviceName, // 服务名
        alias: (r.alias || r.serviceName).replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 64) || `repo-${idx + 1}`, // 规范初始别名
        sourceKind: r.sourceKind ?? "unresolved", // 初始来源（水合将权威覆写）
        projectId: r.projectId ?? null, // 可选项目 ID
        repoRoot: r.repoRoot ?? null, // 可选路径
        gitUrl: r.gitUrl ?? null, // 可选远端地址
        branchMode: r.branchMode, // 分支模式
        baseBranch: r.baseBranch ?? null, // 基线分支
        branch: r.branch, // 目标分支
        reason: r.reason, // 选仓理由
        availableLocalBranches: [], // 留待水合权威填充
        availableRemoteBranches: [], // 留待水合权威填充
        occupiedByWorktrees: {}, // 留待水合权威填充
        blockingIssues: [], // 留待水合权威填充
      })), // 结束逐仓映射
      globalBlockingIssues: [], // 留待水合权威填充
      warnings: raw.warnings, // 透传非阻断提示
    }), // 结束脱敏
  ); // 结束返回
} // 结束 normalizePlannerOutput

export interface AiPlannerAgentHandleLike { // 改动原因：对齐真实 PaseoAgentHandle 签名（QA-P0-01）；业务背景：消除 index.server.ts 对 context.paseo 的双重类型断言并兼容单测桩；影响范围：server/ai-planner.ts、index.server.ts
  readonly id: string; // Agent 唯一 ID
  subscribe(listener: (update: PaseoAgentUpdate) => void): () => void; // 订阅权限请求与状态变更（对齐 PaseoAgentHandle.subscribe）
  readonly timeline: { // 时间线子句柄
    subscribe(listener: (event: PaseoAgentTimelineEvent) => void): (() => void) & { ready?: Promise<unknown> }; // 实时事件订阅（含 ready 握手，对齐 PaseoAgentTimelineHandle）
    refetch(options?: { direction?: "tail"; limit?: number; wholeTurns?: boolean }): Promise<{ entries?: ReadonlyArray<unknown> }>; // 末尾消息兜底拉取（兼容 SequencedTimelineItem 与单测结构）
  }; // 结束 timeline
  respondToPermission: PaseoAgentHandle["respondToPermission"]; // 权限响应（本模块只允许发送 deny）
  run(text: string, options?: { timeoutMs?: number }): Promise<{ lastMessage?: string | null }>; // 发起对话 turn 并等待完成
  archive(): Promise<{ archivedAt: string }>; // 归档并中断会话
} // 结束 AiPlannerAgentHandleLike

export interface AiPlannerPaseoApi { // 改动原因：按真实 @getpaseo/client PaseoApi 契约定义 Planner 最小子集（QA-P0-01）；业务背景：真实 listAvailable 返回 { provider, available }、listModes 返回可选 modes、snapshot 返回 entries，编译期即锁定字段防再次错配；影响范围：server/ai-planner.ts、index.server.ts、tests/ai-planner.test.ts
  readonly providers: { // Provider 探测命名空间
    listAvailable(): Promise<Pick<PaseoProviderAvailabilityResult, "providers">>; // 查询可用 Provider（元素字段为 provider / available）
    listModes(provider: string): Promise<Pick<PaseoProviderModesResult, "modes">>; // 查询 Provider 暴露模式（modes 可选）
    listModels?(provider: string): Promise<Pick<PaseoProviderModelsResult, "models">>; // 可选查询 Provider 模型清单以拼装合法 provider/model
    snapshot?(): Promise<Pick<PaseoProviderSnapshotResult, "entries">>; // 可选读取 Provider 快照（entries[].provider 与 models）用于模型兜底
  }; // 结束 providers
  readonly config: { // 宿主配置命名空间
    get(): Promise<{ // 读取 agentProfiles（对齐 PaseoConfigActions.get）
      config: { // 配置载体
        agentProfiles?: ReadonlyArray<{ // Profile 条目子集
          id: string; // Profile ID
          name?: string; // 名称
          provider: string; // 关联 Provider ID
          model?: string | null; // 可选模型名
          modeId?: string | null; // 可选模式 ID
          thinkingOptionId?: string | null; // 可选思考深度
          options?: Record<string, unknown> | null; // 可选扩展配置
        }>; // 结束条目
      }; // 结束 config
    }>; // 结束 get
  }; // 结束 config
  readonly projects?: { // 项目列表命名空间（对齐 PaseoProjectActions.list）
    list?(): Promise<{ projects: readonly ProjectBrowserProjectEntry[] }>; // 读取已注册项目
  }; // 结束 projects
  readonly agents: { // Agent 生命周期命名空间
    create(options: PaseoAgentCreateOptions): Promise<AiPlannerAgentHandleLike>; // 创建后台 PlannerAgent（入参严格对齐 PaseoAgentCreateOptions）
  }; // 结束 agents
} // 结束 AiPlannerPaseoApi

export interface AiPlannerDeps { // Planner 依赖注入接缝（DEC-MRA001-08）
  paseo: AiPlannerPaseoApi; // 宿主 API
  settings: MultiRepoSettings; // 插件设置
  registry?: AiJobRegistry; // 可选任务注册表（负责取消与互斥）
  hydratePlanFn?: (plan: WorkspacePlan, autoCreate: boolean) => Promise<{ plan: WorkspacePlan; gate: PlanGateDecision }>; // 可选覆写水合引擎
  hydratorDeps?: Partial<PlanHydratorDeps>; // 可选透传给默认水合引擎的 DI 参数
  verifiedReadonlyMcpServers?: readonly string[]; // 经纯只读能力核验的外部 MCP Server 名称清单（条件 b，测试 DI 兜底）
  verifiedProviderModes?: VerifiedProviderModeTable; // 改动原因：可选服务端控制的经单独核验 (providerId, modeId) 能力扩展表（CR-P0-01）；业务背景：允许为经单独核验具备强制权限拦截的组合显式声明能力，默认空；影响范围：runAiPlanJob
  permissionDenyConfirmTimeoutMs?: number; // 改动原因：允许单测配置权限 deny 宿主确认等待窗口毫秒数（CR-P1-09）；业务背景：支持确定性验证宿主未消解待审批权限时的有界重投与 3 次耗尽熔断；影响范围：runAiPlanJob
  setTimeoutFn?: (fn: () => void, ms: number) => unknown; // 可选假时钟定时器注入（兼容 Node Timeout 与 DOM number 句柄）
  clearTimeoutFn?: (handle: unknown) => void; // 可选假时钟清理注入
  mkdtempFn?: typeof fs.mkdtemp; // 可选临时目录创建注入
  rmFn?: typeof fs.rm; // 可选临时目录清理注入
  nowFn?: () => Date; // 可选时钟注入
} // 结束 AiPlannerDeps

interface PlannerCandidate { // 待通过 Fail-Closed 门控校验的 Profile/Provider 候选条目
  source: "override_profile" | "settings_profile" | "other_profile" | "provider_default"; // 来源层级
  profileId: string | null; // 对应 Profile ID（无则为 null）
  providerId: string; // 目标 Provider ID
  model: string | null; // 可选模型名
  preferredModeId: string | null; // Profile 自身声明的模式 ID
  thinkingOptionId: string | null; // 可选思考深度
  options: Record<string, unknown> | null; // 可选 provider options
} // 结束 PlannerCandidate

function buildPlannerSystemPrompt(): string { // 构造严守只读与 JSON 契约的 Planner 系统提示词
  return [ // 多行指令
    "你是 Paseo 多仓库工作区的只读规划代理（PlannerAgent）。",
    "安全红线：严禁执行任何文件写入、代码修改、Git 写命令、创建工作区或外部系统写操作；如需查阅外部需求单号/文档，仅允许调用当前会话允许的只读工具。",
    "任务目标：根据用户输入的需求文本与轻量仓库索引，输出且仅输出一个合法 JSON 对象，字段如下：",
    '{"requirementSummary":string,"hasSubstantiveText":boolean,"externalRefs":[{"raw":string,"kind":"issue"|"doc"|"url"|"other","status":"fetched"|"failed","title"?:string,"error"?:string}],"title":string,"slug":string,"workspaceKind":"single"|"multi","repos":[{"key":string,"selected":boolean,"serviceName":string,"alias":string,"sourceKind":"registered"|"local_unregistered"|"remote_clone"|"unresolved","projectId":string|null,"repoRoot":string|null,"gitUrl":string|null,"branchMode":"branch-off"|"checkout-branch","baseBranch":string|null,"branch":string,"reason":string}],"warnings":string[]}',
    "约束：不要伪造凭据或携带 query/fragment 的 Git URL；不要猜测不存在的分支；若仅提供了外部单号/链接且读取失败，必须将 hasSubstantiveText 设为 false 并在 externalRefs 中记录 status: \"failed\"。",
  ].join("\n"); // 拼接为多行提示词
} // 结束 buildPlannerSystemPrompt

function buildPlannerUserPrompt(requirementText: string, repoIndexText: string): string { // 构造首轮规划用户 Prompt（全脱敏）
  return [ // 拼接需求文本与有界索引
    "## 用户需求输入",
    sanitizeSecrets(requirementText), // 脱敏用户输入防凭据进入模型上下文
    "",
    "## 当前环境轻量仓库索引（已裁剪 <=24KB，仅供选仓参考，禁止臆造路径）",
    repoIndexText, // 嵌入有界轻量索引
    "",
    "请仅返回符合系统契约的单个 JSON 对象。",
  ].join("\n"); // 拼接返回
} // 结束 buildPlannerUserPrompt

function buildRepairPrompt(parseError: string): string { // 构造最多 1 次的结构修复 Prompt
  return [ // 指导模型修正 JSON 格式
    `你上一轮输出未能通过 JSON 契约校验，错误原因：${sanitizeSecrets(parseError)}`,
    "请不要解释、不要调用任何写工具，仅输出一个严格符合系统契约的合法 JSON 对象。",
  ].join("\n"); // 拼接返回
} // 结束 buildRepairPrompt

function extractLastAssistantTextFromTimeline(entries: ReadonlyArray<unknown> | undefined): string { // 改动原因：兼容真实 SDK SequencedTimelineItem（外层包 item 字段）与扁平对象；业务背景：当 lastMessage 为空时从 timeline 末尾可靠回退提取文本；影响范围：runAiPlanJob
  if (!entries || entries.length === 0) return ""; // 空列表返回空串
  for (let i = entries.length - 1; i >= 0; i -= 1) { // 逆序查找末尾 assistant 消息
    const rawEntry = entries[i]; // 读取当前条目
    if (!rawEntry || typeof rawEntry !== "object") continue; // 跳过非对象条目
    const entryObj = rawEntry as Record<string, unknown>; // 转为键值记录
    const item = (entryObj.item && typeof entryObj.item === "object" ? entryObj.item : entryObj) as Record<string, unknown>; // 优先解包真实 SDK 的 SequencedTimelineItem.item
    const type = String(item.type ?? ""); // 读取条目类型
    if (type === "assistant_message" || type === "assistant" || type === "message") { // 命中助手消息
      if (typeof item.text === "string" && item.text.trim()) return item.text; // 直接返回 text 字段
      if (typeof item.content === "string" && item.content.trim()) return item.content; // 兼容 content 字段
    } // 结束类型判断
  } // 结束逆序遍历
  return ""; // 未找到返回空串
} // 结束 extractLastAssistantTextFromTimeline

function pickSelectableModelId( // 改动原因：从 Provider 模型清单中确定性选取默认模型（全量 SDK 契约巡检）；业务背景：真实 @getpaseo/client agents.create 要求 config.provider 严格为 "provider/model" 格式，缺模型时须自动补齐；影响范围：resolvePlannerProviderModel
  models: ReadonlyArray<{ id: string; isDefault?: boolean; isSelectable?: boolean }> | undefined, // Provider 模型数组
): string | null { // 返回选中的模型 ID 或 null
  if (!models || models.length === 0) return null; // 无模型列表返回 null
  const preferredDefault = models.find((m) => m.isDefault === true && m.isSelectable !== false && m.id.trim().length > 0); // 优先命中显式默认且可选模型
  if (preferredDefault) return preferredDefault.id.trim(); // 返回默认模型 ID
  const firstSelectable = models.find((m) => m.isSelectable !== false && m.id.trim().length > 0); // 次选首个可选模型
  if (firstSelectable) return firstSelectable.id.trim(); // 返回可选模型 ID
  const fallbackFirst = models.find((m) => m.id.trim().length > 0); // 末级兜底首个非空 ID
  return fallbackFirst ? fallbackFirst.id.trim() : null; // 返回兜底结果
} // 结束 pickSelectableModelId

async function resolvePlannerProviderSpec( // 改动原因：为 PlannerAgent 解析合规的 "provider/model" 标识（全量 SDK 契约巡检）；业务背景：当走 provider_default 或 Profile 未指定 model 时自动查询 listModels/snapshot 补齐默认模型，防止真实 SDK parseProviderModel 抛格式错误；影响范围：runAiPlanJob
  paseo: AiPlannerPaseoApi, // 宿主 Paseo API
  providerId: string, // 已验证 Provider ID
  explicitModel: string | null, // Profile 声明的模型名
): Promise<string> { // 返回 "provider/model"（若无模型来源则回退干净的 providerId）
  const cleanProvider = providerId.trim(); // 规范化 Provider ID
  const cleanExplicit = explicitModel?.trim() ?? ""; // 规范化显式模型名
  if (cleanExplicit) { // 已显式提供模型名时直接拼装
    return cleanExplicit.startsWith(`${cleanProvider}/`) ? cleanExplicit : `${cleanProvider}/${cleanExplicit}`; // 防重复前缀拼装
  } // 结束显式模型分支
  if (cleanProvider.includes("/")) return cleanProvider; // 已带斜杠直接返回

  if (typeof paseo.providers.listModels === "function") { // 优先按单 Provider 轻量拉取模型列表
    const modelsRes = await paseo.providers.listModels(cleanProvider).catch(() => null); // 容错查询避免阻断
    const picked = pickSelectableModelId(modelsRes?.models); // 挑选默认模型
    if (picked) return picked.startsWith(`${cleanProvider}/`) ? picked : `${cleanProvider}/${picked}`; // 返回标准 provider/model
  } // 结束 listModels 查询

  if (typeof paseo.providers.snapshot === "function") { // 次选从 providers.snapshot().entries 提取该 Provider 默认模型
    const snapRes = await paseo.providers.snapshot().catch(() => null); // 容错查询快照
    const entry = snapRes?.entries?.find((e) => e.provider === cleanProvider); // 按真实字段 entries[].provider 匹配
    const picked = pickSelectableModelId(entry?.models); // 挑选默认模型
    if (picked) return picked.startsWith(`${cleanProvider}/`) ? picked : `${cleanProvider}/${picked}`; // 返回标准 provider/model
  } // 结束 snapshot 查询

  return cleanProvider; // 仅在单测桩未提供模型接口时退回裸 Provider ID
} // 结束 resolvePlannerProviderSpec

/**
 * 改动原因：实现后台只读 `PlannerAgent` 全生命周期编排 `runAiPlanJob`（DEC-MRA001-02 / CONTRACT-MRA001-01）。
 * 业务背景：严格遵循首事件 `<=1s`、R-06 Profile 校验回退与 0 Provider 拒绝、首 turn 前 Fail-Closed 只读验证门控、空临时 `cwd` + `permission_requested` 全 `deny`、默认禁传 `outputSchema`/`toolPolicy`、双轨 JSON 提取与最多 1 次修复、硬超时 `Failed` 与主动取消 `Cancelled` 隔离，以及 `finally` 必归档且回收临时目录。
 * 影响范围：server/ai-planner.ts、index.server.ts 与 tests/ai-planner.test.ts。
 */
export async function runAiPlanJob( // 执行一次完整的 AI 规划与水合订阅任务
  rawInput: AiPlanWatchInput, // 订阅入参
  context: { // 订阅输出通道与断连取消信号
    push: (event: AiPlanEvent) => Promise<void>; // 推送脱敏规划流事件
    signal: AbortSignal; // 客户端断连或插件停止信号
  }, // 结束 context
  deps: AiPlannerDeps, // 宿主 API、设置与 DI 接缝
): Promise<void> { // 推完唯一终态事件后自然结束关流
  const input = AiPlanWatchInputSchema.parse(rawInput); // 入口强校验 1..20000 字符与 timeoutMs
  const nowFn = deps.nowFn ?? (() => new Date()); // 取时钟
  const setTimer = deps.setTimeoutFn ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms)); // 取定时器函数（兼容 Node/DOM 返回类型）
  const clearTimer = deps.clearTimeoutFn ?? ((handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>)); // 取清定时器函数
  const mkdtempFn = deps.mkdtempFn ?? fs.mkdtemp; // 取临时目录创建函数
  const rmFn = deps.rmFn ?? fs.rm; // 取临时目录回收函数
  const timeoutMs = input.timeoutMs ?? DEFAULT_PLAN_TIMEOUT_MS; // 规划硬超时毫秒数

  let terminalEmitted = false; // 保证整个任务至多推送 1 条终态事件
  const safePush = async (event: AiPlanEvent): Promise<void> => { // 统一脱敏与终态唯一性守卫
    const isTerminal = event.type === "plan_ready" || event.type === "failed" || event.type === "cancelled"; // 判断是否终态
    if (terminalEmitted) return; // 终态之后不再推送任何事件
    if (isTerminal) terminalEmitted = true; // 锁定终态标记
    if (context.signal.aborted && !isTerminal) return; // 订阅已断连时跳过非终态事件
    try { // 推送脱敏后的事件载体
      await context.push(sanitizeRecord(event)); // 递归脱敏后推送
    } catch { // 忽略客户端断连引起的 push 失败，确保 finally 清理继续运行
      // 静默吞掉断连写异常
    } // 结束推送捕获
  }; // 结束 safePush

  const emitProgress = async ( // 便捷推送阶段进度事件
    stage: Extract<AiPlanEvent, { type: "progress" }>["stage"], // 阶段枚举
    message: string, // 进度文案
  ): Promise<void> => {
    await safePush({ // 构造并推送进度事件
      type: "progress", // 进度事件类型
      jobId: input.jobId, // 任务 ID
      stage, // 当前阶段
      message: sanitizeSecrets(message), // 脱敏说明
      timestamp: nowFn().toISOString(), // ISO 时间戳
    }); // 结束推送
  }; // 结束 emitProgress

  const emitWarning = async ( // 便捷推送非阻断告警事件
    code: Extract<AiPlanEvent, { type: "warning" }>["code"], // 告警码
    message: string, // 告警文案
  ): Promise<void> => {
    await safePush({ // 构造并推送告警事件
      type: "warning", // 告警事件类型
      jobId: input.jobId, // 任务 ID
      code, // 告警码
      message: sanitizeSecrets(message), // 脱敏说明
    }); // 结束推送
  }; // 结束 emitWarning

  // 注册活跃任务并执行同 jobId 防重 / 单活跃 PlanJob 互斥（TC-MRA001-10）
  const jobAbortController = new AbortController(); // 本任务专属取消控制器
  if (deps.registry) { // 若传入注册表则执行互斥登记
    const reg = deps.registry.register({ // 登记本规划任务
      jobId: input.jobId, // 任务 ID
      kind: "plan", // 规划任务类型
      abortController: jobAbortController, // 绑定取消控制器
    }); // 结束登记
    if (!reg.ok) { // 同 jobId 已在运行中：零副作用拒绝重复创建第二个 Planner
      await safePush({ // 推送唯一终态告警失败并立即关流
        type: "failed", // 失败终态
        jobId: input.jobId, // 任务 ID
        code: "internal_error", // 错误码
        message: "相同任务 ID 已在执行中，已忽略重复提交", // 中文说明
      }); // 结束推送
      return; // 立即返回不注销原任务
    } // 结束重复拦截
  } // 结束注册检查

  // 订阅端断连（context.signal）联动触发内部 jobAbortController
  const onExternalAbort = (): void => { // 转发外部订阅断连信号
    if (!jobAbortController.signal.aborted) { // 幂等转发
      jobAbortController.abort(); // 触发内部中止（0 参兼容）
    } // 结束转发
  }; // 结束监听回调
  if (context.signal.aborted) { // 启动前即已中止
    onExternalAbort(); // 立即置位
  } else { // 注册一次性中止监听
    context.signal.addEventListener("abort", onExternalAbort, { once: true }); // 监听断连
  } // 结束监听绑定

const MAX_PERMISSION_DENY_ATTEMPTS = 3; // 改动原因：限制单权限请求 deny 重试上限（CR-P1-09）；业务背景：投递失败或宿主未确认消解时允许有界重投，超限后 Fail-Closed 中止并归档 Planner 防止审批长期悬空；影响范围：runAiPlanJob
const DEFAULT_PERMISSION_DENY_CONFIRM_TIMEOUT_MS = 2_000; // 改动原因：定义单次 deny 发送后等待宿主真实消解确认的有界窗口（CR-P1-09）；业务背景：覆盖 suppressSendErrors 静默吞错或宿主丢帧未消解场景，触发有界重投与超限熔断；影响范围：runAiPlanJob

function isPlainRecord(value: unknown): value is Record<string, unknown> { // 类型守卫：零双重断言读取未知联合事件字段（CR-P1-05 顺带清零类型逃逸）
  return typeof value === "object" && value !== null && !Array.isArray(value); // 确认非空非数组对象
} // 结束 isPlainRecord

function extractAgentUpdatePermissionState(update: PaseoAgentUpdate): { // 改动原因：同时解析 agent_update 中的待审批权限、权威快照标记与显式消解 ID（CR-P1-09）；业务背景：仅当后续 upsert 确认目标 ID 已从 pendingPermissions 消失或收到显式 resolved 确认时才记为 confirmedDeniedIds；影响范围：runAiPlanJob
  pending: Array<{ id: string; title: string }>; // 本帧待审批权限列表
  hasAuthoritativePendingList: boolean; // 是否为携带完整 pendingPermissions 数组的宿主 upsert 快照
  resolvedIds: string[]; // 显式权限已处理/消解事件携带的 requestId
} { // 结束返回类型
  const pending: Array<{ id: string; title: string }> = []; // 收集待拒绝权限
  const resolvedIds: string[] = []; // 收集显式已消解权限 ID
  if (update.kind === "upsert" && Array.isArray(update.agent.pendingPermissions)) { // 真实 SDK 契约路径：upsert.agent.pendingPermissions 为宿主当前权威待审批集合
    for (const req of update.agent.pendingPermissions) { // 遍历强类型 AgentPermissionRequest
      if (typeof req.id === "string" && req.id.length > 0) { // 提取有效 ID
        pending.push({ id: req.id, title: String(req.name ?? req.title ?? "unknown_tool") }); // 收集请求
      } // 结束有效 ID 检查
    } // 结束遍历
    return { pending, hasAuthoritativePendingList: true, resolvedIds }; // 返回真实 SDK 权威权限快照
  } // 结束真实 SDK 分支
  const rawUpdate: unknown = update; // 宽化为 unknown 兼容单测直发权限事件与显式 resolved 事件
  if (isPlainRecord(rawUpdate)) { // 解析扩展或单测事件对象
    const kindOrType = rawUpdate.kind ?? rawUpdate.type; // 读取事件类型标识
    if (kindOrType === "permission_requested") { // 兼容单测直接推送的 permission_requested 形态
      const reqObj = isPlainRecord(rawUpdate.request) ? rawUpdate.request : null; // 安全解包 request
      const reqId = typeof reqObj?.id === "string" ? reqObj.id : typeof rawUpdate.requestId === "string" ? rawUpdate.requestId : ""; // 提取请求 ID
      if (reqId) { // 有效 ID 入队
        pending.push({ id: reqId, title: String(reqObj?.name ?? reqObj?.title ?? "unknown_tool") }); // 记录请求
      } // 结束入队
    } else if (kindOrType === "permission_resolved" || kindOrType === "agent_permission_resolved" || kindOrType === "permission_handled") { // 识别宿主显式权限已消解事件
      const payloadObj = isPlainRecord(rawUpdate.payload) ? rawUpdate.payload : null; // 兼容外层 payload 包裹
      const reqObj = isPlainRecord(rawUpdate.request) ? rawUpdate.request : null; // 兼容 request 包裹
      const resolvedId = // 依次提取已消解的 requestId
        typeof rawUpdate.requestId === "string"
          ? rawUpdate.requestId
          : typeof payloadObj?.requestId === "string"
            ? payloadObj.requestId
            : typeof reqObj?.id === "string"
              ? reqObj.id
              : ""; // 未命中返回空串
      if (resolvedId) { // 记录已确认消解的 requestId
        resolvedIds.push(resolvedId); // 加入已消解清单
      } // 结束 ID 校验
    } // 结束事件类型分支
  } // 结束对象解析
  return { pending, hasAuthoritativePendingList: false, resolvedIds }; // 返回解析结果
} // 结束 extractAgentUpdatePermissionState

function extractTimelineSignal(ev: PaseoAgentTimelineEvent): { // 改动原因：经 unknown 类型守卫解析 timeline 流事件并补充 permission_resolved/handled 宿主确认识别（CR-P1-09）；业务背景：同时兼容包裹型 { event } 与直出型时间线载荷，确保时间线确认事件可推进 awaitingHostConfirmIds -> confirmedDeniedIds；影响范围：server/ai-planner.ts
  permission?: { id: string; title: string }; // 权限请求信号
  permissionResolvedId?: string; // 权限已消解/已处理确认信号 ID（CR-P1-09）
  tool?: { name: string; kind: string }; // 工具调用信号
} { // 结束返回类型
  const rawEv: unknown = ev; // 宽化为 unknown 供类型守卫统一解包
  if (!isPlainRecord(rawEv)) return {}; // 非对象忽略
  const inner: Record<string, unknown> = isPlainRecord(rawEv.event) ? rawEv.event : rawEv; // 解包外层 event 或直接使用自身
  if (inner.type === "permission_requested") { // 真实 agent_stream 携带的 permission_requested
    const reqObj = isPlainRecord(inner.request) ? inner.request : null; // 解包 request
    const reqId = typeof reqObj?.id === "string" ? reqObj.id : ""; // 读取请求 ID
    if (reqId) { // 有效请求 ID
      return { permission: { id: reqId, title: String(reqObj?.name ?? reqObj?.title ?? "unknown_tool") } }; // 返回权限信号
    } // 结束 ID 检查
    return {}; // 无效 ID 忽略
  } // 结束权限分支
  if (inner.type === "permission_resolved" || inner.type === "agent_permission_resolved" || inner.type === "permission_handled") { // 识别宿主时间线权限已处理/消解确认事件（CR-P1-09）
    const payloadObj = isPlainRecord(inner.payload) ? inner.payload : null; // 兼容 payload 包裹结构
    const reqObj = isPlainRecord(inner.request) ? inner.request : null; // 兼容 request 包裹结构
    const resolvedId = // 提取对应 requestId
      typeof inner.requestId === "string"
        ? inner.requestId
        : typeof payloadObj?.requestId === "string"
          ? payloadObj.requestId
          : typeof reqObj?.id === "string"
            ? reqObj.id
            : ""; // 缺失返回空串
    if (resolvedId) { // 有效 ID 返回宿主确认信号
      return { permissionResolvedId: resolvedId }; // 返回已消解确认 ID
    } // 结束 ID 检查
    return {}; // 无效 ID 忽略
  } // 结束权限消解分支
  const item: Record<string, unknown> = isPlainRecord(inner.item) ? inner.item : inner; // 解包 timeline 条目
  const itemType = typeof item.type === "string" ? item.type : ""; // 读取条目类型
  if (itemType === "tool_call" || itemType === "tool_use") { // 命中工具调用条目
    return { // 返回工具名与类别
      tool: {
        name: String(item.name ?? "mcp_tool"), // 工具名
        kind: String(item.kind ?? "").toLowerCase(), // 工具类别
      },
    }; // 结束返回
  } // 结束工具判定
  return {}; // 其他时间线事件无需特殊处理
} // 结束 extractTimelineSignal

  let agentHandle: AiPlannerAgentHandleLike | null = null; // 跟踪已创建的后台 PlannerAgent 句柄
  let archivePromise: Promise<void> | null = null; // 改动原因：保存单一共享归档 Promise（CR-P1-08）；业务背景：保证取消/超时/迟到 create/finally 全部等待同一次 archive() 真正完成后再清理临时 cwd；影响范围：runAiPlanJob
  let tempCwd: string | null = null; // 跟踪独立空临时 cwd 目录
  let tempCwdCleaned = false; // 保证临时 cwd 仅安全清理一次且绝不早于归档完成（CR-P1-08）
  let createInFlight = false; // 标记 agents.create 是否仍处于挂起中（用于处理迟到句柄归档，CR-P1-08）
  let jobTerminated = false; // 标记主流程是否已进入结束/取消/超时收尾阶段（CR-P1-08）
  let unsubAgentUpdate: (() => void) | null = null; // 权限/状态更新取消订阅函数
  let unsubTimeline: (() => void) | null = null; // 时间线取消订阅函数
  let hardTimeoutHandle: unknown = null; // 硬超时定时器句柄（兼容 Node Timeout 与假时钟句柄）
  let timedOut = false; // 标记是否因硬超时中止（严禁误标 cancelled）
  let onRunAbort: (() => void) | null = null; // 保存 abort 监听器引用以便 finally 精准解绑
  const denyConfirmTimeoutMs = deps.permissionDenyConfirmTimeoutMs ?? DEFAULT_PERMISSION_DENY_CONFIRM_TIMEOUT_MS; // 读取宿主确认等待窗口时长（CR-P1-09）
  const denyRetryDelayMs = Math.min(200, Math.max(10, Math.floor(denyConfirmTimeoutMs / 4))); // 改动原因：定义单帧投递失败后的有界短延时主动重投间隔（CR-P1-09）；业务背景：确保第 1、2 次 respondToPermission 抛错后无需空等下一帧宿主事件即可主动重投直至确认或 3 次熔断；影响范围：runAiPlanJob
  const denyConfirmTimers = new Map<string, ReturnType<typeof setTimeout>>(); // 跟踪每条 awaitingHostConfirmIds / pendingRetryDenyIds 的有界确认与重投计时器（CR-P1-09）

  const clearAllDenyConfirmTimers = (): void => { // 改动原因：集中清理所有待确认权限计时器防事件循环句柄泄漏（CR-P1-09）；业务背景：任务正常结束、取消、超时或熔断时均必须即时释放全部定时回调；影响范围：runAiPlanJob
    for (const timer of denyConfirmTimers.values()) { // 逐一销毁待确认计时器
      clearTimeout(timer); // 释放定时句柄
    } // 结束遍历
    denyConfirmTimers.clear(); // 清空计时器映射
  }; // 结束 clearAllDenyConfirmTimers

  const archiveAgentOnce = (): Promise<void> => { // 改动原因：幂等返回同一归档 Promise（CR-P1-08）；业务背景：防止第二次调用在首次 archive() 尚未完成时提前返回导致临时 cwd 过早删除；影响范围：runAiPlanJob
    if (!agentHandle) return Promise.resolve(); // 未创建句柄时直接返回已解决 Promise
    if (!archivePromise) { // 仅启动一次真实归档并复用同一 Promise
      const handleToArchive = agentHandle; // 锁定当前句柄引用
      archivePromise = (async () => { // 异步执行归档并吞除次生错误防阻断 cwd 回收
        try { // 调用宿主 archive() 中断并隐藏后台会话
          await handleToArchive.archive(); // 等待宿主归档真正完成
        } catch { // 归档失败不掩盖主流程清理
          // 忽略归档次生异常，确保继续回收临时目录
        } // 结束归档捕获
      })(); // 结束共享归档 Promise 构造
    } // 结束首次创建判定
    return archivePromise; // 返回同一归档 Promise 供所有路径共同等待
  }; // 结束 archiveAgentOnce

  const cleanupTempCwdOnce = async (): Promise<void> => { // 改动原因：抽取临时 cwd 单次安全回收助手（CR-P1-08）；业务背景：确保常规退出与迟到 create 归档收尾均在归档完成后彻底回收空目录；影响范围：runAiPlanJob
    if (!tempCwd || tempCwdCleaned) return; // 无目录或已清理直接返回
    tempCwdCleaned = true; // 先置位防重复删除
    try { // 递归强制删除临时目录
      await rmFn(tempCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); // 彻底回收目录
    } catch { // 忽略删除瞬态错误避免掩盖终态
      // 忽略
    } // 结束删除捕获
  }; // 结束 cleanupTempCwdOnce

  try { // 进入受控生命周期，确保任意异常路径均执行 finally 清理
    // 1. 首事件 <=1s：立即推送 validating 进度
    await emitProgress("validating", "正在校验可用 Provider 与只读规划隔离条件…"); // 首条 progress
    if (jobAbortController.signal.aborted) { // 检查早取消
      await safePush({ type: "cancelled", jobId: input.jobId, message: "规划任务已取消" }); // 推取消终态
      return; // 退出
    } // 结束取消检查

    // 1.5 改动原因：将硬超时截止时间、主动取消监听与权限拒绝熔断竞争器提前至首次宿主 RPC 等待之前安装（CR-P1-08 / CR-P1-09）；
    // 业务背景：覆盖 listAvailable / config.get / listModes / projects.list / listModels / snapshot / create / ready / run / hydrate 全链路，确保任意阶段挂起时取消与硬超时均在有界时间内达 finally 并零临时目录残留。
    let rejectTimeout!: (err: Error) => void; // 硬超时拒绝回调
    const timeoutPromise = new Promise<never>((_resolve, reject) => { // 构造硬超时竞争 Promise
      rejectTimeout = reject; // 捕获 reject
    }); // 结束 timeoutPromise
    void timeoutPromise.catch(() => { /* 吞除无竞态消费时的未捕获拒绝告警 */ }); // 防止 Node UnhandledRejection
    hardTimeoutHandle = setTimer(() => { // 提前注册全局硬超时定时器（覆盖全部初始化与运行期宿主等待，CR-P1-08）
      timedOut = true; // 置位硬超时标志（绝不走 cancelled 分支）
      void archiveAgentOnce(); // 若已创建句柄立即归档中断挂起操作
      rejectTimeout(new Error(`AI 规划超时（超过 ${Math.round(timeoutMs / 1000)}s 预算）`)); // 触发超时中断
    }, timeoutMs); // 结束硬超时定时器注册

    let rejectAbort!: (err: Error) => void; // 主动取消拒绝回调
    const abortPromise = new Promise<never>((_resolve, reject) => { // 构造取消竞争 Promise
      rejectAbort = reject; // 捕获 reject
    }); // 结束 abortPromise
    void abortPromise.catch(() => { /* 吞除无竞态消费时的未捕获拒绝告警 */ }); // 防止 Node UnhandledRejection
    onRunAbort = (): void => { // 提前绑定取消回调覆盖全部宿主 RPC 等待（CR-P1-08）
      void archiveAgentOnce(); // 若已创建句柄立即归档中断挂起操作
      rejectAbort(new Error("规划任务已取消")); // 触发取消竞争
    }; // 结束取消回调
    jobAbortController.signal.addEventListener("abort", onRunAbort, { once: true }); // 首次宿主 RPC 等待前即挂载取消监听

    let rejectDenyFailure!: (err: Error) => void; // 权限拒绝连续未确认超限熔断竞争器（CR-P1-09）
    const denyFailurePromise = new Promise<never>((_resolve, reject) => { // 构造熔断 Promise
      rejectDenyFailure = reject; // 捕获 reject
    }); // 结束 denyFailurePromise
    void denyFailurePromise.catch(() => { /* 吞除无竞态消费时的未捕获拒绝告警 */ }); // 防止 Node UnhandledRejection

    const raceWithGuards = <T>(promise: Promise<T>): Promise<T> => // 统一用硬超时、取消与权限熔断守卫包裹全部宿主等待（CR-P1-08）
      Promise.race([promise, timeoutPromise, abortPromise, denyFailurePromise]); // 任一守卫触发立即推进至 catch -> finally

    // 2. R-06：查询可用 Provider，0 可用立即拒绝（0 副作用）；严格读取真实 SDK 字段 provider / available（QA-P0-01）且受超时/取消保护（CR-P1-08）
    const availRes = await raceWithGuards(deps.paseo.providers.listAvailable()); // 受守卫保护读取宿主可用 Provider 列表
    const availableProviders = (availRes.providers ?? []).filter( // 改动原因：按 @getpaseo/protocol ProviderAvailabilitySchema 真实字段过滤（QA-P0-01）；业务背景：真实返回为 { provider, available } 而非 { id, enabled, status }；影响范围：runAiPlanJob 候选筛选
      (p) => p.available === true && typeof p.provider === "string" && p.provider.trim().length > 0, // 仅保留 available===true 且 provider 非空的真实可用 Provider
    ); // 结束过滤
    if (availableProviders.length === 0) { // 0 可用 Provider 立即拒绝（TC-MRA001-09）
      await safePush({ // 推失败终态
        type: "failed", // 失败类型
        jobId: input.jobId, // 任务 ID
        code: "no_available_provider", // 精确错误码
        message: "当前没有可用的 AI Provider，请先在 Paseo 设置中启用至少一个 Provider", // 中文提示
      }); // 结束推送
      return; // 零副作用退出
    } // 结束 0 Provider 检查

    const availableProviderIds = new Set(availableProviders.map((p) => p.provider.trim())); // 改动原因：改读真实字段 p.provider 建立可用集合（QA-P0-01）；业务背景：修复原 p.id 为 undefined 导致 Profile 与 listModes 全败问题；影响范围：runAiPlanJob
    const configRes = await raceWithGuards(deps.paseo.config.get().catch(() => ({ config: { agentProfiles: [] } }))); // 受超时与取消守卫读取宿主 Agent Profiles（CR-P1-08）
    const allProfiles = configRes.config?.agentProfiles ?? []; // 提取 Profiles 数组
    const profileById = new Map(allProfiles.map((p) => [p.id, p])); // 按 ID 建映射

    // 按优先级组装候选列表：按次覆写 -> 插件设置 -> 其他可用 Profile -> 各可用 Provider 默认
    const preferredProfileId = input.plannerProfileIdOverride ?? deps.settings.ai.plannerProfileId ?? null; // 解析首选 Profile ID
    const candidates: PlannerCandidate[] = []; // 候选列表
    const seenCandidateKey = new Set<string>(); // 候选去重键

    const pushCandidate = (c: PlannerCandidate): void => { // 去重入队候选
      const key = `${c.providerId}|${c.model ?? ""}|${c.profileId ?? ""}`; // 构造去重键
      if (!seenCandidateKey.has(key)) { // 未存在则入队
        seenCandidateKey.add(key); // 记录已见
        candidates.push(c); // 加入候选
      } // 结束去重
    }; // 结束 pushCandidate

    if (preferredProfileId) { // 检查首选 Profile 是否有效
      const preferred = profileById.get(preferredProfileId); // 查找 Profile
      if (!preferred || !availableProviderIds.has(preferred.provider)) { // 已删除或 Provider 不可用 -> profile_fallback
        await emitWarning( // 发出 R-06 回退告警
          "profile_fallback", // 精确告警码
          `首选规划 Profile "${preferredProfileId}" 已失效或对应 Provider 不可用，已自动回退到其他可用配置`, // 中文说明
        ); // 结束告警
      } else { // 首选 Profile 有效，置为第一顺位
        pushCandidate({ // 入队首选 Profile
          source: input.plannerProfileIdOverride ? "override_profile" : "settings_profile", // 标记来源
          profileId: preferred.id, // Profile ID
          providerId: preferred.provider, // Provider ID
          model: preferred.model ?? null, // 模型名
          preferredModeId: preferred.modeId ?? null, // 声明模式
          thinkingOptionId: preferred.thinkingOptionId ?? null, // 思考深度
          options: preferred.options ?? null, // Provider 选项
        }); // 结束入队
      } // 结束首选校验
    } // 结束首选处理

    for (const prof of allProfiles) { // 追加其余可用 Profile 作为备选
      if (!availableProviderIds.has(prof.provider)) continue; // 跳过不可用 Provider
      pushCandidate({ // 入队备选 Profile
        source: "other_profile", // 备选来源
        profileId: prof.id, // Profile ID
        providerId: prof.provider, // Provider ID
        model: prof.model ?? null, // 模型名
        preferredModeId: prof.modeId ?? null, // 声明模式
        thinkingOptionId: prof.thinkingOptionId ?? null, // 思考深度
        options: prof.options ?? null, // 选项
      }); // 结束入队
    } // 结束备选 Profile 遍历

    for (const prov of availableProviders) { // 追加全部可用 Provider 默认入口作为末级备选
      pushCandidate({ // 入队 Provider 默认候选
        source: "provider_default", // Provider 默认来源
        profileId: null, // 无 Profile ID
        providerId: prov.provider.trim(), // 改动原因：改读真实 SDK 字段 prov.provider（QA-P0-01）；业务背景：修复原 prov.id 为 undefined 导致 listModes(undefined) 失败并误报 readonly_isolation_unavailable；影响范围：runAiPlanJob
        model: null, // 默认模型（选中后由 resolvePlannerProviderSpec 补齐）
        preferredModeId: null, // 由只读门控自动择优
        thinkingOptionId: null, // 默认思考深度
        options: null, // 默认选项
      }); // 结束入队
    } // 结束可用 Provider 遍历

    // 3. 首 turn 前 Fail-Closed 只读验证门控（经 providers.listModes 强白名单校验）
    const modesCache = new Map<string, ReadonlyArray<ProviderModeDescriptor>>(); // 缓存同 Provider 的 listModes 响应避免重复 RPC
    const fetchModes = async (providerId: string): Promise<ReadonlyArray<ProviderModeDescriptor>> => { // 查询并缓存 Provider 模式列表（受超时与取消守卫保护，CR-P1-08）
      if (modesCache.has(providerId)) return modesCache.get(providerId)!; // 命中缓存直接返回
      const res = await raceWithGuards(deps.paseo.providers.listModes(providerId).catch(() => ({ modes: [] as ProviderModeDescriptor[] }))); // RPC 异常回退空列表，超时/取消立即外抛推进至 finally（CR-P1-08）
      const list = res.modes ?? []; // 提取数组
      modesCache.set(providerId, list); // 写入缓存
      return list; // 返回模式列表
    }; // 结束 fetchModes

    let selectedCandidate: PlannerCandidate | null = null; // 最终通过只读门控的候选
    let selectedModeId: string | null = null; // 最终通过白名单核验的 modeId
    let selectedModeClassification: ProviderModeClassification | null = null; // 最终模式安全分级
    let primaryCandidateRejectedForReadonly = false; // 记录首选候选是否因缺少只读模式被拒绝（用于决定是否发 readonly_profile_fallback）

    for (let idx = 0; idx < candidates.length; idx += 1) { // 按优先级逐一核验候选是否支持已验证只读模式
      const cand = candidates[idx]!; // 当前候选
      const modes = await fetchModes(cand.providerId); // 拉取该 Provider 真实支持的 modes

      // 优先检查候选 Profile 自身声明的模式是否既存在于 listModes 又通过白名单分类
      let chosenMode: { id: string; cls: ProviderModeClassification } | null = null; // 本候选最优安全模式
      if (cand.preferredModeId) { // 若 Profile 显式指定了 modeId
        const matched = modes.find((m) => m.id === cand.preferredModeId); // 核实该模式真实暴露
        if (matched) { // 存在时走白名单分类
          const cls = classifyProviderMode(cand.providerId, matched, deps.verifiedProviderModes); // 按可信 (providerId, modeId) 能力表校验（CR-P0-01）
          if (cls.verified) { // 通过白名单直接采用
            chosenMode = { id: matched.id, cls }; // 锁定模式
          } // 结束通过判定
        } // 结束存在判定
      } // 结束首选 mode 检查

      if (!chosenMode) { // 否则在该 Provider 暴露的所有 modes 中择优选取最高优先级已验证只读模式
        for (const m of modes) { // 遍历模式列表
          const cls = classifyProviderMode(cand.providerId, m, deps.verifiedProviderModes); // 逐项按可信 (providerId, modeId) 能力表校验（CR-P0-01）
          if (!cls.verified) continue; // 跳过被拒模式（含 full-access / auto / auto-review / 未知）
          if (!chosenMode || cls.priority > chosenMode.cls.priority) { // 择优取最高优先级
            chosenMode = { id: m.id, cls }; // 更新最优模式
          } // 结束择优
        } // 结束模式遍历
      } // 结束 Provider 级只读模式搜索

      if (chosenMode) { // 命中通过 Fail-Closed 门控的安全候选
        selectedCandidate = cand; // 锁定候选
        selectedModeId = chosenMode.id; // 锁定只读 modeId
        selectedModeClassification = chosenMode.cls; // 锁定安全分级
        break; // 结束搜索
      } else if (idx === 0) { // 首选候选无已验证只读模式（如 Codex auto-review）
        primaryCandidateRejectedForReadonly = true; // 标记发生了只读门控拒绝
      } // 结束候选判定
    } // 结束候选筛选

    if (!selectedCandidate || !selectedModeId || !selectedModeClassification) { // 全部候选均无法建立只读隔离 -> Fail-Closed 拒跑（0 Agent / 0 临时目录）
      await safePush({ // 推只读隔离不可用终态
        type: "failed", // 失败终态
        jobId: input.jobId, // 任务 ID
        code: "readonly_isolation_unavailable", // 精确错误码
        message: "所有可用 Provider/Profile 均未提供经验证的只读规划模式，已按 Fail-Closed 策略拒绝执行规划并保留您的输入", // 中文说明
      }); // 结束推送
      return; // 零副作用退出
    } // 结束 Fail-Closed 拒跑检查

    if (primaryCandidateRejectedForReadonly) { // 从不安全首选回退至另一已验证只读配置 -> 发 readonly_profile_fallback
      await emitWarning( // 推送只读回退告警
        "readonly_profile_fallback", // 精确告警码
        `首选配置未提供经验证的只读模式，已自动切换至 "${selectedCandidate.providerId}"（模式：${selectedModeId}）执行只读规划`, // 中文说明
      ); // 结束告警
    } // 结束回退告警

    // 4. 构造 <=24KB 有界轻量仓库索引
    await emitProgress("indexing", "正在构造轻量仓库与服务目录索引…"); // 推送索引阶段进度
    const projectsRes = (await raceWithGuards( // 改动原因：将 projects.list 纳入全局超时/取消守卫（CR-P1-08）；业务背景：避免项目列举挂起阻塞取消与超时；影响范围：runAiPlanJob
      Promise.resolve(deps.paseo.projects?.list?.()).catch(() => ({ projects: [] as readonly ProjectBrowserProjectEntry[] })), // 安全读取已注册项目
    )) ?? { // 兜底空结构
      projects: [] as readonly ProjectBrowserProjectEntry[], // 兜底空数组
    }; // 结束项目列表读取
    const repoIndex = buildBoundedRepoIndex({ // 生成严格 <=24KB 轻量索引
      projects: projectsRes.projects, // 项目列表
      repoSets: deps.settings.repositorySets, // 仓库组列表（对齐 MultiRepoSettings.repositorySets）
      localScanDirs: deps.settings.ai.localScanDirs, // 本地扫描目录
      serviceCatalog: deps.settings.ai.serviceCatalog, // 服务目录
      plannerInstructions: deps.settings.ai.plannerInstructions, // 自定义规划指令
    }); // 结束索引构造

    if (repoIndex.truncated) { // 超出 24KB 触发截断时推送告警
      await emitWarning( // 推送截断告警
        "index_truncated", // 精确告警码
        `环境项目与服务目录较多，规划索引已按 24KB 预算自动截断（当前 ${repoIndex.bytes} B）`, // 中文说明
      ); // 结束告警
    } // 结束截断告警

    if (jobAbortController.signal.aborted) { // 创建临时目录与 Agent 前再次检查取消
      await safePush({ type: "cancelled", jobId: input.jobId, message: "规划任务已取消" }); // 推取消终态
      return; // 零残留退出
    } // 结束早取消检查

    // 5. 先在建临时目录前完成 provider/model 宿主 RPC 解析（受超时/取消守卫覆盖），避免 listModels/snapshot 挂起时残留临时目录（CR-P1-08）
    await emitProgress("spawning_planner", "正在启动后台只读 PlannerAgent…"); // 推送启动阶段进度
    const usedProviderSpec = await raceWithGuards( // 改动原因：将 resolvePlannerProviderSpec 移至 mkdtemp 之前并用全局超时/取消竞态包裹（CR-P1-08）；业务背景：当 listModels 或 snapshot 挂起时立即响应取消/硬超时且零临时目录创建；影响范围：runAiPlanJob
      resolvePlannerProviderSpec( // 按真实 SDK 要求补齐 "provider/model" 标识
        deps.paseo, // 宿主 Paseo API
        selectedCandidate.providerId, // 选定的安全 Provider ID
        selectedCandidate.model, // 可选显式模型名
      ), // 结束解析调用
    ); // 结束受守卫保护的 provider/model 解析

    if (timedOut || jobAbortController.signal.aborted) { // 创建临时目录前再次核验取消与超时状态（CR-P1-08）
      throw new Error(timedOut ? `AI 规划超时（超过 ${Math.round(timeoutMs / 1000)}s 预算）` : "规划任务已取消"); // 转入统一 catch/finally
    } // 结束建目录前复核

    // 5.5 创建独立空临时 cwd 并二次核实空目录隔离
    try { // 分配空临时目录作为 Planner cwd
      tempCwd = await mkdtempFn(path.join(os.tmpdir(), "paseo-mra-planner-")); // 创建唯一临时目录
      const entries = await fs.readdir(tempCwd); // 核实目录确实为空
      if (entries.length > 0) { // 非空则按 Fail-Closed 拒绝
        throw new Error("临时工作目录非空，无法建立本地只读隔离"); // 抛错转入 Fail-Closed
      } // 结束空目录核验
    } catch (err) { // 本地空目录隔离失败 -> Fail-Closed 拒绝（0 Agent 创建）
      await safePush({ // 推失败终态
        type: "failed", // 失败类型
        jobId: input.jobId, // 任务 ID
        code: "readonly_isolation_unavailable", // 精确错误码
        message: sanitizeSecrets(`无法建立 Planner 空目录隔离: ${err instanceof Error ? err.message : String(err)}`), // 脱敏原因
      }); // 结束推送
      return; // 转入 finally 清理
    } // 结束空目录隔离

    // 6. 创建后台 PlannerAgent（严禁传 outputSchema 与 toolPolicy，通过 metadata 驱动 agent-bridge Fail-Closed 剥离外部写 MCP）
    const createPayload: PaseoAgentCreateOptions = { // 改动原因：采用真实 PaseoAgentCreateOptions 强类型约束载荷（QA-P0-01）；业务背景：编译期校验 agents.create 全字段且绝不含 outputSchema/toolPolicy；影响范围：runAiPlanJob
      background: true, // 强制后台会话隐藏于侧边栏与通知
      cwd: tempCwd, // 绑定空临时目录隔绝本地业务仓写入
      title: `AI 规划 (${input.jobId})`, // 内部审计标题
      config: { // 会话配置（明确省略 toolPolicy）
        provider: usedProviderSpec, // 选定的安全 Provider/Model
        modeId: selectedModeId, // 经 providers.listModes 白名单核验的只读 modeId
        ...(selectedCandidate.thinkingOptionId ? { thinkingOptionId: selectedCandidate.thinkingOptionId } : {}), // 透传思考深度
        ...(selectedCandidate.options ? { options: selectedCandidate.options } : {}), // 透传 Provider 选项
        systemPrompt: buildPlannerSystemPrompt(), // 注入强只读与 JSON 契约系统提示词
      }, // 结束 config
      labels: { // 写入角色与任务标签
        "paseo.multi-repo.role": "ai-planner", // 角色标签
        "paseo.multi-repo.job-id": input.jobId, // 任务追踪标签
      }, // 结束 labels
      metadata: { // 向 agent.open.before 传递 Fail-Closed MCP 过滤上下文
        multiRepoRole: "ai-planner", // 触发 agent-bridge Planner 隔离分支
        multiRepoJobId: input.jobId, // 任务 ID
        multiRepoPlannerProviderId: selectedCandidate.providerId, // 改动原因：透传选定的 Provider ID 供 agent-bridge 复核强制权限能力（CR-P0-01）；业务背景：杜绝仅凭裸布尔标记放行混合写 MCP；影响范围：runAiPlanJob / createAgentOpenBeforeHandler
        multiRepoPlannerModeId: selectedModeId, // 改动原因：透传选定的 modeId 供 agent-bridge 复核强制权限能力（CR-P0-01）；业务背景：与 providerId 联合校验；影响范围：runAiPlanJob / createAgentOpenBeforeHandler
        multiRepoReadonlyMcpServers: [...deps.settings.ai.readonlyMcpServers], // 白名单候选列表
        multiRepoEnforcedPermissionGate: selectedModeClassification.enforcesPermissionGate, // 条件 (a)：仅当可信能力表明确证实强制权限拦截时才为 true（CR-P0-01）
        multiRepoVerifiedReadonlyMcpServers: [...(deps.verifiedReadonlyMcpServers ?? [])], // 条件 (b)：测试 DI 兜底列表（生产由 agent-bridge 实例级探针权威覆盖，CR-P1-07）
      }, // 结束 metadata
    }; // 结束 createPayload

    if (timedOut || jobAbortController.signal.aborted) { // 若在创建 Agent 前已触发超时或取消，零会话泄漏退出进入 finally 回收 tempCwd（CR-P1-08）
      throw new Error(timedOut ? `AI 规划超时（超过 ${Math.round(timeoutMs / 1000)}s 预算）` : "规划任务已取消"); // 转入统一 catch/finally
    } // 结束创建前复核

    // 创建后台 PlannerAgent 并以超时/取消竞态保护；若 create 在取消/超时之后才迟到返回，仍归档该句柄并待归档完成后清理临时 cwd（CR-P1-08）
    createInFlight = true; // 标记 create 进入挂起态
    const createPromise = deps.paseo.agents.create(createPayload); // 发起后台 Planner 创建
    void createPromise.then( // 挂载迟到归档与延迟 cwd 回收守卫（绝不阻塞主流程终态推送）
      async (created) => { // create 最终成功返回句柄
        createInFlight = false; // 结束挂起态
        if (!agentHandle) { // 若尚未登记句柄则写入
          agentHandle = created; // 登记已创建句柄
        } // 结束句柄登记
        if (jobTerminated || timedOut || jobAbortController.signal.aborted) { // 若在取消或超时后迟到返回
          await archiveAgentOnce(); // 归档迟到句柄并等待同一共享归档 Promise 完成
          await cleanupTempCwdOnce(); // 严格在归档完成后再回收临时 cwd
        } // 结束迟到清理分支
      },
      async () => { // create 迟到拒绝时无句柄可归档
        createInFlight = false; // 结束挂起态
        if (jobTerminated || timedOut || jobAbortController.signal.aborted) { // 若主流程已结束则补清临时 cwd
          await cleanupTempCwdOnce(); // 回收临时 cwd
        } // 结束迟到失败清理
      },
    ); // 结束迟到守卫

    agentHandle = await Promise.race([createPromise, timeoutPromise, abortPromise]); // 受超时与取消保护地等待 Planner 创建完成
    createInFlight = false; // 确认 create 已在主流程内完成

    // 7. 首 turn 前挂载权限全 deny 监听（拆分为发送中/待重投/待宿主确认/宿主已确认四集合与主动短延时重投+终态前确认栅栏，CR-P1-09）与 timeline 流观测（受超时/取消保护等待 sub.ready，CR-P1-08）
    const inFlightDenyIds = new Set<string>(); // 改动原因：记录正在异步投递 respondToPermission 的请求 ID（CR-P1-09）；业务背景：发送 Promise resolve 仅代表已发包，绝不直接记为已确认拒绝；影响范围：runAiPlanJob
    const pendingRetryDenyIds = new Set<string>(); // 改动原因：记录第 1/2 次投递抛错后已排队等待短延时主动重投的请求 ID（CR-P1-09）；业务背景：单帧权限请求失败且无后续重复帧时自动按定时器重投，并在等待终态放行时纳入未确认集合；影响范围：runAiPlanJob
    const awaitingHostConfirmIds = new Set<string>(); // 改动原因：新增已发送待宿主真实消解确认集合（CR-P1-09）；业务背景：应对 SDK 仅发送语义及 suppressSendErrors 静默返回，启动有界窗口待宿主 upsert 消失或 resolved 事件确认；影响范围：runAiPlanJob
    const confirmedDeniedIds = new Set<string>(); // 改动原因：仅记录经宿主真实确认已从 pendingPermissions 消失或收到 resolved 事件的请求 ID（CR-P1-09）；业务背景：确保权限拒绝告警与去重严格绑定宿主事实；影响范围：runAiPlanJob
    const denyAttemptCounts = new Map<string, number>(); // 记录每个 requestId 的累计 deny 尝试次数（总上限 MAX_PERMISSION_DENY_ATTEMPTS=3）
    const denyToolTitles = new Map<string, string>(); // 缓存每个 requestId 对应的脱敏工具名用于确认告警与熔断提示
    const denySettledWaiters = new Set<() => void>(); // 改动原因：维护发布 plan_ready 前等待所有未确认权限拒绝收敛的事件唤醒集合（CR-P1-09）；业务背景：零轮询阻塞成功终态直至全部在途/待重投/待确认拒绝均获宿主确认或触发熔断；影响范围：runAiPlanJob

    const hasUnconfirmedPermissionDenies = (): boolean => // 判断是否存在尚未获宿主确认消解的权限拒绝请求（CR-P1-09）
      inFlightDenyIds.size > 0 || awaitingHostConfirmIds.size > 0 || pendingRetryDenyIds.size > 0; // 三类未确认态任一非空均禁止抢发 plan_ready

    const notifyIfAllDeniesSettled = (): void => { // 当全部未确认权限拒绝清零时立即唤醒终态等待栅栏（CR-P1-09）
      if (!hasUnconfirmedPermissionDenies() && denySettledWaiters.size > 0) { // 仅当三集合全部清零时唤醒
        for (const resolve of denySettledWaiters) { // 遍历并通知所有等待者
          resolve(); // 释放等待 Promise
        } // 结束唤醒遍历
        denySettledWaiters.clear(); // 清空已唤醒回调集合
      } // 结束清零判定
    }; // 结束 notifyIfAllDeniesSettled

    const waitForUnconfirmedPermissionDenies = async (): Promise<void> => { // 改动原因：新增发布 plan_ready 前的权限拒绝确认栅栏（CR-P1-09）；业务背景：turn 提前返回合法 JSON 时，严禁在权限拒绝尚未获宿主确认前归档、抢发 plan_ready 或在 finally 清掉重投/确认计时器；影响范围：runAiPlanJob
      while (hasUnconfirmedPermissionDenies()) { // 持续等待直至所有未确认权限拒绝均获宿主确认（覆盖等待期间新到达的权限帧）
        let onSettled!: () => void; // 持有单次等待回调以便 finally 精准解绑
        const settledPromise = new Promise<void>((resolve) => { // 构造事件驱动等待 Promise（零轮询）
          onSettled = resolve; // 记录回调引用
          denySettledWaiters.add(resolve); // 登记等待回调
        }); // 结束等待 Promise 构造
        try { // 受硬超时、主动取消与 3 次未确认熔断保护地等待收敛
          await Promise.race([settledPromise, timeoutPromise, abortPromise, denyFailurePromise]); // 任意终止条件或全部确认立即推进
        } finally { // 无论正常收敛还是熔断退出均移除当前等待回调防泄漏
          denySettledWaiters.delete(onSettled); // 解绑回调
        } // 结束清理
      } // 结束未确认权限收敛循环
    }; // 结束 waitForUnconfirmedPermissionDenies

    const clearDenyConfirmTimer = (reqId: string): void => { // 释放单条待确认/待重投权限的计时器（CR-P1-09）
      const timer = denyConfirmTimers.get(reqId); // 查找计时器
      if (timer !== undefined) { // 存在则清理
        clearTimeout(timer); // 销毁句柄
        denyConfirmTimers.delete(reqId); // 移除登记
      } // 结束清理
    }; // 结束 clearDenyConfirmTimer

    const confirmPermissionDenied = (reqId: string): void => { // 仅当宿主确认该权限已消解时才转入 confirmedDeniedIds 并推送拒绝告警（CR-P1-09）
      if (!reqId || confirmedDeniedIds.has(reqId)) return; // 幂等防重入
      clearDenyConfirmTimer(reqId); // 取消待确认或待重投计时器
      inFlightDenyIds.delete(reqId); // 移出发送中集合
      pendingRetryDenyIds.delete(reqId); // 移出待重投集合（CR-P1-09）
      awaitingHostConfirmIds.delete(reqId); // 移出待宿主确认集合
      confirmedDeniedIds.add(reqId); // 永久标记为宿主已确认拒绝
      const toolTitle = denyToolTitles.get(reqId) ?? "unknown_tool"; // 读取脱敏工具名
      void emitWarning("permission_denied", `已自动拒绝 PlannerAgent 的权限请求: ${toolTitle}`); // 宿主真实确认后才发出拒绝告警
      notifyIfAllDeniesSettled(); // 若全部未确认拒绝已清零则唤醒终态等待栅栏（CR-P1-09）
    }; // 结束 confirmPermissionDenied

    const abortPlannerOnDenyExhausted = (reqId: string, attempt: number, reason: string): void => { // 达到 3 次重投仍未获宿主确认时立即中止并归档 Planner（CR-P1-09）
      if (jobTerminated || timedOut || jobAbortController.signal.aborted || confirmedDeniedIds.has(reqId)) return; // 已终止或已确认则忽略
      clearAllDenyConfirmTimers(); // 清理所有在途待确认与待重投计时器
      pendingRetryDenyIds.clear(); // 清空待重投集合
      void archiveAgentOnce(); // 立即归档 Planner 会话阻断权限悬空
      const toolTitle = denyToolTitles.get(reqId) ?? "unknown_tool"; // 读取脱敏工具名
      rejectDenyFailure(new Error(`拒绝 PlannerAgent 权限请求未获宿主确认 (${attempt} 次, ${toolTitle}): ${sanitizeSecrets(reason)}`)); // 触发主流程进入 failed(planner_error)
    }; // 结束 abortPlannerOnDenyExhausted

    const denyPermissionWithRetry = (reqId: string, rawToolTitle: unknown): void => { // 按发送中/待重投/待宿主确认/宿主已确认四态执行有界重投全量 deny（CR-P1-09）
      if (!reqId || confirmedDeniedIds.has(reqId) || inFlightDenyIds.has(reqId) || awaitingHostConfirmIds.has(reqId)) return; // 已确认、发送中或待确认窗口内跳过重复发包
      if (!agentHandle || jobTerminated || timedOut || jobAbortController.signal.aborted) return; // 任务已终止不再投递
      if (pendingRetryDenyIds.has(reqId)) { // 若该请求已在等待短延时重投且提前收到新帧，取消退避定时器并立即执行下一次重投（CR-P1-09）
        clearDenyConfirmTimer(reqId); // 取消排队中的退避重投定时器
        pendingRetryDenyIds.delete(reqId); // 移出待重投态准备立即重发
      } // 结束提前重投衔接
      const attempt = (denyAttemptCounts.get(reqId) ?? 0) + 1; // 累加累计尝试次数
      if (attempt > MAX_PERMISSION_DENY_ATTEMPTS) { // 防御性兜底：超过总上限立即熔断
        abortPlannerOnDenyExhausted(reqId, MAX_PERMISSION_DENY_ATTEMPTS, "已达到最大重试次数"); // 中止并归档
        return; // 结束
      } // 结束上限兜底
      denyAttemptCounts.set(reqId, attempt); // 回写计数
      const toolTitle = sanitizeSecrets(String(rawToolTitle ?? "unknown_tool")); // 提取脱敏工具名
      denyToolTitles.set(reqId, toolTitle); // 缓存工具名
      inFlightDenyIds.add(reqId); // 进入发送中态（绝不记为 confirmed）
      void agentHandle
        .respondToPermission({ // 发送 deny 响应
          requestId: reqId, // 权限请求 ID
          response: { behavior: "deny", message: "PlannerAgent 处于严格只读模式，禁止所有写操作与提权请求" }, // 拒绝理由
        })
        .then(() => { // respondToPermission resolve 仅代表发送完成，转入 awaitingHostConfirmIds 并启动有界宿主确认计时器（CR-P1-09）
          inFlightDenyIds.delete(reqId); // 移出发送中集合
          if (confirmedDeniedIds.has(reqId) || jobTerminated || timedOut || jobAbortController.signal.aborted) { // 若在发包期间宿主已抢先确认消解或任务已终止则无需再等
            notifyIfAllDeniesSettled(); // 通知可能挂起的终态栅栏
            return; // 结束
          } // 结束抢先确认判断
          awaitingHostConfirmIds.add(reqId); // 转入待宿主确认态，等待后续 upsert 消失或 permission_resolved 确认
          clearDenyConfirmTimer(reqId); // 防御性清理旧计时器
          const confirmTimer = setTimeout(() => { // 有界确认窗口到期仍未获宿主确认（覆盖 suppressSendErrors 静默返回或 upsert 持续残留，CR-P1-09）
            denyConfirmTimers.delete(reqId); // 移除已触发计时器
            if (!awaitingHostConfirmIds.has(reqId) || confirmedDeniedIds.has(reqId)) return; // 已被确认则忽略
            awaitingHostConfirmIds.delete(reqId); // 释放待确认态以执行重投或熔断
            if (jobTerminated || timedOut || jobAbortController.signal.aborted) return; // 任务已结束忽略
            if (attempt >= MAX_PERMISSION_DENY_ATTEMPTS) { // 累计 3 次重投仍未获宿主确认 -> 立即中止并归档 Planner
              abortPlannerOnDenyExhausted(reqId, attempt, `宿主在 ${denyConfirmTimeoutMs}ms 确认窗口内未消解待审批权限`); // 触发 Fail-Closed 熔断
            } else { // 未达上限时自动发起下一次有界重投
              denyPermissionWithRetry(reqId, toolTitle); // 重投 deny 响应
            } // 结束窗口超时分流
          }, denyConfirmTimeoutMs); // 结束确认窗口定时
          denyConfirmTimers.set(reqId, confirmTimer); // 登记计时器供确认或 finally 清理
        })
        .catch((err) => { // 改动原因：第 1/2 次发送抛错立即调度短延时主动重投定时器而非空等下一帧宿主事件；达 3 次上限立即 Fail-Closed 熔断归档（CR-P1-09）；业务背景：修复单帧权限请求首次 RPC 抛错且无后续重复帧时权限长期悬空漏洞；影响范围：runAiPlanJob
          inFlightDenyIds.delete(reqId); // 释放发送中锁
          if (confirmedDeniedIds.has(reqId) || jobTerminated || timedOut || jobAbortController.signal.aborted) { // 任务已结束或已确认忽略瞬态异常
            notifyIfAllDeniesSettled(); // 通知可能挂起的终态栅栏
            return; // 结束
          } // 结束终止/已确认判定
          const reason = err instanceof Error ? err.message : String(err); // 提取错误原因
          if (attempt >= MAX_PERMISSION_DENY_ATTEMPTS) { // 达到总次数上限立即中止并归档
            abortPlannerOnDenyExhausted(reqId, attempt, reason); // 触发 Fail-Closed 熔断
            return; // 结束
          } // 结束超限熔断
          pendingRetryDenyIds.add(reqId); // 登记为待短延时主动重投态，阻止抢发 plan_ready
          clearDenyConfirmTimer(reqId); // 防御性清理旧计时器
          const retryTimer = setTimeout(() => { // 调度短延时有界重投，不依赖后续重复 upsert 帧（CR-P1-09）
            denyConfirmTimers.delete(reqId); // 移除已触发计时器
            if (!pendingRetryDenyIds.has(reqId) || confirmedDeniedIds.has(reqId)) return; // 已被确认或已被提前重投则忽略
            pendingRetryDenyIds.delete(reqId); // 移出待重投态
            if (jobTerminated || timedOut || jobAbortController.signal.aborted) return; // 任务已终止则跳过
            denyPermissionWithRetry(reqId, toolTitle); // 主动发起下一次有界重投
          }, denyRetryDelayMs); // 结束短延时重投定时
          denyConfirmTimers.set(reqId, retryTimer); // 统一纳入 denyConfirmTimers 供确认或 finally 销毁
        }); // 结束 deny 响应处理
    }; // 结束 denyPermissionWithRetry

    unsubAgentUpdate = agentHandle.subscribe((update) => { // 监听宿主状态更新：先对已发/待重投 deny 执行宿主消解确认，再对残留待审批请求触发有界拒绝（CR-P1-09）
      const state = extractAgentUpdatePermissionState(update); // 提取权威 pendingPermissions 快照与显式 resolved ID
      for (const resolvedId of state.resolvedIds) { // 1. 处理显式 permission_resolved/handled 确认
        if (awaitingHostConfirmIds.has(resolvedId) || inFlightDenyIds.has(resolvedId) || pendingRetryDenyIds.has(resolvedId)) { // 命中本任务发起的任意未确认态 deny（CR-P1-09）
          confirmPermissionDenied(resolvedId); // 推进至 confirmedDeniedIds
        } // 结束命中判断
      } // 结束显式确认遍历
      if (state.hasAuthoritativePendingList) { // 2. 真实 SDK upsert 携带权威 pendingPermissions 列表：凡已不在列表中的未确认 ID 均视为宿主已真实消解
        const activePendingIds = new Set(state.pending.map((req) => req.id)); // 构造当前宿主仍挂起的权限 ID 集合
        for (const pendingConfirmId of [...awaitingHostConfirmIds, ...inFlightDenyIds, ...pendingRetryDenyIds]) { // 扫描所有待确认、发送中与待重投 ID（CR-P1-09）
          if (!activePendingIds.has(pendingConfirmId)) { // 宿主权威列表已不再包含该 ID -> 确认为宿主已消解
            confirmPermissionDenied(pendingConfirmId); // 转入 confirmedDeniedIds 并释放计时器
          } // 结束消失判定
        } // 结束待确认集合扫描
      } // 结束权威快照确认
      for (const req of state.pending) { // 3. 对当前仍挂起的待审批权限请求触发四态有界拒绝
        denyPermissionWithRetry(req.id, req.title); // 发送、提前重投或等待确认窗口
      } // 结束待审批遍历
    }); // 结束权限监听

    const timelineSub = agentHandle.timeline.subscribe((ev) => { // 实时观测工具调用进度、权限流事件与权限消解确认（无类型逃逸，CR-P1-09）
      const sig = extractTimelineSignal(ev); // 解析流事件信号
      if (sig.permissionResolvedId) { // 宿主时间线推送 permission_resolved/handled 确认事件
        if (awaitingHostConfirmIds.has(sig.permissionResolvedId) || inFlightDenyIds.has(sig.permissionResolvedId) || pendingRetryDenyIds.has(sig.permissionResolvedId)) { // 命中任意未确认态请求（CR-P1-09）
          confirmPermissionDenied(sig.permissionResolvedId); // 推进至 confirmedDeniedIds
        } // 结束命中判断
        return; // 结束消解事件处理
      } // 结束消解分支
      if (sig.permission) { // 真实 agent_stream 携带 permission_requested，同步走三态有界拒绝
        denyPermissionWithRetry(sig.permission.id, sig.permission.title); // 投递 deny
        return; // 结束权限流事件处理
      } // 结束权限分支
      if (sig.tool) { // 检测到工具调用
        const toolName = sanitizeSecrets(sig.tool.name); // 脱敏工具名
        if (sig.tool.kind === "write" || sig.tool.kind === "edit" || sig.tool.kind === "execute") { // 观测到写能力工具调用立即告警
          void emitWarning("write_tool_observed", `观测到只读规划期写工具尝试: ${toolName}`); // 推送告警
        } else { // 只读工具调用推送 mcp_reading 阶段进度
          void emitProgress("mcp_reading", `正在通过只读工具读取需求上下文 (${toolName})…`); // 推送读取进度
        } // 结束工具类别分支
      } // 结束工具调用判定
    }); // 结束 timeline 订阅
    unsubTimeline = timelineSub; // 保存取消函数
    if (timelineSub.ready) { // 受超时、取消与权限拒绝失败保护地等待时间线订阅握手就绪（CR-P1-08）
      await Promise.race([timelineSub.ready, timeoutPromise, abortPromise, denyFailurePromise]); // 防止 ready 永不 resolve 导致任务挂死
    } // 结束就绪等待

    const runTurnWithGuards = async (promptText: string): Promise<string> => { // 受超时、取消与权限拒绝失败保护的单轮执行器
      const runResult = await Promise.race([ // 竞争执行 turn / 硬超时 / 主动取消 / 权限拒绝超限失败
        agentHandle!.run(promptText, { timeoutMs }), // 发起模型 turn
        timeoutPromise, // 硬超时竞争
        abortPromise, // 取消竞争
        denyFailurePromise, // 权限拒绝超限中止竞争
      ]); // 结束竞争
      if (runResult.lastMessage && runResult.lastMessage.trim()) { // 优先读 WaitForFinishResult.lastMessage
        return runResult.lastMessage; // 返回末尾文本
      } // 结束主路径
      // 缺省回退 timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })（U1 实证）
      const tail = await Promise.race([ // 末尾拉取同样受超时/取消保护
        agentHandle!.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true }), // 拉取末尾整轮记录
        timeoutPromise, // 硬超时竞争
        abortPromise, // 取消竞争
        denyFailurePromise, // 权限拒绝超限竞争
      ]); // 结束拉取竞争
      return extractLastAssistantTextFromTimeline(tail.entries); // 提取末尾助手文本
    }; // 结束 runTurnWithGuards

    // 9. 执行首轮规划 + 双轨 JSON 提取 + 最多 1 次结构修复
    await emitProgress("planning", "PlannerAgent 正在分析需求并生成工作区方案…"); // 推送规划中进度
    const firstPrompt = buildPlannerUserPrompt(input.requirementText, repoIndex.text); // 构造首轮脱敏 Prompt
    const firstRawOutput = await runTurnWithGuards(firstPrompt); // 执行第 1 轮规划

    await emitProgress("parsing", "正在解析并校验规划方案结构…"); // 推送解析阶段进度
    let extracted = extractPlanJson(firstRawOutput); // 执行双轨 JSON 提取与 Schema 校验

    if (!extracted.ok) { // 首轮解析失败 -> 严格最多 1 次结构修复（TC-MRA001-06/07）
      await emitProgress("repairing", "规划输出格式不符合契约，正在执行第 1 次结构修复…"); // 推送修复阶段进度
      const repairedOutput = await runTurnWithGuards(buildRepairPrompt(extracted.error)); // 执行唯一一次修复 turn
      extracted = extractPlanJson(repairedOutput); // 二次双轨解析校验
    } // 结束 1 次修复

    if (!extracted.ok) { // 修复后仍非法 -> failed(invalid_plan_output)
      await safePush({ // 推格式无效失败终态
        type: "failed", // 失败类型
        jobId: input.jobId, // 任务 ID
        code: "invalid_plan_output", // 精确错误码
        message: sanitizeSecrets(`规划结果未能通过结构校验: ${extracted.error}`), // 脱敏说明
      }); // 结束推送
      return; // 转入 finally 清理
    } // 结束解析失败拦截

    // 10. 改动原因：归档 Planner 与发布 plan_ready 前必须先等待全部未确认权限拒绝收敛（CR-P1-09）；业务背景：防止 turn 提前返回合法 JSON 时在未获宿主确认前抢发 plan_ready 并于 finally 清掉确认/重投计时器；影响范围：runAiPlanJob
    await waitForUnconfirmedPermissionDenies(); // 等待全部在途/待重投/待确认权限拒绝获宿主确认，否则由有界熔断中止并归档
    await archiveAgentOnce(); // 全部权限拒绝收敛后立即释放后台 Planner 资源
    await emitProgress("hydrating", "正在核验本地与远端仓库状态及分支冲突…"); // 推送水合阶段进度

    const normalizedPlan = normalizePlannerOutput(extracted.data, input.requirementText); // 归一化为标准 WorkspacePlan
    const hydrateFn = deps.hydratePlanFn // 优先使用注入水合函数，否则调用真实 hydrateWorkspacePlan
      ?? ((plan: WorkspacePlan, autoCreate: boolean) =>
        hydrateWorkspacePlan(plan, autoCreate, {
          paseo: deps.paseo, // 透传项目列表接口
          settings: deps.settings, // 透传插件设置
          signal: jobAbortController.signal, // 透传取消信号
          ...deps.hydratorDeps, // 透传可选 DI 覆写
        })); // 结束默认水合构造

    const { plan: hydratedPlan, gate } = await Promise.race([ // 水合同样受超时、取消与迟到权限拒绝熔断保护（CR-P1-09）
      hydrateFn(normalizedPlan, input.autoCreate), // 执行确定性水合
      timeoutPromise, // 硬超时竞争
      abortPromise, // 取消竞争
      denyFailurePromise, // 权限拒绝熔断竞争
    ]); // 结束水合竞争

    if (hasUnconfirmedPermissionDenies()) { // 发布成功终态前二次复核，确保零未确认权限拒绝才允许推送 plan_ready（CR-P1-09）
      await waitForUnconfirmedPermissionDenies(); // 阻塞直至迟到权限拒绝全部确认清零或熔断中止
    } // 结束发布前权限确认栅栏

    await safePush({ // 推送唯一成功终态 plan_ready
      type: "plan_ready", // 成功终态类型
      jobId: input.jobId, // 任务 ID
      plan: hydratedPlan, // 权威水合方案
      gate, // 权威门控裁定
      usedProvider: usedProviderSpec, // 实际执行的 Provider/Model
      usedModeId: selectedModeId, // 实际生效的只读 modeId
    }); // 结束终态推送
  } catch (err) { // 统一处理超时、取消与运行期错误，严禁将硬超时误判为 cancelled
    if (timedOut) { // 硬超时独立归类 failed(timeout)（TC-MRA001-07）
      await safePush({ // 推超时终态
        type: "failed", // 失败类型
        jobId: input.jobId, // 任务 ID
        code: "timeout", // 精确超时码
        message: sanitizeSecrets(err instanceof Error ? err.message : "AI 规划执行超时"), // 脱敏提示
      }); // 结束推送
    } else if (jobAbortController.signal.aborted) { // 主动取消或断连归类 cancelled（TC-MRA001-08）
      await safePush({ // 推取消终态
        type: "cancelled", // 取消类型
        jobId: input.jobId, // 任务 ID
        message: "规划任务已取消", // 中文提示
      }); // 结束推送
    } else { // 其他 Planner 运行异常归类 planner_error
      await safePush({ // 推错误终态
        type: "failed", // 失败类型
        jobId: input.jobId, // 任务 ID
        code: "planner_error", // 错误码
        message: sanitizeSecrets(`规划执行失败: ${err instanceof Error ? err.message : String(err)}`), // 脱敏说明
      }); // 结束推送
    } // 结束异常分流
  } finally { // 无条件清理：清定时器、释放待确认权限计时器、解监听、等待同一归档 Promise 完成后回收临时目录、注销活跃任务（CR-P1-08 / CR-P1-09）
    jobTerminated = true; // 锁定任务已结束标志供迟到 create 守卫识别
    clearAllDenyConfirmTimers(); // 清理所有未决权限确认计时器防止句柄泄漏（CR-P1-09）
    if (hardTimeoutHandle !== null) { // 清理硬超时定时器
      clearTimer(hardTimeoutHandle); // 销毁定时器
      hardTimeoutHandle = null; // 置空引用
    } // 结束定时器清理
    context.signal.removeEventListener("abort", onExternalAbort); // 解除外部中止监听
    if (onRunAbort) { // 解除内部运行取消监听防止闭包泄漏
      jobAbortController.signal.removeEventListener("abort", onRunAbort); // 移除监听器
      onRunAbort = null; // 置空引用
    } // 结束内部监听清理
    try { // 解除权限订阅
      unsubAgentUpdate?.(); // 释放监听
    } catch { // 忽略清理期异常
      // 忽略
    } // 结束权限解绑
    try { // 解除时间线订阅
      unsubTimeline?.(); // 释放监听
    } catch { // 忽略清理期异常
      // 忽略
    } // 结束时间线解绑
    if (!createInFlight) { // 常规路径：若 create 已结算（或未发起），等待同一共享归档 Promise 完成后再回收临时 cwd（CR-P1-08）
      await archiveAgentOnce(); // 保证已创建的 PlannerAgent 必归档且等待同一归档完成
      await cleanupTempCwdOnce(); // 严格在归档完成后回收空临时 cwd
    } // 若 create 仍在途挂起，由 createPromise 的迟到守卫在句柄返回并完成同一归档 Promise 后自动回收 tempCwd
    deps.registry?.finish(input.jobId); // 从注册表移除已结束任务
  } // 结束 finally 清理
} // 结束 runAiPlanJob
