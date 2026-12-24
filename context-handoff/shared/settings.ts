import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** 自动 Handoff 执行策略：auto 优先原地、new-session 新建会话、in-place 仅原地禁新建。 */
export const handoffStrategySchema = z.enum(["auto", "new-session", "in-place"]);
export type HandoffStrategy = z.output<typeof handoffStrategySchema>;

/** 主会话达阈值时的交接触发方式：smart 智能分流、auto 总是自动续跑、silent 总是静默待切。 */
export const mainHandoffTriggerModeSchema = z.enum(["smart", "auto", "silent"]);
export type MainHandoffTriggerMode = z.output<typeof mainHandoffTriggerModeSchema>;

/** 自动交接与 Context Route 注入 Prompt 的时间线展示方式：collapsed 单行折叠、hidden 彻底隐藏、expanded 默认展开。 */
export const autoHandoffPromptDisplaySchema = z.enum(["collapsed", "hidden", "expanded"]);
export type AutoHandoffPromptDisplay = z.output<typeof autoHandoffPromptDisplaySchema>;

/**
 * 统一上下文 Handoff 与压缩兜底插件的宿主级持久化配置。
 * shared/ 目录仅保留 Zod schema 与纯函数，供客户端设置页与服务端 Hook 共用。
 */
export const contextHandoffSettingsSchema = z.object({
  /** 插件总开关：关闭后不再在回合结束时自动触发 Handoff 或 /compact 兜底。 */
  enabled: z.boolean().default(true),

  /** 主 Agent 自动 Handoff 策略（默认 auto：优先原会话原地交接，确定不可用或明确失败时回退新建接力会话）。 */
  mainHandoffStrategy: handoffStrategySchema.default("auto"),
  /** 主会话 300K 交接触发方式（默认 smart：流程进行中自动切并继续，已收口等待回复时静默待切零空转；auto 总是自动续跑；silent 正常完成回合始终静默待切）。 */
  mainHandoffTriggerMode: mainHandoffTriggerModeSchema.default("smart"),
  /** 历史兼容字段：主会话静默待切布尔开关（保留供旧配置与既有单测兼容，实际判定统一走 resolveMainHandoffTriggerMode）。 */
  silentMainHandoff: z.boolean().default(false),
  /** 主 Agent 自动 Handoff 阈值（默认 250k tokens）；业务背景：对齐上下文阈值基线（250K/300K）；影响范围：shared/settings 默认值、设置页与引擎判定。 */
  mainHandoffTokens: z.number().int().min(10_000).max(10_000_000).default(250_000),
  /** 主 Agent 自动 /compact 兜底阈值（默认 300k tokens）；业务背景：对齐上下文阈值基线（250K/300K）；影响范围：shared/settings 默认值、设置页与引擎判定。 */
  mainCompactTokens: z.number().int().min(10_000).max(10_000_000).default(300_000),
  /** 主 Agent Handoff 目标 provider/model（空字符串表示沿用原会话）。 */
  mainHandoffProviderModel: z.string().default(""),
  /** 主 Agent Handoff 目标权限模式 ID（空字符串表示沿用原会话或目标默认值）。 */
  mainHandoffModeId: z.string().default(""),
  /** 主 Agent Handoff 目标思考强度选项 ID（空字符串表示沿用原会话或模型默认值）。 */
  mainHandoffThinkingOptionId: z.string().default(""),

  /** 子 Agent 自动 Handoff 策略（默认 new-session：沿用新建同父接力子会话以保持兼容）。 */
  subHandoffStrategy: handoffStrategySchema.default("new-session"),
  /** 子 Agent 自动 Handoff 阈值（默认 200k tokens）；业务背景：对齐子 Agent 上下文阈值基线（200K/250K）；影响范围：shared/settings 默认值、设置页与引擎判定。 */
  subHandoffTokens: z.number().int().min(10_000).max(10_000_000).default(200_000),
  /** 子 Agent 自动 /compact 兜底阈值（默认 250k tokens）；业务背景：对齐子 Agent 上下文阈值基线（200K/250K）；影响范围：shared/settings 默认值、设置页与引擎判定。 */
  subCompactTokens: z.number().int().min(10_000).max(10_000_000).default(250_000),
  /** 子 Agent Handoff 目标 provider/model（空字符串表示沿用原会话）。 */
  subHandoffProviderModel: z.string().default(""),
  /** 子 Agent Handoff 目标权限模式 ID（空字符串表示沿用原会话或目标默认值）。 */
  subHandoffModeId: z.string().default(""),
  /** 子 Agent Handoff 目标思考强度选项 ID（空字符串表示沿用原会话或模型默认值）。 */
  subHandoffThinkingOptionId: z.string().default(""),

  /** 子 Agent Handoff 成功后是否自动归档旧子 Agent（默认开启，避免父会话误继续使用旧子会话）。 */
  archiveOldSubagentOnHandoff: z.boolean().default(true),
  /** 主 Agent Handoff 成功后是否自动归档旧主 Agent（默认关闭，保留旧主会话供用户查阅或兜底）。 */
  archiveOldMainOnHandoff: z.boolean().default(false),
  /** 旧会话延迟归档分钟数（默认 30；0=接力成功后立即归档；-1=永不自动归档）。仅在对应 archiveOld* 为 true 时生效；业务背景：避免立即归档导致用户无法对照旧会话上下文；影响范围：settings schema、设置页与延迟归档调度。 */
  archiveDelayMinutes: z.number().int().min(-1).default(30),

  /** 是否在最近 N 条已完成助手回复下方显示消息级「从此节点 Handoff」按钮（默认关闭；右上角顶栏与命令面板仍保留手动 Fork 入口）；影响范围：消息级时间线变换与渲染。 */
  showMessageHandoffAction: z.boolean().default(false),
  /** 允许展示消息级「从此节点 Handoff」按钮的最近助手回复条数（默认 5，范围 1-20）；影响范围：消息级动作卡可见性。 */
  messageHandoffActionCount: z.number().int().min(1).max(20).default(5),
  /** 自动交接 / Context Route 注入 Prompt 在时间线中的展示方式（默认 collapsed）；仅影响时间线展示，不影响模型接收完整上下文，且对历史会话即时生效。 */
  autoHandoffPromptDisplay: autoHandoffPromptDisplaySchema.default("collapsed"),
});

export const contextHandoffSettings = defineSettings({
  id: "settings",
  scope: "host",
  version: 1,
  schema: contextHandoffSettingsSchema,
});

export type ContextHandoffSettings = z.output<typeof contextHandoffSettingsSchema>;

export const DEFAULT_SETTINGS: ContextHandoffSettings = contextHandoffSettingsSchema.parse({});

/**
 * 解析 `provider/model` 字符串。
 * 注意部分 provider 的 model id 本身可能包含 `/`，因此仅按第一个 `/` 拆分 provider 与 model。
 */
export function parseProviderModel(value: string): { provider: string; model: string | null } {
  const trimmed = value.trim();
  if (!trimmed) return { provider: "", model: null };
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex < 0) return { provider: trimmed, model: null };
  const provider = trimmed.slice(0, slashIndex).trim();
  const model = trimmed.slice(slashIndex + 1).trim();
  return { provider, model: model || null };
}

/**
 * 解析主会话交接触发方式（唯一权威入口，兼容旧配置仅写入 silentMainHandoff 的场景）：
 * - 若显式配置了 "auto" 或 "silent"，直接返回；
 * - 若为 "smart"（或缺失）且历史 silentMainHandoff === true，兼容解析为 "silent"；
 * - 其余返回 "smart"。
 */
export function resolveMainHandoffTriggerMode(
  settings: Partial<Pick<ContextHandoffSettings, "mainHandoffTriggerMode" | "silentMainHandoff">>,
): MainHandoffTriggerMode {
  if (settings.mainHandoffTriggerMode === "auto" || settings.mainHandoffTriggerMode === "silent") {
    return settings.mainHandoffTriggerMode;
  }
  if (settings.silentMainHandoff === true) {
    return "silent";
  }
  return "smart";
}

/**
 * 判断当前配置是否允许主会话进入静默待切态（"smart" 与 "silent" 返回 true，仅 "auto" 返回 false）。
 */
export function allowsSilentMainHandoff(
  settings: Partial<Pick<ContextHandoffSettings, "mainHandoffTriggerMode" | "silentMainHandoff">>,
): boolean {
  return resolveMainHandoffTriggerMode(settings) !== "auto";
}

/**
 * 判断两个配置对象的所有顶层字段是否一致，避免客户端或服务端在无变更时重复刷新。
 */
export function sameSettings(a: ContextHandoffSettings, b: ContextHandoffSettings): boolean {
  const keys = Object.keys(DEFAULT_SETTINGS) as (keyof ContextHandoffSettings)[];
  return keys.every((key) => a[key] === b[key]);
}
