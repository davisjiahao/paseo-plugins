import { z } from "zod";

export const FRESH_TIP_KIND = "session-fresh-tip";
export const FRESH_TIP_VERSION = 1;

export const freshTipDataSchema = z.object({
  sourceAgentId: z.string(),
  contextTokens: z.number(),
  reason: z.string(),
  estimatedRecalcUsd: z.number(),
});

export type FreshTipData = z.infer<typeof freshTipDataSchema>;
