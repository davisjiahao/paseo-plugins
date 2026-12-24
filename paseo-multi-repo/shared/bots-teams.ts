import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Bots 数据来源标记：
 * - `paseo-bots`：来自已安装的 @oliexe/paseo-bots 插件设置（聚合读取与新建直写）
 * - `local`：在未安装 paseo-bots 时回退维护于 paseo-multi-repo 本地的 Bot 记录
 */
export const BotSourceSchema = z.enum(["paseo-bots", "local"]);
export type BotSource = z.output<typeof BotSourceSchema>;

/** Bot 在双轨任务流侧栏中的默认归属轨道（未配置时默认留在「快捷对话 · Bots」）。 */
export const BotDefaultTrackSchema = z.enum(["daily", "rd"]);
export type BotDefaultTrack = z.output<typeof BotDefaultTrackSchema>;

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
  /** 关联原 @oliexe/paseo-bots 的 Bot ID，供「进入机器人完整配置页」精准跳转。 */
  paseoBotsId: z.string().optional(),
  /** 可选默认 Provider/Model 提示。 */
  provider: z.string().max(120).optional(),
  model: z.string().max(160).optional(),
  /** 关联工作区目录（用于把已有 Bot 工作区会话归属到对应 Bot）。 */
  workspaceDir: z.string().max(1024).optional(),
  /** 可选关联主会话 Agent ID。 */
  primaryAgentId: z.string().max(160).optional(),
  /** 可选默认归属轨道（未显式配置时默认 "daily" 留在「快捷对话 · Bots」）。 */
  defaultTrack: BotDefaultTrackSchema.optional(),
  createdAt: z.string().default(""),
  updatedAt: z.string().default(""),
});
export type BotEntry = z.output<typeof BotEntrySchema>;

/** 客户端与服务端同步的 Bots 完整快照。 */
export const BotsTeamsSnapshotSchema = z.object({
  bots: z.array(BotEntrySchema),
  sourcesDetected: z.object({
    paseoBots: z.boolean(),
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
    defaultTrack: BotDefaultTrackSchema.optional(),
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
    defaultTrack: BotDefaultTrackSchema.optional(),
  }),
  output: z.object({
    bot: BotEntrySchema,
    snapshot: BotsTeamsSnapshotSchema,
  }),
});

/** 仅限 Paseo 宿主级不可用/未注册 RPC 错误时触发的安全降级原因。 */
export const BotSessionFallbackReasonSchema = z.enum([
  "plugin_unavailable",
  "rpc_unsupported",
  "plugin_service_unavailable",
]);
export type BotSessionFallbackReason = z.infer<typeof BotSessionFallbackReasonSchema>;

/** 经 paseo-bots 统一闭环创建 Bot 会话的服务端 RPC（Relay Bearer Token 不出 paseo-bots）。 */
export const createBotSessionRpc = defineRpc({
  name: "multi_repo.bots_create_session",
  input: z.object({
    botId: z.string().regex(/^[a-z0-9-]+$/),
    /** bots-teams.json 中 botOverrides 的实际键名（与 loadBotsAndTeamsSnapshot 一致；缺省回退 botId）。 */
    entryId: z.string().min(1).max(160).optional(),
    workspaceId: z.string().min(1).max(200).optional(),
    /** 双轨元数据，仅写入 Agent metadata，绝不写共享工作区 */
    dailyCategory: z.enum(["weekly_report", "quick_ask", "writing", "bot", "general"]).default("bot"),
    taskTrack: z.enum(["daily", "rd"]).default("daily"),
    /** 可选显式覆盖（若未传，服务端仍会读取 bots-teams.json 的 botOverrides[entryId ?? botId]） */
    override: z
      .object({
        provider: z.string().trim().min(1).max(200).optional(),
        model: z.string().trim().min(1).max(200).nullable().optional(),
      })
      .optional(),
  }),
  output: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("created"),
      agentId: z.string().min(1),
      workspaceId: z.string().min(1),
      botId: z.string().min(1),
      provider: z.string().min(1),
      model: z.string().min(1),
      setupFingerprint: z.string().min(1),
    }),
    z.object({
      status: z.literal("fallback"),
      reason: BotSessionFallbackReasonSchema,
      detail: z.string().max(400),
    }),
    z.object({
      status: z.literal("error"),
      errorCode: z.string().min(1),
      error: z.string().min(1),
    }),
  ]),
});
export type CreateBotSessionInput = z.output<typeof createBotSessionRpc.input>;
export type CreateBotSessionOutput = z.output<typeof createBotSessionRpc.output>;
