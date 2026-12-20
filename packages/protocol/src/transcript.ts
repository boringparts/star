import { z } from "zod";

import {
  attachmentIdSchema,
  entryIdSchema,
  isoTimestampSchema,
  sessionIdSchema,
  toolCallIdSchema,
  turnIdSchema,
} from "./identifiers.ts";
import { sha256Utf8Hex } from "./sha256.ts";
import { harnessSchema } from "./target.ts";

export const transcriptCompletenessSchema = z.enum([
  "complete",
  "empty",
  "partial_interrupted",
  "truncated_by_harness",
  "missing_gap",
  "unknown",
]);
export type TranscriptCompleteness = z.output<
  typeof transcriptCompletenessSchema
>;

export const transcriptEntryKindSchema = z.enum([
  "user_prompt",
  "assistant_message",
  "thought",
  "thought_summary",
  "plan",
  "tool_call",
  "patch",
  "attachment",
  "usage",
  "gap",
  "native_other",
]);
export type TranscriptEntryKind = z.output<typeof transcriptEntryKindSchema>;

export const transcriptEntryRoleSchema = z.enum([
  "delta",
  "final",
  "standalone",
  "gap",
]);
export type TranscriptEntryRole = z.output<typeof transcriptEntryRoleSchema>;

export const transcriptAttachmentRefSchema = z.object({
  attachmentId: attachmentIdSchema,
  delivery: z.enum(["inline_bytes", "external_reference"]),
  mediaType: z.string().min(1).optional(),
  originalName: z.string().min(1).optional(),
  byteLength: z.number().int().nonnegative().optional(),
  sha256: z.string().min(1).optional(),
  relativeExportPath: z.string().min(1).optional(),
  externalUri: z.string().min(1).optional(),
});
export type TranscriptAttachmentRef = z.output<
  typeof transcriptAttachmentRefSchema
>;

const SAFE_PATH_SEGMENT_CHARS = /[^A-Za-z0-9._-]/gu;

function sanitizeFilenameSegment(
  raw: string | undefined,
  fallback: string,
): string {
  if (raw === undefined) {
    return fallback;
  }
  const normalized = raw.replaceAll("\\", "/");
  const base = normalized.split("/").at(-1) ?? "";
  const cleaned = base
    .replace(SAFE_PATH_SEGMENT_CHARS, "_")
    .replace(/^\.+/u, "")
    .slice(0, 80);
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Builds a deterministic, collision-free, traversal-safe relative export path
 * for an inline attachment under `attachments/<safeId>-<hash8>-<safeName>`.
 */
export function buildSafeAttachmentExportPath(
  attachmentId: string,
  originalName?: string,
): string {
  const safeId = sanitizeFilenameSegment(attachmentId, "attachment");
  const hash8 = sha256Utf8Hex(attachmentId).slice(0, 8);
  const safeName = sanitizeFilenameSegment(originalName, "attachment.bin");
  return `attachments/${safeId}-${hash8}-${safeName}`;
}

/**
 * Validates that a relative export path is strictly a single flat file inside
 * `attachments/` (`attachments/<single-safe-segment>`) so inline attachments
 * never overwrite `transcript.jsonl`, escape the export directory, or create
 * file/directory prefix conflicts.
 */
export function isSafeRelativeExportPath(relativePath: string): boolean {
  if (
    relativePath.length === 0 ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    relativePath.includes(":") ||
    relativePath.startsWith("/")
  ) {
    return false;
  }
  const segments = relativePath.split("/");
  if (segments.length !== 2 || segments[0] !== "attachments") {
    return false;
  }
  const filename = segments[1];
  return (
    filename !== undefined &&
    filename.length > 0 &&
    filename !== "." &&
    filename !== ".." &&
    !filename.startsWith(".") &&
    /^[A-Za-z0-9._-]+$/u.test(filename)
  );
}

export const transcriptEntryIndexSchema = z.object({
  entryId: entryIdSchema,
  sessionId: sessionIdSchema,
  sequence: z.number().int().positive(),
  turnId: turnIdSchema.optional(),
  observedAt: isoTimestampSchema,
  source: z.enum(["star", "harness"]),
  harness: harnessSchema.optional(),
  harnessVersion: z.string().min(1).optional(),
  kind: transcriptEntryKindSchema,
  nativeType: z.string().min(1).optional(),
  nativeItemId: z.string().min(1).optional(),
  toolCallId: toolCallIdSchema.optional(),
  parentToolCallId: toolCallIdSchema.optional(),
  role: transcriptEntryRoleSchema,
  contentBlobHash: z.string().min(1).optional(),
  replacesEquivalentEntryIds: z.array(entryIdSchema).optional(),
  byteLength: z.number().int().nonnegative(),
  completeness: transcriptCompletenessSchema,
  omittedBytes: z.number().int().positive().optional(),
  summary: z.string().optional(),
  attachment: transcriptAttachmentRefSchema.optional(),
});
export type TranscriptEntryIndex = z.output<typeof transcriptEntryIndexSchema>;

export const transcriptRecordSchema = z.looseObject({
  ...transcriptEntryIndexSchema.shape,
  contentText: z.string().optional(),
  nativePayload: z.unknown().optional(),
});
export type TranscriptRecord = z.output<typeof transcriptRecordSchema>;

export const toolCallStatusSchema = z.enum([
  "started",
  "in_progress",
  "completed",
  "failed",
  "interrupted",
  "unknown",
]);
export type ToolCallStatus = z.output<typeof toolCallStatusSchema>;

const TOOL_CALL_STATUS_RANK: Readonly<Record<ToolCallStatus, number>> = {
  started: 1,
  in_progress: 2,
  unknown: 3,
  completed: 4,
  failed: 4,
  interrupted: 4,
};

/** Returns monotonic lifecycle progress rank for tool call status updates. */
export function toolCallStatusRank(status: ToolCallStatus): number {
  return TOOL_CALL_STATUS_RANK[status];
}

/** Reports whether a tool call has reached a terminal status. */
export function isTerminalToolCallStatus(status: ToolCallStatus): boolean {
  return (
    status === "completed" || status === "failed" || status === "interrupted"
  );
}

export const toolCallSchema = z.object({
  toolCallId: toolCallIdSchema,
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  parentToolCallId: toolCallIdSchema.optional(),
  toolName: z.string().min(1),
  status: toolCallStatusSchema,
  startedAt: isoTimestampSchema,
  endedAt: isoTimestampSchema.optional(),
  durationMs: z.number().int().nonnegative().optional(),
  inputEntryId: entryIdSchema.optional(),
  outputEntryId: entryIdSchema.optional(),
  completeness: transcriptCompletenessSchema,
});
export type ToolCall = z.output<typeof toolCallSchema>;

export const transcriptToolCallSchema = z.object({
  ...toolCallSchema.shape,
  childToolCallIds: z.array(toolCallIdSchema).default([]),
});
export type TranscriptToolCall = z.output<typeof transcriptToolCallSchema>;

export const toolCallSectionStateSchema = z.enum([
  "present",
  "empty",
  "partial",
  "truncated",
  "gap",
  "entry_not_found",
  "unlinked",
]);
export type ToolCallSectionState = z.output<typeof toolCallSectionStateSchema>;

export const toolCallSectionSchema = z.object({
  state: toolCallSectionStateSchema,
  entryId: entryIdSchema.optional(),
  sequence: z.number().int().positive().optional(),
  kind: transcriptEntryKindSchema.optional(),
  role: transcriptEntryRoleSchema.optional(),
  completeness: transcriptCompletenessSchema.optional(),
  observedAt: isoTimestampSchema.optional(),
  byteLength: z.number().int().nonnegative().optional(),
  omittedBytes: z.number().int().nonnegative().optional(),
  contentText: z.string().optional(),
  nativePayload: z.unknown().optional(),
  summary: z.string().optional(),
  attachment: transcriptAttachmentRefSchema.optional(),
});
export type ToolCallSection = z.output<typeof toolCallSectionSchema>;

export const toolCallResultSummarySchema = z.object({
  status: toolCallStatusSchema,
  completeness: transcriptCompletenessSchema,
  startedAt: isoTimestampSchema,
  endedAt: isoTimestampSchema.optional(),
  durationMs: z.number().int().nonnegative().optional(),
  hasKnownGap: z.boolean(),
  hasTruncation: z.boolean(),
});
export type ToolCallResultSummary = z.output<
  typeof toolCallResultSummarySchema
>;

export const toolCallDetailResponseSchema = z.object({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  toolCall: transcriptToolCallSchema,
  result: toolCallResultSummarySchema,
  input: toolCallSectionSchema,
  output: toolCallSectionSchema,
  transcriptEntryIds: z.array(entryIdSchema),
  relatedEntries: z.array(transcriptEntryIndexSchema),
  observationsCount: z.number().int().nonnegative().optional(),
});
export type ToolCallDetailResponse = z.output<
  typeof toolCallDetailResponseSchema
>;

function isGapTranscriptEntry(entry: TranscriptEntryIndex): boolean {
  return (
    entry.kind === "gap" ||
    entry.role === "gap" ||
    entry.completeness === "missing_gap"
  );
}

function projectTranscriptEntryIndex(
  record: TranscriptRecord,
): TranscriptEntryIndex {
  return {
    entryId: record.entryId,
    sessionId: record.sessionId,
    sequence: record.sequence,
    ...(record.turnId !== undefined ? { turnId: record.turnId } : {}),
    observedAt: record.observedAt,
    source: record.source,
    ...(record.harness !== undefined ? { harness: record.harness } : {}),
    ...(record.harnessVersion !== undefined
      ? { harnessVersion: record.harnessVersion }
      : {}),
    kind: record.kind,
    ...(record.nativeType !== undefined
      ? { nativeType: record.nativeType }
      : {}),
    ...(record.nativeItemId !== undefined
      ? { nativeItemId: record.nativeItemId }
      : {}),
    ...(record.toolCallId !== undefined
      ? { toolCallId: record.toolCallId }
      : {}),
    ...(record.parentToolCallId !== undefined
      ? { parentToolCallId: record.parentToolCallId }
      : {}),
    role: record.role,
    ...(record.contentBlobHash !== undefined
      ? { contentBlobHash: record.contentBlobHash }
      : {}),
    ...(record.replacesEquivalentEntryIds !== undefined
      ? { replacesEquivalentEntryIds: [...record.replacesEquivalentEntryIds] }
      : {}),
    byteLength: record.byteLength,
    completeness: record.completeness,
    ...(record.omittedBytes !== undefined
      ? { omittedBytes: record.omittedBytes }
      : {}),
    ...(record.summary !== undefined ? { summary: record.summary } : {}),
    ...(record.attachment !== undefined
      ? { attachment: record.attachment }
      : {}),
  };
}

function classifyToolCallSectionFromEntry(
  entry: TranscriptRecord,
): ToolCallSection {
  let state: ToolCallSectionState;
  const hasNonEmptyText =
    entry.contentText !== undefined && entry.contentText.length > 0;
  const hasAttachment = entry.attachment !== undefined;
  const hasNativePayload = entry.nativePayload !== undefined;

  if (isGapTranscriptEntry(entry)) {
    state = "gap";
  } else if (entry.completeness === "truncated_by_harness") {
    state = "truncated";
  } else if (entry.completeness === "partial_interrupted") {
    state = "partial";
  } else if (entry.completeness === "empty") {
    // Harness explicitly affirmed empty content (wrapper nativePayload or JSON envelope may still exist).
    state = hasAttachment ? "present" : "empty";
  } else if (entry.completeness === "complete") {
    if (entry.contentText !== undefined) {
      state = hasNonEmptyText || hasAttachment ? "present" : "empty";
    } else {
      state = hasAttachment || hasNativePayload ? "present" : "empty";
    }
  } else {
    // completeness === "unknown": never report unconfirmed absence as confirmed empty.
    state =
      hasNonEmptyText || hasAttachment || hasNativePayload
        ? "present"
        : "partial";
  }

  return {
    state,
    entryId: entry.entryId,
    sequence: entry.sequence,
    kind: entry.kind,
    role: entry.role,
    completeness: entry.completeness,
    observedAt: entry.observedAt,
    byteLength: entry.byteLength,
    ...(entry.omittedBytes !== undefined
      ? { omittedBytes: entry.omittedBytes }
      : {}),
    ...(entry.contentText !== undefined
      ? { contentText: entry.contentText }
      : {}),
    ...(entry.nativePayload !== undefined
      ? { nativePayload: entry.nativePayload }
      : {}),
    ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
    ...(entry.attachment !== undefined ? { attachment: entry.attachment } : {}),
  };
}

function resolveMissingGapSection(
  verifiedEntries: readonly TranscriptRecord[],
  toolCall: TranscriptToolCall,
  excludedEntryId: string | undefined,
  position: "first" | "last",
): ToolCallSection {
  if (toolCall.completeness !== "missing_gap") {
    return { state: "unlinked" };
  }
  const matchingGaps = verifiedEntries.filter(
    (entry) =>
      entry.entryId !== excludedEntryId &&
      entry.toolCallId === toolCall.toolCallId &&
      isGapTranscriptEntry(entry),
  );
  const candidate =
    position === "first" ? matchingGaps[0] : matchingGaps.at(-1);
  return candidate !== undefined
    ? classifyToolCallSectionFromEntry(candidate)
    : { state: "unlinked" };
}

/**
 * Builds a single tool call detail view strictly from verified ownership and
 * explicit entry links (`inputEntryId`, `outputEntryId`, or matching
 * `entry.toolCallId` within the same `(sessionId, turnId)`).
 *
 * Never infers associations by adjacent sequence, tool name, or content, and
 * never infers unallocated `kind === "tool_call"` entries (such as streaming
 * output deltas, progress entries, or status-only metadata) as `input` or
 * `output` when `inputEntryId` / `outputEntryId` is absent.
 */
export function buildToolCallDetail(
  toolCall: TranscriptToolCall,
  candidateEntries: readonly TranscriptRecord[],
): ToolCallDetailResponse {
  const verifiedById = new Map<string, TranscriptRecord>();
  for (const entry of candidateEntries) {
    if (
      entry.sessionId !== toolCall.sessionId ||
      entry.turnId !== toolCall.turnId
    ) {
      continue;
    }
    if (
      entry.toolCallId !== undefined &&
      entry.toolCallId !== toolCall.toolCallId
    ) {
      continue;
    }
    const explicitlyLinked =
      (toolCall.inputEntryId !== undefined &&
        entry.entryId === toolCall.inputEntryId) ||
      (toolCall.outputEntryId !== undefined &&
        entry.entryId === toolCall.outputEntryId) ||
      entry.toolCallId === toolCall.toolCallId;
    if (!explicitlyLinked) {
      continue;
    }
    if (!verifiedById.has(entry.entryId)) {
      verifiedById.set(entry.entryId, entry);
    }
  }

  const verifiedEntries = [...verifiedById.values()].toSorted(
    (left, right) =>
      left.sequence - right.sequence ||
      (left.entryId < right.entryId
        ? -1
        : left.entryId > right.entryId
          ? 1
          : 0),
  );

  let input: ToolCallSection;
  if (toolCall.inputEntryId !== undefined) {
    const entry = verifiedById.get(toolCall.inputEntryId);
    input =
      entry !== undefined
        ? classifyToolCallSectionFromEntry(entry)
        : { state: "entry_not_found", entryId: toolCall.inputEntryId };
  } else {
    input = resolveMissingGapSection(
      verifiedEntries,
      toolCall,
      toolCall.outputEntryId,
      "first",
    );
  }

  let output: ToolCallSection;
  if (toolCall.outputEntryId !== undefined) {
    const entry = verifiedById.get(toolCall.outputEntryId);
    output =
      entry !== undefined
        ? classifyToolCallSectionFromEntry(entry)
        : { state: "entry_not_found", entryId: toolCall.outputEntryId };
  } else {
    output = resolveMissingGapSection(
      verifiedEntries,
      toolCall,
      toolCall.inputEntryId,
      "last",
    );
  }

  const relatedEntries = verifiedEntries.map(projectTranscriptEntryIndex);
  const transcriptEntryIds = relatedEntries.map((entry) => entry.entryId);
  const hasKnownGap =
    toolCall.completeness === "missing_gap" ||
    input.state === "gap" ||
    output.state === "gap" ||
    relatedEntries.some(isGapTranscriptEntry);
  const hasTruncation =
    toolCall.completeness === "truncated_by_harness" ||
    input.state === "truncated" ||
    output.state === "truncated" ||
    relatedEntries.some(
      (entry) =>
        entry.completeness === "truncated_by_harness" ||
        entry.omittedBytes !== undefined,
    );

  return {
    sessionId: toolCall.sessionId,
    turnId: toolCall.turnId,
    toolCall,
    result: {
      status: toolCall.status,
      completeness: toolCall.completeness,
      startedAt: toolCall.startedAt,
      ...(toolCall.endedAt !== undefined ? { endedAt: toolCall.endedAt } : {}),
      ...(toolCall.durationMs !== undefined
        ? { durationMs: toolCall.durationMs }
        : {}),
      hasKnownGap,
      hasTruncation,
    },
    input,
    output,
    transcriptEntryIds,
    relatedEntries,
  };
}

export type TranscriptDeltaCandidate = {
  readonly entryId: string;
  readonly sequence: number;
  readonly observedAt: string;
  readonly contentBlobHash: string;
  readonly lockedInOutboxOrHub: boolean;
  readonly byteLength: number;
};

export type TranscriptFinalFoldInput = {
  readonly nativeItemId: string | undefined;
  readonly finalBlobHash: string;
  readonly combinedDeltasBlobHash: string | undefined;
  readonly deltas: readonly TranscriptDeltaCandidate[];
};

export type TranscriptFoldMetadata = {
  readonly deltaCount: number;
  readonly firstObservedAt: string;
  readonly lastObservedAt: string;
  readonly collapsedDeltaEntryIds?: readonly string[];
};

export type TranscriptFinalFoldPlan =
  | {
      readonly action: "collapse_into_final";
      readonly removeDeltaEntryIds: readonly string[];
      readonly metadata: TranscriptFoldMetadata;
    }
  | {
      readonly action: "append_referencing_deltas";
      readonly replacesEquivalentEntryIds: readonly string[];
      readonly metadata: TranscriptFoldMetadata;
    }
  | {
      readonly action: "append_distinct";
    };

/**
 * Decides how an arriving final transcript entry interacts with preceding deltas
 * for the same `(sessionId, turnId, harness, nativeItemId, kind)`.
 */
export function planTranscriptFinalFold(
  input: TranscriptFinalFoldInput,
): TranscriptFinalFoldPlan {
  if (input.nativeItemId === undefined || input.deltas.length === 0) {
    return { action: "append_distinct" };
  }
  const isEquivalent =
    input.combinedDeltasBlobHash !== undefined &&
    input.combinedDeltasBlobHash === input.finalBlobHash;
  if (!isEquivalent) {
    return { action: "append_distinct" };
  }

  const first = input.deltas[0]!;
  const last = input.deltas.at(-1)!;
  const ids = input.deltas.map((delta) => delta.entryId);
  const anyLocked = input.deltas.some((delta) => delta.lockedInOutboxOrHub);

  if (anyLocked) {
    return {
      action: "append_referencing_deltas",
      replacesEquivalentEntryIds: ids,
      metadata: {
        deltaCount: input.deltas.length,
        firstObservedAt: first.observedAt,
        lastObservedAt: last.observedAt,
      },
    };
  }

  return {
    action: "collapse_into_final",
    removeDeltaEntryIds: ids,
    metadata: {
      deltaCount: input.deltas.length,
      firstObservedAt: first.observedAt,
      lastObservedAt: last.observedAt,
      collapsedDeltaEntryIds: ids,
    },
  };
}
