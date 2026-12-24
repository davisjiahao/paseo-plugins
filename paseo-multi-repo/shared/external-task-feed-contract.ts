import { z } from "zod";

/**
 * 外部任务源通用契约 v1（供任务源生产插件落盘，并由通用左侧任务流消费方只读加载）：
 * - 纯契约与校验模块，不依赖 Node API、不承载任何私有域名/路径/凭据/PII；
 * - 磁盘约定：`${PASEO_HOME:-~/.paseo}/plugin-data/external-task-feed/<source>.json`（目录 0700、文件 0600）。
 */

export const EXTERNAL_TASK_FEED_VERSION = 1 as const;
export const EXTERNAL_TASK_FEED_MAX_ITEMS = 100;
export const EXTERNAL_TASK_TITLE_MAX_CHARS = 120;

/** 严格工单单号格式（如 BAOX-1363 / PROJ1-42），拒绝路径穿越、空白与任意注入字符 */
export const EXTERNAL_TASK_ID_REGEX = /^[A-Z][A-Z0-9]{1,15}-\d{1,8}$/;
/** 插件/任务源标识格式（小写字母、数字、短横线） */
export const EXTERNAL_TASK_SOURCE_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** 插件 Screen ID 格式 */
export const EXTERNAL_TASK_SCREEN_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** 深链可选 workspaceId 参数格式（安全标识，禁止路径与特殊字符） */
export const EXTERNAL_TASK_WORKSPACE_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export const MELOS_EXTERNAL_TASK_FEED_SOURCE = "melos-hub" as const;
export const MELOS_EXTERNAL_TASK_FEED_SCREEN_ID = "melos-board" as const;

export const EXTERNAL_TASK_STATUS_CATEGORIES = [
  "todo",
  "in_progress",
  "review",
  "blocked",
  "other",
] as const;

export type ExternalTaskStatusCategory =
  (typeof EXTERNAL_TASK_STATUS_CATEGORIES)[number];

const ISO_TIMESTAMP_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** 校验严格 ISO-8601 时间戳字符串 */
export function isValidIsoTimestamp(value: string): boolean {
  if (typeof value !== "string" || !ISO_TIMESTAMP_REGEX.test(value)) {
    return false;
  }
  return !Number.isNaN(Date.parse(value));
}

const isoTimestampSchema = z
  .string()
  .refine(isValidIsoTimestamp, "必须为合法 ISO-8601 时间戳");

export const externalTaskStatusCategorySchema = z.enum(
  EXTERNAL_TASK_STATUS_CATEGORIES,
);

export const EXTERNAL_TASK_OPEN_MODES = ["focus", "board"] as const;

export type ExternalTaskOpenMode = (typeof EXTERNAL_TASK_OPEN_MODES)[number];

export const externalTaskOpenModeSchema = z.enum(EXTERNAL_TASK_OPEN_MODES);

/** 跨插件直开页面所需的最小导航参数（严禁携带 URL/Token/路径） */
export const externalTaskOpenParamsSchema = z
  .object({
    issue: z
      .string()
      .regex(EXTERNAL_TASK_ID_REGEX, "issue 必须匹配严格工单单号格式"),
    workspaceId: z
      .string()
      .regex(EXTERNAL_TASK_WORKSPACE_ID_REGEX, "workspaceId 必须为安全标识符")
      .optional(),
    mode: externalTaskOpenModeSchema.optional(),
  })
  .strict();

export const externalTaskOpenTargetSchema = z
  .object({
    pluginId: z
      .string()
      .regex(EXTERNAL_TASK_SOURCE_REGEX, "pluginId 必须为合法插件标识"),
    screenId: z
      .string()
      .regex(EXTERNAL_TASK_SCREEN_ID_REGEX, "screenId 必须为合法页面标识"),
    params: externalTaskOpenParamsSchema,
  })
  .strict();

export const externalTaskFeedItemSchema = z
  .object({
    id: z
      .string()
      .regex(EXTERNAL_TASK_ID_REGEX, "id 必须匹配严格工单单号格式"),
    title: z.string().min(1).max(EXTERNAL_TASK_TITLE_MAX_CHARS),
    status: z.string().min(1).max(64),
    statusCategory: externalTaskStatusCategorySchema,
    projectKey: z.string().min(1).max(64),
    projectName: z.string().min(1).max(80).optional(),
    assigneeName: z.string().min(1).max(64).optional(),
    isMine: z.boolean(),
    priority: z.string().min(1).max(32).optional(),
    updatedAt: isoTimestampSchema,
    open: externalTaskOpenTargetSchema,
  })
  .strict()
  .refine((item) => item.open.params.issue === item.id, {
    message: "open.params.issue 必须与 id 一致",
    path: ["open", "params", "issue"],
  });

export const externalTaskFeedSchema = z
  .object({
    version: z.literal(EXTERNAL_TASK_FEED_VERSION),
    source: z
      .string()
      .regex(EXTERNAL_TASK_SOURCE_REGEX, "source 必须为合法插件源标识"),
    generatedAt: isoTimestampSchema,
    truncated: z.boolean(),
    items: z
      .array(externalTaskFeedItemSchema)
      .max(EXTERNAL_TASK_FEED_MAX_ITEMS),
  })
  .strict();

export type ExternalTaskOpenParams = z.infer<
  typeof externalTaskOpenParamsSchema
>;
export type ExternalTaskOpenTarget = z.infer<
  typeof externalTaskOpenTargetSchema
>;
export type ExternalTaskFeedItem = z.infer<typeof externalTaskFeedItemSchema>;
export type ExternalTaskFeedV1 = z.infer<typeof externalTaskFeedSchema>;

export type ParseExternalTaskFeedResult =
  | { ok: true; data: ExternalTaskFeedV1 }
  | { ok: false; error: string };

/** 校验并解析外部任务源快照 */
export function parseExternalTaskFeed(
  input: unknown,
): ParseExternalTaskFeedResult {
  const parsed = externalTaskFeedSchema.safeParse(input);
  if (parsed.success) {
    return { ok: true, data: parsed.data };
  }
  const summary = parsed.error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
    .join("; ");
  return { ok: false, error: summary || "invalid external task feed" };
}

const TERMINAL_STATUS_CATEGORIES = new Set([
  "done",
  "completed",
  "cancelled",
  "canceled",
]);

const ACTIVE_STATUS_CATEGORIES = new Set([
  "backlog",
  "todo",
  "unstarted",
  "triage",
  "in_progress",
  "started",
  "in_review",
  "review",
  "blocked",
]);

const TERMINAL_STATUS_KEYS = new Set([
  "done",
  "completed",
  "closed",
  "cancelled",
  "canceled",
]);

/**
 * 判断工单是否已进入完结/取消终态：
 * 优先依据真实 issue-status 的 `statusCategory` 分类，缺失或未知时再按内置 `status` 键兜底。
 */
export function isTerminalIssueStatus(
  status: string,
  statusCategory?: string | null,
): boolean {
  const cat = (statusCategory ?? "").trim().toLowerCase();
  if (cat) {
    if (TERMINAL_STATUS_CATEGORIES.has(cat)) return true;
    if (ACTIVE_STATUS_CATEGORIES.has(cat)) return false;
  }
  const key = (status ?? "").trim().toLowerCase();
  return TERMINAL_STATUS_KEYS.has(key);
}

/**
 * 将工单状态归一化为外部任务源 5 类标准态（`todo | in_progress | review | blocked | other`）：
 * 优先使用真实 `statusCategory`，`awaiting_collab` 归入 `review` 以便在任务流高亮待协作关口。
 */
export function mapIssueToExternalStatusCategory(
  status: string,
  statusCategory?: string | null,
): ExternalTaskStatusCategory {
  const key = (status ?? "").trim().toLowerCase();
  if (key === "awaiting_collab") return "review";

  const cat = (statusCategory ?? "").trim().toLowerCase();
  if (cat) {
    if (
      cat === "backlog" ||
      cat === "todo" ||
      cat === "unstarted" ||
      cat === "triage"
    ) {
      return "todo";
    }
    if (cat === "in_progress" || cat === "started") {
      return "in_progress";
    }
    if (cat === "in_review" || cat === "review") {
      return "review";
    }
    if (cat === "blocked") {
      return "blocked";
    }
  }

  if (key === "backlog" || key === "todo") return "todo";
  if (key === "in_progress") return "in_progress";
  if (key === "in_review" || key === "review") return "review";
  if (key === "blocked") return "blocked";
  return "other";
}

/**
 * 解析并严格校验工单深链入参 `params.issue`：
 * 合法单号统一转大写返回，非法/空值/含注入字符一律返回 `null`。
 */
export function parseDeepLinkIssueParam(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toUpperCase();
  if (!normalized || !EXTERNAL_TASK_ID_REGEX.test(normalized)) {
    return null;
  }
  return normalized;
}

/**
 * 解析并校验可选深链 `params.workspaceId`（非法值返回 `null`）。
 */
export function parseDeepLinkWorkspaceParam(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized || !EXTERNAL_TASK_WORKSPACE_ID_REGEX.test(normalized)) {
    return null;
  }
  return normalized;
}

/**
 * 解析并校验可选深链展示模式 `params.mode`（仅允许 `focus` / `board`，其余返回 `null`）。
 */
export function parseDeepLinkModeParam(
  raw: unknown,
): ExternalTaskOpenMode | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "focus" || normalized === "board") {
    return normalized;
  }
  return null;
}

/**
 * 计算任务源内容指纹（刻意排除 `generatedAt`），用于内容未变时跳过重写磁盘文件。
 */
export function computeExternalTaskFeedFingerprint(
  feed: Pick<ExternalTaskFeedV1, "version" | "source" | "truncated" | "items">,
): string {
  return JSON.stringify({
    version: feed.version,
    source: feed.source,
    truncated: feed.truncated,
    items: feed.items,
  });
}
