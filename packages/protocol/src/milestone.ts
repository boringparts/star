import { z } from "zod";

import {
  isoTimestampSchema,
  milestoneIdSchema,
  sessionIdSchema,
  toolCallIdSchema,
  turnIdSchema,
} from "./identifiers.ts";
import { turnStatusSchema } from "./session.ts";
import { transcriptCompletenessSchema } from "./transcript.ts";

export const MAX_MILESTONES_TAIL = 1_000_000;
export const MAX_MILESTONE_AFTER_SEQ = Number.MAX_SAFE_INTEGER;

export const milestoneKindSchema = z.enum([
  "session.created",
  "turn.accepted",
  "turn.status_changed",
  "target_diverged",
  "tool.started",
  "tool.ended",
  "message.completed",
  "turn.usage_recorded",
  "transcript.gap_detected",
  "session.closed",
]);
export type MilestoneKind = z.output<typeof milestoneKindSchema>;

export const milestoneEventSchema = z.object({
  milestoneId: milestoneIdSchema,
  sessionId: sessionIdSchema,
  sequence: z.number().int().positive(),
  turnId: turnIdSchema.optional(),
  kind: milestoneKindSchema,
  observedAt: isoTimestampSchema,
  summary: z.string().min(1).max(500),
  byteLength: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  completeness: transcriptCompletenessSchema.optional(),
  turnStatus: turnStatusSchema.optional(),
  toolCallId: toolCallIdSchema.optional(),
  toolName: z.string().min(1).optional(),
  errorCode: z.string().min(1).optional(),
});
export type MilestoneEvent = z.output<typeof milestoneEventSchema>;

export const milestoneControlTypeSchema = z.enum([
  "daemon_stopping",
  "turn_unknown",
]);
export type MilestoneControlType = z.output<typeof milestoneControlTypeSchema>;

export const milestoneControlEventSchema = z.object({
  type: milestoneControlTypeSchema,
  sessionId: sessionIdSchema,
  turnId: turnIdSchema.optional(),
  lastSeq: z.number().int().nonnegative(),
  reason: z.string().min(1),
});
export type MilestoneControlEvent = z.output<
  typeof milestoneControlEventSchema
>;
