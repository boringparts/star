import { z } from "zod";

import {
  factIdSchema,
  sha256HexSchema,
  worktreeReclamationFactPayloadSchema,
} from "./archive-fact.ts";
import {
  isoTimestampSchema,
  nodeIdSchema,
  sessionIdSchema,
  toolCallIdSchema,
  turnIdSchema,
  urlSafeIdSchema,
} from "./identifiers.ts";
import { milestoneEventSchema } from "./milestone.ts";
import {
  agentSessionLifecycleSchema,
  agentSessionSchema,
  agentSessionSummaryStatusSchema,
  dispatchOriginSchema,
  observationGapSchema,
  replyDeliveryStatusSchema,
  targetDivergenceSchema,
  turnErrorSchema,
  turnStatusSchema,
  type AgentSession,
  type Turn,
} from "./session.ts";
import {
  effortSelectionSchema,
  executionTargetSchema,
  observedTargetSchema,
  type ObservedTarget,
} from "./target.ts";
import {
  archivedTicketChangeOriginSchema,
  archivedTicketErrorSchema,
  archivedTicketFileStateSchema,
  archivedTicketGapSchema,
  archivedTicketObservationCompletenessSchema,
  archivedTicketRelativeFilePathSchema,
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
  buildSafeAttachmentExportPath,
  isSafeRelativeExportPath,
  toolCallSchema,
  transcriptRecordSchema,
  transcriptToolCallSchema,
  type ToolCall,
  type TranscriptAttachmentRef,
  type TranscriptCompleteness,
  type TranscriptRecord,
} from "./transcript.ts";
import {
  quotaSnapshotSchema,
  usageLedgerEntrySchema,
  type UsageLedgerEntry,
} from "./usage.ts";
import { workspaceSchema } from "./workspace.ts";

export const portableExportRecordSchema = z.looseObject({
  ...transcriptRecordSchema.shape,
  nodeId: nodeIdSchema,
  sessionLifecycle: agentSessionLifecycleSchema,
  sessionSummaryStatus: agentSessionSummaryStatusSchema,
  executionTarget: executionTargetSchema,
  effortSelection: effortSelectionSchema,
  observedTarget: observedTargetSchema.optional(),
  targetDivergence: targetDivergenceSchema.optional(),
  workspace: workspaceSchema,
  turnSeq: z.number().int().positive().optional(),
  turnStatus: turnStatusSchema.optional(),
  turnError: turnErrorSchema.optional(),
  turnHasTranscriptGap: z.boolean().optional(),
  toolCall: toolCallSchema.optional(),
  usageLedger: z.array(usageLedgerEntrySchema).optional(),
});
export type PortableExportRecord = z.output<typeof portableExportRecordSchema>;

const FORBIDDEN_EXTRA_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const KNOWN_TRANSCRIPT_RECORD_KEYS: ReadonlySet<string> = new Set(
  Object.keys(transcriptRecordSchema.shape),
);

const KNOWN_EXPORT_RECORD_KEYS: ReadonlySet<string> = new Set(
  Object.keys(portableExportRecordSchema.shape),
);

/**
 * Extracts unknown extension fields from a record while dropping prototype-polluting
 * keys, `undefined` values, and any caller-specified reserved field names.
 */
export function sanitizeExtraRecordFields(
  record: Readonly<Record<string, unknown>>,
  reservedKeys?: ReadonlySet<string>,
): Readonly<Record<string, unknown>> | undefined {
  const extras: Record<string, unknown> = {};
  let hasKeys = false;
  for (const [key, value] of Object.entries(record)) {
    if (
      FORBIDDEN_EXTRA_KEYS.has(key) ||
      value === undefined ||
      (reservedKeys !== undefined && reservedKeys.has(key))
    ) {
      continue;
    }
    extras[key] = value;
    hasKeys = true;
  }
  return hasKeys ? extras : undefined;
}

/**
 * Merges two `observedTarget` observations of the same entity (for example,
 * successive frames of the same turn), giving `turnObserved` precedence field
 * by field. Do not use this to backfill a turn from session-level observations.
 */
export function mergeObservedTargetsForExport(
  sessionObserved: ObservedTarget | undefined,
  turnObserved: ObservedTarget | undefined,
): ObservedTarget | undefined {
  const harnessVersion =
    turnObserved?.harnessVersion ?? sessionObserved?.harnessVersion;
  const provider = turnObserved?.provider ?? sessionObserved?.provider;
  const model = turnObserved?.model ?? sessionObserved?.model;
  const effort = turnObserved?.effort ?? sessionObserved?.effort;
  const nativeSessionId =
    turnObserved?.nativeSessionId ?? sessionObserved?.nativeSessionId;

  if (
    harnessVersion === undefined &&
    provider === undefined &&
    model === undefined &&
    effort === undefined &&
    nativeSessionId === undefined
  ) {
    return undefined;
  }
  return {
    ...(harnessVersion !== undefined ? { harnessVersion } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
  };
}

/**
 * Normalizes an attachment reference for portable export so inline attachments
 * always use a deterministic, traversal-safe `attachments/*` relative path and
 * external references retain metadata only without triggering fetches.
 */
export function normalizeExportAttachmentRef(
  attachment: TranscriptAttachmentRef,
): TranscriptAttachmentRef {
  if (attachment.delivery === "external_reference") {
    return {
      attachmentId: attachment.attachmentId,
      delivery: "external_reference",
      ...(attachment.mediaType !== undefined
        ? { mediaType: attachment.mediaType }
        : {}),
      ...(attachment.originalName !== undefined
        ? { originalName: attachment.originalName }
        : {}),
      ...(attachment.byteLength !== undefined
        ? { byteLength: attachment.byteLength }
        : {}),
      ...(attachment.sha256 !== undefined ? { sha256: attachment.sha256 } : {}),
      ...(attachment.externalUri !== undefined
        ? { externalUri: attachment.externalUri }
        : {}),
    };
  }

  const relativeExportPath = buildSafeAttachmentExportPath(
    attachment.attachmentId,
    attachment.originalName,
  );
  if (!isSafeRelativeExportPath(relativeExportPath)) {
    throw new Error(
      `Generated unsafe relativeExportPath '${relativeExportPath}' for attachment '${attachment.attachmentId}'.`,
    );
  }
  return {
    ...attachment,
    relativeExportPath,
  };
}

export type AssembleExportRecordInput = {
  readonly entry: TranscriptRecord;
  readonly session: AgentSession;
  readonly turn?: Omit<Turn, "promptText" | "resultText"> | undefined;
  readonly toolCall?: ToolCall | undefined;
  readonly usageLedger?: readonly UsageLedgerEntry[] | undefined;
};

/**
 * Assembles one `PortableExportRecord` line shared identically by local node
 * exports and Hub archive exports, preserving unknown extension fields and gaps.
 */
export function assembleExportRecord(
  input: AssembleExportRecordInput,
): PortableExportRecord {
  const { entry, session, turn, toolCall, usageLedger } = input;
  const extras = sanitizeExtraRecordFields(entry, KNOWN_EXPORT_RECORD_KEYS);
  const normalizedAttachment =
    entry.attachment !== undefined
      ? normalizeExportAttachmentRef(entry.attachment)
      : undefined;
  // Turn-scoped entries never inherit session-level observedTarget fields so
  // later turns cannot backfill unknown fields on earlier turns.
  const observedTarget =
    entry.turnId !== undefined ? turn?.observedTarget : session.observedTarget;

  return {
    ...extras,
    entryId: entry.entryId,
    sessionId: entry.sessionId,
    sequence: entry.sequence,
    ...(entry.turnId !== undefined ? { turnId: entry.turnId } : {}),
    observedAt: entry.observedAt,
    source: entry.source,
    ...(entry.harness !== undefined ? { harness: entry.harness } : {}),
    ...(entry.harnessVersion !== undefined
      ? { harnessVersion: entry.harnessVersion }
      : {}),
    kind: entry.kind,
    ...(entry.nativeType !== undefined ? { nativeType: entry.nativeType } : {}),
    ...(entry.nativeItemId !== undefined
      ? { nativeItemId: entry.nativeItemId }
      : {}),
    ...(entry.toolCallId !== undefined ? { toolCallId: entry.toolCallId } : {}),
    ...(entry.parentToolCallId !== undefined
      ? { parentToolCallId: entry.parentToolCallId }
      : {}),
    role: entry.role,
    ...(entry.contentBlobHash !== undefined
      ? { contentBlobHash: entry.contentBlobHash }
      : {}),
    ...(entry.replacesEquivalentEntryIds !== undefined
      ? { replacesEquivalentEntryIds: [...entry.replacesEquivalentEntryIds] }
      : {}),
    byteLength: entry.byteLength,
    completeness: entry.completeness,
    ...(entry.omittedBytes !== undefined
      ? { omittedBytes: entry.omittedBytes }
      : {}),
    ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
    ...(normalizedAttachment !== undefined
      ? { attachment: normalizedAttachment }
      : {}),
    ...(entry.contentText !== undefined
      ? { contentText: entry.contentText }
      : {}),
    ...(entry.nativePayload !== undefined
      ? { nativePayload: entry.nativePayload }
      : {}),
    nodeId: session.nodeId,
    sessionLifecycle: session.lifecycle,
    sessionSummaryStatus: session.summaryStatus,
    executionTarget: turn?.requestedTarget ?? session.executionTarget,
    effortSelection: turn?.effortSelection ?? session.effortSelection,
    ...(observedTarget !== undefined ? { observedTarget } : {}),
    workspace: session.workspace,
    ...(turn !== undefined
      ? {
          turnSeq: turn.turnSeq,
          turnStatus: turn.status,
          ...(turn.targetDivergence !== undefined
            ? { targetDivergence: turn.targetDivergence }
            : {}),
          ...(turn.error !== undefined ? { turnError: turn.error } : {}),
          turnHasTranscriptGap: turn.hasTranscriptGap,
        }
      : {}),
    ...(toolCall !== undefined ? { toolCall } : {}),
    ...(usageLedger !== undefined && usageLedger.length > 0
      ? { usageLedger: [...usageLedger] }
      : {}),
  };
}

function isGapTranscriptCompleteness(
  completeness: TranscriptCompleteness,
): boolean {
  return (
    completeness === "missing_gap" || completeness === "truncated_by_harness"
  );
}

function isIncompleteTranscriptCompleteness(
  completeness: TranscriptCompleteness,
): boolean {
  return (
    isGapTranscriptCompleteness(completeness) ||
    completeness === "partial_interrupted"
  );
}

/**
 * Reports whether an exported transcript record itself represents an actual gap,
 * harness truncation, or omitted byte range. Normal streaming deltas and
 * tool-call start entries with `completeness: "unknown"` are not gaps.
 */
export function isExportRecordGap(record: PortableExportRecord): boolean {
  return (
    record.kind === "gap" ||
    record.role === "gap" ||
    isGapTranscriptCompleteness(record.completeness) ||
    (record.omittedBytes !== undefined && record.omittedBytes > 0)
  );
}

/**
 * Reports whether an exported record carries incomplete transcript or lifecycle
 * evidence (record gap or truncation, `partial_interrupted` completeness, turn
 * transcript gap, `lost`/`unknown` turn or session summary state, or an
 * associated tool call with `missing_gap`/`truncated_by_harness`/`partial_interrupted`
 * completeness or `status: "unknown"`), used to evaluate `--strict` export.
 * Streaming entries with `completeness: "unknown"` in otherwise settled turns
 * are not treated as incomplete.
 */
export function isExportRecordIncomplete(
  record: PortableExportRecord,
): boolean {
  if (isExportRecordGap(record)) {
    return true;
  }
  if (record.completeness === "partial_interrupted") {
    return true;
  }
  if (record.turnHasTranscriptGap === true) {
    return true;
  }
  if (record.turnStatus === "lost" || record.turnStatus === "unknown") {
    return true;
  }
  if (
    record.sessionSummaryStatus === "lost" ||
    record.sessionSummaryStatus === "unknown"
  ) {
    return true;
  }
  if (
    record.toolCall !== undefined &&
    (isIncompleteTranscriptCompleteness(record.toolCall.completeness) ||
      record.toolCall.status === "unknown")
  ) {
    return true;
  }
  return false;
}

export const archiveExportKindValues = [
  "execution_window",
  "ticket_window",
  "ticket_graph",
] as const;
export const archiveExportKindSchema = z.enum(archiveExportKindValues);
export type ArchiveExportKind = z.output<typeof archiveExportKindSchema>;

/**
 * Portable summary returned by v2 `archive.jsonl` exports across ticket-window,
 * execution-window, and ticket-graph export modes.
 */
export const archiveExportOutputSchema = z.strictObject({
  outDir: z.string().min(1),
  archivePath: z.string().min(1),
  exportKind: archiveExportKindSchema,
  recordsCount: z.number().int().nonnegative(),
  recordCountsByType: z.record(
    z.string().min(1),
    z.number().int().nonnegative(),
  ),
  gapsCount: z.number().int().nonnegative(),
  complete: z.boolean(),
  inlineAttachmentsDownloaded: z.number().int().nonnegative(),
  externalReferencesCount: z.number().int().nonnegative(),
  totalAttachmentBytes: z.number().int().nonnegative(),
  attachmentPaths: z.array(z.string().min(1)),
});
export type ArchiveExportOutput = z.output<typeof archiveExportOutputSchema>;

export const archiveSessionExportRecordSchema = z.strictObject({
  schemaVersion: z.literal(2),
  recordType: z.literal("session"),
  sessionId: sessionIdSchema,
  nodeId: nodeIdSchema,
  lifecycle: agentSessionLifecycleSchema,
  summaryStatus: agentSessionSummaryStatusSchema,
  executionTarget: executionTargetSchema,
  effortSelection: effortSelectionSchema,
  allowNestedDispatch: z.boolean(),
  observedTarget: observedTargetSchema.optional(),
  workspace: workspaceSchema,
  dispatchOrigin: dispatchOriginSchema.optional(),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  closedAt: isoTimestampSchema.optional(),
});

export const archiveSessionObservationExportRecordSchema = z.strictObject({
  schemaVersion: z.literal(2),
  recordType: z.literal("session_observation"),
  factId: factIdSchema,
  nodeId: nodeIdSchema,
  sessionId: sessionIdSchema,
  observedAt: isoTimestampSchema,
  contentSha256: sha256HexSchema,
  payload: agentSessionSchema,
});

export const archiveWorktreeReclamationExportRecordSchema = z.strictObject({
  schemaVersion: z.literal(2),
  recordType: z.literal("worktree_reclamation"),
  factId: factIdSchema,
  nodeId: nodeIdSchema,
  sessionId: sessionIdSchema,
  observedAt: isoTimestampSchema,
  contentSha256: sha256HexSchema,
  payload: worktreeReclamationFactPayloadSchema,
});

export const archiveTurnExportRecordSchema = z.strictObject({
  schemaVersion: z.literal(2),
  recordType: z.literal("turn"),
  turnId: turnIdSchema,
  sessionId: sessionIdSchema,
  nodeId: nodeIdSchema,
  turnSeq: z.number().int().positive(),
  daemonVersion: z.string().min(1).optional(),
  status: turnStatusSchema,
  replyDeliveryStatus: replyDeliveryStatusSchema,
  replyDeliveryDetail: z.string().min(1).optional(),
  requestedTarget: executionTargetSchema,
  effortSelection: effortSelectionSchema,
  // Turn-scoped observed fields only; never backfilled from session or catalog.
  observedTarget: observedTargetSchema.optional(),
  targetDivergence: targetDivergenceSchema.optional(),
  promptText: z.string().optional(),
  resultText: z.string().optional(),
  error: turnErrorSchema.optional(),
  hasTranscriptGap: z.boolean(),
  observationGaps: z.array(observationGapSchema).optional(),
  dispatchOrigin: dispatchOriginSchema.optional(),
  startedAt: isoTimestampSchema,
  endedAt: isoTimestampSchema.optional(),
});

export const archiveTurnObservationExportRecordSchema = z.strictObject({
  schemaVersion: z.literal(2),
  recordType: z.literal("turn_observation"),
  factId: factIdSchema,
  nodeId: nodeIdSchema,
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  observedAt: isoTimestampSchema,
  contentSha256: sha256HexSchema,
  turnSeq: z.number().int().positive(),
  status: turnStatusSchema,
  replyDeliveryStatus: replyDeliveryStatusSchema,
  replyDeliveryDetail: z.string().min(1).optional(),
  daemonVersion: z.string().min(1).optional(),
  observedTarget: observedTargetSchema.optional(),
  hasTranscriptGap: z.boolean(),
  observationGaps: z.array(observationGapSchema).optional(),
  error: turnErrorSchema.optional(),
  startedAt: isoTimestampSchema.optional(),
  endedAt: isoTimestampSchema.optional(),
});

export const archiveMilestoneExportRecordSchema = z.strictObject({
  schemaVersion: z.literal(2),
  recordType: z.literal("milestone"),
  factId: factIdSchema,
  nodeId: nodeIdSchema,
  ...milestoneEventSchema.shape,
});

export const archiveToolCallExportRecordSchema = z.strictObject({
  schemaVersion: z.literal(2),
  recordType: z.literal("tool_call"),
  ...transcriptToolCallSchema.shape,
});

export const archiveToolCallObservationExportRecordSchema = z.strictObject({
  schemaVersion: z.literal(2),
  recordType: z.literal("tool_call_observation"),
  factId: factIdSchema,
  nodeId: nodeIdSchema,
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  toolCallId: toolCallIdSchema,
  observedAt: isoTimestampSchema,
  contentSha256: sha256HexSchema,
  toolCall: toolCallSchema,
});

export const archiveTranscriptEntryExportRecordSchema = z.looseObject({
  schemaVersion: z.literal(2),
  recordType: z.literal("transcript_entry"),
  factId: factIdSchema,
  nodeId: nodeIdSchema,
  ...transcriptRecordSchema.shape,
  // v2 multi-record archives store usage ledger entries independently under recordType="usage_ledger".
  usageLedger: z.never().optional(),
});

export const archiveUsageLedgerExportRecordSchema = z.strictObject({
  schemaVersion: z.literal(2),
  recordType: z.literal("usage_ledger"),
  factId: factIdSchema,
  ...usageLedgerEntrySchema.shape,
});

export const archiveQuotaSnapshotExportRecordSchema = z.strictObject({
  schemaVersion: z.literal(2),
  recordType: z.literal("quota_snapshot"),
  factId: factIdSchema,
  ...quotaSnapshotSchema.shape,
});

/**
 * One v2 `archive.jsonl` row describing a single `ticket_graph_observation`
 * fact, preserving original identifiers, replica source, completeness, and gaps.
 */
export const ticketGraphObservationExportRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(2),
    recordType: z.literal("ticket_graph_observation"),
    factId: factIdSchema,
    observationId: ticketObservationIdSchema,
    nodeId: nodeIdSchema,
    ticketGraphId: ticketGraphIdSchema,
    observedAt: isoTimestampSchema,
    contentSha256: sha256HexSchema,
    operation: ticketObservationOperationSchema,
    replica: ticketObservationReplicaSchema,
    graphConfig: ticketObservationGraphConfigSchema.optional(),
    completeness: archivedTicketObservationCompletenessSchema,
    manifestTicketIds: z.array(ticketIdSchema).optional(),
    gaps: z.array(archivedTicketGapSchema).optional(),
    ticketChangeOrigin: archivedTicketChangeOriginSchema.optional(),
  })
  .superRefine((record, ctx) => {
    if (
      (record.operation === "init" || record.operation === "sync") &&
      record.graphConfig === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["graphConfig"],
        message: `graphConfig is required for '${record.operation}' ticket graph observations.`,
      });
    }
    if (
      record.completeness === "complete_manifest" &&
      record.operation !== "sync"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["completeness"],
        message:
          "completeness 'complete_manifest' is only allowed for 'sync' ticket graph observations.",
      });
    }
    if (
      record.completeness === "complete_manifest" &&
      record.manifestTicketIds === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["manifestTicketIds"],
        message:
          "manifestTicketIds is required when completeness is 'complete_manifest'.",
      });
    }
    if (
      record.completeness !== "complete_manifest" &&
      record.manifestTicketIds !== undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["manifestTicketIds"],
        message:
          "manifestTicketIds must only be present when completeness is 'complete_manifest'.",
      });
    }
  });
export type TicketGraphObservationExportRecord = z.output<
  typeof ticketGraphObservationExportRecordSchema
>;

/**
 * One v2 `archive.jsonl` row describing a single ticket change or observed
 * ticket entry belonging to a `ticket_graph_observation` fact.
 */
export const ticketChangeExportRecordSchema = z.strictObject({
  schemaVersion: z.literal(2),
  recordType: z.literal("ticket_change"),
  changeId: urlSafeIdSchema,
  observationFactId: factIdSchema,
  nodeId: nodeIdSchema,
  ticketGraphId: ticketGraphIdSchema,
  ticketId: ticketIdSchema,
  seq: z.number().int().positive(),
  ref: ticketBatchRefSchema.optional(),
  observedAt: isoTimestampSchema,
  replica: ticketObservationReplicaSchema,
  operation: ticketObservationOperationSchema,
  filePath: archivedTicketRelativeFilePathSchema.optional(),
  fileState: archivedTicketFileStateSchema,
  historyState: ticketHistoryStateSchema,
  statusBefore: z.string().min(1).optional(),
  statusAfter: z.string().min(1).optional(),
  blockedByBefore: z.array(ticketIdSchema).optional(),
  blockedByAfter: z.array(ticketIdSchema).optional(),
  markdownText: z.string().optional(),
  error: archivedTicketErrorSchema.optional(),
  ticketChangeOrigin: archivedTicketChangeOriginSchema.optional(),
});
export type TicketChangeExportRecord = z.output<
  typeof ticketChangeExportRecordSchema
>;

/**
 * Discriminated union of ticket-domain `archive.jsonl` records emitted by
 * `GET /api/v2/export/tickets` (also included in `archiveExportRecordSchema`).
 */
export const ticketExportRecordSchema = z.discriminatedUnion("recordType", [
  ticketGraphObservationExportRecordSchema,
  ticketChangeExportRecordSchema,
]);
export type TicketExportRecord = z.output<typeof ticketExportRecordSchema>;

/**
 * Reports whether a ticket export record represents a gap or failure
 * (`incomplete_gap`, non-empty `gaps`, or `fileState`/`historyState === "failed"`).
 */
export function isTicketExportRecordIncomplete(
  record: TicketExportRecord,
): boolean {
  if (record.recordType === "ticket_graph_observation") {
    return (
      record.completeness === "incomplete_gap" ||
      (record.gaps !== undefined && record.gaps.length > 0)
    );
  }
  return record.fileState === "failed" || record.historyState === "failed";
}

export const archiveExportRecordTypeValues = [
  "session",
  "session_observation",
  "worktree_reclamation",
  "turn",
  "turn_observation",
  "milestone",
  "tool_call",
  "tool_call_observation",
  "transcript_entry",
  "usage_ledger",
  "quota_snapshot",
  "ticket_graph_observation",
  "ticket_change",
] as const;
export const archiveExportRecordTypeSchema = z.enum(
  archiveExportRecordTypeValues,
);
export type ArchiveExportRecordType = z.output<
  typeof archiveExportRecordTypeSchema
>;

/**
 * Multi-record-type Hub v2 NDJSON line schema (`archive.jsonl`), keeping each
 * entity and archive fact distinct (across both execution and ticket domains)
 * and linked strictly by original identifiers.
 */
export const archiveExportRecordSchema = z.discriminatedUnion("recordType", [
  archiveSessionExportRecordSchema,
  archiveSessionObservationExportRecordSchema,
  archiveWorktreeReclamationExportRecordSchema,
  archiveTurnExportRecordSchema,
  archiveTurnObservationExportRecordSchema,
  archiveMilestoneExportRecordSchema,
  archiveToolCallExportRecordSchema,
  archiveToolCallObservationExportRecordSchema,
  archiveTranscriptEntryExportRecordSchema,
  archiveUsageLedgerExportRecordSchema,
  archiveQuotaSnapshotExportRecordSchema,
  ticketGraphObservationExportRecordSchema,
  ticketChangeExportRecordSchema,
]);
export type ArchiveExportRecord = z.output<typeof archiveExportRecordSchema>;

export const KNOWN_ARCHIVE_TRANSCRIPT_EXPORT_KEYS: ReadonlySet<string> =
  new Set([
    ...Object.keys(archiveTranscriptEntryExportRecordSchema.shape),
    "usageLedger",
  ]);

/**
 * Reports whether an `archive.jsonl` record represents an actual transcript
 * gap, harness truncation, omitted byte range, ticket observation gap, or
 * failed ticket write/history item.
 */
export function isArchiveExportRecordGap(record: ArchiveExportRecord): boolean {
  if (
    record.recordType === "ticket_graph_observation" ||
    record.recordType === "ticket_change"
  ) {
    return isTicketExportRecordIncomplete(record);
  }
  if (record.recordType !== "transcript_entry") {
    return false;
  }
  return (
    record.kind === "gap" ||
    record.role === "gap" ||
    isGapTranscriptCompleteness(record.completeness) ||
    (record.omittedBytes !== undefined && record.omittedBytes > 0)
  );
}

/**
 * Reports whether an `archive.jsonl` record carries incomplete execution,
 * observation, or ticket evidence, used to evaluate `--strict` exports.
 */
export function isArchiveExportRecordIncomplete(
  record: ArchiveExportRecord,
): boolean {
  switch (record.recordType) {
    case "transcript_entry":
      return (
        isArchiveExportRecordGap(record) ||
        record.completeness === "partial_interrupted"
      );
    case "turn":
    case "turn_observation":
      return (
        record.hasTranscriptGap === true ||
        (record.observationGaps !== undefined &&
          record.observationGaps.length > 0) ||
        record.replyDeliveryStatus === "delivery_failed" ||
        record.replyDeliveryStatus === "unknown" ||
        record.status === "lost" ||
        record.status === "unknown"
      );
    case "tool_call":
      return (
        isIncompleteTranscriptCompleteness(record.completeness) ||
        record.status === "unknown"
      );
    case "tool_call_observation":
      return (
        isIncompleteTranscriptCompleteness(record.toolCall.completeness) ||
        record.toolCall.status === "unknown"
      );
    case "ticket_graph_observation":
    case "ticket_change":
      return isTicketExportRecordIncomplete(record);
    case "session":
    case "session_observation":
    case "worktree_reclamation":
    case "milestone":
    case "usage_ledger":
    case "quota_snapshot":
      return false;
  }
}
