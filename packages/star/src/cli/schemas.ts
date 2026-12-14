import {
  agentSessionLifecycleSchema,
  agentSessionSchema,
  agentSessionSummaryStatusSchema,
  archiveModeSchema,
  catalogModelSchema,
  daemonDiagnosticsSchema,
  effortSchema,
  effortSelectionSchema,
  executionTargetSchema,
  harnessHealthSchema,
  harnessSchema,
  isoTimestampSchema,
  milestoneEventSchema,
  modelSchema,
  nodeIdSchema,
  observedTargetSchema,
  quotaResponseSchema,
  requestIdSchema,
  retainedWorktreeEntrySchema,
  sessionIdSchema,
  targetDivergenceSchema,
  turnErrorSchema,
  turnIdSchema,
  turnSchema,
  turnStatusSchema,
  urlSafeIdSchema,
  workspaceModeSchema,
  workspaceSchema,
  worktreeRetentionReasonSchema,
} from "@star/protocol";
import { z } from "zod";

export const modelsInputSchema = z.object({
  cwd: z.string().min(1).optional(),
  refresh: z.boolean().default(false),
});

export const modelsOutputSchema = z.object({
  nodeId: nodeIdSchema,
  observedAt: isoTimestampSchema,
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  archiveConfigError: z.string().min(1).optional(),
  harnesses: z.array(harnessHealthSchema),
  models: z.array(catalogModelSchema),
});

export const createInputSchema = z.object({
  harness: harnessSchema,
  model: modelSchema,
  effort: effortSchema.optional(),
  workspace: workspaceModeSchema,
  cwd: z.string().min(1).optional(),
  requestId: requestIdSchema.optional(),
});

export const createOutputSchema = z.object({
  sessionId: sessionIdSchema,
  lifecycle: agentSessionLifecycleSchema,
  summaryStatus: agentSessionSummaryStatusSchema,
  executionTarget: executionTargetSchema,
  effortSelection: effortSelectionSchema,
  workspace: workspaceSchema,
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  turnCount: z.number().int().nonnegative(),
  idempotentReplay: z.boolean(),
});

export const sendInputSchema = z.object({
  id: sessionIdSchema,
  prompt: z.string().min(1),
  detach: z.boolean().default(false),
  requestId: requestIdSchema.optional(),
});

export const invokeInputSchema = z.object({
  harness: harnessSchema,
  model: modelSchema,
  effort: effortSchema.optional(),
  workspace: workspaceModeSchema,
  cwd: z.string().min(1).optional(),
  prompt: z.string().min(1),
  detach: z.boolean().default(false),
  requestId: requestIdSchema.optional(),
});

export const invokeAcceptedOutputSchema = z.object({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  status: turnStatusSchema,
  executionTarget: executionTargetSchema,
  effortSelection: effortSelectionSchema,
  workspace: workspaceSchema,
  observedTarget: observedTargetSchema.optional(),
  targetDivergence: targetDivergenceSchema.optional(),
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  idempotentReplay: z.boolean(),
});

export const invokeCompletedOutputSchema = z.object({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  status: z.literal("completed"),
  executionTarget: executionTargetSchema,
  effortSelection: effortSelectionSchema,
  workspace: workspaceSchema,
  observedTarget: observedTargetSchema.optional(),
  targetDivergence: targetDivergenceSchema.optional(),
  resultText: z.string().optional(),
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  idempotentReplay: z.boolean(),
});

export const interruptInputSchema = z.object({
  id: urlSafeIdSchema,
  turn: turnIdSchema.optional(),
});

export const interruptOutputSchema = z.object({
  turnId: turnIdSchema,
  sessionId: sessionIdSchema,
  status: turnStatusSchema,
});

export const waitInputSchema = z.object({
  all: z.boolean().default(false),
  any: z.boolean().default(false),
  targets: z.array(urlSafeIdSchema).min(1),
});

export const waitOutputSchema = z.object({
  satisfied: z.boolean(),
  mode: z.enum(["all", "any"]),
  turns: z.array(turnSchema),
  unknownTurnIds: z.array(turnIdSchema),
  pendingTurnIds: z.array(turnIdSchema),
});

export const statusInputSchema = z.object({
  id: urlSafeIdSchema,
});

export const archiveSyncStatusSchema = z.object({
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  state: z.enum(["local_only", "pending", "confirmed"]),
  pendingCount: z.number().int().nonnegative(),
  pendingBytes: z.number().int().nonnegative(),
  lastSyncAt: isoTimestampSchema.optional(),
  lastSyncError: z.string().min(1).optional(),
});

export const sessionStatusOutputSchema = z.object({
  kind: z.literal("session"),
  session: agentSessionSchema,
  latestTurn: turnSchema.optional(),
  toolCallsCount: z.number().int().nonnegative(),
  transcriptGapsCount: z.number().int().nonnegative(),
  archiveSync: archiveSyncStatusSchema.optional(),
});

export const turnStatusOutputSchema = z.object({
  kind: z.literal("turn"),
  session: agentSessionSchema,
  turn: turnSchema,
  toolCallsCount: z.number().int().nonnegative(),
  archiveSync: archiveSyncStatusSchema.optional(),
});

export const listInputSchema = z.object({
  cwd: z.string().min(1).optional(),
  allRepos: z.boolean().default(false),
  includeClosed: z.boolean().default(false),
  all: z.boolean().default(false),
});

export const listOutputSchema = z.object({
  items: z.array(agentSessionSchema),
});

export const logsInputSchema = z.object({
  id: urlSafeIdSchema,
  tail: z
    .string()
    .regex(/^[1-9]\d*$/u, "Must be a positive integer.")
    .optional(),
  follow: z.boolean().default(false),
});

export const milestoneRecordSchema = milestoneEventSchema;

export const closeInputSchema = z.object({
  id: urlSafeIdSchema,
  force: z.boolean().default(false),
  keepWorktree: z.boolean().default(false),
});

export const killInputSchema = z.object({
  id: urlSafeIdSchema,
  keepWorktree: z.boolean().default(false),
});

export const closeOutputSchema = z.object({
  session: agentSessionSchema,
  worktreeRetained: z.boolean(),
  worktreePath: z.string().min(1).optional(),
  worktreeRetainedReason: worktreeRetentionReasonSchema.optional(),
  worktreeRetainedDetail: z.string().min(1).optional(),
  preservedGitRef: z.string().min(1).optional(),
});

export const gcInputSchema = z.object({
  idleMs: z
    .string()
    .regex(/^\d+$/u, "Must be a non-negative integer.")
    .optional(),
});

export const gcOutputSchema = z.object({
  nodeId: nodeIdSchema,
  observedAt: isoTimestampSchema,
  evictedWorkerCount: z.number().int().nonnegative(),
  evictedWorkerPids: z.array(z.number().int().positive()),
  removedWorktreePaths: z.array(z.string().min(1)),
  retainedWorktreePaths: z.array(z.string().min(1)),
  retainedWorktrees: z.array(retainedWorktreeEntrySchema).optional(),
  preservedGitRefs: z.array(z.string().min(1)),
});

export const doctorInputSchema = z.object({
  cwd: z.string().min(1).optional(),
  refresh: z.boolean().optional(),
});

export const doctorOutputSchema = z.object({
  ok: z.boolean(),
  diagnostics: daemonDiagnosticsSchema,
});

export const quotaInputSchema = z.object({
  refresh: z.boolean().default(false),
});

export const quotaOutputSchema = quotaResponseSchema;

export const cliFailurePayloadSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  sessionId: sessionIdSchema.optional(),
  turnId: turnIdSchema.optional(),
  status: turnStatusSchema.optional(),
  observedTarget: observedTargetSchema.optional(),
  targetDivergence: targetDivergenceSchema.optional(),
  error: turnErrorSchema.optional(),
});

export const notFoundFailurePayloadSchema = z.object({
  id: z.string().min(1),
  message: z.string().min(1),
});
