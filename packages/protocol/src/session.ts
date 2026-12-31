import { z } from "zod";

import {
  isoTimestampSchema,
  nodeIdSchema,
  sessionIdSchema,
  turnIdSchema,
} from "./identifiers.ts";
import {
  effortSelectionSchema,
  executionTargetSchema,
  observedTargetSchema,
} from "./target.ts";
import { workspaceSchema } from "./workspace.ts";

/**
 * Reports whether the environment marks a star-managed sub-agent that must
 * be rejected before reading configuration, probing, or spawning processes.
 */
export function isManagedSubagentEnv(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const raw = env.STAR_MANAGED?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/**
 * Returns the canonical recovery guidance for `MANAGED_RECURSION_FORBIDDEN`
 * so pre-parse CLI rejections and runtime handlers stay in sync.
 */
export function resolveManagedSubagentRecommendedAction(
  command: string,
): string {
  if (command === "star") {
    return "Local 'star tickets' commands (including 'star tickets --help', except 'history --turn') are allowed by default under STAR_MANAGED=1. Nested session control requires creating the session with '--allow-nested-dispatch'; run 'setup' and 'daemon' commands from the outer unmanaged caller.";
  }
  if (command === "star-hub") {
    return "Ask the outer unmanaged caller to run 'star-hub' archive queries; managed sub-agents cannot read the Hub directly.";
  }
  return "Do not invoke this CLI inside a managed sub-agent session; report results back to the outer unmanaged caller.";
}

/**
 * Formats a zero-side-effect CLI rejection payload for star-managed sub-agents.
 * Per ADR-0013, ADR-0018, ADR-0019, and CLI contract policy, managed sub-agent
 * calls are rejected before option parsing and always emit structured v3
 * `managedForbidden` output carrying `recommendedAction`.
 */
export function formatManagedSubagentCliFailure(options: {
  readonly command: string;
}): {
  readonly destination: "stderr";
  readonly chunk: string;
} {
  const message = `Managed sub-agents (STAR_MANAGED=1) are forbidden from invoking ${options.command}.`;
  const recommendedAction = resolveManagedSubagentRecommendedAction(
    options.command,
  );
  return {
    destination: "stderr",
    chunk: `${JSON.stringify({
      schemaVersion: "3",
      command: options.command,
      outputMode: "structured",
      kind: "failure",
      variant: "managedForbidden",
      data: {
        code: "MANAGED_RECURSION_FORBIDDEN",
        message,
        recommendedAction,
      },
    })}\n`,
  };
}

export const agentSessionLifecycleSchema = z.enum([
  "open",
  "closed",
  "aborted",
]);
export type AgentSessionLifecycle = z.output<
  typeof agentSessionLifecycleSchema
>;

export const turnStatusSchema = z.enum([
  "running",
  "stopping",
  "unknown",
  "completed",
  "interrupted",
  "failed",
  "lost",
]);
export type TurnStatus = z.output<typeof turnStatusSchema>;

export const terminalTurnStatusValues = [
  "completed",
  "interrupted",
  "failed",
  "lost",
] as const;
export type TerminalTurnStatus = (typeof terminalTurnStatusValues)[number];

export const activeTurnStatusValues = [
  "running",
  "stopping",
  "unknown",
] as const;
export type ActiveTurnStatus = (typeof activeTurnStatusValues)[number];

export function isTerminalTurnStatus(
  status: TurnStatus,
): status is TerminalTurnStatus {
  return (
    status === "completed" ||
    status === "interrupted" ||
    status === "failed" ||
    status === "lost"
  );
}

export const agentSessionSummaryStatusSchema = z.enum([
  "created",
  "running",
  "stopping",
  "unknown",
  "idle",
  "interrupted",
  "failed",
  "lost",
  "closed",
  "aborted",
]);
export type AgentSessionSummaryStatus = z.output<
  typeof agentSessionSummaryStatusSchema
>;

/**
 * Single source of truth for deriving `agentSession` summary status from
 * `lifecycle` and `latestTurnStatus` at read time (never persisted redundantly).
 */
export function deriveAgentSessionSummary(
  lifecycle: AgentSessionLifecycle,
  latestTurnStatus: TurnStatus | undefined,
): AgentSessionSummaryStatus {
  if (lifecycle === "closed" || lifecycle === "aborted") {
    return lifecycle;
  }
  if (latestTurnStatus === undefined) {
    return "created";
  }
  if (latestTurnStatus === "completed") {
    return "idle";
  }
  return latestTurnStatus;
}

/** Determines whether an open session can accept a subsequent turn. */
export function canDispatchTurn(options: {
  readonly lifecycle: AgentSessionLifecycle;
  readonly latestTurnStatus: TurnStatus | undefined;
  readonly nativeContextRecoverable: boolean;
}): boolean {
  if (options.lifecycle !== "open") {
    return false;
  }
  if (options.latestTurnStatus === undefined) {
    return true;
  }
  if (!isTerminalTurnStatus(options.latestTurnStatus)) {
    return false;
  }
  return options.nativeContextRecoverable;
}

export const archiveModeSchema = z.enum(["local_only", "hub"]);
export type ArchiveMode = z.output<typeof archiveModeSchema>;

export const archiveNoticeSchema = z.strictObject({
  code: z.literal("ARCHIVE_DESTINATION_CONFLICT"),
  message: z.string().min(1),
  queued: z.literal(false),
  callerHubUrl: z.string().min(1).optional(),
  nodeHubUrl: z.string().min(1).optional(),
});
export type ArchiveNotice = z.output<typeof archiveNoticeSchema>;

export const turnErrorCodeSchema = z.enum([
  "not_found",
  "spawn_failed",
  "auth_failed",
  "rate_limited",
  "target_unavailable",
  "effort_unsupported",
  "protocol_error",
  "harness_error",
  "process_crashed",
  "interrupted",
  "unknown",
]);
export type TurnErrorCode = z.output<typeof turnErrorCodeSchema>;

export const turnErrorSchema = z.object({
  code: turnErrorCodeSchema,
  message: z.string().min(1),
  detail: z.string().optional(),
  retryableByCaller: z.boolean().optional(),
});
export type TurnError = z.output<typeof turnErrorSchema>;

export const targetDivergenceSchema = z.object({
  requested: executionTargetSchema,
  observed: observedTargetSchema,
  reason: z.string().min(1).optional(),
});
export type TargetDivergence = z.output<typeof targetDivergenceSchema>;

export const dispatchOriginSchema = z.object({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema.optional(),
});
export type DispatchOrigin = z.output<typeof dispatchOriginSchema>;

export const replyDeliveryStatusSchema = z.enum([
  "pending",
  "delivered",
  "no_reply_body",
  "delivery_failed",
  "unknown",
]);
export type ReplyDeliveryStatus = z.output<typeof replyDeliveryStatusSchema>;

export const observationGapSchema = z.object({
  scope: z.enum(["transcript", "reply", "history", "usage"]),
  code: z.string().min(1),
  message: z.string().min(1),
  omittedBytes: z.number().int().nonnegative().optional(),
});
export type ObservationGap = z.output<typeof observationGapSchema>;

/**
 * Classifies turn reply delivery independently from execution status and
 * transcript completeness per ADR-0022.
 */
export function deriveReplyDeliveryStatus(input: {
  readonly status: TurnStatus;
  readonly hasReplyBody: boolean;
  readonly replyStorageFailed?: boolean | undefined;
  readonly hasTranscriptGap: boolean;
  readonly errorCode?: TurnErrorCode | undefined;
}): ReplyDeliveryStatus {
  if (!isTerminalTurnStatus(input.status)) {
    return "pending";
  }
  if (input.replyStorageFailed === true) {
    return "delivery_failed";
  }
  if (input.hasReplyBody) {
    return "delivered";
  }
  if (input.status === "lost" || input.hasTranscriptGap) {
    return "unknown";
  }
  if (
    input.status === "failed" &&
    (input.errorCode === undefined ||
      input.errorCode === "process_crashed" ||
      input.errorCode === "unknown")
  ) {
    return "unknown";
  }
  return "no_reply_body";
}

/**
 * Deduplicates observation gaps idempotently by `(scope, code, message, omittedBytes)`
 * while preserving insertion order. Returns `undefined` when empty.
 */
export function mergeObservationGaps(
  ...lists: readonly (readonly ObservationGap[] | undefined)[]
): ObservationGap[] | undefined {
  const seen = new Set<string>();
  const out: ObservationGap[] = [];
  for (const list of lists) {
    if (list === undefined) {
      continue;
    }
    for (const gap of list) {
      const key = JSON.stringify([
        gap.scope,
        gap.code,
        gap.message,
        gap.omittedBytes ?? null,
      ]);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      out.push(
        gap.omittedBytes !== undefined
          ? {
              scope: gap.scope,
              code: gap.code,
              message: gap.message,
              omittedBytes: gap.omittedBytes,
            }
          : {
              scope: gap.scope,
              code: gap.code,
              message: gap.message,
            },
      );
    }
  }
  return out.length > 0 ? out : undefined;
}

export const turnSchema = z.object({
  turnId: turnIdSchema,
  /** A native continuation of this session's previous turn, without a new user prompt. */
  backgroundOfTurnId: turnIdSchema.optional(),
  sessionId: sessionIdSchema,
  turnSeq: z.number().int().positive(),
  status: turnStatusSchema,
  daemonVersion: z.string().min(1).optional(),
  replyDeliveryStatus: replyDeliveryStatusSchema,
  replyDeliveryDetail: z.string().min(1).optional(),
  requestedTarget: executionTargetSchema,
  effortSelection: effortSelectionSchema,
  observedTarget: observedTargetSchema.optional(),
  targetDivergence: targetDivergenceSchema.optional(),
  dispatchOrigin: dispatchOriginSchema.optional(),
  promptText: z.string().optional(),
  resultText: z.string().optional(),
  error: turnErrorSchema.optional(),
  hasTranscriptGap: z.boolean(),
  observationGaps: z.array(observationGapSchema).optional(),
  startedAt: isoTimestampSchema,
  endedAt: isoTimestampSchema.optional(),
});
export type Turn = z.output<typeof turnSchema>;

/** Compact turn summary for paginated lists; omits prompt/result text bodies. */
export const turnSummarySchema = turnSchema
  .omit({ promptText: true, resultText: true })
  .extend({
    hasPromptText: z.boolean(),
    hasResultText: z.boolean(),
  });
export type TurnSummary = z.output<typeof turnSummarySchema>;

/** Strips heavy `promptText`/`resultText` bodies from a `Turn` into a `TurnSummary`. */
export function toTurnSummary(turn: Turn): TurnSummary {
  return {
    turnId: turn.turnId,
    ...(turn.backgroundOfTurnId !== undefined
      ? { backgroundOfTurnId: turn.backgroundOfTurnId }
      : {}),
    sessionId: turn.sessionId,
    turnSeq: turn.turnSeq,
    status: turn.status,
    ...(turn.daemonVersion !== undefined
      ? { daemonVersion: turn.daemonVersion }
      : {}),
    replyDeliveryStatus: turn.replyDeliveryStatus,
    ...(turn.replyDeliveryDetail !== undefined
      ? { replyDeliveryDetail: turn.replyDeliveryDetail }
      : {}),
    requestedTarget: turn.requestedTarget,
    effortSelection: turn.effortSelection,
    ...(turn.observedTarget !== undefined
      ? { observedTarget: turn.observedTarget }
      : {}),
    ...(turn.targetDivergence !== undefined
      ? { targetDivergence: turn.targetDivergence }
      : {}),
    ...(turn.dispatchOrigin !== undefined
      ? { dispatchOrigin: turn.dispatchOrigin }
      : {}),
    ...(turn.error !== undefined ? { error: turn.error } : {}),
    hasTranscriptGap: turn.hasTranscriptGap,
    ...(turn.observationGaps !== undefined
      ? { observationGaps: turn.observationGaps }
      : {}),
    startedAt: turn.startedAt,
    ...(turn.endedAt !== undefined ? { endedAt: turn.endedAt } : {}),
    hasPromptText: turn.promptText !== undefined && turn.promptText.length > 0,
    hasResultText: turn.resultText !== undefined && turn.resultText.length > 0,
  };
}

export const agentSessionSchema = z.object({
  sessionId: sessionIdSchema,
  nodeId: nodeIdSchema,
  lifecycle: agentSessionLifecycleSchema,
  summaryStatus: agentSessionSummaryStatusSchema,
  executionTarget: executionTargetSchema,
  effortSelection: effortSelectionSchema,
  observedTarget: observedTargetSchema.optional(),
  workspace: workspaceSchema,
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  allowNestedDispatch: z.boolean().default(false),
  dispatchOrigin: dispatchOriginSchema.optional(),
  nativeContextRecoverable: z.boolean(),
  turnCount: z.number().int().nonnegative(),
  latestTurnId: turnIdSchema.optional(),
  latestTurnStatus: turnStatusSchema.optional(),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  closedAt: isoTimestampSchema.optional(),
});
export type AgentSession = z.output<typeof agentSessionSchema>;
