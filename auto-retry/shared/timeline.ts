import { z } from "zod";

export const AUTO_RETRY_CARD_KIND = "auto-retry-status";
export const AUTO_RETRY_CARD_VERSION = 1;

export const autoRetryCardStatusSchema = z.enum([
  "Probing",
  "BackingOff",
  "Retrying",
  "ReloadInterrupted",
  "Exhausted",
  "Recovered",
]);

export const autoRetryCardDataSchema = z.object({
  chainId: z.string(),
  agentId: z.string(),
  status: autoRetryCardStatusSchema,
  attempt: z.number().int().min(0),
  maxRetries: z.number().int().min(1),
  autoDetectAttempt: z.number().int().min(0),
  autoDetectMaxRetries: z.number().int().min(1),
  matchedBy: z.string(),
  sanitizedSummary: z.string(),
  scheduledDelayMs: z.number().int().min(0).optional(),
  reason: z.string().optional(),
  updatedAt: z.string(),
});

export type AutoRetryCardStatus = z.infer<typeof autoRetryCardStatusSchema>;
export type AutoRetryCardData = z.infer<typeof autoRetryCardDataSchema>;
