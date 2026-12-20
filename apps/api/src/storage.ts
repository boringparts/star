import { createHash } from "node:crypto";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

import {
  KNOWN_ARCHIVE_TRANSCRIPT_EXPORT_KEYS,
  KNOWN_TRANSCRIPT_RECORD_KEYS,
  agentSessionLifecycleSchema,
  agentSessionSchema,
  archiveModeSchema,
  archivedTicketChangeOriginSchema,
  archivedTicketErrorSchema,
  archivedTicketFileStateSchema,
  archivedTicketGapSchema,
  archivedTicketObservationCompletenessSchema,
  buildToolCallDetail,
  canonicalJsonEqual,
  computeArchiveFactContentSha256,
  daemonDiagnosticsSchema,
  DEFAULT_MILESTONES_TAIL,
  DEFAULT_PAGE_LIMIT,
  deriveAgentSessionSummary,
  deriveReplyDeliveryStatus,
  dispatchOriginSchema,
  effortSelectionSchema,
  executionTargetSchema,
  executionTargetsEqual,
  factIdSchema,
  hubExecutionEventFactTypeSchema,
  hubExecutionEventFactTypeValues,
  hubSessionHistoryItemSchema,
  isTerminalToolCallStatus,
  isTerminalTurnStatus,
  MAX_MILESTONE_AFTER_SEQ,
  MAX_MILESTONES_TAIL,
  MAX_PAGE_LIMIT,
  mergeNodeHarnesses,
  mergeObservationGaps,
  mergeObservedTargetsForExport,
  milestoneEventSchema,
  milestoneKindSchema,
  normalizeExportAttachmentRef,
  observationGapSchema,
  quotaSnapshotSchema,
  quotaWindowSchema,
  rawCatalogSchema,
  replyDeliveryStatusSchema,
  sanitizeExtraRecordFields,
  sessionIdSchema,
  snapshotIdSchema,
  targetDivergenceSchema,
  ticketHistoryStateSchema,
  ticketObservationGraphConfigSchema,
  ticketObservationOperationSchema,
  tokenUsageSchema,
  toolCallIdSchema,
  toolCallSchema,
  toolCallStatusRank,
  toolCallStatusSchema,
  transcriptAttachmentRefSchema,
  transcriptCompletenessSchema,
  transcriptEntryKindSchema,
  transcriptEntryRoleSchema,
  transcriptRecordSchema,
  turnErrorSchema,
  turnIdSchema,
  turnObservationPayloadSchema,
  turnStatusSchema,
  usageCostSchema,
  usageLedgerEntrySchema,
  workspaceSchema,
  worktreeReclamationFactPayloadSchema,
  worktreeRetentionReasonSchema,
  type AgentSession,
  type AgentSessionLifecycle,
  type ArchiveExportRecord,
  type ArchiveFact,
  type ArchiveFactType,
  type DaemonDiagnostics,
  type DispatchOrigin,
  type HubAckedBlobItem,
  type HubAckedFactItem,
  type HubCatalogModelItem,
  type HubConflictedFactItem,
  type HubDiagnostics,
  type HubDispatchedItem,
  type HubDispatchedPageResponse,
  type HubExecutionEventItem,
  type HubExecutionEventsPageResponse,
  type HubExecutionWindowQuery,
  type HubExportExecutionQuery,
  type HubExportTicketsQuery,
  type HubGraphTicketHead,
  type HubGraphTicketsPageResponse,
  type HubGraphTicketsQuery,
  type HubIngestAttachment,
  type HubIngestBatchAck,
  type HubIngestBatchRequest,
  type HubMilestonesListResponse,
  type HubMilestonesQuery,
  type HubModelsQuery,
  type HubModelsResponse,
  type HubNodeDetailResponse,
  type HubNodeDiagnosticsSnapshot,
  type HubNodeSummary,
  type HubNodesQuery,
  type HubNodesResponse,
  type HubOriginTicketChangeItem,
  type HubOriginTicketChangesPageResponse,
  type HubOriginTicketChangesQuery,
  type HubQuotasQuery,
  type HubQuotasResponse,
  type HubRecordCounts,
  type HubSessionDetailResponse,
  type HubSessionHistoryItem,
  type HubSessionHistoryPageResponse,
  type HubSessionListItem,
  type HubSessionsQuery,
  type HubSessionsResponse,
  type HubTicketGraphReplicaSummary,
  type HubTicketGraphsPageResponse,
  type HubTicketGraphsQuery,
  type HubTicketGraphSummary,
  type HubTicketHistoryItem,
  type HubTicketHistoryPageResponse,
  type HubTicketHistoryQuery,
  type HubTicketObservationDetailItem,
  type HubTicketObservationDetailResponse,
  type HubTicketObservationsPageResponse,
  type HubTicketObservationsQuery,
  type HubTicketObservationSummary,
  type HubToolCallHistoryItem,
  type HubToolCallHistoryPageResponse,
  type HubTurnDetailResponse,
  type HubTurnHistoryItem,
  type HubTurnHistoryPageResponse,
  type HubTurnSessionContext,
  type HubUnconfirmedFactItem,
  type LedgerPageResponse,
  type MilestoneEvent,
  type ObservedTarget,
  type PaginationQuery,
  type QuotaSnapshot,
  type RawCatalog,
  type TicketExportRecord,
  type TicketGraphObservationFactPayload,
  type ToolCall,
  type ToolCallDetailResponse,
  type ToolHistoryQuery,
  type ToolsPageResponse,
  type TranscriptAttachmentRef,
  type TranscriptEntryIndex,
  type TranscriptPageResponse,
  type TranscriptRecord,
  type TranscriptToolCall,
  type Turn,
  type TurnObservationPayload,
  type TurnStatus,
  type TurnSummary,
  type TurnsPageResponse,
  type UsageLedgerEntry,
  type Workspace,
  type WorktreeReclamationFactPayload,
} from "@star/protocol";
import { z } from "zod";

export type HubStorageOptions = {
  readonly dbPath: string;
};

export type HubIngestResult =
  | {
      readonly ok: true;
      readonly ack: HubIngestBatchAck;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

export type HubToolCallLookupOutcome =
  | { readonly kind: "ok"; readonly detail: ToolCallDetailResponse }
  | { readonly kind: "session_not_found" }
  | { readonly kind: "turn_not_found" }
  | { readonly kind: "tool_call_not_found" }
  | {
      readonly kind: "turn_mismatch";
      readonly sessionId: string;
      readonly actualTurnId: string;
    };

export type HubToolCallHistoryLookupOutcome =
  | { readonly kind: "ok"; readonly page: HubToolCallHistoryPageResponse }
  | { readonly kind: "session_not_found" }
  | { readonly kind: "turn_not_found" }
  | { readonly kind: "tool_call_not_found" }
  | {
      readonly kind: "turn_mismatch";
      readonly sessionId: string;
      readonly actualTurnId: string;
    };

type SqlRow = Record<string, unknown>;

const GZIP_MIN_BYTES = 64;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/iu;

const extraRecordSchema = z.record(z.string(), z.unknown());
const stringArraySchema = z.array(z.string());
const quotaWindowsArraySchema = z.array(quotaWindowSchema);
const EXPORT_BATCH_SIZE = 100;

const nodesCursorSchema = z.strictObject({
  kind: z.literal("nodes"),
  nodeId: z.string().min(1),
});

const modelsCursorSchema = z.strictObject({
  kind: z.literal("models"),
  nodeId: z.string().min(1),
  harness: z.string().min(1),
  provider: z.string(),
  model: z.string().min(1),
  dupIndex: z.number().int().nonnegative(),
});

const quotasCursorSchema = z.strictObject({
  kind: z.literal("quotas"),
  observedAtMs: z.number().int(),
  snapshotId: snapshotIdSchema,
});

const sessionsCursorSchema = z.strictObject({
  kind: z.literal("sessions"),
  createdAtMs: z.number().finite(),
  createdAt: z.string().min(1),
  sessionId: z.string().min(1),
});

const sessionHistoryCursorSchema = z.strictObject({
  kind: z.literal("session_history"),
  scopeId: sessionIdSchema,
  observedAtMs: z.number().finite(),
  factId: factIdSchema,
});

const toolsCursorSchema = z.strictObject({
  kind: z.literal("tools"),
  scope: z.enum(["session", "turn"]),
  scopeId: z.string().min(1),
  startedAtMs: z.number().int(),
  toolCallId: z.string().min(1),
});

const toolHistoryCursorSchema = z.strictObject({
  kind: z.literal("tool_history"),
  scope: z.enum(["session", "turn"]),
  scopeId: z.string().min(1),
  toolCallId: toolCallIdSchema,
  observedAtMs: z.number().int(),
  factId: factIdSchema,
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

const turnsCursorSchema = z.strictObject({
  kind: z.literal("turns"),
  scope: z.literal("session"),
  scopeId: sessionIdSchema,
  turnSeq: z.number().int().positive(),
});

const turnHistoryCursorSchema = z.strictObject({
  kind: z.literal("turn_history"),
  scopeId: turnIdSchema,
  observedAtMs: z.number().int(),
  factId: factIdSchema,
});

const executionEventsCursorSchema = z.strictObject({
  kind: z.literal("execution_events"),
  observedAtMs: z.number().int(),
  factId: factIdSchema,
});

const EXECUTION_FACT_TYPES_SQL = hubExecutionEventFactTypeValues
  .map((factType) => `'${factType}'`)
  .join(", ");

const dispatchedCursorSchema = z.strictObject({
  kind: z.literal("dispatched"),
  scope: z.enum(["session", "turn"]),
  scopeId: z.string().min(1),
  observedAtMs: z.number().int(),
  childSessionId: sessionIdSchema,
  childTurnId: z.string(),
});

const ticketGraphsCursorSchema = z.strictObject({
  kind: z.literal("ticket_graphs"),
  ticketGraphId: z.string().min(1),
});

const graphTicketsCursorSchema = z.strictObject({
  kind: z.literal("graph_tickets"),
  scopeId: z.string().min(1),
  ticketId: z.string().min(1),
  nodeId: z.string().min(1),
  copyRoot: z.string().min(1),
});

const ticketHistoryCursorSchema = z.strictObject({
  kind: z.literal("ticket_history"),
  ticketGraphId: z.string().min(1),
  ticketId: z.string().min(1),
  observedAtMs: z.number().int(),
  changeId: z.string().min(1),
});

const ticketObservationsCursorSchema = z.strictObject({
  kind: z.literal("ticket_observations"),
  observedAtMs: z.number().int(),
  factId: z.string().min(1),
});

const originTicketChangesCursorSchema = z.strictObject({
  kind: z.literal("origin_ticket_changes"),
  scope: z.enum(["turn", "session"]),
  scopeId: z.string().min(1),
  observedAtMs: z.number().int(),
  changeId: z.string().min(1),
});

export class InvalidCursorError extends Error {
  constructor(message = "Invalid pagination cursor.") {
    super(message);
    this.name = "InvalidCursorError";
  }
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor<Schema extends z.ZodType>(
  raw: string,
  schema: Schema,
): z.output<Schema> {
  try {
    const json = Buffer.from(raw, "base64url").toString("utf8");
    if (Buffer.from(json, "utf8").toString("base64url") !== raw) {
      throw new InvalidCursorError();
    }
    const parsed: unknown = JSON.parse(json);
    const checked = schema.safeParse(parsed);
    if (!checked.success) {
      throw new InvalidCursorError();
    }
    return checked.data;
  } catch (error) {
    if (error instanceof InvalidCursorError) {
      throw error;
    }
    throw new InvalidCursorError();
  }
}

function paginateSorted<T, CursorKey extends Record<string, unknown>>(options: {
  readonly items: readonly T[];
  readonly cursor: string | undefined;
  readonly limit: number | undefined;
  readonly cursorSchema: z.ZodType<CursorKey>;
  readonly isAfterCursor: (item: T, cursorKey: CursorKey) => boolean;
  readonly toCursorKey: (item: T) => CursorKey;
}): {
  readonly items: T[];
  readonly totalCount: number;
  readonly nextCursor?: string;
} {
  const totalCount = options.items.length;
  const cursorKey =
    options.cursor !== undefined
      ? decodeCursor(options.cursor, options.cursorSchema)
      : undefined;
  const filtered =
    cursorKey !== undefined
      ? options.items.filter((item) => options.isAfterCursor(item, cursorKey))
      : [...options.items];
  const limit = options.limit ?? DEFAULT_PAGE_LIMIT;
  const hasMore = filtered.length > limit;
  const pageItems = filtered.slice(0, limit);
  const nextCursor =
    hasMore && pageItems.length > 0
      ? encodeCursor(options.toCursorKey(pageItems.at(-1)!))
      : undefined;
  return {
    items: pageItems,
    totalCount,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function toEpochMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function compareIsoTimestamps(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (
    Number.isFinite(leftMs) &&
    Number.isFinite(rightMs) &&
    leftMs !== rightMs
  ) {
    return leftMs - rightMs;
  }
  return compareStrings(left, right);
}

function compareSessionsDesc(left: AgentSession, right: AgentSession): number {
  const timeCmp = compareIsoTimestamps(right.createdAt, left.createdAt);
  if (timeCmp !== 0) {
    return timeCmp;
  }
  return compareStrings(left.sessionId, right.sessionId);
}

function decodeBase64Strict(
  encoded: string,
  expectedByteLength: number,
): Uint8Array | undefined {
  if (expectedByteLength === 0) {
    return encoded === "" ? new Uint8Array(0) : undefined;
  }
  if (
    encoded.length === 0 ||
    encoded.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)
  ) {
    return undefined;
  }
  const decoded = Buffer.from(encoded, "base64");
  if (
    decoded.byteLength !== expectedByteLength ||
    decoded.toString("base64") !== encoded
  ) {
    return undefined;
  }
  return decoded;
}

function asPlainRow(raw: unknown): SqlRow {
  if (typeof raw !== "object" || raw === null) {
    return {};
  }
  const copy: SqlRow = {};
  for (const [key, value] of Object.entries(raw)) {
    copy[key] = value;
  }
  return copy;
}

function reqStr(row: SqlRow, key: string): string {
  const value = row[key];
  if (typeof value !== "string") {
    throw new Error(`Expected string column ${key}`);
  }
  return value;
}

function optStr(row: SqlRow, key: string): string | undefined {
  const value = row[key];
  return typeof value === "string" ? value : undefined;
}

function reqNum(row: SqlRow, key: string): number {
  const value = row[key];
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  throw new Error(`Expected numeric column ${key}`);
}

function optNum(row: SqlRow, key: string): number | undefined {
  const value = row[key];
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  return undefined;
}

function reqBool(row: SqlRow, key: string): boolean {
  return reqNum(row, key) !== 0;
}

function optBool(row: SqlRow, key: string): boolean | undefined {
  const value = optNum(row, key);
  return value === undefined ? undefined : value !== 0;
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

function normalizeObservedTarget(
  target: ObservedTarget | undefined,
): ObservedTarget | undefined {
  if (target === undefined) {
    return undefined;
  }
  const out: {
    harnessVersion?: string;
    provider?: string;
    model?: string;
    effort?: string;
    nativeSessionId?: string;
  } = {};
  if (target.harnessVersion !== undefined) {
    out.harnessVersion = target.harnessVersion;
  }
  if (target.provider !== undefined) {
    out.provider = target.provider;
  }
  if (target.model !== undefined) {
    out.model = target.model;
  }
  if (target.effort !== undefined) {
    out.effort = target.effort;
  }
  if (target.nativeSessionId !== undefined) {
    out.nativeSessionId = target.nativeSessionId;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function observedTargetIsSubset(
  existing: ObservedTarget | undefined,
  incoming: ObservedTarget | undefined,
): boolean {
  const normalizedIncoming = normalizeObservedTarget(incoming);
  if (normalizedIncoming === undefined) {
    return true;
  }
  const normalizedExisting = normalizeObservedTarget(existing);
  const keys = [
    "harnessVersion",
    "provider",
    "model",
    "effort",
    "nativeSessionId",
  ] as const;
  for (const key of keys) {
    const incomingVal = normalizedIncoming[key];
    if (
      incomingVal !== undefined &&
      normalizedExisting?.[key] !== incomingVal
    ) {
      return false;
    }
  }
  return true;
}

const mergeObservedTarget = mergeObservedTargetsForExport;

const TURN_STATUS_RANK: Readonly<Record<TurnStatus, number>> = {
  running: 1,
  stopping: 2,
  unknown: 3,
  completed: 4,
  interrupted: 4,
  failed: 4,
  lost: 4,
};

function turnStatusRank(status: TurnStatus): number {
  return TURN_STATUS_RANK[status];
}

function extractUnknownExtraFields(
  record: TranscriptRecord,
): Readonly<Record<string, unknown>> | undefined {
  return sanitizeExtraRecordFields(record, KNOWN_TRANSCRIPT_RECORD_KEYS);
}

function validateBatchRequest(
  request: HubIngestBatchRequest,
): string | undefined {
  if (
    request.telemetry?.catalog !== undefined &&
    request.telemetry.catalog.nodeId !== request.nodeId
  ) {
    return `Catalog nodeId '${request.telemetry.catalog.nodeId}' does not match batch nodeId '${request.nodeId}'.`;
  }
  if (
    request.telemetry?.diagnostics !== undefined &&
    request.telemetry.diagnostics.nodeId !== request.nodeId
  ) {
    return `Diagnostics nodeId '${request.telemetry.diagnostics.nodeId}' does not match batch nodeId '${request.nodeId}'.`;
  }
  for (const fact of request.facts) {
    if (fact.nodeId !== request.nodeId) {
      return `Fact '${fact.factId}' nodeId '${fact.nodeId}' does not match batch nodeId '${request.nodeId}'.`;
    }
    switch (fact.factType) {
      case "session_state":
        if (fact.payload.nodeId !== request.nodeId) {
          return `Session '${fact.payload.sessionId}' nodeId '${fact.payload.nodeId}' does not match batch nodeId '${request.nodeId}'.`;
        }
        if (fact.subject.sessionId !== fact.payload.sessionId) {
          return `Fact '${fact.factId}' subject.sessionId '${fact.subject.sessionId}' does not match payload.sessionId '${fact.payload.sessionId}'.`;
        }
        break;
      case "turn_observation":
        if (
          fact.subject.sessionId !== fact.payload.sessionId ||
          fact.subject.turnId !== fact.payload.turnId
        ) {
          return `Fact '${fact.factId}' subject does not match turn payload identifiers.`;
        }
        break;
      case "milestone":
        if (
          fact.subject.sessionId !== fact.payload.sessionId ||
          fact.subject.milestoneId !== fact.payload.milestoneId ||
          fact.subject.turnId !== fact.payload.turnId
        ) {
          return `Fact '${fact.factId}' subject does not match milestone payload identifiers.`;
        }
        break;
      case "transcript_entry":
        if (
          fact.subject.sessionId !== fact.payload.sessionId ||
          fact.subject.entryId !== fact.payload.entryId ||
          fact.subject.turnId !== fact.payload.turnId
        ) {
          return `Fact '${fact.factId}' subject does not match transcript_entry payload identifiers.`;
        }
        break;
      case "tool_call_observation":
        if (
          fact.subject.sessionId !== fact.payload.sessionId ||
          fact.subject.turnId !== fact.payload.turnId ||
          fact.subject.toolCallId !== fact.payload.toolCallId
        ) {
          return `Fact '${fact.factId}' subject does not match tool_call_observation payload identifiers.`;
        }
        break;
      case "attachment":
        if (
          fact.subject.sessionId !== fact.payload.sessionId ||
          fact.subject.attachmentId !== fact.payload.attachmentId ||
          fact.subject.turnId !== fact.payload.turnId
        ) {
          return `Fact '${fact.factId}' subject does not match attachment payload identifiers.`;
        }
        break;
      case "usage_ledger":
        if (fact.payload.nodeId !== request.nodeId) {
          return `Usage ledger '${fact.payload.ledgerId}' nodeId '${fact.payload.nodeId}' does not match batch nodeId '${request.nodeId}'.`;
        }
        if (
          fact.subject.sessionId !== fact.payload.sessionId ||
          fact.subject.turnId !== fact.payload.turnId ||
          fact.subject.ledgerId !== fact.payload.ledgerId
        ) {
          return `Fact '${fact.factId}' subject does not match usage_ledger payload identifiers.`;
        }
        break;
      case "quota_snapshot":
        if (fact.payload.nodeId !== request.nodeId) {
          return `Quota snapshot '${fact.payload.snapshotId}' nodeId '${fact.payload.nodeId}' does not match batch nodeId '${request.nodeId}'.`;
        }
        if (
          fact.subject.snapshotId !== fact.payload.snapshotId ||
          fact.subject.harness !== fact.payload.harness
        ) {
          return `Fact '${fact.factId}' subject does not match quota_snapshot payload identifiers.`;
        }
        break;
      case "ticket_graph_observation":
        if (
          fact.payload.graphConfig !== undefined &&
          fact.payload.graphConfig.ticketGraphId !== fact.subject.ticketGraphId
        ) {
          return `Fact '${fact.factId}' graphConfig.ticketGraphId '${fact.payload.graphConfig.ticketGraphId}' does not match subject.ticketGraphId '${fact.subject.ticketGraphId}'.`;
        }
        break;
    }
  }
  return undefined;
}

function safeStatSize(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

export type HubStorageErrorCode =
  | "HUB_STORAGE_INVALID_PATH"
  | "HUB_STORAGE_INCOMPLETE_WAL"
  | "LEGACY_HUB_STORAGE_UNSUPPORTED"
  | "HUB_STORAGE_GENERATION_MISMATCH";

const HUB_UPGRADE_ORDER_HINT =
  "Upgrade order: (1) finish active turns, handle worktrees, and flush pending archive uploads with your previous Star installation (0.2.0 or development v2), then stop the old daemon and Hub; (2) deploy the new Hub with a fresh STAR_HUB_DB_PATH (default /data/hub-v3.sqlite); (3) start the new node with a fresh STAR_STATE_DIR (default <xdgData>/star-v3) and configure reporting; (4) switch readers to the new star-hub client.";

const legacyHubTableNames = new Set([
  "hub_blobs",
  "hub_attachments",
  "hub_nodes",
  "hub_quota_snapshots",
  "hub_sessions",
  "hub_turns",
  "hub_tool_calls",
  "hub_transcript_entries",
  "hub_milestones",
  "hub_usage_ledger",
]);

export class HubStorageError extends Error {
  override readonly name = "HubStorageError";
  readonly code: HubStorageErrorCode;

  constructor(code: HubStorageErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.code = code;
  }
}

export type HubStorageGenerationInspection =
  | { readonly status: "fresh" }
  | { readonly status: "current_v3" };

function getFsErrnoCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

function pathExistsNoFollow(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    const code = getFsErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
}

function getRegularFileSize(filePath: string): number | undefined {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return undefined;
    }
    return st.size;
  } catch {
    return undefined;
  }
}

type HubSqliteProbeResult =
  | { readonly status: "current_v3" }
  | { readonly status: "inconclusive" };

function classifyOpenedHubSqlite(
  db: DatabaseSync,
  dbPath: string,
): HubSqliteProbeResult {
  const tableRows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all() as readonly { readonly name?: unknown }[];
  const tables = new Set(
    tableRows
      .map((row) => row.name)
      .filter((name): name is string => typeof name === "string"),
  );

  if (tables.size === 0) {
    return { status: "inconclusive" };
  }

  if (!tables.has("hub_meta")) {
    for (const table of tables) {
      if (legacyHubTableNames.has(table)) {
        throw new HubStorageError(
          "LEGACY_HUB_STORAGE_UNSUPPORTED",
          `Refusing to open Star 0.2.0 (v1) Hub database '${dbPath}' because it uses an unsupported legacy storage format. The existing database, WAL, and inline attachments were left untouched. ${HUB_UPGRADE_ORDER_HINT}`,
        );
      }
    }
    throw new HubStorageError(
      "HUB_STORAGE_GENERATION_MISMATCH",
      `Refusing to open Hub database '${dbPath}': database contains an unrecognized storage layout. Use a fresh STAR_HUB_DB_PATH (default /data/hub-v3.sqlite).`,
    );
  }

  const metaRows = db
    .prepare(
      "SELECT key, value FROM hub_meta WHERE key IN ('storage_generation', 'archive_protocol_version')",
    )
    .all() as readonly { readonly key?: unknown; readonly value?: unknown }[];
  const meta = new Map<string, string>();
  for (const row of metaRows) {
    if (typeof row.key === "string" && typeof row.value === "string") {
      meta.set(row.key, row.value);
    }
  }
  const storageGeneration = meta.get("storage_generation");
  const protocolVersion = meta.get("archive_protocol_version");
  if (storageGeneration === "3" && protocolVersion === "3") {
    return { status: "current_v3" };
  }
  if (
    storageGeneration === "1" ||
    storageGeneration === "2" ||
    ((storageGeneration === undefined || storageGeneration === "3") &&
      (protocolVersion === "1" || protocolVersion === "2"))
  ) {
    throw new HubStorageError(
      "LEGACY_HUB_STORAGE_UNSUPPORTED",
      `Refusing to open legacy Hub database '${dbPath}' (storage_generation=${storageGeneration === undefined ? "missing" : `'${storageGeneration}'`}, archive_protocol_version=${protocolVersion === undefined ? "missing" : `'${protocolVersion}'`}; expected generation '3' and protocol '3'). Star 0.2.0 and development v2 Hub databases are unsupported. The existing database, WAL, and inline attachments were left untouched. ${HUB_UPGRADE_ORDER_HINT}`,
    );
  }
  throw new HubStorageError(
    "HUB_STORAGE_GENERATION_MISMATCH",
    `Refusing to open Hub database '${dbPath}': incompatible Hub storage generation or archive protocol version (expected generation 3 and protocol 3; found generation ${storageGeneration === undefined ? "missing" : `'${storageGeneration}'`}, protocol ${protocolVersion === undefined ? "missing" : `'${protocolVersion}'`}). Existing files were left untouched.`,
  );
}

/**
 * Zero-write pre-open probe verifying whether `dbPath` is fresh or a supported
 * generation-3 Hub archive database, rejecting symlinks, non-regular files,
 * orphan WAL/SHM files, Star 0.2.0 / development v2 databases, and mismatched
 * generations without creating directories or modifying/creating `-wal`/`-shm` files.
 */
export function inspectHubStorageGeneration(
  dbPath: string,
): HubStorageGenerationInspection {
  let dbStat;
  try {
    dbStat = lstatSync(dbPath);
  } catch (error) {
    const code = getFsErrnoCode(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw new HubStorageError(
        "HUB_STORAGE_INVALID_PATH",
        `Failed inspecting Hub database path '${dbPath}': ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }
  }

  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;

  if (dbStat === undefined) {
    if (pathExistsNoFollow(walPath) || pathExistsNoFollow(shmPath)) {
      throw new HubStorageError(
        "HUB_STORAGE_INCOMPLETE_WAL",
        `Refusing to initialize missing Hub database '${dbPath}' because orphan WAL/SHM files exist alongside it. Preserve or inspect those files and choose a fresh STAR_HUB_DB_PATH.`,
      );
    }
    return { status: "fresh" };
  }

  if (dbStat.isSymbolicLink() || !dbStat.isFile()) {
    throw new HubStorageError(
      "HUB_STORAGE_INVALID_PATH",
      `Refusing to open Hub database '${dbPath}': target must be a regular file (symbolic links and directories are not allowed).`,
    );
  }

  if (dbStat.size === 0) {
    if (pathExistsNoFollow(walPath) || pathExistsNoFollow(shmPath)) {
      throw new HubStorageError(
        "HUB_STORAGE_INCOMPLETE_WAL",
        `Refusing to initialize empty Hub database '${dbPath}' because WAL/SHM files exist alongside it. Preserve or inspect those files and choose a fresh STAR_HUB_DB_PATH.`,
      );
    }
    return { status: "fresh" };
  }

  const walSize = getRegularFileSize(walPath) ?? 0;
  const immutableUri = `${pathToFileURL(path.resolve(dbPath)).href}?mode=ro&immutable=1`;
  let probeResult: HubSqliteProbeResult;
  let immutableDb: DatabaseSync | undefined;
  try {
    immutableDb = new DatabaseSync(immutableUri, { readOnly: true });
    probeResult = classifyOpenedHubSqlite(immutableDb, dbPath);
  } catch (error) {
    if (error instanceof HubStorageError) {
      throw error;
    }
    if (walSize === 0) {
      throw new HubStorageError(
        "HUB_STORAGE_GENERATION_MISMATCH",
        `Refusing to open Hub database '${dbPath}': file could not be inspected as a valid SQLite database (${error instanceof Error ? error.message : String(error)}).`,
        error,
      );
    }
    probeResult = { status: "inconclusive" };
  } finally {
    immutableDb?.close();
  }

  if (probeResult.status === "current_v3") {
    return { status: "current_v3" };
  }

  if (walSize === 0) {
    throw new HubStorageError(
      "HUB_STORAGE_GENERATION_MISMATCH",
      `Refusing to open Hub database '${dbPath}': file is non-empty but does not match a supported Hub storage generation.`,
    );
  }

  // Uncheckpointed WAL may hold initial schema pages; replay in a disposable temp copy.
  let probeDir: string | undefined;
  let tempDb: DatabaseSync | undefined;
  try {
    probeDir = mkdtempSync(path.join(tmpdir(), "star-hub-probe-"));
    const tempDbPath = path.join(probeDir, "hub.sqlite");
    copyFileSync(dbPath, tempDbPath);
    copyFileSync(walPath, `${tempDbPath}-wal`);
    tempDb = new DatabaseSync(tempDbPath, { readOnly: true });
    const walResult = classifyOpenedHubSqlite(tempDb, dbPath);
    if (walResult.status === "current_v3") {
      return { status: "current_v3" };
    }
    throw new HubStorageError(
      "HUB_STORAGE_GENERATION_MISMATCH",
      `Refusing to open Hub database '${dbPath}': database and WAL do not match a supported Hub storage generation.`,
    );
  } catch (error) {
    if (error instanceof HubStorageError) {
      throw error;
    }
    throw new HubStorageError(
      "HUB_STORAGE_GENERATION_MISMATCH",
      `Refusing to open Hub database '${dbPath}': database and WAL could not be inspected (${error instanceof Error ? error.message : String(error)}).`,
      error,
    );
  } finally {
    tempDb?.close();
    if (probeDir !== undefined) {
      rmSync(probeDir, { recursive: true, force: true });
    }
  }
}

/**
 * Persistent SQLite archive for `@star/api` Hub using the Node 24/26
 * `DatabaseSync` intersection (`WAL`, `STRICT` tables, gzip compression for
 * large blobs/attachments, immutable conflict detection, and out-of-order
 * regression guards).
 */
export class HubStorage {
  readonly #db: DatabaseSync;
  readonly #dbPath: string;

  constructor(options: HubStorageOptions) {
    this.#dbPath = options.dbPath;
    inspectHubStorageGeneration(this.#dbPath);
    mkdirSync(path.dirname(this.#dbPath), { recursive: true });
    this.#db = new DatabaseSync(this.#dbPath, {
      enableForeignKeyConstraints: true,
      timeout: 5000,
    });
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
    this.#initializeSchema();
  }

  close(): void {
    if (this.#db.isOpen) {
      this.#db.close();
    }
  }

  #initializeSchema(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS hub_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS hub_blobs (
        blob_hash TEXT PRIMARY KEY,
        raw_byte_length INTEGER NOT NULL,
        raw_sha256 TEXT NOT NULL,
        compression TEXT NOT NULL,
        stored_byte_length INTEGER NOT NULL,
        encoding TEXT NOT NULL,
        content BLOB NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS hub_attachments (
        attachment_id TEXT PRIMARY KEY,
        fact_hash TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn_id TEXT,
        delivery TEXT NOT NULL,
        media_type TEXT,
        original_name TEXT,
        byte_length INTEGER,
        sha256 TEXT,
        relative_export_path TEXT,
        blob_hash TEXT REFERENCES hub_blobs(blob_hash),
        external_uri TEXT,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS hub_nodes (
        node_id TEXT PRIMARY KEY,
        last_heartbeat_at TEXT NOT NULL,
        diagnostics_observed_at TEXT,
        diagnostics_json TEXT,
        catalog_observed_at TEXT,
        catalog_json TEXT
      ) STRICT;

      CREATE TABLE IF NOT EXISTS hub_quota_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        fact_hash TEXT NOT NULL,
        node_id TEXT NOT NULL,
        harness TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        observed_at_ms INTEGER NOT NULL,
        auth_error TEXT,
        rate_limit_error TEXT,
        windows_json TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_hub_quota_node_harness
        ON hub_quota_snapshots (node_id, harness, observed_at_ms DESC, snapshot_id DESC);

      CREATE INDEX IF NOT EXISTS idx_hub_quota_node_observed_asc
        ON hub_quota_snapshots (node_id, observed_at_ms ASC, snapshot_id ASC);

      CREATE INDEX IF NOT EXISTS idx_hub_quota_observed_asc
        ON hub_quota_snapshots (observed_at_ms ASC, snapshot_id ASC);

      CREATE TABLE IF NOT EXISTS hub_sessions (
        session_id TEXT PRIMARY KEY,
        fact_hash TEXT NOT NULL,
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
        workspace_json TEXT NOT NULL,
        reclaimed_at TEXT,
        reclaimed_commit_hash TEXT,
        preserved_git_ref TEXT,
        archive_mode TEXT NOT NULL,
        archive_hub_url TEXT,
        allow_nested_dispatch INTEGER NOT NULL DEFAULT 0,
        dispatch_origin_json TEXT,
        native_context_recoverable INTEGER NOT NULL,
        reported_turn_count INTEGER NOT NULL,
        reported_latest_turn_id TEXT,
        reported_latest_turn_status TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        closed_at TEXT
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_hub_sessions_node
        ON hub_sessions (node_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS hub_turns (
        turn_id TEXT PRIMARY KEY,
        fact_hash TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn_seq INTEGER NOT NULL,
        status TEXT NOT NULL,
        daemon_version TEXT,
        reply_delivery_status TEXT NOT NULL DEFAULT 'pending',
        reply_delivery_detail TEXT,
        requested_target_json TEXT NOT NULL,
        effort_selection TEXT NOT NULL,
        observed_harness_version TEXT,
        observed_provider TEXT,
        observed_model TEXT,
        observed_effort TEXT,
        observed_native_session_id TEXT,
        target_divergence_json TEXT,
        prompt_blob_hash TEXT REFERENCES hub_blobs(blob_hash),
        result_blob_hash TEXT REFERENCES hub_blobs(blob_hash),
        error_json TEXT,
        has_transcript_gap INTEGER NOT NULL,
        observation_gaps_json TEXT,
        dispatch_origin_json TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        UNIQUE (session_id, turn_seq)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS hub_tool_calls (
        session_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        fact_hash TEXT NOT NULL,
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

      CREATE TABLE IF NOT EXISTS hub_transcript_entries (
        entry_id TEXT PRIMARY KEY,
        fact_hash TEXT NOT NULL,
        session_id TEXT NOT NULL,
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
        content_blob_hash TEXT,
        effective_blob_hash TEXT REFERENCES hub_blobs(blob_hash),
        replaces_entry_ids_json TEXT,
        byte_length INTEGER NOT NULL,
        completeness TEXT NOT NULL,
        omitted_bytes INTEGER,
        summary TEXT,
        attachment_id TEXT,
        attachment_json TEXT,
        native_payload_json TEXT,
        extra_json TEXT,
        has_content_text INTEGER NOT NULL DEFAULT 0,
        UNIQUE (session_id, sequence)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_hub_transcript_turn_seq
        ON hub_transcript_entries (turn_id, sequence ASC);

      CREATE INDEX IF NOT EXISTS idx_hub_transcript_session_turn_seq
        ON hub_transcript_entries (session_id, turn_id, sequence ASC);

      CREATE TABLE IF NOT EXISTS hub_milestones (
        milestone_id TEXT PRIMARY KEY,
        fact_hash TEXT NOT NULL,
        session_id TEXT NOT NULL,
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
        UNIQUE (session_id, sequence)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_hub_milestones_turn_seq
        ON hub_milestones (turn_id, sequence ASC);

      CREATE INDEX IF NOT EXISTS idx_hub_milestones_session_turn_seq
        ON hub_milestones (session_id, turn_id, sequence ASC);

      CREATE TABLE IF NOT EXISTS hub_usage_ledger (
        ledger_id TEXT PRIMARY KEY,
        fact_hash TEXT NOT NULL,
        node_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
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

      CREATE INDEX IF NOT EXISTS idx_hub_usage_session
        ON hub_usage_ledger (session_id, observed_at_ms ASC, ledger_id ASC);

      CREATE TABLE IF NOT EXISTS hub_facts (
        fact_id TEXT PRIMARY KEY,
        fact_type TEXT NOT NULL,
        node_id TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        observed_at_ms INTEGER NOT NULL,
        content_sha256 TEXT NOT NULL,
        subject_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        received_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_hub_facts_type_observed
        ON hub_facts (fact_type, observed_at_ms ASC, fact_id ASC);

      CREATE INDEX IF NOT EXISTS idx_hub_facts_node_observed
        ON hub_facts (node_id, observed_at_ms ASC, fact_id ASC);

      CREATE TABLE IF NOT EXISTS hub_turn_observations (
        fact_id TEXT PRIMARY KEY REFERENCES hub_facts(fact_id),
        node_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        turn_seq INTEGER NOT NULL,
        status TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        observed_at_ms INTEGER NOT NULL,
        content_sha256 TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        received_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_hub_turn_observations_turn_order
        ON hub_turn_observations (turn_id, observed_at_ms ASC, fact_id ASC);

      CREATE INDEX IF NOT EXISTS idx_hub_turn_observations_session_order
        ON hub_turn_observations (session_id, observed_at_ms ASC, fact_id ASC);

      CREATE TABLE IF NOT EXISTS hub_tool_call_observations (
        fact_id TEXT PRIMARY KEY REFERENCES hub_facts(fact_id),
        node_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL,
        status TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        observed_at_ms INTEGER NOT NULL,
        content_sha256 TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        received_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_hub_tool_call_observations_tool_order
        ON hub_tool_call_observations (session_id, tool_call_id, observed_at_ms ASC, fact_id ASC);

      CREATE TABLE IF NOT EXISTS hub_session_events (
        fact_id TEXT PRIMARY KEY REFERENCES hub_facts(fact_id),
        fact_type TEXT NOT NULL,
        node_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        observed_at_ms INTEGER NOT NULL,
        content_sha256 TEXT NOT NULL,
        subject_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        received_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_hub_session_events_session_order
        ON hub_session_events (session_id, observed_at_ms ASC, fact_id ASC);

      CREATE TABLE IF NOT EXISTS hub_session_reclamations (
        session_id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        latest_fact_id TEXT NOT NULL REFERENCES hub_facts(fact_id),
        latest_fact_hash TEXT NOT NULL,
        outcome TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        observed_at_ms INTEGER NOT NULL,
        worktree_path TEXT NOT NULL,
        repo_root TEXT,
        base_commit TEXT,
        retention_reason TEXT,
        retention_detail TEXT,
        reclaimed_at TEXT,
        commit_hash TEXT,
        preserved_git_ref TEXT
      ) STRICT;

      CREATE TABLE IF NOT EXISTS hub_dispatch_origins (
        child_session_id TEXT NOT NULL,
        child_turn_id TEXT NOT NULL DEFAULT '',
        parent_session_id TEXT NOT NULL,
        parent_turn_id TEXT,
        node_id TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        observed_at_ms INTEGER NOT NULL,
        source_fact_id TEXT NOT NULL,
        PRIMARY KEY (child_session_id, child_turn_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_hub_dispatch_by_parent_session
        ON hub_dispatch_origins (parent_session_id, observed_at_ms ASC, child_session_id ASC, child_turn_id ASC);

      CREATE INDEX IF NOT EXISTS idx_hub_dispatch_by_parent_turn
        ON hub_dispatch_origins (parent_turn_id, observed_at_ms ASC, child_session_id ASC, child_turn_id ASC);

      CREATE INDEX IF NOT EXISTS idx_hub_usage_turn
        ON hub_usage_ledger (turn_id, observed_at_ms ASC, ledger_id ASC);

      CREATE TABLE IF NOT EXISTS hub_ticket_observations (
        fact_id TEXT PRIMARY KEY REFERENCES hub_facts(fact_id),
        observation_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        ticket_graph_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        copy_root TEXT NOT NULL,
        config_path TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        observed_at_ms INTEGER NOT NULL,
        content_sha256 TEXT NOT NULL,
        completeness TEXT NOT NULL,
        graph_config_json TEXT,
        previous_ticket_graph_id TEXT,
        manifest_ticket_ids_json TEXT,
        gaps_json TEXT,
        origin_session_id TEXT,
        origin_turn_id TEXT,
        received_at TEXT NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_hub_ticket_obs_graph_order
        ON hub_ticket_observations (ticket_graph_id, observed_at_ms ASC, fact_id ASC);

      CREATE INDEX IF NOT EXISTS idx_hub_ticket_obs_node_order
        ON hub_ticket_observations (node_id, observed_at_ms ASC, fact_id ASC);

      CREATE TABLE IF NOT EXISTS hub_ticket_items (
        change_id TEXT PRIMARY KEY,
        observation_fact_id TEXT NOT NULL REFERENCES hub_ticket_observations(fact_id),
        node_id TEXT NOT NULL,
        ticket_graph_id TEXT NOT NULL,
        copy_root TEXT NOT NULL,
        operation TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        observed_at_ms INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        ref TEXT,
        ticket_id TEXT NOT NULL,
        file_path TEXT,
        file_state TEXT NOT NULL,
        history_state TEXT NOT NULL,
        status_before TEXT,
        status_after TEXT,
        blocked_by_before_json TEXT,
        blocked_by_after_json TEXT,
        content_blob_hash TEXT REFERENCES hub_blobs(blob_hash),
        error_json TEXT,
        origin_session_id TEXT,
        origin_turn_id TEXT,
        UNIQUE (observation_fact_id, seq)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_hub_ticket_items_graph_ticket_order
        ON hub_ticket_items (ticket_graph_id, ticket_id, observed_at_ms ASC, change_id ASC);

      CREATE INDEX IF NOT EXISTS idx_hub_ticket_items_ticket_order
        ON hub_ticket_items (ticket_id, observed_at_ms ASC, change_id ASC);

      CREATE INDEX IF NOT EXISTS idx_hub_ticket_items_origin_turn
        ON hub_ticket_items (origin_turn_id, observed_at_ms ASC, change_id ASC)
        WHERE origin_turn_id IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_hub_ticket_items_origin_session
        ON hub_ticket_items (origin_session_id, observed_at_ms ASC, change_id ASC)
        WHERE origin_session_id IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_hub_ticket_items_graph_origin_turn
        ON hub_ticket_items (ticket_graph_id, origin_turn_id)
        WHERE origin_turn_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS hub_ticket_replica_heads (
        ticket_graph_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        copy_root TEXT NOT NULL,
        ticket_id TEXT NOT NULL,
        latest_change_id TEXT NOT NULL,
        latest_observation_fact_id TEXT NOT NULL,
        latest_observed_at TEXT NOT NULL,
        latest_observed_at_ms INTEGER NOT NULL,
        file_path TEXT,
        file_state TEXT NOT NULL,
        history_state TEXT NOT NULL,
        status TEXT,
        blocked_by_json TEXT,
        content_blob_hash TEXT REFERENCES hub_blobs(blob_hash),
        absent_in_latest_manifest INTEGER NOT NULL DEFAULT 0,
        latest_manifest_observed_at_ms INTEGER,
        PRIMARY KEY (ticket_graph_id, node_id, copy_root, ticket_id)
      ) STRICT;
    `);

    this.#ensureColumn("hub_attachments", "source_fact_id", "TEXT");
    this.#ensureColumn("hub_quota_snapshots", "source_fact_id", "TEXT");
    this.#ensureColumn("hub_sessions", "source_fact_id", "TEXT");
    this.#ensureColumn("hub_turns", "source_fact_id", "TEXT");
    this.#ensureColumn("hub_tool_calls", "source_fact_id", "TEXT");
    this.#ensureColumn("hub_transcript_entries", "source_fact_id", "TEXT");
    this.#ensureColumn("hub_milestones", "source_fact_id", "TEXT");
    this.#ensureColumn("hub_usage_ledger", "source_fact_id", "TEXT");
    this.#ensureColumn("hub_sessions", "reclaimed_at", "TEXT");
    this.#ensureColumn("hub_sessions", "reclaimed_commit_hash", "TEXT");
    this.#ensureColumn("hub_sessions", "preserved_git_ref", "TEXT");
    this.#ensureColumn(
      "hub_sessions",
      "allow_nested_dispatch",
      "INTEGER NOT NULL DEFAULT 0",
    );
    this.#ensureColumn("hub_sessions", "dispatch_origin_json", "TEXT");
    this.#ensureColumn("hub_turns", "target_divergence_json", "TEXT");
    this.#ensureColumn("hub_turns", "daemon_version", "TEXT");
    this.#ensureColumn("hub_turns", "dispatch_origin_json", "TEXT");
    this.#ensureColumn(
      "hub_turns",
      "reply_delivery_status",
      "TEXT NOT NULL DEFAULT 'pending'",
    );
    this.#ensureColumn("hub_turns", "reply_delivery_detail", "TEXT");
    this.#ensureColumn("hub_turns", "observation_gaps_json", "TEXT");
    this.#ensureColumn(
      "hub_transcript_entries",
      "has_content_text",
      "INTEGER NOT NULL DEFAULT 0",
    );

    this.#db.exec(`
      CREATE INDEX IF NOT EXISTS idx_hub_tool_calls_session_order
        ON hub_tool_calls (session_id, started_at_ms ASC, tool_call_id ASC);

      CREATE INDEX IF NOT EXISTS idx_hub_tool_calls_turn_order
        ON hub_tool_calls (turn_id, started_at_ms ASC, tool_call_id ASC);

      CREATE INDEX IF NOT EXISTS idx_hub_tool_calls_session_parent_order
        ON hub_tool_calls (session_id, parent_tool_call_id, started_at_ms ASC, tool_call_id ASC);

      CREATE INDEX IF NOT EXISTS idx_hub_transcript_session_turn_tool_seq
        ON hub_transcript_entries (session_id, turn_id, tool_call_id, sequence ASC);
    `);

    this.#inImmediateTransaction(() => {
      const insertMeta = this.#db.prepare(
        "INSERT OR IGNORE INTO hub_meta (key, value) VALUES (?, ?)",
      );
      insertMeta.run("storage_generation", "3");
      insertMeta.run("archive_protocol_version", "3");
      insertMeta.run("initialized_at", new Date().toISOString());
      this.#db.exec("PRAGMA user_version = 3;");
    });
  }

  #ensureColumn(table: string, column: string, columnDef: string): void {
    const columns = this.#db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => asPlainRow(row))
      .map((row) => reqStr(row, "name"));
    if (!columns.includes(column)) {
      this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${columnDef}`);
    }
  }

  #inImmediateTransaction<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.#db.isTransaction) {
        this.#db.exec("ROLLBACK");
      }
      throw error;
    }
  }

  #storeBlobBytes(
    blobHash: string,
    rawBytes: Uint8Array,
    encoding: "utf8" | "binary",
    timestamp: string,
  ): string {
    const rawSha256 = sha256Bytes(rawBytes);
    let compression: "none" | "gzip" = "none";
    let storedBytes: Uint8Array = rawBytes;

    if (rawBytes.byteLength >= GZIP_MIN_BYTES) {
      const gzipped = gzipSync(rawBytes);
      if (gzipped.byteLength < rawBytes.byteLength) {
        compression = "gzip";
        storedBytes = gzipped;
      }
    }

    this.#db
      .prepare(
        `INSERT INTO hub_blobs (
          blob_hash, raw_byte_length, raw_sha256, compression,
          stored_byte_length, encoding, content, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        blobHash,
        rawBytes.byteLength,
        rawSha256,
        compression,
        storedBytes.byteLength,
        encoding,
        storedBytes,
        timestamp,
      );
    return rawSha256;
  }

  #ensureInternalTextBlobInTx(text: string, timestamp: string): string {
    const bytes = Buffer.from(text, "utf8");
    const hash = sha256Bytes(bytes);
    const existingRaw = this.#db
      .prepare("SELECT raw_sha256 FROM hub_blobs WHERE blob_hash = ?")
      .get(hash);
    if (existingRaw === undefined) {
      this.#storeBlobBytes(hash, bytes, "utf8", timestamp);
    }
    return hash;
  }

  #blobExists(blobHash: string):
    | {
        readonly rawSha256: string;
        readonly rawByteLength: number;
      }
    | undefined {
    const raw = this.#db
      .prepare(
        "SELECT raw_sha256, raw_byte_length FROM hub_blobs WHERE blob_hash = ?",
      )
      .get(blobHash);
    if (raw === undefined) {
      return undefined;
    }
    const row = asPlainRow(raw);
    return {
      rawSha256: reqStr(row, "raw_sha256"),
      rawByteLength: reqNum(row, "raw_byte_length"),
    };
  }

  #readBlobBytes(
    blobHash: string | undefined,
  ): { readonly encoding: string; readonly bytes: Uint8Array } | undefined {
    if (blobHash === undefined) {
      return undefined;
    }
    const raw = this.#db
      .prepare(
        "SELECT raw_sha256, compression, encoding, content FROM hub_blobs WHERE blob_hash = ?",
      )
      .get(blobHash);
    if (raw === undefined) {
      return undefined;
    }
    const row = asPlainRow(raw);
    const stored = row.content;
    if (!(stored instanceof Uint8Array)) {
      return undefined;
    }
    const compression = reqStr(row, "compression");
    const bytes = compression === "gzip" ? gunzipSync(stored) : stored;
    const expectedSha256 = reqStr(row, "raw_sha256");
    if (sha256Bytes(bytes) !== expectedSha256) {
      throw new Error(`Integrity mismatch while reading blob '${blobHash}'.`);
    }
    return {
      encoding: reqStr(row, "encoding"),
      bytes,
    };
  }

  #readBlobText(blobHash: string | undefined): string | undefined {
    const found = this.#readBlobBytes(blobHash);
    if (found === undefined) {
      return undefined;
    }
    return Buffer.from(found.bytes).toString("utf8");
  }

  #makeConflict(options: {
    readonly factId: string;
    readonly factType: ArchiveFactType;
    readonly reason: HubConflictedFactItem["reason"];
    readonly existingFactId?: string | undefined;
    readonly existingContentSha256?: string | undefined;
    readonly incomingContentSha256: string;
    readonly message: string;
  }): HubConflictedFactItem {
    return {
      factId: options.factId,
      factType: options.factType,
      reason: options.reason,
      ...(options.existingFactId !== undefined
        ? { existingFactId: options.existingFactId }
        : {}),
      ...(options.existingContentSha256 !== undefined
        ? { existingContentSha256: options.existingContentSha256 }
        : {}),
      incomingContentSha256: options.incomingContentSha256,
      message: options.message,
    };
  }

  #checkSessionNodeOwnershipConflictInTx(options: {
    readonly sessionId: string;
    readonly nodeId: string;
    readonly factId: string;
    readonly factType: ArchiveFactType;
    readonly incomingContentSha256: string;
  }): HubConflictedFactItem | undefined {
    const existing = this.#db
      .prepare(
        "SELECT node_id, source_fact_id, fact_hash FROM hub_sessions WHERE session_id = ?",
      )
      .get(options.sessionId);
    if (existing !== undefined) {
      const row = asPlainRow(existing);
      const owner = reqStr(row, "node_id");
      if (owner !== options.nodeId) {
        return this.#makeConflict({
          factId: options.factId,
          factType: options.factType,
          reason: "NODE_OWNERSHIP_CONFLICT",
          existingFactId: optStr(row, "source_fact_id"),
          existingContentSha256: reqStr(row, "fact_hash"),
          incomingContentSha256: options.incomingContentSha256,
          message: `Session '${options.sessionId}' is owned by node '${owner}', not '${options.nodeId}'.`,
        });
      }
      return undefined;
    }
    const existingReclamation = this.#db
      .prepare(
        "SELECT node_id, latest_fact_id, latest_fact_hash FROM hub_session_reclamations WHERE session_id = ?",
      )
      .get(options.sessionId);
    if (existingReclamation !== undefined) {
      const row = asPlainRow(existingReclamation);
      const owner = reqStr(row, "node_id");
      if (owner !== options.nodeId) {
        return this.#makeConflict({
          factId: options.factId,
          factType: options.factType,
          reason: "NODE_OWNERSHIP_CONFLICT",
          existingFactId: reqStr(row, "latest_fact_id"),
          existingContentSha256: reqStr(row, "latest_fact_hash"),
          incomingContentSha256: options.incomingContentSha256,
          message: `Session '${options.sessionId}' is owned by node '${owner}', not '${options.nodeId}'.`,
        });
      }
      return undefined;
    }
    const existingTurnObs = this.#db
      .prepare(
        "SELECT node_id, fact_id, content_sha256 FROM hub_turn_observations WHERE session_id = ? LIMIT 1",
      )
      .get(options.sessionId);
    if (existingTurnObs !== undefined) {
      const row = asPlainRow(existingTurnObs);
      const owner = reqStr(row, "node_id");
      if (owner !== options.nodeId) {
        return this.#makeConflict({
          factId: options.factId,
          factType: options.factType,
          reason: "NODE_OWNERSHIP_CONFLICT",
          existingFactId: reqStr(row, "fact_id"),
          existingContentSha256: reqStr(row, "content_sha256"),
          incomingContentSha256: options.incomingContentSha256,
          message: `Session '${options.sessionId}' is owned by node '${owner}', not '${options.nodeId}'.`,
        });
      }
      return undefined;
    }
    const existingToolObs = this.#db
      .prepare(
        "SELECT node_id, fact_id, content_sha256 FROM hub_tool_call_observations WHERE session_id = ? LIMIT 1",
      )
      .get(options.sessionId);
    if (existingToolObs !== undefined) {
      const row = asPlainRow(existingToolObs);
      const owner = reqStr(row, "node_id");
      if (owner !== options.nodeId) {
        return this.#makeConflict({
          factId: options.factId,
          factType: options.factType,
          reason: "NODE_OWNERSHIP_CONFLICT",
          existingFactId: reqStr(row, "fact_id"),
          existingContentSha256: reqStr(row, "content_sha256"),
          incomingContentSha256: options.incomingContentSha256,
          message: `Session '${options.sessionId}' is owned by node '${owner}', not '${options.nodeId}'.`,
        });
      }
    }
    return undefined;
  }

  #getFactSessionId(fact: ArchiveFact): string | undefined {
    switch (fact.factType) {
      case "session_state":
      case "worktree_reclamation":
      case "turn_observation":
      case "milestone":
      case "transcript_entry":
      case "tool_call_observation":
      case "attachment":
      case "usage_ledger":
        return fact.subject.sessionId;
      case "quota_snapshot":
      case "ticket_graph_observation":
        return undefined;
    }
  }

  #checkFactDependenciesInTx(
    fact: ArchiveFact,
  ): HubUnconfirmedFactItem | undefined {
    if (fact.factType === "ticket_graph_observation") {
      for (const item of fact.payload.items) {
        if (
          item.contentBlobHash !== undefined &&
          this.#blobExists(item.contentBlobHash) === undefined
        ) {
          return {
            factId: fact.factId,
            factType: fact.factType,
            reason: "MISSING_BLOB",
            missingId: item.contentBlobHash,
          };
        }
      }
      return undefined;
    }

    if (fact.factType === "attachment") {
      const att = fact.payload;
      if (att.delivery === "inline_bytes") {
        const effectiveBlobHash = att.blobHash ?? att.sha256;
        if (
          effectiveBlobHash === undefined ||
          this.#blobExists(effectiveBlobHash) === undefined
        ) {
          return {
            factId: fact.factId,
            factType: fact.factType,
            reason: "MISSING_BLOB",
            missingId: effectiveBlobHash ?? att.attachmentId,
          };
        }
        return undefined;
      }
      if (att.externalUri === undefined) {
        return {
          factId: fact.factId,
          factType: fact.factType,
          reason: "MISSING_ATTACHMENT",
          missingId: att.attachmentId,
        };
      }
      return undefined;
    }

    if (fact.factType === "turn_observation") {
      const turn = fact.payload;
      if (
        turn.promptText === undefined &&
        turn.promptBlobHash !== undefined &&
        this.#blobExists(turn.promptBlobHash) === undefined
      ) {
        return {
          factId: fact.factId,
          factType: fact.factType,
          reason: "MISSING_BLOB",
          missingId: turn.promptBlobHash,
        };
      }
      if (
        turn.resultText === undefined &&
        turn.resultBlobHash !== undefined &&
        this.#blobExists(turn.resultBlobHash) === undefined
      ) {
        return {
          factId: fact.factId,
          factType: fact.factType,
          reason: "MISSING_BLOB",
          missingId: turn.resultBlobHash,
        };
      }
      return undefined;
    }

    if (fact.factType === "transcript_entry") {
      const entry = fact.payload;
      if (entry.contentBlobHash !== undefined) {
        if (this.#blobExists(entry.contentBlobHash) === undefined) {
          return {
            factId: fact.factId,
            factType: fact.factType,
            reason: "MISSING_BLOB",
            missingId: entry.contentBlobHash,
          };
        }
      } else if (
        entry.contentText === undefined &&
        entry.byteLength > 0 &&
        entry.kind !== "gap" &&
        entry.attachment === undefined
      ) {
        return {
          factId: fact.factId,
          factType: fact.factType,
          reason: "MISSING_BLOB",
          missingId: entry.entryId,
        };
      }

      if (entry.attachment !== undefined) {
        if (entry.attachment.delivery === "inline_bytes") {
          const attRaw = this.#db
            .prepare(
              "SELECT blob_hash FROM hub_attachments WHERE attachment_id = ?",
            )
            .get(entry.attachment.attachmentId);
          if (attRaw === undefined) {
            return {
              factId: fact.factId,
              factType: fact.factType,
              reason: "MISSING_ATTACHMENT",
              missingId: entry.attachment.attachmentId,
            };
          }
          const attBlobHash = optStr(asPlainRow(attRaw), "blob_hash");
          if (
            attBlobHash === undefined ||
            this.#blobExists(attBlobHash) === undefined
          ) {
            return {
              factId: fact.factId,
              factType: fact.factType,
              reason: "MISSING_BLOB",
              missingId: attBlobHash ?? entry.attachment.attachmentId,
            };
          }
        } else {
          const attRaw = this.#db
            .prepare(
              "SELECT attachment_id FROM hub_attachments WHERE attachment_id = ?",
            )
            .get(entry.attachment.attachmentId);
          if (
            attRaw === undefined &&
            entry.attachment.externalUri === undefined
          ) {
            return {
              factId: fact.factId,
              factType: fact.factType,
              reason: "MISSING_ATTACHMENT",
              missingId: entry.attachment.attachmentId,
            };
          }
        }
      }
    }

    return undefined;
  }

  /**
   * Persists a v2 `ArchiveFact` ingest batch inside a single `BEGIN IMMEDIATE`
   * transaction. Blobs and node telemetry apply first; each fact is verified
   * independently and wrapped in `SAVEPOINT sp_fact` so single-fact conflicts
   * never roll back valid sibling facts in the same batch.
   */
  ingestBatch(request: HubIngestBatchRequest): HubIngestResult {
    const validationError = validateBatchRequest(request);
    if (validationError !== undefined) {
      return { ok: false, message: validationError };
    }

    const decodedBlobs: {
      readonly blobHash: string;
      readonly byteLength: number;
      readonly bytes: Uint8Array;
      readonly actualSha256: string;
    }[] = [];

    for (const blob of request.blobs) {
      const decoded = decodeBase64Strict(blob.contentBase64, blob.byteLength);
      if (decoded === undefined) {
        return {
          ok: false,
          message: `Blob '${blob.blobHash}' has invalid base64 or byteLength mismatch.`,
        };
      }
      const actualSha256 = sha256Bytes(decoded);
      if (actualSha256 !== blob.blobHash) {
        return {
          ok: false,
          message: `Blob '${blob.blobHash}' content SHA-256 '${actualSha256}' does not match declared blobHash.`,
        };
      }
      decodedBlobs.push({
        blobHash: blob.blobHash,
        byteLength: blob.byteLength,
        bytes: decoded,
        actualSha256,
      });
    }

    const ack = this.#inImmediateTransaction<HubIngestBatchAck>(() => {
      const receivedAt = nowIso();
      const ackedBlobs: HubAckedBlobItem[] = [];
      const acked: HubAckedFactItem[] = [];
      const unconfirmed: HubUnconfirmedFactItem[] = [];
      const conflicts: HubConflictedFactItem[] = [];

      // 1. Blobs must be durable before dependent attachment or transcript facts.
      for (const blob of decodedBlobs) {
        const existing = this.#blobExists(blob.blobHash);
        if (existing !== undefined) {
          if (existing.rawSha256 !== blob.actualSha256) {
            throw new Error(
              `Stored blob integrity mismatch for '${blob.blobHash}'.`,
            );
          }
          ackedBlobs.push({
            blobHash: blob.blobHash,
            disposition: "duplicate_same_content",
          });
          continue;
        }
        this.#storeBlobBytes(blob.blobHash, blob.bytes, "binary", receivedAt);
        ackedBlobs.push({
          blobHash: blob.blobHash,
          disposition: "stored",
        });
      }

      // 2. Node heartbeat and monotonic latest telemetry (catalog / diagnostics).
      this.#ingestNodeTelemetryInTx(request);

      // 3. Process non-transcript_entry facts before transcript_entry so attachments
      // arriving in the same batch satisfy transcript_entry dependencies regardless of order.
      const orderedFacts = [
        ...request.facts.filter((fact) => fact.factType !== "transcript_entry"),
        ...request.facts.filter((fact) => fact.factType === "transcript_entry"),
      ];

      const lookupFactStmt = this.#db.prepare(
        "SELECT fact_id, fact_type, content_sha256 FROM hub_facts WHERE fact_id = ?",
      );
      const insertFactStmt = this.#db.prepare(
        `INSERT INTO hub_facts (
          fact_id, fact_type, node_id, observed_at, observed_at_ms,
          content_sha256, subject_json, payload_json, received_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const fact of orderedFacts) {
        const actualSha256 = computeArchiveFactContentSha256(fact);
        if (actualSha256 !== fact.contentSha256) {
          conflicts.push(
            this.#makeConflict({
              factId: fact.factId,
              factType: fact.factType,
              reason: "FACT_CHECKSUM_MISMATCH",
              incomingContentSha256: actualSha256,
              message: `Fact '${fact.factId}' declared contentSha256 '${fact.contentSha256}' does not match computed '${actualSha256}'.`,
            }),
          );
          continue;
        }

        const existingRaw = lookupFactStmt.get(fact.factId);
        if (existingRaw !== undefined) {
          const existingRow = asPlainRow(existingRaw);
          const existingType = reqStr(existingRow, "fact_type");
          const existingSha256 = reqStr(existingRow, "content_sha256");
          if (
            existingType === fact.factType &&
            existingSha256 === actualSha256
          ) {
            acked.push({
              factId: fact.factId,
              factType: fact.factType,
              contentSha256: actualSha256,
              disposition: "duplicate_same_content",
            });
          } else {
            conflicts.push(
              this.#makeConflict({
                factId: fact.factId,
                factType: fact.factType,
                reason: "FACT_ID_CONTENT_CONFLICT",
                existingFactId: fact.factId,
                existingContentSha256: existingSha256,
                incomingContentSha256: actualSha256,
                message: `Fact '${fact.factId}' already exists with different type or content digest.`,
              }),
            );
          }
          continue;
        }

        const sessionId = this.#getFactSessionId(fact);
        if (sessionId !== undefined) {
          const ownershipConflict = this.#checkSessionNodeOwnershipConflictInTx(
            {
              sessionId,
              nodeId: request.nodeId,
              factId: fact.factId,
              factType: fact.factType,
              incomingContentSha256: actualSha256,
            },
          );
          if (ownershipConflict !== undefined) {
            conflicts.push(ownershipConflict);
            continue;
          }
        }

        const missingDependency = this.#checkFactDependenciesInTx(fact);
        if (missingDependency !== undefined) {
          unconfirmed.push(missingDependency);
          continue;
        }

        this.#db.exec("SAVEPOINT sp_fact");
        let conflict: HubConflictedFactItem | undefined;
        try {
          insertFactStmt.run(
            fact.factId,
            fact.factType,
            fact.nodeId,
            fact.observedAt,
            toEpochMs(fact.observedAt),
            actualSha256,
            JSON.stringify(fact.subject),
            JSON.stringify(fact.payload),
            receivedAt,
          );
          conflict = this.#applyFactProjectionInTx({
            fact,
            contentSha256: actualSha256,
            receivedAt,
          });
          if (conflict !== undefined) {
            this.#db.exec("ROLLBACK TO sp_fact");
            this.#db.exec("RELEASE sp_fact");
            conflicts.push(conflict);
          } else {
            this.#db.exec("RELEASE sp_fact");
            acked.push({
              factId: fact.factId,
              factType: fact.factType,
              contentSha256: actualSha256,
              disposition: "stored",
            });
          }
        } catch (error) {
          if (this.#db.isTransaction) {
            this.#db.exec("ROLLBACK TO sp_fact");
            this.#db.exec("RELEASE sp_fact");
          }
          throw error;
        }
      }

      return { ackedBlobs, acked, unconfirmed, conflicts };
    });

    return { ok: true, ack };
  }

  #applyFactProjectionInTx(options: {
    readonly fact: ArchiveFact;
    readonly contentSha256: string;
    readonly receivedAt: string;
  }): HubConflictedFactItem | undefined {
    const { fact, contentSha256, receivedAt } = options;
    switch (fact.factType) {
      case "attachment":
        return this.#applyAttachmentFactInTx({
          factId: fact.factId,
          contentSha256,
          att: fact.payload,
          receivedAt,
        });
      case "quota_snapshot":
        return this.#applyQuotaSnapshotFactInTx({
          factId: fact.factId,
          contentSha256,
          snap: fact.payload,
        });
      case "session_state":
        return this.#applySessionStateFactInTx({
          factId: fact.factId,
          nodeId: fact.nodeId,
          observedAt: fact.observedAt,
          contentSha256,
          subject: fact.subject,
          session: fact.payload,
          receivedAt,
        });
      case "worktree_reclamation":
        return this.#applyWorktreeReclamationFactInTx({
          factId: fact.factId,
          nodeId: fact.nodeId,
          observedAt: fact.observedAt,
          contentSha256,
          subject: fact.subject,
          payload: fact.payload,
          receivedAt,
        });
      case "turn_observation":
        return this.#applyTurnObservationFactInTx({
          factId: fact.factId,
          nodeId: fact.nodeId,
          observedAt: fact.observedAt,
          contentSha256,
          turn: fact.payload,
          receivedAt,
        });
      case "tool_call_observation":
        return this.#applyToolCallFactInTx({
          factId: fact.factId,
          nodeId: fact.nodeId,
          observedAt: fact.observedAt,
          contentSha256,
          toolCall: fact.payload,
          receivedAt,
        });
      case "transcript_entry":
        return this.#applyTranscriptEntryFactInTx({
          factId: fact.factId,
          contentSha256,
          entry: fact.payload,
          receivedAt,
        });
      case "milestone":
        return this.#applyMilestoneFactInTx({
          factId: fact.factId,
          contentSha256,
          milestone: fact.payload,
        });
      case "usage_ledger":
        return this.#applyUsageLedgerFactInTx({
          factId: fact.factId,
          contentSha256,
          entry: fact.payload,
        });
      case "ticket_graph_observation":
        return this.#applyTicketGraphObservationFactInTx({
          factId: fact.factId,
          nodeId: fact.nodeId,
          ticketGraphId: fact.subject.ticketGraphId,
          observedAt: fact.observedAt,
          contentSha256,
          payload: fact.payload,
          receivedAt,
        });
    }
  }

  #applyTicketGraphObservationFactInTx(options: {
    readonly factId: string;
    readonly nodeId: string;
    readonly ticketGraphId: string;
    readonly observedAt: string;
    readonly contentSha256: string;
    readonly payload: TicketGraphObservationFactPayload;
    readonly receivedAt: string;
  }): HubConflictedFactItem | undefined {
    const {
      factId,
      nodeId,
      ticketGraphId,
      observedAt,
      contentSha256,
      payload,
      receivedAt,
    } = options;
    const observedAtMs = toEpochMs(observedAt);

    const existingItemStmt = this.#db.prepare(
      "SELECT observation_fact_id FROM hub_ticket_items WHERE change_id = ?",
    );
    for (const item of payload.items) {
      const existing = existingItemStmt.get(item.changeId);
      if (existing !== undefined) {
        const row = asPlainRow(existing);
        return this.#makeConflict({
          factId,
          factType: "ticket_graph_observation",
          reason: "OBJECT_INVARIANT_CONFLICT",
          existingFactId: reqStr(row, "observation_fact_id"),
          incomingContentSha256: contentSha256,
          message: `Ticket item changeId '${item.changeId}' already exists under another observation fact.`,
        });
      }
    }

    const originSessionId = payload.ticketChangeOrigin?.sessionId ?? null;
    const originTurnId = payload.ticketChangeOrigin?.turnId ?? null;
    const isCompleteManifest =
      payload.completeness === "complete_manifest" &&
      payload.manifestTicketIds !== undefined;

    this.#db
      .prepare(
        `INSERT INTO hub_ticket_observations (
          fact_id, observation_id, node_id, ticket_graph_id, operation,
          copy_root, config_path, observed_at, observed_at_ms, content_sha256,
          completeness, graph_config_json, previous_ticket_graph_id,
          manifest_ticket_ids_json, gaps_json, origin_session_id,
          origin_turn_id, received_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        factId,
        payload.observationId,
        nodeId,
        ticketGraphId,
        payload.operation,
        payload.replica.copyRoot,
        payload.replica.configPath,
        observedAt,
        observedAtMs,
        contentSha256,
        payload.completeness,
        payload.graphConfig !== undefined
          ? JSON.stringify(payload.graphConfig)
          : null,
        payload.previousTicketGraphId ?? null,
        payload.manifestTicketIds !== undefined
          ? JSON.stringify(payload.manifestTicketIds)
          : null,
        payload.gaps !== undefined ? JSON.stringify(payload.gaps) : null,
        originSessionId,
        originTurnId,
        receivedAt,
      );

    const insertItemStmt = this.#db.prepare(
      `INSERT INTO hub_ticket_items (
        change_id, observation_fact_id, node_id, ticket_graph_id, copy_root,
        operation, observed_at, observed_at_ms, seq, ref, ticket_id,
        file_path, file_state, history_state, status_before, status_after,
        blocked_by_before_json, blocked_by_after_json, content_blob_hash,
        error_json, origin_session_id, origin_turn_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const selectHeadStmt = this.#db.prepare(
      `SELECT latest_change_id, latest_observed_at_ms, file_state,
              absent_in_latest_manifest, latest_manifest_observed_at_ms
       FROM hub_ticket_replica_heads
       WHERE ticket_graph_id = ? AND node_id = ? AND copy_root = ? AND ticket_id = ?`,
    );
    const upsertHeadStmt = this.#db.prepare(
      `INSERT INTO hub_ticket_replica_heads (
        ticket_graph_id, node_id, copy_root, ticket_id,
        latest_change_id, latest_observation_fact_id,
        latest_observed_at, latest_observed_at_ms,
        file_path, file_state, history_state, status, blocked_by_json,
        content_blob_hash, absent_in_latest_manifest,
        latest_manifest_observed_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (ticket_graph_id, node_id, copy_root, ticket_id) DO UPDATE SET
        latest_change_id = excluded.latest_change_id,
        latest_observation_fact_id = excluded.latest_observation_fact_id,
        latest_observed_at = excluded.latest_observed_at,
        latest_observed_at_ms = excluded.latest_observed_at_ms,
        file_path = excluded.file_path,
        file_state = excluded.file_state,
        history_state = excluded.history_state,
        status = excluded.status,
        blocked_by_json = excluded.blocked_by_json,
        content_blob_hash = excluded.content_blob_hash,
        absent_in_latest_manifest = excluded.absent_in_latest_manifest,
        latest_manifest_observed_at_ms = excluded.latest_manifest_observed_at_ms`,
    );

    for (const item of payload.items) {
      insertItemStmt.run(
        item.changeId,
        factId,
        nodeId,
        ticketGraphId,
        payload.replica.copyRoot,
        payload.operation,
        observedAt,
        observedAtMs,
        item.seq,
        item.ref ?? null,
        item.ticketId,
        item.filePath ?? null,
        item.fileState,
        item.historyState,
        item.statusBefore ?? null,
        item.statusAfter ?? null,
        item.blockedByBefore !== undefined
          ? JSON.stringify(item.blockedByBefore)
          : null,
        item.blockedByAfter !== undefined
          ? JSON.stringify(item.blockedByAfter)
          : null,
        item.contentBlobHash ?? null,
        item.error !== undefined ? JSON.stringify(item.error) : null,
        originSessionId,
        originTurnId,
      );

      const isPresentState =
        item.fileState === "written" || item.fileState === "observed";
      const headRaw = selectHeadStmt.get(
        ticketGraphId,
        nodeId,
        payload.replica.copyRoot,
        item.ticketId,
      );
      if (headRaw === undefined) {
        upsertHeadStmt.run(
          ticketGraphId,
          nodeId,
          payload.replica.copyRoot,
          item.ticketId,
          item.changeId,
          factId,
          observedAt,
          observedAtMs,
          item.filePath ?? null,
          item.fileState,
          item.historyState,
          item.statusAfter ?? item.statusBefore ?? null,
          item.blockedByAfter !== undefined
            ? JSON.stringify(item.blockedByAfter)
            : item.blockedByBefore !== undefined
              ? JSON.stringify(item.blockedByBefore)
              : null,
          item.contentBlobHash ?? null,
          0,
          isCompleteManifest ? observedAtMs : null,
        );
        continue;
      }

      const head = asPlainRow(headRaw);
      const prevMs = reqNum(head, "latest_observed_at_ms");
      const prevChangeId = reqStr(head, "latest_change_id");
      const prevState = reqStr(head, "file_state");
      const prevIsPresent = prevState === "written" || prevState === "observed";
      const prevManifestMs = optNum(head, "latest_manifest_observed_at_ms");
      const isNewer =
        observedAtMs > prevMs ||
        (observedAtMs === prevMs &&
          compareStrings(item.changeId, prevChangeId) > 0);
      const shouldReplace =
        (isPresentState && (!prevIsPresent || isNewer)) ||
        (!isPresentState && !prevIsPresent && isNewer);

      if (shouldReplace) {
        const nextManifestMs = isCompleteManifest
          ? prevManifestMs === undefined || observedAtMs >= prevManifestMs
            ? observedAtMs
            : prevManifestMs
          : (prevManifestMs ?? null);
        const nextAbsent =
          isCompleteManifest &&
          (prevManifestMs === undefined || observedAtMs >= prevManifestMs)
            ? 0
            : reqNum(head, "absent_in_latest_manifest");
        upsertHeadStmt.run(
          ticketGraphId,
          nodeId,
          payload.replica.copyRoot,
          item.ticketId,
          item.changeId,
          factId,
          observedAt,
          observedAtMs,
          item.filePath ?? null,
          item.fileState,
          item.historyState,
          item.statusAfter ?? item.statusBefore ?? null,
          item.blockedByAfter !== undefined
            ? JSON.stringify(item.blockedByAfter)
            : item.blockedByBefore !== undefined
              ? JSON.stringify(item.blockedByBefore)
              : null,
          item.contentBlobHash ?? null,
          nextAbsent,
          nextManifestMs,
        );
      }
    }

    if (isCompleteManifest) {
      const manifestSet = new Set(payload.manifestTicketIds);
      const replicaHeads = this.#db
        .prepare(
          `SELECT ticket_id, latest_manifest_observed_at_ms
           FROM hub_ticket_replica_heads
           WHERE ticket_graph_id = ? AND node_id = ? AND copy_root = ?`,
        )
        .all(ticketGraphId, nodeId, payload.replica.copyRoot)
        .map(asPlainRow);
      const updateAbsentStmt = this.#db.prepare(
        `UPDATE hub_ticket_replica_heads
         SET absent_in_latest_manifest = ?, latest_manifest_observed_at_ms = ?
         WHERE ticket_graph_id = ? AND node_id = ? AND copy_root = ? AND ticket_id = ?`,
      );
      for (const head of replicaHeads) {
        const prevManifestMs = optNum(head, "latest_manifest_observed_at_ms");
        if (prevManifestMs !== undefined && observedAtMs < prevManifestMs) {
          continue;
        }
        const ticketId = reqStr(head, "ticket_id");
        updateAbsentStmt.run(
          manifestSet.has(ticketId) ? 0 : 1,
          observedAtMs,
          ticketGraphId,
          nodeId,
          payload.replica.copyRoot,
          ticketId,
        );
      }
    }

    return undefined;
  }

  #applyAttachmentFactInTx(options: {
    readonly factId: string;
    readonly contentSha256: string;
    readonly att: HubIngestAttachment;
    readonly receivedAt: string;
  }): HubConflictedFactItem | undefined {
    const { att, factId, contentSha256 } = options;
    const existingRaw = this.#db
      .prepare(
        "SELECT source_fact_id, fact_hash FROM hub_attachments WHERE attachment_id = ?",
      )
      .get(att.attachmentId);
    if (existingRaw !== undefined) {
      const row = asPlainRow(existingRaw);
      return this.#makeConflict({
        factId,
        factType: "attachment",
        reason: "OBJECT_INVARIANT_CONFLICT",
        existingFactId: optStr(row, "source_fact_id"),
        existingContentSha256: reqStr(row, "fact_hash"),
        incomingContentSha256: contentSha256,
        message: `Attachment '${att.attachmentId}' already exists under a different factId.`,
      });
    }

    if (att.delivery === "inline_bytes") {
      const effectiveBlobHash = att.blobHash ?? att.sha256;
      const blobMeta =
        effectiveBlobHash !== undefined
          ? this.#blobExists(effectiveBlobHash)
          : undefined;
      if (effectiveBlobHash === undefined || blobMeta === undefined) {
        throw new Error(
          `Expected blob for inline attachment '${att.attachmentId}' to be present.`,
        );
      }
      if (
        att.sha256 !== undefined &&
        SHA256_HEX_PATTERN.test(att.sha256) &&
        att.sha256.toLowerCase() !== blobMeta.rawSha256
      ) {
        return this.#makeConflict({
          factId,
          factType: "attachment",
          reason: "OBJECT_INVARIANT_CONFLICT",
          incomingContentSha256: contentSha256,
          message: `Attachment '${att.attachmentId}' sha256 does not match stored blob.`,
        });
      }
      this.#db
        .prepare(
          `INSERT INTO hub_attachments (
            attachment_id, source_fact_id, fact_hash, session_id, turn_id, delivery,
            media_type, original_name, byte_length, sha256,
            relative_export_path, blob_hash, external_uri, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          att.attachmentId,
          factId,
          contentSha256,
          att.sessionId,
          att.turnId ?? null,
          att.delivery,
          att.mediaType ?? null,
          att.originalName ?? null,
          att.byteLength ?? blobMeta.rawByteLength,
          att.sha256 ?? blobMeta.rawSha256,
          att.relativeExportPath ?? null,
          effectiveBlobHash,
          att.externalUri ?? null,
          options.receivedAt,
        );
      return undefined;
    }

    this.#db
      .prepare(
        `INSERT INTO hub_attachments (
          attachment_id, source_fact_id, fact_hash, session_id, turn_id, delivery,
          media_type, original_name, byte_length, sha256,
          relative_export_path, blob_hash, external_uri, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        att.attachmentId,
        factId,
        contentSha256,
        att.sessionId,
        att.turnId ?? null,
        att.delivery,
        att.mediaType ?? null,
        att.originalName ?? null,
        att.byteLength ?? null,
        att.sha256 ?? null,
        att.relativeExportPath ?? null,
        att.externalUri ?? null,
        options.receivedAt,
      );
    return undefined;
  }

  #ingestNodeTelemetryInTx(request: HubIngestBatchRequest): void {
    const existingRaw = this.#db
      .prepare("SELECT * FROM hub_nodes WHERE node_id = ?")
      .get(request.nodeId);
    const existing =
      existingRaw !== undefined ? asPlainRow(existingRaw) : undefined;

    let nextHeartbeatAt = request.sentAt;
    if (
      request.telemetry !== undefined &&
      compareIsoTimestamps(request.telemetry.sentAt, nextHeartbeatAt) > 0
    ) {
      nextHeartbeatAt = request.telemetry.sentAt;
    }
    if (existing !== undefined) {
      const existingHb = reqStr(existing, "last_heartbeat_at");
      if (compareIsoTimestamps(existingHb, nextHeartbeatAt) > 0) {
        nextHeartbeatAt = existingHb;
      }
    }

    let nextDiagObservedAt =
      existing !== undefined
        ? optStr(existing, "diagnostics_observed_at")
        : undefined;
    let nextDiagJson =
      existing !== undefined ? optStr(existing, "diagnostics_json") : undefined;

    const incomingDiagnostics = request.telemetry?.diagnostics;
    if (incomingDiagnostics !== undefined) {
      if (
        nextDiagObservedAt === undefined ||
        compareIsoTimestamps(
          incomingDiagnostics.observedAt,
          nextDiagObservedAt,
        ) >= 0
      ) {
        nextDiagObservedAt = incomingDiagnostics.observedAt;
        nextDiagJson = JSON.stringify(incomingDiagnostics);
        if (
          compareIsoTimestamps(
            incomingDiagnostics.observedAt,
            nextHeartbeatAt,
          ) > 0
        ) {
          nextHeartbeatAt = incomingDiagnostics.observedAt;
        }
      }
    }

    let nextCatalogObservedAt =
      existing !== undefined
        ? optStr(existing, "catalog_observed_at")
        : undefined;
    let nextCatalogJson =
      existing !== undefined ? optStr(existing, "catalog_json") : undefined;

    const incomingCatalog = request.telemetry?.catalog;
    if (incomingCatalog !== undefined) {
      if (
        nextCatalogObservedAt === undefined ||
        compareIsoTimestamps(
          incomingCatalog.observedAt,
          nextCatalogObservedAt,
        ) >= 0
      ) {
        nextCatalogObservedAt = incomingCatalog.observedAt;
        nextCatalogJson = JSON.stringify(incomingCatalog);
      }
    }

    if (existing === undefined) {
      this.#db
        .prepare(
          `INSERT INTO hub_nodes (
            node_id, last_heartbeat_at, diagnostics_observed_at, diagnostics_json,
            catalog_observed_at, catalog_json
          ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          request.nodeId,
          nextHeartbeatAt,
          nextDiagObservedAt ?? null,
          nextDiagJson ?? null,
          nextCatalogObservedAt ?? null,
          nextCatalogJson ?? null,
        );
    } else {
      this.#db
        .prepare(
          `UPDATE hub_nodes SET
            last_heartbeat_at = ?,
            diagnostics_observed_at = ?,
            diagnostics_json = ?,
            catalog_observed_at = ?,
            catalog_json = ?
           WHERE node_id = ?`,
        )
        .run(
          nextHeartbeatAt,
          nextDiagObservedAt ?? null,
          nextDiagJson ?? null,
          nextCatalogObservedAt ?? null,
          nextCatalogJson ?? null,
          request.nodeId,
        );
    }
  }

  #applyQuotaSnapshotFactInTx(options: {
    readonly factId: string;
    readonly contentSha256: string;
    readonly snap: QuotaSnapshot;
  }): HubConflictedFactItem | undefined {
    const { factId, contentSha256, snap } = options;
    const existingSnapRaw = this.#db
      .prepare(
        "SELECT source_fact_id, fact_hash FROM hub_quota_snapshots WHERE snapshot_id = ?",
      )
      .get(snap.snapshotId);
    if (existingSnapRaw !== undefined) {
      const row = asPlainRow(existingSnapRaw);
      return this.#makeConflict({
        factId,
        factType: "quota_snapshot",
        reason: "OBJECT_INVARIANT_CONFLICT",
        existingFactId: optStr(row, "source_fact_id"),
        existingContentSha256: reqStr(row, "fact_hash"),
        incomingContentSha256: contentSha256,
        message: `Quota snapshot '${snap.snapshotId}' already exists under a different factId.`,
      });
    }

    this.#db
      .prepare(
        `INSERT INTO hub_quota_snapshots (
          snapshot_id, source_fact_id, fact_hash, node_id, harness, observed_at,
          observed_at_ms, auth_error, rate_limit_error, windows_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        snap.snapshotId,
        factId,
        contentSha256,
        snap.nodeId,
        snap.harness,
        snap.observedAt,
        toEpochMs(snap.observedAt),
        snap.authError ?? null,
        snap.rateLimitError ?? null,
        JSON.stringify(snap.windows),
      );
    return undefined;
  }

  #insertSessionEventInTx(options: {
    readonly factId: string;
    readonly factType: "session_state" | "worktree_reclamation";
    readonly nodeId: string;
    readonly sessionId: string;
    readonly observedAt: string;
    readonly contentSha256: string;
    readonly subject: Record<string, unknown>;
    readonly payload: Record<string, unknown>;
    readonly receivedAt: string;
  }): void {
    this.#db
      .prepare(
        `INSERT INTO hub_session_events (
          fact_id, fact_type, node_id, session_id, observed_at, observed_at_ms,
          content_sha256, subject_json, payload_json, received_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        options.factId,
        options.factType,
        options.nodeId,
        options.sessionId,
        options.observedAt,
        toEpochMs(options.observedAt),
        options.contentSha256,
        JSON.stringify(options.subject),
        JSON.stringify(options.payload),
        options.receivedAt,
      );
  }

  #getSessionReclamationRow(sessionId: string): SqlRow | undefined {
    const raw = this.#db
      .prepare("SELECT * FROM hub_session_reclamations WHERE session_id = ?")
      .get(sessionId);
    return raw !== undefined ? asPlainRow(raw) : undefined;
  }

  #overlayReclamationOnWorkspace(
    workspace: Workspace,
    recRow: SqlRow | undefined,
  ): Workspace {
    if (recRow === undefined) {
      return workspace;
    }
    const outcome = reqStr(recRow, "outcome");
    if (outcome === "reclaimed") {
      const reclaimedAt = optStr(recRow, "reclaimed_at");
      const commitHash = optStr(recRow, "commit_hash");
      const preservedGitRef = optStr(recRow, "preserved_git_ref");
      if (
        reclaimedAt !== undefined &&
        commitHash !== undefined &&
        preservedGitRef !== undefined
      ) {
        const next: Record<string, unknown> = {
          ...workspace,
          worktreeRetained: false,
          reclamation: {
            reclaimedAt,
            commitHash,
            preservedGitRef,
          },
        };
        delete next.worktreeRetainedReason;
        delete next.worktreeRetainedDetail;
        return workspaceSchema.parse(next);
      }
      return workspace;
    }
    if (
      outcome === "retained" &&
      !(!workspace.worktreeRetained && workspace.reclamation !== undefined)
    ) {
      const reasonRaw = optStr(recRow, "retention_reason");
      const detail = optStr(recRow, "retention_detail");
      const next: Record<string, unknown> = {
        ...workspace,
        worktreeRetained: true,
        ...(reasonRaw !== undefined
          ? {
              worktreeRetainedReason:
                worktreeRetentionReasonSchema.parse(reasonRaw),
            }
          : {}),
        ...(detail !== undefined ? { worktreeRetainedDetail: detail } : {}),
      };
      delete next.reclamation;
      return workspaceSchema.parse(next);
    }
    return workspace;
  }

  #applyWorktreeReclamationFactInTx(options: {
    readonly factId: string;
    readonly nodeId: string;
    readonly observedAt: string;
    readonly contentSha256: string;
    readonly subject: { readonly sessionId: string };
    readonly payload: WorktreeReclamationFactPayload;
    readonly receivedAt: string;
  }): HubConflictedFactItem | undefined {
    const { factId, nodeId, observedAt, contentSha256, subject, payload } =
      options;
    const sessionId = subject.sessionId;
    const existingSessionRaw = this.#db
      .prepare("SELECT * FROM hub_sessions WHERE session_id = ?")
      .get(sessionId);
    const existingSessionRow =
      existingSessionRaw !== undefined
        ? asPlainRow(existingSessionRaw)
        : undefined;
    const existingSession =
      existingSessionRow !== undefined
        ? this.#projectSessionRowWithoutTurns(existingSessionRow)
        : undefined;

    if (existingSession !== undefined) {
      const sessionConflict =
        existingSession.nodeId !== nodeId ||
        existingSession.workspace.mode !== "worktree" ||
        (existingSession.workspace.worktreePath !== undefined &&
          existingSession.workspace.worktreePath !== payload.worktreePath) ||
        (existingSession.workspace.repoRoot !== undefined &&
          payload.repoRoot !== undefined &&
          existingSession.workspace.repoRoot !== payload.repoRoot) ||
        (existingSession.workspace.baseCommit !== undefined &&
          payload.baseCommit !== undefined &&
          existingSession.workspace.baseCommit !== payload.baseCommit) ||
        (existingSession.workspace.reclamation !== undefined &&
          payload.outcome === "reclaimed" &&
          (existingSession.workspace.reclamation.commitHash !==
            payload.reclamation.commitHash ||
            existingSession.workspace.reclamation.preservedGitRef !==
              payload.reclamation.preservedGitRef));
      if (sessionConflict) {
        return this.#makeConflict({
          factId,
          factType: "worktree_reclamation",
          reason: "OBJECT_INVARIANT_CONFLICT",
          existingFactId:
            existingSessionRow !== undefined
              ? optStr(existingSessionRow, "source_fact_id")
              : undefined,
          existingContentSha256:
            existingSessionRow !== undefined
              ? reqStr(existingSessionRow, "fact_hash")
              : undefined,
          incomingContentSha256: contentSha256,
          message: `Worktree reclamation for session '${sessionId}' conflicts with session workspace invariants.`,
        });
      }
    }

    const existingRec = this.#getSessionReclamationRow(sessionId);
    let shouldUpdateProjection = false;

    if (existingRec === undefined) {
      this.#db
        .prepare(
          `INSERT INTO hub_session_reclamations (
            session_id, node_id, latest_fact_id, latest_fact_hash,
            outcome, observed_at, observed_at_ms,
            worktree_path, repo_root, base_commit,
            retention_reason, retention_detail,
            reclaimed_at, commit_hash, preserved_git_ref
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          sessionId,
          nodeId,
          factId,
          contentSha256,
          payload.outcome,
          observedAt,
          toEpochMs(observedAt),
          payload.worktreePath,
          payload.repoRoot ?? null,
          payload.baseCommit ?? null,
          payload.outcome === "retained" ? payload.retentionReason : null,
          payload.outcome === "retained" ? payload.retentionDetail : null,
          payload.outcome === "reclaimed"
            ? payload.reclamation.reclaimedAt
            : null,
          payload.outcome === "reclaimed"
            ? payload.reclamation.commitHash
            : null,
          payload.outcome === "reclaimed"
            ? payload.reclamation.preservedGitRef
            : null,
        );
      shouldUpdateProjection = true;
    } else {
      const existingRecFactId = reqStr(existingRec, "latest_fact_id");
      const existingRecFactHash = reqStr(existingRec, "latest_fact_hash");
      const existingOutcome = reqStr(existingRec, "outcome");
      const existingWorktreePath = reqStr(existingRec, "worktree_path");
      const existingRepoRoot = optStr(existingRec, "repo_root");
      const existingBaseCommit = optStr(existingRec, "base_commit");
      const existingCommitHash = optStr(existingRec, "commit_hash");
      const existingPreservedRef = optStr(existingRec, "preserved_git_ref");

      const recMismatch =
        existingWorktreePath !== payload.worktreePath ||
        (existingRepoRoot !== undefined &&
          payload.repoRoot !== undefined &&
          existingRepoRoot !== payload.repoRoot) ||
        (existingBaseCommit !== undefined &&
          payload.baseCommit !== undefined &&
          existingBaseCommit !== payload.baseCommit) ||
        (existingOutcome === "reclaimed" &&
          payload.outcome === "reclaimed" &&
          (existingCommitHash !== payload.reclamation.commitHash ||
            existingPreservedRef !== payload.reclamation.preservedGitRef));
      if (recMismatch) {
        return this.#makeConflict({
          factId,
          factType: "worktree_reclamation",
          reason: "OBJECT_INVARIANT_CONFLICT",
          existingFactId: existingRecFactId,
          existingContentSha256: existingRecFactHash,
          incomingContentSha256: contentSha256,
          message: `Worktree reclamation for session '${sessionId}' conflicts with previously recorded reclamation invariants.`,
        });
      }

      const existingRank = existingOutcome === "reclaimed" ? 2 : 1;
      const incomingRank = payload.outcome === "reclaimed" ? 2 : 1;
      const observedCmp = compareIsoTimestamps(
        observedAt,
        reqStr(existingRec, "observed_at"),
      );
      if (
        incomingRank > existingRank ||
        (incomingRank === existingRank &&
          incomingRank === 1 &&
          observedCmp >= 0)
      ) {
        this.#db
          .prepare(
            `UPDATE hub_session_reclamations SET
              latest_fact_id = ?,
              latest_fact_hash = ?,
              outcome = ?,
              observed_at = ?,
              observed_at_ms = ?,
              repo_root = COALESCE(repo_root, ?),
              base_commit = COALESCE(base_commit, ?),
              retention_reason = ?,
              retention_detail = ?,
              reclaimed_at = ?,
              commit_hash = ?,
              preserved_git_ref = ?
             WHERE session_id = ?`,
          )
          .run(
            factId,
            contentSha256,
            payload.outcome,
            observedAt,
            toEpochMs(observedAt),
            payload.repoRoot ?? null,
            payload.baseCommit ?? null,
            payload.outcome === "retained" ? payload.retentionReason : null,
            payload.outcome === "retained" ? payload.retentionDetail : null,
            payload.outcome === "reclaimed"
              ? payload.reclamation.reclaimedAt
              : null,
            payload.outcome === "reclaimed"
              ? payload.reclamation.commitHash
              : null,
            payload.outcome === "reclaimed"
              ? payload.reclamation.preservedGitRef
              : null,
            sessionId,
          );
        shouldUpdateProjection = true;
      }
    }

    if (shouldUpdateProjection && existingSessionRow !== undefined) {
      const baseWorkspace = parseJsonWithSchema(
        reqStr(existingSessionRow, "workspace_json"),
        workspaceSchema,
      )!;
      const recRow = this.#getSessionReclamationRow(sessionId);
      const mergedWorkspace = this.#overlayReclamationOnWorkspace(
        baseWorkspace,
        recRow,
      );
      this.#db
        .prepare(
          `UPDATE hub_sessions SET
            workspace_json = ?,
            reclaimed_at = ?,
            reclaimed_commit_hash = ?,
            preserved_git_ref = ?
           WHERE session_id = ?`,
        )
        .run(
          JSON.stringify(mergedWorkspace),
          mergedWorkspace.reclamation?.reclaimedAt ?? null,
          mergedWorkspace.reclamation?.commitHash ?? null,
          mergedWorkspace.reclamation?.preservedGitRef ?? null,
          sessionId,
        );
    }

    this.#insertSessionEventInTx({
      factId,
      factType: "worktree_reclamation",
      nodeId,
      sessionId,
      observedAt,
      contentSha256,
      subject,
      payload,
      receivedAt: options.receivedAt,
    });
    return undefined;
  }

  #recordDispatchOriginInTx(options: {
    readonly childSessionId: string;
    readonly childTurnId: string;
    readonly dispatchOrigin: DispatchOrigin;
    readonly nodeId: string;
    readonly observedAt: string;
    readonly factId: string;
    readonly factType: "session_state" | "turn_observation";
    readonly contentSha256: string;
  }): HubConflictedFactItem | undefined {
    const existingRaw = this.#db
      .prepare(
        `SELECT parent_session_id, parent_turn_id, node_id, source_fact_id
         FROM hub_dispatch_origins
         WHERE child_session_id = ? AND child_turn_id = ?`,
      )
      .get(options.childSessionId, options.childTurnId);
    if (existingRaw !== undefined) {
      const row = asPlainRow(existingRaw);
      const existingParentSessionId = reqStr(row, "parent_session_id");
      const existingParentTurnId = optStr(row, "parent_turn_id");
      const existingNodeId = reqStr(row, "node_id");
      if (
        existingParentSessionId !== options.dispatchOrigin.sessionId ||
        existingParentTurnId !== options.dispatchOrigin.turnId ||
        existingNodeId !== options.nodeId
      ) {
        return this.#makeConflict({
          factId: options.factId,
          factType: options.factType,
          reason: "OBJECT_INVARIANT_CONFLICT",
          existingFactId: reqStr(row, "source_fact_id"),
          incomingContentSha256: options.contentSha256,
          message: `Dispatch origin for child '${options.childSessionId}'${options.childTurnId.length > 0 ? `/${options.childTurnId}` : ""} conflicts with previously recorded origin.`,
        });
      }
      return undefined;
    }

    this.#db
      .prepare(
        `INSERT INTO hub_dispatch_origins (
          child_session_id, child_turn_id, parent_session_id, parent_turn_id,
          node_id, observed_at, observed_at_ms, source_fact_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        options.childSessionId,
        options.childTurnId,
        options.dispatchOrigin.sessionId,
        options.dispatchOrigin.turnId ?? null,
        options.nodeId,
        options.observedAt,
        toEpochMs(options.observedAt),
        options.factId,
      );
    return undefined;
  }

  #applySessionStateFactInTx(options: {
    readonly factId: string;
    readonly nodeId: string;
    readonly observedAt: string;
    readonly contentSha256: string;
    readonly subject: { readonly sessionId: string };
    readonly session: AgentSession;
    readonly receivedAt: string;
  }): HubConflictedFactItem | undefined {
    const {
      factId,
      nodeId,
      observedAt,
      contentSha256,
      subject,
      session,
      receivedAt,
    } = options;
    if (subject.sessionId !== session.sessionId) {
      return this.#makeConflict({
        factId,
        factType: "session_state",
        reason: "OBJECT_INVARIANT_CONFLICT",
        incomingContentSha256: contentSha256,
        message: `Session fact subject '${subject.sessionId}' does not match payload sessionId '${session.sessionId}'.`,
      });
    }
    const incomingObserved = normalizeObservedTarget(session.observedTarget);
    const existingRaw = this.#db
      .prepare("SELECT * FROM hub_sessions WHERE session_id = ?")
      .get(session.sessionId);
    const recRow = this.#getSessionReclamationRow(session.sessionId);
    if (
      recRow !== undefined &&
      reqStr(recRow, "outcome") === "reclaimed" &&
      session.workspace.reclamation !== undefined &&
      (session.workspace.reclamation.commitHash !==
        optStr(recRow, "commit_hash") ||
        session.workspace.reclamation.preservedGitRef !==
          optStr(recRow, "preserved_git_ref"))
    ) {
      return this.#makeConflict({
        factId,
        factType: "session_state",
        reason: "OBJECT_INVARIANT_CONFLICT",
        existingFactId: reqStr(recRow, "latest_fact_id"),
        existingContentSha256: reqStr(recRow, "latest_fact_hash"),
        incomingContentSha256: contentSha256,
        message: `Session '${session.sessionId}' workspace reclamation conflicts with recorded worktree reclamation.`,
      });
    }
    const persistedWorkspace = this.#overlayReclamationOnWorkspace(
      session.workspace,
      recRow,
    );
    const incomingDispatchOriginJson =
      session.dispatchOrigin !== undefined
        ? JSON.stringify(session.dispatchOrigin)
        : undefined;

    if (session.dispatchOrigin !== undefined) {
      const originConflict = this.#recordDispatchOriginInTx({
        childSessionId: session.sessionId,
        childTurnId: "",
        dispatchOrigin: session.dispatchOrigin,
        nodeId,
        observedAt,
        factId,
        factType: "session_state",
        contentSha256,
      });
      if (originConflict !== undefined) {
        return originConflict;
      }
    }

    if (existingRaw === undefined) {
      this.#db
        .prepare(
          `INSERT INTO hub_sessions (
            session_id, source_fact_id, fact_hash, node_id, lifecycle, harness, model, effort,
            effort_selection, observed_harness_version, observed_provider,
            observed_model, observed_effort, observed_native_session_id,
            workspace_json, reclaimed_at, reclaimed_commit_hash, preserved_git_ref,
            archive_mode, archive_hub_url, allow_nested_dispatch, dispatch_origin_json,
            native_context_recoverable, reported_turn_count,
            reported_latest_turn_id, reported_latest_turn_status,
            created_at, updated_at, closed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          session.sessionId,
          factId,
          contentSha256,
          session.nodeId,
          session.lifecycle,
          session.executionTarget.harness,
          session.executionTarget.model,
          session.executionTarget.effort ?? null,
          session.effortSelection,
          incomingObserved?.harnessVersion ?? null,
          incomingObserved?.provider ?? null,
          incomingObserved?.model ?? null,
          incomingObserved?.effort ?? null,
          incomingObserved?.nativeSessionId ?? null,
          JSON.stringify(persistedWorkspace),
          persistedWorkspace.reclamation?.reclaimedAt ?? null,
          persistedWorkspace.reclamation?.commitHash ?? null,
          persistedWorkspace.reclamation?.preservedGitRef ?? null,
          session.archiveMode,
          session.archiveHubUrl ?? null,
          session.allowNestedDispatch ? 1 : 0,
          incomingDispatchOriginJson ?? null,
          session.nativeContextRecoverable ? 1 : 0,
          session.turnCount,
          session.latestTurnId ?? null,
          session.latestTurnStatus ?? null,
          session.createdAt,
          session.updatedAt,
          session.closedAt ?? null,
        );
      this.#insertSessionEventInTx({
        factId,
        factType: "session_state",
        nodeId,
        sessionId: session.sessionId,
        observedAt,
        contentSha256,
        subject,
        payload: session,
        receivedAt,
      });
      return undefined;
    }

    const row = asPlainRow(existingRaw);
    const existingFactId = optStr(row, "source_fact_id");
    const existingFactHash = reqStr(row, "fact_hash");
    const existingSession = this.#projectSessionRowWithoutTurns(row);

    const backfillSessionDispatchOrigin = () => {
      if (
        existingSession.dispatchOrigin === undefined &&
        incomingDispatchOriginJson !== undefined
      ) {
        this.#db
          .prepare(
            "UPDATE hub_sessions SET dispatch_origin_json = COALESCE(dispatch_origin_json, ?) WHERE session_id = ?",
          )
          .run(incomingDispatchOriginJson, session.sessionId);
      }
    };

    const immutableMismatch =
      existingSession.nodeId !== session.nodeId ||
      !executionTargetsEqual(
        existingSession.executionTarget,
        session.executionTarget,
      ) ||
      existingSession.effortSelection !== session.effortSelection ||
      existingSession.workspace.mode !== session.workspace.mode ||
      existingSession.workspace.requestedCwd !==
        session.workspace.requestedCwd ||
      existingSession.workspace.effectiveCwd !==
        session.workspace.effectiveCwd ||
      (existingSession.workspace.repoRoot ?? undefined) !==
        (session.workspace.repoRoot ?? undefined) ||
      (existingSession.workspace.repoRelativeCwd ?? undefined) !==
        (session.workspace.repoRelativeCwd ?? undefined) ||
      (existingSession.workspace.worktreePath ?? undefined) !==
        (session.workspace.worktreePath ?? undefined) ||
      (existingSession.workspace.baseCommit ?? undefined) !==
        (session.workspace.baseCommit ?? undefined) ||
      existingSession.archiveMode !== session.archiveMode ||
      (existingSession.archiveHubUrl ?? undefined) !==
        (session.archiveHubUrl ?? undefined) ||
      existingSession.allowNestedDispatch !== session.allowNestedDispatch ||
      existingSession.createdAt !== session.createdAt ||
      (existingSession.lifecycle !== "open" &&
        session.lifecycle !== "open" &&
        existingSession.lifecycle !== session.lifecycle);

    if (immutableMismatch) {
      return this.#makeConflict({
        factId,
        factType: "session_state",
        reason: "OBJECT_INVARIANT_CONFLICT",
        existingFactId,
        existingContentSha256: existingFactHash,
        incomingContentSha256: contentSha256,
        message: `Session '${session.sessionId}' conflicts with immutable session fields.`,
      });
    }

    const updatedCmp = compareIsoTimestamps(
      session.updatedAt,
      existingSession.updatedAt,
    );

    if (existingSession.lifecycle !== "open") {
      if (session.lifecycle === "open") {
        // Late pre-close open observation stays in hub_facts + hub_session_events without re-opening hub_sessions.
        backfillSessionDispatchOrigin();
        this.#insertSessionEventInTx({
          factId,
          factType: "session_state",
          nodeId,
          sessionId: session.sessionId,
          observedAt,
          contentSha256,
          subject,
          payload: session,
          receivedAt,
        });
        return undefined;
      }

      const closedFixedFieldsConflict =
        (existingSession.closedAt ?? undefined) !==
          (session.closedAt ?? undefined) ||
        existingSession.turnCount !== session.turnCount ||
        (existingSession.latestTurnId ?? undefined) !==
          (session.latestTurnId ?? undefined) ||
        (existingSession.latestTurnStatus ?? undefined) !==
          (session.latestTurnStatus ?? undefined) ||
        existingSession.nativeContextRecoverable !==
          session.nativeContextRecoverable ||
        !observedTargetIsSubset(
          existingSession.observedTarget,
          incomingObserved,
        );

      if (closedFixedFieldsConflict) {
        return this.#makeConflict({
          factId,
          factType: "session_state",
          reason: "OBJECT_INVARIANT_CONFLICT",
          existingFactId,
          existingContentSha256: existingFactHash,
          incomingContentSha256: contentSha256,
          message: `Closed session '${session.sessionId}' conflicts with fixed terminal fields.`,
        });
      }

      if (updatedCmp < 0) {
        backfillSessionDispatchOrigin();
        this.#insertSessionEventInTx({
          factId,
          factType: "session_state",
          nodeId,
          sessionId: session.sessionId,
          observedAt,
          contentSha256,
          subject,
          payload: session,
          receivedAt,
        });
        return undefined;
      }

      if (updatedCmp === 0) {
        const existingEventRaw =
          existingFactId !== undefined
            ? this.#db
                .prepare(
                  "SELECT payload_json FROM hub_session_events WHERE fact_id = ?",
                )
                .get(existingFactId)
            : undefined;
        const rawExistingWorkspace =
          existingEventRaw !== undefined
            ? (
                JSON.parse(
                  reqStr(asPlainRow(existingEventRaw), "payload_json"),
                ) as AgentSession
              ).workspace
            : existingSession.workspace;
        if (!canonicalJsonEqual(rawExistingWorkspace, session.workspace)) {
          return this.#makeConflict({
            factId,
            factType: "session_state",
            reason: "OBJECT_INVARIANT_CONFLICT",
            existingFactId,
            existingContentSha256: existingFactHash,
            incomingContentSha256: contentSha256,
            message: `Closed session '${session.sessionId}' workspace conflicts at identical updatedAt.`,
          });
        }
        backfillSessionDispatchOrigin();
        this.#insertSessionEventInTx({
          factId,
          factType: "session_state",
          nodeId,
          sessionId: session.sessionId,
          observedAt,
          contentSha256,
          subject,
          payload: session,
          receivedAt,
        });
        return undefined;
      }

      this.#db
        .prepare(
          `UPDATE hub_sessions SET
            source_fact_id = ?,
            fact_hash = ?,
            workspace_json = ?,
            reclaimed_at = ?,
            reclaimed_commit_hash = ?,
            preserved_git_ref = ?,
            dispatch_origin_json = COALESCE(dispatch_origin_json, ?),
            updated_at = ?
           WHERE session_id = ?`,
        )
        .run(
          factId,
          contentSha256,
          JSON.stringify(persistedWorkspace),
          persistedWorkspace.reclamation?.reclaimedAt ?? null,
          persistedWorkspace.reclamation?.commitHash ?? null,
          persistedWorkspace.reclamation?.preservedGitRef ?? null,
          incomingDispatchOriginJson ?? null,
          session.updatedAt,
          session.sessionId,
        );
      this.#insertSessionEventInTx({
        factId,
        factType: "session_state",
        nodeId,
        sessionId: session.sessionId,
        observedAt,
        contentSha256,
        subject,
        payload: session,
        receivedAt,
      });
      return undefined;
    }

    if (updatedCmp < 0) {
      backfillSessionDispatchOrigin();
      this.#insertSessionEventInTx({
        factId,
        factType: "session_state",
        nodeId,
        sessionId: session.sessionId,
        observedAt,
        contentSha256,
        subject,
        payload: session,
        receivedAt,
      });
      return undefined;
    }

    const existingRank =
      existingSession.latestTurnStatus !== undefined
        ? turnStatusRank(existingSession.latestTurnStatus)
        : 0;
    const incomingRank =
      session.latestTurnStatus !== undefined
        ? turnStatusRank(session.latestTurnStatus)
        : 0;

    if (updatedCmp === 0) {
      if (session.turnCount < existingSession.turnCount) {
        backfillSessionDispatchOrigin();
        this.#insertSessionEventInTx({
          factId,
          factType: "session_state",
          nodeId,
          sessionId: session.sessionId,
          observedAt,
          contentSha256,
          subject,
          payload: session,
          receivedAt,
        });
        return undefined;
      }
      if (session.turnCount === existingSession.turnCount) {
        if (
          existingSession.latestTurnId !== undefined &&
          session.latestTurnId !== undefined &&
          existingSession.latestTurnId !== session.latestTurnId
        ) {
          return this.#makeConflict({
            factId,
            factType: "session_state",
            reason: "OBJECT_INVARIANT_CONFLICT",
            existingFactId,
            existingContentSha256: existingFactHash,
            incomingContentSha256: contentSha256,
            message: `Session '${session.sessionId}' latestTurnId conflicts at identical updatedAt.`,
          });
        }
        if (
          existingSession.latestTurnId !== undefined &&
          session.latestTurnId === undefined
        ) {
          backfillSessionDispatchOrigin();
          this.#insertSessionEventInTx({
            factId,
            factType: "session_state",
            nodeId,
            sessionId: session.sessionId,
            observedAt,
            contentSha256,
            subject,
            payload: session,
            receivedAt,
          });
          return undefined;
        }
        if (incomingRank < existingRank) {
          backfillSessionDispatchOrigin();
          this.#insertSessionEventInTx({
            factId,
            factType: "session_state",
            nodeId,
            sessionId: session.sessionId,
            observedAt,
            contentSha256,
            subject,
            payload: session,
            receivedAt,
          });
          return undefined;
        }
        if (
          incomingRank === existingRank &&
          existingSession.latestTurnStatus !== undefined &&
          session.latestTurnStatus !== undefined &&
          isTerminalTurnStatus(existingSession.latestTurnStatus) &&
          isTerminalTurnStatus(session.latestTurnStatus) &&
          existingSession.latestTurnStatus !== session.latestTurnStatus
        ) {
          return this.#makeConflict({
            factId,
            factType: "session_state",
            reason: "OBJECT_INVARIANT_CONFLICT",
            existingFactId,
            existingContentSha256: existingFactHash,
            incomingContentSha256: contentSha256,
            message: `Session '${session.sessionId}' latestTurnStatus conflicts at identical updatedAt.`,
          });
        }
      }
    } else if (session.turnCount === existingSession.turnCount) {
      if (
        existingSession.latestTurnId !== undefined &&
        session.latestTurnId !== undefined &&
        existingSession.latestTurnId === session.latestTurnId &&
        existingSession.latestTurnStatus !== undefined &&
        session.latestTurnStatus !== undefined &&
        isTerminalTurnStatus(existingSession.latestTurnStatus) &&
        isTerminalTurnStatus(session.latestTurnStatus) &&
        existingSession.latestTurnStatus !== session.latestTurnStatus
      ) {
        return this.#makeConflict({
          factId,
          factType: "session_state",
          reason: "OBJECT_INVARIANT_CONFLICT",
          existingFactId,
          existingContentSha256: existingFactHash,
          incomingContentSha256: contentSha256,
          message: `Session '${session.sessionId}' terminal latestTurnStatus conflicts for turn '${session.latestTurnId}'.`,
        });
      }
    }

    const turnProgressedForward = session.turnCount > existingSession.turnCount;
    const sameTurnTerminal =
      !turnProgressedForward &&
      session.turnCount === existingSession.turnCount &&
      existingSession.latestTurnId === session.latestTurnId &&
      existingSession.latestTurnStatus !== undefined &&
      isTerminalTurnStatus(existingSession.latestTurnStatus);

    if (
      sameTurnTerminal &&
      !observedTargetIsSubset(existingSession.observedTarget, incomingObserved)
    ) {
      return this.#makeConflict({
        factId,
        factType: "session_state",
        reason: "OBJECT_INVARIANT_CONFLICT",
        existingFactId,
        existingContentSha256: existingFactHash,
        incomingContentSha256: contentSha256,
        message: `Session '${session.sessionId}' observedTarget conflicts for terminal turn '${existingSession.latestTurnId ?? ""}'.`,
      });
    }

    const shouldKeepExistingTurnFields =
      session.turnCount < existingSession.turnCount ||
      (!turnProgressedForward &&
        existingSession.latestTurnId === session.latestTurnId &&
        incomingRank < existingRank);

    const nextTurnCount = Math.max(
      existingSession.turnCount,
      session.turnCount,
    );
    const nextLatestTurnId = shouldKeepExistingTurnFields
      ? existingSession.latestTurnId
      : (session.latestTurnId ?? existingSession.latestTurnId);
    const nextLatestTurnStatus = shouldKeepExistingTurnFields
      ? existingSession.latestTurnStatus
      : (session.latestTurnStatus ?? existingSession.latestTurnStatus);
    const nextRecoverable = shouldKeepExistingTurnFields
      ? existingSession.nativeContextRecoverable
      : session.nativeContextRecoverable;
    const nextClosedAt = existingSession.closedAt ?? session.closedAt;
    const mergedObserved = mergeObservedTarget(
      existingSession.observedTarget,
      incomingObserved,
    );

    this.#db
      .prepare(
        `UPDATE hub_sessions SET
          source_fact_id = ?,
          fact_hash = ?,
          lifecycle = ?,
          observed_harness_version = ?,
          observed_provider = ?,
          observed_model = ?,
          observed_effort = ?,
          observed_native_session_id = ?,
          workspace_json = ?,
          reclaimed_at = ?,
          reclaimed_commit_hash = ?,
          preserved_git_ref = ?,
          native_context_recoverable = ?,
          reported_turn_count = ?,
          reported_latest_turn_id = ?,
          reported_latest_turn_status = ?,
          dispatch_origin_json = COALESCE(dispatch_origin_json, ?),
          updated_at = ?,
          closed_at = COALESCE(closed_at, ?)
         WHERE session_id = ?`,
      )
      .run(
        factId,
        contentSha256,
        session.lifecycle,
        mergedObserved?.harnessVersion ?? null,
        mergedObserved?.provider ?? null,
        mergedObserved?.model ?? null,
        mergedObserved?.effort ?? null,
        mergedObserved?.nativeSessionId ?? null,
        JSON.stringify(persistedWorkspace),
        persistedWorkspace.reclamation?.reclaimedAt ?? null,
        persistedWorkspace.reclamation?.commitHash ?? null,
        persistedWorkspace.reclamation?.preservedGitRef ?? null,
        nextRecoverable ? 1 : 0,
        nextTurnCount,
        nextLatestTurnId ?? null,
        nextLatestTurnStatus ?? null,
        incomingDispatchOriginJson ?? null,
        session.updatedAt,
        nextClosedAt ?? null,
        session.sessionId,
      );
    this.#insertSessionEventInTx({
      factId,
      factType: "session_state",
      nodeId,
      sessionId: session.sessionId,
      observedAt,
      contentSha256,
      subject,
      payload: session,
      receivedAt,
    });
    return undefined;
  }

  #applyTurnObservationFactInTx(options: {
    readonly factId: string;
    readonly nodeId: string;
    readonly observedAt: string;
    readonly contentSha256: string;
    readonly turn: TurnObservationPayload;
    readonly receivedAt: string;
  }): HubConflictedFactItem | undefined {
    const { factId, nodeId, observedAt, contentSha256, turn, receivedAt } =
      options;
    const incomingObserved = normalizeObservedTarget(turn.observedTarget);

    if (
      turn.promptText !== undefined &&
      turn.promptBlobHash !== undefined &&
      sha256Bytes(Buffer.from(turn.promptText, "utf8")) !== turn.promptBlobHash
    ) {
      return this.#makeConflict({
        factId,
        factType: "turn_observation",
        reason: "OBJECT_INVARIANT_CONFLICT",
        incomingContentSha256: contentSha256,
        message: `Turn '${turn.turnId}' promptBlobHash does not match promptText SHA-256 digest.`,
      });
    }
    if (
      turn.resultText !== undefined &&
      turn.resultBlobHash !== undefined &&
      sha256Bytes(Buffer.from(turn.resultText, "utf8")) !== turn.resultBlobHash
    ) {
      return this.#makeConflict({
        factId,
        factType: "turn_observation",
        reason: "OBJECT_INVARIANT_CONFLICT",
        incomingContentSha256: contentSha256,
        message: `Turn '${turn.turnId}' resultBlobHash does not match resultText SHA-256 digest.`,
      });
    }

    const incomingDispatchOriginJson =
      turn.dispatchOrigin !== undefined
        ? JSON.stringify(turn.dispatchOrigin)
        : undefined;

    if (turn.dispatchOrigin !== undefined) {
      const originConflict = this.#recordDispatchOriginInTx({
        childSessionId: turn.sessionId,
        childTurnId: turn.turnId,
        dispatchOrigin: turn.dispatchOrigin,
        nodeId,
        observedAt,
        factId,
        factType: "turn_observation",
        contentSha256,
      });
      if (originConflict !== undefined) {
        return originConflict;
      }
    }

    this.#db
      .prepare(
        `INSERT INTO hub_turn_observations (
          fact_id, node_id, session_id, turn_id, turn_seq, status,
          observed_at, observed_at_ms, content_sha256, payload_json, received_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        factId,
        nodeId,
        turn.sessionId,
        turn.turnId,
        turn.turnSeq,
        turn.status,
        observedAt,
        toEpochMs(observedAt),
        contentSha256,
        JSON.stringify(turn),
        receivedAt,
      );

    const existingRaw = this.#db
      .prepare("SELECT * FROM hub_turns WHERE turn_id = ?")
      .get(turn.turnId);

    const resolvePromptBlobHash = (): string | undefined => {
      if (turn.promptText !== undefined) {
        return this.#ensureInternalTextBlobInTx(turn.promptText, receivedAt);
      }
      return turn.promptBlobHash;
    };
    const resolveResultBlobHash = (): string | undefined => {
      if (turn.resultText !== undefined) {
        return this.#ensureInternalTextBlobInTx(turn.resultText, receivedAt);
      }
      return turn.resultBlobHash;
    };

    if (existingRaw === undefined) {
      const existingSeqRaw = this.#db
        .prepare(
          "SELECT source_fact_id, fact_hash FROM hub_turns WHERE session_id = ? AND turn_seq = ?",
        )
        .get(turn.sessionId, turn.turnSeq);
      if (existingSeqRaw !== undefined) {
        const seqRow = asPlainRow(existingSeqRaw);
        return this.#makeConflict({
          factId,
          factType: "turn_observation",
          reason: "OBJECT_INVARIANT_CONFLICT",
          existingFactId: optStr(seqRow, "source_fact_id"),
          existingContentSha256: reqStr(seqRow, "fact_hash"),
          incomingContentSha256: contentSha256,
          message: `Session '${turn.sessionId}' turnSeq ${String(turn.turnSeq)} already belongs to a different turnId.`,
        });
      }

      const promptBlobHash = resolvePromptBlobHash();
      const resultBlobHash = resolveResultBlobHash();

      this.#db
        .prepare(
          `INSERT INTO hub_turns (
            turn_id, source_fact_id, fact_hash, session_id, turn_seq, status,
            daemon_version, reply_delivery_status, reply_delivery_detail,
            requested_target_json, effort_selection,
            observed_harness_version, observed_provider, observed_model,
            observed_effort, observed_native_session_id,
            target_divergence_json,
            prompt_blob_hash, result_blob_hash, error_json,
            has_transcript_gap, observation_gaps_json, dispatch_origin_json,
            started_at, ended_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          turn.turnId,
          factId,
          contentSha256,
          turn.sessionId,
          turn.turnSeq,
          turn.status,
          turn.daemonVersion ?? null,
          turn.replyDeliveryStatus,
          turn.replyDeliveryDetail ?? null,
          JSON.stringify(turn.requestedTarget),
          turn.effortSelection,
          incomingObserved?.harnessVersion ?? null,
          incomingObserved?.provider ?? null,
          incomingObserved?.model ?? null,
          incomingObserved?.effort ?? null,
          incomingObserved?.nativeSessionId ?? null,
          turn.targetDivergence !== undefined
            ? JSON.stringify(turn.targetDivergence)
            : null,
          promptBlobHash ?? null,
          resultBlobHash ?? null,
          turn.error !== undefined ? JSON.stringify(turn.error) : null,
          turn.hasTranscriptGap ? 1 : 0,
          turn.observationGaps !== undefined && turn.observationGaps.length > 0
            ? JSON.stringify(turn.observationGaps)
            : null,
          incomingDispatchOriginJson ?? null,
          turn.startedAt,
          turn.endedAt ?? null,
        );
      return undefined;
    }

    const row = asPlainRow(existingRaw);
    const existingFactId = optStr(row, "source_fact_id");
    const existingFactHash = reqStr(row, "fact_hash");
    const existingPromptBlobHash = optStr(row, "prompt_blob_hash");
    const existingResultBlobHash = optStr(row, "result_blob_hash");
    const existingTurn = this.#projectTurn(row);
    const incomingPromptBlobHash = resolvePromptBlobHash();
    const incomingResultBlobHash = resolveResultBlobHash();

    const immutableMismatch =
      existingTurn.sessionId !== turn.sessionId ||
      existingTurn.turnSeq !== turn.turnSeq ||
      !executionTargetsEqual(
        existingTurn.requestedTarget,
        turn.requestedTarget,
      ) ||
      existingTurn.effortSelection !== turn.effortSelection ||
      existingTurn.startedAt !== turn.startedAt ||
      (existingTurn.daemonVersion !== undefined &&
        turn.daemonVersion !== undefined &&
        existingTurn.daemonVersion !== turn.daemonVersion) ||
      (existingPromptBlobHash !== undefined &&
        incomingPromptBlobHash !== undefined &&
        existingPromptBlobHash !== incomingPromptBlobHash);

    if (immutableMismatch) {
      return this.#makeConflict({
        factId,
        factType: "turn_observation",
        reason: "OBJECT_INVARIANT_CONFLICT",
        existingFactId,
        existingContentSha256: existingFactHash,
        incomingContentSha256: contentSha256,
        message: `Turn '${turn.turnId}' conflicts with immutable turn fields.`,
      });
    }

    const existingTerminal = isTerminalTurnStatus(existingTurn.status);
    const incomingTerminal = isTerminalTurnStatus(turn.status);

    if (existingTerminal) {
      if (!incomingTerminal) {
        // Late non-terminal observation stays in hub_facts and hub_turn_observations
        // without regressing hub_turns; backfill missing immutable initial fields only.
        const backfillPromptHash =
          existingPromptBlobHash === undefined
            ? incomingPromptBlobHash
            : undefined;
        const backfillDaemonVersion =
          existingTurn.daemonVersion === undefined
            ? turn.daemonVersion
            : undefined;
        const backfillDispatchOriginJson =
          existingTurn.dispatchOrigin === undefined
            ? incomingDispatchOriginJson
            : undefined;
        if (
          backfillPromptHash !== undefined ||
          backfillDaemonVersion !== undefined ||
          backfillDispatchOriginJson !== undefined
        ) {
          this.#db
            .prepare(
              `UPDATE hub_turns SET
                prompt_blob_hash = COALESCE(prompt_blob_hash, ?),
                daemon_version = COALESCE(daemon_version, ?),
                dispatch_origin_json = COALESCE(dispatch_origin_json, ?)
               WHERE turn_id = ?`,
            )
            .run(
              backfillPromptHash ?? null,
              backfillDaemonVersion ?? null,
              backfillDispatchOriginJson ?? null,
              turn.turnId,
            );
        }
        return undefined;
      }

      const terminalCompatible =
        existingTurn.status === turn.status &&
        existingTurn.replyDeliveryStatus === turn.replyDeliveryStatus &&
        (existingTurn.replyDeliveryDetail ?? undefined) ===
          (turn.replyDeliveryDetail ?? undefined) &&
        (existingTurn.endedAt ?? undefined) === (turn.endedAt ?? undefined) &&
        (existingResultBlobHash ?? undefined) ===
          (incomingResultBlobHash ?? undefined) &&
        canonicalJsonEqual(existingTurn.error, turn.error) &&
        canonicalJsonEqual(
          existingTurn.targetDivergence,
          turn.targetDivergence,
        ) &&
        (incomingPromptBlobHash === undefined ||
          existingPromptBlobHash === undefined ||
          existingPromptBlobHash === incomingPromptBlobHash) &&
        observedTargetIsSubset(existingTurn.observedTarget, incomingObserved);

      if (!terminalCompatible) {
        return this.#makeConflict({
          factId,
          factType: "turn_observation",
          reason: "OBJECT_INVARIANT_CONFLICT",
          existingFactId,
          existingContentSha256: existingFactHash,
          incomingContentSha256: contentSha256,
          message: `Turn '${turn.turnId}' terminal observation conflicts with settled turn state.`,
        });
      }

      const backfillPromptHash =
        existingPromptBlobHash === undefined
          ? incomingPromptBlobHash
          : undefined;
      const backfillDaemonVersion =
        existingTurn.daemonVersion === undefined
          ? turn.daemonVersion
          : undefined;
      const backfillDispatchOriginJson =
        existingTurn.dispatchOrigin === undefined
          ? incomingDispatchOriginJson
          : undefined;
      const mergedGaps = mergeObservationGaps(
        existingTurn.observationGaps,
        turn.observationGaps,
      );
      const gapsChanged = !canonicalJsonEqual(
        existingTurn.observationGaps,
        mergedGaps,
      );
      if (
        backfillPromptHash !== undefined ||
        backfillDaemonVersion !== undefined ||
        backfillDispatchOriginJson !== undefined ||
        (turn.hasTranscriptGap && !existingTurn.hasTranscriptGap) ||
        gapsChanged
      ) {
        this.#db
          .prepare(
            `UPDATE hub_turns SET
              prompt_blob_hash = COALESCE(prompt_blob_hash, ?),
              daemon_version = COALESCE(daemon_version, ?),
              dispatch_origin_json = COALESCE(dispatch_origin_json, ?),
              has_transcript_gap = CASE WHEN ? = 1 THEN 1 ELSE has_transcript_gap END,
              observation_gaps_json = ?
             WHERE turn_id = ?`,
          )
          .run(
            backfillPromptHash ?? null,
            backfillDaemonVersion ?? null,
            backfillDispatchOriginJson ?? null,
            turn.hasTranscriptGap ? 1 : 0,
            mergedGaps !== undefined && mergedGaps.length > 0
              ? JSON.stringify(mergedGaps)
              : null,
            turn.turnId,
          );
      }
      return undefined;
    }

    const existingRank = turnStatusRank(existingTurn.status);
    const incomingRank = turnStatusRank(turn.status);
    if (incomingRank < existingRank) {
      const backfillPromptHash =
        existingPromptBlobHash === undefined
          ? incomingPromptBlobHash
          : undefined;
      const backfillDaemonVersion =
        existingTurn.daemonVersion === undefined
          ? turn.daemonVersion
          : undefined;
      const backfillDispatchOriginJson =
        existingTurn.dispatchOrigin === undefined
          ? incomingDispatchOriginJson
          : undefined;
      if (
        backfillPromptHash !== undefined ||
        backfillDaemonVersion !== undefined ||
        backfillDispatchOriginJson !== undefined
      ) {
        this.#db
          .prepare(
            `UPDATE hub_turns SET
              prompt_blob_hash = COALESCE(prompt_blob_hash, ?),
              daemon_version = COALESCE(daemon_version, ?),
              dispatch_origin_json = COALESCE(dispatch_origin_json, ?)
             WHERE turn_id = ?`,
          )
          .run(
            backfillPromptHash ?? null,
            backfillDaemonVersion ?? null,
            backfillDispatchOriginJson ?? null,
            turn.turnId,
          );
      }
      return undefined;
    }

    const mergedObserved = mergeObservedTarget(
      existingTurn.observedTarget,
      incomingObserved,
    );
    const promptBlobHash = existingPromptBlobHash ?? incomingPromptBlobHash;
    const resultBlobHash = existingResultBlobHash ?? incomingResultBlobHash;
    const nextTargetDivergence =
      turn.targetDivergence ?? existingTurn.targetDivergence;
    const nextHasGap = existingTurn.hasTranscriptGap || turn.hasTranscriptGap;
    const nextObservationGaps = mergeObservationGaps(
      existingTurn.observationGaps,
      turn.observationGaps,
    );
    const nextReplyDeliveryStatus = isTerminalTurnStatus(turn.status)
      ? turn.replyDeliveryStatus
      : existingTurn.replyDeliveryStatus;
    const nextReplyDeliveryDetail = isTerminalTurnStatus(turn.status)
      ? (turn.replyDeliveryDetail ?? existingTurn.replyDeliveryDetail)
      : existingTurn.replyDeliveryDetail;

    this.#db
      .prepare(
        `UPDATE hub_turns SET
          source_fact_id = ?,
          fact_hash = ?,
          status = ?,
          daemon_version = COALESCE(daemon_version, ?),
          reply_delivery_status = ?,
          reply_delivery_detail = ?,
          observed_harness_version = ?,
          observed_provider = ?,
          observed_model = ?,
          observed_effort = ?,
          observed_native_session_id = ?,
          target_divergence_json = ?,
          prompt_blob_hash = ?,
          result_blob_hash = ?,
          error_json = COALESCE(error_json, ?),
          has_transcript_gap = CASE WHEN ? = 1 THEN 1 ELSE has_transcript_gap END,
          observation_gaps_json = ?,
          dispatch_origin_json = COALESCE(dispatch_origin_json, ?),
          ended_at = COALESCE(ended_at, ?)
         WHERE turn_id = ?`,
      )
      .run(
        factId,
        contentSha256,
        turn.status,
        turn.daemonVersion ?? null,
        nextReplyDeliveryStatus,
        nextReplyDeliveryDetail ?? null,
        mergedObserved?.harnessVersion ?? null,
        mergedObserved?.provider ?? null,
        mergedObserved?.model ?? null,
        mergedObserved?.effort ?? null,
        mergedObserved?.nativeSessionId ?? null,
        nextTargetDivergence !== undefined
          ? JSON.stringify(nextTargetDivergence)
          : null,
        promptBlobHash ?? null,
        resultBlobHash ?? null,
        turn.error !== undefined ? JSON.stringify(turn.error) : null,
        nextHasGap ? 1 : 0,
        nextObservationGaps !== undefined
          ? JSON.stringify(nextObservationGaps)
          : null,
        incomingDispatchOriginJson ?? null,
        turn.endedAt ?? null,
        turn.turnId,
      );
    return undefined;
  }

  #applyToolCallFactInTx(options: {
    readonly factId: string;
    readonly nodeId: string;
    readonly observedAt: string;
    readonly contentSha256: string;
    readonly toolCall: ToolCall;
    readonly receivedAt: string;
  }): HubConflictedFactItem | undefined {
    const { factId, nodeId, observedAt, contentSha256, toolCall, receivedAt } =
      options;
    const insertObservation = (): void => {
      this.#db
        .prepare(
          `INSERT INTO hub_tool_call_observations (
            fact_id, node_id, session_id, turn_id, tool_call_id, status,
            observed_at, observed_at_ms, content_sha256, payload_json, received_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          factId,
          nodeId,
          toolCall.sessionId,
          toolCall.turnId,
          toolCall.toolCallId,
          toolCall.status,
          observedAt,
          toEpochMs(observedAt),
          contentSha256,
          JSON.stringify(toolCall),
          receivedAt,
        );
    };
    const backfillMissingLinks = (): void => {
      if (
        toolCall.parentToolCallId === undefined &&
        toolCall.inputEntryId === undefined &&
        toolCall.outputEntryId === undefined
      ) {
        return;
      }
      this.#db
        .prepare(
          `UPDATE hub_tool_calls SET
            parent_tool_call_id = COALESCE(parent_tool_call_id, ?),
            input_entry_id = COALESCE(input_entry_id, ?),
            output_entry_id = COALESCE(output_entry_id, ?)
           WHERE session_id = ? AND tool_call_id = ?`,
        )
        .run(
          toolCall.parentToolCallId ?? null,
          toolCall.inputEntryId ?? null,
          toolCall.outputEntryId ?? null,
          toolCall.sessionId,
          toolCall.toolCallId,
        );
    };

    const existingRaw = this.#db
      .prepare(
        "SELECT * FROM hub_tool_calls WHERE session_id = ? AND tool_call_id = ?",
      )
      .get(toolCall.sessionId, toolCall.toolCallId);

    if (existingRaw === undefined) {
      insertObservation();
      this.#db
        .prepare(
          `INSERT INTO hub_tool_calls (
            session_id, tool_call_id, source_fact_id, fact_hash, turn_id, parent_tool_call_id,
            tool_name, status, started_at, started_at_ms, ended_at, duration_ms,
            input_entry_id, output_entry_id, completeness
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          toolCall.sessionId,
          toolCall.toolCallId,
          factId,
          contentSha256,
          toolCall.turnId,
          toolCall.parentToolCallId ?? null,
          toolCall.toolName,
          toolCall.status,
          toolCall.startedAt,
          toEpochMs(toolCall.startedAt),
          toolCall.endedAt ?? null,
          toolCall.durationMs ?? null,
          toolCall.inputEntryId ?? null,
          toolCall.outputEntryId ?? null,
          toolCall.completeness,
        );
      return undefined;
    }

    const row = asPlainRow(existingRaw);
    const existingFactId = optStr(row, "source_fact_id");
    const existingFactHash = reqStr(row, "fact_hash");
    const existing = this.#projectToolCall(row);

    const immutableMismatch =
      existing.turnId !== toolCall.turnId ||
      existing.startedAt !== toolCall.startedAt ||
      (existing.parentToolCallId !== undefined &&
        toolCall.parentToolCallId !== undefined &&
        existing.parentToolCallId !== toolCall.parentToolCallId);

    if (immutableMismatch) {
      return this.#makeConflict({
        factId,
        factType: "tool_call_observation",
        reason: "OBJECT_INVARIANT_CONFLICT",
        existingFactId,
        existingContentSha256: existingFactHash,
        incomingContentSha256: contentSha256,
        message: `Tool call '${toolCall.toolCallId}' conflicts with immutable fields in session '${toolCall.sessionId}'.`,
      });
    }

    if (isTerminalToolCallStatus(existing.status)) {
      if (!isTerminalToolCallStatus(toolCall.status)) {
        insertObservation();
        // Keep terminal status/endedAt/durationMs immutable; only backfill missing links.
        backfillMissingLinks();
        return undefined;
      }

      const terminalCompatible =
        existing.status === toolCall.status &&
        existing.toolName === toolCall.toolName &&
        existing.completeness === toolCall.completeness &&
        (existing.endedAt ?? undefined) === (toolCall.endedAt ?? undefined) &&
        (existing.durationMs ?? undefined) ===
          (toolCall.durationMs ?? undefined) &&
        (toolCall.parentToolCallId === undefined ||
          existing.parentToolCallId === undefined ||
          existing.parentToolCallId === toolCall.parentToolCallId) &&
        (toolCall.inputEntryId === undefined ||
          existing.inputEntryId === undefined ||
          existing.inputEntryId === toolCall.inputEntryId) &&
        (toolCall.outputEntryId === undefined ||
          existing.outputEntryId === undefined ||
          existing.outputEntryId === toolCall.outputEntryId);

      if (!terminalCompatible) {
        return this.#makeConflict({
          factId,
          factType: "tool_call_observation",
          reason: "OBJECT_INVARIANT_CONFLICT",
          existingFactId,
          existingContentSha256: existingFactHash,
          incomingContentSha256: contentSha256,
          message: `Tool call '${toolCall.toolCallId}' terminal state conflicts in session '${toolCall.sessionId}'.`,
        });
      }

      insertObservation();
      backfillMissingLinks();
      return undefined;
    }

    insertObservation();
    if (
      toolCallStatusRank(toolCall.status) < toolCallStatusRank(existing.status)
    ) {
      backfillMissingLinks();
      return undefined;
    }

    const nextInputEntryId = toolCall.inputEntryId ?? existing.inputEntryId;
    const nextOutputEntryId = toolCall.outputEntryId ?? existing.outputEntryId;

    this.#db
      .prepare(
        `UPDATE hub_tool_calls SET
          source_fact_id = ?,
          fact_hash = ?,
          parent_tool_call_id = COALESCE(parent_tool_call_id, ?),
          tool_name = ?,
          status = ?,
          ended_at = COALESCE(ended_at, ?),
          duration_ms = COALESCE(duration_ms, ?),
          input_entry_id = ?,
          output_entry_id = ?,
          completeness = ?
         WHERE session_id = ? AND tool_call_id = ?`,
      )
      .run(
        factId,
        contentSha256,
        toolCall.parentToolCallId ?? null,
        toolCall.toolName,
        toolCall.status,
        toolCall.endedAt ?? null,
        toolCall.durationMs ?? null,
        nextInputEntryId ?? null,
        nextOutputEntryId ?? null,
        toolCall.completeness,
        toolCall.sessionId,
        toolCall.toolCallId,
      );
    return undefined;
  }

  #applyTranscriptEntryFactInTx(options: {
    readonly factId: string;
    readonly contentSha256: string;
    readonly entry: TranscriptRecord;
    readonly receivedAt: string;
  }): HubConflictedFactItem | undefined {
    const { factId, contentSha256, entry, receivedAt } = options;

    const existingRaw = this.#db
      .prepare(
        "SELECT source_fact_id, fact_hash FROM hub_transcript_entries WHERE entry_id = ?",
      )
      .get(entry.entryId);
    if (existingRaw !== undefined) {
      const row = asPlainRow(existingRaw);
      return this.#makeConflict({
        factId,
        factType: "transcript_entry",
        reason: "OBJECT_INVARIANT_CONFLICT",
        existingFactId: optStr(row, "source_fact_id"),
        existingContentSha256: reqStr(row, "fact_hash"),
        incomingContentSha256: contentSha256,
        message: `Transcript entry '${entry.entryId}' already exists under a different factId.`,
      });
    }

    const existingSeqRaw = this.#db
      .prepare(
        "SELECT source_fact_id, fact_hash FROM hub_transcript_entries WHERE session_id = ? AND sequence = ?",
      )
      .get(entry.sessionId, entry.sequence);
    if (existingSeqRaw !== undefined) {
      const seqRow = asPlainRow(existingSeqRaw);
      return this.#makeConflict({
        factId,
        factType: "transcript_entry",
        reason: "OBJECT_INVARIANT_CONFLICT",
        existingFactId: optStr(seqRow, "source_fact_id"),
        existingContentSha256: reqStr(seqRow, "fact_hash"),
        incomingContentSha256: contentSha256,
        message: `Session '${entry.sessionId}' transcript sequence ${String(entry.sequence)} already exists.`,
      });
    }

    let effectiveBlobHash: string | undefined;
    let hasContentText = false;
    if (entry.contentBlobHash !== undefined) {
      if (entry.contentText !== undefined) {
        const textBytes = Buffer.from(entry.contentText, "utf8");
        effectiveBlobHash =
          sha256Bytes(textBytes) === entry.contentBlobHash.toLowerCase()
            ? entry.contentBlobHash
            : this.#ensureInternalTextBlobInTx(entry.contentText, receivedAt);
        hasContentText = true;
      } else {
        effectiveBlobHash = entry.contentBlobHash;
        if (entry.kind !== "attachment") {
          hasContentText = true;
        }
      }
    } else if (entry.contentText !== undefined) {
      effectiveBlobHash = this.#ensureInternalTextBlobInTx(
        entry.contentText,
        receivedAt,
      );
      hasContentText = true;
    }

    if (entry.attachment !== undefined) {
      if (entry.attachment.delivery === "inline_bytes") {
        const attRaw = this.#db
          .prepare(
            "SELECT blob_hash FROM hub_attachments WHERE attachment_id = ?",
          )
          .get(entry.attachment.attachmentId);
        const attBlobHash =
          attRaw !== undefined
            ? optStr(asPlainRow(attRaw), "blob_hash")
            : undefined;
        if (
          entry.kind === "attachment" &&
          entry.contentText === undefined &&
          entry.contentBlobHash !== undefined &&
          entry.contentBlobHash !== attBlobHash &&
          entry.contentBlobHash.toLowerCase() !==
            entry.attachment.sha256?.toLowerCase()
        ) {
          hasContentText = true;
        }
      } else if (
        entry.kind === "attachment" &&
        entry.contentText === undefined &&
        entry.contentBlobHash !== undefined &&
        entry.contentBlobHash.toLowerCase() !==
          entry.attachment.sha256?.toLowerCase()
      ) {
        hasContentText = true;
      }
    }

    const extraFields = extractUnknownExtraFields(entry);

    this.#db
      .prepare(
        `INSERT INTO hub_transcript_entries (
          entry_id, source_fact_id, fact_hash, session_id, sequence, turn_id, observed_at,
          source, harness, harness_version, kind, native_type, native_item_id,
          tool_call_id, parent_tool_call_id, role, content_blob_hash,
          effective_blob_hash, replaces_entry_ids_json, byte_length,
          completeness, omitted_bytes, summary, attachment_id, attachment_json,
          native_payload_json, extra_json, has_content_text
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.entryId,
        factId,
        contentSha256,
        entry.sessionId,
        entry.sequence,
        entry.turnId ?? null,
        entry.observedAt,
        entry.source,
        entry.harness ?? null,
        entry.harnessVersion ?? null,
        entry.kind,
        entry.nativeType ?? null,
        entry.nativeItemId ?? null,
        entry.toolCallId ?? null,
        entry.parentToolCallId ?? null,
        entry.role,
        entry.contentBlobHash ?? null,
        effectiveBlobHash ?? null,
        entry.replacesEquivalentEntryIds !== undefined
          ? JSON.stringify(entry.replacesEquivalentEntryIds)
          : null,
        entry.byteLength,
        entry.completeness,
        entry.omittedBytes ?? null,
        entry.summary ?? null,
        entry.attachment?.attachmentId ?? null,
        entry.attachment !== undefined
          ? JSON.stringify(entry.attachment)
          : null,
        entry.nativePayload !== undefined
          ? JSON.stringify(entry.nativePayload)
          : null,
        extraFields !== undefined ? JSON.stringify(extraFields) : null,
        hasContentText ? 1 : 0,
      );
    return undefined;
  }

  #applyMilestoneFactInTx(options: {
    readonly factId: string;
    readonly contentSha256: string;
    readonly milestone: MilestoneEvent;
  }): HubConflictedFactItem | undefined {
    const { factId, contentSha256, milestone } = options;
    const existingRaw = this.#db
      .prepare(
        "SELECT source_fact_id, fact_hash FROM hub_milestones WHERE milestone_id = ?",
      )
      .get(milestone.milestoneId);
    if (existingRaw !== undefined) {
      const row = asPlainRow(existingRaw);
      return this.#makeConflict({
        factId,
        factType: "milestone",
        reason: "OBJECT_INVARIANT_CONFLICT",
        existingFactId: optStr(row, "source_fact_id"),
        existingContentSha256: reqStr(row, "fact_hash"),
        incomingContentSha256: contentSha256,
        message: `Milestone '${milestone.milestoneId}' already exists under a different factId.`,
      });
    }

    const existingSeqRaw = this.#db
      .prepare(
        "SELECT source_fact_id, fact_hash FROM hub_milestones WHERE session_id = ? AND sequence = ?",
      )
      .get(milestone.sessionId, milestone.sequence);
    if (existingSeqRaw !== undefined) {
      const row = asPlainRow(existingSeqRaw);
      return this.#makeConflict({
        factId,
        factType: "milestone",
        reason: "OBJECT_INVARIANT_CONFLICT",
        existingFactId: optStr(row, "source_fact_id"),
        existingContentSha256: reqStr(row, "fact_hash"),
        incomingContentSha256: contentSha256,
        message: `Session '${milestone.sessionId}' milestone sequence ${String(milestone.sequence)} already exists.`,
      });
    }

    this.#db
      .prepare(
        `INSERT INTO hub_milestones (
          milestone_id, source_fact_id, fact_hash, session_id, sequence, turn_id, kind,
          observed_at, summary, byte_length, duration_ms, completeness,
          turn_status, tool_call_id, tool_name, error_code
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        milestone.milestoneId,
        factId,
        contentSha256,
        milestone.sessionId,
        milestone.sequence,
        milestone.turnId ?? null,
        milestone.kind,
        milestone.observedAt,
        milestone.summary,
        milestone.byteLength ?? null,
        milestone.durationMs ?? null,
        milestone.completeness ?? null,
        milestone.turnStatus ?? null,
        milestone.toolCallId ?? null,
        milestone.toolName ?? null,
        milestone.errorCode ?? null,
      );
    return undefined;
  }

  #applyUsageLedgerFactInTx(options: {
    readonly factId: string;
    readonly contentSha256: string;
    readonly entry: UsageLedgerEntry;
  }): HubConflictedFactItem | undefined {
    const { factId, contentSha256, entry } = options;
    const existingRaw = this.#db
      .prepare(
        "SELECT source_fact_id, fact_hash FROM hub_usage_ledger WHERE ledger_id = ?",
      )
      .get(entry.ledgerId);
    if (existingRaw !== undefined) {
      const row = asPlainRow(existingRaw);
      return this.#makeConflict({
        factId,
        factType: "usage_ledger",
        reason: "OBJECT_INVARIANT_CONFLICT",
        existingFactId: optStr(row, "source_fact_id"),
        existingContentSha256: reqStr(row, "fact_hash"),
        incomingContentSha256: contentSha256,
        message: `Usage ledger entry '${entry.ledgerId}' already exists under a different factId.`,
      });
    }

    this.#db
      .prepare(
        `INSERT INTO hub_usage_ledger (
          ledger_id, source_fact_id, fact_hash, node_id, session_id, turn_id, harness,
          harness_version, provider, model, native_step_id, observed_at,
          observed_at_ms, tokens_json, usage_incomplete, cost_json,
          quota_snapshot_id, native_usage_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.ledgerId,
        factId,
        contentSha256,
        entry.nodeId,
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
    return undefined;
  }

  getDiagnostics(): HubDiagnostics {
    const dbBytes =
      safeStatSize(this.#dbPath) + safeStatSize(`${this.#dbPath}-wal`);
    const blobStats = asPlainRow(
      this.#db
        .prepare(
          `SELECT
            COALESCE(SUM(raw_byte_length), 0) AS raw_bytes,
            COALESCE(SUM(stored_byte_length), 0) AS compressed_bytes
           FROM hub_blobs`,
        )
        .get(),
    );
    const attStats = asPlainRow(
      this.#db
        .prepare(
          `SELECT COALESCE(SUM(byte_length), 0) AS att_bytes
           FROM hub_attachments
           WHERE delivery = 'inline_bytes'`,
        )
        .get(),
    );
    const sessionsCount = reqNum(
      asPlainRow(
        this.#db.prepare("SELECT COUNT(*) AS cnt FROM hub_sessions").get(),
      ),
      "cnt",
    );
    const turnsCount = reqNum(
      asPlainRow(
        this.#db.prepare("SELECT COUNT(*) AS cnt FROM hub_turns").get(),
      ),
      "cnt",
    );
    const transcriptEntriesCount = reqNum(
      asPlainRow(
        this.#db
          .prepare("SELECT COUNT(*) AS cnt FROM hub_transcript_entries")
          .get(),
      ),
      "cnt",
    );
    const transcriptGapsCount = reqNum(
      asPlainRow(
        this.#db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM hub_transcript_entries
             WHERE kind = 'gap' OR role = 'gap' OR completeness = 'missing_gap'`,
          )
          .get(),
      ),
      "cnt",
    );
    const usageLedgerCount = reqNum(
      asPlainRow(
        this.#db.prepare("SELECT COUNT(*) AS cnt FROM hub_usage_ledger").get(),
      ),
      "cnt",
    );

    const nodeRows = this.#db
      .prepare("SELECT * FROM hub_nodes ORDER BY node_id ASC")
      .all()
      .map(asPlainRow);

    const nodes: HubNodeDiagnosticsSnapshot[] = nodeRows.map((row) => {
      const diagnosticsObservedAt = optStr(row, "diagnostics_observed_at");
      const catalogObservedAt = optStr(row, "catalog_observed_at");
      const diagnostics = parseJsonWithSchema(
        optStr(row, "diagnostics_json"),
        daemonDiagnosticsSchema,
      );
      return {
        nodeId: reqStr(row, "node_id"),
        lastHeartbeatAt: reqStr(row, "last_heartbeat_at"),
        ...(diagnosticsObservedAt !== undefined
          ? { diagnosticsObservedAt }
          : {}),
        ...(catalogObservedAt !== undefined ? { catalogObservedAt } : {}),
        ...(diagnostics !== undefined ? { diagnostics } : {}),
      };
    });

    return {
      observedAt: nowIso(),
      storage: {
        dbBytes,
        blobBytes: reqNum(blobStats, "raw_bytes"),
        compressedBlobBytes: reqNum(blobStats, "compressed_bytes"),
        attachmentBytes: reqNum(attStats, "att_bytes"),
        sessionsCount,
        turnsCount,
        transcriptEntriesCount,
        transcriptGapsCount,
        usageLedgerCount,
      },
      nodes,
    };
  }

  getNodeDetail(nodeId: string): HubNodeDetailResponse | undefined {
    const nodeRaw = this.#db
      .prepare("SELECT * FROM hub_nodes WHERE node_id = ?")
      .get(nodeId);
    const sessionRows = this.#db
      .prepare(
        "SELECT * FROM hub_sessions WHERE node_id = ? ORDER BY created_at DESC, session_id ASC",
      )
      .all(nodeId)
      .map(asPlainRow);

    if (nodeRaw === undefined && sessionRows.length === 0) {
      return undefined;
    }

    const nodeRow = nodeRaw !== undefined ? asPlainRow(nodeRaw) : undefined;
    const diagnosticsObservedAt =
      nodeRow !== undefined
        ? optStr(nodeRow, "diagnostics_observed_at")
        : undefined;
    const catalogObservedAt =
      nodeRow !== undefined
        ? optStr(nodeRow, "catalog_observed_at")
        : undefined;
    const diagnostics: DaemonDiagnostics | undefined =
      nodeRow !== undefined
        ? parseJsonWithSchema(
            optStr(nodeRow, "diagnostics_json"),
            daemonDiagnosticsSchema,
          )
        : undefined;
    const catalog: RawCatalog | undefined =
      nodeRow !== undefined
        ? parseJsonWithSchema(optStr(nodeRow, "catalog_json"), rawCatalogSchema)
        : undefined;

    const harnesses = mergeNodeHarnesses(
      catalog?.harnesses ?? [],
      diagnostics?.harnesses ?? [],
    );
    const sessions = sessionRows
      .map((row) => this.#projectSession(row))
      .toSorted(compareSessionsDesc);
    const quotaSnapshots = this.#getLatestQuotaSnapshotsForNode(nodeId);
    const lastHeartbeatAt =
      nodeRow !== undefined
        ? reqStr(nodeRow, "last_heartbeat_at")
        : (sessions[0]?.updatedAt ?? nowIso());

    return {
      nodeId,
      lastHeartbeatAt,
      ...(diagnosticsObservedAt !== undefined ? { diagnosticsObservedAt } : {}),
      ...(catalogObservedAt !== undefined ? { catalogObservedAt } : {}),
      ...(diagnostics !== undefined ? { diagnostics } : {}),
      ...(catalog !== undefined ? { catalog } : {}),
      harnesses,
      quotaSnapshots,
      sessions,
      sessionsCount: sessions.length,
    };
  }

  /**
   * Returns a compact Hub session overview with `latestTurn` summary,
   * `turnsCount`, `nodeLastHeartbeatAt`, and aggregate record/gap counts without
   * materializing historical turn, tool, milestone, ledger, or transcript arrays.
   */
  getSessionDetail(sessionId: string): HubSessionDetailResponse | undefined {
    const rawSession = this.#db
      .prepare("SELECT * FROM hub_sessions WHERE session_id = ?")
      .get(sessionId);
    if (rawSession === undefined) {
      return undefined;
    }
    const sessionRow = asPlainRow(rawSession);
    const turnsCount = reqNum(
      asPlainRow(
        this.#db
          .prepare("SELECT COUNT(*) AS cnt FROM hub_turns WHERE session_id = ?")
          .get(sessionId),
      ),
      "cnt",
    );
    const rawLatestTurn = this.#db
      .prepare(
        `SELECT
          t.turn_id,
          t.session_id,
          t.turn_seq,
          t.status,
          t.daemon_version,
          t.reply_delivery_status,
          t.reply_delivery_detail,
          t.requested_target_json,
          t.effort_selection,
          t.observed_harness_version,
          t.observed_provider,
          t.observed_model,
          t.observed_effort,
          t.observed_native_session_id,
          t.target_divergence_json,
          t.error_json,
          t.has_transcript_gap,
          t.observation_gaps_json,
          t.dispatch_origin_json,
          t.started_at,
          t.ended_at,
          COALESCE(pb.raw_byte_length, 0) AS prompt_byte_length,
          COALESCE(rb.raw_byte_length, 0) AS result_byte_length
         FROM hub_turns t
         LEFT JOIN hub_blobs pb ON pb.blob_hash = t.prompt_blob_hash
         LEFT JOIN hub_blobs rb ON rb.blob_hash = t.result_blob_hash
         WHERE t.session_id = ?
         ORDER BY t.turn_seq DESC
         LIMIT 1`,
      )
      .get(sessionId);
    const latestTurn =
      rawLatestTurn !== undefined
        ? this.#projectTurnSummaryRow(asPlainRow(rawLatestTurn))
        : undefined;
    const session = this.#projectSession(sessionRow, {
      turnsCount,
      latestTurn,
    });
    const nodeLastHeartbeatAt = this.#readNodeLastHeartbeatAt(session.nodeId);
    const counts = this.#readRecordCounts({ sessionId });

    return {
      session,
      ...(nodeLastHeartbeatAt !== undefined ? { nodeLastHeartbeatAt } : {}),
      ...(latestTurn !== undefined ? { latestTurn } : {}),
      turnsCount,
      ...counts,
    };
  }

  /**
   * Lists append-only `session_state` and `worktree_reclamation` archive facts
   * for `sessionId` ordered by `(observedAtMs ASC, factId ASC)`. Returns
   * `undefined` only when neither `hub_sessions` nor `hub_session_events` has
   * any record for the session.
   */
  listSessionHistory(
    sessionId: string,
    query: PaginationQuery = {},
  ): HubSessionHistoryPageResponse | undefined {
    const hasSession = this.#db
      .prepare("SELECT 1 FROM hub_sessions WHERE session_id = ?")
      .get(sessionId);
    const hasEvent = this.#db
      .prepare("SELECT 1 FROM hub_session_events WHERE session_id = ? LIMIT 1")
      .get(sessionId);
    if (hasSession === undefined && hasEvent === undefined) {
      return undefined;
    }

    const cursorKey =
      query.cursor !== undefined
        ? decodeCursor(query.cursor, sessionHistoryCursorSchema)
        : undefined;
    if (cursorKey !== undefined && cursorKey.scopeId !== sessionId) {
      throw new InvalidCursorError("Cursor does not belong to this session.");
    }

    const limit = query.limit ?? DEFAULT_PAGE_LIMIT;
    const rows =
      cursorKey !== undefined
        ? this.#db
            .prepare(
              `SELECT fact_id, fact_type, node_id, observed_at, observed_at_ms, content_sha256, subject_json, payload_json
               FROM hub_session_events
               WHERE session_id = ?
                 AND (observed_at_ms > ? OR (observed_at_ms = ? AND fact_id > ?))
               ORDER BY observed_at_ms ASC, fact_id ASC
               LIMIT ?`,
            )
            .all(
              sessionId,
              cursorKey.observedAtMs,
              cursorKey.observedAtMs,
              cursorKey.factId,
              limit + 1,
            )
            .map(asPlainRow)
        : this.#db
            .prepare(
              `SELECT fact_id, fact_type, node_id, observed_at, observed_at_ms, content_sha256, subject_json, payload_json
               FROM hub_session_events
               WHERE session_id = ?
               ORDER BY observed_at_ms ASC, fact_id ASC
               LIMIT ?`,
            )
            .all(sessionId, limit + 1)
            .map(asPlainRow);

    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const items: HubSessionHistoryItem[] = pageRows.map((row) =>
      hubSessionHistoryItemSchema.parse({
        factId: reqStr(row, "fact_id"),
        factType: reqStr(row, "fact_type"),
        nodeId: reqStr(row, "node_id"),
        observedAt: reqStr(row, "observed_at"),
        contentSha256: reqStr(row, "content_sha256"),
        subject: JSON.parse(reqStr(row, "subject_json")),
        payload: JSON.parse(reqStr(row, "payload_json")),
      }),
    );

    const lastRow = pageRows.at(-1);
    const nextCursor =
      hasMore && lastRow !== undefined
        ? encodeCursor({
            kind: "session_history",
            scopeId: sessionId,
            observedAtMs: reqNum(lastRow, "observed_at_ms"),
            factId: reqStr(lastRow, "fact_id"),
          })
        : undefined;

    return {
      sessionId,
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  /**
   * Lists child sessions and turns dispatched by `parentSessionId` ordered by
   * `(observedAtMs ASC, childSessionId ASC, childTurnId ASC)`. Returns
   * `undefined` only when neither `hub_sessions` nor `hub_dispatch_origins`
   * contains `parentSessionId`.
   */
  listSessionDispatched(
    sessionId: string,
    query: PaginationQuery = {},
  ): HubDispatchedPageResponse | undefined {
    return this.#listDispatched("session", sessionId, query);
  }

  /**
   * Lists child sessions and turns dispatched by `parentTurnId` ordered by
   * `(observedAtMs ASC, childSessionId ASC, childTurnId ASC)`. Returns
   * `undefined` only when neither `hub_turns` nor `hub_dispatch_origins`
   * contains `parentTurnId`.
   */
  listTurnDispatched(
    turnId: string,
    query: PaginationQuery = {},
  ): HubDispatchedPageResponse | undefined {
    return this.#listDispatched("turn", turnId, query);
  }

  #listDispatched(
    scope: "session" | "turn",
    scopeId: string,
    query: PaginationQuery = {},
  ): HubDispatchedPageResponse | undefined {
    const hasParent =
      scope === "session"
        ? this.#db
            .prepare("SELECT 1 FROM hub_sessions WHERE session_id = ?")
            .get(scopeId)
        : this.#db
            .prepare("SELECT 1 FROM hub_turns WHERE turn_id = ?")
            .get(scopeId);
    const hasIndexEntry =
      scope === "session"
        ? this.#db
            .prepare(
              "SELECT 1 FROM hub_dispatch_origins WHERE parent_session_id = ? LIMIT 1",
            )
            .get(scopeId)
        : this.#db
            .prepare(
              "SELECT 1 FROM hub_dispatch_origins WHERE parent_turn_id = ? LIMIT 1",
            )
            .get(scopeId);
    if (hasParent === undefined && hasIndexEntry === undefined) {
      return undefined;
    }

    const cursorKey =
      query.cursor !== undefined
        ? decodeCursor(query.cursor, dispatchedCursorSchema)
        : undefined;
    if (
      cursorKey !== undefined &&
      (cursorKey.scope !== scope || cursorKey.scopeId !== scopeId)
    ) {
      throw new InvalidCursorError(
        `Cursor does not belong to this ${scope} dispatched listing.`,
      );
    }

    const limit = query.limit ?? DEFAULT_PAGE_LIMIT;
    const parentColumn =
      scope === "session" ? "parent_session_id" : "parent_turn_id";
    const rows =
      cursorKey !== undefined
        ? this.#db
            .prepare(
              `SELECT
                 d.child_session_id,
                 d.child_turn_id,
                 d.parent_session_id,
                 d.parent_turn_id,
                 d.node_id,
                 d.observed_at,
                 d.observed_at_ms,
                 d.source_fact_id,
                 CASE
                   WHEN d.child_turn_id = '' THEN EXISTS (
                     SELECT 1 FROM hub_sessions s WHERE s.session_id = d.child_session_id
                   )
                   ELSE EXISTS (
                     SELECT 1 FROM hub_turns t WHERE t.turn_id = d.child_turn_id
                   )
                 END AS child_archived
               FROM hub_dispatch_origins d
               WHERE d.${parentColumn} = ?
                 AND (
                   d.observed_at_ms > ?
                   OR (d.observed_at_ms = ? AND d.child_session_id > ?)
                   OR (d.observed_at_ms = ? AND d.child_session_id = ? AND d.child_turn_id > ?)
                 )
               ORDER BY d.observed_at_ms ASC, d.child_session_id ASC, d.child_turn_id ASC
               LIMIT ?`,
            )
            .all(
              scopeId,
              cursorKey.observedAtMs,
              cursorKey.observedAtMs,
              cursorKey.childSessionId,
              cursorKey.observedAtMs,
              cursorKey.childSessionId,
              cursorKey.childTurnId,
              limit + 1,
            )
            .map(asPlainRow)
        : this.#db
            .prepare(
              `SELECT
                 d.child_session_id,
                 d.child_turn_id,
                 d.parent_session_id,
                 d.parent_turn_id,
                 d.node_id,
                 d.observed_at,
                 d.observed_at_ms,
                 d.source_fact_id,
                 CASE
                   WHEN d.child_turn_id = '' THEN EXISTS (
                     SELECT 1 FROM hub_sessions s WHERE s.session_id = d.child_session_id
                   )
                   ELSE EXISTS (
                     SELECT 1 FROM hub_turns t WHERE t.turn_id = d.child_turn_id
                   )
                 END AS child_archived
               FROM hub_dispatch_origins d
               WHERE d.${parentColumn} = ?
               ORDER BY d.observed_at_ms ASC, d.child_session_id ASC, d.child_turn_id ASC
               LIMIT ?`,
            )
            .all(scopeId, limit + 1)
            .map(asPlainRow);

    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const items: HubDispatchedItem[] = pageRows.map((row) => {
      const childTurnId = reqStr(row, "child_turn_id");
      const parentTurnId = optStr(row, "parent_turn_id");
      return {
        childSessionId: reqStr(row, "child_session_id"),
        ...(childTurnId.length > 0 ? { childTurnId } : {}),
        parentSessionId: reqStr(row, "parent_session_id"),
        ...(parentTurnId !== undefined ? { parentTurnId } : {}),
        nodeId: reqStr(row, "node_id"),
        observedAt: reqStr(row, "observed_at"),
        sourceFactId: reqStr(row, "source_fact_id"),
        childArchived: reqBool(row, "child_archived"),
      };
    });

    const lastRow = pageRows.at(-1);
    const nextCursor =
      hasMore && lastRow !== undefined
        ? encodeCursor({
            kind: "dispatched",
            scope,
            scopeId,
            observedAtMs: reqNum(lastRow, "observed_at_ms"),
            childSessionId: reqStr(lastRow, "child_session_id"),
            childTurnId: reqStr(lastRow, "child_turn_id"),
          })
        : undefined;

    return {
      scope,
      scopeId,
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  /**
   * Returns a single archived turn with static `sessionContext` (excluding
   * `summaryStatus`/`latestTurnId`/`latestTurnStatus`), `nodeLastHeartbeatAt`,
   * and per-turn aggregate counts.
   */
  getTurnDetail(turnId: string): HubTurnDetailResponse | undefined {
    const rawTurn = this.#db
      .prepare("SELECT * FROM hub_turns WHERE turn_id = ?")
      .get(turnId);
    if (rawTurn === undefined) {
      return undefined;
    }
    const turn = this.#projectTurn(asPlainRow(rawTurn));
    const rawSession = this.#db
      .prepare("SELECT * FROM hub_sessions WHERE session_id = ?")
      .get(turn.sessionId);
    if (rawSession === undefined) {
      return undefined;
    }
    const sessionContext = this.#projectTurnSessionContext(
      asPlainRow(rawSession),
    );
    const nodeLastHeartbeatAt = this.#readNodeLastHeartbeatAt(
      sessionContext.nodeId,
    );
    const counts = this.#readRecordCounts({
      sessionId: sessionContext.sessionId,
      turnId,
    });

    return {
      sessionContext,
      ...(nodeLastHeartbeatAt !== undefined ? { nodeLastHeartbeatAt } : {}),
      turn,
      ...counts,
    };
  }

  /** Lists sparse usage ledger entries for a session in `(observed_at_ms ASC, ledger_id ASC)` order using native SQL keyset pagination. */
  listSessionLedger(
    sessionId: string,
    query: PaginationQuery,
  ): LedgerPageResponse | undefined {
    const rawSession = this.#db
      .prepare("SELECT session_id FROM hub_sessions WHERE session_id = ?")
      .get(sessionId);
    if (rawSession === undefined) {
      return undefined;
    }
    return this.#queryLedgerPage({
      scope: "session",
      scopeId: sessionId,
      sessionId,
      turnId: undefined,
      query,
    });
  }

  /** Lists sparse usage ledger entries for a single turn in `(observed_at_ms ASC, ledger_id ASC)` order using native SQL keyset pagination. */
  listTurnLedger(
    turnId: string,
    query: PaginationQuery,
  ): LedgerPageResponse | undefined {
    const rawTurn = this.#db
      .prepare("SELECT session_id FROM hub_turns WHERE turn_id = ?")
      .get(turnId);
    if (rawTurn === undefined) {
      return undefined;
    }
    const sessionId = reqStr(asPlainRow(rawTurn), "session_id");
    const rawSession = this.#db
      .prepare("SELECT session_id FROM hub_sessions WHERE session_id = ?")
      .get(sessionId);
    if (rawSession === undefined) {
      return undefined;
    }
    return this.#queryLedgerPage({
      scope: "turn",
      scopeId: turnId,
      sessionId,
      turnId,
      query,
    });
  }

  #queryLedgerPage(options: {
    readonly scope: "session" | "turn";
    readonly scopeId: string;
    readonly sessionId: string;
    readonly turnId: string | undefined;
    readonly query: PaginationQuery;
  }): LedgerPageResponse {
    const effectiveLimit = Math.min(
      options.query.limit ?? DEFAULT_PAGE_LIMIT,
      MAX_PAGE_LIMIT,
    );
    const cursorKey =
      options.query.cursor !== undefined
        ? decodeCursor(options.query.cursor, ledgerCursorSchema)
        : undefined;
    if (
      cursorKey !== undefined &&
      (cursorKey.scope !== options.scope ||
        cursorKey.scopeId !== options.scopeId)
    ) {
      throw new InvalidCursorError();
    }

    const clauses: string[] = ["session_id = ?"];
    const params: SQLInputValue[] = [options.sessionId];
    if (options.turnId !== undefined) {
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
        `SELECT * FROM hub_usage_ledger
         WHERE ${clauses.join(" AND ")}
         ORDER BY observed_at_ms ASC, ledger_id ASC
         LIMIT ?`,
      )
      .all(...params)
      .map(asPlainRow);

    const hasMore = rows.length > effectiveLimit;
    const pageRows = hasMore ? rows.slice(0, effectiveLimit) : rows;
    const items = pageRows.map((row) => this.#projectUsageLedger(row));
    const snapshotIds = items
      .map((item) => item.quotaSnapshotId)
      .filter((id): id is string => id !== undefined);
    const quotaSnapshots = this.#getQuotaSnapshotsByIds(snapshotIds);

    let nextCursor: string | undefined;
    if (hasMore && pageRows.length > 0) {
      const lastRow = pageRows.at(-1)!;
      const lastEntry = items.at(-1)!;
      const lastObservedAtMs =
        optNum(lastRow, "observed_at_ms") ?? toEpochMs(lastEntry.observedAt);
      nextCursor = encodeCursor({
        kind: "ledger",
        scope: options.scope,
        scopeId: options.scopeId,
        observedAtMs: lastObservedAtMs,
        ledgerId: lastEntry.ledgerId,
      });
    }

    return {
      sessionId: options.sessionId,
      ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
      items,
      quotaSnapshots,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  getSessionMilestones(
    sessionId: string,
    query: HubMilestonesQuery = {},
  ): HubMilestonesListResponse | undefined {
    const rawSession = this.#db
      .prepare("SELECT session_id FROM hub_sessions WHERE session_id = ?")
      .get(sessionId);
    if (rawSession === undefined) {
      return undefined;
    }
    return this.#queryMilestones({ sessionId, query });
  }

  getTurnMilestones(
    turnId: string,
    query: HubMilestonesQuery = {},
  ): HubMilestonesListResponse | undefined {
    const rawTurn = this.#db
      .prepare("SELECT session_id FROM hub_turns WHERE turn_id = ?")
      .get(turnId);
    if (rawTurn === undefined) {
      return undefined;
    }
    const sessionId = reqStr(asPlainRow(rawTurn), "session_id");
    return this.#queryMilestones({ sessionId, turnId, query });
  }

  #queryMilestones(options: {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly query: HubMilestonesQuery;
  }): HubMilestonesListResponse {
    const { sessionId, turnId, query } = options;
    if (
      query.tail !== undefined &&
      (!Number.isSafeInteger(query.tail) ||
        query.tail < 1 ||
        query.tail > MAX_MILESTONES_TAIL)
    ) {
      throw new RangeError(
        `tail must be an integer between 1 and ${String(MAX_MILESTONES_TAIL)}.`,
      );
    }
    if (
      query.afterSeq !== undefined &&
      (!Number.isSafeInteger(query.afterSeq) ||
        query.afterSeq < 0 ||
        query.afterSeq > MAX_MILESTONE_AFTER_SEQ)
    ) {
      throw new RangeError("afterSeq must be a non-negative safe integer.");
    }

    const conditions = ["session_id = ?"];
    const params: SQLInputValue[] = [sessionId];
    if (turnId !== undefined) {
      conditions.push("turn_id = ?");
      params.push(turnId);
    }
    if (query.afterSeq !== undefined) {
      conditions.push("sequence > ?");
      params.push(query.afterSeq);
    }
    const whereClause = conditions.join(" AND ");
    const baseHeader = {
      sessionId,
      ...(turnId !== undefined ? { turnId } : {}),
    };

    if (query.tail !== undefined || query.afterSeq === undefined) {
      const effectiveTail = query.tail ?? DEFAULT_MILESTONES_TAIL;
      const rows = this.#db
        .prepare(
          `SELECT * FROM hub_milestones WHERE ${whereClause} ORDER BY sequence DESC LIMIT ?`,
        )
        .all(...params, effectiveTail)
        .map((row) => this.#projectMilestone(asPlainRow(row)));
      return {
        ...baseHeader,
        milestones: rows.toReversed(),
        hasMore: false,
      };
    }

    const batchLimit = MAX_PAGE_LIMIT;
    const batchRows = this.#db
      .prepare(
        `SELECT * FROM hub_milestones WHERE ${whereClause} ORDER BY sequence ASC LIMIT ?`,
      )
      .all(...params, batchLimit + 1)
      .map((row) => this.#projectMilestone(asPlainRow(row)));
    const hasMore = batchRows.length > batchLimit;
    const milestones = hasMore ? batchRows.slice(0, batchLimit) : batchRows;
    const lastMilestone = milestones.at(-1);

    return {
      ...baseHeader,
      milestones,
      hasMore,
      ...(hasMore && lastMilestone !== undefined
        ? { nextAfterSeq: lastMilestone.sequence }
        : {}),
    };
  }

  /** Lists tool calls for a session in `(started_at_ms ASC, tool_call_id ASC)` order using native SQL keyset pagination. */
  listSessionToolCalls(
    sessionId: string,
    query: PaginationQuery,
  ): ToolsPageResponse | undefined {
    const rawSession = this.#db
      .prepare("SELECT session_id FROM hub_sessions WHERE session_id = ?")
      .get(sessionId);
    if (rawSession === undefined) {
      return undefined;
    }
    return this.#queryToolCallsPage({
      scope: "session",
      scopeId: sessionId,
      sessionId,
      turnId: undefined,
      query,
    });
  }

  /** Lists tool calls for a single turn in `(started_at_ms ASC, tool_call_id ASC)` order using native SQL keyset pagination. */
  listTurnToolCalls(
    turnId: string,
    query: PaginationQuery,
  ): ToolsPageResponse | undefined {
    const rawTurn = this.#db
      .prepare("SELECT session_id FROM hub_turns WHERE turn_id = ?")
      .get(turnId);
    if (rawTurn === undefined) {
      return undefined;
    }
    const sessionId = reqStr(asPlainRow(rawTurn), "session_id");
    const rawSession = this.#db
      .prepare("SELECT session_id FROM hub_sessions WHERE session_id = ?")
      .get(sessionId);
    if (rawSession === undefined) {
      return undefined;
    }
    return this.#queryToolCallsPage({
      scope: "turn",
      scopeId: turnId,
      sessionId,
      turnId,
      query,
    });
  }

  /** Lists transcript index entries for a session in `sequence ASC` order using native SQL keyset pagination. */
  listSessionTranscript(
    sessionId: string,
    query: PaginationQuery,
  ): TranscriptPageResponse | undefined {
    const rawSession = this.#db
      .prepare("SELECT session_id FROM hub_sessions WHERE session_id = ?")
      .get(sessionId);
    if (rawSession === undefined) {
      return undefined;
    }
    return this.#queryTranscriptPage({
      scope: "session",
      scopeId: sessionId,
      sessionId,
      turnId: undefined,
      query,
    });
  }

  /** Lists transcript index entries for a single turn in `sequence ASC` order using native SQL keyset pagination. */
  listTurnTranscript(
    turnId: string,
    query: PaginationQuery,
  ): TranscriptPageResponse | undefined {
    const rawTurn = this.#db
      .prepare("SELECT session_id FROM hub_turns WHERE turn_id = ?")
      .get(turnId);
    if (rawTurn === undefined) {
      return undefined;
    }
    const sessionId = reqStr(asPlainRow(rawTurn), "session_id");
    const rawSession = this.#db
      .prepare("SELECT session_id FROM hub_sessions WHERE session_id = ?")
      .get(sessionId);
    if (rawSession === undefined) {
      return undefined;
    }
    return this.#queryTranscriptPage({
      scope: "turn",
      scopeId: turnId,
      sessionId,
      turnId,
      query,
    });
  }

  #queryTranscriptPage(options: {
    readonly scope: "session" | "turn";
    readonly scopeId: string;
    readonly sessionId: string;
    readonly turnId: string | undefined;
    readonly query: PaginationQuery;
  }): TranscriptPageResponse {
    const effectiveLimit = Math.min(
      options.query.limit ?? DEFAULT_PAGE_LIMIT,
      MAX_PAGE_LIMIT,
    );
    const cursorKey =
      options.query.cursor !== undefined
        ? decodeCursor(options.query.cursor, transcriptCursorSchema)
        : undefined;
    if (
      cursorKey !== undefined &&
      (cursorKey.scope !== options.scope ||
        cursorKey.scopeId !== options.scopeId)
    ) {
      throw new InvalidCursorError();
    }

    const clauses: string[] = ["session_id = ?"];
    const params: SQLInputValue[] = [options.sessionId];
    if (options.turnId !== undefined) {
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
        `SELECT * FROM hub_transcript_entries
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
        ? encodeCursor({
            kind: "transcript",
            scope: options.scope,
            scopeId: options.scopeId,
            sequence: items.at(-1)!.sequence,
          })
        : undefined;

    return {
      sessionId: options.sessionId,
      ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  /** Resolves one tool call detail within a session by `(sessionId, toolCallId)`. */
  getSessionToolCallDetail(
    sessionId: string,
    toolCallId: string,
  ): HubToolCallLookupOutcome {
    const rawSession = this.#db
      .prepare("SELECT session_id FROM hub_sessions WHERE session_id = ?")
      .get(sessionId);
    if (rawSession === undefined) {
      return { kind: "session_not_found" };
    }
    const rawTool = this.#db
      .prepare(
        "SELECT * FROM hub_tool_calls WHERE session_id = ? AND tool_call_id = ?",
      )
      .get(sessionId, toolCallId);
    if (rawTool === undefined) {
      return { kind: "tool_call_not_found" };
    }
    return {
      kind: "ok",
      detail: this.#hydrateToolCallDetail(asPlainRow(rawTool)),
    };
  }

  /**
   * Resolves one tool call detail within a turn, returning `turn_mismatch` when
   * the tool call exists in the same session under a different turn.
   */
  getTurnToolCallDetail(
    turnId: string,
    toolCallId: string,
  ): HubToolCallLookupOutcome {
    const rawTurn = this.#db
      .prepare("SELECT session_id FROM hub_turns WHERE turn_id = ?")
      .get(turnId);
    if (rawTurn === undefined) {
      return { kind: "turn_not_found" };
    }
    const sessionId = reqStr(asPlainRow(rawTurn), "session_id");
    const rawSession = this.#db
      .prepare("SELECT session_id FROM hub_sessions WHERE session_id = ?")
      .get(sessionId);
    if (rawSession === undefined) {
      return { kind: "turn_not_found" };
    }
    const rawTool = this.#db
      .prepare(
        "SELECT * FROM hub_tool_calls WHERE session_id = ? AND tool_call_id = ?",
      )
      .get(sessionId, toolCallId);
    if (rawTool === undefined) {
      return { kind: "tool_call_not_found" };
    }
    const toolRow = asPlainRow(rawTool);
    const actualTurnId = reqStr(toolRow, "turn_id");
    if (actualTurnId !== turnId) {
      return {
        kind: "turn_mismatch",
        sessionId,
        actualTurnId,
      };
    }
    return {
      kind: "ok",
      detail: this.#hydrateToolCallDetail(toolRow),
    };
  }

  /**
   * Lists archived `tool_call_observation` records for `(sessionId, toolCallId)`
   * in `(observed_at_ms ASC, fact_id ASC)` order using keyset pagination.
   */
  getSessionToolCallHistory(
    sessionId: string,
    query: ToolHistoryQuery,
  ): HubToolCallHistoryLookupOutcome {
    const rawSession = this.#db
      .prepare("SELECT session_id FROM hub_sessions WHERE session_id = ?")
      .get(sessionId);
    if (rawSession === undefined) {
      return { kind: "session_not_found" };
    }
    const rawTool = this.#db
      .prepare(
        "SELECT tool_call_id FROM hub_tool_calls WHERE session_id = ? AND tool_call_id = ?",
      )
      .get(sessionId, query.toolCallId);
    if (rawTool === undefined) {
      return { kind: "tool_call_not_found" };
    }
    return {
      kind: "ok",
      page: this.#queryToolCallHistoryPage({
        scope: "session",
        scopeId: sessionId,
        sessionId,
        turnId: undefined,
        query,
      }),
    };
  }

  /**
   * Lists archived `tool_call_observation` records for a tool call scoped to a
   * turn, returning `turn_mismatch` when it belongs to another turn in the same session.
   */
  getTurnToolCallHistory(
    turnId: string,
    query: ToolHistoryQuery,
  ): HubToolCallHistoryLookupOutcome {
    const rawTurn = this.#db
      .prepare("SELECT session_id FROM hub_turns WHERE turn_id = ?")
      .get(turnId);
    if (rawTurn === undefined) {
      return { kind: "turn_not_found" };
    }
    const sessionId = reqStr(asPlainRow(rawTurn), "session_id");
    const rawSession = this.#db
      .prepare("SELECT session_id FROM hub_sessions WHERE session_id = ?")
      .get(sessionId);
    if (rawSession === undefined) {
      return { kind: "turn_not_found" };
    }
    const rawTool = this.#db
      .prepare(
        "SELECT turn_id FROM hub_tool_calls WHERE session_id = ? AND tool_call_id = ?",
      )
      .get(sessionId, query.toolCallId);
    if (rawTool === undefined) {
      return { kind: "tool_call_not_found" };
    }
    const actualTurnId = reqStr(asPlainRow(rawTool), "turn_id");
    if (actualTurnId !== turnId) {
      return {
        kind: "turn_mismatch",
        sessionId,
        actualTurnId,
      };
    }
    return {
      kind: "ok",
      page: this.#queryToolCallHistoryPage({
        scope: "turn",
        scopeId: turnId,
        sessionId,
        turnId,
        query,
      }),
    };
  }

  #queryToolCallHistoryPage(options: {
    readonly scope: "session" | "turn";
    readonly scopeId: string;
    readonly sessionId: string;
    readonly turnId: string | undefined;
    readonly query: ToolHistoryQuery;
  }): HubToolCallHistoryPageResponse {
    const effectiveLimit = Math.min(
      options.query.limit ?? DEFAULT_PAGE_LIMIT,
      MAX_PAGE_LIMIT,
    );
    const cursorKey =
      options.query.cursor !== undefined
        ? decodeCursor(options.query.cursor, toolHistoryCursorSchema)
        : undefined;
    if (
      cursorKey !== undefined &&
      (cursorKey.scope !== options.scope ||
        cursorKey.scopeId !== options.scopeId ||
        cursorKey.toolCallId !== options.query.toolCallId)
    ) {
      throw new InvalidCursorError();
    }

    const clauses: string[] = ["session_id = ?", "tool_call_id = ?"];
    const params: SQLInputValue[] = [
      options.sessionId,
      options.query.toolCallId,
    ];
    if (cursorKey !== undefined) {
      clauses.push(
        "(observed_at_ms > ? OR (observed_at_ms = ? AND fact_id > ?))",
      );
      params.push(
        cursorKey.observedAtMs,
        cursorKey.observedAtMs,
        cursorKey.factId,
      );
    }
    params.push(effectiveLimit + 1);

    const rows = this.#db
      .prepare(
        `SELECT fact_id, node_id, session_id, turn_id, tool_call_id, status,
                observed_at, observed_at_ms, content_sha256, payload_json, received_at
         FROM hub_tool_call_observations
         WHERE ${clauses.join(" AND ")}
         ORDER BY observed_at_ms ASC, fact_id ASC
         LIMIT ?`,
      )
      .all(...params)
      .map(asPlainRow);

    const hasMore = rows.length > effectiveLimit;
    const pageRows = hasMore ? rows.slice(0, effectiveLimit) : rows;
    const items: HubToolCallHistoryItem[] = pageRows.map((row) => ({
      factId: reqStr(row, "fact_id"),
      nodeId: reqStr(row, "node_id"),
      sessionId: reqStr(row, "session_id"),
      turnId: reqStr(row, "turn_id"),
      toolCallId: reqStr(row, "tool_call_id"),
      status: toolCallStatusSchema.parse(reqStr(row, "status")),
      observedAt: reqStr(row, "observed_at"),
      contentSha256: reqStr(row, "content_sha256"),
      receivedAt: reqStr(row, "received_at"),
      toolCall: toolCallSchema.parse(JSON.parse(reqStr(row, "payload_json"))),
    }));

    const nextCursor =
      hasMore && pageRows.length > 0
        ? encodeCursor({
            kind: "tool_history",
            scope: options.scope,
            scopeId: options.scopeId,
            toolCallId: options.query.toolCallId,
            observedAtMs: reqNum(pageRows.at(-1)!, "observed_at_ms"),
            factId: items.at(-1)!.factId,
          })
        : undefined;

    return {
      sessionId: options.sessionId,
      ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
      toolCallId: options.query.toolCallId,
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  #queryToolCallsPage(options: {
    readonly scope: "session" | "turn";
    readonly scopeId: string;
    readonly sessionId: string;
    readonly turnId: string | undefined;
    readonly query: PaginationQuery;
  }): ToolsPageResponse {
    const effectiveLimit = Math.min(
      options.query.limit ?? DEFAULT_PAGE_LIMIT,
      MAX_PAGE_LIMIT,
    );
    const cursorKey =
      options.query.cursor !== undefined
        ? decodeCursor(options.query.cursor, toolsCursorSchema)
        : undefined;
    if (
      cursorKey !== undefined &&
      (cursorKey.scope !== options.scope ||
        cursorKey.scopeId !== options.scopeId)
    ) {
      throw new InvalidCursorError();
    }

    const clauses: string[] = ["session_id = ?"];
    const params: SQLInputValue[] = [options.sessionId];
    if (options.turnId !== undefined) {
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
        `SELECT * FROM hub_tool_calls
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
      const lastToolCall = projected.at(-1)!;
      const lastStartedAtMs =
        optNum(lastRow, "started_at_ms") ?? toEpochMs(lastToolCall.startedAt);
      nextCursor = encodeCursor({
        kind: "tools",
        scope: options.scope,
        scopeId: options.scopeId,
        startedAtMs: lastStartedAtMs,
        toolCallId: lastToolCall.toolCallId,
      });
    }

    return {
      sessionId: options.sessionId,
      ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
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
          `SELECT parent_tool_call_id, tool_call_id FROM hub_tool_calls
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

  #hydrateToolCallDetail(toolRow: SqlRow): ToolCallDetailResponse {
    const baseToolCall = this.#projectToolCall(toolRow);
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
        `SELECT * FROM hub_transcript_entries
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
        .prepare("SELECT * FROM hub_transcript_entries WHERE entry_id = ?")
        .get(linkedEntryId);
      if (rawEntry !== undefined) {
        const entryRow = asPlainRow(rawEntry);
        candidateRowsById.set(reqStr(entryRow, "entry_id"), entryRow);
      }
    }

    const candidates = [...candidateRowsById.values()].map((row) =>
      this.#hydrateTranscriptRecord(row),
    );
    const observationsCountRaw = this.#db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM hub_tool_call_observations
         WHERE session_id = ? AND tool_call_id = ?`,
      )
      .get(baseToolCall.sessionId, baseToolCall.toolCallId);
    const observationsCount =
      observationsCountRaw !== undefined
        ? reqNum(asPlainRow(observationsCountRaw), "cnt")
        : 0;
    return {
      ...buildToolCallDetail(transcriptToolCall, candidates),
      observationsCount,
    };
  }

  getTranscriptRecord(entryId: string): TranscriptRecord | undefined {
    const raw = this.#db
      .prepare("SELECT * FROM hub_transcript_entries WHERE entry_id = ?")
      .get(entryId);
    if (raw === undefined) {
      return undefined;
    }
    return this.#hydrateTranscriptRecord(asPlainRow(raw));
  }

  getAttachmentContent(attachmentId: string):
    | {
        readonly attachment: TranscriptAttachmentRef;
        readonly bytes?: Uint8Array;
      }
    | undefined {
    const raw = this.#db
      .prepare("SELECT * FROM hub_attachments WHERE attachment_id = ?")
      .get(attachmentId);
    if (raw === undefined) {
      return undefined;
    }
    const row = asPlainRow(raw);
    const attachment = this.#projectAttachmentRow(row);
    const blob = this.#readBlobBytes(optStr(row, "blob_hash"));
    return {
      attachment,
      ...(blob !== undefined ? { bytes: blob.bytes } : {}),
    };
  }

  listNodes(query: HubNodesQuery = {}): HubNodesResponse {
    const whereSql = query.nodeId !== undefined ? "WHERE node_id = ?" : "";
    const params: SQLInputValue[] =
      query.nodeId !== undefined ? [query.nodeId] : [];
    const nodeRows = this.#db
      .prepare(`SELECT * FROM hub_nodes ${whereSql} ORDER BY node_id ASC`)
      .all(...params)
      .map(asPlainRow);

    const summaries: HubNodeSummary[] = nodeRows.map((row) => {
      const nodeId = reqStr(row, "node_id");
      const diagnosticsObservedAt = optStr(row, "diagnostics_observed_at");
      const catalogObservedAt = optStr(row, "catalog_observed_at");
      const diagnostics = parseJsonWithSchema(
        optStr(row, "diagnostics_json"),
        daemonDiagnosticsSchema,
      );
      const catalog = parseJsonWithSchema(
        optStr(row, "catalog_json"),
        rawCatalogSchema,
      );
      const harnesses = mergeNodeHarnesses(
        catalog?.harnesses ?? [],
        diagnostics?.harnesses ?? [],
      );
      const quotaSnapshots = this.#getLatestQuotaSnapshotsForNode(nodeId);
      const sessionsCount = reqNum(
        asPlainRow(
          this.#db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM hub_sessions WHERE node_id = ?",
            )
            .get(nodeId),
        ),
        "cnt",
      );
      const transcriptGapsCount = reqNum(
        asPlainRow(
          this.#db
            .prepare(
              `SELECT COUNT(*) AS cnt
               FROM hub_transcript_entries e
               JOIN hub_sessions s ON s.session_id = e.session_id
               WHERE s.node_id = ? AND (e.kind = 'gap' OR e.role = 'gap' OR e.completeness = 'missing_gap')`,
            )
            .get(nodeId),
        ),
        "cnt",
      );

      return {
        nodeId,
        lastHeartbeatAt: reqStr(row, "last_heartbeat_at"),
        ...(diagnosticsObservedAt !== undefined
          ? { diagnosticsObservedAt }
          : {}),
        ...(catalogObservedAt !== undefined ? { catalogObservedAt } : {}),
        harnesses,
        quotaSnapshots,
        modelsCount: catalog?.models.length ?? 0,
        sessionsCount,
        transcriptGapsCount,
        ...(diagnostics !== undefined
          ? { capacityBlocked: diagnostics.storage.capacityBlocked }
          : {}),
      };
    });

    return paginateSorted({
      items: summaries,
      cursor: query.cursor,
      limit: query.limit,
      cursorSchema: nodesCursorSchema,
      isAfterCursor: (item, cursorKey) =>
        compareStrings(item.nodeId, cursorKey.nodeId) > 0,
      toCursorKey: (item) => ({ kind: "nodes" as const, nodeId: item.nodeId }),
    });
  }

  listModels(query: HubModelsQuery = {}): HubModelsResponse {
    const whereSql =
      query.nodeId !== undefined
        ? "WHERE catalog_json IS NOT NULL AND node_id = ?"
        : "WHERE catalog_json IS NOT NULL";
    const params: SQLInputValue[] =
      query.nodeId !== undefined ? [query.nodeId] : [];
    const nodeRows = this.#db
      .prepare(
        `SELECT node_id, catalog_json FROM hub_nodes ${whereSql} ORDER BY node_id ASC`,
      )
      .all(...params)
      .map(asPlainRow);

    const matched: HubCatalogModelItem[] = [];
    for (const row of nodeRows) {
      const catalog = parseJsonWithSchema(
        optStr(row, "catalog_json"),
        rawCatalogSchema,
      );
      if (catalog === undefined) {
        continue;
      }
      for (const model of catalog.models) {
        if (query.harness !== undefined && model.harness !== query.harness) {
          continue;
        }
        if (query.provider !== undefined && model.provider !== query.provider) {
          continue;
        }
        if (query.model !== undefined && model.model !== query.model) {
          continue;
        }
        matched.push({
          ...model,
          nodeId: catalog.nodeId,
          catalogObservedAt: catalog.observedAt,
        });
      }
    }

    matched.sort(
      (left, right) =>
        compareStrings(left.nodeId, right.nodeId) ||
        compareStrings(left.harness, right.harness) ||
        compareStrings(left.provider ?? "", right.provider ?? "") ||
        compareStrings(left.model, right.model),
    );

    const indexed = matched.map((item, idx) => {
      const prev = idx > 0 ? matched[idx - 1] : undefined;
      const sameKeyAsPrev =
        prev !== undefined &&
        prev.nodeId === item.nodeId &&
        prev.harness === item.harness &&
        (prev.provider ?? "") === (item.provider ?? "") &&
        prev.model === item.model;
      return { item, sameKeyAsPrev };
    });

    type IndexedModel = {
      readonly item: HubCatalogModelItem;
      readonly dupIndex: number;
    };
    const withDupIndex: IndexedModel[] = [];
    let currentDup = 0;
    for (const entry of indexed) {
      currentDup = entry.sameKeyAsPrev ? currentDup + 1 : 0;
      withDupIndex.push({ item: entry.item, dupIndex: currentDup });
    }

    const page = paginateSorted({
      items: withDupIndex,
      cursor: query.cursor,
      limit: query.limit,
      cursorSchema: modelsCursorSchema,
      isAfterCursor: (entry, cursorKey) => {
        const cmp =
          compareStrings(entry.item.nodeId, cursorKey.nodeId) ||
          compareStrings(entry.item.harness, cursorKey.harness) ||
          compareStrings(entry.item.provider ?? "", cursorKey.provider) ||
          compareStrings(entry.item.model, cursorKey.model);
        if (cmp !== 0) {
          return cmp > 0;
        }
        return entry.dupIndex > cursorKey.dupIndex;
      },
      toCursorKey: (entry) => ({
        kind: "models" as const,
        nodeId: entry.item.nodeId,
        harness: entry.item.harness,
        provider: entry.item.provider ?? "",
        model: entry.item.model,
        dupIndex: entry.dupIndex,
      }),
    });

    return {
      items: page.items.map((entry) => entry.item),
      totalCount: page.totalCount,
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    };
  }

  /**
   * Lists archived quota snapshot history in `(observed_at_ms ASC, snapshot_id ASC)`
   * order with optional node, harness, and closed `[from, to]` observation-time
   * filters using SQL keyset pagination. Quota snapshots are advisory history only.
   */
  listQuotas(query: HubQuotasQuery = {}): HubQuotasResponse {
    const effectiveLimit = Math.min(
      query.limit ?? DEFAULT_PAGE_LIMIT,
      MAX_PAGE_LIMIT,
    );
    const cursorKey =
      query.cursor !== undefined
        ? decodeCursor(query.cursor, quotasCursorSchema)
        : undefined;

    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.nodeId !== undefined) {
      clauses.push("node_id = ?");
      params.push(query.nodeId);
    }
    if (query.harness !== undefined) {
      clauses.push("harness = ?");
      params.push(query.harness);
    }
    if (query.from !== undefined) {
      clauses.push("observed_at_ms >= ?");
      params.push(toEpochMs(query.from));
    }
    if (query.to !== undefined) {
      clauses.push("observed_at_ms <= ?");
      params.push(toEpochMs(query.to));
    }
    if (cursorKey !== undefined) {
      clauses.push(
        "(observed_at_ms > ? OR (observed_at_ms = ? AND snapshot_id > ?))",
      );
      params.push(
        cursorKey.observedAtMs,
        cursorKey.observedAtMs,
        cursorKey.snapshotId,
      );
    }
    params.push(effectiveLimit + 1);

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.#db
      .prepare(
        `SELECT * FROM hub_quota_snapshots
         ${whereSql}
         ORDER BY observed_at_ms ASC, snapshot_id ASC
         LIMIT ?`,
      )
      .all(...params)
      .map(asPlainRow);

    const hasMore = rows.length > effectiveLimit;
    const pageRows = hasMore ? rows.slice(0, effectiveLimit) : rows;
    const items = pageRows.map((row) => this.#projectQuotaSnapshotRow(row));

    let nextCursor: string | undefined;
    if (hasMore && pageRows.length > 0) {
      const lastRow = pageRows.at(-1)!;
      const lastSnap = items.at(-1)!;
      const lastObservedAtMs =
        optNum(lastRow, "observed_at_ms") ?? toEpochMs(lastSnap.observedAt);
      nextCursor = encodeCursor({
        kind: "quotas",
        observedAtMs: lastObservedAtMs,
        snapshotId: lastSnap.snapshotId,
      });
    }

    return {
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  listSessions(query: HubSessionsQuery = {}): HubSessionsResponse {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.nodeId !== undefined) {
      clauses.push("node_id = ?");
      params.push(query.nodeId);
    }
    if (query.harness !== undefined) {
      clauses.push("harness = ?");
      params.push(query.harness);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.#db
      .prepare(`SELECT * FROM hub_sessions ${whereSql}`)
      .all(...params)
      .map(asPlainRow);

    const matched: HubSessionListItem[] = [];
    for (const row of rows) {
      const session = this.#projectSession(row);
      if (
        query.summaryStatus !== undefined &&
        session.summaryStatus !== query.summaryStatus
      ) {
        continue;
      }
      if (
        query.model !== undefined &&
        session.executionTarget.model !== query.model &&
        session.observedTarget?.model !== query.model
      ) {
        continue;
      }
      if (query.provider !== undefined) {
        const sessionProvider = session.observedTarget?.provider;
        if (sessionProvider !== undefined) {
          if (sessionProvider !== query.provider) {
            continue;
          }
        } else {
          const turnMatch = this.#db
            .prepare(
              "SELECT 1 FROM hub_turns WHERE session_id = ? AND observed_provider = ? LIMIT 1",
            )
            .get(session.sessionId, query.provider);
          if (turnMatch === undefined) {
            continue;
          }
        }
      }

      const transcriptGapsCount = reqNum(
        asPlainRow(
          this.#db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM hub_transcript_entries
               WHERE session_id = ? AND (kind = 'gap' OR role = 'gap' OR completeness = 'missing_gap')`,
            )
            .get(session.sessionId),
        ),
        "cnt",
      );
      matched.push({
        ...session,
        transcriptGapsCount,
      });
    }

    matched.sort(compareSessionsDesc);

    return paginateSorted({
      items: matched,
      cursor: query.cursor,
      limit: query.limit,
      cursorSchema: sessionsCursorSchema,
      isAfterCursor: (item, cursorKey) => {
        const itemMs = Date.parse(item.createdAt);
        if (
          Number.isFinite(itemMs) &&
          Number.isFinite(cursorKey.createdAtMs) &&
          itemMs !== cursorKey.createdAtMs
        ) {
          return itemMs < cursorKey.createdAtMs;
        }
        const isoCmp = compareStrings(item.createdAt, cursorKey.createdAt);
        if (isoCmp !== 0) {
          return isoCmp < 0;
        }
        return compareStrings(item.sessionId, cursorKey.sessionId) > 0;
      },
      toCursorKey: (item) => ({
        kind: "sessions" as const,
        createdAtMs: Date.parse(item.createdAt),
        createdAt: item.createdAt,
        sessionId: item.sessionId,
      }),
    });
  }

  /**
   * Lists paginated turn summaries for a session in ascending `turn_seq` order.
   * Verifies session existence before validating `cursor`, returning `undefined` when absent.
   */
  listTurns(
    sessionId: string,
    query: PaginationQuery = {},
  ): TurnsPageResponse | undefined {
    const sessionExists = this.#db
      .prepare("SELECT 1 FROM hub_sessions WHERE session_id = ?")
      .get(sessionId);
    if (sessionExists === undefined) {
      return undefined;
    }

    const cursorKey =
      query.cursor !== undefined
        ? decodeCursor(query.cursor, turnsCursorSchema)
        : undefined;
    if (cursorKey !== undefined && cursorKey.scopeId !== sessionId) {
      throw new InvalidCursorError();
    }

    const limit = query.limit ?? DEFAULT_PAGE_LIMIT;
    const params: SQLInputValue[] = [sessionId];
    const cursorClause = cursorKey !== undefined ? " AND t.turn_seq > ?" : "";
    if (cursorKey !== undefined) {
      params.push(cursorKey.turnSeq);
    }
    params.push(limit + 1);

    const rows = this.#db
      .prepare(
        `SELECT
          t.turn_id,
          t.session_id,
          t.turn_seq,
          t.status,
          t.daemon_version,
          t.reply_delivery_status,
          t.reply_delivery_detail,
          t.requested_target_json,
          t.effort_selection,
          t.observed_harness_version,
          t.observed_provider,
          t.observed_model,
          t.observed_effort,
          t.observed_native_session_id,
          t.target_divergence_json,
          t.error_json,
          t.has_transcript_gap,
          t.observation_gaps_json,
          t.dispatch_origin_json,
          t.started_at,
          t.ended_at,
          COALESCE(pb.raw_byte_length, 0) AS prompt_byte_length,
          COALESCE(rb.raw_byte_length, 0) AS result_byte_length
         FROM hub_turns t
         LEFT JOIN hub_blobs pb ON pb.blob_hash = t.prompt_blob_hash
         LEFT JOIN hub_blobs rb ON rb.blob_hash = t.result_blob_hash
         WHERE t.session_id = ?${cursorClause}
         ORDER BY t.turn_seq ASC
         LIMIT ?`,
      )
      .all(...params)
      .map(asPlainRow);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items: TurnSummary[] = pageRows.map((row) =>
      this.#projectTurnSummaryRow(row),
    );

    const last = items.at(-1);
    const nextCursor =
      hasMore && last !== undefined
        ? encodeCursor({
            kind: "turns",
            scope: "session",
            scopeId: sessionId,
            turnSeq: last.turnSeq,
          })
        : undefined;

    return {
      sessionId,
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  /**
   * Lists archived `turn_observation` facts for one turn in ascending
   * `(observed_at_ms, fact_id)` order using strict keyset pagination.
   */
  listTurnHistory(
    turnId: string,
    query: PaginationQuery = {},
  ): HubTurnHistoryPageResponse | undefined {
    const rawTurn = this.#db
      .prepare("SELECT session_id FROM hub_turns WHERE turn_id = ?")
      .get(turnId);
    if (rawTurn === undefined) {
      return undefined;
    }
    const sessionId = reqStr(asPlainRow(rawTurn), "session_id");

    const cursorKey =
      query.cursor !== undefined
        ? decodeCursor(query.cursor, turnHistoryCursorSchema)
        : undefined;
    if (cursorKey !== undefined && cursorKey.scopeId !== turnId) {
      throw new InvalidCursorError();
    }

    const limit = query.limit ?? DEFAULT_PAGE_LIMIT;
    const params: SQLInputValue[] = [turnId];
    const cursorClause =
      cursorKey !== undefined
        ? " AND (observed_at_ms > ? OR (observed_at_ms = ? AND fact_id > ?))"
        : "";
    if (cursorKey !== undefined) {
      params.push(
        cursorKey.observedAtMs,
        cursorKey.observedAtMs,
        cursorKey.factId,
      );
    }
    params.push(limit + 1);

    const rows = this.#db
      .prepare(
        `SELECT fact_id, node_id, observed_at, observed_at_ms, content_sha256,
                turn_seq, status, payload_json
         FROM hub_turn_observations
         WHERE turn_id = ?${cursorClause}
         ORDER BY observed_at_ms ASC, fact_id ASC
         LIMIT ?`,
      )
      .all(...params)
      .map(asPlainRow);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items: HubTurnHistoryItem[] = pageRows.map((row) => {
      const payload = parseJsonWithSchema(
        reqStr(row, "payload_json"),
        turnObservationPayloadSchema,
      )!;
      return {
        factId: reqStr(row, "fact_id"),
        nodeId: reqStr(row, "node_id"),
        observedAt: reqStr(row, "observed_at"),
        contentSha256: reqStr(row, "content_sha256"),
        turnSeq: reqNum(row, "turn_seq"),
        status: turnStatusSchema.parse(reqStr(row, "status")),
        ...(payload.daemonVersion !== undefined
          ? { daemonVersion: payload.daemonVersion }
          : {}),
        replyDeliveryStatus: payload.replyDeliveryStatus,
        ...(payload.replyDeliveryDetail !== undefined
          ? { replyDeliveryDetail: payload.replyDeliveryDetail }
          : {}),
        ...(payload.observedTarget !== undefined
          ? { observedTarget: payload.observedTarget }
          : {}),
        ...(payload.error !== undefined ? { error: payload.error } : {}),
        hasTranscriptGap: payload.hasTranscriptGap,
        ...(payload.observationGaps !== undefined &&
        payload.observationGaps.length > 0
          ? { observationGaps: payload.observationGaps }
          : {}),
        startedAt: payload.startedAt,
        ...(payload.endedAt !== undefined ? { endedAt: payload.endedAt } : {}),
      };
    });

    const lastRow = pageRows.at(-1);
    const nextCursor =
      hasMore && lastRow !== undefined
        ? encodeCursor({
            kind: "turn_history",
            scopeId: turnId,
            observedAtMs: reqNum(lastRow, "observed_at_ms"),
            factId: reqStr(lastRow, "fact_id"),
          })
        : undefined;

    return {
      turnId,
      sessionId,
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  #buildExecutionFactsFilter(query: HubExportExecutionQuery): {
    readonly whereSql: string;
    readonly params: SQLInputValue[];
  } {
    const clauses: string[] = [`fact_type IN (${EXECUTION_FACT_TYPES_SQL})`];
    const params: SQLInputValue[] = [];
    if (query.nodeId !== undefined) {
      clauses.push("node_id = ?");
      params.push(query.nodeId);
    }
    if (query.sessionId !== undefined) {
      clauses.push("json_extract(subject_json, '$.sessionId') = ?");
      params.push(query.sessionId);
    }
    if (query.turnId !== undefined) {
      clauses.push("json_extract(subject_json, '$.turnId') = ?");
      params.push(query.turnId);
    }
    if (query.from !== undefined) {
      clauses.push("observed_at_ms >= ?");
      params.push(toEpochMs(query.from));
    }
    if (query.to !== undefined) {
      clauses.push("observed_at_ms <= ?");
      params.push(toEpochMs(query.to));
    }
    return {
      whereSql: clauses.join(" AND "),
      params,
    };
  }

  /**
   * Lists execution-side archive facts strictly ordered by original
   * `(observed_at_ms ASC, fact_id ASC)`. Never includes `attachment` or
   * non-execution (e.g. `ticket_graph_observation`) facts.
   */
  listExecutionEvents(
    query: HubExecutionWindowQuery = {},
  ): HubExecutionEventsPageResponse {
    const cursorKey =
      query.cursor !== undefined
        ? decodeCursor(query.cursor, executionEventsCursorSchema)
        : undefined;
    const limit = Math.min(query.limit ?? DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT);
    const { whereSql, params } = this.#buildExecutionFactsFilter(query);
    const cursorClause =
      cursorKey !== undefined
        ? " AND (observed_at_ms > ? OR (observed_at_ms = ? AND fact_id > ?))"
        : "";
    if (cursorKey !== undefined) {
      params.push(
        cursorKey.observedAtMs,
        cursorKey.observedAtMs,
        cursorKey.factId,
      );
    }
    params.push(limit + 1);

    const rows = this.#db
      .prepare(
        `SELECT fact_id, fact_type, node_id, observed_at, observed_at_ms,
                received_at, content_sha256, subject_json, payload_json
         FROM hub_facts
         WHERE ${whereSql}${cursorClause}
         ORDER BY observed_at_ms ASC, fact_id ASC
         LIMIT ?`,
      )
      .all(...params)
      .map(asPlainRow);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items: HubExecutionEventItem[] = pageRows.map((row) => {
      const subject = JSON.parse(reqStr(row, "subject_json")) as Record<
        string,
        unknown
      >;
      const payload = JSON.parse(reqStr(row, "payload_json")) as Record<
        string,
        unknown
      >;
      const sessionId =
        typeof subject.sessionId === "string" ? subject.sessionId : undefined;
      const turnId =
        typeof subject.turnId === "string" ? subject.turnId : undefined;
      return {
        factId: reqStr(row, "fact_id"),
        factType: hubExecutionEventFactTypeSchema.parse(
          reqStr(row, "fact_type"),
        ),
        nodeId: reqStr(row, "node_id"),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(turnId !== undefined ? { turnId } : {}),
        observedAt: reqStr(row, "observed_at"),
        receivedAt: reqStr(row, "received_at"),
        contentSha256: reqStr(row, "content_sha256"),
        subject,
        payload,
      };
    });

    const lastRow = pageRows.at(-1);
    const nextCursor =
      hasMore && lastRow !== undefined
        ? encodeCursor({
            kind: "execution_events",
            observedAtMs: reqNum(lastRow, "observed_at_ms"),
            factId: reqStr(lastRow, "fact_id"),
          })
        : undefined;

    return {
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  #buildArchiveTranscriptRecord(options: {
    readonly factId: string;
    readonly nodeId: string;
    readonly entry: TranscriptRecord;
  }): ArchiveExportRecord {
    const { factId, nodeId, entry } = options;
    const extras = sanitizeExtraRecordFields(
      entry,
      KNOWN_ARCHIVE_TRANSCRIPT_EXPORT_KEYS,
    );
    const normalizedAttachment =
      entry.attachment !== undefined
        ? normalizeExportAttachmentRef(entry.attachment)
        : undefined;

    return {
      ...extras,
      schemaVersion: 2,
      recordType: "transcript_entry",
      factId,
      nodeId,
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
      ...(entry.nativeType !== undefined
        ? { nativeType: entry.nativeType }
        : {}),
      ...(entry.nativeItemId !== undefined
        ? { nativeItemId: entry.nativeItemId }
        : {}),
      ...(entry.toolCallId !== undefined
        ? { toolCallId: entry.toolCallId }
        : {}),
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
    };
  }

  #loadRowsByStringColumn(
    tableName: string,
    columnName: string,
    values: readonly string[],
  ): SqlRow[] {
    const uniqueValues = [...new Set(values)];
    if (uniqueValues.length === 0) {
      return [];
    }
    const collected: SqlRow[] = [];
    const chunkSize = 500;
    for (let offset = 0; offset < uniqueValues.length; offset += chunkSize) {
      const chunk = uniqueValues.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.#db
        .prepare(
          `SELECT * FROM ${tableName} WHERE ${columnName} IN (${placeholders})`,
        )
        .all(...chunk)
        .map(asPlainRow);
      collected.push(...rows);
    }
    return collected;
  }

  #resolveQuotaSnapshotFactId(
    snapshotId: string,
    sourceFactId?: string,
  ): string {
    if (sourceFactId !== undefined) {
      return sourceFactId;
    }
    const row = this.#db
      .prepare(
        `SELECT fact_id FROM hub_facts
         WHERE fact_type = 'quota_snapshot'
           AND json_extract(subject_json, '$.snapshotId') = ?
         LIMIT 1`,
      )
      .get(snapshotId);
    if (row !== undefined) {
      return reqStr(asPlainRow(row), "fact_id");
    }
    return snapshotId;
  }

  #toArchiveSessionRecord(session: AgentSession): ArchiveExportRecord {
    return {
      schemaVersion: 2,
      recordType: "session",
      sessionId: session.sessionId,
      nodeId: session.nodeId,
      lifecycle: session.lifecycle,
      summaryStatus: session.summaryStatus,
      executionTarget: session.executionTarget,
      effortSelection: session.effortSelection,
      allowNestedDispatch: session.allowNestedDispatch,
      ...(session.observedTarget !== undefined
        ? { observedTarget: session.observedTarget }
        : {}),
      workspace: session.workspace,
      ...(session.dispatchOrigin !== undefined
        ? { dispatchOrigin: session.dispatchOrigin }
        : {}),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      ...(session.closedAt !== undefined ? { closedAt: session.closedAt } : {}),
    };
  }

  #toArchiveTurnRecord(turn: Turn, nodeId: string): ArchiveExportRecord {
    return {
      schemaVersion: 2,
      recordType: "turn",
      turnId: turn.turnId,
      sessionId: turn.sessionId,
      nodeId,
      turnSeq: turn.turnSeq,
      ...(turn.daemonVersion !== undefined
        ? { daemonVersion: turn.daemonVersion }
        : {}),
      status: turn.status,
      replyDeliveryStatus: turn.replyDeliveryStatus,
      ...(turn.replyDeliveryDetail !== undefined
        ? { replyDeliveryDetail: turn.replyDeliveryDetail }
        : {}),
      requestedTarget: turn.requestedTarget,
      effortSelection: turn.effortSelection,
      // Keep observedTarget strictly from hub_turns without session/catalog backfill.
      ...(turn.observedTarget !== undefined
        ? { observedTarget: turn.observedTarget }
        : {}),
      ...(turn.targetDivergence !== undefined
        ? { targetDivergence: turn.targetDivergence }
        : {}),
      ...(turn.promptText !== undefined ? { promptText: turn.promptText } : {}),
      ...(turn.resultText !== undefined ? { resultText: turn.resultText } : {}),
      ...(turn.error !== undefined ? { error: turn.error } : {}),
      hasTranscriptGap: turn.hasTranscriptGap,
      ...(turn.observationGaps !== undefined
        ? { observationGaps: turn.observationGaps }
        : {}),
      ...(turn.dispatchOrigin !== undefined
        ? { dispatchOrigin: turn.dispatchOrigin }
        : {}),
      startedAt: turn.startedAt,
      ...(turn.endedAt !== undefined ? { endedAt: turn.endedAt } : {}),
    };
  }

  #toArchiveTurnObservationRecord(options: {
    readonly factId: string;
    readonly nodeId: string;
    readonly sessionId: string;
    readonly turnId: string;
    readonly observedAt: string;
    readonly contentSha256: string;
    readonly payload: z.output<typeof turnObservationPayloadSchema>;
  }): ArchiveExportRecord {
    const { payload } = options;
    return {
      schemaVersion: 2,
      recordType: "turn_observation",
      factId: options.factId,
      nodeId: options.nodeId,
      sessionId: options.sessionId,
      turnId: options.turnId,
      observedAt: options.observedAt,
      contentSha256: options.contentSha256,
      turnSeq: payload.turnSeq,
      status: payload.status,
      replyDeliveryStatus: payload.replyDeliveryStatus,
      ...(payload.replyDeliveryDetail !== undefined
        ? { replyDeliveryDetail: payload.replyDeliveryDetail }
        : {}),
      ...(payload.daemonVersion !== undefined
        ? { daemonVersion: payload.daemonVersion }
        : {}),
      ...(payload.observedTarget !== undefined
        ? { observedTarget: payload.observedTarget }
        : {}),
      hasTranscriptGap: payload.hasTranscriptGap,
      ...(payload.observationGaps !== undefined
        ? { observationGaps: payload.observationGaps }
        : {}),
      ...(payload.error !== undefined ? { error: payload.error } : {}),
      startedAt: payload.startedAt,
      ...(payload.endedAt !== undefined ? { endedAt: payload.endedAt } : {}),
    };
  }

  *#iterateReferencedQuotaSnapshots(
    referencedQuotaSnapshotIds: ReadonlySet<string>,
    emittedSnapshotIds: Set<string>,
    emittedFactIds: Set<string>,
  ): Generator<ArchiveExportRecord, void, void> {
    const missingSnapshotIds = [...referencedQuotaSnapshotIds].filter(
      (snapshotId) => !emittedSnapshotIds.has(snapshotId),
    );
    if (missingSnapshotIds.length === 0) {
      return;
    }
    const snapshotRows = this.#loadRowsByStringColumn(
      "hub_quota_snapshots",
      "snapshot_id",
      missingSnapshotIds,
    );
    const snapshotsWithOrder = snapshotRows
      .map((row) => ({
        observedAtMs: reqNum(row, "observed_at_ms"),
        sourceFactId: optStr(row, "source_fact_id"),
        snapshot: this.#projectQuotaSnapshotRow(row),
      }))
      .toSorted(
        (left, right) =>
          left.observedAtMs - right.observedAtMs ||
          compareStrings(left.snapshot.snapshotId, right.snapshot.snapshotId),
      );
    for (const item of snapshotsWithOrder) {
      if (emittedSnapshotIds.has(item.snapshot.snapshotId)) {
        continue;
      }
      const factId = this.#resolveQuotaSnapshotFactId(
        item.snapshot.snapshotId,
        item.sourceFactId,
      );
      if (emittedFactIds.has(factId)) {
        continue;
      }
      emittedSnapshotIds.add(item.snapshot.snapshotId);
      emittedFactIds.add(factId);
      yield {
        schemaVersion: 2,
        recordType: "quota_snapshot",
        factId,
        ...item.snapshot,
      };
    }
  }

  /**
   * Streams v2 multi-record-type `archive.jsonl` records for execution-side
   * facts matching `query`: first deduplicated context records (`session`,
   * `turn`, `tool_call`), then matched facts ordered by original
   * `(observed_at_ms ASC, fact_id ASC)`, then deduplicated `quota_snapshot`
   * records referenced by exported `usage_ledger` entries.
   */
  *iterateExecutionExportRecords(
    query: HubExportExecutionQuery = {},
  ): Generator<ArchiveExportRecord, void, void> {
    const { whereSql, params } = this.#buildExecutionFactsFilter(query);

    const sessionIds = new Set<string>();
    const turnIds = new Set<string>();
    const fallbackNodeBySessionId = new Map<string, string>();
    const toolCallRefs = new Map<
      string,
      { readonly sessionId: string; readonly toolCallId: string }
    >();
    let matchedCount = 0;

    // Pass 1: collect referenced entity identifiers without reading large blobs.
    let scanAfterMs: number | undefined;
    let scanAfterFactId = "";
    while (true) {
      const scanClause =
        scanAfterMs !== undefined
          ? " AND (observed_at_ms > ? OR (observed_at_ms = ? AND fact_id > ?))"
          : "";
      const scanParams: SQLInputValue[] = [...params];
      if (scanAfterMs !== undefined) {
        scanParams.push(scanAfterMs, scanAfterMs, scanAfterFactId);
      }
      scanParams.push(EXPORT_BATCH_SIZE);

      const batchRows = this.#db
        .prepare(
          `SELECT fact_id, fact_type, node_id, observed_at_ms, subject_json,
                  json_extract(payload_json, '$.toolCallId') AS payload_tool_call_id
           FROM hub_facts
           WHERE ${whereSql}${scanClause}
           ORDER BY observed_at_ms ASC, fact_id ASC
           LIMIT ?`,
        )
        .all(...scanParams)
        .map(asPlainRow);

      if (batchRows.length === 0) {
        break;
      }

      for (const row of batchRows) {
        matchedCount += 1;
        scanAfterMs = reqNum(row, "observed_at_ms");
        scanAfterFactId = reqStr(row, "fact_id");
        const nodeId = reqStr(row, "node_id");
        const subject = JSON.parse(reqStr(row, "subject_json")) as Record<
          string,
          unknown
        >;
        if (typeof subject.sessionId === "string") {
          sessionIds.add(subject.sessionId);
          if (!fallbackNodeBySessionId.has(subject.sessionId)) {
            fallbackNodeBySessionId.set(subject.sessionId, nodeId);
          }
          const payloadToolCallId = optStr(row, "payload_tool_call_id");
          const toolCallId =
            typeof subject.toolCallId === "string"
              ? subject.toolCallId
              : payloadToolCallId;
          if (toolCallId !== undefined) {
            toolCallRefs.set(`${subject.sessionId}\0${toolCallId}`, {
              sessionId: subject.sessionId,
              toolCallId,
            });
          }
        }
        if (typeof subject.turnId === "string") {
          turnIds.add(subject.turnId);
        }
      }

      if (batchRows.length < EXPORT_BATCH_SIZE) {
        break;
      }
    }

    if (matchedCount === 0) {
      return;
    }

    const emittedSessionIds = new Set<string>();
    const emittedTurnIds = new Set<string>();
    const emittedToolCallKeys = new Set<string>();
    const emittedFactIds = new Set<string>();
    const emittedEntryIds = new Set<string>();
    const emittedLedgerIds = new Set<string>();
    const emittedSnapshotIds = new Set<string>();
    const referencedQuotaSnapshotIds = new Set<string>();
    const sessionNodeIds = new Map<string, string>();

    // 1a. Context session records.
    const sessionRows = this.#loadRowsByStringColumn(
      "hub_sessions",
      "session_id",
      [...sessionIds],
    );
    const sessions = sessionRows
      .map((row) => this.#projectSession(row))
      .toSorted((left, right) =>
        compareStrings(left.sessionId, right.sessionId),
      );
    for (const session of sessions) {
      if (emittedSessionIds.has(session.sessionId)) {
        continue;
      }
      emittedSessionIds.add(session.sessionId);
      sessionNodeIds.set(session.sessionId, session.nodeId);
      yield this.#toArchiveSessionRecord(session);
    }

    // 1b. Context turn records (observedTarget strictly from hub_turns only).
    const turnRows = this.#loadRowsByStringColumn("hub_turns", "turn_id", [
      ...turnIds,
    ]);
    const turns = turnRows
      .map((row) => this.#projectTurn(row))
      .toSorted(
        (left, right) =>
          compareStrings(left.sessionId, right.sessionId) ||
          left.turnSeq - right.turnSeq ||
          compareStrings(left.turnId, right.turnId),
      );
    for (const turn of turns) {
      if (emittedTurnIds.has(turn.turnId)) {
        continue;
      }
      const turnNodeId =
        sessionNodeIds.get(turn.sessionId) ??
        fallbackNodeBySessionId.get(turn.sessionId);
      if (turnNodeId === undefined) {
        continue;
      }
      emittedTurnIds.add(turn.turnId);
      yield this.#toArchiveTurnRecord(turn, turnNodeId);
    }

    // 1c. Context tool_call records scoped by (sessionId, toolCallId).
    const toolIdsBySession = new Map<string, string[]>();
    for (const ref of toolCallRefs.values()) {
      const list = toolIdsBySession.get(ref.sessionId);
      if (list !== undefined) {
        list.push(ref.toolCallId);
      } else {
        toolIdsBySession.set(ref.sessionId, [ref.toolCallId]);
      }
    }
    const sortedToolSessionIds = [...toolIdsBySession.keys()].toSorted(
      compareStrings,
    );
    for (const sid of sortedToolSessionIds) {
      const requestedIds = [...new Set(toolIdsBySession.get(sid) ?? [])];
      const toolRows: SqlRow[] = [];
      const chunkSize = 500;
      for (let offset = 0; offset < requestedIds.length; offset += chunkSize) {
        const chunk = requestedIds.slice(offset, offset + chunkSize);
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = this.#db
          .prepare(
            `SELECT * FROM hub_tool_calls
             WHERE session_id = ? AND tool_call_id IN (${placeholders})`,
          )
          .all(sid, ...chunk)
          .map(asPlainRow);
        toolRows.push(...rows);
      }
      const childrenByParent = this.#loadChildToolCallIdsByParent(
        sid,
        toolRows.map((row) => reqStr(row, "tool_call_id")),
      );
      const projectedTools = toolRows
        .map((row) => ({
          startedAtMs: reqNum(row, "started_at_ms"),
          toolCall: this.#projectToolCall(row),
        }))
        .toSorted(
          (left, right) =>
            left.startedAtMs - right.startedAtMs ||
            compareStrings(left.toolCall.toolCallId, right.toolCall.toolCallId),
        );
      for (const { toolCall } of projectedTools) {
        const key = `${toolCall.sessionId}\0${toolCall.toolCallId}`;
        if (emittedToolCallKeys.has(key)) {
          continue;
        }
        emittedToolCallKeys.add(key);
        yield {
          schemaVersion: 2,
          recordType: "tool_call",
          ...toolCall,
          childToolCallIds: childrenByParent.get(toolCall.toolCallId) ?? [],
        };
      }
    }

    // Pass 2: stream matched execution facts in observation order.
    let afterMs: number | undefined;
    let afterFactId = "";
    const selectTxByEntryIdStmt = this.#db.prepare(
      "SELECT * FROM hub_transcript_entries WHERE entry_id = ?",
    );
    while (true) {
      const cursorClause =
        afterMs !== undefined
          ? " AND (observed_at_ms > ? OR (observed_at_ms = ? AND fact_id > ?))"
          : "";
      const batchParams: SQLInputValue[] = [...params];
      if (afterMs !== undefined) {
        batchParams.push(afterMs, afterMs, afterFactId);
      }
      batchParams.push(EXPORT_BATCH_SIZE);

      const batchRows = this.#db
        .prepare(
          `SELECT fact_id, fact_type, node_id, observed_at, observed_at_ms,
                  content_sha256, subject_json, payload_json
           FROM hub_facts
           WHERE ${whereSql}${cursorClause}
           ORDER BY observed_at_ms ASC, fact_id ASC
           LIMIT ?`,
        )
        .all(...batchParams)
        .map(asPlainRow);

      if (batchRows.length === 0) {
        break;
      }

      for (const row of batchRows) {
        const factId = reqStr(row, "fact_id");
        afterMs = reqNum(row, "observed_at_ms");
        afterFactId = factId;
        if (emittedFactIds.has(factId)) {
          continue;
        }
        emittedFactIds.add(factId);

        const factType = hubExecutionEventFactTypeSchema.parse(
          reqStr(row, "fact_type"),
        );
        const nodeId = reqStr(row, "node_id");
        const observedAt = reqStr(row, "observed_at");
        const contentSha256 = reqStr(row, "content_sha256");
        const subject = JSON.parse(reqStr(row, "subject_json")) as Record<
          string,
          unknown
        >;
        const rawPayload: unknown = JSON.parse(reqStr(row, "payload_json"));

        switch (factType) {
          case "session_state": {
            const payload = agentSessionSchema.parse(rawPayload);
            yield {
              schemaVersion: 2,
              recordType: "session_observation",
              factId,
              nodeId,
              sessionId: String(subject.sessionId),
              observedAt,
              contentSha256,
              payload,
            };
            break;
          }
          case "worktree_reclamation": {
            const payload =
              worktreeReclamationFactPayloadSchema.parse(rawPayload);
            yield {
              schemaVersion: 2,
              recordType: "worktree_reclamation",
              factId,
              nodeId,
              sessionId: String(subject.sessionId),
              observedAt,
              contentSha256,
              payload,
            };
            break;
          }
          case "turn_observation": {
            const payload = turnObservationPayloadSchema.parse(rawPayload);
            yield this.#toArchiveTurnObservationRecord({
              factId,
              nodeId,
              sessionId: String(subject.sessionId),
              turnId: String(subject.turnId),
              observedAt,
              contentSha256,
              payload,
            });
            break;
          }
          case "milestone": {
            const milestone = milestoneEventSchema.parse(rawPayload);
            yield {
              schemaVersion: 2,
              recordType: "milestone",
              factId,
              nodeId,
              ...milestone,
            };
            break;
          }
          case "tool_call_observation": {
            const toolCall = toolCallSchema.parse(rawPayload);
            yield {
              schemaVersion: 2,
              recordType: "tool_call_observation",
              factId,
              nodeId,
              sessionId: String(subject.sessionId),
              turnId: String(subject.turnId),
              toolCallId: String(subject.toolCallId),
              observedAt,
              contentSha256,
              toolCall,
            };
            break;
          }
          case "transcript_entry": {
            const entryId = String(subject.entryId);
            if (emittedEntryIds.has(entryId)) {
              break;
            }
            emittedEntryIds.add(entryId);
            const txRaw = selectTxByEntryIdStmt.get(entryId);
            const entry =
              txRaw !== undefined
                ? this.#hydrateTranscriptRecord(asPlainRow(txRaw))
                : transcriptRecordSchema.parse(rawPayload);
            yield this.#buildArchiveTranscriptRecord({
              factId,
              nodeId,
              entry,
            });
            break;
          }
          case "usage_ledger": {
            const entry = usageLedgerEntrySchema.parse(rawPayload);
            if (emittedLedgerIds.has(entry.ledgerId)) {
              break;
            }
            emittedLedgerIds.add(entry.ledgerId);
            if (entry.quotaSnapshotId !== undefined) {
              referencedQuotaSnapshotIds.add(entry.quotaSnapshotId);
            }
            yield {
              schemaVersion: 2,
              recordType: "usage_ledger",
              factId,
              ...entry,
            };
            break;
          }
          case "quota_snapshot": {
            const snapshot = quotaSnapshotSchema.parse(rawPayload);
            if (emittedSnapshotIds.has(snapshot.snapshotId)) {
              break;
            }
            emittedSnapshotIds.add(snapshot.snapshotId);
            yield {
              schemaVersion: 2,
              recordType: "quota_snapshot",
              factId,
              ...snapshot,
            };
            break;
          }
        }
      }

      if (batchRows.length < EXPORT_BATCH_SIZE) {
        break;
      }
    }

    // Pass 3: emit deduplicated quota_snapshot records referenced by emitted usage_ledger entries.
    yield* this.#iterateReferencedQuotaSnapshots(
      referencedQuotaSnapshotIds,
      emittedSnapshotIds,
      emittedFactIds,
    );
  }

  #hydrateTranscriptRecord(row: SqlRow): TranscriptRecord {
    const index = this.#projectTranscriptEntryIndex(row);
    const effectiveBlobHash = optStr(row, "effective_blob_hash");
    const shouldReadText =
      index.kind !== "attachment" || optBool(row, "has_content_text") === true;
    const contentText =
      effectiveBlobHash !== undefined && shouldReadText
        ? this.#readBlobText(effectiveBlobHash)
        : undefined;
    const nativePayload = parseJsonUnknown(optStr(row, "native_payload_json"));
    const extras = parseJsonWithSchema(
      optStr(row, "extra_json"),
      extraRecordSchema,
    );

    return {
      ...extras,
      ...index,
      ...(contentText !== undefined ? { contentText } : {}),
      ...(nativePayload !== undefined ? { nativePayload } : {}),
    };
  }

  #projectTurnMetadata(row: SqlRow): Omit<Turn, "promptText" | "resultText"> {
    const requestedTarget = parseJsonWithSchema(
      reqStr(row, "requested_target_json"),
      executionTargetSchema,
    )!;
    const observedTarget = this.#projectObservedTarget(row);
    const targetDivergence = parseJsonWithSchema(
      optStr(row, "target_divergence_json"),
      targetDivergenceSchema,
    );
    const error = parseJsonWithSchema(
      optStr(row, "error_json"),
      turnErrorSchema,
    );
    const endedAt = optStr(row, "ended_at");
    const status = turnStatusSchema.parse(reqStr(row, "status"));
    const daemonVersion = optStr(row, "daemon_version");
    const hasTranscriptGap = reqBool(row, "has_transcript_gap");
    const storedReplyDelivery = optStr(row, "reply_delivery_status");
    const resultByteLength =
      typeof row.result_byte_length === "number"
        ? row.result_byte_length
        : undefined;
    const hasReplyBody =
      resultByteLength !== undefined
        ? resultByteLength > 0
        : optStr(row, "result_blob_hash") !== undefined;
    const parsedReplyDelivery =
      storedReplyDelivery !== undefined
        ? replyDeliveryStatusSchema.parse(storedReplyDelivery)
        : "pending";
    const replyDeliveryStatus =
      isTerminalTurnStatus(status) && parsedReplyDelivery === "pending"
        ? deriveReplyDeliveryStatus({
            status,
            hasReplyBody,
            hasTranscriptGap,
            errorCode: error?.code,
          })
        : parsedReplyDelivery;
    const replyDeliveryDetail = optStr(row, "reply_delivery_detail");
    const observationGaps = parseJsonWithSchema(
      optStr(row, "observation_gaps_json"),
      z.array(observationGapSchema),
    );
    const dispatchOrigin = parseJsonWithSchema(
      optStr(row, "dispatch_origin_json"),
      dispatchOriginSchema,
    );

    return {
      turnId: reqStr(row, "turn_id"),
      sessionId: reqStr(row, "session_id"),
      turnSeq: reqNum(row, "turn_seq"),
      status,
      ...(daemonVersion !== undefined ? { daemonVersion } : {}),
      replyDeliveryStatus,
      ...(replyDeliveryDetail !== undefined ? { replyDeliveryDetail } : {}),
      requestedTarget,
      effortSelection: effortSelectionSchema.parse(
        reqStr(row, "effort_selection"),
      ),
      ...(observedTarget !== undefined ? { observedTarget } : {}),
      ...(targetDivergence !== undefined ? { targetDivergence } : {}),
      ...(dispatchOrigin !== undefined ? { dispatchOrigin } : {}),
      ...(error !== undefined ? { error } : {}),
      hasTranscriptGap,
      ...(observationGaps !== undefined && observationGaps.length > 0
        ? { observationGaps }
        : {}),
      startedAt: reqStr(row, "started_at"),
      ...(endedAt !== undefined ? { endedAt } : {}),
    };
  }

  #projectTurnSummaryRow(row: SqlRow): TurnSummary {
    return {
      ...this.#projectTurnMetadata(row),
      hasPromptText: reqNum(row, "prompt_byte_length") > 0,
      hasResultText: reqNum(row, "result_byte_length") > 0,
    };
  }

  #readNodeLastHeartbeatAt(nodeId: string): string | undefined {
    const raw = this.#db
      .prepare("SELECT last_heartbeat_at FROM hub_nodes WHERE node_id = ?")
      .get(nodeId);
    return raw !== undefined
      ? optStr(asPlainRow(raw), "last_heartbeat_at")
      : undefined;
  }

  #readRecordCounts(options: {
    readonly sessionId: string;
    readonly turnId?: string;
  }): HubRecordCounts {
    if (options.turnId === undefined) {
      const row = asPlainRow(
        this.#db
          .prepare(
            `SELECT
              (SELECT COUNT(*) FROM hub_tool_calls WHERE session_id = ?) AS tool_calls_cnt,
              (SELECT COUNT(*) FROM hub_transcript_entries WHERE session_id = ?) AS tx_cnt,
              (SELECT COUNT(*) FROM hub_transcript_entries WHERE session_id = ? AND (kind = 'gap' OR role = 'gap' OR completeness = 'missing_gap')) AS gaps_cnt,
              (SELECT COUNT(*) FROM hub_milestones WHERE session_id = ?) AS mil_cnt,
              (SELECT COUNT(*) FROM hub_usage_ledger WHERE session_id = ?) AS ledger_cnt`,
          )
          .get(
            options.sessionId,
            options.sessionId,
            options.sessionId,
            options.sessionId,
            options.sessionId,
          ),
      );
      return {
        toolCallsCount: reqNum(row, "tool_calls_cnt"),
        transcriptEntriesCount: reqNum(row, "tx_cnt"),
        transcriptGapsCount: reqNum(row, "gaps_cnt"),
        milestonesCount: reqNum(row, "mil_cnt"),
        usageLedgerCount: reqNum(row, "ledger_cnt"),
      };
    }

    const row = asPlainRow(
      this.#db
        .prepare(
          `SELECT
            (SELECT COUNT(*) FROM hub_tool_calls WHERE session_id = ? AND turn_id = ?) AS tool_calls_cnt,
            (SELECT COUNT(*) FROM hub_transcript_entries WHERE session_id = ? AND turn_id = ?) AS tx_cnt,
            (SELECT COUNT(*) FROM hub_transcript_entries WHERE session_id = ? AND turn_id = ? AND (kind = 'gap' OR role = 'gap' OR completeness = 'missing_gap')) AS gaps_cnt,
            (SELECT COUNT(*) FROM hub_milestones WHERE session_id = ? AND turn_id = ?) AS mil_cnt,
            (SELECT COUNT(*) FROM hub_usage_ledger WHERE session_id = ? AND turn_id = ?) AS ledger_cnt`,
        )
        .get(
          options.sessionId,
          options.turnId,
          options.sessionId,
          options.turnId,
          options.sessionId,
          options.turnId,
          options.sessionId,
          options.turnId,
          options.sessionId,
          options.turnId,
        ),
    );
    return {
      toolCallsCount: reqNum(row, "tool_calls_cnt"),
      transcriptEntriesCount: reqNum(row, "tx_cnt"),
      transcriptGapsCount: reqNum(row, "gaps_cnt"),
      milestonesCount: reqNum(row, "mil_cnt"),
      usageLedgerCount: reqNum(row, "ledger_cnt"),
    };
  }

  #projectTurnSessionContext(row: SqlRow): HubTurnSessionContext {
    const effort = optStr(row, "effort");
    const archiveHubUrl = optStr(row, "archive_hub_url");
    return {
      sessionId: reqStr(row, "session_id"),
      nodeId: reqStr(row, "node_id"),
      lifecycle: agentSessionLifecycleSchema.parse(reqStr(row, "lifecycle")),
      executionTarget: {
        harness: reqStr(row, "harness"),
        model: reqStr(row, "model"),
        ...(effort !== undefined ? { effort } : {}),
      },
      effortSelection: effortSelectionSchema.parse(
        reqStr(row, "effort_selection"),
      ),
      workspace: this.#projectSessionWorkspace(row),
      archiveMode: archiveModeSchema.parse(reqStr(row, "archive_mode")),
      ...(archiveHubUrl !== undefined ? { archiveHubUrl } : {}),
    };
  }

  #projectQuotaSnapshotRow(row: SqlRow): QuotaSnapshot {
    const authError = optStr(row, "auth_error");
    const rateLimitError = optStr(row, "rate_limit_error");
    const windows =
      parseJsonWithSchema(
        optStr(row, "windows_json"),
        quotaWindowsArraySchema,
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

  #getQuotaSnapshotsByIds(snapshotIds: readonly string[]): QuotaSnapshot[] {
    const uniqueIds = [...new Set(snapshotIds)];
    if (uniqueIds.length === 0) {
      return [];
    }
    const collected: {
      readonly observedAtMs: number;
      readonly snapshot: QuotaSnapshot;
    }[] = [];
    const chunkSize = 500;
    for (let offset = 0; offset < uniqueIds.length; offset += chunkSize) {
      const chunk = uniqueIds.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.#db
        .prepare(
          `SELECT * FROM hub_quota_snapshots
           WHERE snapshot_id IN (${placeholders})`,
        )
        .all(...chunk)
        .map(asPlainRow);
      for (const row of rows) {
        const snapshot = this.#projectQuotaSnapshotRow(row);
        collected.push({
          observedAtMs:
            optNum(row, "observed_at_ms") ?? toEpochMs(snapshot.observedAt),
          snapshot,
        });
      }
    }
    return collected
      .toSorted(
        (left, right) =>
          left.observedAtMs - right.observedAtMs ||
          compareStrings(left.snapshot.snapshotId, right.snapshot.snapshotId),
      )
      .map((entry) => entry.snapshot);
  }

  #getLatestQuotaSnapshotsForNode(nodeId: string): QuotaSnapshot[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM hub_quota_snapshots
         WHERE node_id = ?
         ORDER BY observed_at_ms DESC, snapshot_id DESC`,
      )
      .all(nodeId)
      .map(asPlainRow);

    const latestByHarness = new Map<string, QuotaSnapshot>();
    for (const row of rows) {
      const harness = reqStr(row, "harness");
      if (latestByHarness.has(harness)) {
        continue;
      }
      latestByHarness.set(harness, this.#projectQuotaSnapshotRow(row));
    }

    return [...latestByHarness.values()].toSorted((a, b) =>
      a.harness.localeCompare(b.harness),
    );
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

  #projectSessionWorkspace(row: SqlRow): Workspace {
    const parsedWorkspace = parseJsonWithSchema(
      reqStr(row, "workspace_json"),
      workspaceSchema,
    )!;
    const reclaimedAt = optStr(row, "reclaimed_at");
    const reclaimedCommitHash = optStr(row, "reclaimed_commit_hash");
    const preservedGitRef = optStr(row, "preserved_git_ref");
    const baseWorkspace =
      parsedWorkspace.reclamation === undefined &&
      reclaimedAt !== undefined &&
      reclaimedCommitHash !== undefined &&
      preservedGitRef !== undefined
        ? {
            ...parsedWorkspace,
            reclamation: {
              reclaimedAt,
              commitHash: reclaimedCommitHash,
              preservedGitRef,
            },
          }
        : parsedWorkspace;
    const sessionId = reqStr(row, "session_id");
    return this.#overlayReclamationOnWorkspace(
      baseWorkspace,
      this.#getSessionReclamationRow(sessionId),
    );
  }

  #projectSessionRowWithoutTurns(row: SqlRow): AgentSession {
    const sessionId = reqStr(row, "session_id");
    const lifecycle: AgentSessionLifecycle = agentSessionLifecycleSchema.parse(
      reqStr(row, "lifecycle"),
    );
    const reportedTurnCount = reqNum(row, "reported_turn_count");
    const latestTurnId = optStr(row, "reported_latest_turn_id");
    const latestTurnStatusRaw = optStr(row, "reported_latest_turn_status");
    const latestTurnStatus =
      latestTurnStatusRaw !== undefined
        ? turnStatusSchema.parse(latestTurnStatusRaw)
        : undefined;
    const effort = optStr(row, "effort");
    const observedTarget = this.#projectObservedTarget(row);
    const workspace = this.#projectSessionWorkspace(row);
    const archiveHubUrl = optStr(row, "archive_hub_url");
    const dispatchOrigin = parseJsonWithSchema(
      optStr(row, "dispatch_origin_json"),
      dispatchOriginSchema,
    );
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
      effortSelection: effortSelectionSchema.parse(
        reqStr(row, "effort_selection"),
      ),
      ...(observedTarget !== undefined ? { observedTarget } : {}),
      workspace,
      archiveMode: archiveModeSchema.parse(reqStr(row, "archive_mode")),
      ...(archiveHubUrl !== undefined ? { archiveHubUrl } : {}),
      allowNestedDispatch: reqBool(row, "allow_nested_dispatch"),
      ...(dispatchOrigin !== undefined ? { dispatchOrigin } : {}),
      nativeContextRecoverable: reqBool(row, "native_context_recoverable"),
      turnCount: reportedTurnCount,
      ...(latestTurnId !== undefined ? { latestTurnId } : {}),
      ...(latestTurnStatus !== undefined ? { latestTurnStatus } : {}),
      createdAt: reqStr(row, "created_at"),
      updatedAt: reqStr(row, "updated_at"),
      ...(closedAt !== undefined ? { closedAt } : {}),
    };
  }

  #projectSession(
    row: SqlRow,
    precomputed?: {
      readonly turnsCount: number;
      readonly latestTurn: TurnSummary | undefined;
    },
  ): AgentSession {
    const sessionId = reqStr(row, "session_id");
    const lifecycle: AgentSessionLifecycle = agentSessionLifecycleSchema.parse(
      reqStr(row, "lifecycle"),
    );

    let turnsRowCount: number;
    let rowTurnId: string | undefined;
    let highestTurnSeq: number;
    let rowTurnStatus: TurnStatus | undefined;

    if (precomputed !== undefined) {
      turnsRowCount = precomputed.turnsCount;
      rowTurnId = precomputed.latestTurn?.turnId;
      highestTurnSeq = precomputed.latestTurn?.turnSeq ?? 0;
      rowTurnStatus = precomputed.latestTurn?.status;
    } else {
      turnsRowCount = reqNum(
        asPlainRow(
          this.#db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM hub_turns WHERE session_id = ?",
            )
            .get(sessionId),
        ),
        "cnt",
      );
      const latestTurnRaw = this.#db
        .prepare(
          "SELECT turn_id, turn_seq, status FROM hub_turns WHERE session_id = ? ORDER BY turn_seq DESC LIMIT 1",
        )
        .get(sessionId);
      const latestTurnRow =
        latestTurnRaw !== undefined ? asPlainRow(latestTurnRaw) : undefined;
      highestTurnSeq =
        latestTurnRow !== undefined ? reqNum(latestTurnRow, "turn_seq") : 0;
      rowTurnId =
        latestTurnRow !== undefined
          ? reqStr(latestTurnRow, "turn_id")
          : undefined;
      rowTurnStatus =
        latestTurnRow !== undefined
          ? turnStatusSchema.parse(reqStr(latestTurnRow, "status"))
          : undefined;
    }

    const reportedTurnCount = reqNum(row, "reported_turn_count");
    const turnCount = Math.max(
      highestTurnSeq,
      turnsRowCount,
      reportedTurnCount,
    );

    const reportedLatestTurnId = optStr(row, "reported_latest_turn_id");
    const reportedLatestTurnStatusRaw = optStr(
      row,
      "reported_latest_turn_status",
    );
    const reportedLatestTurnStatus =
      reportedLatestTurnStatusRaw !== undefined
        ? turnStatusSchema.parse(reportedLatestTurnStatusRaw)
        : undefined;

    let latestTurnId = rowTurnId ?? reportedLatestTurnId;
    let latestTurnStatus = rowTurnStatus ?? reportedLatestTurnStatus;

    if (rowTurnId !== undefined && rowTurnStatus !== undefined) {
      if (reportedTurnCount > highestTurnSeq) {
        if (reportedLatestTurnId !== undefined) {
          latestTurnId = reportedLatestTurnId;
          latestTurnStatus = reportedLatestTurnStatus;
        } else if (reportedLatestTurnStatus !== undefined) {
          latestTurnStatus = reportedLatestTurnStatus;
        }
      } else if (
        rowTurnId === reportedLatestTurnId &&
        reportedLatestTurnStatus !== undefined &&
        turnStatusRank(reportedLatestTurnStatus) > turnStatusRank(rowTurnStatus)
      ) {
        latestTurnStatus = reportedLatestTurnStatus;
      }
    }

    const effort = optStr(row, "effort");
    const observedTarget = this.#projectObservedTarget(row);
    const workspace = this.#projectSessionWorkspace(row);
    const archiveHubUrl = optStr(row, "archive_hub_url");
    const dispatchOrigin = parseJsonWithSchema(
      optStr(row, "dispatch_origin_json"),
      dispatchOriginSchema,
    );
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
      effortSelection: effortSelectionSchema.parse(
        reqStr(row, "effort_selection"),
      ),
      ...(observedTarget !== undefined ? { observedTarget } : {}),
      workspace,
      archiveMode: archiveModeSchema.parse(reqStr(row, "archive_mode")),
      ...(archiveHubUrl !== undefined ? { archiveHubUrl } : {}),
      allowNestedDispatch: reqBool(row, "allow_nested_dispatch"),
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

  #projectTurn(row: SqlRow): Turn {
    const meta = this.#projectTurnMetadata(row);
    const promptText = this.#readBlobText(optStr(row, "prompt_blob_hash"));
    const resultText = this.#readBlobText(optStr(row, "result_blob_hash"));

    return {
      ...meta,
      ...(promptText !== undefined ? { promptText } : {}),
      ...(resultText !== undefined ? { resultText } : {}),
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
    const contentBlobHash = optStr(row, "content_blob_hash");
    const replacesEquivalentEntryIds = parseJsonWithSchema(
      optStr(row, "replaces_entry_ids_json"),
      stringArraySchema,
    );
    const omittedBytes = optNum(row, "omitted_bytes");
    const summary = optStr(row, "summary");

    let attachment: TranscriptAttachmentRef | undefined;
    const attachmentId = optStr(row, "attachment_id");
    if (attachmentId !== undefined) {
      const attRaw = this.#db
        .prepare("SELECT * FROM hub_attachments WHERE attachment_id = ?")
        .get(attachmentId);
      if (attRaw !== undefined) {
        attachment = this.#projectAttachmentRow(asPlainRow(attRaw));
      } else {
        attachment = parseJsonWithSchema(
          optStr(row, "attachment_json"),
          transcriptAttachmentRefSchema,
        );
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

  #projectMilestone(row: SqlRow): MilestoneEvent {
    const turnId = optStr(row, "turn_id");
    const byteLength = optNum(row, "byte_length");
    const durationMs = optNum(row, "duration_ms");
    const completenessRaw = optStr(row, "completeness");
    const turnStatusRaw = optStr(row, "turn_status");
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
      ...(completenessRaw !== undefined
        ? { completeness: transcriptCompletenessSchema.parse(completenessRaw) }
        : {}),
      ...(turnStatusRaw !== undefined
        ? { turnStatus: turnStatusSchema.parse(turnStatusRaw) }
        : {}),
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      ...(toolName !== undefined ? { toolName } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
    };
  }

  #projectUsageLedger(row: SqlRow): UsageLedgerEntry {
    const harnessVersion = optStr(row, "harness_version");
    const provider = optStr(row, "provider");
    const model = optStr(row, "model");
    const nativeStepId = optStr(row, "native_step_id");
    const tokens = parseJsonWithSchema(
      optStr(row, "tokens_json"),
      tokenUsageSchema,
    );
    const usageIncomplete = optBool(row, "usage_incomplete");
    const cost = parseJsonWithSchema(optStr(row, "cost_json"), usageCostSchema);
    const quotaSnapshotId = optStr(row, "quota_snapshot_id");
    const nativeUsage = parseJsonUnknown(optStr(row, "native_usage_json"));

    return {
      ledgerId: reqStr(row, "ledger_id"),
      nodeId: reqStr(row, "node_id"),
      sessionId: reqStr(row, "session_id"),
      turnId: reqStr(row, "turn_id"),
      harness: reqStr(row, "harness"),
      ...(harnessVersion !== undefined ? { harnessVersion } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(nativeStepId !== undefined ? { nativeStepId } : {}),
      observedAt: reqStr(row, "observed_at"),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(usageIncomplete !== undefined ? { usageIncomplete } : {}),
      ...(cost !== undefined ? { cost } : {}),
      ...(quotaSnapshotId !== undefined ? { quotaSnapshotId } : {}),
      ...(nativeUsage !== undefined ? { nativeUsage } : {}),
    };
  }

  #projectTicketOrigin(
    row: SqlRow,
  ): { readonly sessionId: string; readonly turnId: string } | undefined {
    const sessionId = optStr(row, "origin_session_id");
    const turnId = optStr(row, "origin_turn_id");
    if (sessionId === undefined || turnId === undefined) {
      return undefined;
    }
    return archivedTicketChangeOriginSchema.parse({ sessionId, turnId });
  }

  listTicketGraphs(query: HubTicketGraphsQuery): HubTicketGraphsPageResponse {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.nodeId !== undefined) {
      where.push("node_id = ?");
      params.push(query.nodeId);
    }
    if (query.ticketGraphId !== undefined) {
      where.push("ticket_graph_id = ?");
      params.push(query.ticketGraphId);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const obsRows = this.#db
      .prepare(
        `SELECT fact_id, node_id, ticket_graph_id, copy_root, config_path,
                operation, completeness, observed_at, observed_at_ms,
                graph_config_json
         FROM hub_ticket_observations
         ${whereSql}
         ORDER BY ticket_graph_id ASC, node_id ASC, copy_root ASC, observed_at_ms ASC, fact_id ASC`,
      )
      .all(...params)
      .map(asPlainRow);

    const headCountsRaw = this.#db
      .prepare(
        `SELECT ticket_graph_id, node_id, copy_root, COUNT(DISTINCT ticket_id) AS cnt
         FROM hub_ticket_replica_heads
         ${where.length > 0 && query.ticketGraphId !== undefined ? "WHERE ticket_graph_id = ?" : ""}
         GROUP BY ticket_graph_id, node_id, copy_root`,
      )
      .all(...(query.ticketGraphId !== undefined ? [query.ticketGraphId] : []))
      .map(asPlainRow);
    const replicaTicketCounts = new Map<string, number>();
    for (const row of headCountsRaw) {
      replicaTicketCounts.set(
        `${reqStr(row, "ticket_graph_id")}\0${reqStr(row, "node_id")}\0${reqStr(row, "copy_root")}`,
        reqNum(row, "cnt"),
      );
    }

    const graphDistinctTickets = new Map<string, Set<string>>();
    const distinctRows = this.#db
      .prepare(
        `SELECT DISTINCT ticket_graph_id, ticket_id
         FROM hub_ticket_replica_heads
         ${whereSql}`,
      )
      .all(...params)
      .map(asPlainRow);
    for (const row of distinctRows) {
      const gid = reqStr(row, "ticket_graph_id");
      let set = graphDistinctTickets.get(gid);
      if (set === undefined) {
        set = new Set();
        graphDistinctTickets.set(gid, set);
      }
      set.add(reqStr(row, "ticket_id"));
    }

    type GraphAccum = {
      ticketGraphId: string;
      observationsCount: number;
      firstObservedAt: string;
      firstObservedAtMs: number;
      latestObservedAt: string;
      latestObservedAtMs: number;
      replicas: Map<string, HubTicketGraphReplicaSummary>;
    };
    const byGraph = new Map<string, GraphAccum>();

    for (const row of obsRows) {
      const ticketGraphId = reqStr(row, "ticket_graph_id");
      const nodeId = reqStr(row, "node_id");
      const copyRoot = reqStr(row, "copy_root");
      const configPath = reqStr(row, "config_path");
      const observedAt = reqStr(row, "observed_at");
      const observedAtMs = reqNum(row, "observed_at_ms");
      const operation = ticketObservationOperationSchema.parse(
        reqStr(row, "operation"),
      );
      const completeness = archivedTicketObservationCompletenessSchema.parse(
        reqStr(row, "completeness"),
      );
      const graphConfig = parseJsonWithSchema(
        optStr(row, "graph_config_json"),
        ticketObservationGraphConfigSchema,
      );

      let accum = byGraph.get(ticketGraphId);
      if (accum === undefined) {
        accum = {
          ticketGraphId,
          observationsCount: 0,
          firstObservedAt: observedAt,
          firstObservedAtMs: observedAtMs,
          latestObservedAt: observedAt,
          latestObservedAtMs: observedAtMs,
          replicas: new Map(),
        };
        byGraph.set(ticketGraphId, accum);
      }
      accum.observationsCount += 1;
      if (observedAtMs < accum.firstObservedAtMs) {
        accum.firstObservedAtMs = observedAtMs;
        accum.firstObservedAt = observedAt;
      }
      if (observedAtMs >= accum.latestObservedAtMs) {
        accum.latestObservedAtMs = observedAtMs;
        accum.latestObservedAt = observedAt;
      }

      const replicaKey = `${nodeId}\0${copyRoot}`;
      const existingReplica = accum.replicas.get(replicaKey);
      const observationsCount = (existingReplica?.observationsCount ?? 0) + 1;
      const ticketsCount =
        replicaTicketCounts.get(`${ticketGraphId}\0${nodeId}\0${copyRoot}`) ??
        0;
      accum.replicas.set(replicaKey, {
        nodeId,
        copyRoot,
        configPath,
        latestObservedAt: observedAt,
        latestOperation: operation,
        latestCompleteness: completeness,
        observationsCount,
        ticketsCount,
        ...(graphConfig !== undefined
          ? {
              latestTicketsDir: graphConfig.ticketsDir,
              latestCompletedStatuses: [...graphConfig.completedStatuses],
            }
          : existingReplica?.latestTicketsDir !== undefined
            ? {
                latestTicketsDir: existingReplica.latestTicketsDir,
                ...(existingReplica.latestCompletedStatuses !== undefined
                  ? {
                      latestCompletedStatuses: [
                        ...existingReplica.latestCompletedStatuses,
                      ],
                    }
                  : {}),
              }
            : {}),
      });
    }

    const sorted: HubTicketGraphSummary[] = [...byGraph.values()]
      .toSorted((a, b) => compareStrings(a.ticketGraphId, b.ticketGraphId))
      .map((accum) => ({
        ticketGraphId: accum.ticketGraphId,
        observationsCount: accum.observationsCount,
        ticketsCount: graphDistinctTickets.get(accum.ticketGraphId)?.size ?? 0,
        firstObservedAt: accum.firstObservedAt,
        latestObservedAt: accum.latestObservedAt,
        replicas: [...accum.replicas.values()].toSorted(
          (a, b) =>
            compareStrings(a.nodeId, b.nodeId) ||
            compareStrings(a.copyRoot, b.copyRoot),
        ),
      }));

    const page = paginateSorted({
      items: sorted,
      cursor: query.cursor,
      limit: query.limit,
      cursorSchema: ticketGraphsCursorSchema,
      isAfterCursor: (item, key) =>
        compareStrings(item.ticketGraphId, key.ticketGraphId) > 0,
      toCursorKey: (item) => ({
        kind: "ticket_graphs" as const,
        ticketGraphId: item.ticketGraphId,
      }),
    });

    return {
      items: page.items,
      totalCount: page.totalCount,
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    };
  }

  listGraphTickets(
    ticketGraphId: string,
    query: HubGraphTicketsQuery,
  ): HubGraphTicketsPageResponse | undefined {
    const exists = this.#db
      .prepare(
        "SELECT 1 FROM hub_ticket_observations WHERE ticket_graph_id = ? LIMIT 1",
      )
      .get(ticketGraphId);
    if (exists === undefined) {
      return undefined;
    }

    const where: string[] = ["ticket_graph_id = ?"];
    const params: SQLInputValue[] = [ticketGraphId];
    if (query.nodeId !== undefined) {
      where.push("node_id = ?");
      params.push(query.nodeId);
    }
    if (query.copyRoot !== undefined) {
      where.push("copy_root = ?");
      params.push(query.copyRoot);
    }
    const rows = this.#db
      .prepare(
        `SELECT *
         FROM hub_ticket_replica_heads
         WHERE ${where.join(" AND ")}
         ORDER BY ticket_id ASC, node_id ASC, copy_root ASC`,
      )
      .all(...params)
      .map(asPlainRow);

    const heads: HubGraphTicketHead[] = rows.map((row) => {
      const filePath = optStr(row, "file_path");
      const status = optStr(row, "status");
      const blockedBy = parseJsonWithSchema(
        optStr(row, "blocked_by_json"),
        stringArraySchema,
      );
      const contentBlobHash = optStr(row, "content_blob_hash");
      return {
        ticketGraphId: reqStr(row, "ticket_graph_id"),
        ticketId: reqStr(row, "ticket_id"),
        nodeId: reqStr(row, "node_id"),
        copyRoot: reqStr(row, "copy_root"),
        latestChangeId: reqStr(row, "latest_change_id"),
        latestObservationFactId: reqStr(row, "latest_observation_fact_id"),
        latestObservedAt: reqStr(row, "latest_observed_at"),
        ...(filePath !== undefined ? { filePath } : {}),
        fileState: archivedTicketFileStateSchema.parse(
          reqStr(row, "file_state"),
        ),
        historyState: ticketHistoryStateSchema.parse(
          reqStr(row, "history_state"),
        ),
        ...(status !== undefined ? { status } : {}),
        ...(blockedBy !== undefined ? { blockedBy } : {}),
        ...(contentBlobHash !== undefined ? { contentBlobHash } : {}),
        absentInLatestManifest: reqBool(row, "absent_in_latest_manifest"),
      };
    });

    const page = paginateSorted({
      items: heads,
      cursor: query.cursor,
      limit: query.limit,
      cursorSchema: graphTicketsCursorSchema,
      isAfterCursor: (item, key) => {
        if (key.scopeId !== ticketGraphId) {
          throw new InvalidCursorError(
            "Pagination cursor belongs to a different ticket graph.",
          );
        }
        const idCmp = compareStrings(item.ticketId, key.ticketId);
        if (idCmp !== 0) {
          return idCmp > 0;
        }
        const nodeCmp = compareStrings(item.nodeId, key.nodeId);
        if (nodeCmp !== 0) {
          return nodeCmp > 0;
        }
        return compareStrings(item.copyRoot, key.copyRoot) > 0;
      },
      toCursorKey: (item) => ({
        kind: "graph_tickets" as const,
        scopeId: ticketGraphId,
        ticketId: item.ticketId,
        nodeId: item.nodeId,
        copyRoot: item.copyRoot,
      }),
    });

    return {
      ticketGraphId,
      items: page.items,
      totalCount: page.totalCount,
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    };
  }

  listTicketHistory(
    ticketGraphId: string,
    ticketId: string,
    query: HubTicketHistoryQuery,
  ): HubTicketHistoryPageResponse | undefined {
    const where: string[] = ["i.ticket_graph_id = ?", "i.ticket_id = ?"];
    const params: SQLInputValue[] = [ticketGraphId, ticketId];
    if (query.nodeId !== undefined) {
      where.push("i.node_id = ?");
      params.push(query.nodeId);
    }
    if (query.copyRoot !== undefined) {
      where.push("i.copy_root = ?");
      params.push(query.copyRoot);
    }

    const exists = this.#db
      .prepare(
        "SELECT 1 FROM hub_ticket_items WHERE ticket_graph_id = ? AND ticket_id = ? LIMIT 1",
      )
      .get(ticketGraphId, ticketId);
    if (exists === undefined) {
      return undefined;
    }

    if (query.cursor !== undefined) {
      const parsed = decodeCursor(query.cursor, ticketHistoryCursorSchema);
      if (
        parsed.ticketGraphId !== ticketGraphId ||
        parsed.ticketId !== ticketId
      ) {
        throw new InvalidCursorError(
          "Pagination cursor belongs to a different ticket.",
        );
      }
    }

    const includeContent = query.includeContent === "true";
    const rows = this.#db
      .prepare(
        `SELECT i.*, o.observation_id, o.completeness
         FROM hub_ticket_items i
         JOIN hub_ticket_observations o ON o.fact_id = i.observation_fact_id
         WHERE ${where.join(" AND ")}
         ORDER BY i.observed_at_ms ASC, i.change_id ASC`,
      )
      .all(...params)
      .map(asPlainRow);

    const mapped: HubTicketHistoryItem[] = rows.map((row) => {
      const ref = optStr(row, "ref");
      const filePath = optStr(row, "file_path");
      const statusBefore = optStr(row, "status_before");
      const statusAfter = optStr(row, "status_after");
      const blockedByBefore = parseJsonWithSchema(
        optStr(row, "blocked_by_before_json"),
        stringArraySchema,
      );
      const blockedByAfter = parseJsonWithSchema(
        optStr(row, "blocked_by_after_json"),
        stringArraySchema,
      );
      const contentBlobHash = optStr(row, "content_blob_hash");
      const error = parseJsonWithSchema(
        optStr(row, "error_json"),
        archivedTicketErrorSchema,
      );
      const origin = this.#projectTicketOrigin(row);
      const content =
        includeContent && contentBlobHash !== undefined
          ? this.#readBlobText(contentBlobHash)
          : undefined;
      return {
        changeId: reqStr(row, "change_id"),
        observationFactId: reqStr(row, "observation_fact_id"),
        observationId: reqStr(row, "observation_id") as `obs_${string}`,
        nodeId: reqStr(row, "node_id"),
        ticketGraphId: reqStr(row, "ticket_graph_id"),
        ticketId: reqStr(row, "ticket_id"),
        copyRoot: reqStr(row, "copy_root"),
        operation: ticketObservationOperationSchema.parse(
          reqStr(row, "operation"),
        ),
        completeness: archivedTicketObservationCompletenessSchema.parse(
          reqStr(row, "completeness"),
        ),
        observedAt: reqStr(row, "observed_at"),
        seq: reqNum(row, "seq"),
        ...(ref !== undefined ? { ref } : {}),
        ...(filePath !== undefined ? { filePath } : {}),
        fileState: archivedTicketFileStateSchema.parse(
          reqStr(row, "file_state"),
        ),
        historyState: ticketHistoryStateSchema.parse(
          reqStr(row, "history_state"),
        ),
        ...(statusBefore !== undefined ? { statusBefore } : {}),
        ...(statusAfter !== undefined ? { statusAfter } : {}),
        ...(blockedByBefore !== undefined ? { blockedByBefore } : {}),
        ...(blockedByAfter !== undefined ? { blockedByAfter } : {}),
        ...(contentBlobHash !== undefined ? { contentBlobHash } : {}),
        ...(content !== undefined ? { content } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(origin !== undefined ? { ticketChangeOrigin: origin } : {}),
      };
    });

    const page = paginateSorted({
      items: mapped,
      cursor: query.cursor,
      limit: query.limit,
      cursorSchema: ticketHistoryCursorSchema,
      isAfterCursor: (item, key) => {
        const ms = toEpochMs(item.observedAt);
        if (ms !== key.observedAtMs) {
          return ms > key.observedAtMs;
        }
        return compareStrings(item.changeId, key.changeId) > 0;
      },
      toCursorKey: (item) => ({
        kind: "ticket_history" as const,
        ticketGraphId,
        ticketId,
        observedAtMs: toEpochMs(item.observedAt),
        changeId: item.changeId,
      }),
    });

    return {
      ticketGraphId,
      ticketId,
      items: page.items,
      totalCount: page.totalCount,
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    };
  }

  listTicketObservations(
    query: HubTicketObservationsQuery,
  ): HubTicketObservationsPageResponse {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.ticketGraphId !== undefined) {
      where.push("o.ticket_graph_id = ?");
      params.push(query.ticketGraphId);
    }
    if (query.nodeId !== undefined) {
      where.push("o.node_id = ?");
      params.push(query.nodeId);
    }
    if (query.copyRoot !== undefined) {
      where.push("o.copy_root = ?");
      params.push(query.copyRoot);
    }
    if (query.operation !== undefined) {
      where.push("o.operation = ?");
      params.push(query.operation);
    }
    if (query.from !== undefined) {
      where.push("o.observed_at_ms >= ?");
      params.push(toEpochMs(query.from));
    }
    if (query.to !== undefined) {
      where.push("o.observed_at_ms <= ?");
      params.push(toEpochMs(query.to));
    }
    if (query.ticketId !== undefined) {
      where.push(
        "EXISTS (SELECT 1 FROM hub_ticket_items fi WHERE fi.observation_fact_id = o.fact_id AND fi.ticket_id = ?)",
      );
      params.push(query.ticketId);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.#db
      .prepare(
        `SELECT o.*,
                (SELECT COUNT(*) FROM hub_ticket_items ic WHERE ic.observation_fact_id = o.fact_id) AS items_count
         FROM hub_ticket_observations o
         ${whereSql}
         ORDER BY o.observed_at_ms ASC, o.fact_id ASC`,
      )
      .all(...params)
      .map(asPlainRow);

    const summaries: HubTicketObservationSummary[] = rows.map((row) => {
      const graphConfig = parseJsonWithSchema(
        optStr(row, "graph_config_json"),
        ticketObservationGraphConfigSchema,
      );
      const previousTicketGraphId = optStr(row, "previous_ticket_graph_id");
      const manifestIds = parseJsonWithSchema(
        optStr(row, "manifest_ticket_ids_json"),
        stringArraySchema,
      );
      const gaps = parseJsonWithSchema(
        optStr(row, "gaps_json"),
        z.array(archivedTicketGapSchema),
      );
      const origin = this.#projectTicketOrigin(row);
      return {
        factId: reqStr(row, "fact_id"),
        observationId: reqStr(row, "observation_id") as `obs_${string}`,
        nodeId: reqStr(row, "node_id"),
        ticketGraphId: reqStr(row, "ticket_graph_id"),
        operation: ticketObservationOperationSchema.parse(
          reqStr(row, "operation"),
        ),
        replica: {
          copyRoot: reqStr(row, "copy_root"),
          configPath: reqStr(row, "config_path"),
        },
        ...(graphConfig !== undefined ? { graphConfig } : {}),
        ...(previousTicketGraphId !== undefined
          ? { previousTicketGraphId }
          : {}),
        observedAt: reqStr(row, "observed_at"),
        receivedAt: reqStr(row, "received_at"),
        contentSha256: reqStr(row, "content_sha256"),
        completeness: archivedTicketObservationCompletenessSchema.parse(
          reqStr(row, "completeness"),
        ),
        ...(manifestIds !== undefined
          ? { manifestTicketIdsCount: manifestIds.length }
          : {}),
        itemsCount: reqNum(row, "items_count"),
        gapsCount: gaps?.length ?? 0,
        ...(origin !== undefined ? { ticketChangeOrigin: origin } : {}),
      };
    });

    const page = paginateSorted({
      items: summaries,
      cursor: query.cursor,
      limit: query.limit,
      cursorSchema: ticketObservationsCursorSchema,
      isAfterCursor: (item, key) => {
        const ms = toEpochMs(item.observedAt);
        if (ms !== key.observedAtMs) {
          return ms > key.observedAtMs;
        }
        return compareStrings(item.factId, key.factId) > 0;
      },
      toCursorKey: (item) => ({
        kind: "ticket_observations" as const,
        observedAtMs: toEpochMs(item.observedAt),
        factId: item.factId,
      }),
    });

    return {
      items: page.items,
      totalCount: page.totalCount,
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    };
  }

  getTicketObservationDetail(
    factId: string,
    options?: { readonly includeContent?: boolean },
  ): HubTicketObservationDetailResponse | undefined {
    const raw = this.#db
      .prepare("SELECT * FROM hub_ticket_observations WHERE fact_id = ?")
      .get(factId);
    if (raw === undefined) {
      return undefined;
    }
    const row = asPlainRow(raw);
    const includeContent = options?.includeContent === true;
    const itemRows = this.#db
      .prepare(
        `SELECT *
         FROM hub_ticket_items
         WHERE observation_fact_id = ?
         ORDER BY seq ASC`,
      )
      .all(factId)
      .map(asPlainRow);

    const items: HubTicketObservationDetailItem[] = itemRows.map((itemRow) => {
      const ref = optStr(itemRow, "ref");
      const filePath = optStr(itemRow, "file_path");
      const statusBefore = optStr(itemRow, "status_before");
      const statusAfter = optStr(itemRow, "status_after");
      const blockedByBefore = parseJsonWithSchema(
        optStr(itemRow, "blocked_by_before_json"),
        stringArraySchema,
      );
      const blockedByAfter = parseJsonWithSchema(
        optStr(itemRow, "blocked_by_after_json"),
        stringArraySchema,
      );
      const contentBlobHash = optStr(itemRow, "content_blob_hash");
      const error = parseJsonWithSchema(
        optStr(itemRow, "error_json"),
        archivedTicketErrorSchema,
      );
      const content =
        includeContent && contentBlobHash !== undefined
          ? this.#readBlobText(contentBlobHash)
          : undefined;
      return {
        changeId: reqStr(itemRow, "change_id"),
        seq: reqNum(itemRow, "seq"),
        ...(ref !== undefined ? { ref } : {}),
        ticketId: reqStr(itemRow, "ticket_id"),
        ...(filePath !== undefined ? { filePath } : {}),
        fileState: archivedTicketFileStateSchema.parse(
          reqStr(itemRow, "file_state"),
        ),
        historyState: ticketHistoryStateSchema.parse(
          reqStr(itemRow, "history_state"),
        ),
        ...(statusBefore !== undefined ? { statusBefore } : {}),
        ...(statusAfter !== undefined ? { statusAfter } : {}),
        ...(blockedByBefore !== undefined ? { blockedByBefore } : {}),
        ...(blockedByAfter !== undefined ? { blockedByAfter } : {}),
        ...(contentBlobHash !== undefined ? { contentBlobHash } : {}),
        ...(content !== undefined ? { content } : {}),
        ...(error !== undefined ? { error } : {}),
      };
    });

    const graphConfig = parseJsonWithSchema(
      optStr(row, "graph_config_json"),
      ticketObservationGraphConfigSchema,
    );
    const previousTicketGraphId = optStr(row, "previous_ticket_graph_id");
    const manifestTicketIds = parseJsonWithSchema(
      optStr(row, "manifest_ticket_ids_json"),
      stringArraySchema,
    );
    const gaps = parseJsonWithSchema(
      optStr(row, "gaps_json"),
      z.array(archivedTicketGapSchema),
    );
    const origin = this.#projectTicketOrigin(row);

    return {
      factId: reqStr(row, "fact_id"),
      observationId: reqStr(row, "observation_id"),
      nodeId: reqStr(row, "node_id"),
      ticketGraphId: reqStr(row, "ticket_graph_id"),
      operation: ticketObservationOperationSchema.parse(
        reqStr(row, "operation"),
      ),
      replica: {
        copyRoot: reqStr(row, "copy_root"),
        configPath: reqStr(row, "config_path"),
      },
      ...(graphConfig !== undefined ? { graphConfig } : {}),
      ...(previousTicketGraphId !== undefined ? { previousTicketGraphId } : {}),
      observedAt: reqStr(row, "observed_at"),
      receivedAt: reqStr(row, "received_at"),
      contentSha256: reqStr(row, "content_sha256"),
      completeness: archivedTicketObservationCompletenessSchema.parse(
        reqStr(row, "completeness"),
      ),
      ...(manifestTicketIds !== undefined ? { manifestTicketIds } : {}),
      ...(gaps !== undefined ? { gaps } : {}),
      ...(origin !== undefined ? { ticketChangeOrigin: origin } : {}),
      items,
    };
  }

  /**
   * Lists confirmed written ticket changes (`file_state = 'written'`) linked to
   * a given turn or session via `ticketChangeOrigin`, ordered ascending by
   * `(observed_at_ms, change_id)`. Returns `undefined` only when the target
   * turn/session exists in neither the execution tables nor the origin index.
   */
  listOriginTicketChanges(
    scope: "turn" | "session",
    scopeId: string,
    query: HubOriginTicketChangesQuery,
  ): HubOriginTicketChangesPageResponse | undefined {
    const exists =
      scope === "turn"
        ? this.#db
            .prepare("SELECT 1 FROM hub_turns WHERE turn_id = ? LIMIT 1")
            .get(scopeId) !== undefined ||
          this.#db
            .prepare(
              "SELECT 1 FROM hub_turn_observations WHERE turn_id = ? LIMIT 1",
            )
            .get(scopeId) !== undefined ||
          this.#db
            .prepare(
              "SELECT 1 FROM hub_ticket_items WHERE origin_turn_id = ? LIMIT 1",
            )
            .get(scopeId) !== undefined
        : this.#db
            .prepare("SELECT 1 FROM hub_sessions WHERE session_id = ? LIMIT 1")
            .get(scopeId) !== undefined ||
          this.#db
            .prepare(
              "SELECT 1 FROM hub_session_events WHERE session_id = ? LIMIT 1",
            )
            .get(scopeId) !== undefined ||
          this.#db
            .prepare(
              "SELECT 1 FROM hub_ticket_items WHERE origin_session_id = ? LIMIT 1",
            )
            .get(scopeId) !== undefined;
    if (!exists) {
      return undefined;
    }

    if (query.cursor !== undefined) {
      const parsed = decodeCursor(
        query.cursor,
        originTicketChangesCursorSchema,
      );
      if (parsed.scope !== scope || parsed.scopeId !== scopeId) {
        throw new InvalidCursorError(
          "Pagination cursor belongs to a different turn or session scope.",
        );
      }
    }

    const originColumn =
      scope === "turn" ? "i.origin_turn_id" : "i.origin_session_id";
    const includeContent = query.includeContent === "true";
    const rows = this.#db
      .prepare(
        `SELECT i.*, o.config_path
         FROM hub_ticket_items i
         JOIN hub_ticket_observations o ON o.fact_id = i.observation_fact_id
         WHERE ${originColumn} = ? AND i.file_state = 'written'
         ORDER BY i.observed_at_ms ASC, i.change_id ASC`,
      )
      .all(scopeId)
      .map(asPlainRow);

    const mapped: HubOriginTicketChangeItem[] = [];
    for (const row of rows) {
      const origin = this.#projectTicketOrigin(row);
      if (origin === undefined) {
        continue;
      }
      const filePath = optStr(row, "file_path");
      const statusBefore = optStr(row, "status_before");
      const statusAfter = optStr(row, "status_after");
      const blockedByBefore = parseJsonWithSchema(
        optStr(row, "blocked_by_before_json"),
        stringArraySchema,
      );
      const blockedByAfter = parseJsonWithSchema(
        optStr(row, "blocked_by_after_json"),
        stringArraySchema,
      );
      const contentBlobHash = optStr(row, "content_blob_hash");
      const content =
        includeContent && contentBlobHash !== undefined
          ? this.#readBlobText(contentBlobHash)
          : undefined;
      mapped.push({
        changeId: reqStr(row, "change_id"),
        observationFactId: reqStr(row, "observation_fact_id"),
        nodeId: reqStr(row, "node_id"),
        ticketGraphId: reqStr(row, "ticket_graph_id"),
        ticketId: reqStr(row, "ticket_id"),
        operation: ticketObservationOperationSchema.parse(
          reqStr(row, "operation"),
        ),
        observedAt: reqStr(row, "observed_at"),
        replica: {
          copyRoot: reqStr(row, "copy_root"),
          configPath: reqStr(row, "config_path"),
        },
        ...(filePath !== undefined ? { filePath } : {}),
        fileState: archivedTicketFileStateSchema.parse(
          reqStr(row, "file_state"),
        ),
        historyState: ticketHistoryStateSchema.parse(
          reqStr(row, "history_state"),
        ),
        ...(statusBefore !== undefined ? { statusBefore } : {}),
        ...(statusAfter !== undefined ? { statusAfter } : {}),
        ...(blockedByBefore !== undefined ? { blockedByBefore } : {}),
        ...(blockedByAfter !== undefined ? { blockedByAfter } : {}),
        ...(contentBlobHash !== undefined ? { contentBlobHash } : {}),
        ...(content !== undefined ? { content } : {}),
        ticketChangeOrigin: origin,
      });
    }

    const page = paginateSorted({
      items: mapped,
      cursor: query.cursor,
      limit: query.limit,
      cursorSchema: originTicketChangesCursorSchema,
      isAfterCursor: (item, key) => {
        const ms = toEpochMs(item.observedAt);
        if (ms !== key.observedAtMs) {
          return ms > key.observedAtMs;
        }
        return compareStrings(item.changeId, key.changeId) > 0;
      },
      toCursorKey: (item) => ({
        kind: "origin_ticket_changes" as const,
        scope,
        scopeId,
        observedAtMs: toEpochMs(item.observedAt),
        changeId: item.changeId,
      }),
    });

    return {
      scope,
      scopeId,
      items: page.items,
      totalCount: page.totalCount,
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    };
  }

  /**
   * Streams v2 `ticket_graph_observation` and `ticket_change` export records
   * strictly from `hub_ticket_observations` and `hub_ticket_items` (plus
   * decompressed UTF-8 Markdown from `hub_blobs`), ordered ascending by
   * original `(observed_at_ms, fact_id)` within the closed `[from, to]` window.
   */
  *iterateTicketExportRecords(
    query: HubExportTicketsQuery = {},
  ): Generator<TicketExportRecord, void, void> {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.nodeId !== undefined) {
      where.push("node_id = ?");
      params.push(query.nodeId);
    }
    if (query.ticketGraphId !== undefined) {
      where.push("ticket_graph_id = ?");
      params.push(query.ticketGraphId);
    }
    if (query.from !== undefined) {
      where.push("observed_at_ms >= ?");
      params.push(toEpochMs(query.from));
    }
    if (query.to !== undefined) {
      where.push("observed_at_ms <= ?");
      params.push(toEpochMs(query.to));
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const obsRows = this.#db
      .prepare(
        `SELECT *
         FROM hub_ticket_observations
         ${whereSql}
         ORDER BY observed_at_ms ASC, fact_id ASC`,
      )
      .all(...params)
      .map(asPlainRow);

    const itemStmt = this.#db.prepare(
      `SELECT *
       FROM hub_ticket_items
       WHERE observation_fact_id = ?
       ORDER BY seq ASC`,
    );

    const seenFactIds = new Set<string>();
    const seenChangeIds = new Set<string>();

    for (const row of obsRows) {
      const factId = reqStr(row, "fact_id");
      if (seenFactIds.has(factId)) {
        continue;
      }
      seenFactIds.add(factId);

      const nodeId = reqStr(row, "node_id");
      const ticketGraphId = reqStr(row, "ticket_graph_id");
      const observedAt = reqStr(row, "observed_at");
      const operation = ticketObservationOperationSchema.parse(
        reqStr(row, "operation"),
      );
      const replica = {
        copyRoot: reqStr(row, "copy_root"),
        configPath: reqStr(row, "config_path"),
      };
      const graphConfig = parseJsonWithSchema(
        optStr(row, "graph_config_json"),
        ticketObservationGraphConfigSchema,
      );
      const previousTicketGraphId = optStr(row, "previous_ticket_graph_id");
      const manifestTicketIds = parseJsonWithSchema(
        optStr(row, "manifest_ticket_ids_json"),
        stringArraySchema,
      );
      const gaps = parseJsonWithSchema(
        optStr(row, "gaps_json"),
        z.array(archivedTicketGapSchema),
      );
      const origin = this.#projectTicketOrigin(row);
      const completeness = archivedTicketObservationCompletenessSchema.parse(
        reqStr(row, "completeness"),
      );

      yield {
        schemaVersion: 2,
        recordType: "ticket_graph_observation",
        factId,
        observationId: reqStr(row, "observation_id") as `obs_${string}`,
        nodeId,
        ticketGraphId: ticketGraphId as `tg_${string}`,
        observedAt,
        contentSha256: reqStr(row, "content_sha256"),
        operation,
        replica,
        ...(graphConfig !== undefined ? { graphConfig } : {}),
        ...(previousTicketGraphId !== undefined
          ? { previousTicketGraphId: previousTicketGraphId as `tg_${string}` }
          : {}),
        completeness,
        ...(completeness === "complete_manifest" &&
        manifestTicketIds !== undefined
          ? { manifestTicketIds }
          : {}),
        ...(gaps !== undefined ? { gaps } : {}),
        ...(origin !== undefined ? { ticketChangeOrigin: origin } : {}),
      };

      const itemRows = itemStmt.all(factId).map(asPlainRow);
      for (const itemRow of itemRows) {
        const changeId = reqStr(itemRow, "change_id");
        if (seenChangeIds.has(changeId)) {
          continue;
        }
        seenChangeIds.add(changeId);

        const ref = optStr(itemRow, "ref");
        const filePath = optStr(itemRow, "file_path");
        const statusBefore = optStr(itemRow, "status_before");
        const statusAfter = optStr(itemRow, "status_after");
        const blockedByBefore = parseJsonWithSchema(
          optStr(itemRow, "blocked_by_before_json"),
          stringArraySchema,
        );
        const blockedByAfter = parseJsonWithSchema(
          optStr(itemRow, "blocked_by_after_json"),
          stringArraySchema,
        );
        const contentBlobHash = optStr(itemRow, "content_blob_hash");
        const markdownText =
          contentBlobHash !== undefined
            ? this.#readBlobText(contentBlobHash)
            : undefined;
        const error = parseJsonWithSchema(
          optStr(itemRow, "error_json"),
          archivedTicketErrorSchema,
        );
        const itemOrigin = this.#projectTicketOrigin(itemRow);

        yield {
          schemaVersion: 2,
          recordType: "ticket_change",
          changeId,
          observationFactId: factId,
          nodeId,
          ticketGraphId: ticketGraphId as `tg_${string}`,
          ticketId: reqStr(itemRow, "ticket_id"),
          seq: reqNum(itemRow, "seq"),
          ...(ref !== undefined ? { ref } : {}),
          observedAt: reqStr(itemRow, "observed_at"),
          replica,
          operation,
          ...(filePath !== undefined ? { filePath } : {}),
          fileState: archivedTicketFileStateSchema.parse(
            reqStr(itemRow, "file_state"),
          ),
          historyState: ticketHistoryStateSchema.parse(
            reqStr(itemRow, "history_state"),
          ),
          ...(statusBefore !== undefined ? { statusBefore } : {}),
          ...(statusAfter !== undefined ? { statusAfter } : {}),
          ...(blockedByBefore !== undefined ? { blockedByBefore } : {}),
          ...(blockedByAfter !== undefined ? { blockedByAfter } : {}),
          ...(markdownText !== undefined ? { markdownText } : {}),
          ...(error !== undefined ? { error } : {}),
          ...(itemOrigin !== undefined
            ? { ticketChangeOrigin: itemOrigin }
            : {}),
        };
      }
    }
  }

  /** Returns whether at least one archived observation exists for `ticketGraphId`. */
  hasTicketGraph(ticketGraphId: string): boolean {
    const row = this.#db
      .prepare(
        "SELECT 1 FROM hub_ticket_observations WHERE ticket_graph_id = ? LIMIT 1",
      )
      .get(ticketGraphId);
    return row !== undefined;
  }

  /**
   * Streams a self-contained v2 `archive.jsonl` view for one ticket graph:
   * all archived observations and ticket changes across every node/replica,
   * followed strictly by archived turns directly linked via
   * `hub_ticket_items (file_state = 'written' AND origin_turn_id IS NOT NULL)`
   * and their deduplicated session contexts, observations, milestones, tool
   * calls, transcript entries, sparse usage ledgers, and referenced quota
   * snapshots. Unrelated turns (same session read-only turns, `dispatchOrigin`
   * relatives, prompt mentions, overlapping timestamps, or failed writes) are
   * never pulled in.
   */
  *iterateTicketGraphExportRecords(
    ticketGraphId: string,
  ): Generator<ArchiveExportRecord, void, void> {
    if (!this.hasTicketGraph(ticketGraphId)) {
      return;
    }

    // Step 2: emit full archived ticket graph history across all nodes and replicas.
    yield* this.iterateTicketExportRecords({ ticketGraphId });

    // Step 3: strictly extract unique write-origin turn IDs for written items in this graph.
    const writeTurnIds = this.#db
      .prepare(
        `SELECT DISTINCT origin_turn_id
         FROM hub_ticket_items
         WHERE ticket_graph_id = ? AND file_state = 'written' AND origin_turn_id IS NOT NULL`,
      )
      .all(ticketGraphId)
      .map((row) => reqStr(asPlainRow(row), "origin_turn_id"));

    if (writeTurnIds.length === 0) {
      return;
    }

    // Step 4: emit deduplicated session contexts and archived write turns with linked evidence.
    const archivedTurns = this.#loadRowsByStringColumn(
      "hub_turns",
      "turn_id",
      writeTurnIds,
    )
      .map((row) => this.#projectTurn(row))
      .toSorted(
        (left, right) =>
          toEpochMs(left.startedAt) - toEpochMs(right.startedAt) ||
          compareStrings(left.turnId, right.turnId),
      );

    if (archivedTurns.length === 0) {
      return;
    }

    const sessionIds = [
      ...new Set(archivedTurns.map((turn) => turn.sessionId)),
    ];
    const sessionRows = this.#loadRowsByStringColumn(
      "hub_sessions",
      "session_id",
      sessionIds,
    );
    const emittedSessionIds = new Set<string>();
    const sessionNodeIds = new Map<string, string>();
    const sessions = sessionRows
      .map((row) => this.#projectSession(row))
      .toSorted((left, right) =>
        compareStrings(left.sessionId, right.sessionId),
      );
    for (const session of sessions) {
      if (emittedSessionIds.has(session.sessionId)) {
        continue;
      }
      emittedSessionIds.add(session.sessionId);
      sessionNodeIds.set(session.sessionId, session.nodeId);
      yield this.#toArchiveSessionRecord(session);
    }

    const emittedTurnIds = new Set<string>();
    const emittedFactIds = new Set<string>();
    const emittedMilestoneIds = new Set<string>();
    const emittedToolCallKeys = new Set<string>();
    const emittedEntryIds = new Set<string>();
    const emittedLedgerIds = new Set<string>();
    const emittedSnapshotIds = new Set<string>();
    const referencedQuotaSnapshotIds = new Set<string>();

    const selectFallbackTurnNodeStmt = this.#db.prepare(
      `SELECT node_id FROM hub_turn_observations
       WHERE turn_id = ?
       ORDER BY observed_at_ms ASC, fact_id ASC
       LIMIT 1`,
    );
    const selectTurnObsStmt = this.#db.prepare(
      `SELECT fact_id, node_id, session_id, turn_id, observed_at, content_sha256, payload_json
       FROM hub_turn_observations
       WHERE turn_id = ?
       ORDER BY observed_at_ms ASC, fact_id ASC`,
    );
    const selectTurnMilestonesStmt = this.#db.prepare(
      `SELECT fact_id, node_id, payload_json
       FROM hub_facts
       WHERE fact_type = 'milestone'
         AND json_extract(subject_json, '$.turnId') = ?
       ORDER BY CAST(json_extract(payload_json, '$.sequence') AS INTEGER) ASC,
                observed_at_ms ASC,
                fact_id ASC`,
    );
    const selectTurnToolCallsStmt = this.#db.prepare(
      `SELECT * FROM hub_tool_calls
       WHERE session_id = ? AND turn_id = ?
       ORDER BY started_at_ms ASC, tool_call_id ASC`,
    );
    const selectTurnToolObsStmt = this.#db.prepare(
      `SELECT fact_id, node_id, session_id, turn_id, tool_call_id, observed_at, content_sha256, payload_json
       FROM hub_tool_call_observations
       WHERE session_id = ? AND turn_id = ?
       ORDER BY observed_at_ms ASC, fact_id ASC`,
    );
    const selectTurnTranscriptFactsStmt = this.#db.prepare(
      `SELECT fact_id, node_id, subject_json, payload_json
       FROM hub_facts
       WHERE fact_type = 'transcript_entry'
         AND json_extract(subject_json, '$.turnId') = ?
       ORDER BY CAST(json_extract(payload_json, '$.sequence') AS INTEGER) ASC,
                observed_at_ms ASC,
                fact_id ASC`,
    );
    const selectTxByEntryIdStmt = this.#db.prepare(
      "SELECT * FROM hub_transcript_entries WHERE entry_id = ?",
    );
    const selectTurnLedgersStmt = this.#db.prepare(
      `SELECT fact_id, payload_json
       FROM hub_facts
       WHERE fact_type = 'usage_ledger'
         AND json_extract(subject_json, '$.turnId') = ?
       ORDER BY observed_at_ms ASC, fact_id ASC`,
    );

    for (const turn of archivedTurns) {
      if (emittedTurnIds.has(turn.turnId)) {
        continue;
      }
      let turnNodeId = sessionNodeIds.get(turn.sessionId);
      if (turnNodeId === undefined) {
        const fallbackRow = selectFallbackTurnNodeStmt.get(turn.turnId);
        if (fallbackRow !== undefined) {
          turnNodeId = reqStr(asPlainRow(fallbackRow), "node_id");
        }
      }
      if (turnNodeId === undefined) {
        continue;
      }

      emittedTurnIds.add(turn.turnId);
      yield this.#toArchiveTurnRecord(turn, turnNodeId);

      // All turn_observation facts for this write turn (e.g., running + completed).
      for (const rawRow of selectTurnObsStmt.all(turn.turnId)) {
        const row = asPlainRow(rawRow);
        const factId = reqStr(row, "fact_id");
        if (emittedFactIds.has(factId)) {
          continue;
        }
        emittedFactIds.add(factId);
        const payload = turnObservationPayloadSchema.parse(
          JSON.parse(reqStr(row, "payload_json")),
        );
        yield this.#toArchiveTurnObservationRecord({
          factId,
          nodeId: reqStr(row, "node_id"),
          sessionId: reqStr(row, "session_id"),
          turnId: reqStr(row, "turn_id"),
          observedAt: reqStr(row, "observed_at"),
          contentSha256: reqStr(row, "content_sha256"),
          payload,
        });
      }

      // All milestones belonging to this write turn.
      for (const rawRow of selectTurnMilestonesStmt.all(turn.turnId)) {
        const row = asPlainRow(rawRow);
        const factId = reqStr(row, "fact_id");
        if (emittedFactIds.has(factId)) {
          continue;
        }
        const milestone = milestoneEventSchema.parse(
          JSON.parse(reqStr(row, "payload_json")),
        );
        if (emittedMilestoneIds.has(milestone.milestoneId)) {
          continue;
        }
        emittedFactIds.add(factId);
        emittedMilestoneIds.add(milestone.milestoneId);
        yield {
          schemaVersion: 2,
          recordType: "milestone",
          factId,
          nodeId: reqStr(row, "node_id"),
          ...milestone,
        };
      }

      // Tool calls and their observations for this write turn.
      const toolRows = selectTurnToolCallsStmt
        .all(turn.sessionId, turn.turnId)
        .map(asPlainRow);
      if (toolRows.length > 0) {
        const childrenByParent = this.#loadChildToolCallIdsByParent(
          turn.sessionId,
          toolRows.map((row) => reqStr(row, "tool_call_id")),
        );
        for (const toolRow of toolRows) {
          const toolCall = this.#projectToolCall(toolRow);
          const key = `${toolCall.sessionId}\0${toolCall.toolCallId}`;
          if (emittedToolCallKeys.has(key)) {
            continue;
          }
          emittedToolCallKeys.add(key);
          yield {
            schemaVersion: 2,
            recordType: "tool_call",
            ...toolCall,
            childToolCallIds: childrenByParent.get(toolCall.toolCallId) ?? [],
          };
        }
      }

      for (const rawRow of selectTurnToolObsStmt.all(
        turn.sessionId,
        turn.turnId,
      )) {
        const row = asPlainRow(rawRow);
        const factId = reqStr(row, "fact_id");
        if (emittedFactIds.has(factId)) {
          continue;
        }
        emittedFactIds.add(factId);
        const toolCall = toolCallSchema.parse(
          JSON.parse(reqStr(row, "payload_json")),
        );
        yield {
          schemaVersion: 2,
          recordType: "tool_call_observation",
          factId,
          nodeId: reqStr(row, "node_id"),
          sessionId: reqStr(row, "session_id"),
          turnId: reqStr(row, "turn_id"),
          toolCallId: reqStr(row, "tool_call_id"),
          observedAt: reqStr(row, "observed_at"),
          contentSha256: reqStr(row, "content_sha256"),
          toolCall,
        };
      }

      // Transcript entries belonging to this write turn (never embedding usageLedger).
      for (const rawRow of selectTurnTranscriptFactsStmt.all(turn.turnId)) {
        const row = asPlainRow(rawRow);
        const factId = reqStr(row, "fact_id");
        if (emittedFactIds.has(factId)) {
          continue;
        }
        const subject = JSON.parse(reqStr(row, "subject_json")) as Record<
          string,
          unknown
        >;
        const entryId = String(subject.entryId);
        if (emittedEntryIds.has(entryId)) {
          continue;
        }
        emittedFactIds.add(factId);
        emittedEntryIds.add(entryId);
        const txRaw = selectTxByEntryIdStmt.get(entryId);
        const entry =
          txRaw !== undefined
            ? this.#hydrateTranscriptRecord(asPlainRow(txRaw))
            : transcriptRecordSchema.parse(
                JSON.parse(reqStr(row, "payload_json")),
              );
        yield this.#buildArchiveTranscriptRecord({
          factId,
          nodeId: reqStr(row, "node_id"),
          entry,
        });
      }

      // Sparse usage_ledger entries for this write turn (strictly once per ledgerId).
      for (const rawRow of selectTurnLedgersStmt.all(turn.turnId)) {
        const row = asPlainRow(rawRow);
        const factId = reqStr(row, "fact_id");
        if (emittedFactIds.has(factId)) {
          continue;
        }
        const entry = usageLedgerEntrySchema.parse(
          JSON.parse(reqStr(row, "payload_json")),
        );
        if (emittedLedgerIds.has(entry.ledgerId)) {
          continue;
        }
        emittedFactIds.add(factId);
        emittedLedgerIds.add(entry.ledgerId);
        if (entry.quotaSnapshotId !== undefined) {
          referencedQuotaSnapshotIds.add(entry.quotaSnapshotId);
        }
        yield {
          schemaVersion: 2,
          recordType: "usage_ledger",
          factId,
          ...entry,
        };
      }
    }

    // Deduplicated quota_snapshot records referenced by emitted usage_ledger rows.
    yield* this.#iterateReferencedQuotaSnapshots(
      referencedQuotaSnapshotIds,
      emittedSnapshotIds,
      emittedFactIds,
    );
  }
}
