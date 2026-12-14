import { spawn, type StdioOptions } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  computeSha256,
  computeSha512Sri,
  type NpmCandidatePackageName,
} from "@star/tooling-config/npm-candidates";
import {
  ReleaseBatchError,
  resolveReleaseBatchDir,
  verifyDownloadedReleaseBatch,
  writeJsonAtomic,
  type VerifiedReleaseBatch,
  type VerifiedReleaseBatchNpmPackage,
  type VerifyOciArchiveContentsFn,
} from "@star/tooling-config/release-batch";

import {
  compareStrictSemver,
  computeNpmReleaseDistTag,
  DEFAULT_NPM_REGISTRY_URL,
  isStrictReleaseSemver,
  NpmRegistryClient,
  NpmRegistryError,
  type NpmPackumentQueryResult,
} from "./npm-registry-client.ts";

export const NPM_PUBLICATION_RECEIPT_FILENAME = "npm-publication-receipt.json";
export const NPM_PUBLICATION_RECEIPT_SCHEMA_VERSION = 1;
export const NPM_PUBLISH_PACKAGE_ORDER: readonly [
  "@boringparts/star",
  "@boringparts/star-hub",
] = ["@boringparts/star", "@boringparts/star-hub"];

/** Default exponential backoff schedule (~90s total) for post-publish CDN propagation checks. */
export const DEFAULT_POST_VERIFY_RETRY_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000,
];

const DEFAULT_REPOSITORY = "boringparts/star";
const ENV_KEYS_STRIPPED_IN_OIDC = [
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "NPM_CONFIG_OTP",
  "npm_config_otp",
  "NPM_CONFIG__AUTHTOKEN",
  "npm_config__authToken",
  "NPM_CONFIG_TOKEN",
  "npm_config_token",
] as const;

export type PublishNpmMode = "oidc" | "manual-local" | "verify-only";

export type PublishNpmErrorCode =
  | "NPM_DIGEST_CONFLICT"
  | "NPM_QUERY_UNCERTAIN"
  | "NPM_DIST_TAG_STALE"
  | "MANUAL_NPM_UPLOAD_PENDING"
  | "CANDIDATE_ARTIFACT_MISSING"
  | "NPM_PUBLISH_COMMAND_FAILED"
  | "NPM_POST_PUBLISH_VERIFICATION_FAILED";

export type NpmPublishRunnerRequest = {
  readonly packageName: NpmCandidatePackageName;
  readonly version: string;
  readonly tarballPath: string;
  readonly tag: string;
  readonly mode: "oidc" | "manual-local";
  readonly registryUrl: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdio: "inherit" | readonly ["ignore", "inherit", "inherit"];
  readonly cwd: string;
};

export type NpmDistTagRunnerRequest = {
  readonly packageName: NpmCandidatePackageName;
  readonly version: string;
  readonly spec: string;
  readonly tag: "latest";
  readonly mode: "manual-local";
  readonly registryUrl: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdio: "inherit";
  readonly cwd: string;
};

export type NpmPublishRunner = (
  request: NpmPublishRunnerRequest,
) => Promise<void>;

export type NpmDistTagRunner = (
  request: NpmDistTagRunnerRequest,
) => Promise<void>;

export type NpmPublicationPackageReceipt = {
  readonly name: NpmCandidatePackageName;
  readonly version: string;
  readonly action: "published" | "reused";
  readonly tagUsed: string;
  readonly integrity: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly remoteLatestTag: string;
  readonly verified: true;
  readonly verifiedAt: string;
};

export type NpmPublicationReceipt = {
  readonly schemaVersion: 1;
  readonly status: "verified";
  readonly batchId: string;
  readonly gitCommitSha: string;
  readonly productVersion: string;
  readonly mode: PublishNpmMode;
  readonly registryUrl: string;
  readonly packages: readonly NpmPublicationPackageReceipt[];
  readonly verifiedAt: string;
};

export type PublishNpmBatchOptions = {
  readonly batchDir?: string | undefined;
  readonly mode: PublishNpmMode;
  readonly expectedBatchId?: string | undefined;
  readonly expectedGitCommitSha?: string | undefined;
  readonly expectedProductVersion?: string | undefined;
  readonly receiptPath?: string | undefined;
  readonly registryUrl?: string | undefined;
  readonly otp?: string | undefined;
  readonly runId?: string | undefined;
  readonly repository?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly publishRunner?: NpmPublishRunner | undefined;
  readonly distTagRunner?: NpmDistTagRunner | undefined;
  readonly inspectOciArchiveContents?: VerifyOciArchiveContentsFn | undefined;
  readonly postVerifyRetryDelaysMs?: readonly number[] | undefined;
  readonly sleepImpl?: ((ms: number) => Promise<void>) | undefined;
  readonly now?: (() => Date) | undefined;
  readonly stdout?: Pick<NodeJS.WritableStream, "write"> | undefined;
  readonly stderr?: Pick<NodeJS.WritableStream, "write"> | undefined;
};

export type PublishNpmBatchResult = {
  readonly batchDir: string;
  readonly receiptPath: string;
  readonly receipt: NpmPublicationReceipt;
};

/**
 * Structured error thrown when npm registry queries, digest validation,
 * manual 2FA handoff, dist-tag protection, or post-publish checks fail.
 */
export class PublishNpmError extends Error {
  readonly code: PublishNpmErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: PublishNpmErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
    cause?: unknown,
  ) {
    super(`[${code}] ${message}`, cause === undefined ? undefined : { cause });
    this.name = "PublishNpmError";
    this.code = code;
    this.details = details;
  }
}

type RemotePackageState = "missing_package" | "missing_version" | "matching";

type PlannedPackageAction = {
  readonly pkg: VerifiedReleaseBatchNpmPackage;
  readonly remoteState: RemotePackageState;
  readonly computedTag: string;
  readonly needsUpload: boolean;
  readonly needsDistTagUpdate: boolean;
  readonly initialHighestPublishedSemver: string | undefined;
  readonly initialRemoteLatest: string | undefined;
};

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" ||
      error.code === "ENOTDIR" ||
      error.code === "EISDIR")
  );
}

function sanitizeRegistryUrl(registryUrl: string): string {
  const parsed = new URL(registryUrl.trim());
  parsed.username = "";
  parsed.password = "";
  return parsed.toString().replace(/\/$/u, "");
}

function normalizeNpmCliRegistryEnvValue(registryUrl: string): string {
  const parsed = new URL(registryUrl.trim());
  parsed.username = "";
  parsed.password = "";
  if (!parsed.pathname.endsWith("/")) {
    parsed.pathname = `${parsed.pathname}/`;
  }
  return parsed.toString();
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function buildNpmSubprocessEnv(options: {
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly mode: "oidc" | "manual-local";
  readonly registryUrl: string;
  readonly otp?: string | undefined;
}): Record<string, string | undefined> {
  const childEnv: Record<string, string | undefined> = { ...options.baseEnv };
  delete childEnv.NPM_CONFIG_REGISTRY;
  childEnv.npm_config_registry = normalizeNpmCliRegistryEnvValue(
    options.registryUrl,
  );

  if (options.mode === "oidc") {
    for (const key of ENV_KEYS_STRIPPED_IN_OIDC) {
      delete childEnv[key];
    }
    for (const key of Object.keys(childEnv)) {
      if (/^npm_config_(?:.*_?authtoken|.*_?auth|otp)$/iu.test(key)) {
        delete childEnv[key];
      }
    }
    return childEnv;
  }

  if (options.otp !== undefined) {
    delete childEnv.NPM_CONFIG_OTP;
    childEnv.npm_config_otp = options.otp;
  }
  return childEnv;
}

async function defaultNpmCommandRunner(
  request: NpmPublishRunnerRequest | NpmDistTagRunnerRequest,
): Promise<void> {
  const stdioOption: StdioOptions =
    request.stdio === "inherit" ? "inherit" : [...request.stdio];
  await new Promise<void>((resolve, reject) => {
    const child = spawn("npm", [...request.args], {
      cwd: request.cwd,
      env: request.env,
      stdio: stdioOption,
    });
    child.once("error", (error) => {
      reject(
        new PublishNpmError(
          "NPM_PUBLISH_COMMAND_FAILED",
          `Failed to start 'npm ${request.args[0] ?? "command"}' for ${request.packageName}@${request.version}: ${error.message}`,
          {
            packageName: request.packageName,
            version: request.version,
          },
          error,
        ),
      );
    });
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const detail =
        signal !== null
          ? `terminated by signal ${signal}`
          : `exited with code ${String(code ?? 1)}`;
      reject(
        new PublishNpmError(
          "NPM_PUBLISH_COMMAND_FAILED",
          `Command 'npm ${request.args[0] ?? "command"}' for ${request.packageName}@${request.version} ${detail}.`,
          {
            packageName: request.packageName,
            version: request.version,
            exitCode: code,
            signal,
          },
        ),
      );
    });
  });
}

function formatUncertainQueryError(
  packageName: NpmCandidatePackageName,
  phase: "preflight" | "post-verify",
  error: unknown,
): PublishNpmError {
  if (error instanceof PublishNpmError) {
    return error;
  }
  const detail = error instanceof Error ? error.message : String(error);
  const statusCode =
    error instanceof NpmRegistryError ? error.statusCode : undefined;
  const registryCode =
    error instanceof NpmRegistryError ? error.code : undefined;
  return new PublishNpmError(
    "NPM_QUERY_UNCERTAIN",
    `Uncertain anonymous npm registry query for '${packageName}' during ${phase}: ${detail}. Aborting without blind publish or retry.`,
    {
      packageName,
      phase,
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(registryCode !== undefined ? { registryCode } : {}),
    },
    error,
  );
}

async function verifyTarballOnDiskBeforeUpload(
  pkg: VerifiedReleaseBatchNpmPackage,
): Promise<void> {
  let bytes: Buffer;
  try {
    bytes = await readFile(pkg.tarballPath);
  } catch (error) {
    const missing = isMissingFileError(error);
    const reason = error instanceof Error ? error.message : String(error);
    throw new PublishNpmError(
      "CANDIDATE_ARTIFACT_MISSING",
      missing
        ? `Verified candidate tarball missing for '${pkg.name}@${pkg.version}' at '${pkg.tarballPath}': ${reason}`
        : `Verified candidate tarball unreadable for '${pkg.name}@${pkg.version}' at '${pkg.tarballPath}': ${reason}`,
      {
        packageName: pkg.name,
        version: pkg.version,
        tarballPath: pkg.tarballPath,
        reason,
      },
      error,
    );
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
      `Candidate tarball integrity mismatch for '${pkg.name}' at '${pkg.tarballPath}': expected ${pkg.sha512Integrity} (${pkg.sha256}, ${String(pkg.byteLength)} bytes), observed ${actualSha512} (${actualSha256}, ${String(bytes.byteLength)} bytes).`,
      { packageName: pkg.name, tarballPath: pkg.tarballPath },
    );
  }
}

async function assertNeededUploadTarballsReady(
  plans: readonly PlannedPackageAction[],
): Promise<void> {
  const missingArtifacts: Array<{
    readonly packageName: NpmCandidatePackageName;
    readonly version: string;
    readonly tarballPath: string;
    readonly reason: string;
    readonly cause?: unknown;
  }> = [];

  for (const plan of plans) {
    if (!plan.needsUpload) {
      continue;
    }
    if (!plan.pkg.presentOnDisk) {
      missingArtifacts.push({
        packageName: plan.pkg.name,
        version: plan.pkg.version,
        tarballPath: plan.pkg.tarballPath,
        reason: `tarball missing on disk (ENOENT) at '${plan.pkg.tarballPath}' while remote state is '${plan.remoteState}'`,
      });
      continue;
    }
    try {
      await verifyTarballOnDiskBeforeUpload(plan.pkg);
    } catch (error) {
      if (
        error instanceof PublishNpmError &&
        error.code === "CANDIDATE_ARTIFACT_MISSING"
      ) {
        missingArtifacts.push({
          packageName: plan.pkg.name,
          version: plan.pkg.version,
          tarballPath: plan.pkg.tarballPath,
          reason: error.message,
          cause: error,
        });
        continue;
      }
      throw error;
    }
  }

  if (missingArtifacts.length > 0) {
    const summary = missingArtifacts
      .map((item) => `${item.packageName}@${item.version} (${item.reason})`)
      .join("; ");
    const missingPackages = missingArtifacts.map((item) => item.packageName);
    throw new PublishNpmError(
      "CANDIDATE_ARTIFACT_MISSING",
      `Cannot publish or guide manual upload because verified candidate tarball(s) required for upload are missing or unreadable [${missingPackages.join(", ")}]: ${summary}. Re-running or manual upload cannot verify or publish missing artifacts without the original release batch.`,
      {
        packageName: missingArtifacts[0]!.packageName,
        missingPackages,
        missingArtifacts: missingArtifacts.map((item) => ({
          packageName: item.packageName,
          version: item.version,
          tarballPath: item.tarballPath,
          reason: item.reason,
        })),
      },
      missingArtifacts[0]?.cause,
    );
  }
}

async function verifyRemoteVersionMatchesBatch(options: {
  readonly pkg: VerifiedReleaseBatchNpmPackage;
  readonly packument: NpmPackumentQueryResult;
  readonly registryClient: NpmRegistryClient;
  readonly phase: "preflight" | "post-verify";
}): Promise<void> {
  const { pkg, packument, registryClient, phase } = options;
  const versionEntry = packument.versions[pkg.version];
  if (versionEntry === undefined) {
    throw new PublishNpmError(
      "NPM_POST_PUBLISH_VERIFICATION_FAILED",
      `Version '${pkg.version}' for '${pkg.name}' is not present in remote Packument during ${phase}.`,
      { packageName: pkg.name, version: pkg.version, phase },
    );
  }

  if (versionEntry.dist.integrity !== pkg.sha512Integrity) {
    throw new PublishNpmError(
      "NPM_DIGEST_CONFLICT",
      `Remote Packument dist.integrity conflict for '${pkg.name}@${pkg.version}': batch expects '${pkg.sha512Integrity}', remote reports '${String(versionEntry.dist.integrity)}'. Refusing to overwrite existing version.`,
      {
        packageName: pkg.name,
        version: pkg.version,
        expectedIntegrity: pkg.sha512Integrity,
        actualIntegrity: versionEntry.dist.integrity ?? null,
      },
    );
  }

  const tarballUrl = versionEntry.dist.tarball?.trim();
  if (tarballUrl === undefined || tarballUrl.length === 0) {
    throw new PublishNpmError(
      "NPM_QUERY_UNCERTAIN",
      `Remote Packument entry for '${pkg.name}@${pkg.version}' is missing dist.tarball URL during ${phase}; cannot verify tarball bytes.`,
      { packageName: pkg.name, version: pkg.version, phase },
    );
  }

  let downloaded;
  try {
    downloaded = await registryClient.downloadTarball(tarballUrl);
  } catch (error) {
    throw formatUncertainQueryError(pkg.name, phase, error);
  }

  if (
    downloaded.sha512Integrity !== pkg.sha512Integrity ||
    downloaded.sha256 !== pkg.sha256 ||
    downloaded.byteLength !== pkg.byteLength
  ) {
    throw new PublishNpmError(
      "NPM_DIGEST_CONFLICT",
      `Remote tarball digest conflict for '${pkg.name}@${pkg.version}' at ${tarballUrl}: batch expects ${pkg.sha512Integrity} (${pkg.sha256}, ${String(pkg.byteLength)} bytes), remote returned ${downloaded.sha512Integrity} (${downloaded.sha256}, ${String(downloaded.byteLength)} bytes).`,
      {
        packageName: pkg.name,
        version: pkg.version,
        tarballUrl,
        expectedIntegrity: pkg.sha512Integrity,
        actualIntegrity: downloaded.sha512Integrity,
        expectedSha256: pkg.sha256,
        actualSha256: downloaded.sha256,
        expectedByteLength: pkg.byteLength,
        actualByteLength: downloaded.byteLength,
      },
    );
  }
}

async function inspectPackagePreflight(options: {
  readonly pkg: VerifiedReleaseBatchNpmPackage;
  readonly mode: PublishNpmMode;
  readonly registryClient: NpmRegistryClient;
}): Promise<PlannedPackageAction> {
  const { pkg, mode, registryClient } = options;

  let packument: NpmPackumentQueryResult;
  try {
    packument = await registryClient.fetchPackument(pkg.name);
  } catch (error) {
    throw formatUncertainQueryError(pkg.name, "preflight", error);
  }

  const computedTag = computeNpmReleaseDistTag(
    pkg.version,
    packument.highestPublishedSemver,
  );
  const initialRemoteLatest = packument.distTags.latest;

  if (!packument.exists) {
    return {
      pkg,
      remoteState: "missing_package",
      computedTag,
      needsUpload: true,
      needsDistTagUpdate: false,
      initialHighestPublishedSemver: undefined,
      initialRemoteLatest,
    };
  }

  if (packument.versions[pkg.version] === undefined) {
    return {
      pkg,
      remoteState: "missing_version",
      computedTag,
      needsUpload: true,
      needsDistTagUpdate: false,
      initialHighestPublishedSemver: packument.highestPublishedSemver,
      initialRemoteLatest,
    };
  }

  await verifyRemoteVersionMatchesBatch({
    pkg,
    packument,
    registryClient,
    phase: "preflight",
  });

  const needsDistTagUpdate =
    computedTag === "latest" && initialRemoteLatest !== pkg.version;

  if (needsDistTagUpdate && mode === "oidc") {
    throw new PublishNpmError(
      "NPM_DIST_TAG_STALE",
      `Package '${pkg.name}@${pkg.version}' already exists with matching integrity, but dist-tags.latest is '${String(initialRemoteLatest)}' instead of '${pkg.version}'. OIDC mode cannot assume standalone dist-tag write permission; run 'npm dist-tag add ${pkg.name}@${pkg.version} latest' (or re-run locally with '--mode manual-local') and re-run this job.`,
      {
        packageName: pkg.name,
        version: pkg.version,
        expectedLatest: pkg.version,
        actualLatest: initialRemoteLatest ?? null,
      },
    );
  }

  return {
    pkg,
    remoteState: "matching",
    computedTag,
    needsUpload: false,
    needsDistTagUpdate,
    initialHighestPublishedSemver: packument.highestPublishedSemver,
    initialRemoteLatest,
  };
}

function buildManualUploadPendingMessage(options: {
  readonly batch: VerifiedReleaseBatch;
  readonly plans: readonly PlannedPackageAction[];
  readonly runId: string;
  readonly repository: string;
}): string {
  const { batch, plans, runId, repository } = options;
  const missingList = plans
    .filter((plan) => plan.needsUpload)
    .map((plan) => `${plan.pkg.name}@${plan.pkg.version}`)
    .join(", ");
  const matchedList = plans
    .filter((plan) => !plan.needsUpload)
    .map((plan) => `${plan.pkg.name}@${plan.pkg.version}`)
    .join(", ");
  const staleTagList = plans
    .filter((plan) => plan.needsDistTagUpdate)
    .map(
      (plan) =>
        `${plan.pkg.name}@${plan.pkg.version} (latest=${String(plan.initialRemoteLatest)})`,
    )
    .join(", ");

  const localBatchDir = `/tmp/star-batch-${runId}`;
  const lines = [
    `Manual npm publication required before downstream release jobs can proceed.`,
    `  runId=${runId}`,
    `  batchId=${batch.manifest.batchId}`,
    `  productVersion=${batch.manifest.productVersion}`,
    `  missingPackages=[${missingList}]`,
    ...(matchedList.length > 0 ? [`  alreadyVerified=[${matchedList}]`] : []),
    ...(staleTagList.length > 0 ? [`  staleLatestTags=[${staleTagList}]`] : []),
    "",
    "1. Download this exact verified release batch and publish with your local npm login + 2FA:",
    `   gh run download ${runId} --repo ${repository} -n ${batch.manifest.workflow.artifactName ?? "release-batch"} -D ${localBatchDir}`,
    `   pnpm run release:publish-npm -- --batch-dir ${localBatchDir} --mode manual-local`,
    "",
    "2. After both packages are uploaded, re-run failed jobs on this GitHub Actions workflow run.",
    "",
    `3. Before the next release (within 48 hours of creating pending trust config), configure OIDC Trusted Publishing on npm for ${repository} (release.yml, environment npm):`,
    `   npm trust github @boringparts/star --repo ${repository} --file release.yml --env npm`,
    `   npm trust github @boringparts/star-hub --repo ${repository} --file release.yml --env npm`,
  ];
  return lines.join("\n");
}

function validatePostVerifyLatestTag(options: {
  readonly plan: PlannedPackageAction;
  readonly packument: NpmPackumentQueryResult;
}):
  | { readonly ok: true; readonly remoteLatestTag: string }
  | {
      readonly ok: false;
      readonly retryable: boolean;
      readonly error: PublishNpmError;
    } {
  const { plan, packument } = options;
  const { pkg } = plan;
  const observedLatest = packument.distTags.latest;
  const highest = packument.highestPublishedSemver;
  const targetIsHighest =
    highest === undefined || compareStrictSemver(pkg.version, highest) >= 0;

  if (targetIsHighest) {
    if (observedLatest === pkg.version) {
      return { ok: true, remoteLatestTag: observedLatest };
    }
    return {
      ok: false,
      retryable: true,
      error: new PublishNpmError(
        "NPM_DIST_TAG_STALE",
        `Post-publish verification expected dist-tags.latest for '${pkg.name}' to equal '${pkg.version}', observed '${String(observedLatest)}'.`,
        {
          packageName: pkg.name,
          version: pkg.version,
          expectedLatest: pkg.version,
          actualLatest: observedLatest ?? null,
        },
      ),
    };
  }

  // Backport case: a higher strict SemVer exists on npm; `latest` must remain strictly higher.
  if (
    observedLatest !== undefined &&
    isStrictReleaseSemver(observedLatest) &&
    compareStrictSemver(observedLatest, pkg.version) > 0
  ) {
    if (
      plan.initialRemoteLatest !== undefined &&
      isStrictReleaseSemver(plan.initialRemoteLatest) &&
      compareStrictSemver(plan.initialRemoteLatest, pkg.version) > 0 &&
      compareStrictSemver(observedLatest, plan.initialRemoteLatest) < 0
    ) {
      return {
        ok: false,
        retryable: false,
        error: new PublishNpmError(
          "NPM_POST_PUBLISH_VERIFICATION_FAILED",
          `Backport verification detected dist-tags.latest regression for '${pkg.name}': was '${plan.initialRemoteLatest}', now '${observedLatest}'.`,
          {
            packageName: pkg.name,
            version: pkg.version,
            initialLatest: plan.initialRemoteLatest,
            actualLatest: observedLatest,
            retryable: false,
          },
        ),
      };
    }
    return { ok: true, remoteLatestTag: observedLatest };
  }

  const regressedToTarget = observedLatest === pkg.version;
  return {
    ok: false,
    retryable: !regressedToTarget,
    error: new PublishNpmError(
      "NPM_POST_PUBLISH_VERIFICATION_FAILED",
      `Backport verification expected dist-tags.latest for '${pkg.name}' to remain higher than '${pkg.version}' (highest published is '${highest}'), observed '${String(observedLatest)}'.`,
      {
        packageName: pkg.name,
        version: pkg.version,
        highestPublishedSemver: highest ?? null,
        actualLatest: observedLatest ?? null,
        retryable: !regressedToTarget,
      },
    ),
  };
}

async function verifyPackagePublishedPublicly(options: {
  readonly plan: PlannedPackageAction;
  readonly registryClient: NpmRegistryClient;
  readonly retryDelaysMs: readonly number[];
  readonly sleepImpl: (ms: number) => Promise<void>;
  readonly now: () => Date;
}): Promise<{
  readonly remoteLatestTag: string;
  readonly verifiedAt: string;
}> {
  const { plan, registryClient, retryDelaysMs, sleepImpl, now } = options;
  const { pkg } = plan;
  const maxAttempts = 1 + retryDelaysMs.length;
  let lastError: PublishNpmError | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      let packument: NpmPackumentQueryResult;
      try {
        packument = await registryClient.fetchPackument(pkg.name);
      } catch (error) {
        throw new PublishNpmError(
          "NPM_POST_PUBLISH_VERIFICATION_FAILED",
          `Post-publish anonymous Packument query failed for '${pkg.name}@${pkg.version}': ${error instanceof Error ? error.message : String(error)}`,
          { packageName: pkg.name, version: pkg.version, phase: "post-verify" },
          error,
        );
      }

      if (!packument.exists || packument.versions[pkg.version] === undefined) {
        throw new PublishNpmError(
          "NPM_POST_PUBLISH_VERIFICATION_FAILED",
          `Published version '${pkg.name}@${pkg.version}' is not yet visible in anonymous Packument query.`,
          {
            packageName: pkg.name,
            version: pkg.version,
            exists: packument.exists,
          },
        );
      }

      await verifyRemoteVersionMatchesBatch({
        pkg,
        packument,
        registryClient,
        phase: "post-verify",
      });

      const latestCheck = validatePostVerifyLatestTag({ plan, packument });
      if (!latestCheck.ok) {
        if (!latestCheck.retryable) {
          throw latestCheck.error;
        }
        lastError = latestCheck.error;
      } else {
        return {
          remoteLatestTag: latestCheck.remoteLatestTag,
          verifiedAt: now().toISOString(),
        };
      }
    } catch (error) {
      if (
        error instanceof PublishNpmError &&
        (error.code === "NPM_DIGEST_CONFLICT" ||
          error.details?.retryable === false)
      ) {
        throw error;
      }
      lastError =
        error instanceof PublishNpmError
          ? error
          : new PublishNpmError(
              "NPM_POST_PUBLISH_VERIFICATION_FAILED",
              `Post-publish verification failed for '${pkg.name}@${pkg.version}': ${error instanceof Error ? error.message : String(error)}`,
              { packageName: pkg.name, version: pkg.version },
              error,
            );
    }

    const delayMs = retryDelaysMs[attempt];
    if (delayMs !== undefined) {
      await sleepImpl(delayMs);
    }
  }

  throw (
    lastError ??
    new PublishNpmError(
      "NPM_POST_PUBLISH_VERIFICATION_FAILED",
      `Post-publish verification failed for '${pkg.name}@${pkg.version}'.`,
      { packageName: pkg.name, version: pkg.version },
    )
  );
}

/**
 * Single authoritative npm publication, backport, recovery, and post-publish
 * public verification state machine shared by CI (`oidc` / `verify-only`) and
 * maintainer local 2FA publishing (`manual-local`).
 */
export async function publishNpmBatch(
  options: PublishNpmBatchOptions,
): Promise<PublishNpmBatchResult> {
  if (
    options.mode !== "oidc" &&
    options.mode !== "manual-local" &&
    options.mode !== "verify-only"
  ) {
    throw new RangeError(
      `Unsupported publish-npm mode: ${String(options.mode)}`,
    );
  }
  if (options.otp !== undefined) {
    if (options.mode !== "manual-local") {
      throw new RangeError(
        "Option --otp is only permitted in 'manual-local' mode.",
      );
    }
    if (options.otp.trim().length === 0) {
      throw new RangeError("Option --otp must be non-empty when provided.");
    }
  }

  const env = options.env ?? process.env;
  const batchDir =
    options.batchDir !== undefined
      ? path.resolve(options.batchDir)
      : resolveReleaseBatchDir({ env });
  const receiptPath = path.resolve(
    options.receiptPath ??
      path.join(batchDir, NPM_PUBLICATION_RECEIPT_FILENAME),
  );
  const registryUrl = sanitizeRegistryUrl(
    options.registryUrl ?? DEFAULT_NPM_REGISTRY_URL,
  );
  const normalizedOtp = options.otp?.trim();
  const publishRunner = options.publishRunner ?? defaultNpmCommandRunner;
  const distTagRunner = options.distTagRunner ?? defaultNpmCommandRunner;
  const retryDelaysMs =
    options.postVerifyRetryDelaysMs ?? DEFAULT_POST_VERIFY_RETRY_DELAYS_MS;
  const sleepImpl = options.sleepImpl ?? defaultSleep;
  const now = options.now ?? (() => new Date());

  // Remove any stale receipt before verifying or publishing so failed runs never leave stale evidence.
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

  const registryClient = new NpmRegistryClient({
    registryUrl,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
  });

  const orderedPackages = NPM_PUBLISH_PACKAGE_ORDER.map((pkgName) => {
    const found = verifiedBatch.npmPackages.find((pkg) => pkg.name === pkgName);
    if (found === undefined) {
      throw new ReleaseBatchError(
        "BATCH_MANIFEST_INVALID",
        `Verified release batch '${verifiedBatch.manifest.batchId}' is missing '${pkgName}'.`,
      );
    }
    return found;
  });

  const plans: PlannedPackageAction[] = [];
  for (const pkg of orderedPackages) {
    plans.push(
      await inspectPackagePreflight({
        pkg,
        mode: options.mode,
        registryClient,
      }),
    );
  }

  // Validate all needed local tarballs across all packages before emitting verify-only guidance or uploading any package.
  await assertNeededUploadTarballsReady(plans);

  if (options.mode === "verify-only") {
    const hasMissing = plans.some((plan) => plan.needsUpload);
    if (hasMissing) {
      const runId =
        options.runId?.trim() ||
        env.GITHUB_RUN_ID?.trim() ||
        verifiedBatch.manifest.workflow.runId ||
        "<run-id>";
      const repository =
        options.repository?.trim() ||
        env.GITHUB_REPOSITORY?.trim() ||
        verifiedBatch.manifest.workflow.repository ||
        DEFAULT_REPOSITORY;
      const guidance = buildManualUploadPendingMessage({
        batch: verifiedBatch,
        plans,
        runId,
        repository,
      });
      throw new PublishNpmError("MANUAL_NPM_UPLOAD_PENDING", guidance, {
        batchId: verifiedBatch.manifest.batchId,
        productVersion: verifiedBatch.manifest.productVersion,
        runId,
        repository,
        missingPackages: plans
          .filter((plan) => plan.needsUpload)
          .map((plan) => plan.pkg.name),
      });
    }

    const stalePlans = plans.filter((plan) => plan.needsDistTagUpdate);
    if (stalePlans.length > 0) {
      const staleNames = stalePlans
        .map(
          (plan) =>
            `${plan.pkg.name}@${plan.pkg.version} (latest=${String(plan.initialRemoteLatest)})`,
        )
        .join(", ");
      const repairCommands = stalePlans
        .map(
          (plan) =>
            `npm dist-tag add ${plan.pkg.name}@${plan.pkg.version} latest`,
        )
        .join(" && ");
      throw new PublishNpmError(
        "NPM_DIST_TAG_STALE",
        `Packages exist on npm with matching tarballs, but dist-tags.latest lags behind target version '${verifiedBatch.manifest.productVersion}': ${staleNames}. Run '${repairCommands}' (or '--mode manual-local') and re-run this job.`,
        {
          batchId: verifiedBatch.manifest.batchId,
          productVersion: verifiedBatch.manifest.productVersion,
          stalePackages: stalePlans.map((plan) => plan.pkg.name),
        },
      );
    }
  }

  const actionsByPackage = new Map<
    NpmCandidatePackageName,
    "published" | "reused"
  >();
  if (options.mode !== "verify-only") {
    const childEnv = buildNpmSubprocessEnv({
      baseEnv: env,
      mode: options.mode,
      registryUrl,
      otp: normalizedOtp,
    });

    for (const plan of plans) {
      const { pkg, computedTag } = plan;
      if (plan.needsUpload) {
        await verifyTarballOnDiskBeforeUpload(pkg);
        const args = [
          "publish",
          pkg.tarballPath,
          "--access",
          "public",
          "--tag",
          computedTag,
          ...(options.mode === "oidc" ? ["--provenance"] : []),
        ];
        options.stdout?.write(
          `Publishing ${pkg.name}@${pkg.version} with tag '${computedTag}' (${options.mode})...\n`,
        );
        await publishRunner({
          packageName: pkg.name,
          version: pkg.version,
          tarballPath: pkg.tarballPath,
          tag: computedTag,
          mode: options.mode,
          registryUrl,
          args,
          env: childEnv,
          stdio:
            options.mode === "manual-local"
              ? "inherit"
              : ["ignore", "inherit", "inherit"],
          cwd: verifiedBatch.batchDir,
        });
        actionsByPackage.set(pkg.name, "published");
      } else {
        if (plan.needsDistTagUpdate && options.mode === "manual-local") {
          const spec = `${pkg.name}@${pkg.version}`;
          options.stdout?.write(`Updating dist-tag 'latest' for ${spec}...\n`);
          await distTagRunner({
            packageName: pkg.name,
            version: pkg.version,
            spec,
            tag: "latest",
            mode: "manual-local",
            registryUrl,
            args: ["dist-tag", "add", spec, "latest"],
            env: childEnv,
            stdio: "inherit",
            cwd: verifiedBatch.batchDir,
          });
        } else {
          options.stdout?.write(
            `Reusing already published ${pkg.name}@${pkg.version} (integrity verified, tag '${computedTag}').\n`,
          );
        }
        actionsByPackage.set(pkg.name, "reused");
      }
    }
  } else {
    for (const plan of plans) {
      actionsByPackage.set(plan.pkg.name, "reused");
    }
  }

  const verifiedPackages: NpmPublicationPackageReceipt[] = [];
  for (const plan of plans) {
    const verification = await verifyPackagePublishedPublicly({
      plan,
      registryClient,
      retryDelaysMs,
      sleepImpl,
      now,
    });
    verifiedPackages.push({
      name: plan.pkg.name,
      version: plan.pkg.version,
      action: actionsByPackage.get(plan.pkg.name) ?? "reused",
      tagUsed: plan.computedTag,
      integrity: plan.pkg.sha512Integrity,
      sha256: plan.pkg.sha256,
      byteLength: plan.pkg.byteLength,
      remoteLatestTag: verification.remoteLatestTag,
      verified: true,
      verifiedAt: verification.verifiedAt,
    });
  }

  const receipt: NpmPublicationReceipt = {
    schemaVersion: NPM_PUBLICATION_RECEIPT_SCHEMA_VERSION,
    status: "verified",
    batchId: verifiedBatch.manifest.batchId,
    gitCommitSha: verifiedBatch.manifest.gitCommitSha,
    productVersion: verifiedBatch.manifest.productVersion,
    mode: options.mode,
    registryUrl,
    packages: verifiedPackages,
    verifiedAt: now().toISOString(),
  };

  await writeJsonAtomic(receiptPath, receipt);
  options.stdout?.write(
    `Verified npm publication for ${receipt.productVersion} (batch ${receipt.batchId}); wrote receipt to ${receiptPath}.\n`,
  );

  return {
    batchDir: verifiedBatch.batchDir,
    receiptPath,
    receipt,
  };
}

type ParsedCliArgs =
  | {
      readonly ok: true;
      readonly mode: PublishNpmMode;
      readonly batchDir?: string | undefined;
      readonly expectedBatchId?: string | undefined;
      readonly expectedGitCommitSha?: string | undefined;
      readonly expectedProductVersion?: string | undefined;
      readonly receiptPath?: string | undefined;
      readonly registryUrl?: string | undefined;
      readonly otp?: string | undefined;
      readonly runId?: string | undefined;
      readonly repository?: string | undefined;
      readonly json: boolean;
    }
  | { readonly ok: false; readonly message: string };

function parsePublishNpmCliArgs(argv: readonly string[]): ParsedCliArgs {
  const effectiveArgv = argv[0] === "--" ? argv.slice(1) : argv;
  let mode: PublishNpmMode | undefined;
  let batchDir: string | undefined;
  let expectedBatchId: string | undefined;
  let expectedGitCommitSha: string | undefined;
  let expectedProductVersion: string | undefined;
  let receiptPath: string | undefined;
  let registryUrl: string | undefined;
  let otp: string | undefined;
  let runId: string | undefined;
  let repository: string | undefined;
  let json = false;

  const valueFlags = new Set([
    "--mode",
    "--batch-dir",
    "--expected-batch-id",
    "--expected-commit-sha",
    "--expected-version",
    "--receipt-out",
    "--registry",
    "--otp",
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
      case "--mode":
        if (
          value !== "oidc" &&
          value !== "manual-local" &&
          value !== "verify-only"
        ) {
          return {
            ok: false,
            message: `--mode must be 'oidc', 'manual-local', or 'verify-only', got '${value}'.`,
          };
        }
        mode = value;
        break;
      case "--batch-dir":
        batchDir = value;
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
      case "--receipt-out":
        receiptPath = value;
        break;
      case "--registry":
        registryUrl = value;
        break;
      case "--otp":
        otp = value;
        break;
      case "--run-id":
        runId = value;
        break;
      case "--repository":
        repository = value;
        break;
    }
  }

  if (mode === undefined) {
    return {
      ok: false,
      message: "Missing required --mode <oidc|manual-local|verify-only>.",
    };
  }
  if (otp !== undefined && mode !== "manual-local") {
    return {
      ok: false,
      message: "--otp is only supported in --mode manual-local.",
    };
  }

  return {
    ok: true,
    mode,
    batchDir,
    expectedBatchId,
    expectedGitCommitSha,
    expectedProductVersion,
    receiptPath,
    registryUrl,
    otp,
    runId,
    repository,
    json,
  };
}

/**
 * CLI entry point for `release:publish-npm`. Writes operational guidance and
 * verification output to the provided streams and lets the entrypoint set
 * `process.exitCode` without ever logging secrets or OTP values.
 */
export async function runPublishNpmCli(
  argv: readonly string[] = process.argv.slice(2),
  streams: {
    readonly stdout: Pick<NodeJS.WritableStream, "write">;
    readonly stderr: Pick<NodeJS.WritableStream, "write">;
  } = { stdout: process.stdout, stderr: process.stderr },
  overrides?: Partial<PublishNpmBatchOptions>,
): Promise<number> {
  const parsed = parsePublishNpmCliArgs(argv);
  if (!parsed.ok) {
    streams.stderr.write(
      `${parsed.message}\nUsage: node --conditions=source scripts/release/publish-npm.ts --mode <oidc|manual-local|verify-only> [--batch-dir <dir>] [--expected-batch-id <id>] [--expected-commit-sha <sha>] [--expected-version <version>] [--receipt-out <path>] [--registry <url>] [--otp <code>] [--run-id <id>] [--repository <owner/repo>] [--json]\n`,
    );
    return 2;
  }

  try {
    const result = await publishNpmBatch({
      ...overrides,
      mode: parsed.mode,
      batchDir: parsed.batchDir ?? overrides?.batchDir,
      expectedBatchId: parsed.expectedBatchId ?? overrides?.expectedBatchId,
      expectedGitCommitSha:
        parsed.expectedGitCommitSha ?? overrides?.expectedGitCommitSha,
      expectedProductVersion:
        parsed.expectedProductVersion ?? overrides?.expectedProductVersion,
      receiptPath: parsed.receiptPath ?? overrides?.receiptPath,
      registryUrl: parsed.registryUrl ?? overrides?.registryUrl,
      otp: parsed.otp ?? overrides?.otp,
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
    streams.stderr.write(`release:publish-npm failed: ${message}\n`);
    return 1;
  }
}

const mainFile = process.argv[1];
if (
  mainFile !== undefined &&
  pathToFileURL(path.resolve(mainFile)).href === import.meta.url
) {
  void runPublishNpmCli().then((code) => {
    process.exitCode = code;
  });
}
