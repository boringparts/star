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

import type { HubWorkSummary } from "@star/protocol";

import { normalizeHubUrl } from "./env.ts";
import { canonicalizePath } from "./paths.ts";

export const STAR_STORAGE_GENERATION = "2" as const;
export const LEGACY_STATE_DIR_UNSUPPORTED =
  "LEGACY_STATE_DIR_UNSUPPORTED" as const;
export const STATE_DIR_GENERATION_MISMATCH =
  "STATE_DIR_GENERATION_MISMATCH" as const;

export const UPGRADE_ORDER_HINT =
  "Upgrade order: (1) finish active turns, handle worktrees, and flush pending archive uploads with Star 0.2.0, then stop the old daemon and Hub; (2) deploy the new Hub with a fresh STAR_HUB_DB_PATH (default /data/hub-v2.sqlite); (3) start the new node with a fresh STAR_STATE_DIR (default <xdgData>/star-v2) and configure reporting; (4) switch readers to the new star-hub client.";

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

export type StateDirGenerationInspection =
  | { readonly status: "fresh" }
  | { readonly status: "current_v2" }
  | {
      readonly status: "legacy_v1";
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

function readRegularJsonSchemaVersion(
  filePath: string,
): number | "missing_or_unreadable" {
  let fd: number | undefined;
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return "missing_or_unreadable";
    }
    fd = openSync(
      filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      "schemaVersion" in parsed &&
      typeof parsed.schemaVersion === "number"
    ) {
      return parsed.schemaVersion;
    }
    return "missing_or_unreadable";
  } catch {
    return "missing_or_unreadable";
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

type SqliteProbeOutcome =
  | { readonly status: "absent_or_empty" }
  | { readonly status: "current_v2" }
  | { readonly status: "legacy_v1"; readonly reason: string }
  | { readonly status: "generation_mismatch"; readonly reason: string }
  | { readonly status: "inconclusive" };

function inspectOpenedNodeSqlite(
  db: DatabaseSync,
  dbPath: string,
): SqliteProbeOutcome {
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

  if (tables.has("node_meta")) {
    const row = db
      .prepare("SELECT value FROM node_meta WHERE key = 'storage_generation'")
      .get() as { readonly value?: unknown } | undefined;
    const generation = typeof row?.value === "string" ? row.value : undefined;
    if (generation === STAR_STORAGE_GENERATION) {
      return { status: "current_v2" };
    }
    if (generation === undefined || generation === "1") {
      return {
        status: "legacy_v1",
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
        status: "legacy_v1",
        reason: `'${dbPath}' uses an unsupported Star 0.2.0 storage format`,
      };
    }
  }

  return {
    status: "generation_mismatch",
    reason: `'${dbPath}' contains an unrecognized storage layout`,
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

function inspectNodeSqliteReadOnly(dbPath: string): SqliteProbeOutcome {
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
    immutableOutcome = inspectOpenedNodeSqlite(immutableDb, dbPath);
  } catch (error) {
    if (walSize === 0) {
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
    const tempDbPath = path.join(probeDir, "star.sqlite");
    copyFileSync(dbPath, tempDbPath);
    copyFileSync(`${dbPath}-wal`, `${tempDbPath}-wal`);
    tempDb = new DatabaseSyncCtor(tempDbPath, { readOnly: true });
    const walOutcome = inspectOpenedNodeSqlite(tempDb, dbPath);
    return walOutcome.status === "inconclusive"
      ? {
          status: "generation_mismatch",
          reason: `'${dbPath}' (with WAL) does not match a supported Star storage generation`,
        }
      : walOutcome;
  } catch (error) {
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
  return `Refusing to use Star 0.2.0 state directory '${stateDirRealpath}': ${reasons.join("; ")}. Existing state, SQLite files, and worktrees were left untouched. ${UPGRADE_ORDER_HINT}`;
}

export function formatStateDirGenerationMismatchMessage(
  stateDirRealpath: string,
  reasons: readonly string[],
): string {
  return `Refusing to use state directory '${stateDirRealpath}' with unsupported storage generation: ${reasons.join("; ")}. Existing files were left untouched. Use a fresh STAR_STATE_DIR (default <xdgData>/star-v2).`;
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
  let sawCurrentV2 = false;

  const identityPath = path.join(canonicalStateDir, "node-identity.json");
  const identityVersion = readRegularJsonSchemaVersion(identityPath);
  if (identityVersion === 1) {
    legacyReasons.push("node-identity.json has schemaVersion 1 (Star 0.2.0)");
  } else if (identityVersion === 2) {
    sawCurrentV2 = true;
  }

  const configPath = path.join(canonicalStateDir, "config.json");
  const configVersion = readRegularJsonSchemaVersion(configPath);
  if (configVersion === 1) {
    legacyReasons.push("config.json has schemaVersion 1 (Star 0.2.0)");
  } else if (configVersion === 2) {
    sawCurrentV2 = true;
  }

  const dbPath = options?.dbPath ?? path.join(canonicalStateDir, "star.sqlite");
  const dbOutcome = inspectNodeSqliteReadOnly(dbPath);
  if (dbOutcome.status === "legacy_v1") {
    legacyReasons.push(dbOutcome.reason);
  } else if (dbOutcome.status === "generation_mismatch") {
    mismatchReasons.push(dbOutcome.reason);
  } else if (dbOutcome.status === "current_v2") {
    sawCurrentV2 = true;
  }

  const worktreeDirsToCheck = new Set<string>([
    path.join(canonicalStateDir, "worktrees"),
  ]);
  if (options?.worktreesDir !== undefined) {
    worktreeDirsToCheck.add(canonicalizePath(options.worktreesDir));
  }
  for (const wtDir of worktreeDirsToCheck) {
    const markerPath = path.join(wtDir, ".star-worktree-owner.json");
    const markerVersion = readRegularJsonSchemaVersion(markerPath);
    if (markerVersion === 1) {
      legacyReasons.push(`'${markerPath}' has schemaVersion 1 (Star 0.2.0)`);
    } else if (markerVersion === 2) {
      sawCurrentV2 = true;
    }
  }

  if (legacyReasons.length > 0) {
    return {
      status: "legacy_v1",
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

  return sawCurrentV2 ? { status: "current_v2" } : { status: "fresh" };
}

/**
 * Throws `StateGenerationError` when `stateDirRealpath` belongs to Star 0.2.0
 * or an unsupported storage generation, leaving all files untouched.
 */
export function assertSupportedStateDirGeneration(
  stateDirRealpath: string,
  options?: {
    readonly worktreesDir?: string;
    readonly dbPath?: string;
  },
): void {
  const inspection = inspectStateDirGeneration(stateDirRealpath, options);
  if (inspection.status === "legacy_v1") {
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
          "Use a fresh STAR_STATE_DIR (default <xdgData>/star-v2) and do not modify unknown database files.",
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
           AND state != 'reclaimed'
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
