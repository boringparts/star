import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  buildMultiArchOciIndex,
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
  type HubPlatform,
  type HubPlatformCandidate,
  type VerifiedHubCandidates,
} from "@star/tooling-config/hub-candidates";

import {
  assertDualPlatformBuildxBuilder,
  buildAndLoadNativeHubArchive,
  copyFileAtomic,
  defaultCommandRunner,
  detectDockerHostPlatform,
  probeHubCandidateRuntime,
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
 * Prepares the native-platform or dual-platform (`linux/amd64` + `linux/arm64`)
 * Hub Docker candidate images, deterministic dual-compatible `.oci.tar` archives,
 * standalone `compose/compose.yaml` copy, and verified `hub-candidates.json`
 * manifest in the worktree-isolated release batch directory.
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

  let targetPlatforms: readonly HubPlatform[];
  if (platformMode === "dual") {
    await assertDualPlatformBuildxBuilder({
      runCommand,
      cwd: workspaceRoot,
      env,
    });
    targetPlatforms = ["linux/amd64", "linux/arm64"];
  } else {
    targetPlatforms = [
      await detectDockerHostPlatform({
        runCommand,
        cwd: workspaceRoot,
        env,
      }),
    ];
  }

  const productVersion = await readHubServiceVersion(workspaceRoot);
  const batchDir = resolveReleaseBatchDir({
    ...(options?.batchDir !== undefined ? { batchDir: options.batchDir } : {}),
    worktreeRoot: workspaceRoot,
    env,
  });
  const worktreeHash = computeWorktreeHash(workspaceRoot);

  const sourceComposePath = path.join(workspaceRoot, "compose.yaml");
  const targetComposePath = path.join(batchDir, HUB_COMPOSE_RELATIVE_PATH);
  await copyFileAtomic(sourceComposePath, targetComposePath);
  const composeSha256 = sha256Digest(await readFile(targetComposePath));

  const builtPlatforms: HubPlatformCandidate[] = [];
  for (const targetPlatform of targetPlatforms) {
    const archInfo = platformToExpectedArch(targetPlatform);
    const localTag = `star-hub-candidate:${worktreeHash}-${archInfo.architecture}`;
    const relativeArchivePath = `oci/star-hub-linux-${archInfo.architecture}.oci.tar`;

    const candidate = await buildAndLoadNativeHubArchive({
      workspaceRoot,
      platform: targetPlatform,
      localTag,
      batchDir,
      relativeArchivePath,
      expectedOciLabels: EXPECTED_HUB_OCI_LABELS,
      runCommand,
      env,
    });
    builtPlatforms.push(candidate);
  }

  let multiArchIndex:
    | {
        readonly digest: string;
        readonly byteLength: number;
      }
    | undefined;

  if (platformMode === "dual") {
    const [amd64Candidate, arm64Candidate] = builtPlatforms;
    if (amd64Candidate === undefined || arm64Candidate === undefined) {
      throw new Error(
        "Dual-platform Hub candidate preparation must build both linux/amd64 and linux/arm64.",
      );
    }
    if (amd64Candidate.imageId === arm64Candidate.imageId) {
      throw new Error(
        `[DUAL_PLATFORM_IMAGE_COLLISION] Dual-platform Hub build produced identical imageId '${amd64Candidate.imageId}' for both linux/amd64 and linux/arm64.`,
      );
    }
    if (
      amd64Candidate.platformManifestDigest ===
      arm64Candidate.platformManifestDigest
    ) {
      throw new Error(
        `[DUAL_PLATFORM_IMAGE_COLLISION] Dual-platform Hub build produced identical platformManifestDigest '${amd64Candidate.platformManifestDigest}' for both linux/amd64 and linux/arm64.`,
      );
    }

    for (const candidate of builtPlatforms) {
      await probeHubCandidateRuntime({
        platform: candidate.platform,
        localTag: candidate.localTag,
        expectedNodeArch: candidate.expectedNodeArch,
        cwd: workspaceRoot,
        env,
        runCommand,
      });
    }

    const indexResult = buildMultiArchOciIndex(builtPlatforms);
    multiArchIndex = {
      digest: indexResult.digest,
      byteLength: indexResult.byteLength,
    };
  }

  const gitCommitSha =
    options?.gitCommitSha ??
    (await resolveOptionalGitCommitSha(workspaceRoot, runCommand, env));

  const manifest: HubCandidatesManifest = {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    ...(gitCommitSha !== undefined ? { gitCommitSha } : {}),
    platformMode,
    productVersion,
    servicePackageName: HUB_SERVICE_PACKAGE_NAME,
    imageRepository: HUB_IMAGE_REPOSITORY,
    compose: {
      relativePath: HUB_COMPOSE_RELATIVE_PATH,
      sha256: composeSha256,
    },
    ...(multiArchIndex !== undefined
      ? {
          multiArchIndexDigest: multiArchIndex.digest,
          multiArchIndexByteLength: multiArchIndex.byteLength,
        }
      : {}),
    platforms: builtPlatforms,
  };

  const manifestPath = path.join(batchDir, HUB_CANDIDATES_MANIFEST_FILENAME);
  await writeJsonAtomic(manifestPath, manifest);

  const verified = await readVerifiedHubCandidates(batchDir, {
    expectedVersion: productVersion,
    expectedPlatformMode: platformMode,
  });

  const platformLines = verified.platforms.flatMap((candidate) => [
    `  platform=${candidate.platform} (expectedNodeArch=${candidate.expectedNodeArch})`,
    `    localTag=${candidate.localTag}`,
    `    imageId=${candidate.imageId}`,
    `    platformManifestDigest=${candidate.platformManifestDigest}`,
    `    archiveSha256=${candidate.archiveSha256} (${String(candidate.archiveByteLength)} bytes)`,
  ]);
  options?.stdout?.write(
    [
      `Prepared ${verified.platformMode} Hub candidates in ${verified.batchDir}`,
      `  productVersion=${verified.productVersion}`,
      ...(verified.multiArchIndexDigest !== undefined
        ? [
            `  multiArchIndexDigest=${verified.multiArchIndexDigest}${verified.multiArchIndexByteLength !== undefined ? ` (${String(verified.multiArchIndexByteLength)} bytes)` : ""}`,
          ]
        : []),
      ...platformLines,
      `  composeSha256=${verified.compose.sha256}`,
    ].join("\n") + "\n",
  );

  return verified;
}

function parseCliArgs(argv: readonly string[]): {
  readonly batchDir?: string | undefined;
  readonly workspaceRoot?: string | undefined;
} {
  const effectiveArgv = argv[0] === "--" ? argv.slice(1) : argv;
  let batchDir: string | undefined;
  let workspaceRoot: string | undefined;
  for (let index = 0; index < effectiveArgv.length; index++) {
    const arg = effectiveArgv[index];
    if (arg === "--batch-dir") {
      const next = effectiveArgv[++index];
      if (next === undefined || next.trim().length === 0) {
        throw new Error("--batch-dir requires a non-empty path argument.");
      }
      batchDir = next;
    } else if (arg === "--workspace-root") {
      const next = effectiveArgv[++index];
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
