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
