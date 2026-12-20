import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import type {
  ArchiveNotice,
  ListTicketHistoryResult,
  TicketHistoryError,
  TicketHistoryFileState,
  TicketHistoryGap,
  TicketHistoryItem,
  TicketHistoryItemMetadata,
  TicketHistoryObservation,
  TicketHistoryState,
  TicketObservationCompleteness,
  TicketObservationDetails,
  TicketObservationId,
  TicketObservationOperation,
  TicketObservationResultStatus,
} from "@star/protocol";
import { z } from "zod";

import { normalizeHubUrl, resolveArchiveConfig } from "../shared/env.ts";
import { readNodeConfig } from "../shared/node-config.ts";
import { resolveStarPaths } from "../shared/paths.ts";
import {
  assertSupportedStateDirGeneration,
  STATE_DIR_GENERATION_MISMATCH,
  StateGenerationError,
} from "../shared/state-generation.ts";
import { StarTicketsError } from "./errors.ts";
import type { TicketWriteOrigin } from "./origin.ts";

const require = createRequire(import.meta.url);
let cachedDatabaseSync: typeof DatabaseSync | undefined;

function loadDatabaseSync(): typeof DatabaseSync {
  if (cachedDatabaseSync === undefined) {
    // Load node:sqlite lazily so unrelated CLI invocations never emit Node 24's
    // ExperimentalWarning: SQLite on stderr unless ticket history is accessed.
    const sqlite = require("node:sqlite") as typeof import("node:sqlite");
    cachedDatabaseSync = sqlite.DatabaseSync;
  }
  return cachedDatabaseSync;
}

export const TICKETS_DB_FILENAME = "tickets.sqlite";
export const TICKETS_STORAGE_GENERATION = "3";
export const TICKETS_SCHEMA_VERSION = "2";
export const DEFAULT_TICKET_HISTORY_LIMIT = 50;
export const MAX_TICKET_HISTORY_LIMIT = 200;

/**
 * Operations that may attribute a `ticketChangeOrigin` when at least one item
 * was actually written (`fileState === "written"`). `init`, `sync`, and
 * `fork_id` never establish ticket authorship.
 */
export const TICKET_WRITE_OPERATIONS = new Set<TicketObservationOperation>([
  "create",
  "batch",
  "status",
  "deps",
]);

/**
 * Returns true only when an observation belongs to a ticket write operation
 * and includes at least one item whose file was actually written.
 */
export function hasWrittenTicketChange(
  operation: TicketObservationOperation,
  items: readonly { readonly fileState: string }[],
): boolean {
  return (
    TICKET_WRITE_OPERATIONS.has(operation) &&
    items.some((item) => item.fileState === "written")
  );
}

export type PendingArchiveObservationHook = {
  readonly observationId: TicketObservationId;
  readonly factId: TicketObservationId;
  readonly observedAt: string;
  readonly ticketGraphId: string;
  readonly ticketsDir: string;
  readonly completedStatuses: readonly string[];
  readonly operation: TicketObservationOperation;
  readonly copyRoot: string;
  readonly configPath: string;
  readonly localCompleteness: TicketObservationCompleteness;
  readonly resultStatus: TicketObservationResultStatus;
  readonly previousTicketGraphId?: string | undefined;
  readonly manifestTicketIds?: readonly string[] | undefined;
  readonly gaps?: readonly TicketHistoryGap[] | undefined;
  readonly error?:
    | { readonly code: string; readonly message: string }
    | undefined;
  readonly historyRecorded: boolean;
  readonly historyGap?: TicketHistoryGap | undefined;
  readonly originSessionId?: string | undefined;
  readonly originTurnId?: string | undefined;
  readonly originArchiveMode?: "local_only" | "hub" | undefined;
  readonly originArchiveHubUrl?: string | undefined;
  readonly items: readonly TicketObservationItemInput[];
  readonly archiveMode: "local_only" | "hub";
  readonly archiveHubUrl?: string | undefined;
  readonly archiveNotice?: ArchiveNotice | undefined;
  readonly archiveError?: string | undefined;
};

export type TicketHistoryContext = {
  readonly stateDirRealpath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly writeOrigin?: TicketWriteOrigin | undefined;
  readonly resolvedArchiveMeta?: ResolvedObservationArchiveMeta | undefined;
  readonly onObservationRecorded?: (obs: PendingArchiveObservationHook) => void;
};

export type TicketObservationItemInput = {
  readonly seq: number;
  readonly ref?: string | undefined;
  readonly ticketId: string;
  readonly filePath?: string | undefined;
  readonly fileState: TicketHistoryFileState;
  readonly historyState: TicketHistoryState;
  readonly statusBefore?: string | undefined;
  readonly statusAfter?: string | undefined;
  readonly blockedByBefore?: readonly string[] | undefined;
  readonly blockedByAfter?: readonly string[] | undefined;
  readonly content?: string | undefined;
  readonly metadata?: TicketHistoryItemMetadata | undefined;
  readonly error?: TicketHistoryError | undefined;
};

export type RecordTicketObservationInput = {
  readonly observationId?: TicketObservationId | undefined;
  readonly ticketGraphId: string;
  readonly ticketsDir: string;
  readonly completedStatuses: readonly string[];
  readonly upsertGraph: boolean;
  readonly operation: TicketObservationOperation;
  readonly copyRoot: string;
  readonly configPath: string;
  readonly completeness: TicketObservationCompleteness;
  readonly observedAt?: string | undefined;
  readonly gaps?: readonly TicketHistoryGap[] | undefined;
  readonly writeOrigin?: TicketWriteOrigin | undefined;
  readonly resultStatus: TicketObservationResultStatus;
  readonly details?: TicketObservationDetails | undefined;
  readonly items: readonly TicketObservationItemInput[];
};

export type RecordedTicketObservation = {
  readonly observationId: TicketObservationId;
  readonly factId: TicketObservationId;
  readonly observedAt: string;
  readonly archiveMeta: ResolvedObservationArchiveMeta;
};

const historyCursorSchema = z.strictObject({
  v: z.literal(1),
  kind: z.literal("ticket_history"),
  graphId: z.string().min(1).nullable(),
  turnId: z.string().min(1).nullable().optional(),
  copyRoot: z.string().min(1).nullable(),
  ticketId: z.string().min(1).nullable(),
  observedAt: z.string().min(1),
  rowSeq: z.number().int().positive(),
});
type HistoryCursorPayload = z.output<typeof historyCursorSchema>;

function encodeHistoryCursor(payload: HistoryCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeHistoryCursor(raw: string): HistoryCursorPayload | undefined {
  try {
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    if (Buffer.from(decoded, "utf8").toString("base64url") !== raw) {
      return undefined;
    }
    const parsed: unknown = JSON.parse(decoded);
    const checked = historyCursorSchema.safeParse(parsed);
    return checked.success ? checked.data : undefined;
  } catch {
    return undefined;
  }
}

function getFsErrnoCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

function getFileSizeIfRegular(filePath: string): number | undefined {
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

function wrapGenerationError(error: unknown): never {
  if (error instanceof StarTicketsError) {
    throw error;
  }
  if (error instanceof StateGenerationError) {
    throw new StarTicketsError({
      category: "state_conflict",
      code: error.code,
      message: error.message,
      details: error.details,
      cause: error,
    });
  }
  throw error;
}

export function assertSupportedStateDir(stateDirRealpath: string): void {
  try {
    assertSupportedStateDirGeneration(stateDirRealpath);
  } catch (error) {
    wrapGenerationError(error);
  }
}

export function resolveTicketsStateDirRealpath(
  cwd: string,
  stateDir: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const effectiveEnv =
    stateDir !== undefined
      ? { ...env, STAR_STATE_DIR: path.resolve(cwd, stateDir) }
      : env;
  const home = effectiveEnv.HOME ?? homedir();
  return resolveStarPaths(effectiveEnv, home).stateDirRealpath;
}

function resolveTicketsDbPath(stateDirRealpath: string): string {
  return path.join(stateDirRealpath, TICKETS_DB_FILENAME);
}

function sha256BufferHex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

export function generateObservationId(): `obs_${string}` {
  return `obs_${randomBytes(12).toString("hex")}`;
}

function initializeTicketsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tickets_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ticket_graphs (
      ticket_graph_id TEXT PRIMARY KEY,
      latest_tickets_dir TEXT NOT NULL,
      latest_completed_statuses_json TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ticket_id_registry (
      ticket_graph_id TEXT NOT NULL,
      ticket_id TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      PRIMARY KEY (ticket_graph_id, ticket_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ticket_content_blobs (
      content_hash TEXT PRIMARY KEY,
      byte_length INTEGER NOT NULL,
      content BLOB NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ticket_observations (
      observation_id TEXT PRIMARY KEY,
      fact_id TEXT NOT NULL UNIQUE,
      ticket_graph_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      copy_root TEXT NOT NULL,
      config_path TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      completeness TEXT NOT NULL,
      gaps_json TEXT,
      origin_session_id TEXT,
      origin_turn_id TEXT,
      origin_archive_mode TEXT,
      origin_archive_hub_url TEXT,
      archive_mode TEXT NOT NULL,
      archive_hub_url TEXT,
      archive_conflict_reason TEXT,
      result_status TEXT NOT NULL,
      details_json TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ticket_observation_items (
      observation_id TEXT NOT NULL REFERENCES ticket_observations(observation_id),
      seq INTEGER NOT NULL,
      ticket_id TEXT NOT NULL,
      file_path TEXT,
      file_state TEXT NOT NULL,
      history_state TEXT NOT NULL,
      status_before TEXT,
      status_after TEXT,
      blocked_by_before_json TEXT,
      blocked_by_after_json TEXT,
      content_hash TEXT REFERENCES ticket_content_blobs(content_hash),
      metadata_json TEXT,
      error_json TEXT,
      PRIMARY KEY (observation_id, seq)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_ticket_obs_graph_time
      ON ticket_observations (ticket_graph_id, observed_at DESC, observation_id);

    CREATE INDEX IF NOT EXISTS idx_ticket_obs_origin_turn
      ON ticket_observations (origin_turn_id, observed_at DESC);

    CREATE INDEX IF NOT EXISTS idx_ticket_obs_items_ticket
      ON ticket_observation_items (ticket_id, observation_id);
  `);

  const tableInfo = db
    .prepare("PRAGMA table_info(ticket_observations)")
    .all() as readonly { readonly name?: unknown }[];
  if (!tableInfo.some((col) => col.name === "origin_archive_hub_url")) {
    db.exec(
      "ALTER TABLE ticket_observations ADD COLUMN origin_archive_hub_url TEXT",
    );
  }

  const insertMeta = db.prepare(
    "INSERT OR IGNORE INTO tickets_meta (key, value) VALUES (?, ?)",
  );
  insertMeta.run("storage_generation", TICKETS_STORAGE_GENERATION);
  insertMeta.run("schema_version", TICKETS_SCHEMA_VERSION);
}

function verifyTicketsMeta(db: DatabaseSync, dbPath: string): void {
  const tableRow = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tickets_meta'",
    )
    .get() as { readonly name?: unknown } | undefined;
  if (tableRow?.name !== "tickets_meta") {
    throw new StarTicketsError({
      category: "storage_error",
      code: "TICKET_HISTORY_CORRUPT",
      message: `Ticket history database '${dbPath}' is missing required tickets_meta table.`,
      details: { dbPath },
    });
  }
  const genRow = db
    .prepare("SELECT value FROM tickets_meta WHERE key = 'storage_generation'")
    .get() as { readonly value?: unknown } | undefined;
  const generation =
    typeof genRow?.value === "string" ? genRow.value : undefined;
  if (generation !== TICKETS_STORAGE_GENERATION) {
    throw new StarTicketsError({
      category: "state_conflict",
      code: STATE_DIR_GENERATION_MISMATCH,
      message: `Ticket history database '${dbPath}' uses unsupported storage_generation='${generation ?? "none"}' (expected '${TICKETS_STORAGE_GENERATION}'). Existing file was left untouched.`,
      details: { dbPath, foundGeneration: generation ?? null },
    });
  }
  const schemaRow = db
    .prepare("SELECT value FROM tickets_meta WHERE key = 'schema_version'")
    .get() as { readonly value?: unknown } | undefined;
  const schemaVersion =
    typeof schemaRow?.value === "string" ? schemaRow.value : undefined;
  if (schemaVersion !== TICKETS_SCHEMA_VERSION) {
    throw new StarTicketsError({
      category: "state_conflict",
      code: "TICKET_HISTORY_SCHEMA_UNSUPPORTED",
      message: `Ticket history database '${dbPath}' uses unsupported schema_version='${schemaVersion ?? "none"}' (expected '${TICKETS_SCHEMA_VERSION}'). Existing file was left untouched.`,
      details: { dbPath, foundSchemaVersion: schemaVersion ?? null },
    });
  }
}

function withReadOnlyTicketsDb<T>(
  stateDirRealpath: string,
  fn: (db: DatabaseSync, dbPath: string) => T,
): T | undefined {
  assertSupportedStateDir(stateDirRealpath);
  const dbPath = resolveTicketsDbPath(stateDirRealpath);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let stat;
    try {
      stat = lstatSync(dbPath);
    } catch (error) {
      const code = getFsErrnoCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        return undefined;
      }
      throw new StarTicketsError({
        category: "storage_error",
        code: "TICKET_HISTORY_UNAVAILABLE",
        message: `Failed to inspect ticket history database '${dbPath}'.`,
        details: { dbPath },
        cause: error,
      });
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new StarTicketsError({
        category: "storage_error",
        code: "TICKET_HISTORY_UNAVAILABLE",
        message: `Refusing to read ticket history database '${dbPath}': target is not a regular file.`,
        details: { dbPath },
      });
    }
    if (stat.size === 0) {
      return undefined;
    }

    const DatabaseSyncCtor = loadDatabaseSync();
    const walPath = `${dbPath}-wal`;
    const walSize = getFileSizeIfRegular(walPath) ?? 0;

    if (walSize === 0) {
      // Open immutable=1 when no WAL exists so pure reads never spawn -shm/-wal files.
      const immutableUri = `${pathToFileURL(path.resolve(dbPath)).href}?mode=ro&immutable=1`;
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSyncCtor(immutableUri, { readOnly: true });
        verifyTicketsMeta(db, dbPath);
        return fn(db, dbPath);
      } catch (error) {
        if (error instanceof StarTicketsError) {
          throw error;
        }
        throw new StarTicketsError({
          category: "storage_error",
          code: "TICKET_HISTORY_CORRUPT",
          message: `Failed to read ticket history database '${dbPath}': ${error instanceof Error ? error.message : String(error)}`,
          details: { dbPath },
          cause: error,
        });
      } finally {
        db?.close();
      }
    }

    // Replay uncheckpointed WAL inside a disposable temp copy so the source stateDir stays untouched.
    let probeDir: string | undefined;
    let tempDb: DatabaseSync | undefined;
    try {
      probeDir = mkdtempSync(path.join(tmpdir(), "star-tickets-probe-"));
      const tempDbPath = path.join(probeDir, TICKETS_DB_FILENAME);
      copyFileSync(dbPath, tempDbPath);
      copyFileSync(walPath, `${tempDbPath}-wal`);
      tempDb = new DatabaseSyncCtor(tempDbPath, { readOnly: true });
      verifyTicketsMeta(tempDb, dbPath);
      return fn(tempDb, dbPath);
    } catch (error) {
      if (attempt === 0 && getFsErrnoCode(error) === "ENOENT") {
        continue;
      }
      if (error instanceof StarTicketsError) {
        throw error;
      }
      throw new StarTicketsError({
        category: "storage_error",
        code: "TICKET_HISTORY_CORRUPT",
        message: `Failed to read ticket history database '${dbPath}': ${error instanceof Error ? error.message : String(error)}`,
        details: { dbPath },
        cause: error,
      });
    } finally {
      tempDb?.close();
      if (probeDir !== undefined) {
        rmSync(probeDir, { recursive: true, force: true });
      }
    }
  }

  return undefined;
}

export type ResolvedObservationArchiveMeta = {
  readonly archiveMode: "local_only" | "hub";
  readonly archiveHubUrl?: string;
  readonly archiveConflictReason?: string;
  readonly archiveNotice?: ArchiveNotice;
  readonly archiveError?: string;
};

/**
 * Passively reads node archive settings without creating files or persisting
 * any tokens or environment dumps. Hub read variables (`STAR_HUB_READ_*`) are
 * strictly ignored.
 */
export function resolveTicketObservationArchiveMeta(
  stateDirRealpath: string,
  env: Readonly<Record<string, string | undefined>>,
): ResolvedObservationArchiveMeta {
  const disk = readNodeConfig(stateDirRealpath);
  const envArchive = resolveArchiveConfig(env);
  const rawEnvUrl = env.STAR_HUB_INGEST_URL;
  const envUrlPresent = rawEnvUrl !== undefined && rawEnvUrl !== "";
  const normalizedEnvUrl = envUrlPresent
    ? normalizeHubUrl(rawEnvUrl)
    : undefined;
  const rawEnvToken = env.STAR_HUB_INGEST_TOKEN;
  const envTokenPresent = rawEnvToken !== undefined && rawEnvToken !== "";

  if (disk.kind === "corrupt") {
    return {
      archiveMode: "local_only",
      archiveConflictReason: "NODE_CONFIG_CORRUPT",
      archiveError: `${disk.error} Run \`star setup\` to repair config.json.`,
    };
  }
  if (disk.kind === "ok" && !disk.config.paused && disk.config.hub !== null) {
    const nodeHubUrl = disk.config.hub.url;
    if (
      normalizedEnvUrl !== undefined &&
      normalizedEnvUrl.ok &&
      normalizedEnvUrl.hubUrl !== nodeHubUrl
    ) {
      const callerHubUrl = normalizedEnvUrl.hubUrl;
      return {
        archiveMode: "local_only",
        archiveConflictReason: "ARCHIVE_DESTINATION_CONFLICT",
        archiveNotice: {
          code: "ARCHIVE_DESTINATION_CONFLICT",
          queued: false,
          callerHubUrl,
          nodeHubUrl,
          message: `Archive destination conflict: caller STAR_HUB_INGEST_URL (${callerHubUrl}) conflicts with node reporting Hub (${nodeHubUrl}). Continuing in local-only mode; this ticket operation was not queued and will not be backfilled when configuration later matches.`,
        },
      };
    }
    if (!envArchive.ok) {
      return {
        archiveMode: "local_only",
        archiveConflictReason: envArchive.code,
        archiveError: envArchive.message,
      };
    }
    if (
      envArchive.archiveMode === "hub" &&
      envTokenPresent &&
      rawEnvToken !== disk.config.hub.ingestToken
    ) {
      return {
        archiveMode: "local_only",
        archiveConflictReason: "ARCHIVE_DESTINATION_CONFLICT",
        archiveNotice: {
          code: "ARCHIVE_DESTINATION_CONFLICT",
          queued: false,
          callerHubUrl: envArchive.archiveHubUrl,
          nodeHubUrl,
          message: `Archive destination conflict: caller STAR_HUB_INGEST_TOKEN does not match the node ingest token for ${nodeHubUrl}. Continuing in local-only mode; this ticket operation was not queued and will not be backfilled when configuration later matches.`,
        },
      };
    }
    return {
      archiveMode: "hub",
      archiveHubUrl: nodeHubUrl,
    };
  }
  if (disk.kind === "ok" && disk.config.paused) {
    if (normalizedEnvUrl !== undefined && normalizedEnvUrl.ok) {
      const callerHubUrl = normalizedEnvUrl.hubUrl;
      return {
        archiveMode: "local_only",
        archiveConflictReason: "ARCHIVE_DESTINATION_CONFLICT",
        archiveNotice: {
          code: "ARCHIVE_DESTINATION_CONFLICT",
          queued: false,
          callerHubUrl,
          message: `Archive destination conflict: caller STAR_HUB_INGEST_URL (${callerHubUrl}) conflicts with paused node reporting configuration. Continuing in local-only mode; this ticket operation was not queued and will not be backfilled when configuration later matches.`,
        },
      };
    }
    if (!envArchive.ok) {
      return {
        archiveMode: "local_only",
        archiveConflictReason: envArchive.code,
        archiveError: envArchive.message,
      };
    }
    return { archiveMode: "local_only" };
  }
  if (!envArchive.ok) {
    return {
      archiveMode: "local_only",
      archiveConflictReason: envArchive.code,
      archiveError: envArchive.message,
    };
  }
  // Missing config.json or node-identity-only config.json (hub: null, paused: false):
  // allow explicit ephemeral STAR_HUB_INGEST_* pairs to select hub mode.
  if (envArchive.archiveMode === "hub") {
    return {
      archiveMode: "hub",
      archiveHubUrl: envArchive.archiveHubUrl,
    };
  }
  return { archiveMode: "local_only" };
}

function sanitizeHistoryError(
  error: TicketHistoryError | undefined,
): TicketHistoryError | undefined {
  if (error === undefined) {
    return undefined;
  }
  return {
    code: error.code,
    message: error.message,
    ...(error.field !== undefined ? { field: error.field } : {}),
    ...(error.cyclePath !== undefined && error.cyclePath.length >= 2
      ? { cyclePath: [...error.cyclePath] }
      : {}),
  };
}

function sanitizeItemMetadata(
  metadata: TicketHistoryItemMetadata | undefined,
): TicketHistoryItemMetadata | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  const clean: {
    title?: string;
    status?: string;
    completed?: boolean;
    blockedBy?: string[];
  } = {};
  if (metadata.title !== undefined && metadata.title.length > 0) {
    clean.title = metadata.title;
  }
  if (metadata.status !== undefined) {
    clean.status = metadata.status;
  }
  if (metadata.completed !== undefined) {
    clean.completed = metadata.completed;
  }
  if (metadata.blockedBy !== undefined) {
    clean.blockedBy = [...metadata.blockedBy];
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

function sanitizeObservationDetails(
  details: TicketObservationDetails | undefined,
): TicketObservationDetails | undefined {
  if (details === undefined) {
    return undefined;
  }
  const clean: {
    ticketsDir?: string;
    completedStatuses?: string[];
    targetStatus?: string;
    previousTicketGraphId?: string;
    ticketIds?: string[];
    manifestTicketIds?: string[];
    refToTicketId?: Record<string, string>;
    error?: TicketHistoryError;
  } = {};
  if (details.ticketsDir !== undefined) {
    clean.ticketsDir = details.ticketsDir;
  }
  if (details.completedStatuses !== undefined) {
    clean.completedStatuses = [...details.completedStatuses];
  }
  if (details.targetStatus !== undefined) {
    clean.targetStatus = details.targetStatus;
  }
  if (details.previousTicketGraphId !== undefined) {
    clean.previousTicketGraphId = details.previousTicketGraphId;
  }
  if (details.ticketIds !== undefined) {
    clean.ticketIds = [...details.ticketIds];
  }
  if (details.manifestTicketIds !== undefined) {
    clean.manifestTicketIds = [...details.manifestTicketIds];
  }
  if (details.refToTicketId !== undefined) {
    const cleanMap: Record<string, string> = {};
    for (const [ref, ticketId] of Object.entries(details.refToTicketId)) {
      if (typeof ref === "string" && typeof ticketId === "string") {
        cleanMap[ref] = ticketId;
      }
    }
    if (Object.keys(cleanMap).length > 0) {
      clean.refToTicketId = cleanMap;
    }
  }
  const cleanErr = sanitizeHistoryError(details.error);
  if (cleanErr !== undefined) {
    clean.error = cleanErr;
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

export function loadKnownTicketIds(
  stateDirRealpath: string,
  ticketGraphId: string,
): Set<string> {
  return (
    withReadOnlyTicketsDb(stateDirRealpath, (db) => {
      const rows = db
        .prepare(
          "SELECT ticket_id FROM ticket_id_registry WHERE ticket_graph_id = ?",
        )
        .all(ticketGraphId) as readonly { readonly ticket_id?: unknown }[];
      const ids = new Set<string>();
      for (const row of rows) {
        if (typeof row.ticket_id === "string") {
          ids.add(row.ticket_id);
        }
      }
      return ids;
    }) ?? new Set<string>()
  );
}

export function recordTicketObservation(
  context: TicketHistoryContext,
  input: RecordTicketObservationInput,
): RecordedTicketObservation {
  const { stateDirRealpath, env } = context;
  assertSupportedStateDir(stateDirRealpath);
  const dbPath = resolveTicketsDbPath(stateDirRealpath);

  // Verify any existing non-empty tickets.sqlite read-only before mutating or running DDL.
  if (existsSync(dbPath)) {
    let existingStat;
    try {
      existingStat = lstatSync(dbPath);
    } catch (error) {
      throw new StarTicketsError({
        category: "storage_error",
        code: "TICKET_HISTORY_UNAVAILABLE",
        message: `Failed to inspect ticket history database '${dbPath}'.`,
        details: { dbPath },
        cause: error,
      });
    }
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new StarTicketsError({
        category: "storage_error",
        code: "TICKET_HISTORY_UNAVAILABLE",
        message: `Refusing to write ticket history database '${dbPath}': target is not a regular file.`,
        details: { dbPath },
      });
    }
    if (existingStat.size > 0) {
      withReadOnlyTicketsDb(stateDirRealpath, () => true);
    }
  }

  const archiveMeta =
    context.resolvedArchiveMeta ??
    resolveTicketObservationArchiveMeta(stateDirRealpath, env);
  const observationId = input.observationId ?? generateObservationId();
  const factId = observationId;
  const observedAt = input.observedAt ?? new Date().toISOString();
  const cleanDetails = sanitizeObservationDetails(input.details);
  const cleanGaps =
    input.gaps !== undefined && input.gaps.length > 0
      ? input.gaps.map((gap) => ({
          code: gap.code,
          ...(gap.filePath !== undefined ? { filePath: gap.filePath } : {}),
          ...(gap.ticketId !== undefined ? { ticketId: gap.ticketId } : {}),
          message: gap.message,
        }))
      : undefined;

  let db: DatabaseSync | undefined;
  let inTx = false;
  try {
    mkdirSync(stateDirRealpath, { recursive: true, mode: 0o700 });
    const DatabaseSyncCtor = loadDatabaseSync();
    db = new DatabaseSyncCtor(dbPath, {
      enableForeignKeyConstraints: true,
      timeout: 5000,
    });
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
    db.exec("BEGIN IMMEDIATE;");
    inTx = true;

    initializeTicketsSchema(db);
    verifyTicketsMeta(db, dbPath);
    db.exec("PRAGMA user_version = 3;");

    if (input.upsertGraph) {
      db.prepare(
        `INSERT INTO ticket_graphs (
          ticket_graph_id,
          latest_tickets_dir,
          latest_completed_statuses_json,
          first_seen_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(ticket_graph_id) DO UPDATE SET
          latest_tickets_dir = excluded.latest_tickets_dir,
          latest_completed_statuses_json = excluded.latest_completed_statuses_json,
          updated_at = excluded.updated_at`,
      ).run(
        input.ticketGraphId,
        input.ticketsDir,
        JSON.stringify(input.completedStatuses),
        observedAt,
        observedAt,
      );
    }

    // Record write origin only when a write operation actually modified a file,
    // keeping local history aligned with Hub `ticketChangeOrigin` semantics.
    const origin = hasWrittenTicketChange(input.operation, input.items)
      ? (input.writeOrigin ?? context.writeOrigin)
      : undefined;
    db.prepare(
      `INSERT INTO ticket_observations (
        observation_id,
        fact_id,
        ticket_graph_id,
        operation,
        copy_root,
        config_path,
        observed_at,
        completeness,
        gaps_json,
        origin_session_id,
        origin_turn_id,
        origin_archive_mode,
        origin_archive_hub_url,
        archive_mode,
        archive_hub_url,
        archive_conflict_reason,
        result_status,
        details_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      observationId,
      factId,
      input.ticketGraphId,
      input.operation,
      input.copyRoot,
      input.configPath,
      observedAt,
      input.completeness,
      cleanGaps !== undefined ? JSON.stringify(cleanGaps) : null,
      origin?.originSessionId ?? null,
      origin?.originTurnId ?? null,
      origin?.originArchiveMode ?? null,
      origin?.originArchiveHubUrl ?? null,
      archiveMeta.archiveMode,
      archiveMeta.archiveHubUrl ?? null,
      archiveMeta.archiveConflictReason ?? null,
      input.resultStatus,
      cleanDetails !== undefined ? JSON.stringify(cleanDetails) : null,
    );

    const insertRegistry = db.prepare(
      `INSERT OR IGNORE INTO ticket_id_registry (
        ticket_graph_id,
        ticket_id,
        first_seen_at
      ) VALUES (?, ?, ?)`,
    );
    const insertBlob = db.prepare(
      `INSERT OR IGNORE INTO ticket_content_blobs (
        content_hash,
        byte_length,
        content
      ) VALUES (?, ?, ?)`,
    );
    const insertItem = db.prepare(
      `INSERT INTO ticket_observation_items (
        observation_id,
        seq,
        ticket_id,
        file_path,
        file_state,
        history_state,
        status_before,
        status_after,
        blocked_by_before_json,
        blocked_by_after_json,
        content_hash,
        metadata_json,
        error_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const item of input.items) {
      let contentHash: string | null = null;
      if (item.content !== undefined) {
        const bytes = Buffer.from(item.content, "utf8");
        contentHash = sha256BufferHex(bytes);
        insertBlob.run(contentHash, bytes.byteLength, bytes);
      }
      if (
        item.fileState === "written" ||
        item.fileState === "unchanged" ||
        item.fileState === "observed"
      ) {
        insertRegistry.run(input.ticketGraphId, item.ticketId, observedAt);
      }
      const cleanMeta = sanitizeItemMetadata(item.metadata);
      const cleanErr = sanitizeHistoryError(item.error);
      insertItem.run(
        observationId,
        item.seq,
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
        contentHash,
        cleanMeta !== undefined ? JSON.stringify(cleanMeta) : null,
        cleanErr !== undefined ? JSON.stringify(cleanErr) : null,
      );
    }

    db.exec("COMMIT;");
    inTx = false;
    return { observationId, factId, observedAt, archiveMeta };
  } catch (error) {
    if (inTx && db !== undefined) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure while surfacing the original write error.
      }
    }
    if (error instanceof StarTicketsError) {
      throw error;
    }
    throw new StarTicketsError({
      category: "storage_error",
      code: "TICKET_HISTORY_WRITE_FAILED",
      message: `Failed to record ticket history in '${dbPath}': ${error instanceof Error ? error.message : String(error)}`,
      details: { dbPath },
      cause: error,
    });
  } finally {
    db?.close();
  }
}

export function toTicketHistoryGap(error: unknown): TicketHistoryGap {
  if (error instanceof StarTicketsError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof StateGenerationError) {
    return { code: error.code, message: error.message };
  }
  return {
    code: "TICKET_HISTORY_WRITE_FAILED",
    message:
      error instanceof Error
        ? error.message
        : `Failed to record ticket history: ${String(error)}`,
  };
}

function parseOptionalJson<T>(raw: unknown): T | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function parseStringArrayJson(raw: unknown): string[] | undefined {
  const parsed = parseOptionalJson<unknown>(raw);
  if (
    Array.isArray(parsed) &&
    parsed.every((item) => typeof item === "string")
  ) {
    return parsed;
  }
  return undefined;
}

export function listTicketHistory(
  stateDirRealpath: string,
  options: {
    readonly ticketGraphId?: string | undefined;
    readonly turnId?: string | undefined;
    readonly copyRoot?: string | undefined;
    readonly ticketId?: string | undefined;
    readonly includeContent?: boolean | undefined;
    readonly limit?: number | undefined;
    readonly cursor?: string | undefined;
  },
): ListTicketHistoryResult {
  if (options.ticketGraphId === undefined && options.turnId === undefined) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: "Specify a ticket graph or turnId when querying history.",
      details: { field: "turnId" },
    });
  }
  const limit = options.limit ?? DEFAULT_TICKET_HISTORY_LIMIT;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_TICKET_HISTORY_LIMIT
  ) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: `Invalid history limit '${String(limit)}': expected an integer between 1 and ${String(MAX_TICKET_HISTORY_LIMIT)}.`,
      details: { field: "limit" },
    });
  }

  let cursorPayload: HistoryCursorPayload | undefined;
  if (options.cursor !== undefined) {
    cursorPayload = decodeHistoryCursor(options.cursor);
    if (
      cursorPayload === undefined ||
      cursorPayload.graphId !== (options.ticketGraphId ?? null) ||
      (cursorPayload.turnId ?? null) !== (options.turnId ?? null) ||
      cursorPayload.copyRoot !== (options.copyRoot ?? null) ||
      cursorPayload.ticketId !== (options.ticketId ?? null)
    ) {
      throw new StarTicketsError({
        category: "invalid_argument",
        code: "INVALID_CURSOR",
        message: "Invalid or mismatched ticket history pagination cursor.",
        details: { field: "cursor" },
      });
    }
  }

  const includeContent = options.includeContent === true;
  const page = withReadOnlyTicketsDb(stateDirRealpath, (db) => {
    const tableInfo = db
      .prepare("PRAGMA table_info(ticket_observations)")
      .all() as readonly { readonly name?: unknown }[];
    const hasOriginArchiveHubUrl = tableInfo.some(
      (col) => col.name === "origin_archive_hub_url",
    );
    const originArchiveHubUrlSelect = hasOriginArchiveHubUrl
      ? "o.origin_archive_hub_url"
      : "NULL AS origin_archive_hub_url";

    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (options.ticketGraphId !== undefined) {
      conditions.push("o.ticket_graph_id = ?");
      params.push(options.ticketGraphId);
    }
    if (options.turnId !== undefined) {
      const writeOps = [...TICKET_WRITE_OPERATIONS];
      conditions.push("o.origin_turn_id = ?");
      params.push(options.turnId);
      conditions.push(`o.operation IN (${writeOps.map(() => "?").join(", ")})`);
      params.push(...writeOps);
    }
    if (options.copyRoot !== undefined) {
      conditions.push("o.copy_root = ?");
      params.push(options.copyRoot);
    }
    if (options.ticketId !== undefined || options.turnId !== undefined) {
      // Check ticketId and file_state='written' on the same row so a turnId query
      // never matches an observation via an unchanged ticket alongside a written one.
      const existsClauses = ["fi.observation_id = o.observation_id"];
      if (options.ticketId !== undefined) {
        existsClauses.push("fi.ticket_id = ?");
        params.push(options.ticketId);
      }
      if (options.turnId !== undefined) {
        existsClauses.push("fi.file_state = 'written'");
      }
      conditions.push(
        `EXISTS (SELECT 1 FROM ticket_observation_items fi WHERE ${existsClauses.join(" AND ")})`,
      );
    }
    if (cursorPayload !== undefined) {
      conditions.push(
        "(o.observed_at < ? OR (o.observed_at = ? AND o.rowid < ?))",
      );
      params.push(
        cursorPayload.observedAt,
        cursorPayload.observedAt,
        cursorPayload.rowSeq,
      );
    }
    params.push(limit + 1);

    const obsRows = db
      .prepare(
        `SELECT
          o.rowid AS row_seq,
          o.observation_id,
          o.fact_id,
          o.ticket_graph_id,
          o.operation,
          o.copy_root,
          o.config_path,
          o.observed_at,
          o.completeness,
          o.gaps_json,
          o.origin_session_id,
          o.origin_turn_id,
          o.origin_archive_mode,
          ${originArchiveHubUrlSelect},
          o.archive_mode,
          o.archive_hub_url,
          o.archive_conflict_reason,
          o.result_status,
          o.details_json
        FROM ticket_observations o
        WHERE ${conditions.join(" AND ")}
        ORDER BY o.observed_at DESC, o.rowid DESC
        LIMIT ?`,
      )
      .all(...params) as readonly Record<string, unknown>[];

    const hasMore = obsRows.length > limit;
    const selectedRows = hasMore ? obsRows.slice(0, limit) : obsRows;
    if (selectedRows.length === 0) {
      return { items: [] as TicketHistoryObservation[] };
    }

    const obsIds = selectedRows.map((row) => String(row.observation_id));
    const placeholders = obsIds.map(() => "?").join(", ");
    const itemClauses = [`i.observation_id IN (${placeholders})`];
    const itemParams: string[] = [...obsIds];
    if (options.ticketId !== undefined) {
      itemClauses.push("i.ticket_id = ?");
      itemParams.push(options.ticketId);
    }
    if (options.turnId !== undefined) {
      itemClauses.push("i.file_state = 'written'");
    }

    const contentSelect = includeContent ? ", b.content AS blob_content" : "";
    const itemRows = db
      .prepare(
        `SELECT
          i.observation_id,
          i.seq,
          i.ticket_id,
          i.file_path,
          i.file_state,
          i.history_state,
          i.status_before,
          i.status_after,
          i.blocked_by_before_json,
          i.blocked_by_after_json,
          i.content_hash,
          i.metadata_json,
          i.error_json,
          b.byte_length AS blob_byte_length${contentSelect}
        FROM ticket_observation_items i
        LEFT JOIN ticket_content_blobs b ON b.content_hash = i.content_hash
        WHERE ${itemClauses.join(" AND ")}
        ORDER BY i.observation_id, i.seq ASC`,
      )
      .all(...itemParams) as readonly Record<string, unknown>[];

    const itemsByObs = new Map<string, TicketHistoryItem[]>();
    for (const row of itemRows) {
      const obsId = String(row.observation_id);
      const blockedByBefore = parseStringArrayJson(row.blocked_by_before_json);
      const blockedByAfter = parseStringArrayJson(row.blocked_by_after_json);
      const metadata = parseOptionalJson<TicketHistoryItemMetadata>(
        row.metadata_json,
      );
      const error = parseOptionalJson<TicketHistoryError>(row.error_json);
      const rawContent = row.blob_content;
      const content =
        includeContent && rawContent instanceof Uint8Array
          ? Buffer.from(rawContent).toString("utf8")
          : undefined;
      const item: TicketHistoryItem = {
        seq: Number(row.seq),
        ticketId: String(row.ticket_id),
        ...(typeof row.file_path === "string"
          ? { filePath: row.file_path }
          : {}),
        fileState: String(row.file_state) as TicketHistoryFileState,
        historyState: String(row.history_state) as TicketHistoryState,
        ...(typeof row.status_before === "string"
          ? { statusBefore: row.status_before }
          : {}),
        ...(typeof row.status_after === "string"
          ? { statusAfter: row.status_after }
          : {}),
        ...(blockedByBefore !== undefined ? { blockedByBefore } : {}),
        ...(blockedByAfter !== undefined ? { blockedByAfter } : {}),
        ...(typeof row.content_hash === "string"
          ? { contentHash: row.content_hash }
          : {}),
        ...(typeof row.blob_byte_length === "number"
          ? { contentByteLength: row.blob_byte_length }
          : {}),
        ...(content !== undefined ? { content } : {}),
        ...(metadata !== undefined ? { metadata } : {}),
        ...(error !== undefined ? { error } : {}),
      };
      const existing = itemsByObs.get(obsId) ?? [];
      existing.push(item);
      itemsByObs.set(obsId, existing);
    }

    const items: TicketHistoryObservation[] = selectedRows.map((row) => {
      const obsId = String(row.observation_id);
      const gaps = parseOptionalJson<TicketHistoryGap[]>(row.gaps_json);
      const details = parseOptionalJson<TicketObservationDetails>(
        row.details_json,
      );
      return {
        observationId: obsId as `obs_${string}`,
        factId: String(row.fact_id) as `obs_${string}`,
        ticketGraphId: String(row.ticket_graph_id) as `tg_${string}`,
        operation: String(row.operation) as TicketObservationOperation,
        copyRoot: String(row.copy_root),
        configPath: String(row.config_path),
        observedAt: String(row.observed_at),
        completeness: String(row.completeness) as TicketObservationCompleteness,
        ...(gaps !== undefined ? { gaps } : {}),
        ...(typeof row.origin_session_id === "string"
          ? { originSessionId: row.origin_session_id }
          : {}),
        ...(typeof row.origin_turn_id === "string"
          ? { originTurnId: row.origin_turn_id }
          : {}),
        ...(row.origin_archive_mode === "local_only" ||
        row.origin_archive_mode === "hub"
          ? { originArchiveMode: row.origin_archive_mode }
          : {}),
        ...(typeof row.origin_archive_hub_url === "string"
          ? { originArchiveHubUrl: row.origin_archive_hub_url }
          : {}),
        archiveMode: row.archive_mode === "hub" ? "hub" : "local_only",
        ...(typeof row.archive_hub_url === "string"
          ? { archiveHubUrl: row.archive_hub_url }
          : {}),
        ...(typeof row.archive_conflict_reason === "string"
          ? { archiveConflictReason: row.archive_conflict_reason }
          : {}),
        resultStatus: String(
          row.result_status,
        ) as TicketObservationResultStatus,
        ...(details !== undefined ? { details } : {}),
        items: itemsByObs.get(obsId) ?? [],
      };
    });

    const lastRow = selectedRows.at(-1);
    const nextCursor =
      hasMore && lastRow !== undefined
        ? encodeHistoryCursor({
            v: 1,
            kind: "ticket_history",
            graphId: options.ticketGraphId ?? null,
            turnId: options.turnId ?? null,
            copyRoot: options.copyRoot ?? null,
            ticketId: options.ticketId ?? null,
            observedAt: String(lastRow.observed_at),
            rowSeq: Number(lastRow.row_seq),
          })
        : undefined;

    return {
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  });

  return {
    ...(options.ticketGraphId !== undefined
      ? { ticketGraphId: options.ticketGraphId as `tg_${string}` }
      : {}),
    ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
    ...(options.ticketId !== undefined ? { ticketId: options.ticketId } : {}),
    ...(options.copyRoot !== undefined ? { copyRoot: options.copyRoot } : {}),
    items: page?.items ?? [],
    ...(page?.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}
