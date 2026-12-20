import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
let cachedDatabaseSync: typeof DatabaseSync | undefined;

function loadDatabaseSync(): typeof DatabaseSync {
  if (cachedDatabaseSync === undefined) {
    // Load node:sqlite lazily so CLI entry points and managed guards never emit
    // Node 24's ExperimentalWarning: SQLite on stderr unless a DB file is probed.
    const sqlite = require("node:sqlite") as typeof import("node:sqlite");
    cachedDatabaseSync = sqlite.DatabaseSync;
  }
  return cachedDatabaseSync;
}

import { daemonDiagnosticsSchema, type HubWorkSummary } from "@star/protocol";

import { normalizeHubUrl } from "./env.ts";
import { canonicalizePath } from "./paths.ts";

export const STAR_STORAGE_GENERATION = "3" as const;
export const LEGACY_STATE_DIR_UNSUPPORTED =
  "LEGACY_STATE_DIR_UNSUPPORTED" as const;
export const STATE_DIR_GENERATION_MISMATCH =
  "STATE_DIR_GENERATION_MISMATCH" as const;

export const UPGRADE_ORDER_HINT =
  "Upgrade order: (1) finish active turns, handle worktrees, and flush pending archive uploads with your previous Star installation (0.2.0 or development v2), then stop the old daemon and Hub; (2) deploy the new Hub with a fresh STAR_HUB_DB_PATH (default /data/hub-v3.sqlite); (3) start the new node with a fresh STAR_STATE_DIR (default <xdgData>/star-v3) and configure reporting; (4) switch readers to the new star-hub client.";

const legacyNodeTableNames = new Set([
  "sessions",
  "turns",
  "idempotency_requests",
  "transcript_blobs",
  "transcript_entries",
  "transcript_attachments",
  "tool_calls",
  "milestones",
  "usage_ledger",
  "quota_snapshots",
  "harness_quota_state",
  "outbox",
  "hub_sync_state",
  "hub_acked_blobs",
]);

const legacyTicketsTableNames = new Set([
  "ticket_graphs",
  "ticket_id_registry",
  "ticket_content_blobs",
  "ticket_observations",
  "ticket_observation_items",
]);

const CURRENT_JSON_SCHEMA_VERSION = 3;
const CURRENT_TICKETS_SCHEMA_VERSION = "2";

export type StateDirGenerationInspection =
  | { readonly status: "fresh" }
  | { readonly status: "current_v3" }
  | {
      readonly status: "legacy_unsupported";
      readonly stateDirRealpath: string;
      readonly reasons: readonly string[];
      readonly message: string;
    }
  | {
      readonly status: "generation_mismatch";
      readonly stateDirRealpath: string;
      readonly reasons: readonly string[];
      readonly message: string;
    };

export class StateGenerationError extends Error {
  override readonly name = "StateGenerationError";
  readonly category = "node_conflict" as const;
  readonly code:
    | typeof LEGACY_STATE_DIR_UNSUPPORTED
    | typeof STATE_DIR_GENERATION_MISMATCH;
  readonly details: Readonly<Record<string, unknown>>;
  readonly retryable = false;

  constructor(init: {
    readonly code:
      | typeof LEGACY_STATE_DIR_UNSUPPORTED
      | typeof STATE_DIR_GENERATION_MISMATCH;
    readonly message: string;
    readonly details: Readonly<Record<string, unknown>>;
    readonly cause?: unknown;
  }) {
    super(
      init.message,
      init.cause !== undefined ? { cause: init.cause } : undefined,
    );
    this.code = init.code;
    this.details = init.details;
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

type JsonVersionProbe =
  | { readonly kind: "missing_or_unreadable" }
  | { readonly kind: "version"; readonly version: number }
  | { readonly kind: "invalid_version"; readonly value: unknown }
  | { readonly kind: "unversioned"; readonly value: Record<string, unknown> };

function readRegularJsonVersionProbe(filePath: string): JsonVersionProbe {
  let fd: number | undefined;
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { kind: "missing_or_unreadable" };
    }
    fd = openSync(
      filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return { kind: "missing_or_unreadable" };
    }
    const record = parsed as Record<string, unknown>;
    if ("schemaVersion" in record) {
      return typeof record.schemaVersion === "number"
        ? { kind: "version", version: record.schemaVersion }
        : { kind: "invalid_version", value: record.schemaVersion };
    }
    return { kind: "unversioned", value: record };
  } catch {
    return { kind: "missing_or_unreadable" };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function classifyJsonSchemaMarker(options: {
  readonly label: string;
  readonly probe: JsonVersionProbe;
  readonly legacyReasons: string[];
  readonly mismatchReasons: string[];
  readonly allowUnversionedLegacyDiagnostics?: boolean;
}): boolean {
  const { label, probe, legacyReasons, mismatchReasons } = options;
  if (probe.kind === "missing_or_unreadable") {
    return false;
  }
  if (probe.kind === "invalid_version") {
    mismatchReasons.push(
      `${label} has non-numeric schemaVersion (${JSON.stringify(probe.value)}; expected ${String(CURRENT_JSON_SCHEMA_VERSION)})`,
    );
    return false;
  }
  if (probe.kind === "unversioned") {
    if (
      options.allowUnversionedLegacyDiagnostics === true &&
      daemonDiagnosticsSchema.safeParse(probe.value).success
    ) {
      legacyReasons.push(
        `${label} uses an unversioned legacy diagnostics snapshot (Star 0.2.0)`,
      );
    }
    return false;
  }
  if (probe.version === CURRENT_JSON_SCHEMA_VERSION) {
    return true;
  }
  if (probe.version === 1 || probe.version === 2) {
    const genLabel = probe.version === 1 ? "Star 0.2.0" : "development v2";
    legacyReasons.push(
      `${label} has schemaVersion ${String(probe.version)} (${genLabel})`,
    );
    return false;
  }
  mismatchReasons.push(
    `${label} has unsupported schemaVersion ${String(probe.version)} (expected ${String(CURRENT_JSON_SCHEMA_VERSION)})`,
  );
  return false;
}

type SqliteProbeOutcome =
  | { readonly status: "absent_or_empty" }
  | { readonly status: "unreadable_corrupt" }
  | { readonly status: "current_v3" }
  | { readonly status: "legacy_unsupported"; readonly reason: string }
  | { readonly status: "generation_mismatch"; readonly reason: string }
  | { readonly status: "inconclusive" };

function listUserTables(db: DatabaseSync): Set<string> {
  const tableRows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all() as readonly { readonly name?: unknown }[];
  return new Set(
    tableRows
      .map((row) => row.name)
      .filter((name): name is string => typeof name === "string"),
  );
}

function inspectOpenedNodeSqlite(
  db: DatabaseSync,
  dbPath: string,
): SqliteProbeOutcome {
  const tables = listUserTables(db);
  if (tables.size === 0) {
    return { status: "inconclusive" };
  }

  if (tables.has("node_meta")) {
    const row = db
      .prepare("SELECT value FROM node_meta WHERE key = 'storage_generation'")
      .get() as { readonly value?: unknown } | undefined;
    const generation = typeof row?.value === "string" ? row.value : undefined;
    if (generation === STAR_STORAGE_GENERATION) {
      return { status: "current_v3" };
    }
    if (generation === undefined || generation === "1" || generation === "2") {
      return {
        status: "legacy_unsupported",
        reason: `'${dbPath}' uses an unsupported legacy storage generation (${generation === undefined ? "missing" : `'${generation}'`}; expected '${STAR_STORAGE_GENERATION}')`,
      };
    }
    return {
      status: "generation_mismatch",
      reason: `'${dbPath}' uses an incompatible storage generation ('${generation}'; expected '${STAR_STORAGE_GENERATION}')`,
    };
  }

  for (const table of tables) {
    if (legacyNodeTableNames.has(table)) {
      return {
        status: "legacy_unsupported",
        reason: `'${dbPath}' uses an unsupported Star 0.2.0 storage format`,
      };
    }
  }

  return {
    status: "generation_mismatch",
    reason: `'${dbPath}' contains an unrecognized storage layout`,
  };
}

function inspectOpenedTicketsSqlite(
  db: DatabaseSync,
  dbPath: string,
): SqliteProbeOutcome {
  const tables = listUserTables(db);
  if (tables.size === 0) {
    return { status: "inconclusive" };
  }

  if (tables.has("tickets_meta")) {
    const rows = db
      .prepare(
        "SELECT key, value FROM tickets_meta WHERE key IN ('storage_generation', 'schema_version')",
      )
      .all() as readonly { readonly key?: unknown; readonly value?: unknown }[];
    const meta = new Map<string, string>();
    for (const row of rows) {
      if (typeof row.key === "string" && typeof row.value === "string") {
        meta.set(row.key, row.value);
      }
    }
    const generation = meta.get("storage_generation");
    const schemaVersion = meta.get("schema_version");
    if (
      generation === STAR_STORAGE_GENERATION &&
      schemaVersion === CURRENT_TICKETS_SCHEMA_VERSION
    ) {
      return { status: "current_v3" };
    }
    if (
      generation === undefined ||
      generation === "1" ||
      generation === "2" ||
      (generation === STAR_STORAGE_GENERATION && schemaVersion === "1")
    ) {
      return {
        status: "legacy_unsupported",
        reason: `'${dbPath}' uses an unsupported legacy ticket history generation (storage_generation=${generation === undefined ? "missing" : `'${generation}'`}, schema_version=${schemaVersion === undefined ? "missing" : `'${schemaVersion}'`}; expected '${STAR_STORAGE_GENERATION}' / '${CURRENT_TICKETS_SCHEMA_VERSION}')`,
      };
    }
    return {
      status: "generation_mismatch",
      reason: `'${dbPath}' uses an incompatible ticket history generation (storage_generation='${generation}', schema_version=${schemaVersion === undefined ? "missing" : `'${schemaVersion}'`}; expected '${STAR_STORAGE_GENERATION}' / '${CURRENT_TICKETS_SCHEMA_VERSION}')`,
    };
  }

  for (const table of tables) {
    if (legacyTicketsTableNames.has(table)) {
      return {
        status: "legacy_unsupported",
        reason: `'${dbPath}' uses an unsupported legacy ticket history format`,
      };
    }
  }

  return {
    status: "generation_mismatch",
    reason: `'${dbPath}' contains an unrecognized ticket history layout`,
  };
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

function inspectSqliteReadOnly(
  dbPath: string,
  inspectOpened: (db: DatabaseSync, dbPath: string) => SqliteProbeOutcome,
  options?: { readonly deferCorruptToOwner?: boolean },
): SqliteProbeOutcome {
  let stat;
  try {
    stat = lstatSync(dbPath);
  } catch (error) {
    const code = getFsErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "absent_or_empty" };
    }
    return { status: "inconclusive" };
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
    return { status: "absent_or_empty" };
  }

  const walSize = getFileSizeIfRegular(`${dbPath}-wal`) ?? 0;

  const DatabaseSyncCtor = loadDatabaseSync();

  // Open with immutable=1 first so WAL databases never spawn -shm/-wal side-effect files.
  const immutableUri = `${pathToFileURL(path.resolve(dbPath)).href}?mode=ro&immutable=1`;
  let immutableOutcome: SqliteProbeOutcome;
  let immutableDb: DatabaseSync | undefined;
  try {
    immutableDb = new DatabaseSyncCtor(immutableUri, { readOnly: true });
    immutableOutcome = inspectOpened(immutableDb, dbPath);
  } catch (error) {
    if (walSize === 0) {
      if (options?.deferCorruptToOwner === true) {
        return { status: "unreadable_corrupt" };
      }
      return {
        status: "generation_mismatch",
        reason: `'${dbPath}' could not be read as a supported Star SQLite database (${error instanceof Error ? error.message : String(error)})`,
      };
    }
    immutableOutcome = { status: "inconclusive" };
  } finally {
    immutableDb?.close();
  }

  if (immutableOutcome.status !== "inconclusive" || walSize === 0) {
    return immutableOutcome.status === "inconclusive"
      ? {
          status: "generation_mismatch",
          reason: `'${dbPath}' is non-empty but does not match a supported Star storage generation`,
        }
      : immutableOutcome;
  }

  // Uncheckpointed WAL holds schema pages: replay inside a disposable temp copy to keep the source dir untouched.
  let probeDir: string | undefined;
  let tempDb: DatabaseSync | undefined;
  try {
    probeDir = mkdtempSync(path.join(tmpdir(), "star-state-probe-"));
    const tempDbPath = path.join(probeDir, path.basename(dbPath));
    copyFileSync(dbPath, tempDbPath);
    copyFileSync(`${dbPath}-wal`, `${tempDbPath}-wal`);
    tempDb = new DatabaseSyncCtor(tempDbPath, { readOnly: true });
    const walOutcome = inspectOpened(tempDb, dbPath);
    return walOutcome.status === "inconclusive"
      ? {
          status: "generation_mismatch",
          reason: `'${dbPath}' (with WAL) does not match a supported Star storage generation`,
        }
      : walOutcome;
  } catch (error) {
    if (options?.deferCorruptToOwner === true) {
      return { status: "unreadable_corrupt" };
    }
    return {
      status: "generation_mismatch",
      reason: `'${dbPath}' (with WAL) could not be read as a supported Star SQLite database (${error instanceof Error ? error.message : String(error)})`,
    };
  } finally {
    tempDb?.close();
    if (probeDir !== undefined) {
      rmSync(probeDir, { recursive: true, force: true });
    }
  }
}

export function formatLegacyStateDirMessage(
  stateDirRealpath: string,
  reasons: readonly string[],
): string {
  return `Refusing to use unsupported legacy state directory '${stateDirRealpath}': ${reasons.join("; ")}. Existing state, SQLite files, ticket history, and worktrees were left untouched. ${UPGRADE_ORDER_HINT}`;
}

export function formatStateDirGenerationMismatchMessage(
  stateDirRealpath: string,
  reasons: readonly string[],
): string {
  return `Refusing to use state directory '${stateDirRealpath}' with unsupported storage generation: ${reasons.join("; ")}. Existing files were left untouched. Use a fresh STAR_STATE_DIR (default <xdgData>/star-v3).`;
}

/**
 * Passively inspects a node state directory without creating directories,
 * modifying files, or creating SQLite `-wal`/`-shm` side-effect files.
 */
export function inspectStateDirGeneration(
  stateDirRealpath: string,
  options?: {
    readonly worktreesDir?: string;
    readonly dbPath?: string;
  },
): StateDirGenerationInspection {
  const canonicalStateDir = canonicalizePath(stateDirRealpath);
  try {
    const st = lstatSync(canonicalStateDir);
    if (!st.isDirectory()) {
      return { status: "fresh" };
    }
  } catch (error) {
    const code = getFsErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "fresh" };
    }
    return { status: "fresh" };
  }

  const legacyReasons: string[] = [];
  const mismatchReasons: string[] = [];
  let sawCurrentV3 = false;

  if (
    classifyJsonSchemaMarker({
      label: "node-identity.json",
      probe: readRegularJsonVersionProbe(
        path.join(canonicalStateDir, "node-identity.json"),
      ),
      legacyReasons,
      mismatchReasons,
    })
  ) {
    sawCurrentV3 = true;
  }

  if (
    classifyJsonSchemaMarker({
      label: "config.json",
      probe: readRegularJsonVersionProbe(
        path.join(canonicalStateDir, "config.json"),
      ),
      legacyReasons,
      mismatchReasons,
    })
  ) {
    sawCurrentV3 = true;
  }

  if (
    classifyJsonSchemaMarker({
      label: "last-diagnostics.json",
      probe: readRegularJsonVersionProbe(
        path.join(canonicalStateDir, "last-diagnostics.json"),
      ),
      legacyReasons,
      mismatchReasons,
      allowUnversionedLegacyDiagnostics: true,
    })
  ) {
    sawCurrentV3 = true;
  }

  const dbPath = options?.dbPath ?? path.join(canonicalStateDir, "star.sqlite");
  const dbOutcome = inspectSqliteReadOnly(dbPath, inspectOpenedNodeSqlite);
  if (dbOutcome.status === "legacy_unsupported") {
    legacyReasons.push(dbOutcome.reason);
  } else if (dbOutcome.status === "generation_mismatch") {
    mismatchReasons.push(dbOutcome.reason);
  } else if (dbOutcome.status === "current_v3") {
    sawCurrentV3 = true;
  }

  // Defer corrupt non-SQLite tickets.sqlite files to history-store so ticket
  // writes still report TICKET_HISTORY_CORRUPT as historyGap instead of a false
  // generation conflict, while legacy/mismatched SQLite generations block upfront.
  const ticketsDbPath = path.join(canonicalStateDir, "tickets.sqlite");
  const ticketsOutcome = inspectSqliteReadOnly(
    ticketsDbPath,
    inspectOpenedTicketsSqlite,
    { deferCorruptToOwner: true },
  );
  if (ticketsOutcome.status === "legacy_unsupported") {
    legacyReasons.push(ticketsOutcome.reason);
  } else if (ticketsOutcome.status === "generation_mismatch") {
    mismatchReasons.push(ticketsOutcome.reason);
  } else if (ticketsOutcome.status === "current_v3") {
    sawCurrentV3 = true;
  }

  const worktreeDirsToCheck = new Set<string>([
    path.join(canonicalStateDir, "worktrees"),
  ]);
  if (options?.worktreesDir !== undefined) {
    worktreeDirsToCheck.add(canonicalizePath(options.worktreesDir));
  }
  for (const wtDir of worktreeDirsToCheck) {
    const markerPath = path.join(wtDir, ".star-worktree-owner.json");
    if (
      classifyJsonSchemaMarker({
        label: `'${markerPath}'`,
        probe: readRegularJsonVersionProbe(markerPath),
        legacyReasons,
        mismatchReasons,
      })
    ) {
      sawCurrentV3 = true;
    }
  }

  if (legacyReasons.length > 0) {
    return {
      status: "legacy_unsupported",
      stateDirRealpath: canonicalStateDir,
      reasons: legacyReasons,
      message: formatLegacyStateDirMessage(canonicalStateDir, legacyReasons),
    };
  }

  if (mismatchReasons.length > 0) {
    return {
      status: "generation_mismatch",
      stateDirRealpath: canonicalStateDir,
      reasons: mismatchReasons,
      message: formatStateDirGenerationMismatchMessage(
        canonicalStateDir,
        mismatchReasons,
      ),
    };
  }

  return sawCurrentV3 ? { status: "current_v3" } : { status: "fresh" };
}

/**
 * Throws `StateGenerationError` when `stateDirRealpath` belongs to Star 0.2.0,
 * development v2, or an unsupported storage generation, leaving all files untouched.
 */
export function assertSupportedStateDirGeneration(
  stateDirRealpath: string,
  options?: {
    readonly worktreesDir?: string;
    readonly dbPath?: string;
  },
): void {
  const inspection = inspectStateDirGeneration(stateDirRealpath, options);
  if (inspection.status === "legacy_unsupported") {
    throw new StateGenerationError({
      code: LEGACY_STATE_DIR_UNSUPPORTED,
      message: inspection.message,
      details: {
        stateDirRealpath: inspection.stateDirRealpath,
        reasons: inspection.reasons,
        recommendedAction: UPGRADE_ORDER_HINT,
      },
    });
  }
  if (inspection.status === "generation_mismatch") {
    throw new StateGenerationError({
      code: STATE_DIR_GENERATION_MISMATCH,
      message: inspection.message,
      details: {
        stateDirRealpath: inspection.stateDirRealpath,
        reasons: inspection.reasons,
        recommendedAction:
          "Use a fresh STAR_STATE_DIR (default <xdgData>/star-v3) and do not modify unknown database files.",
      },
    });
  }
}

function canonicalizeProbeHubUrl(raw: string): string {
  const normalized = normalizeHubUrl(raw);
  return normalized.ok ? normalized.hubUrl : raw.trim();
}

function readHubWorkFromOpenedSqlite(db: DatabaseSync): HubWorkSummary[] {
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

  const byHub = new Map<
    string,
    {
      pendingOutboxCount: number;
      openSessionIds: Set<string>;
      pendingWorktreeSessionIds: Set<string>;
    }
  >();
  const ensureHub = (rawUrl: string) => {
    const hubUrl = canonicalizeProbeHubUrl(rawUrl);
    let entry = byHub.get(hubUrl);
    if (entry === undefined) {
      entry = {
        pendingOutboxCount: 0,
        openSessionIds: new Set(),
        pendingWorktreeSessionIds: new Set(),
      };
      byHub.set(hubUrl, entry);
    }
    return entry;
  };

  if (tables.has("outbox")) {
    const rows = db
      .prepare(
        "SELECT target_hub_url, COUNT(*) AS cnt FROM outbox GROUP BY target_hub_url",
      )
      .all() as readonly {
      readonly target_hub_url?: unknown;
      readonly cnt?: unknown;
    }[];
    for (const row of rows) {
      if (typeof row.target_hub_url === "string") {
        const count = Number(row.cnt ?? 0);
        if (count > 0) {
          ensureHub(row.target_hub_url).pendingOutboxCount += count;
        }
      }
    }
  }

  if (tables.has("sessions")) {
    const rows = db
      .prepare(
        `SELECT archive_hub_url, session_id
         FROM sessions
         WHERE archive_mode = 'hub'
           AND archive_hub_url IS NOT NULL
           AND lifecycle = 'open'
         ORDER BY session_id ASC`,
      )
      .all() as readonly {
      readonly archive_hub_url?: unknown;
      readonly session_id?: unknown;
    }[];
    for (const row of rows) {
      if (
        typeof row.archive_hub_url === "string" &&
        typeof row.session_id === "string"
      ) {
        ensureHub(row.archive_hub_url).openSessionIds.add(row.session_id);
      }
    }
  }

  if (tables.has("managed_worktrees")) {
    const rows = db
      .prepare(
        `SELECT archive_hub_url, creator_session_id
         FROM managed_worktrees
         WHERE archive_mode = 'hub'
           AND archive_hub_url IS NOT NULL
           AND state NOT IN ('reclaimed', 'retained_final')
         ORDER BY creator_session_id ASC`,
      )
      .all() as readonly {
      readonly archive_hub_url?: unknown;
      readonly creator_session_id?: unknown;
    }[];
    for (const row of rows) {
      if (
        typeof row.archive_hub_url === "string" &&
        typeof row.creator_session_id === "string"
      ) {
        ensureHub(row.archive_hub_url).pendingWorktreeSessionIds.add(
          row.creator_session_id,
        );
      }
    }
  }

  const summaries: HubWorkSummary[] = [];
  for (const [hubUrl, entry] of [...byHub.entries()].toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const openSessionIds = [...entry.openSessionIds].toSorted();
    const pendingWorktreeSessionIds = [
      ...entry.pendingWorktreeSessionIds,
    ].toSorted();
    if (
      entry.pendingOutboxCount > 0 ||
      openSessionIds.length > 0 ||
      pendingWorktreeSessionIds.length > 0
    ) {
      summaries.push({
        hubUrl,
        pendingOutboxCount: entry.pendingOutboxCount,
        openSessionIds,
        pendingWorktreeSessionIds,
      });
    }
  }
  return summaries;
}

/**
 * Passively inspects `star.sqlite` for unfinished single-hub archival work
 * (pending archive uploads, open hub sessions, and unreclaimed hub worktrees)
 * without creating directories, modifying files, or leaving `-wal`/`-shm` artifacts.
 */
export function inspectHubWorkReadOnly(
  stateDirRealpath: string,
  options?: { readonly dbPath?: string },
): readonly HubWorkSummary[] {
  const canonicalStateDir = canonicalizePath(stateDirRealpath);
  const dbPath = options?.dbPath ?? path.join(canonicalStateDir, "star.sqlite");
  let stat;
  try {
    stat = lstatSync(dbPath);
  } catch (error) {
    const code = getFsErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return [];
    }
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
    return [];
  }

  const walSize = getFileSizeIfRegular(`${dbPath}-wal`) ?? 0;
  const DatabaseSyncCtor = loadDatabaseSync();

  if (walSize === 0) {
    const immutableUri = `${pathToFileURL(path.resolve(dbPath)).href}?mode=ro&immutable=1`;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSyncCtor(immutableUri, { readOnly: true });
      return readHubWorkFromOpenedSqlite(db);
    } finally {
      db?.close();
    }
  }

  // Copy DB + WAL into a disposable temp directory so uncheckpointed commits are
  // visible without creating -shm/-wal files inside the source state directory.
  let probeDir: string | undefined;
  let tempDb: DatabaseSync | undefined;
  try {
    probeDir = mkdtempSync(path.join(tmpdir(), "star-hub-work-probe-"));
    const tempDbPath = path.join(probeDir, "star.sqlite");
    copyFileSync(dbPath, tempDbPath);
    copyFileSync(`${dbPath}-wal`, `${tempDbPath}-wal`);
    tempDb = new DatabaseSyncCtor(tempDbPath, { readOnly: true });
    return readHubWorkFromOpenedSqlite(tempDb);
  } finally {
    tempDb?.close();
    if (probeDir !== undefined) {
      rmSync(probeDir, { recursive: true, force: true });
    }
  }
}
