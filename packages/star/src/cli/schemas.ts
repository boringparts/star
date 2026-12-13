import {
  agentSessionSchema,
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
  requestIdSchema,
  sessionIdSchema,
  turnErrorSchema,
  turnIdSchema,
  turnSchema,
  turnStatusSchema,
  urlSafeIdSchema,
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
  harnesses: z.array(harnessHealthSchema),
  models: z.array(catalogModelSchema),
});

export const invokeInputSchema = z.object({
  harness: harnessSchema,
  model: modelSchema,
  effort: effortSchema.optional(),
  workspace: z.enum(["inherit"]),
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
  archiveMode: archiveModeSchema,
  idempotentReplay: z.boolean(),
});

export const invokeCompletedOutputSchema = z.object({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  status: z.literal("completed"),
  executionTarget: executionTargetSchema,
  effortSelection: effortSelectionSchema,
  observedTarget: observedTargetSchema.optional(),
  resultText: z.string().optional(),
  archiveMode: archiveModeSchema,
  idempotentReplay: z.boolean(),
});

export const statusInputSchema = z.object({
  id: urlSafeIdSchema,
});

export const sessionStatusOutputSchema = z.object({
  kind: z.literal("session"),
  session: agentSessionSchema,
  latestTurn: turnSchema.optional(),
  toolCallsCount: z.number().int().nonnegative(),
  transcriptGapsCount: z.number().int().nonnegative(),
});

export const turnStatusOutputSchema = z.object({
  kind: z.literal("turn"),
  session: agentSessionSchema,
  turn: turnSchema,
  toolCallsCount: z.number().int().nonnegative(),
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

export const closeOutputSchema = z.object({
  session: agentSessionSchema,
  worktreeRetained: z.boolean(),
  preservedGitRef: z.string().min(1).optional(),
});

export const doctorInputSchema = z.object({
  cwd: z.string().min(1).optional(),
  refresh: z.boolean().optional(),
});

export const doctorOutputSchema = z.object({
  ok: z.boolean(),
  diagnostics: daemonDiagnosticsSchema,
});

export const cliFailurePayloadSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  sessionId: sessionIdSchema.optional(),
  turnId: turnIdSchema.optional(),
  status: turnStatusSchema.optional(),
  error: turnErrorSchema.optional(),
});

export const notFoundFailurePayloadSchema = z.object({
  id: z.string().min(1),
  message: z.string().min(1),
});
