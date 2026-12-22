import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const freshStatusSchema = z.enum(["ok", "warm", "stale", "heavy"]);

export const getSessionHealthRpc = defineRpc({
  name: "fresh.health",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: z.object({
    agentId: z.string(),
    isMainSession: z.boolean(),
    contextTokens: z.number(),
    maxTokens: z.number().nullable(),
    lastTurnAtMs: z.number().nullable(),
    idleMinutes: z.number(),
    status: freshStatusSchema,
    estimatedRecalcUsd: z.number(),
    muted: z.boolean(),
    reason: z.string(),
  }),
});

export const splitSessionRpc = defineRpc({
  name: "fresh.split",
  input: z.object({
    sourceAgentId: z.string().min(1),
    draftPrompt: z.string().optional(),
    includeSummary: z.boolean().optional(),
    archiveSource: z.boolean().optional(),
    customTitle: z.string().optional(),
  }),
  output: z.object({
    newAgentId: z.string(),
    workspaceId: z.string().nullable(),
    title: z.string(),
    includedSummary: z.boolean(),
    archivedSource: z.boolean(),
  }),
});

export const muteSessionRpc = defineRpc({
  name: "fresh.mute",
  input: z.object({
    agentId: z.string().min(1),
    muted: z.boolean(),
  }),
  output: z.object({
    agentId: z.string(),
    muted: z.boolean(),
  }),
});
