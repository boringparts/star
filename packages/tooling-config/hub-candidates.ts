import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, realpathSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type HubPlatform = "linux/amd64" | "linux/arm64";
export type HubArch = "amd64" | "arm64";
export type HubNodeArch = "x64" | "arm64";
export type HubVerifyPlatformMode = "native" | "dual";

export type HubPlatformCandidate = {
  readonly platform: HubPlatform;
  readonly os: "linux";
  readonly architecture: HubArch;
  readonly expectedNodeArch: HubNodeArch;
  readonly relativeArchivePath: string;
  readonly archiveByteLength: number;
  readonly archiveSha256: string;
  readonly localTag: string;
  readonly imageId: string;
  readonly platformManifestDigest: string;
  readonly platformManifestByteLength: number;
};

export type VerifiedHubPlatformCandidate = HubPlatformCandidate & {
  readonly archivePath: string;
};

export type HubComposeCandidate = {
  readonly relativePath: string;
  readonly sha256: string;
};

export type HubCandidatesManifest = {
  readonly schemaVersion: 1;
  readonly createdAt: string;
  readonly gitCommitSha?: string;
  readonly platformMode: HubVerifyPlatformMode;
  readonly productVersion: string;
  readonly servicePackageName: "@star/api";
  readonly imageRepository: "ghcr.io/boringparts/star-hub";
  readonly compose: HubComposeCandidate;
  readonly multiArchIndexDigest?: string;
  readonly multiArchIndexByteLength?: number;
  readonly platforms: readonly HubPlatformCandidate[];
};

export type VerifiedHubCandidates = {
  readonly batchDir: string;
  readonly manifestPath: string;
  readonly composePath: string;
  readonly manifest: HubCandidatesManifest;
  readonly productVersion: string;
  readonly platformMode: HubVerifyPlatformMode;
  readonly compose: HubComposeCandidate;
  readonly multiArchIndexDigest?: string;
  readonly multiArchIndexByteLength?: number;
  readonly platforms: readonly VerifiedHubPlatformCandidate[];
};

export type OciImageIndexManifestDescriptor = {
  readonly mediaType: "application/vnd.oci.image.manifest.v1+json";
  readonly digest: string;
  readonly size: number;
  readonly platform: {
    readonly os: "linux";
    readonly architecture: HubArch;
  };
};

export type OciImageIndexPayload = {
  readonly schemaVersion: 2;
  readonly mediaType: "application/vnd.oci.image.index.v1+json";
  readonly manifests: readonly OciImageIndexManifestDescriptor[];
};

export type HubRuntimeInstanceEvidence = {
  readonly instance: "hubA" | "hubB";
  readonly platform: HubPlatform;
  readonly expectedNodeArch: HubNodeArch;
  readonly observedPlatform: string;
  readonly observedNodeArch: string;
  readonly observedServiceName: string;
  readonly observedServiceVersion: string;
  readonly expectedImageId: string;
  readonly observedImageId: string;
  readonly platformManifestDigest: string;
  readonly localTag: string;
  readonly verifiedAtStartup: boolean;
  readonly verifiedAfterRestart: boolean;
  readonly ingestRestartQueryExportPassed: boolean;
};

export type HubRuntimeEvidence = {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly platformMode: HubVerifyPlatformMode;
  readonly productVersion: string;
  readonly composeSha256: string;
  readonly multiArchIndexDigest?: string;
  readonly multiArchIndexByteLength?: number;
  readonly hubRuntimeInstances: readonly HubRuntimeInstanceEvidence[];
};

export type ComposePortSummary = {
  readonly hostIp: string;
  readonly target: number;
  readonly published: string;
};

export type ComposeVolumeSummary = {
  readonly type: string;
  readonly source: string;
  readonly target: string;
};

export type ComposeConfigSummary = {
  readonly image: string;
  readonly hasBuild: boolean;
  readonly ports: readonly ComposePortSummary[];
  readonly volumes: readonly ComposeVolumeSummary[];
  readonly declaredVolumes: readonly string[];
  readonly hasHealthcheck: boolean;
  readonly healthcheckTest: readonly string[];
  readonly environmentKeys: readonly string[];
};

export type HubDockerCommandOutput = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type HubDockerCommandRunner = (
  args: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
  timeoutMs?: number,
  cwd?: string,
) => Promise<HubDockerCommandOutput>;

export type HubRuntimeIdentityCheckResult = {
  readonly instance: string;
  readonly containerId: string;
  readonly expectedImageId: string;
  readonly observedImageId: string;
  readonly expectedPlatform: HubPlatform;
  readonly expectedNodeArch: HubNodeArch;
  readonly observedPlatform: string;
  readonly observedNodeArch: string;
  readonly expectedServiceName: "@star/api";
  readonly observedServiceName: string;
  readonly expectedServiceVersion: string;
  readonly observedServiceVersion: string;
  readonly platformManifestDigest: string;
  readonly localTag: string;
  readonly verifiedAt: string;
};

export type AcceptanceHubSpec = {
  readonly imageRef: string;
  readonly platform: HubPlatform;
  readonly expectedNodeArch: HubNodeArch;
  readonly imageId: string;
  readonly platformManifestDigest: string;
  readonly ingestToken?: string | undefined;
  readonly readToken?: string | undefined;
};

export type AcceptanceInstalledPackageSpec = {
  readonly binPath: string;
  readonly installDir: string;
  readonly version: string;
  readonly sha512Integrity?: string | undefined;
};

export type VerifiedPublicAcceptanceInput = {
  readonly productVersion: string;
  readonly platformMode: HubVerifyPlatformMode;
  readonly composePath: string;
  readonly star: AcceptanceInstalledPackageSpec;
  readonly starHub: AcceptanceInstalledPackageSpec;
  readonly hubA: AcceptanceHubSpec;
  readonly hubB: AcceptanceHubSpec;
  readonly multiArchIndexDigest?: string | undefined;
  readonly multiArchIndexByteLength?: number | undefined;
};

export type JointArtifactAcceptanceResult = {
  readonly sourceKind: "candidate-batch" | "verified-public";
  readonly productVersion: string;
  readonly platformMode: HubVerifyPlatformMode;
  readonly composeSha256: string;
  readonly runtimeEvidence: HubRuntimeEvidence;
  readonly hubA: {
    readonly startup: HubRuntimeIdentityCheckResult;
    readonly afterRestart: HubRuntimeIdentityCheckResult;
    readonly queryExportPassed: true;
  };
  readonly hubB: {
    readonly startup: HubRuntimeIdentityCheckResult;
    readonly afterRestart: HubRuntimeIdentityCheckResult;
    readonly queryExportPassed: true;
  };
};

export type HubCandidatesErrorCode =
  | "HUB_CANDIDATES_MISSING"
  | "HUB_CANDIDATES_INVALID"
  | "HUB_CANDIDATE_VERSION_MISMATCH"
  | "HUB_CANDIDATE_MODE_MISMATCH"
  | "HUB_COMPOSE_MISSING"
  | "HUB_COMPOSE_INTEGRITY_MISMATCH"
  | "HUB_ARCHIVE_MISSING"
  | "HUB_ARCHIVE_INTEGRITY_MISMATCH";

export type ResolveReleaseBatchDirOptions = {
  readonly batchDir?: string | undefined;
  readonly worktreeRoot?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly tmpDir?: string | undefined;
};

export type ValidateHubCandidatesManifestOptions = {
  readonly expectedVersion?: string;
  readonly expectedPlatformMode?: HubVerifyPlatformMode;
};

export type ReadVerifiedHubCandidatesOptions =
  ValidateHubCandidatesManifestOptions & {
    readonly batchDirOptions?: ResolveReleaseBatchDirOptions;
  };

export const HUB_IMAGE_REPOSITORY = "ghcr.io/boringparts/star-hub";
export const HUB_SERVICE_PACKAGE_NAME = "@star/api";
export const HUB_COMPOSE_RELATIVE_PATH = "compose/compose.yaml";
export const HUB_CANDIDATES_MANIFEST_FILENAME = "hub-candidates.json";
export const HUB_RUNTIME_EVIDENCE_FILENAME = "hub-runtime-evidence.json";

const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const STRICT_SEMVER_PATTERN = /^\d+\.\d+\.\d+$/u;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;

/**
 * Structured error thrown when Hub candidate metadata, Compose configuration,
 * or OCI archives are missing, malformed, or fail integrity verification.
 */
export class HubCandidatesError extends Error {
  readonly code: HubCandidatesErrorCode;

  constructor(code: HubCandidatesErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = "HubCandidatesError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isSha256Digest(value: unknown): value is string {
  return typeof value === "string" && SHA256_DIGEST_PATTERN.test(value);
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

function resolveSafeBatchRelativePath(
  batchDir: string,
  relativePath: string,
): string {
  if (
    relativePath.trim().length === 0 ||
    path.isAbsolute(relativePath) ||
    relativePath.includes("\0")
  ) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `Invalid relative batch path '${relativePath}'.`,
    );
  }
  const resolvedRoot = path.resolve(batchDir);
  const resolvedTarget = path.resolve(resolvedRoot, relativePath);
  const relativeFromRoot = path.relative(resolvedRoot, resolvedTarget);
  if (
    relativeFromRoot.length === 0 ||
    relativeFromRoot === ".." ||
    relativeFromRoot.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeFromRoot)
  ) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `Relative batch path '${relativePath}' escapes batch directory '${batchDir}'.`,
    );
  }
  return resolvedTarget;
}

function realpathWithFallback(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Resolves the canonical git worktree root for the current repository without
 * relying on relative `../` filesystem lookups across packages.
 */
export function resolveWorktreeRoot(options?: {
  readonly worktreeRoot?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): string {
  if (
    options?.worktreeRoot !== undefined &&
    options.worktreeRoot.trim().length > 0
  ) {
    return realpathWithFallback(options.worktreeRoot.trim());
  }

  const startDir =
    options?.cwd !== undefined && options.cwd.trim().length > 0
      ? path.resolve(options.cwd.trim())
      : process.cwd();
  const cleanEnv: Record<string, string | undefined> = {
    ...(options?.env ?? process.env),
  };
  delete cleanEnv.GIT_DIR;
  delete cleanEnv.GIT_WORK_TREE;
  delete cleanEnv.GIT_INDEX_FILE;
  delete cleanEnv.GIT_COMMON_DIR;

  try {
    const output = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: startDir,
      env: cleanEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (output.length > 0) {
      return realpathWithFallback(output);
    }
  } catch {
    // Fall back below when executed outside a git worktree.
  }

  return realpathWithFallback(startDir);
}

/**
 * Computes the deterministic 16-hex worktree isolation hash used for both the
 * system temp release batch directory and candidate Docker image tags.
 */
export function computeWorktreeHash(worktreeRoot: string): string {
  return createHash("sha256")
    .update(realpathWithFallback(worktreeRoot), "utf8")
    .digest("hex")
    .slice(0, 16);
}

/**
 * Resolves the release candidate batch directory, honoring `batchDir` /
 * `STAR_RELEASE_BATCH_DIR` (resolved against `options.cwd` when relative) first
 * and otherwise isolating by canonical Git worktree root under `os.tmpdir()`.
 */
export function resolveReleaseBatchDir(
  options?: ResolveReleaseBatchDirOptions,
): string {
  const cwd =
    options?.cwd !== undefined && options.cwd.trim().length > 0
      ? path.resolve(options.cwd.trim())
      : process.cwd();
  const explicitBatchDir = options?.batchDir?.trim();
  if (explicitBatchDir !== undefined && explicitBatchDir.length > 0) {
    return path.resolve(cwd, explicitBatchDir);
  }

  const env = options?.env ?? process.env;
  const envBatchDir = env.STAR_RELEASE_BATCH_DIR?.trim();
  if (envBatchDir !== undefined && envBatchDir.length > 0) {
    return path.resolve(cwd, envBatchDir);
  }

  const worktreeRoot = resolveWorktreeRoot({
    worktreeRoot: options?.worktreeRoot,
    cwd,
    env,
  });
  const worktreeHash = computeWorktreeHash(worktreeRoot);
  const tmpDir = path.resolve(options?.tmpDir ?? os.tmpdir());
  return path.join(tmpDir, `star-release-batch-${worktreeHash}`);
}

/**
 * Parses `STAR_VERIFY_PLATFORMS` into the supported verification mode.
 * Reads `process.env.STAR_VERIFY_PLATFORMS` only when called with no arguments;
 * passing `undefined` explicitly honors the passed argument (`"native"`).
 */
export function resolveVerifyPlatformMode(
  ...args: [rawValue?: string | undefined]
): HubVerifyPlatformMode {
  const rawValue =
    args.length === 0 ? process.env.STAR_VERIFY_PLATFORMS : args[0];
  const normalized = rawValue?.trim() ?? "";
  if (normalized === "" || normalized === "native") {
    return "native";
  }
  if (normalized === "dual") {
    return "dual";
  }
  throw new HubCandidatesError(
    "HUB_CANDIDATE_MODE_MISMATCH",
    `Unsupported STAR_VERIFY_PLATFORMS value '${rawValue ?? ""}'; expected 'native' or 'dual'.`,
  );
}

/**
 * Maps `docker info --format '{{.OSType}}/{{.Architecture}}'` to a supported
 * Linux Hub OCI platform identifier.
 */
export function parseDockerInfoPlatform(raw: string): HubPlatform {
  const normalized = raw.trim().toLowerCase();
  const [osType, arch, ...extra] = normalized.split("/");
  if (extra.length > 0 || osType !== "linux") {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `Unsupported Docker host platform '${raw.trim()}'; expected linux/amd64 (x86_64) or linux/arm64 (aarch64).`,
    );
  }
  if (arch === "amd64" || arch === "x86_64") {
    return "linux/amd64";
  }
  if (arch === "arm64" || arch === "aarch64") {
    return "linux/arm64";
  }
  throw new HubCandidatesError(
    "HUB_CANDIDATES_INVALID",
    `Unsupported Docker host architecture '${raw.trim()}'; expected x86_64/amd64 or aarch64/arm64.`,
  );
}

/**
 * Maps an OCI platform identifier to its Linux architecture and Node `process.arch`.
 */
export function platformToExpectedArch(platform: HubPlatform): {
  readonly os: "linux";
  readonly architecture: HubArch;
  readonly expectedNodeArch: HubNodeArch;
} {
  if (platform === "linux/amd64") {
    return {
      os: "linux",
      architecture: "amd64",
      expectedNodeArch: "x64",
    };
  }
  return {
    os: "linux",
    architecture: "arm64",
    expectedNodeArch: "arm64",
  };
}

/**
 * Formats a SHA-256 digest in OCI format (`sha256:<hex>`).
 */
export function sha256Digest(bytes: Uint8Array | string): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/**
 * Streams a file from disk to compute its exact byte length and `sha256:<hex>` digest.
 */
export async function computeFileSha256(filePath: string): Promise<{
  readonly byteLength: number;
  readonly sha256: string;
}> {
  const hash = createHash("sha256");
  let byteLength = 0;

  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: string | Buffer) => {
      const buf =
        typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      byteLength += buf.byteLength;
      hash.update(buf);
    });
    stream.once("error", reject);
    stream.once("end", resolve);
  });

  return {
    byteLength,
    sha256: `sha256:${hash.digest("hex")}`,
  };
}

/**
 * Atomically writes formatted JSON to disk by staging a sibling temp file and renaming.
 */
export async function writeJsonAtomic(
  filePath: string,
  value: unknown,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp.${String(process.pid)}.${String(Date.now())}`;
  await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tempPath, filePath);
}

function validatePlatformCandidate(
  raw: unknown,
  index: number,
): HubPlatformCandidate {
  if (!isRecord(raw)) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `platforms[${String(index)}] must be an object.`,
    );
  }

  const platform = raw.platform;
  if (platform !== "linux/amd64" && platform !== "linux/arm64") {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `platforms[${String(index)}].platform must be 'linux/amd64' or 'linux/arm64', got '${String(platform)}'.`,
    );
  }
  const expected = platformToExpectedArch(platform);
  if (
    raw.os !== expected.os ||
    raw.architecture !== expected.architecture ||
    raw.expectedNodeArch !== expected.expectedNodeArch
  ) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `platforms[${String(index)}] OS/architecture metadata does not match platform '${platform}'.`,
    );
  }

  const relativeArchivePath = raw.relativeArchivePath;
  if (
    typeof relativeArchivePath !== "string" ||
    !relativeArchivePath.startsWith("oci/") ||
    !relativeArchivePath.endsWith(".oci.tar")
  ) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `platforms[${String(index)}].relativeArchivePath must be under 'oci/' and end with '.oci.tar'.`,
    );
  }

  if (!isPositiveInteger(raw.archiveByteLength)) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `platforms[${String(index)}].archiveByteLength must be a positive integer.`,
    );
  }
  if (!isSha256Digest(raw.archiveSha256)) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `platforms[${String(index)}].archiveSha256 must match sha256:<64-hex>.`,
    );
  }

  const localTag = raw.localTag;
  if (
    typeof localTag !== "string" ||
    localTag.trim().length === 0 ||
    /\s/u.test(localTag)
  ) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `platforms[${String(index)}].localTag must be a non-empty Docker image reference without whitespace.`,
    );
  }

  if (!isSha256Digest(raw.imageId)) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `platforms[${String(index)}].imageId must match sha256:<64-hex>.`,
    );
  }
  if (!isSha256Digest(raw.platformManifestDigest)) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `platforms[${String(index)}].platformManifestDigest must match sha256:<64-hex>.`,
    );
  }
  if (raw.imageId === raw.platformManifestDigest) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `platforms[${String(index)}] imageId and platformManifestDigest must remain distinct digests (config vs OCI manifest).`,
    );
  }
  if (!isPositiveInteger(raw.platformManifestByteLength)) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `platforms[${String(index)}].platformManifestByteLength must be a positive integer.`,
    );
  }

  return {
    platform,
    os: expected.os,
    architecture: expected.architecture,
    expectedNodeArch: expected.expectedNodeArch,
    relativeArchivePath,
    archiveByteLength: raw.archiveByteLength,
    archiveSha256: raw.archiveSha256,
    localTag,
    imageId: raw.imageId,
    platformManifestDigest: raw.platformManifestDigest,
    platformManifestByteLength: raw.platformManifestByteLength,
  };
}

/**
 * Validates the structure and field invariants of a parsed `hub-candidates.json` payload.
 */
export function parseAndValidateHubCandidatesManifest(
  raw: unknown,
  options?: ValidateHubCandidatesManifestOptions,
): HubCandidatesManifest {
  if (!isRecord(raw)) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      "hub-candidates.json root must be a JSON object.",
    );
  }
  if (raw.schemaVersion !== 1) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `Unsupported hub-candidates.json schemaVersion '${String(raw.schemaVersion)}'; expected 1.`,
    );
  }
  if (
    typeof raw.createdAt !== "string" ||
    raw.createdAt.trim().length === 0 ||
    Number.isNaN(Date.parse(raw.createdAt))
  ) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      "hub-candidates.json createdAt must be a valid ISO-8601 timestamp.",
    );
  }
  if (
    raw.gitCommitSha !== undefined &&
    (typeof raw.gitCommitSha !== "string" ||
      !GIT_SHA_PATTERN.test(raw.gitCommitSha))
  ) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      "hub-candidates.json gitCommitSha must be a 40-character lowercase hex SHA.",
    );
  }

  if (raw.platformMode !== "native" && raw.platformMode !== "dual") {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `hub-candidates.json platformMode must be 'native' or 'dual', got '${String(raw.platformMode)}'.`,
    );
  }
  if (
    options?.expectedPlatformMode !== undefined &&
    raw.platformMode !== options.expectedPlatformMode
  ) {
    throw new HubCandidatesError(
      "HUB_CANDIDATE_MODE_MISMATCH",
      `Expected hub candidates platformMode '${options.expectedPlatformMode}', got '${raw.platformMode}'.`,
    );
  }

  if (
    typeof raw.productVersion !== "string" ||
    !STRICT_SEMVER_PATTERN.test(raw.productVersion)
  ) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `hub-candidates.json productVersion must be strict semver (X.Y.Z), got '${String(raw.productVersion)}'.`,
    );
  }
  if (
    options?.expectedVersion !== undefined &&
    raw.productVersion !== options.expectedVersion
  ) {
    throw new HubCandidatesError(
      "HUB_CANDIDATE_VERSION_MISMATCH",
      `Expected Hub productVersion '${options.expectedVersion}', got '${raw.productVersion}'.`,
    );
  }

  if (raw.servicePackageName !== HUB_SERVICE_PACKAGE_NAME) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `Expected servicePackageName '${HUB_SERVICE_PACKAGE_NAME}', got '${String(raw.servicePackageName)}'.`,
    );
  }
  if (raw.imageRepository !== HUB_IMAGE_REPOSITORY) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `Expected imageRepository '${HUB_IMAGE_REPOSITORY}', got '${String(raw.imageRepository)}'.`,
    );
  }

  if (!isRecord(raw.compose)) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      "hub-candidates.json compose field must be an object.",
    );
  }
  if (raw.compose.relativePath !== HUB_COMPOSE_RELATIVE_PATH) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `hub-candidates.json compose.relativePath must be '${HUB_COMPOSE_RELATIVE_PATH}', got '${String(raw.compose.relativePath)}'.`,
    );
  }
  if (!isSha256Digest(raw.compose.sha256)) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      "hub-candidates.json compose.sha256 must match sha256:<64-hex>.",
    );
  }

  if (
    raw.multiArchIndexDigest !== undefined &&
    !isSha256Digest(raw.multiArchIndexDigest)
  ) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      "hub-candidates.json multiArchIndexDigest must match sha256:<64-hex>.",
    );
  }
  if (
    raw.multiArchIndexByteLength !== undefined &&
    !isPositiveInteger(raw.multiArchIndexByteLength)
  ) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      "hub-candidates.json multiArchIndexByteLength must be a positive integer.",
    );
  }

  if (!Array.isArray(raw.platforms) || raw.platforms.length === 0) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      "hub-candidates.json platforms must be a non-empty array.",
    );
  }

  const seenPlatforms = new Set<HubPlatform>();
  const validatedPlatforms: HubPlatformCandidate[] = [];
  for (const [index, entry] of raw.platforms.entries()) {
    const validated = validatePlatformCandidate(entry, index);
    if (seenPlatforms.has(validated.platform)) {
      throw new HubCandidatesError(
        "HUB_CANDIDATES_INVALID",
        `Duplicate Hub platform candidate '${validated.platform}' in hub-candidates.json.`,
      );
    }
    seenPlatforms.add(validated.platform);
    validatedPlatforms.push(validated);
  }

  if (raw.platformMode === "dual") {
    const amd64Candidate = validatedPlatforms.find(
      (entry) => entry.platform === "linux/amd64",
    );
    const arm64Candidate = validatedPlatforms.find(
      (entry) => entry.platform === "linux/arm64",
    );
    if (amd64Candidate === undefined || arm64Candidate === undefined) {
      const missing = [
        ...(amd64Candidate === undefined ? ["linux/amd64"] : []),
        ...(arm64Candidate === undefined ? ["linux/arm64"] : []),
      ];
      throw new HubCandidatesError(
        "HUB_CANDIDATES_INVALID",
        `Dual-platform hub-candidates.json requires both linux/amd64 and linux/arm64 candidates (missing: ${missing.join(", ")}).`,
      );
    }
    if (raw.multiArchIndexDigest === undefined) {
      throw new HubCandidatesError(
        "HUB_CANDIDATES_INVALID",
        "Dual-platform hub-candidates.json requires multiArchIndexDigest.",
      );
    }
    if (amd64Candidate.imageId === arm64Candidate.imageId) {
      throw new HubCandidatesError(
        "HUB_CANDIDATES_INVALID",
        `Dual-platform hub-candidates.json must record distinct imageId values for linux/amd64 and linux/arm64 (both had '${amd64Candidate.imageId}').`,
      );
    }
    if (
      amd64Candidate.platformManifestDigest ===
      arm64Candidate.platformManifestDigest
    ) {
      throw new HubCandidatesError(
        "HUB_CANDIDATES_INVALID",
        `Dual-platform hub-candidates.json must record distinct platformManifestDigest values for linux/amd64 and linux/arm64 (both had '${amd64Candidate.platformManifestDigest}').`,
      );
    }
  }

  return {
    schemaVersion: 1,
    createdAt: raw.createdAt,
    ...(raw.gitCommitSha !== undefined
      ? { gitCommitSha: raw.gitCommitSha }
      : {}),
    platformMode: raw.platformMode,
    productVersion: raw.productVersion,
    servicePackageName: HUB_SERVICE_PACKAGE_NAME,
    imageRepository: HUB_IMAGE_REPOSITORY,
    compose: {
      relativePath: raw.compose.relativePath,
      sha256: raw.compose.sha256,
    },
    ...(raw.multiArchIndexDigest !== undefined
      ? { multiArchIndexDigest: raw.multiArchIndexDigest }
      : {}),
    ...(raw.multiArchIndexByteLength !== undefined
      ? { multiArchIndexByteLength: raw.multiArchIndexByteLength }
      : {}),
    platforms: validatedPlatforms,
  };
}

/**
 * Reads `hub-candidates.json` from `batchDir` (defaulting to `resolveReleaseBatchDir()`),
 * validates schema invariants, and verifies on-disk integrity for both
 * `compose/compose.yaml` and every `.oci.tar` platform archive.
 */
export async function readVerifiedHubCandidates(
  batchDir?: string,
  options?: ReadVerifiedHubCandidatesOptions,
): Promise<VerifiedHubCandidates> {
  const resolvedBatchDir =
    batchDir !== undefined && batchDir.trim().length > 0
      ? path.resolve(batchDir.trim())
      : resolveReleaseBatchDir(options?.batchDirOptions);
  const manifestPath = path.join(
    resolvedBatchDir,
    HUB_CANDIDATES_MANIFEST_FILENAME,
  );

  let rawText: string;
  try {
    rawText = await readFile(manifestPath, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      throw new HubCandidatesError(
        "HUB_CANDIDATES_MISSING",
        `Missing Hub candidates manifest at '${manifestPath}'. Run 'pnpm prepare:hub-images' first.`,
      );
    }
    throw error;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText) as unknown;
  } catch (error) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `Failed to parse JSON in '${manifestPath}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const manifest = parseAndValidateHubCandidatesManifest(parsedJson, options);

  const composePath = resolveSafeBatchRelativePath(
    resolvedBatchDir,
    manifest.compose.relativePath,
  );
  let composeBytes: Buffer;
  try {
    composeBytes = await readFile(composePath);
  } catch (error) {
    if (isMissingFileError(error)) {
      throw new HubCandidatesError(
        "HUB_COMPOSE_MISSING",
        `Missing standalone compose file '${composePath}' referenced by '${manifestPath}'.`,
      );
    }
    throw error;
  }
  const actualComposeSha256 = sha256Digest(composeBytes);
  if (actualComposeSha256 !== manifest.compose.sha256) {
    throw new HubCandidatesError(
      "HUB_COMPOSE_INTEGRITY_MISMATCH",
      `Compose SHA-256 mismatch at '${composePath}': expected ${manifest.compose.sha256}, observed ${actualComposeSha256}.`,
    );
  }

  const verifiedPlatforms: VerifiedHubPlatformCandidate[] = [];
  for (const candidate of manifest.platforms) {
    const archivePath = resolveSafeBatchRelativePath(
      resolvedBatchDir,
      candidate.relativeArchivePath,
    );
    let actual: { readonly byteLength: number; readonly sha256: string };
    try {
      actual = await computeFileSha256(archivePath);
    } catch (error) {
      if (isMissingFileError(error)) {
        throw new HubCandidatesError(
          "HUB_ARCHIVE_MISSING",
          `Missing Hub OCI archive '${archivePath}' for platform '${candidate.platform}'.`,
        );
      }
      throw error;
    }

    if (
      actual.byteLength !== candidate.archiveByteLength ||
      actual.sha256 !== candidate.archiveSha256
    ) {
      throw new HubCandidatesError(
        "HUB_ARCHIVE_INTEGRITY_MISMATCH",
        `OCI archive integrity mismatch at '${archivePath}' for '${candidate.platform}': expected ${String(candidate.archiveByteLength)} bytes / ${candidate.archiveSha256}, observed ${String(actual.byteLength)} bytes / ${actual.sha256}.`,
      );
    }

    verifiedPlatforms.push({
      ...candidate,
      archivePath,
    });
  }

  return {
    batchDir: resolvedBatchDir,
    manifestPath,
    composePath,
    manifest,
    productVersion: manifest.productVersion,
    platformMode: manifest.platformMode,
    compose: manifest.compose,
    ...(manifest.multiArchIndexDigest !== undefined
      ? { multiArchIndexDigest: manifest.multiArchIndexDigest }
      : {}),
    ...(manifest.multiArchIndexByteLength !== undefined
      ? { multiArchIndexByteLength: manifest.multiArchIndexByteLength }
      : {}),
    platforms: verifiedPlatforms,
  };
}

/**
 * Builds a deterministic multi-architecture OCI Image Index JSON payload in
 * canonical order (`linux/amd64` first, `linux/arm64` second) and computes its
 * `sha256:<hex>` digest and byte length.
 */
export function buildMultiArchOciIndex(
  platforms: readonly HubPlatformCandidate[],
): {
  readonly index: OciImageIndexPayload;
  readonly bytes: Buffer;
  readonly digest: string;
  readonly byteLength: number;
} {
  const amd64 = platforms.find((entry) => entry.platform === "linux/amd64");
  const arm64 = platforms.find((entry) => entry.platform === "linux/arm64");
  if (amd64 === undefined || arm64 === undefined) {
    const missing = [
      ...(amd64 === undefined ? ["linux/amd64"] : []),
      ...(arm64 === undefined ? ["linux/arm64"] : []),
    ];
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `Cannot build multi-arch OCI index without both linux/amd64 and linux/arm64 candidates (missing: ${missing.join(", ")}).`,
    );
  }
  if (amd64.imageId === arm64.imageId) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `Cannot build multi-arch OCI index when linux/amd64 and linux/arm64 share identical imageId '${amd64.imageId}'.`,
    );
  }
  if (amd64.platformManifestDigest === arm64.platformManifestDigest) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      `Cannot build multi-arch OCI index when linux/amd64 and linux/arm64 share identical platformManifestDigest '${amd64.platformManifestDigest}'.`,
    );
  }

  const index: OciImageIndexPayload = {
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.index.v1+json",
    manifests: [
      {
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        digest: amd64.platformManifestDigest,
        size: amd64.platformManifestByteLength,
        platform: {
          os: "linux",
          architecture: "amd64",
        },
      },
      {
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        digest: arm64.platformManifestDigest,
        size: arm64.platformManifestByteLength,
        platform: {
          os: "linux",
          architecture: "arm64",
        },
      },
    ],
  };
  const bytes = Buffer.from(JSON.stringify(index), "utf8");
  const digest = sha256Digest(bytes);
  return {
    index,
    bytes,
    digest,
    byteLength: bytes.byteLength,
  };
}

/**
 * Selects a verified Hub platform candidate from the manifest, defaulting to
 * the host-matching platform when `preferredPlatform` is omitted.
 */
export function selectHubCandidateForPlatform(
  verified: VerifiedHubCandidates,
  preferredPlatform?: HubPlatform,
): VerifiedHubPlatformCandidate {
  if (preferredPlatform !== undefined) {
    const matched = verified.platforms.find(
      (entry) => entry.platform === preferredPlatform,
    );
    if (matched === undefined) {
      throw new HubCandidatesError(
        "HUB_CANDIDATES_INVALID",
        `Verified Hub candidates do not include platform '${preferredPlatform}' (available: ${verified.platforms.map((entry) => entry.platform).join(", ")}).`,
      );
    }
    return matched;
  }

  const hostPreferred: HubPlatform =
    process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
  const hostMatched = verified.platforms.find(
    (entry) => entry.platform === hostPreferred,
  );
  if (hostMatched !== undefined) {
    return hostMatched;
  }

  const first = verified.platforms[0];
  if (first === undefined) {
    throw new HubCandidatesError(
      "HUB_CANDIDATES_INVALID",
      "Verified Hub candidates contain no platforms.",
    );
  }
  return first;
}

/**
 * Executes a Docker CLI invocation with captured output and timeout protection.
 */
export async function runDockerCommand(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  timeoutMs = 180_000,
  cwd = process.cwd(),
): Promise<HubDockerCommandOutput> {
  return await new Promise<HubDockerCommandOutput>((resolve, reject) => {
    const child = spawn("docker", [...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (timedOut) {
        reject(
          new Error(
            `docker ${args.join(" ")} timed out after ${String(timeoutMs)}ms\n${stderr}`,
          ),
        );
        return;
      }
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
      });
    });
  });
}

/**
 * Builds an environment record for standalone `compose.yaml` invocations
 * with all `STAR_HUB_*` and `DOCKER_DEFAULT_PLATFORM` overrides cleared unless
 * explicitly specified in `overrides`.
 */
export function makeStandaloneComposeEnv(
  overrides: Readonly<Record<string, string | undefined>> = {},
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...baseEnv };
  delete env.STAR_HUB_IMAGE;
  delete env.STAR_HUB_BIND_HOST;
  delete env.STAR_HUB_PORT;
  delete env.STAR_HUB_DB_PATH;
  delete env.STAR_HUB_INGEST_TOKEN;
  delete env.STAR_HUB_READ_TOKEN;
  delete env.DOCKER_DEFAULT_PLATFORM;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

/**
 * Runs `docker compose -f <composePath> -p <projectName> config --format json`
 * inside the isolated Compose directory and extracts normalized service facts.
 */
export async function inspectComposeConfig(options: {
  readonly composePath: string;
  readonly projectName: string;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): Promise<ComposeConfigSummary> {
  const composeDir = path.dirname(options.composePath);
  const configResult = await runDockerCommand(
    [
      "compose",
      "-f",
      options.composePath,
      "-p",
      options.projectName,
      "config",
      "--format",
      "json",
    ],
    options.env ?? makeStandaloneComposeEnv(),
    30_000,
    composeDir,
  );
  if (configResult.exitCode !== 0) {
    throw new Error(
      `docker compose config failed:\n${configResult.stdout}\n${configResult.stderr}`,
    );
  }

  const parsed: unknown = JSON.parse(configResult.stdout);
  assert.ok(
    isRecord(parsed),
    "Expected JSON object from docker compose config",
  );
  const services = isRecord(parsed.services) ? parsed.services : undefined;
  assert.ok(services !== undefined, "Missing services in compose config");
  const hub = isRecord(services.hub) ? services.hub : undefined;
  assert.ok(hub !== undefined, "Missing services.hub in compose config");

  const image = typeof hub.image === "string" ? hub.image : "";
  const hasBuild =
    "build" in hub && hub.build !== undefined && hub.build !== null;

  const ports: ComposePortSummary[] = [];
  if (Array.isArray(hub.ports)) {
    for (const entry of hub.ports) {
      if (isRecord(entry)) {
        ports.push({
          hostIp: typeof entry.host_ip === "string" ? entry.host_ip : "",
          target: typeof entry.target === "number" ? entry.target : 0,
          published:
            typeof entry.published === "string" ||
            typeof entry.published === "number"
              ? String(entry.published)
              : "",
        });
      }
    }
  }

  const volumes: ComposeVolumeSummary[] = [];
  if (Array.isArray(hub.volumes)) {
    for (const entry of hub.volumes) {
      if (isRecord(entry)) {
        volumes.push({
          type: typeof entry.type === "string" ? entry.type : "",
          source: typeof entry.source === "string" ? entry.source : "",
          target: typeof entry.target === "string" ? entry.target : "",
        });
      }
    }
  }

  const declaredVolumes = isRecord(parsed.volumes)
    ? Object.keys(parsed.volumes)
    : [];
  const healthcheck = isRecord(hub.healthcheck) ? hub.healthcheck : undefined;
  const healthcheckTest =
    healthcheck !== undefined && Array.isArray(healthcheck.test)
      ? healthcheck.test.filter(
          (item): item is string => typeof item === "string",
        )
      : [];
  const environmentKeys = isRecord(hub.environment)
    ? Object.keys(hub.environment)
    : [];

  return {
    image,
    hasBuild,
    ports,
    volumes,
    declaredVolumes,
    hasHealthcheck: healthcheck !== undefined,
    healthcheckTest,
    environmentKeys,
  };
}

/**
 * Asserts the standalone deployment defaults required of root `compose.yaml`
 * when no `STAR_HUB_*` environment variables are provided.
 */
export function assertStandaloneComposeDefaults(
  config: ComposeConfigSummary,
): void {
  assert.equal(
    config.image,
    "ghcr.io/boringparts/star-hub:latest",
    `Expected default compose image ghcr.io/boringparts/star-hub:latest, got '${config.image}'`,
  );
  assert.equal(
    config.hasBuild,
    false,
    "Standalone compose.yaml must not declare a build block",
  );
  assert.ok(
    config.ports.some(
      (port) =>
        port.hostIp === "127.0.0.1" &&
        port.target === 4310 &&
        port.published === "4310",
    ),
    `Expected default loopback port binding 127.0.0.1:4310->4310, got ${JSON.stringify(config.ports)}`,
  );
  assert.ok(
    config.volumes.some(
      (volume) =>
        volume.type === "volume" &&
        volume.source === "hub_data" &&
        volume.target === "/data",
    ),
    `Expected persistent volume hub_data:/data, got ${JSON.stringify(config.volumes)}`,
  );
  assert.ok(
    config.declaredVolumes.includes("hub_data"),
    `Expected top-level declared volume hub_data, got ${JSON.stringify(config.declaredVolumes)}`,
  );
  assert.equal(
    config.hasHealthcheck,
    true,
    "Expected healthcheck configuration on services.hub",
  );
  assert.ok(
    config.healthcheckTest.join(" ").includes("/healthz"),
    `Expected /healthz probe in compose healthcheck, got ${JSON.stringify(config.healthcheckTest)}`,
  );
  for (const requiredEnv of [
    "STAR_HUB_INGEST_TOKEN",
    "STAR_HUB_READ_TOKEN",
    "STAR_HUB_DB_PATH",
  ]) {
    assert.ok(
      config.environmentKeys.includes(requiredEnv),
      `Expected ${requiredEnv} in services.hub.environment`,
    );
  }
}
