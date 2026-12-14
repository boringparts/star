import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import {
  buildMultiArchOciIndex,
  HUB_COMPOSE_RELATIVE_PATH,
  HUB_RUNTIME_EVIDENCE_FILENAME,
  sha256Digest,
  writeJsonAtomic,
  type HubCandidatesManifest,
  type HubPlatform,
  type HubPlatformCandidate,
  type HubRuntimeEvidence,
} from "@star/tooling-config/hub-candidates";
import {
  computeFileDigests,
  NPM_CANDIDATES_MANIFEST_FILENAME,
  type NpmCandidatesManifest,
} from "@star/tooling-config/npm-candidates";
import {
  getReleaseBatchManifestPath,
  readReleaseBatchManifest,
  RELEASE_BATCH_ARTIFACT_NAME,
  ReleaseBatchError,
  resolveReleaseBatchDir,
  verifyDownloadedReleaseBatch,
  verifyOciArchiveInternalIntegrity,
  type ReleaseBatchErrorCode,
  type ReleaseBatchManifest,
} from "@star/tooling-config/release-batch";

import {
  computeNpmReleaseDistTag,
  NpmRegistryClient,
  NpmRegistryError,
} from "../../scripts/release/npm-registry-client.ts";
import {
  deterministicGzip,
  normalizeOciArchive,
} from "../../scripts/release/oci-archive.ts";
import {
  OCI_INDEX_MEDIA_TYPE,
  OCI_MANIFEST_MEDIA_TYPE,
  OciRegistryClient,
  OciRegistryError,
} from "../../scripts/release/oci-registry-client.ts";
import { EXPECTED_HUB_OCI_LABELS } from "../../scripts/release/prepare-hub-images.ts";
import {
  finalizeReleaseBatch,
  prepareReleaseBatch,
  runPrepareReleaseBatchCli,
} from "../../scripts/release/prepare-release-batch.ts";
import { ReleaseNotesError } from "../../scripts/release/release-notes.ts";
import {
  ReleasePlanError,
  runReleasePlanCli,
} from "../../scripts/release/release-plan.ts";
import { ControlledNpmRegistryServer } from "./support/controlled-npm-registry.ts";
import { ControlledOciRegistryServer } from "./support/controlled-oci-registry.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function parseJsonRecord(rawText: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(rawText);
  assert.ok(
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed),
    "Expected JSON object",
  );
  return { ...parsed };
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    encoding: "utf8",
  });
  return stdout.trim();
}

async function expectBatchError(
  action: () => Promise<unknown>,
  expectedCode: ReleaseBatchErrorCode,
): Promise<ReleaseBatchError> {
  let caught: unknown;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof ReleaseBatchError,
    `Expected ReleaseBatchError(${expectedCode}), got ${String(caught)}`,
  );
  assert.equal(caught.code, expectedCode);
  return caught;
}

async function writeWorkspaceChangelogs(
  workspaceRoot: string,
  version: string,
  mode:
    | "valid"
    | "missing-section"
    | "breaking-no-migration"
    | "breaking-with-migration",
): Promise<void> {
  const starDir = path.join(workspaceRoot, "packages/star");
  const starHubDir = path.join(workspaceRoot, "packages/star-hub");
  const apiDir = path.join(workspaceRoot, "apps/api");
  await Promise.all([
    mkdir(starDir, { recursive: true }),
    mkdir(starHubDir, { recursive: true }),
    mkdir(apiDir, { recursive: true }),
  ]);

  if (mode === "missing-section") {
    await writeFile(
      path.join(starDir, "CHANGELOG.md"),
      "# @boringparts/star\n\n## 0.0.9\n\n### Patch Changes\n\n- Earlier release.\n",
      "utf8",
    );
    await writeFile(
      path.join(starHubDir, "CHANGELOG.md"),
      `# @boringparts/star-hub\n\n## ${version}\n\n### Minor Changes\n\n- Archive query improvements.\n`,
      "utf8",
    );
    await writeFile(
      path.join(apiDir, "CHANGELOG.md"),
      `# @star/api\n\n## ${version}\n\n### Minor Changes\n\n- Hub health improvements.\n`,
      "utf8",
    );
    return;
  }

  const starEntry =
    mode === "breaking-no-migration"
      ? `- BREAKING CHANGE: Require v2 archive manifest payload.\n`
      : mode === "breaking-with-migration"
        ? [
            "- BREAKING CHANGE: Require v2 archive manifest payload.",
            "  **Impact:** 0.0.x nodes cannot upload sessions to the 0.1.0 Hub Server.",
            "  **Upgrade Order:** 1. Upgrade Hub Server to 0.1.0; 2. Upgrade star nodes and star-hub CLI.",
            "  **Migration:** Back up Hub data before restarting the container.",
          ].join("\n") + "\n"
        : `- abc1234: Add synchronized product release support.\n`;

  await writeFile(
    path.join(starDir, "CHANGELOG.md"),
    `# @boringparts/star\n\n## ${version}\n\n### Minor Changes\n\n${starEntry}`,
    "utf8",
  );
  await writeFile(
    path.join(starHubDir, "CHANGELOG.md"),
    `# @boringparts/star-hub\n\n## ${version}\n\n### Minor Changes\n\n- def5678: Add synchronized archive query support.\n`,
    "utf8",
  );
  await writeFile(
    path.join(apiDir, "CHANGELOG.md"),
    `# @star/api\n\n## ${version}\n\n### Minor Changes\n\n- 1122334: Add synchronized Hub Server support.\n`,
    "utf8",
  );
}

async function createIsolatedProductWorkspace(options: {
  readonly version: string;
  readonly unconsumedChangeset?: boolean | undefined;
  readonly changelogs?:
    | "none"
    | "valid"
    | "missing-section"
    | "breaking-no-migration"
    | "breaking-with-migration"
    | undefined;
}): Promise<{
  readonly workspaceRoot: string;
  readonly cleanup: () => Promise<void>;
}> {
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "star-batch-ws-"));
  try {
    for (const fileName of [
      "package.json",
      "pnpm-workspace.yaml",
      "pnpm-lock.yaml",
      "compose.yaml",
    ]) {
      await cp(
        path.join(REPO_ROOT, fileName),
        path.join(workspaceRoot, fileName),
      );
    }
    await cp(
      path.join(REPO_ROOT, ".changeset"),
      path.join(workspaceRoot, ".changeset"),
      { recursive: true },
    );
    if (options.unconsumedChangeset === true) {
      await writeFile(
        path.join(workspaceRoot, ".changeset", "pending-change.md"),
        '---\n"@boringparts/star": patch\n---\n\nUnconsumed test changeset.\n',
        "utf8",
      );
    }

    for (const groupDir of ["apps", "packages"]) {
      const sourceGroupPath = path.join(REPO_ROOT, groupDir);
      const entries = await readdir(sourceGroupPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        const pkgDir = path.join(workspaceRoot, groupDir, entry.name);
        await mkdir(pkgDir, { recursive: true });
        const raw = await readFile(
          path.join(sourceGroupPath, entry.name, "package.json"),
          "utf8",
        );
        const manifest = parseJsonRecord(raw);
        if (
          manifest.name === "@boringparts/star" ||
          manifest.name === "@boringparts/star-hub" ||
          manifest.name === "@star/api"
        ) {
          manifest.version = options.version;
        }
        await writeFile(
          path.join(pkgDir, "package.json"),
          `${JSON.stringify(manifest, null, 2)}\n`,
          "utf8",
        );
      }
    }

    const changelogMode =
      options.changelogs ?? (options.version === "0.0.0" ? "none" : "valid");
    if (changelogMode !== "none") {
      await writeWorkspaceChangelogs(
        workspaceRoot,
        options.version,
        changelogMode,
      );
    }

    return {
      workspaceRoot,
      cleanup: async () => {
        await rm(workspaceRoot, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(workspaceRoot, { recursive: true, force: true });
    throw error;
  }
}

async function createSyntheticTarball(options: {
  readonly outputPath: string;
  readonly packageName: string;
  readonly version: string;
  readonly marker: string;
}): Promise<void> {
  const stage = await mkdtemp(path.join(os.tmpdir(), "star-synth-tgz-"));
  try {
    const pkgRoot = path.join(stage, "package");
    await mkdir(path.join(pkgRoot, "dist"), { recursive: true });
    await writeFile(
      path.join(pkgRoot, "package.json"),
      JSON.stringify({
        name: options.packageName,
        version: options.version,
        license: "MIT",
      }),
      "utf8",
    );
    await writeFile(
      path.join(pkgRoot, "dist", "cli.js"),
      `#!/usr/bin/env node\n// ${options.marker}\n`,
      "utf8",
    );
    await mkdir(path.dirname(options.outputPath), { recursive: true });
    await execFileAsync("tar", [
      "--sort=name",
      "--mtime=@0",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "-czf",
      options.outputPath,
      "-C",
      stage,
      "package",
    ]);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function createNormalizedSyntheticOciArchive(options: {
  readonly batchDir: string;
  readonly platform: HubPlatform;
  readonly localTag: string;
  readonly relativeArchivePath: string;
  readonly variantMarker: string;
}): Promise<HubPlatformCandidate> {
  const stage = await mkdtemp(path.join(os.tmpdir(), "star-synth-oci-batch-"));
  try {
    const architecture = options.platform === "linux/arm64" ? "arm64" : "amd64";
    const expectedNodeArch = architecture === "arm64" ? "arm64" : "x64";
    const blobsDir = path.join(stage, "blobs", "sha256");
    await mkdir(blobsDir, { recursive: true });

    const layerPayload = Buffer.from(
      `layer-${architecture}-${options.variantMarker}`,
      "utf8",
    );
    const uncompressedDigest = sha256Digest(layerPayload);
    const compressedLayer = deterministicGzip(layerPayload);
    const layerDigest = sha256Digest(compressedLayer);
    await writeFile(
      path.join(blobsDir, layerDigest.slice("sha256:".length)),
      compressedLayer,
    );

    const configBytes = Buffer.from(
      JSON.stringify({
        architecture,
        os: "linux",
        config: {
          Labels: EXPECTED_HUB_OCI_LABELS,
        },
        rootfs: {
          type: "layers",
          diff_ids: [uncompressedDigest],
        },
      }),
      "utf8",
    );
    const configDigest = sha256Digest(configBytes);
    await writeFile(
      path.join(blobsDir, configDigest.slice("sha256:".length)),
      configBytes,
    );

    const manifestBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        config: {
          mediaType: "application/vnd.oci.image.config.v1+json",
          digest: configDigest,
          size: configBytes.byteLength,
        },
        layers: [
          {
            mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
            digest: layerDigest,
            size: compressedLayer.byteLength,
          },
        ],
      }),
      "utf8",
    );
    const manifestDigest = sha256Digest(manifestBytes);
    await writeFile(
      path.join(blobsDir, manifestDigest.slice("sha256:".length)),
      manifestBytes,
    );

    await writeFile(
      path.join(stage, "oci-layout"),
      JSON.stringify({ imageLayoutVersion: "1.0.0" }),
      "utf8",
    );
    await writeFile(
      path.join(stage, "index.json"),
      JSON.stringify({
        schemaVersion: 2,
        mediaType: OCI_INDEX_MEDIA_TYPE,
        manifests: [
          {
            mediaType: OCI_MANIFEST_MEDIA_TYPE,
            digest: manifestDigest,
            size: manifestBytes.byteLength,
            platform: { os: "linux", architecture },
          },
        ],
      }),
      "utf8",
    );

    const rawTarPath = path.join(stage, "raw.tar");
    await execFileAsync("tar", [
      "--sort=name",
      "--mtime=@0",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "-cf",
      rawTarPath,
      "-C",
      stage,
      "oci-layout",
      "index.json",
      "blobs",
    ]);

    const outputArchivePath = path.join(
      options.batchDir,
      options.relativeArchivePath,
    );
    const normalized = await normalizeOciArchive({
      rawTarPath,
      outputArchivePath,
      platform: options.platform,
      localTag: options.localTag,
      expectedOciLabels: EXPECTED_HUB_OCI_LABELS,
    });

    return {
      platform: options.platform,
      os: "linux",
      architecture,
      expectedNodeArch,
      relativeArchivePath: options.relativeArchivePath,
      archiveByteLength: normalized.archiveByteLength,
      archiveSha256: normalized.archiveSha256,
      localTag: normalized.localTag,
      imageId: normalized.imageId,
      platformManifestDigest: normalized.platformManifestDigest,
      platformManifestByteLength: normalized.platformManifestByteLength,
    };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function seedDualCandidateBatch(options: {
  readonly batchDir: string;
  readonly gitCommitSha: string;
  readonly productVersion: string;
  readonly variantMarker: string;
  readonly composeContent?: string | undefined;
}): Promise<{
  readonly multiArchIndexDigest: string;
  readonly multiArchIndexByteLength: number;
  readonly amd64: HubPlatformCandidate;
  readonly arm64: HubPlatformCandidate;
}> {
  const { batchDir, gitCommitSha, productVersion, variantMarker } = options;
  await mkdir(path.join(batchDir, "npm", "packages"), { recursive: true });
  await mkdir(path.join(batchDir, "compose"), { recursive: true });

  const starRel = `npm/packages/boringparts-star-${productVersion}.tgz`;
  const hubRel = `npm/packages/boringparts-star-hub-${productVersion}.tgz`;
  await createSyntheticTarball({
    outputPath: path.join(batchDir, starRel),
    packageName: "@boringparts/star",
    version: productVersion,
    marker: `star-${variantMarker}`,
  });
  await createSyntheticTarball({
    outputPath: path.join(batchDir, hubRel),
    packageName: "@boringparts/star-hub",
    version: productVersion,
    marker: `star-hub-${variantMarker}`,
  });

  const [starDigests, hubDigests] = await Promise.all([
    computeFileDigests(path.join(batchDir, starRel)),
    computeFileDigests(path.join(batchDir, hubRel)),
  ]);

  const npmManifest: NpmCandidatesManifest = {
    schemaVersion: 1,
    gitCommitSha,
    productVersion,
    packages: [
      {
        name: "@boringparts/star",
        version: productVersion,
        filename: path.basename(starRel),
        relativePath: starRel,
        integrity: starDigests.integrity,
        sha256: starDigests.sha256,
        byteLength: starDigests.byteLength,
      },
      {
        name: "@boringparts/star-hub",
        version: productVersion,
        filename: path.basename(hubRel),
        relativePath: hubRel,
        integrity: hubDigests.integrity,
        sha256: hubDigests.sha256,
        byteLength: hubDigests.byteLength,
      },
    ],
  };
  await writeJsonAtomic(
    path.join(batchDir, NPM_CANDIDATES_MANIFEST_FILENAME),
    npmManifest,
  );

  const composePath = path.join(batchDir, HUB_COMPOSE_RELATIVE_PATH);
  const composeText =
    options.composeContent ??
    `services:\n  hub:\n    image: \${STAR_HUB_IMAGE:-ghcr.io/boringparts/star-hub:latest}\n`;
  await writeFile(composePath, composeText, "utf8");
  const composeSha256 = sha256Digest(composeText);

  const amd64 = await createNormalizedSyntheticOciArchive({
    batchDir,
    platform: "linux/amd64",
    localTag: `star-hub-candidate:${gitCommitSha.slice(0, 16)}-amd64`,
    relativeArchivePath: "oci/star-hub-linux-amd64.oci.tar",
    variantMarker,
  });
  const arm64 = await createNormalizedSyntheticOciArchive({
    batchDir,
    platform: "linux/arm64",
    localTag: `star-hub-candidate:${gitCommitSha.slice(0, 16)}-arm64`,
    relativeArchivePath: "oci/star-hub-linux-arm64.oci.tar",
    variantMarker,
  });

  const multiArch = buildMultiArchOciIndex([amd64, arm64]);
  const hubManifest: HubCandidatesManifest = {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    gitCommitSha,
    platformMode: "dual",
    productVersion,
    servicePackageName: "@star/api",
    imageRepository: "ghcr.io/boringparts/star-hub",
    compose: {
      relativePath: HUB_COMPOSE_RELATIVE_PATH,
      sha256: composeSha256,
    },
    multiArchIndexDigest: multiArch.digest,
    multiArchIndexByteLength: multiArch.byteLength,
    platforms: [amd64, arm64],
  };
  await writeJsonAtomic(
    path.join(batchDir, "hub-candidates.json"),
    hubManifest,
  );

  const evidence: HubRuntimeEvidence = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    platformMode: "dual",
    productVersion,
    composeSha256,
    multiArchIndexDigest: multiArch.digest,
    multiArchIndexByteLength: multiArch.byteLength,
    hubRuntimeInstances: [
      {
        instance: "hubA",
        platform: "linux/amd64",
        expectedNodeArch: "x64",
        observedPlatform: "linux",
        observedNodeArch: "x64",
        observedServiceName: "@star/api",
        observedServiceVersion: productVersion,
        expectedImageId: amd64.imageId,
        observedImageId: amd64.imageId,
        platformManifestDigest: amd64.platformManifestDigest,
        localTag: amd64.localTag,
        verifiedAtStartup: true,
        verifiedAfterRestart: true,
        ingestRestartQueryExportPassed: true,
      },
      {
        instance: "hubB",
        platform: "linux/arm64",
        expectedNodeArch: "arm64",
        observedPlatform: "linux",
        observedNodeArch: "arm64",
        observedServiceName: "@star/api",
        observedServiceVersion: productVersion,
        expectedImageId: arm64.imageId,
        observedImageId: arm64.imageId,
        platformManifestDigest: arm64.platformManifestDigest,
        localTag: arm64.localTag,
        verifiedAtStartup: true,
        verifiedAfterRestart: true,
        ingestRestartQueryExportPassed: true,
      },
    ],
  };
  await writeJsonAtomic(
    path.join(batchDir, HUB_RUNTIME_EVIDENCE_FILENAME),
    evidence,
  );

  return {
    multiArchIndexDigest: multiArch.digest,
    multiArchIndexByteLength: multiArch.byteLength,
    amd64,
    arm64,
  };
}

function captureCliStreams(): {
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly readStdout: () => string;
  readonly readStderr: () => string;
} {
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
  stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
  return {
    stdout,
    stderr,
    readStdout: () => Buffer.concat(stdoutChunks).toString("utf8"),
    readStderr: () => Buffer.concat(stderrChunks).toString("utf8"),
  };
}

void describe("Release batch contract, finalization, recovery, and shared registry clients", () => {
  void it("matches prepared release-batch.json from //#prepare:release-batch with all on-disk artifacts and refuses unfinalized batches", async () => {
    const batchDir = resolveReleaseBatchDir({ cwd: REPO_ROOT });
    const manifest = await readReleaseBatchManifest(batchDir);
    const expectedHead = await runGit(REPO_ROOT, ["rev-parse", "HEAD"]);

    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.gitCommitSha, expectedHead);
    assert.match(
      manifest.batchId,
      new RegExp(`^batch-${expectedHead.slice(0, 12)}-`, "u"),
    );
    assert.equal(manifest.verification.gate, "check:full");
    assert.equal(manifest.verification.status, "prepared");
    assert.deepStrictEqual(manifest.verification.hubRuntimeInstances, []);

    const composeBytes = await readFile(
      path.join(batchDir, manifest.compose.relativePath),
    );
    assert.equal(sha256Digest(composeBytes), manifest.compose.sha256);

    assert.deepStrictEqual(
      manifest.npmPackages.map((pkg) => pkg.name).toSorted(),
      ["@boringparts/star", "@boringparts/star-hub"],
    );
    for (const pkg of manifest.npmPackages) {
      assert.equal(pkg.version, manifest.productVersion);
      const digests = await computeFileDigests(
        path.join(batchDir, pkg.relativePath),
      );
      assert.equal(digests.integrity, pkg.sha512Integrity);
      assert.equal(digests.sha256, pkg.sha256);
      assert.equal(digests.byteLength, pkg.byteLength);
    }

    assert.ok(manifest.hub.platforms.length >= 1);
    for (const platformEntry of manifest.hub.platforms) {
      const archivePath = path.join(
        batchDir,
        platformEntry.relativeArchivePath,
      );
      await verifyOciArchiveInternalIntegrity({
        archivePath,
        expectedPlatform: platformEntry.platform,
        expectedImageId: platformEntry.imageId,
        expectedPlatformManifestDigest: platformEntry.platformManifestDigest,
        expectedPlatformManifestByteLength:
          platformEntry.platformManifestByteLength,
      });
    }

    await expectBatchError(
      () => verifyDownloadedReleaseBatch({ batchDir }),
      "BATCH_NOT_VERIFIED",
    );
  });

  void it("release-plan CLI blocks 0.0.0 and unconsumed changesets in --mode release and succeeds on a clean release workspace", async () => {
    const zeroWs = await createIsolatedProductWorkspace({
      version: "0.0.0",
      unconsumedChangeset: false,
    });
    const unconsumedWs = await createIsolatedProductWorkspace({
      version: "0.1.0",
      unconsumedChangeset: true,
    });
    const cleanWs = await createIsolatedProductWorkspace({
      version: "0.1.0",
      unconsumedChangeset: false,
    });
    try {
      const zeroCli = captureCliStreams();
      const zeroExit = await runReleasePlanCli(
        ["--mode", "release", "--workspace-root", zeroWs.workspaceRoot],
        { stdout: zeroCli.stdout, stderr: zeroCli.stderr },
      );
      assert.equal(zeroExit, 1);
      assert.match(zeroCli.readStderr(), /UNRELEASED_ZERO_VERSION/u);

      const unconsumedCli = captureCliStreams();
      const unconsumedExit = await runReleasePlanCli(
        ["--mode", "release", "--workspace-root", unconsumedWs.workspaceRoot],
        { stdout: unconsumedCli.stdout, stderr: unconsumedCli.stderr },
      );
      assert.equal(unconsumedExit, 1);
      assert.match(unconsumedCli.readStderr(), /UNCONSUMED_CHANGESETS/u);

      const okCli = captureCliStreams();
      const okExit = await runReleasePlanCli(
        [
          "--",
          "--mode",
          "release",
          "--workspace-root",
          cleanWs.workspaceRoot,
          "--json",
        ],
        { stdout: okCli.stdout, stderr: okCli.stderr },
      );
      assert.equal(okExit, 0, okCli.readStderr());
      const parsedPlan = parseJsonRecord(okCli.readStdout());
      assert.equal(parsedPlan.productVersion, "0.1.0");
    } finally {
      await zeroWs.cleanup();
      await unconsumedWs.cleanup();
      await cleanWs.cleanup();
    }
  });

  void it("finalizes a dual-platform batch, preserves lossless same-run rerun recovery, and rejects unverified, native, wrong-version, cross-batch, rebuilt, tampered, missing, and invalid-runtime batches", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-batch-drill-"));
    const releaseWs = await createIsolatedProductWorkspace({
      version: "0.1.0",
    });
    const zeroWs = await createIsolatedProductWorkspace({ version: "0.0.0" });
    const unconsumedWs = await createIsolatedProductWorkspace({
      version: "0.1.0",
      unconsumedChangeset: true,
    });

    try {
      const commitSha = "a".repeat(40);
      const otherCommitSha = "b".repeat(40);
      const originalBatchDir = path.join(tempRoot, "original-batch");
      await seedDualCandidateBatch({
        batchDir: originalBatchDir,
        gitCommitSha: commitSha,
        productVersion: "0.1.0",
        variantMarker: "build-one",
      });

      const prepared = await prepareReleaseBatch({
        workspaceRoot: releaseWs.workspaceRoot,
        batchDir: originalBatchDir,
        verifyPlatforms: "dual",
        env: {},
        resolveGitHeadSha: async () => commitSha,
      });
      assert.equal(prepared.manifest.verification.status, "prepared");
      assert.match(
        prepared.manifest.batchId,
        /^batch-aaaaaaaaaaaa-0\.1\.0-\d+-[0-9a-f]{8}$/u,
      );

      // Gate not passed yet -> BATCH_NOT_VERIFIED.
      await expectBatchError(
        () =>
          verifyDownloadedReleaseBatch({
            batchDir: originalBatchDir,
            expectedBatchId: prepared.manifest.batchId,
            expectedGitCommitSha: commitSha,
            expectedProductVersion: "0.1.0",
          }),
        "BATCH_NOT_VERIFIED",
      );

      // Finalize fails fast on missing/incomplete changelogs BEFORE writing a "passed" batch.
      const missingSectionWs = await createIsolatedProductWorkspace({
        version: "0.1.0",
        changelogs: "missing-section",
      });
      const breakingNoMigrationWs = await createIsolatedProductWorkspace({
        version: "0.1.0",
        changelogs: "breaking-no-migration",
      });
      try {
        await assert.rejects(
          () =>
            finalizeReleaseBatch({
              workspaceRoot: missingSectionWs.workspaceRoot,
              batchDir: originalBatchDir,
              env: { GITHUB_SHA: commitSha },
            }),
          (err: unknown) =>
            err instanceof ReleaseNotesError &&
            err.code === "RELEASE_NOTES_MISSING",
        );
        assert.equal(
          (await readReleaseBatchManifest(originalBatchDir)).verification
            .status,
          "prepared",
        );

        await assert.rejects(
          () =>
            finalizeReleaseBatch({
              workspaceRoot: breakingNoMigrationWs.workspaceRoot,
              batchDir: originalBatchDir,
              env: { GITHUB_SHA: commitSha },
            }),
          (err: unknown) =>
            err instanceof ReleaseNotesError &&
            err.code === "RELEASE_NOTES_MIGRATION_MISSING",
        );
        assert.equal(
          (await readReleaseBatchManifest(originalBatchDir)).verification
            .status,
          "prepared",
        );
      } finally {
        await missingSectionWs.cleanup();
        await breakingNoMigrationWs.cleanup();
      }

      // Candidate mode works cleanly for 0.0.0 without CHANGELOG.md files.
      const candidateZeroBatchDir = path.join(tempRoot, "candidate-zero-batch");
      await seedDualCandidateBatch({
        batchDir: candidateZeroBatchDir,
        gitCommitSha: commitSha,
        productVersion: "0.0.0",
        variantMarker: "candidate-zero",
      });
      const preparedZero = await prepareReleaseBatch({
        workspaceRoot: zeroWs.workspaceRoot,
        batchDir: candidateZeroBatchDir,
        verifyPlatforms: "dual",
        env: {},
        resolveGitHeadSha: async () => commitSha,
      });
      assert.equal(preparedZero.manifest.productVersion, "0.0.0");
      assert.equal(preparedZero.manifest.verification.status, "prepared");

      // Finalize rejects 0.0.0 and unconsumed changesets before promoting status.
      await assert.rejects(
        () =>
          finalizeReleaseBatch({
            workspaceRoot: zeroWs.workspaceRoot,
            batchDir: originalBatchDir,
            env: { GITHUB_SHA: commitSha },
          }),
        (err: unknown) =>
          err instanceof ReleasePlanError &&
          err.code === "UNRELEASED_ZERO_VERSION",
      );
      await assert.rejects(
        () =>
          finalizeReleaseBatch({
            workspaceRoot: unconsumedWs.workspaceRoot,
            batchDir: originalBatchDir,
            env: { GITHUB_SHA: commitSha },
          }),
        (err: unknown) =>
          err instanceof ReleasePlanError &&
          err.code === "UNCONSUMED_CHANGESETS",
      );
      // Finalize also rejects mismatched GITHUB_SHA.
      await expectBatchError(
        () =>
          finalizeReleaseBatch({
            workspaceRoot: releaseWs.workspaceRoot,
            batchDir: originalBatchDir,
            env: { GITHUB_SHA: otherCommitSha },
          }),
        "BATCH_COMMIT_MISMATCH",
      );

      const githubOutputPath = path.join(tempRoot, "github_output.txt");
      const finalized = await finalizeReleaseBatch({
        workspaceRoot: releaseWs.workspaceRoot,
        batchDir: originalBatchDir,
        githubOutputPath,
        env: {
          GITHUB_SHA: commitSha,
          GITHUB_REPOSITORY: "boringparts/star",
          GITHUB_REF: "refs/heads/main",
          GITHUB_RUN_ID: "42424242",
          GITHUB_RUN_ATTEMPT: "2",
        },
      });

      assert.equal(finalized.manifest.batchId, prepared.manifest.batchId);
      assert.equal(finalized.manifest.verification.status, "passed");
      assert.equal(finalized.manifest.verification.platformMode, "dual");
      assert.equal(
        finalized.manifest.workflow.artifactName,
        RELEASE_BATCH_ARTIFACT_NAME,
      );
      assert.equal(finalized.manifest.workflow.repository, "boringparts/star");
      assert.equal(finalized.manifest.workflow.runId, "42424242");
      assert.equal(finalized.manifest.workflow.runAttempt, 2);
      const outputText = await readFile(githubOutputPath, "utf8");
      assert.match(
        outputText,
        new RegExp(`^batch-id=${finalized.manifest.batchId}$`, "mu"),
      );
      assert.match(outputText, /^product-version=0\.1\.0$/mu);
      assert.match(
        outputText,
        new RegExp(`^git-commit-sha=${commitSha}$`, "mu"),
      );

      // Simulate downloading original release-batch artifact on rerun of failed job.
      const rerunDownloadDir = path.join(tempRoot, "rerun-downloaded");
      await cp(originalBatchDir, rerunDownloadDir, { recursive: true });
      const verifiedRerun = await verifyDownloadedReleaseBatch({
        batchDir: rerunDownloadDir,
        expectedBatchId: finalized.outputs.batchId,
        expectedGitCommitSha: finalized.outputs.gitCommitSha,
        expectedProductVersion: finalized.outputs.productVersion,
      });
      assert.equal(verifiedRerun.manifest.batchId, finalized.manifest.batchId);
      assert.equal(verifiedRerun.npmPackages.length, 2);
      assert.equal(verifiedRerun.hubPlatforms.length, 2);

      // Same commit + same version rebuilt separately yields distinct batchId and digests:
      // cannot impersonate original batch, and swapping rebuilt files triggers integrity mismatch.
      const rebuiltBatchDir = path.join(tempRoot, "rebuilt-same-commit");
      await seedDualCandidateBatch({
        batchDir: rebuiltBatchDir,
        gitCommitSha: commitSha,
        productVersion: "0.1.0",
        variantMarker: "rebuilt-two",
      });
      await prepareReleaseBatch({
        workspaceRoot: releaseWs.workspaceRoot,
        batchDir: rebuiltBatchDir,
        verifyPlatforms: "dual",
        env: {},
        resolveGitHeadSha: async () => commitSha,
      });
      const finalizedRebuild = await finalizeReleaseBatch({
        workspaceRoot: releaseWs.workspaceRoot,
        batchDir: rebuiltBatchDir,
        env: { GITHUB_SHA: commitSha },
      });
      assert.notEqual(
        finalizedRebuild.manifest.batchId,
        finalized.manifest.batchId,
      );
      assert.notEqual(
        finalizedRebuild.manifest.npmPackages[0]!.sha512Integrity,
        finalized.manifest.npmPackages[0]!.sha512Integrity,
      );
      assert.notEqual(
        finalizedRebuild.manifest.hub.multiArchIndexDigest,
        finalized.manifest.hub.multiArchIndexDigest,
      );

      // 1. Rebuilt batch cannot impersonate original expectedBatchId -> BATCH_MISMATCH.
      await expectBatchError(
        () =>
          verifyDownloadedReleaseBatch({
            batchDir: rebuiltBatchDir,
            expectedBatchId: finalized.manifest.batchId,
            expectedGitCommitSha: commitSha,
            expectedProductVersion: "0.1.0",
          }),
        "BATCH_MISMATCH",
      );

      // 2. Swapping rebuilt .tgz or .oci.tar into original batch dir -> BATCH_ARTIFACT_INTEGRITY_MISMATCH.
      const swappedTarDir = path.join(tempRoot, "swapped-rebuilt-tgz");
      await cp(originalBatchDir, swappedTarDir, { recursive: true });
      await cp(
        path.join(
          rebuiltBatchDir,
          finalizedRebuild.manifest.npmPackages[0]!.relativePath,
        ),
        path.join(
          swappedTarDir,
          finalized.manifest.npmPackages[0]!.relativePath,
        ),
      );
      await expectBatchError(
        () =>
          verifyDownloadedReleaseBatch({
            batchDir: swappedTarDir,
            expectedBatchId: finalized.manifest.batchId,
            expectedGitCommitSha: commitSha,
            expectedProductVersion: "0.1.0",
          }),
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      );

      const swappedOciDir = path.join(tempRoot, "swapped-rebuilt-oci");
      await cp(originalBatchDir, swappedOciDir, { recursive: true });
      await cp(
        path.join(
          rebuiltBatchDir,
          finalizedRebuild.manifest.hub.platforms[0]!.relativeArchivePath,
        ),
        path.join(
          swappedOciDir,
          finalized.manifest.hub.platforms[0]!.relativeArchivePath,
        ),
      );
      await expectBatchError(
        () =>
          verifyDownloadedReleaseBatch({
            batchDir: swappedOciDir,
            expectedBatchId: finalized.manifest.batchId,
            expectedGitCommitSha: commitSha,
            expectedProductVersion: "0.1.0",
          }),
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      );

      // Helper for mutating release-batch.json in isolated copies.
      const cloneAndMutateManifest = async (
        label: string,
        mutator: (m: ReleaseBatchManifest) => unknown,
      ): Promise<string> => {
        const dir = path.join(tempRoot, `mut-${label}`);
        await cp(originalBatchDir, dir, { recursive: true });
        const raw = await readReleaseBatchManifest(dir);
        await writeJsonAtomic(getReleaseBatchManifestPath(dir), mutator(raw));
        return dir;
      };

      // Missing & invalid manifest.
      await expectBatchError(
        () =>
          verifyDownloadedReleaseBatch({
            batchDir: path.join(tempRoot, "does-not-exist"),
          }),
        "BATCH_MANIFEST_MISSING",
      );
      const invalidJsonDir = path.join(tempRoot, "invalid-json");
      await mkdir(invalidJsonDir, { recursive: true });
      await writeFile(
        getReleaseBatchManifestPath(invalidJsonDir),
        "{not-json",
        "utf8",
      );
      await expectBatchError(
        () => verifyDownloadedReleaseBatch({ batchDir: invalidJsonDir }),
        "BATCH_MANIFEST_INVALID",
      );

      // Non-dual batch (platformMode: "native") or dual missing arm64 -> BATCH_DUAL_PLATFORM_REQUIRED.
      const nativeModeDir = await cloneAndMutateManifest(
        "native-mode",
        (m) => ({
          ...m,
          verification: { ...m.verification, platformMode: "native" },
        }),
      );
      await expectBatchError(
        () => verifyDownloadedReleaseBatch({ batchDir: nativeModeDir }),
        "BATCH_DUAL_PLATFORM_REQUIRED",
      );

      const missingArm64Dir = await cloneAndMutateManifest(
        "missing-arm64",
        (m) => ({
          ...m,
          hub: {
            ...m.hub,
            platforms: m.hub.platforms.filter(
              (entry) => entry.platform === "linux/amd64",
            ),
          },
        }),
      );
      await expectBatchError(
        () => verifyDownloadedReleaseBatch({ batchDir: missingArm64Dir }),
        "BATCH_DUAL_PLATFORM_REQUIRED",
      );

      // 0.0.0 version even if marked passed & dual -> BATCH_VERSION_MISMATCH.
      const zeroPassedDir = await cloneAndMutateManifest(
        "zero-passed",
        (m) => ({
          ...m,
          productVersion: "0.0.0",
        }),
      );
      await expectBatchError(
        () => verifyDownloadedReleaseBatch({ batchDir: zeroPassedDir }),
        "BATCH_VERSION_MISMATCH",
      );

      // Wrong expected version & commit SHA.
      await expectBatchError(
        () =>
          verifyDownloadedReleaseBatch({
            batchDir: rerunDownloadDir,
            expectedProductVersion: "0.2.0",
          }),
        "BATCH_VERSION_MISMATCH",
      );
      await expectBatchError(
        () =>
          verifyDownloadedReleaseBatch({
            batchDir: rerunDownloadDir,
            expectedGitCommitSha: otherCommitSha,
          }),
        "BATCH_COMMIT_MISMATCH",
      );

      // Invalid runtime evidence (failing check / wrong arch / missing hubB).
      const failedRuntimeDir = await cloneAndMutateManifest(
        "failed-runtime",
        (m) => ({
          ...m,
          verification: {
            ...m.verification,
            hubRuntimeInstances: m.verification.hubRuntimeInstances.map(
              (inst) =>
                inst.instance === "hubB"
                  ? { ...inst, ingestRestartQueryExportPassed: false }
                  : inst,
            ),
          },
        }),
      );
      await expectBatchError(
        () => verifyDownloadedReleaseBatch({ batchDir: failedRuntimeDir }),
        "BATCH_RUNTIME_EVIDENCE_INVALID",
      );

      const wrongArchRuntimeDir = await cloneAndMutateManifest(
        "wrong-arch-runtime",
        (m) => ({
          ...m,
          verification: {
            ...m.verification,
            hubRuntimeInstances: m.verification.hubRuntimeInstances.map(
              (inst) =>
                inst.instance === "hubB"
                  ? { ...inst, observedNodeArch: "x64" }
                  : inst,
            ),
          },
        }),
      );
      await expectBatchError(
        () => verifyDownloadedReleaseBatch({ batchDir: wrongArchRuntimeDir }),
        "BATCH_RUNTIME_EVIDENCE_INVALID",
      );

      // Single-byte tampering preserving byteLength on .tgz, .oci.tar, and compose.yaml.
      const tamperTgzDir = path.join(tempRoot, "tamper-tgz-byte");
      await cp(originalBatchDir, tamperTgzDir, { recursive: true });
      const tgzPath = path.join(
        tamperTgzDir,
        finalized.manifest.npmPackages[1]!.relativePath,
      );
      const tgzBytes = Buffer.from(await readFile(tgzPath));
      tgzBytes[0] = (tgzBytes[0]! ^ 0x01) & 0xff;
      await writeFile(tgzPath, tgzBytes);
      await expectBatchError(
        () => verifyDownloadedReleaseBatch({ batchDir: tamperTgzDir }),
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      );

      const tamperOciDir = path.join(tempRoot, "tamper-oci-byte");
      await cp(originalBatchDir, tamperOciDir, { recursive: true });
      const ociPath = path.join(
        tamperOciDir,
        finalized.manifest.hub.platforms[1]!.relativeArchivePath,
      );
      const ociBytes = Buffer.from(await readFile(ociPath));
      ociBytes[ociBytes.byteLength - 1] =
        (ociBytes[ociBytes.byteLength - 1]! ^ 0x01) & 0xff;
      await writeFile(ociPath, ociBytes);
      await expectBatchError(
        () => verifyDownloadedReleaseBatch({ batchDir: tamperOciDir }),
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      );

      const tamperComposeDir = path.join(tempRoot, "tamper-compose");
      await cp(originalBatchDir, tamperComposeDir, { recursive: true });
      await writeFile(
        path.join(tamperComposeDir, HUB_COMPOSE_RELATIVE_PATH),
        "services:\n  hub:\n    image: evil/tampered:latest\n",
        "utf8",
      );
      await expectBatchError(
        () => verifyDownloadedReleaseBatch({ batchDir: tamperComposeDir }),
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      );

      // Forged multiArchIndexDigest mismatch.
      const badIndexDigestDir = await cloneAndMutateManifest(
        "bad-index-digest",
        (m) => ({
          ...m,
          hub: { ...m.hub, multiArchIndexDigest: `sha256:${"0".repeat(64)}` },
        }),
      );
      await expectBatchError(
        () => verifyDownloadedReleaseBatch({ batchDir: badIndexDigestDir }),
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      );

      // Forged internal OCI archive (even with matching archiveSha256/archiveByteLength in JSON) -> BATCH_ARTIFACT_INTEGRITY_MISMATCH.
      const forgedInternalOciDir = path.join(tempRoot, "forged-internal-oci");
      await cp(originalBatchDir, forgedInternalOciDir, { recursive: true });
      const amd64Entry = finalized.manifest.hub.platforms.find(
        (entry) => entry.platform === "linux/amd64",
      )!;
      const arm64Entry = finalized.manifest.hub.platforms.find(
        (entry) => entry.platform === "linux/arm64",
      )!;
      await cp(
        path.join(forgedInternalOciDir, arm64Entry.relativeArchivePath),
        path.join(forgedInternalOciDir, amd64Entry.relativeArchivePath),
      );
      await writeJsonAtomic(getReleaseBatchManifestPath(forgedInternalOciDir), {
        ...finalized.manifest,
        hub: {
          ...finalized.manifest.hub,
          platforms: finalized.manifest.hub.platforms.map((entry) =>
            entry.platform === "linux/amd64"
              ? {
                  ...entry,
                  archiveSha256: arm64Entry.archiveSha256,
                  archiveByteLength: arm64Entry.archiveByteLength,
                }
              : entry,
          ),
        },
      });
      await expectBatchError(
        () => verifyDownloadedReleaseBatch({ batchDir: forgedInternalOciDir }),
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      );

      // Missing original artifacts (.tgz, .oci.tar, and compose.yaml).
      const missingTgzDir = path.join(tempRoot, "missing-tgz");
      await cp(originalBatchDir, missingTgzDir, { recursive: true });
      await rm(
        path.join(
          missingTgzDir,
          finalized.manifest.npmPackages[0]!.relativePath,
        ),
      );
      await expectBatchError(
        () => verifyDownloadedReleaseBatch({ batchDir: missingTgzDir }),
        "BATCH_ARTIFACT_MISSING",
      );

      // allowMissingNpmTarballs: true allows ENOENT .tgz and reports presentOnDisk/missingNpmPackages,
      // while still enforcing byte integrity on present .tgz and presence/integrity on compose + .oci.tar.
      const allowedMissing = await verifyDownloadedReleaseBatch({
        batchDir: missingTgzDir,
        allowMissingNpmTarballs: true,
      });
      assert.deepStrictEqual(allowedMissing.missingNpmPackages, [
        finalized.manifest.npmPackages[0]!.name,
      ]);
      assert.deepStrictEqual(
        allowedMissing.npmPackages.map((pkg) => ({
          name: pkg.name,
          presentOnDisk: pkg.presentOnDisk,
        })),
        [
          {
            name: finalized.manifest.npmPackages[0]!.name,
            presentOnDisk: false,
          },
          {
            name: finalized.manifest.npmPackages[1]!.name,
            presentOnDisk: true,
          },
        ],
      );

      const missingPlusTamperedTgzDir = path.join(
        tempRoot,
        "missing-plus-tampered-tgz",
      );
      await cp(missingTgzDir, missingPlusTamperedTgzDir, { recursive: true });
      const secondTgzPath = path.join(
        missingPlusTamperedTgzDir,
        finalized.manifest.npmPackages[1]!.relativePath,
      );
      const secondTgzBytes = Buffer.from(await readFile(secondTgzPath));
      secondTgzBytes[0] = (secondTgzBytes[0]! ^ 0x01) & 0xff;
      await writeFile(secondTgzPath, secondTgzBytes);
      await expectBatchError(
        () =>
          verifyDownloadedReleaseBatch({
            batchDir: missingPlusTamperedTgzDir,
            allowMissingNpmTarballs: true,
          }),
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      );

      const missingOciDir = path.join(tempRoot, "missing-oci");
      await cp(originalBatchDir, missingOciDir, { recursive: true });
      await rm(
        path.join(
          missingOciDir,
          finalized.manifest.hub.platforms[0]!.relativeArchivePath,
        ),
      );
      await expectBatchError(
        () => verifyDownloadedReleaseBatch({ batchDir: missingOciDir }),
        "BATCH_ARTIFACT_MISSING",
      );
      await expectBatchError(
        () =>
          verifyDownloadedReleaseBatch({
            batchDir: missingOciDir,
            allowMissingNpmTarballs: true,
          }),
        "BATCH_ARTIFACT_MISSING",
      );

      // allowMissingHubArchives: true allows ENOENT .oci.tar and reports presentOnDisk/missingHubPlatforms,
      // while still enforcing byte/internal integrity on present .oci.tar and presence/integrity on compose.
      const allowedMissingOci = await verifyDownloadedReleaseBatch({
        batchDir: missingOciDir,
        allowMissingHubArchives: true,
      });
      assert.deepStrictEqual(allowedMissingOci.missingHubPlatforms, [
        finalized.manifest.hub.platforms[0]!.platform,
      ]);
      assert.deepStrictEqual(
        allowedMissingOci.hubPlatforms.map((platform) => ({
          platform: platform.platform,
          presentOnDisk: platform.presentOnDisk,
        })),
        [
          {
            platform: finalized.manifest.hub.platforms[0]!.platform,
            presentOnDisk: false,
          },
          {
            platform: finalized.manifest.hub.platforms[1]!.platform,
            presentOnDisk: true,
          },
        ],
      );

      const missingPlusTamperedOciDir = path.join(
        tempRoot,
        "missing-plus-tampered-oci",
      );
      await cp(missingOciDir, missingPlusTamperedOciDir, { recursive: true });
      const secondOciPath = path.join(
        missingPlusTamperedOciDir,
        finalized.manifest.hub.platforms[1]!.relativeArchivePath,
      );
      const secondOciBytes = Buffer.from(await readFile(secondOciPath));
      secondOciBytes[secondOciBytes.byteLength - 1] =
        (secondOciBytes[secondOciBytes.byteLength - 1]! ^ 0x01) & 0xff;
      await writeFile(secondOciPath, secondOciBytes);
      await expectBatchError(
        () =>
          verifyDownloadedReleaseBatch({
            batchDir: missingPlusTamperedOciDir,
            allowMissingHubArchives: true,
          }),
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      );

      const missingComposeDir = path.join(tempRoot, "missing-compose");
      await cp(originalBatchDir, missingComposeDir, { recursive: true });
      await rm(path.join(missingComposeDir, HUB_COMPOSE_RELATIVE_PATH));
      await expectBatchError(
        () => verifyDownloadedReleaseBatch({ batchDir: missingComposeDir }),
        "BATCH_ARTIFACT_MISSING",
      );
      await expectBatchError(
        () =>
          verifyDownloadedReleaseBatch({
            batchDir: missingComposeDir,
            allowMissingNpmTarballs: true,
            allowMissingHubArchives: true,
          }),
        "BATCH_ARTIFACT_MISSING",
      );
    } finally {
      await releaseWs.cleanup();
      await zeroWs.cleanup();
      await unconsumedWs.cleanup();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("exercises npm-registry-client against ControlledNpmRegistryServer for anonymous queries, tarball SHA-512 SRI, backport tags, and 401/403/429/5xx/timeout classification", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-npm-client-"));
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const client = new NpmRegistryClient({
      registryUrl: registry.url,
      timeoutMs: 1_500,
    });

    // 404 for unpublished package.
    const missing = await client.fetchPackument("@boringparts/star");
    assert.equal(missing.exists, false);
    assert.equal(missing.statusCode, 404);
    assert.equal(registry.requests[0]?.authorizationPresent, false);

    // Seed two versions (including backport check) and verify anonymous download + SHA-512 SRI.
    const tgzPath = path.join(tempRoot, "star-0.1.0.tgz");
    await createSyntheticTarball({
      outputPath: tgzPath,
      packageName: "@boringparts/star",
      version: "0.1.0",
      marker: "npm-client-test",
    });
    const expectedDigest = await computeFileDigests(tgzPath);
    const seeded = await registry.seedPackageVersion({
      name: "@boringparts/star",
      version: "0.1.0",
      tarballPath: tgzPath,
      distTags: { latest: "0.1.0" },
    });
    await registry.seedPackageVersion({
      name: "@boringparts/star",
      version: "0.2.0",
      tarballPath: tgzPath,
      distTags: { latest: "0.2.0" },
    });

    registry.clearRequests();
    const found = await client.fetchPackument("@boringparts/star");
    assert.equal(found.exists, true);
    assert.equal(found.statusCode, 200);
    assert.equal(found.distTags.latest, "0.2.0");
    assert.equal(found.highestPublishedSemver, "0.2.0");
    assert.equal(
      computeNpmReleaseDistTag("0.2.1", found.highestPublishedSemver),
      "latest",
    );
    assert.equal(
      computeNpmReleaseDistTag("0.1.1", found.highestPublishedSemver),
      "release-0.1",
    );

    const downloaded = await client.downloadTarball(seeded.tarballUrl);
    assert.equal(downloaded.sha512Integrity, expectedDigest.integrity);
    assert.equal(downloaded.sha256, expectedDigest.sha256);
    assert.equal(downloaded.byteLength, expectedDigest.byteLength);
    assert.ok(registry.requests.length >= 2);
    assert.equal(
      registry.requests.every((req) => !req.authorizationPresent),
      true,
    );

    // HTTP fault & timeout classification.
    for (const [statusCode, expectedCode, expectedCategory] of [
      [401, "NPM_QUERY_AUTH_REJECTED", "auth_rejected"],
      [403, "NPM_QUERY_AUTH_REJECTED", "auth_rejected"],
      [429, "NPM_QUERY_RATE_LIMITED", "rate_limited"],
      [503, "NPM_QUERY_SERVER_ERROR", "server_error"],
    ] as const) {
      registry.addFault({ statusCode, remainingHits: 1 });
      await assert.rejects(
        () => client.fetchPackument("@boringparts/star"),
        (err: unknown) =>
          err instanceof NpmRegistryError &&
          err.code === expectedCode &&
          err.category === expectedCategory &&
          err.statusCode === statusCode,
      );
    }

    registry.addFault({ delayMs: 1_000, statusCode: 200, remainingHits: 1 });
    await assert.rejects(
      () => client.fetchPackument("@boringparts/star", 100),
      (err: unknown) =>
        err instanceof NpmRegistryError &&
        err.code === "NPM_QUERY_TIMEOUT" &&
        err.category === "timeout",
    );

    // Tarball download 404 / 500 classification.
    await assert.rejects(
      () =>
        client.downloadTarball(
          registry.getTarballUrl("@boringparts/star", "9.9.9"),
        ),
      (err: unknown) =>
        err instanceof NpmRegistryError &&
        err.code === "NPM_TARBALL_DOWNLOAD_FAILED" &&
        err.statusCode === 404,
    );
    registry.addFault({ statusCode: 500, remainingHits: 1 });
    await assert.rejects(
      () => client.downloadTarball(seeded.tarballUrl),
      (err: unknown) =>
        err instanceof NpmRegistryError &&
        err.code === "NPM_TARBALL_DOWNLOAD_FAILED" &&
        err.category === "server_error" &&
        err.statusCode === 500,
    );
  });

  void it("exercises oci-registry-client against ControlledOciRegistryServer for Bearer handshake, openAsBlob streaming, Link pagination, private/public anonymous checks, and faults", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-oci-client-"));
    const registry = await ControlledOciRegistryServer.start({
      username: "release-bot",
      password: "bot-password",
      defaultVisibility: "private",
    });
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const repo = "boringparts/star-hub";
    const batchDir = path.join(tempRoot, "batch");
    const seeded = await seedDualCandidateBatch({
      batchDir,
      gitCommitSha: "c".repeat(40),
      productVersion: "0.1.0",
      variantMarker: "oci-client",
    });

    const authClient = new OciRegistryClient({
      registryBaseUrl: registry.url,
      credentials: { username: "release-bot", password: "bot-password" },
      timeoutMs: 2_000,
    });
    const anonClient = new OciRegistryClient({
      registryBaseUrl: registry.url,
      credentials: undefined,
      timeoutMs: 2_000,
    });

    // Empty repository tags/list -> repositoryExists: false (when authenticated).
    const emptyTags = await authClient.listTags({ repository: repo });
    assert.equal(emptyTags.repositoryExists, false);
    assert.deepStrictEqual(emptyTags.tags, []);

    // Unpack each .oci.tar and stream config + layers via uploadBlobFromFile (openAsBlob) + PUT manifests.
    for (const candidate of [seeded.amd64, seeded.arm64] as const) {
      const unpackDir = path.join(tempRoot, `unpack-${candidate.architecture}`);
      await mkdir(unpackDir, { recursive: true });
      await execFileAsync("tar", [
        "-xf",
        path.join(batchDir, candidate.relativeArchivePath),
        "-C",
        unpackDir,
      ]);

      const manifestHex = candidate.platformManifestDigest.slice(
        "sha256:".length,
      );
      const manifestBytes = await readFile(
        path.join(unpackDir, "blobs", "sha256", manifestHex),
      );
      const manifestJson = parseJsonRecord(manifestBytes.toString("utf8"));
      const manifestConfig = manifestJson.config;
      assert.ok(
        typeof manifestConfig === "object" &&
          manifestConfig !== null &&
          !Array.isArray(manifestConfig) &&
          "digest" in manifestConfig &&
          typeof manifestConfig.digest === "string" &&
          "size" in manifestConfig &&
          typeof manifestConfig.size === "number",
      );
      const manifestLayers = manifestJson.layers;
      assert.ok(Array.isArray(manifestLayers));

      const configRes = await authClient.uploadBlobFromFile({
        repository: repo,
        digest: manifestConfig.digest,
        filePath: path.join(
          unpackDir,
          "blobs",
          "sha256",
          manifestConfig.digest.slice("sha256:".length),
        ),
        expectedByteLength: manifestConfig.size,
      });
      assert.equal(configRes.uploaded, true);

      for (const layerEntry of manifestLayers) {
        assert.ok(
          typeof layerEntry === "object" &&
            layerEntry !== null &&
            !Array.isArray(layerEntry) &&
            "digest" in layerEntry &&
            typeof layerEntry.digest === "string" &&
            "size" in layerEntry &&
            typeof layerEntry.size === "number",
        );
        const layerRes = await authClient.uploadBlobFromFile({
          repository: repo,
          digest: layerEntry.digest,
          filePath: path.join(
            unpackDir,
            "blobs",
            "sha256",
            layerEntry.digest.slice("sha256:".length),
          ),
          expectedByteLength: layerEntry.size,
        });
        assert.equal(layerRes.uploaded, true);
      }

      // Second upload check hits HEAD and skips re-uploading.
      const dedupRes = await authClient.uploadBlobFromFile({
        repository: repo,
        digest: manifestConfig.digest,
        filePath: path.join(
          unpackDir,
          "blobs",
          "sha256",
          manifestConfig.digest.slice("sha256:".length),
        ),
      });
      assert.equal(dedupRes.alreadyExists, true);
      assert.equal(dedupRes.uploaded, false);

      const putPlatformRes = await authClient.putManifest({
        repository: repo,
        reference: candidate.platformManifestDigest,
        mediaType: OCI_MANIFEST_MEDIA_TYPE,
        manifestBytes,
        expectedDigest: candidate.platformManifestDigest,
      });
      assert.equal(putPlatformRes.digest, candidate.platformManifestDigest);
    }

    const indexBuilt = buildMultiArchOciIndex([seeded.amd64, seeded.arm64]);
    assert.equal(indexBuilt.digest, seeded.multiArchIndexDigest);
    for (const tag of ["0.1.0", "latest"] as const) {
      const putIndex = await authClient.putManifest({
        repository: repo,
        reference: tag,
        mediaType: OCI_INDEX_MEDIA_TYPE,
        manifestBytes: indexBuilt.bytes,
        expectedDigest: seeded.multiArchIndexDigest,
      });
      assert.equal(putIndex.digest, seeded.multiArchIndexDigest);
    }

    // Verify Link pagination with pageSize: 1 across both tags.
    const pagedTags = await authClient.listTags({
      repository: repo,
      pageSize: 1,
    });
    assert.equal(pagedTags.repositoryExists, true);
    assert.deepStrictEqual([...pagedTags.tags].toSorted(), ["0.1.0", "latest"]);

    // While private, anonymous pull verification fails with OCI_AUTH_REJECTED (401 and 403).
    await assert.rejects(
      () =>
        anonClient.verifyAnonymousPull({
          repository: repo,
          reference: "0.1.0",
          expectedIndexDigest: seeded.multiArchIndexDigest,
          expectedPlatforms: [seeded.amd64, seeded.arm64],
        }),
      (err: unknown) =>
        err instanceof OciRegistryError &&
        err.code === "OCI_AUTH_REJECTED" &&
        err.statusCode === 401,
    );
    registry.setRepositoryVisibility(repo, "private", {
      privateStatusCode: 403,
    });
    await assert.rejects(
      () =>
        anonClient.verifyAnonymousPull({
          repository: repo,
          reference: "0.1.0",
          expectedIndexDigest: seeded.multiArchIndexDigest,
          expectedPlatforms: [seeded.amd64, seeded.arm64],
        }),
      (err: unknown) =>
        err instanceof OciRegistryError &&
        err.code === "OCI_AUTH_REJECTED" &&
        err.statusCode === 403,
    );

    // Toggle repository visibility to public -> full anonymous verification succeeds.
    registry.setRepositoryVisibility(repo, "public");
    const anonResult = await anonClient.verifyAnonymousPull({
      repository: repo,
      reference: "0.1.0",
      expectedIndexDigest: seeded.multiArchIndexDigest,
      expectedPlatforms: [seeded.amd64, seeded.arm64],
    });
    assert.equal(anonResult.indexDigest, seeded.multiArchIndexDigest);
    assert.equal(anonResult.platforms.length, 2);

    // Fault (404, 500), digest mismatch, and timeout classification.
    const missingManifest = await anonClient.getManifest({
      repository: repo,
      reference: "9.9.9",
    });
    assert.equal(missingManifest.exists, false);
    assert.equal(missingManifest.statusCode, 404);
    const missingBlob = await anonClient.headBlob({
      repository: repo,
      digest: `sha256:${"f".repeat(64)}`,
    });
    assert.equal(missingBlob.exists, false);

    registry.addFault({ statusCode: 500, remainingHits: 1 });
    await assert.rejects(
      () =>
        anonClient.getManifest({
          repository: repo,
          reference: "0.1.0",
        }),
      (err: unknown) =>
        err instanceof OciRegistryError &&
        err.code === "OCI_SERVER_ERROR" &&
        err.statusCode === 500,
    );

    await assert.rejects(
      () =>
        anonClient.getManifest({
          repository: repo,
          reference: "0.1.0",
          expectedDigest: `sha256:${"0".repeat(64)}`,
        }),
      (err: unknown) =>
        err instanceof OciRegistryError && err.code === "OCI_DIGEST_MISMATCH",
    );

    registry.addFault({ delayMs: 1_000, statusCode: 200, remainingHits: 1 });
    await assert.rejects(
      () =>
        anonClient.getManifest({
          repository: repo,
          reference: "0.1.0",
          timeoutMs: 100,
        }),
      (err: unknown) =>
        err instanceof OciRegistryError && err.code === "OCI_TIMEOUT",
    );
  });

  void it("wraps invalid OCI config JSON as BATCH_ARTIFACT_INTEGRITY_MISMATCH and supports leading '--' in prepare-release-batch CLI", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-oci-json-"));
    try {
      const stage = path.join(tempRoot, "stage");
      const blobsDir = path.join(stage, "blobs", "sha256");
      await mkdir(blobsDir, { recursive: true });

      const layerBytes = deterministicGzip(Buffer.from("layer", "utf8"));
      const layerDigest = sha256Digest(layerBytes);
      await writeFile(
        path.join(blobsDir, layerDigest.slice("sha256:".length)),
        layerBytes,
      );

      const invalidConfigBytes = Buffer.from("{invalid-config-json", "utf8");
      const configDigest = sha256Digest(invalidConfigBytes);
      await writeFile(
        path.join(blobsDir, configDigest.slice("sha256:".length)),
        invalidConfigBytes,
      );

      const manifestBytes = Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: OCI_MANIFEST_MEDIA_TYPE,
          config: {
            mediaType: "application/vnd.oci.image.config.v1+json",
            digest: configDigest,
            size: invalidConfigBytes.byteLength,
          },
          layers: [
            {
              mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
              digest: layerDigest,
              size: layerBytes.byteLength,
            },
          ],
        }),
        "utf8",
      );
      const manifestDigest = sha256Digest(manifestBytes);
      await writeFile(
        path.join(blobsDir, manifestDigest.slice("sha256:".length)),
        manifestBytes,
      );
      await writeFile(
        path.join(stage, "oci-layout"),
        JSON.stringify({ imageLayoutVersion: "1.0.0" }),
        "utf8",
      );
      await writeFile(
        path.join(stage, "index.json"),
        JSON.stringify({
          schemaVersion: 2,
          mediaType: OCI_INDEX_MEDIA_TYPE,
          manifests: [
            {
              mediaType: OCI_MANIFEST_MEDIA_TYPE,
              digest: manifestDigest,
              size: manifestBytes.byteLength,
              platform: { os: "linux", architecture: "amd64" },
            },
          ],
        }),
        "utf8",
      );

      const archivePath = path.join(tempRoot, "bad-config.oci.tar");
      await execFileAsync("tar", [
        "--sort=name",
        "--mtime=@0",
        "--owner=0",
        "--group=0",
        "--numeric-owner",
        "-cf",
        archivePath,
        "-C",
        stage,
        "oci-layout",
        "index.json",
        "blobs",
      ]);

      await expectBatchError(
        () =>
          verifyOciArchiveInternalIntegrity({
            archivePath,
            expectedPlatform: "linux/amd64",
            expectedImageId: configDigest,
            expectedPlatformManifestDigest: manifestDigest,
            expectedPlatformManifestByteLength: manifestBytes.byteLength,
          }),
        "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      );

      const cliStreams = captureCliStreams();
      const badCliCode = await runPrepareReleaseBatchCli(
        ["--", "--unknown-flag"],
        { stdout: cliStreams.stdout, stderr: cliStreams.stderr },
      );
      assert.equal(badCliCode, 2);
      assert.match(
        cliStreams.readStderr(),
        /Unknown argument: --unknown-flag/u,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
