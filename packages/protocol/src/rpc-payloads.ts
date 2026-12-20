import { z } from "zod";

import {
  archiveFactSchema,
  archiveFactTypeSchema,
  factIdSchema,
  sessionStateFactSchema,
  sha256HexSchema,
  worktreeReclamationFactSchema,
} from "./archive-fact.ts";
import {
  catalogModelSchema,
  harnessHealthSchema,
  rawCatalogSchema,
} from "./catalog.ts";
import {
  daemonDiagnosticsSchema,
  daemonStopBlockerSchema,
  doctorArchiveSummarySchema,
  doctorConfigReportSchema,
  doctorHarnessesSummarySchema,
  doctorNodeSummarySchema,
  doctorOverallStatusSchema,
  doctorSnapshotStatusSchema,
  doctorStorageSummarySchema,
  effectiveArchiveSourceSchema,
  hubOutboxAuthStateSchema,
  ignoredLegacyUnknownTurnSchema,
} from "./diagnostics.ts";
import {
  attachmentIdSchema,
  entryIdSchema,
  isoTimestampSchema,
  nodeIdSchema,
  requestIdSchema,
  sessionIdSchema,
  toolCallIdSchema,
  turnIdSchema,
  urlSafeIdSchema,
} from "./identifiers.ts";
import {
  MAX_MILESTONE_AFTER_SEQ,
  MAX_MILESTONES_TAIL,
  milestoneEventSchema,
} from "./milestone.ts";
import {
  agentSessionLifecycleSchema,
  agentSessionSchema,
  agentSessionSummaryStatusSchema,
  archiveModeSchema,
  archiveNoticeSchema,
  observationGapSchema,
  replyDeliveryStatusSchema,
  turnErrorSchema,
  turnSchema,
  turnStatusSchema,
  turnSummarySchema,
  type ArchiveNotice,
} from "./session.ts";
import {
  effortSchema,
  effortSelectionSchema,
  executionTargetSchema,
  harnessSchema,
  modelSchema,
  observedTargetSchema,
  providerSchema,
} from "./target.ts";
import {
  archivedTicketChangeOriginSchema,
  archivedTicketErrorSchema,
  archivedTicketFileStateSchema,
  archivedTicketGapSchema,
  archivedTicketObservationCompletenessSchema,
  ticketBatchRefSchema,
  ticketGraphIdSchema,
  ticketHistoryStateSchema,
  ticketIdSchema,
  ticketObservationGraphConfigSchema,
  ticketObservationIdSchema,
  ticketObservationOperationSchema,
  ticketObservationReplicaSchema,
} from "./tickets.ts";
import {
  toolCallSchema,
  toolCallStatusSchema,
  transcriptAttachmentRefSchema,
  transcriptEntryIndexSchema,
  transcriptToolCallSchema,
} from "./transcript.ts";
import {
  harnessQuotaStateSchema,
  quotaSnapshotSchema,
  usageLedgerEntrySchema,
} from "./usage.ts";
import {
  reclaimedWorktreeEntrySchema,
  retainedWorktreeEntrySchema,
  workspaceModeSchema,
  workspaceSchema,
  worktreeReclamationEvidenceSchema,
  worktreeRetentionReasonSchema,
} from "./workspace.ts";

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
  sessionId: sessionIdSchema.optional(),
  turnId: turnIdSchema.optional(),
  toolCallId: toolCallIdSchema.optional(),
  reason: z.string().min(1).optional(),
  attachment: transcriptAttachmentRefSchema.optional(),
  blockingTurns: z.array(daemonStopBlockerSchema).optional(),
  ignoredLegacyUnknownTurnIds: z.array(turnIdSchema).optional(),
  ignoredLegacyUnknownTurns: z.array(ignoredLegacyUnknownTurnSchema).optional(),
  lockedHubUrl: z.string().min(1).optional(),
  requestedHubUrl: z.string().min(1).optional(),
  pendingOutboxCount: z.number().int().nonnegative().optional(),
  openSessionIds: z.array(sessionIdSchema).optional(),
  pendingWorktreeSessionIds: z.array(sessionIdSchema).optional(),
});
export type DaemonErrorBody = z.output<typeof daemonErrorBodySchema>;

/**
 * Sanitised archival-intent metadata forwarded by a client CLI or SDK caller.
 * Never carries plaintext Hub tokens or credential-bearing URLs.
 */
export const callerArchiveIntentSchema = z.strictObject({
  hubUrlPresent: z.boolean(),
  hubUrl: z.string().min(1).optional(),
  hubUrlError: z.string().min(1).optional(),
  ingestTokenPresent: z.boolean(),
  ingestTokenFingerprint: z
    .string()
    .regex(/^[0-9a-f]{16,64}$/iu)
    .optional(),
  ingestTokenError: z.string().min(1).optional(),
});

export type CallerArchiveIntent = z.infer<typeof callerArchiveIntentSchema>;

export { archiveNoticeSchema, type ArchiveNotice };

export const createSessionRequestSchema = z.strictObject({
  harness: harnessSchema,
  model: modelSchema,
  effort: effortSchema.optional(),
  workspace: workspaceModeSchema,
  cwd: z.string().min(1),
  allowNestedDispatch: z.boolean().optional(),
  requestId: requestIdSchema.optional(),
  callerArchiveIntent: callerArchiveIntentSchema.optional(),
});
export type CreateSessionRequest = z.output<typeof createSessionRequestSchema>;

export const createSessionResponseSchema = z.object({
  session: agentSessionSchema,
  idempotentReplay: z.boolean(),
  reused: z.boolean().optional(),
  archiveNotice: archiveNoticeSchema.optional(),
});
export type CreateSessionResponse = z.output<
  typeof createSessionResponseSchema
>;

export const sendTurnRequestSchema = z.strictObject({
  prompt: z.string().min(1),
  requestId: requestIdSchema.optional(),
});
export type SendTurnRequest = z.output<typeof sendTurnRequestSchema>;

export const invokeRequestSchema = z.strictObject({
  harness: harnessSchema,
  model: modelSchema,
  effort: effortSchema.optional(),
  workspace: workspaceModeSchema,
  cwd: z.string().min(1),
  prompt: z.string().min(1),
  allowNestedDispatch: z.boolean().optional(),
  requestId: requestIdSchema.optional(),
  callerArchiveIntent: callerArchiveIntentSchema.optional(),
});
export type InvokeRequest = z.output<typeof invokeRequestSchema>;

export const sessionArchiveSyncStatusSchema = z.object({
  scope: z.literal("session").default("session"),
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  state: z.enum(["local_only", "pending", "confirmed"]),
  authState: hubOutboxAuthStateSchema.optional(),
  pendingCount: z.number().int().nonnegative(),
  pendingBytes: z.number().int().nonnegative(),
  lastFactAckAt: isoTimestampSchema.optional(),
  lastHeartbeatAt: isoTimestampSchema.optional(),
  lastSyncAt: isoTimestampSchema.optional(),
  lastNodeContactAt: isoTimestampSchema.optional(),
  lastSyncError: z.string().min(1).optional(),
});
export type SessionArchiveSyncStatus = z.output<
  typeof sessionArchiveSyncStatusSchema
>;

export const invokeResponseSchema = z.object({
  session: agentSessionSchema,
  turn: turnSchema,
  idempotentReplay: z.boolean(),
  reused: z.boolean().optional(),
  archiveSync: sessionArchiveSyncStatusSchema.optional(),
  archiveNotice: archiveNoticeSchema.optional(),
});
export type InvokeResponse = z.output<typeof invokeResponseSchema>;

export const sendTurnResponseSchema = invokeResponseSchema;
export type SendTurnResponse = InvokeResponse;

export const modelsQuerySchema = z.object({
  cwd: z.string().min(1),
  refresh: z.enum(["true", "false"]).optional(),
  harness: harnessSchema.optional(),
});
export type ModelsQuery = z.output<typeof modelsQuerySchema>;

export const modelsResponseSchema = z.object({
  nodeId: nodeIdSchema,
  observedAt: isoTimestampSchema,
  observedCwd: z.string().min(1),
  nodeReportedCwd: z.string().min(1).optional(),
  nodeReportedAt: isoTimestampSchema.optional(),
  harnesses: z.array(harnessHealthSchema),
  models: z.array(catalogModelSchema),
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  archiveConfigError: z.string().min(1).optional(),
});
export type ModelsResponse = z.output<typeof modelsResponseSchema>;

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 1000;

export const pageLimitQuerySchema = z
  .string()
  .regex(/^[1-9]\d*$/u, "limit must be a positive integer.")
  .transform(Number)
  .refine(
    (value) =>
      Number.isSafeInteger(value) && value >= 1 && value <= MAX_PAGE_LIMIT,
    `limit must not exceed ${String(MAX_PAGE_LIMIT)}.`,
  )
  .optional();

export const paginationQuerySchema = z.object({
  limit: pageLimitQuerySchema,
  cursor: z.string().min(1).optional(),
});
export type PaginationQuery = z.output<typeof paginationQuerySchema>;

export const toolsPageResponseSchema = z.object({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema.optional(),
  items: z.array(transcriptToolCallSchema),
  nextCursor: z.string().min(1).optional(),
});
export type ToolsPageResponse = z.output<typeof toolsPageResponseSchema>;

export const toolDetailQuerySchema = z.object({
  toolCallId: toolCallIdSchema,
});
export type ToolDetailQuery = z.output<typeof toolDetailQuerySchema>;

export const toolHistoryQuerySchema = z.object({
  toolCallId: toolCallIdSchema,
  limit: pageLimitQuerySchema,
  cursor: z.string().min(1).optional(),
});
export type ToolHistoryQuery = z.output<typeof toolHistoryQuerySchema>;

/** Single archived `tool_call_observation` record in chronological order. */
export const hubToolCallHistoryItemSchema = z.strictObject({
  factId: factIdSchema,
  nodeId: nodeIdSchema,
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  toolCallId: toolCallIdSchema,
  status: toolCallStatusSchema,
  observedAt: isoTimestampSchema,
  contentSha256: sha256HexSchema,
  receivedAt: isoTimestampSchema,
  toolCall: toolCallSchema,
});
export type HubToolCallHistoryItem = z.output<
  typeof hubToolCallHistoryItemSchema
>;

export const hubToolCallHistoryPageResponseSchema = z.strictObject({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema.optional(),
  toolCallId: toolCallIdSchema,
  items: z.array(hubToolCallHistoryItemSchema),
  nextCursor: z.string().min(1).optional(),
});
export type HubToolCallHistoryPageResponse = z.output<
  typeof hubToolCallHistoryPageResponseSchema
>;

export const turnsPageResponseSchema = z.object({
  sessionId: sessionIdSchema,
  items: z.array(turnSummarySchema),
  nextCursor: z.string().min(1).optional(),
  archiveSync: sessionArchiveSyncStatusSchema.optional(),
});
export type TurnsPageResponse = z.output<typeof turnsPageResponseSchema>;

export const sessionListQuerySchema = z
  .object({
    cwd: z.string().min(1).optional(),
    allRepos: z.enum(["true", "false"]).optional(),
    includeClosed: z.enum(["true", "false"]).optional(),
    status: agentSessionSummaryStatusSchema.optional(),
    harness: harnessSchema.optional(),
    limit: pageLimitQuerySchema,
    cursor: z.string().min(1).optional(),
  })
  .refine((query) => !(query.allRepos === "true" && query.cwd !== undefined), {
    message: "`cwd` cannot be combined with `allRepos=true`.",
    path: ["cwd"],
  })
  .refine((query) => query.allRepos === "true" || query.cwd !== undefined, {
    message: "`cwd` is required unless `allRepos=true`.",
    path: ["cwd"],
  });
export type SessionListQuery = z.output<typeof sessionListQuerySchema>;

export const sessionListResponseSchema = z.object({
  items: z.array(agentSessionSchema),
  nextCursor: z.string().min(1).optional(),
});
export type SessionListResponse = z.output<typeof sessionListResponseSchema>;

export const waitRequestSchema = z.object({
  targets: z.array(z.string().min(1)).min(1),
  mode: z.enum(["all", "any"]),
  timeoutMs: z.number().int().positive().max(300_000).optional(),
});
export type WaitRequest = z.output<typeof waitRequestSchema>;

export const turnUnknownReasonSchema = z.enum([
  "daemon_restarted",
  "dispatch_ack_timeout",
  "adapter_stream_disconnected",
]);
export type TurnUnknownReason = z.output<typeof turnUnknownReasonSchema>;

export const waitResponseSchema = z.object({
  satisfied: z.boolean(),
  mode: z.enum(["all", "any"]),
  turns: z.array(turnSchema),
  unknownTurnIds: z.array(turnIdSchema),
  unknownReasons: z.record(turnIdSchema, z.string()).optional(),
  pendingTurnIds: z.array(turnIdSchema),
  blockedByUnknown: z.boolean(),
  timedOut: z.boolean(),
  archiveSyncBySessionId: z
    .record(sessionIdSchema, sessionArchiveSyncStatusSchema)
    .optional(),
});
export type WaitResponse = z.output<typeof waitResponseSchema>;

export const interruptRequestSchema = z.strictObject({
  id: urlSafeIdSchema.optional(),
  sessionId: sessionIdSchema.optional(),
  turnId: turnIdSchema.optional(),
});
export type InterruptRequest = z.output<typeof interruptRequestSchema>;

export const interruptResponseSchema = z.object({
  turnId: turnIdSchema,
  sessionId: sessionIdSchema,
  status: turnSchema.shape.status,
});
export type InterruptResponse = z.output<typeof interruptResponseSchema>;

export const DEFAULT_MILESTONES_TAIL = 50;

const milestoneTailFieldSchema = z
  .string()
  .regex(/^[1-9]\d*$/u, "tail must be a positive integer.")
  .transform(Number)
  .refine(
    (value) =>
      Number.isSafeInteger(value) && value >= 1 && value <= MAX_MILESTONES_TAIL,
    `tail must be an integer between 1 and ${String(MAX_MILESTONES_TAIL)}.`,
  )
  .optional();

const milestoneAfterSeqFieldSchema = z
  .string()
  .regex(/^\d+$/u, "afterSeq must be a non-negative integer.")
  .transform(Number)
  .refine(
    (value) =>
      Number.isSafeInteger(value) &&
      value >= 0 &&
      value <= MAX_MILESTONE_AFTER_SEQ,
    "afterSeq must be a non-negative safe integer.",
  )
  .optional();

export const milestonesQuerySchema = z.object({
  turnId: turnIdSchema.optional(),
  tail: milestoneTailFieldSchema,
  afterSeq: milestoneAfterSeqFieldSchema,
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

export const hubMilestonesQuerySchema = z.object({
  tail: milestoneTailFieldSchema,
  afterSeq: milestoneAfterSeqFieldSchema,
});
export type HubMilestonesQuery = z.output<typeof hubMilestonesQuerySchema>;

export const hubMilestonesListResponseSchema = z.object({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema.optional(),
  milestones: z.array(milestoneEventSchema),
  hasMore: z.boolean().optional(),
  nextAfterSeq: z.number().int().nonnegative().optional(),
});
export type HubMilestonesListResponse = z.output<
  typeof hubMilestonesListResponseSchema
>;

export const closeRequestSchema = z.strictObject({
  force: z.boolean().optional(),
  keepWorktree: z.boolean().optional(),
});
export type CloseRequest = z.output<typeof closeRequestSchema>;

export const closeReceiptSchema = z.object({
  session: agentSessionSchema,
  worktreeRetained: z.boolean(),
  worktreePath: z.string().min(1).optional(),
  worktreeRetainedReason: worktreeRetentionReasonSchema.optional(),
  worktreeRetainedDetail: z.string().min(1).optional(),
  preservedGitRef: z.string().min(1).optional(),
  reclamation: worktreeReclamationEvidenceSchema.optional(),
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
  retainedWorktrees: z.array(retainedWorktreeEntrySchema).optional(),
  preservedGitRefs: z.array(z.string().min(1)),
  reclaimedWorktrees: z.array(reclaimedWorktreeEntrySchema),
});
export type GcResponse = z.output<typeof gcResponseSchema>;

export const sessionStatusResponseSchema = z.object({
  kind: z.literal("session"),
  session: agentSessionSchema,
  workspaceScope: z.literal("session"),
  latestTurn: turnSchema.optional(),
  unknownReason: turnUnknownReasonSchema.optional(),
  unknownDetail: z.string().min(1).optional(),
  toolCallsCount: z.number().int().nonnegative(),
  transcriptGapsCount: z.number().int().nonnegative(),
  archiveSync: sessionArchiveSyncStatusSchema.optional(),
});
export type SessionStatusResponse = z.output<
  typeof sessionStatusResponseSchema
>;

export const turnStatusResponseSchema = z.object({
  kind: z.literal("turn"),
  session: agentSessionSchema,
  workspaceScope: z.literal("session"),
  turn: turnSchema,
  unknownReason: turnUnknownReasonSchema.optional(),
  unknownDetail: z.string().min(1).optional(),
  toolCallsCount: z.number().int().nonnegative(),
  archiveSync: sessionArchiveSyncStatusSchema.optional(),
});
export type TurnStatusResponse = z.output<typeof turnStatusResponseSchema>;

export const transcriptPageQuerySchema = paginationQuerySchema.extend({
  turnId: turnIdSchema.optional(),
});
export type TranscriptPageQuery = z.output<typeof transcriptPageQuerySchema>;

export const transcriptPageResponseSchema = z.object({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema.optional(),
  items: z.array(transcriptEntryIndexSchema),
  nextCursor: z.string().min(1).optional(),
});
export type TranscriptPageResponse = z.output<
  typeof transcriptPageResponseSchema
>;

export const ledgerPageResponseSchema = z.object({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema.optional(),
  items: z.array(usageLedgerEntrySchema),
  quotaSnapshots: z.array(quotaSnapshotSchema),
  nextCursor: z.string().min(1).optional(),
});
export type LedgerPageResponse = z.output<typeof ledgerPageResponseSchema>;

export const doctorCallerEnvInputSchema = z.object({
  archiveMode: archiveModeSchema,
  hubUrl: z.string().min(1).optional(),
  hasIngestToken: z.boolean(),
  ingestTokenFingerprint: z.string().min(1).optional(),
  nodeName: z.string().min(1).optional(),
  configError: z.string().min(1).optional(),
});
export type DoctorCallerEnvInput = z.output<typeof doctorCallerEnvInputSchema>;

export const doctorRequestSchema = z.object({
  cwd: z.string().min(1).optional(),
  refresh: z.boolean().optional(),
  callerEnv: doctorCallerEnvInputSchema.optional(),
});
export type DoctorRequest = z.output<typeof doctorRequestSchema>;

export const doctorResponseSchema = z.object({
  ok: z.boolean(),
  overallStatus: doctorOverallStatusSchema.optional(),
  daemonRunning: z.boolean().optional(),
  snapshotAvailable: z.boolean().optional(),
  snapshotStatus: doctorSnapshotStatusSchema.optional(),
  snapshotMessage: z.string().min(1).optional(),
  observedCwd: z.string().min(1).optional(),
  observedAt: isoTimestampSchema.optional(),
  nodeReportedCwd: z.string().min(1).optional(),
  nodeReportedAt: isoTimestampSchema.optional(),
  node: doctorNodeSummarySchema.optional(),
  harnessesSummary: doctorHarnessesSummarySchema.optional(),
  storageCheck: doctorStorageSummarySchema.optional(),
  configReport: doctorConfigReportSchema.optional(),
  archiveSummary: doctorArchiveSummarySchema.optional(),
  diagnostics: daemonDiagnosticsSchema.optional(),
});
export type DoctorResponse = z.output<typeof doctorResponseSchema>;

export const quotaQuerySchema = z.object({
  refresh: z.enum(["true", "false"]).optional(),
  harness: harnessSchema.optional(),
});
export type QuotaQuery = z.output<typeof quotaQuerySchema>;

export const quotaResponseSchema = z.object({
  nodeId: nodeIdSchema,
  observedAt: isoTimestampSchema,
  refreshed: z.boolean().default(false),
  snapshots: z.array(quotaSnapshotSchema),
  harnessStates: z.array(harnessQuotaStateSchema).default([]),
});
export type QuotaResponse = z.output<typeof quotaResponseSchema>;

export const hubIngestBlobSchema = z.strictObject({
  blobHash: sha256HexSchema,
  byteLength: z.number().int().nonnegative(),
  encoding: z.literal("base64"),
  contentBase64: z.string(),
});
export type HubIngestBlob = z.output<typeof hubIngestBlobSchema>;

export const hubNodeTelemetrySchema = z.strictObject({
  sentAt: isoTimestampSchema,
  catalog: rawCatalogSchema.optional(),
  diagnostics: daemonDiagnosticsSchema.optional(),
});
export type HubNodeTelemetry = z.output<typeof hubNodeTelemetrySchema>;

export const hubIngestBatchRequestSchema = z.strictObject({
  nodeId: nodeIdSchema,
  sentAt: isoTimestampSchema,
  blobs: z.array(hubIngestBlobSchema),
  facts: z.array(archiveFactSchema),
  telemetry: hubNodeTelemetrySchema.optional(),
});
export type HubIngestBatchRequest = z.output<
  typeof hubIngestBatchRequestSchema
>;

export const hubAckedBlobItemSchema = z.strictObject({
  blobHash: sha256HexSchema,
  disposition: z.enum(["stored", "duplicate_same_content"]),
});
export type HubAckedBlobItem = z.output<typeof hubAckedBlobItemSchema>;

export const hubAckedFactItemSchema = z.strictObject({
  factId: factIdSchema,
  factType: archiveFactTypeSchema,
  contentSha256: sha256HexSchema,
  disposition: z.enum(["stored", "duplicate_same_content"]),
});
export type HubAckedFactItem = z.output<typeof hubAckedFactItemSchema>;

export const hubUnconfirmedFactItemSchema = z.strictObject({
  factId: factIdSchema,
  factType: archiveFactTypeSchema,
  reason: z.enum(["MISSING_BLOB", "MISSING_ATTACHMENT"]),
  missingId: z.string().min(1),
});
export type HubUnconfirmedFactItem = z.output<
  typeof hubUnconfirmedFactItemSchema
>;

export const hubConflictedFactItemSchema = z.strictObject({
  factId: factIdSchema,
  factType: archiveFactTypeSchema,
  reason: z.enum([
    "FACT_ID_CONTENT_CONFLICT",
    "FACT_CHECKSUM_MISMATCH",
    "NODE_OWNERSHIP_CONFLICT",
    "OBJECT_INVARIANT_CONFLICT",
  ]),
  existingFactId: factIdSchema.optional(),
  existingContentSha256: sha256HexSchema.optional(),
  incomingContentSha256: sha256HexSchema,
  message: z.string().min(1),
});
export type HubConflictedFactItem = z.output<
  typeof hubConflictedFactItemSchema
>;

export const hubIngestBatchAckSchema = z.strictObject({
  ackedBlobs: z.array(hubAckedBlobItemSchema),
  acked: z.array(hubAckedFactItemSchema),
  unconfirmed: z.array(hubUnconfirmedFactItemSchema),
  conflicts: z.array(hubConflictedFactItemSchema),
});
export type HubIngestBatchAck = z.output<typeof hubIngestBatchAckSchema>;

export const hubErrorBodySchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
});
export type HubErrorBody = z.output<typeof hubErrorBodySchema>;

export const hubNodeDetailResponseSchema = z.object({
  nodeId: nodeIdSchema,
  lastHeartbeatAt: isoTimestampSchema,
  diagnosticsObservedAt: isoTimestampSchema.optional(),
  catalogObservedAt: isoTimestampSchema.optional(),
  diagnostics: daemonDiagnosticsSchema.optional(),
  catalog: rawCatalogSchema.optional(),
  harnesses: z.array(harnessHealthSchema),
  quotaSnapshots: z.array(quotaSnapshotSchema),
  sessions: z.array(agentSessionSchema),
  sessionsCount: z.number().int().nonnegative(),
});
export type HubNodeDetailResponse = z.output<
  typeof hubNodeDetailResponseSchema
>;

/**
 * Archived record and gap counts returned on Hub session and turn overviews so
 * callers can drill down via `turns`, `logs`, `ledger`, `tools`, and `transcript`.
 */
export const hubRecordCountsSchema = z.object({
  toolCallsCount: z.number().int().nonnegative(),
  transcriptEntriesCount: z.number().int().nonnegative(),
  transcriptGapsCount: z.number().int().nonnegative(),
  milestonesCount: z.number().int().nonnegative(),
  usageLedgerCount: z.number().int().nonnegative(),
});
export type HubRecordCounts = z.output<typeof hubRecordCountsSchema>;

/**
 * Compact Hub session overview without embedded turns, tool calls, milestones,
 * usage ledger, or transcript index arrays.
 */
export const hubSessionDetailResponseSchema = hubRecordCountsSchema.extend({
  session: agentSessionSchema,
  nodeLastHeartbeatAt: isoTimestampSchema.optional(),
  latestTurn: turnSummarySchema.optional(),
  turnsCount: z.number().int().nonnegative(),
});
export type HubSessionDetailResponse = z.output<
  typeof hubSessionDetailResponseSchema
>;

/**
 * Append-only archive event returned by `GET /api/v2/sessions/:sessionId/history`,
 * preserving each `session_state` observation and independent `worktree_reclamation`
 * fact in ascending `(observedAt, factId)` order.
 */
export const hubSessionHistoryItemSchema = z.discriminatedUnion("factType", [
  sessionStateFactSchema,
  worktreeReclamationFactSchema,
]);
export type HubSessionHistoryItem = z.output<
  typeof hubSessionHistoryItemSchema
>;

export const hubSessionHistoryPageResponseSchema = z.strictObject({
  sessionId: sessionIdSchema,
  items: z.array(hubSessionHistoryItemSchema),
  nextCursor: z.string().min(1).optional(),
});
export type HubSessionHistoryPageResponse = z.output<
  typeof hubSessionHistoryPageResponseSchema
>;

/**
 * Static/lifecycle session context for `hubTurnDetailResponseSchema`.
 * Intentionally omits `summaryStatus`, `latestTurnId`, and `latestTurnStatus`
 * so inspecting an earlier turn never leaks later-turn state.
 */
export const hubTurnSessionContextSchema = z.object({
  sessionId: sessionIdSchema,
  nodeId: nodeIdSchema,
  lifecycle: agentSessionLifecycleSchema,
  executionTarget: executionTargetSchema,
  effortSelection: effortSelectionSchema,
  workspace: workspaceSchema,
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
});
export type HubTurnSessionContext = z.output<
  typeof hubTurnSessionContextSchema
>;

/**
 * Single archived turn detail with static session context and per-turn counts,
 * omitting embedded tool calls, milestones, usage ledger, and transcript arrays.
 */
export const hubTurnDetailResponseSchema = hubRecordCountsSchema.extend({
  sessionContext: hubTurnSessionContextSchema,
  nodeLastHeartbeatAt: isoTimestampSchema.optional(),
  turn: turnSchema,
});
export type HubTurnDetailResponse = z.output<
  typeof hubTurnDetailResponseSchema
>;

/** Single archived `turn_observation` entry returned by `GET /api/v2/turns/:turnId/history`. */
export const hubTurnHistoryItemSchema = z.strictObject({
  factId: factIdSchema,
  nodeId: nodeIdSchema,
  observedAt: isoTimestampSchema,
  contentSha256: sha256HexSchema,
  turnSeq: z.number().int().positive(),
  status: turnStatusSchema,
  daemonVersion: z.string().min(1).optional(),
  replyDeliveryStatus: replyDeliveryStatusSchema,
  replyDeliveryDetail: z.string().min(1).optional(),
  observedTarget: observedTargetSchema.optional(),
  error: turnErrorSchema.optional(),
  hasTranscriptGap: z.boolean(),
  observationGaps: z.array(observationGapSchema).optional(),
  startedAt: isoTimestampSchema,
  endedAt: isoTimestampSchema.optional(),
});
export type HubTurnHistoryItem = z.output<typeof hubTurnHistoryItemSchema>;

/** Paginated list of archived `turn_observation` entries for one turn. */
export const hubTurnHistoryPageResponseSchema = z.strictObject({
  turnId: turnIdSchema,
  sessionId: sessionIdSchema,
  items: z.array(hubTurnHistoryItemSchema),
  nextCursor: z.string().min(1).optional(),
});
export type HubTurnHistoryPageResponse = z.output<
  typeof hubTurnHistoryPageResponseSchema
>;

/** Reverse nested-dispatch relationship entry indexed on the Hub. */
export const hubDispatchedItemSchema = z.strictObject({
  childSessionId: sessionIdSchema,
  childTurnId: turnIdSchema.optional(),
  parentSessionId: sessionIdSchema,
  parentTurnId: turnIdSchema.optional(),
  nodeId: nodeIdSchema,
  observedAt: isoTimestampSchema,
  sourceFactId: factIdSchema,
  childArchived: z.boolean(),
});
export type HubDispatchedItem = z.output<typeof hubDispatchedItemSchema>;

/**
 * Paginated reverse lookup of child sessions or turns dispatched by a parent
 * session or turn, returned by `GET /api/v2/{sessions|turns}/:id/dispatched`.
 */
export const hubDispatchedPageResponseSchema = z.strictObject({
  scope: z.enum(["session", "turn"]),
  scopeId: z.string().min(1),
  items: z.array(hubDispatchedItemSchema),
  nextCursor: z.string().min(1).optional(),
});
export type HubDispatchedPageResponse = z.output<
  typeof hubDispatchedPageResponseSchema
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

export const hubNodesQuerySchema = z.object({
  nodeId: nodeIdSchema.optional(),
  cursor: z.string().min(1).optional(),
  limit: pageLimitQuerySchema,
});
export type HubNodesQuery = z.output<typeof hubNodesQuerySchema>;

export const hubNodeSummarySchema = z.object({
  nodeId: nodeIdSchema,
  lastHeartbeatAt: isoTimestampSchema,
  diagnosticsObservedAt: isoTimestampSchema.optional(),
  catalogObservedAt: isoTimestampSchema.optional(),
  harnesses: z.array(harnessHealthSchema),
  quotaSnapshots: z.array(quotaSnapshotSchema),
  modelsCount: z.number().int().nonnegative(),
  sessionsCount: z.number().int().nonnegative(),
  transcriptGapsCount: z.number().int().nonnegative(),
  capacityBlocked: z.boolean().optional(),
});
export type HubNodeSummary = z.output<typeof hubNodeSummarySchema>;

export const hubNodesResponseSchema = z.object({
  items: z.array(hubNodeSummarySchema),
  totalCount: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).optional(),
});
export type HubNodesResponse = z.output<typeof hubNodesResponseSchema>;

export const hubModelsQuerySchema = z.object({
  nodeId: nodeIdSchema.optional(),
  harness: harnessSchema.optional(),
  provider: providerSchema.optional(),
  model: modelSchema.optional(),
  cursor: z.string().min(1).optional(),
  limit: pageLimitQuerySchema,
});
export type HubModelsQuery = z.output<typeof hubModelsQuerySchema>;

export const hubCatalogModelItemSchema = z.object({
  ...catalogModelSchema.shape,
  nodeId: nodeIdSchema,
  catalogObservedAt: isoTimestampSchema,
});
export type HubCatalogModelItem = z.output<typeof hubCatalogModelItemSchema>;

export const hubModelsResponseSchema = z.object({
  items: z.array(hubCatalogModelItemSchema),
  totalCount: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).optional(),
});
export type HubModelsResponse = z.output<typeof hubModelsResponseSchema>;

export const hubQuotasQuerySchema = z
  .object({
    nodeId: nodeIdSchema.optional(),
    harness: harnessSchema.optional(),
    from: isoTimestampSchema.optional(),
    to: isoTimestampSchema.optional(),
    cursor: z.string().min(1).optional(),
    limit: pageLimitQuerySchema,
  })
  .refine(
    (query) =>
      query.from === undefined ||
      query.to === undefined ||
      Date.parse(query.from) <= Date.parse(query.to),
    {
      message: "`from` timestamp must be earlier than or equal to `to`.",
      path: ["from"],
    },
  );
export type HubQuotasQuery = z.output<typeof hubQuotasQuerySchema>;

export const hubQuotasResponseSchema = z.strictObject({
  items: z.array(quotaSnapshotSchema),
  nextCursor: z.string().min(1).optional(),
});
export type HubQuotasResponse = z.output<typeof hubQuotasResponseSchema>;

export const hubSessionsQuerySchema = z.object({
  nodeId: nodeIdSchema.optional(),
  summaryStatus: agentSessionSummaryStatusSchema.optional(),
  harness: harnessSchema.optional(),
  provider: providerSchema.optional(),
  model: modelSchema.optional(),
  cursor: z.string().min(1).optional(),
  limit: pageLimitQuerySchema,
});
export type HubSessionsQuery = z.output<typeof hubSessionsQuerySchema>;

export const hubSessionListItemSchema = z.object({
  ...agentSessionSchema.shape,
  transcriptGapsCount: z.number().int().nonnegative(),
});
export type HubSessionListItem = z.output<typeof hubSessionListItemSchema>;

export const hubSessionsResponseSchema = z.object({
  items: z.array(hubSessionListItemSchema),
  totalCount: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).optional(),
});
export type HubSessionsResponse = z.output<typeof hubSessionsResponseSchema>;

/**
 * Query parameters for `GET /api/v2/export/tickets`.
 * Default (`includeWriteTurns` omitted or `"false"`) exports ticket records
 * only within optional node, graph, and `[from, to]` filters; setting
 * `includeWriteTurns="true"` requires a complete single `ticketGraphId` and
 * forbids `nodeId`, `from`, and `to` so write-origin evidence is not truncated.
 */
export const hubExportTicketsQuerySchema = z
  .strictObject({
    nodeId: nodeIdSchema.optional(),
    ticketGraphId: ticketGraphIdSchema.optional(),
    from: isoTimestampSchema.optional(),
    to: isoTimestampSchema.optional(),
    includeWriteTurns: z.enum(["true", "false"]).optional(),
  })
  .superRefine((query, ctx) => {
    if (
      query.from !== undefined &&
      query.to !== undefined &&
      Date.parse(query.from) > Date.parse(query.to)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["from"],
        message: "`from` timestamp must be earlier than or equal to `to`.",
      });
    }
    if (query.includeWriteTurns === "true") {
      if (query.ticketGraphId === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["ticketGraphId"],
          message:
            "`ticketGraphId` (`--graph`) is required when `includeWriteTurns=true` (`--include-write-turns`).",
        });
      }
      if (query.nodeId !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["nodeId"],
          message:
            "`nodeId` (`--node`) cannot be combined with `includeWriteTurns=true` (`--include-write-turns`).",
        });
      }
      if (query.from !== undefined || query.to !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [query.from !== undefined ? "from" : "to"],
          message:
            "Time window filters (`--from` / `--to`) cannot be combined with `includeWriteTurns=true` (`--include-write-turns`).",
        });
      }
    }
  });
export type HubExportTicketsQuery = z.output<
  typeof hubExportTicketsQuerySchema
>;

export const hubExecutionEventFactTypeValues = [
  "session_state",
  "worktree_reclamation",
  "turn_observation",
  "milestone",
  "tool_call_observation",
  "transcript_entry",
  "usage_ledger",
  "quota_snapshot",
] as const;
export const hubExecutionEventFactTypeSchema = z.enum(
  hubExecutionEventFactTypeValues,
);
export type HubExecutionEventFactType = z.output<
  typeof hubExecutionEventFactTypeSchema
>;

export const hubExportExecutionQuerySchema = z
  .object({
    nodeId: nodeIdSchema.optional(),
    sessionId: sessionIdSchema.optional(),
    turnId: turnIdSchema.optional(),
    from: isoTimestampSchema.optional(),
    to: isoTimestampSchema.optional(),
  })
  .refine(
    (query) =>
      query.from === undefined ||
      query.to === undefined ||
      Date.parse(query.from) <= Date.parse(query.to),
    {
      message: "`from` timestamp must be earlier than or equal to `to`.",
      path: ["from"],
    },
  );
export type HubExportExecutionQuery = z.output<
  typeof hubExportExecutionQuerySchema
>;

export const hubExecutionWindowQuerySchema = z
  .object({
    nodeId: nodeIdSchema.optional(),
    sessionId: sessionIdSchema.optional(),
    turnId: turnIdSchema.optional(),
    from: isoTimestampSchema.optional(),
    to: isoTimestampSchema.optional(),
    cursor: z.string().min(1).optional(),
    limit: pageLimitQuerySchema,
  })
  .refine(
    (query) =>
      query.from === undefined ||
      query.to === undefined ||
      Date.parse(query.from) <= Date.parse(query.to),
    {
      message: "`from` timestamp must be earlier than or equal to `to`.",
      path: ["from"],
    },
  );
export type HubExecutionWindowQuery = z.output<
  typeof hubExecutionWindowQuerySchema
>;

export const hubExecutionEventItemSchema = z.strictObject({
  factId: factIdSchema,
  factType: hubExecutionEventFactTypeSchema,
  nodeId: nodeIdSchema,
  sessionId: sessionIdSchema.optional(),
  turnId: turnIdSchema.optional(),
  observedAt: isoTimestampSchema,
  receivedAt: isoTimestampSchema,
  contentSha256: sha256HexSchema,
  subject: z.record(z.string(), z.unknown()),
  payload: z.record(z.string(), z.unknown()),
});
export type HubExecutionEventItem = z.output<
  typeof hubExecutionEventItemSchema
>;

export const hubExecutionEventsPageResponseSchema = z.strictObject({
  items: z.array(hubExecutionEventItemSchema),
  nextCursor: z.string().min(1).optional(),
});
export type HubExecutionEventsPageResponse = z.output<
  typeof hubExecutionEventsPageResponseSchema
>;

export const hubWorkSummarySchema = z.strictObject({
  hubUrl: z.string().min(1),
  pendingOutboxCount: z.number().int().nonnegative(),
  openSessionIds: z.array(sessionIdSchema),
  pendingWorktreeSessionIds: z.array(sessionIdSchema),
});
export type HubWorkSummary = z.output<typeof hubWorkSummarySchema>;

export const hubWorkResponseSchema = z.strictObject({
  hubs: z.array(hubWorkSummarySchema),
});
export type HubWorkResponse = z.output<typeof hubWorkResponseSchema>;

export const configApplyRequestSchema = z.strictObject({
  clearEphemeralDefault: z.boolean().optional(),
});
export type ConfigApplyRequest = z.output<typeof configApplyRequestSchema>;

export const configApplyResponseSchema = z.strictObject({
  applied: z.literal(true),
  nodeId: nodeIdSchema,
  daemonInstanceId: z.string().min(1),
  pid: z.number().int().positive(),
  configPath: z.string().min(1),
  configDigest: z.string().min(1),
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  effectiveSource: effectiveArchiveSourceSchema,
  paused: z.boolean(),
  retainedHubUrl: z.string().min(1).optional(),
  pendingOutboxCount: z.number().int().nonnegative().optional(),
  activeArchivedSessionIds: z.array(sessionIdSchema).optional(),
  retainedArchivedWorktreeSessionIds: z.array(sessionIdSchema).optional(),
});
export type ConfigApplyResponse = z.output<typeof configApplyResponseSchema>;

export const nodeSetupActionSchema = z.enum(["configured", "applied"]);
export type NodeSetupAction = z.output<typeof nodeSetupActionSchema>;

export const nodeSetupResultSchema = z.strictObject({
  action: nodeSetupActionSchema,
  saved: z.boolean(),
  appliedToDaemon: z.boolean(),
  daemonRunning: z.boolean(),
  nodeId: nodeIdSchema.optional(),
  preConfiguredNodeId: nodeIdSchema.optional(),
  daemonInstanceId: z.string().min(1).optional(),
  pid: z.number().int().positive().optional(),
  configPath: z.string().min(1),
  configDigest: z.string().min(1),
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  effectiveSource: effectiveArchiveSourceSchema,
  paused: z.boolean(),
  retainedHubUrl: z.string().min(1).optional(),
  pendingOutboxCount: z.number().int().nonnegative().optional(),
  activeArchivedSessionIds: z.array(sessionIdSchema).optional(),
  retainedArchivedWorktreeSessionIds: z.array(sessionIdSchema).optional(),
});
export type NodeSetupResult = z.output<typeof nodeSetupResultSchema>;

export const managedWriteOriginSchema = z.strictObject({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema.optional(),
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
});
export type ManagedWriteOrigin = z.output<typeof managedWriteOriginSchema>;

export const resolveWriteOriginResponseSchema = z.discriminatedUnion(
  "resolved",
  [
    z.strictObject({
      resolved: z.literal(false),
    }),
    z.strictObject({
      resolved: z.literal(true),
      origin: managedWriteOriginSchema,
    }),
  ],
);
export type ResolveWriteOriginResponse = z.output<
  typeof resolveWriteOriginResponseSchema
>;

export const ticketGraphIdParamSchema = z.object({
  ticketGraphId: ticketGraphIdSchema,
});
export const ticketGraphTicketParamSchema = z.object({
  ticketGraphId: ticketGraphIdSchema,
  ticketId: ticketIdSchema,
});
export const factIdParamSchema = z.object({
  factId: factIdSchema,
});

export const hubTicketGraphsQuerySchema = z.object({
  nodeId: nodeIdSchema.optional(),
  ticketGraphId: ticketGraphIdSchema.optional(),
  cursor: z.string().min(1).optional(),
  limit: pageLimitQuerySchema,
});
export type HubTicketGraphsQuery = z.output<typeof hubTicketGraphsQuerySchema>;

export const hubTicketGraphReplicaSummarySchema = z.strictObject({
  nodeId: nodeIdSchema,
  copyRoot: z.string().min(1),
  configPath: z.string().min(1),
  latestObservedAt: isoTimestampSchema,
  latestOperation: ticketObservationOperationSchema,
  latestCompleteness: archivedTicketObservationCompletenessSchema,
  observationsCount: z.number().int().nonnegative(),
  ticketsCount: z.number().int().nonnegative(),
  latestTicketsDir: z.string().min(1).optional(),
  latestCompletedStatuses: z.array(z.string().min(1)).optional(),
});
export type HubTicketGraphReplicaSummary = z.output<
  typeof hubTicketGraphReplicaSummarySchema
>;

export const hubTicketGraphSummarySchema = z.strictObject({
  ticketGraphId: ticketGraphIdSchema,
  observationsCount: z.number().int().nonnegative(),
  ticketsCount: z.number().int().nonnegative(),
  firstObservedAt: isoTimestampSchema,
  latestObservedAt: isoTimestampSchema,
  replicas: z.array(hubTicketGraphReplicaSummarySchema),
});
export type HubTicketGraphSummary = z.output<
  typeof hubTicketGraphSummarySchema
>;

export const hubTicketGraphsPageResponseSchema = z.strictObject({
  items: z.array(hubTicketGraphSummarySchema),
  totalCount: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).optional(),
});
export type HubTicketGraphsPageResponse = z.output<
  typeof hubTicketGraphsPageResponseSchema
>;

export const hubGraphTicketsQuerySchema = z.object({
  nodeId: nodeIdSchema.optional(),
  copyRoot: z.string().min(1).optional(),
  cursor: z.string().min(1).optional(),
  limit: pageLimitQuerySchema,
});
export type HubGraphTicketsQuery = z.output<typeof hubGraphTicketsQuerySchema>;

export const hubGraphTicketHeadSchema = z.strictObject({
  ticketGraphId: ticketGraphIdSchema,
  ticketId: ticketIdSchema,
  nodeId: nodeIdSchema,
  copyRoot: z.string().min(1),
  latestChangeId: urlSafeIdSchema,
  latestObservationFactId: factIdSchema,
  latestObservedAt: isoTimestampSchema,
  filePath: z.string().min(1).optional(),
  fileState: archivedTicketFileStateSchema,
  historyState: ticketHistoryStateSchema,
  status: z.string().min(1).optional(),
  blockedBy: z.array(ticketIdSchema).optional(),
  contentBlobHash: sha256HexSchema.optional(),
  absentInLatestManifest: z.boolean(),
});
export type HubGraphTicketHead = z.output<typeof hubGraphTicketHeadSchema>;

export const hubGraphTicketsPageResponseSchema = z.strictObject({
  ticketGraphId: ticketGraphIdSchema,
  items: z.array(hubGraphTicketHeadSchema),
  totalCount: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).optional(),
});
export type HubGraphTicketsPageResponse = z.output<
  typeof hubGraphTicketsPageResponseSchema
>;

export const hubTicketHistoryQuerySchema = z.object({
  nodeId: nodeIdSchema.optional(),
  copyRoot: z.string().min(1).optional(),
  includeContent: z.enum(["true", "false"]).optional(),
  cursor: z.string().min(1).optional(),
  limit: pageLimitQuerySchema,
});
export type HubTicketHistoryQuery = z.output<
  typeof hubTicketHistoryQuerySchema
>;

export const hubTicketHistoryItemSchema = z.strictObject({
  changeId: urlSafeIdSchema,
  observationFactId: factIdSchema,
  observationId: ticketObservationIdSchema,
  nodeId: nodeIdSchema,
  ticketGraphId: ticketGraphIdSchema,
  ticketId: ticketIdSchema,
  copyRoot: z.string().min(1),
  operation: ticketObservationOperationSchema,
  completeness: archivedTicketObservationCompletenessSchema,
  observedAt: isoTimestampSchema,
  seq: z.number().int().positive(),
  ref: ticketBatchRefSchema.optional(),
  filePath: z.string().min(1).optional(),
  fileState: archivedTicketFileStateSchema,
  historyState: ticketHistoryStateSchema,
  statusBefore: z.string().min(1).optional(),
  statusAfter: z.string().min(1).optional(),
  blockedByBefore: z.array(ticketIdSchema).optional(),
  blockedByAfter: z.array(ticketIdSchema).optional(),
  contentBlobHash: sha256HexSchema.optional(),
  content: z.string().optional(),
  error: archivedTicketErrorSchema.optional(),
  ticketChangeOrigin: archivedTicketChangeOriginSchema.optional(),
});
export type HubTicketHistoryItem = z.output<typeof hubTicketHistoryItemSchema>;

export const hubTicketHistoryPageResponseSchema = z.strictObject({
  ticketGraphId: ticketGraphIdSchema,
  ticketId: ticketIdSchema,
  items: z.array(hubTicketHistoryItemSchema),
  totalCount: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).optional(),
});
export type HubTicketHistoryPageResponse = z.output<
  typeof hubTicketHistoryPageResponseSchema
>;

export const hubTicketObservationsQuerySchema = z
  .object({
    ticketGraphId: ticketGraphIdSchema.optional(),
    ticketId: ticketIdSchema.optional(),
    nodeId: nodeIdSchema.optional(),
    copyRoot: z.string().min(1).optional(),
    operation: ticketObservationOperationSchema.optional(),
    from: isoTimestampSchema.optional(),
    to: isoTimestampSchema.optional(),
    cursor: z.string().min(1).optional(),
    limit: pageLimitQuerySchema,
  })
  .refine(
    (query) =>
      query.from === undefined ||
      query.to === undefined ||
      Date.parse(query.from) <= Date.parse(query.to),
    {
      message: "`from` timestamp must be earlier than or equal to `to`.",
      path: ["from"],
    },
  );
export type HubTicketObservationsQuery = z.output<
  typeof hubTicketObservationsQuerySchema
>;

export const hubTicketObservationSummarySchema = z.strictObject({
  factId: factIdSchema,
  observationId: ticketObservationIdSchema,
  nodeId: nodeIdSchema,
  ticketGraphId: ticketGraphIdSchema,
  operation: ticketObservationOperationSchema,
  replica: ticketObservationReplicaSchema,
  graphConfig: ticketObservationGraphConfigSchema.optional(),
  previousTicketGraphId: ticketGraphIdSchema.optional(),
  observedAt: isoTimestampSchema,
  receivedAt: isoTimestampSchema,
  contentSha256: sha256HexSchema,
  completeness: archivedTicketObservationCompletenessSchema,
  manifestTicketIdsCount: z.number().int().nonnegative().optional(),
  itemsCount: z.number().int().nonnegative(),
  gapsCount: z.number().int().nonnegative(),
  ticketChangeOrigin: archivedTicketChangeOriginSchema.optional(),
});
export type HubTicketObservationSummary = z.output<
  typeof hubTicketObservationSummarySchema
>;

export const hubTicketObservationsPageResponseSchema = z.strictObject({
  items: z.array(hubTicketObservationSummarySchema),
  totalCount: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).optional(),
});
export type HubTicketObservationsPageResponse = z.output<
  typeof hubTicketObservationsPageResponseSchema
>;

export const hubTicketObservationDetailQuerySchema = z.object({
  includeContent: z.enum(["true", "false"]).optional(),
});
export type HubTicketObservationDetailQuery = z.output<
  typeof hubTicketObservationDetailQuerySchema
>;

export const hubTicketObservationDetailItemSchema = z.strictObject({
  changeId: urlSafeIdSchema,
  seq: z.number().int().positive(),
  ref: ticketBatchRefSchema.optional(),
  ticketId: ticketIdSchema,
  filePath: z.string().min(1).optional(),
  fileState: archivedTicketFileStateSchema,
  historyState: ticketHistoryStateSchema,
  statusBefore: z.string().min(1).optional(),
  statusAfter: z.string().min(1).optional(),
  blockedByBefore: z.array(ticketIdSchema).optional(),
  blockedByAfter: z.array(ticketIdSchema).optional(),
  contentBlobHash: sha256HexSchema.optional(),
  content: z.string().optional(),
  error: archivedTicketErrorSchema.optional(),
});
export type HubTicketObservationDetailItem = z.output<
  typeof hubTicketObservationDetailItemSchema
>;

export const hubTicketObservationDetailResponseSchema = z.strictObject({
  factId: factIdSchema,
  observationId: ticketObservationIdSchema,
  nodeId: nodeIdSchema,
  ticketGraphId: ticketGraphIdSchema,
  operation: ticketObservationOperationSchema,
  replica: ticketObservationReplicaSchema,
  graphConfig: ticketObservationGraphConfigSchema.optional(),
  previousTicketGraphId: ticketGraphIdSchema.optional(),
  observedAt: isoTimestampSchema,
  receivedAt: isoTimestampSchema,
  contentSha256: sha256HexSchema,
  completeness: archivedTicketObservationCompletenessSchema,
  manifestTicketIds: z.array(ticketIdSchema).optional(),
  gaps: z.array(archivedTicketGapSchema).optional(),
  ticketChangeOrigin: archivedTicketChangeOriginSchema.optional(),
  items: z.array(hubTicketObservationDetailItemSchema),
});
export type HubTicketObservationDetailResponse = z.output<
  typeof hubTicketObservationDetailResponseSchema
>;

export const hubOriginTicketChangesQuerySchema = z.object({
  includeContent: z.enum(["true", "false"]).optional(),
  cursor: z.string().min(1).optional(),
  limit: pageLimitQuerySchema,
});
export type HubOriginTicketChangesQuery = z.output<
  typeof hubOriginTicketChangesQuerySchema
>;

export const hubOriginTicketChangeItemSchema = z.strictObject({
  changeId: urlSafeIdSchema,
  observationFactId: factIdSchema,
  nodeId: nodeIdSchema,
  ticketGraphId: ticketGraphIdSchema,
  ticketId: ticketIdSchema,
  operation: ticketObservationOperationSchema,
  observedAt: isoTimestampSchema,
  replica: ticketObservationReplicaSchema,
  filePath: z.string().min(1).optional(),
  fileState: archivedTicketFileStateSchema,
  historyState: ticketHistoryStateSchema,
  statusBefore: z.string().min(1).optional(),
  statusAfter: z.string().min(1).optional(),
  blockedByBefore: z.array(ticketIdSchema).optional(),
  blockedByAfter: z.array(ticketIdSchema).optional(),
  contentBlobHash: sha256HexSchema.optional(),
  content: z.string().optional(),
  ticketChangeOrigin: archivedTicketChangeOriginSchema,
});
export type HubOriginTicketChangeItem = z.output<
  typeof hubOriginTicketChangeItemSchema
>;

export const hubOriginTicketChangesPageResponseSchema = z.strictObject({
  scope: z.enum(["turn", "session"]),
  scopeId: z.string().min(1),
  items: z.array(hubOriginTicketChangeItemSchema),
  totalCount: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).optional(),
});
export type HubOriginTicketChangesPageResponse = z.output<
  typeof hubOriginTicketChangesPageResponseSchema
>;
