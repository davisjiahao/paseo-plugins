import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const sessionFreshSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  warnContextTokens: z.number().int().min(10_000).max(500_000).default(80_000),
  staleContextTokens: z.number().int().min(20_000).max(500_000).default(100_000),
  staleIdleMinutes: z.number().int().min(1).max(120).default(5),
  includeSummaryByDefault: z.boolean().default(true),
  archiveSourceByDefault: z.boolean().default(false),
  showTimelineTip: z.boolean().default(true),
});

export type SessionFreshSettings = z.infer<typeof sessionFreshSettingsSchema>;

export const DEFAULT_SETTINGS: SessionFreshSettings = {
  enabled: true,
  warnContextTokens: 80_000,
  staleContextTokens: 100_000,
  staleIdleMinutes: 5,
  includeSummaryByDefault: true,
  archiveSourceByDefault: false,
  showTimelineTip: true,
};

export const sessionFreshSettings = defineSettings({
  id: "settings",
  scope: "host",
  version: 1,
  schema: sessionFreshSettingsSchema,
});
