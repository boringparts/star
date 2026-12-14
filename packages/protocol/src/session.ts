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
 * Extracts the requested CLI output mode from raw arguments without invoking
 * contract parsing or touching process state.
 */
export function detectCliOutputModeFromArgv(
  args: readonly string[],
): "structured" | "json" | "text" {
  let mode: "structured" | "json" | "text" = "structured";
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === undefined || token === "--") {
      break;
    }
    if (token === "--json") {
      mode = "json";
      continue;
    }
    if (token.startsWith("--output=")) {
      const value = token.slice("--output=".length);
      if (value === "text" || value === "json" || value === "structured") {
        mode = value;
      }
      continue;
    }
    if (token === "--output" && i + 1 < args.length) {
      const value = args[i + 1];
      if (value === "text" || value === "json" || value === "structured") {
        mode = value;
      }
      i += 1;
    }
  }
  return mode;
}

/**
 * Formats a zero-side-effect CLI rejection payload for star-managed sub-agents.
 */
export function formatManagedSubagentCliFailure(options: {
  readonly command: string;
  readonly argv: readonly string[];
}): {
  readonly destination: "stderr";
  readonly chunk: string;
} {
  const outputMode = detectCliOutputModeFromArgv(options.argv.slice(2));
  const message = `Managed sub-agents (STAR_MANAGED=1) are forbidden from invoking ${options.command}.`;
  if (outputMode === "text") {
    return {
      destination: "stderr",
      chunk: `${message}\n`,
    };
  }
  return {
    destination: "stderr",
    chunk: `${JSON.stringify({
      schemaVersion: "3",
      command: options.command,
      outputMode,
      kind: "failure",
      variant: "managedForbidden",
      data: {
        code: "MANAGED_RECURSION_FORBIDDEN",
        message,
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

export const turnSchema = z.object({
  turnId: turnIdSchema,
  sessionId: sessionIdSchema,
  turnSeq: z.number().int().positive(),
  status: turnStatusSchema,
  requestedTarget: executionTargetSchema,
  effortSelection: effortSelectionSchema,
  observedTarget: observedTargetSchema.optional(),
  targetDivergence: targetDivergenceSchema.optional(),
  promptText: z.string().optional(),
  resultText: z.string().optional(),
  error: turnErrorSchema.optional(),
  hasTranscriptGap: z.boolean(),
  startedAt: isoTimestampSchema,
  endedAt: isoTimestampSchema.optional(),
});
export type Turn = z.output<typeof turnSchema>;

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
  nativeContextRecoverable: z.boolean(),
  turnCount: z.number().int().nonnegative(),
  latestTurnId: turnIdSchema.optional(),
  latestTurnStatus: turnStatusSchema.optional(),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  closedAt: isoTimestampSchema.optional(),
});
export type AgentSession = z.output<typeof agentSessionSchema>;
