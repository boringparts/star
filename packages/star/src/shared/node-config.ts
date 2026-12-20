import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname as getOsHostname } from "node:os";
import path from "node:path";

import {
  daemonDiagnosticsSchema,
  isoTimestampSchema,
  nodeIdSchema,
  type DaemonConfigSummary,
  type DaemonDiagnostics,
  type DoctorCallerEnvInput,
  type DoctorConfigReport,
  type DoctorEffectiveConfigSummary,
  type DoctorPersistedConfigSummary,
  type HubWorkSummary,
} from "@star/protocol";
import { z } from "zod";

import {
  isValidIngestToken,
  MAX_INGEST_TOKEN_LENGTH,
  normalizeHubUrl,
  resolveArchiveConfig,
  validateIngestToken,
  type IngestTokenValidationResult,
  type NormalizeHubUrlResult,
} from "./env.ts";
import { canonicalizePath } from "./paths.ts";

export {
  isValidIngestToken,
  MAX_INGEST_TOKEN_LENGTH,
  normalizeHubUrl,
  validateIngestToken,
  type IngestTokenValidationResult,
  type NormalizeHubUrlResult,
};

export const nodeIdentityAnchorSchema = z.strictObject({
  schemaVersion: z.literal(2),
  nodeId: nodeIdSchema,
  initializedAt: z.string().min(1),
});
export type NodeIdentityAnchor = z.output<typeof nodeIdentityAnchorSchema>;

/**
 * Extracts and validates an ingest token from stdin input, stripping at most one
 * trailing newline (`\n` or `\r\n`) while rejecting empty, multiline, or whitespace-bearing inputs.
 */
export function parseIngestTokenFromStdin(
  raw: string,
): IngestTokenValidationResult {
  const normalized = raw.replace(/\r?\n$/u, "");
  if (normalized.length === 0) {
    return {
      ok: false,
      code: "INVALID_INGEST_TOKEN",
      message: "Ingest token read from stdin must not be empty.",
    };
  }
  return validateIngestToken(normalized);
}

export interface EffectiveArchiveSnapshot {
  readonly nodeId: string;
  readonly daemonInstanceId: string;
  readonly configState: "ok" | "corrupt";
  readonly configError?: string;
  readonly configPath: string;
  readonly configDigest?: string;
  readonly archiveMode: "local_only" | "hub";
  readonly archiveHubUrl?: string;
  readonly paused: boolean;
  readonly effectiveSource: "persisted" | "ephemeral_env" | "none";
}

export const persistedHubConfigSchema = z
  .strictObject({
    url: z.string().min(1),
    ingestToken: z.string().min(1).refine(isValidIngestToken, {
      message:
        "Ingest token must not contain whitespace, newlines, or control characters.",
    }),
    updatedAt: z.string().min(1),
  })
  .superRefine((hub, ctx) => {
    const normalized = normalizeHubUrl(hub.url);
    if (!normalized.ok) {
      ctx.addIssue({
        code: "custom",
        path: ["url"],
        message: normalized.message,
      });
    } else if (normalized.hubUrl !== hub.url) {
      ctx.addIssue({
        code: "custom",
        path: ["url"],
        message: `Hub URL '${hub.url}' must be canonicalized as '${normalized.hubUrl}'.`,
      });
    }
  });
export type PersistedHubConfig = z.output<typeof persistedHubConfigSchema>;

export const persistedNodeConfigSchema = z.strictObject({
  schemaVersion: z.literal(2),
  nodeId: nodeIdSchema.optional(),
  hub: persistedHubConfigSchema.nullable(),
  paused: z.boolean(),
  updatedAt: z.string().min(1),
});
export type PersistedNodeConfig = z.output<typeof persistedNodeConfigSchema>;

export type NodeNameEnvValidation =
  | { readonly ok: true; readonly nodeName: string | undefined }
  | {
      readonly ok: false;
      readonly code: "INVALID_NODE_NAME";
      readonly message: string;
    };

export type NodeIdValidationResult =
  | { readonly ok: true; readonly nodeId: string }
  | {
      readonly ok: false;
      readonly code: "INVALID_NODE_NAME";
      readonly message: string;
    };

/**
 * Validates an explicit node identifier string against `nodeIdSchema`.
 */
export function validateNodeIdFormat(raw: string): NodeIdValidationResult {
  const parsed = nodeIdSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      code: "INVALID_NODE_NAME",
      message: `Invalid node name '${raw}': ${parsed.error.issues[0]?.message ?? "invalid node identifier."}`,
    };
  }
  return { ok: true, nodeId: parsed.data };
}

/**
 * Validates optional `STAR_NODE_NAME` from caller/daemon environment.
 * Unset or empty `""` means unspecified; any non-empty value must satisfy `nodeIdSchema`.
 */
export function validateNodeNameEnv(
  env: Readonly<Record<string, string | undefined>>,
): NodeNameEnvValidation {
  const raw = env.STAR_NODE_NAME;
  if (raw === undefined || raw === "") {
    return { ok: true, nodeName: undefined };
  }
  const validated = validateNodeIdFormat(raw);
  if (!validated.ok) {
    return {
      ok: false,
      code: "INVALID_NODE_NAME",
      message: validated.message.replace("node name", "STAR_NODE_NAME"),
    };
  }
  return { ok: true, nodeName: validated.nodeId };
}

/**
 * Sanitizes a host name into a safe URL-safe node prefix (`[A-Za-z0-9._-]`,
 * falling back to `"node"` if empty).
 */
export function sanitizeHostnameForNodeId(hostname: string): string {
  const cleaned = hostname
    .trim()
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^[._-]+|[._-]+$/gu, "");
  return cleaned.length > 0 ? cleaned : "node";
}

/**
 * Generates an initial stable-format node identifier from the sanitized host name
 * plus 6 random hex characters, independent of any working directory.
 */
export function generateDefaultNodeId(hostname = getOsHostname()): string {
  const suffix = randomBytes(3).toString("hex");
  const maxPrefixLen = 128 - 1 - suffix.length;
  let prefix = sanitizeHostnameForNodeId(hostname).slice(0, maxPrefixLen);
  prefix = prefix.replace(/[._-]+$/gu, "");
  if (prefix.length === 0) {
    prefix = "node";
  }
  return `${prefix}-${suffix}`;
}

export function fingerprintToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex").slice(0, 16);
}

/**
 * Computes a secret-free digest over persisted config identity and archive settings
 * so pending manual edits can be detected without exposing tokens.
 */
export function computePersistedConfigDigest(
  config: PersistedNodeConfig,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        schemaVersion: config.schemaVersion,
        nodeId: config.nodeId ?? null,
        hub:
          config.hub !== null
            ? {
                url: config.hub.url,
                ingestTokenFingerprint: fingerprintToken(
                  config.hub.ingestToken,
                ),
              }
            : null,
        paused: config.paused,
      }),
      "utf8",
    )
    .digest("hex");
}

export type NodeFileCorruptReason =
  | "symlink"
  | "non_regular_file"
  | "io_error"
  | "invalid_json"
  | "invalid_schema"
  | "node_id_conflict";

export type ReadNodeIdentityAnchorResult =
  | { readonly kind: "missing"; readonly anchorPath: string }
  | {
      readonly kind: "ok";
      readonly anchorPath: string;
      readonly identity: NodeIdentityAnchor;
      readonly permissionsTooBroad: boolean;
      readonly permissionsMode?: string;
    }
  | {
      readonly kind: "corrupt";
      readonly anchorPath: string;
      readonly error: string;
      readonly corruptReason?: NodeFileCorruptReason;
    };

export type ReadNodeConfigResult =
  | { readonly kind: "missing"; readonly configPath: string }
  | {
      readonly kind: "ok";
      readonly configPath: string;
      readonly config: PersistedNodeConfig;
      readonly digest: string;
      readonly permissionsTooBroad: boolean;
      readonly permissionsMode?: string;
    }
  | {
      readonly kind: "corrupt";
      readonly configPath: string;
      readonly error: string;
      readonly corruptReason?: NodeFileCorruptReason;
    };

function getFsErrnoCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

function assertRegularOrMissingTarget(filePath: string, label: string): void {
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    if (getFsErrnoCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(
      `Refusing to write ${label} '${filePath}': symbolic links are not allowed.`,
    );
  }
  if (!stat.isFile()) {
    throw new Error(
      `Refusing to write ${label} '${filePath}': target exists and is not a regular file.`,
    );
  }
}

function formatValidationIssuePath(issuePath: readonly PropertyKey[]): string {
  if (issuePath.length === 0) {
    return "";
  }
  return `${issuePath.map(String).join(".")}: `;
}

function readStrictJsonFile<TSchema extends z.ZodType>(options: {
  readonly filePath: string;
  readonly label: string;
  readonly schema: TSchema;
}):
  | { readonly kind: "missing"; readonly filePath: string }
  | {
      readonly kind: "ok";
      readonly filePath: string;
      readonly value: z.output<TSchema>;
      readonly permissionsTooBroad: boolean;
      readonly permissionsMode?: string;
    }
  | {
      readonly kind: "corrupt";
      readonly filePath: string;
      readonly error: string;
      readonly corruptReason: Exclude<
        NodeFileCorruptReason,
        "node_id_conflict"
      >;
    } {
  let lstat;
  try {
    lstat = lstatSync(options.filePath);
  } catch (error) {
    const code = getFsErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { kind: "missing", filePath: options.filePath };
    }
    return {
      kind: "corrupt",
      filePath: options.filePath,
      corruptReason: "io_error",
      error: `Failed inspecting ${options.label} '${options.filePath}': ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (lstat.isSymbolicLink()) {
    return {
      kind: "corrupt",
      filePath: options.filePath,
      corruptReason: "symlink",
      error: `Refusing to read ${options.label} '${options.filePath}': symbolic links are not allowed.`,
    };
  }
  if (!lstat.isFile()) {
    return {
      kind: "corrupt",
      filePath: options.filePath,
      corruptReason: "non_regular_file",
      error: `Refusing to read ${options.label} '${options.filePath}': target is not a regular file.`,
    };
  }

  let rawText: string;
  let permissionsTooBroad = false;
  let permissionsMode: string | undefined;
  let fd: number | undefined;
  try {
    fd = openSync(
      options.filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      return {
        kind: "corrupt",
        filePath: options.filePath,
        corruptReason: "non_regular_file",
        error: `Refusing to read ${options.label} '${options.filePath}': target is not a regular file.`,
      };
    }
    if (process.platform !== "win32") {
      const modeBits = fdStat.mode & 0o777;
      permissionsTooBroad = (modeBits & 0o077) !== 0;
      permissionsMode = modeBits.toString(8).padStart(4, "0");
    }
    rawText = readFileSync(fd, "utf8");
  } catch (error) {
    const code = getFsErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { kind: "missing", filePath: options.filePath };
    }
    if (code === "ELOOP") {
      return {
        kind: "corrupt",
        filePath: options.filePath,
        corruptReason: "symlink",
        error: `Refusing to read ${options.label} '${options.filePath}': symbolic links are not allowed.`,
      };
    }
    return {
      kind: "corrupt",
      filePath: options.filePath,
      corruptReason: "io_error",
      error: `Failed reading ${options.label} '${options.filePath}': ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return {
      kind: "corrupt",
      filePath: options.filePath,
      corruptReason: "invalid_json",
      error: `Invalid JSON syntax in '${options.filePath}'.`,
    };
  }

  const parsed = options.schema.safeParse(parsedJson);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where =
      issue !== undefined ? formatValidationIssuePath(issue.path) : "";
    return {
      kind: "corrupt",
      filePath: options.filePath,
      corruptReason: "invalid_schema",
      error: `Invalid ${options.label} in '${options.filePath}': ${where}${issue?.message ?? "schema validation failed."}`,
    };
  }

  return {
    kind: "ok",
    filePath: options.filePath,
    value: parsed.data,
    permissionsTooBroad,
    ...(permissionsMode !== undefined ? { permissionsMode } : {}),
  };
}

/**
 * Atomically writes a text file with `0o600` permissions via an exclusive `"wx"`
 * temporary file, refusing symlink or non-regular-file targets.
 */
export function writeTextFile0600Atomic(
  filePath: string,
  body: string,
  label = "state file",
): void {
  assertRegularOrMissingTarget(filePath, label);
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const dirMode = statSync(dir).mode & 0o777;
    if ((dirMode & 0o077) !== 0) {
      chmodSync(dir, dirMode & 0o700);
    }
  }
  const base = path.basename(filePath);
  const tempPath = path.join(
    dir,
    `.${base}.tmp-${String(process.pid)}-${randomBytes(4).toString("hex")}`,
  );
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, "wx", 0o600);
    writeFileSync(fd, body, "utf8");
    if (process.platform !== "win32") {
      fchmodSync(fd, 0o600);
    }
    closeSync(fd);
    fd = undefined;
    assertRegularOrMissingTarget(filePath, label);
    renameSync(tempPath, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
    rmSync(tempPath, { force: true });
    throw error;
  }
}

/**
 * Atomically writes a JSON file with `0o600` permissions via `writeTextFile0600Atomic`.
 */
export function writeJsonFile0600Atomic(
  filePath: string,
  value: unknown,
  label = "JSON file",
): void {
  writeTextFile0600Atomic(
    filePath,
    `${JSON.stringify(value, null, 2)}\n`,
    label,
  );
}

/**
 * Passively reads and validates `${stateDirRealpath}/node-identity.json` without
 * creating directories or files.
 */
export function readNodeIdentityAnchor(
  stateDirRealpath: string,
): ReadNodeIdentityAnchorResult {
  const anchorPath = path.join(stateDirRealpath, "node-identity.json");
  const result = readStrictJsonFile({
    filePath: anchorPath,
    label: "node identity anchor",
    schema: nodeIdentityAnchorSchema,
  });
  if (result.kind === "missing") {
    return { kind: "missing", anchorPath };
  }
  if (result.kind === "corrupt") {
    return {
      kind: "corrupt",
      anchorPath,
      error: result.error,
      corruptReason: result.corruptReason,
    };
  }
  return {
    kind: "ok",
    anchorPath,
    identity: result.value,
    permissionsTooBroad: result.permissionsTooBroad,
    ...(result.permissionsMode !== undefined
      ? { permissionsMode: result.permissionsMode }
      : {}),
  };
}

/**
 * Writes the immutable internal node identity anchor (`0o600`) when missing,
 * never overwriting an existing anchor or a corrupt anchor file.
 */
export function ensureNodeIdentityAnchor(
  stateDirRealpath: string,
  nodeId: string,
): ReadNodeIdentityAnchorResult {
  const existing = readNodeIdentityAnchor(stateDirRealpath);
  if (existing.kind === "corrupt") {
    return existing;
  }
  if (existing.kind === "ok") {
    if (existing.identity.nodeId === nodeId) {
      return existing;
    }
    return {
      kind: "corrupt",
      anchorPath: existing.anchorPath,
      error: `Node identity anchor conflict in '${existing.anchorPath}': initialized nodeId is '${existing.identity.nodeId}', refusing conflicting nodeId '${nodeId}'.`,
    };
  }
  const initial: NodeIdentityAnchor = nodeIdentityAnchorSchema.parse({
    schemaVersion: 2,
    nodeId,
    initializedAt: new Date().toISOString(),
  });
  writeJsonFile0600Atomic(existing.anchorPath, initial, "node identity anchor");
  return readNodeIdentityAnchor(stateDirRealpath);
}

export function formatNodeConfigIdentityConflictError(options: {
  readonly configPath: string;
  readonly configuredNodeId: string;
  readonly expectedNodeId: string;
}): string {
  return `Node identity conflict in '${options.configPath}': config.json specifies nodeId '${options.configuredNodeId}', which conflicts with initialized nodeId '${options.expectedNodeId}'; node renaming is not permitted.`;
}

/**
 * Passively reads and validates `${stateDirRealpath}/config.json` without creating
 * directories or files. When `options.expectedNodeId` is provided, an explicit
 * mismatched `config.nodeId` is reported as a corrupt/conflicting config.
 */
export function readNodeConfig(
  stateDirRealpath: string,
  options?: { readonly expectedNodeId?: string },
): ReadNodeConfigResult {
  const configPath = path.join(stateDirRealpath, "config.json");
  const result = readStrictJsonFile({
    filePath: configPath,
    label: "node config",
    schema: persistedNodeConfigSchema,
  });
  if (result.kind === "missing") {
    return { kind: "missing", configPath };
  }
  if (result.kind === "corrupt") {
    return {
      kind: "corrupt",
      configPath,
      error: result.error,
      corruptReason: result.corruptReason,
    };
  }
  if (
    options?.expectedNodeId !== undefined &&
    result.value.nodeId !== undefined &&
    result.value.nodeId !== options.expectedNodeId
  ) {
    return {
      kind: "corrupt",
      configPath,
      corruptReason: "node_id_conflict",
      error: formatNodeConfigIdentityConflictError({
        configPath,
        configuredNodeId: result.value.nodeId,
        expectedNodeId: options.expectedNodeId,
      }),
    };
  }

  return {
    kind: "ok",
    configPath,
    config: result.value,
    digest: computePersistedConfigDigest(result.value),
    permissionsTooBroad: result.permissionsTooBroad,
    ...(result.permissionsMode !== undefined
      ? { permissionsMode: result.permissionsMode }
      : {}),
  };
}

/**
 * Atomically writes `${stateDirRealpath}/config.json` with `0o600` permissions.
 */
export function writeNodeConfigAtomic(
  stateDirRealpath: string,
  config: PersistedNodeConfig,
): { readonly configPath: string; readonly digest: string } {
  const configPath = path.join(stateDirRealpath, "config.json");
  const validated = persistedNodeConfigSchema.parse(config);
  writeJsonFile0600Atomic(configPath, validated, "node config");
  return {
    configPath,
    digest: computePersistedConfigDigest(validated),
  };
}

/**
 * Mirrors the initialized `nodeId` into `${stateDirRealpath}/config.json` if missing
 * or unset, reporting a conflict (`corrupt`) if `config.json` specifies a different
 * `nodeId` and never silently overwriting user edits or corrupt files.
 */
export function ensurePersistedNodeId(
  stateDirRealpath: string,
  nodeId: string,
): ReadNodeConfigResult {
  const existing = readNodeConfig(stateDirRealpath, { expectedNodeId: nodeId });
  if (existing.kind === "corrupt") {
    return existing;
  }
  if (existing.kind === "ok") {
    if (existing.config.nodeId !== undefined) {
      return existing;
    }
    const updated: PersistedNodeConfig = {
      ...existing.config,
      nodeId,
      updatedAt: new Date().toISOString(),
    };
    writeNodeConfigAtomic(stateDirRealpath, updated);
    return readNodeConfig(stateDirRealpath, { expectedNodeId: nodeId });
  }

  const initial: PersistedNodeConfig = {
    schemaVersion: 2,
    nodeId,
    hub: null,
    paused: false,
    updatedAt: new Date().toISOString(),
  };
  writeNodeConfigAtomic(stateDirRealpath, initial);
  return readNodeConfig(stateDirRealpath, { expectedNodeId: nodeId });
}

/**
 * Builds a secret-free summary of persisted + environment archive configuration
 * for `daemon status`.
 */
export function summarizeDaemonConfig(options: {
  readonly stateDirRealpath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly loadedDigest?: string | null;
  readonly expectedNodeId?: string;
}): DaemonConfigSummary {
  const disk = readNodeConfig(
    options.stateDirRealpath,
    options.expectedNodeId !== undefined
      ? { expectedNodeId: options.expectedNodeId }
      : undefined,
  );
  const envArchive = resolveArchiveConfig(options.env);

  let archiveMode: "local_only" | "hub" = "local_only";
  let archiveHubUrl: string | undefined;
  let archiveConfigError: string | undefined;
  let effectiveSource: "persisted" | "ephemeral_env" | "none" = "none";
  const paused = disk.kind === "ok" ? disk.config.paused : false;

  if (disk.kind === "ok" && disk.config.paused) {
    archiveMode = "local_only";
    effectiveSource = "none";
  } else if (disk.kind === "ok" && disk.config.hub !== null) {
    archiveMode = "hub";
    archiveHubUrl = disk.config.hub.url;
    effectiveSource = "persisted";
  } else if (!envArchive.ok) {
    archiveConfigError = envArchive.message;
  } else if (envArchive.archiveMode === "hub") {
    archiveMode = "hub";
    archiveHubUrl = envArchive.archiveHubUrl;
    effectiveSource = "ephemeral_env";
  }

  const hasPendingConfigChanges =
    options.loadedDigest !== undefined &&
    (disk.kind === "ok"
      ? disk.digest !== options.loadedDigest
      : disk.kind === "corrupt"
        ? true
        : options.loadedDigest !== null);

  return {
    configPath: disk.configPath,
    configState: disk.kind,
    ...(disk.kind === "corrupt" ? { configError: disk.error } : {}),
    archiveMode,
    ...(archiveHubUrl !== undefined ? { archiveHubUrl } : {}),
    paused,
    ...(archiveConfigError !== undefined ? { archiveConfigError } : {}),
    effectiveSource,
    hasPendingConfigChanges,
  };
}

const persistedDiagnosticsFileName = "last-diagnostics.json";

export const persistedDirectoryDiagnosticsEntrySchema = z.object({
  observedCwd: z.string().min(1),
  observedAt: isoTimestampSchema,
  diagnostics: daemonDiagnosticsSchema,
});
export type PersistedDirectoryDiagnosticsEntry = z.output<
  typeof persistedDirectoryDiagnosticsEntrySchema
>;

export const persistedDiagnosticsStoreSchema = z.object({
  schemaVersion: z.literal(2),
  nodeId: nodeIdSchema,
  nodeReportedCwd: z.string().min(1).optional(),
  nodeReportedAt: isoTimestampSchema.optional(),
  byCwd: z.record(z.string(), persistedDirectoryDiagnosticsEntrySchema),
});
export type PersistedDiagnosticsStore = z.output<
  typeof persistedDiagnosticsStoreSchema
>;

const persistedDiagnosticsFileSchema = z.union([
  persistedDiagnosticsStoreSchema,
  daemonDiagnosticsSchema,
]);

function normalizePersistedDiagnosticsStore(
  parsed: z.output<typeof persistedDiagnosticsFileSchema>,
): PersistedDiagnosticsStore {
  if ("byCwd" in parsed) {
    return parsed;
  }
  const legacyObservedCwd =
    parsed.observedCwd !== undefined
      ? canonicalizePath(parsed.observedCwd)
      : undefined;
  return {
    schemaVersion: 2,
    nodeId: parsed.nodeId,
    ...(legacyObservedCwd !== undefined
      ? {
          nodeReportedCwd: legacyObservedCwd,
          nodeReportedAt: parsed.observedAt,
          byCwd: {
            [legacyObservedCwd]: {
              observedCwd: legacyObservedCwd,
              observedAt: parsed.observedAt,
              diagnostics: { ...parsed, observedCwd: legacyObservedCwd },
            },
          },
        }
      : {
          nodeReportedAt: parsed.observedAt,
          byCwd: {},
        }),
  };
}

function findDirectoryDiagnosticsEntry(
  store: PersistedDiagnosticsStore,
  canonicalCwd: string,
): PersistedDirectoryDiagnosticsEntry | undefined {
  const direct = store.byCwd[canonicalCwd];
  if (direct !== undefined) {
    return direct;
  }
  for (const [key, entry] of Object.entries(store.byCwd)) {
    if (
      canonicalizePath(key) === canonicalCwd ||
      canonicalizePath(entry.observedCwd) === canonicalCwd
    ) {
      return entry;
    }
  }
  return undefined;
}

/**
 * Passively reads the directory-scoped sanitized diagnostics snapshot persisted
 * by the daemon, without creating directories, files, or SQLite state.
 * Compatible with legacy single-snapshot files while never attributing an unknown
 * or different directory's snapshot to the requested directory.
 */
export function readPersistedDiagnosticsSnapshot(
  stateDirRealpath: string,
  observedCwd: string,
):
  | { readonly kind: "missing" }
  | {
      readonly kind: "ok";
      readonly nodeId: string;
      readonly entry?: PersistedDirectoryDiagnosticsEntry;
      readonly nodeReportedCwd?: string;
      readonly nodeReportedAt?: string;
    }
  | { readonly kind: "corrupt"; readonly error: string } {
  const result = readStrictJsonFile({
    filePath: path.join(stateDirRealpath, persistedDiagnosticsFileName),
    label: "persisted diagnostics snapshot",
    schema: persistedDiagnosticsFileSchema,
  });
  if (result.kind === "missing") {
    return { kind: "missing" };
  }
  if (result.kind === "corrupt") {
    return { kind: "corrupt", error: result.error };
  }
  const store = normalizePersistedDiagnosticsStore(result.value);
  const canonicalCwd = canonicalizePath(observedCwd);
  const entry = findDirectoryDiagnosticsEntry(store, canonicalCwd);
  return {
    kind: "ok",
    nodeId: store.nodeId,
    ...(entry !== undefined ? { entry } : {}),
    ...(store.nodeReportedCwd !== undefined
      ? { nodeReportedCwd: store.nodeReportedCwd }
      : {}),
    ...(store.nodeReportedAt !== undefined
      ? { nodeReportedAt: store.nodeReportedAt }
      : {}),
  };
}

/**
 * Atomically persists a directory-scoped sanitized diagnostics snapshot (`0o600`)
 * for read-only offline `doctor --no-refresh` inspection, preserving snapshots for
 * other previously probed directories of the same node.
 */
export function writePersistedDiagnosticsSnapshotAtomic(
  stateDirRealpath: string,
  options: {
    readonly diagnostics: DaemonDiagnostics;
    readonly observedCwd: string;
    readonly observedAt: string;
    readonly nodeReportedCwd?: string;
    readonly nodeReportedAt?: string;
  },
): void {
  const canonicalCwd = canonicalizePath(options.observedCwd);
  const validatedDiagnostics = daemonDiagnosticsSchema.parse({
    ...options.diagnostics,
    observedCwd: canonicalCwd,
  });
  const filePath = path.join(stateDirRealpath, persistedDiagnosticsFileName);
  const existing = readStrictJsonFile({
    filePath,
    label: "persisted diagnostics snapshot",
    schema: persistedDiagnosticsFileSchema,
  });
  const existingStore =
    existing.kind === "ok"
      ? normalizePersistedDiagnosticsStore(existing.value)
      : undefined;
  const sameNodeStore =
    existingStore !== undefined &&
    existingStore.nodeId === validatedDiagnostics.nodeId
      ? existingStore
      : undefined;

  const byCwd: Record<string, PersistedDirectoryDiagnosticsEntry> = {
    ...sameNodeStore?.byCwd,
    [canonicalCwd]: {
      observedCwd: canonicalCwd,
      observedAt: options.observedAt,
      diagnostics: validatedDiagnostics,
    },
  };
  const nextReportedCwd =
    options.nodeReportedCwd !== undefined
      ? canonicalizePath(options.nodeReportedCwd)
      : sameNodeStore?.nodeReportedCwd;
  const nextReportedAt =
    options.nodeReportedAt ??
    (options.nodeReportedCwd === undefined
      ? sameNodeStore?.nodeReportedAt
      : undefined);

  const store = persistedDiagnosticsStoreSchema.parse({
    schemaVersion: 2,
    nodeId: validatedDiagnostics.nodeId,
    ...(nextReportedCwd !== undefined
      ? { nodeReportedCwd: nextReportedCwd }
      : {}),
    ...(nextReportedAt !== undefined ? { nodeReportedAt: nextReportedAt } : {}),
    byCwd,
  });
  writeJsonFile0600Atomic(filePath, store, "persisted diagnostics snapshot");
}

/**
 * Extracts a secret-free summary of the caller's environment variables so
 * `doctor` can compare persisted, callerEnv, and daemon effective config.
 */
export function inspectCallerArchiveEnv(
  env: Readonly<Record<string, string | undefined>>,
): DoctorCallerEnvInput {
  const archive = resolveArchiveConfig(env);
  const rawIngest = env.STAR_HUB_INGEST_TOKEN;
  const hasIngestToken =
    typeof rawIngest === "string" && rawIngest.trim().length > 0;
  const ingestTokenFingerprint = hasIngestToken
    ? fingerprintToken(rawIngest)
    : undefined;
  const nodeNameCheck = validateNodeNameEnv(env);
  const errors: string[] = [];
  if (!archive.ok) {
    errors.push(archive.message);
  }
  if (!nodeNameCheck.ok) {
    errors.push(nodeNameCheck.message);
  }
  return {
    archiveMode:
      archive.ok && archive.archiveMode === "hub" ? "hub" : "local_only",
    ...(archive.ok && archive.archiveMode === "hub"
      ? { hubUrl: archive.archiveHubUrl }
      : {}),
    hasIngestToken,
    ...(ingestTokenFingerprint !== undefined ? { ingestTokenFingerprint } : {}),
    ...(nodeNameCheck.ok && nodeNameCheck.nodeName !== undefined
      ? { nodeName: nodeNameCheck.nodeName }
      : {}),
    ...(errors.length > 0 ? { configError: errors.join("; ") } : {}),
  };
}

function summarizePersistedConfigForDoctor(
  disk: ReadNodeConfigResult,
): DoctorPersistedConfigSummary {
  if (disk.kind !== "ok") {
    return {
      configPath: disk.configPath,
      state: disk.kind,
      ...(disk.kind === "corrupt" ? { error: disk.error } : {}),
      archiveMode: "local_only",
      hasIngestToken: false,
      paused: false,
    };
  }
  const hub = disk.config.hub;
  const hasIngestToken = hub !== null && hub.ingestToken.trim().length > 0;
  return {
    configPath: disk.configPath,
    state: "ok",
    archiveMode: !disk.config.paused && hub !== null ? "hub" : "local_only",
    ...(hub !== null ? { hubUrl: hub.url } : {}),
    hasIngestToken,
    paused: disk.config.paused,
    ...(disk.config.nodeId !== undefined ? { nodeId: disk.config.nodeId } : {}),
    digest: disk.digest,
  };
}

export function buildDoctorConfigReport(options: {
  readonly diskConfig: ReadNodeConfigResult;
  readonly identityAnchor: ReadNodeIdentityAnchorResult;
  readonly callerEnv: DoctorCallerEnvInput;
  readonly effective: DoctorEffectiveConfigSummary;
  readonly effectiveNodeId?: string;
  readonly effectiveIngestTokenFingerprint?: string;
  readonly hasPendingConfigChanges: boolean;
}): {
  readonly configReport: DoctorConfigReport;
  readonly warnings: string[];
  readonly configPermissionsTooBroad: boolean;
  readonly configPermissionsMode?: string;
  readonly identityPermissionsTooBroad: boolean;
  readonly identityPermissionsMode?: string;
} {
  const persisted = summarizePersistedConfigForDoctor(options.diskConfig);
  const diffReasons: string[] = [];

  if (options.callerEnv.configError !== undefined) {
    diffReasons.push(`caller env error: ${options.callerEnv.configError}`);
  }
  if (
    options.callerEnv.nodeName !== undefined &&
    options.effectiveNodeId !== undefined &&
    options.callerEnv.nodeName !== options.effectiveNodeId
  ) {
    diffReasons.push(
      `caller STAR_NODE_NAME '${options.callerEnv.nodeName}' differs from node '${options.effectiveNodeId}'`,
    );
  }
  if (options.callerEnv.archiveMode === "hub") {
    if (options.effective.archiveMode !== "hub") {
      diffReasons.push(
        `caller env sets STAR_HUB_INGEST_URL='${options.callerEnv.hubUrl ?? ""}' while effective archiveMode is local_only`,
      );
    } else if (options.callerEnv.hubUrl !== options.effective.archiveHubUrl) {
      diffReasons.push(
        `caller STAR_HUB_INGEST_URL '${options.callerEnv.hubUrl ?? ""}' differs from effective archiveHubUrl '${options.effective.archiveHubUrl ?? ""}'`,
      );
    } else if (
      options.callerEnv.hasIngestToken &&
      options.effectiveIngestTokenFingerprint !== undefined &&
      options.callerEnv.ingestTokenFingerprint !==
        options.effectiveIngestTokenFingerprint
    ) {
      diffReasons.push(
        "caller STAR_HUB_INGEST_TOKEN differs from effective node credential",
      );
    }
  } else if (
    options.callerEnv.configError === undefined &&
    options.effective.source === "ephemeral_env"
  ) {
    diffReasons.push(
      "effective config uses ephemeral environment hub archive not set in caller env",
    );
  }

  const warnings: string[] = [];
  const configPermissionsTooBroad =
    options.diskConfig.kind === "ok" && options.diskConfig.permissionsTooBroad;
  const configPermissionsMode =
    options.diskConfig.kind === "ok"
      ? options.diskConfig.permissionsMode
      : undefined;
  if (configPermissionsTooBroad) {
    warnings.push(
      `Permissions on '${options.diskConfig.configPath}' are ${configPermissionsMode ?? "too broad"} (too broad); expected 0600.`,
    );
  }
  const identityPermissionsTooBroad =
    options.identityAnchor.kind === "ok" &&
    options.identityAnchor.permissionsTooBroad;
  const identityPermissionsMode =
    options.identityAnchor.kind === "ok"
      ? options.identityAnchor.permissionsMode
      : undefined;
  if (identityPermissionsTooBroad) {
    warnings.push(
      `Permissions on '${options.identityAnchor.anchorPath}' are ${identityPermissionsMode ?? "too broad"} (too broad); expected 0600.`,
    );
  }

  return {
    configReport: {
      identityState: options.identityAnchor.kind,
      ...(options.identityAnchor.kind === "corrupt"
        ? { identityError: options.identityAnchor.error }
        : {}),
      persisted,
      callerEnv: {
        ...options.callerEnv,
        differsFromEffective: diffReasons.length > 0,
        diffReasons,
      },
      effective: options.effective,
      hasPendingConfigChanges: options.hasPendingConfigChanges,
    },
    warnings,
    configPermissionsTooBroad,
    ...(configPermissionsMode !== undefined ? { configPermissionsMode } : {}),
    identityPermissionsTooBroad,
    ...(identityPermissionsMode !== undefined
      ? { identityPermissionsMode }
      : {}),
  };
}

export interface HubPauseSummaryFields {
  readonly retainedHubUrl?: string;
  readonly pendingOutboxCount: number;
  readonly activeArchivedSessionIds: readonly string[];
  readonly retainedArchivedWorktreeSessionIds: readonly string[];
}

export function hasPendingHubWork(summary: HubWorkSummary): boolean {
  return (
    summary.pendingOutboxCount > 0 ||
    summary.openSessionIds.length > 0 ||
    summary.pendingWorktreeSessionIds.length > 0
  );
}

/**
 * Finds the first hub with unfinished work that differs from `requestedHubUrl`,
 * prioritizing `preferredHubUrl` when provided.
 */
export function findHubSwitchBlocker(
  summaries: readonly HubWorkSummary[],
  requestedHubUrl: string,
  preferredHubUrl?: string,
): HubWorkSummary | undefined {
  const normalizedRequested = normalizeHubUrl(requestedHubUrl);
  const target = normalizedRequested.ok
    ? normalizedRequested.hubUrl
    : requestedHubUrl.trim();
  const normalizedPreferred =
    preferredHubUrl !== undefined
      ? normalizeHubUrl(preferredHubUrl)
      : undefined;
  const preferred =
    normalizedPreferred !== undefined && normalizedPreferred.ok
      ? normalizedPreferred.hubUrl
      : preferredHubUrl?.trim();

  if (preferred !== undefined && preferred !== target) {
    const match = summaries.find(
      (summary) => summary.hubUrl === preferred && hasPendingHubWork(summary),
    );
    if (match !== undefined) {
      return match;
    }
  }
  return summaries.find(
    (summary) => summary.hubUrl !== target && hasPendingHubWork(summary),
  );
}

export function formatHubSwitchBlockedMessage(
  blocker: HubWorkSummary,
  requestedHubUrl: string,
): string {
  const reasons: string[] = [];
  if (blocker.pendingOutboxCount > 0) {
    reasons.push(
      `${String(blocker.pendingOutboxCount)} pending archive upload${blocker.pendingOutboxCount === 1 ? "" : "s"}`,
    );
  }
  if (blocker.openSessionIds.length > 0) {
    reasons.push(
      `open archived session(s): ${blocker.openSessionIds.join(", ")}`,
    );
  }
  if (blocker.pendingWorktreeSessionIds.length > 0) {
    reasons.push(
      `unreclaimed archived worktree creator session(s): ${blocker.pendingWorktreeSessionIds.join(", ")}`,
    );
  }
  return `Cannot switch Hub from '${blocker.hubUrl}' to '${requestedHubUrl}' while unfinished work remains for '${blocker.hubUrl}' (${reasons.join("; ")}). Pausing with --no-hub does not bypass this check; finish, close, reclaim, and drain the original Hub first (or update the token for '${blocker.hubUrl}' directly).`;
}

export function buildHubSwitchBlockedDetails(
  blocker: HubWorkSummary,
  requestedHubUrl: string,
  extra?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return {
    lockedHubUrl: blocker.hubUrl,
    requestedHubUrl,
    pendingOutboxCount: blocker.pendingOutboxCount,
    openSessionIds: [...blocker.openSessionIds],
    pendingWorktreeSessionIds: [...blocker.pendingWorktreeSessionIds],
    ...extra,
  };
}

/**
 * Selects the hub pause summary returned when reporting is paused (`--no-hub`
 * or `--apply` on a paused config), preferring `preferredHubUrl` when unfinished.
 */
export function selectHubPauseSummary(
  summaries: readonly HubWorkSummary[],
  preferredHubUrl?: string,
): HubPauseSummaryFields {
  const normalizedPreferred =
    preferredHubUrl !== undefined
      ? normalizeHubUrl(preferredHubUrl)
      : undefined;
  const preferred =
    normalizedPreferred !== undefined && normalizedPreferred.ok
      ? normalizedPreferred.hubUrl
      : preferredHubUrl?.trim();

  const chosen =
    (preferred !== undefined
      ? summaries.find(
          (summary) =>
            summary.hubUrl === preferred && hasPendingHubWork(summary),
        )
      : undefined) ?? summaries.find(hasPendingHubWork);

  if (chosen === undefined) {
    return {
      pendingOutboxCount: 0,
      activeArchivedSessionIds: [],
      retainedArchivedWorktreeSessionIds: [],
    };
  }
  return {
    retainedHubUrl: chosen.hubUrl,
    pendingOutboxCount: chosen.pendingOutboxCount,
    activeArchivedSessionIds: [...chosen.openSessionIds],
    retainedArchivedWorktreeSessionIds: [...chosen.pendingWorktreeSessionIds],
  };
}
