import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statfsSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import {
  KNOWN_TRANSCRIPT_RECORD_KEYS,
  archiveFactSchema,
  assembleExportRecord,
  buildSafeAttachmentExportPath,
  buildToolCallDetail,
  canonicalSha256,
  canonicalizeValue,
  computeArchiveFactContentSha256,
  DEFAULT_PAGE_LIMIT,
  deriveAgentSessionSummary,
  deriveReplyDeliveryStatus,
  isTerminalToolCallStatus,
  isTerminalTurnStatus,
  MAX_MILESTONE_AFTER_SEQ,
  MAX_MILESTONES_TAIL,
  MAX_PAGE_LIMIT,
  mergeObservationGaps,
  milestoneKindSchema,
  observationGapSchema,
  planTranscriptFinalFold,
  quotaWindowSchema,
  replyDeliveryStatusSchema,
  sanitizeExtraRecordFields,
  sessionIdSchema,
  sha256Utf8Hex,
  targetDivergenceSchema,
  tokenUsageSchema,
  toolCallStatusRank,
  toolCallStatusSchema,
  transcriptCompletenessSchema,
  transcriptEntryKindSchema,
  transcriptEntryRoleSchema,
  turnErrorSchema,
  turnStatusSchema,
  usageCostSchema,
  type AgentSession,
  type AgentSessionLifecycle,
  type AgentSessionSummaryStatus,
  type ArchiveFact,
  type ArchiveFactType,
  type ArchiveMode,
  type DaemonDiagnostics,
  type DispatchOrigin,
  type EffortSelection,
  type ExecutionTarget,
  type HarnessQuotaState,
  type HubIngestAttachment,
  type HubIngestBatchAck,
  type HubIngestBatchRequest,
  type HubIngestBlob,
  type HubNodeTelemetry,
  type HubOutboxAuthState,
  type HubOutboxSyncStatus,
  type HubWorkSummary,
  type LedgerPageResponse,
  type MilestoneEvent,
  type MilestoneKind,
  type ObservationGap,
  type ObservedTarget,
  type PortableExportRecord,
  type QuotaRefreshOutcome,
  type QuotaSnapshot,
  type ReplyDeliveryStatus,
  type SessionArchiveSyncStatus,
  type TargetDivergence,
  type TicketGraphObservationFactPayload,
  type ToolCall,
  type ToolCallDetailResponse,
  type ToolCallStatus,
  type ToolsPageResponse,
  type TranscriptAttachmentRef,
  type TranscriptCompleteness,
  type TranscriptEntryIndex,
  type TranscriptEntryKind,
  type TranscriptEntryRole,
  type TranscriptPageResponse,
  type TranscriptRecord,
  type TranscriptToolCall,
  type Turn,
  type TurnError,
  type TurnObservationPayload,
  type TurnStatus,
  type TurnSummary,
  type UsageLedgerEntry,
  type Workspace,
  type WorkspaceMode,
  type WorktreeReclamationEvidence,
  type WorktreeReclamationFactPayload,
  type WorktreeRetentionReason,
} from "@star/protocol";
import { z } from "zod";

import {
  normalizeHubUrl,
  resolveEffectiveHubAuthStatus,
} from "../shared/env.ts";
import { canonicalizePath, findManagedWorktreeRoot } from "../shared/paths.ts";
import { assertSupportedStateDirGeneration } from "../shared/state-generation.ts";
import { SHARED_IN_USE_KEEP_WORKTREE_SUFFIX } from "../shared/worktree-owner.ts";
import {
  inspectWorkerProcessExecution,
  isLiveManagedWorkerAssessment,
  isWorkerProcessOrGroupAlive,
  readLinuxProcessStartTicks,
} from "./process-liveness.ts";

export {
  inspectWorkerProcessExecution,
  isLiveManagedWorkerAssessment,
  isWorkerProcessOrGroupAlive,
};
export type {
  WorkerLivenessAssessment,
  WorkerProcessEvidence,
} from "./process-liveness.ts";

export type QuotaSnapshotOriginScope =
  | "node_probe"
  | "archiveable_turn"
  | "local_only_turn";

export type StarStorageOptions = {
  readonly dbPath: string;
  readonly stateDir: string;
  readonly nodeId: string;
  readonly daemonInstanceId?: string;
  readonly daemonVersion?: string;
  readonly minFreeDiskBytes?: number;
  readonly getAvailableDiskBytes?: () => number;
  readonly onOutboxEnqueued?: () => void;
};

export type TurnDispatchState = "dispatching" | "confirmed" | "uncertain";

export type TurnUnknownReason =
  | "daemon_restarted"
  | "dispatch_ack_timeout"
  | "adapter_stream_disconnected";

export type TurnOwnershipInfo = {
  readonly turnId: string;
  readonly sessionId: string;
  readonly turnSeq: number;
  readonly status: TurnStatus;
  readonly requestedHarness: string;
  readonly promptText?: string;
  readonly ownerDaemonInstanceId?: string;
  readonly dispatchState: TurnDispatchState;
  readonly unknownReason?: TurnUnknownReason;
  readonly unknownDetail?: string;
  readonly workerPid?: number;
  readonly workerPgid?: number;
  readonly workerStartTicks?: number;
  readonly workerStartedAt?: string;
  readonly nativeSessionId?: string;
  readonly nativeTurnId?: string;
};

export type ReverifyTurnResult = {
  readonly turn: Turn;
  readonly session: AgentSession;
  readonly changed: boolean;
  readonly milestone?: MilestoneEvent;
};

export type DispatchOriginRecordInput = {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly archiveMode: ArchiveMode;
  readonly archiveHubUrl?: string;
};

export type AcceptInvokeInput = {
  readonly sessionId?: string;
  readonly requestId?: string;
  readonly requestHash: string;
  readonly requestedTarget: ExecutionTarget;
  readonly effortSelection: EffortSelection;
  readonly workspace: Workspace;
  readonly inheritedWorktreePath?: string;
  readonly prompt: string;
  readonly allowNestedDispatch?: boolean;
  readonly dispatchOrigin?: DispatchOriginRecordInput;
  readonly archiveMode: ArchiveMode;
  readonly archiveHubUrl?: string;
};

export type AcceptInvokeResult =
  | {
      readonly kind: "accepted";
      readonly session: AgentSession;
      readonly turn: Turn;
    }
  | {
      readonly kind: "replay";
      readonly session: AgentSession;
      readonly turn: Turn;
    }
  | {
      readonly kind: "conflict";
      readonly existingSessionId: string;
      readonly existingTurnId?: string;
    }
  | {
      readonly kind: "insufficient_disk";
      readonly availableDiskBytes: number;
      readonly requiredDiskBytes: number;
    };

export type IdempotencyOperation = "create" | "invoke" | "send";

export type AcceptCreateInput = {
  readonly sessionId: string;
  readonly requestId?: string;
  readonly requestHash: string;
  readonly requestedTarget: ExecutionTarget;
  readonly effortSelection: EffortSelection;
  readonly workspace: Workspace;
  readonly inheritedWorktreePath?: string;
  readonly allowNestedDispatch?: boolean;
  readonly dispatchOrigin?: DispatchOriginRecordInput;
  readonly archiveMode: ArchiveMode;
  readonly archiveHubUrl?: string;
};

export type AcceptCreateResult =
  | {
      readonly kind: "accepted";
      readonly session: AgentSession;
    }
  | {
      readonly kind: "replay";
      readonly session: AgentSession;
    }
  | {
      readonly kind: "conflict";
      readonly existingSessionId: string;
      readonly existingTurnId?: string;
    }
  | {
      readonly kind: "insufficient_disk";
      readonly availableDiskBytes: number;
      readonly requiredDiskBytes: number;
    };

export type AcceptSendInput = {
  readonly sessionId: string;
  readonly requestId?: string;
  readonly requestHash: string;
  readonly prompt: string;
  readonly dispatchOrigin?: DispatchOriginRecordInput;
};

export type AcceptSendResult =
  | {
      readonly kind: "accepted";
      readonly session: AgentSession;
      readonly turn: Turn;
    }
  | {
      readonly kind: "replay";
      readonly session: AgentSession;
      readonly turn: Turn;
    }
  | {
      readonly kind: "conflict";
      readonly existingSessionId: string;
      readonly existingTurnId?: string;
    }
  | { readonly kind: "not_found" }
  | {
      readonly kind: "closed";
      readonly lifecycle: AgentSessionLifecycle;
    }
  | {
      readonly kind: "active_turn";
      readonly turnId: string;
      readonly status: TurnStatus;
    }
  | { readonly kind: "context_unrecoverable" }
  | {
      readonly kind: "insufficient_disk";
      readonly availableDiskBytes: number;
      readonly requiredDiskBytes: number;
    };

export type ManagedWorktreeState =
  | "active"
  | "retained"
  | "retained_final"
  | "reclaimed";

export function isTerminalManagedWorktreeState(
  state: ManagedWorktreeState,
): boolean {
  return state === "reclaimed" || state === "retained_final";
}

export type WorktreeUserRole = "creator" | "shared_user";

export type WorktreeUserRecord = {
  readonly worktreeId: string;
  readonly sessionId: string;
  readonly role: WorktreeUserRole;
  readonly attachedAt: string;
  readonly releasedAt?: string;
};

export type ManagedWorktreeRecord = {
  readonly worktreeId: string;
  readonly worktreePath: string;
  readonly repoRoot: string;
  readonly baseCommit: string;
  readonly creatorSessionId: string;
  readonly archiveMode: ArchiveMode;
  readonly archiveHubUrl?: string;
  readonly keepWorktree: boolean;
  readonly state: ManagedWorktreeState;
  readonly retentionReason?: WorktreeRetentionReason;
  readonly retentionDetail?: string;
  readonly reclamation?: WorktreeReclamationEvidence;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type FinalizeCloseSessionInput = {
  readonly sessionId: string;
  readonly lifecycle: "closed" | "aborted";
  readonly keepWorktree: boolean;
  readonly worktreeRetained: boolean;
  readonly retentionReason?: WorktreeRetentionReason | null;
  readonly retentionDetail?: string | null;
  readonly reclamation?: WorktreeReclamationEvidence;
  readonly settleUnknownTurn?: boolean;
  readonly emitWorktreeReclamation?: boolean;
  readonly allowRetainedFinal?: boolean;
};

export type FinalizeCloseSessionResult =
  | { readonly kind: "not_found" }
  | {
      readonly kind: "closed";
      readonly session: AgentSession;
      readonly changed: boolean;
      readonly milestone?: MilestoneEvent;
      readonly turnMilestones?: readonly MilestoneEvent[];
      readonly settledUnknownTurnIds?: readonly string[];
    };

export type AppendTranscriptEntryInput = {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly observedAt?: string;
  readonly source: "star" | "harness";
  readonly harness?: string;
  readonly harnessVersion?: string;
  readonly kind: TranscriptEntryKind;
  readonly nativeType?: string;
  readonly nativeItemId?: string;
  readonly toolCallId?: string;
  readonly parentToolCallId?: string;
  readonly role: TranscriptEntryRole;
  readonly contentText?: string;
  readonly contentBytes?: Uint8Array;
  readonly completeness: TranscriptCompleteness;
  readonly omittedBytes?: number;
  readonly summary?: string;
  readonly nativePayload?: unknown;
  readonly extraFields?: Readonly<Record<string, unknown>>;
  readonly attachment?: {
    readonly attachmentId?: string;
    readonly delivery: "inline_bytes" | "external_reference";
    readonly mediaType?: string;
    readonly originalName?: string;
    readonly relativeExportPath?: string;
    readonly bytes?: Uint8Array;
    readonly externalUri?: string;
  };
};

export type OutboxRowKind = "blob" | ArchiveFactType;

export type OutboxQueuedEntry = {
  readonly outboxSeq: number;
  readonly targetHubUrl: string;
  readonly sessionId?: string;
  readonly factKind: OutboxRowKind;
  readonly factId: string;
  readonly factHash: string;
  readonly objectId?: string;
  readonly objectHash?: string;
  readonly payloadJson: string;
  readonly createdAt: string;
};

export type OutboxBatchPayload = {
  readonly targetHubUrl: string;
  readonly request: HubIngestBatchRequest;
  readonly sentSeqsByFactKey: ReadonlyMap<string, readonly number[]>;
  readonly sentRows: readonly OutboxQueuedEntry[];
};

export type { SessionArchiveSyncStatus };

export type SessionArchiveSyncStatusOptions = {
  readonly turnId?: string;
  readonly authAvailable?: boolean;
};

export type HubSyncContext = {
  readonly status: HubOutboxSyncStatus;
  readonly hasOpenSession: boolean;
  readonly hasDeferred: boolean;
  readonly conflictError?: string;
  readonly hubSyncError?: string;
};

export type UpsertToolCallInput = {
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolCallId: string;
  readonly parentToolCallId?: string;
  readonly toolName: string;
  readonly status: ToolCallStatus;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly inputEntryId?: string;
  readonly outputEntryId?: string;
  readonly completeness: TranscriptCompleteness;
};

export type SettleTurnInput = {
  readonly turnId: string;
  readonly status: "completed" | "interrupted" | "failed" | "lost";
  readonly observedTarget?: ObservedTarget;
  readonly targetDivergence?: TargetDivergence;
  readonly resultText?: string;
  readonly error?: TurnError;
  readonly nativeContextRecoverable?: boolean;
  readonly hasTranscriptGap?: boolean;
  readonly observationGaps?: readonly ObservationGap[];
};

const LOST_REPLY_DETAIL =
  "Turn execution stopped without reporting a terminal result; reply delivery could not be confirmed.";
const READ_FAILED_REPLY_DETAIL =
  "Saved reply body could not be read back from local storage.";

function buildReplyDeliveryOutcome(input: {
  readonly status: TurnStatus;
  readonly hasReplyBody: boolean;
  readonly replyStorageFailed?: boolean | undefined;
  readonly replyFailureDetail?: string | undefined;
  readonly resultBytes: number;
  readonly hasTranscriptGap: boolean;
  readonly errorCode?: TurnError["code"] | undefined;
  readonly existingGaps?: readonly ObservationGap[] | undefined;
  readonly incomingGaps?: readonly ObservationGap[] | undefined;
}): {
  readonly replyDeliveryStatus: ReplyDeliveryStatus;
  readonly replyDeliveryDetail?: string;
  readonly observationGaps?: readonly ObservationGap[];
} {
  const replyDeliveryStatus = deriveReplyDeliveryStatus({
    status: input.status,
    hasReplyBody: input.hasReplyBody,
    replyStorageFailed: input.replyStorageFailed,
    hasTranscriptGap: input.hasTranscriptGap,
    errorCode: input.errorCode,
  });

  let replyDeliveryDetail: string | undefined;
  if (replyDeliveryStatus === "delivery_failed") {
    replyDeliveryDetail =
      input.replyFailureDetail ??
      "Harness returned a reply body, but it could not be delivered from local storage.";
  } else if (replyDeliveryStatus === "no_reply_body") {
    replyDeliveryDetail =
      input.status === "completed"
        ? "Harness completed without returning a reply body."
        : input.status === "interrupted"
          ? "Turn was interrupted without returning a reply body."
          : `Turn failed (${input.errorCode ?? "failed"}) without returning a reply body.`;
  } else if (replyDeliveryStatus === "unknown") {
    replyDeliveryDetail =
      input.status === "lost"
        ? LOST_REPLY_DETAIL
        : input.hasTranscriptGap
          ? "A transcript or stream gap occurred without a captured reply body; whether the harness produced a reply cannot be confirmed."
          : "Turn failed unexpectedly without a captured reply body; whether the harness produced a reply cannot be confirmed.";
  }

  const baseGaps = mergeObservationGaps(input.existingGaps, input.incomingGaps);
  const synthesizedGaps: ObservationGap[] = [];
  if (input.replyStorageFailed === true) {
    synthesizedGaps.push({
      scope: "reply",
      code: "reply_write_failed",
      message:
        replyDeliveryDetail ??
        "Harness returned a reply body, but it could not be saved to local storage.",
      ...(input.resultBytes > 0 ? { omittedBytes: input.resultBytes } : {}),
    });
  } else if (
    input.hasTranscriptGap &&
    !(baseGaps ?? []).some((g) => g.scope !== "reply")
  ) {
    synthesizedGaps.push({
      scope: "transcript",
      code: "transcript_gap",
      message: "Transcript or observation gap recorded for this turn.",
    });
  }

  const observationGaps = mergeObservationGaps(baseGaps, synthesizedGaps);
  return {
    replyDeliveryStatus,
    ...(replyDeliveryDetail !== undefined ? { replyDeliveryDetail } : {}),
    ...(observationGaps !== undefined ? { observationGaps } : {}),
  };
}

function parseObservationGapsJson(
  raw: string | undefined,
): readonly ObservationGap[] | undefined {
  return parseJsonWithSchema(raw, z.array(observationGapSchema));
}

function formatDiskErrorReason(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const rec = error as {
      readonly code?: unknown;
      readonly message?: unknown;
    };
    if (typeof rec.code === "string" && rec.code.length > 0) {
      return rec.code;
    }
    if (typeof rec.message === "string" && rec.message.length > 0) {
      return rec.message;
    }
  }
  return "disk write error";
}

type SqlRow = Record<string, unknown>;

function sha256Buffer(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeOutboxFactKey(factKind: OutboxRowKind, factId: string): string {
  return `${factKind}:${factId}`;
}

function makeFactId(): string {
  return `fct_${randomBytes(12).toString("hex")}`;
}

function makeQuotaSnapshotFactId(nodeId: string, snapshotId: string): string {
  return `fct_${sha256Utf8Hex(`quota_snapshot:${nodeId}:${snapshotId}`).slice(0, 24)}`;
}

function makeArchiveFact(options: {
  readonly factId: string;
  readonly factType: ArchiveFactType;
  readonly nodeId: string;
  readonly observedAt: string;
  readonly subject: Record<string, unknown>;
  readonly payload: Record<string, unknown>;
}): ArchiveFact {
  const canonicalSubject = canonicalizeValue(options.subject) as Record<
    string,
    unknown
  >;
  const canonicalPayload = canonicalizeValue(options.payload) as Record<
    string,
    unknown
  >;
  const placeholderSha256 =
    "0000000000000000000000000000000000000000000000000000000000000000";
  const normalized = archiveFactSchema.parse({
    factId: options.factId,
    factType: options.factType,
    nodeId: options.nodeId,
    observedAt: options.observedAt,
    contentSha256: placeholderSha256,
    subject: canonicalSubject,
    payload: canonicalPayload,
  });
  const contentSha256 = computeArchiveFactContentSha256({
    factId: normalized.factId,
    factType: normalized.factType,
    nodeId: normalized.nodeId,
    observedAt: normalized.observedAt,
    subject: normalized.subject,
    payload: normalized.payload,
  });
  return {
    ...normalized,
    contentSha256,
  };
}

/** Returns true when a Node/SQLite error indicates filesystem or SQLite page exhaustion. */
export function isDiskFullError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const record = error as {
      readonly code?: unknown;
      readonly errcode?: unknown;
      readonly errstr?: unknown;
      readonly message?: unknown;
    };
    if (
      record.code === "ENOSPC" ||
      record.code === "EDQUOT" ||
      record.code === "SQLITE_FULL" ||
      (typeof record.errcode === "number" && (record.errcode & 0xff) === 13)
    ) {
      return true;
    }
    if (
      (typeof record.message === "string" &&
        /SQLITE_FULL|ENOSPC|database or disk is full/iu.test(record.message)) ||
      (typeof record.errstr === "string" &&
        /SQLITE_FULL|ENOSPC|database or disk is full/iu.test(record.errstr))
    ) {
      return true;
    }
  }
  return false;
}

function nowIso(): string {
  return new Date().toISOString();
}

function toEpochMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
}

const toolsCursorSchema = z.strictObject({
  kind: z.literal("tools"),
  scope: z.enum(["session", "turn"]),
  scopeId: z.string().min(1),
  startedAtMs: z.number().int(),
  toolCallId: z.string().min(1),
});

const transcriptCursorSchema = z.strictObject({
  kind: z.literal("transcript"),
  scope: z.enum(["session", "turn"]),
  scopeId: z.string().min(1),
  sequence: z.number().int().positive(),
});

const ledgerCursorSchema = z.strictObject({
  kind: z.literal("ledger"),
  scope: z.enum(["session", "turn"]),
  scopeId: z.string().min(1),
  observedAtMs: z.number().int(),
  ledgerId: z.string().min(1),
});

function decodeScopedPaginationCursor<
  Schema extends z.ZodType<{
    readonly scope: "session" | "turn";
    readonly scopeId: string;
  }>,
>(
  cursor: string,
  schema: Schema,
  expectedScope: "session" | "turn",
  expectedScopeId: string,
):
  | { readonly ok: true; readonly data: z.output<Schema> }
  | {
      readonly ok: false;
      readonly code: "INVALID_CURSOR";
      readonly message: string;
    } {
  const parsed = decodeCanonicalCursor(cursor, schema);
  if (
    parsed === undefined ||
    parsed.scope !== expectedScope ||
    parsed.scopeId !== expectedScopeId
  ) {
    return {
      ok: false,
      code: "INVALID_CURSOR",
      message: "Invalid pagination cursor.",
    };
  }
  return { ok: true, data: parsed };
}
export type LocalToolCallLookupOutcome =
  | { readonly kind: "ok"; readonly detail: ToolCallDetailResponse }
  | { readonly kind: "tool_call_not_found" }
  | {
      readonly kind: "turn_mismatch";
      readonly sessionId: string;
      readonly actualTurnId: string;
    };

function makeId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

function asPlainRow(raw: unknown): SqlRow {
  if (typeof raw !== "object" || raw === null) {
    return {};
  }
  const copy: SqlRow = {};
  for (const [k, v] of Object.entries(raw)) {
    copy[k] = v;
  }
  return copy;
}

function reqStr(row: SqlRow, key: string): string {
  const val = row[key];
  if (typeof val !== "string") {
    throw new Error(`Expected string column ${key}`);
  }
  return val;
}

function optStr(row: SqlRow, key: string): string | undefined {
  const val = row[key];
  return typeof val === "string" ? val : undefined;
}

function reqNum(row: SqlRow, key: string): number {
  const val = row[key];
  if (typeof val === "number") {
    return val;
  }
  if (typeof val === "bigint") {
    return Number(val);
  }
  throw new Error(`Expected numeric column ${key}`);
}

function optNum(row: SqlRow, key: string): number | undefined {
  const val = row[key];
  if (typeof val === "number") {
    return val;
  }
  if (typeof val === "bigint") {
    return Number(val);
  }
  return undefined;
}

function reqBool(row: SqlRow, key: string): boolean {
  return reqNum(row, key) !== 0;
}

function optBool(row: SqlRow, key: string): boolean | undefined {
  const val = optNum(row, key);
  return val === undefined ? undefined : val !== 0;
}

function parseJsonWithSchema<Schema extends z.ZodType>(
  raw: string | undefined,
  schema: Schema,
): z.output<Schema> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const parsed: unknown = JSON.parse(raw);
  return schema.parse(parsed);
}

function parseJsonUnknown(raw: string | undefined): unknown {
  if (raw === undefined) {
    return undefined;
  }
  return JSON.parse(raw);
}

const EXPORT_BATCH_SIZE = 100;
const extraRecordSchema = z.record(z.string(), z.unknown());
const stringArraySchema = z.array(z.string());
const outboxBlobRefSchema = z.strictObject({
  blobHash: z.string().min(1),
  byteLength: z.number().int().nonnegative(),
});

function parseWorkspaceMode(raw: string): WorkspaceMode {
  return raw === "worktree" ? "worktree" : "inherit";
}

function parseManagedWorktreeState(raw: string): ManagedWorktreeState {
  if (raw === "retained" || raw === "retained_final" || raw === "reclaimed") {
    return raw;
  }
  return "active";
}

function parseWorktreeUserRole(raw: string): WorktreeUserRole {
  return raw === "creator" ? "creator" : "shared_user";
}

function parseWorktreeRetentionReason(
  raw: string | undefined,
): WorktreeRetentionReason | undefined {
  switch (raw) {
    case "explicit_keep":
    case "shared_in_use":
    case "dirty_workspace":
    case "git_inspection_failed":
    case "ref_preservation_failed":
    case "git_remove_failed":
    case "active_session":
    case "ownership_unverified":
      return raw;
    default:
      return undefined;
  }
}

function parseLifecycle(raw: string): AgentSessionLifecycle {
  if (raw === "closed" || raw === "aborted") {
    return raw;
  }
  return "open";
}

function parseTurnStatus(raw: string): TurnStatus {
  switch (raw) {
    case "running":
    case "stopping":
    case "unknown":
    case "completed":
    case "interrupted":
    case "failed":
    case "lost":
      return raw;
    default:
      return "unknown";
  }
}

function parseEffortSelection(raw: string): EffortSelection {
  return raw === "explicit" ? "explicit" : "harness_default";
}

function parseArchiveMode(raw: string): ArchiveMode {
  return raw === "hub" ? "hub" : "local_only";
}

function parseHubAuthState(raw: string | undefined): HubOutboxAuthState {
  if (raw === "missing_token" || raw === "rejected") {
    return raw;
  }
  return "ok";
}

function canonicalizeRequiredHubUrl(raw: string): string {
  const normalized = normalizeHubUrl(raw);
  if (!normalized.ok) {
    throw new Error(normalized.message);
  }
  return normalized.hubUrl;
}

function canonicalizeOptionalHubUrl(
  raw: string | undefined,
): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return canonicalizeRequiredHubUrl(raw);
}

function parseDispatchState(raw: string | undefined): TurnDispatchState {
  if (raw === "dispatching" || raw === "uncertain") {
    return raw;
  }
  return "confirmed";
}

function parseUnknownReason(
  raw: string | undefined,
): TurnUnknownReason | undefined {
  if (
    raw === "daemon_restarted" ||
    raw === "dispatch_ack_timeout" ||
    raw === "adapter_stream_disconnected"
  ) {
    return raw;
  }
  return undefined;
}

const sessionsCursorSchema = z.strictObject({
  c: z.string().min(1),
  s: z.string().min(1),
});

const turnsCursorSchema = z.strictObject({
  kind: z.literal("turns"),
  scope: z.literal("session"),
  scopeId: sessionIdSchema,
  turnSeq: z.number().int().positive(),
});

function decodeCanonicalCursor<Schema extends z.ZodType>(
  raw: string,
  schema: Schema,
): z.output<Schema> | undefined {
  try {
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    if (Buffer.from(decoded, "utf8").toString("base64url") !== raw) {
      return undefined;
    }
    const parsed: unknown = JSON.parse(decoded);
    const checked = schema.safeParse(parsed);
    return checked.success ? checked.data : undefined;
  } catch {
    return undefined;
  }
}

function encodeCanonicalCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

// Gap queries and their partial indexes must use the same predicate for SQLite to match them.
const TRANSCRIPT_GAP_PREDICATE =
  "kind = 'gap' OR role = 'gap' OR completeness = 'missing_gap'";

/**
 * Local SQLite persistence for `@boringparts/star` daemon using Node 24.0.0 `DatabaseSync`
 * intersection (`WAL`, `STRICT` tables, explicit plain-object row projection).
 */
export class StarStorage {
  readonly #db: DatabaseSync;
  readonly #dbPath: string;
  readonly #stateDir: string;
  readonly #nodeId: string;
  readonly #wasNodeInitializedBeforeOpen: boolean;
  readonly #daemonInstanceId: string;
  readonly #daemonVersion: string | undefined;
  readonly #minFreeDiskBytes: number;
  readonly #getAvailableDiskBytes: (() => number) | undefined;
  readonly #pendingDeferredGaps: {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly observedAt: string;
    readonly omittedBytes?: number;
    readonly summary: string;
    readonly observationGap?: ObservationGap;
  }[] = [];
  readonly #deferredGapTurnIds = new Set<string>();
  readonly #deferredOutboxTurnIds = new Set<string>();
  readonly #pendingDeferredSettlements = new Map<
    string,
    {
      readonly input: SettleTurnInput;
      readonly endedAt: string;
      readonly replyDeliveryStatus: ReplyDeliveryStatus;
      readonly replyDeliveryDetail?: string;
      readonly observationGaps?: readonly ObservationGap[];
    }
  >();
  #onOutboxEnqueued: (() => void) | undefined;
  #enqueuedInCurrentTx = false;

  constructor(options: StarStorageOptions) {
    this.#dbPath = options.dbPath;
    this.#stateDir = options.stateDir;
    this.#daemonInstanceId = options.daemonInstanceId ?? makeId("dmn");
    const trimmedDaemonVersion = options.daemonVersion?.trim();
    this.#daemonVersion =
      trimmedDaemonVersion !== undefined && trimmedDaemonVersion.length > 0
        ? trimmedDaemonVersion
        : undefined;
    this.#minFreeDiskBytes = options.minFreeDiskBytes ?? 1_048_576;
    this.#getAvailableDiskBytes = options.getAvailableDiskBytes;
    this.#onOutboxEnqueued = options.onOutboxEnqueued;

    assertSupportedStateDirGeneration(this.#stateDir, {
      dbPath: this.#dbPath,
    });

    const isNewDb = !existsSync(this.#dbPath);
    mkdirSync(path.dirname(this.#dbPath), { recursive: true });
    this.#db = new DatabaseSync(this.#dbPath, {
      enableForeignKeyConstraints: true,
      timeout: 5000,
    });
    this.#db.exec(`
      ${isNewDb ? "PRAGMA auto_vacuum = INCREMENTAL;" : ""}
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
    const nodeIdentity = this.#initializeNode(options.nodeId);
    this.#nodeId = nodeIdentity.nodeId;
    this.#wasNodeInitializedBeforeOpen = nodeIdentity.existedBefore;
    try {
      this.#initializeTranscriptIndexes();
    } catch (error) {
      // A full disk must not block access to existing history. Retry missing indexes on next open.
      if (!isDiskFullError(error)) {
        throw error;
      }
    }
  }

  get nodeId(): string {
    return this.#nodeId;
  }

  get wasNodeInitializedBeforeOpen(): boolean {
    return this.#wasNodeInitializedBeforeOpen;
  }

  get stateDir(): string {
    return this.#stateDir;
  }

  get daemonInstanceId(): string {
    return this.#daemonInstanceId;
  }
  setOnOutboxEnqueued(listener: (() => void) | undefined): void {
    this.#onOutboxEnqueued = listener;
  }

  close(): void {
    if (this.#db.isOpen) {
      this.#db.close();
    }
  }

  #initializeSchema(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS node_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        lifecycle TEXT NOT NULL,
        harness TEXT NOT NULL,
        model TEXT NOT NULL,
        effort TEXT,
        effort_selection TEXT NOT NULL,
        observed_harness_version TEXT,
        observed_provider TEXT,
        observed_model TEXT,
        observed_effort TEXT,
        observed_native_session_id TEXT,
        workspace_mode TEXT NOT NULL,
        requested_cwd TEXT NOT NULL,
        effective_cwd TEXT NOT NULL,
        repo_root TEXT,
        repo_relative_cwd TEXT,
        worktree_path TEXT,
        base_commit TEXT,
        keep_worktree INTEGER NOT NULL,
        worktree_retained INTEGER NOT NULL,
        reclaimed_at TEXT,
        reclaimed_commit_hash TEXT,
        preserved_git_ref TEXT,
        archive_mode TEXT NOT NULL,
        archive_hub_url TEXT,
        allow_nested_dispatch INTEGER NOT NULL DEFAULT 0,
        dispatch_origin_session_id TEXT,
        dispatch_origin_turn_id TEXT,
        dispatch_origin_archive_mode TEXT,
        dispatch_origin_archive_hub_url TEXT,
        native_context_recoverable INTEGER NOT NULL,
        turn_seq_counter INTEGER NOT NULL DEFAULT 0,
        transcript_seq_counter INTEGER NOT NULL DEFAULT 0,
        milestone_seq_counter INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        closed_at TEXT,
        inherited_worktree_path TEXT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_sessions_repo_lifecycle
        ON sessions (repo_root, lifecycle, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_sessions_inherited_worktree
        ON sessions (inherited_worktree_path);

      CREATE TABLE IF NOT EXISTS managed_worktrees (
        worktree_id TEXT PRIMARY KEY,
        worktree_path TEXT NOT NULL UNIQUE,
        repo_root TEXT NOT NULL,
        base_commit TEXT NOT NULL,
        creator_session_id TEXT NOT NULL REFERENCES sessions(session_id),
        archive_mode TEXT NOT NULL,
        archive_hub_url TEXT,
        keep_worktree INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        retention_reason TEXT,
        retention_detail TEXT,
        reclaimed_at TEXT,
        reclaimed_commit_hash TEXT,
        preserved_git_ref TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS worktree_users (
        worktree_id TEXT NOT NULL REFERENCES managed_worktrees(worktree_id),
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        role TEXT NOT NULL,
        attached_at TEXT NOT NULL,
        released_at TEXT,
        PRIMARY KEY (worktree_id, session_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_worktree_users_active
        ON worktree_users (worktree_id, released_at);

      CREATE INDEX IF NOT EXISTS idx_worktree_users_session
        ON worktree_users (session_id);

      CREATE TABLE IF NOT EXISTS turns (
        turn_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        turn_seq INTEGER NOT NULL,
        status TEXT NOT NULL,
        daemon_version TEXT,
        reply_delivery_status TEXT NOT NULL DEFAULT 'pending',
        reply_delivery_detail TEXT,
        requested_harness TEXT NOT NULL,
        requested_model TEXT NOT NULL,
        requested_effort TEXT,
        effort_selection TEXT NOT NULL,
        observed_harness_version TEXT,
        observed_provider TEXT,
        observed_model TEXT,
        observed_effort TEXT,
        observed_native_session_id TEXT,
        target_divergence_json TEXT,
        prompt_blob_hash TEXT,
        result_blob_hash TEXT,
        error_json TEXT,
        has_transcript_gap INTEGER NOT NULL DEFAULT 0,
        observation_gaps_json TEXT,
        worker_pid INTEGER,
        worker_pgid INTEGER,
        dispatch_origin_session_id TEXT,
        dispatch_origin_turn_id TEXT,
        dispatch_origin_archive_mode TEXT,
        dispatch_origin_archive_hub_url TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        owner_daemon_instance_id TEXT,
        dispatch_state TEXT NOT NULL DEFAULT 'confirmed',
        unknown_reason TEXT,
        unknown_detail TEXT,
        worker_start_ticks INTEGER,
        worker_started_at TEXT,
        native_turn_id TEXT,
        background_of_turn_id TEXT REFERENCES turns(turn_id),
        UNIQUE(session_id, turn_seq)
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_turns_single_active_per_session
        ON turns (session_id)
        WHERE status IN ('running', 'stopping', 'unknown');

      CREATE TABLE IF NOT EXISTS idempotency_requests (
        request_id TEXT PRIMARY KEY,
        operation TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn_id TEXT,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS transcript_blobs (
        blob_hash TEXT PRIMARY KEY,
        byte_length INTEGER NOT NULL,
        encoding TEXT NOT NULL,
        content BLOB NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS transcript_attachments (
        attachment_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        turn_id TEXT,
        delivery TEXT NOT NULL,
        media_type TEXT,
        original_name TEXT,
        byte_length INTEGER,
        sha256 TEXT,
        relative_export_path TEXT,
        blob_hash TEXT REFERENCES transcript_blobs(blob_hash),
        external_uri TEXT,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS transcript_entries (
        entry_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        sequence INTEGER NOT NULL,
        turn_id TEXT,
        observed_at TEXT NOT NULL,
        source TEXT NOT NULL,
        harness TEXT,
        harness_version TEXT,
        kind TEXT NOT NULL,
        native_type TEXT,
        native_item_id TEXT,
        tool_call_id TEXT,
        parent_tool_call_id TEXT,
        role TEXT NOT NULL,
        blob_hash TEXT REFERENCES transcript_blobs(blob_hash),
        replaces_entry_ids_json TEXT,
        byte_length INTEGER NOT NULL,
        completeness TEXT NOT NULL,
        omitted_bytes INTEGER,
        summary TEXT,
        attachment_id TEXT REFERENCES transcript_attachments(attachment_id),
        native_payload_json TEXT,
        extra_json TEXT,
        has_content_text INTEGER NOT NULL DEFAULT 0,
        outbox_locked INTEGER NOT NULL DEFAULT 0,
        hub_confirmed INTEGER NOT NULL DEFAULT 0,
        UNIQUE(session_id, sequence)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_transcript_session_seq
        ON transcript_entries (session_id, sequence);

      CREATE INDEX IF NOT EXISTS idx_transcript_session_turn_seq
        ON transcript_entries (session_id, turn_id, sequence);

      CREATE INDEX IF NOT EXISTS idx_transcript_item_group
        ON transcript_entries (session_id, turn_id, harness, native_item_id, kind, sequence);

      CREATE TABLE IF NOT EXISTS tool_calls (
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        tool_call_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        parent_tool_call_id TEXT,
        tool_name TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        started_at_ms INTEGER NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        input_entry_id TEXT,
        output_entry_id TEXT,
        completeness TEXT NOT NULL,
        PRIMARY KEY (session_id, tool_call_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS milestones (
        milestone_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        sequence INTEGER NOT NULL,
        turn_id TEXT,
        kind TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        summary TEXT NOT NULL,
        byte_length INTEGER,
        duration_ms INTEGER,
        completeness TEXT,
        turn_status TEXT,
        tool_call_id TEXT,
        tool_name TEXT,
        error_code TEXT,
        UNIQUE(session_id, sequence)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_milestones_session_seq
        ON milestones (session_id, sequence);

      CREATE INDEX IF NOT EXISTS idx_milestones_session_turn_seq
        ON milestones (session_id, turn_id, sequence);

      CREATE TABLE IF NOT EXISTS usage_ledger (
        ledger_id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        turn_id TEXT NOT NULL,
        harness TEXT NOT NULL,
        harness_version TEXT,
        provider TEXT,
        model TEXT,
        native_step_id TEXT,
        observed_at TEXT NOT NULL,
        observed_at_ms INTEGER NOT NULL,
        tokens_json TEXT,
        usage_incomplete INTEGER,
        cost_json TEXT,
        quota_snapshot_id TEXT,
        native_usage_json TEXT
      ) STRICT;

      CREATE TABLE IF NOT EXISTS quota_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        harness TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        auth_error TEXT,
        rate_limit_error TEXT,
        windows_json TEXT NOT NULL,
        origin_scope TEXT NOT NULL DEFAULT 'node_probe'
      ) STRICT;

      CREATE TABLE IF NOT EXISTS harness_quota_state (
        harness TEXT PRIMARY KEY,
        last_refresh_at TEXT NOT NULL,
        last_refresh_outcome TEXT NOT NULL,
        last_refresh_error TEXT
      ) STRICT;

      CREATE TABLE IF NOT EXISTS outbox (
        outbox_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        target_hub_url TEXT NOT NULL,
        session_id TEXT,
        fact_kind TEXT NOT NULL,
        fact_id TEXT NOT NULL,
        fact_hash TEXT NOT NULL,
        object_id TEXT,
        object_hash TEXT,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        conflict_error TEXT,
        UNIQUE(target_hub_url, fact_kind, fact_id, fact_hash)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS hub_sync_state (
        target_hub_url TEXT PRIMARY KEY,
        acked_count INTEGER NOT NULL DEFAULT 0,
        last_sync_at TEXT,
        last_sync_error TEXT,
        last_fact_ack_at TEXT,
        last_heartbeat_at TEXT,
        auth_state TEXT NOT NULL DEFAULT 'ok'
      ) STRICT;

      CREATE TABLE IF NOT EXISTS hub_acked_blobs (
        target_hub_url TEXT NOT NULL,
        blob_hash TEXT NOT NULL,
        acked_at TEXT NOT NULL,
        PRIMARY KEY (target_hub_url, blob_hash)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_outbox_hub_seq
        ON outbox (target_hub_url, outbox_seq);

      CREATE INDEX IF NOT EXISTS idx_outbox_session
        ON outbox (session_id, conflict_error);

      CREATE INDEX IF NOT EXISTS idx_outbox_hub_kind_object
        ON outbox (target_hub_url, fact_kind, object_id);

      CREATE INDEX IF NOT EXISTS idx_tool_calls_session_order
        ON tool_calls (session_id, started_at_ms ASC, tool_call_id ASC);

      CREATE INDEX IF NOT EXISTS idx_tool_calls_turn_order
        ON tool_calls (turn_id, started_at_ms ASC, tool_call_id ASC);

      CREATE INDEX IF NOT EXISTS idx_tool_calls_session_parent_order
        ON tool_calls (session_id, parent_tool_call_id, started_at_ms ASC, tool_call_id ASC);

      CREATE INDEX IF NOT EXISTS idx_transcript_session_turn_tool_seq
        ON transcript_entries (session_id, turn_id, tool_call_id, sequence ASC);

      CREATE INDEX IF NOT EXISTS idx_usage_ledger_session_order
        ON usage_ledger (session_id, observed_at_ms ASC, ledger_id ASC);

      CREATE INDEX IF NOT EXISTS idx_usage_ledger_turn_order
        ON usage_ledger (turn_id, observed_at_ms ASC, ledger_id ASC);
    `);
    if (
      this.#db
        .prepare(
          "SELECT 1 FROM pragma_table_info('turns') WHERE name = 'background_of_turn_id'",
        )
        .get() === undefined
    ) {
      this.#db.exec(
        "ALTER TABLE turns ADD COLUMN background_of_turn_id TEXT REFERENCES turns(turn_id)",
      );
    }
  }

  #initializeTranscriptIndexes(): void {
    // Folding checks all references for each old hash, including SQLite's own foreign key checks.
    this.#db.exec(`
      CREATE INDEX IF NOT EXISTS idx_transcript_blob
        ON transcript_entries (blob_hash) WHERE blob_hash IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_attachment_blob
        ON transcript_attachments (blob_hash) WHERE blob_hash IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_turn_prompt_blob
        ON turns (prompt_blob_hash) WHERE prompt_blob_hash IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_turn_result_blob
        ON turns (result_blob_hash) WHERE result_blob_hash IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_outbox_blob
        ON outbox (fact_id) WHERE fact_kind = 'blob';
      CREATE INDEX IF NOT EXISTS idx_transcript_gap_session
        ON transcript_entries (session_id) WHERE ${TRANSCRIPT_GAP_PREDICATE};
      CREATE INDEX IF NOT EXISTS idx_transcript_gap_turn
        ON transcript_entries (turn_id) WHERE ${TRANSCRIPT_GAP_PREDICATE};
    `);
  }

  #initializeNode(preferredNodeId: string): {
    readonly nodeId: string;
    readonly existedBefore: boolean;
  } {
    return this.#inImmediateTransaction(() => {
      // Keep the column check and upgrade atomic when opening an existing node.
      this.#initializeSchema();
      this.#db
        .prepare(
          "INSERT OR IGNORE INTO node_meta (key, value) VALUES ('storage_generation', '3')",
        )
        .run();
      this.#db
        .prepare(
          "INSERT OR IGNORE INTO node_meta (key, value) VALUES ('schema_version', '3')",
        )
        .run();
      this.#db.exec("PRAGMA user_version = 3;");
      const row = this.#db
        .prepare("SELECT value FROM node_meta WHERE key = 'node_id'")
        .get();
      if (row !== undefined) {
        const existing = optStr(asPlainRow(row), "value");
        if (existing !== undefined) {
          return { nodeId: existing, existedBefore: true };
        }
      }
      this.#db
        .prepare("INSERT INTO node_meta (key, value) VALUES ('node_id', ?)")
        .run(preferredNodeId);
      return { nodeId: preferredNodeId, existedBefore: false };
    });
  }

  /**
   * Passively reads open session counts and active/unknown turns for `daemon status`
   * without mutating any state.
   */
  getDaemonRuntimeCounts(): {
    readonly openSessionsCount: number;
    readonly activeTurnsCount: number;
    readonly unknownTurnsCount: number;
    readonly stopBlockers: readonly {
      readonly sessionId: string;
      readonly turnId: string;
      readonly status: TurnStatus;
    }[];
  } {
    const openRow = asPlainRow(
      this.#db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM sessions WHERE lifecycle = 'open'",
        )
        .get(),
    );
    const activeRows = this.#db
      .prepare(
        "SELECT session_id, turn_id, status FROM turns WHERE status IN ('running', 'stopping', 'unknown') ORDER BY started_at ASC",
      )
      .all()
      .map(asPlainRow);

    let activeTurnsCount = 0;
    let unknownTurnsCount = 0;
    const stopBlockers: {
      readonly sessionId: string;
      readonly turnId: string;
      readonly status: TurnStatus;
    }[] = [];
    for (const row of activeRows) {
      const status = parseTurnStatus(reqStr(row, "status"));
      if (status === "unknown") {
        unknownTurnsCount += 1;
      } else {
        activeTurnsCount += 1;
      }
      stopBlockers.push({
        sessionId: reqStr(row, "session_id"),
        turnId: reqStr(row, "turn_id"),
        status,
      });
    }

    return {
      openSessionsCount: reqNum(openRow, "cnt"),
      activeTurnsCount,
      unknownTurnsCount,
      stopBlockers,
    };
  }

  #inImmediateTransaction<T>(fn: () => T): T {
    this.#enqueuedInCurrentTx = false;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      if (this.#enqueuedInCurrentTx) {
        this.#enqueuedInCurrentTx = false;
        this.#onOutboxEnqueued?.();
      }
      return result;
    } catch (error) {
      this.#enqueuedInCurrentTx = false;
      if (this.#db.isTransaction) {
        this.#db.exec("ROLLBACK");
      }
      throw error;
    }
  }

  #nextSessionUpdatedAtInTx(sessionId: string, candidateIso?: string): string {
    const candidate = candidateIso ?? nowIso();
    const row = this.#db
      .prepare("SELECT updated_at FROM sessions WHERE session_id = ?")
      .get(sessionId);
    if (row === undefined) {
      return candidate;
    }
    const prevUpdatedAt = optStr(asPlainRow(row), "updated_at");
    if (prevUpdatedAt === undefined) {
      return candidate;
    }
    const prevMs = Date.parse(prevUpdatedAt);
    const candMs = Date.parse(candidate);
    if (
      Number.isFinite(prevMs) &&
      (!Number.isFinite(candMs) || candMs <= prevMs)
    ) {
      return new Date(prevMs + 1).toISOString();
    }
    return candidate;
  }

  #getSessionHubUrlInTx(sessionId: string): string | undefined {
    const raw = this.#db
      .prepare(
        "SELECT archive_mode, archive_hub_url FROM sessions WHERE session_id = ?",
      )
      .get(sessionId);
    if (raw === undefined) {
      return undefined;
    }
    const row = asPlainRow(raw);
    if (optStr(row, "archive_mode") !== "hub") {
      return undefined;
    }
    const url = optStr(row, "archive_hub_url");
    return url !== undefined && url.length > 0 ? url : undefined;
  }

  #enqueueBlobRowInTx(options: {
    readonly targetHubUrl: string;
    readonly sessionId?: string;
    readonly blobHash: string;
    readonly byteLength: number;
    readonly createdAt: string;
    readonly skipAckedBlobCheck?: boolean;
  }): void {
    if (options.skipAckedBlobCheck !== true) {
      const alreadyAcked = this.#db
        .prepare(
          "SELECT 1 FROM hub_acked_blobs WHERE target_hub_url = ? AND blob_hash = ?",
        )
        .get(options.targetHubUrl, options.blobHash);
      if (alreadyAcked !== undefined) {
        return;
      }
    }
    const payloadJson = JSON.stringify(
      canonicalizeValue({
        blobHash: options.blobHash,
        byteLength: options.byteLength,
      }),
    );
    const res = this.#db
      .prepare(
        `INSERT OR IGNORE INTO outbox (
          target_hub_url, session_id, fact_kind, fact_id, fact_hash,
          object_id, object_hash, payload_json, created_at
        ) VALUES (?, ?, 'blob', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        options.targetHubUrl,
        options.sessionId ?? null,
        options.blobHash,
        options.blobHash,
        options.blobHash,
        options.blobHash,
        payloadJson,
        options.createdAt,
      );
    if (res.changes > 0) {
      this.#enqueuedInCurrentTx = true;
    }
  }

  #enqueueArchiveFactInTx(options: {
    readonly targetHubUrl: string;
    readonly sessionId?: string;
    readonly factType: ArchiveFactType;
    readonly factId?: string;
    readonly objectId: string;
    readonly objectHash?: string;
    readonly observedAt: string;
    readonly subject: Record<string, unknown>;
    readonly payload: Record<string, unknown>;
  }): void {
    const objectHash = options.objectHash ?? canonicalSha256(options.payload);
    const duplicateQueued = this.#db
      .prepare(
        `SELECT 1 FROM outbox
         WHERE target_hub_url = ?
           AND COALESCE(session_id, '') = COALESCE(?, '')
           AND fact_kind = ?
           AND object_id = ?
           AND object_hash = ?
         LIMIT 1`,
      )
      .get(
        options.targetHubUrl,
        options.sessionId ?? null,
        options.factType,
        options.objectId,
        objectHash,
      );
    if (duplicateQueued !== undefined) {
      return;
    }

    const fact = makeArchiveFact({
      factId: options.factId ?? makeFactId(),
      factType: options.factType,
      nodeId: this.#nodeId,
      observedAt: options.observedAt,
      subject: options.subject,
      payload: options.payload,
    });
    const res = this.#db
      .prepare(
        `INSERT OR IGNORE INTO outbox (
          target_hub_url, session_id, fact_kind, fact_id, fact_hash,
          object_id, object_hash, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        options.targetHubUrl,
        options.sessionId ?? null,
        fact.factType,
        fact.factId,
        fact.contentSha256,
        options.objectId,
        objectHash,
        JSON.stringify(canonicalizeValue(fact)),
        options.observedAt,
      );
    if (res.changes > 0) {
      this.#enqueuedInCurrentTx = true;
    }
  }

  #canEmitOriginToHubInTx(
    originArchiveMode: string | undefined,
    originArchiveHubUrl: string | undefined,
    targetHubUrl: string,
  ): boolean {
    const canonicalTarget = canonicalizeOptionalHubUrl(targetHubUrl);
    if (canonicalTarget === undefined || originArchiveMode !== "hub") {
      return false;
    }
    const canonicalOrigin = canonicalizeOptionalHubUrl(originArchiveHubUrl);
    return canonicalOrigin !== undefined && canonicalOrigin === canonicalTarget;
  }

  #isSessionArchivedToTargetHubInTx(
    sessionId: string,
    canonicalTargetHubUrl: string,
  ): boolean {
    const raw = this.#db
      .prepare(
        "SELECT archive_mode, archive_hub_url FROM sessions WHERE session_id = ?",
      )
      .get(sessionId);
    if (raw === undefined) {
      return false;
    }
    const row = asPlainRow(raw);
    const mode = optStr(row, "archive_mode");
    const url = canonicalizeOptionalHubUrl(optStr(row, "archive_hub_url"));
    return mode === "hub" && url === canonicalTargetHubUrl;
  }

  #listNonTargetWorktreeUserIdsInTx(
    worktreePath: string,
    canonicalTargetHubUrl: string,
  ): string[] {
    const rows = this.#db
      .prepare(
        `SELECT s.session_id, s.archive_mode, s.archive_hub_url
         FROM managed_worktrees mw
         JOIN worktree_users wu ON wu.worktree_id = mw.worktree_id
         JOIN sessions s ON s.session_id = wu.session_id
         WHERE mw.worktree_path = ?`,
      )
      .all(worktreePath)
      .map(asPlainRow);
    const hidden: string[] = [];
    for (const row of rows) {
      const sid = reqStr(row, "session_id");
      const mode = optStr(row, "archive_mode");
      const url = canonicalizeOptionalHubUrl(optStr(row, "archive_hub_url"));
      if (mode !== "hub" || url !== canonicalTargetHubUrl) {
        hidden.push(sid);
      }
    }
    return hidden;
  }

  #scrubWorktreeRetentionDetailForHubInTx(options: {
    readonly worktreePath: string | undefined;
    readonly retentionReason: WorktreeRetentionReason | undefined;
    readonly keepWorktree: boolean;
    readonly detail: string | undefined;
    readonly canonicalTargetHubUrl: string;
  }): string | undefined {
    const {
      worktreePath,
      retentionReason,
      keepWorktree,
      detail,
      canonicalTargetHubUrl,
    } = options;
    if (detail === undefined || worktreePath === undefined) {
      return detail;
    }
    const hiddenIds = this.#listNonTargetWorktreeUserIdsInTx(
      worktreePath,
      canonicalTargetHubUrl,
    );
    if (!hiddenIds.some((sid) => detail.includes(sid))) {
      return detail;
    }
    if (retentionReason === "explicit_keep") {
      return `Retained worktree at '${worktreePath}': keepWorktree is enabled.`;
    }
    if (retentionReason === "shared_in_use") {
      const keepSuffix = keepWorktree ? SHARED_IN_USE_KEEP_WORKTREE_SUFFIX : "";
      return `Retained worktree at '${worktreePath}': still in use by active session(s).${keepSuffix}`;
    }
    return `Retained worktree at '${worktreePath}': ${retentionReason ?? "retained"}.`;
  }

  #scrubWorkspaceForHubInTx(options: {
    readonly workspace: Workspace;
    readonly worktreePathHint: string | undefined;
    readonly canonicalTargetHubUrl: string;
  }): Workspace {
    const { workspace, worktreePathHint, canonicalTargetHubUrl } = options;
    let changed = false;
    let creatorSessionId = workspace.creatorSessionId;
    if (
      creatorSessionId !== undefined &&
      !this.#isSessionArchivedToTargetHubInTx(
        creatorSessionId,
        canonicalTargetHubUrl,
      )
    ) {
      creatorSessionId = undefined;
      changed = true;
    }
    let activeUserSessionIds = workspace.activeUserSessionIds;
    if (activeUserSessionIds !== undefined) {
      const filtered = activeUserSessionIds.filter((sid) =>
        this.#isSessionArchivedToTargetHubInTx(sid, canonicalTargetHubUrl),
      );
      if (filtered.length !== activeUserSessionIds.length) {
        activeUserSessionIds = filtered.length > 0 ? filtered : undefined;
        changed = true;
      }
    }
    const scrubbedDetail = this.#scrubWorktreeRetentionDetailForHubInTx({
      worktreePath: worktreePathHint ?? workspace.worktreePath,
      retentionReason: workspace.worktreeRetainedReason,
      keepWorktree: workspace.keepWorktree,
      detail: workspace.worktreeRetainedDetail,
      canonicalTargetHubUrl,
    });
    if (scrubbedDetail !== workspace.worktreeRetainedDetail) {
      changed = true;
    }
    if (!changed) {
      return workspace;
    }
    const {
      creatorSessionId: _omittedCreator,
      activeUserSessionIds: _omittedActiveUsers,
      worktreeRetainedDetail: _omittedDetail,
      ...rest
    } = workspace;
    return {
      ...rest,
      ...(creatorSessionId !== undefined ? { creatorSessionId } : {}),
      ...(activeUserSessionIds !== undefined ? { activeUserSessionIds } : {}),
      ...(scrubbedDetail !== undefined
        ? { worktreeRetainedDetail: scrubbedDetail }
        : {}),
    };
  }

  #enqueueWorktreeReclamationFactInTx(
    mw: ManagedWorktreeRecord,
    observedAt: string,
  ): boolean {
    const targetHubUrl = this.#getSessionHubUrlInTx(mw.creatorSessionId);
    const canonicalTargetHubUrl = canonicalizeOptionalHubUrl(targetHubUrl);
    if (
      canonicalTargetHubUrl === undefined ||
      mw.archiveMode !== "hub" ||
      canonicalizeOptionalHubUrl(mw.archiveHubUrl) !== canonicalTargetHubUrl
    ) {
      return false;
    }
    let payload: WorktreeReclamationFactPayload;
    if (mw.state === "reclaimed") {
      if (mw.reclamation === undefined) {
        return false;
      }
      payload = {
        worktreePath: mw.worktreePath,
        ...(mw.repoRoot.length > 0 ? { repoRoot: mw.repoRoot } : {}),
        ...(mw.baseCommit.length > 0 ? { baseCommit: mw.baseCommit } : {}),
        outcome: "reclaimed",
        reclamation: mw.reclamation,
      };
    } else if (
      mw.state === "retained_final" &&
      mw.retentionReason === "explicit_keep"
    ) {
      const rawDetail =
        mw.retentionDetail !== undefined && mw.retentionDetail.length > 0
          ? mw.retentionDetail
          : `Retained worktree at '${mw.worktreePath}' (${mw.retentionReason}).`;
      const retentionDetail =
        this.#scrubWorktreeRetentionDetailForHubInTx({
          worktreePath: mw.worktreePath,
          retentionReason: mw.retentionReason,
          keepWorktree: mw.keepWorktree,
          detail: rawDetail,
          canonicalTargetHubUrl,
        }) ?? rawDetail;
      payload = {
        worktreePath: mw.worktreePath,
        ...(mw.repoRoot.length > 0 ? { repoRoot: mw.repoRoot } : {}),
        ...(mw.baseCommit.length > 0 ? { baseCommit: mw.baseCommit } : {}),
        outcome: "retained",
        retentionReason: "explicit_keep",
        retentionDetail,
        final: true,
      };
    } else if (
      mw.state === "retained" &&
      mw.retentionReason !== undefined &&
      mw.retentionReason !== "shared_in_use"
    ) {
      const rawDetail =
        mw.retentionDetail !== undefined && mw.retentionDetail.length > 0
          ? mw.retentionDetail
          : `Retained worktree at '${mw.worktreePath}' (${mw.retentionReason}).`;
      const retentionDetail =
        this.#scrubWorktreeRetentionDetailForHubInTx({
          worktreePath: mw.worktreePath,
          retentionReason: mw.retentionReason,
          keepWorktree: mw.keepWorktree,
          detail: rawDetail,
          canonicalTargetHubUrl,
        }) ?? rawDetail;
      payload = {
        worktreePath: mw.worktreePath,
        ...(mw.repoRoot.length > 0 ? { repoRoot: mw.repoRoot } : {}),
        ...(mw.baseCommit.length > 0 ? { baseCommit: mw.baseCommit } : {}),
        outcome: "retained",
        retentionReason: mw.retentionReason,
        retentionDetail,
      };
    } else {
      return false;
    }

    this.#enqueueArchiveFactInTx({
      targetHubUrl: canonicalTargetHubUrl,
      sessionId: mw.creatorSessionId,
      factType: "worktree_reclamation",
      objectId: mw.creatorSessionId,
      observedAt,
      subject: { sessionId: mw.creatorSessionId },
      payload: payload,
    });
    return true;
  }

  #enqueueBlobInTx(
    targetHubUrl: string,
    blobHash: string,
    createdAt: string,
    sessionId?: string,
    skipAckedBlobCheck = false,
  ): void {
    const blobRaw = this.#db
      .prepare("SELECT byte_length FROM transcript_blobs WHERE blob_hash = ?")
      .get(blobHash);
    if (blobRaw === undefined) {
      return;
    }
    const byteLength = reqNum(asPlainRow(blobRaw), "byte_length");
    this.#enqueueBlobRowInTx({
      targetHubUrl,
      ...(sessionId !== undefined ? { sessionId } : {}),
      blobHash,
      byteLength,
      createdAt,
      skipAckedBlobCheck,
    });
  }

  #enqueueSessionByIdInTx(sessionId: string, createdAt: string): void {
    const targetHubUrl = this.#getSessionHubUrlInTx(sessionId);
    const canonicalTargetHubUrl = canonicalizeOptionalHubUrl(targetHubUrl);
    if (canonicalTargetHubUrl === undefined) {
      return;
    }
    const rowRaw = this.#db
      .prepare("SELECT * FROM sessions WHERE session_id = ?")
      .get(sessionId);
    if (rowRaw === undefined) {
      return;
    }
    const row = asPlainRow(rowRaw);
    const session = this.#projectSession(row);
    // Freeze dual-end same-Hub visibility at outbox enqueue time so local-only
    // parents, turns, or shared-worktree sibling session IDs never leak to Hub.
    const allowOriginForHub =
      session.dispatchOrigin !== undefined &&
      this.#canEmitOriginToHubInTx(
        optStr(row, "dispatch_origin_archive_mode"),
        optStr(row, "dispatch_origin_archive_hub_url"),
        canonicalTargetHubUrl,
      );
    const { dispatchOrigin: _omittedOrigin, ...sessionWithoutOrigin } = session;
    const scrubbedWorkspace = this.#scrubWorkspaceForHubInTx({
      workspace: session.workspace,
      worktreePathHint:
        optStr(row, "inherited_worktree_path") ??
        session.workspace.worktreePath,
      canonicalTargetHubUrl,
    });
    const payload: AgentSession = {
      ...sessionWithoutOrigin,
      workspace: scrubbedWorkspace,
      ...(allowOriginForHub ? { dispatchOrigin: session.dispatchOrigin } : {}),
    };
    this.#enqueueArchiveFactInTx({
      targetHubUrl: canonicalTargetHubUrl,
      sessionId,
      factType: "session_state",
      objectId: session.sessionId,
      observedAt: createdAt,
      subject: { sessionId: session.sessionId },
      payload,
    });
  }

  #enqueueTurnByIdInTx(turnId: string, createdAt: string): void {
    const rowRaw = this.#db
      .prepare("SELECT * FROM turns WHERE turn_id = ?")
      .get(turnId);
    if (rowRaw === undefined) {
      return;
    }
    const row = asPlainRow(rowRaw);
    const turn = this.#projectTurn(row);
    const targetHubUrl = this.#getSessionHubUrlInTx(turn.sessionId);
    const canonicalTargetHubUrl = canonicalizeOptionalHubUrl(targetHubUrl);
    if (canonicalTargetHubUrl === undefined) {
      return;
    }
    const promptBlobHash = optStr(row, "prompt_blob_hash");
    const resultBlobHash = optStr(row, "result_blob_hash");
    const allowOriginForHub =
      turn.dispatchOrigin !== undefined &&
      this.#canEmitOriginToHubInTx(
        optStr(row, "dispatch_origin_archive_mode"),
        optStr(row, "dispatch_origin_archive_hub_url"),
        canonicalTargetHubUrl,
      );
    // The accepted milestone carries the background link without changing v3 fact hashes.
    const {
      dispatchOrigin: _omittedOrigin,
      backgroundOfTurnId: _localBackgroundOf,
      ...turnWithoutOrigin
    } = turn;
    const payload: TurnObservationPayload = {
      ...turnWithoutOrigin,
      ...(allowOriginForHub ? { dispatchOrigin: turn.dispatchOrigin } : {}),
      ...(turn.promptText !== undefined && promptBlobHash !== undefined
        ? { promptBlobHash }
        : {}),
      ...(turn.resultText !== undefined && resultBlobHash !== undefined
        ? { resultBlobHash }
        : {}),
    };
    this.#enqueueArchiveFactInTx({
      targetHubUrl: canonicalTargetHubUrl,
      sessionId: turn.sessionId,
      factType: "turn_observation",
      objectId: turn.turnId,
      observedAt: createdAt,
      subject: { sessionId: turn.sessionId, turnId: turn.turnId },
      payload,
    });
  }

  #enqueueAttachmentByIdInTx(
    targetHubUrl: string,
    attachmentId: string,
    createdAt: string,
  ): void {
    const attRaw = this.#db
      .prepare("SELECT * FROM transcript_attachments WHERE attachment_id = ?")
      .get(attachmentId);
    if (attRaw === undefined) {
      return;
    }
    const row = asPlainRow(attRaw);
    const sessionId = reqStr(row, "session_id");
    const turnId = optStr(row, "turn_id");
    const blobHash = optStr(row, "blob_hash");
    const ref = this.#projectAttachmentRow(row);
    const payload: HubIngestAttachment = {
      ...ref,
      sessionId,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(blobHash !== undefined ? { blobHash } : {}),
    };
    this.#enqueueArchiveFactInTx({
      targetHubUrl,
      sessionId,
      factType: "attachment",
      objectId: attachmentId,
      observedAt: createdAt,
      subject: {
        sessionId,
        ...(turnId !== undefined ? { turnId } : {}),
        attachmentId,
      },
      payload: payload,
    });
  }

  #checkAvailableDiskBytes(additionalBytes = 0): {
    readonly availableDiskBytes: number | undefined;
    readonly capacityBlocked: boolean;
  } {
    if (this.#getAvailableDiskBytes !== undefined) {
      try {
        const available = this.#getAvailableDiskBytes();
        if (Number.isFinite(available) && available >= 0) {
          return {
            availableDiskBytes: available,
            capacityBlocked:
              available - additionalBytes < this.#minFreeDiskBytes,
          };
        }
      } catch {
        // Fall through to real filesystem check if injected probe throws.
      }
    }
    try {
      const stats = statfsSync(this.#stateDir);
      const available = stats.bavail * stats.bsize;
      return {
        availableDiskBytes: available,
        capacityBlocked: available - additionalBytes < this.#minFreeDiskBytes,
      };
    } catch {
      return {
        availableDiskBytes: undefined,
        capacityBlocked: false,
      };
    }
  }

  recordDeferredCapacityGap(options: {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly observedAt?: string;
    readonly omittedBytes?: number;
    readonly summary: string;
  }): string {
    return this.#recordCapacityGapOrDefer({
      sessionId: options.sessionId,
      ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
      observedAt: options.observedAt ?? nowIso(),
      ...(options.omittedBytes !== undefined
        ? { omittedBytes: options.omittedBytes }
        : {}),
      summary: options.summary,
    });
  }

  flushDeferredGapsIfSpaceAvailable(): void {
    if (
      this.#pendingDeferredSettlements.size === 0 &&
      this.#pendingDeferredGaps.length === 0 &&
      this.#deferredOutboxTurnIds.size === 0
    ) {
      return;
    }
    if (this.#checkAvailableDiskBytes().capacityBlocked) {
      return;
    }
    try {
      this.#inImmediateTransaction(() => {
        for (const [turnId, deferred] of this.#pendingDeferredSettlements) {
          const turnRaw = this.#db
            .prepare(
              "SELECT session_id, turn_seq, status, observation_gaps_json FROM turns WHERE turn_id = ?",
            )
            .get(turnId);
          if (turnRaw !== undefined) {
            const existing = asPlainRow(turnRaw);
            const sessionId = reqStr(existing, "session_id");
            const currentStatus = parseTurnStatus(reqStr(existing, "status"));
            if (!isTerminalTurnStatus(currentStatus)) {
              const { input, endedAt } = deferred;
              const mergedGaps = mergeObservationGaps(
                parseObservationGapsJson(
                  optStr(existing, "observation_gaps_json"),
                ),
                deferred.observationGaps,
              );
              const sessionUpdatedAt = this.#nextSessionUpdatedAtInTx(
                sessionId,
                endedAt,
              );
              this.#db
                .prepare(
                  `UPDATE turns SET
                    status = ?,
                    reply_delivery_status = ?,
                    reply_delivery_detail = ?,
                    observed_harness_version = COALESCE(?, observed_harness_version),
                    observed_provider = COALESCE(?, observed_provider),
                    observed_model = COALESCE(?, observed_model),
                    observed_effort = COALESCE(?, observed_effort),
                    observed_native_session_id = COALESCE(?, observed_native_session_id),
                    target_divergence_json = COALESCE(?, target_divergence_json),
                    error_json = COALESCE(?, error_json),
                    has_transcript_gap = 1,
                    observation_gaps_json = ?,
                    dispatch_state = CASE WHEN dispatch_state IN ('dispatching', 'uncertain') AND ? IN ('completed', 'interrupted', 'failed') THEN 'confirmed' ELSE dispatch_state END,
                    unknown_reason = NULL,
                    unknown_detail = NULL,
                    ended_at = ?
                   WHERE turn_id = ?`,
                )
                .run(
                  input.status,
                  deferred.replyDeliveryStatus,
                  deferred.replyDeliveryDetail ?? null,
                  input.observedTarget?.harnessVersion ?? null,
                  input.observedTarget?.provider ?? null,
                  input.observedTarget?.model ?? null,
                  input.observedTarget?.effort ?? null,
                  input.observedTarget?.nativeSessionId ?? null,
                  input.targetDivergence !== undefined
                    ? JSON.stringify(input.targetDivergence)
                    : null,
                  input.error !== undefined
                    ? JSON.stringify(input.error)
                    : null,
                  mergedGaps !== undefined ? JSON.stringify(mergedGaps) : null,
                  input.status,
                  endedAt,
                  turnId,
                );
              const recoverable =
                input.nativeContextRecoverable === undefined
                  ? undefined
                  : input.nativeContextRecoverable
                    ? 1
                    : 0;
              this.#db
                .prepare(
                  `UPDATE sessions SET
                    observed_harness_version = COALESCE(?, observed_harness_version),
                    observed_provider = COALESCE(?, observed_provider),
                    observed_model = COALESCE(?, observed_model),
                    observed_effort = COALESCE(?, observed_effort),
                    observed_native_session_id = COALESCE(?, observed_native_session_id),
                    native_context_recoverable = COALESCE(?, native_context_recoverable),
                    updated_at = ?
                   WHERE session_id = ?`,
                )
                .run(
                  input.observedTarget?.harnessVersion ?? null,
                  input.observedTarget?.provider ?? null,
                  input.observedTarget?.model ?? null,
                  input.observedTarget?.effort ?? null,
                  input.observedTarget?.nativeSessionId ?? null,
                  recoverable ?? null,
                  sessionUpdatedAt,
                  sessionId,
                );
              this.#insertMilestoneInTx({
                sessionId,
                turnId,
                kind: "turn.status_changed",
                observedAt: endedAt,
                turnStatus: input.status,
                completeness: "missing_gap",
                ...(input.error !== undefined
                  ? { errorCode: input.error.code }
                  : {}),
                summary:
                  input.error !== undefined
                    ? `Turn ${String(reqNum(existing, "turn_seq"))} ${input.status}: ${input.error.message}`
                    : `Turn ${String(reqNum(existing, "turn_seq"))} ${input.status}`,
              });
              this.#enqueueSessionByIdInTx(sessionId, endedAt);
              this.#enqueueTurnByIdInTx(turnId, endedAt);
            }
          }
        }

        for (const gap of this.#pendingDeferredGaps) {
          if (gap.turnId !== undefined) {
            const existingTurnRaw = this.#db
              .prepare(
                "SELECT has_transcript_gap, observation_gaps_json FROM turns WHERE turn_id = ?",
              )
              .get(gap.turnId);
            const existingTurn =
              existingTurnRaw !== undefined
                ? asPlainRow(existingTurnRaw)
                : undefined;
            const prevGaps =
              existingTurn !== undefined
                ? parseObservationGapsJson(
                    optStr(existingTurn, "observation_gaps_json"),
                  )
                : undefined;
            const nextGaps = mergeObservationGaps(
              prevGaps,
              gap.observationGap !== undefined
                ? [gap.observationGap]
                : undefined,
            );
            const res = this.#db
              .prepare(
                "UPDATE turns SET has_transcript_gap = 1, observation_gaps_json = ? WHERE turn_id = ? AND (has_transcript_gap = 0 OR COALESCE(observation_gaps_json, '') != ?)",
              )
              .run(
                nextGaps !== undefined ? JSON.stringify(nextGaps) : null,
                gap.turnId,
                nextGaps !== undefined ? JSON.stringify(nextGaps) : "",
              );
            if (res.changes > 0) {
              this.#enqueueTurnByIdInTx(gap.turnId, gap.observedAt);
            }
          }
          this.#insertTranscriptEntryRowInTx({
            sessionId: gap.sessionId,
            ...(gap.turnId !== undefined ? { turnId: gap.turnId } : {}),
            observedAt: gap.observedAt,
            source: "star",
            kind: "gap",
            role: "gap",
            byteLength: 0,
            completeness: "missing_gap",
            ...(gap.omittedBytes !== undefined
              ? { omittedBytes: gap.omittedBytes }
              : {}),
            summary: gap.summary,
          });
          this.#insertMilestoneInTx({
            sessionId: gap.sessionId,
            ...(gap.turnId !== undefined ? { turnId: gap.turnId } : {}),
            kind: "transcript.gap_detected",
            observedAt: gap.observedAt,
            completeness: "missing_gap",
            summary: gap.summary,
          });
        }

        for (const turnId of this.#deferredOutboxTurnIds) {
          const turnRaw = this.#db
            .prepare("SELECT session_id, ended_at FROM turns WHERE turn_id = ?")
            .get(turnId);
          if (turnRaw !== undefined) {
            const plain = asPlainRow(turnRaw);
            const sessionId = reqStr(plain, "session_id");
            const syncedAt = optStr(plain, "ended_at") ?? nowIso();
            this.#enqueueSessionByIdInTx(sessionId, syncedAt);
            this.#enqueueTurnByIdInTx(turnId, syncedAt);
          }
        }
      });
      this.#pendingDeferredSettlements.clear();
      this.#pendingDeferredGaps.length = 0;
      this.#deferredGapTurnIds.clear();
      this.#deferredOutboxTurnIds.clear();
    } catch (error) {
      if (!isDiskFullError(error)) {
        throw error;
      }
    }
  }

  #insertBlobIfMissing(bytes: Uint8Array, encoding: "utf8" | "binary"): string {
    const hash = sha256Buffer(bytes);
    this.#db
      .prepare(
        "INSERT OR IGNORE INTO transcript_blobs (blob_hash, byte_length, encoding, content) VALUES (?, ?, ?, ?)",
      )
      .run(hash, bytes.byteLength, encoding, bytes);
    return hash;
  }

  #pruneUnreferencedBlobs(candidateHashes: readonly string[]): void {
    const unique = new Set(candidateHashes);
    const stmt = this.#db.prepare(`
      DELETE FROM transcript_blobs
      WHERE blob_hash = ?
        AND NOT EXISTS (SELECT 1 FROM transcript_entries WHERE blob_hash = transcript_blobs.blob_hash)
        AND NOT EXISTS (SELECT 1 FROM transcript_attachments WHERE blob_hash = transcript_blobs.blob_hash)
        AND NOT EXISTS (SELECT 1 FROM turns WHERE prompt_blob_hash = transcript_blobs.blob_hash OR result_blob_hash = transcript_blobs.blob_hash)
        AND NOT EXISTS (SELECT 1 FROM outbox WHERE fact_kind = 'blob' AND fact_id = transcript_blobs.blob_hash)
    `);
    for (const hash of unique) {
      stmt.run(hash);
    }
  }

  #readResultBlobText(
    blobHash: string | undefined,
  ):
    | { readonly kind: "absent" }
    | { readonly kind: "ok"; readonly text: string }
    | { readonly kind: "read_failed"; readonly detail: string } {
    if (blobHash === undefined) {
      return { kind: "absent" };
    }
    try {
      const raw = this.#db
        .prepare("SELECT content FROM transcript_blobs WHERE blob_hash = ?")
        .get(blobHash);
      if (raw === undefined) {
        return { kind: "read_failed", detail: READ_FAILED_REPLY_DETAIL };
      }
      const row = asPlainRow(raw);
      const content = row.content;
      if (!(content instanceof Uint8Array)) {
        return { kind: "read_failed", detail: READ_FAILED_REPLY_DETAIL };
      }
      return { kind: "ok", text: Buffer.from(content).toString("utf8") };
    } catch (error) {
      return {
        kind: "read_failed",
        detail: `${READ_FAILED_REPLY_DETAIL} (${formatDiskErrorReason(error)})`,
      };
    }
  }

  #getDeferredObservationGaps(
    turnId: string,
  ): readonly ObservationGap[] | undefined {
    const gaps: ObservationGap[] = [];
    for (const deferred of this.#pendingDeferredGaps) {
      if (deferred.turnId === turnId && deferred.observationGap !== undefined) {
        gaps.push(deferred.observationGap);
      }
    }
    return gaps.length > 0 ? gaps : undefined;
  }

  #readBlobText(blobHash: string | undefined): string | undefined {
    if (blobHash === undefined) {
      return undefined;
    }
    const raw = this.#db
      .prepare("SELECT content FROM transcript_blobs WHERE blob_hash = ?")
      .get(blobHash);
    if (raw === undefined) {
      return undefined;
    }
    const row = asPlainRow(raw);
    const content = row.content;
    if (!(content instanceof Uint8Array)) {
      return undefined;
    }
    // Decode UTF-8 directly: transcript_blobs is deduplicated by SHA-256 and may
    // have been seeded with encoding='binary' by an earlier attachment entry.
    return Buffer.from(content).toString("utf8");
  }

  #readBlobBytes(blobHash: string | undefined): Uint8Array | undefined {
    if (blobHash === undefined) {
      return undefined;
    }
    const raw = this.#db
      .prepare("SELECT content FROM transcript_blobs WHERE blob_hash = ?")
      .get(blobHash);
    if (raw === undefined) {
      return undefined;
    }
    const row = asPlainRow(raw);
    return row.content instanceof Uint8Array ? row.content : undefined;
  }

  #projectObservedTarget(row: SqlRow): ObservedTarget | undefined {
    const harnessVersion = optStr(row, "observed_harness_version");
    const provider = optStr(row, "observed_provider");
    const model = optStr(row, "observed_model");
    const effort = optStr(row, "observed_effort");
    const nativeSessionId = optStr(row, "observed_native_session_id");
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

  #projectTurnMetadata(row: SqlRow): Omit<Turn, "promptText" | "resultText"> {
    const turnId = reqStr(row, "turn_id");
    const backgroundOfTurnId = optStr(row, "background_of_turn_id");
    const requestedEffort = optStr(row, "requested_effort");
    const observedTarget = this.#projectObservedTarget(row);
    const persistedDivergence = parseJsonWithSchema(
      optStr(row, "target_divergence_json"),
      targetDivergenceSchema,
    );
    const error = parseJsonWithSchema(
      optStr(row, "error_json"),
      turnErrorSchema,
    );
    const endedAt = optStr(row, "ended_at");
    const deferred = this.#pendingDeferredSettlements.get(turnId);
    const mergedObserved =
      deferred?.input.observedTarget !== undefined
        ? {
            ...observedTarget,
            ...deferred.input.observedTarget,
          }
        : observedTarget;
    const effectiveDivergence =
      deferred?.input.targetDivergence ?? persistedDivergence;
    const effectiveError = deferred?.input.error ?? error;
    const effectiveEndedAt = deferred?.endedAt ?? endedAt;
    const originSessionId = optStr(row, "dispatch_origin_session_id");
    const originTurnId = optStr(row, "dispatch_origin_turn_id");
    const dispatchOrigin: DispatchOrigin | undefined =
      originSessionId !== undefined
        ? {
            sessionId: originSessionId,
            ...(originTurnId !== undefined ? { turnId: originTurnId } : {}),
          }
        : undefined;
    const effectiveStatus =
      deferred?.input.status ?? parseTurnStatus(reqStr(row, "status"));
    const daemonVersion = optStr(row, "daemon_version");
    const effectiveHasTranscriptGap =
      reqBool(row, "has_transcript_gap") ||
      this.#deferredGapTurnIds.has(turnId);
    const storedReplyDeliveryRaw = optStr(row, "reply_delivery_status");
    const parsedStoredReplyDelivery =
      storedReplyDeliveryRaw !== undefined
        ? replyDeliveryStatusSchema.parse(storedReplyDeliveryRaw)
        : "pending";
    const resultByteLength =
      typeof row.result_byte_length === "number"
        ? row.result_byte_length
        : undefined;
    const hasReplyBody =
      resultByteLength !== undefined
        ? resultByteLength > 0
        : optStr(row, "result_blob_hash") !== undefined;
    const effectiveReplyDeliveryStatus =
      deferred !== undefined
        ? deferred.replyDeliveryStatus
        : isTerminalTurnStatus(effectiveStatus) &&
            parsedStoredReplyDelivery === "pending"
          ? deriveReplyDeliveryStatus({
              status: effectiveStatus,
              hasReplyBody,
              hasTranscriptGap: effectiveHasTranscriptGap,
              errorCode: effectiveError?.code,
            })
          : parsedStoredReplyDelivery;
    const effectiveReplyDeliveryDetail =
      deferred !== undefined
        ? deferred.replyDeliveryDetail
        : optStr(row, "reply_delivery_detail");
    const effectiveObservationGaps = mergeObservationGaps(
      parseObservationGapsJson(optStr(row, "observation_gaps_json")),
      deferred?.observationGaps,
      this.#getDeferredObservationGaps(turnId),
    );

    return {
      turnId,
      sessionId: reqStr(row, "session_id"),
      turnSeq: reqNum(row, "turn_seq"),
      status: effectiveStatus,
      ...(backgroundOfTurnId !== undefined ? { backgroundOfTurnId } : {}),
      ...(daemonVersion !== undefined ? { daemonVersion } : {}),
      replyDeliveryStatus: effectiveReplyDeliveryStatus,
      ...(effectiveReplyDeliveryDetail !== undefined
        ? { replyDeliveryDetail: effectiveReplyDeliveryDetail }
        : {}),
      requestedTarget: {
        harness: reqStr(row, "requested_harness"),
        model: reqStr(row, "requested_model"),
        ...(requestedEffort !== undefined ? { effort: requestedEffort } : {}),
      },
      effortSelection: parseEffortSelection(reqStr(row, "effort_selection")),
      ...(mergedObserved !== undefined
        ? { observedTarget: mergedObserved }
        : {}),
      ...(effectiveDivergence !== undefined
        ? { targetDivergence: effectiveDivergence }
        : {}),
      ...(dispatchOrigin !== undefined ? { dispatchOrigin } : {}),
      ...(effectiveError !== undefined ? { error: effectiveError } : {}),
      hasTranscriptGap: effectiveHasTranscriptGap,
      ...(effectiveObservationGaps !== undefined
        ? { observationGaps: effectiveObservationGaps }
        : {}),
      startedAt: reqStr(row, "started_at"),
      ...(effectiveEndedAt !== undefined ? { endedAt: effectiveEndedAt } : {}),
    };
  }

  #projectTurn(rawRow: SqlRow): Turn {
    const row = asPlainRow(rawRow);
    const meta = this.#projectTurnMetadata(row);
    const promptText = this.#readBlobText(optStr(row, "prompt_blob_hash"));
    const deferred = this.#pendingDeferredSettlements.get(meta.turnId);
    const resultRead =
      deferred === undefined
        ? this.#readResultBlobText(optStr(row, "result_blob_hash"))
        : ({ kind: "absent" } as const);

    if (resultRead.kind === "read_failed") {
      const readGap: ObservationGap = {
        scope: "reply",
        code: "reply_read_failed",
        message: resultRead.detail,
      };
      const mergedGaps = mergeObservationGaps(meta.observationGaps, [readGap]);
      return {
        ...meta,
        replyDeliveryStatus: "delivery_failed",
        replyDeliveryDetail: resultRead.detail,
        hasTranscriptGap: true,
        ...(mergedGaps !== undefined ? { observationGaps: mergedGaps } : {}),
        ...(promptText !== undefined ? { promptText } : {}),
      };
    }

    return {
      ...meta,
      ...(promptText !== undefined ? { promptText } : {}),
      ...(resultRead.kind === "ok" ? { resultText: resultRead.text } : {}),
    };
  }

  #projectSession(rawRow: SqlRow): AgentSession {
    const row = asPlainRow(rawRow);
    const sessionId = reqStr(row, "session_id");
    const lifecycle = parseLifecycle(reqStr(row, "lifecycle"));
    const latestTurnRow = this.#db
      .prepare(
        "SELECT turn_id, status FROM turns WHERE session_id = ? ORDER BY turn_seq DESC LIMIT 1",
      )
      .get(sessionId);
    const latestPlain =
      latestTurnRow !== undefined ? asPlainRow(latestTurnRow) : undefined;
    const latestTurnId =
      latestPlain !== undefined ? optStr(latestPlain, "turn_id") : undefined;
    const deferredLatest =
      latestTurnId !== undefined
        ? this.#pendingDeferredSettlements.get(latestTurnId)
        : undefined;
    const latestTurnStatusRaw =
      latestPlain !== undefined ? optStr(latestPlain, "status") : undefined;
    const latestTurnStatus =
      deferredLatest?.input.status ??
      (latestTurnStatusRaw !== undefined
        ? parseTurnStatus(latestTurnStatusRaw)
        : undefined);

    const countRow = asPlainRow(
      this.#db
        .prepare("SELECT COUNT(*) AS cnt FROM turns WHERE session_id = ?")
        .get(sessionId),
    );
    const turnCount = reqNum(countRow, "cnt");

    const effort = optStr(row, "effort");
    const observedTarget = this.#projectObservedTarget(row);
    const repoRoot = optStr(row, "repo_root");
    const repoRelativeCwd = optStr(row, "repo_relative_cwd");
    const worktreePath = optStr(row, "worktree_path");
    const baseCommit = optStr(row, "base_commit");
    const workspaceMode = parseWorkspaceMode(reqStr(row, "workspace_mode"));
    const managedWorktreeRowRaw =
      workspaceMode === "worktree"
        ? this.#db
            .prepare(
              "SELECT * FROM managed_worktrees WHERE creator_session_id = ? LIMIT 1",
            )
            .get(sessionId)
        : this.#db
            .prepare(
              `SELECT mw.*
               FROM worktree_users wu
               JOIN managed_worktrees mw ON mw.worktree_id = wu.worktree_id
               WHERE wu.session_id = ?
               LIMIT 1`,
            )
            .get(sessionId);
    const managedWorktree =
      managedWorktreeRowRaw !== undefined
        ? this.#projectManagedWorktree(asPlainRow(managedWorktreeRowRaw))
        : undefined;
    const activeUserSessionIds =
      managedWorktree !== undefined
        ? this.listActiveWorktreeUserSessionIds(managedWorktree.worktreeId)
        : undefined;

    const reclaimedAt = optStr(row, "reclaimed_at");
    const reclaimedCommitHash = optStr(row, "reclaimed_commit_hash");
    const preservedGitRef = optStr(row, "preserved_git_ref");
    const sessionReclamation =
      reclaimedAt !== undefined &&
      reclaimedCommitHash !== undefined &&
      preservedGitRef !== undefined
        ? {
            reclaimedAt,
            commitHash: reclaimedCommitHash,
            preservedGitRef,
          }
        : undefined;
    const keepWorktree =
      workspaceMode === "worktree" && managedWorktree !== undefined
        ? managedWorktree.keepWorktree
        : reqBool(row, "keep_worktree");
    const worktreeRetained =
      workspaceMode === "worktree" && managedWorktree !== undefined
        ? managedWorktree.state !== "reclaimed"
        : reqBool(row, "worktree_retained");
    const worktreeRetainedReason =
      workspaceMode === "worktree" &&
      worktreeRetained &&
      managedWorktree?.retentionReason !== undefined
        ? managedWorktree.retentionReason
        : undefined;
    const worktreeRetainedDetail =
      workspaceMode === "worktree" &&
      worktreeRetained &&
      managedWorktree?.retentionDetail !== undefined
        ? managedWorktree.retentionDetail
        : undefined;
    const reclamation =
      workspaceMode === "worktree" && managedWorktree !== undefined
        ? managedWorktree.reclamation
        : sessionReclamation;
    const archiveHubUrl = optStr(row, "archive_hub_url");
    const allowNestedDispatch = reqBool(row, "allow_nested_dispatch");
    const originSessionId = optStr(row, "dispatch_origin_session_id");
    const originTurnId = optStr(row, "dispatch_origin_turn_id");
    const dispatchOrigin: DispatchOrigin | undefined =
      originSessionId !== undefined
        ? {
            sessionId: originSessionId,
            ...(originTurnId !== undefined ? { turnId: originTurnId } : {}),
          }
        : undefined;
    const closedAt = optStr(row, "closed_at");

    return {
      sessionId,
      nodeId: reqStr(row, "node_id"),
      lifecycle,
      summaryStatus: deriveAgentSessionSummary(lifecycle, latestTurnStatus),
      executionTarget: {
        harness: reqStr(row, "harness"),
        model: reqStr(row, "model"),
        ...(effort !== undefined ? { effort } : {}),
      },
      effortSelection: parseEffortSelection(reqStr(row, "effort_selection")),
      ...(observedTarget !== undefined ? { observedTarget } : {}),
      workspace: {
        mode: workspaceMode,
        requestedCwd: reqStr(row, "requested_cwd"),
        effectiveCwd: reqStr(row, "effective_cwd"),
        ...(repoRoot !== undefined ? { repoRoot } : {}),
        ...(repoRelativeCwd !== undefined ? { repoRelativeCwd } : {}),
        ...(worktreePath !== undefined ? { worktreePath } : {}),
        ...(baseCommit !== undefined ? { baseCommit } : {}),
        keepWorktree,
        worktreeRetained,
        ...(worktreeRetainedReason !== undefined
          ? { worktreeRetainedReason }
          : {}),
        ...(worktreeRetainedDetail !== undefined
          ? { worktreeRetainedDetail }
          : {}),
        ...(managedWorktree !== undefined
          ? {
              creatorSessionId: managedWorktree.creatorSessionId,
              activeUserSessionIds: activeUserSessionIds ?? [],
            }
          : {}),
        ...(reclamation !== undefined ? { reclamation } : {}),
      },
      archiveMode: parseArchiveMode(reqStr(row, "archive_mode")),
      ...(archiveHubUrl !== undefined ? { archiveHubUrl } : {}),
      allowNestedDispatch,
      ...(dispatchOrigin !== undefined ? { dispatchOrigin } : {}),
      nativeContextRecoverable: reqBool(row, "native_context_recoverable"),
      turnCount,
      ...(latestTurnId !== undefined ? { latestTurnId } : {}),
      ...(latestTurnStatus !== undefined ? { latestTurnStatus } : {}),
      createdAt: reqStr(row, "created_at"),
      updatedAt: reqStr(row, "updated_at"),
      ...(closedAt !== undefined ? { closedAt } : {}),
    };
  }

  #insertMilestoneInTx(options: {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly kind: MilestoneKind;
    readonly observedAt: string;
    readonly summary: string;
    readonly byteLength?: number;
    readonly durationMs?: number;
    readonly completeness?: TranscriptCompleteness;
    readonly turnStatus?: TurnStatus;
    readonly toolCallId?: string;
    readonly toolName?: string;
    readonly errorCode?: string;
  }): MilestoneEvent {
    const sessionUpdatedAt = this.#nextSessionUpdatedAtInTx(
      options.sessionId,
      options.observedAt,
    );
    const seqUpdate = asPlainRow(
      this.#db
        .prepare(
          "UPDATE sessions SET milestone_seq_counter = milestone_seq_counter + 1, updated_at = ? WHERE session_id = ? RETURNING milestone_seq_counter",
        )
        .get(sessionUpdatedAt, options.sessionId),
    );
    const sequence = reqNum(seqUpdate, "milestone_seq_counter");
    const milestoneId = makeId("mil");
    const safeSummary =
      options.summary.length > 500
        ? `${options.summary.slice(0, 497)}...`
        : options.summary;

    this.#db
      .prepare(
        `INSERT INTO milestones (
          milestone_id, session_id, sequence, turn_id, kind, observed_at, summary,
          byte_length, duration_ms, completeness, turn_status, tool_call_id, tool_name, error_code
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        milestoneId,
        options.sessionId,
        sequence,
        options.turnId ?? null,
        options.kind,
        options.observedAt,
        safeSummary,
        options.byteLength ?? null,
        options.durationMs ?? null,
        options.completeness ?? null,
        options.turnStatus ?? null,
        options.toolCallId ?? null,
        options.toolName ?? null,
        options.errorCode ?? null,
      );

    const milestone: MilestoneEvent = {
      milestoneId,
      sessionId: options.sessionId,
      sequence,
      ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
      kind: options.kind,
      observedAt: options.observedAt,
      summary: safeSummary,
      ...(options.byteLength !== undefined
        ? { byteLength: options.byteLength }
        : {}),
      ...(options.durationMs !== undefined
        ? { durationMs: options.durationMs }
        : {}),
      ...(options.completeness !== undefined
        ? { completeness: options.completeness }
        : {}),
      ...(options.turnStatus !== undefined
        ? { turnStatus: options.turnStatus }
        : {}),
      ...(options.toolCallId !== undefined
        ? { toolCallId: options.toolCallId }
        : {}),
      ...(options.toolName !== undefined ? { toolName: options.toolName } : {}),
      ...(options.errorCode !== undefined
        ? { errorCode: options.errorCode }
        : {}),
    };
    const targetHubUrl = this.#getSessionHubUrlInTx(options.sessionId);
    if (targetHubUrl !== undefined) {
      this.#enqueueArchiveFactInTx({
        targetHubUrl,
        sessionId: options.sessionId,
        factType: "milestone",
        objectId: milestone.milestoneId,
        observedAt: options.observedAt,
        subject: {
          sessionId: options.sessionId,
          ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
          milestoneId: milestone.milestoneId,
        },
        payload: milestone,
      });
    }
    return milestone;
  }

  #insertTranscriptEntryRowInTx(options: {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly observedAt: string;
    readonly source: "star" | "harness";
    readonly harness?: string;
    readonly harnessVersion?: string;
    readonly kind: TranscriptEntryKind;
    readonly nativeType?: string;
    readonly nativeItemId?: string;
    readonly toolCallId?: string;
    readonly parentToolCallId?: string;
    readonly role: TranscriptEntryRole;
    readonly blobHash?: string;
    readonly contentText?: string;
    readonly hasContentText?: boolean;
    readonly replacesEquivalentEntryIds?: readonly string[];
    readonly byteLength: number;
    readonly completeness: TranscriptCompleteness;
    readonly omittedBytes?: number;
    readonly summary?: string;
    readonly attachmentId?: string;
    readonly nativePayload?: unknown;
    readonly extraFields?: Readonly<Record<string, unknown>>;
  }): string {
    const sessionUpdatedAt = this.#nextSessionUpdatedAtInTx(
      options.sessionId,
      options.observedAt,
    );
    const seqRow = asPlainRow(
      this.#db
        .prepare(
          "UPDATE sessions SET transcript_seq_counter = transcript_seq_counter + 1, updated_at = ? WHERE session_id = ? RETURNING transcript_seq_counter",
        )
        .get(sessionUpdatedAt, options.sessionId),
    );
    const sequence = reqNum(seqRow, "transcript_seq_counter");
    const entryId = makeId("ent");
    const targetHubUrl = this.#getSessionHubUrlInTx(options.sessionId);

    if (targetHubUrl !== undefined && options.blobHash !== undefined) {
      this.#enqueueBlobInTx(
        targetHubUrl,
        options.blobHash,
        options.observedAt,
        options.sessionId,
      );
    }

    this.#db
      .prepare(
        `INSERT INTO transcript_entries (
          entry_id, session_id, sequence, turn_id, observed_at, source, harness,
          harness_version, kind, native_type, native_item_id, tool_call_id,
          parent_tool_call_id, role, blob_hash, replaces_entry_ids_json,
          byte_length, completeness, omitted_bytes, summary, attachment_id,
          native_payload_json, extra_json, has_content_text, outbox_locked, hub_confirmed
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        entryId,
        options.sessionId,
        sequence,
        options.turnId ?? null,
        options.observedAt,
        options.source,
        options.harness ?? null,
        options.harnessVersion ?? null,
        options.kind,
        options.nativeType ?? null,
        options.nativeItemId ?? null,
        options.toolCallId ?? null,
        options.parentToolCallId ?? null,
        options.role,
        options.blobHash ?? null,
        options.replacesEquivalentEntryIds !== undefined
          ? JSON.stringify(options.replacesEquivalentEntryIds)
          : null,
        options.byteLength,
        options.completeness,
        options.omittedBytes ?? null,
        options.summary ?? null,
        options.attachmentId ?? null,
        options.nativePayload !== undefined
          ? JSON.stringify(options.nativePayload)
          : null,
        options.extraFields !== undefined
          ? JSON.stringify(options.extraFields)
          : null,
        options.hasContentText === true ? 1 : 0,
        targetHubUrl !== undefined ? 1 : 0,
      );

    if (targetHubUrl !== undefined) {
      let attachment: TranscriptAttachmentRef | undefined;
      if (options.attachmentId !== undefined) {
        const attRaw = this.#db
          .prepare(
            "SELECT * FROM transcript_attachments WHERE attachment_id = ?",
          )
          .get(options.attachmentId);
        if (attRaw !== undefined) {
          attachment = this.#projectAttachmentRow(asPlainRow(attRaw));
        }
      }
      const sanitizedExtra: Record<string, unknown> = {};
      if (options.extraFields !== undefined) {
        for (const [k, v] of Object.entries(options.extraFields)) {
          if (k !== "__proto__" && k !== "constructor" && v !== undefined) {
            sanitizedExtra[k] = v;
          }
        }
      }
      const outboxRecord: TranscriptRecord = {
        ...sanitizedExtra,
        entryId,
        sessionId: options.sessionId,
        sequence,
        ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
        observedAt: options.observedAt,
        source: options.source,
        ...(options.harness !== undefined ? { harness: options.harness } : {}),
        ...(options.harnessVersion !== undefined
          ? { harnessVersion: options.harnessVersion }
          : {}),
        kind: options.kind,
        ...(options.nativeType !== undefined
          ? { nativeType: options.nativeType }
          : {}),
        ...(options.nativeItemId !== undefined
          ? { nativeItemId: options.nativeItemId }
          : {}),
        ...(options.toolCallId !== undefined
          ? { toolCallId: options.toolCallId }
          : {}),
        ...(options.parentToolCallId !== undefined
          ? { parentToolCallId: options.parentToolCallId }
          : {}),
        role: options.role,
        ...(options.blobHash !== undefined
          ? { contentBlobHash: options.blobHash }
          : {}),
        ...(options.replacesEquivalentEntryIds !== undefined
          ? {
              replacesEquivalentEntryIds: [
                ...options.replacesEquivalentEntryIds,
              ],
            }
          : {}),
        byteLength: options.byteLength,
        completeness: options.completeness,
        ...(options.omittedBytes !== undefined
          ? { omittedBytes: options.omittedBytes }
          : {}),
        ...(options.summary !== undefined ? { summary: options.summary } : {}),
        ...(attachment !== undefined ? { attachment } : {}),
        ...(options.contentText !== undefined
          ? { contentText: options.contentText }
          : {}),
        ...(options.nativePayload !== undefined
          ? { nativePayload: options.nativePayload }
          : {}),
      };
      this.#enqueueArchiveFactInTx({
        targetHubUrl,
        sessionId: options.sessionId,
        factType: "transcript_entry",
        objectId: entryId,
        observedAt: options.observedAt,
        subject: {
          sessionId: options.sessionId,
          ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
          entryId,
        },
        payload: outboxRecord,
      });
    }

    return entryId;
  }

  #lookupIdempotency(
    requestId: string,
    operation: IdempotencyOperation,
    requestHash: string,
    expectedSessionId?: string,
  ):
    | {
        readonly kind: "replay";
        readonly session: AgentSession;
        readonly turn?: Turn;
      }
    | {
        readonly kind: "conflict";
        readonly existingSessionId: string;
        readonly existingTurnId?: string;
      }
    | undefined {
    const existingRaw = this.#db
      .prepare(
        "SELECT operation, request_hash, session_id, turn_id FROM idempotency_requests WHERE request_id = ?",
      )
      .get(requestId);
    if (existingRaw === undefined) {
      return undefined;
    }
    const existing = asPlainRow(existingRaw);
    const existingHash = reqStr(existing, "request_hash");
    const existingOperation = reqStr(existing, "operation");
    const existingSessionId = reqStr(existing, "session_id");
    const existingTurnId = optStr(existing, "turn_id");

    if (
      existingOperation !== operation ||
      existingHash !== requestHash ||
      (expectedSessionId !== undefined &&
        existingSessionId !== expectedSessionId)
    ) {
      return {
        kind: "conflict",
        existingSessionId,
        ...(existingTurnId !== undefined ? { existingTurnId } : {}),
      };
    }

    const sessionRow = this.#db
      .prepare("SELECT * FROM sessions WHERE session_id = ?")
      .get(existingSessionId);
    const turnRow =
      existingTurnId !== undefined
        ? this.#db
            .prepare("SELECT * FROM turns WHERE turn_id = ?")
            .get(existingTurnId)
        : undefined;
    if (
      sessionRow === undefined ||
      (existingTurnId !== undefined && turnRow === undefined)
    ) {
      throw new Error(`Corrupt idempotency state for requestId=${requestId}`);
    }
    return {
      kind: "replay",
      session: this.#projectSession(asPlainRow(sessionRow)),
      ...(turnRow !== undefined
        ? { turn: this.#projectTurn(asPlainRow(turnRow)) }
        : {}),
    };
  }

  allocateSessionId(): string {
    return makeId("ses");
  }

  checkDiskCapacity(): {
    readonly capacityBlocked: boolean;
    readonly availableDiskBytes?: number | undefined;
    readonly requiredDiskBytes: number;
  } {
    this.flushDeferredGapsIfSpaceAvailable();
    const disk = this.#checkAvailableDiskBytes();
    return {
      capacityBlocked: disk.capacityBlocked,
      ...(disk.availableDiskBytes !== undefined
        ? { availableDiskBytes: disk.availableDiskBytes }
        : {}),
      requiredDiskBytes: this.#minFreeDiskBytes,
    };
  }

  lookupCreateIfRecorded(
    requestId: string,
    requestHash: string,
  ):
    | { readonly kind: "replay"; readonly session: AgentSession }
    | {
        readonly kind: "conflict";
        readonly existingSessionId: string;
        readonly existingTurnId?: string;
      }
    | undefined {
    const found = this.#lookupIdempotency(requestId, "create", requestHash);
    if (found === undefined) {
      return undefined;
    }
    if (found.kind === "conflict") {
      return found;
    }
    return { kind: "replay", session: found.session };
  }

  lookupSendIfRecorded(
    sessionId: string,
    requestId: string,
    requestHash: string,
  ):
    | {
        readonly kind: "replay";
        readonly session: AgentSession;
        readonly turn: Turn;
      }
    | {
        readonly kind: "conflict";
        readonly existingSessionId: string;
        readonly existingTurnId?: string;
      }
    | undefined {
    const found = this.#lookupIdempotency(
      requestId,
      "send",
      requestHash,
      sessionId,
    );
    if (found === undefined) {
      return undefined;
    }
    if (found.kind === "conflict") {
      return found;
    }
    if (found.turn === undefined) {
      throw new Error(
        `Corrupt send idempotency state for requestId=${requestId}`,
      );
    }
    return { kind: "replay", session: found.session, turn: found.turn };
  }

  acceptInvokeIfAlreadyRecorded(
    requestId: string,
    requestHash: string,
  ):
    | {
        readonly kind: "replay";
        readonly session: AgentSession;
        readonly turn: Turn;
      }
    | {
        readonly kind: "conflict";
        readonly existingSessionId: string;
        readonly existingTurnId?: string;
      }
    | undefined {
    const found = this.#lookupIdempotency(requestId, "invoke", requestHash);
    if (found === undefined || found.kind === "conflict") {
      return found;
    }
    if (found.turn === undefined) {
      throw new Error(
        `Corrupt invoke idempotency state for requestId=${requestId}`,
      );
    }
    return {
      kind: "replay",
      session: found.session,
      turn: found.turn,
    };
  }

  #insertSessionRowInTx(options: {
    readonly sessionId: string;
    readonly requestedTarget: ExecutionTarget;
    readonly effortSelection: EffortSelection;
    readonly workspace: Workspace;
    readonly inheritedWorktreePath?: string;
    readonly allowNestedDispatch?: boolean;
    readonly dispatchOrigin?: DispatchOriginRecordInput;
    readonly archiveMode: ArchiveMode;
    readonly archiveHubUrl?: string;
    readonly turnSeqCounter: number;
    readonly timestamp: string;
    readonly enqueueOutbox?: boolean;
  }): void {
    const originHubUrl =
      options.dispatchOrigin?.archiveMode === "hub"
        ? canonicalizeOptionalHubUrl(options.dispatchOrigin.archiveHubUrl)
        : undefined;
    this.#db
      .prepare(
        `INSERT INTO sessions (
          session_id, node_id, lifecycle, harness, model, effort, effort_selection,
          workspace_mode, requested_cwd, effective_cwd, repo_root, repo_relative_cwd,
          worktree_path, inherited_worktree_path, base_commit,
          keep_worktree, worktree_retained,
          reclaimed_at, reclaimed_commit_hash, preserved_git_ref,
          archive_mode, archive_hub_url,
          allow_nested_dispatch,
          dispatch_origin_session_id, dispatch_origin_turn_id,
          dispatch_origin_archive_mode, dispatch_origin_archive_hub_url,
          native_context_recoverable,
          turn_seq_counter, transcript_seq_counter, milestone_seq_counter,
          created_at, updated_at
        ) VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 0, ?, ?)`,
      )
      .run(
        options.sessionId,
        this.#nodeId,
        options.requestedTarget.harness,
        options.requestedTarget.model,
        options.requestedTarget.effort ?? null,
        options.effortSelection,
        options.workspace.mode,
        options.workspace.requestedCwd,
        options.workspace.effectiveCwd,
        options.workspace.repoRoot ?? null,
        options.workspace.repoRelativeCwd ?? null,
        options.workspace.worktreePath ?? null,
        options.inheritedWorktreePath ?? null,
        options.workspace.baseCommit ?? null,
        options.workspace.keepWorktree ? 1 : 0,
        options.workspace.worktreeRetained ? 1 : 0,
        options.workspace.reclamation?.reclaimedAt ?? null,
        options.workspace.reclamation?.commitHash ?? null,
        options.workspace.reclamation?.preservedGitRef ?? null,
        options.archiveMode,
        options.archiveHubUrl ?? null,
        options.allowNestedDispatch === true ? 1 : 0,
        options.dispatchOrigin?.sessionId ?? null,
        options.dispatchOrigin?.turnId ?? null,
        options.dispatchOrigin?.archiveMode ?? null,
        originHubUrl ?? null,
        options.turnSeqCounter,
        options.timestamp,
        options.timestamp,
      );
    this.#attachManagedWorktreeInTx(options);
    if (options.enqueueOutbox !== false) {
      this.#enqueueSessionByIdInTx(options.sessionId, options.timestamp);
    }
  }

  #projectManagedWorktree(rawRow: SqlRow): ManagedWorktreeRecord {
    const row = asPlainRow(rawRow);
    const archiveHubUrl = optStr(row, "archive_hub_url");
    const retentionReason = parseWorktreeRetentionReason(
      optStr(row, "retention_reason"),
    );
    const retentionDetail = optStr(row, "retention_detail");
    const reclaimedAt = optStr(row, "reclaimed_at");
    const reclaimedCommitHash = optStr(row, "reclaimed_commit_hash");
    const preservedGitRef = optStr(row, "preserved_git_ref");
    const reclamation =
      reclaimedAt !== undefined &&
      reclaimedCommitHash !== undefined &&
      preservedGitRef !== undefined
        ? {
            reclaimedAt,
            commitHash: reclaimedCommitHash,
            preservedGitRef,
          }
        : undefined;
    return {
      worktreeId: reqStr(row, "worktree_id"),
      worktreePath: reqStr(row, "worktree_path"),
      repoRoot: reqStr(row, "repo_root"),
      baseCommit: reqStr(row, "base_commit"),
      creatorSessionId: reqStr(row, "creator_session_id"),
      archiveMode: parseArchiveMode(reqStr(row, "archive_mode")),
      ...(archiveHubUrl !== undefined ? { archiveHubUrl } : {}),
      keepWorktree: reqBool(row, "keep_worktree"),
      state: parseManagedWorktreeState(reqStr(row, "state")),
      ...(retentionReason !== undefined ? { retentionReason } : {}),
      ...(retentionDetail !== undefined ? { retentionDetail } : {}),
      ...(reclamation !== undefined ? { reclamation } : {}),
      createdAt: reqStr(row, "created_at"),
      updatedAt: reqStr(row, "updated_at"),
    };
  }

  #projectWorktreeUser(rawRow: SqlRow): WorktreeUserRecord {
    const row = asPlainRow(rawRow);
    const releasedAt = optStr(row, "released_at");
    return {
      worktreeId: reqStr(row, "worktree_id"),
      sessionId: reqStr(row, "session_id"),
      role: parseWorktreeUserRole(reqStr(row, "role")),
      attachedAt: reqStr(row, "attached_at"),
      ...(releasedAt !== undefined ? { releasedAt } : {}),
    };
  }

  #attachManagedWorktreeInTx(options: {
    readonly sessionId: string;
    readonly workspace: Workspace;
    readonly inheritedWorktreePath?: string;
    readonly archiveMode: ArchiveMode;
    readonly archiveHubUrl?: string;
    readonly timestamp: string;
  }): void {
    if (
      options.workspace.mode === "worktree" &&
      options.workspace.worktreePath !== undefined
    ) {
      const worktreeId = makeId("wt");
      const canonicalWtPath = canonicalizePath(options.workspace.worktreePath);
      const state: ManagedWorktreeState =
        options.workspace.reclamation !== undefined ||
        !options.workspace.worktreeRetained
          ? "reclaimed"
          : "active";
      this.#db
        .prepare(
          `INSERT INTO managed_worktrees (
            worktree_id, worktree_path, repo_root, base_commit,
            creator_session_id, archive_mode, archive_hub_url,
            keep_worktree, state, retention_reason, retention_detail,
            reclaimed_at, reclaimed_commit_hash, preserved_git_ref,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
        )
        .run(
          worktreeId,
          canonicalWtPath,
          options.workspace.repoRoot ?? options.workspace.requestedCwd,
          options.workspace.baseCommit ?? "",
          options.sessionId,
          options.archiveMode,
          options.archiveHubUrl ?? null,
          options.workspace.keepWorktree ? 1 : 0,
          state,
          options.workspace.reclamation?.reclaimedAt ?? null,
          options.workspace.reclamation?.commitHash ?? null,
          options.workspace.reclamation?.preservedGitRef ?? null,
          options.timestamp,
          options.timestamp,
        );
      this.#db
        .prepare(
          `INSERT INTO worktree_users (
            worktree_id, session_id, role, attached_at, released_at
          ) VALUES (?, ?, 'creator', ?, NULL)`,
        )
        .run(worktreeId, options.sessionId, options.timestamp);
      return;
    }

    if (
      options.workspace.mode === "inherit" &&
      options.inheritedWorktreePath !== undefined
    ) {
      const targetCanonical = canonicalizePath(options.inheritedWorktreePath);
      const existingRaw = this.#db
        .prepare("SELECT * FROM managed_worktrees WHERE worktree_path = ?")
        .get(targetCanonical);
      if (existingRaw === undefined) {
        return;
      }
      const existing = this.#projectManagedWorktree(asPlainRow(existingRaw));
      if (existing.state === "reclaimed") {
        throw new Error(
          `Managed worktree '${targetCanonical}' for session '${existing.creatorSessionId}' has already been reclaimed.`,
        );
      }
      if (existing.state === "retained_final") {
        return;
      }
      this.#db
        .prepare(
          `INSERT INTO worktree_users (
            worktree_id, session_id, role, attached_at, released_at
          ) VALUES (?, ?, 'shared_user', ?, NULL)`,
        )
        .run(existing.worktreeId, options.sessionId, options.timestamp);
    }
  }

  #getManagedWorktreeRowByCreatorInTx(
    creatorSessionId: string,
  ): ManagedWorktreeRecord | undefined {
    const raw = this.#db
      .prepare(
        "SELECT * FROM managed_worktrees WHERE creator_session_id = ? LIMIT 1",
      )
      .get(creatorSessionId);
    return raw === undefined
      ? undefined
      : this.#projectManagedWorktree(asPlainRow(raw));
  }

  #canFinalizeRetainedWorktreeInTx(
    worktreeId: string,
    creatorSessionId: string,
    creatorWillBeClosed: boolean,
  ): boolean {
    if (!creatorWillBeClosed) {
      const creatorRow = this.#db
        .prepare("SELECT lifecycle FROM sessions WHERE session_id = ?")
        .get(creatorSessionId);
      if (
        creatorRow === undefined ||
        reqStr(asPlainRow(creatorRow), "lifecycle") === "open"
      ) {
        return false;
      }
      if (this.getActiveTurnForSession(creatorSessionId) !== undefined) {
        return false;
      }
    }
    return (
      this.listActiveWorktreeUserSessionIds(worktreeId, {
        excludeSessionId: creatorSessionId,
      }).length === 0
    );
  }

  #syncCreatorManagedWorktreeInTx(options: {
    readonly creatorSessionId: string;
    readonly keepWorktree?: boolean;
    readonly worktreeRetained?: boolean;
    readonly retentionReason?: WorktreeRetentionReason | null;
    readonly retentionDetail?: string | null;
    readonly reclamation?: WorktreeReclamationEvidence;
    readonly allowRetainedFinal?: boolean;
    readonly creatorClosed?: boolean;
    readonly observedAt: string;
  }):
    | {
        readonly managedWorktree?: ManagedWorktreeRecord;
        readonly keepWorktree: boolean;
        readonly worktreeRetained: boolean;
        readonly reclaimedAt: string | null;
        readonly reclaimedCommitHash: string | null;
        readonly preservedGitRef: string | null;
        readonly changed: boolean;
      }
    | undefined {
    const mw = this.#getManagedWorktreeRowByCreatorInTx(
      options.creatorSessionId,
    );
    if (mw === undefined) {
      return undefined;
    }
    if (isTerminalManagedWorktreeState(mw.state)) {
      return {
        managedWorktree: mw,
        keepWorktree: mw.keepWorktree,
        worktreeRetained: mw.state === "retained_final",
        reclaimedAt: mw.reclamation?.reclaimedAt ?? null,
        reclaimedCommitHash: mw.reclamation?.commitHash ?? null,
        preservedGitRef: mw.reclamation?.preservedGitRef ?? null,
        changed: false,
      };
    }

    const nextKeepWorktree = mw.keepWorktree || options.keepWorktree === true;
    const nextWorktreeRetained =
      options.worktreeRetained !== undefined ? options.worktreeRetained : true;
    const nextRetentionReason: string | null = nextWorktreeRetained
      ? options.retentionReason === null
        ? null
        : options.retentionReason !== undefined
          ? options.retentionReason
          : mw.retentionReason !== undefined
            ? mw.retentionReason
            : nextKeepWorktree
              ? "explicit_keep"
              : null
      : null;
    const nextState: ManagedWorktreeState = !nextWorktreeRetained
      ? "reclaimed"
      : options.allowRetainedFinal === true &&
          nextKeepWorktree &&
          nextRetentionReason === "explicit_keep" &&
          this.#canFinalizeRetainedWorktreeInTx(
            mw.worktreeId,
            options.creatorSessionId,
            options.creatorClosed === true,
          )
        ? "retained_final"
        : options.retentionReason !== undefined ||
            (nextKeepWorktree && !mw.keepWorktree)
          ? "retained"
          : mw.state;
    const nextRetentionDetail: string | null = nextWorktreeRetained
      ? options.retentionDetail === null
        ? null
        : options.retentionDetail !== undefined
          ? options.retentionDetail
          : (mw.retentionDetail ?? null)
      : null;
    const nextReclaimedAt =
      options.reclamation?.reclaimedAt ?? mw.reclamation?.reclaimedAt ?? null;
    const nextReclaimedCommitHash =
      options.reclamation?.commitHash ?? mw.reclamation?.commitHash ?? null;
    const nextPreservedGitRef =
      options.reclamation?.preservedGitRef ??
      mw.reclamation?.preservedGitRef ??
      null;

    const changed =
      nextKeepWorktree !== mw.keepWorktree ||
      nextState !== mw.state ||
      nextRetentionReason !== (mw.retentionReason ?? null) ||
      nextRetentionDetail !== (mw.retentionDetail ?? null) ||
      nextReclaimedAt !== (mw.reclamation?.reclaimedAt ?? null) ||
      nextReclaimedCommitHash !== (mw.reclamation?.commitHash ?? null) ||
      nextPreservedGitRef !== (mw.reclamation?.preservedGitRef ?? null);

    if (changed) {
      this.#db
        .prepare(
          `UPDATE managed_worktrees SET
            keep_worktree = ?,
            state = ?,
            retention_reason = ?,
            retention_detail = ?,
            reclaimed_at = ?,
            reclaimed_commit_hash = ?,
            preserved_git_ref = ?,
            updated_at = ?
           WHERE worktree_id = ?`,
        )
        .run(
          nextKeepWorktree ? 1 : 0,
          nextState,
          nextRetentionReason,
          nextRetentionDetail,
          nextReclaimedAt,
          nextReclaimedCommitHash,
          nextPreservedGitRef,
          options.observedAt,
          mw.worktreeId,
        );
    }

    const updated = this.#getManagedWorktreeRowByCreatorInTx(
      options.creatorSessionId,
    );
    return {
      ...(updated !== undefined ? { managedWorktree: updated } : {}),
      keepWorktree: nextKeepWorktree,
      worktreeRetained: nextWorktreeRetained,
      reclaimedAt: nextReclaimedAt,
      reclaimedCommitHash: nextReclaimedCommitHash,
      preservedGitRef: nextPreservedGitRef,
      changed,
    };
  }

  #releaseWorktreeUserLeaseInTx(sessionId: string, observedAt: string): void {
    this.#db
      .prepare(
        "UPDATE worktree_users SET released_at = COALESCE(released_at, ?) WHERE session_id = ?",
      )
      .run(observedAt, sessionId);
  }

  #propagateKeepWorktreeFromSharedUserInTx(
    sessionId: string,
    observedAt: string,
  ): void {
    const rowRaw = this.#db
      .prepare(
        `SELECT mw.*
         FROM worktree_users wu
         JOIN managed_worktrees mw ON mw.worktree_id = wu.worktree_id
         WHERE wu.session_id = ? AND wu.role = 'shared_user'
         LIMIT 1`,
      )
      .get(sessionId);
    if (rowRaw === undefined) {
      return;
    }
    const mw = this.#projectManagedWorktree(asPlainRow(rowRaw));
    if (isTerminalManagedWorktreeState(mw.state)) {
      return;
    }
    const activeUserIds = this.listActiveWorktreeUserSessionIds(mw.worktreeId);
    const creatorRowRaw = this.#db
      .prepare("SELECT keep_worktree FROM sessions WHERE session_id = ?")
      .get(mw.creatorSessionId);
    const prevCreatorKeep =
      creatorRowRaw !== undefined
        ? reqBool(asPlainRow(creatorRowRaw), "keep_worktree")
        : mw.keepWorktree;
    // Keep transitional `shared_in_use` whenever any active session (including an
    // open creator) still holds the worktree; only terminal close promotes to `explicit_keep`.
    const nextReason: WorktreeRetentionReason | undefined =
      mw.retentionReason === undefined
        ? activeUserIds.length > 0
          ? "shared_in_use"
          : "explicit_keep"
        : mw.retentionReason;
    const nextRetentionDetail =
      nextReason === "shared_in_use" &&
      activeUserIds.length > 0 &&
      (mw.retentionReason === undefined || !prevCreatorKeep)
        ? `Retained worktree at '${mw.worktreePath}': still in use by active session(s) ${activeUserIds.join(", ")}.${SHARED_IN_USE_KEEP_WORKTREE_SUFFIX}`
        : undefined;

    const synced = this.#syncCreatorManagedWorktreeInTx({
      creatorSessionId: mw.creatorSessionId,
      keepWorktree: true,
      worktreeRetained: true,
      ...(nextReason !== undefined ? { retentionReason: nextReason } : {}),
      ...(nextRetentionDetail !== undefined
        ? { retentionDetail: nextRetentionDetail }
        : {}),
      observedAt,
    });
    if (
      synced !== undefined &&
      !prevCreatorKeep &&
      creatorRowRaw !== undefined
    ) {
      const creatorUpdatedAt = this.#nextSessionUpdatedAtInTx(
        mw.creatorSessionId,
        observedAt,
      );
      this.#db
        .prepare(
          "UPDATE sessions SET keep_worktree = 1, updated_at = ? WHERE session_id = ?",
        )
        .run(creatorUpdatedAt, mw.creatorSessionId);
      this.#enqueueSessionByIdInTx(mw.creatorSessionId, creatorUpdatedAt);
    }
  }

  #insertAcceptedTurnInTx(options: {
    readonly turnId: string;
    readonly sessionId: string;
    readonly turnSeq: number;
    readonly requestedTarget: ExecutionTarget;
    readonly effortSelection: EffortSelection;
    readonly prompt: string;
    readonly dispatchOrigin?: DispatchOriginRecordInput;
    readonly requestId?: string;
    readonly idempotencyOperation?: "invoke" | "send";
    readonly requestHash?: string;
    readonly timestamp: string;
  }): void {
    const promptBytes = Buffer.from(options.prompt, "utf8");
    const promptBlobHash = this.#insertBlobIfMissing(promptBytes, "utf8");
    const originHubUrl =
      options.dispatchOrigin?.archiveMode === "hub"
        ? canonicalizeOptionalHubUrl(options.dispatchOrigin.archiveHubUrl)
        : undefined;

    this.#db
      .prepare(
        `INSERT INTO turns (
          turn_id, session_id, turn_seq, status, daemon_version, reply_delivery_status,
          requested_harness, requested_model,
          requested_effort, effort_selection, prompt_blob_hash, has_transcript_gap,
          owner_daemon_instance_id, dispatch_state,
          dispatch_origin_session_id, dispatch_origin_turn_id,
          dispatch_origin_archive_mode, dispatch_origin_archive_hub_url,
          started_at
        ) VALUES (?, ?, ?, 'running', ?, 'pending', ?, ?, ?, ?, ?, 0, ?, 'dispatching', ?, ?, ?, ?, ?)`,
      )
      .run(
        options.turnId,
        options.sessionId,
        options.turnSeq,
        this.#daemonVersion ?? null,
        options.requestedTarget.harness,
        options.requestedTarget.model,
        options.requestedTarget.effort ?? null,
        options.effortSelection,
        promptBlobHash,
        this.#daemonInstanceId,
        options.dispatchOrigin?.sessionId ?? null,
        options.dispatchOrigin?.turnId ?? null,
        options.dispatchOrigin?.archiveMode ?? null,
        originHubUrl ?? null,
        options.timestamp,
      );

    if (
      options.requestId !== undefined &&
      options.idempotencyOperation !== undefined &&
      options.requestHash !== undefined
    ) {
      this.#db
        .prepare(
          "INSERT INTO idempotency_requests (request_id, operation, request_hash, session_id, turn_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          options.requestId,
          options.idempotencyOperation,
          options.requestHash,
          options.sessionId,
          options.turnId,
          options.timestamp,
        );
    }

    this.#insertTranscriptEntryRowInTx({
      sessionId: options.sessionId,
      turnId: options.turnId,
      observedAt: options.timestamp,
      source: "star",
      kind: "user_prompt",
      role: "standalone",
      blobHash: promptBlobHash,
      hasContentText: true,
      byteLength: promptBytes.byteLength,
      completeness: "complete",
      summary: `User prompt (${String(promptBytes.byteLength)} bytes)`,
    });

    this.#insertMilestoneInTx({
      sessionId: options.sessionId,
      turnId: options.turnId,
      kind: "turn.accepted",
      observedAt: options.timestamp,
      turnStatus: "running",
      summary: `Turn ${String(options.turnSeq)} accepted (${String(promptBytes.byteLength)} prompt bytes)`,
      byteLength: promptBytes.byteLength,
    });

    this.#enqueueSessionByIdInTx(options.sessionId, options.timestamp);
    this.#enqueueTurnByIdInTx(options.turnId, options.timestamp);
  }

  /**
   * Atomically validates idempotency & disk capacity and commits an unstarted
   * session record (`turnCount = 0`, `summaryStatus = created`).
   */
  acceptCreate(input: AcceptCreateInput): AcceptCreateResult {
    return this.#inImmediateTransaction(() => {
      if (input.requestId !== undefined) {
        const existing = this.#lookupIdempotency(
          input.requestId,
          "create",
          input.requestHash,
        );
        if (existing !== undefined) {
          if (existing.kind === "conflict") {
            return existing;
          }
          return {
            kind: "replay",
            session: existing.session,
          };
        }
      }

      const disk = this.#checkAvailableDiskBytes();
      if (disk.capacityBlocked && disk.availableDiskBytes !== undefined) {
        return {
          kind: "insufficient_disk",
          availableDiskBytes: disk.availableDiskBytes,
          requiredDiskBytes: this.#minFreeDiskBytes,
        };
      }

      const canonicalHubUrl =
        input.archiveMode === "hub"
          ? canonicalizeOptionalHubUrl(input.archiveHubUrl)
          : undefined;
      const timestamp = nowIso();
      this.#insertSessionRowInTx({
        sessionId: input.sessionId,
        requestedTarget: input.requestedTarget,
        effortSelection: input.effortSelection,
        workspace: input.workspace,
        ...(input.inheritedWorktreePath !== undefined
          ? { inheritedWorktreePath: input.inheritedWorktreePath }
          : {}),
        ...(input.allowNestedDispatch !== undefined
          ? { allowNestedDispatch: input.allowNestedDispatch }
          : {}),
        ...(input.dispatchOrigin !== undefined
          ? { dispatchOrigin: input.dispatchOrigin }
          : {}),
        archiveMode: input.archiveMode,
        ...(canonicalHubUrl !== undefined
          ? { archiveHubUrl: canonicalHubUrl }
          : {}),
        turnSeqCounter: 0,
        timestamp,
      });

      if (input.requestId !== undefined) {
        this.#db
          .prepare(
            "INSERT INTO idempotency_requests (request_id, operation, request_hash, session_id, turn_id, created_at) VALUES (?, 'create', ?, ?, NULL, ?)",
          )
          .run(input.requestId, input.requestHash, input.sessionId, timestamp);
      }

      this.#insertMilestoneInTx({
        sessionId: input.sessionId,
        kind: "session.created",
        observedAt: timestamp,
        summary: `Session created for ${input.requestedTarget.harness} (${input.requestedTarget.model})`,
      });

      const sessionRow = asPlainRow(
        this.#db
          .prepare("SELECT * FROM sessions WHERE session_id = ?")
          .get(input.sessionId),
      );
      return {
        kind: "accepted",
        session: this.#projectSession(sessionRow),
      };
    });
  }

  /**
   * Atomically validates idempotency, session lifecycle, single-active-turn
   * concurrency, context recoverability, and disk capacity, then appends a new
   * `running` turn using the session's fixed executionTarget.
   */
  acceptSend(input: AcceptSendInput): AcceptSendResult {
    return this.#inImmediateTransaction(() => {
      if (input.requestId !== undefined) {
        const existing = this.#lookupIdempotency(
          input.requestId,
          "send",
          input.requestHash,
          input.sessionId,
        );
        if (existing !== undefined) {
          if (existing.kind === "conflict") {
            return existing;
          }
          if (existing.turn === undefined) {
            throw new Error(
              `Corrupt send idempotency state for requestId=${input.requestId}`,
            );
          }
          return {
            kind: "replay",
            session: existing.session,
            turn: existing.turn,
          };
        }
      }

      const rawSession = this.#db
        .prepare("SELECT * FROM sessions WHERE session_id = ?")
        .get(input.sessionId);
      if (rawSession === undefined) {
        return { kind: "not_found" };
      }
      const sessionPlain = asPlainRow(rawSession);
      const session = this.#projectSession(sessionPlain);

      if (session.lifecycle !== "open") {
        return { kind: "closed", lifecycle: session.lifecycle };
      }

      const activeTurn = this.getActiveTurnForSession(input.sessionId);
      if (activeTurn !== undefined) {
        return {
          kind: "active_turn",
          turnId: activeTurn.turnId,
          status: activeTurn.status,
        };
      }

      const turnSeqCounter = reqNum(sessionPlain, "turn_seq_counter");
      if (
        turnSeqCounter > 0 &&
        (!session.nativeContextRecoverable ||
          session.observedTarget?.nativeSessionId === undefined)
      ) {
        return { kind: "context_unrecoverable" };
      }

      const disk = this.#checkAvailableDiskBytes();
      if (disk.capacityBlocked && disk.availableDiskBytes !== undefined) {
        return {
          kind: "insufficient_disk",
          availableDiskBytes: disk.availableDiskBytes,
          requiredDiskBytes: this.#minFreeDiskBytes,
        };
      }

      const timestamp = nowIso();
      const sessionUpdatedAt = this.#nextSessionUpdatedAtInTx(
        input.sessionId,
        timestamp,
      );
      const nextTurnSeq = turnSeqCounter + 1;
      const turnId = makeId("trn");

      this.#db
        .prepare(
          "UPDATE sessions SET turn_seq_counter = ?, updated_at = ? WHERE session_id = ?",
        )
        .run(nextTurnSeq, sessionUpdatedAt, input.sessionId);

      this.#insertAcceptedTurnInTx({
        turnId,
        sessionId: input.sessionId,
        turnSeq: nextTurnSeq,
        requestedTarget: session.executionTarget,
        effortSelection: session.effortSelection,
        prompt: input.prompt,
        ...(input.dispatchOrigin !== undefined
          ? { dispatchOrigin: input.dispatchOrigin }
          : {}),
        ...(input.requestId !== undefined
          ? { requestId: input.requestId }
          : {}),
        idempotencyOperation: "send",
        requestHash: input.requestHash,
        timestamp,
      });

      const updatedSessionRow = asPlainRow(
        this.#db
          .prepare("SELECT * FROM sessions WHERE session_id = ?")
          .get(input.sessionId),
      );
      const turnRow = asPlainRow(
        this.#db.prepare("SELECT * FROM turns WHERE turn_id = ?").get(turnId),
      );
      return {
        kind: "accepted",
        session: this.#projectSession(updatedSessionRow),
        turn: this.#projectTurn(turnRow),
      };
    });
  }

  /**
   * Atomically validates idempotency & disk capacity and commits session + turn
   * + prompt transcript + initial milestones BEFORE delivering the task to any harness.
   */
  acceptInvoke(input: AcceptInvokeInput): AcceptInvokeResult {
    return this.#inImmediateTransaction(() => {
      if (input.requestId !== undefined) {
        const existing = this.#lookupIdempotency(
          input.requestId,
          "invoke",
          input.requestHash,
        );
        if (existing !== undefined) {
          if (existing.kind === "conflict") {
            return existing;
          }
          if (existing.turn === undefined) {
            throw new Error(
              `Corrupt invoke idempotency state for requestId=${input.requestId}`,
            );
          }
          return {
            kind: "replay",
            session: existing.session,
            turn: existing.turn,
          };
        }
      }

      const disk = this.#checkAvailableDiskBytes();
      if (disk.capacityBlocked && disk.availableDiskBytes !== undefined) {
        return {
          kind: "insufficient_disk",
          availableDiskBytes: disk.availableDiskBytes,
          requiredDiskBytes: this.#minFreeDiskBytes,
        };
      }

      const canonicalHubUrl =
        input.archiveMode === "hub"
          ? canonicalizeOptionalHubUrl(input.archiveHubUrl)
          : undefined;
      const timestamp = nowIso();
      const sessionId = input.sessionId ?? makeId("ses");
      const turnId = makeId("trn");

      this.#insertSessionRowInTx({
        sessionId,
        requestedTarget: input.requestedTarget,
        effortSelection: input.effortSelection,
        workspace: input.workspace,
        ...(input.inheritedWorktreePath !== undefined
          ? { inheritedWorktreePath: input.inheritedWorktreePath }
          : {}),
        ...(input.allowNestedDispatch !== undefined
          ? { allowNestedDispatch: input.allowNestedDispatch }
          : {}),
        ...(input.dispatchOrigin !== undefined
          ? { dispatchOrigin: input.dispatchOrigin }
          : {}),
        archiveMode: input.archiveMode,
        ...(canonicalHubUrl !== undefined
          ? { archiveHubUrl: canonicalHubUrl }
          : {}),
        turnSeqCounter: 1,
        timestamp,
        enqueueOutbox: false,
      });

      this.#insertMilestoneInTx({
        sessionId,
        kind: "session.created",
        observedAt: timestamp,
        summary: `Session created for ${input.requestedTarget.harness} (${input.requestedTarget.model})`,
      });

      this.#insertAcceptedTurnInTx({
        turnId,
        sessionId,
        turnSeq: 1,
        requestedTarget: input.requestedTarget,
        effortSelection: input.effortSelection,
        prompt: input.prompt,
        ...(input.dispatchOrigin !== undefined
          ? { dispatchOrigin: input.dispatchOrigin }
          : {}),
        ...(input.requestId !== undefined
          ? { requestId: input.requestId }
          : {}),
        idempotencyOperation: "invoke",
        requestHash: input.requestHash,
        timestamp,
      });

      const sessionRow = asPlainRow(
        this.#db
          .prepare("SELECT * FROM sessions WHERE session_id = ?")
          .get(sessionId),
      );
      const turnRow = asPlainRow(
        this.#db.prepare("SELECT * FROM turns WHERE turn_id = ?").get(turnId),
      );
      return {
        kind: "accepted",
        session: this.#projectSession(sessionRow),
        turn: this.#projectTurn(turnRow),
      };
    });
  }

  attachTurnWorkerProcess(
    turnId: string,
    pid: number,
    pgid: number | undefined,
    options?: {
      readonly startedAt?: string;
      readonly startTicks?: number;
      readonly skipStartTicksLookup?: boolean;
    },
  ): void {
    const startedAt = options?.startedAt ?? nowIso();
    const startTicks =
      options?.skipStartTicksLookup === true
        ? undefined
        : (options?.startTicks ?? readLinuxProcessStartTicks(pid));
    this.#db
      .prepare(
        `UPDATE turns SET
          worker_pid = ?,
          worker_pgid = ?,
          worker_started_at = ?,
          worker_start_ticks = ?
         WHERE turn_id = ?`,
      )
      .run(pid, pgid ?? null, startedAt, startTicks ?? null, turnId);
  }

  markTurnDispatchConfirmed(turnId: string, nativeTurnId?: string): void {
    this.#db
      .prepare(
        `UPDATE turns SET
          dispatch_state = CASE WHEN dispatch_state IN ('dispatching', 'uncertain') THEN 'confirmed' ELSE dispatch_state END,
          native_turn_id = COALESCE(?, native_turn_id)
         WHERE turn_id = ?`,
      )
      .run(nativeTurnId ?? null, turnId);
  }

  /**
   * Transitions an active (`running` or `stopping`) turn to `unknown` when
   * dispatch acknowledgement times out or live harness observation is lost,
   * preserving `dispatch_state = 'uncertain'` if dispatch was not yet confirmed
   * and avoiding duplicate gaps/milestones on repeated calls.
   */
  #recordHistoryGapsInTx(options: {
    readonly savepointName: string;
    readonly sessionId: string;
    readonly turnId: string;
    readonly observedAt: string;
    readonly historyGaps: readonly ObservationGap[];
  }): void {
    if (options.historyGaps.length === 0) {
      return;
    }
    this.#db.exec(`SAVEPOINT ${options.savepointName}`);
    try {
      const existingRaw = this.#db
        .prepare("SELECT observation_gaps_json FROM turns WHERE turn_id = ?")
        .get(options.turnId);
      const prevGaps =
        existingRaw !== undefined
          ? parseObservationGapsJson(
              optStr(asPlainRow(existingRaw), "observation_gaps_json"),
            )
          : undefined;
      const nextGaps = mergeObservationGaps(prevGaps, options.historyGaps);
      this.#db
        .prepare(
          "UPDATE turns SET has_transcript_gap = 1, observation_gaps_json = ? WHERE turn_id = ?",
        )
        .run(
          nextGaps !== undefined ? JSON.stringify(nextGaps) : null,
          options.turnId,
        );
      this.#db.exec(`RELEASE ${options.savepointName}`);
    } catch (gapErr) {
      if (!isDiskFullError(gapErr) || !this.#db.isTransaction) {
        throw gapErr;
      }
      this.#db.exec(`ROLLBACK TO ${options.savepointName}`);
      this.#db.exec(`RELEASE ${options.savepointName}`);
      for (const gap of options.historyGaps) {
        this.#pendingDeferredGaps.push({
          sessionId: options.sessionId,
          turnId: options.turnId,
          observedAt: options.observedAt,
          summary: gap.message,
          observationGap: gap,
        });
      }
      this.#deferredGapTurnIds.add(options.turnId);
    }
  }

  markTurnDispatchUncertain(options: {
    readonly turnId: string;
    readonly unknownReason: TurnUnknownReason;
    readonly unknownDetail: string;
    readonly observedAt?: string;
  }): ReverifyTurnResult | undefined {
    const observedAt = options.observedAt ?? nowIso();
    return this.#inImmediateTransaction(() => {
      const raw = this.#db
        .prepare("SELECT * FROM turns WHERE turn_id = ?")
        .get(options.turnId);
      if (raw === undefined) {
        return undefined;
      }
      const existing = asPlainRow(raw);
      const sessionId = reqStr(existing, "session_id");
      const turnSeq = reqNum(existing, "turn_seq");
      const currentStatus = parseTurnStatus(reqStr(existing, "status"));

      if (isTerminalTurnStatus(currentStatus)) {
        const sessionRow = asPlainRow(
          this.#db
            .prepare("SELECT * FROM sessions WHERE session_id = ?")
            .get(sessionId),
        );
        return {
          turn: this.#projectTurn(existing),
          session: this.#projectSession(sessionRow),
          changed: false,
        };
      }

      if (currentStatus === "unknown") {
        if (
          optStr(existing, "unknown_reason") !== options.unknownReason ||
          optStr(existing, "unknown_detail") !== options.unknownDetail
        ) {
          this.#db
            .prepare(
              `UPDATE turns SET
                unknown_reason = ?,
                unknown_detail = ?
               WHERE turn_id = ?`,
            )
            .run(options.unknownReason, options.unknownDetail, options.turnId);
        }
        const reloadedTurn = asPlainRow(
          this.#db
            .prepare("SELECT * FROM turns WHERE turn_id = ?")
            .get(options.turnId),
        );
        const sessionRow = asPlainRow(
          this.#db
            .prepare("SELECT * FROM sessions WHERE session_id = ?")
            .get(sessionId),
        );
        return {
          turn: this.#projectTurn(reloadedTurn),
          session: this.#projectSession(sessionRow),
          changed: false,
        };
      }

      this.#db
        .prepare(
          `UPDATE turns SET
            status = 'unknown',
            has_transcript_gap = 1,
            dispatch_state = CASE WHEN dispatch_state = 'dispatching' THEN 'uncertain' ELSE dispatch_state END,
            unknown_reason = ?,
            unknown_detail = ?
           WHERE turn_id = ?`,
        )
        .run(options.unknownReason, options.unknownDetail, options.turnId);

      if (!this.#hasGapEntryForTurnInTx(options.turnId)) {
        this.#db.exec("SAVEPOINT sp_uncertain_gap");
        try {
          this.#insertTranscriptEntryRowInTx({
            sessionId,
            turnId: options.turnId,
            observedAt,
            source: "star",
            kind: "gap",
            role: "gap",
            byteLength: 0,
            completeness: "missing_gap",
            summary: `Turn execution state became unknown (${options.unknownReason}): ${options.unknownDetail}`,
          });
          this.#db.exec("RELEASE sp_uncertain_gap");
        } catch (gapErr) {
          if (!isDiskFullError(gapErr) || !this.#db.isTransaction) {
            throw gapErr;
          }
          this.#db.exec("ROLLBACK TO sp_uncertain_gap");
          this.#db.exec("RELEASE sp_uncertain_gap");
          this.#deferredGapTurnIds.add(options.turnId);
        }
      }

      const historyGaps: ObservationGap[] = [];
      let milestone: MilestoneEvent | undefined;
      this.#db.exec("SAVEPOINT sp_uncertain_milestone");
      try {
        milestone = this.#insertMilestoneInTx({
          sessionId,
          turnId: options.turnId,
          kind: "turn.status_changed",
          observedAt,
          turnStatus: "unknown",
          completeness: "missing_gap",
          summary: `Turn ${String(turnSeq)} transitioned to unknown (${options.unknownReason}): ${options.unknownDetail}`,
        });
        this.#db.exec("RELEASE sp_uncertain_milestone");
      } catch (milestoneErr) {
        if (!isDiskFullError(milestoneErr) || !this.#db.isTransaction) {
          throw milestoneErr;
        }
        this.#db.exec("ROLLBACK TO sp_uncertain_milestone");
        this.#db.exec("RELEASE sp_uncertain_milestone");
        historyGaps.push({
          scope: "history",
          code: "milestone_write_failed",
          message: `Turn ${String(turnSeq)} unknown status milestone could not be saved due to a disk write failure (${formatDiskErrorReason(milestoneErr)}).`,
        });
      }

      this.#db.exec("SAVEPOINT sp_uncertain_outbox");
      try {
        this.#enqueueSessionByIdInTx(sessionId, observedAt);
        this.#enqueueTurnByIdInTx(options.turnId, observedAt);
        this.#db.exec("RELEASE sp_uncertain_outbox");
      } catch (outboxErr) {
        if (!isDiskFullError(outboxErr) || !this.#db.isTransaction) {
          throw outboxErr;
        }
        this.#db.exec("ROLLBACK TO sp_uncertain_outbox");
        this.#db.exec("RELEASE sp_uncertain_outbox");
        this.#deferredOutboxTurnIds.add(options.turnId);
        historyGaps.push({
          scope: "history",
          code: "outbox_enqueue_deferred",
          message: `Turn ${String(turnSeq)} archive outbox enqueue deferred due to a disk write failure (${formatDiskErrorReason(outboxErr)}).`,
        });
      }

      this.#recordHistoryGapsInTx({
        savepointName: "sp_uncertain_history_gaps",
        sessionId,
        turnId: options.turnId,
        observedAt,
        historyGaps,
      });

      const reloadedTurn = asPlainRow(
        this.#db
          .prepare("SELECT * FROM turns WHERE turn_id = ?")
          .get(options.turnId),
      );
      const reloadedSession = asPlainRow(
        this.#db
          .prepare("SELECT * FROM sessions WHERE session_id = ?")
          .get(sessionId),
      );
      return {
        turn: this.#projectTurn(reloadedTurn),
        session: this.#projectSession(reloadedSession),
        changed: true,
        ...(milestone !== undefined ? { milestone } : {}),
      };
    });
  }

  /**
   * Incrementally persists harness-observed target details while the turn is
   * still active so a mid-turn crash to `lost` preserves `harnessVersion` and
   * `nativeSessionId`.
   */
  updateObservedTarget(
    sessionId: string,
    turnId: string,
    observedTarget: ObservedTarget,
    targetDivergence?: TargetDivergence,
  ): void {
    this.#inImmediateTransaction(() => {
      const updatedAt = nowIso();
      const result = this.#db
        .prepare(
          `UPDATE turns SET
            observed_harness_version = COALESCE(?, observed_harness_version),
            observed_provider = COALESCE(?, observed_provider),
            observed_model = COALESCE(?, observed_model),
            observed_effort = COALESCE(?, observed_effort),
            observed_native_session_id = COALESCE(?, observed_native_session_id),
            target_divergence_json = COALESCE(?, target_divergence_json)
           WHERE turn_id = ? AND status IN ('running', 'stopping', 'unknown')`,
        )
        .run(
          observedTarget.harnessVersion ?? null,
          observedTarget.provider ?? null,
          observedTarget.model ?? null,
          observedTarget.effort ?? null,
          observedTarget.nativeSessionId ?? null,
          targetDivergence !== undefined
            ? JSON.stringify(targetDivergence)
            : null,
          turnId,
        );
      if (result.changes === 0) {
        return;
      }

      const sessionUpdatedAt = this.#nextSessionUpdatedAtInTx(
        sessionId,
        updatedAt,
      );
      this.#db
        .prepare(
          `UPDATE sessions SET
            observed_harness_version = COALESCE(?, observed_harness_version),
            observed_provider = COALESCE(?, observed_provider),
            observed_model = COALESCE(?, observed_model),
            observed_effort = COALESCE(?, observed_effort),
            observed_native_session_id = COALESCE(?, observed_native_session_id),
            updated_at = ?
           WHERE session_id = ?`,
        )
        .run(
          observedTarget.harnessVersion ?? null,
          observedTarget.provider ?? null,
          observedTarget.model ?? null,
          observedTarget.effort ?? null,
          observedTarget.nativeSessionId ?? null,
          sessionUpdatedAt,
          sessionId,
        );
      this.#enqueueSessionByIdInTx(sessionId, sessionUpdatedAt);
      this.#enqueueTurnByIdInTx(turnId, updatedAt);
    });
  }

  appendMilestone(options: {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly kind: MilestoneKind;
    readonly observedAt?: string;
    readonly summary: string;
    readonly byteLength?: number;
    readonly durationMs?: number;
    readonly completeness?: TranscriptCompleteness;
    readonly turnStatus?: TurnStatus;
    readonly toolCallId?: string;
    readonly toolName?: string;
    readonly errorCode?: string;
  }): MilestoneEvent {
    return this.#inImmediateTransaction(() =>
      this.#insertMilestoneInTx({
        ...options,
        observedAt: options.observedAt ?? nowIso(),
      }),
    );
  }

  appendTranscriptEntry(input: AppendTranscriptEntryInput): {
    readonly entryId: string;
    readonly attachmentId?: string;
    readonly collapsed: boolean;
    readonly degradedToGap: boolean;
  } {
    const observedAt = input.observedAt ?? nowIso();
    const estimatedBytes = this.#estimateEntryPayloadBytes(input);
    const shouldDegradeForCapacity =
      input.kind !== "gap" &&
      (estimatedBytes > 0 || input.attachment !== undefined) &&
      this.#checkAvailableDiskBytes(estimatedBytes).capacityBlocked;

    if (shouldDegradeForCapacity) {
      const gapEntryId = this.#recordCapacityGapOrDefer({
        sessionId: input.sessionId,
        ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
        observedAt,
        ...(estimatedBytes > 0 ? { omittedBytes: estimatedBytes } : {}),
        summary: `Transcript ${input.kind} omitted (${String(estimatedBytes)} bytes) due to insufficient disk space.`,
      });
      return {
        entryId: gapEntryId,
        collapsed: false,
        degradedToGap: true,
      };
    }

    try {
      return this.#inImmediateTransaction(() => {
        let attachmentBlobHash: string | undefined;
        let attachmentByteLength = 0;
        if (
          input.attachment !== undefined &&
          input.attachment.delivery === "inline_bytes" &&
          input.attachment.bytes !== undefined
        ) {
          attachmentBlobHash = this.#insertBlobIfMissing(
            input.attachment.bytes,
            "binary",
          );
          attachmentByteLength = input.attachment.bytes.byteLength;
        }

        let blobHash: string | undefined;
        let byteLength = attachmentByteLength;
        let hasContentText = false;
        if (
          input.attachment === undefined &&
          input.contentBytes !== undefined
        ) {
          blobHash = this.#insertBlobIfMissing(input.contentBytes, "binary");
          byteLength = input.contentBytes.byteLength;
        } else if (input.contentText !== undefined) {
          const buf = Buffer.from(input.contentText, "utf8");
          blobHash = this.#insertBlobIfMissing(buf, "utf8");
          hasContentText = true;
          if (input.attachment === undefined || attachmentByteLength === 0) {
            byteLength = buf.byteLength;
          }
        }

        let attachmentId: string | undefined;
        const targetHubUrl = this.#getSessionHubUrlInTx(input.sessionId);
        if (targetHubUrl !== undefined && attachmentBlobHash !== undefined) {
          this.#enqueueBlobInTx(
            targetHubUrl,
            attachmentBlobHash,
            observedAt,
            input.sessionId,
          );
        }

        if (input.attachment !== undefined) {
          attachmentId = input.attachment.attachmentId ?? makeId("att");
          const attSha256 =
            input.attachment.delivery === "inline_bytes" &&
            input.attachment.bytes !== undefined
              ? sha256Buffer(input.attachment.bytes)
              : undefined;
          const relativeExportPath =
            input.attachment.relativeExportPath ??
            (input.attachment.delivery === "inline_bytes"
              ? buildSafeAttachmentExportPath(
                  attachmentId,
                  input.attachment.originalName,
                )
              : undefined);
          this.#db
            .prepare(
              `INSERT INTO transcript_attachments (
                attachment_id, session_id, turn_id, delivery, media_type, original_name,
                byte_length, sha256, relative_export_path, blob_hash, external_uri, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              attachmentId,
              input.sessionId,
              input.turnId ?? null,
              input.attachment.delivery,
              input.attachment.mediaType ?? null,
              input.attachment.originalName ?? null,
              input.attachment.delivery === "inline_bytes"
                ? attachmentByteLength
                : null,
              attSha256 ?? null,
              relativeExportPath ?? null,
              attachmentBlobHash ?? null,
              input.attachment.externalUri ?? null,
              observedAt,
            );
          if (targetHubUrl !== undefined) {
            this.#enqueueAttachmentByIdInTx(
              targetHubUrl,
              attachmentId,
              observedAt,
            );
          }
        }

        if (
          input.kind === "gap" ||
          input.role === "gap" ||
          input.completeness === "missing_gap"
        ) {
          if (input.turnId !== undefined) {
            this.#db
              .prepare(
                "UPDATE turns SET has_transcript_gap = 1 WHERE turn_id = ?",
              )
              .run(input.turnId);
            this.#enqueueTurnByIdInTx(input.turnId, observedAt);
          }
        }

        let replacesEquivalentEntryIds: readonly string[] | undefined;
        let mergedExtraFields: Readonly<Record<string, unknown>> | undefined =
          input.extraFields;
        let collapsed = false;
        const removedBlobHashes: string[] = [];

        if (
          input.role === "final" &&
          input.nativeItemId !== undefined &&
          input.turnId !== undefined &&
          input.harness !== undefined &&
          blobHash !== undefined
        ) {
          const groupRows = this.#db
            .prepare(
              `SELECT entry_id, sequence, observed_at, role, blob_hash, byte_length, outbox_locked, hub_confirmed
               FROM transcript_entries
               WHERE session_id = ? AND turn_id = ? AND harness = ? AND native_item_id = ? AND kind = ?
               ORDER BY sequence ASC`,
            )
            .all(
              input.sessionId,
              input.turnId,
              input.harness,
              input.nativeItemId,
              input.kind,
            )
            .map(asPlainRow);

          const trailingDeltas: SqlRow[] = [];
          for (let idx = groupRows.length - 1; idx >= 0; idx -= 1) {
            const row = groupRows[idx]!;
            if (reqStr(row, "role") !== "delta") {
              break;
            }
            trailingDeltas.unshift(row);
          }

          if (trailingDeltas.length > 0) {
            const deltaChunks: Uint8Array[] = [];
            const deltaCandidates = trailingDeltas.map((row) => {
              const deltaHash = optStr(row, "blob_hash");
              const chunkBytes = this.#readBlobBytes(deltaHash);
              if (chunkBytes !== undefined) {
                deltaChunks.push(chunkBytes);
              }
              return {
                entryId: reqStr(row, "entry_id"),
                sequence: reqNum(row, "sequence"),
                observedAt: reqStr(row, "observed_at"),
                contentBlobHash: deltaHash ?? "",
                lockedInOutboxOrHub:
                  reqBool(row, "outbox_locked") ||
                  reqBool(row, "hub_confirmed"),
                byteLength: reqNum(row, "byte_length"),
              };
            });

            const combinedDeltasBlobHash =
              deltaChunks.length === trailingDeltas.length
                ? sha256Buffer(Buffer.concat(deltaChunks))
                : undefined;

            const plan = planTranscriptFinalFold({
              nativeItemId: input.nativeItemId,
              finalBlobHash: blobHash,
              combinedDeltasBlobHash,
              deltas: deltaCandidates,
            });

            if (plan.action === "collapse_into_final") {
              const deleteStmt = this.#db.prepare(
                "DELETE FROM transcript_entries WHERE entry_id = ?",
              );
              for (const row of trailingDeltas) {
                deleteStmt.run(reqStr(row, "entry_id"));
                const oldHash = optStr(row, "blob_hash");
                if (oldHash !== undefined) {
                  removedBlobHashes.push(oldHash);
                }
              }
              mergedExtraFields = {
                ...input.extraFields,
                starFoldMetadata: plan.metadata,
              };
              collapsed = true;
            } else if (plan.action === "append_referencing_deltas") {
              replacesEquivalentEntryIds = plan.replacesEquivalentEntryIds;
              mergedExtraFields = {
                ...input.extraFields,
                starFoldMetadata: plan.metadata,
              };
            }
          }
        }

        const entryId = this.#insertTranscriptEntryRowInTx({
          sessionId: input.sessionId,
          ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
          observedAt,
          source: input.source,
          ...(input.harness !== undefined ? { harness: input.harness } : {}),
          ...(input.harnessVersion !== undefined
            ? { harnessVersion: input.harnessVersion }
            : {}),
          kind: input.kind,
          ...(input.nativeType !== undefined
            ? { nativeType: input.nativeType }
            : {}),
          ...(input.nativeItemId !== undefined
            ? { nativeItemId: input.nativeItemId }
            : {}),
          ...(input.toolCallId !== undefined
            ? { toolCallId: input.toolCallId }
            : {}),
          ...(input.parentToolCallId !== undefined
            ? { parentToolCallId: input.parentToolCallId }
            : {}),
          role: input.role,
          ...(blobHash !== undefined ? { blobHash } : {}),
          ...(hasContentText ? { hasContentText: true } : {}),
          ...(input.attachment !== undefined && input.contentText !== undefined
            ? { contentText: input.contentText }
            : {}),
          ...(replacesEquivalentEntryIds !== undefined
            ? { replacesEquivalentEntryIds }
            : {}),
          byteLength,
          completeness: input.completeness,
          ...(input.omittedBytes !== undefined
            ? { omittedBytes: input.omittedBytes }
            : {}),
          ...(input.summary !== undefined ? { summary: input.summary } : {}),
          ...(attachmentId !== undefined ? { attachmentId } : {}),
          ...(input.nativePayload !== undefined
            ? { nativePayload: input.nativePayload }
            : {}),
          ...(mergedExtraFields !== undefined
            ? { extraFields: mergedExtraFields }
            : {}),
        });

        // Prune folded delta blobs only after inserting the final row that may share the hash.
        if (removedBlobHashes.length > 0) {
          this.#pruneUnreferencedBlobs(removedBlobHashes);
        }

        return {
          entryId,
          ...(attachmentId !== undefined ? { attachmentId } : {}),
          collapsed,
          degradedToGap: false,
        };
      });
    } catch (error) {
      if (!isDiskFullError(error)) {
        throw error;
      }
      const gapEntryId = this.#recordCapacityGapOrDefer({
        sessionId: input.sessionId,
        ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
        observedAt,
        ...(estimatedBytes > 0 ? { omittedBytes: estimatedBytes } : {}),
        summary: `Transcript ${input.kind} omitted after disk write failure.`,
      });
      return {
        entryId: gapEntryId,
        collapsed: false,
        degradedToGap: true,
      };
    }
  }

  #estimateEntryPayloadBytes(input: AppendTranscriptEntryInput): number {
    let bytes = 0;
    if (
      input.attachment?.delivery === "inline_bytes" &&
      input.attachment.bytes !== undefined
    ) {
      bytes += input.attachment.bytes.byteLength;
    }
    if (input.attachment === undefined && input.contentBytes !== undefined) {
      bytes += input.contentBytes.byteLength;
    } else if (input.contentText !== undefined) {
      bytes += Buffer.byteLength(input.contentText, "utf8");
    }
    return bytes;
  }

  #recordCapacityGapOrDefer(options: {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly observedAt: string;
    readonly omittedBytes?: number;
    readonly summary: string;
    readonly observationGap?: ObservationGap;
  }): string {
    const gap: ObservationGap = options.observationGap ?? {
      scope: "transcript",
      code: "transcript_capacity_gap",
      message: options.summary,
      ...(options.omittedBytes !== undefined && options.omittedBytes > 0
        ? { omittedBytes: options.omittedBytes }
        : {}),
    };
    try {
      return this.#inImmediateTransaction(() => {
        if (options.turnId !== undefined) {
          const existingRaw = this.#db
            .prepare(
              "SELECT observation_gaps_json FROM turns WHERE turn_id = ?",
            )
            .get(options.turnId);
          const prevGaps =
            existingRaw !== undefined
              ? parseObservationGapsJson(
                  optStr(asPlainRow(existingRaw), "observation_gaps_json"),
                )
              : undefined;
          const nextGaps = mergeObservationGaps(prevGaps, [gap]);
          this.#db
            .prepare(
              "UPDATE turns SET has_transcript_gap = 1, observation_gaps_json = ? WHERE turn_id = ?",
            )
            .run(
              nextGaps !== undefined ? JSON.stringify(nextGaps) : null,
              options.turnId,
            );
          this.#enqueueTurnByIdInTx(options.turnId, options.observedAt);
        }
        return this.#insertTranscriptEntryRowInTx({
          sessionId: options.sessionId,
          ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
          observedAt: options.observedAt,
          source: "star",
          kind: "gap",
          role: "gap",
          byteLength: 0,
          completeness: "missing_gap",
          ...(options.omittedBytes !== undefined && options.omittedBytes > 0
            ? { omittedBytes: options.omittedBytes }
            : {}),
          summary: options.summary,
        });
      });
    } catch (error) {
      if (!isDiskFullError(error)) {
        throw error;
      }
      this.#pendingDeferredGaps.push({
        ...options,
        observationGap: gap,
      });
      if (options.turnId !== undefined) {
        this.#deferredGapTurnIds.add(options.turnId);
      }
      return makeId("gap");
    }
  }

  upsertToolCall(input: UpsertToolCallInput): ToolCall {
    return this.#inImmediateTransaction(() => {
      const existingRaw = this.#db
        .prepare(
          "SELECT * FROM tool_calls WHERE session_id = ? AND tool_call_id = ?",
        )
        .get(input.sessionId, input.toolCallId);
      const existing =
        existingRaw !== undefined
          ? this.#projectToolCall(asPlainRow(existingRaw))
          : undefined;
      const startedAt =
        existing !== undefined
          ? existing.startedAt
          : (input.startedAt ?? nowIso());

      if (existing === undefined) {
        this.#db
          .prepare(
            `INSERT INTO tool_calls (
              session_id, tool_call_id, turn_id, parent_tool_call_id, tool_name,
              status, started_at, started_at_ms, ended_at, duration_ms, input_entry_id, output_entry_id, completeness
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.sessionId,
            input.toolCallId,
            input.turnId,
            input.parentToolCallId ?? null,
            input.toolName,
            input.status,
            startedAt,
            toEpochMs(startedAt),
            input.endedAt ?? null,
            input.durationMs ?? null,
            input.inputEntryId ?? null,
            input.outputEntryId ?? null,
            input.completeness,
          );
      } else if (isTerminalToolCallStatus(existing.status)) {
        // Preserve settled terminal status/metadata; only fill missing nullable links monotonically.
        const fillsMissing =
          (input.parentToolCallId !== undefined &&
            existing.parentToolCallId === undefined) ||
          (input.inputEntryId !== undefined &&
            existing.inputEntryId === undefined) ||
          (input.outputEntryId !== undefined &&
            existing.outputEntryId === undefined);
        if (!fillsMissing) {
          return existing;
        }
        this.#db
          .prepare(
            `UPDATE tool_calls SET
              parent_tool_call_id = COALESCE(parent_tool_call_id, ?),
              input_entry_id = COALESCE(input_entry_id, ?),
              output_entry_id = COALESCE(output_entry_id, ?)
             WHERE session_id = ? AND tool_call_id = ?`,
          )
          .run(
            input.parentToolCallId ?? null,
            input.inputEntryId ?? null,
            input.outputEntryId ?? null,
            input.sessionId,
            input.toolCallId,
          );
      } else {
        const nextStatus =
          toolCallStatusRank(input.status) < toolCallStatusRank(existing.status)
            ? existing.status
            : input.status;
        this.#db
          .prepare(
            `UPDATE tool_calls SET
              parent_tool_call_id = COALESCE(parent_tool_call_id, ?),
              tool_name = ?,
              status = ?,
              ended_at = COALESCE(ended_at, ?),
              duration_ms = COALESCE(duration_ms, ?),
              input_entry_id = COALESCE(?, input_entry_id),
              output_entry_id = COALESCE(?, output_entry_id),
              completeness = ?
             WHERE session_id = ? AND tool_call_id = ?`,
          )
          .run(
            input.parentToolCallId ?? null,
            input.toolName,
            nextStatus,
            input.endedAt ?? null,
            input.durationMs ?? null,
            input.inputEntryId ?? null,
            input.outputEntryId ?? null,
            input.completeness,
            input.sessionId,
            input.toolCallId,
          );
      }

      const row = asPlainRow(
        this.#db
          .prepare(
            "SELECT * FROM tool_calls WHERE session_id = ? AND tool_call_id = ?",
          )
          .get(input.sessionId, input.toolCallId),
      );
      const projected = this.#projectToolCall(row);
      const existingHash =
        existing !== undefined ? canonicalSha256(existing) : undefined;
      const projectedHash = canonicalSha256(projected);
      if (existingHash !== projectedHash) {
        const targetHubUrl = this.#getSessionHubUrlInTx(input.sessionId);
        if (targetHubUrl !== undefined) {
          this.#enqueueArchiveFactInTx({
            targetHubUrl,
            sessionId: input.sessionId,
            factType: "tool_call_observation",
            objectId: projected.toolCallId,
            objectHash: projectedHash,
            observedAt: projected.endedAt ?? startedAt,
            subject: {
              sessionId: input.sessionId,
              turnId: projected.turnId,
              toolCallId: projected.toolCallId,
            },
            payload: projected,
          });
        }
      }
      return projected;
    });
  }

  appendUsageLedger(
    entry: Omit<UsageLedgerEntry, "ledgerId" | "nodeId">,
  ): UsageLedgerEntry {
    return this.#inImmediateTransaction(() => {
      const ledgerId = makeId("ldg");
      this.#db
        .prepare(
          `INSERT INTO usage_ledger (
            ledger_id, node_id, session_id, turn_id, harness, harness_version,
            provider, model, native_step_id, observed_at, observed_at_ms, tokens_json,
            usage_incomplete, cost_json, quota_snapshot_id, native_usage_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ledgerId,
          this.#nodeId,
          entry.sessionId,
          entry.turnId,
          entry.harness,
          entry.harnessVersion ?? null,
          entry.provider ?? null,
          entry.model ?? null,
          entry.nativeStepId ?? null,
          entry.observedAt,
          toEpochMs(entry.observedAt),
          entry.tokens !== undefined ? JSON.stringify(entry.tokens) : null,
          entry.usageIncomplete === undefined
            ? null
            : entry.usageIncomplete
              ? 1
              : 0,
          entry.cost !== undefined ? JSON.stringify(entry.cost) : null,
          entry.quotaSnapshotId ?? null,
          entry.nativeUsage !== undefined
            ? JSON.stringify(entry.nativeUsage)
            : null,
        );

      const saved: UsageLedgerEntry = {
        ledgerId,
        nodeId: this.#nodeId,
        ...entry,
      };
      const targetHubUrl = this.#getSessionHubUrlInTx(entry.sessionId);
      if (targetHubUrl !== undefined) {
        this.#enqueueArchiveFactInTx({
          targetHubUrl,
          sessionId: entry.sessionId,
          factType: "usage_ledger",
          objectId: saved.ledgerId,
          observedAt: entry.observedAt,
          subject: {
            sessionId: entry.sessionId,
            turnId: entry.turnId,
            ledgerId: saved.ledgerId,
          },
          payload: saved,
        });
      }
      return saved;
    });
  }

  saveQuotaSnapshot(
    snapshot: Omit<QuotaSnapshot, "snapshotId" | "nodeId">,
    options?: {
      readonly targetHubUrl?: string;
      readonly originScope?: QuotaSnapshotOriginScope;
    },
  ): QuotaSnapshot {
    const originScope = options?.originScope ?? "node_probe";
    return this.#inImmediateTransaction(() => {
      const snapshotId = makeId("qta");
      this.#db
        .prepare(
          `INSERT INTO quota_snapshots (
            snapshot_id, node_id, harness, observed_at, auth_error, rate_limit_error, windows_json, origin_scope
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          snapshotId,
          this.#nodeId,
          snapshot.harness,
          snapshot.observedAt,
          snapshot.authError ?? null,
          snapshot.rateLimitError ?? null,
          JSON.stringify(snapshot.windows),
          originScope,
        );
      const saved: QuotaSnapshot = {
        snapshotId,
        nodeId: this.#nodeId,
        ...snapshot,
      };
      // `local_only_turn` snapshots stay strictly local (e.g. turn-triggered 429s never leak to a Hub).
      const canonicalTargetHubUrl =
        originScope !== "local_only_turn" &&
        options?.targetHubUrl !== undefined &&
        options.targetHubUrl.length > 0
          ? canonicalizeOptionalHubUrl(options.targetHubUrl)
          : undefined;
      if (
        canonicalTargetHubUrl !== undefined &&
        originScope !== "local_only_turn"
      ) {
        this.#enqueueArchiveFactInTx({
          targetHubUrl: canonicalTargetHubUrl,
          factType: "quota_snapshot",
          factId: makeQuotaSnapshotFactId(this.#nodeId, saved.snapshotId),
          objectId: saved.snapshotId,
          observedAt: snapshot.observedAt,
          subject: {
            snapshotId: saved.snapshotId,
            harness: saved.harness,
          },
          payload: saved,
        });
      }
      return saved;
    });
  }

  recordHarnessQuotaState(options: {
    readonly harness: string;
    readonly lastRefreshAt: string;
    readonly lastRefreshOutcome: QuotaRefreshOutcome;
    readonly lastRefreshError?: string;
  }): void {
    this.#inImmediateTransaction(() => {
      this.#db
        .prepare(
          `INSERT INTO harness_quota_state (
             harness, last_refresh_at, last_refresh_outcome, last_refresh_error
           ) VALUES (?, ?, ?, ?)
           ON CONFLICT(harness) DO UPDATE SET
             last_refresh_at = excluded.last_refresh_at,
             last_refresh_outcome = excluded.last_refresh_outcome,
             last_refresh_error = excluded.last_refresh_error`,
        )
        .run(
          options.harness,
          options.lastRefreshAt,
          options.lastRefreshOutcome,
          options.lastRefreshError ?? null,
        );
    });
  }

  markTurnStopping(turnId: string): Turn | undefined {
    return this.#inImmediateTransaction(() => {
      const raw = this.#db
        .prepare("SELECT * FROM turns WHERE turn_id = ?")
        .get(turnId);
      if (raw === undefined) {
        return undefined;
      }
      const row = asPlainRow(raw);
      const currentStatus = parseTurnStatus(reqStr(row, "status"));
      if (currentStatus !== "running") {
        return this.#projectTurn(row);
      }

      const observedAt = nowIso();
      this.#db
        .prepare("UPDATE turns SET status = 'stopping' WHERE turn_id = ?")
        .run(turnId);
      const sessionId = reqStr(row, "session_id");
      this.#insertMilestoneInTx({
        sessionId,
        turnId,
        kind: "turn.status_changed",
        observedAt,
        turnStatus: "stopping",
        summary: `Turn ${String(reqNum(row, "turn_seq"))} stopping requested`,
      });
      const updated = asPlainRow(
        this.#db.prepare("SELECT * FROM turns WHERE turn_id = ?").get(turnId),
      );
      this.#enqueueSessionByIdInTx(sessionId, observedAt);
      this.#enqueueTurnByIdInTx(turnId, observedAt);
      return this.#projectTurn(updated);
    });
  }

  #startBackgroundTurnInTx(parentTurnId: string, startedAt: string): Turn {
    // The harness is already working. Copy its ownership evidence without recording
    // another prompt, idempotency key or nested dispatch.
    const row = this.#db
      .prepare(
        `INSERT INTO turns (
          turn_id, session_id, turn_seq, background_of_turn_id,
          status, daemon_version, reply_delivery_status, started_at,
          requested_harness, requested_model, requested_effort, effort_selection,
          observed_harness_version, observed_provider, observed_model, observed_effort,
          observed_native_session_id, target_divergence_json, owner_daemon_instance_id,
          worker_pid, worker_pgid, worker_start_ticks, worker_started_at, dispatch_state
        )
        SELECT ?, session_id, turn_seq + 1, turn_id,
          'running', daemon_version, 'pending', ?,
          requested_harness, requested_model, requested_effort, effort_selection,
          observed_harness_version, observed_provider, observed_model, observed_effort,
          observed_native_session_id, target_divergence_json, owner_daemon_instance_id,
          worker_pid, worker_pgid, worker_start_ticks, worker_started_at, 'confirmed'
        FROM turns WHERE turn_id = ? RETURNING *`,
      )
      .get(makeId("trn"), startedAt, parentTurnId);
    const turn = this.#projectTurn(asPlainRow(row));
    this.#db
      .prepare("UPDATE sessions SET turn_seq_counter = ? WHERE session_id = ?")
      .run(turn.turnSeq, turn.sessionId);
    this.#insertMilestoneInTx({
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      kind: "turn.accepted",
      observedAt: startedAt,
      turnStatus: "running",
      summary: `Background work from turn ${parentTurnId}`,
    });
    return turn;
  }

  settleTurn(
    input: SettleTurnInput,
    options?: { readonly startBackgroundTurn: boolean },
  ): {
    readonly turn: Turn;
    readonly backgroundTurn?: Turn;
    readonly session: AgentSession;
    readonly changed: boolean;
    readonly milestone?: MilestoneEvent;
  } {
    const rawPrecheck = this.#db
      .prepare("SELECT * FROM turns WHERE turn_id = ?")
      .get(input.turnId);
    if (rawPrecheck === undefined) {
      throw new Error(`Unknown turn: ${input.turnId}`);
    }
    const existingPrecheck = asPlainRow(rawPrecheck);
    const precheckSessionId = reqStr(existingPrecheck, "session_id");
    const precheckStatus = parseTurnStatus(reqStr(existingPrecheck, "status"));
    if (
      isTerminalTurnStatus(precheckStatus) ||
      this.#pendingDeferredSettlements.has(input.turnId)
    ) {
      const sessionRow = asPlainRow(
        this.#db
          .prepare("SELECT * FROM sessions WHERE session_id = ?")
          .get(precheckSessionId),
      );
      return {
        turn: this.#projectTurn(existingPrecheck),
        session: this.#projectSession(sessionRow),
        changed: false,
      };
    }

    const endedAt = nowIso();
    const initialHasGap =
      input.hasTranscriptGap === true ||
      this.#deferredGapTurnIds.has(input.turnId);
    const resultBytes =
      input.resultText !== undefined
        ? Buffer.byteLength(input.resultText, "utf8")
        : 0;

    try {
      return this.#inImmediateTransaction(() => {
        const raw = this.#db
          .prepare("SELECT * FROM turns WHERE turn_id = ?")
          .get(input.turnId);
        if (raw === undefined) {
          throw new Error(`Unknown turn: ${input.turnId}`);
        }
        const existing = asPlainRow(raw);
        const sessionId = reqStr(existing, "session_id");
        const currentStatus = parseTurnStatus(reqStr(existing, "status"));

        if (isTerminalTurnStatus(currentStatus)) {
          const sessionRow = asPlainRow(
            this.#db
              .prepare("SELECT * FROM sessions WHERE session_id = ?")
              .get(sessionId),
          );
          return {
            turn: this.#projectTurn(existing),
            session: this.#projectSession(sessionRow),
            changed: false,
          };
        }

        let resultBlobHash: string | undefined;
        if (input.resultText !== undefined) {
          // ADR-0022: prioritize persisting final reply body even below soft minFreeDiskBytes;
          // only physical write failures (SQLITE_FULL / ENOSPC) fall through to delivery_failed.
          resultBlobHash = this.#insertBlobIfMissing(
            Buffer.from(input.resultText, "utf8"),
            "utf8",
          );
        }

        const effectiveHasGap =
          initialHasGap || reqBool(existing, "has_transcript_gap");
        const existingGaps = mergeObservationGaps(
          parseObservationGapsJson(optStr(existing, "observation_gaps_json")),
          this.#getDeferredObservationGaps(input.turnId),
        );
        const delivery = buildReplyDeliveryOutcome({
          status: input.status,
          hasReplyBody:
            input.resultText !== undefined && input.resultText.length > 0,
          resultBytes,
          hasTranscriptGap: effectiveHasGap,
          errorCode: input.error?.code,
          existingGaps,
          incomingGaps: input.observationGaps,
        });
        this.#db
          .prepare(
            `UPDATE turns SET
              status = ?,
              reply_delivery_status = ?,
              reply_delivery_detail = ?,
              observed_harness_version = COALESCE(?, observed_harness_version),
              observed_provider = COALESCE(?, observed_provider),
              observed_model = COALESCE(?, observed_model),
              observed_effort = COALESCE(?, observed_effort),
              observed_native_session_id = COALESCE(?, observed_native_session_id),
              target_divergence_json = COALESCE(?, target_divergence_json),
              result_blob_hash = COALESCE(?, result_blob_hash),
              error_json = COALESCE(?, error_json),
              has_transcript_gap = CASE WHEN ? = 1 THEN 1 ELSE has_transcript_gap END,
              observation_gaps_json = ?,
              dispatch_state = CASE WHEN dispatch_state IN ('dispatching', 'uncertain') AND ? IN ('completed', 'interrupted', 'failed') THEN 'confirmed' ELSE dispatch_state END,
              unknown_reason = NULL,
              unknown_detail = NULL,
              ended_at = ?
             WHERE turn_id = ?`,
          )
          .run(
            input.status,
            delivery.replyDeliveryStatus,
            delivery.replyDeliveryDetail ?? null,
            input.observedTarget?.harnessVersion ?? null,
            input.observedTarget?.provider ?? null,
            input.observedTarget?.model ?? null,
            input.observedTarget?.effort ?? null,
            input.observedTarget?.nativeSessionId ?? null,
            input.targetDivergence !== undefined
              ? JSON.stringify(input.targetDivergence)
              : null,
            resultBlobHash ?? null,
            input.error !== undefined ? JSON.stringify(input.error) : null,
            effectiveHasGap ? 1 : 0,
            delivery.observationGaps !== undefined
              ? JSON.stringify(delivery.observationGaps)
              : null,
            input.status,
            endedAt,
            input.turnId,
          );

        const recoverable =
          input.nativeContextRecoverable === undefined
            ? undefined
            : input.nativeContextRecoverable
              ? 1
              : 0;
        const sessionUpdatedAt = this.#nextSessionUpdatedAtInTx(
          sessionId,
          endedAt,
        );

        this.#db
          .prepare(
            `UPDATE sessions SET
              observed_harness_version = COALESCE(?, observed_harness_version),
              observed_provider = COALESCE(?, observed_provider),
              observed_model = COALESCE(?, observed_model),
              observed_effort = COALESCE(?, observed_effort),
              observed_native_session_id = COALESCE(?, observed_native_session_id),
              native_context_recoverable = COALESCE(?, native_context_recoverable),
              updated_at = ?
             WHERE session_id = ?`,
          )
          .run(
            input.observedTarget?.harnessVersion ?? null,
            input.observedTarget?.provider ?? null,
            input.observedTarget?.model ?? null,
            input.observedTarget?.effort ?? null,
            input.observedTarget?.nativeSessionId ?? null,
            recoverable ?? null,
            sessionUpdatedAt,
            sessionId,
          );

        const milestone = this.#insertMilestoneInTx({
          sessionId,
          turnId: input.turnId,
          kind: "turn.status_changed",
          observedAt: endedAt,
          turnStatus: input.status,
          completeness: effectiveHasGap ? "missing_gap" : "complete",
          ...(input.error !== undefined ? { errorCode: input.error.code } : {}),
          summary:
            input.error !== undefined
              ? `Turn ${String(reqNum(existing, "turn_seq"))} ${input.status}: ${input.error.message}`
              : `Turn ${String(reqNum(existing, "turn_seq"))} ${input.status}`,
        });

        const backgroundTurn = options?.startBackgroundTurn
          ? this.#startBackgroundTurnInTx(input.turnId, endedAt)
          : undefined;
        const updatedTurn = asPlainRow(
          this.#db
            .prepare("SELECT * FROM turns WHERE turn_id = ?")
            .get(input.turnId),
        );
        const updatedSession = asPlainRow(
          this.#db
            .prepare("SELECT * FROM sessions WHERE session_id = ?")
            .get(sessionId),
        );
        this.#enqueueSessionByIdInTx(sessionId, endedAt);
        this.#enqueueTurnByIdInTx(input.turnId, endedAt);
        if (backgroundTurn !== undefined) {
          this.#enqueueTurnByIdInTx(backgroundTurn.turnId, endedAt);
        }
        return {
          turn: this.#projectTurn(updatedTurn),
          ...(backgroundTurn !== undefined ? { backgroundTurn } : {}),
          session: this.#projectSession(updatedSession),
          changed: true,
          milestone,
        };
      });
    } catch (error) {
      // A deferred settlement alone would expose an idle session with a live worker.
      if (options?.startBackgroundTurn || !isDiskFullError(error)) {
        throw error;
      }

      const diskErrorReason = formatDiskErrorReason(error);
      try {
        return this.#inImmediateTransaction(() => {
          const existing = asPlainRow(
            this.#db
              .prepare("SELECT * FROM turns WHERE turn_id = ?")
              .get(input.turnId),
          );
          const sessionId = reqStr(existing, "session_id");
          const recoverable =
            input.nativeContextRecoverable === undefined
              ? undefined
              : input.nativeContextRecoverable
                ? 1
                : 0;
          const sessionUpdatedAt = this.#nextSessionUpdatedAtInTx(
            sessionId,
            endedAt,
          );

          let fallbackResultBlobHash: string | undefined;
          let replyWriteFailed = false;
          let replyFailureDetail: string | undefined;
          if (input.resultText !== undefined) {
            this.#db.exec("SAVEPOINT sp_settle_result");
            try {
              fallbackResultBlobHash = this.#insertBlobIfMissing(
                Buffer.from(input.resultText, "utf8"),
                "utf8",
              );
              this.#db.exec("RELEASE sp_settle_result");
            } catch (resultErr) {
              if (!isDiskFullError(resultErr) || !this.#db.isTransaction) {
                throw resultErr;
              }
              this.#db.exec("ROLLBACK TO sp_settle_result");
              this.#db.exec("RELEASE sp_settle_result");
              replyWriteFailed = resultBytes > 0;
              replyFailureDetail = `Harness returned a reply body, but it could not be saved due to a disk write failure (${formatDiskErrorReason(resultErr)}).`;
            }
          }

          if (replyWriteFailed) {
            this.#pendingDeferredGaps.push({
              sessionId: precheckSessionId,
              turnId: input.turnId,
              observedAt: endedAt,
              omittedBytes: resultBytes,
              summary:
                "Turn final result text omitted after disk write failure.",
              observationGap: {
                scope: "reply",
                code: "reply_write_failed",
                message:
                  replyFailureDetail ??
                  "Turn final result text omitted after disk write failure.",
                omittedBytes: resultBytes,
              },
            });
            this.#deferredGapTurnIds.add(input.turnId);
          } else if (!this.#deferredGapTurnIds.has(input.turnId)) {
            this.#pendingDeferredGaps.push({
              sessionId: precheckSessionId,
              turnId: input.turnId,
              observedAt: endedAt,
              summary:
                "Turn settlement artifacts omitted after disk write failure.",
              observationGap: {
                scope: "transcript",
                code: "settlement_artifacts_omitted",
                message: `Turn settlement artifacts omitted after disk write failure (${diskErrorReason}).`,
              },
            });
            this.#deferredGapTurnIds.add(input.turnId);
          }

          const existingGaps = mergeObservationGaps(
            parseObservationGapsJson(optStr(existing, "observation_gaps_json")),
            this.#getDeferredObservationGaps(input.turnId),
          );
          const delivery = buildReplyDeliveryOutcome({
            status: input.status,
            hasReplyBody:
              !replyWriteFailed &&
              input.resultText !== undefined &&
              input.resultText.length > 0,
            replyStorageFailed: replyWriteFailed,
            replyFailureDetail,
            resultBytes,
            hasTranscriptGap: true,
            errorCode: input.error?.code,
            existingGaps,
            incomingGaps: input.observationGaps,
          });

          this.#db
            .prepare(
              `UPDATE turns SET
                status = ?,
                reply_delivery_status = ?,
                reply_delivery_detail = ?,
                observed_harness_version = COALESCE(?, observed_harness_version),
                observed_provider = COALESCE(?, observed_provider),
                observed_model = COALESCE(?, observed_model),
                observed_effort = COALESCE(?, observed_effort),
                observed_native_session_id = COALESCE(?, observed_native_session_id),
                target_divergence_json = COALESCE(?, target_divergence_json),
                result_blob_hash = COALESCE(?, result_blob_hash),
                error_json = COALESCE(?, error_json),
                has_transcript_gap = 1,
                observation_gaps_json = ?,
                dispatch_state = CASE WHEN dispatch_state IN ('dispatching', 'uncertain') AND ? IN ('completed', 'interrupted', 'failed') THEN 'confirmed' ELSE dispatch_state END,
                unknown_reason = NULL,
                unknown_detail = NULL,
                ended_at = ?
               WHERE turn_id = ?`,
            )
            .run(
              input.status,
              delivery.replyDeliveryStatus,
              delivery.replyDeliveryDetail ?? null,
              input.observedTarget?.harnessVersion ?? null,
              input.observedTarget?.provider ?? null,
              input.observedTarget?.model ?? null,
              input.observedTarget?.effort ?? null,
              input.observedTarget?.nativeSessionId ?? null,
              input.targetDivergence !== undefined
                ? JSON.stringify(input.targetDivergence)
                : null,
              fallbackResultBlobHash ?? null,
              input.error !== undefined ? JSON.stringify(input.error) : null,
              delivery.observationGaps !== undefined
                ? JSON.stringify(delivery.observationGaps)
                : null,
              input.status,
              endedAt,
              input.turnId,
            );

          this.#db
            .prepare(
              `UPDATE sessions SET
                observed_harness_version = COALESCE(?, observed_harness_version),
                observed_provider = COALESCE(?, observed_provider),
                observed_model = COALESCE(?, observed_model),
                observed_effort = COALESCE(?, observed_effort),
                observed_native_session_id = COALESCE(?, observed_native_session_id),
                native_context_recoverable = COALESCE(?, native_context_recoverable),
                updated_at = ?
               WHERE session_id = ?`,
            )
            .run(
              input.observedTarget?.harnessVersion ?? null,
              input.observedTarget?.provider ?? null,
              input.observedTarget?.model ?? null,
              input.observedTarget?.effort ?? null,
              input.observedTarget?.nativeSessionId ?? null,
              recoverable ?? null,
              sessionUpdatedAt,
              sessionId,
            );

          const historyGaps: ObservationGap[] = [];
          const turnSeq = reqNum(existing, "turn_seq");
          let milestone: MilestoneEvent | undefined;
          this.#db.exec("SAVEPOINT sp_settle_milestone");
          try {
            milestone = this.#insertMilestoneInTx({
              sessionId,
              turnId: input.turnId,
              kind: "turn.status_changed",
              observedAt: endedAt,
              turnStatus: input.status,
              completeness: "missing_gap",
              ...(input.error !== undefined
                ? { errorCode: input.error.code }
                : {}),
              summary:
                input.error !== undefined
                  ? `Turn ${String(turnSeq)} ${input.status}: ${input.error.message}`
                  : `Turn ${String(turnSeq)} ${input.status}`,
            });
            this.#db.exec("RELEASE sp_settle_milestone");
          } catch (milestoneErr) {
            if (!isDiskFullError(milestoneErr) || !this.#db.isTransaction) {
              throw milestoneErr;
            }
            this.#db.exec("ROLLBACK TO sp_settle_milestone");
            this.#db.exec("RELEASE sp_settle_milestone");
            historyGaps.push({
              scope: "history",
              code: "milestone_write_failed",
              message: `Turn ${String(turnSeq)} ${input.status} milestone could not be saved due to a disk write failure (${formatDiskErrorReason(milestoneErr)}).`,
            });
          }

          this.#db.exec("SAVEPOINT sp_settle_outbox");
          try {
            this.#enqueueSessionByIdInTx(sessionId, endedAt);
            this.#enqueueTurnByIdInTx(input.turnId, endedAt);
            this.#db.exec("RELEASE sp_settle_outbox");
          } catch (outboxErr) {
            if (!isDiskFullError(outboxErr) || !this.#db.isTransaction) {
              throw outboxErr;
            }
            this.#db.exec("ROLLBACK TO sp_settle_outbox");
            this.#db.exec("RELEASE sp_settle_outbox");
            this.#deferredOutboxTurnIds.add(input.turnId);
            historyGaps.push({
              scope: "history",
              code: "outbox_enqueue_deferred",
              message: `Turn ${String(turnSeq)} archive outbox enqueue deferred due to a disk write failure (${formatDiskErrorReason(outboxErr)}).`,
            });
          }

          this.#recordHistoryGapsInTx({
            savepointName: "sp_settle_history_gaps",
            sessionId,
            turnId: input.turnId,
            observedAt: endedAt,
            historyGaps,
          });

          const updatedTurn = asPlainRow(
            this.#db
              .prepare("SELECT * FROM turns WHERE turn_id = ?")
              .get(input.turnId),
          );
          const updatedSession = asPlainRow(
            this.#db
              .prepare("SELECT * FROM sessions WHERE session_id = ?")
              .get(sessionId),
          );
          return {
            turn: this.#projectTurn(updatedTurn),
            session: this.#projectSession(updatedSession),
            changed: true,
            ...(milestone !== undefined ? { milestone } : {}),
          };
        });
      } catch (fallbackError) {
        if (!isDiskFullError(fallbackError)) {
          throw fallbackError;
        }
        const fallbackDetail =
          resultBytes > 0
            ? `Harness returned a reply body, but it could not be saved due to a disk write failure (${formatDiskErrorReason(fallbackError)}).`
            : undefined;
        const deferredGap: ObservationGap =
          resultBytes > 0
            ? {
                scope: "reply",
                code: "reply_write_failed",
                message:
                  fallbackDetail ??
                  "Turn final result text omitted after disk write failure.",
                omittedBytes: resultBytes,
              }
            : {
                scope: "transcript",
                code: "settlement_artifacts_omitted",
                message: `Turn settlement artifacts omitted after disk write failure (${formatDiskErrorReason(fallbackError)}).`,
              };
        this.#pendingDeferredGaps.push({
          sessionId: precheckSessionId,
          turnId: input.turnId,
          observedAt: endedAt,
          ...(resultBytes > 0 ? { omittedBytes: resultBytes } : {}),
          summary: deferredGap.message,
          observationGap: deferredGap,
        });
        this.#deferredGapTurnIds.add(input.turnId);
        const delivery = buildReplyDeliveryOutcome({
          status: input.status,
          hasReplyBody: false,
          replyStorageFailed: resultBytes > 0,
          replyFailureDetail: fallbackDetail,
          resultBytes,
          hasTranscriptGap: true,
          errorCode: input.error?.code,
          existingGaps: mergeObservationGaps(
            parseObservationGapsJson(
              optStr(existingPrecheck, "observation_gaps_json"),
            ),
            this.#getDeferredObservationGaps(input.turnId),
          ),
          incomingGaps: input.observationGaps,
        });
        this.#pendingDeferredSettlements.set(input.turnId, {
          input: { ...input, hasTranscriptGap: true },
          endedAt,
          replyDeliveryStatus: delivery.replyDeliveryStatus,
          ...(delivery.replyDeliveryDetail !== undefined
            ? { replyDeliveryDetail: delivery.replyDeliveryDetail }
            : {}),
          ...(delivery.observationGaps !== undefined
            ? { observationGaps: delivery.observationGaps }
            : {}),
        });
        this.#deferredOutboxTurnIds.add(input.turnId);

        const turnRow = asPlainRow(
          this.#db
            .prepare("SELECT * FROM turns WHERE turn_id = ?")
            .get(input.turnId),
        );
        const sessionRow = asPlainRow(
          this.#db
            .prepare("SELECT * FROM sessions WHERE session_id = ?")
            .get(precheckSessionId),
        );
        return {
          turn: this.#projectTurn(turnRow),
          session: this.#projectSession(sessionRow),
          changed: true,
        };
      }
    }
  }

  #projectTurnOwnership(row: SqlRow): TurnOwnershipInfo {
    const promptText = this.#readBlobText(optStr(row, "prompt_blob_hash"));
    const ownerDaemonInstanceId = optStr(row, "owner_daemon_instance_id");
    const unknownReason = parseUnknownReason(optStr(row, "unknown_reason"));
    const unknownDetail = optStr(row, "unknown_detail");
    const workerPid = optNum(row, "worker_pid");
    const workerPgid = optNum(row, "worker_pgid");
    const workerStartTicks = optNum(row, "worker_start_ticks");
    const workerStartedAt = optStr(row, "worker_started_at");
    const nativeSessionId = optStr(row, "observed_native_session_id");
    const nativeTurnId = optStr(row, "native_turn_id");

    return {
      turnId: reqStr(row, "turn_id"),
      sessionId: reqStr(row, "session_id"),
      turnSeq: reqNum(row, "turn_seq"),
      status: parseTurnStatus(reqStr(row, "status")),
      requestedHarness: reqStr(row, "requested_harness"),
      ...(promptText !== undefined ? { promptText } : {}),
      ...(ownerDaemonInstanceId !== undefined ? { ownerDaemonInstanceId } : {}),
      dispatchState: parseDispatchState(optStr(row, "dispatch_state")),
      ...(unknownReason !== undefined ? { unknownReason } : {}),
      ...(unknownDetail !== undefined ? { unknownDetail } : {}),
      ...(workerPid !== undefined ? { workerPid } : {}),
      ...(workerPgid !== undefined ? { workerPgid } : {}),
      ...(workerStartTicks !== undefined ? { workerStartTicks } : {}),
      ...(workerStartedAt !== undefined ? { workerStartedAt } : {}),
      ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
      ...(nativeTurnId !== undefined ? { nativeTurnId } : {}),
    };
  }

  getTurnOwnership(turnId: string): TurnOwnershipInfo | undefined {
    const raw = this.#db
      .prepare("SELECT * FROM turns WHERE turn_id = ?")
      .get(turnId);
    return raw === undefined
      ? undefined
      : this.#projectTurnOwnership(asPlainRow(raw));
  }

  getUnknownTurnOwnershipForSession(
    sessionId: string,
  ): TurnOwnershipInfo | undefined {
    const raw = this.#db
      .prepare(
        "SELECT * FROM turns WHERE session_id = ? AND status = 'unknown' ORDER BY turn_seq DESC LIMIT 1",
      )
      .get(sessionId);
    return raw === undefined
      ? undefined
      : this.#projectTurnOwnership(asPlainRow(raw));
  }

  listUnknownTurnOwnerships(): readonly TurnOwnershipInfo[] {
    return this.#db
      .prepare(
        "SELECT * FROM turns WHERE status = 'unknown' ORDER BY started_at ASC",
      )
      .all()
      .map((row) => this.#projectTurnOwnership(asPlainRow(row)));
  }

  listTurnsPendingStartupReconciliation(): readonly TurnOwnershipInfo[] {
    return this.#db
      .prepare(
        "SELECT * FROM turns WHERE status IN ('running', 'stopping', 'unknown') ORDER BY started_at ASC",
      )
      .all()
      .map((row) => this.#projectTurnOwnership(asPlainRow(row)));
  }

  #hasGapEntryForTurnInTx(turnId: string): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 FROM transcript_entries WHERE turn_id = ? AND (${TRANSCRIPT_GAP_PREDICATE}) LIMIT 1`,
      )
      .get(turnId);
    return row !== undefined;
  }

  #reconcileTurnByProcessInTx(
    row: SqlRow,
    observedAt: string,
    options: { readonly allowInflightToUnknown: boolean },
  ): ReverifyTurnResult {
    const turnId = reqStr(row, "turn_id");
    const sessionId = reqStr(row, "session_id");
    const turnSeq = reqNum(row, "turn_seq");
    const currentStatus = parseTurnStatus(reqStr(row, "status"));

    if (
      isTerminalTurnStatus(currentStatus) ||
      (!options.allowInflightToUnknown && currentStatus !== "unknown")
    ) {
      const sessionRow = asPlainRow(
        this.#db
          .prepare("SELECT * FROM sessions WHERE session_id = ?")
          .get(sessionId),
      );
      return {
        turn: this.#projectTurn(row),
        session: this.#projectSession(sessionRow),
        changed: false,
      };
    }

    const assessment = inspectWorkerProcessExecution({
      pid: optNum(row, "worker_pid"),
      pgid: optNum(row, "worker_pgid"),
      startTicks: optNum(row, "worker_start_ticks"),
      startedAt: optStr(row, "worker_started_at"),
    });

    if (assessment.state === "stopped") {
      const lostError: TurnError = {
        code: "process_crashed",
        message:
          currentStatus === "unknown"
            ? `Harness worker exited without reporting a terminal result (${assessment.detail}).`
            : "Daemon restarted after harness worker process exited without reporting terminal result.",
      };
      const lostGaps = mergeObservationGaps(
        parseObservationGapsJson(optStr(row, "observation_gaps_json")),
        [
          {
            scope: "transcript",
            code: "worker_exited_without_result",
            message: lostError.message,
          },
        ],
      );
      this.#db
        .prepare(
          `UPDATE turns SET
            status = 'lost',
            reply_delivery_status = 'unknown',
            reply_delivery_detail = ?,
            has_transcript_gap = 1,
            observation_gaps_json = ?,
            ended_at = COALESCE(ended_at, ?),
            error_json = COALESCE(error_json, ?),
            unknown_reason = NULL,
            unknown_detail = NULL
           WHERE turn_id = ?`,
        )
        .run(
          LOST_REPLY_DETAIL,
          lostGaps !== undefined ? JSON.stringify(lostGaps) : null,
          observedAt,
          JSON.stringify(lostError),
          turnId,
        );

      const recoverableAfterLostRow = asPlainRow(
        this.#db
          .prepare(
            `SELECT
              CASE WHEN s.observed_native_session_id IS NOT NULL AND EXISTS (
                SELECT 1 FROM turns t2
                WHERE t2.session_id = s.session_id
                  AND t2.turn_seq < ?
                  AND t2.status IN ('completed', 'interrupted')
              ) THEN 1 ELSE 0 END AS keep_recoverable
             FROM sessions s WHERE s.session_id = ?`,
          )
          .get(turnSeq, sessionId),
      );
      const sessionUpdatedAtAfterLost = this.#nextSessionUpdatedAtInTx(
        sessionId,
        observedAt,
      );
      this.#db
        .prepare(
          "UPDATE sessions SET native_context_recoverable = ?, updated_at = ? WHERE session_id = ?",
        )
        .run(
          reqNum(recoverableAfterLostRow, "keep_recoverable"),
          sessionUpdatedAtAfterLost,
          sessionId,
        );

      if (!this.#hasGapEntryForTurnInTx(turnId)) {
        this.#insertTranscriptEntryRowInTx({
          sessionId,
          turnId,
          observedAt,
          source: "star",
          kind: "gap",
          role: "gap",
          byteLength: 0,
          completeness: "missing_gap",
          summary:
            "Daemon restarted after harness worker process exited without terminal result; turn reconciled to lost.",
        });
      }

      const milestone = this.#insertMilestoneInTx({
        sessionId,
        turnId,
        kind: "turn.status_changed",
        observedAt,
        turnStatus: "lost",
        errorCode: lostError.code,
        summary: `Turn ${String(turnSeq)} reconciled to lost after worker process exited`,
      });

      const reloadedTurn = asPlainRow(
        this.#db.prepare("SELECT * FROM turns WHERE turn_id = ?").get(turnId),
      );
      const reloadedSession = asPlainRow(
        this.#db
          .prepare("SELECT * FROM sessions WHERE session_id = ?")
          .get(sessionId),
      );
      this.#enqueueSessionByIdInTx(sessionId, observedAt);
      this.#enqueueTurnByIdInTx(turnId, observedAt);
      return {
        turn: this.#projectTurn(reloadedTurn),
        session: this.#projectSession(reloadedSession),
        changed: true,
        milestone,
      };
    }

    // Worker process/group could not be confirmed stopped -> retain or transition to `unknown`.
    const nextUnknownReason: TurnUnknownReason =
      parseUnknownReason(optStr(row, "unknown_reason")) ?? "daemon_restarted";
    const nextUnknownDetail = assessment.detail;

    if (currentStatus === "unknown") {
      if (
        optStr(row, "unknown_reason") !== nextUnknownReason ||
        optStr(row, "unknown_detail") !== nextUnknownDetail
      ) {
        this.#db
          .prepare(
            "UPDATE turns SET unknown_reason = ?, unknown_detail = ? WHERE turn_id = ?",
          )
          .run(nextUnknownReason, nextUnknownDetail, turnId);
      }
      const reloadedTurn = asPlainRow(
        this.#db.prepare("SELECT * FROM turns WHERE turn_id = ?").get(turnId),
      );
      const reloadedSession = asPlainRow(
        this.#db
          .prepare("SELECT * FROM sessions WHERE session_id = ?")
          .get(sessionId),
      );
      return {
        turn: this.#projectTurn(reloadedTurn),
        session: this.#projectSession(reloadedSession),
        changed: false,
      };
    }

    this.#db
      .prepare(
        `UPDATE turns SET
          status = 'unknown',
          has_transcript_gap = 1,
          unknown_reason = ?,
          unknown_detail = ?
         WHERE turn_id = ?`,
      )
      .run(nextUnknownReason, nextUnknownDetail, turnId);

    if (!this.#hasGapEntryForTurnInTx(turnId)) {
      this.#insertTranscriptEntryRowInTx({
        sessionId,
        turnId,
        observedAt,
        source: "star",
        kind: "gap",
        role: "gap",
        byteLength: 0,
        completeness: "missing_gap",
        summary: `Daemon restarted while turn was in progress; execution state is unknown (${nextUnknownDetail}).`,
      });
    }

    const milestone = this.#insertMilestoneInTx({
      sessionId,
      turnId,
      kind: "turn.status_changed",
      observedAt,
      turnStatus: "unknown",
      summary: `Turn ${String(turnSeq)} reconciled to unknown after daemon restart (${nextUnknownDetail})`,
    });

    const reloadedTurn = asPlainRow(
      this.#db.prepare("SELECT * FROM turns WHERE turn_id = ?").get(turnId),
    );
    const reloadedSession = asPlainRow(
      this.#db
        .prepare("SELECT * FROM sessions WHERE session_id = ?")
        .get(sessionId),
    );
    this.#enqueueSessionByIdInTx(sessionId, observedAt);
    this.#enqueueTurnByIdInTx(turnId, observedAt);
    return {
      turn: this.#projectTurn(reloadedTurn),
      session: this.#projectSession(reloadedSession),
      changed: true,
      milestone,
    };
  }

  #settleWithRecoveredOutcome(
    turnId: string,
    outcome: SettleTurnInput,
  ): ReverifyTurnResult {
    const settled = this.settleTurn({
      ...outcome,
      turnId,
    });
    if (settled.changed) {
      const effectiveHasGap =
        settled.turn.hasTranscriptGap || outcome.hasTranscriptGap === true;
      if (effectiveHasGap && !this.#deferredGapTurnIds.has(turnId)) {
        this.#recordRecoveredGapIfMissing(
          settled.session.sessionId,
          turnId,
          settled.turn.endedAt ?? nowIso(),
        );
      }
      if (outcome.resultText !== undefined && outcome.resultText.length > 0) {
        this.#recordRecoveredAssistantMessageIfMissing(
          settled.session.sessionId,
          turnId,
          settled.turn.requestedTarget.harness,
          settled.turn.observedTarget?.harnessVersion,
          outcome.resultText,
        );
      }
    }
    return settled;
  }

  #recordRecoveredGapIfMissing(
    sessionId: string,
    turnId: string,
    observedAt: string,
  ): void {
    const summary =
      "Turn settled from harness recovery after daemon interruption; intermediate transcript entries may be missing.";
    try {
      const capacityBlocked = this.#inImmediateTransaction(() => {
        if (this.#hasGapEntryForTurnInTx(turnId)) {
          return false;
        }
        if (this.#checkAvailableDiskBytes(0).capacityBlocked) {
          return true;
        }
        this.#insertTranscriptEntryRowInTx({
          sessionId,
          turnId,
          observedAt,
          source: "star",
          kind: "gap",
          role: "gap",
          byteLength: 0,
          completeness: "missing_gap",
          summary,
        });
        return false;
      });
      if (capacityBlocked) {
        this.#pendingDeferredGaps.push({
          sessionId,
          turnId,
          observedAt,
          summary,
        });
        this.#deferredGapTurnIds.add(turnId);
      }
    } catch (error) {
      if (!isDiskFullError(error)) {
        throw error;
      }
      this.#pendingDeferredGaps.push({
        sessionId,
        turnId,
        observedAt,
        summary,
      });
      this.#deferredGapTurnIds.add(turnId);
    }
  }

  #recordRecoveredAssistantMessageIfMissing(
    sessionId: string,
    turnId: string,
    harness: string,
    harnessVersion: string | undefined,
    resultText: string,
  ): void {
    try {
      this.#inImmediateTransaction(() => {
        const buf = Buffer.from(resultText, "utf8");
        const expectedBlobHash = sha256Buffer(buf);
        const existingMatch = this.#db
          .prepare(
            `SELECT 1 FROM transcript_entries
             WHERE session_id = ? AND turn_id = ? AND kind = 'assistant_message' AND role IN ('final', 'standalone') AND blob_hash = ?
             LIMIT 1`,
          )
          .get(sessionId, turnId, expectedBlobHash);
        if (existingMatch !== undefined) {
          return;
        }
        if (this.#checkAvailableDiskBytes(buf.byteLength).capacityBlocked) {
          return;
        }
        const blobHash = this.#insertBlobIfMissing(buf, "utf8");
        this.#insertTranscriptEntryRowInTx({
          sessionId,
          turnId,
          observedAt: nowIso(),
          source: "harness",
          harness,
          ...(harnessVersion !== undefined ? { harnessVersion } : {}),
          kind: "assistant_message",
          role: "final",
          blobHash,
          hasContentText: true,
          byteLength: buf.byteLength,
          completeness: "complete",
          summary: `Recovered assistant message (${String(buf.byteLength)} bytes, complete)`,
        });
      });
    } catch (error) {
      if (!isDiskFullError(error)) {
        throw error;
      }
    }
  }

  #reconcileTurnWithOptionalOutcome(
    turnId: string,
    recoveredOutcome: Omit<SettleTurnInput, "turnId"> | undefined,
    options: { readonly allowInflightToUnknown: boolean },
  ): ReverifyTurnResult | undefined {
    const existingRaw = this.#db
      .prepare("SELECT * FROM turns WHERE turn_id = ?")
      .get(turnId);
    if (existingRaw === undefined) {
      return undefined;
    }
    const existingRow = asPlainRow(existingRaw);
    const existingStatus = parseTurnStatus(reqStr(existingRow, "status"));
    if (
      isTerminalTurnStatus(existingStatus) ||
      (!options.allowInflightToUnknown && existingStatus !== "unknown")
    ) {
      const sessionRow = asPlainRow(
        this.#db
          .prepare("SELECT * FROM sessions WHERE session_id = ?")
          .get(reqStr(existingRow, "session_id")),
      );
      return {
        turn: this.#projectTurn(existingRow),
        session: this.#projectSession(sessionRow),
        changed: false,
      };
    }

    const assessment = inspectWorkerProcessExecution({
      pid: optNum(existingRow, "worker_pid"),
      pgid: optNum(existingRow, "worker_pgid"),
      startTicks: optNum(existingRow, "worker_start_ticks"),
      startedAt: optStr(existingRow, "worker_started_at"),
    });
    if (
      recoveredOutcome !== undefined &&
      !isLiveManagedWorkerAssessment(assessment)
    ) {
      return this.#settleWithRecoveredOutcome(turnId, {
        ...recoveredOutcome,
        turnId,
        hasTranscriptGap:
          recoveredOutcome.hasTranscriptGap === true ||
          reqBool(existingRow, "has_transcript_gap"),
      });
    }

    return this.#inImmediateTransaction(() => {
      const raw = this.#db
        .prepare("SELECT * FROM turns WHERE turn_id = ?")
        .get(turnId);
      if (raw === undefined) {
        return undefined;
      }
      return this.#reconcileTurnByProcessInTx(
        asPlainRow(raw),
        nowIso(),
        options,
      );
    });
  }

  /**
   * Re-verifies a single `unknown` turn by checking worker process/group
   * liveness first and only adopting a reliably recovered harness outcome when
   * no managed worker process or process group is still alive. Never regresses
   * terminal states and writes zero duplicate gaps or milestones when unchanged.
   */
  reverifyTurn(
    turnId: string,
    recoveredOutcome?: Omit<SettleTurnInput, "turnId">,
  ): ReverifyTurnResult | undefined {
    return this.#reconcileTurnWithOptionalOutcome(turnId, recoveredOutcome, {
      allowInflightToUnknown: false,
    });
  }

  /**
   * Reconciles a single turn at daemon startup (`running`, `stopping`, or
   * pre-existing `unknown`) by checking worker process/group liveness first,
   * then adopting a reliably recovered harness outcome only when no managed
   * worker process or process group is confirmed alive.
   */
  reconcileStartupTurn(
    turnId: string,
    recoveredOutcome?: Omit<SettleTurnInput, "turnId">,
  ): ReverifyTurnResult | undefined {
    return this.#reconcileTurnWithOptionalOutcome(turnId, recoveredOutcome, {
      allowInflightToUnknown: true,
    });
  }

  /**
   * Reconciles any turns still marked `running`, `stopping`, or `unknown` on
   * daemon startup (after an ungraceful previous daemon termination). Checks
   * recorded worker PID/PGID and start ticks: marks `lost` when confirmed
   * exited (or PID-reused), or retains/sets `unknown` when still alive or
   * process evidence is missing/unverifiable.
   */
  reconcileInflightTurnsOnStartup(): readonly Turn[] {
    return this.#inImmediateTransaction(() => {
      const inflightRows = this.#db
        .prepare(
          "SELECT * FROM turns WHERE status IN ('running', 'stopping', 'unknown') ORDER BY started_at ASC",
        )
        .all()
        .map(asPlainRow);

      const updated: Turn[] = [];
      const observedAt = nowIso();

      for (const row of inflightRows) {
        const res = this.#reconcileTurnByProcessInTx(row, observedAt, {
          allowInflightToUnknown: true,
        });
        if (res.changed) {
          updated.push(res.turn);
        }
      }

      return updated;
    });
  }

  closeSession(sessionId: string):
    | { readonly kind: "not_found" }
    | {
        readonly kind: "active_turn";
        readonly turnId: string;
        readonly status: TurnStatus;
      }
    | {
        readonly kind: "closed";
        readonly session: AgentSession;
        readonly milestone: MilestoneEvent;
      } {
    return this.#inImmediateTransaction(() => {
      const rawSession = this.#db
        .prepare("SELECT * FROM sessions WHERE session_id = ?")
        .get(sessionId);
      if (rawSession === undefined) {
        return { kind: "not_found" };
      }
      const session = this.#projectSession(asPlainRow(rawSession));
      if (session.lifecycle !== "open") {
        const lastMilestone = this.#db
          .prepare(
            "SELECT * FROM milestones WHERE session_id = ? ORDER BY sequence DESC LIMIT 1",
          )
          .get(sessionId);
        return {
          kind: "closed",
          session,
          milestone:
            lastMilestone !== undefined
              ? this.#projectMilestone(asPlainRow(lastMilestone))
              : this.#insertMilestoneInTx({
                  sessionId,
                  kind: "session.closed",
                  observedAt: nowIso(),
                  summary: `Session already ${session.lifecycle}`,
                }),
        };
      }

      const activeTurn = this.getActiveTurnForSession(sessionId);
      if (activeTurn !== undefined) {
        return {
          kind: "active_turn",
          turnId: activeTurn.turnId,
          status: activeTurn.status,
        };
      }

      const closedAt = nowIso();
      const closedUpdatedAt = this.#nextSessionUpdatedAtInTx(
        sessionId,
        closedAt,
      );
      this.#db
        .prepare(
          "UPDATE sessions SET lifecycle = 'closed', closed_at = ?, updated_at = ? WHERE session_id = ?",
        )
        .run(closedAt, closedUpdatedAt, sessionId);

      const milestone = this.#insertMilestoneInTx({
        sessionId,
        kind: "session.closed",
        observedAt: closedAt,
        summary: "Session closed",
      });

      const updatedRaw = asPlainRow(
        this.#db
          .prepare("SELECT * FROM sessions WHERE session_id = ?")
          .get(sessionId),
      );
      this.#enqueueSessionByIdInTx(sessionId, closedAt);
      return {
        kind: "closed",
        session: this.#projectSession(updatedRaw),
        milestone,
      };
    });
  }

  finalizeCloseSession(
    input: FinalizeCloseSessionInput,
  ): FinalizeCloseSessionResult {
    return this.#inImmediateTransaction(() => {
      const rawSession = this.#db
        .prepare("SELECT * FROM sessions WHERE session_id = ?")
        .get(input.sessionId);
      if (rawSession === undefined) {
        return { kind: "not_found" };
      }
      const existing = this.#projectSession(asPlainRow(rawSession));
      const observedAt = nowIso();

      if (existing.lifecycle !== "open") {
        if (this.getActiveTurnForSession(input.sessionId) === undefined) {
          this.#releaseWorktreeUserLeaseInTx(input.sessionId, observedAt);
        }
        if (
          input.keepWorktree &&
          this.getActiveTurnForSession(input.sessionId) === undefined
        ) {
          this.#propagateKeepWorktreeFromSharedUserInTx(
            input.sessionId,
            observedAt,
          );
        }
        if (!existing.workspace.worktreeRetained) {
          return {
            kind: "closed",
            session: this.#projectSession(
              asPlainRow(
                this.#db
                  .prepare("SELECT * FROM sessions WHERE session_id = ?")
                  .get(input.sessionId),
              ),
            ),
            changed: false,
          };
        }

        const nextKeepWorktree =
          existing.workspace.keepWorktree || input.keepWorktree;
        const syncedCreator = this.#syncCreatorManagedWorktreeInTx({
          creatorSessionId: input.sessionId,
          keepWorktree: nextKeepWorktree,
          worktreeRetained: input.worktreeRetained,
          ...(input.retentionReason !== undefined
            ? { retentionReason: input.retentionReason }
            : {}),
          ...(input.retentionDetail !== undefined
            ? { retentionDetail: input.retentionDetail }
            : {}),
          ...(input.reclamation !== undefined
            ? { reclamation: input.reclamation }
            : {}),
          allowRetainedFinal: input.allowRetainedFinal === true,
          creatorClosed: true,
          observedAt,
        });
        const shouldUpdateSession =
          syncedCreator !== undefined
            ? syncedCreator.changed
            : nextKeepWorktree !== existing.workspace.keepWorktree ||
              input.worktreeRetained !== existing.workspace.worktreeRetained ||
              input.reclamation !== undefined;
        if (!shouldUpdateSession) {
          return {
            kind: "closed",
            session: this.#projectSession(
              asPlainRow(
                this.#db
                  .prepare("SELECT * FROM sessions WHERE session_id = ?")
                  .get(input.sessionId),
              ),
            ),
            changed: false,
          };
        }
        const closedUpdatedAt = this.#nextSessionUpdatedAtInTx(
          input.sessionId,
          observedAt,
        );
        this.#db
          .prepare(
            `UPDATE sessions SET
              keep_worktree = ?,
              worktree_retained = ?,
              reclaimed_at = COALESCE(?, reclaimed_at),
              reclaimed_commit_hash = COALESCE(?, reclaimed_commit_hash),
              preserved_git_ref = COALESCE(?, preserved_git_ref),
              updated_at = ?
             WHERE session_id = ?`,
          )
          .run(
            (syncedCreator?.keepWorktree ?? nextKeepWorktree) ? 1 : 0,
            (syncedCreator?.worktreeRetained ?? input.worktreeRetained) ? 1 : 0,
            syncedCreator !== undefined
              ? syncedCreator.reclaimedAt
              : (input.reclamation?.reclaimedAt ?? null),
            syncedCreator !== undefined
              ? syncedCreator.reclaimedCommitHash
              : (input.reclamation?.commitHash ?? null),
            syncedCreator !== undefined
              ? syncedCreator.preservedGitRef
              : (input.reclamation?.preservedGitRef ?? null),
            closedUpdatedAt,
            input.sessionId,
          );
        const refreshed = asPlainRow(
          this.#db
            .prepare("SELECT * FROM sessions WHERE session_id = ?")
            .get(input.sessionId),
        );
        let emittedReclamation = false;
        if (
          input.emitWorktreeReclamation === true &&
          syncedCreator?.managedWorktree !== undefined &&
          syncedCreator.changed &&
          this.listActiveWorktreeUserSessionIds(
            syncedCreator.managedWorktree.worktreeId,
          ).length === 0
        ) {
          emittedReclamation = this.#enqueueWorktreeReclamationFactInTx(
            syncedCreator.managedWorktree,
            observedAt,
          );
        }
        if (!emittedReclamation) {
          this.#enqueueSessionByIdInTx(input.sessionId, observedAt);
        }
        return {
          kind: "closed",
          session: this.#projectSession(refreshed),
          changed: false,
        };
      }

      const settledUnknownTurnIds: string[] = [];
      const turnMilestones: MilestoneEvent[] = [];
      if (input.settleUnknownTurn === true) {
        const unknownTurns = this.#db
          .prepare(
            "SELECT turn_id, turn_seq, observation_gaps_json FROM turns WHERE session_id = ? AND status = 'unknown'",
          )
          .all(input.sessionId)
          .map(asPlainRow);
        const abortedError: TurnError = {
          code: "interrupted",
          message: "Execution with unknown state was stopped by forced close.",
        };
        for (const unk of unknownTurns) {
          const unkTurnId = reqStr(unk, "turn_id");
          const unkTurnSeq = reqNum(unk, "turn_seq");
          const lostGaps = mergeObservationGaps(
            parseObservationGapsJson(optStr(unk, "observation_gaps_json")),
            [
              {
                scope: "transcript",
                code: "forced_close_unknown_turn",
                message: abortedError.message,
              },
            ],
          );
          this.#db
            .prepare(
              `UPDATE turns SET
                status = 'lost',
                reply_delivery_status = 'unknown',
                reply_delivery_detail = ?,
                has_transcript_gap = 1,
                observation_gaps_json = ?,
                unknown_reason = NULL,
                unknown_detail = NULL,
                ended_at = COALESCE(ended_at, ?),
                error_json = COALESCE(error_json, ?)
               WHERE turn_id = ?`,
            )
            .run(
              LOST_REPLY_DETAIL,
              lostGaps !== undefined ? JSON.stringify(lostGaps) : null,
              observedAt,
              JSON.stringify(abortedError),
              unkTurnId,
            );
          settledUnknownTurnIds.push(unkTurnId);
          this.#enqueueTurnByIdInTx(unkTurnId, observedAt);
          turnMilestones.push(
            this.#insertMilestoneInTx({
              sessionId: input.sessionId,
              turnId: unkTurnId,
              kind: "turn.status_changed",
              observedAt,
              turnStatus: "lost",
              errorCode: abortedError.code,
              summary: `Turn ${String(unkTurnSeq)} lost after forced close`,
            }),
          );
        }
      }

      const activeTurnFinal = this.getActiveTurnForSession(input.sessionId);
      if (activeTurnFinal !== undefined) {
        throw new Error(
          `Cannot finalize close for session ${input.sessionId} while turn ${activeTurnFinal.turnId} is ${activeTurnFinal.status}`,
        );
      }

      const finalSessionUpdatedAt = this.#nextSessionUpdatedAtInTx(
        input.sessionId,
        observedAt,
      );
      const syncedCreator = this.#syncCreatorManagedWorktreeInTx({
        creatorSessionId: input.sessionId,
        keepWorktree: input.keepWorktree,
        worktreeRetained: input.worktreeRetained,
        ...(input.retentionReason !== undefined
          ? { retentionReason: input.retentionReason }
          : {}),
        ...(input.retentionDetail !== undefined
          ? { retentionDetail: input.retentionDetail }
          : {}),
        ...(input.reclamation !== undefined
          ? { reclamation: input.reclamation }
          : {}),
        allowRetainedFinal: input.allowRetainedFinal === true,
        creatorClosed: true,
        observedAt,
      });
      this.#db
        .prepare(
          `UPDATE sessions SET
            lifecycle = ?,
            keep_worktree = ?,
            worktree_retained = ?,
            reclaimed_at = COALESCE(?, reclaimed_at),
            reclaimed_commit_hash = COALESCE(?, reclaimed_commit_hash),
            preserved_git_ref = COALESCE(?, preserved_git_ref),
            closed_at = ?,
            updated_at = ?
           WHERE session_id = ?`,
        )
        .run(
          input.lifecycle,
          (syncedCreator?.keepWorktree ?? input.keepWorktree) ? 1 : 0,
          (syncedCreator?.worktreeRetained ?? input.worktreeRetained) ? 1 : 0,
          syncedCreator !== undefined
            ? syncedCreator.reclaimedAt
            : (input.reclamation?.reclaimedAt ?? null),
          syncedCreator !== undefined
            ? syncedCreator.reclaimedCommitHash
            : (input.reclamation?.commitHash ?? null),
          syncedCreator !== undefined
            ? syncedCreator.preservedGitRef
            : (input.reclamation?.preservedGitRef ?? null),
          observedAt,
          finalSessionUpdatedAt,
          input.sessionId,
        );
      this.#releaseWorktreeUserLeaseInTx(input.sessionId, observedAt);
      if (input.keepWorktree) {
        this.#propagateKeepWorktreeFromSharedUserInTx(
          input.sessionId,
          observedAt,
        );
      }

      const milestone = this.#insertMilestoneInTx({
        sessionId: input.sessionId,
        kind: "session.closed",
        observedAt,
        summary:
          input.lifecycle === "aborted"
            ? "Session aborted by forced close"
            : "Session closed",
      });

      const updatedRaw = asPlainRow(
        this.#db
          .prepare("SELECT * FROM sessions WHERE session_id = ?")
          .get(input.sessionId),
      );
      this.#enqueueSessionByIdInTx(input.sessionId, observedAt);
      if (
        input.emitWorktreeReclamation !== false &&
        syncedCreator?.managedWorktree !== undefined &&
        this.listActiveWorktreeUserSessionIds(
          syncedCreator.managedWorktree.worktreeId,
        ).length === 0
      ) {
        this.#enqueueWorktreeReclamationFactInTx(
          syncedCreator.managedWorktree,
          observedAt,
        );
      }
      return {
        kind: "closed",
        session: this.#projectSession(updatedRaw),
        changed: true,
        milestone,
        ...(turnMilestones.length > 0 ? { turnMilestones } : {}),
        ...(settledUnknownTurnIds.length > 0 ? { settledUnknownTurnIds } : {}),
      };
    });
  }

  getActiveTurnForSession(sessionId: string): Turn | undefined {
    const raw = this.#db
      .prepare(
        "SELECT * FROM turns WHERE session_id = ? AND status IN ('running', 'stopping', 'unknown') ORDER BY turn_seq DESC LIMIT 1",
      )
      .get(sessionId);
    if (raw === undefined) {
      return undefined;
    }
    const turn = this.#projectTurn(asPlainRow(raw));
    return isTerminalTurnStatus(turn.status) ? undefined : turn;
  }

  /**
   * Returns the active turn ID only when unambiguously running or stopping;
   * `unknown` and terminal turns yield `undefined` so origin attribution never guesses.
   */
  getRunningOrStoppingTurnIdForSession(sessionId: string): string | undefined {
    const raw = this.#db
      .prepare(
        "SELECT turn_id, status FROM turns WHERE session_id = ? AND status IN ('running', 'stopping') ORDER BY turn_seq DESC LIMIT 1",
      )
      .get(sessionId);
    if (raw === undefined) {
      return undefined;
    }
    const row = asPlainRow(raw);
    const turnId = reqStr(row, "turn_id");
    const deferred = this.#pendingDeferredSettlements.get(turnId);
    if (deferred !== undefined && isTerminalTurnStatus(deferred.input.status)) {
      return undefined;
    }
    return turnId;
  }

  getLatestTurnForSession(sessionId: string): Turn | undefined {
    const raw = this.#db
      .prepare(
        "SELECT * FROM turns WHERE session_id = ? ORDER BY turn_seq DESC LIMIT 1",
      )
      .get(sessionId);
    return raw === undefined ? undefined : this.#projectTurn(asPlainRow(raw));
  }

  getTurnWorkerProcess(turnId: string):
    | {
        readonly pid?: number;
        readonly pgid?: number;
        readonly startTicks?: number;
        readonly startedAt?: string;
      }
    | undefined {
    const raw = this.#db
      .prepare(
        "SELECT worker_pid, worker_pgid, worker_start_ticks, worker_started_at FROM turns WHERE turn_id = ?",
      )
      .get(turnId);
    if (raw === undefined) {
      return undefined;
    }
    const row = asPlainRow(raw);
    const pid = optNum(row, "worker_pid");
    const pgid = optNum(row, "worker_pgid");
    const startTicks = optNum(row, "worker_start_ticks");
    const startedAt = optStr(row, "worker_started_at");
    return {
      ...(pid !== undefined ? { pid } : {}),
      ...(pgid !== undefined ? { pgid } : {}),
      ...(startTicks !== undefined ? { startTicks } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
    };
  }

  updateSessionWorkspace(
    sessionId: string,
    patch: {
      readonly keepWorktree?: boolean;
      readonly worktreeRetained?: boolean;
      readonly retentionReason?: WorktreeRetentionReason | null;
      readonly retentionDetail?: string | null;
      readonly reclamation?: WorktreeReclamationEvidence;
      readonly emitWorktreeReclamation?: boolean;
      readonly allowRetainedFinal?: boolean;
    },
  ): AgentSession | undefined {
    return this.#inImmediateTransaction(() => {
      const existingRaw = this.#db
        .prepare("SELECT * FROM sessions WHERE session_id = ?")
        .get(sessionId);
      if (existingRaw === undefined) {
        return undefined;
      }
      const existing = asPlainRow(existingRaw);
      const observedAt = nowIso();
      const prevKeepWorktree = reqNum(existing, "keep_worktree");
      const prevWorktreeRetained = reqNum(existing, "worktree_retained");
      const prevReclaimedAt = optStr(existing, "reclaimed_at") ?? null;
      const prevReclaimedCommitHash =
        optStr(existing, "reclaimed_commit_hash") ?? null;
      const prevPreservedGitRef = optStr(existing, "preserved_git_ref") ?? null;

      const syncedCreator = this.#syncCreatorManagedWorktreeInTx({
        creatorSessionId: sessionId,
        ...(patch.keepWorktree !== undefined
          ? { keepWorktree: patch.keepWorktree }
          : {}),
        ...(patch.worktreeRetained !== undefined
          ? { worktreeRetained: patch.worktreeRetained }
          : {}),
        ...(patch.retentionReason !== undefined
          ? { retentionReason: patch.retentionReason }
          : {}),
        ...(patch.retentionDetail !== undefined
          ? { retentionDetail: patch.retentionDetail }
          : {}),
        ...(patch.reclamation !== undefined
          ? { reclamation: patch.reclamation }
          : {}),
        allowRetainedFinal: patch.allowRetainedFinal === true,
        observedAt,
      });

      const nextKeepWorktree =
        syncedCreator !== undefined
          ? syncedCreator.keepWorktree
            ? 1
            : 0
          : patch.keepWorktree === undefined
            ? prevKeepWorktree
            : patch.keepWorktree
              ? 1
              : 0;
      const nextWorktreeRetained =
        syncedCreator !== undefined
          ? syncedCreator.worktreeRetained
            ? 1
            : 0
          : patch.worktreeRetained === undefined
            ? prevWorktreeRetained
            : patch.worktreeRetained
              ? 1
              : 0;
      const nextReclaimedAt =
        syncedCreator !== undefined
          ? syncedCreator.reclaimedAt
          : patch.reclamation !== undefined
            ? patch.reclamation.reclaimedAt
            : prevReclaimedAt;
      const nextReclaimedCommitHash =
        syncedCreator !== undefined
          ? syncedCreator.reclaimedCommitHash
          : patch.reclamation !== undefined
            ? patch.reclamation.commitHash
            : prevReclaimedCommitHash;
      const nextPreservedGitRef =
        syncedCreator !== undefined
          ? syncedCreator.preservedGitRef
          : patch.reclamation !== undefined
            ? patch.reclamation.preservedGitRef
            : prevPreservedGitRef;

      if (
        !(syncedCreator?.changed === true) &&
        nextKeepWorktree === prevKeepWorktree &&
        nextWorktreeRetained === prevWorktreeRetained &&
        nextReclaimedAt === prevReclaimedAt &&
        nextReclaimedCommitHash === prevReclaimedCommitHash &&
        nextPreservedGitRef === prevPreservedGitRef
      ) {
        return this.#projectSession(existing);
      }

      const updatedAt = this.#nextSessionUpdatedAtInTx(sessionId, observedAt);
      this.#db
        .prepare(
          `UPDATE sessions SET
            keep_worktree = ?,
            worktree_retained = ?,
            reclaimed_at = ?,
            reclaimed_commit_hash = ?,
            preserved_git_ref = ?,
            updated_at = ?
           WHERE session_id = ?`,
        )
        .run(
          nextKeepWorktree,
          nextWorktreeRetained,
          nextReclaimedAt,
          nextReclaimedCommitHash,
          nextPreservedGitRef,
          updatedAt,
          sessionId,
        );
      const updated = asPlainRow(
        this.#db
          .prepare("SELECT * FROM sessions WHERE session_id = ?")
          .get(sessionId),
      );
      const lifecycle = reqStr(updated, "lifecycle");
      let emittedReclamation = false;
      if (
        patch.emitWorktreeReclamation === true &&
        syncedCreator?.managedWorktree !== undefined &&
        syncedCreator.changed &&
        this.listActiveWorktreeUserSessionIds(
          syncedCreator.managedWorktree.worktreeId,
        ).length === 0
      ) {
        emittedReclamation = this.#enqueueWorktreeReclamationFactInTx(
          syncedCreator.managedWorktree,
          updatedAt,
        );
      }
      if (!emittedReclamation || lifecycle === "open") {
        this.#enqueueSessionByIdInTx(sessionId, updatedAt);
      }
      return this.#projectSession(updated);
    });
  }

  /**
   * Records a truthful retained worktree disposition on the creator session
   * when forced close cannot confirm termination, without closing the session
   * or releasing its worktree lease.
   */
  recordWorktreeRetentionAttempt(options: {
    readonly sessionId: string;
    readonly retentionReason: WorktreeRetentionReason;
    readonly retentionDetail: string;
  }): void {
    this.#inImmediateTransaction(() => {
      const mw = this.#getManagedWorktreeRowByCreatorInTx(options.sessionId);
      if (mw === undefined || isTerminalManagedWorktreeState(mw.state)) {
        return;
      }
      const observedAt = nowIso();
      const synced = this.#syncCreatorManagedWorktreeInTx({
        creatorSessionId: options.sessionId,
        worktreeRetained: true,
        retentionReason: options.retentionReason,
        retentionDetail: options.retentionDetail,
        observedAt,
      });
      if (synced?.managedWorktree !== undefined && synced.changed) {
        this.#enqueueWorktreeReclamationFactInTx(
          synced.managedWorktree,
          observedAt,
        );
      }
    });
  }

  getManagedWorktreeByPath(
    worktreePath: string,
  ): ManagedWorktreeRecord | undefined {
    const targetCanonical = canonicalizePath(worktreePath);
    const raw = this.#db
      .prepare(
        "SELECT * FROM managed_worktrees WHERE worktree_path = ? LIMIT 1",
      )
      .get(targetCanonical);
    return raw === undefined
      ? undefined
      : this.#projectManagedWorktree(asPlainRow(raw));
  }

  getManagedWorktreeByCreator(
    creatorSessionId: string,
  ): ManagedWorktreeRecord | undefined {
    return this.#getManagedWorktreeRowByCreatorInTx(creatorSessionId);
  }

  getManagedWorktreeForSession(
    sessionId: string,
  ): ManagedWorktreeRecord | undefined {
    const raw = this.#db
      .prepare(
        `SELECT mw.*
         FROM worktree_users wu
         JOIN managed_worktrees mw ON mw.worktree_id = wu.worktree_id
         WHERE wu.session_id = ?
         LIMIT 1`,
      )
      .get(sessionId);
    return raw === undefined
      ? undefined
      : this.#projectManagedWorktree(asPlainRow(raw));
  }

  listWorktreeUsers(
    worktreeId: string,
    options?: { readonly activeOnly?: boolean },
  ): readonly WorktreeUserRecord[] {
    const sql =
      options?.activeOnly === true
        ? "SELECT * FROM worktree_users WHERE worktree_id = ? AND released_at IS NULL ORDER BY attached_at ASC, session_id ASC"
        : "SELECT * FROM worktree_users WHERE worktree_id = ? ORDER BY attached_at ASC, session_id ASC";
    return this.#db
      .prepare(sql)
      .all(worktreeId)
      .map((row) => this.#projectWorktreeUser(asPlainRow(row)));
  }

  listActiveWorktreeUserSessionIds(
    worktreeId: string,
    options?: { readonly excludeSessionId?: string },
  ): readonly string[] {
    const rows = this.#db
      .prepare(
        `SELECT wu.session_id
         FROM worktree_users wu
         JOIN sessions s ON s.session_id = wu.session_id
         WHERE wu.worktree_id = ?
           AND (
             wu.released_at IS NULL
             OR s.lifecycle = 'open'
             OR EXISTS (
               SELECT 1 FROM turns t
               WHERE t.session_id = wu.session_id
                 AND t.status IN ('running', 'stopping', 'unknown')
             )
           )
         ORDER BY wu.attached_at ASC, wu.session_id ASC`,
      )
      .all(worktreeId);
    const ids: string[] = [];
    for (const raw of rows) {
      const sid = reqStr(asPlainRow(raw), "session_id");
      if (sid !== options?.excludeSessionId) {
        ids.push(sid);
      }
    }
    return ids;
  }

  /**
   * Lists managed worktrees whose state is neither `reclaimed` nor `retained_final`,
   * optionally filtered by archive destination for Hub-switch blocking checks.
   */
  listUnreclaimedManagedWorktrees(options?: {
    readonly archiveMode?: ArchiveMode;
    readonly archiveHubUrl?: string;
  }): readonly ManagedWorktreeRecord[] {
    const clauses: string[] = ["state NOT IN ('reclaimed', 'retained_final')"];
    const params: SQLInputValue[] = [];
    if (options?.archiveMode !== undefined) {
      clauses.push("archive_mode = ?");
      params.push(options.archiveMode);
    }
    if (options?.archiveHubUrl !== undefined) {
      clauses.push("archive_hub_url = ?");
      params.push(canonicalizeRequiredHubUrl(options.archiveHubUrl));
    }
    return this.#db
      .prepare(
        `SELECT * FROM managed_worktrees WHERE ${clauses.join(" AND ")} ORDER BY updated_at ASC`,
      )
      .all(...params)
      .map((row) => this.#projectManagedWorktree(asPlainRow(row)));
  }

  listSessionsWithRetainedWorktrees(): readonly AgentSession[] {
    const rows = this.#db
      .prepare(
        `SELECT s.*
         FROM managed_worktrees mw
         JOIN sessions s ON s.session_id = mw.creator_session_id
         WHERE mw.state != 'reclaimed'
         ORDER BY mw.updated_at ASC`,
      )
      .all();
    return rows.map((row) => this.#projectSession(asPlainRow(row)));
  }

  isKnownWorktreePath(candidatePath: string): boolean {
    const targetCanonical = canonicalizePath(candidatePath);
    const managed = this.#db
      .prepare(
        "SELECT 1 AS present FROM managed_worktrees WHERE worktree_path = ? LIMIT 1",
      )
      .get(targetCanonical);
    if (managed !== undefined) {
      return true;
    }
    const rows = this.#db
      .prepare(
        "SELECT worktree_path FROM sessions WHERE worktree_path IS NOT NULL",
      )
      .all();
    for (const row of rows) {
      const worktreePath = optStr(asPlainRow(row), "worktree_path");
      if (
        worktreePath !== undefined &&
        canonicalizePath(worktreePath) === targetCanonical
      ) {
        return true;
      }
    }
    return false;
  }

  getSessionInheritedWorktreePath(
    sessionId: string,
    worktreesDir: string,
  ): string | undefined {
    const managedRow = this.#db
      .prepare(
        `SELECT mw.worktree_path
         FROM worktree_users wu
         JOIN managed_worktrees mw ON mw.worktree_id = wu.worktree_id
         WHERE wu.session_id = ? AND wu.role = 'shared_user'
         LIMIT 1`,
      )
      .get(sessionId);
    if (managedRow !== undefined) {
      return canonicalizePath(reqStr(asPlainRow(managedRow), "worktree_path"));
    }
    const row = this.#db
      .prepare(
        "SELECT workspace_mode, effective_cwd, inherited_worktree_path FROM sessions WHERE session_id = ?",
      )
      .get(sessionId);
    if (row === undefined) {
      return undefined;
    }
    const plain = asPlainRow(row);
    if (optStr(plain, "workspace_mode") !== "inherit") {
      return undefined;
    }
    const stored = optStr(plain, "inherited_worktree_path");
    if (stored !== undefined) {
      return canonicalizePath(stored);
    }
    const effectiveCwd = optStr(plain, "effective_cwd");
    if (effectiveCwd === undefined) {
      return undefined;
    }
    const candidate = findManagedWorktreeRoot(effectiveCwd, worktreesDir);
    if (candidate === undefined) {
      return undefined;
    }
    const managed = this.getManagedWorktreeByPath(candidate);
    return managed?.state === "retained_final" ? undefined : candidate;
  }

  findWorktreeOwnerSession(worktreePath: string): AgentSession | undefined {
    const managed = this.getManagedWorktreeByPath(worktreePath);
    if (managed !== undefined) {
      return managed.state === "retained_final"
        ? undefined
        : this.getSession(managed.creatorSessionId);
    }
    const targetCanonical = canonicalizePath(worktreePath);
    const fastRow = this.#db
      .prepare(
        "SELECT * FROM sessions WHERE workspace_mode = 'worktree' AND worktree_path IN (?, ?) ORDER BY created_at DESC LIMIT 1",
      )
      .get(worktreePath, targetCanonical);
    if (fastRow !== undefined) {
      return this.#projectSession(asPlainRow(fastRow));
    }
    const rows = this.#db
      .prepare(
        "SELECT * FROM sessions WHERE workspace_mode = 'worktree' AND worktree_path IS NOT NULL ORDER BY created_at DESC",
      )
      .all();
    for (const row of rows) {
      const plain = asPlainRow(row);
      const rowWt = optStr(plain, "worktree_path");
      if (rowWt !== undefined && canonicalizePath(rowWt) === targetCanonical) {
        return this.#projectSession(plain);
      }
    }
    return undefined;
  }

  listActiveWorktreeUsers(options: {
    readonly worktreePath: string;
    readonly worktreesDir: string;
    readonly excludeSessionId?: string;
  }): readonly AgentSession[] {
    const targetCanonical = canonicalizePath(options.worktreePath);
    const seen = new Set<string>();
    const matches: AgentSession[] = [];

    const managed = this.getManagedWorktreeByPath(targetCanonical);
    if (managed !== undefined) {
      if (managed.state === "retained_final") {
        return [];
      }
      const userIds = this.listActiveWorktreeUserSessionIds(
        managed.worktreeId,
        options.excludeSessionId !== undefined
          ? { excludeSessionId: options.excludeSessionId }
          : undefined,
      );
      for (const sid of userIds) {
        const session = this.getSession(sid);
        if (session !== undefined && !seen.has(sid)) {
          seen.add(sid);
          matches.push(session);
        }
      }
    }

    const rows = this.#db
      .prepare(
        `SELECT * FROM sessions
         WHERE lifecycle = 'open'
            OR EXISTS (
              SELECT 1 FROM turns
              WHERE turns.session_id = sessions.session_id
                AND turns.status IN ('running', 'stopping', 'unknown')
            )
         ORDER BY created_at ASC`,
      )
      .all();
    for (const rawRow of rows) {
      const plain = asPlainRow(rawRow);
      const sessionId = reqStr(plain, "session_id");
      if (sessionId === options.excludeSessionId || seen.has(sessionId)) {
        continue;
      }
      const rowWt = optStr(plain, "worktree_path");
      const rowInherited = optStr(plain, "inherited_worktree_path");
      const matchesDirect =
        (rowWt !== undefined && canonicalizePath(rowWt) === targetCanonical) ||
        (rowInherited !== undefined &&
          canonicalizePath(rowInherited) === targetCanonical);
      if (matchesDirect) {
        seen.add(sessionId);
        matches.push(this.#projectSession(plain));
        continue;
      }
      if (
        optStr(plain, "workspace_mode") === "inherit" &&
        rowInherited === undefined
      ) {
        const effectiveCwd = optStr(plain, "effective_cwd");
        if (
          effectiveCwd !== undefined &&
          findManagedWorktreeRoot(effectiveCwd, options.worktreesDir) ===
            targetCanonical
        ) {
          seen.add(sessionId);
          matches.push(this.#projectSession(plain));
        }
      }
    }
    return matches;
  }

  getAllSessionIds(): readonly string[] {
    return this.#db
      .prepare("SELECT session_id FROM sessions")
      .all()
      .map((row) => reqStr(asPlainRow(row), "session_id"));
  }

  listSessionsPage(options: {
    readonly repoRoot?: string;
    readonly requestedCwd?: string;
    readonly allRepos: boolean;
    readonly includeClosed: boolean;
    readonly status?: AgentSessionSummaryStatus;
    readonly harness?: string;
    readonly limit?: number;
    readonly cursor?: string;
  }):
    | {
        readonly ok: true;
        readonly items: readonly AgentSession[];
        readonly nextCursor?: string;
      }
    | {
        readonly ok: false;
        readonly code: "INVALID_CURSOR" | "INVALID_ARGUMENT";
        readonly message: string;
      } {
    if (
      options.limit !== undefined &&
      (!Number.isSafeInteger(options.limit) ||
        options.limit < 1 ||
        options.limit > MAX_PAGE_LIMIT)
    ) {
      return {
        ok: false,
        code: "INVALID_ARGUMENT",
        message: `Option 'limit' must be an integer between 1 and ${String(MAX_PAGE_LIMIT)}.`,
      };
    }

    let cursorKey: { readonly c: string; readonly s: string } | undefined;
    if (options.cursor !== undefined) {
      cursorKey = decodeCanonicalCursor(options.cursor, sessionsCursorSchema);
      if (cursorKey === undefined) {
        return {
          ok: false,
          code: "INVALID_CURSOR",
          message: "Invalid session list pagination cursor.",
        };
      }
    }

    const effectiveIncludeClosed =
      options.includeClosed ||
      options.status === "closed" ||
      options.status === "aborted";
    const effectiveLimit = options.limit ?? DEFAULT_PAGE_LIMIT;

    const clauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (!effectiveIncludeClosed) {
      clauses.push("lifecycle = 'open'");
    }
    if (!options.allRepos) {
      if (options.repoRoot !== undefined) {
        clauses.push("repo_root = ?");
        params.push(options.repoRoot);
      } else if (options.requestedCwd !== undefined) {
        clauses.push("requested_cwd = ?");
        params.push(options.requestedCwd);
      }
    }
    if (options.harness !== undefined) {
      clauses.push("harness = ?");
      params.push(options.harness);
    }
    if (cursorKey !== undefined) {
      clauses.push("(created_at < ? OR (created_at = ? AND session_id < ?))");
      params.push(cursorKey.c, cursorKey.c, cursorKey.s);
    }

    // Normal path: push summaryStatus filtering and LIMIT (limit + 1) directly into SQL.
    // Fallback path only runs while disk-full deferred settlements override persisted turn status in memory.
    if (this.#pendingDeferredSettlements.size === 0) {
      if (options.status !== undefined) {
        if (options.status === "closed" || options.status === "aborted") {
          clauses.push("lifecycle = ?");
          params.push(options.status);
        } else if (options.status === "created") {
          clauses.push(
            "lifecycle = 'open' AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.session_id = sessions.session_id)",
          );
        } else if (options.status === "idle") {
          clauses.push(
            "lifecycle = 'open' AND (SELECT t.status FROM turns t WHERE t.session_id = sessions.session_id ORDER BY t.turn_seq DESC LIMIT 1) = 'completed'",
          );
        } else {
          clauses.push(
            "lifecycle = 'open' AND (SELECT t.status FROM turns t WHERE t.session_id = sessions.session_id ORDER BY t.turn_seq DESC LIMIT 1) = ?",
          );
          params.push(options.status);
        }
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const sql = `SELECT * FROM sessions ${where} ORDER BY created_at DESC, session_id DESC LIMIT ?`;
      params.push(effectiveLimit + 1);
      const rows = this.#db.prepare(sql).all(...params);
      const hasMore = rows.length > effectiveLimit;
      const pageRows = hasMore ? rows.slice(0, effectiveLimit) : rows;
      const pageItems = pageRows.map((row) =>
        this.#projectSession(asPlainRow(row)),
      );
      if (hasMore && pageItems.length > 0) {
        const last = pageItems.at(-1)!;
        const nextCursor = Buffer.from(
          JSON.stringify({ c: last.createdAt, s: last.sessionId }),
          "utf8",
        ).toString("base64url");
        return { ok: true, items: pageItems, nextCursor };
      }
      return { ok: true, items: pageItems };
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const sql = `SELECT * FROM sessions ${where} ORDER BY created_at DESC, session_id DESC`;
    const matches: AgentSession[] = [];
    for (const row of this.#db.prepare(sql).all(...params)) {
      const session = this.#projectSession(asPlainRow(row));
      if (
        options.status !== undefined &&
        session.summaryStatus !== options.status
      ) {
        continue;
      }
      matches.push(session);
      if (matches.length > effectiveLimit) {
        break;
      }
    }

    if (matches.length > effectiveLimit) {
      const pageItems = matches.slice(0, effectiveLimit);
      const last = pageItems.at(-1)!;
      const nextCursor = Buffer.from(
        JSON.stringify({ c: last.createdAt, s: last.sessionId }),
        "utf8",
      ).toString("base64url");
      return { ok: true, items: pageItems, nextCursor };
    }

    return { ok: true, items: matches };
  }

  /**
   * Lists compact turn summaries for `sessionId` in ascending `turn_seq` order
   * using keyset pagination (`WHERE session_id = ? AND turn_seq > ? LIMIT limit + 1`).
   * Verifies session existence before decoding `cursor`.
   */
  listTurnsPage(options: {
    readonly sessionId: string;
    readonly limit?: number;
    readonly cursor?: string;
  }):
    | {
        readonly ok: true;
        readonly sessionId: string;
        readonly items: readonly TurnSummary[];
        readonly nextCursor?: string;
      }
    | {
        readonly ok: false;
        readonly status: 400 | 404;
        readonly code:
          | "SESSION_NOT_FOUND"
          | "INVALID_CURSOR"
          | "INVALID_ARGUMENT";
        readonly message: string;
      } {
    if (
      options.limit !== undefined &&
      (!Number.isSafeInteger(options.limit) ||
        options.limit < 1 ||
        options.limit > MAX_PAGE_LIMIT)
    ) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_ARGUMENT",
        message: `Option 'limit' must be an integer between 1 and ${String(MAX_PAGE_LIMIT)}.`,
      };
    }

    if (this.getSessionHeader(options.sessionId) === undefined) {
      return {
        ok: false,
        status: 404,
        code: "SESSION_NOT_FOUND",
        message: `Session '${options.sessionId}' not found.`,
      };
    }

    let afterTurnSeq: number | undefined;
    if (options.cursor !== undefined) {
      const parsedCursor = decodeCanonicalCursor(
        options.cursor,
        turnsCursorSchema,
      );
      if (
        parsedCursor === undefined ||
        parsedCursor.scopeId !== options.sessionId
      ) {
        return {
          ok: false,
          status: 400,
          code: "INVALID_CURSOR",
          message: "Invalid pagination cursor.",
        };
      }
      afterTurnSeq = parsedCursor.turnSeq;
    }

    const effectiveLimit = options.limit ?? DEFAULT_PAGE_LIMIT;
    const params: SQLInputValue[] = [options.sessionId];
    const cursorClause =
      afterTurnSeq !== undefined ? " AND t.turn_seq > ?" : "";
    if (afterTurnSeq !== undefined) {
      params.push(afterTurnSeq);
    }
    params.push(effectiveLimit + 1);

    const rows = this.#db
      .prepare(
        `SELECT
          t.turn_id,
          t.session_id,
          t.turn_seq,
          t.background_of_turn_id,
          t.status,
          t.daemon_version,
          t.reply_delivery_status,
          t.reply_delivery_detail,
          t.requested_harness,
          t.requested_model,
          t.requested_effort,
          t.effort_selection,
          t.observed_harness_version,
          t.observed_provider,
          t.observed_model,
          t.observed_effort,
          t.observed_native_session_id,
          t.target_divergence_json,
          t.dispatch_origin_session_id,
          t.dispatch_origin_turn_id,
          t.result_blob_hash,
          t.error_json,
          t.has_transcript_gap,
          t.observation_gaps_json,
          t.started_at,
          t.ended_at,
          COALESCE(pb.byte_length, 0) AS prompt_byte_length,
          COALESCE(rb.byte_length, 0) AS result_byte_length,
          rb.blob_hash AS result_blob_present
         FROM turns t
         LEFT JOIN transcript_blobs pb ON pb.blob_hash = t.prompt_blob_hash
         LEFT JOIN transcript_blobs rb ON rb.blob_hash = t.result_blob_hash
         WHERE t.session_id = ?${cursorClause}
         ORDER BY t.turn_seq ASC
         LIMIT ?`,
      )
      .all(...params)
      .map(asPlainRow);

    const hasMore = rows.length > effectiveLimit;
    const pageRows = hasMore ? rows.slice(0, effectiveLimit) : rows;
    const items: TurnSummary[] = pageRows.map((row) => {
      const meta = this.#projectTurnMetadata(row);
      const deferred = this.#pendingDeferredSettlements.get(meta.turnId);
      const resultBlobHash = optStr(row, "result_blob_hash");
      const resultBlobPresent = optStr(row, "result_blob_present");
      if (
        deferred === undefined &&
        resultBlobHash !== undefined &&
        resultBlobPresent === undefined
      ) {
        const readGap: ObservationGap = {
          scope: "reply",
          code: "reply_read_failed",
          message: READ_FAILED_REPLY_DETAIL,
        };
        const mergedGaps = mergeObservationGaps(meta.observationGaps, [
          readGap,
        ]);
        return {
          ...meta,
          replyDeliveryStatus: "delivery_failed",
          replyDeliveryDetail: READ_FAILED_REPLY_DETAIL,
          hasTranscriptGap: true,
          ...(mergedGaps !== undefined ? { observationGaps: mergedGaps } : {}),
          hasPromptText: reqNum(row, "prompt_byte_length") > 0,
          hasResultText: false,
        };
      }
      return {
        ...meta,
        hasPromptText: reqNum(row, "prompt_byte_length") > 0,
        hasResultText:
          deferred === undefined && reqNum(row, "result_byte_length") > 0,
      };
    });

    const last = items.at(-1);
    const nextCursor =
      hasMore && last !== undefined
        ? encodeCanonicalCursor({
            kind: "turns",
            scope: "session",
            scopeId: options.sessionId,
            turnSeq: last.turnSeq,
          })
        : undefined;

    return {
      ok: true,
      sessionId: options.sessionId,
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  getSession(sessionId: string): AgentSession | undefined {
    const row = this.#db
      .prepare("SELECT * FROM sessions WHERE session_id = ?")
      .get(sessionId);
    return row === undefined
      ? undefined
      : this.#projectSession(asPlainRow(row));
  }

  /** Reads lightweight session identity and lifecycle without fetching turns or transcript data. */
  getSessionHeader(sessionId: string):
    | {
        readonly sessionId: string;
        readonly lifecycle: AgentSessionLifecycle;
      }
    | undefined {
    const raw = this.#db
      .prepare(
        "SELECT session_id, lifecycle FROM sessions WHERE session_id = ?",
      )
      .get(sessionId);
    if (raw === undefined) {
      return undefined;
    }
    const row = asPlainRow(raw);
    return {
      sessionId: reqStr(row, "session_id"),
      lifecycle: parseLifecycle(reqStr(row, "lifecycle")),
    };
  }

  getTurn(turnId: string): Turn | undefined {
    const row = this.#db
      .prepare("SELECT * FROM turns WHERE turn_id = ?")
      .get(turnId);
    return row === undefined ? undefined : this.#projectTurn(asPlainRow(row));
  }

  /** Reads lightweight turn identity, parent session, and status without loading prompt/result blobs. */
  getTurnHeader(turnId: string):
    | {
        readonly turnId: string;
        readonly sessionId: string;
        readonly status: TurnStatus;
      }
    | undefined {
    const raw = this.#db
      .prepare(
        "SELECT turn_id, session_id, status FROM turns WHERE turn_id = ?",
      )
      .get(turnId);
    if (raw === undefined) {
      return undefined;
    }
    const row = asPlainRow(raw);
    const deferred = this.#pendingDeferredSettlements.get(turnId);
    return {
      turnId: reqStr(row, "turn_id"),
      sessionId: reqStr(row, "session_id"),
      status: deferred?.input.status ?? parseTurnStatus(reqStr(row, "status")),
    };
  }

  getTurnsForIds(turnIds: readonly string[]): readonly Turn[] {
    const result: Turn[] = [];
    const stmt = this.#db.prepare("SELECT * FROM turns WHERE turn_id = ?");
    for (const id of turnIds) {
      const row = stmt.get(id);
      if (row !== undefined) {
        result.push(this.#projectTurn(asPlainRow(row)));
      }
    }
    return result;
  }

  getSessionStatus(sessionId: string):
    | {
        readonly session: AgentSession;
        readonly latestTurn?: Turn;
        readonly toolCallsCount: number;
        readonly transcriptGapsCount: number;
      }
    | undefined {
    this.flushDeferredGapsIfSpaceAvailable();
    const session = this.getSession(sessionId);
    if (session === undefined) {
      return undefined;
    }
    const latestTurnRow = this.#db
      .prepare(
        "SELECT * FROM turns WHERE session_id = ? ORDER BY turn_seq DESC LIMIT 1",
      )
      .get(sessionId);
    const latestTurn =
      latestTurnRow !== undefined
        ? this.#projectTurn(asPlainRow(latestTurnRow))
        : undefined;
    const toolCallsRow = asPlainRow(
      this.#db
        .prepare("SELECT COUNT(*) AS cnt FROM tool_calls WHERE session_id = ?")
        .get(sessionId),
    );
    const gapsRow = asPlainRow(
      this.#db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM transcript_entries WHERE session_id = ? AND (${TRANSCRIPT_GAP_PREDICATE})`,
        )
        .get(sessionId),
    );
    const deferredCount = this.#pendingDeferredGaps.filter(
      (g) => g.sessionId === sessionId,
    ).length;

    return {
      session,
      ...(latestTurn !== undefined ? { latestTurn } : {}),
      toolCallsCount: reqNum(toolCallsRow, "cnt"),
      transcriptGapsCount: reqNum(gapsRow, "cnt") + deferredCount,
    };
  }

  getTurnStatus(turnId: string):
    | {
        readonly session: AgentSession;
        readonly turn: Turn;
        readonly toolCallsCount: number;
      }
    | undefined {
    this.flushDeferredGapsIfSpaceAvailable();
    const turn = this.getTurn(turnId);
    if (turn === undefined) {
      return undefined;
    }
    const session = this.getSession(turn.sessionId);
    if (session === undefined) {
      return undefined;
    }
    const toolCallsRow = asPlainRow(
      this.#db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM tool_calls WHERE session_id = ? AND turn_id = ?",
        )
        .get(session.sessionId, turnId),
    );

    return {
      session,
      turn,
      toolCallsCount: reqNum(toolCallsRow, "cnt"),
    };
  }

  getMilestones(
    sessionId: string,
    options: {
      readonly turnId?: string;
      readonly tail?: number;
      readonly afterSeq?: number;
    },
  ): readonly MilestoneEvent[] {
    if (
      options.tail !== undefined &&
      (!Number.isSafeInteger(options.tail) ||
        options.tail < 1 ||
        options.tail > MAX_MILESTONES_TAIL)
    ) {
      throw new RangeError(
        `tail must be an integer between 1 and ${String(MAX_MILESTONES_TAIL)}.`,
      );
    }
    if (
      options.afterSeq !== undefined &&
      (!Number.isSafeInteger(options.afterSeq) ||
        options.afterSeq < 0 ||
        options.afterSeq > MAX_MILESTONE_AFTER_SEQ)
    ) {
      throw new RangeError("afterSeq must be a non-negative safe integer.");
    }

    const conditions = ["session_id = ?"];
    const params: SQLInputValue[] = [sessionId];
    if (options.turnId !== undefined) {
      conditions.push("turn_id = ?");
      params.push(options.turnId);
    }
    if (options.afterSeq !== undefined) {
      conditions.push("sequence > ?");
      params.push(options.afterSeq);
    }
    const whereClause = conditions.join(" AND ");

    if (options.tail !== undefined) {
      const rows = this.#db
        .prepare(
          `SELECT * FROM milestones WHERE ${whereClause} ORDER BY sequence DESC LIMIT ?`,
        )
        .all(...params, options.tail)
        .map((row) => this.#projectMilestone(asPlainRow(row)));
      return rows.toReversed();
    }
    return this.#db
      .prepare(
        `SELECT * FROM milestones WHERE ${whereClause} ORDER BY sequence ASC`,
      )
      .all(...params)
      .map((row) => this.#projectMilestone(asPlainRow(row)));
  }

  /**
   * Lists transcript entry index items for a session or turn in `sequence ASC`
   * order using native SQL keyset pagination (`LIMIT limit + 1`).
   */
  listTranscriptPage(options: {
    readonly scope: "session" | "turn";
    readonly sessionId: string;
    readonly turnId?: string;
    readonly limit?: number;
    readonly cursor?: string;
  }):
    | { readonly ok: true; readonly page: TranscriptPageResponse }
    | {
        readonly ok: false;
        readonly code: "INVALID_CURSOR" | "INVALID_ARGUMENT";
        readonly message: string;
      } {
    this.flushDeferredGapsIfSpaceAvailable();
    if (
      options.limit !== undefined &&
      (!Number.isSafeInteger(options.limit) ||
        options.limit < 1 ||
        options.limit > MAX_PAGE_LIMIT)
    ) {
      return {
        ok: false,
        code: "INVALID_ARGUMENT",
        message: `Option 'limit' must be an integer between 1 and ${String(MAX_PAGE_LIMIT)}.`,
      };
    }

    const expectedScopeId =
      options.scope === "turn"
        ? (options.turnId ?? options.sessionId)
        : options.sessionId;
    let cursorKey: z.output<typeof transcriptCursorSchema> | undefined;
    if (options.cursor !== undefined) {
      const decoded = decodeScopedPaginationCursor(
        options.cursor,
        transcriptCursorSchema,
        options.scope,
        expectedScopeId,
      );
      if (!decoded.ok) {
        return decoded;
      }
      cursorKey = decoded.data;
    }

    const effectiveLimit = options.limit ?? DEFAULT_PAGE_LIMIT;
    const clauses: string[] = ["session_id = ?"];
    const params: SQLInputValue[] = [options.sessionId];
    if (options.scope === "turn" && options.turnId !== undefined) {
      clauses.push("turn_id = ?");
      params.push(options.turnId);
    }
    if (cursorKey !== undefined) {
      clauses.push("sequence > ?");
      params.push(cursorKey.sequence);
    }
    params.push(effectiveLimit + 1);

    const rows = this.#db
      .prepare(
        `SELECT * FROM transcript_entries
         WHERE ${clauses.join(" AND ")}
         ORDER BY sequence ASC
         LIMIT ?`,
      )
      .all(...params)
      .map(asPlainRow);

    const hasMore = rows.length > effectiveLimit;
    const pageRows = hasMore ? rows.slice(0, effectiveLimit) : rows;
    const items = pageRows.map((row) => this.#projectTranscriptEntryIndex(row));
    const nextCursor =
      hasMore && items.length > 0
        ? Buffer.from(
            JSON.stringify({
              kind: "transcript",
              scope: options.scope,
              scopeId: expectedScopeId,
              sequence: items.at(-1)!.sequence,
            }),
            "utf8",
          ).toString("base64url")
        : undefined;

    return {
      ok: true,
      page: {
        sessionId: options.sessionId,
        ...(options.scope === "turn" && options.turnId !== undefined
          ? { turnId: options.turnId }
          : {}),
        items,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      },
    };
  }

  /**
   * Lists tool calls for a session or turn in `(started_at_ms ASC, tool_call_id ASC)`
   * order using native SQL keyset pagination (`LIMIT limit + 1`).
   */
  listToolCallsPage(options: {
    readonly scope: "session" | "turn";
    readonly sessionId: string;
    readonly turnId?: string;
    readonly limit?: number;
    readonly cursor?: string;
  }):
    | { readonly ok: true; readonly page: ToolsPageResponse }
    | {
        readonly ok: false;
        readonly code: "INVALID_CURSOR" | "INVALID_ARGUMENT";
        readonly message: string;
      } {
    if (
      options.limit !== undefined &&
      (!Number.isSafeInteger(options.limit) ||
        options.limit < 1 ||
        options.limit > MAX_PAGE_LIMIT)
    ) {
      return {
        ok: false,
        code: "INVALID_ARGUMENT",
        message: `Option 'limit' must be an integer between 1 and ${String(MAX_PAGE_LIMIT)}.`,
      };
    }

    const expectedScopeId =
      options.scope === "turn"
        ? (options.turnId ?? options.sessionId)
        : options.sessionId;
    let cursorKey: z.output<typeof toolsCursorSchema> | undefined;
    if (options.cursor !== undefined) {
      const decoded = decodeScopedPaginationCursor(
        options.cursor,
        toolsCursorSchema,
        options.scope,
        expectedScopeId,
      );
      if (!decoded.ok) {
        return decoded;
      }
      cursorKey = decoded.data;
    }

    const effectiveLimit = options.limit ?? DEFAULT_PAGE_LIMIT;
    const clauses: string[] = ["session_id = ?"];
    const params: SQLInputValue[] = [options.sessionId];
    if (options.scope === "turn" && options.turnId !== undefined) {
      clauses.push("turn_id = ?");
      params.push(options.turnId);
    }
    if (cursorKey !== undefined) {
      clauses.push(
        "(started_at_ms > ? OR (started_at_ms = ? AND tool_call_id > ?))",
      );
      params.push(
        cursorKey.startedAtMs,
        cursorKey.startedAtMs,
        cursorKey.toolCallId,
      );
    }
    params.push(effectiveLimit + 1);

    const rows = this.#db
      .prepare(
        `SELECT * FROM tool_calls
         WHERE ${clauses.join(" AND ")}
         ORDER BY started_at_ms ASC, tool_call_id ASC
         LIMIT ?`,
      )
      .all(...params)
      .map(asPlainRow);

    const hasMore = rows.length > effectiveLimit;
    const pageRows = hasMore ? rows.slice(0, effectiveLimit) : rows;
    const projected = pageRows.map((row) => this.#projectToolCall(row));
    const childrenByParent = this.#loadChildToolCallIdsByParent(
      options.sessionId,
      projected.map((tc) => tc.toolCallId),
    );
    const items: TranscriptToolCall[] = projected.map((tc) => ({
      ...tc,
      childToolCallIds: childrenByParent.get(tc.toolCallId) ?? [],
    }));

    let nextCursor: string | undefined;
    if (hasMore && pageRows.length > 0) {
      const lastRow = pageRows.at(-1)!;
      const lastItem = projected.at(-1)!;
      const lastStartedAtMs =
        optNum(lastRow, "started_at_ms") ?? toEpochMs(lastItem.startedAt);
      nextCursor = Buffer.from(
        JSON.stringify({
          kind: "tools",
          scope: options.scope,
          scopeId: expectedScopeId,
          startedAtMs: lastStartedAtMs,
          toolCallId: lastItem.toolCallId,
        }),
        "utf8",
      ).toString("base64url");
    }

    return {
      ok: true,
      page: {
        sessionId: options.sessionId,
        ...(options.scope === "turn" && options.turnId !== undefined
          ? { turnId: options.turnId }
          : {}),
        items,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      },
    };
  }

  /**
   * Resolves a single tool call detail by `(sessionId, toolCallId)` and optional
   * `turnId` ownership verification using only explicit entry links.
   */
  getToolCallDetail(options: {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly toolCallId: string;
  }): LocalToolCallLookupOutcome {
    this.flushDeferredGapsIfSpaceAvailable();
    const rawTool = this.#db
      .prepare(
        "SELECT * FROM tool_calls WHERE session_id = ? AND tool_call_id = ?",
      )
      .get(options.sessionId, options.toolCallId);
    if (rawTool === undefined) {
      return { kind: "tool_call_not_found" };
    }
    const toolRow = asPlainRow(rawTool);
    const baseToolCall = this.#projectToolCall(toolRow);
    if (
      options.turnId !== undefined &&
      baseToolCall.turnId !== options.turnId
    ) {
      return {
        kind: "turn_mismatch",
        sessionId: options.sessionId,
        actualTurnId: baseToolCall.turnId,
      };
    }

    const childToolCallIds =
      this.#loadChildToolCallIdsByParent(baseToolCall.sessionId, [
        baseToolCall.toolCallId,
      ]).get(baseToolCall.toolCallId) ?? [];
    const transcriptToolCall: TranscriptToolCall = {
      ...baseToolCall,
      childToolCallIds,
    };

    const candidateRowsById = new Map<string, SqlRow>();
    const byToolCallRows = this.#db
      .prepare(
        `SELECT * FROM transcript_entries
         WHERE session_id = ? AND turn_id = ? AND tool_call_id = ?
         ORDER BY sequence ASC`,
      )
      .all(baseToolCall.sessionId, baseToolCall.turnId, baseToolCall.toolCallId)
      .map(asPlainRow);
    for (const row of byToolCallRows) {
      candidateRowsById.set(reqStr(row, "entry_id"), row);
    }
    for (const linkedEntryId of [
      baseToolCall.inputEntryId,
      baseToolCall.outputEntryId,
    ]) {
      if (linkedEntryId === undefined || candidateRowsById.has(linkedEntryId)) {
        continue;
      }
      const rawEntry = this.#db
        .prepare("SELECT * FROM transcript_entries WHERE entry_id = ?")
        .get(linkedEntryId);
      if (rawEntry !== undefined) {
        const entryRow = asPlainRow(rawEntry);
        candidateRowsById.set(reqStr(entryRow, "entry_id"), entryRow);
      }
    }

    const candidates = [...candidateRowsById.values()].map((row) =>
      this.#hydrateTranscriptRecord(row),
    );
    return {
      kind: "ok",
      detail: buildToolCallDetail(transcriptToolCall, candidates),
    };
  }

  #loadChildToolCallIdsByParent(
    sessionId: string,
    parentToolCallIds: readonly string[],
  ): Map<string, string[]> {
    const result = new Map<string, string[]>();
    if (parentToolCallIds.length === 0) {
      return result;
    }
    const chunkSize = 500;
    for (
      let offset = 0;
      offset < parentToolCallIds.length;
      offset += chunkSize
    ) {
      const chunk = parentToolCallIds.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const childRows = this.#db
        .prepare(
          `SELECT parent_tool_call_id, tool_call_id FROM tool_calls
           WHERE session_id = ? AND parent_tool_call_id IN (${placeholders})
           ORDER BY started_at_ms ASC, tool_call_id ASC`,
        )
        .all(sessionId, ...chunk)
        .map(asPlainRow);
      for (const row of childRows) {
        const parentId = reqStr(row, "parent_tool_call_id");
        const childId = reqStr(row, "tool_call_id");
        const list = result.get(parentId);
        if (list !== undefined) {
          list.push(childId);
        } else {
          result.set(parentId, [childId]);
        }
      }
    }
    return result;
  }

  getTranscriptRecord(entryId: string): TranscriptRecord | undefined {
    this.flushDeferredGapsIfSpaceAvailable();
    const raw = this.#db
      .prepare("SELECT * FROM transcript_entries WHERE entry_id = ?")
      .get(entryId);
    if (raw === undefined) {
      return undefined;
    }
    return this.#hydrateTranscriptRecord(asPlainRow(raw));
  }

  /**
   * Streams portable export records for a single local session in ascending
   * transcript `sequence` order using keyset pagination so memory stays bounded.
   */
  *iterateSessionExportRecords(
    sessionId: string,
  ): Generator<PortableExportRecord, void, void> {
    this.flushDeferredGapsIfSpaceAvailable();
    const session = this.getSession(sessionId);
    if (session === undefined) {
      return;
    }

    const turnsById = new Map<string, Turn>();
    const turnRows = this.#db
      .prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY turn_seq ASC")
      .all(sessionId)
      .map(asPlainRow);
    for (const row of turnRows) {
      const turn = this.#projectTurn(row);
      turnsById.set(turn.turnId, turn);
    }

    const toolCallsById = new Map<string, ToolCall>();
    const toolCallRows = this.#db
      .prepare("SELECT * FROM tool_calls WHERE session_id = ?")
      .all(sessionId)
      .map(asPlainRow);
    for (const row of toolCallRows) {
      const tc = this.#projectToolCall(row);
      toolCallsById.set(tc.toolCallId, tc);
    }

    const usageByTurnId = new Map<string, UsageLedgerEntry[]>();
    const usageEntries = [...this.getSessionUsageLedger(sessionId)].toSorted(
      (left, right) => {
        const leftMs = Date.parse(left.observedAt);
        const rightMs = Date.parse(right.observedAt);
        if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) {
          const diff = leftMs - rightMs;
          if (diff !== 0) {
            return diff;
          }
        }
        return left.ledgerId < right.ledgerId
          ? -1
          : left.ledgerId > right.ledgerId
            ? 1
            : 0;
      },
    );
    for (const usageEntry of usageEntries) {
      const list = usageByTurnId.get(usageEntry.turnId);
      if (list !== undefined) {
        list.push(usageEntry);
      } else {
        usageByTurnId.set(usageEntry.turnId, [usageEntry]);
      }
    }

    let afterSequence = 0;
    while (true) {
      const batchRows = this.#db
        .prepare(
          `SELECT * FROM transcript_entries
           WHERE session_id = ? AND sequence > ?
           ORDER BY sequence ASC
           LIMIT ?`,
        )
        .all(sessionId, afterSequence, EXPORT_BATCH_SIZE)
        .map(asPlainRow);

      if (batchRows.length === 0) {
        break;
      }

      for (const row of batchRows) {
        afterSequence = reqNum(row, "sequence");
        const entry = this.#hydrateTranscriptRecord(row);
        const turn =
          entry.turnId !== undefined ? turnsById.get(entry.turnId) : undefined;
        const toolCall =
          entry.toolCallId !== undefined
            ? toolCallsById.get(entry.toolCallId)
            : undefined;
        const usageLedger =
          entry.turnId !== undefined
            ? usageByTurnId.get(entry.turnId)
            : undefined;

        yield assembleExportRecord({
          entry,
          session,
          turn,
          toolCall,
          usageLedger,
        });
      }

      if (batchRows.length < EXPORT_BATCH_SIZE) {
        break;
      }
    }
  }

  #hydrateTranscriptRecord(row: SqlRow): TranscriptRecord {
    const index = this.#projectTranscriptEntryIndex(row);
    const shouldReadText =
      index.kind !== "attachment" || optBool(row, "has_content_text") === true;
    const contentText = shouldReadText
      ? this.#readBlobText(index.contentBlobHash)
      : undefined;
    const nativePayload = parseJsonUnknown(optStr(row, "native_payload_json"));
    const rawExtra = parseJsonWithSchema(
      optStr(row, "extra_json"),
      extraRecordSchema,
    );
    const extra =
      rawExtra !== undefined
        ? sanitizeExtraRecordFields(rawExtra, KNOWN_TRANSCRIPT_RECORD_KEYS)
        : undefined;

    return {
      ...extra,
      ...index,
      ...(contentText !== undefined ? { contentText } : {}),
      ...(nativePayload !== undefined ? { nativePayload } : {}),
    };
  }

  getAttachmentContent(attachmentId: string):
    | {
        readonly sessionId: string;
        readonly turnId?: string;
        readonly attachment: TranscriptAttachmentRef;
        readonly bytes?: Uint8Array;
      }
    | undefined {
    const raw = this.#db
      .prepare("SELECT * FROM transcript_attachments WHERE attachment_id = ?")
      .get(attachmentId);
    if (raw === undefined) {
      return undefined;
    }
    const row = asPlainRow(raw);
    const sessionId = reqStr(row, "session_id");
    const turnId = optStr(row, "turn_id");
    const attachment = this.#projectAttachmentRow(row);
    const bytes = this.#readBlobBytes(optStr(row, "blob_hash"));
    return {
      sessionId,
      ...(turnId !== undefined ? { turnId } : {}),
      attachment,
      ...(bytes !== undefined ? { bytes } : {}),
    };
  }

  /**
   * Lists sparse usage ledger entries for a session or turn in
   * `(observed_at_ms ASC, ledger_id ASC)` order using native SQL keyset
   * pagination (`LIMIT limit + 1`) and attaches deduplicated linked quota snapshots.
   */
  listUsageLedgerPage(options: {
    readonly scope: "session" | "turn";
    readonly sessionId: string;
    readonly turnId?: string;
    readonly limit?: number;
    readonly cursor?: string;
  }):
    | { readonly ok: true; readonly page: LedgerPageResponse }
    | {
        readonly ok: false;
        readonly code: "INVALID_CURSOR" | "INVALID_ARGUMENT";
        readonly message: string;
      } {
    if (
      options.limit !== undefined &&
      (!Number.isSafeInteger(options.limit) ||
        options.limit < 1 ||
        options.limit > MAX_PAGE_LIMIT)
    ) {
      return {
        ok: false,
        code: "INVALID_ARGUMENT",
        message: `Option 'limit' must be an integer between 1 and ${String(MAX_PAGE_LIMIT)}.`,
      };
    }

    const expectedScopeId =
      options.scope === "turn"
        ? (options.turnId ?? options.sessionId)
        : options.sessionId;
    let cursorKey: z.output<typeof ledgerCursorSchema> | undefined;
    if (options.cursor !== undefined) {
      try {
        const decoded = Buffer.from(options.cursor, "base64url").toString(
          "utf8",
        );
        if (
          Buffer.from(decoded, "utf8").toString("base64url") !== options.cursor
        ) {
          return {
            ok: false,
            code: "INVALID_CURSOR",
            message: "Invalid pagination cursor.",
          };
        }
        const parsed = ledgerCursorSchema.safeParse(JSON.parse(decoded));
        if (
          !parsed.success ||
          parsed.data.scope !== options.scope ||
          parsed.data.scopeId !== expectedScopeId
        ) {
          return {
            ok: false,
            code: "INVALID_CURSOR",
            message: "Invalid pagination cursor.",
          };
        }
        cursorKey = parsed.data;
      } catch {
        return {
          ok: false,
          code: "INVALID_CURSOR",
          message: "Invalid pagination cursor.",
        };
      }
    }

    const effectiveLimit = options.limit ?? DEFAULT_PAGE_LIMIT;
    const clauses: string[] = ["session_id = ?"];
    const params: SQLInputValue[] = [options.sessionId];
    if (options.scope === "turn" && options.turnId !== undefined) {
      clauses.push("turn_id = ?");
      params.push(options.turnId);
    }
    if (cursorKey !== undefined) {
      clauses.push(
        "(observed_at_ms > ? OR (observed_at_ms = ? AND ledger_id > ?))",
      );
      params.push(
        cursorKey.observedAtMs,
        cursorKey.observedAtMs,
        cursorKey.ledgerId,
      );
    }
    params.push(effectiveLimit + 1);

    const rows = this.#db
      .prepare(
        `SELECT * FROM usage_ledger
         WHERE ${clauses.join(" AND ")}
         ORDER BY observed_at_ms ASC, ledger_id ASC
         LIMIT ?`,
      )
      .all(...params)
      .map(asPlainRow);

    const hasMore = rows.length > effectiveLimit;
    const pageRows = hasMore ? rows.slice(0, effectiveLimit) : rows;
    const items = pageRows.map((row) => this.#projectUsageLedgerRow(row));
    const snapshotIds = items
      .map((item) => item.quotaSnapshotId)
      .filter((id): id is string => id !== undefined);
    const quotaSnapshots = [...this.getQuotaSnapshotsByIds(snapshotIds)];

    let nextCursor: string | undefined;
    if (hasMore && pageRows.length > 0) {
      const lastRow = pageRows.at(-1)!;
      const lastItem = items.at(-1)!;
      const lastObservedAtMs =
        optNum(lastRow, "observed_at_ms") ?? toEpochMs(lastItem.observedAt);
      nextCursor = Buffer.from(
        JSON.stringify({
          kind: "ledger",
          scope: options.scope,
          scopeId: expectedScopeId,
          observedAtMs: lastObservedAtMs,
          ledgerId: lastItem.ledgerId,
        }),
        "utf8",
      ).toString("base64url");
    }

    return {
      ok: true,
      page: {
        sessionId: options.sessionId,
        ...(options.scope === "turn" && options.turnId !== undefined
          ? { turnId: options.turnId }
          : {}),
        items,
        quotaSnapshots,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      },
    };
  }

  #projectUsageLedgerRow(plain: SqlRow): UsageLedgerEntry {
    const harnessVersion = optStr(plain, "harness_version");
    const provider = optStr(plain, "provider");
    const model = optStr(plain, "model");
    const nativeStepId = optStr(plain, "native_step_id");
    const tokens = parseJsonWithSchema(
      optStr(plain, "tokens_json"),
      tokenUsageSchema,
    );
    const usageIncomplete = optBool(plain, "usage_incomplete");
    const cost = parseJsonWithSchema(
      optStr(plain, "cost_json"),
      usageCostSchema,
    );
    const quotaSnapshotId = optStr(plain, "quota_snapshot_id");
    const nativeUsage = parseJsonUnknown(optStr(plain, "native_usage_json"));
    return {
      ledgerId: reqStr(plain, "ledger_id"),
      nodeId: reqStr(plain, "node_id"),
      sessionId: reqStr(plain, "session_id"),
      turnId: reqStr(plain, "turn_id"),
      harness: reqStr(plain, "harness"),
      ...(harnessVersion !== undefined ? { harnessVersion } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(nativeStepId !== undefined ? { nativeStepId } : {}),
      observedAt: reqStr(plain, "observed_at"),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(usageIncomplete !== undefined ? { usageIncomplete } : {}),
      ...(cost !== undefined ? { cost } : {}),
      ...(quotaSnapshotId !== undefined ? { quotaSnapshotId } : {}),
      ...(nativeUsage !== undefined ? { nativeUsage } : {}),
    };
  }

  getSessionUsageLedger(sessionId: string): readonly UsageLedgerEntry[] {
    return this.#db
      .prepare(
        "SELECT * FROM usage_ledger WHERE session_id = ? ORDER BY observed_at_ms ASC, ledger_id ASC",
      )
      .all(sessionId)
      .map((row) => this.#projectUsageLedgerRow(asPlainRow(row)));
  }

  getQuotaSnapshotsByIds(
    snapshotIds: readonly string[],
  ): readonly QuotaSnapshot[] {
    const uniqueIds = [...new Set(snapshotIds)];
    if (uniqueIds.length === 0) {
      return [];
    }
    const collected: QuotaSnapshot[] = [];
    const chunkSize = 500;
    for (let offset = 0; offset < uniqueIds.length; offset += chunkSize) {
      const chunk = uniqueIds.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.#db
        .prepare(
          `SELECT * FROM quota_snapshots
           WHERE snapshot_id IN (${placeholders})`,
        )
        .all(...chunk)
        .map((row) => this.#projectQuotaSnapshotRow(asPlainRow(row)));
      collected.push(...rows);
    }
    return collected.toSorted((left, right) => {
      const diff = toEpochMs(left.observedAt) - toEpochMs(right.observedAt);
      if (diff !== 0) {
        return diff;
      }
      return left.snapshotId < right.snapshotId
        ? -1
        : left.snapshotId > right.snapshotId
          ? 1
          : 0;
    });
  }

  #projectQuotaSnapshotRow(row: SqlRow): QuotaSnapshot {
    const authError = optStr(row, "auth_error");
    const rateLimitError = optStr(row, "rate_limit_error");
    const windows =
      parseJsonWithSchema(
        optStr(row, "windows_json"),
        z.array(quotaWindowSchema),
      ) ?? [];
    return {
      snapshotId: reqStr(row, "snapshot_id"),
      nodeId: reqStr(row, "node_id"),
      harness: reqStr(row, "harness"),
      observedAt: reqStr(row, "observed_at"),
      ...(authError !== undefined ? { authError } : {}),
      ...(rateLimitError !== undefined ? { rateLimitError } : {}),
      windows,
    };
  }

  #collectQuotaProjectionByHarness(options?: {
    readonly harness?: string;
    readonly originScopes?: readonly QuotaSnapshotOriginScope[];
  }): {
    readonly newestByHarness: Map<string, QuotaSnapshot>;
    readonly validByHarness: Map<string, QuotaSnapshot>;
    readonly rateLimitByHarness: Map<string, QuotaSnapshot>;
    readonly authErrByHarness: Map<string, QuotaSnapshot>;
  } {
    const originScopes = options?.originScopes;
    if (originScopes !== undefined && originScopes.length === 0) {
      return {
        newestByHarness: new Map(),
        validByHarness: new Map(),
        rateLimitByHarness: new Map(),
        authErrByHarness: new Map(),
      };
    }
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (options?.harness !== undefined) {
      clauses.push("harness = ?");
      params.push(options.harness);
    }
    if (originScopes !== undefined) {
      clauses.push(
        `origin_scope IN (${originScopes.map(() => "?").join(", ")})`,
      );
      params.push(...originScopes);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const snapshotRows = this.#db
      .prepare(
        `SELECT * FROM quota_snapshots
         ${whereSql}
         ORDER BY observed_at DESC, rowid DESC`,
      )
      .all(...params)
      .map(asPlainRow);

    const newestByHarness = new Map<string, QuotaSnapshot>();
    const validByHarness = new Map<string, QuotaSnapshot>();
    const rateLimitByHarness = new Map<string, QuotaSnapshot>();
    const rateLimitSettled = new Set<string>();
    const authErrByHarness = new Map<string, QuotaSnapshot>();
    const authErrSettled = new Set<string>();

    for (const row of snapshotRows) {
      const snap = this.#projectQuotaSnapshotRow(row);
      if (!newestByHarness.has(snap.harness)) {
        newestByHarness.set(snap.harness, snap);
      }
      if (snap.windows.length > 0 && !validByHarness.has(snap.harness)) {
        validByHarness.set(snap.harness, snap);
      }
      const isHealthyUpdatedSnapshot =
        snap.windows.length > 0 &&
        snap.rateLimitError === undefined &&
        snap.authError === undefined;
      if (!rateLimitSettled.has(snap.harness)) {
        if (snap.rateLimitError !== undefined) {
          rateLimitByHarness.set(snap.harness, snap);
          rateLimitSettled.add(snap.harness);
        } else if (isHealthyUpdatedSnapshot) {
          rateLimitSettled.add(snap.harness);
        }
      }
      if (!authErrSettled.has(snap.harness)) {
        if (snap.authError !== undefined) {
          authErrByHarness.set(snap.harness, snap);
          authErrSettled.add(snap.harness);
        } else if (isHealthyUpdatedSnapshot) {
          authErrSettled.add(snap.harness);
        }
      }
    }

    return {
      newestByHarness,
      validByHarness,
      rateLimitByHarness,
      authErrByHarness,
    };
  }

  getLatestQuotaSnapshotForHarness(
    harness: string,
    options?: { readonly originScopes?: readonly QuotaSnapshotOriginScope[] },
  ): QuotaSnapshot | undefined {
    return this.getLatestQuotaSnapshots({
      harness,
      ...(options?.originScopes !== undefined
        ? { originScopes: options.originScopes }
        : {}),
    })[0];
  }

  getLatestQuotaSnapshots(options?: {
    readonly harness?: string;
    readonly originScopes?: readonly QuotaSnapshotOriginScope[];
  }): readonly QuotaSnapshot[] {
    const { newestByHarness, validByHarness } =
      this.#collectQuotaProjectionByHarness(options);

    // Preserve row immutability per snapshotId (never splice windows onto another row's ID).
    const snapshots: QuotaSnapshot[] = [];
    for (const [harness, newest] of newestByHarness.entries()) {
      snapshots.push(validByHarness.get(harness) ?? newest);
    }
    return snapshots;
  }

  listHarnessQuotaStates(options?: {
    readonly harness?: string;
    readonly knownHarnesses?: readonly string[];
  }): readonly HarnessQuotaState[] {
    const stateRows = (
      options?.harness !== undefined
        ? this.#db
            .prepare("SELECT * FROM harness_quota_state WHERE harness = ?")
            .all(options.harness)
        : this.#db.prepare("SELECT * FROM harness_quota_state").all()
    ).map(asPlainRow);

    const stateByHarness = new Map<
      string,
      {
        readonly lastRefreshAt: string;
        readonly lastRefreshOutcome: QuotaRefreshOutcome;
        readonly lastRefreshError?: string;
      }
    >();
    for (const row of stateRows) {
      const harness = reqStr(row, "harness");
      const rawOutcome = reqStr(row, "last_refresh_outcome");
      const lastRefreshOutcome: QuotaRefreshOutcome =
        rawOutcome === "updated" ||
        rawOutcome === "no_data" ||
        rawOutcome === "probe_failed"
          ? rawOutcome
          : "probe_failed";
      const lastRefreshError = optStr(row, "last_refresh_error");
      stateByHarness.set(harness, {
        lastRefreshAt: reqStr(row, "last_refresh_at"),
        lastRefreshOutcome,
        ...(lastRefreshError !== undefined ? { lastRefreshError } : {}),
      });
    }

    const {
      newestByHarness,
      validByHarness,
      rateLimitByHarness,
      authErrByHarness,
    } = this.#collectQuotaProjectionByHarness(
      options?.harness !== undefined ? { harness: options.harness } : undefined,
    );

    const harnesses = new Set<string>([
      ...stateByHarness.keys(),
      ...newestByHarness.keys(),
    ]);
    if (options?.knownHarnesses !== undefined) {
      for (const harness of options.knownHarnesses) {
        if (options.harness === undefined || options.harness === harness) {
          harnesses.add(harness);
        }
      }
    }

    return [...harnesses].toSorted().map((harness): HarnessQuotaState => {
      const state = stateByHarness.get(harness);
      const valid = validByHarness.get(harness);
      const rateLimit = rateLimitByHarness.get(harness);
      const auth = authErrByHarness.get(harness);
      return {
        harness,
        ...(state !== undefined
          ? {
              lastRefreshAt: state.lastRefreshAt,
              lastRefreshOutcome: state.lastRefreshOutcome,
              ...(state.lastRefreshError !== undefined
                ? { lastRefreshError: state.lastRefreshError }
                : {}),
            }
          : {}),
        ...(valid !== undefined
          ? {
              lastValidObservedAt: valid.observedAt,
              lastValidWindows: valid.windows,
            }
          : {}),
        ...(rateLimit?.rateLimitError !== undefined
          ? {
              rateLimitObservedAt: rateLimit.observedAt,
              rateLimitError: rateLimit.rateLimitError,
            }
          : {}),
        ...(auth?.authError !== undefined
          ? {
              authErrorObservedAt: auth.observedAt,
              authError: auth.authError,
            }
          : {}),
      };
    });
  }

  /**
   * Returns storage size and outbox statistics. Passing a Hub URL scopes
   * outbox counters and sync timestamps strictly to that Hub; passing `null`
   * returns zeroed outbox counters for `local_only`/paused modes.
   */
  getStorageAndOutboxStats(targetHubUrl?: string | null): {
    readonly storage: DaemonDiagnostics["storage"];
    readonly outbox: DaemonDiagnostics["outbox"];
    readonly transcriptGapsCount: number;
  } {
    this.flushDeferredGapsIfSpaceAvailable();
    let dbBytes = 0;
    try {
      dbBytes = statSync(this.#dbPath).size;
    } catch {
      dbBytes = 0;
    }
    const blobRow = asPlainRow(
      this.#db
        .prepare(
          "SELECT COALESCE(SUM(byte_length), 0) AS total_bytes FROM transcript_blobs",
        )
        .get(),
    );
    const gapRow = asPlainRow(
      this.#db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM transcript_entries WHERE ${TRANSCRIPT_GAP_PREDICATE}`,
        )
        .get(),
    );
    const disk = this.#checkAvailableDiskBytes();

    if (targetHubUrl === null) {
      return {
        storage: {
          dbBytes,
          blobBytes: reqNum(blobRow, "total_bytes"),
          ...(disk.availableDiskBytes !== undefined
            ? { availableDiskBytes: disk.availableDiskBytes }
            : {}),
          capacityBlocked: disk.capacityBlocked,
        },
        outbox: {
          pendingCount: 0,
          pendingBytes: 0,
          ackedCount: 0,
        },
        transcriptGapsCount: reqNum(gapRow, "cnt"),
      };
    }

    const scopedHubUrl =
      targetHubUrl !== undefined
        ? canonicalizeRequiredHubUrl(targetHubUrl)
        : undefined;
    const outboxRow = asPlainRow(
      scopedHubUrl !== undefined
        ? this.#db
            .prepare(
              `SELECT
                COUNT(*) AS cnt,
                COALESCE(SUM(LENGTH(o.payload_json) + COALESCE(b.byte_length, 0)), 0) AS bytes
               FROM outbox o
               LEFT JOIN transcript_blobs b
                 ON o.fact_kind = 'blob' AND b.blob_hash = o.fact_id
               WHERE o.target_hub_url = ?`,
            )
            .get(scopedHubUrl)
        : this.#db
            .prepare(
              `SELECT
                COUNT(*) AS cnt,
                COALESCE(SUM(LENGTH(o.payload_json) + COALESCE(b.byte_length, 0)), 0) AS bytes
               FROM outbox o
               LEFT JOIN transcript_blobs b
                 ON o.fact_kind = 'blob' AND b.blob_hash = o.fact_id`,
            )
            .get(),
    );
    const syncRow = asPlainRow(
      scopedHubUrl !== undefined
        ? this.#db
            .prepare(
              `SELECT
                COALESCE(SUM(acked_count), 0) AS acked_count,
                MAX(last_fact_ack_at) AS last_fact_ack_at,
                MAX(last_heartbeat_at) AS last_heartbeat_at,
                MAX(last_sync_at) AS last_sync_at
               FROM hub_sync_state
               WHERE target_hub_url = ?`,
            )
            .get(scopedHubUrl)
        : this.#db
            .prepare(
              `SELECT
                COALESCE(SUM(acked_count), 0) AS acked_count,
                MAX(last_fact_ack_at) AS last_fact_ack_at,
                MAX(last_heartbeat_at) AS last_heartbeat_at,
                MAX(last_sync_at) AS last_sync_at
               FROM hub_sync_state`,
            )
            .get(),
    );
    const conflictRow =
      scopedHubUrl !== undefined
        ? this.#db
            .prepare(
              "SELECT conflict_error FROM outbox WHERE target_hub_url = ? AND conflict_error IS NOT NULL ORDER BY outbox_seq DESC LIMIT 1",
            )
            .get(scopedHubUrl)
        : this.#db
            .prepare(
              "SELECT conflict_error FROM outbox WHERE conflict_error IS NOT NULL ORDER BY outbox_seq DESC LIMIT 1",
            )
            .get();
    const errorStateRow =
      scopedHubUrl !== undefined
        ? this.#db
            .prepare(
              "SELECT last_sync_error FROM hub_sync_state WHERE target_hub_url = ? AND last_sync_error IS NOT NULL ORDER BY COALESCE(last_sync_at, '') DESC LIMIT 1",
            )
            .get(scopedHubUrl)
        : this.#db
            .prepare(
              "SELECT last_sync_error FROM hub_sync_state WHERE last_sync_error IS NOT NULL ORDER BY COALESCE(last_sync_at, '') DESC LIMIT 1",
            )
            .get();
    const lastSyncError =
      (conflictRow !== undefined
        ? optStr(asPlainRow(conflictRow), "conflict_error")
        : undefined) ??
      (errorStateRow !== undefined
        ? optStr(asPlainRow(errorStateRow), "last_sync_error")
        : undefined);
    const lastFactAckAt = optStr(syncRow, "last_fact_ack_at");
    const lastHeartbeatAt = optStr(syncRow, "last_heartbeat_at");
    const lastSyncAt = optStr(syncRow, "last_sync_at");

    return {
      storage: {
        dbBytes,
        blobBytes: reqNum(blobRow, "total_bytes"),
        ...(disk.availableDiskBytes !== undefined
          ? { availableDiskBytes: disk.availableDiskBytes }
          : {}),
        capacityBlocked: disk.capacityBlocked,
      },
      outbox: {
        pendingCount: reqNum(outboxRow, "cnt"),
        pendingBytes: reqNum(outboxRow, "bytes"),
        ackedCount: reqNum(syncRow, "acked_count"),
        ...(lastFactAckAt !== undefined ? { lastFactAckAt } : {}),
        ...(lastHeartbeatAt !== undefined ? { lastHeartbeatAt } : {}),
        ...(lastSyncAt !== undefined ? { lastSyncAt } : {}),
        ...(lastSyncError !== undefined ? { lastSyncError } : {}),
      },
      transcriptGapsCount:
        reqNum(gapRow, "cnt") + this.#pendingDeferredGaps.length,
    };
  }

  #getDeferredHubUrls(): Set<string> {
    const hubs = new Set<string>();
    if (this.#pendingDeferredGaps.length > 0) {
      const sessionIds = [
        ...new Set(this.#pendingDeferredGaps.map((g) => g.sessionId)),
      ];
      const placeholders = sessionIds.map(() => "?").join(", ");
      const rows = this.#db
        .prepare(
          `SELECT DISTINCT archive_hub_url
           FROM sessions
           WHERE archive_mode = 'hub'
             AND archive_hub_url IS NOT NULL
             AND session_id IN (${placeholders})`,
        )
        .all(...sessionIds)
        .map(asPlainRow);
      for (const row of rows) {
        hubs.add(reqStr(row, "archive_hub_url"));
      }
    }
    const deferredTurnIds = new Set<string>([
      ...this.#pendingDeferredSettlements.keys(),
      ...this.#deferredOutboxTurnIds,
    ]);
    if (deferredTurnIds.size > 0) {
      const turnIds = [...deferredTurnIds];
      const placeholders = turnIds.map(() => "?").join(", ");
      const rows = this.#db
        .prepare(
          `SELECT DISTINCT s.archive_hub_url
           FROM turns t
           INNER JOIN sessions s ON s.session_id = t.session_id
           WHERE s.archive_mode = 'hub'
             AND s.archive_hub_url IS NOT NULL
             AND t.turn_id IN (${placeholders})`,
        )
        .all(...turnIds)
        .map(asPlainRow);
      for (const row of rows) {
        hubs.add(reqStr(row, "archive_hub_url"));
      }
    }
    return hubs;
  }

  /**
   * Returns outbox backlog, acknowledgement timestamps, heartbeat contact time,
   * auth state, latest sync/conflict errors, and open-session/deferred-write flags
   * for the single active (or oldest lingering) Hub target.
   */
  getHubSyncContext(preferredHubUrl?: string): HubSyncContext | undefined {
    let targetHubUrl =
      preferredHubUrl !== undefined
        ? canonicalizeRequiredHubUrl(preferredHubUrl)
        : undefined;
    const deferredHubUrls = this.#getDeferredHubUrls();

    if (targetHubUrl === undefined) {
      const oldestPending = this.#db
        .prepare(
          `SELECT target_hub_url
           FROM outbox
           ORDER BY outbox_seq ASC
           LIMIT 1`,
        )
        .get();
      if (oldestPending !== undefined) {
        targetHubUrl = reqStr(asPlainRow(oldestPending), "target_hub_url");
      } else {
        const openSession = this.#db
          .prepare(
            `SELECT archive_hub_url
             FROM sessions
             WHERE archive_mode = 'hub'
               AND archive_hub_url IS NOT NULL
               AND lifecycle = 'open'
             ORDER BY created_at ASC
             LIMIT 1`,
          )
          .get();
        if (openSession !== undefined) {
          targetHubUrl = reqStr(asPlainRow(openSession), "archive_hub_url");
        } else {
          const lastState = this.#db
            .prepare(
              `SELECT target_hub_url
               FROM hub_sync_state
               ORDER BY COALESCE(last_sync_at, '') DESC, target_hub_url ASC
               LIMIT 1`,
            )
            .get();
          if (lastState !== undefined) {
            targetHubUrl = reqStr(asPlainRow(lastState), "target_hub_url");
          } else {
            targetHubUrl = deferredHubUrls.values().next().value;
          }
        }
      }
    }

    if (targetHubUrl === undefined) {
      return undefined;
    }

    const outboxRow = asPlainRow(
      this.#db
        .prepare(
          `SELECT
            COUNT(*) AS pending_count,
            COALESCE(SUM(LENGTH(o.payload_json) + COALESCE(b.byte_length, 0)), 0) AS pending_bytes,
            (
              SELECT o2.conflict_error
              FROM outbox o2
              WHERE o2.target_hub_url = ? AND o2.conflict_error IS NOT NULL
              ORDER BY o2.outbox_seq DESC
              LIMIT 1
            ) AS latest_conflict_error
           FROM outbox o
           LEFT JOIN transcript_blobs b
             ON o.fact_kind = 'blob' AND b.blob_hash = o.fact_id
           WHERE o.target_hub_url = ?`,
        )
        .get(targetHubUrl, targetHubUrl),
    );
    const stateRaw = this.#db
      .prepare(
        `SELECT
          acked_count,
          last_sync_at,
          last_sync_error,
          last_fact_ack_at,
          last_heartbeat_at,
          auth_state
         FROM hub_sync_state
         WHERE target_hub_url = ?`,
      )
      .get(targetHubUrl);
    const stateRow = stateRaw !== undefined ? asPlainRow(stateRaw) : undefined;
    const openSessionRow = this.#db
      .prepare(
        `SELECT 1 AS present
         FROM sessions
         WHERE archive_mode = 'hub'
           AND archive_hub_url = ?
           AND lifecycle = 'open'
         LIMIT 1`,
      )
      .get(targetHubUrl);

    const pendingCount = reqNum(outboxRow, "pending_count");
    const pendingBytes = reqNum(outboxRow, "pending_bytes");
    const latestConflictError = optStr(outboxRow, "latest_conflict_error");
    const ackedCount =
      stateRow !== undefined ? reqNum(stateRow, "acked_count") : 0;
    const lastSyncAt =
      stateRow !== undefined ? optStr(stateRow, "last_sync_at") : undefined;
    const hubSyncError =
      stateRow !== undefined ? optStr(stateRow, "last_sync_error") : undefined;
    const lastFactAckAt =
      stateRow !== undefined ? optStr(stateRow, "last_fact_ack_at") : undefined;
    const lastHeartbeatAt =
      stateRow !== undefined
        ? optStr(stateRow, "last_heartbeat_at")
        : undefined;
    const authState =
      stateRow !== undefined
        ? parseHubAuthState(optStr(stateRow, "auth_state"))
        : "ok";
    const lastSyncError = latestConflictError ?? hubSyncError;
    const hasOpenSession = openSessionRow !== undefined;
    const hasDeferred = deferredHubUrls.has(targetHubUrl);

    if (
      preferredHubUrl === undefined &&
      pendingCount === 0 &&
      stateRow === undefined &&
      !hasOpenSession &&
      !hasDeferred
    ) {
      return undefined;
    }

    return {
      status: {
        hubUrl: targetHubUrl,
        authState,
        pendingCount,
        pendingBytes,
        ackedCount,
        ...(lastFactAckAt !== undefined ? { lastFactAckAt } : {}),
        ...(lastHeartbeatAt !== undefined ? { lastHeartbeatAt } : {}),
        ...(lastSyncAt !== undefined ? { lastSyncAt } : {}),
        ...(lastSyncError !== undefined ? { lastSyncError } : {}),
      },
      hasOpenSession,
      hasDeferred,
      ...(latestConflictError !== undefined
        ? { conflictError: latestConflictError }
        : {}),
      ...(hubSyncError !== undefined ? { hubSyncError } : {}),
    };
  }

  hasPendingOutboxForHub(targetHubUrl: string): boolean {
    const canonical = canonicalizeRequiredHubUrl(targetHubUrl);
    return (
      this.#db
        .prepare(
          "SELECT 1 FROM outbox WHERE target_hub_url = ? AND conflict_error IS NULL LIMIT 1",
        )
        .get(canonical) !== undefined
    );
  }

  #countDeferredItemsByHub(): Map<string, number> {
    const counts = new Map<string, number>();
    const add = (hubUrl: string, delta: number): void => {
      if (delta > 0) {
        const key = canonicalizeRequiredHubUrl(hubUrl);
        counts.set(key, (counts.get(key) ?? 0) + delta);
      }
    };
    if (this.#pendingDeferredGaps.length > 0) {
      const sessionIds = [
        ...new Set(this.#pendingDeferredGaps.map((g) => g.sessionId)),
      ];
      const placeholders = sessionIds.map(() => "?").join(", ");
      const rows = this.#db
        .prepare(
          `SELECT session_id, archive_hub_url
           FROM sessions
           WHERE archive_mode = 'hub'
             AND archive_hub_url IS NOT NULL
             AND session_id IN (${placeholders})`,
        )
        .all(...sessionIds)
        .map(asPlainRow);
      const hubBySession = new Map<string, string>();
      for (const row of rows) {
        hubBySession.set(
          reqStr(row, "session_id"),
          reqStr(row, "archive_hub_url"),
        );
      }
      for (const gap of this.#pendingDeferredGaps) {
        const hubUrl = hubBySession.get(gap.sessionId);
        if (hubUrl !== undefined) {
          add(hubUrl, 1);
        }
      }
    }
    const deferredTurnIds = new Set<string>([
      ...this.#pendingDeferredSettlements.keys(),
      ...this.#deferredOutboxTurnIds,
    ]);
    if (deferredTurnIds.size > 0) {
      const turnIds = [...deferredTurnIds];
      const placeholders = turnIds.map(() => "?").join(", ");
      const rows = this.#db
        .prepare(
          `SELECT s.archive_hub_url, t.turn_id
           FROM turns t
           INNER JOIN sessions s ON s.session_id = t.session_id
           WHERE s.archive_mode = 'hub'
             AND s.archive_hub_url IS NOT NULL
             AND t.turn_id IN (${placeholders})`,
        )
        .all(...turnIds)
        .map(asPlainRow);
      for (const row of rows) {
        add(reqStr(row, "archive_hub_url"), 1);
      }
    }
    return counts;
  }

  /**
   * Enqueues a `ticket_graph_observation` archive fact together with its
   * content-addressed Markdown blobs inside a single `BEGIN IMMEDIATE`
   * transaction. Re-enqueueing the same `factId` is idempotent.
   */
  enqueueTicketGraphObservation(input: {
    readonly targetHubUrl: string;
    readonly factId: string;
    readonly observedAt: string;
    readonly ticketGraphId: string;
    readonly payload: TicketGraphObservationFactPayload;
    readonly blobs?: readonly {
      readonly blobHash: string;
      readonly contentBytes: Uint8Array;
    }[];
  }): { readonly factId: string; readonly targetHubUrl: string } {
    const targetHubUrl = canonicalizeRequiredHubUrl(input.targetHubUrl);
    this.#inImmediateTransaction(() => {
      if (input.blobs !== undefined) {
        for (const blob of input.blobs) {
          const actualHash = this.#insertBlobIfMissing(
            blob.contentBytes,
            "utf8",
          );
          if (actualHash !== blob.blobHash) {
            throw new Error(
              `Ticket blob hash mismatch: expected '${blob.blobHash}', computed '${actualHash}'.`,
            );
          }
          this.#enqueueBlobRowInTx({
            targetHubUrl,
            blobHash: actualHash,
            byteLength: blob.contentBytes.byteLength,
            createdAt: input.observedAt,
          });
        }
      }
      this.#enqueueArchiveFactInTx({
        targetHubUrl,
        factType: "ticket_graph_observation",
        factId: input.factId,
        objectId: input.factId,
        observedAt: input.observedAt,
        subject: { ticketGraphId: input.ticketGraphId },
        payload: input.payload,
      });
    });
    return { factId: input.factId, targetHubUrl };
  }

  /**
   * Lists unfinished archival work grouped by original Hub URL:
   * (1) all unacknowledged outbox rows (including conflict rows) plus in-memory deferred writes;
   * (2) open `archive_mode='hub'` sessions; and
   * (3) unreclaimed `archive_mode='hub'` managed worktrees via `listUnreclaimedManagedWorktrees`.
   */
  getHubWorkSummaries(): readonly HubWorkSummary[] {
    const hubUrls = new Set<string>();
    const outboxCountByHub = new Map<string, number>();

    const outboxRows = this.#db
      .prepare(
        "SELECT target_hub_url, COUNT(*) AS cnt FROM outbox GROUP BY target_hub_url",
      )
      .all()
      .map(asPlainRow);
    for (const row of outboxRows) {
      const hubUrl = canonicalizeRequiredHubUrl(reqStr(row, "target_hub_url"));
      const count = reqNum(row, "cnt");
      if (count > 0) {
        hubUrls.add(hubUrl);
        outboxCountByHub.set(
          hubUrl,
          (outboxCountByHub.get(hubUrl) ?? 0) + count,
        );
      }
    }

    const deferredByHub = this.#countDeferredItemsByHub();
    for (const [hubUrl, count] of deferredByHub) {
      if (count > 0) {
        hubUrls.add(hubUrl);
        outboxCountByHub.set(
          hubUrl,
          (outboxCountByHub.get(hubUrl) ?? 0) + count,
        );
      }
    }

    const openSessionsByHub = new Map<string, Set<string>>();
    const openRows = this.#db
      .prepare(
        `SELECT archive_hub_url, session_id
         FROM sessions
         WHERE archive_mode = 'hub'
           AND archive_hub_url IS NOT NULL
           AND lifecycle = 'open'
         ORDER BY session_id ASC`,
      )
      .all()
      .map(asPlainRow);
    for (const row of openRows) {
      const hubUrl = canonicalizeRequiredHubUrl(reqStr(row, "archive_hub_url"));
      const sessionId = reqStr(row, "session_id");
      hubUrls.add(hubUrl);
      let set = openSessionsByHub.get(hubUrl);
      if (set === undefined) {
        set = new Set();
        openSessionsByHub.set(hubUrl, set);
      }
      set.add(sessionId);
    }

    for (const mw of this.listUnreclaimedManagedWorktrees({
      archiveMode: "hub",
    })) {
      if (mw.archiveHubUrl !== undefined) {
        hubUrls.add(canonicalizeRequiredHubUrl(mw.archiveHubUrl));
      }
    }

    const summaries: HubWorkSummary[] = [];
    for (const hubUrl of [...hubUrls].toSorted()) {
      const pendingOutboxCount = outboxCountByHub.get(hubUrl) ?? 0;
      const openSessionIds = [
        ...(openSessionsByHub.get(hubUrl) ?? []),
      ].toSorted();
      const pendingWorktreeSessionIds = [
        ...new Set(
          this.listUnreclaimedManagedWorktrees({
            archiveMode: "hub",
            archiveHubUrl: hubUrl,
          }).map((mw) => mw.creatorSessionId),
        ),
      ].toSorted();
      if (
        pendingOutboxCount > 0 ||
        openSessionIds.length > 0 ||
        pendingWorktreeSessionIds.length > 0
      ) {
        summaries.push({
          hubUrl,
          pendingOutboxCount,
          openSessionIds,
          pendingWorktreeSessionIds,
        });
      }
    }
    return summaries;
  }

  readPendingOutboxBatch(options: {
    readonly targetHubUrl: string;
    readonly maxItems?: number;
    readonly maxBlobBytes?: number;
    readonly catalog?: HubNodeTelemetry["catalog"];
    readonly diagnostics?: HubNodeTelemetry["diagnostics"];
    readonly extraQuotaSnapshots?: readonly QuotaSnapshot[];
  }): OutboxBatchPayload | undefined {
    const targetHubUrl = canonicalizeRequiredHubUrl(options.targetHubUrl);
    const maxItems = Math.max(1, options.maxItems ?? 200);
    const maxBlobBytes = options.maxBlobBytes ?? 4 * 1024 * 1024;
    const hasAnyOutboxRow =
      this.#db
        .prepare(
          "SELECT 1 FROM outbox WHERE target_hub_url = ? AND conflict_error IS NULL LIMIT 1",
        )
        .get(targetHubUrl) !== undefined;

    if (
      !hasAnyOutboxRow &&
      options.catalog === undefined &&
      options.diagnostics === undefined &&
      (options.extraQuotaSnapshots?.length ?? 0) === 0
    ) {
      return undefined;
    }

    const parseOutboxRow = (raw: unknown): OutboxQueuedEntry => {
      const plain = asPlainRow(raw);
      const sessionId = optStr(plain, "session_id");
      const objectId = optStr(plain, "object_id");
      const objectHash = optStr(plain, "object_hash");
      return {
        outboxSeq: reqNum(plain, "outbox_seq"),
        targetHubUrl: reqStr(plain, "target_hub_url"),
        ...(sessionId !== undefined ? { sessionId } : {}),
        factKind: reqStr(plain, "fact_kind") as OutboxRowKind,
        factId: reqStr(plain, "fact_id"),
        factHash: reqStr(plain, "fact_hash"),
        ...(objectId !== undefined ? { objectId } : {}),
        ...(objectHash !== undefined ? { objectHash } : {}),
        payloadJson: reqStr(plain, "payload_json"),
        createdAt: reqStr(plain, "created_at"),
      };
    };

    const selectPageStmt = this.#db.prepare(
      `SELECT outbox_seq, target_hub_url, session_id, fact_kind, fact_id, fact_hash, object_id, object_hash, payload_json, created_at
       FROM outbox
       WHERE target_hub_url = ? AND conflict_error IS NULL AND outbox_seq > ?
       ORDER BY outbox_seq ASC
       LIMIT ?`,
    );
    const findPendingBlobStmt = this.#db.prepare(
      `SELECT outbox_seq, target_hub_url, session_id, fact_kind, fact_id, fact_hash, object_id, object_hash, payload_json, created_at
       FROM outbox
       WHERE target_hub_url = ? AND fact_kind = 'blob' AND fact_id = ? AND conflict_error IS NULL
       ORDER BY outbox_seq ASC
       LIMIT 1`,
    );
    const findPendingAttachmentStmt = this.#db.prepare(
      `SELECT outbox_seq, target_hub_url, session_id, fact_kind, fact_id, fact_hash, object_id, object_hash, payload_json, created_at
       FROM outbox
       WHERE target_hub_url = ? AND fact_kind = 'attachment' AND object_id = ? AND conflict_error IS NULL
       ORDER BY outbox_seq ASC
       LIMIT 1`,
    );
    const isAckedBlobStmt = this.#db.prepare(
      "SELECT 1 FROM hub_acked_blobs WHERE target_hub_url = ? AND blob_hash = ?",
    );
    const markOutboxConflictStmt = this.#db.prepare(
      "UPDATE outbox SET conflict_error = ? WHERE outbox_seq = ? AND conflict_error IS NULL",
    );

    const blobs: HubIngestBlob[] = [];
    const facts: ArchiveFact[] = [];
    const seenFactIds = new Set<string>();

    const sentRows: OutboxQueuedEntry[] = [];
    const sentSeqsByFactKey = new Map<string, number[]>();
    const includedOutboxSeqs = new Set<number>();
    const includedBlobs = new Set<string>();
    const includedAttachments = new Set<string>();
    let accumulatedBlobBytes = 0;

    const recordSent = (row: OutboxQueuedEntry): void => {
      includedOutboxSeqs.add(row.outboxSeq);
      sentRows.push(row);
      const key = makeOutboxFactKey(row.factKind, row.factId);
      const list = sentSeqsByFactKey.get(key) ?? [];
      list.push(row.outboxSeq);
      sentSeqsByFactKey.set(key, list);
    };

    const includeBlobRow = (
      blobRow: OutboxQueuedEntry,
    ): "included" | "skipped_missing" | "stop_batch" => {
      if (includedOutboxSeqs.has(blobRow.outboxSeq)) {
        return "included";
      }
      const ref = outboxBlobRefSchema.parse(JSON.parse(blobRow.payloadJson));
      if (includedBlobs.has(ref.blobHash)) {
        includedOutboxSeqs.add(blobRow.outboxSeq);
        return "included";
      }
      if (sentRows.length >= maxItems) {
        return "stop_batch";
      }
      if (
        blobs.length > 0 &&
        accumulatedBlobBytes + ref.byteLength > maxBlobBytes
      ) {
        return "stop_batch";
      }
      const bytes = this.#readBlobBytes(ref.blobHash);
      if (bytes === undefined) {
        markOutboxConflictStmt.run(
          `Local blob bytes missing for '${ref.blobHash}'.`,
          blobRow.outboxSeq,
        );
        includedOutboxSeqs.add(blobRow.outboxSeq);
        return "skipped_missing";
      }
      if (
        blobs.length > 0 &&
        accumulatedBlobBytes + bytes.byteLength > maxBlobBytes
      ) {
        return "stop_batch";
      }
      blobs.push({
        blobHash: ref.blobHash,
        byteLength: bytes.byteLength,
        encoding: "base64",
        contentBase64:
          bytes.byteLength === 0 ? "" : Buffer.from(bytes).toString("base64"),
      });
      includedBlobs.add(ref.blobHash);
      accumulatedBlobBytes += bytes.byteLength;
      recordSent(blobRow);
      return "included";
    };

    const ensureBlobIncluded = (blobHash: string): boolean => {
      if (includedBlobs.has(blobHash)) {
        return true;
      }
      if (isAckedBlobStmt.get(targetHubUrl, blobHash) !== undefined) {
        return true;
      }
      const rawBlobRow = findPendingBlobStmt.get(targetHubUrl, blobHash);
      if (rawBlobRow === undefined) {
        return true;
      }
      return includeBlobRow(parseOutboxRow(rawBlobRow)) !== "stop_batch";
    };

    const includeAttachmentRow = (
      attRow: OutboxQueuedEntry,
    ): "included" | "stop_batch" => {
      if (includedOutboxSeqs.has(attRow.outboxSeq)) {
        return "included";
      }
      const fact = archiveFactSchema.parse(JSON.parse(attRow.payloadJson));
      if (fact.factType !== "attachment") {
        throw new Error(
          `Expected attachment fact in outbox row ${String(attRow.outboxSeq)}.`,
        );
      }
      const attachment = fact.payload;
      if (includedAttachments.has(attachment.attachmentId)) {
        includedOutboxSeqs.add(attRow.outboxSeq);
        return "included";
      }
      if (
        attachment.delivery === "inline_bytes" &&
        attachment.blobHash !== undefined &&
        !ensureBlobIncluded(attachment.blobHash)
      ) {
        return "stop_batch";
      }
      if (sentRows.length >= maxItems) {
        return "stop_batch";
      }
      if (!seenFactIds.has(fact.factId)) {
        seenFactIds.add(fact.factId);
        facts.push(fact);
      }
      includedAttachments.add(attachment.attachmentId);
      recordSent(attRow);
      return "included";
    };

    const ensureAttachmentIncluded = (attachmentId: string): boolean => {
      if (includedAttachments.has(attachmentId)) {
        return true;
      }
      const rawAttRow = findPendingAttachmentStmt.get(
        targetHubUrl,
        attachmentId,
      );
      if (rawAttRow === undefined) {
        return true;
      }
      return includeAttachmentRow(parseOutboxRow(rawAttRow)) !== "stop_batch";
    };

    const pageSize = maxItems + 64;
    let cursorSeq = 0;
    let stopBatch = false;

    while (!stopBatch && sentRows.length < maxItems) {
      const page = selectPageStmt
        .all(targetHubUrl, cursorSeq, pageSize)
        .map(parseOutboxRow);
      if (page.length === 0) {
        break;
      }
      cursorSeq = page[page.length - 1]!.outboxSeq;

      for (const row of page) {
        if (sentRows.length >= maxItems) {
          stopBatch = true;
          break;
        }
        if (includedOutboxSeqs.has(row.outboxSeq)) {
          continue;
        }

        if (row.factKind === "blob") {
          if (includeBlobRow(row) === "stop_batch") {
            stopBatch = true;
            break;
          }
          continue;
        }

        if (row.factKind === "attachment") {
          if (includeAttachmentRow(row) === "stop_batch") {
            stopBatch = true;
            break;
          }
          continue;
        }

        const fact = archiveFactSchema.parse(JSON.parse(row.payloadJson));
        if (fact.factType === "transcript_entry") {
          if (
            fact.payload.contentBlobHash !== undefined &&
            !ensureBlobIncluded(fact.payload.contentBlobHash)
          ) {
            stopBatch = true;
            break;
          }
          if (
            fact.payload.attachment !== undefined &&
            !ensureAttachmentIncluded(fact.payload.attachment.attachmentId)
          ) {
            stopBatch = true;
            break;
          }
          if (sentRows.length >= maxItems) {
            stopBatch = true;
            break;
          }
        }
        if (fact.factType === "ticket_graph_observation") {
          for (const ticketItem of fact.payload.items) {
            if (
              ticketItem.contentBlobHash !== undefined &&
              !ensureBlobIncluded(ticketItem.contentBlobHash)
            ) {
              stopBatch = true;
              break;
            }
          }
          if (stopBatch || sentRows.length >= maxItems) {
            stopBatch = true;
            break;
          }
        }
        if (!seenFactIds.has(fact.factId)) {
          seenFactIds.add(fact.factId);
          facts.push(fact);
        }
        recordSent(row);
      }

      if (page.length < pageSize) {
        break;
      }
    }

    if (options.extraQuotaSnapshots !== undefined) {
      for (const snap of options.extraQuotaSnapshots) {
        const factId = makeQuotaSnapshotFactId(this.#nodeId, snap.snapshotId);
        if (!seenFactIds.has(factId)) {
          seenFactIds.add(factId);
          facts.push(
            makeArchiveFact({
              factId,
              factType: "quota_snapshot",
              nodeId: this.#nodeId,
              observedAt: snap.observedAt,
              subject: {
                snapshotId: snap.snapshotId,
                harness: snap.harness,
              },
              payload: snap,
            }),
          );
        }
      }
    }

    const sentAt = nowIso();
    const telemetry: HubNodeTelemetry | undefined =
      options.catalog !== undefined || options.diagnostics !== undefined
        ? {
            sentAt,
            ...(options.catalog !== undefined
              ? { catalog: options.catalog }
              : {}),
            ...(options.diagnostics !== undefined
              ? { diagnostics: options.diagnostics }
              : {}),
          }
        : undefined;

    if (
      sentRows.length === 0 &&
      blobs.length === 0 &&
      facts.length === 0 &&
      telemetry === undefined
    ) {
      return undefined;
    }

    const request: HubIngestBatchRequest = {
      nodeId: this.#nodeId,
      sentAt,
      blobs,
      facts,
      ...(telemetry !== undefined ? { telemetry } : {}),
    };

    return {
      targetHubUrl,
      request,
      sentSeqsByFactKey,
      sentRows,
    };
  }

  applyHubBatchAck(options: {
    readonly targetHubUrl: string;
    readonly sentRows: readonly OutboxQueuedEntry[];
    readonly ack: HubIngestBatchAck;
    readonly syncedAt: string;
    readonly hadTelemetry?: boolean;
    readonly conflictErrorMessage?: string;
  }): {
    readonly deletedCount: number;
    readonly unconfirmedCount: number;
    readonly requeuedCount: number;
    readonly conflictsMarkedCount: number;
  } {
    const targetHubUrl = canonicalizeRequiredHubUrl(options.targetHubUrl);
    const result = this.#inImmediateTransaction(() => {
      const ackedBlobHashes = new Set(
        options.ack.ackedBlobs.map((item) => item.blobHash),
      );
      const ackedFactTriples = new Set(
        options.ack.acked.map(
          (item) => `${item.factType}\0${item.factId}\0${item.contentSha256}`,
        ),
      );
      const blockedFactKeys = new Set([
        ...options.ack.unconfirmed.map(
          (item) => `${item.factType}\0${item.factId}`,
        ),
        ...options.ack.conflicts.map(
          (item) => `${item.factType}\0${item.factId}`,
        ),
      ]);

      // Do not treat blobs or attachments as permanently confirmed when the same
      // receipt still marks a dependent fact unconfirmed for missing them;
      // otherwise delete + immediate requeue causes zero-net-progress churn.
      const unconfirmedRequiredBlobHashes = new Set<string>();
      const unconfirmedRequiredAttachmentIds = new Set<string>();
      if (options.ack.unconfirmed.length > 0) {
        const findUnconfirmedRow = this.#db.prepare(
          "SELECT payload_json FROM outbox WHERE target_hub_url = ? AND fact_kind = ? AND fact_id = ? LIMIT 1",
        );
        const findAttachmentBlobHash = this.#db.prepare(
          "SELECT blob_hash FROM transcript_attachments WHERE attachment_id = ?",
        );
        for (const item of options.ack.unconfirmed) {
          if (item.reason === "MISSING_BLOB") {
            unconfirmedRequiredBlobHashes.add(item.missingId);
          } else if (item.reason === "MISSING_ATTACHMENT") {
            unconfirmedRequiredAttachmentIds.add(item.missingId);
          }
          const raw = findUnconfirmedRow.get(
            targetHubUrl,
            item.factType,
            item.factId,
          );
          if (raw === undefined) {
            continue;
          }
          const fact = archiveFactSchema.parse(
            JSON.parse(reqStr(asPlainRow(raw), "payload_json")),
          );
          if (
            fact.factType === "attachment" &&
            fact.payload.delivery === "inline_bytes" &&
            fact.payload.blobHash !== undefined
          ) {
            unconfirmedRequiredBlobHashes.add(fact.payload.blobHash);
          } else if (fact.factType === "transcript_entry") {
            if (fact.payload.contentBlobHash !== undefined) {
              unconfirmedRequiredBlobHashes.add(fact.payload.contentBlobHash);
            }
            if (fact.payload.attachment !== undefined) {
              unconfirmedRequiredAttachmentIds.add(
                fact.payload.attachment.attachmentId,
              );
              if (fact.payload.attachment.delivery === "inline_bytes") {
                const attRow = findAttachmentBlobHash.get(
                  fact.payload.attachment.attachmentId,
                );
                const attBlobHash =
                  attRow !== undefined
                    ? optStr(asPlainRow(attRow), "blob_hash")
                    : undefined;
                if (attBlobHash !== undefined) {
                  unconfirmedRequiredBlobHashes.add(attBlobHash);
                }
              }
            }
          } else if (fact.factType === "ticket_graph_observation") {
            for (const ticketItem of fact.payload.items) {
              if (ticketItem.contentBlobHash !== undefined) {
                unconfirmedRequiredBlobHashes.add(ticketItem.contentBlobHash);
              }
            }
          }
        }
      }

      const deleteStmt = this.#db.prepare(
        "DELETE FROM outbox WHERE outbox_seq = ?",
      );
      const recordBlobStmt = this.#db.prepare(
        "INSERT OR IGNORE INTO hub_acked_blobs (target_hub_url, blob_hash, acked_at) VALUES (?, ?, ?)",
      );
      const confirmEntryStmt = this.#db.prepare(
        "UPDATE transcript_entries SET hub_confirmed = 1 WHERE entry_id = ?",
      );
      const updateConflictStmt = this.#db.prepare(
        "UPDATE outbox SET conflict_error = ? WHERE outbox_seq = ? AND conflict_error IS NULL",
      );

      let deletedCount = 0;
      let deletedArchiveFactCount = 0;
      let deletedQuotaCount = 0;
      for (const row of options.sentRows) {
        if (row.factKind === "blob") {
          if (
            !ackedBlobHashes.has(row.factId) ||
            unconfirmedRequiredBlobHashes.has(row.factId)
          ) {
            continue;
          }
          const res = deleteStmt.run(row.outboxSeq);
          if (res.changes > 0) {
            deletedCount += 1;
            deletedArchiveFactCount += 1;
          }
          recordBlobStmt.run(targetHubUrl, row.factId, options.syncedAt);
          continue;
        }

        const key = `${row.factKind}\0${row.factId}`;
        const triple = `${key}\0${row.factHash}`;
        if (
          !ackedFactTriples.has(triple) ||
          blockedFactKeys.has(key) ||
          (row.factKind === "attachment" &&
            row.objectId !== undefined &&
            unconfirmedRequiredAttachmentIds.has(row.objectId))
        ) {
          continue;
        }
        const res = deleteStmt.run(row.outboxSeq);
        if (res.changes > 0) {
          deletedCount += 1;
          if (row.factKind === "quota_snapshot") {
            deletedQuotaCount += 1;
          } else {
            deletedArchiveFactCount += 1;
          }
        }
        if (row.factKind === "transcript_entry") {
          const entryId =
            row.objectId ??
            archiveFactSchema.parse(JSON.parse(row.payloadJson)).subject[
              "entryId" as keyof object
            ];
          if (typeof entryId === "string") {
            confirmEntryStmt.run(entryId);
          }
        }
      }

      let conflictsMarkedCount = 0;
      for (const conflict of options.ack.conflicts) {
        const exactMatches = options.sentRows.filter(
          (row) =>
            row.factKind === conflict.factType &&
            row.factId === conflict.factId &&
            row.factHash === conflict.incomingContentSha256,
        );
        const matches =
          exactMatches.length > 0
            ? exactMatches
            : options.sentRows.filter(
                (row) =>
                  row.factKind === conflict.factType &&
                  row.factId === conflict.factId,
              );
        for (const row of matches) {
          const objectSuffix =
            row.objectId !== undefined ? ` [object=${row.objectId}]` : "";
          const msg = `Hub 409 conflict (${conflict.reason}) on ${conflict.factType} '${conflict.factId}'${objectSuffix}${conflict.existingContentSha256 !== undefined ? ` (existing=${conflict.existingContentSha256}, incoming=${conflict.incomingContentSha256})` : ` (incoming=${conflict.incomingContentSha256})`}: ${conflict.message}`;
          const res = updateConflictStmt.run(msg, row.outboxSeq);
          if (res.changes > 0) {
            conflictsMarkedCount += 1;
          }
        }
      }

      let requeuedCount = 0;
      if (options.ack.unconfirmed.length > 0) {
        requeuedCount = this.#requeueMissingDependenciesInTx(
          targetHubUrl,
          options.ack.unconfirmed,
          options.syncedAt,
        );
      }

      const nextError =
        options.ack.conflicts.length > 0
          ? (options.conflictErrorMessage ??
            `Hub rejected facts with conflicts (${options.ack.conflicts.map((c) => `${c.factType}:${c.factId}:${c.reason}`).join(", ")})`)
          : options.ack.unconfirmed.length > 0
            ? `Unconfirmed facts waiting for blobs/attachments (${options.ack.unconfirmed.map((u) => `${u.factType}:${u.factId}`).join(", ")})`
            : options.sentRows.length > 0 && deletedCount === 0
              ? "Hub receipt did not confirm pending archive queue items (missing or mismatched factId, factType, or contentSha256)."
              : null;

      // Only advance last_fact_ack_at when session/turn archive facts or blobs
      // were confirmed (never on node-level telemetry or quota_snapshot acks).
      const factAckAt = deletedArchiveFactCount > 0 ? options.syncedAt : null;
      const heartbeatAt =
        options.hadTelemetry === true || deletedQuotaCount > 0
          ? options.syncedAt
          : null;
      const syncAt =
        deletedCount > 0 ||
        conflictsMarkedCount > 0 ||
        options.hadTelemetry === true
          ? options.syncedAt
          : null;

      this.#db
        .prepare(
          `INSERT INTO hub_sync_state (
             target_hub_url,
             acked_count,
             last_sync_at,
             last_sync_error,
             last_fact_ack_at,
             last_heartbeat_at,
             auth_state
           )
           VALUES (?, ?, ?, ?, ?, ?, 'ok')
           ON CONFLICT(target_hub_url) DO UPDATE SET
             acked_count = hub_sync_state.acked_count + excluded.acked_count,
             last_sync_at = COALESCE(excluded.last_sync_at, hub_sync_state.last_sync_at),
             last_sync_error = excluded.last_sync_error,
             last_fact_ack_at = COALESCE(excluded.last_fact_ack_at, hub_sync_state.last_fact_ack_at),
             last_heartbeat_at = COALESCE(excluded.last_heartbeat_at, hub_sync_state.last_heartbeat_at),
             auth_state = 'ok'`,
        )
        .run(
          targetHubUrl,
          deletedCount,
          syncAt,
          nextError,
          factAckAt,
          heartbeatAt,
        );

      return {
        deletedCount,
        unconfirmedCount: options.ack.unconfirmed.length,
        requeuedCount,
        conflictsMarkedCount,
      };
    });

    if (result.deletedCount > 0) {
      this.#reclaimFreedDatabasePagesBestEffort();
    }
    return result;
  }

  #requeueMissingDependenciesInTx(
    targetHubUrl: string,
    unconfirmed: HubIngestBatchAck["unconfirmed"],
    createdAt: string,
  ): number {
    let requeuedCount = 0;
    const findOutboxRow = this.#db.prepare(
      "SELECT session_id, payload_json FROM outbox WHERE target_hub_url = ? AND fact_kind = ? AND fact_id = ? LIMIT 1",
    );
    const findOutboxByObject = this.#db.prepare(
      "SELECT 1 FROM outbox WHERE target_hub_url = ? AND fact_kind = ? AND object_id = ? LIMIT 1",
    );
    const hasConflict = this.#db.prepare(
      "SELECT conflict_error FROM outbox WHERE target_hub_url = ? AND fact_kind = ? AND fact_id = ? AND conflict_error IS NOT NULL LIMIT 1",
    );
    const hasObjectConflict = this.#db.prepare(
      "SELECT conflict_error FROM outbox WHERE target_hub_url = ? AND fact_kind = ? AND object_id = ? AND conflict_error IS NOT NULL LIMIT 1",
    );
    const markDepConflict = this.#db.prepare(
      "UPDATE outbox SET conflict_error = ? WHERE outbox_seq = ? OR (target_hub_url = ? AND fact_kind = ? AND fact_id = ?)",
    );
    const deleteAckedBlob = this.#db.prepare(
      "DELETE FROM hub_acked_blobs WHERE target_hub_url = ? AND blob_hash = ?",
    );

    for (const item of unconfirmed) {
      const raw = findOutboxRow.get(targetHubUrl, item.factType, item.factId);
      if (raw === undefined) {
        continue;
      }
      const plain = asPlainRow(raw);
      const sessionId = optStr(plain, "session_id");
      const fact = archiveFactSchema.parse(
        JSON.parse(reqStr(plain, "payload_json")),
      );

      const requeueBlobHash = (blobHash: string): boolean => {
        const conflictRow = hasConflict.get(targetHubUrl, "blob", blobHash);
        if (conflictRow !== undefined) {
          markDepConflict.run(
            `Dependency blob '${blobHash}' could not be delivered.`,
            -1,
            targetHubUrl,
            item.factType,
            item.factId,
          );
          return false;
        }
        const ackedDeleted = deleteAckedBlob.run(targetHubUrl, blobHash);
        if (this.#readBlobBytes(blobHash) === undefined) {
          markDepConflict.run(
            `Dependency blob '${blobHash}' bytes are missing locally.`,
            -1,
            targetHubUrl,
            item.factType,
            item.factId,
          );
          return false;
        }
        const existingPendingBlob = findOutboxRow.get(
          targetHubUrl,
          "blob",
          blobHash,
        );
        if (ackedDeleted.changes > 0 || existingPendingBlob === undefined) {
          requeuedCount += 1;
        }
        this.#enqueueBlobInTx(
          targetHubUrl,
          blobHash,
          createdAt,
          sessionId,
          true,
        );
        return true;
      };

      if (fact.factType === "attachment") {
        if (
          fact.payload.delivery === "inline_bytes" &&
          fact.payload.blobHash !== undefined
        ) {
          requeueBlobHash(fact.payload.blobHash);
        } else if (item.reason === "MISSING_BLOB") {
          requeueBlobHash(item.missingId);
        }
        continue;
      }

      if (fact.factType === "ticket_graph_observation") {
        for (const ticketItem of fact.payload.items) {
          if (ticketItem.contentBlobHash !== undefined) {
            requeueBlobHash(ticketItem.contentBlobHash);
          }
        }
        if (item.reason === "MISSING_BLOB") {
          requeueBlobHash(item.missingId);
        }
        continue;
      }

      if (fact.factType === "transcript_entry") {
        const entry = fact.payload;
        if (
          entry.contentBlobHash !== undefined &&
          !requeueBlobHash(entry.contentBlobHash)
        ) {
          continue;
        }
        if (entry.attachment !== undefined) {
          const attConflict = hasObjectConflict.get(
            targetHubUrl,
            "attachment",
            entry.attachment.attachmentId,
          );
          if (attConflict !== undefined) {
            markDepConflict.run(
              `Dependency attachment '${entry.attachment.attachmentId}' could not be delivered.`,
              -1,
              targetHubUrl,
              item.factType,
              item.factId,
            );
            continue;
          }
          const attRow = this.#db
            .prepare(
              "SELECT blob_hash FROM transcript_attachments WHERE attachment_id = ?",
            )
            .get(entry.attachment.attachmentId);
          const attInOutbox = findOutboxByObject.get(
            targetHubUrl,
            "attachment",
            entry.attachment.attachmentId,
          );
          if (attInOutbox === undefined) {
            if (attRow === undefined) {
              markDepConflict.run(
                `Dependency attachment '${entry.attachment.attachmentId}' is missing locally.`,
                -1,
                targetHubUrl,
                item.factType,
                item.factId,
              );
              continue;
            }
            requeuedCount += 1;
            this.#enqueueAttachmentByIdInTx(
              targetHubUrl,
              entry.attachment.attachmentId,
              createdAt,
            );
          }
          if (entry.attachment.delivery === "inline_bytes") {
            const attBlobHash =
              attRow !== undefined
                ? optStr(asPlainRow(attRow), "blob_hash")
                : undefined;
            if (attBlobHash !== undefined) {
              requeueBlobHash(attBlobHash);
            }
          }
        }
      }
    }
    return requeuedCount;
  }

  recordHubSyncError(
    targetHubUrl: string,
    errorMessage: string,
    options?: { readonly authState?: HubOutboxAuthState },
  ): void {
    const canonicalHubUrl = canonicalizeRequiredHubUrl(targetHubUrl);
    const authState = options?.authState ?? "ok";
    this.#inImmediateTransaction(() => {
      this.#db
        .prepare(
          `INSERT INTO hub_sync_state (
             target_hub_url,
             acked_count,
             last_sync_at,
             last_sync_error,
             last_fact_ack_at,
             last_heartbeat_at,
             auth_state
           )
           VALUES (?, 0, NULL, ?, NULL, NULL, ?)
           ON CONFLICT(target_hub_url) DO UPDATE SET
             last_sync_error = excluded.last_sync_error,
             auth_state = excluded.auth_state`,
        )
        .run(canonicalHubUrl, errorMessage, authState);
    });
  }

  recordHubTelemetrySynced(targetHubUrl: string, syncedAt: string): void {
    const canonicalHubUrl = canonicalizeRequiredHubUrl(targetHubUrl);
    this.#inImmediateTransaction(() => {
      this.#db
        .prepare(
          `INSERT INTO hub_sync_state (
             target_hub_url,
             acked_count,
             last_sync_at,
             last_sync_error,
             last_fact_ack_at,
             last_heartbeat_at,
             auth_state
           )
           VALUES (?, 0, ?, NULL, NULL, ?, 'ok')
           ON CONFLICT(target_hub_url) DO UPDATE SET
             last_sync_at = excluded.last_sync_at,
             last_sync_error = NULL,
             last_heartbeat_at = excluded.last_heartbeat_at,
             auth_state = 'ok'`,
        )
        .run(canonicalHubUrl, syncedAt, syncedAt);
    });
  }

  /**
   * Restores `auth_state` to `'ok'` and clears its paused-sync error when
   * SQLite currently holds `'missing_token'`, leaving `'rejected'` and real
   * sync/conflict errors intact until an actual HTTP sync succeeds.
   */
  clearMissingTokenState(targetHubUrl: string): boolean {
    const canonicalHubUrl = canonicalizeRequiredHubUrl(targetHubUrl);
    const row = this.#db
      .prepare("SELECT auth_state FROM hub_sync_state WHERE target_hub_url = ?")
      .get(canonicalHubUrl);
    if (
      row === undefined ||
      optStr(asPlainRow(row), "auth_state") !== "missing_token"
    ) {
      return false;
    }
    return this.#inImmediateTransaction(() => {
      const res = this.#db
        .prepare(
          `UPDATE hub_sync_state
           SET auth_state = 'ok', last_sync_error = NULL
           WHERE target_hub_url = ? AND auth_state = 'missing_token'`,
        )
        .run(canonicalHubUrl);
      return res.changes > 0;
    });
  }

  #reclaimFreedDatabasePagesBestEffort(): void {
    try {
      this.#db.exec("PRAGMA incremental_vacuum(64)");
      this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // Best-effort space reclamation; never fail sync acknowledgement.
    }
  }

  isTranscriptEntryHubConfirmed(entryId: string): boolean {
    const raw = this.#db
      .prepare(
        "SELECT hub_confirmed FROM transcript_entries WHERE entry_id = ?",
      )
      .get(entryId);
    if (raw === undefined) {
      return false;
    }
    return reqBool(asPlainRow(raw), "hub_confirmed");
  }

  #hasDeferredSyncPending(sessionId: string, turnId?: string): boolean {
    if (turnId !== undefined) {
      if (
        this.#pendingDeferredSettlements.has(turnId) ||
        this.#deferredOutboxTurnIds.has(turnId)
      ) {
        return true;
      }
      return this.#pendingDeferredGaps.some((gap) => gap.turnId === turnId);
    }
    if (this.#pendingDeferredGaps.some((gap) => gap.sessionId === sessionId)) {
      return true;
    }
    const deferredTurnIds = new Set<string>([
      ...this.#pendingDeferredSettlements.keys(),
      ...this.#deferredOutboxTurnIds,
    ]);
    if (deferredTurnIds.size === 0) {
      return false;
    }
    const placeholders = [...deferredTurnIds].map(() => "?").join(", ");
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM turns WHERE session_id = ? AND turn_id IN (${placeholders}) LIMIT 1`,
        )
        .get(sessionId, ...deferredTurnIds) !== undefined
    );
  }

  getSessionArchiveSyncStatus(
    sessionId: string,
    options?: SessionArchiveSyncStatusOptions,
  ): SessionArchiveSyncStatus {
    const session = this.getSession(sessionId);
    if (session === undefined || session.archiveMode === "local_only") {
      return {
        scope: "session",
        archiveMode: "local_only",
        state: "local_only",
        pendingCount: 0,
        pendingBytes: 0,
      };
    }

    const turnId = options?.turnId;
    const outboxFilterClause =
      turnId !== undefined
        ? `WHERE o.session_id = ?
             AND (
               (o.fact_kind = 'turn_observation' AND o.object_id = ?)
               OR (o.fact_kind = 'transcript_entry' AND EXISTS (
                 SELECT 1 FROM transcript_entries te WHERE te.entry_id = o.object_id AND te.turn_id = ?
               ))
               OR (o.fact_kind = 'tool_call_observation' AND EXISTS (
                 SELECT 1 FROM tool_calls tc WHERE tc.session_id = o.session_id AND tc.tool_call_id = o.object_id AND tc.turn_id = ?
               ))
               OR (o.fact_kind = 'milestone' AND EXISTS (
                 SELECT 1 FROM milestones m WHERE m.milestone_id = o.object_id AND m.turn_id = ?
               ))
               OR (o.fact_kind = 'usage_ledger' AND EXISTS (
                 SELECT 1 FROM usage_ledger ul WHERE ul.ledger_id = o.object_id AND ul.turn_id = ?
               ))
               OR (o.fact_kind = 'attachment' AND EXISTS (
                 SELECT 1 FROM transcript_attachments ta WHERE ta.attachment_id = o.object_id AND ta.turn_id = ?
               ))
               OR (o.fact_kind = 'blob' AND (
                 EXISTS (SELECT 1 FROM turns t WHERE t.turn_id = ? AND (t.prompt_blob_hash = o.fact_id OR t.result_blob_hash = o.fact_id))
                 OR EXISTS (SELECT 1 FROM transcript_entries te WHERE te.turn_id = ? AND te.blob_hash = o.fact_id)
                 OR EXISTS (SELECT 1 FROM transcript_attachments ta WHERE ta.turn_id = ? AND ta.blob_hash = o.fact_id)
               ))
             )`
        : "WHERE o.session_id = ?";
    const outboxArgs: readonly SQLInputValue[] =
      turnId !== undefined
        ? [
            sessionId,
            turnId,
            turnId,
            turnId,
            turnId,
            turnId,
            turnId,
            turnId,
            turnId,
            turnId,
          ]
        : [sessionId];

    const outboxRow = asPlainRow(
      this.#db
        .prepare(
          `SELECT
            COUNT(*) AS cnt,
            COALESCE(SUM(LENGTH(o.payload_json) + COALESCE(b.byte_length, 0)), 0) AS bytes
           FROM outbox o
           LEFT JOIN transcript_blobs b
             ON o.fact_kind = 'blob' AND b.blob_hash = o.fact_id
           ${outboxFilterClause}`,
        )
        .get(...outboxArgs),
    );
    const pendingCount = reqNum(outboxRow, "cnt");
    const pendingBytes = reqNum(outboxRow, "bytes");

    const sessionConflictRaw = this.#db
      .prepare(
        `SELECT o.conflict_error
         FROM outbox o
         ${outboxFilterClause} AND o.conflict_error IS NOT NULL
         ORDER BY o.outbox_seq DESC
         LIMIT 1`,
      )
      .get(...outboxArgs);
    const sessionConflict =
      sessionConflictRaw !== undefined
        ? optStr(asPlainRow(sessionConflictRaw), "conflict_error")
        : undefined;

    let lastFactAckAt: string | undefined;
    let lastHeartbeatAt: string | undefined;
    let lastNodeContactAt: string | undefined;
    let hubError: string | undefined;
    let authState: HubOutboxAuthState = "ok";
    if (session.archiveHubUrl !== undefined) {
      const stateRaw = this.#db
        .prepare(
          "SELECT last_fact_ack_at, last_heartbeat_at, last_sync_at, last_sync_error, auth_state FROM hub_sync_state WHERE target_hub_url = ?",
        )
        .get(session.archiveHubUrl);
      if (stateRaw !== undefined) {
        const plain = asPlainRow(stateRaw);
        lastFactAckAt = optStr(plain, "last_fact_ack_at");
        lastHeartbeatAt = optStr(plain, "last_heartbeat_at");
        lastNodeContactAt =
          optStr(plain, "last_sync_at") ?? lastHeartbeatAt ?? lastFactAckAt;
        hubError = optStr(plain, "last_sync_error");
        authState = parseHubAuthState(optStr(plain, "auth_state"));
      }
    }

    const hasDeferred = this.#hasDeferredSyncPending(sessionId, turnId);
    // Heartbeat contact never marks unconfirmed session/turn facts as archived.
    const state =
      pendingCount > 0 || hasDeferred || lastFactAckAt === undefined
        ? "pending"
        : "confirmed";

    if (
      options?.authAvailable !== undefined &&
      session.archiveHubUrl !== undefined
    ) {
      const resolvedAuth = resolveEffectiveHubAuthStatus({
        hubUrl: session.archiveHubUrl,
        storedAuthState: authState,
        storedHubError: hubError,
        authAvailable: options.authAvailable,
        requiresAuth:
          state === "pending" ||
          (turnId === undefined && session.lifecycle === "open"),
      });
      authState = resolvedAuth.authState;
      hubError = resolvedAuth.hubError;
    }
    const lastSyncError = sessionConflict ?? hubError;

    return {
      scope: "session",
      archiveMode: "hub",
      ...(session.archiveHubUrl !== undefined
        ? { archiveHubUrl: session.archiveHubUrl }
        : {}),
      state,
      authState,
      pendingCount,
      pendingBytes,
      ...(lastFactAckAt !== undefined ? { lastFactAckAt } : {}),
      ...(lastHeartbeatAt !== undefined ? { lastHeartbeatAt } : {}),
      ...(lastFactAckAt !== undefined ? { lastSyncAt: lastFactAckAt } : {}),
      ...(lastNodeContactAt !== undefined ? { lastNodeContactAt } : {}),
      ...(lastSyncError !== undefined ? { lastSyncError } : {}),
    };
  }

  #projectToolCall(row: SqlRow): ToolCall {
    const parentToolCallId = optStr(row, "parent_tool_call_id");
    const endedAt = optStr(row, "ended_at");
    const durationMs = optNum(row, "duration_ms");
    const inputEntryId = optStr(row, "input_entry_id");
    const outputEntryId = optStr(row, "output_entry_id");
    return {
      toolCallId: reqStr(row, "tool_call_id"),
      sessionId: reqStr(row, "session_id"),
      turnId: reqStr(row, "turn_id"),
      ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
      toolName: reqStr(row, "tool_name"),
      status: toolCallStatusSchema.parse(reqStr(row, "status")),
      startedAt: reqStr(row, "started_at"),
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(inputEntryId !== undefined ? { inputEntryId } : {}),
      ...(outputEntryId !== undefined ? { outputEntryId } : {}),
      completeness: transcriptCompletenessSchema.parse(
        reqStr(row, "completeness"),
      ),
    };
  }

  #projectMilestone(row: SqlRow): MilestoneEvent {
    const turnId = optStr(row, "turn_id");
    const byteLength = optNum(row, "byte_length");
    const durationMs = optNum(row, "duration_ms");
    const completenessRaw = optStr(row, "completeness");
    const completeness =
      completenessRaw !== undefined
        ? transcriptCompletenessSchema.parse(completenessRaw)
        : undefined;
    const turnStatusRaw = optStr(row, "turn_status");
    const turnStatus =
      turnStatusRaw !== undefined
        ? turnStatusSchema.parse(turnStatusRaw)
        : undefined;
    const toolCallId = optStr(row, "tool_call_id");
    const toolName = optStr(row, "tool_name");
    const errorCode = optStr(row, "error_code");
    return {
      milestoneId: reqStr(row, "milestone_id"),
      sessionId: reqStr(row, "session_id"),
      sequence: reqNum(row, "sequence"),
      ...(turnId !== undefined ? { turnId } : {}),
      kind: milestoneKindSchema.parse(reqStr(row, "kind")),
      observedAt: reqStr(row, "observed_at"),
      summary: reqStr(row, "summary"),
      ...(byteLength !== undefined ? { byteLength } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(completeness !== undefined ? { completeness } : {}),
      ...(turnStatus !== undefined ? { turnStatus } : {}),
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      ...(toolName !== undefined ? { toolName } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
    };
  }

  #projectAttachmentRow(row: SqlRow): TranscriptAttachmentRef {
    const delivery =
      reqStr(row, "delivery") === "inline_bytes"
        ? "inline_bytes"
        : "external_reference";
    const mediaType = optStr(row, "media_type");
    const originalName = optStr(row, "original_name");
    const byteLength = optNum(row, "byte_length");
    const sha256 = optStr(row, "sha256");
    const relativeExportPath = optStr(row, "relative_export_path");
    const externalUri = optStr(row, "external_uri");
    return {
      attachmentId: reqStr(row, "attachment_id"),
      delivery,
      ...(mediaType !== undefined ? { mediaType } : {}),
      ...(originalName !== undefined ? { originalName } : {}),
      ...(byteLength !== undefined ? { byteLength } : {}),
      ...(sha256 !== undefined ? { sha256 } : {}),
      ...(relativeExportPath !== undefined ? { relativeExportPath } : {}),
      ...(externalUri !== undefined ? { externalUri } : {}),
    };
  }

  #projectTranscriptEntryIndex(row: SqlRow): TranscriptEntryIndex {
    const turnId = optStr(row, "turn_id");
    const harness = optStr(row, "harness");
    const harnessVersion = optStr(row, "harness_version");
    const nativeType = optStr(row, "native_type");
    const nativeItemId = optStr(row, "native_item_id");
    const toolCallId = optStr(row, "tool_call_id");
    const parentToolCallId = optStr(row, "parent_tool_call_id");
    const contentBlobHash = optStr(row, "blob_hash");
    const replacesEquivalentEntryIds = parseJsonWithSchema(
      optStr(row, "replaces_entry_ids_json"),
      stringArraySchema,
    );
    const omittedBytes = optNum(row, "omitted_bytes");
    const summary = optStr(row, "summary");
    const attachmentId = optStr(row, "attachment_id");
    let attachment: TranscriptAttachmentRef | undefined;
    if (attachmentId !== undefined) {
      const attRaw = this.#db
        .prepare("SELECT * FROM transcript_attachments WHERE attachment_id = ?")
        .get(attachmentId);
      if (attRaw !== undefined) {
        attachment = this.#projectAttachmentRow(asPlainRow(attRaw));
      }
    }

    return {
      entryId: reqStr(row, "entry_id"),
      sessionId: reqStr(row, "session_id"),
      sequence: reqNum(row, "sequence"),
      ...(turnId !== undefined ? { turnId } : {}),
      observedAt: reqStr(row, "observed_at"),
      source: reqStr(row, "source") === "star" ? "star" : "harness",
      ...(harness !== undefined ? { harness } : {}),
      ...(harnessVersion !== undefined ? { harnessVersion } : {}),
      kind: transcriptEntryKindSchema.parse(reqStr(row, "kind")),
      ...(nativeType !== undefined ? { nativeType } : {}),
      ...(nativeItemId !== undefined ? { nativeItemId } : {}),
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
      role: transcriptEntryRoleSchema.parse(reqStr(row, "role")),
      ...(contentBlobHash !== undefined ? { contentBlobHash } : {}),
      ...(replacesEquivalentEntryIds !== undefined
        ? { replacesEquivalentEntryIds: [...replacesEquivalentEntryIds] }
        : {}),
      byteLength: reqNum(row, "byte_length"),
      completeness: transcriptCompletenessSchema.parse(
        reqStr(row, "completeness"),
      ),
      ...(omittedBytes !== undefined ? { omittedBytes } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(attachment !== undefined ? { attachment } : {}),
    };
  }
}
