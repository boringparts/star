import { z } from "zod";

import {
  isoTimestampSchema,
  ledgerIdSchema,
  nodeIdSchema,
  sessionIdSchema,
  snapshotIdSchema,
  turnIdSchema,
} from "./identifiers.ts";
import { harnessSchema, modelSchema, providerSchema } from "./target.ts";

export const quotaWindowScopeSchema = z.enum([
  "account",
  "provider",
  "pool",
  "unknown",
]);
export type QuotaWindowScope = z.output<typeof quotaWindowScopeSchema>;

export const quotaWindowSchema = z.object({
  scope: quotaWindowScopeSchema,
  provider: providerSchema.optional(),
  pool: z.string().min(1).optional(),
  windowKey: z.string().min(1),
  windowDurationMins: z.number().int().positive().optional(),
  usedPercent: z.number().min(0).max(100).optional(),
  remainingPercent: z.number().min(0).max(100).optional(),
  limited: z.boolean().optional(),
  resetsAt: isoTimestampSchema.optional(),
  nativeFields: z.record(z.string(), z.unknown()).optional(),
});
export type QuotaWindow = z.output<typeof quotaWindowSchema>;

export const quotaSnapshotSchema = z.object({
  snapshotId: snapshotIdSchema,
  nodeId: nodeIdSchema,
  harness: harnessSchema,
  observedAt: isoTimestampSchema,
  authError: z.string().min(1).optional(),
  rateLimitError: z.string().min(1).optional(),
  windows: z.array(quotaWindowSchema),
});
export type QuotaSnapshot = z.output<typeof quotaSnapshotSchema>;

export const quotaRefreshOutcomeSchema = z.enum([
  "updated",
  "no_data",
  "probe_failed",
]);
export type QuotaRefreshOutcome = z.output<typeof quotaRefreshOutcomeSchema>;

export const harnessQuotaStateSchema = z.object({
  harness: harnessSchema,
  lastRefreshAt: isoTimestampSchema.optional(),
  lastRefreshOutcome: quotaRefreshOutcomeSchema.optional(),
  lastRefreshError: z.string().min(1).optional(),
  lastValidObservedAt: isoTimestampSchema.optional(),
  lastValidWindows: z.array(quotaWindowSchema).optional(),
  rateLimitObservedAt: isoTimestampSchema.optional(),
  rateLimitError: z.string().min(1).optional(),
  authErrorObservedAt: isoTimestampSchema.optional(),
  authError: z.string().min(1).optional(),
});
export type HarnessQuotaState = z.output<typeof harnessQuotaStateSchema>;

export const tokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  cacheWriteInputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  reasoningOutputTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
});
export type TokenUsage = z.output<typeof tokenUsageSchema>;

export const usageCostSourceSchema = z.enum([
  "harness_reported_actual",
  "harness_reported_estimate",
  "harness_reported_unknown",
]);
export type UsageCostSource = z.output<typeof usageCostSourceSchema>;

export const usageCostSchema = z.object({
  rawAmount: z.number().nonnegative(),
  currency: z.string().min(1),
  source: usageCostSourceSchema,
});
export type UsageCost = z.output<typeof usageCostSchema>;

export const usageLedgerEntrySchema = z.object({
  ledgerId: ledgerIdSchema,
  nodeId: nodeIdSchema,
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  harness: harnessSchema,
  harnessVersion: z.string().min(1).optional(),
  provider: providerSchema.optional(),
  model: modelSchema.optional(),
  nativeStepId: z.string().min(1).optional(),
  observedAt: isoTimestampSchema,
  tokens: tokenUsageSchema.optional(),
  usageIncomplete: z.boolean().optional(),
  cost: usageCostSchema.optional(),
  quotaSnapshotId: snapshotIdSchema.optional(),
  nativeUsage: z.unknown().optional(),
});
export type UsageLedgerEntry = z.output<typeof usageLedgerEntrySchema>;
