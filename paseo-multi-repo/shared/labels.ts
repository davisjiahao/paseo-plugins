// @generated-sync-copy source=contracts/labels.ts
// DO NOT EDIT DIRECTLY — edit the source template and run: node scripts/sync-shared-utils.mjs --sync
/**
 * Paseo 公开插件跨插件权威共享 labels / metadata 键常量（零运行时外部依赖）。
 * 所有公开插件应以本文件作为键名单一事实源，避免跨插件硬编码散落或命名漂移。
 */

export const PASEO_LABELS = {
  /** 会话在工作流中的角色（如 "main" 表示项目主控 Lead）。 */
  SESSION_ROLE: "paseo.session-role",
  /** 子会话指向父会话的标准化标签键。 */
  PARENT_AGENT_ID: "paseo.parent-agent-id",
  /** 交接/接力会话指向原会话的标准化标签键。 */
  HANDOFF_FROM_SESSION_ID: "paseo.handoff-from-session-id",
  /** 个人助理归属标识标签键。 */
  ASSISTANT_OWNER: "paseo.assistant-owner",
  /** 个人助理会话角色标签键（如 "primary"）。 */
  ASSISTANT_ROLE: "paseo.assistant-role",
  /** 独立 Bot 归属标识标签键。 */
  BOT_ID: "paseo.bot-id",
} as const;

export const PASEO_METADATA_KEYS = {
  /** 个人助理归属标识元数据键。 */
  ASSISTANT_OWNER: "paseo.assistantOwner",
  /** 个人助理角色元数据键（如 "primary"）。 */
  ASSISTANT_ROLE: "paseo.assistantRole",
  /** 持久化主助理会话协议信号元数据键。 */
  PERSISTENT_PRIMARY: "paseo.persistentPrimary",
  /** 交接/接力会话来源 ID 元数据键。 */
  HANDOFF_FROM_SESSION_ID: "paseo.handoffFromSessionId",
  /** 工作区/会话任务轨道键（如 "rd" | "daily"）。 */
  TASK_TRACK: "paseo.taskTrack",
  /** 日常分类元数据键（如 "bot" | "general"）。 */
  DAILY_CATEGORY: "paseo.dailyCategory",
  /** Bot 归属标识元数据键。 */
  BOT_ID: "paseo.botId",
  /** 通用外部工单系统 ID 元数据键（零私有系统前缀）。 */
  EXTERNAL_ISSUE_ID: "paseo.externalIssueId",
  /** 通用外部工单单号元数据键（零私有系统前缀）。 */
  EXTERNAL_ISSUE_IDENTIFIER: "paseo.externalIssueIdentifier",
  /** 显式标记普通闲聊会话（不计入余光待办）。 */
  ORDINARY_CHAT: "yuguang.ordinaryChat",
} as const;

export const PERSONAL_ASSISTANT_OWNER = "personal-assistant" as const;

export const PASEO_SESSION_ROLES = {
  MAIN: "main",
} as const;

export const PASEO_ASSISTANT_ROLES = {
  PRIMARY: "primary",
} as const;

export const PASEO_TASK_TRACKS = {
  RD: "rd",
  DAILY: "daily",
} as const;

export type PaseoLabelKey = (typeof PASEO_LABELS)[keyof typeof PASEO_LABELS];
export type PaseoMetadataKey = (typeof PASEO_METADATA_KEYS)[keyof typeof PASEO_METADATA_KEYS];
