import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  buildMultiArchOciIndex,
  computeFileSha256,
  HUB_IMAGE_REPOSITORY,
  platformToExpectedArch,
  sha256Digest,
  type HubArch,
  type HubPlatform,
} from "@star/tooling-config/hub-candidates";
import {
  ReleaseBatchError,
  resolveReleaseBatchDir,
  verifyDownloadedReleaseBatch,
  writeJsonAtomic,
  type VerifiedReleaseBatch,
  type VerifiedReleaseBatchHubPlatform,
  type VerifyOciArchiveContentsFn,
} from "@star/tooling-config/release-batch";

import {
  compareStrictSemver,
  findHighestPublishedSemver,
  isStrictReleaseSemver,
} from "./npm-registry-client.ts";
import {
  DEFAULT_OCI_REGISTRY_BASE_URL,
  OCI_INDEX_MEDIA_TYPE,
  OCI_MANIFEST_MEDIA_TYPE,
  OciRegistryClient,
  OciRegistryError,
  type OciManifestQueryResult,
  type OciRegistryCredentials,
} from "./oci-registry-client.ts";
import {
  NPM_PUBLICATION_RECEIPT_FILENAME,
  NPM_PUBLISH_PACKAGE_ORDER,
} from "./publish-npm.ts";

const execFileAsync = promisify(execFile);

export const GHCR_PUBLICATION_RECEIPT_FILENAME =
  "ghcr-publication-receipt.json";
export const GHCR_PUBLICATION_RECEIPT_SCHEMA_VERSION = 1;
export const GHCR_PUBLISH_PLATFORM_ORDER: readonly [
  "linux/amd64",
  "linux/arm64",
] = ["linux/amd64", "linux/arm64"];

const DEFAULT_GITHUB_REPOSITORY = "boringparts/star";
const SHA256_DIGEST_PATTERN = /^sha256:([0-9a-f]{64})$/u;

export type PublishGhcrErrorCode =
  | "GHCR_PRECONDITION_FAILED"
  | "GHCR_QUERY_UNCERTAIN"
  | "GHCR_DIGEST_CONFLICT"
  | "CANDIDATE_ARTIFACT_MISSING"
  | "GHCR_PACKAGE_NOT_PUBLIC"
  | "GHCR_UPLOAD_FAILED"
  | "GHCR_POST_PUBLISH_VERIFICATION_FAILED";

export type GhcrPublicationPlatformReceipt = {
  readonly platform: HubPlatform;
  readonly os: "linux";
  readonly architecture: HubArch;
  readonly imageId: string;
  readonly platformManifestDigest: string;
  readonly platformManifestByteLength: number;
};

export type GhcrPublicationReceipt = {
  readonly schemaVersion: 1;
  readonly status: "verified";
  readonly batchId: string;
  readonly gitCommitSha: string;
  readonly productVersion: string;
  readonly imageRepository: typeof HUB_IMAGE_REPOSITORY;
  readonly registryBaseUrl: string;
  readonly action: "published" | "reused";
  readonly multiArchIndexDigest: string;
  readonly multiArchIndexByteLength: number;
  readonly platforms: readonly GhcrPublicationPlatformReceipt[];
  readonly latestTagUpdated: boolean;
  readonly remoteLatestDigest: string;
  readonly anonymousPullVerified: true;
  readonly verifiedAt: string;
};

export type PublishGhcrBatchOptions = {
  readonly batchDir?: string | undefined;
  readonly npmReceiptPath?: string | undefined;
  readonly receiptPath?: string | undefined;
  readonly expectedBatchId?: string | undefined;
  readonly expectedGitCommitSha?: string | undefined;
  readonly expectedProductVersion?: string | undefined;
  readonly registryBaseUrl?: string | undefined;
  readonly credentials?: OciRegistryCredentials | undefined;
  readonly runId?: string | undefined;
  readonly repository?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly uploadTimeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly inspectOciArchiveContents?: VerifyOciArchiveContentsFn | undefined;
  readonly now?: (() => Date) | undefined;
  readonly stdout?: Pick<NodeJS.WritableStream, "write"> | undefined;
  readonly stderr?: Pick<NodeJS.WritableStream, "write"> | undefined;
};

export type PublishGhcrBatchResult = {
  readonly batchDir: string;
  readonly npmReceiptPath: string;
  readonly receiptPath: string;
  readonly receipt: GhcrPublicationReceipt;
};

/**
 * Structured error thrown when GHCR publication preconditions, remote state
 * verification, digest immutability, artifact availability, or anonymous
 * public pull checks fail.
 */
export class PublishGhcrError extends Error {
  readonly code: PublishGhcrErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: PublishGhcrErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
    cause?: unknown,
  ) {
    super(`[${code}] ${message}`, cause === undefined ? undefined : { cause });
    this.name = "PublishGhcrError";
    this.code = code;
    this.details = details;
  }
}

type UnpackedPlatformOciArchive = {
  readonly candidate: VerifiedReleaseBatchHubPlatform;
  readonly manifestBytes: Buffer;
  readonly configFilePath: string;
  readonly configByteLength: number;
  readonly layers: readonly {
    readonly digest: string;
    readonly filePath: string;
    readonly byteLength: number;
  }[];
};

type RemoteTagAssessment =
  | { readonly state: "missing" }
  | { readonly state: "matching" };

type VerifiedBackportLatest = {
  readonly isLatestOrHigher: false;
  readonly highestPublishedSemver: string;
  readonly expectedHigherLatestDigest: string;
};

type LatestTagPlan =
  | {
      readonly isLatestOrHigher: true;
      readonly highestPublishedSemver: string | undefined;
      readonly needsLatestUpdate: boolean;
    }
  | VerifiedBackportLatest;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return (
    isRecord(error) &&
    typeof error.code === "string" &&
    (error.code === "ENOENT" ||
      error.code === "ENOTDIR" ||
      error.code === "EISDIR")
  );
}

function sanitizeRegistryBaseUrl(registryBaseUrl: string): string {
  const parsed = new URL(registryBaseUrl.trim());
  parsed.username = "";
  parsed.password = "";
  return parsed.toString().replace(/\/+$/u, "");
}

function parseImageRepository(imageRepository: string): {
  readonly defaultRegistryBaseUrl: string;
  readonly repositoryPath: string;
} {
  const firstSlash = imageRepository.indexOf("/");
  if (firstSlash <= 0 || firstSlash === imageRepository.length - 1) {
    throw new PublishGhcrError(
      "GHCR_PRECONDITION_FAILED",
      `Unsupported imageRepository '${imageRepository}' in release-batch.json.`,
      { imageRepository },
    );
  }
  const host = imageRepository.slice(0, firstSlash);
  const repositoryPath = imageRepository.slice(firstSlash + 1);
  return {
    defaultRegistryBaseUrl:
      host === "ghcr.io" ? DEFAULT_OCI_REGISTRY_BASE_URL : `https://${host}`,
    repositoryPath,
  };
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

function resolveGhcrCredentials(
  options: PublishGhcrBatchOptions,
  env: Readonly<Record<string, string | undefined>>,
): OciRegistryCredentials {
  if (options.credentials !== undefined) {
    const username = options.credentials.username.trim();
    const password = options.credentials.password.trim();
    if (username.length === 0 || password.length === 0) {
      throw new PublishGhcrError(
        "GHCR_PRECONDITION_FAILED",
        "Injected GHCR credentials must include non-empty username and password.",
      );
    }
    return { username, password };
  }

  const username = env.GITHUB_ACTOR?.trim();
  const password = env.GITHUB_TOKEN?.trim();
  if (
    username === undefined ||
    username.length === 0 ||
    password === undefined ||
    password.length === 0
  ) {
    throw new PublishGhcrError(
      "GHCR_PRECONDITION_FAILED",
      "Missing GHCR credentials: set GITHUB_ACTOR and GITHUB_TOKEN before publishing to GHCR.",
      {
        hasActor: username !== undefined && username.length > 0,
        hasToken: password !== undefined && password.length > 0,
      },
    );
  }
  return { username, password };
}

function preconditionFailed(
  message: string,
  details?: Readonly<Record<string, unknown>>,
  cause?: unknown,
): never {
  throw new PublishGhcrError(
    "GHCR_PRECONDITION_FAILED",
    message,
    details,
    cause,
  );
}

async function readAndVerifyNpmPublicationReceipt(options: {
  readonly npmReceiptPath: string;
  readonly verifiedBatch: VerifiedReleaseBatch;
}): Promise<void> {
  const { npmReceiptPath, verifiedBatch } = options;
  const manifest = verifiedBatch.manifest;

  let rawText: string;
  try {
    rawText = await readFile(npmReceiptPath, "utf8");
  } catch (error) {
    preconditionFailed(
      `Missing or unreadable npm publication receipt at '${npmReceiptPath}'. Both npm packages must be verified before publishing GHCR images.`,
      { npmReceiptPath, batchId: manifest.batchId },
      error,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (error) {
    preconditionFailed(
      `Invalid JSON in npm publication receipt '${npmReceiptPath}': ${error instanceof Error ? error.message : String(error)}`,
      { npmReceiptPath, batchId: manifest.batchId },
      error,
    );
  }

  if (!isRecord(parsed)) {
    preconditionFailed(
      `npm publication receipt '${npmReceiptPath}' must be a JSON object.`,
      { npmReceiptPath },
    );
  }
  if (parsed.schemaVersion !== 1) {
    preconditionFailed(
      `Unsupported npm publication receipt schemaVersion '${String(parsed.schemaVersion)}'; expected 1.`,
      { npmReceiptPath, schemaVersion: parsed.schemaVersion ?? null },
    );
  }
  if (parsed.status !== "verified") {
    preconditionFailed(
      `npm publication receipt '${npmReceiptPath}' has status '${String(parsed.status)}'; expected 'verified'.`,
      { npmReceiptPath, status: parsed.status ?? null },
    );
  }
  if (parsed.batchId !== manifest.batchId) {
    preconditionFailed(
      `Cross-batch mismatch between release-batch.json ('${manifest.batchId}') and npm publication receipt ('${String(parsed.batchId)}').`,
      {
        npmReceiptPath,
        expectedBatchId: manifest.batchId,
        actualBatchId: parsed.batchId ?? null,
      },
    );
  }
  if (parsed.gitCommitSha !== manifest.gitCommitSha) {
    preconditionFailed(
      `Commit SHA mismatch between release-batch.json ('${manifest.gitCommitSha}') and npm publication receipt ('${String(parsed.gitCommitSha)}').`,
      {
        npmReceiptPath,
        expectedGitCommitSha: manifest.gitCommitSha,
        actualGitCommitSha: parsed.gitCommitSha ?? null,
      },
    );
  }
  if (parsed.productVersion !== manifest.productVersion) {
    preconditionFailed(
      `Product version mismatch between release-batch.json ('${manifest.productVersion}') and npm publication receipt ('${String(parsed.productVersion)}').`,
      {
        npmReceiptPath,
        expectedProductVersion: manifest.productVersion,
        actualProductVersion: parsed.productVersion ?? null,
      },
    );
  }
  if (
    typeof parsed.verifiedAt !== "string" ||
    parsed.verifiedAt.trim().length === 0 ||
    Number.isNaN(Date.parse(parsed.verifiedAt))
  ) {
    preconditionFailed(
      `npm publication receipt '${npmReceiptPath}' is missing a valid verifiedAt timestamp.`,
      { npmReceiptPath },
    );
  }
  if (!Array.isArray(parsed.packages)) {
    preconditionFailed(
      `npm publication receipt '${npmReceiptPath}' must contain a packages array.`,
      { npmReceiptPath },
    );
  }

  const receiptPackagesByName = new Map<string, Record<string, unknown>>();
  for (const [index, entry] of parsed.packages.entries()) {
    if (!isRecord(entry) || typeof entry.name !== "string") {
      preconditionFailed(
        `npm publication receipt '${npmReceiptPath}' packages[${String(index)}] is malformed.`,
        { npmReceiptPath, index },
      );
    }
    if (receiptPackagesByName.has(entry.name)) {
      preconditionFailed(
        `npm publication receipt '${npmReceiptPath}' contains duplicate package entry '${entry.name}'.`,
        { npmReceiptPath, packageName: entry.name },
      );
    }
    receiptPackagesByName.set(entry.name, entry);
  }

  if (receiptPackagesByName.size !== NPM_PUBLISH_PACKAGE_ORDER.length) {
    preconditionFailed(
      `npm publication receipt '${npmReceiptPath}' must verify exactly [${NPM_PUBLISH_PACKAGE_ORDER.join(", ")}].`,
      {
        npmReceiptPath,
        observedPackages: [...receiptPackagesByName.keys()],
      },
    );
  }

  for (const pkgName of NPM_PUBLISH_PACKAGE_ORDER) {
    const batchPkg = manifest.npmPackages.find((pkg) => pkg.name === pkgName);
    if (batchPkg === undefined) {
      preconditionFailed(
        `Release batch '${manifest.batchId}' is missing npm package metadata for '${pkgName}'.`,
        { batchId: manifest.batchId, packageName: pkgName },
      );
    }

    const receiptPkg = receiptPackagesByName.get(pkgName);
    if (receiptPkg === undefined) {
      preconditionFailed(
        `npm publication receipt '${npmReceiptPath}' is missing verified entry for '${pkgName}'.`,
        { npmReceiptPath, packageName: pkgName },
      );
    }
    if (receiptPkg.verified !== true) {
      preconditionFailed(
        `npm publication receipt reports '${pkgName}' is not verified (verified=${String(receiptPkg.verified)}).`,
        { npmReceiptPath, packageName: pkgName },
      );
    }
    if (receiptPkg.action !== "published" && receiptPkg.action !== "reused") {
      preconditionFailed(
        `npm publication receipt for '${pkgName}' has invalid action '${String(receiptPkg.action)}'; expected 'published' or 'reused'.`,
        { npmReceiptPath, packageName: pkgName },
      );
    }
    if (
      receiptPkg.version !== manifest.productVersion ||
      receiptPkg.integrity !== batchPkg.sha512Integrity ||
      receiptPkg.sha256 !== batchPkg.sha256 ||
      receiptPkg.byteLength !== batchPkg.byteLength
    ) {
      preconditionFailed(
        `npm publication receipt entry for '${pkgName}' does not match release-batch.json version or artifact digests.`,
        {
          npmReceiptPath,
          packageName: pkgName,
          expectedVersion: manifest.productVersion,
          actualVersion: receiptPkg.version ?? null,
          expectedIntegrity: batchPkg.sha512Integrity,
          actualIntegrity: receiptPkg.integrity ?? null,
        },
      );
    }
    if (
      typeof receiptPkg.verifiedAt !== "string" ||
      receiptPkg.verifiedAt.trim().length === 0 ||
      Number.isNaN(Date.parse(receiptPkg.verifiedAt))
    ) {
      preconditionFailed(
        `npm publication receipt entry for '${pkgName}' is missing a valid verifiedAt timestamp.`,
        { npmReceiptPath, packageName: pkgName },
      );
    }
  }
}

function resolveDualPlatformBatchTargets(verifiedBatch: VerifiedReleaseBatch): {
  readonly amd64: VerifiedReleaseBatchHubPlatform;
  readonly arm64: VerifiedReleaseBatchHubPlatform;
  readonly multiArchIndexDigest: string;
  readonly multiArchIndexByteLength: number;
} {
  const amd64 = verifiedBatch.hubPlatforms.find(
    (entry) => entry.platform === "linux/amd64",
  );
  const arm64 = verifiedBatch.hubPlatforms.find(
    (entry) => entry.platform === "linux/arm64",
  );
  const declaredIndexDigest = verifiedBatch.manifest.hub.multiArchIndexDigest;
  if (
    amd64 === undefined ||
    arm64 === undefined ||
    declaredIndexDigest === undefined
  ) {
    preconditionFailed(
      `Release batch '${verifiedBatch.manifest.batchId}' must declare both linux/amd64 and linux/arm64 platforms plus multiArchIndexDigest.`,
      {
        batchId: verifiedBatch.manifest.batchId,
        platforms: verifiedBatch.hubPlatforms.map((entry) => entry.platform),
        multiArchIndexDigest: declaredIndexDigest ?? null,
      },
    );
  }

  const builtIndex = buildMultiArchOciIndex([amd64, arm64]);
  if (
    builtIndex.digest !== declaredIndexDigest ||
    (verifiedBatch.manifest.hub.multiArchIndexByteLength !== undefined &&
      builtIndex.byteLength !==
        verifiedBatch.manifest.hub.multiArchIndexByteLength)
  ) {
    throw new ReleaseBatchError(
      "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      `Batch multiArchIndexDigest mismatch for '${verifiedBatch.manifest.batchId}': declared ${declaredIndexDigest}, computed ${builtIndex.digest}.`,
    );
  }

  return {
    amd64,
    arm64,
    multiArchIndexDigest: declaredIndexDigest,
    multiArchIndexByteLength: builtIndex.byteLength,
  };
}

function toUncertainQueryError(
  operation: string,
  error: unknown,
): PublishGhcrError {
  if (error instanceof PublishGhcrError) {
    return error;
  }
  const detail = error instanceof Error ? error.message : String(error);
  const statusCode =
    error instanceof OciRegistryError ? error.statusCode : undefined;
  const registryCode =
    error instanceof OciRegistryError ? error.code : undefined;
  return new PublishGhcrError(
    "GHCR_QUERY_UNCERTAIN",
    `Uncertain GHCR registry query during ${operation}: ${detail}. Aborting without pushing or overwriting.`,
    {
      operation,
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(registryCode !== undefined ? { registryCode } : {}),
    },
    error,
  );
}

function toUploadError(operation: string, error: unknown): PublishGhcrError {
  if (error instanceof PublishGhcrError) {
    return error;
  }
  const detail = error instanceof Error ? error.message : String(error);
  const statusCode =
    error instanceof OciRegistryError ? error.statusCode : undefined;
  const registryCode =
    error instanceof OciRegistryError ? error.code : undefined;
  return new PublishGhcrError(
    "GHCR_UPLOAD_FAILED",
    `GHCR upload failed during ${operation}: ${detail}`,
    {
      operation,
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(registryCode !== undefined ? { registryCode } : {}),
    },
    error,
  );
}

async function queryAuthenticatedManifest(options: {
  readonly client: OciRegistryClient;
  readonly repository: string;
  readonly reference: string;
  readonly operation: string;
  readonly digestMismatchIsConflict: boolean;
}): Promise<OciManifestQueryResult> {
  try {
    return await options.client.getManifest({
      repository: options.repository,
      reference: options.reference,
    });
  } catch (error) {
    if (
      options.digestMismatchIsConflict &&
      error instanceof OciRegistryError &&
      error.code === "OCI_DIGEST_MISMATCH"
    ) {
      throw new PublishGhcrError(
        "GHCR_DIGEST_CONFLICT",
        `Remote GHCR manifest digest conflict during ${options.operation}: ${error.message}`,
        { reference: options.reference },
        error,
      );
    }
    throw toUncertainQueryError(options.operation, error);
  }
}

async function verifyRemoteTagMatchesBatch(options: {
  readonly authClient: OciRegistryClient;
  readonly repository: string;
  readonly productVersion: string;
  readonly expectedMultiArchIndexDigest: string;
  readonly expectedPlatforms: readonly [
    VerifiedReleaseBatchHubPlatform,
    VerifiedReleaseBatchHubPlatform,
  ];
}): Promise<RemoteTagAssessment> {
  const {
    authClient,
    repository,
    productVersion,
    expectedMultiArchIndexDigest,
    expectedPlatforms,
  } = options;

  const remoteTagQuery = await queryAuthenticatedManifest({
    client: authClient,
    repository,
    reference: productVersion,
    operation: `GET manifests/${productVersion}`,
    digestMismatchIsConflict: false,
  });

  if (!remoteTagQuery.exists) {
    return { state: "missing" };
  }

  const descriptors = Array.isArray(remoteTagQuery.payload.manifests)
    ? remoteTagQuery.payload.manifests
    : undefined;
  if (descriptors === undefined) {
    throw new PublishGhcrError(
      "GHCR_DIGEST_CONFLICT",
      `Remote GHCR tag '${repository}:${productVersion}' exists (${remoteTagQuery.digest}) but is not a multi-arch OCI image index (missing manifests array). Refusing to overwrite.`,
      {
        repository,
        productVersion,
        expectedIndexDigest: expectedMultiArchIndexDigest,
        actualDigest: remoteTagQuery.digest,
      },
    );
  }

  for (const expectedPlatform of expectedPlatforms) {
    const archInfo = platformToExpectedArch(expectedPlatform.platform);
    const descriptor = descriptors.find((entry) => {
      if (!isRecord(entry) || !isRecord(entry.platform)) {
        return false;
      }
      return (
        entry.platform.os === archInfo.os &&
        entry.platform.architecture === archInfo.architecture
      );
    });
    if (!isRecord(descriptor) || typeof descriptor.digest !== "string") {
      throw new PublishGhcrError(
        "GHCR_DIGEST_CONFLICT",
        `Remote GHCR index '${repository}:${productVersion}' (${remoteTagQuery.digest}) is missing platform '${expectedPlatform.platform}'. Refusing to overwrite.`,
        {
          repository,
          productVersion,
          missingPlatform: expectedPlatform.platform,
          expectedIndexDigest: expectedMultiArchIndexDigest,
          actualIndexDigest: remoteTagQuery.digest,
        },
      );
    }
    if (descriptor.digest !== expectedPlatform.platformManifestDigest) {
      throw new PublishGhcrError(
        "GHCR_DIGEST_CONFLICT",
        `Remote GHCR index '${repository}:${productVersion}' platform '${expectedPlatform.platform}' manifest digest conflict: expected ${expectedPlatform.platformManifestDigest}, observed ${descriptor.digest}. Refusing to overwrite.`,
        {
          repository,
          productVersion,
          platform: expectedPlatform.platform,
          expectedPlatformManifestDigest:
            expectedPlatform.platformManifestDigest,
          actualPlatformManifestDigest: descriptor.digest,
        },
      );
    }
  }

  if (remoteTagQuery.digest !== expectedMultiArchIndexDigest) {
    throw new PublishGhcrError(
      "GHCR_DIGEST_CONFLICT",
      `Remote GHCR index '${repository}:${productVersion}' digest conflict: batch expects ${expectedMultiArchIndexDigest}, remote holds ${remoteTagQuery.digest}. Refusing to overwrite.`,
      {
        repository,
        productVersion,
        expectedIndexDigest: expectedMultiArchIndexDigest,
        actualIndexDigest: remoteTagQuery.digest,
      },
    );
  }

  for (const expectedPlatform of expectedPlatforms) {
    const platformManifest = await queryAuthenticatedManifest({
      client: authClient,
      repository,
      reference: expectedPlatform.platformManifestDigest,
      operation: `GET platform manifest ${expectedPlatform.platformManifestDigest} (${expectedPlatform.platform})`,
      digestMismatchIsConflict: true,
    });
    if (!platformManifest.exists) {
      throw new PublishGhcrError(
        "GHCR_DIGEST_CONFLICT",
        `Remote GHCR tag '${repository}:${productVersion}' references missing platform manifest ${expectedPlatform.platformManifestDigest} (${expectedPlatform.platform}).`,
        {
          repository,
          productVersion,
          platform: expectedPlatform.platform,
          platformManifestDigest: expectedPlatform.platformManifestDigest,
        },
      );
    }
    if (platformManifest.digest !== expectedPlatform.platformManifestDigest) {
      throw new PublishGhcrError(
        "GHCR_DIGEST_CONFLICT",
        `Remote GHCR platform manifest digest conflict for '${expectedPlatform.platform}': expected ${expectedPlatform.platformManifestDigest}, observed ${platformManifest.digest}.`,
        {
          repository,
          productVersion,
          platform: expectedPlatform.platform,
          expectedPlatformManifestDigest:
            expectedPlatform.platformManifestDigest,
          actualPlatformManifestDigest: platformManifest.digest,
        },
      );
    }

    const configDesc = platformManifest.payload.config;
    const remoteConfigDigest = isRecord(configDesc)
      ? configDesc.digest
      : undefined;
    if (remoteConfigDigest !== expectedPlatform.imageId) {
      throw new PublishGhcrError(
        "GHCR_DIGEST_CONFLICT",
        `Remote GHCR platform manifest ${expectedPlatform.platformManifestDigest} (${expectedPlatform.platform}) config.digest (${String(remoteConfigDigest)}) does not match batch imageId (${expectedPlatform.imageId}).`,
        {
          repository,
          productVersion,
          platform: expectedPlatform.platform,
          expectedImageId: expectedPlatform.imageId,
          actualImageId: remoteConfigDigest ?? null,
        },
      );
    }

    let configBlob;
    try {
      configBlob = await authClient.getBlob({
        repository,
        digest: expectedPlatform.imageId,
        verifyDigest: true,
      });
    } catch (error) {
      if (
        error instanceof OciRegistryError &&
        error.code === "OCI_DIGEST_MISMATCH"
      ) {
        throw new PublishGhcrError(
          "GHCR_DIGEST_CONFLICT",
          `Remote GHCR config blob digest conflict for ${expectedPlatform.platform}: ${error.message}`,
          { platform: expectedPlatform.platform },
          error,
        );
      }
      throw toUncertainQueryError(
        `GET config blob ${expectedPlatform.imageId} (${expectedPlatform.platform})`,
        error,
      );
    }
    if (!configBlob.exists) {
      throw new PublishGhcrError(
        "GHCR_DIGEST_CONFLICT",
        `Remote GHCR tag '${repository}:${productVersion}' is missing config blob ${expectedPlatform.imageId} (${expectedPlatform.platform}).`,
        {
          repository,
          productVersion,
          platform: expectedPlatform.platform,
          imageId: expectedPlatform.imageId,
        },
      );
    }

    let parsedConfig: unknown;
    try {
      parsedConfig = JSON.parse(configBlob.bytes.toString("utf8")) as unknown;
    } catch {
      parsedConfig = undefined;
    }
    if (
      !isRecord(parsedConfig) ||
      parsedConfig.os !== expectedPlatform.os ||
      parsedConfig.architecture !== expectedPlatform.architecture
    ) {
      throw new PublishGhcrError(
        "GHCR_DIGEST_CONFLICT",
        `Remote GHCR config blob ${expectedPlatform.imageId} OS/architecture does not match '${expectedPlatform.platform}'.`,
        {
          repository,
          productVersion,
          platform: expectedPlatform.platform,
          imageId: expectedPlatform.imageId,
        },
      );
    }

    const layers = platformManifest.payload.layers;
    if (!Array.isArray(layers) || layers.length === 0) {
      throw new PublishGhcrError(
        "GHCR_DIGEST_CONFLICT",
        `Remote GHCR platform manifest ${expectedPlatform.platformManifestDigest} (${expectedPlatform.platform}) contains no layers.`,
        {
          repository,
          productVersion,
          platform: expectedPlatform.platform,
        },
      );
    }
    for (const [layerIdx, layer] of layers.entries()) {
      if (!isRecord(layer) || typeof layer.digest !== "string") {
        throw new PublishGhcrError(
          "GHCR_DIGEST_CONFLICT",
          `Remote GHCR platform manifest ${expectedPlatform.platformManifestDigest} has malformed layer[${String(layerIdx)}].`,
          {
            repository,
            productVersion,
            platform: expectedPlatform.platform,
          },
        );
      }
      let headResult;
      try {
        headResult = await authClient.headBlob({
          repository,
          digest: layer.digest,
        });
      } catch (error) {
        throw toUncertainQueryError(
          `HEAD layer blob ${layer.digest} (${expectedPlatform.platform})`,
          error,
        );
      }
      if (!headResult.exists) {
        throw new PublishGhcrError(
          "GHCR_DIGEST_CONFLICT",
          `Remote GHCR layer blob ${layer.digest} (${expectedPlatform.platform}) referenced by '${repository}:${productVersion}' does not exist.`,
          {
            repository,
            productVersion,
            platform: expectedPlatform.platform,
            layerDigest: layer.digest,
          },
        );
      }
    }
  }

  return { state: "matching" };
}

async function planLatestTagAction(options: {
  readonly authClient: OciRegistryClient;
  readonly repository: string;
  readonly productVersion: string;
  readonly expectedMultiArchIndexDigest: string;
}): Promise<LatestTagPlan> {
  const {
    authClient,
    repository,
    productVersion,
    expectedMultiArchIndexDigest,
  } = options;

  let tagList;
  try {
    tagList = await authClient.listTags({ repository });
  } catch (error) {
    throw toUncertainQueryError(`GET tags/list for ${repository}`, error);
  }

  const highestPublishedSemver = findHighestPublishedSemver(tagList.tags);
  const isLatestOrHigher =
    highestPublishedSemver === undefined ||
    compareStrictSemver(productVersion, highestPublishedSemver) >= 0;

  const latestQuery = await queryAuthenticatedManifest({
    client: authClient,
    repository,
    reference: "latest",
    operation: `GET manifests/latest for ${repository}`,
    digestMismatchIsConflict: false,
  });

  if (isLatestOrHigher) {
    const needsLatestUpdate =
      !latestQuery.exists ||
      latestQuery.digest !== expectedMultiArchIndexDigest;
    return {
      isLatestOrHigher: true,
      highestPublishedSemver,
      needsLatestUpdate,
    };
  }

  // Backport path: strictly higher SemVer already exists; `:latest` must remain pointing to a higher release.
  if (!latestQuery.exists) {
    throw new PublishGhcrError(
      "GHCR_POST_PUBLISH_VERIFICATION_FAILED",
      `Backport safety check failed: '${repository}:latest' is missing while higher version '${highestPublishedSemver}' exists.`,
      {
        repository,
        productVersion,
        highestPublishedSemver,
      },
    );
  }
  if (latestQuery.digest === expectedMultiArchIndexDigest) {
    throw new PublishGhcrError(
      "GHCR_POST_PUBLISH_VERIFICATION_FAILED",
      `Backport safety check failed: '${repository}:latest' already points to backport digest ${expectedMultiArchIndexDigest} instead of higher version '${highestPublishedSemver}'.`,
      {
        repository,
        productVersion,
        highestPublishedSemver,
        latestDigest: latestQuery.digest,
      },
    );
  }

  const higherTags = tagList.tags
    .filter(
      (tag) =>
        isStrictReleaseSemver(tag) &&
        compareStrictSemver(tag, productVersion) > 0,
    )
    .toSorted(compareStrictSemver)
    .toReversed();

  let matchedHigherTag = false;
  for (const higherTag of higherTags) {
    const higherManifest = await queryAuthenticatedManifest({
      client: authClient,
      repository,
      reference: higherTag,
      operation: `GET manifests/${higherTag} for backport latest validation`,
      digestMismatchIsConflict: false,
    });
    if (higherManifest.exists && higherManifest.digest === latestQuery.digest) {
      matchedHigherTag = true;
      break;
    }
  }

  if (!matchedHigherTag) {
    throw new PublishGhcrError(
      "GHCR_POST_PUBLISH_VERIFICATION_FAILED",
      `Backport safety check failed: '${repository}:latest' digest (${latestQuery.digest}) does not match any higher published version (${higherTags.join(", ")}).`,
      {
        repository,
        productVersion,
        highestPublishedSemver,
        latestDigest: latestQuery.digest,
      },
    );
  }

  return {
    isLatestOrHigher: false,
    highestPublishedSemver,
    expectedHigherLatestDigest: latestQuery.digest,
  };
}

async function unpackAndVerifyDualOciArchives(options: {
  readonly candidates: readonly [
    VerifiedReleaseBatchHubPlatform,
    VerifiedReleaseBatchHubPlatform,
  ];
  readonly stagingRoot: string;
}): Promise<readonly UnpackedPlatformOciArchive[]> {
  const missingPlatforms: Array<{
    readonly platform: HubPlatform;
    readonly archivePath: string;
    readonly reason: string;
  }> = [];

  for (const candidate of options.candidates) {
    if (!candidate.presentOnDisk) {
      missingPlatforms.push({
        platform: candidate.platform,
        archivePath: candidate.archivePath,
        reason: `archive missing on disk (ENOENT) at '${candidate.archivePath}'`,
      });
      continue;
    }

    let actualDigest: { readonly byteLength: number; readonly sha256: string };
    try {
      actualDigest = await computeFileSha256(candidate.archivePath);
    } catch (error) {
      if (isMissingFileError(error)) {
        missingPlatforms.push({
          platform: candidate.platform,
          archivePath: candidate.archivePath,
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      throw error;
    }

    if (
      actualDigest.byteLength !== candidate.archiveByteLength ||
      actualDigest.sha256 !== candidate.archiveSha256
    ) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `OCI archive integrity mismatch for '${candidate.platform}' at '${candidate.archivePath}': expected ${candidate.archiveSha256} (${String(candidate.archiveByteLength)} bytes), observed ${actualDigest.sha256} (${String(actualDigest.byteLength)} bytes).`,
      );
    }
  }

  if (missingPlatforms.length > 0) {
    const platformsList = missingPlatforms.map((item) => item.platform);
    const summary = missingPlatforms
      .map((item) => `${item.platform} (${item.reason})`)
      .join("; ");
    throw new PublishGhcrError(
      "CANDIDATE_ARTIFACT_MISSING",
      `Cannot push GHCR image because verified OCI archive(s) required for upload are missing for platform(s) [${platformsList.join(", ")}]: ${summary}.`,
      {
        missingPlatforms: platformsList,
        missingArchives: missingPlatforms,
      },
    );
  }

  const unpacked: UnpackedPlatformOciArchive[] = [];
  for (const candidate of options.candidates) {
    const extractDir = path.join(options.stagingRoot, candidate.architecture);
    await mkdir(extractDir, { recursive: true });
    try {
      await execFileAsync("tar", [
        "-xf",
        candidate.archivePath,
        "-C",
        extractDir,
      ]);
    } catch (error) {
      // Wait: if tar fails because archive disappeared right before unpack, classify cleanly.
      const existsAfterFailure = await stat(candidate.archivePath)
        .then(() => true)
        .catch(() => false);
      if (!existsAfterFailure) {
        throw new PublishGhcrError(
          "CANDIDATE_ARTIFACT_MISSING",
          `Verified OCI archive disappeared for platform '${candidate.platform}' at '${candidate.archivePath}'.`,
          {
            missingPlatforms: [candidate.platform],
            archivePath: candidate.archivePath,
          },
          error,
        );
      }
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Failed to unpack verified OCI archive '${candidate.archivePath}' for '${candidate.platform}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const manifestHex = parseSha256Hex(
      candidate.platformManifestDigest,
      `${candidate.platform} platformManifestDigest`,
    );
    const manifestPath = path.join(extractDir, "blobs", "sha256", manifestHex);
    let manifestBytes: Buffer;
    try {
      manifestBytes = await readFile(manifestPath);
    } catch (error) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Missing platform manifest blob '${candidate.platformManifestDigest}' inside '${candidate.archivePath}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const actualManifestDigest = sha256Digest(manifestBytes);
    if (
      actualManifestDigest !== candidate.platformManifestDigest ||
      manifestBytes.byteLength !== candidate.platformManifestByteLength
    ) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Platform manifest digest mismatch inside '${candidate.archivePath}': expected ${candidate.platformManifestDigest}, observed ${actualManifestDigest}.`,
      );
    }

    const manifestPayload = JSON.parse(
      manifestBytes.toString("utf8"),
    ) as unknown;
    if (
      !isRecord(manifestPayload) ||
      !isRecord(manifestPayload.config) ||
      manifestPayload.config.digest !== candidate.imageId ||
      typeof manifestPayload.config.size !== "number" ||
      !Number.isSafeInteger(manifestPayload.config.size) ||
      manifestPayload.config.size <= 0 ||
      !Array.isArray(manifestPayload.layers) ||
      manifestPayload.layers.length === 0
    ) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Malformed OCI manifest payload inside '${candidate.archivePath}' for '${candidate.platform}'.`,
      );
    }

    const configHex = parseSha256Hex(
      candidate.imageId,
      `${candidate.platform} imageId`,
    );
    const configFilePath = path.join(extractDir, "blobs", "sha256", configHex);
    const configBytes = await readFile(configFilePath);
    if (
      sha256Digest(configBytes) !== candidate.imageId ||
      configBytes.byteLength !== manifestPayload.config.size
    ) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Config blob integrity mismatch inside '${candidate.archivePath}' for '${candidate.platform}'.`,
      );
    }

    const layerSpecs: Array<{
      readonly digest: string;
      readonly filePath: string;
      readonly byteLength: number;
    }> = [];
    for (const [layerIdx, layer] of manifestPayload.layers.entries()) {
      if (
        !isRecord(layer) ||
        typeof layer.digest !== "string" ||
        typeof layer.size !== "number" ||
        !Number.isSafeInteger(layer.size) ||
        layer.size <= 0
      ) {
        throw new ReleaseBatchError(
          "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
          `Invalid layer[${String(layerIdx)}] descriptor inside '${candidate.archivePath}'.`,
        );
      }
      const layerHex = parseSha256Hex(
        layer.digest,
        `${candidate.platform} layer[${String(layerIdx)}]`,
      );
      const layerFilePath = path.join(extractDir, "blobs", "sha256", layerHex);
      const layerBytes = await readFile(layerFilePath);
      if (
        sha256Digest(layerBytes) !== layer.digest ||
        layerBytes.byteLength !== layer.size
      ) {
        throw new ReleaseBatchError(
          "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
          `Layer[${String(layerIdx)}] blob integrity mismatch inside '${candidate.archivePath}'.`,
        );
      }
      layerSpecs.push({
        digest: layer.digest,
        filePath: layerFilePath,
        byteLength: layer.size,
      });
    }

    unpacked.push({
      candidate,
      manifestBytes,
      configFilePath,
      configByteLength: manifestPayload.config.size,
      layers: layerSpecs,
    });
  }

  return unpacked;
}

async function uploadBlobWithResume(options: {
  readonly authClient: OciRegistryClient;
  readonly repository: string;
  readonly digest: string;
  readonly filePath: string;
  readonly expectedByteLength: number;
  readonly label: string;
}): Promise<{ readonly reused: boolean }> {
  let headRes;
  try {
    headRes = await options.authClient.headBlob({
      repository: options.repository,
      digest: options.digest,
    });
  } catch (error) {
    throw toUncertainQueryError(
      `HEAD blob ${options.digest} (${options.label})`,
      error,
    );
  }
  if (headRes.exists) {
    return { reused: true };
  }

  try {
    await options.authClient.uploadBlobFromFile({
      repository: options.repository,
      digest: options.digest,
      filePath: options.filePath,
      expectedByteLength: options.expectedByteLength,
      skipHeadCheck: true,
    });
  } catch (error) {
    throw toUploadError(
      `upload blob ${options.digest} (${options.label})`,
      error,
    );
  }
  return { reused: false };
}

async function pushDualPlatformArchives(options: {
  readonly authClient: OciRegistryClient;
  readonly repository: string;
  readonly productVersion: string;
  readonly unpackedArchives: readonly UnpackedPlatformOciArchive[];
  readonly indexBytes: Buffer;
  readonly expectedMultiArchIndexDigest: string;
  readonly stdout?: Pick<NodeJS.WritableStream, "write"> | undefined;
}): Promise<void> {
  const {
    authClient,
    repository,
    productVersion,
    unpackedArchives,
    indexBytes,
    expectedMultiArchIndexDigest,
    stdout,
  } = options;

  for (const unpacked of unpackedArchives) {
    const { candidate } = unpacked;
    let reusedBlobs = 0;
    let uploadedBlobs = 0;

    const configUpload = await uploadBlobWithResume({
      authClient,
      repository,
      digest: candidate.imageId,
      filePath: unpacked.configFilePath,
      expectedByteLength: unpacked.configByteLength,
      label: `${candidate.platform} config`,
    });
    if (configUpload.reused) {
      reusedBlobs += 1;
    } else {
      uploadedBlobs += 1;
    }

    for (const [layerIdx, layer] of unpacked.layers.entries()) {
      const layerUpload = await uploadBlobWithResume({
        authClient,
        repository,
        digest: layer.digest,
        filePath: layer.filePath,
        expectedByteLength: layer.byteLength,
        label: `${candidate.platform} layer[${String(layerIdx)}]`,
      });
      if (layerUpload.reused) {
        reusedBlobs += 1;
      } else {
        uploadedBlobs += 1;
      }
    }

    const existingManifest = await queryAuthenticatedManifest({
      client: authClient,
      repository,
      reference: candidate.platformManifestDigest,
      operation: `GET platform manifest ${candidate.platformManifestDigest} (${candidate.platform})`,
      digestMismatchIsConflict: true,
    });
    if (existingManifest.exists) {
      if (existingManifest.digest !== candidate.platformManifestDigest) {
        throw new PublishGhcrError(
          "GHCR_DIGEST_CONFLICT",
          `Existing platform manifest digest conflict for '${candidate.platform}': expected ${candidate.platformManifestDigest}, observed ${existingManifest.digest}.`,
          {
            platform: candidate.platform,
            expectedPlatformManifestDigest: candidate.platformManifestDigest,
            actualPlatformManifestDigest: existingManifest.digest,
          },
        );
      }
      stdout?.write(
        `Reused ${candidate.platform} manifest ${candidate.platformManifestDigest} (blobs: ${String(uploadedBlobs)} uploaded, ${String(reusedBlobs)} reused).\n`,
      );
    } else {
      try {
        await authClient.putManifest({
          repository,
          reference: candidate.platformManifestDigest,
          mediaType: OCI_MANIFEST_MEDIA_TYPE,
          manifestBytes: unpacked.manifestBytes,
          expectedDigest: candidate.platformManifestDigest,
        });
      } catch (error) {
        throw toUploadError(
          `PUT platform manifest ${candidate.platformManifestDigest} (${candidate.platform})`,
          error,
        );
      }
      stdout?.write(
        `Pushed ${candidate.platform} manifest ${candidate.platformManifestDigest} (blobs: ${String(uploadedBlobs)} uploaded, ${String(reusedBlobs)} reused).\n`,
      );
    }
  }

  try {
    await authClient.putManifest({
      repository,
      reference: productVersion,
      mediaType: OCI_INDEX_MEDIA_TYPE,
      manifestBytes: indexBytes,
      expectedDigest: expectedMultiArchIndexDigest,
    });
  } catch (error) {
    throw toUploadError(
      `PUT multi-arch index ${repository}:${productVersion}`,
      error,
    );
  }
  stdout?.write(
    `Published multi-arch OCI index ${repository}:${productVersion} (${expectedMultiArchIndexDigest}).\n`,
  );
}

function formatPackageNotPublicMessage(options: {
  readonly imageRepository: string;
  readonly repositoryPath: string;
  readonly productVersion: string;
  readonly expectedMultiArchIndexDigest: string;
  readonly batchId: string;
  readonly runId: string;
  readonly githubRepository: string;
  readonly statusCode: number | undefined;
}): string {
  const lines = [
    `GHCR image '${options.imageRepository}:${options.productVersion}' (${options.expectedMultiArchIndexDigest}) has been pushed from the verified release batch and matches all expected digests (progress preserved),`,
    `but anonymous unauthenticated pull was rejected with HTTP ${String(options.statusCode ?? 401)}.`,
    "",
    "Action required:",
    `1. In GitHub Package Settings for '${options.repositoryPath}' (repository ${options.githubRepository}), change package visibility to Public.`,
    `2. Return to workflow run ${options.runId} (batch ${options.batchId}) and click "Re-run failed jobs". No rebuild or image re-upload is required.`,
  ];
  return lines.join("\n");
}

async function verifyAnonymousGhcrVisibility(options: {
  readonly registryBaseUrl: string;
  readonly repositoryPath: string;
  readonly imageRepository: string;
  readonly productVersion: string;
  readonly expectedMultiArchIndexDigest: string;
  readonly amd64: VerifiedReleaseBatchHubPlatform;
  readonly arm64: VerifiedReleaseBatchHubPlatform;
  readonly latestPlan: LatestTagPlan;
  readonly batchId: string;
  readonly runId: string;
  readonly githubRepository: string;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}): Promise<string> {
  const anonClient = new OciRegistryClient({
    registryBaseUrl: options.registryBaseUrl,
    credentials: undefined,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
  });

  const expectedPlatforms = [
    {
      platform: options.amd64.platform,
      platformManifestDigest: options.amd64.platformManifestDigest,
      imageId: options.amd64.imageId,
    },
    {
      platform: options.arm64.platform,
      platformManifestDigest: options.arm64.platformManifestDigest,
      imageId: options.arm64.imageId,
    },
  ] as const;

  const toAnonymousError = (
    context: string,
    error: unknown,
  ): PublishGhcrError => {
    if (error instanceof PublishGhcrError) {
      return error;
    }
    if (error instanceof OciRegistryError) {
      if (error.category === "auth_rejected") {
        return new PublishGhcrError(
          "GHCR_PACKAGE_NOT_PUBLIC",
          formatPackageNotPublicMessage({
            imageRepository: options.imageRepository,
            repositoryPath: options.repositoryPath,
            productVersion: options.productVersion,
            expectedMultiArchIndexDigest: options.expectedMultiArchIndexDigest,
            batchId: options.batchId,
            runId: options.runId,
            githubRepository: options.githubRepository,
            statusCode: error.statusCode,
          }),
          {
            imageRepository: options.imageRepository,
            repository: options.repositoryPath,
            productVersion: options.productVersion,
            multiArchIndexDigest: options.expectedMultiArchIndexDigest,
            batchId: options.batchId,
            runId: options.runId,
            statusCode: error.statusCode,
          },
          error,
        );
      }
      if (error.category === "digest_mismatch") {
        return new PublishGhcrError(
          "GHCR_DIGEST_CONFLICT",
          `Anonymous GHCR pull digest conflict during ${context}: ${error.message}`,
          { context },
          error,
        );
      }
    }
    return new PublishGhcrError(
      "GHCR_POST_PUBLISH_VERIFICATION_FAILED",
      `Anonymous GHCR pull verification failed during ${context}: ${error instanceof Error ? error.message : String(error)}`,
      { context },
      error,
    );
  };

  try {
    await anonClient.verifyAnonymousPull({
      repository: options.repositoryPath,
      reference: options.productVersion,
      expectedIndexDigest: options.expectedMultiArchIndexDigest,
      expectedPlatforms,
      timeoutMs: options.timeoutMs,
    });
  } catch (error) {
    throw toAnonymousError(
      `${options.repositoryPath}:${options.productVersion}`,
      error,
    );
  }

  if (options.latestPlan.isLatestOrHigher) {
    try {
      await anonClient.verifyAnonymousPull({
        repository: options.repositoryPath,
        reference: "latest",
        expectedIndexDigest: options.expectedMultiArchIndexDigest,
        expectedPlatforms,
        timeoutMs: options.timeoutMs,
      });
    } catch (error) {
      throw toAnonymousError(`${options.repositoryPath}:latest`, error);
    }
    return options.expectedMultiArchIndexDigest;
  }

  let latestAnonQuery: OciManifestQueryResult;
  try {
    latestAnonQuery = await anonClient.getManifest({
      repository: options.repositoryPath,
      reference: "latest",
      expectedDigest: options.latestPlan.expectedHigherLatestDigest,
      timeoutMs: options.timeoutMs,
    });
  } catch (error) {
    throw toAnonymousError(
      `${options.repositoryPath}:latest (backport)`,
      error,
    );
  }
  if (!latestAnonQuery.exists) {
    throw new PublishGhcrError(
      "GHCR_POST_PUBLISH_VERIFICATION_FAILED",
      `Anonymous GHCR check found '${options.repositoryPath}:latest' missing during backport verification.`,
      {
        repository: options.repositoryPath,
        productVersion: options.productVersion,
      },
    );
  }
  if (latestAnonQuery.digest === options.expectedMultiArchIndexDigest) {
    throw new PublishGhcrError(
      "GHCR_POST_PUBLISH_VERIFICATION_FAILED",
      `Backport verification failed: anonymous '${options.repositoryPath}:latest' regressed to backport digest ${options.expectedMultiArchIndexDigest}.`,
      {
        repository: options.repositoryPath,
        productVersion: options.productVersion,
        latestDigest: latestAnonQuery.digest,
      },
    );
  }

  return latestAnonQuery.digest;
}

/**
 * Publishes or verifies/repairs the dual-architecture (`linux/amd64` and `linux/arm64`)
 * Hub OCI image on GHCR directly from the verified release batch `.oci.tar`
 * archives without rebuilding or recompressing, protects `:latest` on backports,
 * enforces anonymous public pullability, and writes `ghcr-publication-receipt.json`.
 */
export async function publishGhcrBatch(
  options: PublishGhcrBatchOptions = {},
): Promise<PublishGhcrBatchResult> {
  const env = options.env ?? process.env;
  const batchDir =
    options.batchDir !== undefined
      ? path.resolve(options.batchDir)
      : resolveReleaseBatchDir({ env });
  const npmReceiptPath = path.resolve(
    options.npmReceiptPath ??
      path.join(batchDir, NPM_PUBLICATION_RECEIPT_FILENAME),
  );
  const receiptPath = path.resolve(
    options.receiptPath ??
      path.join(batchDir, GHCR_PUBLICATION_RECEIPT_FILENAME),
  );
  const now = options.now ?? (() => new Date());

  // Remove any stale receipt before checking preconditions or publishing.
  await rm(receiptPath, { force: true });

  const verifiedBatch = await verifyDownloadedReleaseBatch({
    batchDir,
    expectedBatchId: options.expectedBatchId,
    expectedGitCommitSha: options.expectedGitCommitSha,
    expectedProductVersion: options.expectedProductVersion,
    expectedPlatformMode: "dual",
    allowZeroVersion: false,
    allowMissingNpmTarballs: true,
    allowMissingHubArchives: true,
    inspectOciArchiveContents: options.inspectOciArchiveContents,
  });

  await readAndVerifyNpmPublicationReceipt({
    npmReceiptPath,
    verifiedBatch,
  });

  const {
    amd64,
    arm64,
    multiArchIndexDigest: expectedMultiArchIndexDigest,
    multiArchIndexByteLength: expectedMultiArchIndexByteLength,
  } = resolveDualPlatformBatchTargets(verifiedBatch);

  const credentials = resolveGhcrCredentials(options, env);
  const { defaultRegistryBaseUrl, repositoryPath } = parseImageRepository(
    verifiedBatch.manifest.hub.imageRepository,
  );
  const registryBaseUrl = sanitizeRegistryBaseUrl(
    options.registryBaseUrl ?? defaultRegistryBaseUrl,
  );
  const productVersion = verifiedBatch.manifest.productVersion;
  const runId =
    options.runId?.trim() ||
    env.GITHUB_RUN_ID?.trim() ||
    verifiedBatch.manifest.workflow.runId ||
    "<run-id>";
  const githubRepository =
    options.repository?.trim() ||
    env.GITHUB_REPOSITORY?.trim() ||
    verifiedBatch.manifest.workflow.repository ||
    DEFAULT_GITHUB_REPOSITORY;

  const authClient = new OciRegistryClient({
    registryBaseUrl,
    credentials,
    timeoutMs: options.timeoutMs,
    uploadTimeoutMs: options.uploadTimeoutMs,
    fetchImpl: options.fetchImpl,
  });

  const remoteAssessment = await verifyRemoteTagMatchesBatch({
    authClient,
    repository: repositoryPath,
    productVersion,
    expectedMultiArchIndexDigest,
    expectedPlatforms: [amd64, arm64],
  });

  const latestPlan = await planLatestTagAction({
    authClient,
    repository: repositoryPath,
    productVersion,
    expectedMultiArchIndexDigest,
  });

  const builtIndex = buildMultiArchOciIndex([amd64, arm64]);
  if (builtIndex.digest !== expectedMultiArchIndexDigest) {
    throw new ReleaseBatchError(
      "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      `Built multi-arch OCI index digest (${builtIndex.digest}) does not match batch digest (${expectedMultiArchIndexDigest}).`,
    );
  }

  let action: "published" | "reused";
  if (remoteAssessment.state === "missing") {
    const stagingRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-publish-ghcr-"),
    );
    try {
      const unpackedArchives = await unpackAndVerifyDualOciArchives({
        candidates: [amd64, arm64],
        stagingRoot,
      });
      await pushDualPlatformArchives({
        authClient,
        repository: repositoryPath,
        productVersion,
        unpackedArchives,
        indexBytes: builtIndex.bytes,
        expectedMultiArchIndexDigest,
        stdout: options.stdout,
      });
    } finally {
      await rm(stagingRoot, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
    action = "published";
  } else {
    options.stdout?.write(
      `Reusing already published ${verifiedBatch.manifest.hub.imageRepository}:${productVersion} (${expectedMultiArchIndexDigest}).\n`,
    );
    action = "reused";
  }

  let latestTagUpdated = false;
  if (latestPlan.isLatestOrHigher && latestPlan.needsLatestUpdate) {
    try {
      await authClient.putManifest({
        repository: repositoryPath,
        reference: "latest",
        mediaType: OCI_INDEX_MEDIA_TYPE,
        manifestBytes: builtIndex.bytes,
        expectedDigest: expectedMultiArchIndexDigest,
      });
    } catch (error) {
      throw toUploadError(`PUT ${repositoryPath}:latest`, error);
    }
    latestTagUpdated = true;
    options.stdout?.write(
      `Updated ${verifiedBatch.manifest.hub.imageRepository}:latest -> ${expectedMultiArchIndexDigest}.\n`,
    );
  } else if (!latestPlan.isLatestOrHigher) {
    // Re-check authenticated `:latest` before anonymous verification to confirm backport left higher `:latest` intact.
    const latestAfter = await queryAuthenticatedManifest({
      client: authClient,
      repository: repositoryPath,
      reference: "latest",
      operation: `GET manifests/latest post-backport check`,
      digestMismatchIsConflict: false,
    });
    if (
      !latestAfter.exists ||
      latestAfter.digest !== latestPlan.expectedHigherLatestDigest ||
      latestAfter.digest === expectedMultiArchIndexDigest
    ) {
      throw new PublishGhcrError(
        "GHCR_POST_PUBLISH_VERIFICATION_FAILED",
        `Backport safety check failed: '${repositoryPath}:latest' changed unexpectedly (expected ${latestPlan.expectedHigherLatestDigest}, observed ${latestAfter.exists ? latestAfter.digest : "404"}).`,
        {
          repository: repositoryPath,
          productVersion,
          expectedLatestDigest: latestPlan.expectedHigherLatestDigest,
          actualLatestDigest: latestAfter.exists ? latestAfter.digest : null,
        },
      );
    }
    options.stdout?.write(
      `Skipped :latest update for backport ${productVersion}; preserved higher release ${latestPlan.highestPublishedSemver} (${latestPlan.expectedHigherLatestDigest}).\n`,
    );
  }

  const remoteLatestDigest = await verifyAnonymousGhcrVisibility({
    registryBaseUrl,
    repositoryPath,
    imageRepository: verifiedBatch.manifest.hub.imageRepository,
    productVersion,
    expectedMultiArchIndexDigest,
    amd64,
    arm64,
    latestPlan,
    batchId: verifiedBatch.manifest.batchId,
    runId,
    githubRepository,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
  });

  const receipt: GhcrPublicationReceipt = {
    schemaVersion: GHCR_PUBLICATION_RECEIPT_SCHEMA_VERSION,
    status: "verified",
    batchId: verifiedBatch.manifest.batchId,
    gitCommitSha: verifiedBatch.manifest.gitCommitSha,
    productVersion,
    imageRepository: verifiedBatch.manifest.hub.imageRepository,
    registryBaseUrl,
    action,
    multiArchIndexDigest: expectedMultiArchIndexDigest,
    multiArchIndexByteLength: expectedMultiArchIndexByteLength,
    platforms: GHCR_PUBLISH_PLATFORM_ORDER.map((platform) => {
      const candidate = platform === "linux/amd64" ? amd64 : arm64;
      return {
        platform: candidate.platform,
        os: candidate.os,
        architecture: candidate.architecture,
        imageId: candidate.imageId,
        platformManifestDigest: candidate.platformManifestDigest,
        platformManifestByteLength: candidate.platformManifestByteLength,
      };
    }),
    latestTagUpdated,
    remoteLatestDigest,
    anonymousPullVerified: true,
    verifiedAt: now().toISOString(),
  };

  await writeJsonAtomic(receiptPath, receipt);
  options.stdout?.write(
    `Verified GHCR publication for ${receipt.imageRepository}:${receipt.productVersion} (action=${receipt.action}, latestTagUpdated=${String(receipt.latestTagUpdated)}, batch=${receipt.batchId}); wrote receipt to ${receiptPath}.\n`,
  );

  return {
    batchDir: verifiedBatch.batchDir,
    npmReceiptPath,
    receiptPath,
    receipt,
  };
}

type ParsedCliArgs =
  | {
      readonly ok: true;
      readonly batchDir?: string | undefined;
      readonly npmReceiptPath?: string | undefined;
      readonly receiptPath?: string | undefined;
      readonly expectedBatchId?: string | undefined;
      readonly expectedGitCommitSha?: string | undefined;
      readonly expectedProductVersion?: string | undefined;
      readonly registryBaseUrl?: string | undefined;
      readonly runId?: string | undefined;
      readonly repository?: string | undefined;
      readonly json: boolean;
    }
  | { readonly ok: false; readonly message: string };

function parsePublishGhcrCliArgs(argv: readonly string[]): ParsedCliArgs {
  const effectiveArgv = argv[0] === "--" ? argv.slice(1) : argv;
  let batchDir: string | undefined;
  let npmReceiptPath: string | undefined;
  let receiptPath: string | undefined;
  let expectedBatchId: string | undefined;
  let expectedGitCommitSha: string | undefined;
  let expectedProductVersion: string | undefined;
  let registryBaseUrl: string | undefined;
  let runId: string | undefined;
  let repository: string | undefined;
  let json = false;

  const valueFlags = new Set([
    "--batch-dir",
    "--npm-receipt",
    "--receipt-out",
    "--expected-batch-id",
    "--expected-commit-sha",
    "--expected-version",
    "--registry",
    "--run-id",
    "--repository",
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
      case "--receipt-out":
        receiptPath = value;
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
      case "--registry":
        registryBaseUrl = value;
        break;
      case "--run-id":
        runId = value;
        break;
      case "--repository":
        repository = value;
        break;
    }
  }

  return {
    ok: true,
    batchDir,
    npmReceiptPath,
    receiptPath,
    expectedBatchId,
    expectedGitCommitSha,
    expectedProductVersion,
    registryBaseUrl,
    runId,
    repository,
    json,
  };
}

/**
 * CLI entry point for `release:publish-ghcr`. Writes operational status and
 * error diagnostics to the provided streams and lets the entrypoint set
 * `process.exitCode` without ever printing credentials or tokens.
 */
export async function runPublishGhcrCli(
  argv: readonly string[] = process.argv.slice(2),
  streams: {
    readonly stdout: Pick<NodeJS.WritableStream, "write">;
    readonly stderr: Pick<NodeJS.WritableStream, "write">;
  } = { stdout: process.stdout, stderr: process.stderr },
  overrides?: Partial<PublishGhcrBatchOptions>,
): Promise<number> {
  const parsed = parsePublishGhcrCliArgs(argv);
  if (!parsed.ok) {
    streams.stderr.write(
      `${parsed.message}\nUsage: node --conditions=source scripts/release/publish-ghcr.ts [--batch-dir <dir>] [--npm-receipt <path>] [--receipt-out <path>] [--expected-batch-id <id>] [--expected-commit-sha <sha>] [--expected-version <version>] [--registry <url>] [--run-id <id>] [--repository <owner/repo>] [--json]\n`,
    );
    return 2;
  }

  try {
    const result = await publishGhcrBatch({
      ...overrides,
      batchDir: parsed.batchDir ?? overrides?.batchDir,
      npmReceiptPath: parsed.npmReceiptPath ?? overrides?.npmReceiptPath,
      receiptPath: parsed.receiptPath ?? overrides?.receiptPath,
      expectedBatchId: parsed.expectedBatchId ?? overrides?.expectedBatchId,
      expectedGitCommitSha:
        parsed.expectedGitCommitSha ?? overrides?.expectedGitCommitSha,
      expectedProductVersion:
        parsed.expectedProductVersion ?? overrides?.expectedProductVersion,
      registryBaseUrl: parsed.registryBaseUrl ?? overrides?.registryBaseUrl,
      runId: parsed.runId ?? overrides?.runId,
      repository: parsed.repository ?? overrides?.repository,
      stdout: parsed.json ? undefined : streams.stdout,
      stderr: streams.stderr,
    });
    if (parsed.json) {
      streams.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    streams.stderr.write(`release:publish-ghcr failed: ${message}\n`);
    return 1;
  }
}

const mainFile = process.argv[1];
if (
  mainFile !== undefined &&
  pathToFileURL(path.resolve(mainFile)).href === import.meta.url
) {
  void runPublishGhcrCli().then((code) => {
    process.exitCode = code;
  });
}
