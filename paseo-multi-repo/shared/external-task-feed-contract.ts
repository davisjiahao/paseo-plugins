// @generated-sync-copy source=contracts/external-task-feed-v1.ts
// DO NOT EDIT DIRECTLY — edit the source template and run: node scripts/sync-shared-utils.mjs --sync
import { z } from "zod";

/**
 * 通用多源外部任务流与反向页面打开请求权威契约（v1，零内网词）。
 * - 磁盘快照约定：`${PASEO_HOME:-~/.paseo}/plugin-data/external-task-feed/<sourceId>.json`（目录 0700、文件 0600）
 * - 反向打开信箱约定：`${PASEO_HOME:-~/.paseo}/plugin-data/external-task-feed/open-requests/<sourceId>/<requestId>.json`
 */

export const EXTERNAL_TASK_FEED_VERSION = 1 as const;
export const EXTERNAL_TASK_OPEN_REQUEST_VERSION = 1 as const;
export const EXTERNAL_TASK_FEED_MAX_ITEMS = 100;
export const EXTERNAL_TASK_TITLE_MAX_CHARS = 120;
export const EXTERNAL_TASK_FEED_MAX_BYTES = 1_048_576;

/** 通用外部工单单号格式（如 PROJ-123 / TEAM1-42），拒绝路径穿越、空白与注入字符。 */
export const EXTERNAL_TASK_ID_REGEX = /^[A-Z][A-Z0-9]{1,15}-\d{1,8}$/;
/** 任务源/插件单段安全标识（小写字母、数字、短横线）。 */
export const EXTERNAL_TASK_SOURCE_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** 插件页面 Screen ID 格式。 */
export const EXTERNAL_TASK_SCREEN_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** 可选深链 workspaceId 参数格式。 */
export const EXTERNAL_TASK_WORKSPACE_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
/** 反向打开请求 ID 格式：`<timestamp-ms>-<random8hex>`。 */
export const EXTERNAL_TASK_OPEN_REQUEST_ID_REGEX = /^\d{10,16}-[0-9a-f]{8}$/;

export const EXTERNAL_TASK_STATUS_CATEGORIES = [
  "todo",
  "in_progress",
  "review",
  "blocked",
  "other",
] as const;
export type ExternalTaskStatusCategory =
  (typeof EXTERNAL_TASK_STATUS_CATEGORIES)[number];

export const EXTERNAL_TASK_OPEN_MODES = ["focus", "board"] as const;
export type ExternalTaskOpenMode = (typeof EXTERNAL_TASK_OPEN_MODES)[number];

const ISO_TIMESTAMP_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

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

export const externalTaskOpenModeSchema = z.enum(EXTERNAL_TASK_OPEN_MODES);

/** 跨插件直开页面所需的最小导航参数（严禁携带 URL/Token/路径）。 */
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
    displayName: z.string().trim().min(1).max(80).optional(),
    generatedAt: isoTimestampSchema,
    truncated: z.boolean(),
    items: z
      .array(externalTaskFeedItemSchema)
      .max(EXTERNAL_TASK_FEED_MAX_ITEMS),
  })
  .strict();

/** 反向打开请求信箱单条载荷（落盘至 `open-requests/<sourceId>/<requestId>.json`）。 */
export const externalTaskOpenRequestSchema = z
  .object({
    version: z.literal(EXTERNAL_TASK_OPEN_REQUEST_VERSION),
    requestId: z
      .string()
      .regex(EXTERNAL_TASK_OPEN_REQUEST_ID_REGEX, "requestId 必须匹配 <ts>-<8hex> 格式"),
    source: z
      .string()
      .regex(EXTERNAL_TASK_SOURCE_REGEX, "source 必须为合法发起方插件标识"),
    targetSourceId: z
      .string()
      .regex(EXTERNAL_TASK_SOURCE_REGEX, "targetSourceId 必须为合法目标源标识")
      .optional(),
    createdAt: isoTimestampSchema,
    open: externalTaskOpenTargetSchema,
  })
  .strict();

export type ExternalTaskOpenParams = z.infer<typeof externalTaskOpenParamsSchema>;
export type ExternalTaskOpenTarget = z.infer<typeof externalTaskOpenTargetSchema>;
export type ExternalTaskFeedItem = z.infer<typeof externalTaskFeedItemSchema>;
export type ExternalTaskFeedV1 = z.infer<typeof externalTaskFeedSchema>;
export type ExternalTaskOpenRequestV1 = z.infer<typeof externalTaskOpenRequestSchema>;

export type ParseExternalTaskFeedResult =
  | { readonly ok: true; readonly data: ExternalTaskFeedV1 }
  | { readonly ok: false; readonly error: string };

export function parseExternalTaskFeed(input: unknown): ParseExternalTaskFeedResult {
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

export type ParseExternalTaskOpenRequestResult =
  | { readonly ok: true; readonly data: ExternalTaskOpenRequestV1 }
  | { readonly ok: false; readonly error: string };

export function parseExternalTaskOpenRequest(
  input: unknown,
): ParseExternalTaskOpenRequestResult {
  const parsed = externalTaskOpenRequestSchema.safeParse(input);
  if (parsed.success) {
    return { ok: true, data: parsed.data };
  }
  const summary = parsed.error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
    .join("; ");
  return { ok: false, error: summary || "invalid external task open request" };
}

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
