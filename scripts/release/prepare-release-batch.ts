import { execFile } from "node:child_process";
import { appendFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  HUB_IMAGE_REPOSITORY,
  HUB_SERVICE_PACKAGE_NAME,
  readVerifiedHubCandidates,
  resolveVerifyPlatformMode,
} from "@star/tooling-config/hub-candidates";
import {
  readNpmCandidatesManifest,
  readVerifiedNpmCandidate,
} from "@star/tooling-config/npm-candidates";
import {
  assertHubRuntimeEvidenceMatchesBatch,
  buildMultiArchOciIndex,
  generateReleaseBatchId,
  getReleaseBatchManifestPath,
  readHubRuntimeEvidence,
  readReleaseBatchManifest,
  RELEASE_BATCH_ARTIFACT_NAME,
  RELEASE_BATCH_SCHEMA_VERSION,
  ReleaseBatchError,
  resolveReleaseBatchDir,
  verifyDownloadedReleaseBatch,
  writeJsonAtomic,
  type ReleaseBatchManifest,
  type ReleaseBatchNpmPackage,
  type ReleaseBatchWorkflowMetadata,
  type VerifyOciArchiveContentsFn,
} from "@star/tooling-config/release-batch";

import { generateProductReleaseNotes } from "./release-notes.ts";
import { resolveProductReleasePlan } from "./release-plan.ts";

const execFileAsync = promisify(execFile);
const DEFAULT_WORKSPACE_ROOT = path.resolve(import.meta.dirname, "../..");
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;

export type GitCommitResolver = (
  workspaceRoot: string,
  env: Readonly<Record<string, string | undefined>>,
) => Promise<string | undefined>;

export type PrepareReleaseBatchOptions = {
  readonly workspaceRoot?: string | undefined;
  readonly batchDir?: string | undefined;
  readonly verifyPlatforms?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly resolveGitHeadSha?: GitCommitResolver | undefined;
  readonly now?: (() => Date) | undefined;
  readonly nonce?: string | undefined;
};

export type PrepareReleaseBatchResult = {
  readonly batchDir: string;
  readonly manifestPath: string;
  readonly manifest: ReleaseBatchManifest;
};

export type FinalizeReleaseBatchOptions = {
  readonly workspaceRoot?: string | undefined;
  readonly batchDir?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly githubOutputPath?: string | undefined;
  readonly inspectOciArchiveContents?: VerifyOciArchiveContentsFn | undefined;
  readonly now?: (() => Date) | undefined;
};

export type FinalizeReleaseBatchResult = {
  readonly batchDir: string;
  readonly manifestPath: string;
  readonly manifest: ReleaseBatchManifest;
  readonly outputs: {
    readonly batchId: string;
    readonly productVersion: string;
    readonly gitCommitSha: string;
  };
};

async function defaultResolveGitHeadSha(
  workspaceRoot: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  const cleanEnv: Record<string, string | undefined> = { ...env };
  delete cleanEnv.GIT_DIR;
  delete cleanEnv.GIT_WORK_TREE;
  delete cleanEnv.GIT_INDEX_FILE;
  delete cleanEnv.GIT_COMMON_DIR;

  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: workspaceRoot,
      env: cleanEnv,
      encoding: "utf8",
    });
    const sha = stdout.trim();
    return GIT_SHA_PATTERN.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

function buildWorkflowMetadata(
  env: Readonly<Record<string, string | undefined>>,
  includeArtifactName: boolean,
): ReleaseBatchWorkflowMetadata {
  const repository = env.GITHUB_REPOSITORY?.trim();
  const ref = env.GITHUB_REF?.trim();
  const runId = env.GITHUB_RUN_ID?.trim();
  const rawAttempt = env.GITHUB_RUN_ATTEMPT?.trim();
  let runAttempt: number | undefined;
  if (rawAttempt !== undefined && rawAttempt.length > 0) {
    const parsed = Number.parseInt(rawAttempt, 10);
    if (
      !Number.isSafeInteger(parsed) ||
      parsed <= 0 ||
      String(parsed) !== rawAttempt
    ) {
      throw new ReleaseBatchError(
        "BATCH_MANIFEST_INVALID",
        `Invalid GITHUB_RUN_ATTEMPT value '${rawAttempt}'.`,
      );
    }
    runAttempt = parsed;
  }

  return {
    ...(repository !== undefined && repository.length > 0
      ? { repository }
      : {}),
    ...(ref !== undefined && ref.length > 0 ? { ref } : {}),
    ...(runId !== undefined && runId.length > 0 ? { runId } : {}),
    ...(runAttempt !== undefined ? { runAttempt } : {}),
    ...(includeArtifactName
      ? { artifactName: RELEASE_BATCH_ARTIFACT_NAME }
      : {}),
  };
}

/**
 * Merges `npm-candidates.json` and `hub-candidates.json` into `<batchDir>/release-batch.json`
 * (`verification.status = "prepared"`) after validating component version and commit parity.
 */
export async function prepareReleaseBatch(
  options?: PrepareReleaseBatchOptions,
): Promise<PrepareReleaseBatchResult> {
  const env = options?.env ?? process.env;
  const workspaceRoot = path.resolve(
    options?.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
  );
  const batchDir =
    options?.batchDir !== undefined
      ? path.resolve(options.batchDir)
      : resolveReleaseBatchDir({ cwd: workspaceRoot, env });
  const platformMode = resolveVerifyPlatformMode(
    options?.verifyPlatforms ?? env.STAR_VERIFY_PLATFORMS,
  );

  const plan = await resolveProductReleasePlan({
    workspaceRoot,
    mode: "candidate",
  });

  const npmManifest = await readNpmCandidatesManifest(batchDir);
  if (npmManifest.productVersion !== plan.productVersion) {
    throw new ReleaseBatchError(
      "BATCH_VERSION_MISMATCH",
      `npm-candidates.json productVersion '${npmManifest.productVersion}' does not match workspace plan version '${plan.productVersion}'.`,
    );
  }
  if (!GIT_SHA_PATTERN.test(npmManifest.gitCommitSha)) {
    throw new ReleaseBatchError(
      "BATCH_MANIFEST_INVALID",
      `npm-candidates.json gitCommitSha '${npmManifest.gitCommitSha}' is not a valid 40-char commit SHA.`,
    );
  }

  const resolveHead = options?.resolveGitHeadSha ?? defaultResolveGitHeadSha;
  const headSha = await resolveHead(workspaceRoot, env);
  if (headSha !== undefined && headSha !== npmManifest.gitCommitSha) {
    throw new ReleaseBatchError(
      "BATCH_COMMIT_MISMATCH",
      `npm-candidates.json gitCommitSha '${npmManifest.gitCommitSha}' does not match workspace HEAD '${headSha}'.`,
    );
  }

  const starCandidate = await readVerifiedNpmCandidate(
    batchDir,
    "@boringparts/star",
    plan.productVersion,
  );
  const starHubCandidate = await readVerifiedNpmCandidate(
    batchDir,
    "@boringparts/star-hub",
    plan.productVersion,
  );

  const hubVerified = await readVerifiedHubCandidates(batchDir, {
    expectedVersion: plan.productVersion,
    expectedPlatformMode: platformMode,
  });
  if (
    hubVerified.manifest.gitCommitSha !== undefined &&
    hubVerified.manifest.gitCommitSha !== npmManifest.gitCommitSha
  ) {
    throw new ReleaseBatchError(
      "BATCH_COMMIT_MISMATCH",
      `hub-candidates.json gitCommitSha '${hubVerified.manifest.gitCommitSha}' does not match npm-candidates.json '${npmManifest.gitCommitSha}'.`,
    );
  }

  if (platformMode === "dual") {
    const computedIndex = buildMultiArchOciIndex(hubVerified.platforms);
    if (
      computedIndex.digest !== hubVerified.multiArchIndexDigest ||
      (hubVerified.multiArchIndexByteLength !== undefined &&
        computedIndex.byteLength !== hubVerified.multiArchIndexByteLength)
    ) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `Multi-arch index digest mismatch during release batch preparation: hub-candidates.json=${String(hubVerified.multiArchIndexDigest)}, computed=${computedIndex.digest}.`,
      );
    }
  }

  const nowDate = options?.now?.() ?? new Date();
  const batchId = generateReleaseBatchId({
    gitCommitSha: npmManifest.gitCommitSha,
    productVersion: plan.productVersion,
    timestampMs: nowDate.getTime(),
    nonce: options?.nonce,
  });

  const npmPackages: readonly ReleaseBatchNpmPackage[] = [
    {
      name: "@boringparts/star",
      version: starCandidate.package.version,
      expectedBin: "star",
      relativePath: starCandidate.package.relativePath,
      byteLength: starCandidate.package.byteLength,
      sha512Integrity: starCandidate.package.integrity,
      sha256: starCandidate.package.sha256,
    },
    {
      name: "@boringparts/star-hub",
      version: starHubCandidate.package.version,
      expectedBin: "star-hub",
      relativePath: starHubCandidate.package.relativePath,
      byteLength: starHubCandidate.package.byteLength,
      sha512Integrity: starHubCandidate.package.integrity,
      sha256: starHubCandidate.package.sha256,
    },
  ];

  const manifest: ReleaseBatchManifest = {
    schemaVersion: RELEASE_BATCH_SCHEMA_VERSION,
    batchId,
    createdAt: nowDate.toISOString(),
    gitCommitSha: npmManifest.gitCommitSha,
    productVersion: plan.productVersion,
    workflow: buildWorkflowMetadata(env, false),
    compose: hubVerified.compose,
    npmPackages,
    hub: {
      imageRepository: HUB_IMAGE_REPOSITORY,
      servicePackageName: HUB_SERVICE_PACKAGE_NAME,
      version: plan.productVersion,
      ...(hubVerified.multiArchIndexDigest !== undefined
        ? { multiArchIndexDigest: hubVerified.multiArchIndexDigest }
        : {}),
      ...(hubVerified.multiArchIndexByteLength !== undefined
        ? { multiArchIndexByteLength: hubVerified.multiArchIndexByteLength }
        : {}),
      platforms: hubVerified.manifest.platforms,
    },
    verification: {
      platformMode,
      gate: "check:full",
      status: "prepared",
      conditionalLiveHarnessesExecuted: false,
      hubRuntimeInstances: [],
    },
  };

  const manifestPath = getReleaseBatchManifestPath(batchDir);
  await writeJsonAtomic(manifestPath, manifest);

  return {
    batchDir,
    manifestPath,
    manifest,
  };
}

function assertPreparedBatchMatchesCandidates(options: {
  readonly existing: ReleaseBatchManifest;
  readonly expectedVersion: string;
  readonly starPkg: Awaited<ReturnType<typeof readVerifiedNpmCandidate>>;
  readonly starHubPkg: Awaited<ReturnType<typeof readVerifiedNpmCandidate>>;
  readonly hubVerified: Awaited<ReturnType<typeof readVerifiedHubCandidates>>;
}): void {
  const { existing, expectedVersion, starPkg, starHubPkg, hubVerified } =
    options;
  if (existing.productVersion !== expectedVersion) {
    throw new ReleaseBatchError(
      "BATCH_VERSION_MISMATCH",
      `release-batch.json productVersion '${existing.productVersion}' does not match release plan version '${expectedVersion}'.`,
    );
  }
  if (starPkg.manifest.gitCommitSha !== existing.gitCommitSha) {
    throw new ReleaseBatchError(
      "BATCH_COMMIT_MISMATCH",
      `npm-candidates.json gitCommitSha '${starPkg.manifest.gitCommitSha}' does not match release-batch.json '${existing.gitCommitSha}'.`,
    );
  }
  if (
    hubVerified.manifest.gitCommitSha !== undefined &&
    hubVerified.manifest.gitCommitSha !== existing.gitCommitSha
  ) {
    throw new ReleaseBatchError(
      "BATCH_COMMIT_MISMATCH",
      `hub-candidates.json gitCommitSha '${hubVerified.manifest.gitCommitSha}' does not match release-batch.json '${existing.gitCommitSha}'.`,
    );
  }
  if (hubVerified.compose.sha256 !== existing.compose.sha256) {
    throw new ReleaseBatchError(
      "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      `hub-candidates.json compose.sha256 (${hubVerified.compose.sha256}) differs from release-batch.json (${existing.compose.sha256}).`,
    );
  }

  for (const candidate of [starPkg, starHubPkg] as const) {
    const entry = existing.npmPackages.find(
      (pkg) => pkg.name === candidate.package.name,
    );
    if (
      entry === undefined ||
      entry.sha512Integrity !== candidate.package.integrity ||
      entry.sha256 !== candidate.package.sha256 ||
      entry.byteLength !== candidate.package.byteLength ||
      entry.relativePath !== candidate.package.relativePath
    ) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `npm-candidates.json entry for '${candidate.package.name}' does not match release-batch.json.`,
      );
    }
  }

  if (
    hubVerified.multiArchIndexDigest !== existing.hub.multiArchIndexDigest ||
    hubVerified.platforms.length !== existing.hub.platforms.length
  ) {
    throw new ReleaseBatchError(
      "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      "hub-candidates.json platform list or multiArchIndexDigest does not match release-batch.json.",
    );
  }
  for (const platformCandidate of hubVerified.platforms) {
    const batchEntry = existing.hub.platforms.find(
      (entry) => entry.platform === platformCandidate.platform,
    );
    if (
      batchEntry === undefined ||
      batchEntry.archiveSha256 !== platformCandidate.archiveSha256 ||
      batchEntry.archiveByteLength !== platformCandidate.archiveByteLength ||
      batchEntry.imageId !== platformCandidate.imageId ||
      batchEntry.platformManifestDigest !==
        platformCandidate.platformManifestDigest
    ) {
      throw new ReleaseBatchError(
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
        `hub-candidates.json platform '${platformCandidate.platform}' does not match release-batch.json.`,
      );
    }
  }
}

/**
 * Finalizes a prepared dual-platform release batch after `pnpm run check:full` passes:
 * enforces release readiness (rejects `0.0.0` and unconsumed changesets), binds
 * verified dual-platform Hub runtime evidence and workflow provenance, upgrades
 * `verification.status` to `"passed"`, self-verifies all artifacts on disk, and
 * emits GitHub Actions `GITHUB_OUTPUT` keys when configured.
 */
export async function finalizeReleaseBatch(
  options?: FinalizeReleaseBatchOptions,
): Promise<FinalizeReleaseBatchResult> {
  const env = options?.env ?? process.env;
  const workspaceRoot = path.resolve(
    options?.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
  );
  const batchDir =
    options?.batchDir !== undefined
      ? path.resolve(options.batchDir)
      : resolveReleaseBatchDir({ cwd: workspaceRoot, env });

  const plan = await resolveProductReleasePlan({
    workspaceRoot,
    mode: "release",
  });

  const existing = await readReleaseBatchManifest(batchDir);
  if (existing.verification.platformMode !== "dual") {
    throw new ReleaseBatchError(
      "BATCH_DUAL_PLATFORM_REQUIRED",
      `Cannot finalize release batch '${existing.batchId}': platformMode is '${existing.verification.platformMode}', expected 'dual'.`,
    );
  }

  const githubSha = env.GITHUB_SHA?.trim();
  if (githubSha !== undefined && githubSha.length > 0) {
    if (!GIT_SHA_PATTERN.test(githubSha)) {
      throw new ReleaseBatchError(
        "BATCH_COMMIT_MISMATCH",
        `Invalid GITHUB_SHA '${githubSha}' while finalizing release batch '${existing.batchId}'.`,
      );
    }
    if (githubSha !== existing.gitCommitSha) {
      throw new ReleaseBatchError(
        "BATCH_COMMIT_MISMATCH",
        `GITHUB_SHA '${githubSha}' does not match batch gitCommitSha '${existing.gitCommitSha}'.`,
      );
    }
  }

  const [starPkg, starHubPkg, hubVerified, evidence] = await Promise.all([
    readVerifiedNpmCandidate(
      batchDir,
      "@boringparts/star",
      plan.productVersion,
    ),
    readVerifiedNpmCandidate(
      batchDir,
      "@boringparts/star-hub",
      plan.productVersion,
    ),
    readVerifiedHubCandidates(batchDir, {
      expectedVersion: plan.productVersion,
      expectedPlatformMode: "dual",
    }),
    readHubRuntimeEvidence(batchDir),
  ]);

  assertPreparedBatchMatchesCandidates({
    existing,
    expectedVersion: plan.productVersion,
    starPkg,
    starHubPkg,
    hubVerified,
  });

  if (evidence.platformMode !== "dual") {
    throw new ReleaseBatchError(
      "BATCH_RUNTIME_EVIDENCE_INVALID",
      `hub-runtime-evidence.json platformMode must be 'dual', got '${evidence.platformMode}'.`,
    );
  }
  if (evidence.productVersion !== plan.productVersion) {
    throw new ReleaseBatchError(
      "BATCH_RUNTIME_EVIDENCE_INVALID",
      `hub-runtime-evidence.json productVersion '${evidence.productVersion}' does not match '${plan.productVersion}'.`,
    );
  }
  if (evidence.composeSha256 !== existing.compose.sha256) {
    throw new ReleaseBatchError(
      "BATCH_RUNTIME_EVIDENCE_INVALID",
      `hub-runtime-evidence.json composeSha256 (${evidence.composeSha256}) does not match batch compose.sha256 (${existing.compose.sha256}).`,
    );
  }
  if (
    existing.hub.multiArchIndexDigest === undefined ||
    evidence.multiArchIndexDigest !== existing.hub.multiArchIndexDigest
  ) {
    throw new ReleaseBatchError(
      "BATCH_RUNTIME_EVIDENCE_INVALID",
      `hub-runtime-evidence.json multiArchIndexDigest (${String(evidence.multiArchIndexDigest)}) does not match batch multiArchIndexDigest (${String(existing.hub.multiArchIndexDigest)}).`,
    );
  }

  assertHubRuntimeEvidenceMatchesBatch({
    platformMode: "dual",
    productVersion: plan.productVersion,
    platforms: existing.hub.platforms,
    instances: evidence.hubRuntimeInstances,
  });

  const nowDate = options?.now?.() ?? new Date();
  const finalized: ReleaseBatchManifest = {
    ...existing,
    workflow: {
      ...existing.workflow,
      ...buildWorkflowMetadata(env, true),
    },
    verification: {
      platformMode: "dual",
      gate: "check:full",
      status: "passed",
      conditionalLiveHarnessesExecuted:
        env.STAR_CONDITIONAL_LIVE_HARNESSES_EXECUTED === "true",
      verifiedAt: nowDate.toISOString(),
      hubRuntimeInstances: evidence.hubRuntimeInstances,
    },
  };

  // Validate component changelogs and breaking-change migration guidance before
  // persisting a `"passed"` batch so incomplete release notes fail fast in verify.
  await generateProductReleaseNotes({
    batch: finalized,
    workspaceRoot,
    ...(finalized.workflow.repository !== undefined
      ? { repository: finalized.workflow.repository }
      : {}),
  });

  const manifestPath = getReleaseBatchManifestPath(batchDir);
  await writeJsonAtomic(manifestPath, finalized);

  await verifyDownloadedReleaseBatch({
    batchDir,
    expectedBatchId: finalized.batchId,
    expectedGitCommitSha: finalized.gitCommitSha,
    expectedProductVersion: finalized.productVersion,
    expectedPlatformMode: "dual",
    inspectOciArchiveContents: options?.inspectOciArchiveContents,
  });

  const outputs = {
    batchId: finalized.batchId,
    productVersion: finalized.productVersion,
    gitCommitSha: finalized.gitCommitSha,
  };

  const githubOutputPath =
    options?.githubOutputPath ?? env.GITHUB_OUTPUT?.trim();
  if (githubOutputPath !== undefined && githubOutputPath.length > 0) {
    const lines = [
      `batch-id=${outputs.batchId}`,
      `product-version=${outputs.productVersion}`,
      `git-commit-sha=${outputs.gitCommitSha}`,
    ];
    await appendFile(githubOutputPath, `${lines.join("\n")}\n`, "utf8");
  }

  return {
    batchDir,
    manifestPath,
    manifest: finalized,
    outputs,
  };
}

function parseCliArgs(argv: readonly string[]):
  | {
      readonly ok: true;
      readonly finalizeVerified: boolean;
      readonly batchDir?: string | undefined;
      readonly workspaceRoot?: string | undefined;
      readonly json: boolean;
    }
  | { readonly ok: false; readonly message: string } {
  const effectiveArgv = argv[0] === "--" ? argv.slice(1) : argv;
  let finalizeVerified = false;
  let batchDir: string | undefined;
  let workspaceRoot: string | undefined;
  let json = false;

  for (let index = 0; index < effectiveArgv.length; index += 1) {
    const arg = effectiveArgv[index]!;
    if (arg === "--finalize-verified") {
      finalizeVerified = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--batch-dir" || arg === "--workspace-root") {
      const value = effectiveArgv[index + 1];
      if (
        value === undefined ||
        value.startsWith("-") ||
        value.trim().length === 0
      ) {
        return { ok: false, message: `Missing value for ${arg}.` };
      }
      index += 1;
      if (arg === "--batch-dir") {
        batchDir = value;
      } else {
        workspaceRoot = value;
      }
      continue;
    }
    return { ok: false, message: `Unknown argument: ${arg}` };
  }

  return { ok: true, finalizeVerified, batchDir, workspaceRoot, json };
}

/**
 * CLI entry point for `prepare:release-batch` (default prepared batch generation
 * and `--finalize-verified` release batch binding).
 */
export async function runPrepareReleaseBatchCli(
  argv: readonly string[] = process.argv.slice(2),
  streams: {
    readonly stdout: Pick<NodeJS.WritableStream, "write">;
    readonly stderr: Pick<NodeJS.WritableStream, "write">;
  } = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    streams.stderr.write(
      `${parsed.message}\nUsage: node --conditions=source scripts/release/prepare-release-batch.ts [--finalize-verified] [--workspace-root <dir>] [--batch-dir <dir>] [--json]\n`,
    );
    return 2;
  }

  try {
    if (parsed.finalizeVerified) {
      const result = await finalizeReleaseBatch({
        workspaceRoot: parsed.workspaceRoot,
        batchDir: parsed.batchDir,
      });
      if (parsed.json) {
        streams.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        streams.stdout.write(
          [
            `Finalized verified release batch ${result.manifest.batchId}`,
            `  productVersion=${result.outputs.productVersion}`,
            `  gitCommitSha=${result.outputs.gitCommitSha}`,
            `  platformMode=${result.manifest.verification.platformMode}`,
            `  multiArchIndexDigest=${String(result.manifest.hub.multiArchIndexDigest)}`,
            `  manifestPath=${result.manifestPath}`,
          ].join("\n") + "\n",
        );
      }
      return 0;
    }

    const result = await prepareReleaseBatch({
      workspaceRoot: parsed.workspaceRoot,
      batchDir: parsed.batchDir,
    });
    if (parsed.json) {
      streams.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      streams.stdout.write(
        [
          `Prepared release batch ${result.manifest.batchId} (${result.manifest.verification.status})`,
          `  productVersion=${result.manifest.productVersion}`,
          `  gitCommitSha=${result.manifest.gitCommitSha}`,
          `  platformMode=${result.manifest.verification.platformMode}`,
          `  manifestPath=${result.manifestPath}`,
        ].join("\n") + "\n",
      );
    }
    return 0;
  } catch (error) {
    streams.stderr.write(
      `prepare-release-batch failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

const mainFile = process.argv[1];
if (
  mainFile !== undefined &&
  pathToFileURL(path.resolve(mainFile)).href === import.meta.url
) {
  void runPrepareReleaseBatchCli().then((code) => {
    process.exitCode = code;
  });
}
