import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Bots 与小队数据来源标记：
 * - `paseo-bots`：来自已安装的 @oliexe/paseo-bots 插件设置（只读聚合，不改其文件）
 * - `personal-assistants`：来自已安装的 personal-assistants 插件数据（只读聚合，不改其文件）
 * - `local`：在 paseo-multi-repo 侧栏新建或补充维护的本地 Bot/小队记录
 */
export const BotSourceSchema = z.enum(["paseo-bots", "personal-assistants", "local"]);
export type BotSource = z.output<typeof BotSourceSchema>;

/** 统一聚合后的 Bot 条目模型（严格剔除任何私钥/Token/私密 MCP 凭据字段）。 */
export const BotEntrySchema = z.object({
  id: z.string().min(1).max(160),
  name: z.string().trim().min(1).max(80),
  /** 一句话职责定位，展示在第二列 Bot 行次行，保持 Orca 紧凑密度。 */
  subtitle: z.string().max(160).default(""),
  /** 详细人设与常驻指令，用于 Bot 详情抽屉与完整配置页编辑。 */
  instructions: z.string().max(16_000).default(""),
  /** 头像主题色（十六进制）与两字简称，保证离线/跨端无图片依赖仍高保真。 */
  accentColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).default("#4F8EF7"),
  badgeText: z.string().max(6).default(""),
  /** 置顶系统 Bot 标识（如「总控调度台」），固定排在 Bots 列表首位。 */
  pinned: z.boolean().default(false),
  isSystem: z.boolean().default(false),
  archived: z.boolean().default(false),
  source: BotSourceSchema.default("local"),
  /** 跨插件去重合并时保留各方原始 ID，供「进入完整配置页」精准跳转。 */
  paseoBotsId: z.string().optional(),
  personalAssistantId: z.string().optional(),
  /** 可选默认 Provider/Model 提示。 */
  provider: z.string().max(120).optional(),
  model: z.string().max(160).optional(),
  /** 关联工作区目录（用于把已有 Bot 工作区会话归属到对应 Bot）。 */
  workspaceDir: z.string().max(1024).optional(),
  /** 关联主会话 Agent ID（若由 personal-assistants 维护）。 */
  primaryAgentId: z.string().max(160).optional(),
  createdAt: z.string().default(""),
  updatedAt: z.string().default(""),
});
export type BotEntry = z.output<typeof BotEntrySchema>;

/** 小队图谱协作拓扑模式。 */
export const TeamTopologyModeSchema = z.enum(["hub-spoke", "pipeline", "review-loop"]);
export type TeamTopologyMode = z.output<typeof TeamTopologyModeSchema>;

/** 小队协作图谱中的显式有向连线（主区图谱展示，不塞在侧栏）。 */
export const TeamEdgeSchema = z.object({
  id: z.string().min(1).max(120),
  fromBotId: z.string().min(1).max(160),
  toBotId: z.string().min(1).max(160),
  label: z.string().max(60).default("协作"),
  kind: z.enum(["dispatch", "handoff", "review", "verify"]).default("dispatch"),
});
export type TeamEdge = z.output<typeof TeamEdgeSchema>;

/** 小队运行记录单条快照（映射到真实 Paseo 会话或调度记录）。 */
export const TeamRunRecordSchema = z.object({
  id: z.string().min(1).max(160),
  teamId: z.string().min(1).max(160),
  title: z.string().min(1).max(200),
  status: z.enum(["running", "completed", "attention", "failed"]).default("completed"),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  agentId: z.string().max(160).optional(),
  workspaceId: z.string().max(160).optional(),
  memberIds: z.array(z.string()).max(30).default([]),
  summary: z.string().max(600).default(""),
});
export type TeamRunRecord = z.output<typeof TeamRunRecordSchema>;

/** 统一聚合后的小队（Team）条目模型。 */
export const TeamEntrySchema = z.object({
  id: z.string().min(1).max(160),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(240).default(""),
  instructions: z.string().max(16_000).default(""),
  leadBotId: z.string().max(160).nullable().default(null),
  memberBotIds: z.array(z.string().min(1)).max(30).default([]),
  topologyMode: TeamTopologyModeSchema.default("hub-spoke"),
  edges: z.array(TeamEdgeSchema).max(60).default([]),
  source: BotSourceSchema.default("local"),
  workspaceId: z.string().max(160).optional(),
  mainAgentId: z.string().max(160).optional(),
  archived: z.boolean().default(false),
  createdAt: z.string().default(""),
  updatedAt: z.string().default(""),
});
export type TeamEntry = z.output<typeof TeamEntrySchema>;

/** 客户端与服务端同步的 Bots + 小队 + 运行记录完整快照。 */
export const BotsTeamsSnapshotSchema = z.object({
  bots: z.array(BotEntrySchema),
  teams: z.array(TeamEntrySchema),
  runs: z.array(TeamRunRecordSchema),
  sourcesDetected: z.object({
    paseoBots: z.boolean(),
    personalAssistants: z.boolean(),
    localStore: z.boolean(),
  }),
});
export type BotsTeamsSnapshot = z.output<typeof BotsTeamsSnapshotSchema>;

export const listBotsAndTeamsRpc = defineRpc({
  name: "multi_repo.bots_teams_list",
  input: z.object({}),
  output: BotsTeamsSnapshotSchema,
});

export const createBotRpc = defineRpc({
  name: "multi_repo.bots_create",
  input: z.object({
    name: z.string().trim().min(1, "Bot 名称不能为空").max(80),
    subtitle: z.string().trim().max(160).default(""),
    instructions: z.string().max(16_000).default(""),
    accentColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
    badgeText: z.string().trim().max(6).optional(),
    provider: z.string().trim().max(120).optional(),
    model: z.string().trim().max(160).optional(),
    pinned: z.boolean().optional(),
  }),
  output: z.object({
    bot: BotEntrySchema,
    snapshot: BotsTeamsSnapshotSchema,
  }),
});

export const updateBotRpc = defineRpc({
  name: "multi_repo.bots_update",
  input: z.object({
    id: z.string().min(1).max(160),
    name: z.string().trim().min(1).max(80).optional(),
    subtitle: z.string().trim().max(160).optional(),
    instructions: z.string().max(16_000).optional(),
    accentColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
    badgeText: z.string().trim().max(6).optional(),
    provider: z.string().trim().max(120).optional(),
    model: z.string().trim().max(160).optional(),
    pinned: z.boolean().optional(),
  }),
  output: z.object({
    bot: BotEntrySchema,
    snapshot: BotsTeamsSnapshotSchema,
  }),
});

export const createTeamRpc = defineRpc({
  name: "multi_repo.teams_create",
  input: z.object({
    name: z.string().trim().min(1, "小队名称不能为空").max(80),
    description: z.string().trim().max(240).default(""),
    instructions: z.string().max(16_000).default(""),
    leadBotId: z.string().min(1).max(160).nullable().optional(),
    memberBotIds: z.array(z.string().min(1)).min(1, "至少选择 1 个成员 Bot").max(30),
    topologyMode: TeamTopologyModeSchema.default("hub-spoke"),
  }),
  output: z.object({
    team: TeamEntrySchema,
    snapshot: BotsTeamsSnapshotSchema,
  }),
});

export const updateTeamRpc = defineRpc({
  name: "multi_repo.teams_update",
  input: z.object({
    id: z.string().min(1).max(160),
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().max(240).optional(),
    instructions: z.string().max(16_000).optional(),
    leadBotId: z.string().min(1).max(160).nullable().optional(),
    memberBotIds: z.array(z.string().min(1)).min(1).max(30).optional(),
    topologyMode: TeamTopologyModeSchema.optional(),
    edges: z.array(TeamEdgeSchema).max(60).optional(),
    mainAgentId: z.string().max(160).optional(),
    workspaceId: z.string().max(160).optional(),
  }),
  output: z.object({
    team: TeamEntrySchema,
    snapshot: BotsTeamsSnapshotSchema,
  }),
});

export const appendTeamRunRpc = defineRpc({
  name: "multi_repo.teams_append_run",
  input: z.object({
    teamId: z.string().min(1).max(160),
    title: z.string().trim().min(1).max(200),
    status: z.enum(["running", "completed", "attention", "failed"]).default("running"),
    agentId: z.string().max(160).optional(),
    workspaceId: z.string().max(160).optional(),
    memberIds: z.array(z.string()).max(30).default([]),
    summary: z.string().max(600).default(""),
  }),
  output: z.object({
    run: TeamRunRecordSchema,
    snapshot: BotsTeamsSnapshotSchema,
  }),
});
