import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { escapeRegExp, sanitizeErrorText, truncateSummary } from "./sanitize";

export const DEFAULT_RETRY_PROMPT = "刚才的网络请求中断了，请从中断处继续完成刚才的任务。";
export const DEFAULT_TOOL_AWARE_RETRY_PROMPT =
  "刚才的网络请求中断了。请先核对上一轮已执行的工具调用与文件变更结果，确认已完成状态后再继续，切勿重复执行已完成的文件写入或有副作用的命令。";

/**
 * Host 级持久化配置 Schema（RULE-01 ~ RULE-08）。
 * 服务端读取时容忍手工编辑的坏正则（由分类器安全编译跳过），表单保存与校验走 validateAutoRetrySettings。
 */
export const autoRetrySettingsSchema = z.object({
  enabled: z.boolean().default(true),
  enableMainSession: z.boolean().default(true),
  enableSubagent: z.boolean().default(true),
  notifyParentOnSubagentRetry: z.boolean().default(true),
  maxRetries: z.number().int().min(1).max(20).default(5),
  backoffMs: z
    .array(z.number().int().min(500).max(600_000))
    .min(1)
    .max(20)
    .default([2000, 5000, 15000, 30000, 60000]),
  maxOfflineWaitSec: z.number().int().min(0).max(1800).default(300),
  probeIntervalSec: z.number().int().min(2).max(60).default(5),
  autoDetectUnknownTransient: z.boolean().default(true),
  autoDetectMaxRetries: z.number().int().min(1).max(10).default(3),
  maxRetryAfterSec: z.number().int().min(5).max(600).default(120),
  customMatchPatterns: z.array(z.string().min(1).max(300)).max(50).default([]),
  excludePatterns: z.array(z.string().min(1).max(300)).max(50).default([]),
  retryPrompt: z
    .string()
    .refine((val) => val.trim().length >= 1 && val.length <= 1000)
    .default(DEFAULT_RETRY_PROMPT),
  toolAwareRetryPrompt: z
    .string()
    .refine((val) => val.trim().length >= 1 && val.length <= 1000)
    .default(DEFAULT_TOOL_AWARE_RETRY_PROMPT),
});

export const autoRetrySettings = defineSettings({
  id: "settings",
  scope: "host",
  version: 1,
  schema: autoRetrySettingsSchema,
});

export type AutoRetrySettings = z.output<typeof autoRetrySettingsSchema>;

export const DEFAULT_SETTINGS: AutoRetrySettings = autoRetrySettingsSchema.parse({});

export type SettingsValidationResult =
  | { ok: true }
  | { ok: false; errors: Partial<Record<keyof AutoRetrySettings, string>> };

function validatePatternArray(
  arr: unknown,
  label: string,
): string | undefined {
  if (!Array.isArray(arr)) return `${label}必须是字符串数组`;
  if (arr.length > 50) return `${label}最多允许 50 条规则`;
  for (let i = 0; i < arr.length; i += 1) {
    const item = arr[i];
    if (typeof item !== "string" || item.length < 1 || item.length > 300) {
      return `${label}第 ${i + 1} 条长度必须在 1..300 之间`;
    }
    try {
      new RegExp(item);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `${label}第 ${i + 1} 条正则非法: ${msg}`;
    }
  }
  return undefined;
}

/**
 * 校验 AutoRetrySettings 全字段（覆盖 RULE-01 ~ RULE-08 数值边界、空退避数组、空白提示词及非法正则）。
 */
export function validateAutoRetrySettings(candidate: unknown): SettingsValidationResult {
  if (!candidate || typeof candidate !== "object") {
    return { ok: false, errors: { enabled: "配置对象无效" } };
  }
  const val = candidate as Record<string, unknown>;
  const errors: Partial<Record<keyof AutoRetrySettings, string>> = {};

  for (const boolKey of [
    "enabled",
    "enableMainSession",
    "enableSubagent",
    "notifyParentOnSubagentRetry",
    "autoDetectUnknownTransient",
  ] as const) {
    if (typeof val[boolKey] !== "boolean") {
      errors[boolKey] = `${boolKey} 必须是布尔值`;
    }
  }

  if (typeof val.maxRetries !== "number" || !Number.isInteger(val.maxRetries) || val.maxRetries < 1 || val.maxRetries > 20) {
    errors.maxRetries = "最大重试次数必须是 1..20 的整数";
  }

  if (!Array.isArray(val.backoffMs) || val.backoffMs.length < 1 || val.backoffMs.length > 20) {
    errors.backoffMs = "退避间隔数组不能为空且最多 20 项";
  } else {
    for (let i = 0; i < val.backoffMs.length; i += 1) {
      const ms = val.backoffMs[i];
      if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 500 || ms > 600_000) {
        errors.backoffMs = `退避间隔第 ${i + 1} 项必须是 500..600000 ms 的整数`;
        break;
      }
    }
  }

  if (
    typeof val.maxOfflineWaitSec !== "number" ||
    !Number.isInteger(val.maxOfflineWaitSec) ||
    val.maxOfflineWaitSec < 0 ||
    val.maxOfflineWaitSec > 1800
  ) {
    errors.maxOfflineWaitSec = "最大断网等待时长必须是 0..1800 秒的整数";
  }

  if (
    typeof val.probeIntervalSec !== "number" ||
    !Number.isInteger(val.probeIntervalSec) ||
    val.probeIntervalSec < 2 ||
    val.probeIntervalSec > 60
  ) {
    errors.probeIntervalSec = "探活间隔必须是 2..60 秒的整数";
  }

  if (
    typeof val.autoDetectMaxRetries !== "number" ||
    !Number.isInteger(val.autoDetectMaxRetries) ||
    val.autoDetectMaxRetries < 1 ||
    val.autoDetectMaxRetries > 10
  ) {
    errors.autoDetectMaxRetries = "自动识别单链上限必须是 1..10 的整数";
  }

  if (
    typeof val.maxRetryAfterSec !== "number" ||
    !Number.isInteger(val.maxRetryAfterSec) ||
    val.maxRetryAfterSec < 5 ||
    val.maxRetryAfterSec > 600
  ) {
    errors.maxRetryAfterSec = "Retry-After 钳制上限必须是 5..600 秒的整数";
  }

  const customErr = validatePatternArray(val.customMatchPatterns, "自定义匹配规则");
  if (customErr) errors.customMatchPatterns = customErr;

  const excludeErr = validatePatternArray(val.excludePatterns, "自定义排除规则");
  if (excludeErr) errors.excludePatterns = excludeErr;

  if (typeof val.retryPrompt !== "string" || val.retryPrompt.trim().length < 1 || val.retryPrompt.length > 1000) {
    errors.retryPrompt = "默认续跑提示词不能为空且不超过 1000 字符";
  }

  if (
    typeof val.toolAwareRetryPrompt !== "string" ||
    val.toolAwareRetryPrompt.trim().length < 1 ||
    val.toolAwareRetryPrompt.length > 1000
  ) {
    errors.toolAwareRetryPrompt = "工具防重续跑提示词不能为空且不超过 1000 字符";
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return { ok: true };
}

export type PatternRuleField = "customMatchPatterns" | "excludePatterns";

export type AddPatternRuleResult =
  | {
      ok: true;
      added: boolean;
      pattern: string;
      settings: AutoRetrySettings;
    }
  | {
      ok: false;
      added: false;
      pattern: string;
      settings: AutoRetrySettings;
      error: string;
    };

/**
 * 一键加白/加黑规则生成管线（RULE-07）：
 * 1) 先执行凭据脱敏 -> 2) 截断 <= 240 字符 -> 3) 转义正则元字符 ->
 * 4) 若转义后超过 300 字符，按源脱敏前缀安全收缩直至转义后 <= 300 -> 5) 去重写入并校验上限 50 条。
 */
export function addPatternRule(
  settings: AutoRetrySettings,
  field: PatternRuleField,
  rawSummary: string,
): AddPatternRuleResult {
  const sanitized = sanitizeErrorText(rawSummary);
  let candidate = truncateSummary(sanitized, 240);
  if (!candidate) {
    return { ok: false, added: false, pattern: "", settings, error: "错误摘要为空，无法生成规则" };
  }

  let pattern = escapeRegExp(candidate);
  // 若含大量元字符导致转义后超 300 字符，按源脱敏前缀安全收缩（避免切分反斜杠转义对造成非法正则）。
  while (pattern.length > 300 && candidate.length > 0) {
    candidate = candidate.slice(0, candidate.length - 1);
    pattern = escapeRegExp(candidate);
  }

  if (!pattern) {
    return { ok: false, added: false, pattern: "", settings, error: "规则前缀过短，无法生成有效规则" };
  }

  const existing = settings[field];
  if (existing.includes(pattern)) {
    return { ok: true, added: false, pattern, settings };
  }

  if (existing.length >= 50) {
    return {
      ok: false,
      added: false,
      pattern,
      settings,
      error: "规则数量已达上限（50 条）",
    };
  }

  return {
    ok: true,
    added: true,
    pattern,
    settings: {
      ...settings,
      [field]: [...existing, pattern],
    },
  };
}
