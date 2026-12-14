import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const NPM_CANDIDATES_MANIFEST_FILENAME = "npm-candidates.json";
export const NPM_CANDIDATES_SCHEMA_VERSION = 1;

export type NpmCandidatePackageName =
  | "@boringparts/star"
  | "@boringparts/star-hub";

export type NpmCandidatePackage = {
  readonly name: string;
  readonly version: string;
  readonly filename: string;
  readonly relativePath: string;
  readonly integrity: string;
  readonly sha256: string;
  readonly byteLength: number;
};

export type NpmCandidatesManifest = {
  readonly schemaVersion: 1;
  readonly gitCommitSha: string;
  readonly productVersion: string;
  readonly packages: readonly NpmCandidatePackage[];
};

export type NpmCandidateErrorCode =
  | "CANDIDATE_MANIFEST_MISSING"
  | "CANDIDATE_MANIFEST_INVALID"
  | "CANDIDATE_TARBALL_MISSING"
  | "CANDIDATE_VERSION_MISMATCH"
  | "CANDIDATE_INTEGRITY_MISMATCH";

export type ResolveReleaseBatchDirOptions = {
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly tmpDir?: string | undefined;
};

export type VerifiedNpmCandidate = {
  readonly batchDir: string;
  readonly manifestPath: string;
  readonly manifest: NpmCandidatesManifest;
  readonly package: NpmCandidatePackage;
  readonly tarballPath: string;
};

/**
 * Structured error thrown when the npm candidate manifest or a packed tarball
 * is missing, mismatched, or fails byte-level cryptographic verification.
 */
export class NpmCandidateError extends Error {
  readonly code: NpmCandidateErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: NpmCandidateErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(`[${code}] ${message}`);
    this.name = "NpmCandidateError";
    this.code = code;
    this.details = details;
  }
}

const SHA512_SRI_PATTERN = /^sha512-[A-Za-z0-9+/]+={0,2}$/u;
const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoCode(
  error: unknown,
  codes: readonly string[],
): error is NodeJS.ErrnoException {
  return (
    isRecord(error) &&
    typeof error.code === "string" &&
    codes.includes(error.code)
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Computes a standard npm SHA-512 Subresource Integrity digest (`sha512-<base64>`). */
export function computeSha512Sri(bytes: Uint8Array): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** Computes a prefixed SHA-256 digest (`sha256:<hex>`). */
export function computeSha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Computes byte length, SHA-512 SRI, and SHA-256 digests for a file on disk. */
export async function computeFileDigests(filePath: string): Promise<{
  readonly integrity: string;
  readonly sha256: string;
  readonly byteLength: number;
}> {
  const bytes = await readFile(filePath);
  return {
    integrity: computeSha512Sri(bytes),
    sha256: computeSha256(bytes),
    byteLength: bytes.byteLength,
  };
}

/** Returns the expected `npm-candidates.json` manifest path inside `batchDir`. */
export function getNpmCandidatesManifestPath(batchDir: string): string {
  return path.join(path.resolve(batchDir), NPM_CANDIDATES_MANIFEST_FILENAME);
}

function resolveGitWorktreeRoot(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const cleanEnv: Record<string, string | undefined> = { ...env };
  delete cleanEnv.GIT_DIR;
  delete cleanEnv.GIT_WORK_TREE;
  delete cleanEnv.GIT_INDEX_FILE;
  delete cleanEnv.GIT_COMMON_DIR;

  let rawTopLevel: string;
  try {
    rawTopLevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      env: cleanEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    throw new Error(
      `Failed to resolve git worktree root via 'git rev-parse --show-toplevel' from ${cwd}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  if (rawTopLevel.length === 0) {
    throw new Error(
      `'git rev-parse --show-toplevel' returned an empty path from ${cwd}.`,
    );
  }
  return realpathSync(rawTopLevel);
}

/**
 * Resolves the release candidate batch directory for the active worktree.
 *
 * Honors `STAR_RELEASE_BATCH_DIR` when set; otherwise returns a deterministic
 * system-temporary path isolated by the SHA-256 of the Git worktree root so
 * multiple worktrees never collide and subpackages stay free of `../` FS paths.
 */
export function resolveReleaseBatchDir(
  options?: ResolveReleaseBatchDirOptions,
): string {
  const cwd = path.resolve(options?.cwd ?? process.cwd());
  const env = options?.env ?? process.env;
  const configured = env.STAR_RELEASE_BATCH_DIR?.trim();
  if (configured !== undefined && configured.length > 0) {
    return path.resolve(cwd, configured);
  }

  const worktreeRoot = resolveGitWorktreeRoot(cwd, env);
  const worktreeHash = createHash("sha256")
    .update(worktreeRoot, "utf8")
    .digest("hex")
    .slice(0, 16);
  const baseTmpDir = path.resolve(options?.tmpDir ?? os.tmpdir());
  return path.join(baseTmpDir, `star-release-batch-${worktreeHash}`);
}

function resolveBatchRelativePath(
  resolvedBatchDir: string,
  relativePath: string,
  manifestPath: string,
  packageName: string,
): string {
  if (path.isAbsolute(relativePath)) {
    throw new NpmCandidateError(
      "CANDIDATE_MANIFEST_INVALID",
      `Candidate "${packageName}" in ${manifestPath} must use a relative tarball path, got "${relativePath}".`,
      { manifestPath, packageName, relativePath },
    );
  }
  const resolvedTarget = path.resolve(resolvedBatchDir, relativePath);
  const relFromBatch = path.relative(resolvedBatchDir, resolvedTarget);
  if (
    relFromBatch === "" ||
    relFromBatch === ".." ||
    relFromBatch.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromBatch)
  ) {
    throw new NpmCandidateError(
      "CANDIDATE_MANIFEST_INVALID",
      `Candidate "${packageName}" in ${manifestPath} resolves outside the batch directory: "${relativePath}".`,
      {
        manifestPath,
        packageName,
        relativePath,
        resolvedBatchDir,
        resolvedTarget,
      },
    );
  }
  return resolvedTarget;
}

function parseCandidatePackage(
  raw: unknown,
  index: number,
  resolvedBatchDir: string,
  manifestPath: string,
): NpmCandidatePackage {
  if (!isRecord(raw)) {
    throw new NpmCandidateError(
      "CANDIDATE_MANIFEST_INVALID",
      `Invalid package entry at index ${String(index)} in ${manifestPath}.`,
      { manifestPath, index },
    );
  }

  const {
    name,
    version,
    filename,
    relativePath,
    integrity,
    sha256,
    byteLength,
  } = raw;
  if (
    !isNonEmptyString(name) ||
    !isNonEmptyString(version) ||
    !isNonEmptyString(filename) ||
    !isNonEmptyString(relativePath)
  ) {
    throw new NpmCandidateError(
      "CANDIDATE_MANIFEST_INVALID",
      `Package entry at index ${String(index)} in ${manifestPath} is missing name, version, filename, or relativePath.`,
      { manifestPath, index },
    );
  }
  const resolvedTarballPath = resolveBatchRelativePath(
    resolvedBatchDir,
    relativePath,
    manifestPath,
    name,
  );
  if (path.basename(resolvedTarballPath) !== filename) {
    throw new NpmCandidateError(
      "CANDIDATE_MANIFEST_INVALID",
      `Package "${name}" in ${manifestPath} declares filename "${filename}" that does not match relativePath "${relativePath}".`,
      { manifestPath, packageName: name, filename, relativePath },
    );
  }
  if (typeof integrity !== "string" || !SHA512_SRI_PATTERN.test(integrity)) {
    throw new NpmCandidateError(
      "CANDIDATE_MANIFEST_INVALID",
      `Package "${name}" in ${manifestPath} has invalid SHA-512 SRI integrity "${String(integrity)}".`,
      { manifestPath, packageName: name, integrity },
    );
  }
  if (typeof sha256 !== "string" || !SHA256_DIGEST_PATTERN.test(sha256)) {
    throw new NpmCandidateError(
      "CANDIDATE_MANIFEST_INVALID",
      `Package "${name}" in ${manifestPath} has invalid SHA-256 digest "${String(sha256)}".`,
      { manifestPath, packageName: name, sha256 },
    );
  }
  if (
    typeof byteLength !== "number" ||
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0
  ) {
    throw new NpmCandidateError(
      "CANDIDATE_MANIFEST_INVALID",
      `Package "${name}" in ${manifestPath} has invalid byteLength "${String(byteLength)}".`,
      { manifestPath, packageName: name, byteLength },
    );
  }

  return {
    name,
    version,
    filename,
    relativePath,
    integrity,
    sha256,
    byteLength,
  };
}

/**
 * Reads and structurally validates `<batchDir>/npm-candidates.json` without
 * falling back to workspace sources or re-packing.
 */
export async function readNpmCandidatesManifest(
  batchDir: string,
): Promise<NpmCandidatesManifest> {
  const resolvedBatchDir = path.resolve(batchDir);
  const manifestPath = getNpmCandidatesManifestPath(resolvedBatchDir);

  let rawText: string;
  try {
    rawText = await readFile(manifestPath, "utf8");
  } catch (error) {
    if (isErrnoCode(error, ["ENOENT", "ENOTDIR"])) {
      throw new NpmCandidateError(
        "CANDIDATE_MANIFEST_MISSING",
        `Missing npm candidate manifest at ${manifestPath}. Run "pnpm run prepare:npm-tarballs" or "pnpm check:full" first; falling back to workspace sources or ad-hoc packing is forbidden.`,
        { batchDir: resolvedBatchDir, manifestPath },
      );
    }
    throw new NpmCandidateError(
      "CANDIDATE_MANIFEST_INVALID",
      `Unable to read npm candidate manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
      { batchDir: resolvedBatchDir, manifestPath },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (error) {
    throw new NpmCandidateError(
      "CANDIDATE_MANIFEST_INVALID",
      `Invalid JSON in npm candidate manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
      { batchDir: resolvedBatchDir, manifestPath },
    );
  }

  if (!isRecord(parsed)) {
    throw new NpmCandidateError(
      "CANDIDATE_MANIFEST_INVALID",
      `Expected JSON object in npm candidate manifest ${manifestPath}.`,
      { batchDir: resolvedBatchDir, manifestPath },
    );
  }
  if (parsed.schemaVersion !== NPM_CANDIDATES_SCHEMA_VERSION) {
    throw new NpmCandidateError(
      "CANDIDATE_MANIFEST_INVALID",
      `Unsupported schemaVersion ${String(parsed.schemaVersion)} in ${manifestPath}; expected ${String(NPM_CANDIDATES_SCHEMA_VERSION)}.`,
      {
        batchDir: resolvedBatchDir,
        manifestPath,
        schemaVersion: parsed.schemaVersion,
      },
    );
  }
  if (
    !isNonEmptyString(parsed.gitCommitSha) ||
    !isNonEmptyString(parsed.productVersion) ||
    !Array.isArray(parsed.packages)
  ) {
    throw new NpmCandidateError(
      "CANDIDATE_MANIFEST_INVALID",
      `Manifest ${manifestPath} is missing gitCommitSha, productVersion, or packages array.`,
      { batchDir: resolvedBatchDir, manifestPath },
    );
  }

  const seenNames = new Set<string>();
  const packages: NpmCandidatePackage[] = [];
  for (let index = 0; index < parsed.packages.length; index += 1) {
    const entry = parseCandidatePackage(
      parsed.packages[index],
      index,
      resolvedBatchDir,
      manifestPath,
    );
    if (seenNames.has(entry.name)) {
      throw new NpmCandidateError(
        "CANDIDATE_MANIFEST_INVALID",
        `Duplicate candidate entry for "${entry.name}" in ${manifestPath}.`,
        { batchDir: resolvedBatchDir, manifestPath, packageName: entry.name },
      );
    }
    seenNames.add(entry.name);
    packages.push(entry);
  }

  return {
    schemaVersion: 1,
    gitCommitSha: parsed.gitCommitSha,
    productVersion: parsed.productVersion,
    packages,
  };
}

/**
 * Loads `<batchDir>/npm-candidates.json`, locates `packageName`, verifies its
 * version against `manifest.productVersion` (and `expectedVersion` if given),
 * and checks on-disk `byteLength`, SHA-512 SRI, and SHA-256 digests.
 *
 * Throws `NpmCandidateError` on any missing artifact, version mismatch, or
 * byte tampering; never falls back to workspace sources or ad-hoc packing.
 */
export async function readVerifiedNpmCandidate(
  batchDir: string,
  packageName: string,
  expectedVersion?: string,
): Promise<VerifiedNpmCandidate> {
  const resolvedBatchDir = path.resolve(batchDir);
  const manifestPath = getNpmCandidatesManifestPath(resolvedBatchDir);
  const manifest = await readNpmCandidatesManifest(resolvedBatchDir);

  const candidate = manifest.packages.find((pkg) => pkg.name === packageName);
  if (candidate === undefined) {
    throw new NpmCandidateError(
      "CANDIDATE_TARBALL_MISSING",
      `Candidate package "${packageName}" is missing from ${manifestPath}.`,
      { batchDir: resolvedBatchDir, manifestPath, packageName },
    );
  }

  const tarballPath = resolveBatchRelativePath(
    resolvedBatchDir,
    candidate.relativePath,
    manifestPath,
    packageName,
  );

  let bytes: Buffer;
  try {
    bytes = await readFile(tarballPath);
  } catch (error) {
    if (isErrnoCode(error, ["ENOENT", "ENOTDIR", "EISDIR"])) {
      throw new NpmCandidateError(
        "CANDIDATE_TARBALL_MISSING",
        `Candidate tarball for "${packageName}" is missing at ${tarballPath}.`,
        {
          batchDir: resolvedBatchDir,
          manifestPath,
          packageName,
          tarballPath,
        },
      );
    }
    throw new NpmCandidateError(
      "CANDIDATE_TARBALL_MISSING",
      `Failed to read candidate tarball for "${packageName}" at ${tarballPath}: ${error instanceof Error ? error.message : String(error)}`,
      { batchDir: resolvedBatchDir, manifestPath, packageName, tarballPath },
    );
  }

  if (candidate.version !== manifest.productVersion) {
    throw new NpmCandidateError(
      "CANDIDATE_VERSION_MISMATCH",
      `Candidate "${packageName}" version "${candidate.version}" does not match manifest productVersion "${manifest.productVersion}" in ${manifestPath}.`,
      {
        batchDir: resolvedBatchDir,
        manifestPath,
        packageName,
        expectedVersion: manifest.productVersion,
        actualVersion: candidate.version,
      },
    );
  }
  if (expectedVersion !== undefined && candidate.version !== expectedVersion) {
    throw new NpmCandidateError(
      "CANDIDATE_VERSION_MISMATCH",
      `Candidate "${packageName}" version "${candidate.version}" does not match expected version "${expectedVersion}".`,
      {
        batchDir: resolvedBatchDir,
        manifestPath,
        packageName,
        expectedVersion,
        actualVersion: candidate.version,
      },
    );
  }

  const actualByteLength = bytes.byteLength;
  const actualIntegrity = computeSha512Sri(bytes);
  const actualSha256 = computeSha256(bytes);

  if (
    actualByteLength !== candidate.byteLength ||
    actualIntegrity !== candidate.integrity ||
    actualSha256 !== candidate.sha256
  ) {
    throw new NpmCandidateError(
      "CANDIDATE_INTEGRITY_MISMATCH",
      `Candidate tarball integrity mismatch for "${packageName}" at ${tarballPath}: expected ${candidate.integrity} (${candidate.sha256}, ${String(candidate.byteLength)} bytes), observed ${actualIntegrity} (${actualSha256}, ${String(actualByteLength)} bytes).`,
      {
        batchDir: resolvedBatchDir,
        manifestPath,
        packageName,
        tarballPath,
        expected: {
          integrity: candidate.integrity,
          sha256: candidate.sha256,
          byteLength: candidate.byteLength,
        },
        actual: {
          integrity: actualIntegrity,
          sha256: actualSha256,
          byteLength: actualByteLength,
        },
      },
    );
  }

  return {
    batchDir: resolvedBatchDir,
    manifestPath,
    manifest,
    package: candidate,
    tarballPath,
  };
}
