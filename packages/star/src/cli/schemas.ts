import {
  agentSessionLifecycleSchema,
  agentSessionSchema,
  agentSessionSummaryStatusSchema,
  archiveModeSchema,
  archiveNoticeSchema,
  attachmentIdSchema,
  batchCreateTicketItemResultSchema,
  batchCreateTicketsResultSchema,
  checkTicketGraphResultSchema,
  createTicketResultSchema,
  daemonStatusResultSchema,
  daemonStopBlockerSchema,
  daemonStopResultSchema,
  dispatchOriginSchema,
  doctorResponseSchema,
  effortSchema,
  effortSelectionSchema,
  entryIdSchema,
  executionTargetSchema,
  forkTicketGraphIdResultSchema,
  harnessSchema,
  initTicketGraphResultSchema,
  isoTimestampSchema,
  ledgerPageResponseSchema,
  listTicketHistoryResultSchema,
  listTicketsResultSchema,
  MAX_MILESTONE_AFTER_SEQ,
  MAX_MILESTONES_TAIL,
  milestoneControlEventSchema,
  milestoneEventSchema,
  modelSchema,
  modelsResponseSchema,
  nodeIdSchema,
  nodeSetupResultSchema,
  observationGapSchema,
  observedTargetSchema,
  quotaResponseSchema,
  reclaimedWorktreeEntrySchema,
  replyDeliveryStatusSchema,
  requestIdSchema,
  retainedWorktreeEntrySchema,
  sessionArchiveSyncStatusSchema,
  sessionIdSchema,
  sessionListResponseSchema,
  sessionStatusResponseSchema,
  showTicketResultSchema,
  syncTicketGraphResultSchema,
  targetDivergenceSchema,
  ticketArchiveStatusSchema,
  ticketBatchIssueSchema,
  ticketGraphIdSchema,
  ticketHistoryGapSchema,
  ticketIdSchema,
  ticketListFilterSchema,
  ticketStatusSchema,
  toolCallDetailResponseSchema,
  toolCallIdSchema,
  toolsPageResponseSchema,
  transcriptAttachmentRefSchema,
  transcriptPageResponseSchema,
  transcriptRecordSchema,
  turnErrorSchema,
  turnIdSchema,
  turnSchema,
  turnsPageResponseSchema,
  turnStatusResponseSchema,
  turnStatusSchema,
  updateTicketDepsResultSchema,
  updateTicketStatusItemResultSchema,
  updateTicketStatusResultSchema,
  urlSafeIdSchema,
  workspaceModeSchema,
  workspaceSchema,
  worktreeReclamationEvidenceSchema,
  worktreeRetentionReasonSchema,
} from "@star/protocol";
import { z } from "zod";

export const modelsInputSchema = z.object({
  cwd: z.string().min(1).optional(),
  refresh: z.boolean().default(false),
  harness: harnessSchema.optional(),
});

export const modelsOutputSchema = modelsResponseSchema;

export const createInputSchema = z.object({
  harness: harnessSchema,
  model: modelSchema,
  effort: effortSchema.optional(),
  workspace: workspaceModeSchema,
  cwd: z.string().min(1).optional(),
  allowNestedDispatch: z.boolean().default(false),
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
  archiveNotice: archiveNoticeSchema.optional(),
  allowNestedDispatch: z.boolean(),
  dispatchOrigin: dispatchOriginSchema.optional(),
  turnCount: z.number().int().nonnegative(),
  idempotentReplay: z.boolean(),
  reused: z.boolean(),
});

export const sendInputSchema = z.object({
  id: sessionIdSchema,
  prompt: z.string().min(1).optional(),
  promptStdin: z.boolean().default(false),
  detach: z.boolean().default(false),
  requestId: requestIdSchema.optional(),
});

export const invokeInputSchema = z.object({
  harness: harnessSchema,
  model: modelSchema,
  effort: effortSchema.optional(),
  workspace: workspaceModeSchema,
  cwd: z.string().min(1).optional(),
  prompt: z.string().min(1).optional(),
  promptStdin: z.boolean().default(false),
  detach: z.boolean().default(false),
  allowNestedDispatch: z.boolean().default(false),
  requestId: requestIdSchema.optional(),
});

export const invokeAcceptedOutputSchema = z.object({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  status: turnStatusSchema,
  replyDeliveryStatus: replyDeliveryStatusSchema,
  replyDeliveryDetail: z.string().min(1).optional(),
  hasTranscriptGap: z.boolean(),
  observationGaps: z.array(observationGapSchema).optional(),
  executionTarget: executionTargetSchema,
  effortSelection: effortSelectionSchema,
  workspace: workspaceSchema,
  observedTarget: observedTargetSchema.optional(),
  targetDivergence: targetDivergenceSchema.optional(),
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  archiveSync: sessionArchiveSyncStatusSchema.optional(),
  archiveNotice: archiveNoticeSchema.optional(),
  allowNestedDispatch: z.boolean(),
  dispatchOrigin: dispatchOriginSchema.optional(),
  idempotentReplay: z.boolean(),
  reused: z.boolean(),
});

export const invokeCompletedOutputSchema = z.object({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  status: z.literal("completed"),
  replyDeliveryStatus: replyDeliveryStatusSchema,
  replyDeliveryDetail: z.string().min(1).optional(),
  hasTranscriptGap: z.boolean(),
  observationGaps: z.array(observationGapSchema).optional(),
  executionTarget: executionTargetSchema,
  effortSelection: effortSelectionSchema,
  workspace: workspaceSchema,
  observedTarget: observedTargetSchema.optional(),
  targetDivergence: targetDivergenceSchema.optional(),
  resultText: z.string().optional(),
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  archiveSync: sessionArchiveSyncStatusSchema.optional(),
  archiveNotice: archiveNoticeSchema.optional(),
  allowNestedDispatch: z.boolean(),
  dispatchOrigin: dispatchOriginSchema.optional(),
  idempotentReplay: z.boolean(),
  reused: z.boolean(),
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
  all: z.boolean().optional(),
  any: z.boolean().optional(),
  timeoutMs: z
    .string()
    .regex(/^[1-9]\d*$/u, "Must be a positive integer.")
    .refine((value) => {
      const parsed = Number(value);
      return Number.isSafeInteger(parsed) && parsed >= 1;
    }, "Must be a positive safe integer.")
    .optional(),
  targets: z.array(urlSafeIdSchema).min(1),
});

export const waitOutputSchema = z.object({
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

export const statusInputSchema = z.object({
  id: urlSafeIdSchema,
});

export const archiveSyncStatusSchema = sessionArchiveSyncStatusSchema;

export const sessionStatusOutputSchema = sessionStatusResponseSchema;

export const turnStatusOutputSchema = turnStatusResponseSchema;

const positiveIntStringSchema = z
  .string()
  .regex(/^[1-9]\d*$/u, "Must be a positive integer.")
  .refine((value) => {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 1;
  }, "Must be a positive safe integer.");

export const listInputSchema = z.object({
  cwd: z.string().min(1).optional(),
  allRepos: z.boolean().default(false),
  includeClosed: z.boolean().default(false),
  all: z.boolean().default(false),
  harness: harnessSchema.optional(),
  status: agentSessionSummaryStatusSchema.optional(),
  limit: positiveIntStringSchema.optional(),
  cursor: z.string().min(1).optional(),
});

export const listOutputSchema = sessionListResponseSchema;

export const turnsInputSchema = z.object({
  sessionId: sessionIdSchema,
  limit: positiveIntStringSchema.optional(),
  cursor: z.string().min(1).optional(),
});

export const turnsOutputSchema = turnsPageResponseSchema;

export const logsInputSchema = z.object({
  id: urlSafeIdSchema,
  tail: z
    .string()
    .regex(/^[1-9]\d*$/u, "Must be a positive integer.")
    .refine(
      (value) => {
        const parsed = Number(value);
        return (
          Number.isSafeInteger(parsed) &&
          parsed >= 1 &&
          parsed <= MAX_MILESTONES_TAIL
        );
      },
      `Must be an integer between 1 and ${String(MAX_MILESTONES_TAIL)}.`,
    )
    .optional(),
  afterSeq: z
    .string()
    .regex(/^\d+$/u, "Must be a non-negative integer.")
    .refine((value) => {
      const parsed = Number(value);
      return (
        Number.isSafeInteger(parsed) &&
        parsed >= 0 &&
        parsed <= MAX_MILESTONE_AFTER_SEQ
      );
    }, "Must be a non-negative safe integer.")
    .optional(),
  follow: z.boolean().default(false),
});

export const milestoneRecordSchema = milestoneEventSchema;
export const milestoneControlRecordSchema = milestoneControlEventSchema;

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
  reclamation: worktreeReclamationEvidenceSchema.optional(),
});

export const gcInputSchema = z.object({
  idleMs: z
    .string()
    .regex(/^\d+$/u, "Must be a non-negative integer.")
    .refine((value) => {
      const parsed = Number(value);
      return Number.isSafeInteger(parsed) && parsed >= 0;
    }, "Must be a non-negative safe integer.")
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
  reclaimedWorktrees: z.array(reclaimedWorktreeEntrySchema),
});

export const doctorInputSchema = z.object({
  cwd: z.string().min(1).optional(),
  refresh: z.boolean().default(true),
});

export const doctorOutputSchema = doctorResponseSchema;

export const quotaInputSchema = z.object({
  refresh: z.boolean().default(false),
  harness: harnessSchema.optional(),
});

export const quotaOutputSchema = quotaResponseSchema;

export const cliFailurePayloadSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  sessionId: sessionIdSchema.optional(),
  turnId: turnIdSchema.optional(),
  status: turnStatusSchema.optional(),
  replyDeliveryStatus: replyDeliveryStatusSchema.optional(),
  replyDeliveryDetail: z.string().min(1).optional(),
  hasTranscriptGap: z.boolean().optional(),
  observationGaps: z.array(observationGapSchema).optional(),
  archiveSync: sessionArchiveSyncStatusSchema.optional(),
  observedTarget: observedTargetSchema.optional(),
  targetDivergence: targetDivergenceSchema.optional(),
  archiveNotice: archiveNoticeSchema.optional(),
  error: turnErrorSchema.optional(),
});

export const notFoundFailurePayloadSchema = z.object({
  id: z.string().min(1),
  message: z.string().min(1),
});

export const daemonStatusInputSchema = z.object({});

export const daemonStartInputSchema = z.object({});

export const daemonStopInputSchema = z.object({});

export const daemonRestartInputSchema = z.object({});

export const daemonStatusOutputSchema = daemonStatusResultSchema;

export const daemonStopOutputSchema = daemonStopResultSchema;

export const daemonFailurePayloadSchema = cliFailurePayloadSchema.extend({
  pid: z.number().int().positive().optional(),
  nodeId: nodeIdSchema.optional(),
  daemonInstanceId: z.string().min(1).optional(),
  protocolVersion: z.number().int().optional(),
  expectedProtocolVersion: z.number().int().optional(),
  ipcEndpoint: z.string().min(1).optional(),
  ownerIpcEndpoint: z.string().min(1).optional(),
  configPath: z.string().min(1).optional(),
  recommendedAction: z.string().min(1).optional(),
  blockingTurns: z.array(daemonStopBlockerSchema).optional(),
});

export const setupInputSchema = z.object({
  nodeName: z.string().min(1).optional(),
  hubUrl: z.string().min(1).optional(),
  tokenStdin: z.boolean().default(false),
  noHub: z.boolean().default(false),
  apply: z.boolean().default(false),
});

export const setupOutputSchema = nodeSetupResultSchema;

export const setupFailurePayloadSchema = daemonFailurePayloadSchema.extend({
  saved: z.boolean().optional(),
  appliedToDaemon: z.boolean().optional(),
  configPath: z.string().min(1).optional(),
  configDigest: z.string().min(1).optional(),
  currentNodeId: nodeIdSchema.optional(),
  requestedNodeId: nodeIdSchema.optional(),
  lockedHubUrl: z.string().min(1).optional(),
  requestedHubUrl: z.string().min(1).optional(),
  pendingOutboxCount: z.number().int().nonnegative().optional(),
  openSessionIds: z.array(sessionIdSchema).optional(),
  pendingWorktreeSessionIds: z.array(sessionIdSchema).optional(),
});

export const toolsInputSchema = z.object({
  id: urlSafeIdSchema,
  limit: positiveIntStringSchema.optional(),
  cursor: z.string().min(1).optional(),
});

export const toolsOutputSchema = toolsPageResponseSchema;

export const toolInputSchema = z.object({
  id: urlSafeIdSchema,
  toolCallId: toolCallIdSchema,
});

export const toolOutputSchema = toolCallDetailResponseSchema;

export const transcriptInputSchema = z.object({
  id: urlSafeIdSchema,
  turn: turnIdSchema.optional(),
  limit: positiveIntStringSchema.optional(),
  cursor: z.string().min(1).optional(),
});

export const transcriptOutputSchema = transcriptPageResponseSchema;

export const entryInputSchema = z.object({
  entryId: entryIdSchema,
  session: sessionIdSchema.optional(),
});

export const entryOutputSchema = transcriptRecordSchema;

export const attachmentInputSchema = z.object({
  attachmentId: attachmentIdSchema,
  out: z.string().trim().min(1),
  session: sessionIdSchema.optional(),
});

export const attachmentOutputSchema = z.object({
  attachmentId: attachmentIdSchema,
  outPath: z.string().min(1),
  byteLength: z.number().int().nonnegative(),
  sha256: z.string().min(1),
  mediaType: z.string().min(1).optional(),
  originalName: z.string().min(1).optional(),
});

export const attachmentFailurePayloadSchema = cliFailurePayloadSchema.extend({
  reason: z.string().min(1).optional(),
  attachment: transcriptAttachmentRefSchema.optional(),
});

export const ledgerInputSchema = z.object({
  id: urlSafeIdSchema,
  limit: positiveIntStringSchema.optional(),
  cursor: z.string().min(1).optional(),
});

export const ledgerOutputSchema = ledgerPageResponseSchema;

export const exportInputSchema = z.object({
  session: sessionIdSchema,
  out: z.string().trim().min(1),
  strict: z.boolean().default(false),
});

export const exportOutputSchema = z.object({
  sessionId: sessionIdSchema,
  outDir: z.string().min(1),
  transcriptPath: z.string().min(1),
  recordsCount: z.number().int().nonnegative(),
  gapsCount: z.number().int().nonnegative(),
  complete: z.boolean(),
  inlineAttachmentsDownloaded: z.number().int().nonnegative(),
  externalReferencesCount: z.number().int().nonnegative(),
  totalAttachmentBytes: z.number().int().nonnegative(),
  attachmentPaths: z.array(z.string().min(1)),
});

export const ticketsInitInputSchema = z.object({
  config: z.string().min(1).optional(),
  ticketsDir: z.string().min(1).default("issues"),
  completedStatus: z.array(ticketStatusSchema).min(1),
});

export const ticketsInitOutputSchema = initTicketGraphResultSchema;

export const ticketsCheckInputSchema = z.object({
  config: z.string().min(1).optional(),
});

export const ticketsCheckOutputSchema = checkTicketGraphResultSchema;

export const ticketsCreateInputSchema = z.object({
  config: z.string().min(1).optional(),
  id: ticketIdSchema.optional(),
  status: ticketStatusSchema,
  blockedBy: z.array(ticketIdSchema).default([]),
  body: z.string().optional(),
  bodyStdin: z.boolean().default(false),
  filename: z.string().min(1).optional(),
});

export const ticketsCreateOutputSchema = createTicketResultSchema;

export const ticketsBatchInputSchema = z.object({
  config: z.string().min(1).optional(),
  input: z.string().min(1).optional(),
  inputStdin: z.boolean().default(false),
});

export const ticketsBatchOutputSchema = batchCreateTicketsResultSchema;

export const ticketsShowInputSchema = z.object({
  ticketId: ticketIdSchema,
  config: z.string().min(1).optional(),
});

export const ticketsShowOutputSchema = showTicketResultSchema;

export const ticketsListInputSchema = z.object({
  config: z.string().min(1).optional(),
  filter: ticketListFilterSchema.default("all"),
  status: ticketStatusSchema.optional(),
});

export const ticketsListOutputSchema = listTicketsResultSchema;

export const ticketsStatusInputSchema = z.object({
  ticketIds: z.array(ticketIdSchema).min(1),
  config: z.string().min(1).optional(),
  status: ticketStatusSchema,
});

export const ticketsStatusOutputSchema = updateTicketStatusResultSchema;

export const ticketsDepsInputSchema = z.object({
  ticketId: ticketIdSchema,
  config: z.string().min(1).optional(),
  set: z.array(ticketIdSchema).default([]),
  clear: z.boolean().default(false),
});

export const ticketsDepsOutputSchema = updateTicketDepsResultSchema;

export const ticketsHistoryInputSchema = z.object({
  config: z.string().min(1).optional(),
  graphId: ticketGraphIdSchema.optional(),
  turn: turnIdSchema.optional(),
  replica: z.string().min(1).optional(),
  ticket: ticketIdSchema.optional(),
  includeContent: z.boolean().default(false),
  limit: positiveIntStringSchema.optional(),
  cursor: z.string().min(1).optional(),
});

export const ticketsHistoryOutputSchema = listTicketHistoryResultSchema;

export const ticketsForkIdInputSchema = z.object({
  config: z.string().min(1).optional(),
});

export const ticketsForkIdOutputSchema = forkTicketGraphIdResultSchema;

export const ticketsSyncInputSchema = z.object({
  config: z.string().min(1).optional(),
});

export const ticketsSyncOutputSchema = syncTicketGraphResultSchema;

export const ticketFailurePayloadSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  configPath: z.string().min(1).optional(),
  ticketGraphId: z.string().min(1).optional(),
  ticketId: z.string().min(1).optional(),
  filePath: z.string().min(1).optional(),
  field: z.string().min(1).optional(),
  cyclePath: z.array(ticketIdSchema).min(2).optional(),
  fileWritten: z.boolean().optional(),
  historyRecorded: z.boolean().optional(),
  historyGap: ticketHistoryGapSchema.optional(),
  archiveStatus: ticketArchiveStatusSchema.optional(),
  archiveNotice: archiveNoticeSchema.optional(),
  items: z.array(updateTicketStatusItemResultSchema).optional(),
});

export const ticketBatchFailurePayloadSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  configPath: z.string().min(1).optional(),
  ticketGraphId: z.string().min(1).optional(),
  ticketId: z.string().min(1).optional(),
  filePath: z.string().min(1).optional(),
  field: z.string().min(1).optional(),
  cyclePath: z.array(ticketIdSchema).min(2).optional(),
  fileWritten: z.boolean().optional(),
  historyRecorded: z.boolean().optional(),
  historyGap: ticketHistoryGapSchema.optional(),
  archiveStatus: ticketArchiveStatusSchema.optional(),
  archiveNotice: archiveNoticeSchema.optional(),
  refToTicketId: z.record(z.string(), ticketIdSchema).optional(),
  items: z.array(batchCreateTicketItemResultSchema).optional(),
  issues: z.array(ticketBatchIssueSchema).optional(),
});
