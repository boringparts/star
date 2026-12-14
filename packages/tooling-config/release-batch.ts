import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  buildMultiArchOciIndex,
  computeFileSha256,
  HUB_CANDIDATES_MANIFEST_FILENAME,
  HUB_COMPOSE_RELATIVE_PATH,
  HUB_IMAGE_REPOSITORY,
  HUB_RUNTIME_EVIDENCE_FILENAME,
  HUB_SERVICE_PACKAGE_NAME,
  parseDockerInfoPlatform,
  platformToExpectedArch,
  resolveReleaseBatchDir,
  sha256Digest,
  writeJsonAtomic,
  type HubComposeCandidate,
  type HubPlatform,
  type HubPlatformCandidate,
  type HubRuntimeEvidence,
  type HubRuntimeInstanceEvidence,
  type HubVerifyPlatformMode,
  type VerifiedHubPlatformCandidate,
} from "./hub-candidates.ts";
import {
  computeSha256,
  computeSha512Sri,
  NPM_CANDIDATES_MANIFEST_FILENAME,
  type NpmCandidatePackageName,
} from "./npm-candidates.ts";

const execFileAsync = promisify(execFile);

export const RELEASE_BATCH_SCHEMA_VERSION = 1;
export const RELEASE_BATCH_MANIFEST_FILENAME = "release-batch.json";
export const RELEASE_BATCH_ARTIFACT_NAME = "release-batch";

export {
  buildMultiArchOciIndex,
  HUB_CANDIDATES_MANIFEST_FILENAME,
  HUB_COMPOSE_RELATIVE_PATH,
  HUB_IMAGE_REPOSITORY,
  HUB_RUNTIME_EVIDENCE_FILENAME,
  HUB_SERVICE_PACKAGE_NAME,
  NPM_CANDIDATES_MANIFEST_FILENAME,
  resolveReleaseBatchDir,
  writeJsonAtomic,
};

export type ReleaseBatchErrorCode =
  | "BATCH_MANIFEST_MISSING"
  | "BATCH_MANIFEST_INVALID"
  | "BATCH_NOT_VERIFIED"
  | "BATCH_DUAL_PLATFORM_REQUIRED"
  | "BATCH_MISMATCH"
  | "BATCH_COMMIT_MISMATCH"
  | "BATCH_VERSION_MISMATCH"
  | "BATCH_ARTIFACT_MISSING"
  | "BATCH_ARTIFACT_INTEGRITY_MISMATCH"
  | "BATCH_RUNTIME_EVIDENCE_INVALID";

export type ReleaseBatchWorkflowMetadata = {
  readonly repository?: string | undefined;
  readonly ref?: string | undefined;
  readonly runId?: string | undefined;
  readonly runAttempt?: number | undefined;
  readonly artifactName?: string | undefined;
  readonly artifactId?: string | undefined;
};

export type ReleaseBatchNpmPackage = {
  readonly name: NpmCandidatePackageName;
  readonly version: string;
  readonly expectedBin: "star" | "star-hub";
  readonly relativePath: string;
  readonly byteLength: number;
  readonly sha512Integrity: string;
  readonly sha256: string;
};

export type ReleaseBatchHubInfo = {
  readonly imageRepository: typeof HUB_IMAGE_REPOSITORY;
  readonly servicePackageName: typeof HUB_SERVICE_PACKAGE_NAME;
  readonly version: string;
  readonly multiArchIndexDigest?: string | undefined;
  readonly multiArchIndexByteLength?: number | undefined;
  readonly platforms: readonly HubPlatformCandidate[];
};

export type ReleaseBatchVerificationStatus = "prepared" | "passed";

export type ReleaseBatchVerification = {
  readonly platformMode: HubVerifyPlatformMode;
  readonly gate: "check:full";
  readonly status: ReleaseBatchVerificationStatus;
  readonly conditionalLiveHarnessesExecuted: boolean;
  readonly verifiedAt?: string | undefined;
  readonly hubRuntimeInstances: readonly HubRuntimeInstanceEvidence[];
};

export type ReleaseBatchManifest = {
  readonly schemaVersion: 1;
  readonly batchId: string;
  readonly createdAt: string;
  readonly gitCommitSha: string;
  readonly productVersion: string;
  readonly workflow: ReleaseBatchWorkflowMetadata;
  readonly compose: HubComposeCandidate;
  readonly npmPackages: readonly ReleaseBatchNpmPackage[];
  readonly hub: ReleaseBatchHubInfo;
  readonly verification: ReleaseBatchVerification;
};

export type VerifiedReleaseBatchNpmPackage = ReleaseBatchNpmPackage & {
  readonly tarballPath: string;
  readonly presentOnDisk: boolean;
};

export type VerifiedReleaseBatchHubPlatform = VerifiedHubPlatformCandidate & {
  readonly presentOnDisk: boolean;
};

export type VerifiedReleaseBatch = {
  readonly batchDir: string;
  readonly manifestPath: string;
  readonly composePath: string;
  readonly manifest: ReleaseBatchManifest;
  readonly npmPackages: readonly VerifiedReleaseBatchNpmPackage[];
  readonly missingNpmPackages: readonly NpmCandidatePackageName[];
  readonly hubPlatforms: readonly VerifiedReleaseBatchHubPlatform[];
  readonly missingHubPlatforms: readonly HubPlatform[];
};

export type VerifyOciArchiveContentsOptions = {
  readonly archivePath: string;
  readonly expectedPlatform: HubPlatform;
  readonly expectedImageId: string;
  readonly expectedPlatformManifestDigest: string;
  readonly expectedPlatformManifestByteLength: number;
};

export type VerifyOciArchiveContentsFn = (
  options: VerifyOciArchiveContentsOptions,
) => Promise<void>;

export type VerifyDownloadedReleaseBatchOptions = {
  readonly batchDir: string;
  readonly expectedBatchId?: string | undefined;
  readonly expectedGitCommitSha?: string | undefined;
  readonly expectedProductVersion?: string | undefined;
  readonly expectedPlatformMode?: HubVerifyPlatformMode | undefined;
  readonly allowZeroVersion?: boolean | undefined;
  /**
   * When true, missing (`ENOENT`) npm `.tgz` files are recorded in
   * `missingNpmPackages` and marked `presentOnDisk: false` instead of throwing
   * `BATCH_ARTIFACT_MISSING`, while any `.tgz` present on disk is still
   * byte-verified against `sha512Integrity`, `sha256`, and `byteLength`.
   */
  readonly allowMissingNpmTarballs?: boolean | undefined;
  /**
   * When true, missing (`ENOENT`) Hub `.oci.tar` archives are recorded in
   * `missingHubPlatforms` and marked `presentOnDisk: false` instead of throwing
   * `BATCH_ARTIFACT_MISSING`, while any `.oci.tar` present on disk is still
   * byte-verified against `archiveSha256`, `archiveByteLength`, and internal
   * `config.digest` (`imageId`) / `platformManifestDigest`.
   */
  readonly allowMissingHubArchives?: boolean | undefined;
  readonly inspectOciArchiveContents?: VerifyOciArchiveContentsFn | undefined;
};

/**
 * Structured error thrown when `release-batch.json` or any verified artifact
 * inside a release batch fails presence, provenance, version, or integrity checks.
 */
export class ReleaseBatchError extends Error {
  readonly code: ReleaseBatchErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: ReleaseBatchErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(`[${code}] ${message}`);
    this.name = "ReleaseBatchError";
    this.code = code;
    this.details = details;
  }
}

const BATCH_ID_PATTERN = /^[A-Za-z0-9._-]+$/u;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const STRICT_SEMVER_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const SHA256_DIGEST_PATTERN = /^sha256:([0-9a-f]{64})$/u;
const SHA512_SRI_PATTERN = /^sha512-[A-Za-z0-9+/]+={0,2}$/u;

const EXPECTED_NPM_BINS: Readonly<
  Record<NpmCandidatePackageName, "star" | "star-hub">
> = {
  "@boringparts/star": "star",
  "@boringparts/star-hub": "star-hub",
};

const EXPECTED_NPM_PACKAGE_NAMES: readonly NpmCandidatePackageName[] = [
  "@boringparts/star",
  "@boringparts/star-hub",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isIsoTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}

function isMissingFileError(error: unknown): boolean {
  if (!isRecord(error) || typeof error.code !== "string") {
    return false;
  }
  return (
    error.code === "ENOENT" ||
    error.code === "ENOTDIR" ||
    error.code === "EISDIR"
  );
}

function isEnoentError(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function invalidManifest(
  message: string,
  details?: Readonly<Record<string, unknown>>,
): never {
  throw new ReleaseBatchError("BATCH_MANIFEST_INVALID", message, details);
}

function resolveSafeBatchRelativePath(
  resolvedBatchDir: string,
  relativePath: string,
  label: string,
): string {
  if (
    relativePath.trim().length === 0 ||
    path.isAbsolute(relativePath) ||
    relativePath.includes("\0")
  ) {
    invalidManifest(`Invalid relative path for ${label}: '${relativePath}'.`, {
      label,
      relativePath,
    });
  }
  const resolvedTarget = path.resolve(resolvedBatchDir, relativePath);
  const relFromBatch = path.relative(resolvedBatchDir, resolvedTarget);
  if (
    relFromBatch.length === 0 ||
    relFromBatch === ".." ||
    relFromBatch.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relFromBatch)
  ) {
    invalidManifest(
      `Relative path for ${label} escapes batch directory: '${relativePath}'.`,
      { label, relativePath, resolvedBatchDir },
    );
  }
  return resolvedTarget;
}

/** Returns the expected `release-batch.json` path inside `batchDir`. */
export function getReleaseBatchManifestPath(batchDir: string): string {
  return path.join(path.resolve(batchDir), RELEASE_BATCH_MANIFEST_FILENAME);
}

/**
 * Generates a unique, human-traceable batch identifier embedding the short commit
 * SHA, product version, millisecond timestamp, and random hex nonce.
 */
export function generateReleaseBatchId(options: {
  readonly gitCommitSha: string;
  readonly productVersion: string;
  readonly timestampMs?: number | undefined;
  readonly nonce?: string | undefined;
}): string {
  if (!GIT_SHA_PATTERN.test(options.gitCommitSha)) {
    throw new Error(
      `Cannot generate batchId: invalid gitCommitSha '${options.gitCommitSha}'.`,
    );
  }
  if (!STRICT_SEMVER_PATTERN.test(options.productVersion)) {
    throw new Error(
      `Cannot generate batchId: invalid productVersion '${options.productVersion}'.`,
    );
  }
  const timestampMs = options.timestampMs ?? Date.now();
  const nonce = options.nonce ?? randomBytes(4).toString("hex");
  return `batch-${options.gitCommitSha.slice(0, 12)}-${options.productVersion}-${String(timestampMs)}-${nonce}`;
}

function validateWorkflowMetadata(raw: unknown): ReleaseBatchWorkflowMetadata {
  if (!isRecord(raw)) {
    invalidManifest("release-batch.json workflow field must be an object.");
  }
  for (const field of [
    "repository",
    "ref",
    "runId",
    "artifactName",
    "artifactId",
  ] as const) {
    const val = raw[field];
    if (val !== undefined && !isNonEmptyString(val)) {
      invalidManifest(
        `release-batch.json workflow.${field} must be a non-empty string when provided.`,
      );
    }
  }
  if (raw.runAttempt !== undefined && !isPositiveSafeInteger(raw.runAttempt)) {
    invalidManifest(
      "release-batch.json workflow.runAttempt must be a positive integer when provided.",
    );
  }

  return {
    ...(typeof raw.repository === "string"
      ? { repository: raw.repository }
      : {}),
    ...(typeof raw.ref === "string" ? { ref: raw.ref } : {}),
    ...(typeof raw.runId === "string" ? { runId: raw.runId } : {}),
    ...(typeof raw.runAttempt === "number"
      ? { runAttempt: raw.runAttempt }
      : {}),
    ...(typeof raw.artifactName === "string"
      ? { artifactName: raw.artifactName }
      : {}),
    ...(typeof raw.artifactId === "string"
      ? { artifactId: raw.artifactId }
      : {}),
  };
}

function validateNpmPackages(
  raw: unknown,
  resolvedBatchDir?: string,
): readonly ReleaseBatchNpmPackage[] {
  if (!Array.isArray(raw)) {
    invalidManifest("release-batch.json npmPackages must be an array.");
  }
  const seen = new Set<NpmCandidatePackageName>();
  const validated: ReleaseBatchNpmPackage[] = [];

  for (const [index, entry] of raw.entries()) {
    if (!isRecord(entry)) {
      invalidManifest(
        `release-batch.json npmPackages[${String(index)}] must be an object.`,
      );
    }
    const name = entry.name;
    if (name !== "@boringparts/star" && name !== "@boringparts/star-hub") {
      invalidManifest(
        `release-batch.json npmPackages[${String(index)}].name is unsupported: '${String(name)}'.`,
      );
    }
    if (seen.has(name)) {
      invalidManifest(
        `Duplicate npmPackages entry '${name}' in release-batch.json.`,
      );
    }
    seen.add(name);

    if (
      typeof entry.version !== "string" ||
      !STRICT_SEMVER_PATTERN.test(entry.version)
    ) {
      invalidManifest(
        `npmPackages['${name}'].version must be strict SemVer, got '${String(entry.version)}'.`,
      );
    }
    const expectedBin = EXPECTED_NPM_BINS[name];
    if (entry.expectedBin !== expectedBin) {
      invalidManifest(
        `npmPackages['${name}'].expectedBin must be '${expectedBin}', got '${String(entry.expectedBin)}'.`,
      );
    }
    if (!isNonEmptyString(entry.relativePath)) {
      invalidManifest(
        `npmPackages['${name}'].relativePath must be a non-empty relative path.`,
      );
    }
    if (resolvedBatchDir !== undefined) {
      resolveSafeBatchRelativePath(
        resolvedBatchDir,
        entry.relativePath,
        `npmPackages['${name}']`,
      );
    }
    if (!isPositiveSafeInteger(entry.byteLength)) {
      invalidManifest(
        `npmPackages['${name}'].byteLength must be a positive integer.`,
      );
    }
    if (
      typeof entry.sha512Integrity !== "string" ||
      !SHA512_SRI_PATTERN.test(entry.sha512Integrity)
    ) {
      invalidManifest(
        `npmPackages['${name}'].sha512Integrity is invalid: '${String(entry.sha512Integrity)}'.`,
      );
    }
    if (
      typeof entry.sha256 !== "string" ||
      !SHA256_DIGEST_PATTERN.test(entry.sha256)
    ) {
      invalidManifest(
        `npmPackages['${name}'].sha256 is invalid: '${String(entry.sha256)}'.`,
      );
    }

    validated.push({
      name,
      version: entry.version,
      expectedBin,
      relativePath: entry.relativePath,
      byteLength: entry.byteLength,
      sha512Integrity: entry.sha512Integrity,
      sha256: entry.sha256,
    });
  }

  for (const requiredName of EXPECTED_NPM_PACKAGE_NAMES) {
    if (!seen.has(requiredName)) {
      invalidManifest(
        `release-batch.json npmPackages is missing required package '${requiredName}'.`,
      );
    }
  }
  return validated;
}

function validateHubPlatformEntry(
  raw: unknown,
  index: number,
  resolvedBatchDir?: string,
): HubPlatformCandidate {
  if (!isRecord(raw)) {
    invalidManifest(
      `release-batch.json hub.platforms[${String(index)}] must be an object.`,
    );
  }
  const platform = raw.platform;
  if (platform !== "linux/amd64" && platform !== "linux/arm64") {
    invalidManifest(
      `release-batch.json hub.platforms[${String(index)}].platform must be 'linux/amd64' or 'linux/arm64', got '${String(platform)}'.`,
    );
  }
  const expected = platformToExpectedArch(platform);
  if (
    raw.os !== expected.os ||
    raw.architecture !== expected.architecture ||
    raw.expectedNodeArch !== expected.expectedNodeArch
  ) {
    invalidManifest(
      `release-batch.json hub.platforms[${String(index)}] OS/arch metadata mismatches platform '${platform}'.`,
    );
  }
  if (
    typeof raw.relativeArchivePath !== "string" ||
    !raw.relativeArchivePath.startsWith("oci/") ||
    !raw.relativeArchivePath.endsWith(".oci.tar")
  ) {
    invalidManifest(
      `release-batch.json hub.platforms[${String(index)}].relativeArchivePath must be under 'oci/' and end with '.oci.tar'.`,
    );
  }
  if (resolvedBatchDir !== undefined) {
    resolveSafeBatchRelativePath(
      resolvedBatchDir,
      raw.relativeArchivePath,
      `hub.platforms[${String(index)}]`,
    );
  }
  if (!isPositiveSafeInteger(raw.archiveByteLength)) {
    invalidManifest(
      `release-batch.json hub.platforms[${String(index)}].archiveByteLength must be a positive integer.`,
    );
  }
  if (
    typeof raw.archiveSha256 !== "string" ||
    !SHA256_DIGEST_PATTERN.test(raw.archiveSha256)
  ) {
    invalidManifest(
      `release-batch.json hub.platforms[${String(index)}].archiveSha256 must match sha256:<64-hex>.`,
    );
  }
  if (!isNonEmptyString(raw.localTag) || /\s/u.test(raw.localTag)) {
    invalidManifest(
      `release-batch.json hub.platforms[${String(index)}].localTag must be a non-empty tag without whitespace.`,
    );
  }
  if (
    typeof raw.imageId !== "string" ||
    !SHA256_DIGEST_PATTERN.test(raw.imageId)
  ) {
    invalidManifest(
      `release-batch.json hub.platforms[${String(index)}].imageId must match sha256:<64-hex>.`,
    );
  }
  if (
    typeof raw.platformManifestDigest !== "string" ||
    !SHA256_DIGEST_PATTERN.test(raw.platformManifestDigest)
  ) {
    invalidManifest(
      `release-batch.json hub.platforms[${String(index)}].platformManifestDigest must match sha256:<64-hex>.`,
    );
  }
  if (raw.imageId === raw.platformManifestDigest) {
    invalidManifest(
      `release-batch.json hub.platforms[${String(index)}] imageId and platformManifestDigest must remain distinct.`,
    );
  }
  if (!isPositiveSafeInteger(raw.platformManifestByteLength)) {
    invalidManifest(
      `release-batch.json hub.platforms[${String(index)}].platformManifestByteLength must be a positive integer.`,
    );
  }

  return {
    platform,
    os: expected.os,
    architecture: expected.architecture,
    expectedNodeArch: expected.expectedNodeArch,
    relativeArchivePath: raw.relativeArchivePath,
    archiveByteLength: raw.archiveByteLength,
    archiveSha256: raw.archiveSha256,
    localTag: raw.localTag,
    imageId: raw.imageId,
    platformManifestDigest: raw.platformManifestDigest,
    platformManifestByteLength: raw.platformManifestByteLength,
  };
}

function validateHubInfo(
  raw: unknown,
  resolvedBatchDir?: string,
): ReleaseBatchHubInfo {
  if (!isRecord(raw)) {
    invalidManifest("release-batch.json hub field must be an object.");
  }
  if (raw.imageRepository !== HUB_IMAGE_REPOSITORY) {
    invalidManifest(
      `release-batch.json hub.imageRepository must be '${HUB_IMAGE_REPOSITORY}', got '${String(raw.imageRepository)}'.`,
    );
  }
  if (raw.servicePackageName !== HUB_SERVICE_PACKAGE_NAME) {
    invalidManifest(
      `release-batch.json hub.servicePackageName must be '${HUB_SERVICE_PACKAGE_NAME}', got '${String(raw.servicePackageName)}'.`,
    );
  }
  if (
    typeof raw.version !== "string" ||
    !STRICT_SEMVER_PATTERN.test(raw.version)
  ) {
    invalidManifest(
      `release-batch.json hub.version must be strict SemVer, got '${String(raw.version)}'.`,
    );
  }
  if (
    raw.multiArchIndexDigest !== undefined &&
    (typeof raw.multiArchIndexDigest !== "string" ||
      !SHA256_DIGEST_PATTERN.test(raw.multiArchIndexDigest))
  ) {
    invalidManifest(
      "release-batch.json hub.multiArchIndexDigest must match sha256:<64-hex>.",
    );
  }
  if (
    raw.multiArchIndexByteLength !== undefined &&
    !isPositiveSafeInteger(raw.multiArchIndexByteLength)
  ) {
    invalidManifest(
      "release-batch.json hub.multiArchIndexByteLength must be a positive integer.",
    );
  }
  if (!Array.isArray(raw.platforms) || raw.platforms.length === 0) {
    invalidManifest(
      "release-batch.json hub.platforms must be a non-empty array.",
    );
  }

  const seenPlatforms = new Set<HubPlatform>();
  const platforms: HubPlatformCandidate[] = [];
  for (const [index, entry] of raw.platforms.entries()) {
    const validated = validateHubPlatformEntry(entry, index, resolvedBatchDir);
    if (seenPlatforms.has(validated.platform)) {
      invalidManifest(
        `Duplicate platform '${validated.platform}' in release-batch.json hub.platforms.`,
      );
    }
    seenPlatforms.add(validated.platform);
    platforms.push(validated);
  }

  return {
    imageRepository: HUB_IMAGE_REPOSITORY,
    servicePackageName: HUB_SERVICE_PACKAGE_NAME,
    version: raw.version,
    ...(typeof raw.multiArchIndexDigest === "string"
      ? { multiArchIndexDigest: raw.multiArchIndexDigest }
      : {}),
    ...(typeof raw.multiArchIndexByteLength === "number"
      ? { multiArchIndexByteLength: raw.multiArchIndexByteLength }
      : {}),
    platforms,
  };
}

function validateRuntimeInstanceEntry(
  raw: unknown,
  index: number,
  onInvalid: (message: string) => never,
): HubRuntimeInstanceEvidence {
  if (!isRecord(raw)) {
    onInvalid(`hubRuntimeInstances[${String(index)}] must be an object.`);
  }
  const instance = raw.instance;
  if (instance !== "hubA" && instance !== "hubB") {
    onInvalid(
      `hubRuntimeInstances[${String(index)}].instance must be 'hubA' or 'hubB', got '${String(instance)}'.`,
    );
  }
  const platform = raw.platform;
  if (platform !== "linux/amd64" && platform !== "linux/arm64") {
    onInvalid(
      `hubRuntimeInstances[${String(index)}].platform must be 'linux/amd64' or 'linux/arm64', got '${String(platform)}'.`,
    );
  }
  const expected = platformToExpectedArch(platform);
  if (raw.expectedNodeArch !== expected.expectedNodeArch) {
    onInvalid(
      `hubRuntimeInstances[${String(index)}].expectedNodeArch must be '${expected.expectedNodeArch}' for '${platform}'.`,
    );
  }
  const requireNonEmptyField = (field: string): string => {
    const val = raw[field];
    if (!isNonEmptyString(val)) {
      onInvalid(
        `hubRuntimeInstances[${String(index)}].${field} must be a non-empty string.`,
      );
    }
    return val;
  };
  const requireSha256Field = (field: string): string => {
    const val = raw[field];
    if (typeof val !== "string" || !SHA256_DIGEST_PATTERN.test(val)) {
      onInvalid(
        `hubRuntimeInstances[${String(index)}].${field} must match sha256:<64-hex>.`,
      );
    }
    return val;
  };
  const requireBooleanField = (field: string): boolean => {
    const val = raw[field];
    if (typeof val !== "boolean") {
      onInvalid(
        `hubRuntimeInstances[${String(index)}].${field} must be a boolean.`,
      );
    }
    return val;
  };

  return {
    instance,
    platform,
    expectedNodeArch: expected.expectedNodeArch,
    observedPlatform: requireNonEmptyField("observedPlatform"),
    observedNodeArch: requireNonEmptyField("observedNodeArch"),
    observedServiceName: requireNonEmptyField("observedServiceName"),
    observedServiceVersion: requireNonEmptyField("observedServiceVersion"),
    expectedImageId: requireSha256Field("expectedImageId"),
    observedImageId: requireSha256Field("observedImageId"),
    platformManifestDigest: requireSha256Field("platformManifestDigest"),
    localTag: requireNonEmptyField("localTag"),
    verifiedAtStartup: requireBooleanField("verifiedAtStartup"),
    verifiedAfterRestart: requireBooleanField("verifiedAfterRestart"),
    ingestRestartQueryExportPassed: requireBooleanField(
      "ingestRestartQueryExportPassed",
    ),
  };
}

function validateVerificationSection(raw: unknown): ReleaseBatchVerification {
  if (!isRecord(raw)) {
    invalidManifest("release-batch.json verification field must be an object.");
  }
  if (raw.platformMode !== "native" && raw.platformMode !== "dual") {
    invalidManifest(
      `release-batch.json verification.platformMode must be 'native' or 'dual', got '${String(raw.platformMode)}'.`,
    );
  }
  if (raw.gate !== "check:full") {
    invalidManifest(
      `release-batch.json verification.gate must be 'check:full', got '${String(raw.gate)}'.`,
    );
  }
  if (raw.status !== "prepared" && raw.status !== "passed") {
    invalidManifest(
      `release-batch.json verification.status must be 'prepared' or 'passed', got '${String(raw.status)}'.`,
    );
  }
  if (typeof raw.conditionalLiveHarnessesExecuted !== "boolean") {
    invalidManifest(
      "release-batch.json verification.conditionalLiveHarnessesExecuted must be a boolean.",
    );
  }
  if (raw.verifiedAt !== undefined && !isIsoTimestamp(raw.verifiedAt)) {
    invalidManifest(
      "release-batch.json verification.verifiedAt must be a valid ISO-8601 timestamp when present.",
    );
  }
  if (!Array.isArray(raw.hubRuntimeInstances)) {
    invalidManifest(
      "release-batch.json verification.hubRuntimeInstances must be an array.",
    );
  }

  const hubRuntimeInstances = raw.hubRuntimeInstances.map((entry, index) =>
    validateRuntimeInstanceEntry(entry, index, (message) =>
      invalidManifest(message),
    ),
  );

  return {
    platformMode: raw.platformMode,
    gate: "check:full",
    status: raw.status,
    conditionalLiveHarnessesExecuted: raw.conditionalLiveHarnessesExecuted,
    ...(typeof raw.verifiedAt === "string"
      ? { verifiedAt: raw.verifiedAt }
      : {}),
    hubRuntimeInstances,
  };
}

/**
 * Parses and structurally validates a `release-batch.json` manifest object.
 * Does not require `status === "passed"` or `platformMode === "dual"` so callers
 * can inspect `prepared` or `native` batches before enforcing downstream rules.
 */
export function parseAndValidateReleaseBatchManifest(
  raw: unknown,
  resolvedBatchDir?: string,
): ReleaseBatchManifest {
  if (!isRecord(raw)) {
    invalidManifest("release-batch.json root must be a JSON object.");
  }
  if (raw.schemaVersion !== RELEASE_BATCH_SCHEMA_VERSION) {
    invalidManifest(
      `Unsupported release-batch.json schemaVersion '${String(raw.schemaVersion)}'; expected ${String(RELEASE_BATCH_SCHEMA_VERSION)}.`,
    );
  }
  if (typeof raw.batchId !== "string" || !BATCH_ID_PATTERN.test(raw.batchId)) {
    invalidManifest(
      `release-batch.json batchId must match ${BATCH_ID_PATTERN.source}, got '${String(raw.batchId)}'.`,
    );
  }
  if (!isIsoTimestamp(raw.createdAt)) {
    invalidManifest(
      "release-batch.json createdAt must be a valid ISO-8601 timestamp.",
    );
  }
  if (
    typeof raw.gitCommitSha !== "string" ||
    !GIT_SHA_PATTERN.test(raw.gitCommitSha)
  ) {
    invalidManifest(
      `release-batch.json gitCommitSha must be a 40-character lowercase hex SHA, got '${String(raw.gitCommitSha)}'.`,
    );
  }
  if (
    typeof raw.productVersion !== "string" ||
    !STRICT_SEMVER_PATTERN.test(raw.productVersion)
  ) {
    invalidManifest(
      `release-batch.json productVersion must be strict SemVer (X.Y.Z), got '${String(raw.productVersion)}'.`,
    );
  }

  const workflow = validateWorkflowMetadata(raw.workflow ?? {});

  if (!isRecord(raw.compose)) {
    invalidManifest("release-batch.json compose field must be an object.");
  }
  if (raw.compose.relativePath !== HUB_COMPOSE_RELATIVE_PATH) {
    invalidManifest(
      `release-batch.json compose.relativePath must be '${HUB_COMPOSE_RELATIVE_PATH}', got '${String(raw.compose.relativePath)}'.`,
    );
  }
  if (
    typeof raw.compose.sha256 !== "string" ||
    !SHA256_DIGEST_PATTERN.test(raw.compose.sha256)
  ) {
    invalidManifest(
      "release-batch.json compose.sha256 must match sha256:<64-hex>.",
    );
  }
  if (resolvedBatchDir !== undefined) {
    resolveSafeBatchRelativePath(
      resolvedBatchDir,
      raw.compose.relativePath,
      "compose",
    );
  }

  const npmPackages = validateNpmPackages(raw.npmPackages, resolvedBatchDir);
  const hub = validateHubInfo(raw.hub, resolvedBatchDir);
  const verification = validateVerificationSection(raw.verification);

  return {
    schemaVersion: 1,
    batchId: raw.batchId,
    createdAt: raw.createdAt,
    gitCommitSha: raw.gitCommitSha,
    productVersion: raw.productVersion,
    workflow,
    compose: {
      relativePath: raw.compose.relativePath,
      sha256: raw.compose.sha256,
    },
    npmPackages,
    hub,
    verification,
  };
}

/**
 * Reads and structurally validates `<batchDir>/release-batch.json`.
 */
export async function readReleaseBatchManifest(
  batchDir: string,
): Promise<ReleaseBatchManifest> {
  const resolvedBatchDir = path.resolve(batchDir);
  const manifestPath = getReleaseBatchManifestPath(resolvedBatchDir);

  let rawText: string;
  try {
    rawText = await readFile(manifestPath, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      throw new ReleaseBatchError(
        "BATCH_MANIFEST_MISSING",
        `Missing release batch manifest at '${manifestPath}'.`,
        { batchDir: resolvedBatchDir, manifestPath },
      );
    }
    throw new ReleaseBatchError(
      "BATCH_MANIFEST_INVALID",
      `Unable to read release batch manifest '${manifestPath}': ${error instanceof Error ? error.message : String(error)}`,
      { batchDir: resolvedBatchDir, manifestPath },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (error) {
    throw new ReleaseBatchError(
      "BATCH_MANIFEST_INVALID",
      `Invalid JSON in release batch manifest '${manifestPath}': ${error instanceof Error ? error.message : String(error)}`,
      { batchDir: resolvedBatchDir, manifestPath },
    );
  }

  return parseAndValidateReleaseBatchManifest(parsed, resolvedBatchDir);
}

function invalidEvidence(message: string): never {
  throw new ReleaseBatchError("BATCH_RUNTIME_EVIDENCE_INVALID", message);
}

/**
 * Parses and structurally validates `<batchDir>/hub-runtime-evidence.json`.
 */
export function parseAndValidateHubRuntimeEvidence(
  raw: unknown,
): HubRuntimeEvidence {
  if (!isRecord(raw)) {
    invalidEvidence("hub-runtime-evidence.json root must be a JSON object.");
  }
  if (raw.schemaVersion !== 1) {
    invalidEvidence(
      `Unsupported hub-runtime-evidence.json schemaVersion '${String(raw.schemaVersion)}'; expected 1.`,
    );
  }
  if (!isIsoTimestamp(raw.generatedAt)) {
    invalidEvidence(
      "hub-runtime-evidence.json generatedAt must be a valid ISO-8601 timestamp.",
    );
  }
  if (raw.platformMode !== "native" && raw.platformMode !== "dual") {
    invalidEvidence(
      `hub-runtime-evidence.json platformMode must be 'native' or 'dual', got '${String(raw.platformMode)}'.`,
    );
  }
  if (
    typeof raw.productVersion !== "string" ||
    !STRICT_SEMVER_PATTERN.test(raw.productVersion)
  ) {
    invalidEvidence(
      `hub-runtime-evidence.json productVersion must be strict SemVer, got '${String(raw.productVersion)}'.`,
    );
  }
  if (
    typeof raw.composeSha256 !== "string" ||
    !SHA256_DIGEST_PATTERN.test(raw.composeSha256)
  ) {
    invalidEvidence(
      "hub-runtime-evidence.json composeSha256 must match sha256:<64-hex>.",
    );
  }
  if (
    raw.multiArchIndexDigest !== undefined &&
    (typeof raw.multiArchIndexDigest !== "string" ||
      !SHA256_DIGEST_PATTERN.test(raw.multiArchIndexDigest))
  ) {
    invalidEvidence(
      "hub-runtime-evidence.json multiArchIndexDigest must match sha256:<64-hex>.",
    );
  }
  if (
    raw.multiArchIndexByteLength !== undefined &&
    !isPositiveSafeInteger(raw.multiArchIndexByteLength)
  ) {
    invalidEvidence(
      "hub-runtime-evidence.json multiArchIndexByteLength must be a positive integer.",
    );
  }
  if (!Array.isArray(raw.hubRuntimeInstances)) {
    invalidEvidence(
      "hub-runtime-evidence.json hubRuntimeInstances must be an array.",
    );
  }

  const hubRuntimeInstances = raw.hubRuntimeInstances.map((entry, index) =>
    validateRuntimeInstanceEntry(entry, index, invalidEvidence),
  );

  return {
    schemaVersion: 1,
    generatedAt: raw.generatedAt,
    platformMode: raw.platformMode,
    productVersion: raw.productVersion,
    composeSha256: raw.composeSha256,
    ...(typeof raw.multiArchIndexDigest === "string"
      ? { multiArchIndexDigest: raw.multiArchIndexDigest }
      : {}),
    ...(typeof raw.multiArchIndexByteLength === "number"
      ? { multiArchIndexByteLength: raw.multiArchIndexByteLength }
      : {}),
    hubRuntimeInstances,
  };
}

/**
 * Reads and validates `<batchDir>/hub-runtime-evidence.json`.
 */
export async function readHubRuntimeEvidence(
  batchDir: string,
): Promise<HubRuntimeEvidence> {
  const resolvedBatchDir = path.resolve(batchDir);
  const evidencePath = path.join(
    resolvedBatchDir,
    HUB_RUNTIME_EVIDENCE_FILENAME,
  );

  let rawText: string;
  try {
    rawText = await readFile(evidencePath, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      throw new ReleaseBatchError(
        "BATCH_RUNTIME_EVIDENCE_INVALID",
        `Missing Hub runtime evidence at '${evidencePath}'. Run '@star/e2e#test:e2e' before finalizing the release batch.`,
        { batchDir: resolvedBatchDir, evidencePath },
      );
    }
    throw new ReleaseBatchError(
      "BATCH_RUNTIME_EVIDENCE_INVALID",
      `Unable to read Hub runtime evidence '${evidencePath}': ${error instanceof Error ? error.message : String(error)}`,
      { batchDir: resolvedBatchDir, evidencePath },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (error) {
    throw new ReleaseBatchError(
      "BATCH_RUNTIME_EVIDENCE_INVALID",
      `Invalid JSON in Hub runtime evidence '${evidencePath}': ${error instanceof Error ? error.message : String(error)}`,
      { batchDir: resolvedBatchDir, evidencePath },
    );
  }

  return parseAndValidateHubRuntimeEvidence(parsed);
}

/**
 * Validates that `instances` cover the expected platforms and pass all startup,
 * restart, imageId, manifest digest, and end-to-end query/export checks.
 */
export function assertHubRuntimeEvidenceMatchesBatch(options: {
  readonly platformMode: HubVerifyPlatformMode;
  readonly productVersion: string;
  readonly platforms: readonly HubPlatformCandidate[];
  readonly instances: readonly HubRuntimeInstanceEvidence[];
}): void {
  const { platformMode, productVersion, platforms, instances } = options;
  const byInstance = new Map<"hubA" | "hubB", HubRuntimeInstanceEvidence>();
  for (const item of instances) {
    if (byInstance.has(item.instance)) {
      throw new ReleaseBatchError(
        "BATCH_RUNTIME_EVIDENCE_INVALID",
        `Duplicate Hub runtime evidence entry for instance '${item.instance}'.`,
      );
    }
    byInstance.set(item.instance, item);
  }

  const hubA = byInstance.get("hubA");
  const hubB = byInstance.get("hubB");
  if (hubA === undefined || hubB === undefined) {
    const missing = [
      ...(hubA === undefined ? ["hubA"] : []),
      ...(hubB === undefined ? ["hubB"] : []),
    ];
    throw new ReleaseBatchError(
      "BATCH_RUNTIME_EVIDENCE_INVALID",
      `Hub runtime evidence must include both hubA and hubB (missing: ${missing.join(", ")}).`,
    );
  }

  const candidateByPlatform = new Map(
    platforms.map((candidate) => [candidate.platform, candidate]),
  );

  for (const instanceEntry of [hubA, hubB] as const) {
    const candidate = candidateByPlatform.get(instanceEntry.platform);
    if (candidate === undefined) {
      throw new ReleaseBatchError(
        "BATCH_RUNTIME_EVIDENCE_INVALID",
        `Hub instance '${instanceEntry.instance}' references platform '${instanceEntry.platform}' not present in batch hub.platforms.`,
      );
    }
    if (instanceEntry.observedPlatform !== "linux") {
      throw new ReleaseBatchError(
        "BATCH_RUNTIME_EVIDENCE_INVALID",
        `Hub instance '${instanceEntry.instance}' observed OS '${instanceEntry.observedPlatform}', expected 'linux'.`,
      );
    }
    if (instanceEntry.observedNodeArch !== candidate.expectedNodeArch) {
      throw new ReleaseBatchError(
        "BATCH_RUNTIME_EVIDENCE_INVALID",
        `Hub instance '${instanceEntry.instance}' (${candidate.platform}) observed Node arch '${instanceEntry.observedNodeArch}', expected '${candidate.expectedNodeArch}'.`,
      );
    }
    if (instanceEntry.observedServiceName !== HUB_SERVICE_PACKAGE_NAME) {
      throw new ReleaseBatchError(
        "BATCH_RUNTIME_EVIDENCE_INVALID",
        `Hub instance '${instanceEntry.instance}' observed service '${instanceEntry.observedServiceName}', expected '${HUB_SERVICE_PACKAGE_NAME}'.`,
      );
    }
    if (instanceEntry.observedServiceVersion !== productVersion) {
      throw new ReleaseBatchError(
        "BATCH_RUNTIME_EVIDENCE_INVALID",
        `Hub instance '${instanceEntry.instance}' observed service version '${instanceEntry.observedServiceVersion}', expected '${productVersion}'.`,
      );
    }
    if (
      instanceEntry.expectedImageId !== candidate.imageId ||
      instanceEntry.observedImageId !== candidate.imageId
    ) {
      throw new ReleaseBatchError(
        "BATCH_RUNTIME_EVIDENCE_INVALID",
        `Hub instance '${instanceEntry.instance}' imageId mismatch: batch=${candidate.imageId}, expected=${instanceEntry.expectedImageId}, observed=${instanceEntry.observedImageId}.`,
      );
    }
    if (
      instanceEntry.platformManifestDigest !== candidate.platformManifestDigest
    ) {
      throw new ReleaseBatchError(
        "BATCH_RUNTIME_EVIDENCE_INVALID",
        `Hub instance '${instanceEntry.instance}' platformManifestDigest mismatch: batch=${candidate.platformManifestDigest}, observed=${instanceEntry.platformManifestDigest}.`,
      );
    }
    if (
      !instanceEntry.verifiedAtStartup ||
      !instanceEntry.verifiedAfterRestart ||
      !instanceEntry.ingestRestartQueryExportPassed
    ) {
      throw new ReleaseBatchError(
        "BATCH_RUNTIME_EVIDENCE_INVALID",
        `Hub instance '${instanceEntry.instance}' did not pass all runtime checks (startup=${String(instanceEntry.verifiedAtStartup)}, restart=${String(instanceEntry.verifiedAfterRestart)}, queryExport=${String(instanceEntry.ingestRestartQueryExportPassed)}).`,
      );
    }
  }

  if (platformMode === "dual") {
    if (hubA.platform !== "linux/amd64" || hubA.observedNodeArch !== "x64") {
      throw new ReleaseBatchError(
        "BATCH_RUNTIME_EVIDENCE_INVALID",
        `Dual-platform verification requires hubA on linux/amd64 (x64), got ${hubA.platform} (${hubA.observedNodeArch}).`,
      );
    }
    if (hubB.platform !== "linux/arm64" || hubB.observedNodeArch !== "arm64") {
      throw new ReleaseBatchError(
        "BATCH_RUNTIME_EVIDENCE_INVALID",
        `Dual-platform verification requires hubB on linux/arm64 (arm64), got ${hubB.platform} (${hubB.observedNodeArch}).`,
      );
    }
    if (
      hubA.observedImageId === hubB.observedImageId ||
      hubA.platformManifestDigest === hubB.platformManifestDigest
    ) {
      throw new ReleaseBatchError(
        "BATCH_RUNTIME_EVIDENCE_INVALID",
        "Dual-platform hubA and hubB runtime evidence must record distinct imageId and platformManifestDigest values.",
      );
    }
  }
}

function parseSha256Hex(digest: string, label: string): string {
  const match = SHA256_DIGEST_PATTERN.exec(digest);
  if (match?.[1] === undefined) {
    throw new ReleaseBatchError(
      "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      `Invalid SHA-256 digest for ${label}: '${digest}'.`,
    );
  }
  return match[1];
}

/**
 * Extracts a `.oci.tar` archive into a temporary directory and verifies that its
 * internal `oci-layout`, `index.json`, platform manifest SHA-256, `config.digest`
 * (`imageId`), OS/architecture, and layer blobs match the batch metadata.
 */
export async function verifyOciArchiveInternalIntegrity(
  options: VerifyOciArchiveContentsOptions,
): Promise<void> {
  const extractDir = await mkdtemp(
    path.join(os.tmpdir(), "star-batch-oci-verify-"),
  );
  try {
    try {
      await execFileAsync("tar", [
        "-xf",
        options.archivePath,
        "-C",
        extractDir,
      ]);
    } catch (error) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Failed to unpack OCI archive '${options.archivePath}': ${error instanceof Error ? error.message : String(error)}`,
        {
          archivePath: options.archivePath,
          platform: options.expectedPlatform,
        },
      );
    }

    const readArchiveJson = async (relPath: string): Promise<unknown> => {
      try {
        return JSON.parse(
          await readFile(path.join(extractDir, relPath), "utf8"),
        ) as unknown;
      } catch (error) {
        throw new ReleaseBatchError(
          "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
          `Missing or invalid '${relPath}' inside '${options.archivePath}': ${error instanceof Error ? error.message : String(error)}`,
          { archivePath: options.archivePath, relPath },
        );
      }
    };

    const ociLayout = await readArchiveJson("oci-layout");
    if (!isRecord(ociLayout) || ociLayout.imageLayoutVersion !== "1.0.0") {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Invalid oci-layout inside '${options.archivePath}'.`,
      );
    }

    const indexJson = await readArchiveJson("index.json");
    if (
      !isRecord(indexJson) ||
      !Array.isArray(indexJson.manifests) ||
      indexJson.manifests.length !== 1 ||
      !isRecord(indexJson.manifests[0])
    ) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Invalid index.json inside '${options.archivePath}'.`,
      );
    }

    const desc = indexJson.manifests[0];
    if (
      !isRecord(desc.platform) ||
      typeof desc.platform.os !== "string" ||
      typeof desc.platform.architecture !== "string" ||
      typeof desc.digest !== "string"
    ) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Invalid index.json descriptor inside '${options.archivePath}'.`,
      );
    }
    let observedPlatform: HubPlatform;
    try {
      observedPlatform = parseDockerInfoPlatform(
        `${desc.platform.os}/${desc.platform.architecture}`,
      );
    } catch (error) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Unsupported platform in '${options.archivePath}' index.json: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (observedPlatform !== options.expectedPlatform) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `OCI archive '${options.archivePath}' platform mismatch: expected '${options.expectedPlatform}', observed '${observedPlatform}'.`,
      );
    }
    if (desc.digest !== options.expectedPlatformManifestDigest) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `OCI archive '${options.archivePath}' index.json digest mismatch: expected '${options.expectedPlatformManifestDigest}', observed '${desc.digest}'.`,
      );
    }

    const manifestHex = parseSha256Hex(
      options.expectedPlatformManifestDigest,
      "platformManifestDigest",
    );
    let manifestBytes: Buffer;
    try {
      manifestBytes = await readFile(
        path.join(extractDir, "blobs", "sha256", manifestHex),
      );
    } catch (error) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Missing platform manifest blob '${options.expectedPlatformManifestDigest}' inside '${options.archivePath}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const actualManifestDigest = sha256Digest(manifestBytes);
    if (
      actualManifestDigest !== options.expectedPlatformManifestDigest ||
      manifestBytes.byteLength !== options.expectedPlatformManifestByteLength
    ) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Platform manifest integrity mismatch inside '${options.archivePath}': expected ${options.expectedPlatformManifestDigest} (${String(options.expectedPlatformManifestByteLength)} bytes), observed ${actualManifestDigest} (${String(manifestBytes.byteLength)} bytes).`,
      );
    }

    let manifestPayload: unknown;
    try {
      manifestPayload = JSON.parse(manifestBytes.toString("utf8")) as unknown;
    } catch (error) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Invalid platform manifest JSON inside '${options.archivePath}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (
      !isRecord(manifestPayload) ||
      !isRecord(manifestPayload.config) ||
      typeof manifestPayload.config.digest !== "string" ||
      !Array.isArray(manifestPayload.layers) ||
      manifestPayload.layers.length === 0
    ) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Malformed OCI manifest payload inside '${options.archivePath}'.`,
      );
    }

    if (manifestPayload.config.digest !== options.expectedImageId) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `OCI config.digest mismatch inside '${options.archivePath}': expected '${options.expectedImageId}', observed '${manifestPayload.config.digest}'.`,
      );
    }
    const configHex = parseSha256Hex(options.expectedImageId, "imageId");
    let configBytes: Buffer;
    try {
      configBytes = await readFile(
        path.join(extractDir, "blobs", "sha256", configHex),
      );
    } catch (error) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Missing config blob '${options.expectedImageId}' inside '${options.archivePath}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const actualConfigDigest = sha256Digest(configBytes);
    if (actualConfigDigest !== options.expectedImageId) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `OCI config blob SHA-256 mismatch inside '${options.archivePath}': expected '${options.expectedImageId}', observed '${actualConfigDigest}'.`,
      );
    }
    let configJson: unknown;
    try {
      configJson = JSON.parse(configBytes.toString("utf8")) as unknown;
    } catch (error) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Invalid config blob JSON inside '${options.archivePath}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const expectedArch = platformToExpectedArch(options.expectedPlatform);
    if (
      !isRecord(configJson) ||
      configJson.os !== expectedArch.os ||
      configJson.architecture !== expectedArch.architecture
    ) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `OCI config os/architecture mismatch inside '${options.archivePath}': expected ${expectedArch.os}/${expectedArch.architecture}.`,
      );
    }

    for (const [layerIdx, layer] of manifestPayload.layers.entries()) {
      if (
        !isRecord(layer) ||
        typeof layer.digest !== "string" ||
        !isPositiveSafeInteger(layer.size)
      ) {
        throw new ReleaseBatchError(
          "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
          `Invalid layer[${String(layerIdx)}] descriptor inside '${options.archivePath}'.`,
        );
      }
      const layerHex = parseSha256Hex(
        layer.digest,
        `layer[${String(layerIdx)}]`,
      );
      let layerBytes: Buffer;
      try {
        layerBytes = await readFile(
          path.join(extractDir, "blobs", "sha256", layerHex),
        );
      } catch (error) {
        throw new ReleaseBatchError(
          "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
          `Missing layer[${String(layerIdx)}] blob '${layer.digest}' inside '${options.archivePath}': ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const actualLayerDigest = sha256Digest(layerBytes);
      if (
        actualLayerDigest !== layer.digest ||
        layerBytes.byteLength !== layer.size
      ) {
        throw new ReleaseBatchError(
          "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
          `Layer[${String(layerIdx)}] integrity mismatch inside '${options.archivePath}': expected ${layer.digest} (${String(layer.size)} bytes), observed ${actualLayerDigest} (${String(layerBytes.byteLength)} bytes).`,
        );
      }
    }
  } finally {
    await rm(extractDir, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

/**
 * Performs strict downstream provenance, platform completeness, runtime evidence,
 * and byte-level artifact integrity verification on a downloaded release batch.
 */
export async function verifyDownloadedReleaseBatch(
  options: VerifyDownloadedReleaseBatchOptions,
): Promise<VerifiedReleaseBatch> {
  const resolvedBatchDir = path.resolve(options.batchDir);
  const manifestPath = getReleaseBatchManifestPath(resolvedBatchDir);
  const manifest = await readReleaseBatchManifest(resolvedBatchDir);

  if (manifest.verification.status !== "passed") {
    throw new ReleaseBatchError(
      "BATCH_NOT_VERIFIED",
      `Release batch '${manifest.batchId}' has verification.status='${manifest.verification.status}'; only finalized 'passed' batches may be published or released.`,
      { batchId: manifest.batchId, status: manifest.verification.status },
    );
  }
  if (manifest.verification.verifiedAt === undefined) {
    throw new ReleaseBatchError(
      "BATCH_NOT_VERIFIED",
      `Release batch '${manifest.batchId}' is marked 'passed' without a verifiedAt timestamp.`,
      { batchId: manifest.batchId },
    );
  }

  const expectedPlatformMode = options.expectedPlatformMode ?? "dual";
  if (expectedPlatformMode === "dual") {
    if (manifest.verification.platformMode !== "dual") {
      throw new ReleaseBatchError(
        "BATCH_DUAL_PLATFORM_REQUIRED",
        `Release batch '${manifest.batchId}' has platformMode='${manifest.verification.platformMode}'; dual-platform (linux/amd64 + linux/arm64) verification is required.`,
        {
          batchId: manifest.batchId,
          platformMode: manifest.verification.platformMode,
        },
      );
    }
    const hasAmd64 = manifest.hub.platforms.some(
      (entry) => entry.platform === "linux/amd64",
    );
    const hasArm64 = manifest.hub.platforms.some(
      (entry) => entry.platform === "linux/arm64",
    );
    if (
      !hasAmd64 ||
      !hasArm64 ||
      manifest.hub.multiArchIndexDigest === undefined
    ) {
      throw new ReleaseBatchError(
        "BATCH_DUAL_PLATFORM_REQUIRED",
        `Dual-platform release batch '${manifest.batchId}' must contain both linux/amd64 and linux/arm64 candidates plus multiArchIndexDigest.`,
        {
          batchId: manifest.batchId,
          platforms: manifest.hub.platforms.map((entry) => entry.platform),
          multiArchIndexDigest: manifest.hub.multiArchIndexDigest ?? null,
        },
      );
    }
  } else if (manifest.verification.platformMode !== expectedPlatformMode) {
    throw new ReleaseBatchError(
      "BATCH_MANIFEST_INVALID",
      `Release batch '${manifest.batchId}' platformMode mismatch: expected '${expectedPlatformMode}', got '${manifest.verification.platformMode}'.`,
    );
  }

  if (
    options.expectedBatchId !== undefined &&
    manifest.batchId !== options.expectedBatchId
  ) {
    throw new ReleaseBatchError(
      "BATCH_MISMATCH",
      `Release batch ID mismatch: expected '${options.expectedBatchId}', got '${manifest.batchId}'. Refusing cross-batch or rebuilt artifacts.`,
      {
        expectedBatchId: options.expectedBatchId,
        actualBatchId: manifest.batchId,
      },
    );
  }

  if (
    options.expectedGitCommitSha !== undefined &&
    manifest.gitCommitSha !== options.expectedGitCommitSha
  ) {
    throw new ReleaseBatchError(
      "BATCH_COMMIT_MISMATCH",
      `Release batch '${manifest.batchId}' commit SHA mismatch: expected '${options.expectedGitCommitSha}', got '${manifest.gitCommitSha}'.`,
      {
        batchId: manifest.batchId,
        expectedGitCommitSha: options.expectedGitCommitSha,
        actualGitCommitSha: manifest.gitCommitSha,
      },
    );
  }

  if (
    options.allowZeroVersion !== true &&
    manifest.productVersion === "0.0.0"
  ) {
    throw new ReleaseBatchError(
      "BATCH_VERSION_MISMATCH",
      `Release batch '${manifest.batchId}' still carries unreleased version '0.0.0'.`,
      { batchId: manifest.batchId, productVersion: manifest.productVersion },
    );
  }
  if (
    options.expectedProductVersion !== undefined &&
    manifest.productVersion !== options.expectedProductVersion
  ) {
    throw new ReleaseBatchError(
      "BATCH_VERSION_MISMATCH",
      `Release batch '${manifest.batchId}' version mismatch: expected '${options.expectedProductVersion}', got '${manifest.productVersion}'.`,
      {
        batchId: manifest.batchId,
        expectedProductVersion: options.expectedProductVersion,
        actualProductVersion: manifest.productVersion,
      },
    );
  }
  for (const pkg of manifest.npmPackages) {
    if (pkg.version !== manifest.productVersion) {
      throw new ReleaseBatchError(
        "BATCH_VERSION_MISMATCH",
        `Package '${pkg.name}' version '${pkg.version}' does not match batch productVersion '${manifest.productVersion}'.`,
      );
    }
  }
  if (manifest.hub.version !== manifest.productVersion) {
    throw new ReleaseBatchError(
      "BATCH_VERSION_MISMATCH",
      `Hub service version '${manifest.hub.version}' does not match batch productVersion '${manifest.productVersion}'.`,
    );
  }

  assertHubRuntimeEvidenceMatchesBatch({
    platformMode: manifest.verification.platformMode,
    productVersion: manifest.productVersion,
    platforms: manifest.hub.platforms,
    instances: manifest.verification.hubRuntimeInstances,
  });

  if (manifest.hub.multiArchIndexDigest !== undefined) {
    let computedIndex: ReturnType<typeof buildMultiArchOciIndex>;
    try {
      computedIndex = buildMultiArchOciIndex(manifest.hub.platforms);
    } catch (error) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Failed to derive multi-arch OCI index for batch '${manifest.batchId}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (
      computedIndex.digest !== manifest.hub.multiArchIndexDigest ||
      (manifest.hub.multiArchIndexByteLength !== undefined &&
        computedIndex.byteLength !== manifest.hub.multiArchIndexByteLength)
    ) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Multi-arch OCI index digest mismatch for batch '${manifest.batchId}': expected ${manifest.hub.multiArchIndexDigest}, computed ${computedIndex.digest}.`,
      );
    }
  }

  const composePath = resolveSafeBatchRelativePath(
    resolvedBatchDir,
    manifest.compose.relativePath,
    "compose",
  );
  let composeBytes: Buffer;
  try {
    composeBytes = await readFile(composePath);
  } catch (error) {
    if (isMissingFileError(error)) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_MISSING",
        `Missing Compose configuration '${composePath}' in batch '${manifest.batchId}'.`,
        { batchId: manifest.batchId, artifactPath: composePath },
      );
    }
    throw error;
  }
  const actualComposeSha256 = sha256Digest(composeBytes);
  if (actualComposeSha256 !== manifest.compose.sha256) {
    throw new ReleaseBatchError(
      "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      `Compose SHA-256 mismatch at '${composePath}': expected ${manifest.compose.sha256}, observed ${actualComposeSha256}.`,
    );
  }

  const allowMissingNpmTarballs = options.allowMissingNpmTarballs === true;
  const verifiedNpmPackages: VerifiedReleaseBatchNpmPackage[] = [];
  const missingNpmPackages: NpmCandidatePackageName[] = [];
  for (const pkg of manifest.npmPackages) {
    const tarballPath = resolveSafeBatchRelativePath(
      resolvedBatchDir,
      pkg.relativePath,
      pkg.name,
    );
    let bytes: Buffer;
    try {
      bytes = await readFile(tarballPath);
    } catch (error) {
      // Only ENOENT may be deferred to remote reconciliation; other errors (EISDIR/ENOTDIR/EACCES) remain fatal here.
      if (allowMissingNpmTarballs && isEnoentError(error)) {
        verifiedNpmPackages.push({
          ...pkg,
          tarballPath,
          presentOnDisk: false,
        });
        missingNpmPackages.push(pkg.name);
        continue;
      }
      if (isMissingFileError(error)) {
        throw new ReleaseBatchError(
          "BATCH_ARTIFACT_MISSING",
          `Missing npm tarball '${tarballPath}' for '${pkg.name}' in batch '${manifest.batchId}'.`,
          { batchId: manifest.batchId, packageName: pkg.name, tarballPath },
        );
      }
      throw error;
    }
    const actualSha512 = computeSha512Sri(bytes);
    const actualSha256 = computeSha256(bytes);
    if (
      bytes.byteLength !== pkg.byteLength ||
      actualSha512 !== pkg.sha512Integrity ||
      actualSha256 !== pkg.sha256
    ) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Tarball integrity mismatch for '${pkg.name}' at '${tarballPath}': expected ${pkg.sha512Integrity} (${pkg.sha256}, ${String(pkg.byteLength)} bytes), observed ${actualSha512} (${actualSha256}, ${String(bytes.byteLength)} bytes).`,
      );
    }
    verifiedNpmPackages.push({ ...pkg, tarballPath, presentOnDisk: true });
  }

  const allowMissingHubArchives = options.allowMissingHubArchives === true;
  const inspectOci =
    options.inspectOciArchiveContents ?? verifyOciArchiveInternalIntegrity;
  const verifiedHubPlatforms: VerifiedReleaseBatchHubPlatform[] = [];
  const missingHubPlatforms: HubPlatform[] = [];
  for (const platformCandidate of manifest.hub.platforms) {
    const archivePath = resolveSafeBatchRelativePath(
      resolvedBatchDir,
      platformCandidate.relativeArchivePath,
      platformCandidate.platform,
    );
    let actualArchive: { readonly byteLength: number; readonly sha256: string };
    try {
      actualArchive = await computeFileSha256(archivePath);
    } catch (error) {
      // Only ENOENT may be deferred to remote reconciliation; other errors (EISDIR/ENOTDIR/EACCES) remain fatal here.
      if (allowMissingHubArchives && isEnoentError(error)) {
        verifiedHubPlatforms.push({
          ...platformCandidate,
          archivePath,
          presentOnDisk: false,
        });
        missingHubPlatforms.push(platformCandidate.platform);
        continue;
      }
      if (isMissingFileError(error)) {
        throw new ReleaseBatchError(
          "BATCH_ARTIFACT_MISSING",
          `Missing Hub OCI archive '${archivePath}' for platform '${platformCandidate.platform}' in batch '${manifest.batchId}'.`,
          {
            batchId: manifest.batchId,
            platform: platformCandidate.platform,
            archivePath,
          },
        );
      }
      throw error;
    }
    if (
      actualArchive.byteLength !== platformCandidate.archiveByteLength ||
      actualArchive.sha256 !== platformCandidate.archiveSha256
    ) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `OCI archive integrity mismatch for '${platformCandidate.platform}' at '${archivePath}': expected ${platformCandidate.archiveSha256} (${String(platformCandidate.archiveByteLength)} bytes), observed ${actualArchive.sha256} (${String(actualArchive.byteLength)} bytes).`,
      );
    }

    await inspectOci({
      archivePath,
      expectedPlatform: platformCandidate.platform,
      expectedImageId: platformCandidate.imageId,
      expectedPlatformManifestDigest: platformCandidate.platformManifestDigest,
      expectedPlatformManifestByteLength:
        platformCandidate.platformManifestByteLength,
    });

    verifiedHubPlatforms.push({
      ...platformCandidate,
      archivePath,
      presentOnDisk: true,
    });
  }

  return {
    batchDir: resolvedBatchDir,
    manifestPath,
    composePath,
    manifest,
    npmPackages: verifiedNpmPackages,
    missingNpmPackages,
    hubPlatforms: verifiedHubPlatforms,
    missingHubPlatforms,
  };
}
