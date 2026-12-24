import { z } from "zod"; // 引入 Zod 定义前后端共享数据结构与校验 Schema
// 改动原因：移除 shared/types.ts 对 client-only 模块 react 的 import type，改用结构化函数组件签名；业务背景：Paseo 0.18.1 插件打包器禁止 shared bundle 导入 react；影响范围：paseo-control-center/shared/types.ts
import type { PluginTheme } from "@getpaseo/plugin"; // 引入 Paseo 主题类型定义客户端 Tab 属性

// 改动原因：冻结 T0 全局共享领域类型与 Zod Schema；业务背景：供 T0 Core 与 M1–M4 零冲突复用；影响范围：shared/、server/、client/、tests/

export const ManagedTargetIdSchema = z.enum(["agy", "codex", "claude", "pi", "opencode", "hermes", "paseo"]); // 7 个受管目标标识枚举
export type ManagedTargetId = z.infer<typeof ManagedTargetIdSchema>; // 受管目标 ID 类型

export const TakeoverDimensionSchema = z.enum(["providers", "mcp"]); // 接管配置维度枚举
export type TakeoverDimension = z.infer<typeof TakeoverDimensionSchema>; // 接管维度类型

export const TabIdSchema = z.enum(["providers", "takeover", "mcp", "skills", "hooks"]); // 改动原因：新增 takeover 一级 Tab 标识以支持 5-Tab 方案 A 壳层重构；影响范围：shared/types.ts 与客户端 Tab 路由
export type TabId = z.infer<typeof TabIdSchema>; // Tab ID 类型

export const TargetStatusSchema = z.enum([ // 6 种受管目标探测状态（TC-001）
  "Unmanaged", // 存在合法配置但未指向 PCC 也未指向 Magpie 3425
  "Magpie-Managed", // 存在合法配置且仍有活动点位指向 Magpie 3425 或 magpie/*
  "TakenOver", // 全部适用维度有效配置指向当前活跃 PCC 端口且无 3425 残留
  "Drifted", // 曾指向 PCC 或部分维度指向 PCC，但配置偏离当前端口/缺少生效指针/残留旧路由
  "ParseError", // 任一目标配置文件语法损坏（禁止接管覆写）
  "Missing", // 目标配置文件全部不存在（仅显式确认接管时允许新建）
]);
export type TargetStatus = z.infer<typeof TargetStatusSchema>; // 目标状态类型

export const DimensionStatusSchema = z.enum([ // 单维度细粒度状态（支撑 AGY providers / Paseo mcp not_applicable）
  "taken_over", // 该维度有效生效且指向当前端口
  "magpie_managed", // 该维度仍指向 Magpie 3425 或 magpie/*
  "unmanaged", // 该维度为常规第三方/原生配置
  "drifted", // 该维度部分指向 PCC 但不满足当前有效语义
  "parse_error", // 该维度所在文件解析失败
  "missing", // 该维度对应配置文件不存在
  "not_applicable", // 该目标不适用此维度（如 AGY providers、Paseo mcp）
]);
export type DimensionStatus = z.infer<typeof DimensionStatusSchema>; // 单维度状态类型

export const FileVersionAnchorSchema = z.object({ // 预览与锁内复核共享的文件版本锚点（防 PREVIEW_STALE）
  path: z.string().min(1), // 目标文件绝对路径
  existed: z.boolean(), // 预览时文件是否存在
  sha256: z.string().nullable(), // 存在时为 64 位十六进制 SHA-256，不存在时为 null
});
export type FileVersionAnchor = z.infer<typeof FileVersionAnchorSchema>; // 文件版本锚点类型

export const MagpieReferenceSchema = z.object({ // 单条指向 Magpie 3425 或 magpie/* 的活动引用记录
  dimension: TakeoverDimensionSchema, // 所属维度（providers 或 mcp）
  filePath: z.string().min(1), // 命中配置文件路径
  location: z.string().min(1), // 字段位置描述（如 model_provider、settings.fallback）
  value: z.string(), // 脱敏后的引用值摘要
});
export type MagpieReference = z.infer<typeof MagpieReferenceSchema>; // Magpie 引用条目类型

// 设置为增量补丁，空串表示显式清除，缺省字段沿用配置。
export const TakeoverSettingsSchema = z.strictObject({
  primaryModel: z.string().optional(),
  primaryEffort: z.string().optional(),
  protocol: z.string().optional(),
  roles: z.record(z.string(), z.strictObject({ model: z.string(), effort: z.string().optional() })).optional(),
  profile: z.string().min(1).optional(),
  isolatedLaunch: z.boolean().optional(),
  selectedMcpIds: z.array(z.string().min(1)).optional(),
});
export type TakeoverSettings = z.infer<typeof TakeoverSettingsSchema>;

// 按档保存原始探测视图，避免工具级汇总覆盖单个配置档的状态与文件。
const ProfileInspectionSchema = z.object({
  status: TargetStatusSchema, // 聚合后的六态结果
  dimensionStatuses: z.record(TakeoverDimensionSchema, DimensionStatusSchema), // 逐维度细粒度状态
  files: z.array(FileVersionAnchorSchema), // 该目标管理的全部文件当前存在性与 SHA-256
  effectiveConfigFingerprint: z.string(), // 绑定当前有效配置语义的 SHA-256 指纹（供 M4 退场自检失效校验）
  magpieRefs: z.array(MagpieReferenceSchema), // 检测到的所有活动 Magpie 引用列表
  parseErrors: z.array(z.object({ filePath: z.string(), message: z.string() })), // 语法错误明细列表
  notes: z.array(z.string()).default([]), // 补充提示（如 AGY 保留 oauth-personal、Codex hooks.state 提示）
});

export const TargetInspectionSchema = ProfileInspectionSchema.extend({
  targetId: ManagedTargetIdSchema, // 目标标识
  displayName: z.string().min(1), // 面向 UI 展示名称
  settings: TakeoverSettingsSchema.optional(),
  profiles: z.record(z.string(), TakeoverSettingsSchema).optional(),
  applicableDimensions: z.array(TakeoverDimensionSchema), // 该目标支持的接管维度
  activePort: z.number().int(), // 本次探测所参照的 PCC 活跃端口
  gatewayTokenEpoch: z.number().int().nonnegative(), // 本次探测所参照的本地网关 Token 纪元
  profileInspections: z.record(z.string(), ProfileInspectionSchema).optional(),
});
export type TargetInspection = z.infer<typeof TargetInspectionSchema>; // 目标探测结果类型

export const PreviewSummaryItemSchema = z.object({ // 改动原因：新增结构化变更摘要条目契约，支撑接管预览三视图展示；影响范围：shared/types.ts、adapters/types.ts、TakeoverModal
  kind: z.enum(["add", "update", "remove"]), // 变更动作类型（新增/更新/删除）
  path: z.string().optional(), // 脱敏后的配置项路径（safe_summary 分支下省略）
  beforePreview: z.string().optional(), // 脱敏后的变更前值预览
  afterPreview: z.string().optional(), // 脱敏后的变更后值预览
});
export type PreviewSummaryItem = z.infer<typeof PreviewSummaryItemSchema>; // 预览摘要条目类型

export const PreviewDiffLineSchema = z.object({ // 改动原因：新增结构化 Diff 行契约，提供分离双栏行号供前端安全渲染；影响范围：shared/types.ts、server/core/diff.ts
  type: z.enum(["context", "add", "remove"]), // 行类型（上下文/新增/删除）
  oldLine: z.number().int().positive().nullable(), // 旧文件 1-based 行号（新增行为 null）
  newLine: z.number().int().positive().nullable(), // 新文件 1-based 行号（删除行为 null）
  text: z.string(), // 脱敏后行正文（不含 +/-/空格 前缀）
});
export type PreviewDiffLine = z.infer<typeof PreviewDiffLineSchema>; // 预览差异单行类型

export const PreviewDiffHunkSchema = z.object({ // 改动原因：新增结构化 Unified Diff Hunk 契约；影响范围：shared/types.ts、server/core/diff.ts
  header: z.string().min(1), // 标准 @@ -oldStart,oldCount +newStart,newCount @@ 头部
  oldStart: z.number().int().nonnegative(), // 旧文件起始行号
  oldCount: z.number().int().nonnegative(), // 旧文件覆盖行数
  newStart: z.number().int().nonnegative(), // 新文件起始行号
  newCount: z.number().int().nonnegative(), // 新文件覆盖行数
  lines: z.array(PreviewDiffLineSchema), // 含双栏行号的逐行明细
});
export type PreviewDiffHunk = z.infer<typeof PreviewDiffHunkSchema>; // 预览差异 Hunk 类型

export const PreviewFileDiffSchema = z.object({ // 预览接管单文件脱敏差异条目（向后兼容扩展结构化 Diff 字段）
  path: z.string().min(1), // 目标文件绝对路径
  existed: z.boolean(), // 当前文件是否存在（false 表示接管时将新建）
  willCreate: z.boolean(), // 本次接管是否新建该文件
  redactedDiff: z.string(), // 经 Redactor 脱敏后的变更预览文本（向后兼容必填字段）
  dimension: TakeoverDimensionSchema.optional(), // 改动原因：标识该文件归属接管维度；影响范围：PreviewFileDiff
  format: z.enum(["json", "toml", "kv", "unknown"]).optional(), // 改动原因：标识识别出的配置文件格式；影响范围：PreviewFileDiff
  diffMode: z.enum(["unified", "empty", "safe_summary"]).optional(), // 改动原因：显式区分标准 Diff、无变化空态与降级安全摘要；影响范围：PreviewFileDiff
  hasChanges: z.boolean().optional(), // 改动原因：标记是否存在实质文本变化；影响范围：PreviewFileDiff
  addedLines: z.number().int().nonnegative().optional(), // 改动原因：统计新增行数；影响范围：PreviewFileDiff
  removedLines: z.number().int().nonnegative().optional(), // 改动原因：统计删除行数；影响范围：PreviewFileDiff
  redactedCount: z.number().int().nonnegative().optional(), // 改动原因：统计本次预览脱敏替换次数；影响范围：PreviewFileDiff
  truncated: z.boolean().optional(), // 改动原因：标记是否触发 4000x4000 有界 LCS 矩阵超界降级；影响范围：PreviewFileDiff
  hunks: z.array(PreviewDiffHunkSchema).optional(), // 改动原因：提供结构化双栏行号 Hunk（empty 为 []，safe_summary 省略）；影响范围：PreviewFileDiff
  beforeRedacted: z.string().optional(), // 改动原因：脱敏后变更前全文（empty 与 safe_summary 省略）；影响范围：PreviewFileDiff
  afterRedacted: z.string().optional(), // 改动原因：脱敏后变更后全文（empty 与 safe_summary 省略）；影响范围：PreviewFileDiff
  summaryItems: z.array(PreviewSummaryItemSchema).optional(), // 改动原因：提供结构化变更摘要列表（safe_summary 省略）；影响范围：PreviewFileDiff
});
export type PreviewFileDiff = z.infer<typeof PreviewFileDiffSchema>; // 预览差异类型

export const PreviewTakeoverResultSchema = z.discriminatedUnion("allowed", [ // 预览接管出参（允许或结构化拒绝）
  z.object({ // 允许接管分支
    ok: z.literal(true), // RPC 执行成功标记
    allowed: z.literal(true), // 允许进入显式确认流程
    targetId: ManagedTargetIdSchema, // 目标标识
    dimensions: z.array(TakeoverDimensionSchema), // 本次预览覆盖的维度
    expectedFiles: z.array(FileVersionAnchorSchema), // 供 takeover 锁内复核的版本锚点列表
    files: z.array(PreviewFileDiffSchema), // 逐文件脱敏差异列表
    planFingerprint: z.string().min(1).optional(), // 改动原因：绑定目标、维度、文件锚点、启用目录与网关参数的防漂移指纹；影响范围：PreviewTakeoverResultSchema
    warnings: z.array(z.string()).optional(), // 改动原因：提示因无映射或组停用而原样保留旧引用的预览告警；影响范围：PreviewTakeoverResultSchema
  }),
  z.object({ // 拒绝接管分支
    ok: z.literal(true), // RPC 正常返回业务拒绝
    allowed: z.literal(false), // 阻断接管
    code: z.enum(["PARSE_ERROR", "DIMENSION_NOT_APPLICABLE", "GATEWAY_NOT_READY"]), // 结构化拒绝码
    message: z.string().min(1), // 脱敏后的中文说明
  }),
]);
export type PreviewTakeoverResult = z.infer<typeof PreviewTakeoverResultSchema>; // 预览结果类型

export const SnapshotKindSchema = z.enum(["takeover", "restore_pre_image", "hook_edit"]); // 快照用途分类（§4.2.1）
export type SnapshotKind = z.infer<typeof SnapshotKindSchema>; // 快照用途类型

export const SnapshotFileEntrySchema = z.object({ // 快照清单中的单文件元数据
  originalPath: z.string().min(1), // 受管目标文件原绝对路径
  existed: z.boolean(), // 拍摄快照时文件是否存在
  sha256: z.string().nullable(), // 存在时记录字节 SHA-256，不存在时为 null
  blobName: z.string().nullable(), // 存在时对应快照目录下的 blob 文件名
  mode: z.number().int().nullable(), // 原文件权限位（还原时尽力恢复）
});
export type SnapshotFileEntry = z.infer<typeof SnapshotFileEntrySchema>; // 快照文件条目类型

export const SnapshotManifestSchema = z.object({ // Takeover Snapshot 完整清单（CONTRACT-005）
  version: z.literal(1), // 清单格式版本 1
  snapshotId: z.string().min(1), // 唯一快照 ID
  snapshotPath: z.string().min(1), // 快照目录绝对路径（0700）
  targetId: ManagedTargetIdSchema, // 所属受管目标
  opId: z.string().min(1), // 触发快照的操作 opId
  profile: z.string().optional(),
  kind: SnapshotKindSchema, // 快照用途类型
  dimensions: z.array(TakeoverDimensionSchema).optional(), // 关联接管维度
  port: z.number().int(), // 拍摄快照时的网关端口
  createdAt: z.string().min(1), // ISO-8601 UTC 创建时间（来自可注入 Clock）
  files: z.array(SnapshotFileEntrySchema), // 全部备份文件条目（顺序固定便于反向恢复）
});
export type SnapshotManifest = z.infer<typeof SnapshotManifestSchema>; // 快照清单类型

export const SnapshotSummarySchema = z.object({ // 快照列表精简摘要（供 UI 展示与选择还原）
  snapshotId: z.string().min(1), // 快照 ID
  snapshotPath: z.string().min(1), // 快照目录路径
  targetId: ManagedTargetIdSchema, // 所属受管目标
  opId: z.string().min(1), // 操作 opId
  profile: z.string().optional(),
  kind: SnapshotKindSchema, // 快照类型
  dimensions: z.array(TakeoverDimensionSchema).optional(), // 接管维度
  port: z.number().int(), // 端口
  createdAt: z.string().min(1), // 创建时间
  fileCount: z.number().int().nonnegative(), // 包含文件数
});
export type SnapshotSummary = z.infer<typeof SnapshotSummarySchema>; // 快照摘要类型

export const TxKindSchema = z.enum(["takeover", "restore", "hook_edit"]); // 事务类型枚举
export type TxKind = z.infer<typeof TxKindSchema>; // 事务类型

export const TxStateSchema = z.enum(["in_progress", "committed", "rolled_back", "rollback_failed"]); // 事务 journal 状态枚举
export type TxState = z.infer<typeof TxStateSchema>; // 事务状态类型

export const TxJournalEntrySchema = z.object({ // tx-journal.json 单条事务记录（§3.1/§4.2.2）
  opId: z.string().min(1), // 唯一操作 ID
  kind: TxKindSchema, // 事务类别
  targetId: ManagedTargetIdSchema, // 关联目标
  state: TxStateSchema, // 当前持久化状态
  sourceSnapshotId: z.string().min(1).optional(), // 仅 restore 使用：目标源快照 ID
  sourceSnapshotPath: z.string().min(1).optional(), // 仅 restore 使用：目标源快照路径
  preOpSnapshotId: z.string().min(1), // 操作前像快照 ID（takeover 为源快照，restore 为 preRestoreImageId）
  preOpSnapshotPath: z.string().min(1), // 操作前像快照路径
  createdAt: z.string().min(1), // 创建时间
  updatedAt: z.string().min(1), // 最后更新时间
  error: z.string().optional(), // 脱敏后的错误摘要
});
export type TxJournalEntry = z.infer<typeof TxJournalEntrySchema>; // 事务日志条目类型

export const RuntimeStatusViewSchema = z.object({ // 本地数据面与运行态状态视图（供 UI 横幅与 4 Tab 共享）
  ready: z.boolean(), // 本地 HTTP 数据面是否已就绪监听
  bindHost: z.literal("127.0.0.1"), // 固定仅回环主机
  configuredPort: z.number().int(), // 设置中期望的端口
  activePort: z.number().int().nullable(), // 实际成功监听的端口（冲突/停机时为 null）
  portConflict: z.boolean(), // 是否发生端口冲突（EADDRINUSE）
  errorCode: z.enum(["PORT_IN_USE", "SECRETS_PERM_ERROR", "SECRETS_CORRUPT", "SERVER_START_FAILED"]).nullable(), // 结构化运行错误码
  errorMessage: z.string().nullable(), // 脱敏后的故障提示文案
  gatewayTokenEpoch: z.number().int().nonnegative(), // 当前本地数据面 Token 纪元
  gatewayTokenMasked: z.string(), // 经 Redactor 脱敏后的本地 Token 掩码
  configVersion: z.number().int().nonnegative(), // ConfigStore 当前单调递增版本号
});
export type RuntimeStatusView = z.infer<typeof RuntimeStatusViewSchema>; // 运行态视图类型

export type SecretRef = string; // SecretsVault 逻辑键（如 gateway:local_bearer、provider:<id>、mcp:<id>:<key>）
export type SecretKind = "gateway_token" | "api_key" | "oauth_access" | "oauth_refresh" | "mcp_secret"; // 凭据分类

export const SharedMcpUpstreamViewSchema = z.object({ // M2 写、M4 读的共享退场依赖视图（§4.2.1）
  serverId: z.string().min(1), // MCP 上游唯一 ID
  name: z.string().min(1), // 展示名称
  transport: z.enum(["stdio", "http", "sse"]), // 传输协议类型
  enabled: z.boolean(), // 是否启用
  url: z.string().optional(), // HTTP/SSE 端点 URL（stdio 为 undefined）
  configRevision: z.number().int().nonnegative(), // 每次变更单调递增的版本号
});
export type SharedMcpUpstreamView = z.infer<typeof SharedMcpUpstreamViewSchema>; // 共享 MCP 上游只读视图类型

export interface ClientHostLayout { // 与 @getpaseo/plugin/client 的 PluginHostProps["layout"] 结构一致（避免 shared bundle 引入 client-only 依赖）
  compact: boolean;
  platform: "ios" | "android" | "web";
}

export interface ClientTabProps { // 5 个前端 Tab 组件统一入参（§4.2.1，向后兼容可选 layout、统一刷新与快速导入回调）
  theme: PluginTheme; // Paseo 宿主注入主题色板
  layout?: ClientHostLayout; // T01 透传宿主紧凑/平台布局信号给全部 5 个子 Tab
  runtimeStatus: RuntimeStatusView; // 当前运行态快照（端口、冲突、Token 纪元）
  onRefreshRuntime: () => void; // 触发壳层重新拉取运行态的回调
  registerRefresh?: (fn: () => Promise<void> | void) => () => void; // 改动原因：供顶栏单一刷新按钮分发调用当前激活 Tab 自有加载器；影响范围：shared/types.ts 与各 Tab
  onOpenQuickImport?: () => void; // 改动原因：T04 路由组分段「从 Magpie 导入路由组」复用控制中心单一快速导入弹窗入口；影响范围：shared/types.ts、ControlCenterScreen、ProvidersTab
}

export interface ClientTabDefinition { // 前端 Tab 模块统一导出契约（§4.2.1，扩展支持 ShieldCheck）
  id: TabId; // Tab 唯一标识
  title: string; // Tab 展示标题
  icon: "KeyRound" | "ShieldCheck" | "Plug" | "Sparkles" | "Webhook"; // 改动原因：扩展支持 Takeover Tab 盾牌图标；影响范围：shared/types.ts
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 避免在 shared bundle 引入 client-only 的 react 类型，同时保持与 React 函数组件及 JSX 渲染完全兼容
  Component: (props: ClientTabProps) => any; // Tab 主视图组件（零 react 依赖以兼容 Paseo shared bundle 校验）
}
