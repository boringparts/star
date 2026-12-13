import { z } from "zod";

import { rawCatalogSchema } from "./catalog.ts";
import { daemonDiagnosticsSchema } from "./diagnostics.ts";
import {
  attachmentIdSchema,
  entryIdSchema,
  isoTimestampSchema,
  nodeIdSchema,
  requestIdSchema,
  sessionIdSchema,
  turnIdSchema,
} from "./identifiers.ts";
import { milestoneEventSchema } from "./milestone.ts";
import { agentSessionSchema, turnSchema } from "./session.ts";
import {
  effortSchema,
  harnessSchema,
  modelSchema,
  observedTargetSchema,
} from "./target.ts";
import {
  toolCallSchema,
  transcriptAttachmentRefSchema,
  transcriptEntryIndexSchema,
  transcriptRecordSchema,
} from "./transcript.ts";
import { quotaSnapshotSchema, usageLedgerEntrySchema } from "./usage.ts";
import { workspaceModeSchema } from "./workspace.ts";

export const validationErrorBodySchema = z.object({
  code: z.enum(["INVALID_CONTENT_TYPE", "VALIDATION_ERROR"]),
  message: z.string().min(1),
  issues: z
    .array(
      z.object({
        path: z.array(z.string()),
        message: z.string(),
      }),
    )
    .optional(),
});
export type ValidationErrorBody = z.output<typeof validationErrorBodySchema>;

export const daemonErrorBodySchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  existingSessionId: sessionIdSchema.optional(),
  existingTurnId: turnIdSchema.optional(),
});
export type DaemonErrorBody = z.output<typeof daemonErrorBodySchema>;

export const createSessionRequestSchema = z.strictObject({
  harness: harnessSchema,
  model: modelSchema,
  effort: effortSchema.optional(),
  workspace: workspaceModeSchema,
  cwd: z.string().min(1),
  requestId: requestIdSchema.optional(),
});
export type CreateSessionRequest = z.output<typeof createSessionRequestSchema>;

export const createSessionResponseSchema = z.object({
  session: agentSessionSchema,
  idempotentReplay: z.boolean(),
});
export type CreateSessionResponse = z.output<
  typeof createSessionResponseSchema
>;

export const sendTurnRequestSchema = z.strictObject({
  prompt: z.string().min(1),
  requestId: requestIdSchema.optional(),
});
export type SendTurnRequest = z.output<typeof sendTurnRequestSchema>;

export const invokeRequestSchema = z.object({
  harness: harnessSchema,
  model: modelSchema,
  effort: effortSchema.optional(),
  workspace: workspaceModeSchema,
  cwd: z.string().min(1),
  prompt: z.string().min(1),
  requestId: requestIdSchema.optional(),
});
export type InvokeRequest = z.output<typeof invokeRequestSchema>;

export const invokeResponseSchema = z.object({
  session: agentSessionSchema,
  turn: turnSchema,
  idempotentReplay: z.boolean(),
});
export type InvokeResponse = z.output<typeof invokeResponseSchema>;

export const sendTurnResponseSchema = invokeResponseSchema;
export type SendTurnResponse = InvokeResponse;

export const modelsQuerySchema = z.object({
  cwd: z.string().min(1),
  refresh: z.enum(["true", "false"]).optional(),
});
export type ModelsQuery = z.output<typeof modelsQuerySchema>;

export const sessionListQuerySchema = z.object({
  cwd: z.string().min(1).optional(),
  allRepos: z.enum(["true", "false"]).optional(),
  includeClosed: z.enum(["true", "false"]).optional(),
});
export type SessionListQuery = z.output<typeof sessionListQuerySchema>;

export const sessionListResponseSchema = z.object({
  items: z.array(agentSessionSchema),
});
export type SessionListResponse = z.output<typeof sessionListResponseSchema>;

export const waitRequestSchema = z.object({
  targets: z.array(z.string().min(1)).min(1),
  mode: z.enum(["all", "any"]),
  timeoutMs: z.number().int().positive().max(300_000).optional(),
});
export type WaitRequest = z.output<typeof waitRequestSchema>;

export const waitResponseSchema = z.object({
  satisfied: z.boolean(),
  mode: z.enum(["all", "any"]),
  turns: z.array(turnSchema),
  unknownTurnIds: z.array(turnIdSchema),
  pendingTurnIds: z.array(turnIdSchema),
});
export type WaitResponse = z.output<typeof waitResponseSchema>;

export const interruptResponseSchema = z.object({
  turnId: turnIdSchema,
  sessionId: sessionIdSchema,
  status: turnSchema.shape.status,
});
export type InterruptResponse = z.output<typeof interruptResponseSchema>;

export const milestonesQuerySchema = z.object({
  tail: z
    .string()
    .regex(/^[1-9]\d*$/u, "tail must be a positive integer.")
    .transform(Number)
    .optional(),
  afterSeq: z
    .string()
    .regex(/^\d+$/u, "afterSeq must be a non-negative integer.")
    .transform(Number)
    .optional(),
  follow: z.enum(["true", "false"]).optional(),
});
export type MilestonesQuery = z.output<typeof milestonesQuerySchema>;

export const milestonesListResponseSchema = z.object({
  sessionId: sessionIdSchema,
  items: z.array(milestoneEventSchema),
});
export type MilestonesListResponse = z.output<
  typeof milestonesListResponseSchema
>;

export const closeRequestSchema = z.strictObject({
  force: z.boolean().optional(),
  keepWorktree: z.boolean().optional(),
});
export type CloseRequest = z.output<typeof closeRequestSchema>;

export const closeReceiptSchema = z.object({
  session: agentSessionSchema,
  worktreeRetained: z.boolean(),
  preservedGitRef: z.string().min(1).optional(),
});
export type CloseReceipt = z.output<typeof closeReceiptSchema>;

export const gcRequestSchema = z.strictObject({
  idleWorkerMaxAgeMs: z.number().int().nonnegative().optional(),
});
export type GcRequest = z.output<typeof gcRequestSchema>;

export const gcResponseSchema = z.object({
  nodeId: nodeIdSchema,
  observedAt: isoTimestampSchema,
  evictedWorkerCount: z.number().int().nonnegative(),
  evictedWorkerPids: z.array(z.number().int().positive()),
  removedWorktreePaths: z.array(z.string().min(1)),
  retainedWorktreePaths: z.array(z.string().min(1)),
  preservedGitRefs: z.array(z.string().min(1)),
});
export type GcResponse = z.output<typeof gcResponseSchema>;

export const sessionDetailResponseSchema = z.object({
  session: agentSessionSchema,
  turns: z.array(turnSchema),
  latestTurn: turnSchema.optional(),
  toolCalls: z.array(toolCallSchema),
  transcriptEntries: z.array(transcriptEntryIndexSchema),
  transcriptGapsCount: z.number().int().nonnegative(),
});
export type SessionDetailResponse = z.output<
  typeof sessionDetailResponseSchema
>;

export const turnDetailResponseSchema = z.object({
  session: agentSessionSchema,
  turn: turnSchema,
  toolCalls: z.array(toolCallSchema),
  transcriptEntries: z.array(transcriptEntryIndexSchema),
});
export type TurnDetailResponse = z.output<typeof turnDetailResponseSchema>;

export const sessionTranscriptQuerySchema = z.object({
  turnId: turnIdSchema.optional(),
});
export type SessionTranscriptQuery = z.output<
  typeof sessionTranscriptQuerySchema
>;

export const sessionTranscriptResponseSchema = z.object({
  sessionId: sessionIdSchema,
  items: z.array(transcriptEntryIndexSchema),
  uniqueBlobCount: z.number().int().nonnegative(),
  totalBlobBytes: z.number().int().nonnegative(),
  toolCalls: z.array(toolCallSchema),
});
export type SessionTranscriptResponse = z.output<
  typeof sessionTranscriptResponseSchema
>;

export const sessionLedgerResponseSchema = z.object({
  sessionId: sessionIdSchema,
  items: z.array(usageLedgerEntrySchema),
});
export type SessionLedgerResponse = z.output<
  typeof sessionLedgerResponseSchema
>;

export const doctorRequestSchema = z.object({
  cwd: z.string().min(1).optional(),
  refresh: z.boolean().optional(),
});
export type DoctorRequest = z.output<typeof doctorRequestSchema>;

export const doctorResponseSchema = z.object({
  ok: z.boolean(),
  diagnostics: daemonDiagnosticsSchema,
});
export type DoctorResponse = z.output<typeof doctorResponseSchema>;

export const quotaQuerySchema = z.object({
  refresh: z.enum(["true", "false"]).optional(),
});
export type QuotaQuery = z.output<typeof quotaQuerySchema>;

export const quotaResponseSchema = z.object({
  nodeId: nodeIdSchema,
  observedAt: isoTimestampSchema,
  snapshots: z.array(quotaSnapshotSchema),
});
export type QuotaResponse = z.output<typeof quotaResponseSchema>;

export const hubIngestFactKindSchema = z.enum([
  "blob",
  "attachment",
  "session",
  "turn",
  "transcript_entry",
  "tool_call",
  "milestone",
  "usage_ledger",
  "quota_snapshot",
  "catalog",
  "diagnostics",
]);
export type HubIngestFactKind = z.output<typeof hubIngestFactKindSchema>;

export const hubIngestBlobSchema = z.strictObject({
  blobHash: z.string().min(1),
  byteLength: z.number().int().nonnegative(),
  encoding: z.literal("base64"),
  contentBase64: z.string(),
});
export type HubIngestBlob = z.output<typeof hubIngestBlobSchema>;

export const hubIngestAttachmentSchema = z.strictObject({
  ...transcriptAttachmentRefSchema.shape,
  sessionId: sessionIdSchema,
  turnId: turnIdSchema.optional(),
  blobHash: z.string().min(1).optional(),
});
export type HubIngestAttachment = z.output<typeof hubIngestAttachmentSchema>;

export const hubIngestBatchRequestSchema = z.strictObject({
  nodeId: nodeIdSchema,
  sentAt: isoTimestampSchema,
  blobs: z.array(hubIngestBlobSchema),
  attachments: z.array(hubIngestAttachmentSchema),
  sessions: z.array(
    z.strictObject({
      factHash: z.string().min(1),
      session: agentSessionSchema,
    }),
  ),
  turns: z.array(
    z.strictObject({
      factHash: z.string().min(1),
      turn: turnSchema,
      observedTarget: observedTargetSchema.optional(),
    }),
  ),
  transcriptEntries: z.array(
    z.strictObject({
      factHash: z.string().min(1),
      entry: transcriptRecordSchema,
    }),
  ),
  toolCalls: z.array(
    z.strictObject({
      factHash: z.string().min(1),
      toolCall: toolCallSchema,
    }),
  ),
  milestones: z.array(
    z.strictObject({
      factHash: z.string().min(1),
      milestone: milestoneEventSchema,
    }),
  ),
  usageLedger: z.array(
    z.strictObject({
      factHash: z.string().min(1),
      entry: usageLedgerEntrySchema,
    }),
  ),
  quotaSnapshots: z.array(quotaSnapshotSchema),
  catalog: rawCatalogSchema.optional(),
  diagnostics: daemonDiagnosticsSchema.optional(),
});
export type HubIngestBatchRequest = z.output<
  typeof hubIngestBatchRequestSchema
>;

export const hubIngestBatchAckSchema = z.object({
  acked: z.array(
    z.object({
      factKind: hubIngestFactKindSchema,
      factId: z.string().min(1),
      factHash: z.string().min(1),
    }),
  ),
  unconfirmed: z.array(
    z.object({
      factKind: hubIngestFactKindSchema,
      factId: z.string().min(1),
      reason: z.enum(["MISSING_BLOB_OR_ATTACHMENT", "UNCONFIRMED"]),
    }),
  ),
  conflicts: z.array(
    z.object({
      factKind: hubIngestFactKindSchema,
      factId: z.string().min(1),
      existingFactHash: z.string().min(1),
      incomingFactHash: z.string().min(1),
    }),
  ),
});
export type HubIngestBatchAck = z.output<typeof hubIngestBatchAckSchema>;

export const hubErrorBodySchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
});
export type HubErrorBody = z.output<typeof hubErrorBodySchema>;

export const hubTranscriptSliceQuerySchema = z.object({
  cursor: z
    .string()
    .regex(/^\d+$/u, "cursor must be a non-negative integer.")
    .transform(Number)
    .optional(),
  limit: z
    .string()
    .regex(/^[1-9]\d*$/u, "limit must be a positive integer.")
    .transform(Number)
    .optional(),
});
export type HubTranscriptSliceQuery = z.output<
  typeof hubTranscriptSliceQuerySchema
>;

export const hubNodeDetailResponseSchema = z.object({
  nodeId: nodeIdSchema,
  lastHeartbeatAt: isoTimestampSchema,
  diagnosticsObservedAt: isoTimestampSchema.optional(),
  catalogObservedAt: isoTimestampSchema.optional(),
  diagnostics: daemonDiagnosticsSchema.optional(),
  catalog: rawCatalogSchema.optional(),
  quotaSnapshots: z.array(quotaSnapshotSchema),
  sessions: z.array(agentSessionSchema),
  sessionsCount: z.number().int().nonnegative(),
});
export type HubNodeDetailResponse = z.output<
  typeof hubNodeDetailResponseSchema
>;

export const hubSessionDetailResponseSchema = z.object({
  session: agentSessionSchema,
  turns: z.array(turnSchema),
  latestTurn: turnSchema.optional(),
  toolCalls: z.array(toolCallSchema),
  transcriptEntries: z.array(transcriptEntryIndexSchema),
  transcriptEntriesTotalCount: z.number().int().nonnegative(),
  nextTranscriptCursor: z.string().min(1).optional(),
  transcriptGapsCount: z.number().int().nonnegative(),
  milestones: z.array(milestoneEventSchema),
  usageLedger: z.array(usageLedgerEntrySchema),
});
export type HubSessionDetailResponse = z.output<
  typeof hubSessionDetailResponseSchema
>;

export const hubTurnDetailResponseSchema = z.object({
  session: agentSessionSchema,
  turn: turnSchema,
  toolCalls: z.array(toolCallSchema),
  transcriptEntries: z.array(transcriptEntryIndexSchema),
  transcriptEntriesTotalCount: z.number().int().nonnegative(),
  nextTranscriptCursor: z.string().min(1).optional(),
  transcriptGapsCount: z.number().int().nonnegative(),
  milestones: z.array(milestoneEventSchema),
  usageLedger: z.array(usageLedgerEntrySchema),
});
export type HubTurnDetailResponse = z.output<
  typeof hubTurnDetailResponseSchema
>;

export const attachmentIdParamSchema = z.object({
  attachmentId: attachmentIdSchema,
});
export const entryIdParamSchema = z.object({
  entryId: entryIdSchema,
});
export const nodeIdParamSchema = z.object({
  nodeId: nodeIdSchema,
});
export const sessionIdParamSchema = z.object({
  sessionId: sessionIdSchema,
});
export const turnIdParamSchema = z.object({
  turnId: turnIdSchema,
});
