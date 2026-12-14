import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { type HubPlatform } from "@star/tooling-config/hub-candidates";
import { type NpmCandidatePackageName } from "@star/tooling-config/npm-candidates";
import {
  ReleaseBatchError,
  resolveReleaseBatchDir,
  verifyDownloadedReleaseBatch,
  writeJsonAtomic,
  type VerifiedReleaseBatch,
  type VerifyOciArchiveContentsFn,
} from "@star/tooling-config/release-batch";

import {
  compareStrictSemver,
  findHighestPublishedSemver,
  isStrictReleaseSemver,
} from "./npm-registry-client.ts";
import { GHCR_PUBLICATION_RECEIPT_FILENAME } from "./publish-ghcr.ts";
import {
  NPM_PUBLICATION_RECEIPT_FILENAME,
  NPM_PUBLISH_PACKAGE_ORDER,
} from "./publish-npm.ts";
import {
  generateProductReleaseNotes,
  type BreakingMigrationGuidanceInput,
  type GenerateProductReleaseNotesResult,
  type ReleaseNotesChangelogSourceMap,
} from "./release-notes.ts";
import { PUBLIC_VERIFICATION_RECEIPT_FILENAME } from "./verify-public.ts";

export { ReleaseNotesError } from "./release-notes.ts";

export const PRODUCT_RELEASE_SUMMARY_FILENAME = "product-release-summary.json";
export const PRODUCT_RELEASE_SUMMARY_SCHEMA_VERSION = 1;
export const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";
export const DEFAULT_GITHUB_WEB_BASE_URL = "https://github.com";
export const DEFAULT_GITHUB_REPOSITORY = "boringparts/star";

const DEFAULT_WORKSPACE_ROOT = path.resolve(import.meta.dirname, "../..");
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const MAX_ANNOTATED_TAG_DEREF_DEPTH = 8;
const MAX_RELEASE_LIST_PAGES = 200;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const SHA256_DIGEST_PATTERN = /^sha256:([0-9a-f]{64})$/u;
const REPOSITORY_PATTERN = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u;
const RELEASE_TAG_SEMVER_PATTERN = /^v(.+)$/u;

export type CreateProductReleaseErrorCode =
  | "RELEASE_PRECONDITION_MISSING"
  | "BATCH_RECEIPT_MISMATCH"
  | "GIT_TAG_COMMIT_CONFLICT"
  | "GITHUB_RELEASE_CONFLICT"
  | "GITHUB_RELEASE_ORPHAN_CONFLICT"
  | "GITHUB_QUERY_UNCERTAIN"
  | "GITHUB_WRITE_FAILED";

/**
 * Structured error thrown when cross-step release preconditions, receipt
 * consistency, GitHub query certainty, tag/release immutability, or writes fail.
 */
export class CreateProductReleaseError extends Error {
  readonly code: CreateProductReleaseErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: CreateProductReleaseErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
    cause?: unknown,
  ) {
    super(`[${code}] ${message}`, cause === undefined ? undefined : { cause });
    this.name = "CreateProductReleaseError";
    this.code = code;
    this.details = details;
  }
}

export type ProductReleaseSummary = {
  readonly schemaVersion: 1;
  readonly createdAt: string;
  readonly repository: string;
  readonly gitCommitSha: string;
  readonly productVersion: string;
  readonly batchId: string;
  readonly tagName: string;
  readonly tagAction: "created" | "reused";
  readonly releaseAction: "created" | "reused";
  readonly makeLatest: "true" | "false" | "unchanged";
  readonly releaseId: number;
  readonly releaseUrl: string;
  readonly tagUrl: string;
  readonly publicLinks: {
    readonly repositoryUrl: string;
    readonly releaseUrl: string;
    readonly tagUrl: string;
    readonly composeUrl: string;
    readonly npmPackages: readonly {
      readonly name: NpmCandidatePackageName;
      readonly version: string;
      readonly packageUrl: string;
    }[];
    readonly ghcrImageUrl: string;
    readonly ghcrImageRef: string;
  };
  readonly artifacts: {
    readonly compose: {
      readonly relativePath: string;
      readonly sha256: string;
      readonly url: string;
    };
    readonly npmPackages: readonly {
      readonly name: NpmCandidatePackageName;
      readonly version: string;
      readonly action: "published" | "reused";
      readonly tagUsed: string;
      readonly remoteLatestTag: string;
      readonly sha512Integrity: string;
      readonly sha256: string;
      readonly byteLength: number;
    }[];
    readonly ghcr: {
      readonly imageRepository: "ghcr.io/boringparts/star-hub";
      readonly version: string;
      readonly action: "published" | "reused";
      readonly multiArchIndexDigest: string;
      readonly multiArchIndexByteLength: number;
      readonly remoteLatestDigest: string;
      readonly anonymousPullVerified: true;
      readonly platforms: readonly {
        readonly platform: HubPlatform;
        readonly os: "linux";
        readonly architecture: "amd64" | "arm64";
        readonly imageId: string;
        readonly platformManifestDigest: string;
        readonly platformManifestByteLength: number;
      }[];
    };
  };
  readonly verificationScope: {
    readonly platformMode: "dual";
    readonly verifiedAt: string;
    readonly npmPublicationVerifiedAt: string;
    readonly ghcrPublicationVerifiedAt: string;
    readonly publicVerificationVerifiedAt: string;
    readonly conditionalLiveHarnessesExecuted: boolean;
  };
};

export type CreateProductReleaseOptions = {
  readonly batchDir?: string | undefined;
  readonly npmReceiptPath?: string | undefined;
  readonly ghcrReceiptPath?: string | undefined;
  readonly publicReceiptPath?: string | undefined;
  readonly summaryPath?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly changelogs?: ReleaseNotesChangelogSourceMap | undefined;
  readonly migration?: BreakingMigrationGuidanceInput | undefined;
  readonly breakingChanges?: boolean | undefined;
  readonly expectedBatchId?: string | undefined;
  readonly expectedGitCommitSha?: string | undefined;
  readonly expectedProductVersion?: string | undefined;
  readonly repository?: string | undefined;
  readonly githubApiBaseUrl?: string | undefined;
  readonly githubWebBaseUrl?: string | undefined;
  readonly githubToken?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly inspectOciArchiveContents?: VerifyOciArchiveContentsFn | undefined;
  readonly now?: (() => Date) | undefined;
  readonly stdout?: Pick<NodeJS.WritableStream, "write"> | undefined;
  readonly stderr?: Pick<NodeJS.WritableStream, "write"> | undefined;
};

export type CreateProductReleaseResult = {
  readonly batchDir: string;
  readonly summaryPath: string;
  readonly summary: ProductReleaseSummary;
  readonly releaseNotes: GenerateProductReleaseNotesResult;
};

type ValidatedNpmPackageEvidence = {
  readonly name: NpmCandidatePackageName;
  readonly version: string;
  readonly action: "published" | "reused";
  readonly tagUsed: string;
  readonly remoteLatestTag: string;
  readonly sha512Integrity: string;
  readonly sha256: string;
  readonly byteLength: number;
};

type ValidatedGhcrPlatformEvidence = {
  readonly platform: HubPlatform;
  readonly os: "linux";
  readonly architecture: "amd64" | "arm64";
  readonly imageId: string;
  readonly platformManifestDigest: string;
  readonly platformManifestByteLength: number;
};

type GitHubReleaseRecord = {
  readonly id: number;
  readonly tagName: string;
  readonly draft: boolean;
  readonly prerelease: boolean;
  readonly targetCommitish: string | undefined;
  readonly body: string | undefined;
  readonly htmlUrl: string | undefined;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isIsoTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return error.name === "TimeoutError" || error.name === "AbortError";
}

function sanitizeBaseUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl.trim());
  parsed.username = "";
  parsed.password = "";
  return parsed.toString().replace(/\/+$/u, "");
}

function preconditionMissing(
  message: string,
  details?: Readonly<Record<string, unknown>>,
  cause?: unknown,
): never {
  throw new CreateProductReleaseError(
    "RELEASE_PRECONDITION_MISSING",
    message,
    details,
    cause,
  );
}

function receiptMismatch(
  message: string,
  details?: Readonly<Record<string, unknown>>,
): never {
  throw new CreateProductReleaseError(
    "BATCH_RECEIPT_MISMATCH",
    message,
    details,
  );
}

async function readReceiptJsonObject(
  receiptPath: string,
  label: string,
): Promise<Record<string, unknown>> {
  let rawText: string;
  try {
    rawText = await readFile(receiptPath, "utf8");
  } catch (error) {
    preconditionMissing(
      `Missing or unreadable ${label} at '${receiptPath}'.`,
      { receiptPath, label },
      error,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (error) {
    preconditionMissing(
      `Invalid JSON in ${label} '${receiptPath}': ${error instanceof Error ? error.message : String(error)}`,
      { receiptPath, label },
      error,
    );
  }

  if (!isRecord(parsed)) {
    preconditionMissing(`${label} '${receiptPath}' must be a JSON object.`, {
      receiptPath,
      label,
    });
  }
  return parsed;
}

function validateSharedReceiptEnvelope(options: {
  readonly parsed: Record<string, unknown>;
  readonly label: string;
  readonly receiptPath: string;
  readonly batch: VerifiedReleaseBatch["manifest"];
}): void {
  const { parsed, label, receiptPath, batch } = options;
  if (parsed.schemaVersion !== 1) {
    preconditionMissing(
      `Unsupported ${label} schemaVersion '${String(parsed.schemaVersion)}'; expected 1.`,
      { receiptPath, label, schemaVersion: parsed.schemaVersion ?? null },
    );
  }
  if (parsed.batchId !== batch.batchId) {
    receiptMismatch(
      `Cross-batch mismatch between release-batch.json ('${batch.batchId}') and ${label} ('${String(parsed.batchId)}').`,
      {
        receiptPath,
        label,
        expectedBatchId: batch.batchId,
        actualBatchId: parsed.batchId ?? null,
      },
    );
  }
  if (parsed.gitCommitSha !== batch.gitCommitSha) {
    receiptMismatch(
      `Commit SHA mismatch between release-batch.json ('${batch.gitCommitSha}') and ${label} ('${String(parsed.gitCommitSha)}').`,
      {
        receiptPath,
        label,
        expectedGitCommitSha: batch.gitCommitSha,
        actualGitCommitSha: parsed.gitCommitSha ?? null,
      },
    );
  }
  if (parsed.productVersion !== batch.productVersion) {
    receiptMismatch(
      `Product version mismatch between release-batch.json ('${batch.productVersion}') and ${label} ('${String(parsed.productVersion)}').`,
      {
        receiptPath,
        label,
        expectedProductVersion: batch.productVersion,
        actualProductVersion: parsed.productVersion ?? null,
      },
    );
  }
}

async function verifyBatchPrecondition(options: {
  readonly batchDir: string;
  readonly expectedBatchId?: string | undefined;
  readonly expectedGitCommitSha?: string | undefined;
  readonly expectedProductVersion?: string | undefined;
  readonly inspectOciArchiveContents?: VerifyOciArchiveContentsFn | undefined;
}): Promise<VerifiedReleaseBatch> {
  try {
    return await verifyDownloadedReleaseBatch({
      batchDir: options.batchDir,
      expectedBatchId: options.expectedBatchId,
      expectedGitCommitSha: options.expectedGitCommitSha,
      expectedProductVersion: options.expectedProductVersion,
      expectedPlatformMode: "dual",
      allowZeroVersion: false,
      allowMissingNpmTarballs: true,
      allowMissingHubArchives: true,
      inspectOciArchiveContents: options.inspectOciArchiveContents,
    });
  } catch (error) {
    if (error instanceof ReleaseBatchError) {
      if (
        error.code === "BATCH_MISMATCH" ||
        error.code === "BATCH_COMMIT_MISMATCH" ||
        error.code === "BATCH_ARTIFACT_INTEGRITY_MISMATCH" ||
        (error.code === "BATCH_VERSION_MISMATCH" &&
          error.details?.productVersion !== "0.0.0")
      ) {
        throw new CreateProductReleaseError(
          "BATCH_RECEIPT_MISMATCH",
          error.message,
          error.details,
          error,
        );
      }
      throw new CreateProductReleaseError(
        "RELEASE_PRECONDITION_MISSING",
        error.message,
        error.details,
        error,
      );
    }
    throw error;
  }
}

async function readAndValidateNpmReceipt(options: {
  readonly receiptPath: string;
  readonly batch: VerifiedReleaseBatch;
}): Promise<{
  readonly verifiedAt: string;
  readonly validatedPackages: readonly ValidatedNpmPackageEvidence[];
}> {
  const { receiptPath, batch } = options;
  const manifest = batch.manifest;
  const label = "npm publication receipt";
  const parsed = await readReceiptJsonObject(receiptPath, label);

  if (parsed.status !== "verified") {
    preconditionMissing(
      `${label} '${receiptPath}' has status '${String(parsed.status)}'; expected 'verified'.`,
      { receiptPath, status: parsed.status ?? null },
    );
  }
  validateSharedReceiptEnvelope({
    parsed,
    label,
    receiptPath,
    batch: manifest,
  });
  if (!isIsoTimestamp(parsed.verifiedAt)) {
    preconditionMissing(
      `${label} '${receiptPath}' is missing a valid verifiedAt timestamp.`,
      { receiptPath },
    );
  }
  const receiptVerifiedAt = parsed.verifiedAt;
  if (!Array.isArray(parsed.packages)) {
    preconditionMissing(
      `${label} '${receiptPath}' must contain a packages array.`,
      {
        receiptPath,
      },
    );
  }

  const byName = new Map<string, Record<string, unknown>>();
  for (const [index, entry] of parsed.packages.entries()) {
    if (!isRecord(entry) || typeof entry.name !== "string") {
      preconditionMissing(
        `${label} '${receiptPath}' packages[${String(index)}] is malformed.`,
        { receiptPath, index },
      );
    }
    if (byName.has(entry.name)) {
      preconditionMissing(
        `${label} '${receiptPath}' contains duplicate package entry '${entry.name}'.`,
        { receiptPath, packageName: entry.name },
      );
    }
    byName.set(entry.name, entry);
  }
  if (byName.size !== NPM_PUBLISH_PACKAGE_ORDER.length) {
    preconditionMissing(
      `${label} '${receiptPath}' must verify exactly [${NPM_PUBLISH_PACKAGE_ORDER.join(", ")}].`,
      { receiptPath, observedPackages: [...byName.keys()] },
    );
  }

  const validatedPackages: ValidatedNpmPackageEvidence[] = [];
  for (const pkgName of NPM_PUBLISH_PACKAGE_ORDER) {
    const batchPkg = manifest.npmPackages.find((pkg) => pkg.name === pkgName);
    if (batchPkg === undefined) {
      preconditionMissing(
        `Release batch '${manifest.batchId}' is missing npm metadata for '${pkgName}'.`,
        { batchId: manifest.batchId, packageName: pkgName },
      );
    }
    const receiptPkg = byName.get(pkgName);
    if (receiptPkg === undefined) {
      preconditionMissing(
        `${label} '${receiptPath}' is missing entry for '${pkgName}'.`,
        { receiptPath, packageName: pkgName },
      );
    }
    if (receiptPkg.verified !== true) {
      preconditionMissing(
        `${label} reports '${pkgName}' is not verified (verified=${String(receiptPkg.verified)}).`,
        { receiptPath, packageName: pkgName },
      );
    }
    if (receiptPkg.action !== "published" && receiptPkg.action !== "reused") {
      preconditionMissing(
        `${label} entry for '${pkgName}' has invalid action '${String(receiptPkg.action)}'.`,
        { receiptPath, packageName: pkgName },
      );
    }
    if (
      !isNonEmptyString(receiptPkg.tagUsed) ||
      !isNonEmptyString(receiptPkg.remoteLatestTag)
    ) {
      preconditionMissing(
        `${label} entry for '${pkgName}' is missing tagUsed or remoteLatestTag.`,
        { receiptPath, packageName: pkgName },
      );
    }
    if (!isStrictReleaseSemver(receiptPkg.remoteLatestTag)) {
      preconditionMissing(
        `${label} entry for '${pkgName}' has non-SemVer remoteLatestTag '${receiptPkg.remoteLatestTag}'.`,
        {
          receiptPath,
          packageName: pkgName,
          remoteLatestTag: receiptPkg.remoteLatestTag,
        },
      );
    }
    if (
      compareStrictSemver(receiptPkg.remoteLatestTag, manifest.productVersion) <
      0
    ) {
      receiptMismatch(
        `${label} entry for '${pkgName}' has remoteLatestTag '${receiptPkg.remoteLatestTag}' below productVersion '${manifest.productVersion}'.`,
        {
          receiptPath,
          packageName: pkgName,
          productVersion: manifest.productVersion,
          remoteLatestTag: receiptPkg.remoteLatestTag,
        },
      );
    }
    if (!isIsoTimestamp(receiptPkg.verifiedAt)) {
      preconditionMissing(
        `${label} entry for '${pkgName}' is missing a valid verifiedAt timestamp.`,
        { receiptPath, packageName: pkgName },
      );
    }
    if (
      receiptPkg.version !== manifest.productVersion ||
      receiptPkg.integrity !== batchPkg.sha512Integrity ||
      receiptPkg.sha256 !== batchPkg.sha256 ||
      receiptPkg.byteLength !== batchPkg.byteLength
    ) {
      receiptMismatch(
        `${label} entry for '${pkgName}' does not match release-batch.json version or artifact digests.`,
        {
          receiptPath,
          packageName: pkgName,
          expectedVersion: manifest.productVersion,
          actualVersion: receiptPkg.version ?? null,
          expectedIntegrity: batchPkg.sha512Integrity,
          actualIntegrity: receiptPkg.integrity ?? null,
        },
      );
    }

    validatedPackages.push({
      name: pkgName,
      version: manifest.productVersion,
      action: receiptPkg.action,
      tagUsed: receiptPkg.tagUsed,
      remoteLatestTag: receiptPkg.remoteLatestTag,
      sha512Integrity: batchPkg.sha512Integrity,
      sha256: batchPkg.sha256,
      byteLength: batchPkg.byteLength,
    });
  }

  return {
    verifiedAt: receiptVerifiedAt,
    validatedPackages,
  };
}

async function readAndValidateGhcrReceipt(options: {
  readonly receiptPath: string;
  readonly batch: VerifiedReleaseBatch;
}): Promise<{
  readonly verifiedAt: string;
  readonly validatedPlatforms: readonly ValidatedGhcrPlatformEvidence[];
  readonly multiArchIndexDigest: string;
  readonly multiArchIndexByteLength: number;
  readonly remoteLatestDigest: string;
  readonly action: "published" | "reused";
}> {
  const { receiptPath, batch } = options;
  const manifest = batch.manifest;
  const label = "GHCR publication receipt";
  const parsed = await readReceiptJsonObject(receiptPath, label);

  if (parsed.status !== "verified") {
    preconditionMissing(
      `${label} '${receiptPath}' has status '${String(parsed.status)}'; expected 'verified'.`,
      { receiptPath, status: parsed.status ?? null },
    );
  }
  if (parsed.anonymousPullVerified !== true) {
    preconditionMissing(
      `${label} '${receiptPath}' has anonymousPullVerified=${String(parsed.anonymousPullVerified)}; public pull verification is required.`,
      {
        receiptPath,
        anonymousPullVerified: parsed.anonymousPullVerified ?? null,
      },
    );
  }
  if (parsed.action !== "published" && parsed.action !== "reused") {
    preconditionMissing(
      `${label} '${receiptPath}' has invalid action '${String(parsed.action)}'.`,
      { receiptPath, action: parsed.action ?? null },
    );
  }
  validateSharedReceiptEnvelope({
    parsed,
    label,
    receiptPath,
    batch: manifest,
  });
  if (!isIsoTimestamp(parsed.verifiedAt)) {
    preconditionMissing(
      `${label} '${receiptPath}' is missing a valid verifiedAt timestamp.`,
      { receiptPath },
    );
  }
  const ghcrVerifiedAt = parsed.verifiedAt;

  if (parsed.imageRepository !== manifest.hub.imageRepository) {
    receiptMismatch(
      `${label} imageRepository '${String(parsed.imageRepository)}' does not match batch '${manifest.hub.imageRepository}'.`,
      { receiptPath },
    );
  }
  const expectedIndexDigest = manifest.hub.multiArchIndexDigest;
  if (
    expectedIndexDigest === undefined ||
    parsed.multiArchIndexDigest !== expectedIndexDigest
  ) {
    receiptMismatch(
      `${label} multiArchIndexDigest '${String(parsed.multiArchIndexDigest)}' does not match release-batch.json '${String(expectedIndexDigest)}'.`,
      {
        receiptPath,
        expectedMultiArchIndexDigest: expectedIndexDigest ?? null,
        actualMultiArchIndexDigest: parsed.multiArchIndexDigest ?? null,
      },
    );
  }
  if (
    typeof parsed.multiArchIndexByteLength !== "number" ||
    !Number.isSafeInteger(parsed.multiArchIndexByteLength) ||
    parsed.multiArchIndexByteLength <= 0
  ) {
    preconditionMissing(
      `${label} '${receiptPath}' is missing valid multiArchIndexByteLength.`,
      { receiptPath },
    );
  }
  if (
    manifest.hub.multiArchIndexByteLength !== undefined &&
    parsed.multiArchIndexByteLength !== manifest.hub.multiArchIndexByteLength
  ) {
    receiptMismatch(
      `${label} multiArchIndexByteLength (${String(parsed.multiArchIndexByteLength)}) does not match batch (${String(manifest.hub.multiArchIndexByteLength)}).`,
      { receiptPath },
    );
  }
  if (
    typeof parsed.remoteLatestDigest !== "string" ||
    !SHA256_DIGEST_PATTERN.test(parsed.remoteLatestDigest)
  ) {
    preconditionMissing(
      `${label} '${receiptPath}' is missing valid remoteLatestDigest.`,
      { receiptPath },
    );
  }
  if (!Array.isArray(parsed.platforms)) {
    preconditionMissing(
      `${label} '${receiptPath}' must contain a platforms array.`,
      {
        receiptPath,
      },
    );
  }

  const byPlatform = new Map<string, Record<string, unknown>>();
  for (const [index, entry] of parsed.platforms.entries()) {
    if (!isRecord(entry) || typeof entry.platform !== "string") {
      preconditionMissing(
        `${label} '${receiptPath}' platforms[${String(index)}] is malformed.`,
        { receiptPath, index },
      );
    }
    if (byPlatform.has(entry.platform)) {
      preconditionMissing(
        `${label} '${receiptPath}' contains duplicate platform '${entry.platform}'.`,
        { receiptPath, platform: entry.platform },
      );
    }
    byPlatform.set(entry.platform, entry);
  }
  if (byPlatform.size !== 2) {
    preconditionMissing(
      `${label} '${receiptPath}' must verify exactly [linux/amd64, linux/arm64].`,
      { receiptPath, observedPlatforms: [...byPlatform.keys()] },
    );
  }

  const validatedPlatforms: ValidatedGhcrPlatformEvidence[] = [];
  for (const platformName of ["linux/amd64", "linux/arm64"] as const) {
    const batchPlatform = manifest.hub.platforms.find(
      (entry) => entry.platform === platformName,
    );
    if (batchPlatform === undefined) {
      preconditionMissing(
        `Release batch '${manifest.batchId}' is missing dual-platform entry '${platformName}'.`,
        { batchId: manifest.batchId, platform: platformName },
      );
    }
    const receiptPlatform = byPlatform.get(platformName);
    if (receiptPlatform === undefined) {
      preconditionMissing(
        `${label} '${receiptPath}' is missing platform '${platformName}'.`,
        { receiptPath, platform: platformName },
      );
    }
    const expectedArchitecture =
      platformName === "linux/arm64" ? "arm64" : "amd64";
    if (
      receiptPlatform.os !== "linux" ||
      receiptPlatform.architecture !== expectedArchitecture ||
      receiptPlatform.architecture !== batchPlatform.architecture ||
      receiptPlatform.platformManifestDigest !==
        batchPlatform.platformManifestDigest ||
      receiptPlatform.imageId !== batchPlatform.imageId ||
      receiptPlatform.platformManifestByteLength !==
        batchPlatform.platformManifestByteLength
    ) {
      receiptMismatch(
        `${label} platform '${platformName}' metadata or digests do not match release-batch.json.`,
        {
          receiptPath,
          platform: platformName,
          expectedOs: "linux",
          actualOs: receiptPlatform.os ?? null,
          expectedArchitecture,
          actualArchitecture: receiptPlatform.architecture ?? null,
          expectedManifestDigest: batchPlatform.platformManifestDigest,
          actualManifestDigest: receiptPlatform.platformManifestDigest ?? null,
          expectedImageId: batchPlatform.imageId,
          actualImageId: receiptPlatform.imageId ?? null,
        },
      );
    }

    validatedPlatforms.push({
      platform: platformName,
      os: batchPlatform.os,
      architecture: batchPlatform.architecture,
      imageId: batchPlatform.imageId,
      platformManifestDigest: batchPlatform.platformManifestDigest,
      platformManifestByteLength: batchPlatform.platformManifestByteLength,
    });
  }

  return {
    verifiedAt: ghcrVerifiedAt,
    validatedPlatforms,
    multiArchIndexDigest: expectedIndexDigest,
    multiArchIndexByteLength: parsed.multiArchIndexByteLength,
    remoteLatestDigest: parsed.remoteLatestDigest,
    action: parsed.action,
  };
}

async function readAndValidatePublicVerificationReceipt(options: {
  readonly receiptPath: string;
  readonly batch: VerifiedReleaseBatch;
}): Promise<{ readonly verifiedAt: string }> {
  const { receiptPath, batch } = options;
  const manifest = batch.manifest;
  const label = "public verification receipt";
  const parsed = await readReceiptJsonObject(receiptPath, label);

  if (parsed.platformMode !== "dual") {
    if (parsed.schemaVersion !== 1) {
      preconditionMissing(
        `Unsupported ${label} schemaVersion '${String(parsed.schemaVersion)}'; expected 1.`,
        { receiptPath },
      );
    }
    preconditionMissing(
      `${label} '${receiptPath}' has platformMode='${String(parsed.platformMode)}'; expected 'dual'.`,
      { receiptPath, platformMode: parsed.platformMode ?? null },
    );
  }
  validateSharedReceiptEnvelope({
    parsed,
    label,
    receiptPath,
    batch: manifest,
  });
  if (!isIsoTimestamp(parsed.verifiedAt)) {
    preconditionMissing(
      `${label} '${receiptPath}' is missing a valid verifiedAt timestamp.`,
      { receiptPath },
    );
  }
  const publicVerifiedAt = parsed.verifiedAt;
  if (parsed.composeSha256 !== manifest.compose.sha256) {
    receiptMismatch(
      `${label} composeSha256 '${String(parsed.composeSha256)}' does not match release-batch.json '${manifest.compose.sha256}'.`,
      {
        receiptPath,
        expectedComposeSha256: manifest.compose.sha256,
        actualComposeSha256: parsed.composeSha256 ?? null,
      },
    );
  }

  if (!Array.isArray(parsed.npmPackages)) {
    preconditionMissing(
      `${label} '${receiptPath}' must contain an npmPackages array.`,
      { receiptPath },
    );
  }
  const npmByName = new Map<string, Record<string, unknown>>();
  for (const [index, entry] of parsed.npmPackages.entries()) {
    if (!isRecord(entry) || typeof entry.name !== "string") {
      preconditionMissing(
        `${label} '${receiptPath}' npmPackages[${String(index)}] is malformed.`,
        { receiptPath, index },
      );
    }
    if (npmByName.has(entry.name)) {
      preconditionMissing(
        `${label} '${receiptPath}' contains duplicate npmPackages entry '${entry.name}'.`,
        { receiptPath, packageName: entry.name },
      );
    }
    npmByName.set(entry.name, entry);
  }
  if (npmByName.size !== NPM_PUBLISH_PACKAGE_ORDER.length) {
    preconditionMissing(
      `${label} '${receiptPath}' must verify exactly [${NPM_PUBLISH_PACKAGE_ORDER.join(", ")}].`,
      { receiptPath, observedPackages: [...npmByName.keys()] },
    );
  }
  for (const pkgName of NPM_PUBLISH_PACKAGE_ORDER) {
    const batchPkg = manifest.npmPackages.find(
      (entry) => entry.name === pkgName,
    )!;
    const pubPkg = npmByName.get(pkgName);
    if (pubPkg === undefined) {
      preconditionMissing(
        `${label} '${receiptPath}' is missing verified npm package '${pkgName}'.`,
        { receiptPath, packageName: pkgName },
      );
    }
    if (
      pubPkg.version !== manifest.productVersion ||
      pubPkg.installedVersion !== manifest.productVersion ||
      pubPkg.expectedIntegrity !== batchPkg.sha512Integrity ||
      pubPkg.remoteIntegrity !== batchPkg.sha512Integrity ||
      pubPkg.downloadedIntegrity !== batchPkg.sha512Integrity ||
      pubPkg.downloadedSha256 !== batchPkg.sha256 ||
      pubPkg.byteLength !== batchPkg.byteLength
    ) {
      receiptMismatch(
        `${label} npm verification record for '${pkgName}' does not match release-batch.json version or integrity digests.`,
        {
          receiptPath,
          packageName: pkgName,
          expectedIntegrity: batchPkg.sha512Integrity,
          expectedIntegrityField: pubPkg.expectedIntegrity ?? null,
          remoteIntegrityField: pubPkg.remoteIntegrity ?? null,
          downloadedIntegrityField: pubPkg.downloadedIntegrity ?? null,
        },
      );
    }
    if (
      !isNonEmptyString(pubPkg.latestDistTag) ||
      !isStrictReleaseSemver(pubPkg.latestDistTag)
    ) {
      preconditionMissing(
        `${label} npm package '${pkgName}' is missing strict SemVer latestDistTag ('${String(pubPkg.latestDistTag)}').`,
        { receiptPath, packageName: pkgName },
      );
    }
    if (
      compareStrictSemver(pubPkg.latestDistTag, manifest.productVersion) < 0
    ) {
      receiptMismatch(
        `${label} npm package '${pkgName}' latestDistTag '${pubPkg.latestDistTag}' regressed below productVersion '${manifest.productVersion}'.`,
        {
          receiptPath,
          packageName: pkgName,
          productVersion: manifest.productVersion,
          latestDistTag: pubPkg.latestDistTag,
        },
      );
    }
  }

  if (
    parsed.ociRepository !== undefined &&
    parsed.ociRepository !== "boringparts/star-hub"
  ) {
    receiptMismatch(
      `${label} ociRepository '${typeof parsed.ociRepository === "string" ? parsed.ociRepository : JSON.stringify(parsed.ociRepository)}' must be 'boringparts/star-hub'.`,
      { receiptPath, ociRepository: parsed.ociRepository },
    );
  }
  if (!isRecord(parsed.oci) || !Array.isArray(parsed.oci.platforms)) {
    preconditionMissing(
      `${label} '${receiptPath}' is missing valid oci.platforms metadata.`,
      { receiptPath },
    );
  }
  if (parsed.oci.repository !== "boringparts/star-hub") {
    receiptMismatch(
      `${label} oci.repository '${String(parsed.oci.repository)}' must be 'boringparts/star-hub'.`,
      { receiptPath, ociRepository: parsed.oci.repository ?? null },
    );
  }
  if (
    !isNonEmptyString(parsed.oci.latestMatchedVersion) ||
    !isStrictReleaseSemver(parsed.oci.latestMatchedVersion)
  ) {
    preconditionMissing(
      `${label} '${receiptPath}' oci.latestMatchedVersion must be strict SemVer, got '${String(parsed.oci.latestMatchedVersion)}'.`,
      { receiptPath },
    );
  }
  if (
    compareStrictSemver(
      parsed.oci.latestMatchedVersion,
      manifest.productVersion,
    ) < 0
  ) {
    receiptMismatch(
      `${label} oci.latestMatchedVersion '${parsed.oci.latestMatchedVersion}' regressed below productVersion '${manifest.productVersion}'.`,
      {
        receiptPath,
        productVersion: manifest.productVersion,
        latestMatchedVersion: parsed.oci.latestMatchedVersion,
      },
    );
  }
  if (parsed.oci.indexDigest !== manifest.hub.multiArchIndexDigest) {
    receiptMismatch(
      `${label} oci.indexDigest '${String(parsed.oci.indexDigest)}' does not match release-batch.json '${String(manifest.hub.multiArchIndexDigest)}'.`,
      {
        receiptPath,
        expectedIndexDigest: manifest.hub.multiArchIndexDigest ?? null,
        actualIndexDigest: parsed.oci.indexDigest ?? null,
      },
    );
  }
  const ociByPlatform = new Map<string, Record<string, unknown>>();
  for (const [index, entry] of parsed.oci.platforms.entries()) {
    if (!isRecord(entry) || typeof entry.platform !== "string") {
      preconditionMissing(
        `${label} '${receiptPath}' oci.platforms[${String(index)}] is malformed.`,
        { receiptPath, index },
      );
    }
    if (ociByPlatform.has(entry.platform)) {
      preconditionMissing(
        `${label} '${receiptPath}' contains duplicate oci.platforms entry '${entry.platform}'.`,
        { receiptPath, platform: entry.platform },
      );
    }
    ociByPlatform.set(entry.platform, entry);
  }
  if (ociByPlatform.size !== 2) {
    preconditionMissing(
      `${label} '${receiptPath}' must verify exactly [linux/amd64, linux/arm64].`,
      { receiptPath, observedPlatforms: [...ociByPlatform.keys()] },
    );
  }
  for (const platformName of ["linux/amd64", "linux/arm64"] as const) {
    const batchPlatform = manifest.hub.platforms.find(
      (entry) => entry.platform === platformName,
    )!;
    const pubPlatform = ociByPlatform.get(platformName);
    if (pubPlatform === undefined) {
      preconditionMissing(
        `${label} '${receiptPath}' is missing verified OCI platform '${platformName}'.`,
        { receiptPath, platform: platformName },
      );
    }
    if (
      pubPlatform.platformManifestDigest !==
        batchPlatform.platformManifestDigest ||
      pubPlatform.imageId !== batchPlatform.imageId ||
      pubPlatform.pulledImageId !== batchPlatform.imageId
    ) {
      receiptMismatch(
        `${label} OCI platform '${platformName}' digests or pulledImageId do not match release-batch.json.`,
        {
          receiptPath,
          platform: platformName,
          expectedManifestDigest: batchPlatform.platformManifestDigest,
          actualManifestDigest: pubPlatform.platformManifestDigest ?? null,
          expectedImageId: batchPlatform.imageId,
          actualImageId: pubPlatform.imageId ?? null,
          actualPulledImageId: pubPlatform.pulledImageId ?? null,
        },
      );
    }
  }

  if (!isRecord(parsed.acceptance)) {
    preconditionMissing(
      `${label} '${receiptPath}' is missing acceptance section.`,
      { receiptPath },
    );
  }
  if (parsed.acceptance.sourceKind !== "verified-public") {
    preconditionMissing(
      `${label} acceptance.sourceKind must be 'verified-public', got '${String(parsed.acceptance.sourceKind)}'.`,
      { receiptPath, sourceKind: parsed.acceptance.sourceKind ?? null },
    );
  }
  if (parsed.acceptance.platformMode !== "dual") {
    preconditionMissing(
      `${label} acceptance.platformMode must be 'dual', got '${String(parsed.acceptance.platformMode)}'.`,
      { receiptPath, platformMode: parsed.acceptance.platformMode ?? null },
    );
  }
  if (parsed.acceptance.productVersion !== manifest.productVersion) {
    receiptMismatch(
      `${label} acceptance.productVersion '${String(parsed.acceptance.productVersion)}' does not match release-batch.json '${manifest.productVersion}'.`,
      { receiptPath },
    );
  }

  const amd64Batch = manifest.hub.platforms.find(
    (entry) => entry.platform === "linux/amd64",
  )!;
  const arm64Batch = manifest.hub.platforms.find(
    (entry) => entry.platform === "linux/arm64",
  )!;
  const hubAImageId = parsed.acceptance.hubAImageId;
  const hubBImageId = parsed.acceptance.hubBImageId;
  if (
    typeof hubAImageId !== "string" ||
    typeof hubBImageId !== "string" ||
    !SHA256_DIGEST_PATTERN.test(hubAImageId) ||
    !SHA256_DIGEST_PATTERN.test(hubBImageId)
  ) {
    preconditionMissing(
      `${label} '${receiptPath}' acceptance must record valid hubAImageId and hubBImageId.`,
      { receiptPath },
    );
  }
  if (
    hubAImageId === hubBImageId ||
    hubAImageId !== amd64Batch.imageId ||
    hubBImageId !== arm64Batch.imageId
  ) {
    receiptMismatch(
      `${label} acceptance hubAImageId/hubBImageId do not match the two distinct dual-arch platform imageIds in release-batch.json.`,
      {
        receiptPath,
        expectedHubAImageId: amd64Batch.imageId,
        actualHubAImageId: hubAImageId,
        expectedHubBImageId: arm64Batch.imageId,
        actualHubBImageId: hubBImageId,
      },
    );
  }

  return { verifiedAt: publicVerifiedAt };
}

function parseRepositorySlug(repository: string): {
  readonly repository: string;
  readonly owner: string;
  readonly repo: string;
} {
  const match = REPOSITORY_PATTERN.exec(repository.trim());
  if (match === null) {
    preconditionMissing(
      `Invalid GitHub repository '${repository}'; expected '<owner>/<repo>'.`,
      { repository },
    );
  }
  return {
    repository: `${match[1]!}/${match[2]!}`,
    owner: match[1]!,
    repo: match[2]!,
  };
}

function parseNextGitHubLink(
  linkHeader: string | null,
  currentUrl: string,
): string | undefined {
  if (linkHeader === null || linkHeader.trim().length === 0) {
    return undefined;
  }
  const currentOrigin = new URL(currentUrl).origin;
  const pattern = /<([^>]+)>\s*;([^,]*)/gu;
  for (const match of linkHeader.matchAll(pattern)) {
    const href = match[1]?.trim();
    const attrs = match[2] ?? "";
    if (href === undefined || href.length === 0) {
      continue;
    }
    const relMatch = /;\s*rel\s*=\s*(?:"([^"]*)"|([^;\s,]+))/iu.exec(
      `;${attrs}`,
    );
    const relTokens = (relMatch?.[1] ?? relMatch?.[2] ?? "")
      .trim()
      .toLowerCase()
      .split(/\s+/u);
    if (!relTokens.includes("next")) {
      continue;
    }
    const resolved = new URL(href, currentUrl);
    if (resolved.origin !== currentOrigin) {
      throw new CreateProductReleaseError(
        "GITHUB_QUERY_UNCERTAIN",
        `Refusing cross-origin GitHub pagination Link header '${resolved.toString()}' from '${currentOrigin}'.`,
      );
    }
    return resolved.toString();
  }
  return undefined;
}

async function fetchGitHubJson(options: {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly token: string;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;
  readonly body?: unknown;
  readonly phase: "query" | "write";
  readonly operation: string;
}): Promise<{
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly json: unknown;
}> {
  const { url, method, token, timeoutMs, fetchImpl, body, phase, operation } =
    options;
  const errorCode: CreateProductReleaseErrorCode =
    phase === "query" ? "GITHUB_QUERY_UNCERTAIN" : "GITHUB_WRITE_FAILED";

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "star-release-automation",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const detail = isTimeoutError(error)
      ? `timed out after ${String(timeoutMs)}ms`
      : error instanceof Error
        ? error.message
        : String(error);
    throw new CreateProductReleaseError(
      errorCode,
      `GitHub API request failed during ${operation}: ${detail}.`,
      { operation, url, phase },
      error,
    );
  }

  let text = "";
  try {
    text = await response.text();
  } catch (error) {
    throw new CreateProductReleaseError(
      errorCode,
      `Failed reading GitHub API response during ${operation}: ${error instanceof Error ? error.message : String(error)}`,
      { operation, url, statusCode: response.status, phase },
      error,
    );
  }

  let json: unknown;
  if (text.trim().length > 0) {
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      json = undefined;
    }
  }

  return {
    status: response.status,
    headers: response.headers,
    text,
    json,
  };
}

async function verifyGitHubCommitExists(options: {
  readonly apiBaseUrl: string;
  readonly owner: string;
  readonly repo: string;
  readonly gitCommitSha: string;
  readonly token: string;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;
}): Promise<void> {
  const url = `${options.apiBaseUrl}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/commits/${encodeURIComponent(options.gitCommitSha)}`;
  const res = await fetchGitHubJson({
    url,
    method: "GET",
    token: options.token,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
    phase: "query",
    operation: `GET commit ${options.gitCommitSha}`,
  });

  if (res.status === 404 || res.status === 422) {
    preconditionMissing(
      `Verified release commit '${options.gitCommitSha}' does not exist in GitHub repository '${options.owner}/${options.repo}' (HTTP ${String(res.status)}).`,
      {
        repository: `${options.owner}/${options.repo}`,
        gitCommitSha: options.gitCommitSha,
        statusCode: res.status,
      },
    );
  }
  if (
    res.status !== 200 ||
    !isRecord(res.json) ||
    res.json.sha !== options.gitCommitSha
  ) {
    throw new CreateProductReleaseError(
      "GITHUB_QUERY_UNCERTAIN",
      `Uncertain GitHub commit lookup for '${options.gitCommitSha}' (HTTP ${String(res.status)}).`,
      { statusCode: res.status, gitCommitSha: options.gitCommitSha },
    );
  }
}

async function inspectGitHubTagState(options: {
  readonly apiBaseUrl: string;
  readonly owner: string;
  readonly repo: string;
  readonly tagName: string;
  readonly expectedCommitSha: string;
  readonly token: string;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;
}): Promise<
  | { readonly exists: false }
  | { readonly exists: true; readonly resolvedCommitSha: string }
> {
  const {
    apiBaseUrl,
    owner,
    repo,
    tagName,
    expectedCommitSha,
    token,
    timeoutMs,
    fetchImpl,
  } = options;
  const expectedRef = `refs/tags/${tagName}`;
  const refUrl = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/tags/${encodeURIComponent(tagName)}`;
  const refRes = await fetchGitHubJson({
    url: refUrl,
    method: "GET",
    token,
    timeoutMs,
    fetchImpl,
    phase: "query",
    operation: `GET git ref ${expectedRef}`,
  });

  if (refRes.status === 404) {
    return { exists: false };
  }
  if (refRes.status !== 200) {
    throw new CreateProductReleaseError(
      "GITHUB_QUERY_UNCERTAIN",
      `Uncertain GitHub tag ref lookup for '${expectedRef}' (HTTP ${String(refRes.status)}).`,
      { tagName, statusCode: refRes.status },
    );
  }

  let refObj: Record<string, unknown> | undefined;
  if (Array.isArray(refRes.json)) {
    const found = refRes.json.find(
      (entry) => isRecord(entry) && entry.ref === expectedRef,
    );
    if (found === undefined) {
      return { exists: false };
    }
    refObj = isRecord(found) ? found : undefined;
  } else if (isRecord(refRes.json)) {
    if (
      typeof refRes.json.ref === "string" &&
      refRes.json.ref !== expectedRef
    ) {
      throw new CreateProductReleaseError(
        "GITHUB_QUERY_UNCERTAIN",
        `GitHub tag lookup for '${expectedRef}' returned unexpected ref '${refRes.json.ref}'.`,
        { tagName, returnedRef: refRes.json.ref },
      );
    }
    refObj = refRes.json;
  }

  if (
    refObj === undefined ||
    !isRecord(refObj.object) ||
    typeof refObj.object.type !== "string" ||
    typeof refObj.object.sha !== "string"
  ) {
    throw new CreateProductReleaseError(
      "GITHUB_QUERY_UNCERTAIN",
      `Malformed GitHub tag ref payload for '${expectedRef}'.`,
      { tagName },
    );
  }

  let currentType = refObj.object.type;
  let currentSha = refObj.object.sha.toLowerCase();
  const seenTagObjects = new Set<string>();

  for (let depth = 0; currentType === "tag"; depth += 1) {
    if (depth >= MAX_ANNOTATED_TAG_DEREF_DEPTH) {
      throw new CreateProductReleaseError(
        "GITHUB_QUERY_UNCERTAIN",
        `Annotated tag '${expectedRef}' exceeded maximum dereference depth (${String(MAX_ANNOTATED_TAG_DEREF_DEPTH)}).`,
        { tagName, currentSha },
      );
    }
    if (seenTagObjects.has(currentSha)) {
      throw new CreateProductReleaseError(
        "GITHUB_QUERY_UNCERTAIN",
        `Annotated tag '${expectedRef}' contains a cyclic tag object reference at '${currentSha}'.`,
        { tagName, currentSha },
      );
    }
    seenTagObjects.add(currentSha);

    const tagObjUrl = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/tags/${encodeURIComponent(currentSha)}`;
    const tagObjRes = await fetchGitHubJson({
      url: tagObjUrl,
      method: "GET",
      token,
      timeoutMs,
      fetchImpl,
      phase: "query",
      operation: `GET annotated tag object ${currentSha}`,
    });
    if (
      tagObjRes.status !== 200 ||
      !isRecord(tagObjRes.json) ||
      !isRecord(tagObjRes.json.object) ||
      typeof tagObjRes.json.object.type !== "string" ||
      typeof tagObjRes.json.object.sha !== "string"
    ) {
      throw new CreateProductReleaseError(
        "GITHUB_QUERY_UNCERTAIN",
        `Failed dereferencing annotated tag '${expectedRef}' object '${currentSha}' (HTTP ${String(tagObjRes.status)}).`,
        { tagName, tagObjectSha: currentSha, statusCode: tagObjRes.status },
      );
    }
    currentType = tagObjRes.json.object.type;
    currentSha = tagObjRes.json.object.sha.toLowerCase();
  }

  if (currentType !== "commit" || !GIT_SHA_PATTERN.test(currentSha)) {
    throw new CreateProductReleaseError(
      "GIT_TAG_COMMIT_CONFLICT",
      `Existing tag '${tagName}' points to non-commit target (${currentType}:${currentSha}) instead of commit '${expectedCommitSha}'.`,
      {
        tagName,
        expectedCommitSha,
        actualType: currentType,
        actualSha: currentSha,
      },
    );
  }

  if (currentSha !== expectedCommitSha) {
    throw new CreateProductReleaseError(
      "GIT_TAG_COMMIT_CONFLICT",
      `Existing tag '${tagName}' points to commit '${currentSha}', which conflicts with verified batch commit '${expectedCommitSha}'. Refusing to move or overwrite tag.`,
      {
        tagName,
        expectedCommitSha,
        actualCommitSha: currentSha,
      },
    );
  }

  return { exists: true, resolvedCommitSha: currentSha };
}

function parseGitHubReleaseRecord(raw: unknown): GitHubReleaseRecord {
  if (
    !isRecord(raw) ||
    typeof raw.id !== "number" ||
    !Number.isSafeInteger(raw.id) ||
    typeof raw.tag_name !== "string" ||
    typeof raw.draft !== "boolean" ||
    typeof raw.prerelease !== "boolean"
  ) {
    throw new CreateProductReleaseError(
      "GITHUB_QUERY_UNCERTAIN",
      "GitHub releases API returned a malformed release record.",
    );
  }
  return {
    id: raw.id,
    tagName: raw.tag_name,
    draft: raw.draft,
    prerelease: raw.prerelease,
    targetCommitish:
      typeof raw.target_commitish === "string"
        ? raw.target_commitish
        : undefined,
    body: typeof raw.body === "string" ? raw.body : undefined,
    htmlUrl: typeof raw.html_url === "string" ? raw.html_url : undefined,
  };
}

async function listAllGitHubReleases(options: {
  readonly apiBaseUrl: string;
  readonly owner: string;
  readonly repo: string;
  readonly tagName: string;
  readonly token: string;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;
}): Promise<readonly GitHubReleaseRecord[]> {
  const { apiBaseUrl, owner, repo, tagName, token, timeoutMs, fetchImpl } =
    options;
  const collected: GitHubReleaseRecord[] = [];
  const seenIds = new Set<number>();
  const visitedUrls = new Set<string>();

  let nextUrl: string | undefined =
    `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?per_page=100`;

  for (let page = 0; nextUrl !== undefined; page += 1) {
    if (page >= MAX_RELEASE_LIST_PAGES) {
      throw new CreateProductReleaseError(
        "GITHUB_QUERY_UNCERTAIN",
        `GitHub releases pagination exceeded ${String(MAX_RELEASE_LIST_PAGES)} pages.`,
      );
    }
    if (visitedUrls.has(nextUrl)) {
      throw new CreateProductReleaseError(
        "GITHUB_QUERY_UNCERTAIN",
        `GitHub releases pagination returned cyclic Link target '${nextUrl}'.`,
      );
    }
    visitedUrls.add(nextUrl);

    const res = await fetchGitHubJson({
      url: nextUrl,
      method: "GET",
      token,
      timeoutMs,
      fetchImpl,
      phase: "query",
      operation: `GET releases page ${String(page + 1)}`,
    });
    if (res.status !== 200 || !Array.isArray(res.json)) {
      throw new CreateProductReleaseError(
        "GITHUB_QUERY_UNCERTAIN",
        `Uncertain GitHub releases query at '${nextUrl}' (HTTP ${String(res.status)}).`,
        { statusCode: res.status, url: nextUrl },
      );
    }

    for (const item of res.json) {
      const release = parseGitHubReleaseRecord(item);
      if (!seenIds.has(release.id)) {
        seenIds.add(release.id);
        collected.push(release);
      }
    }

    nextUrl = parseNextGitHubLink(res.headers.get("link"), nextUrl);
  }

  // Also check `/releases/tags/{tagName}` directly when no matching entry appeared in `/releases`
  // (or to detect lookup faults cleanly); drafts only surface via `/releases`, which is already loaded.
  const hasTagInList = collected.some((release) => release.tagName === tagName);
  if (!hasTagInList) {
    const tagReleaseUrl = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/tags/${encodeURIComponent(tagName)}`;
    const tagRes = await fetchGitHubJson({
      url: tagReleaseUrl,
      method: "GET",
      token,
      timeoutMs,
      fetchImpl,
      phase: "query",
      operation: `GET release by tag ${tagName}`,
    });
    if (tagRes.status === 200) {
      const release = parseGitHubReleaseRecord(tagRes.json);
      if (!seenIds.has(release.id)) {
        seenIds.add(release.id);
        collected.push(release);
      }
    } else if (tagRes.status !== 404) {
      throw new CreateProductReleaseError(
        "GITHUB_QUERY_UNCERTAIN",
        `Uncertain GitHub release-by-tag lookup for '${tagName}' (HTTP ${String(tagRes.status)}).`,
        { tagName, statusCode: tagRes.status },
      );
    }
  }

  return collected;
}

function assertExistingReleaseConsistent(options: {
  readonly release: GitHubReleaseRecord;
  readonly tagName: string;
  readonly gitCommitSha: string;
  readonly composeSha256: string;
  readonly npmPackages: readonly ValidatedNpmPackageEvidence[];
  readonly multiArchIndexDigest: string;
  readonly platforms: readonly ValidatedGhcrPlatformEvidence[];
}): void {
  const {
    release,
    tagName,
    gitCommitSha,
    composeSha256,
    npmPackages,
    multiArchIndexDigest,
    platforms,
  } = options;

  if (release.draft) {
    throw new CreateProductReleaseError(
      "GITHUB_RELEASE_CONFLICT",
      `Existing GitHub Release for '${tagName}' (id=${String(release.id)}) is a draft. Refusing to overwrite or publish implicitly.`,
      { tagName, releaseId: release.id, draft: true },
    );
  }
  if (release.prerelease) {
    throw new CreateProductReleaseError(
      "GITHUB_RELEASE_CONFLICT",
      `Existing GitHub Release for '${tagName}' (id=${String(release.id)}) is marked prerelease. Refusing to overwrite.`,
      { tagName, releaseId: release.id, prerelease: true },
    );
  }
  if (
    release.targetCommitish !== undefined &&
    /^[0-9a-f]{40}$/iu.test(release.targetCommitish) &&
    release.targetCommitish.toLowerCase() !== gitCommitSha
  ) {
    throw new CreateProductReleaseError(
      "GITHUB_RELEASE_CONFLICT",
      `Existing GitHub Release for '${tagName}' targets commit '${release.targetCommitish}' instead of '${gitCommitSha}'. Refusing to overwrite.`,
      {
        tagName,
        releaseId: release.id,
        expectedCommitSha: gitCommitSha,
        actualCommitSha: release.targetCommitish,
      },
    );
  }

  const body = release.body ?? "";
  const requiredTokens: Array<{
    readonly label: string;
    readonly token: string;
  }> = [
    { label: "gitCommitSha", token: gitCommitSha },
    { label: "compose.sha256", token: composeSha256 },
    ...npmPackages.map((pkg) => ({
      label: `${pkg.name} sha512Integrity`,
      token: pkg.sha512Integrity,
    })),
    { label: "GHCR multiArchIndexDigest", token: multiArchIndexDigest },
    ...platforms.flatMap((platform) => [
      {
        label: `GHCR ${platform.platform} platformManifestDigest`,
        token: platform.platformManifestDigest,
      },
      {
        label: `GHCR ${platform.platform} imageId`,
        token: platform.imageId,
      },
    ]),
  ];

  const missingTokens = requiredTokens
    .filter((entry) => !body.includes(entry.token))
    .map((entry) => entry.label);

  if (missingTokens.length > 0) {
    throw new CreateProductReleaseError(
      "GITHUB_RELEASE_CONFLICT",
      `Existing GitHub Release for '${tagName}' (id=${String(release.id)}) conflicts with current batch provenance (missing: ${missingTokens.join(", ")}). Refusing to overwrite.`,
      {
        tagName,
        releaseId: release.id,
        missingTokens,
      },
    );
  }
}

/**
 * Validates all four cross-step release documents (`release-batch.json`,
 * `npm-publication-receipt.json`, `ghcr-publication-receipt.json`, and
 * `public-verification-receipt.json`), generates English release notes from the
 * verified commit's changelogs, idempotently creates or reuses the single
 * `v<version>` Git tag pinned to `gitCommitSha` and GitHub Release with `latest`
 * protection, and atomically writes `product-release-summary.json`.
 */
export async function createProductRelease(
  options: CreateProductReleaseOptions = {},
): Promise<CreateProductReleaseResult> {
  const env = options.env ?? process.env;
  const batchDir =
    options.batchDir !== undefined
      ? path.resolve(options.batchDir)
      : resolveReleaseBatchDir({ env });
  const npmReceiptPath = path.resolve(
    options.npmReceiptPath ??
      path.join(batchDir, NPM_PUBLICATION_RECEIPT_FILENAME),
  );
  const ghcrReceiptPath = path.resolve(
    options.ghcrReceiptPath ??
      path.join(batchDir, GHCR_PUBLICATION_RECEIPT_FILENAME),
  );
  const publicReceiptPath = path.resolve(
    options.publicReceiptPath ??
      path.join(batchDir, PUBLIC_VERIFICATION_RECEIPT_FILENAME),
  );
  const summaryPath = path.resolve(
    options.summaryPath ??
      path.join(batchDir, PRODUCT_RELEASE_SUMMARY_FILENAME),
  );
  const workspaceRoot = path.resolve(
    options.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
  );
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());

  // Remove any stale summary before running checks so failed runs never leave stale evidence.
  await rm(summaryPath, { force: true });

  // 1. Cross-step four-document consistency gate BEFORE any GitHub API call.
  const verifiedBatch = await verifyBatchPrecondition({
    batchDir,
    expectedBatchId: options.expectedBatchId,
    expectedGitCommitSha: options.expectedGitCommitSha,
    expectedProductVersion: options.expectedProductVersion,
    inspectOciArchiveContents: options.inspectOciArchiveContents,
  });

  const npmValidated = await readAndValidateNpmReceipt({
    receiptPath: npmReceiptPath,
    batch: verifiedBatch,
  });
  const ghcrValidated = await readAndValidateGhcrReceipt({
    receiptPath: ghcrReceiptPath,
    batch: verifiedBatch,
  });
  const publicReceipt = await readAndValidatePublicVerificationReceipt({
    receiptPath: publicReceiptPath,
    batch: verifiedBatch,
  });

  const rawRepo =
    options.repository?.trim() ||
    env.GITHUB_REPOSITORY?.trim() ||
    verifiedBatch.manifest.workflow.repository ||
    DEFAULT_GITHUB_REPOSITORY;
  const { repository, owner, repo } = parseRepositorySlug(rawRepo);

  // 2. Generate English release notes & enforce breaking-change migration guard before any writes.
  const releaseNotes = await generateProductReleaseNotes({
    batch: verifiedBatch.manifest,
    repository,
    workspaceRoot,
    changelogs: options.changelogs,
    migration: options.migration,
    breakingChanges: options.breakingChanges,
  });

  const token = options.githubToken?.trim() || env.GITHUB_TOKEN?.trim();
  if (token === undefined || token.length === 0) {
    preconditionMissing(
      "Missing GITHUB_TOKEN: set githubToken option or GITHUB_TOKEN environment variable before creating Git tag and GitHub Release.",
    );
  }

  const apiBaseUrl = sanitizeBaseUrl(
    options.githubApiBaseUrl ?? DEFAULT_GITHUB_API_BASE_URL,
  );
  const webBaseUrl = sanitizeBaseUrl(
    options.githubWebBaseUrl ?? DEFAULT_GITHUB_WEB_BASE_URL,
  );
  const gitCommitSha = verifiedBatch.manifest.gitCommitSha;
  const productVersion = verifiedBatch.manifest.productVersion;
  const tagName = `v${productVersion}`;

  // 3. Query GitHub state (commit existence, tag ref dereferencing, paginated releases).
  await verifyGitHubCommitExists({
    apiBaseUrl,
    owner,
    repo,
    gitCommitSha,
    token,
    timeoutMs,
    fetchImpl,
  });

  const tagState = await inspectGitHubTagState({
    apiBaseUrl,
    owner,
    repo,
    tagName,
    expectedCommitSha: gitCommitSha,
    token,
    timeoutMs,
    fetchImpl,
  });

  const allReleases = await listAllGitHubReleases({
    apiBaseUrl,
    owner,
    repo,
    tagName,
    token,
    timeoutMs,
    fetchImpl,
  });

  const matchingReleases = allReleases.filter(
    (release) => release.tagName === tagName,
  );
  if (matchingReleases.length > 1) {
    throw new CreateProductReleaseError(
      "GITHUB_RELEASE_CONFLICT",
      `Multiple GitHub Releases already exist for tag '${tagName}'. Refusing to modify ambiguous releases.`,
      { tagName, releaseIds: matchingReleases.map((entry) => entry.id) },
    );
  }
  const existingRelease = matchingReleases[0];

  if (!tagState.exists && existingRelease !== undefined) {
    throw new CreateProductReleaseError(
      "GITHUB_RELEASE_ORPHAN_CONFLICT",
      `Orphaned GitHub Release '${tagName}' (id=${String(existingRelease.id)}) exists while Git tag 'refs/tags/${tagName}' is missing (404). Refusing to overwrite or recreate tag automatically.`,
      { tagName, releaseId: existingRelease.id },
    );
  }

  // Compute `make_latest` strictly from published non-draft, non-prerelease `v<x.y.z>` releases.
  const publishedSemvers: string[] = [];
  for (const rel of allReleases) {
    if (rel.draft || rel.prerelease) {
      continue;
    }
    const tagMatch = RELEASE_TAG_SEMVER_PATTERN.exec(rel.tagName);
    if (tagMatch?.[1] !== undefined && isStrictReleaseSemver(tagMatch[1])) {
      publishedSemvers.push(tagMatch[1]);
    }
  }
  const highestPublishedSemver = findHighestPublishedSemver(publishedSemvers);
  const shouldMakeLatest =
    highestPublishedSemver === undefined ||
    compareStrictSemver(productVersion, highestPublishedSemver) >= 0;

  let tagAction: "created" | "reused";
  let releaseAction: "created" | "reused";
  let makeLatest: "true" | "false" | "unchanged";
  let finalRelease: GitHubReleaseRecord;

  if (tagState.exists && existingRelease !== undefined) {
    assertExistingReleaseConsistent({
      release: existingRelease,
      tagName,
      gitCommitSha,
      composeSha256: verifiedBatch.manifest.compose.sha256,
      npmPackages: npmValidated.validatedPackages,
      multiArchIndexDigest: ghcrValidated.multiArchIndexDigest,
      platforms: ghcrValidated.validatedPlatforms,
    });
    tagAction = "reused";
    releaseAction = "reused";
    makeLatest = "unchanged";
    finalRelease = existingRelease;
    options.stdout?.write(
      `Reusing existing Git tag '${tagName}' (${gitCommitSha}) and GitHub Release #${String(finalRelease.id)}.\n`,
    );
  } else {
    if (!tagState.exists) {
      const createRefUrl = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs`;
      const refWriteRes = await fetchGitHubJson({
        url: createRefUrl,
        method: "POST",
        token,
        timeoutMs,
        fetchImpl,
        body: {
          ref: `refs/tags/${tagName}`,
          sha: gitCommitSha,
        },
        phase: "write",
        operation: `POST git/refs refs/tags/${tagName}`,
      });
      if (
        (refWriteRes.status !== 201 && refWriteRes.status !== 200) ||
        !isRecord(refWriteRes.json) ||
        !isRecord(refWriteRes.json.object) ||
        typeof refWriteRes.json.object.sha !== "string" ||
        refWriteRes.json.object.sha.toLowerCase() !== gitCommitSha
      ) {
        throw new CreateProductReleaseError(
          "GITHUB_WRITE_FAILED",
          `Failed creating Git tag 'refs/tags/${tagName}' at '${gitCommitSha}' (HTTP ${String(refWriteRes.status)}): ${refWriteRes.text}`,
          { tagName, gitCommitSha, statusCode: refWriteRes.status },
        );
      }
      tagAction = "created";
      options.stdout?.write(
        `Created Git tag '${tagName}' pinned to verified commit '${gitCommitSha}'.\n`,
      );
    } else {
      tagAction = "reused";
      options.stdout?.write(
        `Reusing existing Git tag '${tagName}' pointing to verified commit '${gitCommitSha}'.\n`,
      );
    }

    const makeLatestValue: "true" | "false" = shouldMakeLatest
      ? "true"
      : "false";
    const createReleaseUrl = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases`;
    const releaseWriteRes = await fetchGitHubJson({
      url: createReleaseUrl,
      method: "POST",
      token,
      timeoutMs,
      fetchImpl,
      body: {
        tag_name: tagName,
        target_commitish: gitCommitSha,
        name: releaseNotes.title,
        body: releaseNotes.body,
        draft: false,
        prerelease: false,
        make_latest: makeLatestValue,
      },
      phase: "write",
      operation: `POST releases ${tagName}`,
    });

    if (releaseWriteRes.status !== 201 && releaseWriteRes.status !== 200) {
      throw new CreateProductReleaseError(
        "GITHUB_WRITE_FAILED",
        `Failed creating GitHub Release for '${tagName}' (HTTP ${String(releaseWriteRes.status)}): ${releaseWriteRes.text}`,
        { tagName, gitCommitSha, statusCode: releaseWriteRes.status },
      );
    }

    let createdRelease: GitHubReleaseRecord;
    try {
      createdRelease = parseGitHubReleaseRecord(releaseWriteRes.json);
    } catch (error) {
      throw new CreateProductReleaseError(
        "GITHUB_WRITE_FAILED",
        `GitHub Release creation for '${tagName}' returned malformed payload.`,
        { tagName },
        error,
      );
    }
    if (createdRelease.tagName !== tagName) {
      throw new CreateProductReleaseError(
        "GITHUB_WRITE_FAILED",
        `GitHub Release creation returned mismatched tag_name '${createdRelease.tagName}', expected '${tagName}'.`,
        { tagName, actualTagName: createdRelease.tagName },
      );
    }

    releaseAction = "created";
    makeLatest = makeLatestValue;
    finalRelease = createdRelease;
    options.stdout?.write(
      `Created GitHub Release #${String(finalRelease.id)} for '${tagName}' (make_latest=${makeLatest}).\n`,
    );
  }

  const tagUrl = `${webBaseUrl}/${repository}/releases/tag/${encodeURIComponent(tagName)}`;
  const releaseUrl = finalRelease.htmlUrl ?? tagUrl;
  const composeUrl = `https://raw.githubusercontent.com/${repository}/${tagName}/compose.yaml`;

  const summary: ProductReleaseSummary = {
    schemaVersion: PRODUCT_RELEASE_SUMMARY_SCHEMA_VERSION,
    createdAt: now().toISOString(),
    repository,
    gitCommitSha,
    productVersion,
    batchId: verifiedBatch.manifest.batchId,
    tagName,
    tagAction,
    releaseAction,
    makeLatest,
    releaseId: finalRelease.id,
    releaseUrl,
    tagUrl,
    publicLinks: {
      repositoryUrl: `${webBaseUrl}/${repository}`,
      releaseUrl,
      tagUrl,
      composeUrl,
      npmPackages: npmValidated.validatedPackages.map((pkg) => ({
        name: pkg.name,
        version: pkg.version,
        packageUrl: `https://www.npmjs.com/package/${pkg.name}/v/${pkg.version}`,
      })),
      ghcrImageUrl: `${webBaseUrl}/${repository}/pkgs/container/star-hub`,
      ghcrImageRef: `${verifiedBatch.manifest.hub.imageRepository}:${productVersion}`,
    },
    artifacts: {
      compose: {
        relativePath: verifiedBatch.manifest.compose.relativePath,
        sha256: verifiedBatch.manifest.compose.sha256,
        url: composeUrl,
      },
      npmPackages: npmValidated.validatedPackages,
      ghcr: {
        imageRepository: verifiedBatch.manifest.hub.imageRepository,
        version: productVersion,
        action: ghcrValidated.action,
        multiArchIndexDigest: ghcrValidated.multiArchIndexDigest,
        multiArchIndexByteLength: ghcrValidated.multiArchIndexByteLength,
        remoteLatestDigest: ghcrValidated.remoteLatestDigest,
        anonymousPullVerified: true,
        platforms: ghcrValidated.validatedPlatforms,
      },
    },
    verificationScope: {
      platformMode: "dual",
      verifiedAt: verifiedBatch.manifest.verification.verifiedAt!,
      npmPublicationVerifiedAt: npmValidated.verifiedAt,
      ghcrPublicationVerifiedAt: ghcrValidated.verifiedAt,
      publicVerificationVerifiedAt: publicReceipt.verifiedAt,
      conditionalLiveHarnessesExecuted:
        verifiedBatch.manifest.verification.conditionalLiveHarnessesExecuted,
    },
  };

  await writeJsonAtomic(summaryPath, summary);
  options.stdout?.write(
    `Wrote product release summary for ${tagName} (batch ${summary.batchId}) to ${summaryPath}.\n`,
  );

  return {
    batchDir: verifiedBatch.batchDir,
    summaryPath,
    summary,
    releaseNotes,
  };
}

type ParsedCliArgs =
  | {
      readonly ok: true;
      readonly batchDir?: string | undefined;
      readonly npmReceiptPath?: string | undefined;
      readonly ghcrReceiptPath?: string | undefined;
      readonly publicReceiptPath?: string | undefined;
      readonly summaryPath?: string | undefined;
      readonly workspaceRoot?: string | undefined;
      readonly expectedBatchId?: string | undefined;
      readonly expectedGitCommitSha?: string | undefined;
      readonly expectedProductVersion?: string | undefined;
      readonly repository?: string | undefined;
      readonly githubApiBaseUrl?: string | undefined;
      readonly migrationImpact?: string | undefined;
      readonly upgradeOrder?: string | undefined;
      readonly migrationSteps?: string | undefined;
      readonly json: boolean;
    }
  | { readonly ok: false; readonly message: string };

function parseCreateProductReleaseCliArgs(
  argv: readonly string[],
): ParsedCliArgs {
  const effectiveArgv = argv[0] === "--" ? argv.slice(1) : argv;
  let batchDir: string | undefined;
  let npmReceiptPath: string | undefined;
  let ghcrReceiptPath: string | undefined;
  let publicReceiptPath: string | undefined;
  let summaryPath: string | undefined;
  let workspaceRoot: string | undefined;
  let expectedBatchId: string | undefined;
  let expectedGitCommitSha: string | undefined;
  let expectedProductVersion: string | undefined;
  let repository: string | undefined;
  let githubApiBaseUrl: string | undefined;
  let migrationImpact: string | undefined;
  let upgradeOrder: string | undefined;
  let migrationSteps: string | undefined;
  let json = false;

  const valueFlags = new Set([
    "--batch-dir",
    "--npm-receipt",
    "--ghcr-receipt",
    "--public-receipt",
    "--summary-out",
    "--workspace-root",
    "--expected-batch-id",
    "--expected-commit-sha",
    "--expected-version",
    "--repository",
    "--github-api-url",
    "--migration-impact",
    "--upgrade-order",
    "--migration-steps",
  ]);

  for (let index = 0; index < effectiveArgv.length; index += 1) {
    const rawArg = effectiveArgv[index]!;
    if (rawArg === "--json") {
      json = true;
      continue;
    }

    const eqIndex = rawArg.indexOf("=");
    const flag = eqIndex > 0 ? rawArg.slice(0, eqIndex) : rawArg;
    if (!valueFlags.has(flag)) {
      return { ok: false, message: `Unknown argument: ${flag}` };
    }

    let value: string | undefined;
    if (eqIndex > 0) {
      value = rawArg.slice(eqIndex + 1);
    } else {
      value = effectiveArgv[index + 1];
      index += 1;
    }
    if (
      value === undefined ||
      value.trim().length === 0 ||
      (eqIndex < 0 && value.startsWith("-"))
    ) {
      return { ok: false, message: `Missing value for ${flag}.` };
    }

    switch (flag) {
      case "--batch-dir":
        batchDir = value;
        break;
      case "--npm-receipt":
        npmReceiptPath = value;
        break;
      case "--ghcr-receipt":
        ghcrReceiptPath = value;
        break;
      case "--public-receipt":
        publicReceiptPath = value;
        break;
      case "--summary-out":
        summaryPath = value;
        break;
      case "--workspace-root":
        workspaceRoot = value;
        break;
      case "--expected-batch-id":
        expectedBatchId = value;
        break;
      case "--expected-commit-sha":
        expectedGitCommitSha = value;
        break;
      case "--expected-version":
        expectedProductVersion = value;
        break;
      case "--repository":
        repository = value;
        break;
      case "--github-api-url":
        githubApiBaseUrl = value;
        break;
      case "--migration-impact":
        migrationImpact = value;
        break;
      case "--upgrade-order":
        upgradeOrder = value;
        break;
      case "--migration-steps":
        migrationSteps = value;
        break;
    }
  }

  return {
    ok: true,
    batchDir,
    npmReceiptPath,
    ghcrReceiptPath,
    publicReceiptPath,
    summaryPath,
    workspaceRoot,
    expectedBatchId,
    expectedGitCommitSha,
    expectedProductVersion,
    repository,
    githubApiBaseUrl,
    migrationImpact,
    upgradeOrder,
    migrationSteps,
    json,
  };
}

/**
 * CLI entry point for `release:github-release`. Writes status or JSON output to
 * the injected streams and returns a process exit code without calling `process.exit()`
 * or logging credentials.
 */
export async function runCreateProductReleaseCli(
  argv: readonly string[] = process.argv.slice(2),
  streams: {
    readonly stdout: Pick<NodeJS.WritableStream, "write">;
    readonly stderr: Pick<NodeJS.WritableStream, "write">;
  } = { stdout: process.stdout, stderr: process.stderr },
  overrides?: Partial<CreateProductReleaseOptions>,
): Promise<number> {
  const parsed = parseCreateProductReleaseCliArgs(argv);
  if (!parsed.ok) {
    streams.stderr.write(
      `${parsed.message}\nUsage: node --conditions=source scripts/release/create-product-release.ts [--batch-dir <dir>] [--npm-receipt <path>] [--ghcr-receipt <path>] [--public-receipt <path>] [--summary-out <path>] [--workspace-root <dir>] [--expected-batch-id <id>] [--expected-commit-sha <sha>] [--expected-version <version>] [--repository <owner/repo>] [--github-api-url <url>] [--migration-impact <text>] [--upgrade-order <text>] [--migration-steps <text>] [--json]\n`,
    );
    return 2;
  }

  const cliMigration =
    parsed.migrationImpact !== undefined ||
    parsed.upgradeOrder !== undefined ||
    parsed.migrationSteps !== undefined
      ? {
          ...(parsed.migrationImpact !== undefined
            ? { impact: parsed.migrationImpact }
            : {}),
          ...(parsed.upgradeOrder !== undefined
            ? { upgradeOrder: parsed.upgradeOrder }
            : {}),
          ...(parsed.migrationSteps !== undefined
            ? { migration: parsed.migrationSteps }
            : {}),
        }
      : undefined;

  try {
    const result = await createProductRelease({
      ...overrides,
      batchDir: parsed.batchDir ?? overrides?.batchDir,
      npmReceiptPath: parsed.npmReceiptPath ?? overrides?.npmReceiptPath,
      ghcrReceiptPath: parsed.ghcrReceiptPath ?? overrides?.ghcrReceiptPath,
      publicReceiptPath:
        parsed.publicReceiptPath ?? overrides?.publicReceiptPath,
      summaryPath: parsed.summaryPath ?? overrides?.summaryPath,
      workspaceRoot: parsed.workspaceRoot ?? overrides?.workspaceRoot,
      expectedBatchId: parsed.expectedBatchId ?? overrides?.expectedBatchId,
      expectedGitCommitSha:
        parsed.expectedGitCommitSha ?? overrides?.expectedGitCommitSha,
      expectedProductVersion:
        parsed.expectedProductVersion ?? overrides?.expectedProductVersion,
      repository: parsed.repository ?? overrides?.repository,
      githubApiBaseUrl: parsed.githubApiBaseUrl ?? overrides?.githubApiBaseUrl,
      migration: cliMigration ?? overrides?.migration,
      stdout: parsed.json ? undefined : streams.stdout,
      stderr: streams.stderr,
    });
    if (parsed.json) {
      streams.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    streams.stderr.write(`release:github-release failed: ${message}\n`);
    return 1;
  }
}

const mainFile = process.argv[1];
if (
  mainFile !== undefined &&
  pathToFileURL(path.resolve(mainFile)).href === import.meta.url
) {
  void runCreateProductReleaseCli().then((code) => {
    process.exitCode = code;
  });
}
