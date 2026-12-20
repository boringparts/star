import { z } from "zod";

import {
  isoTimestampSchema,
  sessionIdSchema,
  turnIdSchema,
  urlSafeIdSchema,
} from "./identifiers.ts";
import { archiveModeSchema, archiveNoticeSchema } from "./session.ts";

export const DEFAULT_TICKET_GRAPH_CONFIG_FILENAME = "star-tickets.json";
export const TICKET_GRAPH_FORMAT = "star-ticket-graph";
export const TICKET_GRAPH_SCHEMA_VERSION = 1;

/**
 * Normalizes a POSIX-style relative directory path contained within a ticket
 * graph config directory. Returns `undefined` for empty, absolute, backslash,
 * control-character, or escaping (`..`) paths.
 */
export function normalizeTicketRelativeDir(raw: string): string | undefined {
  if (
    raw.length === 0 ||
    raw.includes("\0") ||
    raw.includes("\r") ||
    raw.includes("\n") ||
    raw.includes("\\") ||
    raw.startsWith("/") ||
    /^[A-Za-z]:/u.test(raw)
  ) {
    return undefined;
  }
  const stack: string[] = [];
  for (const segment of raw.split("/")) {
    if (segment.length === 0 || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (stack.length === 0) {
        return undefined;
      }
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.length === 0 ? "." : stack.join("/");
}

/**
 * Normalizes a POSIX-style relative Markdown file path contained within a
 * ticket directory. Returns `undefined` if it escapes the directory or does not
 * end with `.md`.
 */
export function normalizeTicketRelativeFilePath(
  raw: string,
): string | undefined {
  const normalized = normalizeTicketRelativeDir(raw);
  if (
    normalized === undefined ||
    normalized === "." ||
    raw.endsWith("/") ||
    !normalized.endsWith(".md")
  ) {
    return undefined;
  }
  return normalized;
}

export const ticketGraphIdSchema = z
  .string()
  .regex(
    /^tg_[A-Za-z0-9._-]+$/u,
    "Ticket graph ID must start with 'tg_' followed by URL-safe [A-Za-z0-9._-] characters.",
  );
export type TicketGraphId = z.output<typeof ticketGraphIdSchema>;

export const ticketIdSchema = urlSafeIdSchema;
export type TicketId = z.output<typeof ticketIdSchema>;

export const ticketBatchRefSchema = z
  .string()
  .min(1, "Ticket ref must not be empty.")
  .refine(
    (value) => value.trim() === value && !/[\0\r\n]/u.test(value),
    "Ticket ref must be a single-line string without leading or trailing whitespace.",
  );
export type TicketBatchRef = z.output<typeof ticketBatchRefSchema>;

export const ticketStatusSchema = z
  .string()
  .min(1, "Ticket status must not be empty.")
  .refine(
    (value) => value.trim() === value && !/[\0\r\n]/u.test(value),
    "Ticket status must be a single-line string without leading or trailing whitespace.",
  );
export type TicketStatus = z.output<typeof ticketStatusSchema>;

export const ticketRelativeDirSchema = z
  .string()
  .min(1, "Ticket directory must not be empty.")
  .refine((value) => {
    const normalized = normalizeTicketRelativeDir(value);
    return normalized !== undefined && normalized === value;
  }, "ticketsDir must be a normalized relative POSIX path within the config directory.");

export const ticketCompletedStatusesSchema = z
  .array(ticketStatusSchema)
  .min(1, "At least one completed status is required.")
  .refine(
    (values) => new Set(values).size === values.length,
    "completedStatuses must not contain duplicates.",
  );

export const ticketBlockedBySchema = z
  .array(ticketIdSchema)
  .refine(
    (values) => new Set(values).size === values.length,
    "blocked_by must not contain duplicate ticket IDs.",
  );

/**
 * On-disk configuration schema for a Star local Markdown ticket graph
 * (`star-tickets.json`). Contains no archive destination, Hub URL, or history.
 */
export const ticketGraphConfigSchema = z.strictObject({
  format: z.literal(TICKET_GRAPH_FORMAT),
  schemaVersion: z.literal(TICKET_GRAPH_SCHEMA_VERSION),
  ticketGraphId: ticketGraphIdSchema,
  ticketsDir: ticketRelativeDirSchema,
  completedStatuses: ticketCompletedStatusesSchema,
});
export type TicketGraphConfig = z.output<typeof ticketGraphConfigSchema>;

export const ticketListFilterSchema = z.enum(["all", "unblocked", "blocked"]);
export type TicketListFilter = z.output<typeof ticketListFilterSchema>;

export const ticketGraphIssueCodeSchema = z.enum([
  "TICKET_FILE_INVALID",
  "UNSUPPORTED_LEGACY_TICKET_FORMAT",
  "TICKET_STORAGE_ERROR",
  "DUPLICATE_TICKET_ID",
  "MISSING_PREREQUISITE",
  "SELF_DEPENDENCY",
  "DEPENDENCY_CYCLE",
]);
export type TicketGraphIssueCode = z.output<typeof ticketGraphIssueCodeSchema>;

export const ticketGraphIssueSchema = z.object({
  code: ticketGraphIssueCodeSchema,
  message: z.string().min(1),
  ticketId: ticketIdSchema.optional(),
  filePath: z.string().min(1).optional(),
  field: z.string().min(1).optional(),
  cyclePath: z.array(ticketIdSchema).min(2).optional(),
});
export type TicketGraphIssue = z.output<typeof ticketGraphIssueSchema>;

export const ticketBatchIssueCodeSchema = z.enum([
  "INVALID_ARGUMENT",
  "DUPLICATE_TICKET_REF",
  "DUPLICATE_TICKET_ID",
  "TICKET_ID_ALREADY_EXISTS",
  "TICKET_FILE_EXISTS",
  "MISSING_PREREQUISITE",
  "SELF_DEPENDENCY",
  "DEPENDENCY_CYCLE",
  "TICKET_FILE_INVALID",
  "UNSUPPORTED_LEGACY_TICKET_FORMAT",
  "TICKET_STORAGE_ERROR",
]);
export type TicketBatchIssueCode = z.output<typeof ticketBatchIssueCodeSchema>;

export const ticketBatchIssueSchema = z.object({
  code: ticketBatchIssueCodeSchema,
  message: z.string().min(1),
  index: z.number().int().nonnegative().optional(),
  ref: ticketBatchRefSchema.optional(),
  ticketId: ticketIdSchema.optional(),
  filePath: z.string().min(1).optional(),
  field: z.string().min(1).optional(),
  cyclePath: z.array(ticketIdSchema).min(2).optional(),
});
export type TicketBatchIssue = z.output<typeof ticketBatchIssueSchema>;

export const ticketSummarySchema = z.object({
  id: ticketIdSchema,
  status: ticketStatusSchema,
  completed: z.boolean(),
  blockedBy: z.array(ticketIdSchema),
  unfinishedDirectPrerequisites: z.array(ticketIdSchema),
  filePath: z.string().min(1),
  title: z.string().min(1).optional(),
});
export type TicketSummary = z.output<typeof ticketSummarySchema>;

export const ticketRecordSchema = ticketSummarySchema.extend({
  body: z.string(),
});
export type TicketRecord = z.output<typeof ticketRecordSchema>;

export const ticketObservationIdSchema = z
  .string()
  .regex(
    /^obs_[A-Za-z0-9._-]+$/u,
    "Ticket observation ID must start with 'obs_' followed by URL-safe [A-Za-z0-9._-] characters.",
  );
export type TicketObservationId = z.output<typeof ticketObservationIdSchema>;

export const ticketObservationOperationSchema = z.enum([
  "init",
  "create",
  "batch",
  "status",
  "deps",
  "fork_id",
  "sync",
]);
export type TicketObservationOperation = z.output<
  typeof ticketObservationOperationSchema
>;

export const ticketObservationCompletenessSchema = z.enum([
  "partial",
  "complete",
  "incomplete",
]);
export type TicketObservationCompleteness = z.output<
  typeof ticketObservationCompletenessSchema
>;

export const ticketObservationResultStatusSchema = z.enum([
  "succeeded",
  "partial",
  "failed",
]);
export type TicketObservationResultStatus = z.output<
  typeof ticketObservationResultStatusSchema
>;

export const ticketHistoryFileStateSchema = z.enum([
  "written",
  "unchanged",
  "failed",
  "not_attempted",
  "observed",
]);
export type TicketHistoryFileState = z.output<
  typeof ticketHistoryFileStateSchema
>;

export const ticketHistoryStateSchema = z.enum([
  "recorded",
  "failed",
  "not_attempted",
]);
export type TicketHistoryState = z.output<typeof ticketHistoryStateSchema>;

export const ticketHistoryGapSchema = z.object({
  code: z.string().min(1),
  filePath: z.string().min(1).optional(),
  ticketId: ticketIdSchema.optional(),
  message: z.string().min(1),
});
export type TicketHistoryGap = z.output<typeof ticketHistoryGapSchema>;

export const ticketHistoryErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  field: z.string().min(1).optional(),
  cyclePath: z.array(ticketIdSchema).min(2).optional(),
});
export type TicketHistoryError = z.output<typeof ticketHistoryErrorSchema>;

export const ticketHistoryItemMetadataSchema = z.object({
  title: z.string().min(1).optional(),
  status: ticketStatusSchema.optional(),
  completed: z.boolean().optional(),
  blockedBy: z.array(ticketIdSchema).optional(),
});
export type TicketHistoryItemMetadata = z.output<
  typeof ticketHistoryItemMetadataSchema
>;

export const ticketObservationDetailsSchema = z.object({
  ticketsDir: ticketRelativeDirSchema.optional(),
  completedStatuses: ticketCompletedStatusesSchema.optional(),
  targetStatus: ticketStatusSchema.optional(),
  previousTicketGraphId: ticketGraphIdSchema.optional(),
  ticketIds: z.array(ticketIdSchema).optional(),
  manifestTicketIds: z.array(ticketIdSchema).optional(),
  refToTicketId: z.record(z.string(), ticketIdSchema).optional(),
  error: ticketHistoryErrorSchema.optional(),
});
export type TicketObservationDetails = z.output<
  typeof ticketObservationDetailsSchema
>;

export const ticketHistoryItemSchema = z.object({
  seq: z.number().int().nonnegative(),
  ticketId: ticketIdSchema,
  filePath: z.string().min(1).optional(),
  fileState: ticketHistoryFileStateSchema,
  historyState: ticketHistoryStateSchema,
  statusBefore: ticketStatusSchema.optional(),
  statusAfter: ticketStatusSchema.optional(),
  blockedByBefore: z.array(ticketIdSchema).optional(),
  blockedByAfter: z.array(ticketIdSchema).optional(),
  contentHash: z.string().min(1).optional(),
  contentByteLength: z.number().int().nonnegative().optional(),
  content: z.string().optional(),
  metadata: ticketHistoryItemMetadataSchema.optional(),
  error: ticketHistoryErrorSchema.optional(),
});
export type TicketHistoryItem = z.output<typeof ticketHistoryItemSchema>;

export const ticketHistoryObservationSchema = z.object({
  observationId: ticketObservationIdSchema,
  factId: ticketObservationIdSchema,
  ticketGraphId: ticketGraphIdSchema,
  operation: ticketObservationOperationSchema,
  copyRoot: z.string().min(1),
  configPath: z.string().min(1),
  observedAt: isoTimestampSchema,
  completeness: ticketObservationCompletenessSchema,
  gaps: z.array(ticketHistoryGapSchema).optional(),
  originSessionId: sessionIdSchema.optional(),
  originTurnId: turnIdSchema.optional(),
  originArchiveMode: archiveModeSchema.optional(),
  originArchiveHubUrl: z.string().min(1).optional(),
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  archiveConflictReason: z.string().min(1).optional(),
  resultStatus: ticketObservationResultStatusSchema,
  details: ticketObservationDetailsSchema.optional(),
  items: z.array(ticketHistoryItemSchema),
});
export type TicketHistoryObservation = z.output<
  typeof ticketHistoryObservationSchema
>;

export const listTicketHistoryResultSchema = z.object({
  ticketGraphId: ticketGraphIdSchema.optional(),
  turnId: turnIdSchema.optional(),
  ticketId: ticketIdSchema.optional(),
  copyRoot: z.string().min(1).optional(),
  items: z.array(ticketHistoryObservationSchema),
  nextCursor: z.string().min(1).optional(),
});
export type ListTicketHistoryResult = z.output<
  typeof listTicketHistoryResultSchema
>;

/**
 * Outcome of deciding and enqueueing outbound Hub archiving for a local ticket
 * graph write or sync, kept separate from file writes and local `tickets.sqlite`
 * history gaps.
 */
export const ticketArchiveStatusSchema = z.strictObject({
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  state: z.enum(["local_only", "queued", "failed", "not_attempted"]),
  queued: z.boolean(),
  factId: ticketObservationIdSchema.optional(),
  observedAt: isoTimestampSchema.optional(),
  error: z.string().min(1).optional(),
});
export type TicketArchiveStatus = z.output<typeof ticketArchiveStatusSchema>;

export const initTicketGraphResultSchema = z.object({
  configPath: z.string().min(1),
  ticketGraphId: ticketGraphIdSchema,
  ticketsDir: ticketRelativeDirSchema,
  completedStatuses: ticketCompletedStatusesSchema,
  historyRecorded: z.boolean(),
  historyGap: ticketHistoryGapSchema.optional(),
  archiveStatus: ticketArchiveStatusSchema.optional(),
  archiveNotice: archiveNoticeSchema.optional(),
});
export type InitTicketGraphResult = z.output<
  typeof initTicketGraphResultSchema
>;

export const checkTicketGraphResultSchema = z.object({
  ok: z.boolean(),
  ticketGraphId: ticketGraphIdSchema,
  configPath: z.string().min(1),
  ticketCount: z.number().int().nonnegative(),
  issues: z.array(ticketGraphIssueSchema),
});
export type CheckTicketGraphResult = z.output<
  typeof checkTicketGraphResultSchema
>;

export const createTicketResultSchema = z.object({
  ticketGraphId: ticketGraphIdSchema,
  configPath: z.string().min(1),
  ticket: ticketRecordSchema,
  fileWritten: z.literal(true),
  historyRecorded: z.boolean(),
  historyGap: ticketHistoryGapSchema.optional(),
  archiveStatus: ticketArchiveStatusSchema.optional(),
  archiveNotice: archiveNoticeSchema.optional(),
});
export type CreateTicketResult = z.output<typeof createTicketResultSchema>;

export const showTicketResultSchema = z.object({
  ticketGraphId: ticketGraphIdSchema,
  configPath: z.string().min(1),
  ticket: ticketRecordSchema,
});
export type ShowTicketResult = z.output<typeof showTicketResultSchema>;

export const listTicketsResultSchema = z.object({
  ticketGraphId: ticketGraphIdSchema,
  configPath: z.string().min(1),
  completedStatuses: ticketCompletedStatusesSchema,
  items: z.array(ticketSummarySchema),
});
export type ListTicketsResult = z.output<typeof listTicketsResultSchema>;

export const batchCreateTicketFileStateSchema = z.enum([
  "written",
  "failed",
  "not_attempted",
]);
export type BatchCreateTicketFileState = z.output<
  typeof batchCreateTicketFileStateSchema
>;

export const batchCreateTicketItemResultSchema = z.object({
  ref: ticketBatchRefSchema.optional(),
  ticketId: ticketIdSchema,
  filePath: z.string().min(1).optional(),
  fileState: batchCreateTicketFileStateSchema,
  historyState: ticketHistoryStateSchema,
  error: ticketHistoryErrorSchema.optional(),
  historyGap: ticketHistoryGapSchema.optional(),
});
export type BatchCreateTicketItemResult = z.output<
  typeof batchCreateTicketItemResultSchema
>;

export const batchCreateTicketsResultSchema = z.object({
  ticketGraphId: ticketGraphIdSchema,
  configPath: z.string().min(1),
  refToTicketId: z.record(z.string(), ticketIdSchema),
  historyRecorded: z.boolean(),
  historyGap: ticketHistoryGapSchema.optional(),
  archiveStatus: ticketArchiveStatusSchema.optional(),
  archiveNotice: archiveNoticeSchema.optional(),
  items: z.array(batchCreateTicketItemResultSchema).min(1),
});
export type BatchCreateTicketsResult = z.output<
  typeof batchCreateTicketsResultSchema
>;

export const updateTicketStatusFileStateSchema = z.enum([
  "written",
  "unchanged",
  "failed",
  "not_attempted",
]);
export type UpdateTicketStatusFileState = z.output<
  typeof updateTicketStatusFileStateSchema
>;

export const updateTicketStatusItemResultSchema = z.object({
  ticketId: ticketIdSchema,
  filePath: z.string().min(1),
  beforeStatus: ticketStatusSchema,
  afterStatus: ticketStatusSchema,
  completed: z.boolean(),
  fileWritten: z.boolean(),
  fileState: updateTicketStatusFileStateSchema,
  historyState: ticketHistoryStateSchema,
  error: ticketHistoryErrorSchema.optional(),
  historyGap: ticketHistoryGapSchema.optional(),
});
export type UpdateTicketStatusItemResult = z.output<
  typeof updateTicketStatusItemResultSchema
>;

export const updateTicketStatusResultSchema = z.object({
  ticketGraphId: ticketGraphIdSchema,
  configPath: z.string().min(1),
  status: ticketStatusSchema,
  historyRecorded: z.boolean(),
  historyGap: ticketHistoryGapSchema.optional(),
  archiveStatus: ticketArchiveStatusSchema.optional(),
  archiveNotice: archiveNoticeSchema.optional(),
  items: z.array(updateTicketStatusItemResultSchema).min(1),
});
export type UpdateTicketStatusResult = z.output<
  typeof updateTicketStatusResultSchema
>;

export const updateTicketDepsResultSchema = z.object({
  ticketGraphId: ticketGraphIdSchema,
  configPath: z.string().min(1),
  ticketId: ticketIdSchema,
  filePath: z.string().min(1),
  beforeBlockedBy: z.array(ticketIdSchema),
  afterBlockedBy: z.array(ticketIdSchema),
  fileWritten: z.boolean(),
  fileState: z.enum(["written", "unchanged"]),
  historyRecorded: z.boolean(),
  historyGap: ticketHistoryGapSchema.optional(),
  archiveStatus: ticketArchiveStatusSchema.optional(),
  archiveNotice: archiveNoticeSchema.optional(),
});
export type UpdateTicketDepsResult = z.output<
  typeof updateTicketDepsResultSchema
>;

export const forkTicketGraphIdResultSchema = z.object({
  configPath: z.string().min(1),
  copyRoot: z.string().min(1),
  previousTicketGraphId: ticketGraphIdSchema,
  ticketGraphId: ticketGraphIdSchema,
  ticketsDir: ticketRelativeDirSchema,
  completedStatuses: ticketCompletedStatusesSchema,
  observationId: ticketObservationIdSchema.optional(),
  factId: ticketObservationIdSchema.optional(),
  observedAt: isoTimestampSchema,
  historyRecorded: z.boolean(),
  historyGap: ticketHistoryGapSchema.optional(),
  archiveStatus: ticketArchiveStatusSchema.optional(),
  archiveNotice: archiveNoticeSchema.optional(),
});
export type ForkTicketGraphIdResult = z.output<
  typeof forkTicketGraphIdResultSchema
>;

export const syncTicketGraphResultSchema = z.object({
  ticketGraphId: ticketGraphIdSchema,
  configPath: z.string().min(1),
  copyRoot: z.string().min(1),
  ticketsDir: ticketRelativeDirSchema,
  completedStatuses: ticketCompletedStatusesSchema,
  observationId: ticketObservationIdSchema.optional(),
  factId: ticketObservationIdSchema.optional(),
  observedAt: isoTimestampSchema,
  complete: z.boolean(),
  completeness: z.enum(["complete", "incomplete"]),
  ticketIds: z.array(ticketIdSchema),
  manifestTicketIds: z.array(ticketIdSchema).optional(),
  gaps: z.array(ticketHistoryGapSchema),
  historyRecorded: z.boolean(),
  historyGap: ticketHistoryGapSchema.optional(),
  archiveStatus: ticketArchiveStatusSchema.optional(),
  archiveNotice: archiveNoticeSchema.optional(),
});
export type SyncTicketGraphResult = z.output<
  typeof syncTicketGraphResultSchema
>;

const archivedContentSha256Schema = z
  .string()
  .regex(
    /^[0-9a-f]{64}$/u,
    "Expected lowercase 64-character hex SHA-256 digest.",
  );

/**
 * Completeness marker carried inside Hub archive `ticket_graph_observation`
 * facts. Distinct from the local `tickets.sqlite` summary enum.
 */
export const archivedTicketObservationCompletenessSchema = z.enum([
  "complete_manifest",
  "partial_write",
  "incomplete_gap",
]);
export type ArchivedTicketObservationCompleteness = z.output<
  typeof archivedTicketObservationCompletenessSchema
>;

export const archivedTicketFileStateSchema = z.enum([
  "written",
  "observed",
  "failed",
  "not_attempted",
]);
export type ArchivedTicketFileState = z.output<
  typeof archivedTicketFileStateSchema
>;

export const archivedTicketChangeOriginSchema = z.strictObject({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
});
export type ArchivedTicketChangeOrigin = z.output<
  typeof archivedTicketChangeOriginSchema
>;

export const archivedTicketErrorSchema = z.strictObject({
  code: z.string().min(1),
  message: z.string().min(1),
});
export type ArchivedTicketError = z.output<typeof archivedTicketErrorSchema>;

export const archivedTicketGapSchema = z.strictObject({
  code: z.string().min(1),
  filePath: z.string().min(1).optional(),
  ticketId: ticketIdSchema.optional(),
  message: z.string().min(1),
});
export type ArchivedTicketGap = z.output<typeof archivedTicketGapSchema>;

export const ticketObservationReplicaSchema = z.strictObject({
  copyRoot: z.string().min(1),
  configPath: z.string().min(1),
});
export type TicketObservationReplica = z.output<
  typeof ticketObservationReplicaSchema
>;

export const ticketObservationGraphConfigSchema = z.strictObject({
  ticketGraphId: ticketGraphIdSchema,
  ticketsDir: ticketRelativeDirSchema,
  completedStatuses: ticketCompletedStatusesSchema,
});
export type TicketObservationGraphConfig = z.output<
  typeof ticketObservationGraphConfigSchema
>;

export const archivedTicketRelativeFilePathSchema = z
  .string()
  .min(1)
  .refine((value) => {
    const normalized = normalizeTicketRelativeFilePath(value);
    return normalized !== undefined && normalized === value;
  }, "filePath must be a normalized POSIX relative '.md' path inside the replica root.");

export const archivedTicketItemSchema = z.strictObject({
  changeId: urlSafeIdSchema,
  seq: z.number().int().positive(),
  ref: ticketBatchRefSchema.optional(),
  ticketId: ticketIdSchema,
  filePath: archivedTicketRelativeFilePathSchema.optional(),
  fileState: archivedTicketFileStateSchema,
  historyState: ticketHistoryStateSchema,
  statusBefore: z.string().min(1).optional(),
  statusAfter: z.string().min(1).optional(),
  blockedByBefore: z.array(ticketIdSchema).optional(),
  blockedByAfter: z.array(ticketIdSchema).optional(),
  contentBlobHash: archivedContentSha256Schema.optional(),
  error: archivedTicketErrorSchema.optional(),
});
export type ArchivedTicketItem = z.output<typeof archivedTicketItemSchema>;

export const ticketGraphObservationFactPayloadSchema = z
  .strictObject({
    observationId: ticketObservationIdSchema,
    operation: ticketObservationOperationSchema,
    replica: ticketObservationReplicaSchema,
    graphConfig: ticketObservationGraphConfigSchema.optional(),
    previousTicketGraphId: ticketGraphIdSchema.optional(),
    completeness: archivedTicketObservationCompletenessSchema,
    manifestTicketIds: z.array(ticketIdSchema).optional(),
    items: z.array(archivedTicketItemSchema),
    gaps: z.array(archivedTicketGapSchema).optional(),
    ticketChangeOrigin: archivedTicketChangeOriginSchema.optional(),
  })
  .superRefine((payload, ctx) => {
    if (
      (payload.operation === "init" || payload.operation === "sync") &&
      payload.graphConfig === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["graphConfig"],
        message: `graphConfig is required for '${payload.operation}' ticket graph observations.`,
      });
    }
    if (
      payload.completeness === "complete_manifest" &&
      payload.manifestTicketIds === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["manifestTicketIds"],
        message:
          "manifestTicketIds is required when completeness is 'complete_manifest'.",
      });
    }
    if (
      payload.completeness !== "complete_manifest" &&
      payload.manifestTicketIds !== undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["manifestTicketIds"],
        message:
          "manifestTicketIds must only be present when completeness is 'complete_manifest'.",
      });
    }
    const seenSeq = new Set<number>();
    const seenChangeIds = new Set<string>();
    for (let i = 0; i < payload.items.length; i += 1) {
      const item = payload.items[i]!;
      if (seenSeq.has(item.seq)) {
        ctx.addIssue({
          code: "custom",
          path: ["items", i, "seq"],
          message: `Duplicate item seq ${String(item.seq)} in ticket graph observation.`,
        });
      }
      seenSeq.add(item.seq);
      if (seenChangeIds.has(item.changeId)) {
        ctx.addIssue({
          code: "custom",
          path: ["items", i, "changeId"],
          message: `Duplicate item changeId '${item.changeId}' in ticket graph observation.`,
        });
      }
      seenChangeIds.add(item.changeId);
    }
  });
export type TicketGraphObservationFactPayload = z.output<
  typeof ticketGraphObservationFactPayloadSchema
>;
