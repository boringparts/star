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
  KNOWN_TRANSCRIPT_RECORD_KEYS,
  agentSessionLifecycleSchema,
  archiveModeSchema,
  assembleExportRecord,
  buildToolCallDetail,
  canonicalJsonEqual,
  canonicalSha256,
  daemonDiagnosticsSchema,
  DEFAULT_MILESTONES_TAIL,
  DEFAULT_PAGE_LIMIT,
  deriveAgentSessionSummary,
  deriveReplyDeliveryStatus,
  effortSelectionSchema,
  executionTargetSchema,
  executionTargetsEqual,
  isTerminalToolCallStatus,
  isTerminalTurnStatus,
  MAX_MILESTONE_AFTER_SEQ,
  MAX_MILESTONES_TAIL,
  MAX_PAGE_LIMIT,
  mergeNodeHarnesses,
  mergeObservationGaps,
  mergeObservedTargetsForExport,
  milestoneKindSchema,
  observationGapSchema,
  quotaWindowSchema,
  rawCatalogSchema,
  replyDeliveryStatusSchema,
  sanitizeExtraRecordFields,
  sessionIdSchema,
  targetDivergenceSchema,
  tokenUsageSchema,
  toolCallStatusRank,
  toolCallStatusSchema,
  transcriptAttachmentRefSchema,
  transcriptCompletenessSchema,
  transcriptEntryKindSchema,
  transcriptEntryRoleSchema,
  turnErrorSchema,
  turnStatusSchema,
  usageCostSchema,
  workspaceSchema,
  type AgentSession,
  type AgentSessionLifecycle,
  type DaemonDiagnostics,
  type ExecutionTarget,
  type HubCatalogModelItem,
  type HubDiagnostics,
  type HubExportJsonlQuery,
  type HubExportRecord,
  type HubIngestAttachment,
  type HubIngestBatchAck,
  type HubIngestBatchRequest,
  type HubIngestFactKind,
  type HubMilestonesListResponse,
  type HubMilestonesQuery,
  type HubModelsQuery,
  type HubModelsResponse,
  type HubNodeDetailResponse,
  type HubNodeDiagnosticsSnapshot,
  type HubNodeSummary,
  type HubNodesQuery,
  type HubNodesResponse,
  type HubRecordCounts,
  type HubSessionDetailResponse,
  type HubSessionListItem,
  type HubSessionsQuery,
  type HubSessionsResponse,
  type HubTurnDetailResponse,
  type HubTurnSessionContext,
  type LedgerPageResponse,
  type MilestoneEvent,
  type ObservedTarget,
  type PaginationQuery,
  type QuotaSnapshot,
  type RawCatalog,
  type TargetDivergence,
  type ToolCall,
  type ToolCallDetailResponse,
  type ToolsPageResponse,
  type TranscriptAttachmentRef,
  type TranscriptEntryIndex,
  type TranscriptPageResponse,
  type TranscriptRecord,
  type TranscriptToolCall,
  type Turn,
  type TurnStatus,
  type TurnSummary,
  type TurnsPageResponse,
  type UsageLedgerEntry,
  type Workspace,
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

type SqlRow = Record<string, unknown>;

const GZIP_MIN_BYTES = 64;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/iu;
const FORBIDDEN_EXTRA_KEYS = new Set<string>([
  "__proto__",
  "constructor",
  "prototype",
]);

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

const sessionsCursorSchema = z.strictObject({
  kind: z.literal("sessions"),
  createdAtMs: z.number().finite(),
  createdAt: z.string().min(1),
  sessionId: z.string().min(1),
});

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

const turnsCursorSchema = z.strictObject({
  kind: z.literal("turns"),
  scope: z.literal("session"),
  scopeId: sessionIdSchema,
  turnSeq: z.number().int().positive(),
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

class BatchValidationAbortError extends Error {}

class BatchConflictAbortError extends Error {
  readonly conflicts: HubIngestBatchAck["conflicts"];

  constructor(conflicts: HubIngestBatchAck["conflicts"]) {
    super("Ingest batch rejected due to immutable or ownership conflicts.");
    this.conflicts = conflicts;
  }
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

function normalizeExecutionTarget(target: ExecutionTarget): ExecutionTarget {
  return {
    harness: target.harness,
    model: target.model,
    ...(target.effort !== undefined ? { effort: target.effort } : {}),
  };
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

function normalizeSessionForHash(
  session: AgentSession,
): Record<string, unknown> {
  const observedTarget = normalizeObservedTarget(session.observedTarget);
  return {
    sessionId: session.sessionId,
    nodeId: session.nodeId,
    lifecycle: session.lifecycle,
    executionTarget: normalizeExecutionTarget(session.executionTarget),
    effortSelection: session.effortSelection,
    ...(observedTarget !== undefined ? { observedTarget } : {}),
    workspace: session.workspace,
    archiveMode: session.archiveMode,
    ...(session.archiveHubUrl !== undefined
      ? { archiveHubUrl: session.archiveHubUrl }
      : {}),
    nativeContextRecoverable: session.nativeContextRecoverable,
    turnCount: session.turnCount,
    ...(session.latestTurnId !== undefined
      ? { latestTurnId: session.latestTurnId }
      : {}),
    ...(session.latestTurnStatus !== undefined
      ? { latestTurnStatus: session.latestTurnStatus }
      : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.closedAt !== undefined ? { closedAt: session.closedAt } : {}),
  };
}

function normalizeTargetDivergence(
  divergence: TargetDivergence | undefined,
): TargetDivergence | undefined {
  if (divergence === undefined) {
    return undefined;
  }
  const normalizedObserved = normalizeObservedTarget(divergence.observed) ?? {};
  return {
    requested: normalizeExecutionTarget(divergence.requested),
    observed: normalizedObserved,
    ...(divergence.reason !== undefined ? { reason: divergence.reason } : {}),
  };
}

function normalizeTurnForHash(
  turn: Turn,
  observedTarget: ObservedTarget | undefined,
): Record<string, unknown> {
  const normalizedObserved = normalizeObservedTarget(observedTarget);
  const normalizedDivergence = normalizeTargetDivergence(turn.targetDivergence);
  return {
    turnId: turn.turnId,
    sessionId: turn.sessionId,
    turnSeq: turn.turnSeq,
    status: turn.status,
    replyDeliveryStatus: turn.replyDeliveryStatus,
    ...(turn.replyDeliveryDetail !== undefined
      ? { replyDeliveryDetail: turn.replyDeliveryDetail }
      : {}),
    requestedTarget: normalizeExecutionTarget(turn.requestedTarget),
    effortSelection: turn.effortSelection,
    ...(normalizedObserved !== undefined
      ? { observedTarget: normalizedObserved }
      : {}),
    ...(normalizedDivergence !== undefined
      ? { targetDivergence: normalizedDivergence }
      : {}),
    ...(turn.promptText !== undefined ? { promptText: turn.promptText } : {}),
    ...(turn.resultText !== undefined ? { resultText: turn.resultText } : {}),
    ...(turn.error !== undefined ? { error: turn.error } : {}),
    hasTranscriptGap: turn.hasTranscriptGap,
    ...(turn.observationGaps !== undefined
      ? { observationGaps: turn.observationGaps }
      : {}),
    startedAt: turn.startedAt,
    ...(turn.endedAt !== undefined ? { endedAt: turn.endedAt } : {}),
  };
}

function normalizeTranscriptRecordForHash(
  entry: TranscriptRecord,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (FORBIDDEN_EXTRA_KEYS.has(key) || value === undefined) {
      continue;
    }
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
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

function validateBatchNodeOwnership(
  request: HubIngestBatchRequest,
): string | undefined {
  if (
    request.catalog !== undefined &&
    request.catalog.nodeId !== request.nodeId
  ) {
    return `Catalog nodeId '${request.catalog.nodeId}' does not match batch nodeId '${request.nodeId}'.`;
  }
  if (
    request.diagnostics !== undefined &&
    request.diagnostics.nodeId !== request.nodeId
  ) {
    return `Diagnostics nodeId '${request.diagnostics.nodeId}' does not match batch nodeId '${request.nodeId}'.`;
  }
  for (const item of request.sessions) {
    if (item.session.nodeId !== request.nodeId) {
      return `Session '${item.session.sessionId}' nodeId '${item.session.nodeId}' does not match batch nodeId '${request.nodeId}'.`;
    }
  }
  for (const item of request.usageLedger) {
    if (item.entry.nodeId !== request.nodeId) {
      return `Usage ledger '${item.entry.ledgerId}' nodeId '${item.entry.nodeId}' does not match batch nodeId '${request.nodeId}'.`;
    }
  }
  for (const snap of request.quotaSnapshots) {
    if (snap.nodeId !== request.nodeId) {
      return `Quota snapshot '${snap.snapshotId}' nodeId '${snap.nodeId}' does not match batch nodeId '${request.nodeId}'.`;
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
  "Upgrade order: (1) finish active turns, handle worktrees, and flush pending outbox entries with Star 0.2.0, then stop the old daemon and Hub; (2) deploy the new Hub with a fresh STAR_HUB_DB_PATH (default /data/hub-v2.sqlite); (3) start the new node with a fresh STAR_STATE_DIR (default <xdgData>/star-v2) and configure reporting; (4) switch readers to the new star-hub client.";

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
  | { readonly status: "current_v2" };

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
  | { readonly status: "current_v2" }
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
          `Refusing to open Star 0.2.0 (v1) Hub database '${dbPath}' (detected legacy table '${table}' without hub_meta). The existing database, WAL, and inline attachments were left untouched. ${HUB_UPGRADE_ORDER_HINT}`,
        );
      }
    }
    throw new HubStorageError(
      "HUB_STORAGE_GENERATION_MISMATCH",
      `Refusing to open Hub database '${dbPath}': database contains unrecognized tables without hub_meta. Use a fresh STAR_HUB_DB_PATH (default /data/hub-v2.sqlite).`,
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
  if (storageGeneration !== "2" || protocolVersion !== "2") {
    throw new HubStorageError(
      "HUB_STORAGE_GENERATION_MISMATCH",
      `Refusing to open Hub database '${dbPath}': expected hub_meta storage_generation='2' and archive_protocol_version='2' (found storage_generation=${storageGeneration === undefined ? "missing" : `'${storageGeneration}'`}, archive_protocol_version=${protocolVersion === undefined ? "missing" : `'${protocolVersion}'`}). Existing files were left untouched.`,
    );
  }
  return { status: "current_v2" };
}

/**
 * Zero-write pre-open probe verifying whether `dbPath` is fresh or a supported
 * generation-2 Hub archive database, rejecting symlinks, non-regular files,
 * orphan WAL/SHM files, Star 0.2.0 databases, and mismatched generations without
 * creating directories or modifying/creating `-wal`/`-shm` files.
 */
export function inspectHubStorageGeneration(
  dbPath: string,
): HubStorageGenerationInspection {
  let dbStat;
  let dbExists = true;
  try {
    dbStat = lstatSync(dbPath);
  } catch (error) {
    const code = getFsErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      dbExists = false;
    } else {
      throw new HubStorageError(
        "HUB_STORAGE_INVALID_PATH",
        `Failed inspecting Hub database path '${dbPath}': ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }
  }

  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;

  if (!dbExists) {
    if (pathExistsNoFollow(walPath) || pathExistsNoFollow(shmPath)) {
      throw new HubStorageError(
        "HUB_STORAGE_INCOMPLETE_WAL",
        `Refusing to initialize missing Hub database '${dbPath}' because orphan WAL/SHM files exist alongside it. Preserve or inspect those files and choose a fresh STAR_HUB_DB_PATH.`,
      );
    }
    return { status: "fresh" };
  }

  if (dbStat!.isSymbolicLink() || !dbStat!.isFile()) {
    throw new HubStorageError(
      "HUB_STORAGE_INVALID_PATH",
      `Refusing to open Hub database '${dbPath}': target must be a regular file (symbolic links and directories are not allowed).`,
    );
  }

  if (dbStat!.size === 0) {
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

  if (probeResult.status === "current_v2") {
    return { status: "current_v2" };
  }

  if (walSize === 0) {
    throw new HubStorageError(
      "HUB_STORAGE_GENERATION_MISMATCH",
      `Refusing to open Hub database '${dbPath}': file is non-empty but contains no hub_meta table.`,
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
    if (walResult.status === "current_v2") {
      return { status: "current_v2" };
    }
    throw new HubStorageError(
      "HUB_STORAGE_GENERATION_MISMATCH",
      `Refusing to open Hub database '${dbPath}': database and WAL contain no hub_meta table.`,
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

      CREATE INDEX IF NOT EXISTS idx_hub_usage_turn
        ON hub_usage_ledger (turn_id, observed_at_ms ASC, ledger_id ASC);
    `);

    this.#ensureColumn("hub_sessions", "reclaimed_at", "TEXT");
    this.#ensureColumn("hub_sessions", "reclaimed_commit_hash", "TEXT");
    this.#ensureColumn("hub_sessions", "preserved_git_ref", "TEXT");
    this.#ensureColumn("hub_turns", "target_divergence_json", "TEXT");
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
      insertMeta.run("storage_generation", "2");
      insertMeta.run("archive_protocol_version", "2");
      insertMeta.run("initialized_at", new Date().toISOString());
      this.#db.exec("PRAGMA user_version = 2;");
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

  #checkSessionNodeOwnershipConflictInTx(options: {
    readonly sessionId: string;
    readonly nodeId: string;
    readonly factKind: HubIngestFactKind;
    readonly factId: string;
    readonly incomingFactHash: string;
    readonly conflicts: HubIngestBatchAck["conflicts"][number][];
  }): boolean {
    const existing = this.#db
      .prepare(
        "SELECT node_id, fact_hash FROM hub_sessions WHERE session_id = ?",
      )
      .get(options.sessionId);
    if (existing !== undefined) {
      const row = asPlainRow(existing);
      const owner = reqStr(row, "node_id");
      if (owner !== options.nodeId) {
        options.conflicts.push({
          factKind: options.factKind,
          factId: options.factId,
          existingFactHash: reqStr(row, "fact_hash"),
          incomingFactHash: options.incomingFactHash,
        });
        return true;
      }
    }
    return false;
  }

  /**
   * Persists a node ingest batch in one `BEGIN IMMEDIATE` transaction in the
   * strict order: blobs -> attachments -> node snapshots -> sessions -> turns
   * -> toolCalls -> transcriptEntries -> milestones -> usageLedger.
   */
  ingestBatch(request: HubIngestBatchRequest): HubIngestResult {
    const ownershipError = validateBatchNodeOwnership(request);
    if (ownershipError !== undefined) {
      return { ok: false, message: ownershipError };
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
      decodedBlobs.push({
        blobHash: blob.blobHash,
        byteLength: blob.byteLength,
        bytes: decoded,
        actualSha256: sha256Bytes(decoded),
      });
    }

    try {
      const ack = this.#inImmediateTransaction<HubIngestBatchAck>(() => {
        const receivedAt = nowIso();
        const acked: HubIngestBatchAck["acked"][number][] = [];
        const unconfirmed: HubIngestBatchAck["unconfirmed"][number][] = [];
        const conflicts: HubIngestBatchAck["conflicts"][number][] = [];
        const conflictedBlobHashes = new Set<string>();
        const conflictedAttachmentIds = new Set<string>();

        // 1. Blobs (must be durable before attachments or transcript entries).
        for (const blob of decodedBlobs) {
          const existing = this.#blobExists(blob.blobHash);
          if (existing !== undefined) {
            if (existing.rawSha256 === blob.actualSha256) {
              acked.push({
                factKind: "blob",
                factId: blob.blobHash,
                factHash: blob.actualSha256,
              });
            } else {
              conflictedBlobHashes.add(blob.blobHash);
              conflicts.push({
                factKind: "blob",
                factId: blob.blobHash,
                existingFactHash: existing.rawSha256,
                incomingFactHash: blob.actualSha256,
              });
            }
            continue;
          }
          if (
            SHA256_HEX_PATTERN.test(blob.blobHash) &&
            blob.actualSha256 !== blob.blobHash.toLowerCase()
          ) {
            throw new BatchValidationAbortError(
              `Blob '${blob.blobHash}' content SHA-256 '${blob.actualSha256}' does not match declared blobHash.`,
            );
          }
          this.#storeBlobBytes(blob.blobHash, blob.bytes, "binary", receivedAt);
          acked.push({
            factKind: "blob",
            factId: blob.blobHash,
            factHash: blob.actualSha256,
          });
        }

        // 2. Attachments.
        for (const att of request.attachments) {
          const attHash = canonicalSha256(att);
          if (
            this.#checkSessionNodeOwnershipConflictInTx({
              sessionId: att.sessionId,
              nodeId: request.nodeId,
              factKind: "attachment",
              factId: att.attachmentId,
              incomingFactHash: attHash,
              conflicts,
            })
          ) {
            conflictedAttachmentIds.add(att.attachmentId);
            continue;
          }
          this.#ingestAttachmentInTx({
            att,
            receivedAt,
            conflictedBlobHashes,
            conflictedAttachmentIds,
            acked,
            unconfirmed,
            conflicts,
          });
        }

        // 3. Node snapshots (heartbeat, diagnostics, catalog, quotaSnapshots).
        this.#ingestNodeSnapshotsInTx(request, acked, conflicts);

        // 4. Sessions.
        for (const item of request.sessions) {
          this.#ingestSessionInTx(item.session, acked, conflicts);
        }

        // 5. Turns.
        for (const item of request.turns) {
          const incomingObserved = mergeObservedTarget(
            item.turn.observedTarget,
            item.observedTarget,
          );
          const turnHash = canonicalSha256(
            normalizeTurnForHash(item.turn, incomingObserved),
          );
          if (
            this.#checkSessionNodeOwnershipConflictInTx({
              sessionId: item.turn.sessionId,
              nodeId: request.nodeId,
              factKind: "turn",
              factId: item.turn.turnId,
              incomingFactHash: turnHash,
              conflicts,
            })
          ) {
            continue;
          }
          this.#ingestTurnInTx({
            turn: item.turn,
            ...(item.observedTarget !== undefined
              ? { itemObservedTarget: item.observedTarget }
              : {}),
            receivedAt,
            acked,
            conflicts,
          });
        }

        // 6. Tool calls.
        for (const item of request.toolCalls) {
          const tcHash = canonicalSha256(item.toolCall);
          if (
            this.#checkSessionNodeOwnershipConflictInTx({
              sessionId: item.toolCall.sessionId,
              nodeId: request.nodeId,
              factKind: "tool_call",
              factId: item.toolCall.toolCallId,
              incomingFactHash: tcHash,
              conflicts,
            })
          ) {
            continue;
          }
          this.#ingestToolCallInTx(item.toolCall, acked, conflicts);
        }

        // 7. Transcript entries (refuse confirmation if content blob or inline attachment is missing).
        for (const item of request.transcriptEntries) {
          const entryHash = canonicalSha256(
            normalizeTranscriptRecordForHash(item.entry),
          );
          if (
            this.#checkSessionNodeOwnershipConflictInTx({
              sessionId: item.entry.sessionId,
              nodeId: request.nodeId,
              factKind: "transcript_entry",
              factId: item.entry.entryId,
              incomingFactHash: entryHash,
              conflicts,
            })
          ) {
            continue;
          }
          this.#ingestTranscriptEntryInTx({
            entry: item.entry,
            receivedAt,
            conflictedBlobHashes,
            conflictedAttachmentIds,
            acked,
            unconfirmed,
            conflicts,
          });
        }

        // 8. Milestones.
        for (const item of request.milestones) {
          const milestoneHash = canonicalSha256(item.milestone);
          if (
            this.#checkSessionNodeOwnershipConflictInTx({
              sessionId: item.milestone.sessionId,
              nodeId: request.nodeId,
              factKind: "milestone",
              factId: item.milestone.milestoneId,
              incomingFactHash: milestoneHash,
              conflicts,
            })
          ) {
            continue;
          }
          this.#ingestMilestoneInTx(item.milestone, acked, conflicts);
        }

        // 9. Usage ledger entries.
        for (const item of request.usageLedger) {
          const ledgerHash = canonicalSha256(item.entry);
          if (
            this.#checkSessionNodeOwnershipConflictInTx({
              sessionId: item.entry.sessionId,
              nodeId: request.nodeId,
              factKind: "usage_ledger",
              factId: item.entry.ledgerId,
              incomingFactHash: ledgerHash,
              conflicts,
            })
          ) {
            continue;
          }
          this.#ingestUsageLedgerInTx(item.entry, acked, conflicts);
        }

        if (conflicts.length > 0) {
          throw new BatchConflictAbortError(conflicts);
        }

        return { acked, unconfirmed, conflicts };
      });
      return { ok: true, ack };
    } catch (error) {
      if (error instanceof BatchConflictAbortError) {
        return {
          ok: true,
          ack: {
            acked: [],
            unconfirmed: [],
            conflicts: error.conflicts,
          },
        };
      }
      if (error instanceof BatchValidationAbortError) {
        return { ok: false, message: error.message };
      }
      throw error;
    }
  }

  #ingestAttachmentInTx(options: {
    readonly att: HubIngestAttachment;
    readonly receivedAt: string;
    readonly conflictedBlobHashes: ReadonlySet<string>;
    readonly conflictedAttachmentIds: Set<string>;
    readonly acked: HubIngestBatchAck["acked"][number][];
    readonly unconfirmed: HubIngestBatchAck["unconfirmed"][number][];
    readonly conflicts: HubIngestBatchAck["conflicts"][number][];
  }): void {
    const { att } = options;
    const factHash = canonicalSha256(att);
    const existingRaw = this.#db
      .prepare("SELECT fact_hash FROM hub_attachments WHERE attachment_id = ?")
      .get(att.attachmentId);

    if (existingRaw !== undefined) {
      const existingFactHash = reqStr(asPlainRow(existingRaw), "fact_hash");
      if (existingFactHash === factHash) {
        options.acked.push({
          factKind: "attachment",
          factId: att.attachmentId,
          factHash,
        });
      } else {
        options.conflictedAttachmentIds.add(att.attachmentId);
        options.conflicts.push({
          factKind: "attachment",
          factId: att.attachmentId,
          existingFactHash,
          incomingFactHash: factHash,
        });
      }
      return;
    }

    if (att.delivery === "inline_bytes") {
      const effectiveBlobHash = att.blobHash ?? att.sha256;
      if (
        effectiveBlobHash === undefined ||
        options.conflictedBlobHashes.has(effectiveBlobHash)
      ) {
        options.unconfirmed.push({
          factKind: "attachment",
          factId: att.attachmentId,
          reason: "MISSING_BLOB_OR_ATTACHMENT",
        });
        return;
      }
      const blobMeta = this.#blobExists(effectiveBlobHash);
      if (blobMeta === undefined) {
        options.unconfirmed.push({
          factKind: "attachment",
          factId: att.attachmentId,
          reason: "MISSING_BLOB_OR_ATTACHMENT",
        });
        return;
      }
      if (
        att.sha256 !== undefined &&
        SHA256_HEX_PATTERN.test(att.sha256) &&
        att.sha256.toLowerCase() !== blobMeta.rawSha256
      ) {
        throw new BatchValidationAbortError(
          `Attachment '${att.attachmentId}' sha256 does not match stored blob.`,
        );
      }
      this.#db
        .prepare(
          `INSERT INTO hub_attachments (
            attachment_id, fact_hash, session_id, turn_id, delivery,
            media_type, original_name, byte_length, sha256,
            relative_export_path, blob_hash, external_uri, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          att.attachmentId,
          factHash,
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
      options.acked.push({
        factKind: "attachment",
        factId: att.attachmentId,
        factHash,
      });
      return;
    }

    if (att.externalUri === undefined) {
      options.unconfirmed.push({
        factKind: "attachment",
        factId: att.attachmentId,
        reason: "MISSING_BLOB_OR_ATTACHMENT",
      });
      return;
    }

    this.#db
      .prepare(
        `INSERT INTO hub_attachments (
          attachment_id, fact_hash, session_id, turn_id, delivery,
          media_type, original_name, byte_length, sha256,
          relative_export_path, blob_hash, external_uri, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        att.attachmentId,
        factHash,
        att.sessionId,
        att.turnId ?? null,
        att.delivery,
        att.mediaType ?? null,
        att.originalName ?? null,
        att.byteLength ?? null,
        att.sha256 ?? null,
        att.relativeExportPath ?? null,
        att.externalUri,
        options.receivedAt,
      );
    options.acked.push({
      factKind: "attachment",
      factId: att.attachmentId,
      factHash,
    });
  }

  #ingestNodeSnapshotsInTx(
    request: HubIngestBatchRequest,
    acked: HubIngestBatchAck["acked"][number][],
    conflicts: HubIngestBatchAck["conflicts"][number][],
  ): void {
    const existingRaw = this.#db
      .prepare("SELECT * FROM hub_nodes WHERE node_id = ?")
      .get(request.nodeId);
    const existing =
      existingRaw !== undefined ? asPlainRow(existingRaw) : undefined;

    let nextHeartbeatAt = request.sentAt;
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

    if (request.diagnostics !== undefined) {
      const diagHash = canonicalSha256(request.diagnostics);
      if (
        nextDiagObservedAt === undefined ||
        compareIsoTimestamps(
          request.diagnostics.observedAt,
          nextDiagObservedAt,
        ) >= 0
      ) {
        nextDiagObservedAt = request.diagnostics.observedAt;
        nextDiagJson = JSON.stringify(request.diagnostics);
        if (
          compareIsoTimestamps(
            request.diagnostics.observedAt,
            nextHeartbeatAt,
          ) > 0
        ) {
          nextHeartbeatAt = request.diagnostics.observedAt;
        }
      }
      acked.push({
        factKind: "diagnostics",
        factId: request.nodeId,
        factHash: diagHash,
      });
    }

    let nextCatalogObservedAt =
      existing !== undefined
        ? optStr(existing, "catalog_observed_at")
        : undefined;
    let nextCatalogJson =
      existing !== undefined ? optStr(existing, "catalog_json") : undefined;

    if (request.catalog !== undefined) {
      const catalogHash = canonicalSha256(request.catalog);
      if (
        nextCatalogObservedAt === undefined ||
        compareIsoTimestamps(
          request.catalog.observedAt,
          nextCatalogObservedAt,
        ) >= 0
      ) {
        nextCatalogObservedAt = request.catalog.observedAt;
        nextCatalogJson = JSON.stringify(request.catalog);
      }
      acked.push({
        factKind: "catalog",
        factId: request.nodeId,
        factHash: catalogHash,
      });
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

    for (const snap of request.quotaSnapshots) {
      const factHash = canonicalSha256(snap);
      const existingSnapRaw = this.#db
        .prepare(
          "SELECT fact_hash FROM hub_quota_snapshots WHERE snapshot_id = ?",
        )
        .get(snap.snapshotId);
      if (existingSnapRaw !== undefined) {
        const existingFactHash = reqStr(
          asPlainRow(existingSnapRaw),
          "fact_hash",
        );
        if (existingFactHash === factHash) {
          acked.push({
            factKind: "quota_snapshot",
            factId: snap.snapshotId,
            factHash,
          });
        } else {
          conflicts.push({
            factKind: "quota_snapshot",
            factId: snap.snapshotId,
            existingFactHash,
            incomingFactHash: factHash,
          });
        }
        continue;
      }

      this.#db
        .prepare(
          `INSERT INTO hub_quota_snapshots (
            snapshot_id, fact_hash, node_id, harness, observed_at,
            observed_at_ms, auth_error, rate_limit_error, windows_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          snap.snapshotId,
          factHash,
          snap.nodeId,
          snap.harness,
          snap.observedAt,
          Date.parse(snap.observedAt),
          snap.authError ?? null,
          snap.rateLimitError ?? null,
          JSON.stringify(snap.windows),
        );
      acked.push({
        factKind: "quota_snapshot",
        factId: snap.snapshotId,
        factHash,
      });
    }
  }

  #ingestSessionInTx(
    session: AgentSession,
    acked: HubIngestBatchAck["acked"][number][],
    conflicts: HubIngestBatchAck["conflicts"][number][],
  ): void {
    const incomingObserved = normalizeObservedTarget(session.observedTarget);
    const incomingFactHash = canonicalSha256(normalizeSessionForHash(session));
    const existingRaw = this.#db
      .prepare("SELECT * FROM hub_sessions WHERE session_id = ?")
      .get(session.sessionId);

    if (existingRaw === undefined) {
      this.#db
        .prepare(
          `INSERT INTO hub_sessions (
            session_id, fact_hash, node_id, lifecycle, harness, model, effort,
            effort_selection, observed_harness_version, observed_provider,
            observed_model, observed_effort, observed_native_session_id,
            workspace_json, reclaimed_at, reclaimed_commit_hash, preserved_git_ref,
            archive_mode, archive_hub_url,
            native_context_recoverable, reported_turn_count,
            reported_latest_turn_id, reported_latest_turn_status,
            created_at, updated_at, closed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          session.sessionId,
          incomingFactHash,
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
          JSON.stringify(session.workspace),
          session.workspace.reclamation?.reclaimedAt ?? null,
          session.workspace.reclamation?.commitHash ?? null,
          session.workspace.reclamation?.preservedGitRef ?? null,
          session.archiveMode,
          session.archiveHubUrl ?? null,
          session.nativeContextRecoverable ? 1 : 0,
          session.turnCount,
          session.latestTurnId ?? null,
          session.latestTurnStatus ?? null,
          session.createdAt,
          session.updatedAt,
          session.closedAt ?? null,
        );
      acked.push({
        factKind: "session",
        factId: session.sessionId,
        factHash: incomingFactHash,
      });
      return;
    }

    const row = asPlainRow(existingRaw);
    const existingFactHash = reqStr(row, "fact_hash");
    const existingSession = this.#projectSessionRowWithoutTurns(row);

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
      existingSession.createdAt !== session.createdAt ||
      (existingSession.lifecycle !== "open" &&
        session.lifecycle !== "open" &&
        existingSession.lifecycle !== session.lifecycle);

    if (immutableMismatch) {
      conflicts.push({
        factKind: "session",
        factId: session.sessionId,
        existingFactHash,
        incomingFactHash,
      });
      return;
    }

    const updatedCmp = compareIsoTimestamps(
      session.updatedAt,
      existingSession.updatedAt,
    );

    if (existingSession.lifecycle !== "open") {
      if (session.lifecycle === "open") {
        // Late pre-close open snapshot must never re-open a closed/aborted session.
        acked.push({
          factKind: "session",
          factId: session.sessionId,
          factHash: existingFactHash,
        });
        return;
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
        conflicts.push({
          factKind: "session",
          factId: session.sessionId,
          existingFactHash,
          incomingFactHash,
        });
        return;
      }

      if (updatedCmp < 0) {
        acked.push({
          factKind: "session",
          factId: session.sessionId,
          factHash: existingFactHash,
        });
        return;
      }

      if (updatedCmp === 0) {
        if (!canonicalJsonEqual(existingSession.workspace, session.workspace)) {
          conflicts.push({
            factKind: "session",
            factId: session.sessionId,
            existingFactHash,
            incomingFactHash,
          });
          return;
        }
        acked.push({
          factKind: "session",
          factId: session.sessionId,
          factHash: existingFactHash,
        });
        return;
      }

      // Post-close workspace/gc evolution (updatedAt strictly newer, fixed closed fields match).
      const mergedObserved = mergeObservedTarget(
        existingSession.observedTarget,
        incomingObserved,
      );
      const mergedClosedSession: AgentSession = {
        ...existingSession,
        ...(mergedObserved !== undefined
          ? { observedTarget: mergedObserved }
          : {}),
        workspace: session.workspace,
        updatedAt: session.updatedAt,
      };
      const mergedClosedHash = canonicalSha256(
        normalizeSessionForHash(mergedClosedSession),
      );
      this.#db
        .prepare(
          `UPDATE hub_sessions SET
            fact_hash = ?,
            workspace_json = ?,
            reclaimed_at = ?,
            reclaimed_commit_hash = ?,
            preserved_git_ref = ?,
            updated_at = ?
           WHERE session_id = ?`,
        )
        .run(
          mergedClosedHash,
          JSON.stringify(session.workspace),
          session.workspace.reclamation?.reclaimedAt ?? null,
          session.workspace.reclamation?.commitHash ?? null,
          session.workspace.reclamation?.preservedGitRef ?? null,
          session.updatedAt,
          session.sessionId,
        );
      acked.push({
        factKind: "session",
        factId: session.sessionId,
        factHash: mergedClosedHash,
      });
      return;
    }

    if (updatedCmp < 0) {
      acked.push({
        factKind: "session",
        factId: session.sessionId,
        factHash: existingFactHash,
      });
      return;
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
        acked.push({
          factKind: "session",
          factId: session.sessionId,
          factHash: existingFactHash,
        });
        return;
      }
      if (session.turnCount === existingSession.turnCount) {
        if (
          existingSession.latestTurnId !== undefined &&
          session.latestTurnId !== undefined &&
          existingSession.latestTurnId !== session.latestTurnId
        ) {
          conflicts.push({
            factKind: "session",
            factId: session.sessionId,
            existingFactHash,
            incomingFactHash,
          });
          return;
        }
        if (
          existingSession.latestTurnId !== undefined &&
          session.latestTurnId === undefined
        ) {
          acked.push({
            factKind: "session",
            factId: session.sessionId,
            factHash: existingFactHash,
          });
          return;
        }
        if (incomingRank < existingRank) {
          acked.push({
            factKind: "session",
            factId: session.sessionId,
            factHash: existingFactHash,
          });
          return;
        }
        if (
          incomingRank === existingRank &&
          existingSession.latestTurnStatus !== undefined &&
          session.latestTurnStatus !== undefined &&
          isTerminalTurnStatus(existingSession.latestTurnStatus) &&
          isTerminalTurnStatus(session.latestTurnStatus) &&
          existingSession.latestTurnStatus !== session.latestTurnStatus
        ) {
          conflicts.push({
            factKind: "session",
            factId: session.sessionId,
            existingFactHash,
            incomingFactHash,
          });
          return;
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
        conflicts.push({
          factKind: "session",
          factId: session.sessionId,
          existingFactHash,
          incomingFactHash,
        });
        return;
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
      conflicts.push({
        factKind: "session",
        factId: session.sessionId,
        existingFactHash,
        incomingFactHash,
      });
      return;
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

    const mergedSession: AgentSession = {
      sessionId: session.sessionId,
      nodeId: session.nodeId,
      lifecycle: session.lifecycle,
      summaryStatus: deriveAgentSessionSummary(
        session.lifecycle,
        nextLatestTurnStatus,
      ),
      executionTarget: existingSession.executionTarget,
      effortSelection: existingSession.effortSelection,
      ...(mergedObserved !== undefined
        ? { observedTarget: mergedObserved }
        : {}),
      workspace: session.workspace,
      archiveMode: existingSession.archiveMode,
      ...(existingSession.archiveHubUrl !== undefined
        ? { archiveHubUrl: existingSession.archiveHubUrl }
        : {}),
      allowNestedDispatch: existingSession.allowNestedDispatch,
      nativeContextRecoverable: nextRecoverable,
      turnCount: nextTurnCount,
      ...(nextLatestTurnId !== undefined
        ? { latestTurnId: nextLatestTurnId }
        : {}),
      ...(nextLatestTurnStatus !== undefined
        ? { latestTurnStatus: nextLatestTurnStatus }
        : {}),
      createdAt: existingSession.createdAt,
      updatedAt: session.updatedAt,
      ...(nextClosedAt !== undefined ? { closedAt: nextClosedAt } : {}),
    };
    const mergedFactHash = canonicalSha256(
      normalizeSessionForHash(mergedSession),
    );

    if (
      updatedCmp === 0 &&
      canonicalSha256(normalizeSessionForHash(existingSession)) ===
        mergedFactHash
    ) {
      acked.push({
        factKind: "session",
        factId: session.sessionId,
        factHash: existingFactHash,
      });
      return;
    }

    this.#db
      .prepare(
        `UPDATE hub_sessions SET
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
          updated_at = ?,
          closed_at = COALESCE(closed_at, ?)
         WHERE session_id = ?`,
      )
      .run(
        mergedFactHash,
        mergedSession.lifecycle,
        mergedObserved?.harnessVersion ?? null,
        mergedObserved?.provider ?? null,
        mergedObserved?.model ?? null,
        mergedObserved?.effort ?? null,
        mergedObserved?.nativeSessionId ?? null,
        JSON.stringify(mergedSession.workspace),
        mergedSession.workspace.reclamation?.reclaimedAt ?? null,
        mergedSession.workspace.reclamation?.commitHash ?? null,
        mergedSession.workspace.reclamation?.preservedGitRef ?? null,
        nextRecoverable ? 1 : 0,
        nextTurnCount,
        nextLatestTurnId ?? null,
        nextLatestTurnStatus ?? null,
        mergedSession.updatedAt,
        nextClosedAt ?? null,
        session.sessionId,
      );

    acked.push({
      factKind: "session",
      factId: session.sessionId,
      factHash: mergedFactHash,
    });
  }

  #ingestTurnInTx(options: {
    readonly turn: Turn;
    readonly itemObservedTarget?: ObservedTarget;
    readonly receivedAt: string;
    readonly acked: HubIngestBatchAck["acked"][number][];
    readonly conflicts: HubIngestBatchAck["conflicts"][number][];
  }): void {
    const { turn } = options;
    const incomingObserved = mergeObservedTarget(
      turn.observedTarget,
      options.itemObservedTarget,
    );
    const incomingFactHash = canonicalSha256(
      normalizeTurnForHash(turn, incomingObserved),
    );
    const existingRaw = this.#db
      .prepare("SELECT * FROM hub_turns WHERE turn_id = ?")
      .get(turn.turnId);

    if (existingRaw === undefined) {
      const existingSeqRaw = this.#db
        .prepare(
          "SELECT fact_hash FROM hub_turns WHERE session_id = ? AND turn_seq = ?",
        )
        .get(turn.sessionId, turn.turnSeq);
      if (existingSeqRaw !== undefined) {
        options.conflicts.push({
          factKind: "turn",
          factId: turn.turnId,
          existingFactHash: reqStr(asPlainRow(existingSeqRaw), "fact_hash"),
          incomingFactHash,
        });
        return;
      }

      const promptBlobHash =
        turn.promptText !== undefined
          ? this.#ensureInternalTextBlobInTx(
              turn.promptText,
              options.receivedAt,
            )
          : undefined;
      const resultBlobHash =
        turn.resultText !== undefined
          ? this.#ensureInternalTextBlobInTx(
              turn.resultText,
              options.receivedAt,
            )
          : undefined;

      this.#db
        .prepare(
          `INSERT INTO hub_turns (
            turn_id, fact_hash, session_id, turn_seq, status,
            reply_delivery_status, reply_delivery_detail,
            requested_target_json, effort_selection,
            observed_harness_version, observed_provider, observed_model,
            observed_effort, observed_native_session_id,
            target_divergence_json,
            prompt_blob_hash, result_blob_hash, error_json,
            has_transcript_gap, observation_gaps_json, started_at, ended_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          turn.turnId,
          incomingFactHash,
          turn.sessionId,
          turn.turnSeq,
          turn.status,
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
          turn.startedAt,
          turn.endedAt ?? null,
        );
      options.acked.push({
        factKind: "turn",
        factId: turn.turnId,
        factHash: incomingFactHash,
      });
      return;
    }

    const row = asPlainRow(existingRaw);
    const existingFactHash = reqStr(row, "fact_hash");
    const existingTurn = this.#projectTurn(row);

    const immutableMismatch =
      existingTurn.sessionId !== turn.sessionId ||
      existingTurn.turnSeq !== turn.turnSeq ||
      !executionTargetsEqual(
        existingTurn.requestedTarget,
        turn.requestedTarget,
      ) ||
      existingTurn.effortSelection !== turn.effortSelection ||
      existingTurn.startedAt !== turn.startedAt ||
      (existingTurn.promptText !== undefined &&
        turn.promptText !== undefined &&
        existingTurn.promptText !== turn.promptText);

    if (immutableMismatch) {
      options.conflicts.push({
        factKind: "turn",
        factId: turn.turnId,
        existingFactHash,
        incomingFactHash,
      });
      return;
    }

    const existingTerminal = isTerminalTurnStatus(existingTurn.status);
    const incomingTerminal = isTerminalTurnStatus(turn.status);

    if (existingTerminal) {
      if (!incomingTerminal) {
        // Late non-terminal update must never regress a settled terminal turn.
        options.acked.push({
          factKind: "turn",
          factId: turn.turnId,
          factHash: existingFactHash,
        });
        return;
      }

      const terminalEquivalent =
        existingTurn.status === turn.status &&
        existingTurn.replyDeliveryStatus === turn.replyDeliveryStatus &&
        (existingTurn.replyDeliveryDetail ?? undefined) ===
          (turn.replyDeliveryDetail ?? undefined) &&
        (existingTurn.endedAt ?? undefined) === (turn.endedAt ?? undefined) &&
        (existingTurn.resultText ?? undefined) ===
          (turn.resultText ?? undefined) &&
        canonicalJsonEqual(existingTurn.error, turn.error) &&
        canonicalJsonEqual(
          existingTurn.targetDivergence,
          turn.targetDivergence,
        ) &&
        existingTurn.hasTranscriptGap === turn.hasTranscriptGap &&
        canonicalJsonEqual(
          existingTurn.observationGaps,
          turn.observationGaps,
        ) &&
        (turn.promptText === undefined ||
          existingTurn.promptText === turn.promptText) &&
        observedTargetIsSubset(existingTurn.observedTarget, incomingObserved);

      if (terminalEquivalent) {
        options.acked.push({
          factKind: "turn",
          factId: turn.turnId,
          factHash: existingFactHash,
        });
        return;
      }

      options.conflicts.push({
        factKind: "turn",
        factId: turn.turnId,
        existingFactHash,
        incomingFactHash,
      });
      return;
    }

    const existingRank = turnStatusRank(existingTurn.status);
    const incomingRank = turnStatusRank(turn.status);
    if (incomingRank < existingRank) {
      // Late lower-rank state (e.g. running arriving after stopping/unknown) must not regress.
      options.acked.push({
        factKind: "turn",
        factId: turn.turnId,
        factHash: existingFactHash,
      });
      return;
    }

    const mergedObserved = mergeObservedTarget(
      existingTurn.observedTarget,
      incomingObserved,
    );
    const promptBlobHash =
      optStr(row, "prompt_blob_hash") ??
      (turn.promptText !== undefined
        ? this.#ensureInternalTextBlobInTx(turn.promptText, options.receivedAt)
        : undefined);
    const resultBlobHash =
      optStr(row, "result_blob_hash") ??
      (turn.resultText !== undefined
        ? this.#ensureInternalTextBlobInTx(turn.resultText, options.receivedAt)
        : undefined);
    const nextPromptText = existingTurn.promptText ?? turn.promptText;
    const nextResultText = existingTurn.resultText ?? turn.resultText;
    const nextTargetDivergence =
      turn.targetDivergence ?? existingTurn.targetDivergence;
    const nextError = existingTurn.error ?? turn.error;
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
    const nextEndedAt = existingTurn.endedAt ?? turn.endedAt;

    const mergedTurn: Turn = {
      turnId: existingTurn.turnId,
      sessionId: existingTurn.sessionId,
      turnSeq: existingTurn.turnSeq,
      status: turn.status,
      replyDeliveryStatus: nextReplyDeliveryStatus,
      ...(nextReplyDeliveryDetail !== undefined
        ? { replyDeliveryDetail: nextReplyDeliveryDetail }
        : {}),
      requestedTarget: existingTurn.requestedTarget,
      effortSelection: existingTurn.effortSelection,
      ...(mergedObserved !== undefined
        ? { observedTarget: mergedObserved }
        : {}),
      ...(nextTargetDivergence !== undefined
        ? { targetDivergence: nextTargetDivergence }
        : {}),
      ...(nextPromptText !== undefined ? { promptText: nextPromptText } : {}),
      ...(nextResultText !== undefined ? { resultText: nextResultText } : {}),
      ...(nextError !== undefined ? { error: nextError } : {}),
      hasTranscriptGap: nextHasGap,
      ...(nextObservationGaps !== undefined
        ? { observationGaps: nextObservationGaps }
        : {}),
      startedAt: existingTurn.startedAt,
      ...(nextEndedAt !== undefined ? { endedAt: nextEndedAt } : {}),
    };
    const mergedFactHash = canonicalSha256(
      normalizeTurnForHash(mergedTurn, mergedObserved),
    );

    if (
      canonicalSha256(
        normalizeTurnForHash(existingTurn, existingTurn.observedTarget),
      ) === mergedFactHash
    ) {
      options.acked.push({
        factKind: "turn",
        factId: turn.turnId,
        factHash: existingFactHash,
      });
      return;
    }

    this.#db
      .prepare(
        `UPDATE hub_turns SET
          fact_hash = ?,
          status = ?,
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
          ended_at = COALESCE(ended_at, ?)
         WHERE turn_id = ?`,
      )
      .run(
        mergedFactHash,
        turn.status,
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
        turn.endedAt ?? null,
        turn.turnId,
      );

    options.acked.push({
      factKind: "turn",
      factId: turn.turnId,
      factHash: mergedFactHash,
    });
  }

  #ingestToolCallInTx(
    toolCall: ToolCall,
    acked: HubIngestBatchAck["acked"][number][],
    conflicts: HubIngestBatchAck["conflicts"][number][],
  ): void {
    const incomingFactHash = canonicalSha256(toolCall);
    const existingRaw = this.#db
      .prepare(
        "SELECT * FROM hub_tool_calls WHERE session_id = ? AND tool_call_id = ?",
      )
      .get(toolCall.sessionId, toolCall.toolCallId);

    if (existingRaw === undefined) {
      this.#db
        .prepare(
          `INSERT INTO hub_tool_calls (
            session_id, tool_call_id, fact_hash, turn_id, parent_tool_call_id,
            tool_name, status, started_at, started_at_ms, ended_at, duration_ms,
            input_entry_id, output_entry_id, completeness
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          toolCall.sessionId,
          toolCall.toolCallId,
          incomingFactHash,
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
      acked.push({
        factKind: "tool_call",
        factId: toolCall.toolCallId,
        factHash: incomingFactHash,
      });
      return;
    }

    const row = asPlainRow(existingRaw);
    const existingFactHash = reqStr(row, "fact_hash");
    const existing = this.#projectToolCall(row);

    const immutableMismatch =
      existing.turnId !== toolCall.turnId ||
      existing.startedAt !== toolCall.startedAt ||
      (existing.parentToolCallId !== undefined &&
        toolCall.parentToolCallId !== undefined &&
        existing.parentToolCallId !== toolCall.parentToolCallId);

    if (immutableMismatch) {
      conflicts.push({
        factKind: "tool_call",
        factId: toolCall.toolCallId,
        existingFactHash,
        incomingFactHash,
      });
      return;
    }

    if (isTerminalToolCallStatus(existing.status)) {
      if (!isTerminalToolCallStatus(toolCall.status)) {
        acked.push({
          factKind: "tool_call",
          factId: toolCall.toolCallId,
          factHash: existingFactHash,
        });
        return;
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
        conflicts.push({
          factKind: "tool_call",
          factId: toolCall.toolCallId,
          existingFactHash,
          incomingFactHash,
        });
        return;
      }

      const filledParent =
        existing.parentToolCallId ?? toolCall.parentToolCallId;
      const filledInput = existing.inputEntryId ?? toolCall.inputEntryId;
      const filledOutput = existing.outputEntryId ?? toolCall.outputEntryId;
      const mergedTerminal: ToolCall = {
        ...existing,
        ...(filledParent !== undefined
          ? { parentToolCallId: filledParent }
          : {}),
        ...(filledInput !== undefined ? { inputEntryId: filledInput } : {}),
        ...(filledOutput !== undefined ? { outputEntryId: filledOutput } : {}),
      };
      const mergedTerminalHash = canonicalSha256(mergedTerminal);
      if (mergedTerminalHash === canonicalSha256(existing)) {
        acked.push({
          factKind: "tool_call",
          factId: toolCall.toolCallId,
          factHash: existingFactHash,
        });
        return;
      }

      this.#db
        .prepare(
          `UPDATE hub_tool_calls SET
            fact_hash = ?,
            parent_tool_call_id = COALESCE(parent_tool_call_id, ?),
            input_entry_id = COALESCE(input_entry_id, ?),
            output_entry_id = COALESCE(output_entry_id, ?)
           WHERE session_id = ? AND tool_call_id = ?`,
        )
        .run(
          mergedTerminalHash,
          filledParent ?? null,
          filledInput ?? null,
          filledOutput ?? null,
          toolCall.sessionId,
          toolCall.toolCallId,
        );
      acked.push({
        factKind: "tool_call",
        factId: toolCall.toolCallId,
        factHash: mergedTerminalHash,
      });
      return;
    }

    if (
      toolCallStatusRank(toolCall.status) < toolCallStatusRank(existing.status)
    ) {
      acked.push({
        factKind: "tool_call",
        factId: toolCall.toolCallId,
        factHash: existingFactHash,
      });
      return;
    }

    const nextParentToolCallId =
      existing.parentToolCallId ?? toolCall.parentToolCallId;
    const nextToolName = toolCall.toolName;
    const nextEndedAt = existing.endedAt ?? toolCall.endedAt;
    const nextDurationMs = existing.durationMs ?? toolCall.durationMs;
    // Allow active tool calls to refine placeholder/progress entry links before settling.
    const nextInputEntryId = toolCall.inputEntryId ?? existing.inputEntryId;
    const nextOutputEntryId = toolCall.outputEntryId ?? existing.outputEntryId;

    const mergedToolCall: ToolCall = {
      toolCallId: existing.toolCallId,
      sessionId: existing.sessionId,
      turnId: existing.turnId,
      ...(nextParentToolCallId !== undefined
        ? { parentToolCallId: nextParentToolCallId }
        : {}),
      toolName: nextToolName,
      status: toolCall.status,
      startedAt: existing.startedAt,
      ...(nextEndedAt !== undefined ? { endedAt: nextEndedAt } : {}),
      ...(nextDurationMs !== undefined ? { durationMs: nextDurationMs } : {}),
      ...(nextInputEntryId !== undefined
        ? { inputEntryId: nextInputEntryId }
        : {}),
      ...(nextOutputEntryId !== undefined
        ? { outputEntryId: nextOutputEntryId }
        : {}),
      completeness: toolCall.completeness,
    };
    const mergedFactHash = canonicalSha256(mergedToolCall);

    if (canonicalSha256(existing) === mergedFactHash) {
      acked.push({
        factKind: "tool_call",
        factId: toolCall.toolCallId,
        factHash: existingFactHash,
      });
      return;
    }

    this.#db
      .prepare(
        `UPDATE hub_tool_calls SET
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
        mergedFactHash,
        toolCall.parentToolCallId ?? null,
        nextToolName,
        toolCall.status,
        toolCall.endedAt ?? null,
        toolCall.durationMs ?? null,
        nextInputEntryId ?? null,
        nextOutputEntryId ?? null,
        toolCall.completeness,
        toolCall.sessionId,
        toolCall.toolCallId,
      );

    acked.push({
      factKind: "tool_call",
      factId: toolCall.toolCallId,
      factHash: mergedFactHash,
    });
  }

  #ingestTranscriptEntryInTx(options: {
    readonly entry: TranscriptRecord;
    readonly receivedAt: string;
    readonly conflictedBlobHashes: ReadonlySet<string>;
    readonly conflictedAttachmentIds: ReadonlySet<string>;
    readonly acked: HubIngestBatchAck["acked"][number][];
    readonly unconfirmed: HubIngestBatchAck["unconfirmed"][number][];
    readonly conflicts: HubIngestBatchAck["conflicts"][number][];
  }): void {
    const { entry } = options;
    const factHash = canonicalSha256(normalizeTranscriptRecordForHash(entry));

    const existingRaw = this.#db
      .prepare(
        "SELECT fact_hash FROM hub_transcript_entries WHERE entry_id = ?",
      )
      .get(entry.entryId);

    if (existingRaw !== undefined) {
      const existingFactHash = reqStr(asPlainRow(existingRaw), "fact_hash");
      if (existingFactHash === factHash) {
        options.acked.push({
          factKind: "transcript_entry",
          factId: entry.entryId,
          factHash,
        });
      } else {
        options.conflicts.push({
          factKind: "transcript_entry",
          factId: entry.entryId,
          existingFactHash,
          incomingFactHash: factHash,
        });
      }
      return;
    }

    const existingSeqRaw = this.#db
      .prepare(
        "SELECT entry_id, fact_hash FROM hub_transcript_entries WHERE session_id = ? AND sequence = ?",
      )
      .get(entry.sessionId, entry.sequence);
    if (existingSeqRaw !== undefined) {
      const seqRow = asPlainRow(existingSeqRaw);
      options.conflicts.push({
        factKind: "transcript_entry",
        factId: entry.entryId,
        existingFactHash: reqStr(seqRow, "fact_hash"),
        incomingFactHash: factHash,
      });
      return;
    }

    let effectiveBlobHash: string | undefined;
    let hasContentText = false;
    if (entry.contentBlobHash !== undefined) {
      if (
        options.conflictedBlobHashes.has(entry.contentBlobHash) ||
        this.#blobExists(entry.contentBlobHash) === undefined
      ) {
        options.unconfirmed.push({
          factKind: "transcript_entry",
          factId: entry.entryId,
          reason: "MISSING_BLOB_OR_ATTACHMENT",
        });
        return;
      }
      if (entry.contentText !== undefined) {
        const textBytes = Buffer.from(entry.contentText, "utf8");
        effectiveBlobHash =
          sha256Bytes(textBytes) === entry.contentBlobHash.toLowerCase()
            ? entry.contentBlobHash
            : this.#ensureInternalTextBlobInTx(
                entry.contentText,
                options.receivedAt,
              );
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
        options.receivedAt,
      );
      hasContentText = true;
    } else if (
      entry.byteLength > 0 &&
      entry.kind !== "gap" &&
      entry.attachment === undefined
    ) {
      options.unconfirmed.push({
        factKind: "transcript_entry",
        factId: entry.entryId,
        reason: "MISSING_BLOB_OR_ATTACHMENT",
      });
      return;
    }

    if (entry.attachment !== undefined) {
      if (entry.attachment.delivery === "inline_bytes") {
        if (
          options.conflictedAttachmentIds.has(entry.attachment.attachmentId)
        ) {
          options.unconfirmed.push({
            factKind: "transcript_entry",
            factId: entry.entryId,
            reason: "MISSING_BLOB_OR_ATTACHMENT",
          });
          return;
        }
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
          attRaw === undefined ||
          attBlobHash === undefined ||
          this.#blobExists(attBlobHash) === undefined
        ) {
          options.unconfirmed.push({
            factKind: "transcript_entry",
            factId: entry.entryId,
            reason: "MISSING_BLOB_OR_ATTACHMENT",
          });
          return;
        }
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
          options.unconfirmed.push({
            factKind: "transcript_entry",
            factId: entry.entryId,
            reason: "MISSING_BLOB_OR_ATTACHMENT",
          });
          return;
        }
        if (
          entry.kind === "attachment" &&
          entry.contentText === undefined &&
          entry.contentBlobHash !== undefined &&
          entry.contentBlobHash.toLowerCase() !==
            entry.attachment.sha256?.toLowerCase()
        ) {
          hasContentText = true;
        }
      }
    }

    const extraFields = extractUnknownExtraFields(entry);

    this.#db
      .prepare(
        `INSERT INTO hub_transcript_entries (
          entry_id, fact_hash, session_id, sequence, turn_id, observed_at,
          source, harness, harness_version, kind, native_type, native_item_id,
          tool_call_id, parent_tool_call_id, role, content_blob_hash,
          effective_blob_hash, replaces_entry_ids_json, byte_length,
          completeness, omitted_bytes, summary, attachment_id, attachment_json,
          native_payload_json, extra_json, has_content_text
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.entryId,
        factHash,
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

    options.acked.push({
      factKind: "transcript_entry",
      factId: entry.entryId,
      factHash,
    });
  }

  #ingestMilestoneInTx(
    milestone: MilestoneEvent,
    acked: HubIngestBatchAck["acked"][number][],
    conflicts: HubIngestBatchAck["conflicts"][number][],
  ): void {
    const factHash = canonicalSha256(milestone);
    const existingRaw = this.#db
      .prepare("SELECT fact_hash FROM hub_milestones WHERE milestone_id = ?")
      .get(milestone.milestoneId);

    if (existingRaw !== undefined) {
      const existingFactHash = reqStr(asPlainRow(existingRaw), "fact_hash");
      if (existingFactHash === factHash) {
        acked.push({
          factKind: "milestone",
          factId: milestone.milestoneId,
          factHash,
        });
      } else {
        conflicts.push({
          factKind: "milestone",
          factId: milestone.milestoneId,
          existingFactHash,
          incomingFactHash: factHash,
        });
      }
      return;
    }

    const existingSeqRaw = this.#db
      .prepare(
        "SELECT fact_hash FROM hub_milestones WHERE session_id = ? AND sequence = ?",
      )
      .get(milestone.sessionId, milestone.sequence);
    if (existingSeqRaw !== undefined) {
      conflicts.push({
        factKind: "milestone",
        factId: milestone.milestoneId,
        existingFactHash: reqStr(asPlainRow(existingSeqRaw), "fact_hash"),
        incomingFactHash: factHash,
      });
      return;
    }

    this.#db
      .prepare(
        `INSERT INTO hub_milestones (
          milestone_id, fact_hash, session_id, sequence, turn_id, kind,
          observed_at, summary, byte_length, duration_ms, completeness,
          turn_status, tool_call_id, tool_name, error_code
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        milestone.milestoneId,
        factHash,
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

    acked.push({
      factKind: "milestone",
      factId: milestone.milestoneId,
      factHash,
    });
  }

  #ingestUsageLedgerInTx(
    entry: UsageLedgerEntry,
    acked: HubIngestBatchAck["acked"][number][],
    conflicts: HubIngestBatchAck["conflicts"][number][],
  ): void {
    const factHash = canonicalSha256(entry);
    const existingRaw = this.#db
      .prepare("SELECT fact_hash FROM hub_usage_ledger WHERE ledger_id = ?")
      .get(entry.ledgerId);

    if (existingRaw !== undefined) {
      const existingFactHash = reqStr(asPlainRow(existingRaw), "fact_hash");
      if (existingFactHash === factHash) {
        acked.push({
          factKind: "usage_ledger",
          factId: entry.ledgerId,
          factHash,
        });
      } else {
        conflicts.push({
          factKind: "usage_ledger",
          factId: entry.ledgerId,
          existingFactHash,
          incomingFactHash: factHash,
        });
      }
      return;
    }

    this.#db
      .prepare(
        `INSERT INTO hub_usage_ledger (
          ledger_id, fact_hash, node_id, session_id, turn_id, harness,
          harness_version, provider, model, native_step_id, observed_at,
          observed_at_ms, tokens_json, usage_incomplete, cost_json,
          quota_snapshot_id, native_usage_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.ledgerId,
        factHash,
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

    acked.push({
      factKind: "usage_ledger",
      factId: entry.ledgerId,
      factHash,
    });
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
    return buildToolCallDetail(transcriptToolCall, candidates);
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

  *iterateExportRecords(
    query: HubExportJsonlQuery = {},
  ): Generator<HubExportRecord, void, void> {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.nodeId !== undefined) {
      clauses.push("node_id = ?");
      params.push(query.nodeId);
    }
    if (query.sessionId !== undefined) {
      clauses.push("session_id = ?");
      params.push(query.sessionId);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const sessionRows = this.#db
      .prepare(`SELECT * FROM hub_sessions ${whereSql}`)
      .all(...params)
      .map(asPlainRow);

    const sessions = sessionRows
      .map((row) => this.#projectSession(row))
      .toSorted((left, right) => {
        const createdCmp = compareIsoTimestamps(
          left.createdAt,
          right.createdAt,
        );
        if (createdCmp !== 0) {
          return createdCmp;
        }
        return (
          compareStrings(left.nodeId, right.nodeId) ||
          compareStrings(left.sessionId, right.sessionId)
        );
      });

    const fromMs =
      query.from !== undefined ? Date.parse(query.from) : undefined;
    const toMs = query.to !== undefined ? Date.parse(query.to) : undefined;

    for (const session of sessions) {
      const turnRows = this.#db
        .prepare(
          "SELECT * FROM hub_turns WHERE session_id = ? ORDER BY turn_seq ASC",
        )
        .all(session.sessionId)
        .map(asPlainRow);
      const turnsById = new Map<
        string,
        Omit<Turn, "promptText" | "resultText">
      >();
      for (const row of turnRows) {
        const meta = this.#projectTurnMetadata(row);
        turnsById.set(meta.turnId, meta);
      }

      const toolCallsById = new Map<string, ToolCall>();
      const toolCallRows = this.#db
        .prepare("SELECT * FROM hub_tool_calls WHERE session_id = ?")
        .all(session.sessionId)
        .map(asPlainRow);
      for (const row of toolCallRows) {
        const tc = this.#projectToolCall(row);
        toolCallsById.set(tc.toolCallId, tc);
      }

      const usageByTurnId = new Map<string, UsageLedgerEntry[]>();
      const usageRows = this.#db
        .prepare(
          `SELECT * FROM hub_usage_ledger
           WHERE session_id = ?
           ORDER BY observed_at_ms ASC, ledger_id ASC`,
        )
        .all(session.sessionId)
        .map(asPlainRow);
      for (const row of usageRows) {
        const entry = this.#projectUsageLedger(row);
        const list = usageByTurnId.get(entry.turnId);
        if (list !== undefined) {
          list.push(entry);
        } else {
          usageByTurnId.set(entry.turnId, [entry]);
        }
      }

      let afterSequence = 0;
      while (true) {
        const batchRows = this.#db
          .prepare(
            `SELECT * FROM hub_transcript_entries
             WHERE session_id = ? AND sequence > ?
             ORDER BY sequence ASC
             LIMIT ?`,
          )
          .all(session.sessionId, afterSequence, EXPORT_BATCH_SIZE)
          .map(asPlainRow);

        if (batchRows.length === 0) {
          break;
        }

        for (const row of batchRows) {
          afterSequence = reqNum(row, "sequence");
          const observedMs = Date.parse(reqStr(row, "observed_at"));
          if (fromMs !== undefined && observedMs < fromMs) {
            continue;
          }
          if (toMs !== undefined && observedMs > toMs) {
            continue;
          }

          const entry = this.#hydrateTranscriptRecord(row);
          const turn =
            entry.turnId !== undefined
              ? turnsById.get(entry.turnId)
              : undefined;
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

    return {
      turnId: reqStr(row, "turn_id"),
      sessionId: reqStr(row, "session_id"),
      turnSeq: reqNum(row, "turn_seq"),
      status,
      replyDeliveryStatus,
      ...(replyDeliveryDetail !== undefined ? { replyDeliveryDetail } : {}),
      requestedTarget,
      effortSelection: effortSelectionSchema.parse(
        reqStr(row, "effort_selection"),
      ),
      ...(observedTarget !== undefined ? { observedTarget } : {}),
      ...(targetDivergence !== undefined ? { targetDivergence } : {}),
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
    if (
      parsedWorkspace.reclamation === undefined &&
      reclaimedAt !== undefined &&
      reclaimedCommitHash !== undefined &&
      preservedGitRef !== undefined
    ) {
      return {
        ...parsedWorkspace,
        reclamation: {
          reclaimedAt,
          commitHash: reclaimedCommitHash,
          preservedGitRef,
        },
      };
    }
    return parsedWorkspace;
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
      allowNestedDispatch: false,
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
      allowNestedDispatch: false,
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
}
