import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  computeWorktreeHash,
  HUB_CANDIDATES_MANIFEST_FILENAME,
  HUB_COMPOSE_RELATIVE_PATH,
  HUB_IMAGE_REPOSITORY,
  HUB_SERVICE_PACKAGE_NAME,
  platformToExpectedArch,
  readVerifiedHubCandidates,
  resolveReleaseBatchDir,
  resolveVerifyPlatformMode,
  resolveWorktreeRoot,
  sha256Digest,
  writeJsonAtomic,
  type HubCandidatesManifest,
  type VerifiedHubCandidates,
} from "@star/tooling-config/hub-candidates";

import {
  buildAndLoadNativeHubArchive,
  copyFileAtomic,
  defaultCommandRunner,
  detectDockerHostPlatform,
  type CommandRunner,
} from "./oci-archive.ts";

export const EXPECTED_HUB_OCI_LABELS: Readonly<Record<string, string>> = {
  "org.opencontainers.image.source": "https://github.com/boringparts/star",
  "org.opencontainers.image.licenses": "MIT",
};

export type PrepareHubCandidatesOptions = {
  readonly workspaceRoot?: string | undefined;
  readonly batchDir?: string | undefined;
  readonly verifyPlatforms?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly runCommand?: CommandRunner | undefined;
  readonly gitCommitSha?: string | undefined;
  readonly stdout?: { write(chunk: string): boolean | void } | undefined;
};

const STRICT_SEMVER_PATTERN = /^\d+\.\d+\.\d+$/u;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readHubServiceVersion(workspaceRoot: string): Promise<string> {
  const apiManifestPath = path.join(workspaceRoot, "apps/api/package.json");
  const raw: unknown = JSON.parse(await readFile(apiManifestPath, "utf8"));
  if (!isRecord(raw)) {
    throw new Error(`Invalid package.json object at '${apiManifestPath}'.`);
  }
  if (raw.name !== HUB_SERVICE_PACKAGE_NAME) {
    throw new Error(
      `Expected '${HUB_SERVICE_PACKAGE_NAME}' in '${apiManifestPath}', got '${String(raw.name)}'.`,
    );
  }
  if (
    typeof raw.version !== "string" ||
    !STRICT_SEMVER_PATTERN.test(raw.version)
  ) {
    throw new Error(
      `Expected strict semver version in '${apiManifestPath}', got '${String(raw.version)}'.`,
    );
  }
  return raw.version;
}

async function resolveOptionalGitCommitSha(
  workspaceRoot: string,
  runCommand: CommandRunner,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  const result = await runCommand("git", ["rev-parse", "HEAD"], {
    cwd: workspaceRoot,
    env,
    timeoutMs: 10_000,
  }).catch(() => undefined);
  const sha = result?.exitCode === 0 ? result.stdout.trim() : undefined;
  return sha !== undefined && GIT_SHA_PATTERN.test(sha) ? sha : undefined;
}

/**
 * Prepares the native-platform Hub Docker candidate image, deterministic dual-compatible
 * `.oci.tar` archive, standalone `compose/compose.yaml` copy, and verified
 * `hub-candidates.json` manifest in the worktree-isolated release batch directory.
 */
export async function prepareHubCandidates(
  options?: PrepareHubCandidatesOptions,
): Promise<VerifiedHubCandidates> {
  const env = options?.env ?? process.env;
  const runCommand = options?.runCommand ?? defaultCommandRunner;
  const workspaceRoot = path.resolve(
    options?.workspaceRoot ?? resolveWorktreeRoot(),
  );
  const platformMode = resolveVerifyPlatformMode(
    options?.verifyPlatforms ?? env.STAR_VERIFY_PLATFORMS,
  );
  if (platformMode === "dual") {
    throw new Error(
      "[UNSUPPORTED_PLATFORM_MODE] STAR_VERIFY_PLATFORMS=dual requires the dual-platform builder pipeline; only 'native' mode is supported here.",
    );
  }

  const productVersion = await readHubServiceVersion(workspaceRoot);
  const batchDir = resolveReleaseBatchDir({
    ...(options?.batchDir !== undefined ? { batchDir: options.batchDir } : {}),
    worktreeRoot: workspaceRoot,
    env,
  });
  const worktreeHash = computeWorktreeHash(workspaceRoot);
  const nativePlatform = await detectDockerHostPlatform({
    runCommand,
    cwd: workspaceRoot,
    env,
  });
  const archInfo = platformToExpectedArch(nativePlatform);
  const localTag = `star-hub-candidate:${worktreeHash}-${archInfo.architecture}`;
  const relativeArchivePath = `oci/star-hub-linux-${archInfo.architecture}.oci.tar`;

  const sourceComposePath = path.join(workspaceRoot, "compose.yaml");
  const targetComposePath = path.join(batchDir, HUB_COMPOSE_RELATIVE_PATH);
  await copyFileAtomic(sourceComposePath, targetComposePath);
  const composeSha256 = sha256Digest(await readFile(targetComposePath));

  const candidate = await buildAndLoadNativeHubArchive({
    workspaceRoot,
    platform: nativePlatform,
    localTag,
    batchDir,
    relativeArchivePath,
    expectedOciLabels: EXPECTED_HUB_OCI_LABELS,
    runCommand,
    env,
  });

  const gitCommitSha =
    options?.gitCommitSha ??
    (await resolveOptionalGitCommitSha(workspaceRoot, runCommand, env));

  const manifest: HubCandidatesManifest = {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    ...(gitCommitSha !== undefined ? { gitCommitSha } : {}),
    platformMode: "native",
    productVersion,
    servicePackageName: HUB_SERVICE_PACKAGE_NAME,
    imageRepository: HUB_IMAGE_REPOSITORY,
    compose: {
      relativePath: HUB_COMPOSE_RELATIVE_PATH,
      sha256: composeSha256,
    },
    platforms: [candidate],
  };

  const manifestPath = path.join(batchDir, HUB_CANDIDATES_MANIFEST_FILENAME);
  await writeJsonAtomic(manifestPath, manifest);

  const verified = await readVerifiedHubCandidates(batchDir, {
    expectedVersion: productVersion,
    expectedPlatformMode: "native",
  });

  options?.stdout?.write(
    [
      `Prepared native Hub candidate in ${verified.batchDir}`,
      `  platform=${candidate.platform} (expectedNodeArch=${candidate.expectedNodeArch})`,
      `  productVersion=${verified.productVersion} localTag=${candidate.localTag}`,
      `  imageId=${candidate.imageId}`,
      `  platformManifestDigest=${candidate.platformManifestDigest}`,
      `  archiveSha256=${candidate.archiveSha256} (${String(candidate.archiveByteLength)} bytes)`,
      `  composeSha256=${verified.compose.sha256}`,
    ].join("\n") + "\n",
  );

  return verified;
}

function parseCliArgs(argv: readonly string[]): {
  readonly batchDir?: string | undefined;
  readonly workspaceRoot?: string | undefined;
} {
  let batchDir: string | undefined;
  let workspaceRoot: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--batch-dir") {
      const next = argv[++index];
      if (next === undefined || next.trim().length === 0) {
        throw new Error("--batch-dir requires a non-empty path argument.");
      }
      batchDir = next;
    } else if (arg === "--workspace-root") {
      const next = argv[++index];
      if (next === undefined || next.trim().length === 0) {
        throw new Error("--workspace-root requires a non-empty path argument.");
      }
      workspaceRoot = next;
    } else {
      throw new Error(`Unknown argument '${arg}'.`);
    }
  }
  return { batchDir, workspaceRoot };
}

async function runPrepareHubImages(): Promise<void> {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    await prepareHubCandidates({
      ...parsed,
      stdout: process.stdout,
    });
  } catch (error) {
    process.stderr.write(
      `prepare-hub-images failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}

const mainFile = process.argv[1];
if (
  mainFile !== undefined &&
  pathToFileURL(path.resolve(mainFile)).href === import.meta.url
) {
  void runPrepareHubImages();
}
