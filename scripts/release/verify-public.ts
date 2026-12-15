import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  assertStandaloneComposeDefaults,
  inspectComposeConfig,
  makeStandaloneComposeEnv,
  platformToExpectedArch,
  sha256Digest,
  type AcceptanceHubSpec,
  type HubNodeArch,
  type HubPlatform,
  type HubRuntimeEvidence,
  type HubRuntimeIdentityCheckResult,
  type HubRuntimeInstanceEvidence,
  type HubVerifyPlatformMode,
  type JointArtifactAcceptanceResult,
  type VerifiedPublicAcceptanceInput,
} from "@star/tooling-config/hub-candidates";
import {
  computeSha256,
  computeSha512Sri,
} from "@star/tooling-config/npm-candidates";
import {
  ReleaseBatchError,
  resolveReleaseBatchDir,
  verifyDownloadedReleaseBatch,
  writeJsonAtomic,
  type ReleaseBatchNpmPackage,
  type VerifiedReleaseBatch,
} from "@star/tooling-config/release-batch";

import {
  DEFAULT_NPM_REGISTRY_URL,
  NpmRegistryClient,
  NpmRegistryError,
  compareStrictSemver,
  findHighestPublishedSemver,
  isStrictReleaseSemver,
  type NpmPackumentQueryResult,
} from "./npm-registry-client.ts";
import {
  DEFAULT_OCI_REGISTRY_BASE_URL,
  OciRegistryClient,
  OciRegistryError,
  type OciManifestQueryResult,
} from "./oci-registry-client.ts";

export const DEFAULT_PUBLIC_OCI_REPOSITORY = "boringparts/star-hub";
export const PUBLIC_VERIFICATION_RECEIPT_FILENAME =
  "public-verification-receipt.json";

const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const DEFAULT_NPM_INSTALL_TIMEOUT_MS = 180_000;
const DEFAULT_DOCKER_PULL_TIMEOUT_MS = 300_000;
const DEFAULT_ACCEPTANCE_TIMEOUT_MS = 600_000;
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const SAFE_BASELINE_ENV_KEYS = new Set<string>([
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "DOCKER_HOST",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
]);

const STRIPPED_AUTH_ENV_PATTERNS = [
  /^(?:npm|NODE_AUTH|GITHUB|GH|DOCKER_AUTH)_/iu,
  /^(?:NPM_TOKEN|NODE_AUTH_TOKEN|GITHUB_TOKEN|GH_TOKEN|GH_ENTERPRISE_TOKEN|DOCKER_CONFIG|HOME|USERPROFILE|NODE_OPTIONS)$/iu,
  /(?:TOKEN|AUTH|SECRET|USERCONFIG|GLOBALCONFIG)/u,
];

export type PublicVerificationErrorCode =
  | "PUBLIC_NPM_MISSING"
  | "PUBLIC_NPM_INTEGRITY_MISMATCH"
  | "PUBLIC_NPM_LATEST_INVALID"
  | "PUBLIC_NPM_INSTALL_FAILED"
  | "PUBLIC_NPM_QUERY_FAILED"
  | "PUBLIC_GHCR_UNAUTHORIZED"
  | "PUBLIC_GHCR_MISSING"
  | "PUBLIC_GHCR_PLATFORM_MISSING"
  | "PUBLIC_GHCR_DIGEST_MISMATCH"
  | "PUBLIC_GHCR_LATEST_INVALID"
  | "PUBLIC_GHCR_QUERY_FAILED"
  | "PUBLIC_COMPOSE_INVALID"
  | "PUBLIC_ACCEPTANCE_FAILED";

/**
 * Structured error thrown when anonymous public-consumer verification fails
 * during registry lookup, isolated installation, image pull, or E2E run.
 */
export class PublicVerificationError extends Error {
  readonly code: PublicVerificationErrorCode;
  readonly subject: string | undefined;

  constructor(
    code: PublicVerificationErrorCode,
    message: string,
    options?: {
      readonly subject?: string | undefined;
      readonly cause?: unknown;
    },
  ) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "PublicVerificationError";
    this.code = code;
    this.subject = options?.subject;
  }
}

export type ZeroCredentialEnvironment = {
  readonly rootDir: string;
  readonly homeDir: string;
  readonly npmUserConfigPath: string;
  readonly npmGlobalConfigPath: string;
  readonly npmCacheDir: string;
  readonly dockerConfigDir: string;
  readonly env: Readonly<Record<string, string>>;
  cleanup(): Promise<void>;
};

export type VerifiedPublicNpmPackageReceipt = {
  readonly name: ReleaseBatchNpmPackage["name"];
  readonly version: string;
  readonly expectedIntegrity: string;
  readonly remoteIntegrity: string;
  readonly downloadedIntegrity: string;
  readonly downloadedSha256: string;
  readonly byteLength: number;
  readonly latestDistTag: string;
  readonly tarballUrl: string;
  readonly installDir: string;
  readonly binPath: string;
  readonly installedVersion: string;
};

export type VerifiedPublicOciPlatformReceipt = {
  readonly platform: HubPlatform;
  readonly expectedNodeArch: "x64" | "arm64";
  readonly platformManifestDigest: string;
  readonly imageId: string;
  readonly pulledImageId: string;
  readonly pulledImageRef: string;
  readonly layerCount: number;
};

export type VerifiedPublicOciReceipt = {
  readonly repository: string;
  readonly versionReference: string;
  readonly latestReference: string;
  readonly indexDigest: string;
  readonly latestDigest: string;
  readonly latestMatchedVersion: string;
  readonly platforms: readonly VerifiedPublicOciPlatformReceipt[];
};

export type PublicVerificationReceipt = {
  readonly schemaVersion: 1;
  readonly verifiedAt: string;
  readonly batchId: string;
  readonly gitCommitSha: string;
  readonly productVersion: string;
  readonly platformMode: HubVerifyPlatformMode;
  readonly npmRegistryUrl: string;
  readonly ociRegistryBaseUrl: string;
  readonly ociRepository: string;
  readonly composeSha256: string;
  readonly npmPackages: readonly VerifiedPublicNpmPackageReceipt[];
  readonly oci: VerifiedPublicOciReceipt;
  readonly acceptance: {
    readonly sourceKind: "verified-public";
    readonly productVersion: string;
    readonly platformMode: HubVerifyPlatformMode;
    readonly hubAImageRef: string;
    readonly hubAImageId: string;
    readonly hubBImageRef: string;
    readonly hubBImageId: string;
  };
};

export type DockerPullPlatformInput = {
  readonly registryHost: string;
  readonly repository: string;
  readonly tag: string;
  readonly platform: HubPlatform;
  readonly platformManifestDigest: string;
  readonly expectedImageId: string;
  readonly expectedMultiArchIndexDigest?: string | undefined;
  readonly usePlatformFlag: boolean;
  readonly isolatedEnv: Readonly<Record<string, string>>;
};

export type DockerPullPlatformOutput = {
  readonly imageRef: string;
  readonly pulledImageId: string;
  readonly os: string;
  readonly architecture: string;
};

export type ChildCommandResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type ChildCommandExecutor = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
  },
) => Promise<ChildCommandResult>;

export type DockerPullRunner = (
  input: DockerPullPlatformInput,
) => Promise<DockerPullPlatformOutput>;

export type PublicAcceptanceRunner = (
  input: VerifiedPublicAcceptanceInput,
) => Promise<JointArtifactAcceptanceResult>;

export type VerifyPublicReleaseOptions = {
  readonly batchDir?: string | undefined;
  readonly receiptPath?: string | undefined;
  readonly expectedBatchId?: string | undefined;
  readonly expectedGitCommitSha?: string | undefined;
  readonly expectedProductVersion?: string | undefined;
  readonly expectedPlatformMode?: HubVerifyPlatformMode | undefined;
  readonly allowZeroVersion?: boolean | undefined;
  readonly npmRegistryUrl?: string | undefined;
  readonly ociRegistryBaseUrl?: string | undefined;
  readonly ociRepository?: string | undefined;
  readonly composeUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly parentEnv?: NodeJS.ProcessEnv | undefined;
  readonly tscBinPath?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dockerPullRunner?: DockerPullRunner | undefined;
  readonly acceptanceRunner?: PublicAcceptanceRunner | undefined;
  readonly onDiagnostic?: ((message: string) => void) | undefined;
  readonly now?: (() => Date) | undefined;
};

export type VerifyPublicReleaseResult = {
  readonly receiptPath: string;
  readonly receipt: PublicVerificationReceipt;
  readonly acceptanceResult: JointArtifactAcceptanceResult;
};

type InstalledConsumerResult = {
  readonly installDir: string;
  readonly binPath: string;
  readonly installedVersion: string;
};

type VerifiedOciPublicState = {
  readonly versionReference: string;
  readonly latestReference: string;
  readonly indexDigest: string;
  readonly latestDigest: string;
  readonly latestMatchedVersion: string;
  readonly verifiedPlatforms: readonly {
    readonly platform: HubPlatform;
    readonly expectedNodeArch: "x64" | "arm64";
    readonly platformManifestDigest: string;
    readonly imageId: string;
    readonly layerCount: number;
  }[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveDefaultTscBinPath(): string {
  return path.join(
    REPO_ROOT,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "tsc.cmd" : "tsc",
  );
}

function isPathInsideOrEqual(targetPath: string, rootDir: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isWithinDirectory(childPath: string, parentDir: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childPath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function shouldStripParentEnvKey(key: string): boolean {
  return STRIPPED_AUTH_ENV_PATTERNS.some((pattern) => pattern.test(key));
}

/**
 * Builds an isolated zero-credential process environment backed by fresh empty
 * home, npmrc, npm cache, and Docker config directories, stripping maintainer tokens.
 */
export async function buildZeroCredentialEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
): Promise<ZeroCredentialEnvironment> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "star-public-verify-env-"));
  const homeDir = path.join(rootDir, "home");
  const xdgConfigDir = path.join(rootDir, "xdg-config");
  const xdgDataDir = path.join(rootDir, "xdg-data");
  const xdgCacheDir = path.join(rootDir, "xdg-cache");
  const xdgStateDir = path.join(rootDir, "xdg-state");
  const npmCacheDir = path.join(rootDir, "npm-cache");
  const dockerConfigDir = path.join(rootDir, "docker-config");
  // npm 11 errors if userconfig and globalconfig point to the same path.
  const npmUserConfigPath = path.join(rootDir, "user.npmrc");
  const npmGlobalConfigPath = path.join(rootDir, "global.npmrc");

  await Promise.all([
    mkdir(homeDir, { recursive: true }),
    mkdir(xdgConfigDir, { recursive: true }),
    mkdir(xdgDataDir, { recursive: true }),
    mkdir(xdgCacheDir, { recursive: true }),
    mkdir(xdgStateDir, { recursive: true }),
    mkdir(npmCacheDir, { recursive: true }),
    mkdir(dockerConfigDir, { recursive: true }),
    writeFile(npmUserConfigPath, "", "utf8"),
    writeFile(npmGlobalConfigPath, "", "utf8"),
  ]);

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value === undefined) {
      continue;
    }
    if (!SAFE_BASELINE_ENV_KEYS.has(key) || shouldStripParentEnvKey(key)) {
      continue;
    }
    env[key] = value;
  }

  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.XDG_CONFIG_HOME = xdgConfigDir;
  env.XDG_DATA_HOME = xdgDataDir;
  env.XDG_CACHE_HOME = xdgCacheDir;
  env.XDG_STATE_HOME = xdgStateDir;
  env.NPM_CONFIG_USERCONFIG = npmUserConfigPath;
  env.NPM_CONFIG_GLOBALCONFIG = npmGlobalConfigPath;
  env.NPM_CONFIG_CACHE = npmCacheDir;
  env.NPM_CONFIG_UPDATE_NOTIFIER = "false";
  env.DOCKER_CONFIG = dockerConfigDir;

  return {
    rootDir,
    homeDir,
    npmUserConfigPath,
    npmGlobalConfigPath,
    npmCacheDir,
    dockerConfigDir,
    env,
    async cleanup() {
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

async function runChildCommand(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
  },
): Promise<ChildCommandResult> {
  return await new Promise<ChildCommandResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      child.kill("SIGKILL");
      reject(
        new Error(
          `Command timed out after ${String(options.timeoutMs)}ms: ${command} ${args.join(" ")}`,
        ),
      );
    }, options.timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code === null) {
        reject(
          new Error(
            `Command terminated by signal ${String(signal)}: ${command} ${args.join(" ")}\nstderr: ${stderr}`,
          ),
        );
        return;
      }
      resolve({ exitCode: code, stdout, stderr });
    });
  });
}

function classifyNpmQueryError(
  packageName: string,
  error: unknown,
  fallbackMessage: string,
): PublicVerificationError {
  if (error instanceof PublicVerificationError) {
    return error;
  }
  if (
    error instanceof NpmRegistryError &&
    error.code === "NPM_TARBALL_DOWNLOAD_FAILED" &&
    error.statusCode === 404
  ) {
    return new PublicVerificationError(
      "PUBLIC_NPM_MISSING",
      `${fallbackMessage}: ${error.message}`,
      { subject: packageName, cause: error },
    );
  }
  return new PublicVerificationError(
    "PUBLIC_NPM_QUERY_FAILED",
    `${fallbackMessage}: ${error instanceof Error ? error.message : String(error)}`,
    { subject: packageName, cause: error },
  );
}

async function verifyPublishedNpmVersionTarball(options: {
  readonly client: NpmRegistryClient;
  readonly packageName: string;
  readonly packument: NpmPackumentQueryResult;
  readonly targetVersion: string;
  readonly expectedSha512Integrity?: string | undefined;
  readonly expectedSha256?: string | undefined;
  readonly expectedByteLength?: number | undefined;
  readonly invalidErrorCode:
    | "PUBLIC_NPM_INTEGRITY_MISMATCH"
    | "PUBLIC_NPM_LATEST_INVALID";
  readonly missingErrorCode: "PUBLIC_NPM_MISSING" | "PUBLIC_NPM_LATEST_INVALID";
}): Promise<{
  readonly remoteIntegrity: string;
  readonly downloadedIntegrity: string;
  readonly downloadedSha256: string;
  readonly byteLength: number;
  readonly tarballUrl: string;
}> {
  const versionEntry = options.packument.versions[options.targetVersion];
  if (versionEntry === undefined) {
    throw new PublicVerificationError(
      options.missingErrorCode,
      `Public npm Packument for '${options.packageName}' is missing version '${options.targetVersion}'.`,
      { subject: `${options.packageName}@${options.targetVersion}` },
    );
  }
  const remoteIntegrity = versionEntry.dist.integrity;
  const tarballUrl = versionEntry.dist.tarball;
  if (typeof remoteIntegrity !== "string" || remoteIntegrity.length === 0) {
    throw new PublicVerificationError(
      options.invalidErrorCode,
      `Public npm Packument for '${options.packageName}@${options.targetVersion}' is missing dist.integrity.`,
      { subject: `${options.packageName}@${options.targetVersion}` },
    );
  }
  if (
    options.expectedSha512Integrity !== undefined &&
    remoteIntegrity !== options.expectedSha512Integrity
  ) {
    throw new PublicVerificationError(
      options.invalidErrorCode,
      `Public npm dist.integrity mismatch for '${options.packageName}@${options.targetVersion}': expected ${options.expectedSha512Integrity}, got ${remoteIntegrity}.`,
      { subject: `${options.packageName}@${options.targetVersion}` },
    );
  }
  if (typeof tarballUrl !== "string" || tarballUrl.length === 0) {
    throw new PublicVerificationError(
      options.missingErrorCode,
      `Public npm Packument for '${options.packageName}@${options.targetVersion}' is missing dist.tarball URL.`,
      { subject: `${options.packageName}@${options.targetVersion}` },
    );
  }

  let downloadResult;
  try {
    downloadResult = await options.client.downloadTarball(tarballUrl);
  } catch (error) {
    if (
      options.missingErrorCode === "PUBLIC_NPM_LATEST_INVALID" &&
      error instanceof NpmRegistryError
    ) {
      throw new PublicVerificationError(
        "PUBLIC_NPM_LATEST_INVALID",
        `Failed to download dist-tags.latest tarball '${options.packageName}@${options.targetVersion}': ${error.message}`,
        {
          subject: `${options.packageName}@${options.targetVersion}`,
          cause: error,
        },
      );
    }
    throw classifyNpmQueryError(
      options.packageName,
      error,
      `Failed anonymous tarball download for '${options.packageName}@${options.targetVersion}'`,
    );
  }

  const downloadedIntegrity = computeSha512Sri(downloadResult.bytes);
  const downloadedSha256 = computeSha256(downloadResult.bytes);

  if (downloadedIntegrity !== remoteIntegrity) {
    throw new PublicVerificationError(
      options.invalidErrorCode,
      `Downloaded npm tarball SHA-512 integrity mismatch for '${options.packageName}@${options.targetVersion}': Packument=${remoteIntegrity}, downloaded=${downloadedIntegrity}.`,
      { subject: `${options.packageName}@${options.targetVersion}` },
    );
  }
  if (
    options.expectedSha512Integrity !== undefined &&
    downloadedIntegrity !== options.expectedSha512Integrity
  ) {
    throw new PublicVerificationError(
      options.invalidErrorCode,
      `Downloaded npm tarball SHA-512 integrity mismatch against batch for '${options.packageName}@${options.targetVersion}': batch=${options.expectedSha512Integrity}, downloaded=${downloadedIntegrity}.`,
      { subject: `${options.packageName}@${options.targetVersion}` },
    );
  }
  if (
    options.expectedSha256 !== undefined &&
    downloadedSha256 !== options.expectedSha256
  ) {
    throw new PublicVerificationError(
      options.invalidErrorCode,
      `Downloaded npm tarball SHA-256 mismatch against batch for '${options.packageName}@${options.targetVersion}': batch=${options.expectedSha256}, downloaded=${downloadedSha256}.`,
      { subject: `${options.packageName}@${options.targetVersion}` },
    );
  }
  if (
    options.expectedByteLength !== undefined &&
    downloadResult.byteLength !== options.expectedByteLength
  ) {
    throw new PublicVerificationError(
      options.invalidErrorCode,
      `Downloaded npm tarball byteLength mismatch for '${options.packageName}@${options.targetVersion}': expected ${String(options.expectedByteLength)}, got ${String(downloadResult.byteLength)}.`,
      { subject: `${options.packageName}@${options.targetVersion}` },
    );
  }

  return {
    remoteIntegrity,
    downloadedIntegrity,
    downloadedSha256,
    byteLength: downloadResult.byteLength,
    tarballUrl,
  };
}

async function verifyNpmPackageFromRegistry(options: {
  readonly client: NpmRegistryClient;
  readonly pkg: ReleaseBatchNpmPackage;
  readonly allowZeroVersion: boolean;
}): Promise<{
  readonly remoteIntegrity: string;
  readonly downloadedIntegrity: string;
  readonly downloadedSha256: string;
  readonly byteLength: number;
  readonly latestDistTag: string;
  readonly tarballUrl: string;
}> {
  let packument: NpmPackumentQueryResult;
  try {
    packument = await options.client.fetchPackument(options.pkg.name);
  } catch (error) {
    throw classifyNpmQueryError(
      options.pkg.name,
      error,
      `Anonymous npm Packument query failed for '${options.pkg.name}'`,
    );
  }

  if (!packument.exists) {
    throw new PublicVerificationError(
      "PUBLIC_NPM_MISSING",
      `Public npm package '${options.pkg.name}' returned 404 (not published).`,
      { subject: options.pkg.name },
    );
  }

  const targetVerification = await verifyPublishedNpmVersionTarball({
    client: options.client,
    packageName: options.pkg.name,
    packument,
    targetVersion: options.pkg.version,
    expectedSha512Integrity: options.pkg.sha512Integrity,
    expectedSha256: options.pkg.sha256,
    expectedByteLength: options.pkg.byteLength,
    invalidErrorCode: "PUBLIC_NPM_INTEGRITY_MISMATCH",
    missingErrorCode: "PUBLIC_NPM_MISSING",
  });

  const latestDistTag = packument.distTags.latest;
  if (
    latestDistTag === undefined ||
    latestDistTag.length === 0 ||
    !isStrictReleaseSemver(latestDistTag)
  ) {
    throw new PublicVerificationError(
      "PUBLIC_NPM_LATEST_INVALID",
      `Public npm dist-tags.latest for '${options.pkg.name}' is missing or not strict SemVer: '${String(latestDistTag)}'.`,
      { subject: options.pkg.name },
    );
  }
  if (
    !options.allowZeroVersion &&
    compareStrictSemver(latestDistTag, "0.0.0") === 0
  ) {
    throw new PublicVerificationError(
      "PUBLIC_NPM_LATEST_INVALID",
      `Public npm dist-tags.latest for '${options.pkg.name}' must not point to 0.0.0.`,
      { subject: options.pkg.name },
    );
  }

  const highestPublished = packument.highestPublishedSemver;
  if (
    highestPublished === undefined ||
    compareStrictSemver(options.pkg.version, highestPublished) >= 0
  ) {
    if (latestDistTag !== options.pkg.version) {
      throw new PublicVerificationError(
        "PUBLIC_NPM_LATEST_INVALID",
        `Public npm dist-tags.latest for '${options.pkg.name}' is '${latestDistTag}', expected '${options.pkg.version}' (no higher SemVer exists).`,
        { subject: options.pkg.name },
      );
    }
  } else {
    if (compareStrictSemver(latestDistTag, options.pkg.version) <= 0) {
      throw new PublicVerificationError(
        "PUBLIC_NPM_LATEST_INVALID",
        `Public npm dist-tags.latest for '${options.pkg.name}' regressed to '${latestDistTag}' (must be higher than '${options.pkg.version}').`,
        { subject: options.pkg.name },
      );
    }
    // Verify the referenced higher formal release has an intact tarball too.
    await verifyPublishedNpmVersionTarball({
      client: options.client,
      packageName: options.pkg.name,
      packument,
      targetVersion: latestDistTag,
      invalidErrorCode: "PUBLIC_NPM_LATEST_INVALID",
      missingErrorCode: "PUBLIC_NPM_LATEST_INVALID",
    });
  }

  return {
    ...targetVerification,
    latestDistTag,
  };
}

async function verifyInstalledStarSdkExports(options: {
  readonly installDir: string;
  readonly isolatedEnv: Readonly<Record<string, string>>;
  readonly tscBinPath: string;
}): Promise<void> {
  const runtimeProbeScript = [
    'import assert from "node:assert/strict";',
    'const root = await import("@boringparts/star");',
    'const client = await import("@boringparts/star/client");',
    'assert.equal(typeof root.createStarClient, "function");',
    'assert.equal(typeof client.createStarClient, "function");',
    'assert.equal(typeof client.isStarClientError, "function");',
    'assert.equal(typeof client.StarClientError, "function");',
    "assert.equal(root.createStarClient, client.createStarClient);",
    "assert.equal(root.isStarClientError, client.isStarClientError);",
    "assert.equal(root.StarClientError, client.StarClientError);",
    "const instance = client.createStarClient({ cwd: process.cwd() });",
    'assert.equal(typeof instance.getDaemonStatus, "function");',
  ].join("\n");
  const probeFile = path.join(options.installDir, "verify-sdk-runtime.mjs");
  await writeFile(probeFile, `${runtimeProbeScript}\n`, "utf8");

  const runtimeResult = await runChildCommand(process.execPath, [probeFile], {
    cwd: options.installDir,
    env: options.isolatedEnv,
    timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
  });
  if (runtimeResult.exitCode !== 0) {
    throw new PublicVerificationError(
      "PUBLIC_NPM_INSTALL_FAILED",
      `Installed @boringparts/star SDK runtime parity probe failed:\nstdout: ${runtimeResult.stdout}\nstderr: ${runtimeResult.stderr}`,
      { subject: "@boringparts/star" },
    );
  }

  const consumerTsPath = path.join(options.installDir, "verify-sdk-types.ts");
  const consumerTsSource = `import {
  createStarClient as createRootStarClient,
  isStarClientError,
  StarClientError,
  type CreateSessionResult,
  type DaemonStatusResult,
  type ExportSessionInput,
  type NodeSetupInput,
  type SessionStatusResponse,
  type StarClient,
} from "@boringparts/star";
import { createStarClient } from "@boringparts/star/client";

const clientA: StarClient = createRootStarClient({ cwd: "/tmp" });
const clientB: StarClient = createStarClient({ cwd: "/tmp" });

async function checkConsumerSurface(): Promise<void> {
  const status: DaemonStatusResult = await clientA.getDaemonStatus();
  void status.running;
  const setupInput: NodeSetupInput = {
    hubUrl: "http://127.0.0.1:4310",
    ingestToken: "tok",
  };
  await clientB.configureNode(setupInput);
  const created: CreateSessionResult = await clientA.createSession({
    harness: "mcode",
    model: "acme/shared-model",
    workspace: "inherit",
  });
  const detail: SessionStatusResponse = await clientB.getSessionStatus({
    sessionId: created.session.sessionId,
  });
  void detail.session.summaryStatus;
  const exp: ExportSessionInput = {
    sessionId: created.session.sessionId,
    outputDir: "/tmp/export-out",
    strict: true,
  };
  await clientA.exportSession(exp);
  try {
    await clientB.getStatus({ id: created.session.sessionId });
  } catch (error) {
    if (isStarClientError(error) || error instanceof StarClientError) {
      void error.code;
    }
  }
}

void checkConsumerSurface;
`;
  await writeFile(consumerTsPath, consumerTsSource, "utf8");

  const tsconfigs: readonly {
    readonly filename: string;
    readonly compilerOptions: Record<string, unknown>;
  }[] = [
    {
      filename: "tsconfig.nodenext.json",
      compilerOptions: {
        target: "es2024",
        module: "nodenext",
        moduleResolution: "nodenext",
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        types: [],
      },
    },
    {
      filename: "tsconfig.bundler.json",
      compilerOptions: {
        target: "es2024",
        module: "esnext",
        moduleResolution: "bundler",
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        types: [],
      },
    },
  ];

  if (!existsSync(options.tscBinPath)) {
    throw new PublicVerificationError(
      "PUBLIC_NPM_INSTALL_FAILED",
      `TypeScript compiler binary not found at '${options.tscBinPath}' for standalone consumer check.`,
      { subject: "@boringparts/star" },
    );
  }

  for (const cfg of tsconfigs) {
    await writeFile(
      path.join(options.installDir, cfg.filename),
      `${JSON.stringify({ compilerOptions: cfg.compilerOptions, include: ["verify-sdk-types.ts"] }, null, 2)}\n`,
      "utf8",
    );
    const tscResult = await runChildCommand(
      options.tscBinPath,
      ["-p", cfg.filename, "--noEmit", "--pretty", "false"],
      {
        cwd: options.installDir,
        env: options.isolatedEnv,
        timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
      },
    );
    if (tscResult.exitCode !== 0) {
      throw new PublicVerificationError(
        "PUBLIC_NPM_INSTALL_FAILED",
        `Standalone TypeScript check (${cfg.filename}, skipLibCheck=false, types=[]) failed for @boringparts/star:\nstdout: ${tscResult.stdout}\nstderr: ${tscResult.stderr}`,
        { subject: "@boringparts/star" },
      );
    }
  }
}

async function installAndVerifyPublicNpmConsumer(options: {
  readonly pkg: ReleaseBatchNpmPackage;
  readonly registryUrl: string;
  readonly isolatedEnv: Readonly<Record<string, string>>;
  readonly tscBinPath: string;
  readonly prefix: string;
}): Promise<InstalledConsumerResult> {
  const installDir = await mkdtemp(path.join(tmpdir(), options.prefix));
  const spec = `${options.pkg.name}@${options.pkg.version}`;

  let installRes: ChildCommandResult;
  try {
    installRes = await runChildCommand(
      "npm",
      [
        "install",
        "--no-save",
        "--no-package-lock",
        "--ignore-scripts=false",
        "--no-audit",
        "--no-fund",
        "--registry",
        options.registryUrl,
        spec,
      ],
      {
        cwd: installDir,
        env: options.isolatedEnv,
        timeoutMs: DEFAULT_NPM_INSTALL_TIMEOUT_MS,
      },
    );
  } catch (error) {
    await rm(installDir, { recursive: true, force: true }).catch(
      () => undefined,
    );
    throw new PublicVerificationError(
      "PUBLIC_NPM_INSTALL_FAILED",
      `Independent consumer npm install failed for ${spec}: ${error instanceof Error ? error.message : String(error)}`,
      { subject: spec, cause: error },
    );
  }

  if (installRes.exitCode !== 0) {
    await rm(installDir, { recursive: true, force: true }).catch(
      () => undefined,
    );
    throw new PublicVerificationError(
      "PUBLIC_NPM_INSTALL_FAILED",
      `Independent consumer npm install exited ${String(installRes.exitCode)} for ${spec}:\nstdout: ${installRes.stdout}\nstderr: ${installRes.stderr}`,
      { subject: spec },
    );
  }

  try {
    if (existsSync(path.join(installDir, "node_modules", "@star"))) {
      throw new PublicVerificationError(
        "PUBLIC_NPM_INSTALL_FAILED",
        `Consumer install directory for ${spec} must not contain private node_modules/@star packages.`,
        { subject: spec },
      );
    }

    const binPath = path.join(
      installDir,
      "node_modules",
      ".bin",
      options.pkg.expectedBin,
    );
    if (!existsSync(binPath)) {
      throw new PublicVerificationError(
        "PUBLIC_NPM_INSTALL_FAILED",
        `Missing installed executable '${binPath}' for ${spec}.`,
        { subject: spec },
      );
    }

    const expectedPkgRoot = path.join(
      installDir,
      "node_modules",
      ...options.pkg.name.split("/"),
    );
    const resolvedBinRealpath = realpathSync(binPath);
    const resolvedPkgRealpath = realpathSync(expectedPkgRoot);
    if (!isPathInsideOrEqual(resolvedPkgRealpath, installDir)) {
      throw new PublicVerificationError(
        "PUBLIC_NPM_INSTALL_FAILED",
        `Installed package directory resolves outside isolated consumer root: ${resolvedPkgRealpath}`,
        { subject: spec },
      );
    }
    if (!isWithinDirectory(resolvedBinRealpath, resolvedPkgRealpath)) {
      throw new PublicVerificationError(
        "PUBLIC_NPM_INSTALL_FAILED",
        `Installed binary realpath '${resolvedBinRealpath}' must live inside '${resolvedPkgRealpath}'.`,
        { subject: spec },
      );
    }
    const pkgDirStats = lstatSync(expectedPkgRoot);
    if (pkgDirStats.isSymbolicLink()) {
      throw new PublicVerificationError(
        "PUBLIC_NPM_INSTALL_FAILED",
        `Installed package root '${expectedPkgRoot}' must not be a symlink.`,
        { subject: spec },
      );
    }

    const rawInstalledPkgJson: unknown = JSON.parse(
      await readFile(path.join(expectedPkgRoot, "package.json"), "utf8"),
    );
    const installedPkgName = isRecord(rawInstalledPkgJson)
      ? rawInstalledPkgJson.name
      : undefined;
    const installedPkgVersion = isRecord(rawInstalledPkgJson)
      ? rawInstalledPkgJson.version
      : undefined;
    if (
      installedPkgName !== options.pkg.name ||
      installedPkgVersion !== options.pkg.version
    ) {
      throw new PublicVerificationError(
        "PUBLIC_NPM_INSTALL_FAILED",
        `Installed package.json mismatch in '${expectedPkgRoot}': got ${String(installedPkgName)}@${String(installedPkgVersion)}, expected ${spec}.`,
        { subject: spec },
      );
    }

    const versionRun = await runChildCommand(binPath, ["--version"], {
      cwd: installDir,
      env: options.isolatedEnv,
      timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
    });
    if (versionRun.exitCode !== 0) {
      throw new PublicVerificationError(
        "PUBLIC_NPM_INSTALL_FAILED",
        `'${options.pkg.expectedBin} --version' exited ${String(versionRun.exitCode)}:\nstderr: ${versionRun.stderr}`,
        { subject: spec },
      );
    }
    const versionOutput = versionRun.stdout.trim();
    const expectedVersionBanner = `${options.pkg.expectedBin} ${options.pkg.version}`;
    if (versionOutput !== expectedVersionBanner) {
      throw new PublicVerificationError(
        "PUBLIC_NPM_INSTALL_FAILED",
        `'${options.pkg.expectedBin} --version' printed '${versionOutput}', expected '${expectedVersionBanner}'.`,
        { subject: spec },
      );
    }
    const installedVersion = options.pkg.version;

    if (options.pkg.name === "@boringparts/star") {
      await verifyInstalledStarSdkExports({
        installDir,
        isolatedEnv: options.isolatedEnv,
        tscBinPath: options.tscBinPath,
      });
    }

    return {
      installDir,
      binPath,
      installedVersion,
    };
  } catch (error) {
    await rm(installDir, { recursive: true, force: true }).catch(
      () => undefined,
    );
    if (error instanceof PublicVerificationError) {
      throw error;
    }
    throw new PublicVerificationError(
      "PUBLIC_NPM_INSTALL_FAILED",
      `Post-install verification failed for ${spec}: ${error instanceof Error ? error.message : String(error)}`,
      { subject: spec, cause: error },
    );
  }
}

function classifyOciError(
  repository: string,
  reference: string,
  error: unknown,
  fallbackMessage: string,
): PublicVerificationError {
  if (error instanceof PublicVerificationError) {
    return error;
  }
  if (error instanceof OciRegistryError) {
    if (error.code === "OCI_AUTH_REJECTED") {
      return new PublicVerificationError(
        "PUBLIC_GHCR_UNAUTHORIZED",
        `${fallbackMessage}: anonymous GHCR access rejected (${error.message}).`,
        { subject: `${repository}:${reference}`, cause: error },
      );
    }
    if (error.code === "OCI_DIGEST_MISMATCH") {
      return new PublicVerificationError(
        "PUBLIC_GHCR_DIGEST_MISMATCH",
        `${fallbackMessage}: ${error.message}`,
        { subject: `${repository}:${reference}`, cause: error },
      );
    }
    if (error.code === "OCI_UNEXPECTED_STATUS" && error.statusCode === 404) {
      return new PublicVerificationError(
        "PUBLIC_GHCR_MISSING",
        `${fallbackMessage}: ${error.message}`,
        { subject: `${repository}:${reference}`, cause: error },
      );
    }
  }
  return new PublicVerificationError(
    "PUBLIC_GHCR_QUERY_FAILED",
    `${fallbackMessage}: ${error instanceof Error ? error.message : String(error)}`,
    { subject: `${repository}:${reference}`, cause: error },
  );
}

async function fetchManifestAnonymously(options: {
  readonly client: OciRegistryClient;
  readonly repository: string;
  readonly reference: string;
  readonly expectedDigest?: string | undefined;
}): Promise<OciManifestQueryResult> {
  try {
    return await options.client.getManifest({
      repository: options.repository,
      reference: options.reference,
      expectedDigest: options.expectedDigest,
    });
  } catch (error) {
    throw classifyOciError(
      options.repository,
      options.reference,
      error,
      `Failed anonymous OCI manifest lookup for '${options.repository}:${options.reference}'`,
    );
  }
}

async function verifySinglePlatformManifestAndBlobs(options: {
  readonly client: OciRegistryClient;
  readonly repository: string;
  readonly referenceLabel: string;
  readonly platform: HubPlatform;
  readonly expectedPlatformManifestDigest?: string | undefined;
  readonly expectedImageId?: string | undefined;
  readonly manifestResult?: OciManifestQueryResult | undefined;
}): Promise<{
  readonly platformManifestDigest: string;
  readonly imageId: string;
  readonly layerCount: number;
}> {
  const manifestResp =
    options.manifestResult ??
    (await fetchManifestAnonymously({
      client: options.client,
      repository: options.repository,
      reference:
        options.expectedPlatformManifestDigest ?? options.referenceLabel,
      expectedDigest: options.expectedPlatformManifestDigest,
    }));

  if (!manifestResp.exists) {
    throw new PublicVerificationError(
      "PUBLIC_GHCR_MISSING",
      `Missing OCI manifest '${options.expectedPlatformManifestDigest ?? options.referenceLabel}' (${options.platform}) in '${options.repository}'.`,
      { subject: `${options.repository}@${options.platform}` },
    );
  }

  if (
    options.expectedPlatformManifestDigest !== undefined &&
    manifestResp.digest !== options.expectedPlatformManifestDigest
  ) {
    throw new PublicVerificationError(
      "PUBLIC_GHCR_DIGEST_MISMATCH",
      `OCI manifest digest mismatch for ${options.platform}: expected ${options.expectedPlatformManifestDigest}, got ${manifestResp.digest}.`,
      { subject: `${options.repository}@${options.platform}` },
    );
  }

  const configDesc = manifestResp.payload.config;
  const configDigest = isRecord(configDesc) ? configDesc.digest : undefined;
  if (typeof configDigest !== "string" || !configDigest.startsWith("sha256:")) {
    throw new PublicVerificationError(
      "PUBLIC_GHCR_DIGEST_MISMATCH",
      `OCI platform manifest '${manifestResp.digest}' (${options.platform}) is missing a valid config digest.`,
      { subject: `${options.repository}@${options.platform}` },
    );
  }
  if (
    options.expectedImageId !== undefined &&
    configDigest !== options.expectedImageId
  ) {
    throw new PublicVerificationError(
      "PUBLIC_GHCR_DIGEST_MISMATCH",
      `OCI config.digest mismatch for ${options.platform}: expected imageId ${options.expectedImageId}, got ${configDigest}.`,
      { subject: `${options.repository}@${options.platform}` },
    );
  }

  let configBlob;
  try {
    configBlob = await options.client.getBlob({
      repository: options.repository,
      digest: configDigest,
      verifyDigest: true,
    });
  } catch (error) {
    throw classifyOciError(
      options.repository,
      configDigest,
      error,
      `Failed anonymous OCI config blob fetch for ${options.platform}`,
    );
  }
  if (!configBlob.exists) {
    throw new PublicVerificationError(
      "PUBLIC_GHCR_MISSING",
      `OCI config blob '${configDigest}' (${options.platform}) returned 404 anonymously.`,
      { subject: `${options.repository}@${configDigest}` },
    );
  }

  const archInfo = platformToExpectedArch(options.platform);
  let parsedConfig: unknown;
  try {
    parsedConfig = JSON.parse(configBlob.bytes.toString("utf8")) as unknown;
  } catch (error) {
    throw new PublicVerificationError(
      "PUBLIC_GHCR_DIGEST_MISMATCH",
      `Malformed OCI config JSON for ${options.platform}: ${error instanceof Error ? error.message : String(error)}`,
      { subject: `${options.repository}@${configDigest}`, cause: error },
    );
  }
  if (
    !isRecord(parsedConfig) ||
    parsedConfig.os !== archInfo.os ||
    parsedConfig.architecture !== archInfo.architecture
  ) {
    throw new PublicVerificationError(
      "PUBLIC_GHCR_DIGEST_MISMATCH",
      `OCI config os/architecture mismatch for ${options.platform}: got ${isRecord(parsedConfig) ? `${String(parsedConfig.os)}/${String(parsedConfig.architecture)}` : "non-object"}.`,
      { subject: `${options.repository}@${configDigest}` },
    );
  }

  const layers = manifestResp.payload.layers;
  if (!Array.isArray(layers) || layers.length === 0) {
    throw new PublicVerificationError(
      "PUBLIC_GHCR_MISSING",
      `OCI platform manifest '${manifestResp.digest}' (${options.platform}) has no layers.`,
      { subject: `${options.repository}@${manifestResp.digest}` },
    );
  }

  for (const [idx, layer] of layers.entries()) {
    if (!isRecord(layer) || typeof layer.digest !== "string") {
      throw new PublicVerificationError(
        "PUBLIC_GHCR_QUERY_FAILED",
        `OCI platform manifest '${manifestResp.digest}' (${options.platform}) has malformed layer[${String(idx)}].`,
        { subject: `${options.repository}@${manifestResp.digest}` },
      );
    }
    let layerHead;
    try {
      layerHead = await options.client.headBlob({
        repository: options.repository,
        digest: layer.digest,
      });
    } catch (error) {
      throw classifyOciError(
        options.repository,
        layer.digest,
        error,
        `Failed anonymous OCI layer HEAD for ${layer.digest} (${options.platform})`,
      );
    }
    if (!layerHead.exists) {
      throw new PublicVerificationError(
        "PUBLIC_GHCR_MISSING",
        `OCI layer blob '${layer.digest}' (${options.platform}) returned 404 anonymously.`,
        { subject: `${options.repository}@${layer.digest}` },
      );
    }
  }

  return {
    platformManifestDigest: manifestResp.digest,
    imageId: configDigest,
    layerCount: layers.length,
  };
}

function findMatchingPlatformDescriptor(
  descriptors: readonly unknown[],
  platform: HubPlatform,
): { readonly digest: string } | undefined {
  const archInfo = platformToExpectedArch(platform);
  for (const entry of descriptors) {
    if (!isRecord(entry) || !isRecord(entry.platform)) {
      continue;
    }
    if (
      entry.platform.os === archInfo.os &&
      entry.platform.architecture === archInfo.architecture &&
      typeof entry.digest === "string"
    ) {
      return { digest: entry.digest };
    }
  }
  return undefined;
}

async function verifyOciRegistryPublicState(options: {
  readonly client: OciRegistryClient;
  readonly batch: VerifiedReleaseBatch;
  readonly repository: string;
  readonly allowZeroVersion: boolean;
}): Promise<VerifiedOciPublicState> {
  const { batch, repository } = options;
  const versionRef = batch.manifest.productVersion;
  const expectedPlatforms = batch.manifest.hub.platforms;
  const versionResp = await fetchManifestAnonymously({
    client: options.client,
    repository,
    reference: versionRef,
  });

  if (!versionResp.exists) {
    throw new PublicVerificationError(
      "PUBLIC_GHCR_MISSING",
      `Public OCI reference '${repository}:${versionRef}' returned 404 anonymously.`,
      { subject: `${repository}:${versionRef}` },
    );
  }

  const verifiedPlatforms: Array<{
    readonly platform: HubPlatform;
    readonly expectedNodeArch: "x64" | "arm64";
    readonly platformManifestDigest: string;
    readonly imageId: string;
    readonly layerCount: number;
  }> = [];

  if (batch.manifest.verification.platformMode === "dual") {
    const descriptors = Array.isArray(versionResp.payload.manifests)
      ? versionResp.payload.manifests
      : undefined;
    if (descriptors === undefined) {
      throw new PublicVerificationError(
        "PUBLIC_GHCR_PLATFORM_MISSING",
        `Public OCI reference '${repository}:${versionRef}' is not a multi-arch OCI image index (missing manifests array).`,
        { subject: `${repository}:${versionRef}` },
      );
    }

    // Check dual-platform completeness before comparing index digest so missing
    // linux/arm64 surfaces cleanly as PUBLIC_GHCR_PLATFORM_MISSING.
    const matchedDescriptors = new Map<HubPlatform, string>();
    for (const expectedPlatform of ["linux/amd64", "linux/arm64"] as const) {
      const desc = findMatchingPlatformDescriptor(
        descriptors,
        expectedPlatform,
      );
      if (desc === undefined) {
        throw new PublicVerificationError(
          "PUBLIC_GHCR_PLATFORM_MISSING",
          `Public OCI index '${repository}:${versionRef}' is missing required platform '${expectedPlatform}'.`,
          { subject: `${repository}:${versionRef}` },
        );
      }
      matchedDescriptors.set(expectedPlatform, desc.digest);
    }

    if (
      batch.manifest.hub.multiArchIndexDigest !== undefined &&
      versionResp.digest !== batch.manifest.hub.multiArchIndexDigest
    ) {
      throw new PublicVerificationError(
        "PUBLIC_GHCR_DIGEST_MISMATCH",
        `Public OCI multi-arch index digest mismatch for '${repository}:${versionRef}': expected ${batch.manifest.hub.multiArchIndexDigest}, got ${versionResp.digest}.`,
        { subject: `${repository}:${versionRef}` },
      );
    }

    for (const expected of expectedPlatforms) {
      const descriptorDigest = matchedDescriptors.get(expected.platform);
      if (descriptorDigest !== expected.platformManifestDigest) {
        throw new PublicVerificationError(
          "PUBLIC_GHCR_DIGEST_MISMATCH",
          `Public OCI descriptor for '${expected.platform}' points to ${String(descriptorDigest)}, expected ${expected.platformManifestDigest}.`,
          { subject: `${repository}:${versionRef}` },
        );
      }
      const platformChecked = await verifySinglePlatformManifestAndBlobs({
        client: options.client,
        repository,
        referenceLabel: expected.platformManifestDigest,
        platform: expected.platform,
        expectedPlatformManifestDigest: expected.platformManifestDigest,
        expectedImageId: expected.imageId,
      });
      verifiedPlatforms.push({
        platform: expected.platform,
        expectedNodeArch: expected.expectedNodeArch,
        platformManifestDigest: platformChecked.platformManifestDigest,
        imageId: platformChecked.imageId,
        layerCount: platformChecked.layerCount,
      });
    }
  } else {
    const nativeSpec = expectedPlatforms[0];
    if (nativeSpec === undefined) {
      throw new PublicVerificationError(
        "PUBLIC_GHCR_MISSING",
        `Release batch has no expected Hub platform entries.`,
        { subject: repository },
      );
    }
    const descriptors = Array.isArray(versionResp.payload.manifests)
      ? versionResp.payload.manifests
      : undefined;
    if (descriptors !== undefined) {
      const desc = findMatchingPlatformDescriptor(
        descriptors,
        nativeSpec.platform,
      );
      if (desc === undefined) {
        throw new PublicVerificationError(
          "PUBLIC_GHCR_PLATFORM_MISSING",
          `Public OCI index '${repository}:${versionRef}' is missing platform '${nativeSpec.platform}'.`,
          { subject: `${repository}:${versionRef}` },
        );
      }
      if (desc.digest !== nativeSpec.platformManifestDigest) {
        throw new PublicVerificationError(
          "PUBLIC_GHCR_DIGEST_MISMATCH",
          `Public OCI descriptor digest mismatch for '${nativeSpec.platform}': expected ${nativeSpec.platformManifestDigest}, got ${desc.digest}.`,
          { subject: `${repository}:${versionRef}` },
        );
      }
      const platformChecked = await verifySinglePlatformManifestAndBlobs({
        client: options.client,
        repository,
        referenceLabel: nativeSpec.platformManifestDigest,
        platform: nativeSpec.platform,
        expectedPlatformManifestDigest: nativeSpec.platformManifestDigest,
        expectedImageId: nativeSpec.imageId,
      });
      verifiedPlatforms.push({
        platform: nativeSpec.platform,
        expectedNodeArch: nativeSpec.expectedNodeArch,
        platformManifestDigest: platformChecked.platformManifestDigest,
        imageId: platformChecked.imageId,
        layerCount: platformChecked.layerCount,
      });
    } else {
      const platformChecked = await verifySinglePlatformManifestAndBlobs({
        client: options.client,
        repository,
        referenceLabel: versionRef,
        platform: nativeSpec.platform,
        expectedPlatformManifestDigest: nativeSpec.platformManifestDigest,
        expectedImageId: nativeSpec.imageId,
        manifestResult: versionResp,
      });
      verifiedPlatforms.push({
        platform: nativeSpec.platform,
        expectedNodeArch: nativeSpec.expectedNodeArch,
        platformManifestDigest: platformChecked.platformManifestDigest,
        imageId: platformChecked.imageId,
        layerCount: platformChecked.layerCount,
      });
    }
  }

  // Verify :latest cannot regress or expose unverified content.
  let tagList;
  try {
    tagList = await options.client.listTags({ repository });
  } catch (error) {
    throw classifyOciError(
      options.repository,
      "tags/list",
      error,
      `Failed anonymous OCI tag listing for '${repository}'`,
    );
  }

  const highestTag = findHighestPublishedSemver(tagList.tags);
  const latestResp = await fetchManifestAnonymously({
    client: options.client,
    repository,
    reference: "latest",
  });
  if (!latestResp.exists) {
    throw new PublicVerificationError(
      "PUBLIC_GHCR_LATEST_INVALID",
      `Public OCI reference '${repository}:latest' returned 404 anonymously.`,
      { subject: `${repository}:latest` },
    );
  }

  let latestMatchedVersion = versionRef;
  if (
    highestTag === undefined ||
    compareStrictSemver(versionRef, highestTag) >= 0
  ) {
    if (latestResp.digest !== versionResp.digest) {
      throw new PublicVerificationError(
        "PUBLIC_GHCR_LATEST_INVALID",
        `Public OCI '${repository}:latest' digest (${latestResp.digest}) does not match '${versionRef}' (${versionResp.digest}).`,
        { subject: `${repository}:latest` },
      );
    }
  } else {
    if (
      !options.allowZeroVersion &&
      compareStrictSemver(highestTag, "0.0.0") === 0
    ) {
      throw new PublicVerificationError(
        "PUBLIC_GHCR_LATEST_INVALID",
        `Public OCI highest SemVer tag '${highestTag}' cannot be 0.0.0.`,
        { subject: `${repository}:latest` },
      );
    }
    if (latestResp.digest === versionResp.digest) {
      throw new PublicVerificationError(
        "PUBLIC_GHCR_LATEST_INVALID",
        `Public OCI '${repository}:latest' digest (${latestResp.digest}) regressed to backport '${versionRef}' while higher release '${highestTag}' exists.`,
        { subject: `${repository}:latest` },
      );
    }

    const higherTags = tagList.tags
      .filter(
        (tag) =>
          isStrictReleaseSemver(tag) &&
          compareStrictSemver(tag, versionRef) > 0,
      )
      .toSorted(compareStrictSemver)
      .toReversed();

    let matchedHigherTag: string | undefined;
    for (const higherTag of higherTags) {
      const higherResp = await fetchManifestAnonymously({
        client: options.client,
        repository,
        reference: higherTag,
      });
      if (higherResp.exists && higherResp.digest === latestResp.digest) {
        matchedHigherTag = higherTag;
        break;
      }
    }
    if (matchedHigherTag === undefined) {
      throw new PublicVerificationError(
        "PUBLIC_GHCR_LATEST_INVALID",
        `Public OCI '${repository}:latest' digest (${latestResp.digest}) does not match any published release higher than '${versionRef}' (${higherTags.join(", ")}); possible :latest regression.`,
        { subject: `${repository}:latest` },
      );
    }
    if (batch.manifest.verification.platformMode === "dual") {
      const latestDescriptors = Array.isArray(latestResp.payload.manifests)
        ? latestResp.payload.manifests
        : undefined;
      if (latestDescriptors === undefined) {
        throw new PublicVerificationError(
          "PUBLIC_GHCR_LATEST_INVALID",
          `Public OCI '${repository}:latest' (${matchedHigherTag}) is not a multi-arch OCI image index.`,
          { subject: `${repository}:latest` },
        );
      }
      for (const reqPlatform of ["linux/amd64", "linux/arm64"] as const) {
        const desc = findMatchingPlatformDescriptor(
          latestDescriptors,
          reqPlatform,
        );
        if (desc === undefined) {
          throw new PublicVerificationError(
            "PUBLIC_GHCR_LATEST_INVALID",
            `Public OCI '${repository}:latest' (${matchedHigherTag}) is missing platform '${reqPlatform}'.`,
            { subject: `${repository}:latest` },
          );
        }
        await verifySinglePlatformManifestAndBlobs({
          client: options.client,
          repository,
          referenceLabel: desc.digest,
          platform: reqPlatform,
          expectedPlatformManifestDigest: desc.digest,
        });
      }
    } else if (Array.isArray(latestResp.payload.manifests)) {
      const reqPlatform = verifiedPlatforms[0]?.platform ?? "linux/amd64";
      const desc = findMatchingPlatformDescriptor(
        latestResp.payload.manifests,
        reqPlatform,
      );
      if (desc === undefined) {
        throw new PublicVerificationError(
          "PUBLIC_GHCR_LATEST_INVALID",
          `Public OCI '${repository}:latest' (${matchedHigherTag}) is missing platform '${reqPlatform}'.`,
          { subject: `${repository}:latest` },
        );
      }
    }
    latestMatchedVersion = matchedHigherTag;
  }

  return {
    versionReference: `${repository}:${versionRef}`,
    latestReference: `${repository}:latest`,
    indexDigest: versionResp.digest,
    latestDigest: latestResp.digest,
    latestMatchedVersion,
    verifiedPlatforms,
  };
}

function classifyDockerPullError(
  subject: string,
  args: readonly string[],
  result: ChildCommandResult,
): PublicVerificationError {
  const stderr = result.stderr;
  let code: PublicVerificationErrorCode = "PUBLIC_GHCR_QUERY_FAILED";
  if (/(?:unauthorized|denied|authentication required)/iu.test(stderr)) {
    code = "PUBLIC_GHCR_UNAUTHORIZED";
  } else if (/(?:manifest unknown|not found)/iu.test(stderr)) {
    code = "PUBLIC_GHCR_MISSING";
  }
  return new PublicVerificationError(
    code,
    `Anonymous 'docker ${args.join(" ")}' failed (exit ${String(result.exitCode)}):\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
    { subject },
  );
}

async function inspectAndVerifyPulledImage(options: {
  readonly imageRef: string;
  readonly platform: HubPlatform;
  readonly expectedImageId: string;
  readonly expectedPlatformManifestDigest: string;
  readonly expectedMultiArchIndexDigest?: string | undefined;
  readonly allowMultiArchIndexMatch: boolean;
  readonly isolatedEnv: Readonly<Record<string, string>>;
  readonly execCommand: ChildCommandExecutor;
}): Promise<DockerPullPlatformOutput> {
  const inspectRes = await options.execCommand(
    "docker",
    [
      "image",
      "inspect",
      "--format",
      "{{.Id}}|{{.Os}}|{{.Architecture}}",
      options.imageRef,
    ],
    {
      cwd: process.cwd(),
      env: options.isolatedEnv,
      timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
    },
  );
  if (inspectRes.exitCode !== 0) {
    throw new PublicVerificationError(
      "PUBLIC_GHCR_MISSING",
      `Failed to inspect pulled image '${options.imageRef}': ${inspectRes.stderr}`,
      { subject: options.imageRef },
    );
  }

  const [observedImageId = "", observedOs = "", observedArchitecture = ""] =
    inspectRes.stdout.trim().split("|");
  const expectedArch = platformToExpectedArch(options.platform);

  const matchedConfigId = observedImageId === options.expectedImageId;
  const matchedPlatformManifest =
    observedImageId === options.expectedPlatformManifestDigest;
  const matchedMultiArchIndex =
    options.allowMultiArchIndexMatch &&
    options.expectedMultiArchIndexDigest !== undefined &&
    observedImageId === options.expectedMultiArchIndexDigest;

  if (!matchedConfigId && !matchedPlatformManifest && !matchedMultiArchIndex) {
    throw new PublicVerificationError(
      "PUBLIC_GHCR_DIGEST_MISMATCH",
      `Pulled container image ID mismatch for '${options.imageRef}' (${options.platform}): expected ${options.expectedImageId} (or platform manifest ${options.expectedPlatformManifestDigest}${options.allowMultiArchIndexMatch && options.expectedMultiArchIndexDigest !== undefined ? `, or index ${options.expectedMultiArchIndexDigest}` : ""}), got ${observedImageId}.`,
      { subject: options.imageRef },
    );
  }

  const hasNonEmptyPlatform =
    observedOs.length > 0 || observedArchitecture.length > 0;
  if (
    (!matchedMultiArchIndex || hasNonEmptyPlatform) &&
    (observedOs !== expectedArch.os ||
      observedArchitecture !== expectedArch.architecture)
  ) {
    throw new PublicVerificationError(
      "PUBLIC_GHCR_DIGEST_MISMATCH",
      `Pulled container image OS/architecture mismatch for '${options.imageRef}': expected ${expectedArch.os}/${expectedArch.architecture}, got ${observedOs}/${observedArchitecture}.`,
      { subject: options.imageRef },
    );
  }

  return {
    imageRef: options.imageRef,
    pulledImageId: options.expectedImageId,
    os: expectedArch.os,
    architecture: expectedArch.architecture,
  };
}

/**
 * Default container puller using an isolated zero-credential `DOCKER_CONFIG`.
 * When `usePlatformFlag` is enabled, pulls `--platform <arch> <tagRef>`,
 * immediately verifies its image ID (or containerd manifest/index digest) and
 * OS/architecture before pulling the immutable `@<platformManifestDigest>` ref
 * (so subsequent host-arch `:tag` pulls under overlay2 do not overwrite the
 * local reference), and verifies the pinned digest ref as well.
 */
export async function defaultDockerPullRunner(
  input: DockerPullPlatformInput,
  execCommand: ChildCommandExecutor = runChildCommand,
): Promise<DockerPullPlatformOutput> {
  const tagRef = `${input.registryHost}/${input.repository}:${input.tag}`;
  const digestRef = `${input.registryHost}/${input.repository}@${input.platformManifestDigest}`;

  if (input.usePlatformFlag) {
    const tagPullArgs = ["pull", "--platform", input.platform, tagRef];
    const tagPullRes = await execCommand("docker", tagPullArgs, {
      cwd: process.cwd(),
      env: input.isolatedEnv,
      timeoutMs: DEFAULT_DOCKER_PULL_TIMEOUT_MS,
    });
    if (tagPullRes.exitCode !== 0) {
      throw classifyDockerPullError(tagRef, tagPullArgs, tagPullRes);
    }

    await inspectAndVerifyPulledImage({
      imageRef: tagRef,
      platform: input.platform,
      expectedImageId: input.expectedImageId,
      expectedPlatformManifestDigest: input.platformManifestDigest,
      expectedMultiArchIndexDigest: input.expectedMultiArchIndexDigest,
      allowMultiArchIndexMatch: true,
      isolatedEnv: input.isolatedEnv,
      execCommand,
    });

    // Pin the immutable digest ref so a subsequent host-arch :tag pull
    // leaves an intact local reference for dual-arch Compose execution.
    const digestPullArgs = ["pull", "--platform", input.platform, digestRef];
    const digestPullRes = await execCommand("docker", digestPullArgs, {
      cwd: process.cwd(),
      env: input.isolatedEnv,
      timeoutMs: DEFAULT_DOCKER_PULL_TIMEOUT_MS,
    });
    if (digestPullRes.exitCode !== 0) {
      throw classifyDockerPullError(digestRef, digestPullArgs, digestPullRes);
    }

    return await inspectAndVerifyPulledImage({
      imageRef: digestRef,
      platform: input.platform,
      expectedImageId: input.expectedImageId,
      expectedPlatformManifestDigest: input.platformManifestDigest,
      expectedMultiArchIndexDigest: input.expectedMultiArchIndexDigest,
      allowMultiArchIndexMatch: false,
      isolatedEnv: input.isolatedEnv,
      execCommand,
    });
  }

  const pullArgs = ["pull", tagRef];
  const pullRes = await execCommand("docker", pullArgs, {
    cwd: process.cwd(),
    env: input.isolatedEnv,
    timeoutMs: DEFAULT_DOCKER_PULL_TIMEOUT_MS,
  });
  if (pullRes.exitCode !== 0) {
    throw classifyDockerPullError(tagRef, pullArgs, pullRes);
  }

  return await inspectAndVerifyPulledImage({
    imageRef: tagRef,
    platform: input.platform,
    expectedImageId: input.expectedImageId,
    expectedPlatformManifestDigest: input.platformManifestDigest,
    expectedMultiArchIndexDigest: input.expectedMultiArchIndexDigest,
    allowMultiArchIndexMatch: true,
    isolatedEnv: input.isolatedEnv,
    execCommand,
  });
}

/**
 * Builds the child environment for `@star/e2e#release:joint-acceptance` from
 * the zero-credential environment, preserving non-credential container bind/IPC
 * hints (`STAR_TEST_HUB_BIND_HOST`, `REMOTE_CONTAINERS_IPC`) alongside
 * `DOCKER_HOST` / `DOCKER_TLS_VERIFY` / `DOCKER_CERT_PATH`.
 */
export function buildAcceptanceSubprocessEnv(
  isolatedEnv: Readonly<Record<string, string>>,
  parentEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = { ...isolatedEnv };
  for (const key of [
    "STAR_TEST_HUB_BIND_HOST",
    "REMOTE_CONTAINERS_IPC",
  ] as const) {
    const value = parentEnv[key]?.trim();
    if (
      value !== undefined &&
      value.length > 0 &&
      !shouldStripParentEnvKey(key)
    ) {
      env[key] = value;
    }
  }
  return env;
}

function requireStringField(
  record: Record<string, unknown>,
  field: string,
  subject: string,
): string {
  const value = record[field];
  if (typeof value !== "string") {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      `Acceptance result JSON field '${field}' must be a string.`,
      { subject },
    );
  }
  return value;
}

function requirePlatformField(
  record: Record<string, unknown>,
  field: string,
  subject: string,
): HubPlatform {
  const value = record[field];
  if (value !== "linux/amd64" && value !== "linux/arm64") {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      `Acceptance result JSON field '${field}' must be 'linux/amd64' or 'linux/arm64'.`,
      { subject },
    );
  }
  return value;
}

function requireNodeArchField(
  record: Record<string, unknown>,
  field: string,
  subject: string,
): HubNodeArch {
  const value = record[field];
  if (value !== "x64" && value !== "arm64") {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      `Acceptance result JSON field '${field}' must be 'x64' or 'arm64'.`,
      { subject },
    );
  }
  return value;
}

function requireBooleanField(
  record: Record<string, unknown>,
  field: string,
  subject: string,
): boolean {
  const value = record[field];
  if (typeof value !== "boolean") {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      `Acceptance result JSON field '${field}' must be a boolean.`,
      { subject },
    );
  }
  return value;
}

function parseHubIdentityCheck(
  raw: unknown,
  label: string,
  subject: string,
): HubRuntimeIdentityCheckResult {
  if (!isRecord(raw)) {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      `Acceptance result JSON '${label}' must be an object.`,
      { subject },
    );
  }
  if (raw.expectedServiceName !== "@star/api") {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      `Acceptance result JSON '${label}.expectedServiceName' must be '@star/api'.`,
      { subject },
    );
  }
  return {
    instance: requireStringField(raw, "instance", subject),
    containerId: requireStringField(raw, "containerId", subject),
    expectedImageId: requireStringField(raw, "expectedImageId", subject),
    observedImageId: requireStringField(raw, "observedImageId", subject),
    expectedPlatform: requirePlatformField(raw, "expectedPlatform", subject),
    expectedNodeArch: requireNodeArchField(raw, "expectedNodeArch", subject),
    observedPlatform: requireStringField(raw, "observedPlatform", subject),
    observedNodeArch: requireStringField(raw, "observedNodeArch", subject),
    expectedServiceName: "@star/api",
    observedServiceName: requireStringField(
      raw,
      "observedServiceName",
      subject,
    ),
    expectedServiceVersion: requireStringField(
      raw,
      "expectedServiceVersion",
      subject,
    ),
    observedServiceVersion: requireStringField(
      raw,
      "observedServiceVersion",
      subject,
    ),
    platformManifestDigest: requireStringField(
      raw,
      "platformManifestDigest",
      subject,
    ),
    localTag: requireStringField(raw, "localTag", subject),
    verifiedAt: requireStringField(raw, "verifiedAt", subject),
  };
}

function parseHubRuntimeInstanceEvidence(
  raw: unknown,
  index: number,
  subject: string,
): HubRuntimeInstanceEvidence {
  if (!isRecord(raw)) {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      `Acceptance result runtimeEvidence.hubRuntimeInstances[${String(index)}] must be an object.`,
      { subject },
    );
  }
  if (raw.instance !== "hubA" && raw.instance !== "hubB") {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      `Acceptance result runtimeEvidence.hubRuntimeInstances[${String(index)}].instance must be 'hubA' or 'hubB'.`,
      { subject },
    );
  }
  return {
    instance: raw.instance,
    platform: requirePlatformField(raw, "platform", subject),
    expectedNodeArch: requireNodeArchField(raw, "expectedNodeArch", subject),
    observedPlatform: requireStringField(raw, "observedPlatform", subject),
    observedNodeArch: requireStringField(raw, "observedNodeArch", subject),
    observedServiceName: requireStringField(
      raw,
      "observedServiceName",
      subject,
    ),
    observedServiceVersion: requireStringField(
      raw,
      "observedServiceVersion",
      subject,
    ),
    expectedImageId: requireStringField(raw, "expectedImageId", subject),
    observedImageId: requireStringField(raw, "observedImageId", subject),
    platformManifestDigest: requireStringField(
      raw,
      "platformManifestDigest",
      subject,
    ),
    localTag: requireStringField(raw, "localTag", subject),
    verifiedAtStartup: requireBooleanField(raw, "verifiedAtStartup", subject),
    verifiedAfterRestart: requireBooleanField(
      raw,
      "verifiedAfterRestart",
      subject,
    ),
    ingestRestartQueryExportPassed: requireBooleanField(
      raw,
      "ingestRestartQueryExportPassed",
      subject,
    ),
  };
}

function parseHubRuntimeEvidence(
  raw: unknown,
  expected: VerifiedPublicAcceptanceInput,
): HubRuntimeEvidence {
  const subject = expected.productVersion;
  if (!isRecord(raw) || raw.schemaVersion !== 1) {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      "Acceptance result runtimeEvidence must be an object with schemaVersion=1.",
      { subject },
    );
  }
  const platformMode = raw.platformMode;
  if (platformMode !== "native" && platformMode !== "dual") {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      `Invalid runtimeEvidence.platformMode '${String(platformMode)}'.`,
      { subject },
    );
  }
  if (!Array.isArray(raw.hubRuntimeInstances)) {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      "Acceptance result runtimeEvidence.hubRuntimeInstances must be an array.",
      { subject },
    );
  }
  return {
    schemaVersion: 1,
    generatedAt: requireStringField(raw, "generatedAt", subject),
    platformMode,
    productVersion: requireStringField(raw, "productVersion", subject),
    composeSha256: requireStringField(raw, "composeSha256", subject),
    ...(typeof raw.multiArchIndexDigest === "string"
      ? { multiArchIndexDigest: raw.multiArchIndexDigest }
      : {}),
    ...(typeof raw.multiArchIndexByteLength === "number"
      ? { multiArchIndexByteLength: raw.multiArchIndexByteLength }
      : {}),
    hubRuntimeInstances: raw.hubRuntimeInstances.map((entry, index) =>
      parseHubRuntimeInstanceEvidence(entry, index, subject),
    ),
  };
}

function parseJointAcceptanceResult(
  raw: unknown,
  expected: VerifiedPublicAcceptanceInput,
): JointArtifactAcceptanceResult {
  const subject = expected.productVersion;
  if (!isRecord(raw)) {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      "Acceptance subprocess output JSON root must be an object.",
      { subject },
    );
  }
  if (raw.sourceKind !== "verified-public") {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      `Expected verified-public acceptance result, got '${String(raw.sourceKind)}'.`,
      { subject },
    );
  }
  if (raw.productVersion !== expected.productVersion) {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      `Acceptance result productVersion '${String(raw.productVersion)}' does not match '${expected.productVersion}'.`,
      { subject },
    );
  }
  if (raw.platformMode !== expected.platformMode) {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      `Acceptance result platformMode '${String(raw.platformMode)}' does not match '${expected.platformMode}'.`,
      { subject },
    );
  }
  const hubA = isRecord(raw.hubA) ? raw.hubA : undefined;
  const hubB = isRecord(raw.hubB) ? raw.hubB : undefined;
  if (hubA?.queryExportPassed !== true || hubB?.queryExportPassed !== true) {
    throw new PublicVerificationError(
      "PUBLIC_ACCEPTANCE_FAILED",
      "Acceptance result JSON is missing required Hub queryExportPassed flags.",
      { subject },
    );
  }

  return {
    sourceKind: "verified-public",
    productVersion: expected.productVersion,
    platformMode: expected.platformMode,
    composeSha256: requireStringField(raw, "composeSha256", subject),
    runtimeEvidence: parseHubRuntimeEvidence(raw.runtimeEvidence, expected),
    hubA: {
      startup: parseHubIdentityCheck(hubA.startup, "hubA.startup", subject),
      afterRestart: parseHubIdentityCheck(
        hubA.afterRestart,
        "hubA.afterRestart",
        subject,
      ),
      queryExportPassed: true,
    },
    hubB: {
      startup: parseHubIdentityCheck(hubB.startup, "hubB.startup", subject),
      afterRestart: parseHubIdentityCheck(
        hubB.afterRestart,
        "hubB.afterRestart",
        subject,
      ),
      queryExportPassed: true,
    },
  };
}

/**
 * Default public acceptance runner executing `@star/e2e#release:joint-acceptance`
 * in a zero-credential subprocess using dynamic `os.tmpdir()` JSON IPC files.
 */
export async function defaultPublicAcceptanceRunner(
  input: VerifiedPublicAcceptanceInput,
  options: {
    readonly env: Readonly<Record<string, string>>;
    readonly repoRoot?: string | undefined;
    readonly timeoutMs?: number | undefined;
    readonly onDiagnostic?: ((message: string) => void) | undefined;
    readonly execCommand?: ChildCommandExecutor | undefined;
  },
): Promise<JointArtifactAcceptanceResult> {
  const ipcDir = await mkdtemp(
    path.join(tmpdir(), "star-public-acceptance-ipc-"),
  );
  const inputPath = path.join(ipcDir, "acceptance-input.json");
  const outputPath = path.join(ipcDir, "acceptance-output.json");
  const execCommand = options.execCommand ?? runChildCommand;

  try {
    await writeJsonAtomic(inputPath, input);
    const cmdRes = await execCommand(
      "pnpm",
      [
        "--filter",
        "@star/e2e",
        "--silent",
        "run",
        "release:joint-acceptance",
        "--",
        "--input",
        inputPath,
        "--output",
        outputPath,
      ],
      {
        cwd: options.repoRoot ?? REPO_ROOT,
        env: options.env,
        timeoutMs: options.timeoutMs ?? DEFAULT_ACCEPTANCE_TIMEOUT_MS,
      },
    );
    for (const line of cmdRes.stdout.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (trimmed.length > 0) {
        options.onDiagnostic?.(trimmed);
      }
    }
    if (cmdRes.exitCode !== 0) {
      throw new PublicVerificationError(
        "PUBLIC_ACCEPTANCE_FAILED",
        `Public consumer joint acceptance subprocess failed (exit ${String(cmdRes.exitCode)}):\nstdout: ${cmdRes.stdout}\nstderr: ${cmdRes.stderr}`,
        { subject: input.productVersion },
      );
    }

    let parsedOutput: unknown;
    try {
      const rawOutputText = await readFile(outputPath, "utf8");
      parsedOutput = JSON.parse(rawOutputText) as unknown;
    } catch (error) {
      throw new PublicVerificationError(
        "PUBLIC_ACCEPTANCE_FAILED",
        `Failed to read acceptance output JSON from '${outputPath}': ${error instanceof Error ? error.message : String(error)}`,
        { subject: input.productVersion, cause: error },
      );
    }
    return parseJointAcceptanceResult(parsedOutput, input);
  } finally {
    await rm(ipcDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function prepareAndValidateStandaloneCompose(options: {
  readonly batch: VerifiedReleaseBatch;
  readonly composeUrl?: string | undefined;
  readonly fetchImpl: typeof fetch;
  readonly timeoutMs: number;
  readonly isolatedEnv: Readonly<Record<string, string>>;
}): Promise<{
  readonly composePath: string;
  readonly composeSha256: string;
  cleanup(): Promise<void>;
}> {
  const composeDir = await mkdtemp(path.join(tmpdir(), "star-public-compose-"));
  const composePath = path.join(composeDir, "compose.yaml");

  try {
    let composeBytes: Buffer;
    if (options.composeUrl !== undefined) {
      let response: Response;
      try {
        response = await options.fetchImpl(options.composeUrl, {
          method: "GET",
          signal: AbortSignal.timeout(options.timeoutMs),
        });
      } catch (error) {
        throw new PublicVerificationError(
          "PUBLIC_COMPOSE_INVALID",
          `Failed anonymous fetch of standalone compose.yaml from '${options.composeUrl}': ${error instanceof Error ? error.message : String(error)}`,
          { subject: options.composeUrl, cause: error },
        );
      }
      if (response.status !== 200) {
        throw new PublicVerificationError(
          "PUBLIC_COMPOSE_INVALID",
          `Anonymous fetch of standalone compose.yaml from '${options.composeUrl}' returned HTTP ${String(response.status)}.`,
          { subject: options.composeUrl },
        );
      }
      composeBytes = Buffer.from(await response.arrayBuffer());
    } else {
      composeBytes = await readFile(options.batch.composePath);
    }

    const actualSha256 = sha256Digest(composeBytes);
    if (actualSha256 !== options.batch.manifest.compose.sha256) {
      throw new PublicVerificationError(
        "PUBLIC_COMPOSE_INVALID",
        `Standalone compose.yaml SHA-256 mismatch: expected ${options.batch.manifest.compose.sha256}, got ${actualSha256}.`,
        { subject: options.composeUrl ?? options.batch.composePath },
      );
    }

    await writeFile(composePath, composeBytes);

    const composeEnv = makeStandaloneComposeEnv(
      {
        STAR_HUB_INGEST_TOKEN: `compose-probe-ingest-${randomBytes(8).toString("hex")}`,
        STAR_HUB_READ_TOKEN: `compose-probe-read-${randomBytes(8).toString("hex")}`,
      },
      options.isolatedEnv,
    );
    const summary = await inspectComposeConfig({
      composePath,
      projectName: `star-public-compose-probe-${randomBytes(4).toString("hex")}`,
      env: composeEnv,
    });
    assertStandaloneComposeDefaults(summary);

    return {
      composePath,
      composeSha256: actualSha256,
      async cleanup() {
        await rm(composeDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(composeDir, { recursive: true, force: true }).catch(
      () => undefined,
    );
    if (error instanceof PublicVerificationError) {
      throw error;
    }
    throw new PublicVerificationError(
      "PUBLIC_COMPOSE_INVALID",
      `Standalone compose.yaml validation failed: ${error instanceof Error ? error.message : String(error)}`,
      {
        subject: options.composeUrl ?? options.batch.composePath,
        cause: error,
      },
    );
  }
}

/**
 * Verifies already-published npm packages, dual-architecture GHCR Hub images,
 * and standalone `compose.yaml` purely as an anonymous public consumer without
 * maintainer credentials, then runs the reusable joint artifact acceptance suite.
 */
export async function verifyPublicRelease(
  options: VerifyPublicReleaseOptions = {},
): Promise<VerifyPublicReleaseResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const npmRegistryUrl = options.npmRegistryUrl ?? DEFAULT_NPM_REGISTRY_URL;
  const ociRegistryBaseUrl =
    options.ociRegistryBaseUrl ?? DEFAULT_OCI_REGISTRY_BASE_URL;
  const ociRepository = options.ociRepository ?? DEFAULT_PUBLIC_OCI_REPOSITORY;
  const expectedPlatformMode = options.expectedPlatformMode ?? "dual";
  const allowZeroVersion = options.allowZeroVersion ?? false;
  const tscBinPath = options.tscBinPath ?? resolveDefaultTscBinPath();

  const resolvedBatchDir = resolveReleaseBatchDir(
    options.batchDir !== undefined ? { batchDir: options.batchDir } : undefined,
  );
  const receiptPath = path.resolve(
    options.receiptPath ??
      path.join(resolvedBatchDir, PUBLIC_VERIFICATION_RECEIPT_FILENAME),
  );
  // Remove any prior receipt first so a failed run never leaves stale success state.
  await rm(receiptPath, { force: true });

  const batch = await verifyDownloadedReleaseBatch({
    batchDir: resolvedBatchDir,
    expectedBatchId: options.expectedBatchId,
    expectedGitCommitSha: options.expectedGitCommitSha,
    expectedProductVersion: options.expectedProductVersion,
    expectedPlatformMode,
    allowZeroVersion,
    allowMissingNpmTarballs: true,
    allowMissingHubArchives: true,
    inspectOciArchiveContents: async () => undefined,
  });

  const npmClient = new NpmRegistryClient({
    registryUrl: npmRegistryUrl,
    timeoutMs,
    fetchImpl,
  });
  const ociClient = new OciRegistryClient({
    registryBaseUrl: ociRegistryBaseUrl,
    credentials: undefined,
    timeoutMs,
    fetchImpl,
  });

  const isolatedEnv = await buildZeroCredentialEnv(options.parentEnv);
  const installedDirsToCleanup: Array<{
    readonly installDir: string;
  }> = [];
  let composeWorkspace:
    | {
        readonly composePath: string;
        readonly composeSha256: string;
        cleanup(): Promise<void>;
      }
    | undefined;

  try {
    // 1. Anonymous npm Packument, tarball SRI/SHA-256, dist-tags.latest, and isolated installs.
    const npmReceipts: VerifiedPublicNpmPackageReceipt[] = [];
    for (const pkg of batch.manifest.npmPackages) {
      const checked = await verifyNpmPackageFromRegistry({
        client: npmClient,
        pkg,
        allowZeroVersion,
      });
      options.onDiagnostic?.(
        `Verified anonymous npm Packument & tarball ${pkg.name}@${pkg.version} (latest=${checked.latestDistTag}, integrity=${checked.downloadedIntegrity})`,
      );
      const installed = await installAndVerifyPublicNpmConsumer({
        pkg,
        registryUrl: npmRegistryUrl,
        isolatedEnv: isolatedEnv.env,
        tscBinPath,
        prefix:
          pkg.name === "@boringparts/star"
            ? "star-public-star-"
            : "star-public-hub-",
      });
      installedDirsToCleanup.push({ installDir: installed.installDir });
      npmReceipts.push({
        name: pkg.name,
        version: pkg.version,
        expectedIntegrity: pkg.sha512Integrity,
        remoteIntegrity: checked.remoteIntegrity,
        downloadedIntegrity: checked.downloadedIntegrity,
        downloadedSha256: checked.downloadedSha256,
        byteLength: checked.byteLength,
        latestDistTag: checked.latestDistTag,
        tarballUrl: checked.tarballUrl,
        installDir: installed.installDir,
        binPath: installed.binPath,
        installedVersion: installed.installedVersion,
      });
    }

    const starReceipt = npmReceipts.find(
      (entry) => entry.name === "@boringparts/star",
    );
    const starHubReceipt = npmReceipts.find(
      (entry) => entry.name === "@boringparts/star-hub",
    );
    if (starReceipt === undefined || starHubReceipt === undefined) {
      throw new PublicVerificationError(
        "PUBLIC_NPM_MISSING",
        "Expected both @boringparts/star and @boringparts/star-hub to be verified in npm receipts.",
      );
    }

    // 2. Anonymous OCI multi-arch index / platform manifests / blobs / :latest verification.
    const ociVerified = await verifyOciRegistryPublicState({
      client: ociClient,
      batch,
      repository: ociRepository,
      allowZeroVersion,
    });
    options.onDiagnostic?.(
      `Verified anonymous OCI ${ociVerified.versionReference} (index=${ociVerified.indexDigest}, latestMatchedVersion=${ociVerified.latestMatchedVersion})`,
    );

    // 3. Anonymous docker pull (--platform for non-host arch first, default arch second) & imageId verification.
    const ociUrl = new URL(ociRegistryBaseUrl);
    const registryHost = ociUrl.host;
    const hostPlatform: HubPlatform =
      process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
    const sortedPlatforms = [...ociVerified.verifiedPlatforms].toSorted(
      (left, right) => {
        if (left.platform === right.platform) {
          return 0;
        }
        if (left.platform === hostPlatform) {
          return 1;
        }
        if (right.platform === hostPlatform) {
          return -1;
        }
        return left.platform.localeCompare(right.platform);
      },
    );

    const pullRunner = options.dockerPullRunner ?? defaultDockerPullRunner;
    const pulledByPlatform = new Map<
      HubPlatform,
      {
        readonly platform: HubPlatform;
        readonly expectedNodeArch: "x64" | "arm64";
        readonly platformManifestDigest: string;
        readonly imageId: string;
        readonly pulledImageId: string;
        readonly pulledImageRef: string;
        readonly layerCount: number;
      }
    >();

    for (const platformSpec of sortedPlatforms) {
      const archInfo = platformToExpectedArch(platformSpec.platform);
      const usePlatformFlag = platformSpec.platform !== hostPlatform;
      const pullOutcome = await pullRunner({
        registryHost,
        repository: ociRepository,
        tag: batch.manifest.productVersion,
        platform: platformSpec.platform,
        platformManifestDigest: platformSpec.platformManifestDigest,
        expectedImageId: platformSpec.imageId,
        expectedMultiArchIndexDigest: ociVerified.indexDigest,
        usePlatformFlag,
        isolatedEnv: isolatedEnv.env,
      });

      if (pullOutcome.pulledImageId !== platformSpec.imageId) {
        throw new PublicVerificationError(
          "PUBLIC_GHCR_DIGEST_MISMATCH",
          `Pulled container image ID mismatch for '${pullOutcome.imageRef}' (${platformSpec.platform}): expected ${platformSpec.imageId}, got ${pullOutcome.pulledImageId}.`,
          { subject: pullOutcome.imageRef },
        );
      }
      if (
        pullOutcome.os !== archInfo.os ||
        pullOutcome.architecture !== archInfo.architecture
      ) {
        throw new PublicVerificationError(
          "PUBLIC_GHCR_DIGEST_MISMATCH",
          `Pulled container image OS/architecture mismatch for '${pullOutcome.imageRef}': expected ${archInfo.os}/${archInfo.architecture}, got ${pullOutcome.os}/${pullOutcome.architecture}.`,
          { subject: pullOutcome.imageRef },
        );
      }

      pulledByPlatform.set(platformSpec.platform, {
        ...platformSpec,
        pulledImageId: pullOutcome.pulledImageId,
        pulledImageRef: pullOutcome.imageRef,
      });
    }

    const platformReceipts = ociVerified.verifiedPlatforms.map((entry) => {
      const pulled = pulledByPlatform.get(entry.platform);
      if (pulled === undefined) {
        throw new PublicVerificationError(
          "PUBLIC_GHCR_PLATFORM_MISSING",
          `Missing pulled receipt for platform '${entry.platform}'.`,
          { subject: ociRepository },
        );
      }
      return pulled;
    });

    // 4. Standalone compose.yaml verification in isolated directory.
    composeWorkspace = await prepareAndValidateStandaloneCompose({
      batch,
      composeUrl: options.composeUrl,
      fetchImpl,
      timeoutMs,
      isolatedEnv: isolatedEnv.env,
    });

    // 5. Parameterized joint acceptance using deployer random tokens and pulled public artifacts.
    let hubASource: (typeof platformReceipts)[number];
    let hubBSource: (typeof platformReceipts)[number];
    if (batch.manifest.verification.platformMode === "dual") {
      const amd64Spec = pulledByPlatform.get("linux/amd64");
      const arm64Spec = pulledByPlatform.get("linux/arm64");
      if (amd64Spec === undefined || arm64Spec === undefined) {
        throw new PublicVerificationError(
          "PUBLIC_GHCR_PLATFORM_MISSING",
          "Dual-platform acceptance requires both linux/amd64 and linux/arm64 pulled images.",
          { subject: ociRepository },
        );
      }
      hubASource = amd64Spec;
      hubBSource = arm64Spec;
    } else {
      const nativePulled = platformReceipts[0];
      if (nativePulled === undefined) {
        throw new PublicVerificationError(
          "PUBLIC_GHCR_MISSING",
          "Missing pulled Hub image for native-platform acceptance.",
          { subject: ociRepository },
        );
      }
      hubASource = nativePulled;
      hubBSource = nativePulled;
    }

    const hubASpec: AcceptanceHubSpec = {
      imageRef: hubASource.pulledImageRef,
      platform: hubASource.platform,
      expectedNodeArch: hubASource.expectedNodeArch,
      imageId: hubASource.imageId,
      platformManifestDigest: hubASource.platformManifestDigest,
      ingestToken: `deployer-hub-a-ingest-${randomBytes(12).toString("hex")}`,
      readToken: `deployer-hub-a-read-${randomBytes(12).toString("hex")}`,
    };
    const hubBSpec: AcceptanceHubSpec = {
      imageRef: hubBSource.pulledImageRef,
      platform: hubBSource.platform,
      expectedNodeArch: hubBSource.expectedNodeArch,
      imageId: hubBSource.imageId,
      platformManifestDigest: hubBSource.platformManifestDigest,
      ingestToken: `deployer-hub-b-ingest-${randomBytes(12).toString("hex")}`,
      readToken: `deployer-hub-b-read-${randomBytes(12).toString("hex")}`,
    };

    const acceptanceInput: VerifiedPublicAcceptanceInput = {
      productVersion: batch.manifest.productVersion,
      platformMode: batch.manifest.verification.platformMode,
      composePath: composeWorkspace.composePath,
      star: {
        binPath: starReceipt.binPath,
        installDir: starReceipt.installDir,
        version: starReceipt.installedVersion,
        sha512Integrity: starReceipt.downloadedIntegrity,
      },
      starHub: {
        binPath: starHubReceipt.binPath,
        installDir: starHubReceipt.installDir,
        version: starHubReceipt.installedVersion,
        sha512Integrity: starHubReceipt.downloadedIntegrity,
      },
      hubA: hubASpec,
      hubB: hubBSpec,
      multiArchIndexDigest: ociVerified.indexDigest,
      multiArchIndexByteLength: batch.manifest.hub.multiArchIndexByteLength,
    };

    const acceptanceEnv = buildAcceptanceSubprocessEnv(
      isolatedEnv.env,
      options.parentEnv ?? process.env,
    );
    let acceptanceResult: JointArtifactAcceptanceResult;
    try {
      const runner: PublicAcceptanceRunner =
        options.acceptanceRunner ??
        ((input) =>
          defaultPublicAcceptanceRunner(input, {
            env: acceptanceEnv,
            onDiagnostic: options.onDiagnostic,
          }));
      acceptanceResult = await runner(acceptanceInput);
    } catch (error) {
      if (error instanceof PublicVerificationError) {
        throw error;
      }
      throw new PublicVerificationError(
        "PUBLIC_ACCEPTANCE_FAILED",
        `Public consumer joint acceptance failed: ${error instanceof Error ? error.message : String(error)}`,
        { subject: batch.manifest.batchId, cause: error },
      );
    }

    if (acceptanceResult.sourceKind !== "verified-public") {
      throw new PublicVerificationError(
        "PUBLIC_ACCEPTANCE_FAILED",
        `Expected verified-public acceptance result, got '${acceptanceResult.sourceKind}'.`,
        { subject: batch.manifest.batchId },
      );
    }

    const receipt: PublicVerificationReceipt = {
      schemaVersion: 1,
      verifiedAt: (options.now?.() ?? new Date()).toISOString(),
      batchId: batch.manifest.batchId,
      gitCommitSha: batch.manifest.gitCommitSha,
      productVersion: batch.manifest.productVersion,
      platformMode: batch.manifest.verification.platformMode,
      npmRegistryUrl,
      ociRegistryBaseUrl,
      ociRepository,
      composeSha256: composeWorkspace.composeSha256,
      npmPackages: npmReceipts,
      oci: {
        repository: ociRepository,
        versionReference: ociVerified.versionReference,
        latestReference: ociVerified.latestReference,
        indexDigest: ociVerified.indexDigest,
        latestDigest: ociVerified.latestDigest,
        latestMatchedVersion: ociVerified.latestMatchedVersion,
        platforms: platformReceipts,
      },
      acceptance: {
        sourceKind: acceptanceResult.sourceKind,
        productVersion: acceptanceResult.productVersion,
        platformMode: acceptanceResult.platformMode,
        hubAImageRef: hubASpec.imageRef,
        hubAImageId: hubASpec.imageId,
        hubBImageRef: hubBSpec.imageRef,
        hubBImageId: hubBSpec.imageId,
      },
    };

    await writeJsonAtomic(receiptPath, receipt);
    return {
      receiptPath,
      receipt,
      acceptanceResult,
    };
  } finally {
    await composeWorkspace?.cleanup().catch(() => undefined);
    await Promise.all(
      installedDirsToCleanup.map(async (entry) => {
        await rm(entry.installDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }),
    );
    await isolatedEnv.cleanup().catch(() => undefined);
  }
}

type ParsedVerifyPublicArgs =
  | {
      readonly ok: true;
      readonly batchDir?: string | undefined;
      readonly receiptPath?: string | undefined;
      readonly npmRegistryUrl?: string | undefined;
      readonly ociRegistryBaseUrl?: string | undefined;
      readonly ociRepository?: string | undefined;
      readonly composeUrl?: string | undefined;
      readonly expectedBatchId?: string | undefined;
      readonly expectedGitCommitSha?: string | undefined;
      readonly expectedProductVersion?: string | undefined;
      readonly expectedPlatformMode: HubVerifyPlatformMode;
      readonly allowZeroVersion: boolean;
      readonly json: boolean;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

function parseCliArgs(argv: readonly string[]): ParsedVerifyPublicArgs {
  let batchDir: string | undefined;
  let receiptPath: string | undefined;
  let npmRegistryUrl: string | undefined;
  let ociRegistryBaseUrl: string | undefined;
  let ociRepository: string | undefined;
  let composeUrl: string | undefined;
  let expectedBatchId: string | undefined;
  let expectedGitCommitSha: string | undefined;
  let expectedProductVersion: string | undefined;
  let expectedPlatformMode: HubVerifyPlatformMode = "dual";
  let allowZeroVersion = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--" && i === 0) {
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--allow-zero-version") {
      allowZeroVersion = true;
      continue;
    }
    if (
      arg === "--batch-dir" ||
      arg === "--receipt-path" ||
      arg === "--npm-registry-url" ||
      arg === "--oci-registry-url" ||
      arg === "--oci-repository" ||
      arg === "--compose-url" ||
      arg === "--expected-batch-id" ||
      arg === "--expected-commit" ||
      arg === "--expected-version" ||
      arg === "--platform-mode"
    ) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { ok: false, message: `Missing value for ${arg}.` };
      }
      i += 1;
      switch (arg) {
        case "--batch-dir":
          batchDir = value;
          break;
        case "--receipt-path":
          receiptPath = value;
          break;
        case "--npm-registry-url":
          npmRegistryUrl = value;
          break;
        case "--oci-registry-url":
          ociRegistryBaseUrl = value;
          break;
        case "--oci-repository":
          ociRepository = value;
          break;
        case "--compose-url":
          composeUrl = value;
          break;
        case "--expected-batch-id":
          expectedBatchId = value;
          break;
        case "--expected-commit":
          expectedGitCommitSha = value;
          break;
        case "--expected-version":
          expectedProductVersion = value;
          break;
        case "--platform-mode":
          if (value !== "dual" && value !== "native") {
            return {
              ok: false,
              message: `Invalid --platform-mode '${value}'. Expected 'dual' or 'native'.`,
            };
          }
          expectedPlatformMode = value;
          break;
      }
      continue;
    }
    return { ok: false, message: `Unknown argument: ${arg}` };
  }

  return {
    ok: true,
    batchDir,
    receiptPath,
    npmRegistryUrl,
    ociRegistryBaseUrl,
    ociRepository,
    composeUrl,
    expectedBatchId,
    expectedGitCommitSha,
    expectedProductVersion,
    expectedPlatformMode,
    allowZeroVersion,
    json,
  };
}

/**
 * CLI entry point for anonymous public consumer release verification (`release:verify-public`).
 */
export async function runVerifyPublicCli(
  argv: readonly string[] = process.argv.slice(2),
  streams: {
    readonly stdout: Pick<NodeJS.WritableStream, "write">;
    readonly stderr: Pick<NodeJS.WritableStream, "write">;
  } = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    streams.stderr.write(
      `${parsed.message}\nUsage: node --conditions=source scripts/release/verify-public.ts [--batch-dir <dir>] [--receipt-path <path>] [--npm-registry-url <url>] [--oci-registry-url <url>] [--oci-repository <repo>] [--compose-url <url>] [--platform-mode <dual|native>] [--allow-zero-version] [--json]\n`,
    );
    return 2;
  }

  try {
    const result = await verifyPublicRelease({
      batchDir: parsed.batchDir,
      receiptPath: parsed.receiptPath,
      npmRegistryUrl: parsed.npmRegistryUrl,
      ociRegistryBaseUrl: parsed.ociRegistryBaseUrl,
      ociRepository: parsed.ociRepository,
      composeUrl: parsed.composeUrl,
      expectedBatchId: parsed.expectedBatchId,
      expectedGitCommitSha: parsed.expectedGitCommitSha,
      expectedProductVersion: parsed.expectedProductVersion,
      expectedPlatformMode: parsed.expectedPlatformMode,
      allowZeroVersion: parsed.allowZeroVersion,
      onDiagnostic: parsed.json
        ? undefined
        : (message) => {
            streams.stdout.write(`${message}\n`);
          },
    });
    if (parsed.json) {
      streams.stdout.write(`${JSON.stringify(result.receipt, null, 2)}\n`);
    } else {
      streams.stdout.write(
        [
          `Verified public consumer release ${result.receipt.batchId}`,
          `  productVersion=${result.receipt.productVersion}`,
          `  gitCommitSha=${result.receipt.gitCommitSha}`,
          `  platformMode=${result.receipt.platformMode}`,
          `  ociIndexDigest=${result.receipt.oci.indexDigest}`,
          `  receiptPath=${result.receiptPath}`,
        ].join("\n") + "\n",
      );
    }
    return 0;
  } catch (error) {
    const codePrefix =
      error instanceof PublicVerificationError ||
      error instanceof ReleaseBatchError
        ? `[${error.code}] `
        : "";
    streams.stderr.write(
      `verify-public failed: ${codePrefix}${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

const mainFile = process.argv[1];
if (
  mainFile !== undefined &&
  pathToFileURL(path.resolve(mainFile)).href === import.meta.url
) {
  void runVerifyPublicCli().then((code) => {
    process.exitCode = code;
  });
}
