// 引入 Paseo 插件 RPC 契约与附件源定义工具（零 Node 依赖，供客户端与服务端共享）；业务背景：支撑阈值同步、L2 约束账本与 Fork 上下文附件挂接；影响范围：context-handoff/shared/rpc.ts。
import {
  defineAttachmentSource,
  defineRpc,
  defineSubscription,
  PluginAttachmentItemSchema,
  PluginAttachmentSearchPayloadSchema,
} from "@getpaseo/plugin";
// 引入 Zod 运行时校验库定义输入输出契约；业务背景：确保 RPC 传输层结构类型严格受控；影响范围：RPC schema 定义。
import { z } from "zod";
import {
  constraintLedgerSnapshotSchema,
  EARLY_CONSTRAINTS_SOURCE_ID,
} from "./constraint-ledger";

// 定义阈值分组枚举（主 Agent / 子 Agent），供保存接口与前端按组独立提交；业务背景：AC-2/AC-3 按组隔离保存；影响范围：thresholdGroupSchema。
export const thresholdGroupSchema = z.enum(["main", "sub"]);
// 定义单个阈值字段的生效来源枚举（进程环境变量 / .env 文件 / 插件设置）；业务背景：AC-1 展示真实生效来源；影响范围：thresholdSourceSchema。
export const thresholdSourceSchema = z.enum(["process.env", "env-file", "plugin-settings"]);
// 定义合法阈值整数区间 [10_000, 10_000_000]，与 shared/settings.ts 保持一致；业务背景：输出快照严格约束合法整数；影响范围：thresholdTokensSchema。
export const thresholdTokensSchema = z.number().int().min(10_000).max(10_000_000);

// 定义单组（主或子）阈值生效快照结构，含生效值、逐字段来源与漂移标志；业务背景：AC-1 快照与漂移提示契约；影响范围：thresholdPairSnapshotSchema。
export const thresholdPairSnapshotSchema = z.object({
  // 当前生效的 Handoff 阈值（token）；业务背景：与 handoff-engine 运行时判定 100% 一致；影响范围：主/子快照。
  handoffTokens: thresholdTokensSchema,
  // 当前生效的 /compact 兜底阈值（token）；业务背景：与 handoff-engine 运行时判定 100% 一致；影响范围：主/子快照。
  compactTokens: thresholdTokensSchema,
  // Handoff 字段当前生效来源；业务背景：支持单组内混合来源逐项展示；影响范围：来源徽标展示。
  handoffSource: thresholdSourceSchema,
  // /compact 字段当前生效来源；业务背景：支持单组内混合来源逐项展示；影响范围：来源徽标展示。
  compactSource: thresholdSourceSchema,
  // 组内任一键满足 procVal !== null && procVal !== fileVal（含 procVal 合法而 .env 缺失或畸形致 fileVal === null）时为 true；业务背景：准确提示进程环境与 .env 漂移；影响范围：漂移横幅提示。
  hasDrift: z.boolean(),
});

// 定义完整阈值快照输出结构（含解析后的 .env 路径与主/子两组快照）；业务背景：CONTRACT-CHTS-01 快照响应模型；影响范围：getThresholdSnapshotRpc 与 saveThresholdGroupRpc。
export const thresholdSnapshotSchema = z.object({
  // 解析后的阈值 .env 绝对路径（禁用文件读取时为 null）；业务背景：在设置页展示当前事实源路径；影响范围：路径展示与保存门禁。
  envFilePath: z.string().nullable(),
  // 主 Agent 生效阈值与漂移快照；业务背景：驱动主分组输入框回填与来源提示；影响范围：主分组 UI。
  main: thresholdPairSnapshotSchema,
  // 子 Agent 生效阈值与漂移快照；业务背景：驱动子分组输入框回填与来源提示；影响范围：子分组 UI。
  sub: thresholdPairSnapshotSchema,
});

// 定义只读获取当前生效阈值快照的 RPC 契约；业务背景：解决设置页仅读宿主存储与真实生效值不一致问题（AC-1）；影响范围：index.server.ts 与 settings-screen.tsx。
export const getThresholdSnapshotRpc = defineRpc({
  // RPC 方法名（@getpaseo/plugin@0.17.5 运行时强制 /^[a-z][a-z0-9._-]*$/，采用 kebab-case 与同仓 session-dock 一致）；业务背景：供 client useRpc 与 server.handle 双向绑定；影响范围：传输协议。
  name: "get-threshold-snapshot",
  // 严格空对象入参，拒绝未知多余字段；业务背景：只读无参快照查询；影响范围：入参校验。
  input: z.object({}).strict(),
  // 返回完整生效阈值快照；业务背景：统一前端权威数据源；影响范围：出参校验。
  output: thresholdSnapshotSchema,
});

// 仅保留基础结构校验（非数字/缺字段由 Zod 层拒绝）；纯整数区间 [10_000, 10_000_000] 与 handoffTokens < compactTokens 由 handler 统一校验并返回 { ok: false, stage: "validation", error }；业务背景：对齐 03-tech-spec v1.3 §4.1；影响范围：saveThresholdGroupRpc 入参校验。
export const saveThresholdGroupInputSchema = z.object({
  // 目标保存分组（"main" 或 "sub"）；业务背景：保证保存操作只触碰本组 2 个键；影响范围：分组路由。
  group: thresholdGroupSchema,
  // 待保存的 Handoff 阈值（基础 number 结构校验，具体范围与整数语义由 handler 校验）；业务背景：AC-2 分层校验契约；影响范围：handoffTokens。
  handoffTokens: z.number(),
  // 待保存的 /compact 阈值（基础 number 结构校验，具体范围与整数语义由 handler 校验）；业务背景：AC-2 分层校验契约；影响范围：compactTokens。
  compactTokens: z.number(),
});

// 定义保存分组阈值的判别联合返回结构，明确区分成功（含 launchctl 降级告警）与阶段性失败；业务背景：AC-5 失败分层阻断策略；影响范围：saveThresholdGroupRpc 出参校验。
export const saveThresholdGroupOutputSchema = z.discriminatedUnion("ok", [
  z.object({
    // 表示 .env 原子回写与当前进程 env 更新均已成功；业务背景：允许前端继续调用 settings.save()；影响范围：成功分支。
    ok: z.literal(true),
    // 标记 launchctl 强制同步是否成功；业务背景：区分 success toast 与 warning toast；影响范围：AC-4/AC-5。
    launchctlSynced: z.boolean(),
    // 仅在 launchctlSynced 为 false 时返回脱敏后的中文告警信息（不含原始输出/堆栈）；业务背景：AC-5 降级提示；影响范围：前端 warning toast。
    launchctlWarning: z.string().optional(),
    // 保存并更新进程 env 后重新计算得到的最新权威快照；业务背景：用于刷新来源徽标与漂移状态；影响范围：前端状态刷新。
    snapshot: thresholdSnapshotSchema,
  }),
  z.object({
    // 表示校验或 .env 原子回写失败，需阻断 settings.save()；业务背景：DEC-04 阻断策略；影响范围：失败分支。
    ok: z.literal(false),
    // 失败所处阶段（参数业务校验失败或 .env 文件写入失败）；业务背景：便于前端精准提示与单测断言；影响范围：失败分类。
    stage: z.enum(["validation", "env-file"]),
    // 分阶段安全中文错误提示（含标准错误码，绝不泄露原始堆栈或敏感数据）；业务背景：安全错误输出契约；影响范围：前端 error toast。
    error: z.string(),
  }),
]);

// 定义按组保存并双向同步阈值的 RPC 契约；业务背景：统一驱动 .env 原子回写、当前进程 env 更新与 launchctl 同步；影响范围：index.server.ts 与 settings-screen.tsx。
export const saveThresholdGroupRpc = defineRpc({
  // RPC 方法名（@getpaseo/plugin@0.17.5 运行时强制 /^[a-z][a-z0-9._-]*$/，采用 kebab-case 与同仓 session-dock 一致）；业务背景：供 client useRpc 与 server.handle 双向绑定；影响范围：传输协议。
  name: "save-threshold-group",
  // 基础结构校验入参 schema；业务背景：将数值业务违规交由 handler 返回 stage: "validation"；影响范围：入参校验。
  input: saveThresholdGroupInputSchema,
  // 判别联合出参 schema；业务背景：严格约束成功与失败返回结构；影响范围：出参校验。
  output: saveThresholdGroupOutputSchema,
});

/** 只读获取指定会话滚动约束账本摘要与字节占用（供 Timeline Card 与 Composer Pill 调用）。 */
export const getConstraintLedgerRpc = defineRpc({
  name: "get-constraint-ledger",
  input: z.object({ agentId: z.string().min(1) }).strict(),
  output: constraintLedgerSnapshotSchema,
});

/** 检索可作为 + 号附件挂载的约束账本单条条目（契合 Paseo 0.19 PluginAttachmentItemSchema）。 */
export const searchConstraintAttachmentsRpc = defineRpc({
  name: "search-constraint-attachments",
  input: z.object({
    query: z.string(),
    agentId: z.string().min(1).optional(),
  }),
  output: PluginAttachmentSearchPayloadSchema,
});

/** 客户端 + 号菜单附件源契约：三入口共用 sourceId = "early-constraints"。 */
export const earlyConstraintsAttachmentSource = defineAttachmentSource({
  id: EARLY_CONSTRAINTS_SOURCE_ID,
  title: "早期约束账本",
  icon: "FileText",
  pickerTitle: "附带早期目标与约束",
  searchPlaceholder: "按会话 ID 或约束关键词筛选",
  search: searchConstraintAttachmentsRpc,
});

/** Fork 会话上下文快照附件源唯一标识。 */
export const FORK_CONTEXT_SOURCE_ID = "fork-context";

/** 检索可作为 + 号附件重新挂载的 Fork 上下文快照条目。 */
export const searchForkAttachmentsRpc = defineRpc({
  name: "search-fork-attachments",
  input: z.object({
    query: z.string(),
    agentId: z.string().min(1).optional(),
  }),
  output: PluginAttachmentSearchPayloadSchema,
});

/** 客户端 + 号菜单 Fork 上下文快照附件源契约（sourceId = "fork-context"）。 */
export const forkContextAttachmentSource = defineAttachmentSource({
  id: FORK_CONTEXT_SOURCE_ID,
  title: "Fork 上下文快照",
  icon: "GitFork",
  pickerTitle: "附带 Fork 上下文快照",
  searchPlaceholder: "按源会话或 Fork 标题筛选",
  search: searchForkAttachmentsRpc,
});

/** 手动 Handoff 可选源会话摘要结构；影响范围：listHandoffSessionsRpc 与手动 Handoff 页。 */
export const handoffSessionSummarySchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  provider: z.string(),
  model: z.string().nullable(),
  role: z.enum(["main", "subagent"]),
  workspaceId: z.string().nullable(),
  cwd: z.string(),
  usedTokens: z.number(),
  maxTokens: z.number().nullable(),
  updatedAt: z.string(),
  status: z.string().nullable(),
  tailSeq: z.number().int().nullable(),
  isActive: z.boolean(),
});

export type HandoffSessionSummary = z.infer<typeof handoffSessionSummarySchema>;

/** 列出当前可用于手动 Context Handoff 的非归档活跃会话列表（支持按 includeAgentId 补充拉取指定入口会话）。 */
export const listHandoffSessionsRpc = defineRpc({
  name: "list-handoff-sessions",
  input: z.object({
    includeSubagents: z.boolean().optional(),
    includeAgentId: z.string().min(1).optional(),
  }),
  output: z.object({
    sessions: z.array(handoffSessionSummarySchema),
  }),
});

/** 手动 Context Handoff 入参契约（支持全文/消息截断、异构 Provider 切换、防漂移校验与幂等键）。 */
export const triggerManualHandoffInputSchema = z.object({
  sourceAgentId: z.string().min(1),
  upToSeq: z.number().int().nonnegative().optional(),
  mode: z.enum(["focused", "full"]).optional(),
  targetProvider: z.string().optional(),
  targetModel: z.string().optional(),
  targetThinking: z.string().optional(),
  targetModeId: z.string().optional(),
  avoidSourceAgent: z.boolean().optional(),
  archiveSource: z.boolean().optional(),
  preserveTargetOnFailure: z.boolean().optional(),
  nextMessage: z.string().optional(),
  expectedProvider: z.string().optional(),
  expectedTailSeq: z.number().int().nonnegative().optional(),
  intentKey: z.string().min(1).optional(),
});

export type TriggerManualHandoffInput = z.infer<typeof triggerManualHandoffInputSchema>;

/** 手动 Fork 返回结构（区分空闲挂附件待命 / 带附件发送首轮与各类防漂移拦截错误）。 */
export const triggerManualHandoffOutputSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    launchMode: z.enum(["idle_attached", "sent"]),
    sourceAgentId: z.string(),
    targetAgentId: z.string(),
    resolvedProviderModel: z.string(),
    handoffFilePath: z.string(),
    fullTranscriptPath: z.string().nullable(),
    archivedSource: z.boolean(),
    deduplicated: z.boolean().optional(),
    forkAttachment: PluginAttachmentItemSchema.optional(),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum([
      "not_found",
      "active_turn",
      "provider_changed",
      "tail_changed",
      "archived",
      "invalid_target",
      "failed",
    ]),
    error: z.string(),
  }),
]);

export type TriggerManualHandoffOutput = z.infer<typeof triggerManualHandoffOutputSchema>;

/** 触发一键手动 Context Handoff（可选 upToSeq 截断、avoidSourceAgent 异构 Provider 与 archiveSource）。 */
export const triggerManualHandoffRpc = defineRpc({
  name: "trigger-manual-handoff",
  input: triggerManualHandoffInputSchema,
  output: triggerManualHandoffOutputSchema,
});

/** 路径 A1：待静默接续的新会话客户端同步项（供预挂接上下文附件与隐藏「立即自动继续」按钮）。 */
export const silentNewSessionEntrySchema = z.object({
  successorId: z.string(),
  sourceAgentId: z.string(),
  sourceTitle: z.string().optional(),
  handoffFilePath: z.string(),
  fullTranscriptPath: z.string().nullable().optional(),
  attachmentItem: PluginAttachmentItemSchema,
  createdAt: z.string(),
});

export type SilentNewSessionEntry = z.infer<typeof silentNewSessionEntrySchema>;

/** 路径 B1：待静默原地切换的原会话客户端同步项（驱动输入框底栏兜底按钮与安静提示行）。 */
export const silentInPlaceEntrySchema = z.object({
  agentId: z.string(),
  mode: z.enum(["native_switch", "compact_resume"]),
  sourceTurnId: z.string(),
  targetProviderModel: z.string(),
  usedTokens: z.number().nonnegative(),
  handoffFilePath: z.string(),
  fullTranscriptPath: z.string().nullable().optional(),
  sourceProvider: z.string().optional(),
  hookInterceptSupported: z.boolean().optional(),
  createdAt: z.string(),
});

export type SilentInPlaceEntry = z.infer<typeof silentInPlaceEntrySchema>;

/** 静默主会话交接双路径全局快照（供初始 RPC 拉取与实时订阅推送共用）。 */
export const silentHandoffStateSnapshotSchema = z.object({
  epochId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  pendingNewSessions: z.array(silentNewSessionEntrySchema),
  pendingInPlace: z.array(silentInPlaceEntrySchema),
  /** 各会话经服务端确认消费的 AGY PreInvocation Hook 拦截时间戳（epoch ms，每会话最新 20 条，升序去重）。 */
  hookInterceptedAtMs: z.record(z.string(), z.array(z.number().int().nonnegative())).optional(),
});

export type SilentHandoffStateSnapshot = z.infer<typeof silentHandoffStateSnapshotSchema>;

/** 只读拉取当前所有待静默接续的新会话与原会话列表（客户端启动/刷新兜底，零轮询）。 */
export const getSilentHandoffStateRpc = defineRpc({
  name: "get-silent-handoff-state",
  input: z.object({}).strict(),
  output: silentHandoffStateSnapshotSchema,
});

/** 静默主会话交接状态实时订阅（服务端状态变更即推送，客户端无需轮询定时器）。 */
export const silentHandoffStateSubscription = defineSubscription({
  name: "silent-handoff-state",
  input: z.object({}).strict(),
  event: silentHandoffStateSnapshotSchema,
});

/** 路径 A1：点击新会话卡片「立即自动继续」按钮时触发，带锁二次核验防重复投递。 */
export const resumeSilentNewSessionRpc = defineRpc({
  name: "resume-silent-new-session",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      agentId: z.string(),
    }),
    z.object({
      ok: z.literal(false),
      code: z.enum(["not_found", "already_started", "archived", "active_turn", "failed"]),
      error: z.string(),
    }),
  ]),
});

/** 路径 B1：点击输入框上方「原地交接并发送 / 原地交接并继续」Pill 时触发，合并用户新消息与交接摘要。 */
export const executeSilentInPlaceHandoffRpc = defineRpc({
  name: "execute-silent-in-place-handoff",
  input: z.object({
    agentId: z.string().min(1),
    userMessage: z.string().optional(),
    expectedTurnId: z.string().min(1).optional(),
  }),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      agentId: z.string(),
      mode: z.enum(["native_switch", "compact_resume"]),
    }),
    z.object({
      ok: z.literal(false),
      code: z.enum([
        "not_found",
        "stale_turn",
        "archived",
        "active_turn",
        "provider_changed",
        "route_conflict",
        "failed",
      ]),
      error: z.string(),
    }),
  ]),
});

/** 路径 B1：点击输入框上方「忽略」Pill 时清除该回合待静默原地交接记录（保留摘要文件）。 */
export const dismissSilentInPlaceHandoffRpc = defineRpc({
  name: "dismiss-silent-in-place-handoff",
  input: z.object({
    agentId: z.string().min(1),
    expectedTurnId: z.string().min(1).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    dismissed: z.boolean(),
  }),
});
