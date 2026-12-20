import { z } from "zod";

import { nodeIdSchema } from "./identifiers.ts";
import {
  agentSessionLifecycleSchema,
  agentSessionSummaryStatusSchema,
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
  buildSafeAttachmentExportPath,
  isSafeRelativeExportPath,
  toolCallSchema,
  transcriptRecordSchema,
  type ToolCall,
  type TranscriptAttachmentRef,
  type TranscriptCompleteness,
  type TranscriptRecord,
} from "./transcript.ts";
import { usageLedgerEntrySchema, type UsageLedgerEntry } from "./usage.ts";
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
