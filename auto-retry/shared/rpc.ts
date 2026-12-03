import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const historyEntrySchema = z.object({
  id: z.string(),
  fingerprint: z.string(),
  sanitizedSummary: z.string(),
  matchedBy: z.string(),
  outcomeKind: z.enum(["completed", "failed"]),
  agentId: z.string(),
  count: z.number().int().min(1),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
});

export type HistoryEntry = z.infer<typeof historyEntrySchema>;

export const getHistoryRpc = defineRpc({
  name: "get-history",
  input: z.object({}).strict(),
  output: z.object({
    entries: z.array(historyEntrySchema),
  }),
});

export const clearHistoryRpc = defineRpc({
  name: "clear-history",
  input: z.object({}).strict(),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const seedHistoryRpc = defineRpc({
  name: "seed-history",
  input: z.object({
    agentId: z.string(),
    matchedBy: z.string(),
    outcomeKind: z.enum(["completed", "failed"]),
    rawSummary: z.string(),
  }),
  output: z.object({
    ok: z.boolean(),
    entry: historyEntrySchema,
  }),
});
