import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

// 原因：定义 pi 与 grok 摘要 Runner 的默认模型常量；pi 默认置空（运行时自动探测可用轻量模型或回退 pi 全局默认），并保留旧值兼容识别以平滑迁移历史配置；业务背景：消除失效硬编码 magpie/group/normal；影响范围：Settings 与 summarizer。
export const PI_DEFAULT_SUMMARY_MODEL = "";
export const LEGACY_PI_DEFAULT_SUMMARY_MODEL = "magpie/group/normal";
export const GROK_DEFAULT_SUMMARY_MODEL = "grok-4.7";

// 原因：判断模型配置是否命中已下线的历史默认模型占位；业务背景：兼容磁盘遗留配置平滑回落自动探测；影响范围：resolveEffectiveSummaryModel 与 summarizer。
export function isLegacyPiSummaryModel(rawModel?: string | null): boolean {
  const trimmed = (rawModel ?? "").trim();
  return trimmed === LEGACY_PI_DEFAULT_SUMMARY_MODEL;
}

// 原因：定义 CONTRACT-SD001-01 全部 7 个宿主级设置字段及严格锁定边界（cooldown >= 300, maxPerTurn <= 2）；业务背景：前后端共用校验；影响范围：Settings 屏与服务端。
export const sessionDockSettingsSchema = z.object({
  summaryEnabled: z.boolean().default(true),
  summaryRunner: z.enum(["pi", "grok"]).default("pi"),
  summaryModel: z.string().default(PI_DEFAULT_SUMMARY_MODEL),
  summaryIntervalSec: z.number().int().min(60).max(900).default(180),
  autoSteerEnabled: z.boolean().default(false),
  autoSteerCooldownSec: z.number().int().min(300).max(3600).default(300),
  autoSteerMaxPerTurn: z.number().int().min(1).max(2).default(2),
});

export type SessionDockSettings = z.output<typeof sessionDockSettingsSchema>;

// 原因：使用 defineSettings 注册 session-dock 宿主作用域持久化配置；业务背景：CONTRACT-SD001-01；影响范围：服务端 registerSettings 与客户端 useSettings。
export const sessionDockSettings = defineSettings({
  id: "session-dock",
  scope: "host",
  version: 1,
  schema: sessionDockSettingsSchema,
});

// 原因：根据当前所选 summaryRunner 动态解析有效模型（空值、旧失效默认模型或仍停留在另一 runner 默认值时自动回退）；业务背景：DEC-SD001-05；影响范围：Settings 与 summarizer。
export function resolveEffectiveSummaryModel(
  runner: "pi" | "grok",
  rawModel?: string | null,
): string {
  const trimmed = (rawModel ?? "").trim();
  if (runner === "grok") {
    if (!trimmed || trimmed === PI_DEFAULT_SUMMARY_MODEL || isLegacyPiSummaryModel(trimmed)) {
      return GROK_DEFAULT_SUMMARY_MODEL;
    }
    return trimmed;
  }
  if (!trimmed || trimmed === GROK_DEFAULT_SUMMARY_MODEL || isLegacyPiSummaryModel(trimmed)) {
    return PI_DEFAULT_SUMMARY_MODEL;
  }
  return trimmed;
}
