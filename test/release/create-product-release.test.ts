import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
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
  sha256Digest,
  writeJsonAtomic,
  type HubPlatform,
  type HubPlatformCandidate,
  type HubRuntimeInstanceEvidence,
} from "@star/tooling-config/hub-candidates";
import { computeFileDigests } from "@star/tooling-config/npm-candidates";
import {
  generateReleaseBatchId,
  getReleaseBatchManifestPath,
  RELEASE_BATCH_ARTIFACT_NAME,
  RELEASE_BATCH_SCHEMA_VERSION,
  type ReleaseBatchManifest,
  type ReleaseBatchNpmPackage,
} from "@star/tooling-config/release-batch";

import {
  createProductRelease,
  CreateProductReleaseError,
  PRODUCT_RELEASE_SUMMARY_FILENAME,
  runCreateProductReleaseCli,
  type CreateProductReleaseErrorCode,
} from "../../scripts/release/create-product-release.ts";
import {
  deterministicGzip,
  normalizeOciArchive,
} from "../../scripts/release/oci-archive.ts";
import {
  OCI_INDEX_MEDIA_TYPE,
  OCI_MANIFEST_MEDIA_TYPE,
} from "../../scripts/release/oci-registry-client.ts";
import { EXPECTED_HUB_OCI_LABELS } from "../../scripts/release/prepare-hub-images.ts";
import {
  GHCR_PUBLICATION_RECEIPT_FILENAME,
  type GhcrPublicationReceipt,
} from "../../scripts/release/publish-ghcr.ts";
import {
  NPM_PUBLICATION_RECEIPT_FILENAME,
  type NpmPublicationReceipt,
} from "../../scripts/release/publish-npm.ts";
import {
  generateProductReleaseNotes,
  ReleaseNotesError,
  type ReleaseNotesChangelogSourceMap,
} from "../../scripts/release/release-notes.ts";
import {
  PUBLIC_VERIFICATION_RECEIPT_FILENAME,
  type PublicVerificationReceipt,
} from "../../scripts/release/verify-public.ts";
import { ControlledGitHubApiServer } from "./support/controlled-github-api.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const REPO_SLUG = "boringparts/star";

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function captureStreams(): {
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

function parseJsonRecord(rawText: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(rawText);
  assert.ok(
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed),
    "Expected JSON object",
  );
  return { ...parsed };
}

async function expectCreateError(
  action: () => Promise<unknown>,
  expectedCode: CreateProductReleaseErrorCode,
): Promise<CreateProductReleaseError> {
  let caught: unknown;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof CreateProductReleaseError,
    `Expected CreateProductReleaseError(${expectedCode}), got ${String(caught)}`,
  );
  assert.equal(
    caught.code,
    expectedCode,
    `Expected code '${expectedCode}', got '${caught.code}': ${caught.message}`,
  );
  return caught;
}

async function createSyntheticTarball(options: {
  readonly outputPath: string;
  readonly packageName: string;
  readonly version: string;
  readonly marker: string;
}): Promise<void> {
  const stage = await mkdtemp(path.join(os.tmpdir(), "star-rel-16-tgz-"));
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

async function createSyntheticOciArchive(options: {
  readonly batchDir: string;
  readonly platform: HubPlatform;
  readonly localTag: string;
  readonly relativeArchivePath: string;
  readonly marker: string;
}): Promise<HubPlatformCandidate> {
  const stage = await mkdtemp(path.join(os.tmpdir(), "star-rel-16-oci-"));
  try {
    const architecture = options.platform === "linux/arm64" ? "arm64" : "amd64";
    const expectedNodeArch = architecture === "arm64" ? "arm64" : "x64";
    const blobsDir = path.join(stage, "blobs", "sha256");
    await mkdir(blobsDir, { recursive: true });

    const layerRaw = Buffer.from(
      `hub-layer-${architecture}-${options.marker}`,
      "utf8",
    );
    const compressedBytes = deterministicGzip(layerRaw);
    const layerDigest = sha256Digest(compressedBytes);
    await writeFile(
      path.join(blobsDir, layerDigest.slice("sha256:".length)),
      compressedBytes,
    );

    const configBytes = Buffer.from(
      JSON.stringify({
        architecture,
        os: "linux",
        config: { Labels: EXPECTED_HUB_OCI_LABELS },
        rootfs: {
          type: "layers",
          diff_ids: [sha256Digest(layerRaw)],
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
            size: compressedBytes.byteLength,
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

    const normalized = await normalizeOciArchive({
      rawTarPath,
      outputArchivePath: path.join(
        options.batchDir,
        options.relativeArchivePath,
      ),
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

async function writeDefaultChangelogs(
  workspaceDir: string,
  version: string,
  overrides?: ReleaseNotesChangelogSourceMap,
): Promise<void> {
  const starText =
    overrides?.["packages/star/CHANGELOG.md"] ??
    overrides?.["@boringparts/star"] ??
    overrides?.star ??
    `# @boringparts/star\n\n## ${version}\n\n### Minor Changes\n\n- abc1234: Add standalone node diagnostics command.\n- def5678: Align archive upload retries across CLI and Hub.\n\n### Patch Changes\n\n- Updated dependencies [abc1234]\n  - @star/protocol@${version}\n`;
  const starHubText =
    overrides?.["packages/star-hub/CHANGELOG.md"] ??
    overrides?.["@boringparts/star-hub"] ??
    overrides?.starHub ??
    `# @boringparts/star-hub\n\n## ${version}\n\n### Minor Changes\n\n- def5678: Align archive upload retries across CLI and Hub.\n- 1122334: Add strict export verification summary flags.\n\n### Patch Changes\n\n- Updated dependencies [1122334]\n  - @star/protocol@${version}\n`;
  const apiText =
    overrides?.["apps/api/CHANGELOG.md"] ??
    overrides?.["@star/api"] ??
    overrides?.api ??
    `# @star/api\n\n## ${version}\n\n### Minor Changes\n\n- 5566778: Expose dual-arch health diagnostics on \`@star/api\`.\n\n### Patch Changes\n\n- Updated dependencies [5566778]\n  - @star/protocol@${version}\n  - @star/tooling-config@${version}\n`;

  await mkdir(path.join(workspaceDir, "packages/star"), { recursive: true });
  await mkdir(path.join(workspaceDir, "packages/star-hub"), {
    recursive: true,
  });
  await mkdir(path.join(workspaceDir, "apps/api"), { recursive: true });

  await writeFile(
    path.join(workspaceDir, "packages/star/CHANGELOG.md"),
    starText,
    "utf8",
  );
  await writeFile(
    path.join(workspaceDir, "packages/star-hub/CHANGELOG.md"),
    starHubText,
    "utf8",
  );
  await writeFile(
    path.join(workspaceDir, "apps/api/CHANGELOG.md"),
    apiText,
    "utf8",
  );
}

type FullReleaseFixture = {
  readonly rootDir: string;
  readonly workspaceDir: string;
  readonly batchDir: string;
  readonly npmReceiptPath: string;
  readonly ghcrReceiptPath: string;
  readonly publicReceiptPath: string;
  readonly summaryPath: string;
  readonly manifest: ReleaseBatchManifest;
  readonly npmReceipt: NpmPublicationReceipt;
  readonly ghcrReceipt: GhcrPublicationReceipt;
  readonly publicReceipt: PublicVerificationReceipt;
  readonly amd64: HubPlatformCandidate;
  readonly arm64: HubPlatformCandidate;
  readonly multiArchIndexDigest: string;
};

async function createCompleteFourDocumentFixture(options: {
  readonly rootDir: string;
  readonly productVersion: string;
  readonly gitCommitSha?: string | undefined;
  readonly marker?: string | undefined;
  readonly npmAction?: "published" | "reused" | undefined;
  readonly ghcrAction?: "published" | "reused" | undefined;
  readonly changelogs?: ReleaseNotesChangelogSourceMap | undefined;
}): Promise<FullReleaseFixture> {
  const gitCommitSha = options.gitCommitSha ?? "a".repeat(40);
  const marker = options.marker ?? `v-${options.productVersion}`;
  const workspaceDir = path.join(options.rootDir, "workspace");
  const batchDir = path.join(options.rootDir, "batch");
  await mkdir(path.join(batchDir, "npm", "packages"), { recursive: true });
  await mkdir(path.join(batchDir, "compose"), { recursive: true });
  await writeDefaultChangelogs(
    workspaceDir,
    options.productVersion,
    options.changelogs,
  );

  const batchId = generateReleaseBatchId({
    gitCommitSha,
    productVersion: options.productVersion,
    timestampMs: 1_797_254_646_000,
    nonce: "1234abcd",
  });

  const starRel = `npm/packages/boringparts-star-${options.productVersion}.tgz`;
  const starHubRel = `npm/packages/boringparts-star-hub-${options.productVersion}.tgz`;
  const starTarballPath = path.join(batchDir, starRel);
  const starHubTarballPath = path.join(batchDir, starHubRel);

  await createSyntheticTarball({
    outputPath: starTarballPath,
    packageName: "@boringparts/star",
    version: options.productVersion,
    marker: `star-${marker}`,
  });
  await createSyntheticTarball({
    outputPath: starHubTarballPath,
    packageName: "@boringparts/star-hub",
    version: options.productVersion,
    marker: `star-hub-${marker}`,
  });

  const [starDigests, hubDigests] = await Promise.all([
    computeFileDigests(starTarballPath),
    computeFileDigests(starHubTarballPath),
  ]);

  const npmPackages: readonly ReleaseBatchNpmPackage[] = [
    {
      name: "@boringparts/star",
      version: options.productVersion,
      expectedBin: "star",
      relativePath: starRel,
      byteLength: starDigests.byteLength,
      sha512Integrity: starDigests.integrity,
      sha256: starDigests.sha256,
    },
    {
      name: "@boringparts/star-hub",
      version: options.productVersion,
      expectedBin: "star-hub",
      relativePath: starHubRel,
      byteLength: hubDigests.byteLength,
      sha512Integrity: hubDigests.integrity,
      sha256: hubDigests.sha256,
    },
  ];

  const composeText =
    "services:\n  hub:\n    image: ${STAR_HUB_IMAGE:-ghcr.io/boringparts/star-hub:latest}\n";
  await writeFile(
    path.join(batchDir, HUB_COMPOSE_RELATIVE_PATH),
    composeText,
    "utf8",
  );
  const composeSha256 = sha256Digest(composeText);

  const amd64 = await createSyntheticOciArchive({
    batchDir,
    platform: "linux/amd64",
    localTag: `star-hub-candidate:${gitCommitSha.slice(0, 16)}-amd64`,
    relativeArchivePath: "oci/star-hub-linux-amd64.oci.tar",
    marker,
  });
  const arm64 = await createSyntheticOciArchive({
    batchDir,
    platform: "linux/arm64",
    localTag: `star-hub-candidate:${gitCommitSha.slice(0, 16)}-arm64`,
    relativeArchivePath: "oci/star-hub-linux-arm64.oci.tar",
    marker,
  });
  const multiArch = buildMultiArchOciIndex([amd64, arm64]);

  const runtimeInstances: readonly HubRuntimeInstanceEvidence[] = [
    {
      instance: "hubA",
      platform: "linux/amd64",
      expectedNodeArch: "x64",
      observedPlatform: "linux",
      observedNodeArch: "x64",
      observedServiceName: "@star/api",
      observedServiceVersion: options.productVersion,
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
      observedServiceVersion: options.productVersion,
      expectedImageId: arm64.imageId,
      observedImageId: arm64.imageId,
      platformManifestDigest: arm64.platformManifestDigest,
      localTag: arm64.localTag,
      verifiedAtStartup: true,
      verifiedAfterRestart: true,
      ingestRestartQueryExportPassed: true,
    },
  ];

  const manifest: ReleaseBatchManifest = {
    schemaVersion: RELEASE_BATCH_SCHEMA_VERSION,
    batchId,
    createdAt: "2026-12-14T13:30:00.000Z",
    gitCommitSha,
    productVersion: options.productVersion,
    workflow: {
      repository: REPO_SLUG,
      ref: "refs/heads/main",
      runId: "999888777",
      runAttempt: 1,
      artifactName: RELEASE_BATCH_ARTIFACT_NAME,
      artifactId: "111222333",
    },
    compose: {
      relativePath: HUB_COMPOSE_RELATIVE_PATH,
      sha256: composeSha256,
    },
    npmPackages,
    hub: {
      imageRepository: "ghcr.io/boringparts/star-hub",
      servicePackageName: "@star/api",
      version: options.productVersion,
      multiArchIndexDigest: multiArch.digest,
      multiArchIndexByteLength: multiArch.byteLength,
      platforms: [amd64, arm64],
    },
    verification: {
      platformMode: "dual",
      gate: "check:full",
      status: "passed",
      conditionalLiveHarnessesExecuted: false,
      verifiedAt: "2026-12-14T13:42:00.000Z",
      hubRuntimeInstances: runtimeInstances,
    },
  };
  await writeJsonAtomic(getReleaseBatchManifestPath(batchDir), manifest);

  const npmAction = options.npmAction ?? "published";
  const npmReceiptPath = path.join(batchDir, NPM_PUBLICATION_RECEIPT_FILENAME);
  const npmReceipt: NpmPublicationReceipt = {
    schemaVersion: 1,
    status: "verified",
    batchId,
    gitCommitSha,
    productVersion: options.productVersion,
    mode: "oidc",
    registryUrl: "https://registry.npmjs.org",
    packages: [
      {
        name: "@boringparts/star",
        version: options.productVersion,
        action: npmAction,
        tagUsed: "latest",
        integrity: starDigests.integrity,
        sha256: starDigests.sha256,
        byteLength: starDigests.byteLength,
        remoteLatestTag: options.productVersion,
        verified: true,
        verifiedAt: "2026-12-14T13:45:00.000Z",
      },
      {
        name: "@boringparts/star-hub",
        version: options.productVersion,
        action: npmAction,
        tagUsed: "latest",
        integrity: hubDigests.integrity,
        sha256: hubDigests.sha256,
        byteLength: hubDigests.byteLength,
        remoteLatestTag: options.productVersion,
        verified: true,
        verifiedAt: "2026-12-14T13:45:01.000Z",
      },
    ],
    verifiedAt: "2026-12-14T13:45:02.000Z",
  };
  await writeJsonAtomic(npmReceiptPath, npmReceipt);

  const ghcrAction = options.ghcrAction ?? "published";
  const ghcrReceiptPath = path.join(
    batchDir,
    GHCR_PUBLICATION_RECEIPT_FILENAME,
  );
  const ghcrReceipt: GhcrPublicationReceipt = {
    schemaVersion: 1,
    status: "verified",
    batchId,
    gitCommitSha,
    productVersion: options.productVersion,
    imageRepository: "ghcr.io/boringparts/star-hub",
    registryBaseUrl: "https://ghcr.io",
    action: ghcrAction,
    multiArchIndexDigest: multiArch.digest,
    multiArchIndexByteLength: multiArch.byteLength,
    platforms: [
      {
        platform: "linux/amd64",
        os: "linux",
        architecture: "amd64",
        imageId: amd64.imageId,
        platformManifestDigest: amd64.platformManifestDigest,
        platformManifestByteLength: amd64.platformManifestByteLength,
      },
      {
        platform: "linux/arm64",
        os: "linux",
        architecture: "arm64",
        imageId: arm64.imageId,
        platformManifestDigest: arm64.platformManifestDigest,
        platformManifestByteLength: arm64.platformManifestByteLength,
      },
    ],
    latestTagUpdated: true,
    remoteLatestDigest: multiArch.digest,
    anonymousPullVerified: true,
    verifiedAt: "2026-12-14T13:48:00.000Z",
  };
  await writeJsonAtomic(ghcrReceiptPath, ghcrReceipt);

  const publicReceiptPath = path.join(
    batchDir,
    PUBLIC_VERIFICATION_RECEIPT_FILENAME,
  );
  const publicReceipt: PublicVerificationReceipt = {
    schemaVersion: 1,
    verifiedAt: "2026-12-14T13:55:00.000Z",
    batchId,
    gitCommitSha,
    productVersion: options.productVersion,
    platformMode: "dual",
    npmRegistryUrl: "https://registry.npmjs.org",
    ociRegistryBaseUrl: "https://ghcr.io",
    ociRepository: "boringparts/star-hub",
    composeSha256,
    npmPackages: [
      {
        name: "@boringparts/star",
        version: options.productVersion,
        expectedIntegrity: starDigests.integrity,
        remoteIntegrity: starDigests.integrity,
        downloadedIntegrity: starDigests.integrity,
        downloadedSha256: starDigests.sha256,
        byteLength: starDigests.byteLength,
        latestDistTag: options.productVersion,
        tarballUrl: `https://registry.npmjs.org/@boringparts/star/-/star-${options.productVersion}.tgz`,
        installDir: "/tmp/public-star",
        binPath: "/tmp/public-star/node_modules/.bin/star",
        installedVersion: options.productVersion,
      },
      {
        name: "@boringparts/star-hub",
        version: options.productVersion,
        expectedIntegrity: hubDigests.integrity,
        remoteIntegrity: hubDigests.integrity,
        downloadedIntegrity: hubDigests.integrity,
        downloadedSha256: hubDigests.sha256,
        byteLength: hubDigests.byteLength,
        latestDistTag: options.productVersion,
        tarballUrl: `https://registry.npmjs.org/@boringparts/star-hub/-/star-hub-${options.productVersion}.tgz`,
        installDir: "/tmp/public-star-hub",
        binPath: "/tmp/public-star-hub/node_modules/.bin/star-hub",
        installedVersion: options.productVersion,
      },
    ],
    oci: {
      repository: "boringparts/star-hub",
      versionReference: `ghcr.io/boringparts/star-hub:${options.productVersion}`,
      latestReference: "ghcr.io/boringparts/star-hub:latest",
      indexDigest: multiArch.digest,
      latestDigest: multiArch.digest,
      latestMatchedVersion: options.productVersion,
      platforms: [
        {
          platform: "linux/amd64",
          expectedNodeArch: "x64",
          platformManifestDigest: amd64.platformManifestDigest,
          imageId: amd64.imageId,
          pulledImageId: amd64.imageId,
          pulledImageRef: `ghcr.io/boringparts/star-hub:${options.productVersion}`,
          layerCount: 1,
        },
        {
          platform: "linux/arm64",
          expectedNodeArch: "arm64",
          platformManifestDigest: arm64.platformManifestDigest,
          imageId: arm64.imageId,
          pulledImageId: arm64.imageId,
          pulledImageRef: `ghcr.io/boringparts/star-hub@${arm64.platformManifestDigest}`,
          layerCount: 1,
        },
      ],
    },
    acceptance: {
      sourceKind: "verified-public",
      productVersion: options.productVersion,
      platformMode: "dual",
      hubAImageRef: `ghcr.io/boringparts/star-hub:${options.productVersion}`,
      hubAImageId: amd64.imageId,
      hubBImageRef: `ghcr.io/boringparts/star-hub@${arm64.platformManifestDigest}`,
      hubBImageId: arm64.imageId,
    },
  };
  await writeJsonAtomic(publicReceiptPath, publicReceipt);

  return {
    rootDir: options.rootDir,
    workspaceDir,
    batchDir,
    npmReceiptPath,
    ghcrReceiptPath,
    publicReceiptPath,
    summaryPath: path.join(options.rootDir, PRODUCT_RELEASE_SUMMARY_FILENAME),
    manifest,
    npmReceipt,
    ghcrReceipt,
    publicReceipt,
    amd64,
    arm64,
    multiArchIndexDigest: multiArch.digest,
  };
}

function extractTopLevelJobsFromReleaseWorkflow(
  workflowYaml: string,
): ReadonlyMap<string, string> {
  const lines = workflowYaml.split(/\r?\n/u);
  const jobsStartIndex = lines.findIndex((line) => line === "jobs:");
  assert.ok(
    jobsStartIndex >= 0,
    "release.yml must define a top-level jobs: map",
  );

  const jobs = new Map<string, string>();
  let currentJobName: string | undefined;
  let currentLines: string[] = [];

  for (let i = jobsStartIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\S/u.test(line)) {
      break;
    }
    const jobHeader = /^ {2}([a-zA-Z0-9_-]+):\s*$/u.exec(line);
    if (jobHeader !== null) {
      if (currentJobName !== undefined) {
        jobs.set(currentJobName, currentLines.join("\n"));
      }
      currentJobName = jobHeader[1]!;
      currentLines = [line];
      continue;
    }
    if (currentJobName !== undefined) {
      currentLines.push(line);
    }
  }
  if (currentJobName !== undefined) {
    jobs.set(currentJobName, currentLines.join("\n"));
  }
  return jobs;
}

void describe("product release notes, four-document gate, GitHub Release state machine, and workflow contract", () => {
  void it("1. creates single v<version> tag pinned to batch.gitCommitSha (even when branch moved to HEAD_NEW), sets make_latest='true', and writes secret-free summary", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-rel-16-1-"));
    const github = await ControlledGitHubApiServer.start({
      expectedToken: "ghs_super_secret_release_token_001",
    });
    t.after(async () => {
      await github.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const verifiedCommitSha = "1111111111111111111111111111111111111111";
    const headNewSha = "9999999999999999999999999999999999999999";
    github.seedCommit(REPO_SLUG, verifiedCommitSha);
    github.seedBranchHead(REPO_SLUG, "main", headNewSha);

    const fixture = await createCompleteFourDocumentFixture({
      rootDir: tempRoot,
      productVersion: "0.1.0",
      gitCommitSha: verifiedCommitSha,
      marker: "fresh-release",
    });
    const streams = captureStreams();

    const result = await createProductRelease({
      batchDir: fixture.batchDir,
      npmReceiptPath: fixture.npmReceiptPath,
      ghcrReceiptPath: fixture.ghcrReceiptPath,
      publicReceiptPath: fixture.publicReceiptPath,
      summaryPath: fixture.summaryPath,
      workspaceRoot: fixture.workspaceDir,
      expectedBatchId: fixture.manifest.batchId,
      expectedGitCommitSha: verifiedCommitSha,
      expectedProductVersion: "0.1.0",
      repository: REPO_SLUG,
      githubApiBaseUrl: github.url,
      env: { GITHUB_TOKEN: "ghs_super_secret_release_token_001" },
      stdout: streams.stdout,
      stderr: streams.stderr,
    });

    assert.deepStrictEqual(github.listStoredTags(REPO_SLUG), ["v0.1.0"]);
    const tagRef = github.getStoredTagRef(REPO_SLUG, "v0.1.0");
    assert.ok(tagRef !== undefined);
    assert.equal(tagRef.ref, "refs/tags/v0.1.0");
    assert.equal(tagRef.object.type, "commit");
    assert.equal(tagRef.object.sha, verifiedCommitSha);
    assert.notEqual(tagRef.object.sha, headNewSha);

    const refWrites = github.writeRequests.filter((req) =>
      req.pathname.endsWith("/git/refs"),
    );
    assert.equal(refWrites.length, 1);
    assert.deepStrictEqual(refWrites[0]!.bodyJson, {
      ref: "refs/tags/v0.1.0",
      sha: verifiedCommitSha,
    });

    const releases = github.listStoredReleases(REPO_SLUG);
    assert.equal(releases.length, 1);
    assert.equal(releases[0]!.tag_name, "v0.1.0");
    assert.equal(releases[0]!.target_commitish, verifiedCommitSha);
    assert.equal(releases[0]!.draft, false);
    assert.equal(releases[0]!.prerelease, false);
    assert.equal(releases[0]!.make_latest, "true");
    assert.ok(
      !/@boringparts\/star@/u.test(github.listStoredTags(REPO_SLUG).join(",")),
    );
    assert.ok(!/@star\//u.test(releases[0]!.body));

    assert.equal(result.summary.schemaVersion, 1);
    assert.equal(result.summary.repository, REPO_SLUG);
    assert.equal(result.summary.gitCommitSha, verifiedCommitSha);
    assert.equal(result.summary.productVersion, "0.1.0");
    assert.equal(result.summary.batchId, fixture.manifest.batchId);
    assert.equal(result.summary.tagName, "v0.1.0");
    assert.equal(result.summary.tagAction, "created");
    assert.equal(result.summary.releaseAction, "created");
    assert.equal(result.summary.makeLatest, "true");
    assert.equal(result.summary.releaseId, releases[0]!.id);
    assert.equal(
      result.summary.publicLinks.composeUrl,
      "https://raw.githubusercontent.com/boringparts/star/v0.1.0/compose.yaml",
    );
    assert.equal(
      result.summary.artifacts.ghcr.multiArchIndexDigest,
      fixture.multiArchIndexDigest,
    );
    assert.equal(result.summary.verificationScope.platformMode, "dual");
    assert.equal(
      result.summary.verificationScope.publicVerificationVerifiedAt,
      fixture.publicReceipt.verifiedAt,
    );
    assert.equal(
      result.summary.verificationScope.conditionalLiveHarnessesExecuted,
      false,
    );

    const summaryRaw = await readFile(fixture.summaryPath, "utf8");
    const combinedLogs = `${streams.readStdout()}\n${streams.readStderr()}`;
    assert.ok(!summaryRaw.includes("ghs_super_secret_release_token_001"));
    assert.ok(!combinedLogs.includes("ghs_super_secret_release_token_001"));
    assert.ok(
      !releases[0]!.body.includes("ghs_super_secret_release_token_001"),
    );
  });

  void it("2. generates deterministic English release notes with deduplication, @star/api mapping, zero @star/* leakage, install guidance, provenance, and breaking-change migration guard", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-rel-16-2-"));
    t.after(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    const fixture = await createCompleteFourDocumentFixture({
      rootDir: tempRoot,
      productVersion: "0.2.0",
      gitCommitSha: "2".repeat(40),
      marker: "release-notes",
    });

    const notesFirst = await generateProductReleaseNotes({
      batch: fixture.manifest,
      workspaceRoot: fixture.workspaceDir,
      repository: REPO_SLUG,
    });
    const notesSecond = await generateProductReleaseNotes({
      batch: fixture.manifest,
      workspaceRoot: fixture.workspaceDir,
      repository: REPO_SLUG,
    });
    assert.equal(notesFirst.body, notesSecond.body);

    const body = notesFirst.body;
    // Deduplication: shared change bullet appears once under Shared Changes, not repeated under star/star-hub.
    const sharedPhrase = "Align archive upload retries across CLI and Hub.";
    assert.equal(body.split(sharedPhrase).length - 1, 1);
    assert.match(body, /Product Highlights & Shared Changes/u);
    assert.match(body, /Node CLI & SDK \(@boringparts\/star\)/u);
    assert.match(body, /Archive Query CLI \(@boringparts\/star-hub\)/u);
    assert.match(body, /Hub Server \(ghcr\.io\/boringparts\/star-hub\)/u);

    // Stripped Changesets boilerplate and zero internal `@star/*` leakage.
    assert.ok(!/Updated dependencies/iu.test(body));
    assert.ok(!/workspace:\*/iu.test(body));
    assert.ok(!/@star\//u.test(body));

    // Install/deploy guidance & provenance.
    assert.match(body, /npm install -g @boringparts\/star@0\.2\.0/u);
    assert.match(body, /npm install -g @boringparts\/star@latest/u);
    assert.match(body, /npm install -g @boringparts\/star-hub@0\.2\.0/u);
    assert.match(body, /npm install -g @boringparts\/star-hub@latest/u);
    assert.match(body, /@boringparts\/star\/client/u);
    assert.match(body, /ghcr\.io\/boringparts\/star-hub:0\.2\.0/u);
    assert.match(body, /ghcr\.io\/boringparts\/star-hub:latest/u);
    assert.match(body, /linux\/amd64/u);
    assert.match(body, /linux\/arm64/u);
    assert.match(
      body,
      /https:\/\/raw\.githubusercontent\.com\/boringparts\/star\/v0\.2\.0\/compose\.yaml/u,
    );
    assert.match(body, /## Verified Artifacts & Provenance/u);
    assert.ok(body.includes(fixture.manifest.gitCommitSha));
    assert.ok(body.includes(fixture.manifest.batchId));
    assert.ok(body.includes(fixture.manifest.npmPackages[0]!.sha512Integrity));
    assert.ok(body.includes(fixture.manifest.npmPackages[1]!.sha512Integrity));
    assert.ok(body.includes(fixture.multiArchIndexDigest));
    assert.ok(body.includes(fixture.amd64.platformManifestDigest));
    assert.ok(body.includes(fixture.amd64.imageId));
    assert.ok(body.includes(fixture.arm64.platformManifestDigest));
    assert.ok(body.includes(fixture.arm64.imageId));

    // Missing changelog section -> RELEASE_NOTES_MISSING.
    await assert.rejects(
      () =>
        generateProductReleaseNotes({
          batch: fixture.manifest,
          changelogs: {
            "@boringparts/star":
              "## 0.2.0\n\n### Patch Changes\n\n- No changes in this release.\n",
            "@boringparts/star-hub":
              "## 0.2.0\n\n### Patch Changes\n\n- Updated dependencies\n  - @star/protocol@0.2.0\n",
            "@star/api": "## 0.2.0\n\nNo changes in this release.\n",
          },
        }),
      (err: unknown) =>
        err instanceof ReleaseNotesError &&
        err.code === "RELEASE_NOTES_MISSING",
    );
    await assert.rejects(
      () =>
        generateProductReleaseNotes({
          batch: fixture.manifest,
          workspaceRoot: path.join(tempRoot, "missing-workspace"),
        }),
      (err: unknown) =>
        err instanceof ReleaseNotesError &&
        err.code === "RELEASE_NOTES_MISSING",
    );

    // Breaking-change guard: 0.x cross-minor incompatible upgrade without impact/upgradeOrder/migration -> RELEASE_NOTES_MIGRATION_MISSING.
    const breakingChangelogsNoGuidance: ReleaseNotesChangelogSourceMap = {
      "@boringparts/star":
        "## 0.2.0\n\n### Minor Changes\n\n- BREAKING CHANGE: Require v2 archive manifest payload.\n",
      "@boringparts/star-hub":
        "## 0.2.0\n\n### Minor Changes\n\n- Support v2 archive exports.\n",
      "@star/api":
        "## 0.2.0\n\n### Breaking Changes\n\n- Reject v1 ingest payloads on @star/api.\n",
    };

    await assert.rejects(
      () =>
        generateProductReleaseNotes({
          batch: fixture.manifest,
          changelogs: breakingChangelogsNoGuidance,
        }),
      (err: unknown) =>
        err instanceof ReleaseNotesError &&
        err.code === "RELEASE_NOTES_MIGRATION_MISSING",
    );

    // 0.x cross-minor incompatible wording without migration guidance also fails.
    await assert.rejects(
      () =>
        generateProductReleaseNotes({
          batch: fixture.manifest,
          changelogs: {
            "@boringparts/star":
              "## 0.2.0\n\n### Minor Changes\n\n- Archive payload is incompatible with 0.1.x hubs.\n",
            "@boringparts/star-hub":
              "## 0.2.0\n\n### Minor Changes\n\n- Support 0.2.0 archive exports.\n",
            "@star/api": "## 0.2.0\n\nNo changes in this release.\n",
          },
        }),
      (err: unknown) =>
        err instanceof ReleaseNotesError &&
        err.code === "RELEASE_NOTES_MIGRATION_MISSING",
    );

    // Partial guidance (missing migration) still fails with RELEASE_NOTES_MIGRATION_MISSING.
    await assert.rejects(
      () =>
        generateProductReleaseNotes({
          batch: fixture.manifest,
          changelogs: breakingChangelogsNoGuidance,
          migration: {
            impact: "0.1.x nodes fail to upload to 0.2.0 Hub.",
            upgradeOrder: "Upgrade Hub Server first, then nodes.",
          },
        }),
      (err: unknown) =>
        err instanceof ReleaseNotesError &&
        err.code === "RELEASE_NOTES_MIGRATION_MISSING",
    );

    // Complete inline migration guidance passes and renders near top.
    const inlineBreakingNotes = await generateProductReleaseNotes({
      batch: fixture.manifest,
      changelogs: {
        "@boringparts/star": `## 0.2.0

### Minor Changes

- BREAKING CHANGE: Require v2 archive manifest payload.
  **Impact:** 0.1.x star nodes cannot upload sessions to a 0.2.0 Hub Server.
  **Upgrade Order:** 1. Drain active sessions; 2. Upgrade Hub Server to 0.2.0; 3. Upgrade star nodes and star-hub CLI.
  **Migration:** Back up /data/hub.sqlite before restarting the Hub container.
`,
        "@boringparts/star-hub":
          "## 0.2.0\n\n### Minor Changes\n\n- Support v2 archive exports.\n",
        "@star/api":
          "## 0.2.0\n\n### Major Changes\n\n- Reject v1 ingest payloads on `@star/api`.\n",
      },
    });
    assert.equal(inlineBreakingNotes.hasBreakingChanges, true);
    const breakingIdx = inlineBreakingNotes.body.indexOf(
      "## Breaking Changes & Upgrade Order",
    );
    const whatsChangedIdx =
      inlineBreakingNotes.body.indexOf("## What's Changed");
    assert.ok(breakingIdx > 0 && whatsChangedIdx > breakingIdx);
    assert.match(inlineBreakingNotes.body, /### Impact/u);
    assert.match(inlineBreakingNotes.body, /### Upgrade Order/u);
    assert.match(inlineBreakingNotes.body, /### Migration Requirements/u);
    assert.ok(!/@star\//u.test(inlineBreakingNotes.body));

    // Also verify createProductRelease propagates RELEASE_NOTES_MIGRATION_MISSING with ZERO writes.
    const github = await ControlledGitHubApiServer.start();
    t.after(async () => {
      await github.close();
    });
    github.seedCommit(REPO_SLUG, fixture.manifest.gitCommitSha);
    await assert.rejects(
      () =>
        createProductRelease({
          batchDir: fixture.batchDir,
          npmReceiptPath: fixture.npmReceiptPath,
          ghcrReceiptPath: fixture.ghcrReceiptPath,
          publicReceiptPath: fixture.publicReceiptPath,
          summaryPath: fixture.summaryPath,
          changelogs: breakingChangelogsNoGuidance,
          githubApiBaseUrl: github.url,
          githubToken: "tok",
        }),
      (err: unknown) =>
        err instanceof ReleaseNotesError &&
        err.code === "RELEASE_NOTES_MIGRATION_MISSING",
    );
    assert.equal(github.writeRequests.length, 0);
  });

  void it("3. accepts zero new npm uploads (action: 'reused') and still checks/creates tag and Release", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-rel-16-3-"));
    const github = await ControlledGitHubApiServer.start();
    t.after(async () => {
      await github.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const commitSha = "3".repeat(40);
    github.seedCommit(REPO_SLUG, commitSha);
    const fixture = await createCompleteFourDocumentFixture({
      rootDir: tempRoot,
      productVersion: "0.1.0",
      gitCommitSha: commitSha,
      marker: "reused-npm",
      npmAction: "reused",
      ghcrAction: "reused",
    });

    const result = await createProductRelease({
      batchDir: fixture.batchDir,
      npmReceiptPath: fixture.npmReceiptPath,
      ghcrReceiptPath: fixture.ghcrReceiptPath,
      publicReceiptPath: fixture.publicReceiptPath,
      summaryPath: fixture.summaryPath,
      workspaceRoot: fixture.workspaceDir,
      githubApiBaseUrl: github.url,
      githubToken: "tok",
    });

    assert.equal(result.summary.tagAction, "created");
    assert.equal(result.summary.releaseAction, "created");
    assert.equal(result.summary.artifacts.npmPackages[0]!.action, "reused");
    assert.equal(result.summary.artifacts.npmPackages[1]!.action, "reused");
    assert.equal(result.summary.artifacts.ghcr.action, "reused");
  });

  void it("4. recovers partial release when tag (lightweight or annotated) already matches gitCommitSha and Release is missing with ZERO tag writes", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-rel-16-4-"));
    t.after(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    for (const tagStyle of ["lightweight", "annotated"] as const) {
      const github = await ControlledGitHubApiServer.start();
      const subDir = path.join(tempRoot, tagStyle);
      const commitSha = (tagStyle === "lightweight" ? "4" : "5").repeat(40);
      github.seedCommit(REPO_SLUG, commitSha);
      if (tagStyle === "lightweight") {
        github.seedLightweightTag(REPO_SLUG, "v0.1.0", commitSha);
      } else {
        github.seedAnnotatedTag(REPO_SLUG, "v0.1.0", commitSha, {
          intermediateTagShas: ["f".repeat(40)],
        });
      }

      try {
        const fixture = await createCompleteFourDocumentFixture({
          rootDir: subDir,
          productVersion: "0.1.0",
          gitCommitSha: commitSha,
          marker: `partial-${tagStyle}`,
        });

        const result = await createProductRelease({
          batchDir: fixture.batchDir,
          npmReceiptPath: fixture.npmReceiptPath,
          ghcrReceiptPath: fixture.ghcrReceiptPath,
          publicReceiptPath: fixture.publicReceiptPath,
          summaryPath: fixture.summaryPath,
          workspaceRoot: fixture.workspaceDir,
          githubApiBaseUrl: github.url,
          githubToken: "tok",
        });

        assert.equal(result.summary.tagAction, "reused");
        assert.equal(result.summary.releaseAction, "created");
        assert.equal(result.summary.makeLatest, "true");
        assert.equal(
          github.writeRequests.some((req) =>
            req.pathname.endsWith("/git/refs"),
          ),
          false,
          `Must not write tag in ${tagStyle} recovery`,
        );
        assert.equal(
          github.writeRequests.filter((req) =>
            req.pathname.endsWith("/releases"),
          ).length,
          1,
        );
      } finally {
        await github.close();
      }
    }
  });

  void it("5. performs idempotent full reuse with ZERO write requests when matching tag and consistent Release already exist", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-rel-16-5-"));
    const github = await ControlledGitHubApiServer.start();
    t.after(async () => {
      await github.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const commitSha = "6".repeat(40);
    github.seedCommit(REPO_SLUG, commitSha);
    github.seedAnnotatedTag(REPO_SLUG, "v0.1.0", commitSha);

    const fixture = await createCompleteFourDocumentFixture({
      rootDir: tempRoot,
      productVersion: "0.1.0",
      gitCommitSha: commitSha,
      marker: "full-reuse",
    });

    const notes = await generateProductReleaseNotes({
      batch: fixture.manifest,
      workspaceRoot: fixture.workspaceDir,
      repository: REPO_SLUG,
    });
    const seededRelease = github.seedRelease(REPO_SLUG, {
      tag_name: "v0.1.0",
      target_commitish: commitSha,
      name: notes.title,
      body: notes.body,
      draft: false,
      prerelease: false,
    });

    const result = await createProductRelease({
      batchDir: fixture.batchDir,
      npmReceiptPath: fixture.npmReceiptPath,
      ghcrReceiptPath: fixture.ghcrReceiptPath,
      publicReceiptPath: fixture.publicReceiptPath,
      summaryPath: fixture.summaryPath,
      workspaceRoot: fixture.workspaceDir,
      githubApiBaseUrl: github.url,
      githubToken: "tok",
    });

    assert.equal(github.writeRequests.length, 0);
    assert.equal(result.summary.tagAction, "reused");
    assert.equal(result.summary.releaseAction, "reused");
    assert.equal(result.summary.makeLatest, "unchanged");
    assert.equal(result.summary.releaseId, seededRelease.id);
    assert.equal(await fileExists(fixture.summaryPath), true);
  });

  void it("6. rejects mixed batches and cross-document mismatches with BATCH_RECEIPT_MISMATCH and zero GitHub requests", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-rel-16-6-"));
    const github = await ControlledGitHubApiServer.start();
    t.after(async () => {
      await github.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const commitSha = "7".repeat(40);
    github.seedCommit(REPO_SLUG, commitSha);
    const fixture = await createCompleteFourDocumentFixture({
      rootDir: tempRoot,
      productVersion: "0.1.0",
      gitCommitSha: commitSha,
      marker: "mismatch-matrix",
    });

    // Expected overrides mismatch.
    for (const override of [
      { expectedBatchId: "batch-other-0.1.0-1-abcd" },
      { expectedGitCommitSha: "e".repeat(40) },
      { expectedProductVersion: "0.2.0" },
    ] as const) {
      await expectCreateError(
        () =>
          createProductRelease({
            batchDir: fixture.batchDir,
            npmReceiptPath: fixture.npmReceiptPath,
            ghcrReceiptPath: fixture.ghcrReceiptPath,
            publicReceiptPath: fixture.publicReceiptPath,
            summaryPath: fixture.summaryPath,
            workspaceRoot: fixture.workspaceDir,
            ...override,
            githubApiBaseUrl: github.url,
            githubToken: "tok",
          }),
        "BATCH_RECEIPT_MISMATCH",
      );
    }

    // Mutate npm, ghcr, and public receipts individually.
    const badNpmPath = path.join(tempRoot, "bad-npm.json");
    const npmMutations: Array<(r: NpmPublicationReceipt) => unknown> = [
      (r) => ({ ...r, batchId: "batch-other-0.1.0-1-aaaa" }),
      (r) => ({ ...r, gitCommitSha: "b".repeat(40) }),
      (r) => ({ ...r, productVersion: "0.2.0" }),
      (r) => ({
        ...r,
        packages: r.packages.map((p, idx) =>
          idx === 0 ? { ...p, integrity: "sha512-tampered==" } : p,
        ),
      }),
    ];
    for (const mutate of npmMutations) {
      await writeJsonAtomic(badNpmPath, mutate(fixture.npmReceipt));
      await expectCreateError(
        () =>
          createProductRelease({
            batchDir: fixture.batchDir,
            npmReceiptPath: badNpmPath,
            ghcrReceiptPath: fixture.ghcrReceiptPath,
            publicReceiptPath: fixture.publicReceiptPath,
            summaryPath: fixture.summaryPath,
            workspaceRoot: fixture.workspaceDir,
            githubApiBaseUrl: github.url,
            githubToken: "tok",
          }),
        "BATCH_RECEIPT_MISMATCH",
      );
    }

    const badGhcrPath = path.join(tempRoot, "bad-ghcr.json");
    const ghcrMutations: Array<(r: GhcrPublicationReceipt) => unknown> = [
      (r) => ({ ...r, batchId: "batch-other-0.1.0-1-bbbb" }),
      (r) => ({ ...r, multiArchIndexDigest: `sha256:${"0".repeat(64)}` }),
      (r) => ({
        ...r,
        platforms: r.platforms.map((p, idx) =>
          idx === 1 ? { ...p, imageId: `sha256:${"f".repeat(64)}` } : p,
        ),
      }),
    ];
    for (const mutate of ghcrMutations) {
      await writeJsonAtomic(badGhcrPath, mutate(fixture.ghcrReceipt));
      await expectCreateError(
        () =>
          createProductRelease({
            batchDir: fixture.batchDir,
            npmReceiptPath: fixture.npmReceiptPath,
            ghcrReceiptPath: badGhcrPath,
            publicReceiptPath: fixture.publicReceiptPath,
            summaryPath: fixture.summaryPath,
            workspaceRoot: fixture.workspaceDir,
            githubApiBaseUrl: github.url,
            githubToken: "tok",
          }),
        "BATCH_RECEIPT_MISMATCH",
      );
    }

    const badPublicPath = path.join(tempRoot, "bad-public.json");
    const publicMutations: Array<(r: PublicVerificationReceipt) => unknown> = [
      (r) => ({ ...r, batchId: "batch-other-0.1.0-1-cccc" }),
      (r) => ({ ...r, composeSha256: `sha256:${"0".repeat(64)}` }),
      (r) => ({
        ...r,
        npmPackages: r.npmPackages.map((p, idx) =>
          idx === 1 ? { ...p, remoteIntegrity: "sha512-wrong==" } : p,
        ),
      }),
      (r) => ({
        ...r,
        oci: { ...r.oci, indexDigest: `sha256:${"0".repeat(64)}` },
      }),
      (r) => ({
        ...r,
        oci: {
          ...r.oci,
          platforms: r.oci.platforms.map((p, idx) =>
            idx === 0 ? { ...p, pulledImageId: `sha256:${"e".repeat(64)}` } : p,
          ),
        },
      }),
      (r) => ({
        ...r,
        acceptance: { ...r.acceptance, productVersion: "0.9.9" },
      }),
      (r) => ({
        ...r,
        acceptance: { ...r.acceptance, hubBImageId: r.acceptance.hubAImageId },
      }),
    ];
    for (const mutate of publicMutations) {
      await writeJsonAtomic(badPublicPath, mutate(fixture.publicReceipt));
      await expectCreateError(
        () =>
          createProductRelease({
            batchDir: fixture.batchDir,
            npmReceiptPath: fixture.npmReceiptPath,
            ghcrReceiptPath: fixture.ghcrReceiptPath,
            publicReceiptPath: badPublicPath,
            summaryPath: fixture.summaryPath,
            workspaceRoot: fixture.workspaceDir,
            githubApiBaseUrl: github.url,
            githubToken: "tok",
          }),
        "BATCH_RECEIPT_MISMATCH",
      );
    }

    assert.equal(github.requests.length, 0);
    assert.equal(await fileExists(fixture.summaryPath), false);
  });

  void it("7. rejects missing or invalid preconditions (missing receipt, anonymousPullVerified=false, non-dual platformMode, missing token, 404 commit) with RELEASE_PRECONDITION_MISSING", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-rel-16-7-"));
    const github = await ControlledGitHubApiServer.start();
    t.after(async () => {
      await github.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const commitSha = "8".repeat(40);
    const fixture = await createCompleteFourDocumentFixture({
      rootDir: tempRoot,
      productVersion: "0.1.0",
      gitCommitSha: commitSha,
      marker: "precondition-matrix",
    });

    // Missing each receipt file.
    for (const paths of [
      {
        npm: path.join(tempRoot, "missing-npm.json"),
        ghcr: fixture.ghcrReceiptPath,
        pub: fixture.publicReceiptPath,
      },
      {
        npm: fixture.npmReceiptPath,
        ghcr: path.join(tempRoot, "missing-ghcr.json"),
        pub: fixture.publicReceiptPath,
      },
      {
        npm: fixture.npmReceiptPath,
        ghcr: fixture.ghcrReceiptPath,
        pub: path.join(tempRoot, "missing-pub.json"),
      },
    ]) {
      await expectCreateError(
        () =>
          createProductRelease({
            batchDir: fixture.batchDir,
            npmReceiptPath: paths.npm,
            ghcrReceiptPath: paths.ghcr,
            publicReceiptPath: paths.pub,
            summaryPath: fixture.summaryPath,
            workspaceRoot: fixture.workspaceDir,
            githubApiBaseUrl: github.url,
            githubToken: "tok",
          }),
        "RELEASE_PRECONDITION_MISSING",
      );
    }

    // ghcr anonymousPullVerified !== true.
    const badGhcr = path.join(tempRoot, "ghcr-anon-false.json");
    await writeJsonAtomic(badGhcr, {
      ...fixture.ghcrReceipt,
      anonymousPullVerified: false,
    });
    await expectCreateError(
      () =>
        createProductRelease({
          batchDir: fixture.batchDir,
          npmReceiptPath: fixture.npmReceiptPath,
          ghcrReceiptPath: badGhcr,
          publicReceiptPath: fixture.publicReceiptPath,
          summaryPath: fixture.summaryPath,
          workspaceRoot: fixture.workspaceDir,
          githubApiBaseUrl: github.url,
          githubToken: "tok",
        }),
      "RELEASE_PRECONDITION_MISSING",
    );

    // public receipt non-dual platformMode or non-verified-public acceptance.
    const badPublic = path.join(tempRoot, "public-native.json");
    await writeJsonAtomic(badPublic, {
      ...fixture.publicReceipt,
      platformMode: "native",
    });
    await expectCreateError(
      () =>
        createProductRelease({
          batchDir: fixture.batchDir,
          npmReceiptPath: fixture.npmReceiptPath,
          ghcrReceiptPath: fixture.ghcrReceiptPath,
          publicReceiptPath: badPublic,
          summaryPath: fixture.summaryPath,
          workspaceRoot: fixture.workspaceDir,
          githubApiBaseUrl: github.url,
          githubToken: "tok",
        }),
      "RELEASE_PRECONDITION_MISSING",
    );

    await writeJsonAtomic(badPublic, {
      ...fixture.publicReceipt,
      acceptance: {
        ...fixture.publicReceipt.acceptance,
        sourceKind: "candidate-batch",
      },
    });
    await expectCreateError(
      () =>
        createProductRelease({
          batchDir: fixture.batchDir,
          npmReceiptPath: fixture.npmReceiptPath,
          ghcrReceiptPath: fixture.ghcrReceiptPath,
          publicReceiptPath: badPublic,
          summaryPath: fixture.summaryPath,
          workspaceRoot: fixture.workspaceDir,
          githubApiBaseUrl: github.url,
          githubToken: "tok",
        }),
      "RELEASE_PRECONDITION_MISSING",
    );

    // Missing GITHUB_TOKEN.
    await expectCreateError(
      () =>
        createProductRelease({
          batchDir: fixture.batchDir,
          npmReceiptPath: fixture.npmReceiptPath,
          ghcrReceiptPath: fixture.ghcrReceiptPath,
          publicReceiptPath: fixture.publicReceiptPath,
          summaryPath: fixture.summaryPath,
          workspaceRoot: fixture.workspaceDir,
          githubApiBaseUrl: github.url,
          env: {},
        }),
      "RELEASE_PRECONDITION_MISSING",
    );
    assert.equal(github.requests.length, 0);

    // Unverified batch (status: "prepared") or non-dual batch.
    const nativeBatchDir = path.join(tempRoot, "batch-native");
    await cp(fixture.batchDir, nativeBatchDir, { recursive: true });
    await writeJsonAtomic(getReleaseBatchManifestPath(nativeBatchDir), {
      ...fixture.manifest,
      verification: {
        ...fixture.manifest.verification,
        platformMode: "native",
      },
    });
    await expectCreateError(
      () =>
        createProductRelease({
          batchDir: nativeBatchDir,
          npmReceiptPath: fixture.npmReceiptPath,
          ghcrReceiptPath: fixture.ghcrReceiptPath,
          publicReceiptPath: fixture.publicReceiptPath,
          summaryPath: fixture.summaryPath,
          workspaceRoot: fixture.workspaceDir,
          githubApiBaseUrl: github.url,
          githubToken: "tok",
        }),
      "RELEASE_PRECONDITION_MISSING",
    );

    // Commit not found (404) on GitHub.
    await expectCreateError(
      () =>
        createProductRelease({
          batchDir: fixture.batchDir,
          npmReceiptPath: fixture.npmReceiptPath,
          ghcrReceiptPath: fixture.ghcrReceiptPath,
          publicReceiptPath: fixture.publicReceiptPath,
          summaryPath: fixture.summaryPath,
          workspaceRoot: fixture.workspaceDir,
          githubApiBaseUrl: github.url,
          githubToken: "tok",
        }),
      "RELEASE_PRECONDITION_MISSING",
    );
    assert.equal(github.writeRequests.length, 0);
  });

  void it("8. stops with zero writes on GIT_TAG_COMMIT_CONFLICT, GITHUB_RELEASE_CONFLICT, and GITHUB_RELEASE_ORPHAN_CONFLICT", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-rel-16-8-"));
    t.after(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    const commitSha = "a".repeat(40);
    const otherSha = "b".repeat(40);
    const fixture = await createCompleteFourDocumentFixture({
      rootDir: tempRoot,
      productVersion: "0.1.0",
      gitCommitSha: commitSha,
      marker: "conflicts",
    });
    const validNotes = await generateProductReleaseNotes({
      batch: fixture.manifest,
      workspaceRoot: fixture.workspaceDir,
      repository: REPO_SLUG,
    });

    // A: Lightweight tag pointing to other commit -> GIT_TAG_COMMIT_CONFLICT.
    {
      const github = await ControlledGitHubApiServer.start();
      github.seedCommit(REPO_SLUG, commitSha);
      github.seedLightweightTag(REPO_SLUG, "v0.1.0", otherSha);
      try {
        await expectCreateError(
          () =>
            createProductRelease({
              batchDir: fixture.batchDir,
              npmReceiptPath: fixture.npmReceiptPath,
              ghcrReceiptPath: fixture.ghcrReceiptPath,
              publicReceiptPath: fixture.publicReceiptPath,
              summaryPath: fixture.summaryPath,
              workspaceRoot: fixture.workspaceDir,
              githubApiBaseUrl: github.url,
              githubToken: "tok",
            }),
          "GIT_TAG_COMMIT_CONFLICT",
        );
        assert.equal(github.writeRequests.length, 0);
      } finally {
        await github.close();
      }
    }

    // B: Annotated tag pointing to other commit -> GIT_TAG_COMMIT_CONFLICT.
    {
      const github = await ControlledGitHubApiServer.start();
      github.seedCommit(REPO_SLUG, commitSha);
      github.seedAnnotatedTag(REPO_SLUG, "v0.1.0", otherSha);
      try {
        await expectCreateError(
          () =>
            createProductRelease({
              batchDir: fixture.batchDir,
              npmReceiptPath: fixture.npmReceiptPath,
              ghcrReceiptPath: fixture.ghcrReceiptPath,
              publicReceiptPath: fixture.publicReceiptPath,
              summaryPath: fixture.summaryPath,
              workspaceRoot: fixture.workspaceDir,
              githubApiBaseUrl: github.url,
              githubToken: "tok",
            }),
          "GIT_TAG_COMMIT_CONFLICT",
        );
        assert.equal(github.writeRequests.length, 0);
      } finally {
        await github.close();
      }
    }

    // C: Existing Release draft / prerelease / target_commitish / tampered body -> GITHUB_RELEASE_CONFLICT.
    const conflictCases: Array<{
      readonly label: string;
      readonly release: Parameters<ControlledGitHubApiServer["seedRelease"]>[1];
    }> = [
      {
        label: "draft-release",
        release: {
          tag_name: "v0.1.0",
          target_commitish: commitSha,
          body: validNotes.body,
          draft: true,
        },
      },
      {
        label: "prerelease",
        release: {
          tag_name: "v0.1.0",
          target_commitish: commitSha,
          body: validNotes.body,
          prerelease: true,
        },
      },
      {
        label: "mismatched-target-commitish",
        release: {
          tag_name: "v0.1.0",
          target_commitish: otherSha,
          body: validNotes.body,
        },
      },
      {
        label: "missing-digest-in-body",
        release: {
          tag_name: "v0.1.0",
          target_commitish: commitSha,
          body: validNotes.body.replace(
            fixture.amd64.platformManifestDigest,
            `sha256:${"0".repeat(64)}`,
          ),
        },
      },
    ];
    for (const conflictCase of conflictCases) {
      const github = await ControlledGitHubApiServer.start();
      github.seedCommit(REPO_SLUG, commitSha);
      github.seedLightweightTag(REPO_SLUG, "v0.1.0", commitSha);
      github.seedRelease(REPO_SLUG, conflictCase.release);
      try {
        await expectCreateError(
          () =>
            createProductRelease({
              batchDir: fixture.batchDir,
              npmReceiptPath: fixture.npmReceiptPath,
              ghcrReceiptPath: fixture.ghcrReceiptPath,
              publicReceiptPath: fixture.publicReceiptPath,
              summaryPath: fixture.summaryPath,
              workspaceRoot: fixture.workspaceDir,
              githubApiBaseUrl: github.url,
              githubToken: "tok",
            }),
          "GITHUB_RELEASE_CONFLICT",
        );
        assert.equal(
          github.writeRequests.length,
          0,
          `Expected zero writes for ${conflictCase.label}`,
        );
      } finally {
        await github.close();
      }
    }

    // D: Tag missing (404) while Release exists -> GITHUB_RELEASE_ORPHAN_CONFLICT.
    {
      const github = await ControlledGitHubApiServer.start();
      github.seedCommit(REPO_SLUG, commitSha);
      github.seedRelease(REPO_SLUG, {
        tag_name: "v0.1.0",
        target_commitish: commitSha,
        body: validNotes.body,
      });
      try {
        await expectCreateError(
          () =>
            createProductRelease({
              batchDir: fixture.batchDir,
              npmReceiptPath: fixture.npmReceiptPath,
              ghcrReceiptPath: fixture.ghcrReceiptPath,
              publicReceiptPath: fixture.publicReceiptPath,
              summaryPath: fixture.summaryPath,
              workspaceRoot: fixture.workspaceDir,
              githubApiBaseUrl: github.url,
              githubToken: "tok",
            }),
          "GITHUB_RELEASE_ORPHAN_CONFLICT",
        );
        assert.equal(github.writeRequests.length, 0);
      } finally {
        await github.close();
      }
    }
  });

  void it("9. stops with GITHUB_QUERY_UNCERTAIN and zero writes on 401, 403, 429, 500, cyclic tag deref, and timeouts", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-rel-16-9-"));
    const github = await ControlledGitHubApiServer.start();
    t.after(async () => {
      await github.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const commitSha = "c".repeat(40);
    github.seedCommit(REPO_SLUG, commitSha);
    const fixture = await createCompleteFourDocumentFixture({
      rootDir: tempRoot,
      productVersion: "0.1.0",
      gitCommitSha: commitSha,
      marker: "query-faults",
    });

    const faultScenarios = [
      {
        statusCode: 500,
        pathExact: `/repos/${REPO_SLUG}/commits/${commitSha}`,
        timeoutMs: 2_000,
      },
      {
        statusCode: 403,
        pathExact: `/repos/${REPO_SLUG}/git/ref/tags/v0.1.0`,
        timeoutMs: 2_000,
      },
      {
        statusCode: 429,
        pathExact: `/repos/${REPO_SLUG}/releases`,
        timeoutMs: 2_000,
      },
      {
        statusCode: 401,
        pathExact: `/repos/${REPO_SLUG}/releases`,
        timeoutMs: 2_000,
      },
      {
        statusCode: 200,
        delayMs: 400,
        pathExact: `/repos/${REPO_SLUG}/releases`,
        timeoutMs: 80,
      },
    ] as const;

    for (const scenario of faultScenarios) {
      github.clearFaults();
      github.clearRequests();
      github.addFault({
        method: "GET",
        pathExact: scenario.pathExact,
        statusCode: scenario.statusCode,
        ...("delayMs" in scenario ? { delayMs: scenario.delayMs } : {}),
        remainingHits: 1,
      });
      await expectCreateError(
        () =>
          createProductRelease({
            batchDir: fixture.batchDir,
            npmReceiptPath: fixture.npmReceiptPath,
            ghcrReceiptPath: fixture.ghcrReceiptPath,
            publicReceiptPath: fixture.publicReceiptPath,
            summaryPath: fixture.summaryPath,
            workspaceRoot: fixture.workspaceDir,
            githubApiBaseUrl: github.url,
            githubToken: "tok",
            timeoutMs: scenario.timeoutMs,
          }),
        "GITHUB_QUERY_UNCERTAIN",
      );
      assert.equal(github.writeRequests.length, 0);
      assert.equal(await fileExists(fixture.summaryPath), false);
    }

    // Cyclic annotated tag -> GITHUB_QUERY_UNCERTAIN.
    github.clearFaults();
    github.seedAnnotatedTag(REPO_SLUG, "v0.1.0", commitSha, { cyclic: true });
    await expectCreateError(
      () =>
        createProductRelease({
          batchDir: fixture.batchDir,
          npmReceiptPath: fixture.npmReceiptPath,
          ghcrReceiptPath: fixture.ghcrReceiptPath,
          publicReceiptPath: fixture.publicReceiptPath,
          summaryPath: fixture.summaryPath,
          workspaceRoot: fixture.workspaceDir,
          githubApiBaseUrl: github.url,
          githubToken: "tok",
        }),
      "GITHUB_QUERY_UNCERTAIN",
    );
    assert.equal(github.writeRequests.length, 0);
  });

  void it("10. protects latest (make_latest='false') when backporting 0.1.1 while published v0.2.0 exists across paginated /releases", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-rel-16-10-"));
    const github = await ControlledGitHubApiServer.start({
      releasesPageSize: 1,
    });
    t.after(async () => {
      await github.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const commitSha = "d".repeat(40);
    github.seedCommit(REPO_SLUG, commitSha);
    // Page 1: v0.1.0, Page 2: draft v0.9.0, Page 3: published v0.2.0.
    github.seedRelease(REPO_SLUG, {
      tag_name: "v0.1.0",
      target_commitish: "1".repeat(40),
      body: "Initial 0.1.0 release",
    });
    github.seedRelease(REPO_SLUG, {
      tag_name: "v0.9.0",
      target_commitish: "2".repeat(40),
      body: "Draft 0.9.0 release",
      draft: true,
    });
    github.seedRelease(REPO_SLUG, {
      tag_name: "v0.2.0",
      target_commitish: "3".repeat(40),
      body: "Published 0.2.0 release",
    });

    const fixture = await createCompleteFourDocumentFixture({
      rootDir: tempRoot,
      productVersion: "0.1.1",
      gitCommitSha: commitSha,
      marker: "backport-0.1.1",
    });

    const result = await createProductRelease({
      batchDir: fixture.batchDir,
      npmReceiptPath: fixture.npmReceiptPath,
      ghcrReceiptPath: fixture.ghcrReceiptPath,
      publicReceiptPath: fixture.publicReceiptPath,
      summaryPath: fixture.summaryPath,
      workspaceRoot: fixture.workspaceDir,
      githubApiBaseUrl: github.url,
      githubToken: "tok",
    });

    assert.equal(result.summary.makeLatest, "false");
    const releaseGets = github.requests.filter(
      (req) =>
        req.method === "GET" && req.pathname === `/repos/${REPO_SLUG}/releases`,
    );
    assert.equal(
      releaseGets.length,
      3,
      "Must paginate all 3 pages of /releases",
    );

    const createdRelease = github
      .listStoredReleases(REPO_SLUG)
      .find((entry) => entry.tag_name === "v0.1.1");
    assert.ok(createdRelease !== undefined);
    assert.equal(createdRelease.make_latest, "false");
    assert.equal(createdRelease.target_commitish, commitSha);
  });

  void it("11. executes runCreateProductReleaseCli end-to-end with '--' forwarding, --json output, usage errors, and zero token leakage", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-rel-16-cli-"));
    const github = await ControlledGitHubApiServer.start({
      expectedToken: "ghs_cli_secret_token_777",
    });
    t.after(async () => {
      await github.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const commitSha = "e".repeat(40);
    github.seedCommit(REPO_SLUG, commitSha);
    const fixture = await createCompleteFourDocumentFixture({
      rootDir: tempRoot,
      productVersion: "0.1.0",
      gitCommitSha: commitSha,
      marker: "cli-e2e",
    });
    const streams = captureStreams();

    const exitCode = await runCreateProductReleaseCli(
      [
        "--",
        "--batch-dir",
        fixture.batchDir,
        "--npm-receipt",
        fixture.npmReceiptPath,
        "--ghcr-receipt",
        fixture.ghcrReceiptPath,
        "--public-receipt",
        fixture.publicReceiptPath,
        "--workspace-root",
        fixture.workspaceDir,
        "--expected-batch-id",
        fixture.manifest.batchId,
        "--expected-commit-sha",
        commitSha,
        "--expected-version",
        "0.1.0",
        "--repository",
        REPO_SLUG,
        "--github-api-url",
        github.url,
        "--summary-out",
        fixture.summaryPath,
        "--json",
      ],
      { stdout: streams.stdout, stderr: streams.stderr },
      { env: { GITHUB_TOKEN: "ghs_cli_secret_token_777" } },
    );

    assert.equal(exitCode, 0, streams.readStderr());
    const output = parseJsonRecord(streams.readStdout());
    assert.equal(output.summaryPath, fixture.summaryPath);
    const summaryRaw = await readFile(fixture.summaryPath, "utf8");
    const summary = parseJsonRecord(summaryRaw);
    assert.equal(summary.tagName, "v0.1.0");
    assert.equal(summary.tagAction, "created");
    assert.equal(summary.releaseAction, "created");
    assert.ok(!summaryRaw.includes("ghs_cli_secret_token_777"));
    assert.ok(!streams.readStdout().includes("ghs_cli_secret_token_777"));
    assert.ok(!streams.readStderr().includes("ghs_cli_secret_token_777"));

    // Usage error -> exit code 2.
    const badStreams = captureStreams();
    const badExit = await runCreateProductReleaseCli(["--unknown-flag"], {
      stdout: badStreams.stdout,
      stderr: badStreams.stderr,
    });
    assert.equal(badExit, 2);

    // Precondition failure -> exit code 1.
    const failStreams = captureStreams();
    const failExit = await runCreateProductReleaseCli(
      [
        "--batch-dir",
        fixture.batchDir,
        "--public-receipt",
        path.join(tempRoot, "absent-public.json"),
        "--workspace-root",
        fixture.workspaceDir,
      ],
      { stdout: failStreams.stdout, stderr: failStreams.stderr },
      { env: { GITHUB_TOKEN: "ghs_cli_secret_token_777" } },
    );
    assert.equal(failExit, 1);
    assert.match(failStreams.readStderr(), /RELEASE_PRECONDITION_MISSING/u);
  });

  void it("12. enforces .github/workflows/release.yml five-job orchestration, permissions, zero-credential verify-public, and package.json/turbo.json wiring", async () => {
    const [workflowRaw, rootPkgRaw, rootTurboRaw] = await Promise.all([
      readFile(path.join(REPO_ROOT, ".github/workflows/release.yml"), "utf8"),
      readFile(path.join(REPO_ROOT, "package.json"), "utf8"),
      readFile(path.join(REPO_ROOT, "turbo.json"), "utf8"),
    ]);

    const rootPkg = parseJsonRecord(rootPkgRaw);
    assert.ok(
      typeof rootPkg.scripts === "object" &&
        rootPkg.scripts !== null &&
        !Array.isArray(rootPkg.scripts),
    );
    const scripts = new Map(Object.entries(rootPkg.scripts));
    assert.equal(
      scripts.get("release:github-release"),
      "node --conditions=source scripts/release/create-product-release.ts",
    );

    const rootTurbo = parseJsonRecord(rootTurboRaw);
    assert.ok(
      typeof rootTurbo.tasks === "object" &&
        rootTurbo.tasks !== null &&
        !Array.isArray(rootTurbo.tasks),
    );
    const tasks = new Map(Object.entries(rootTurbo.tasks));
    assert.deepStrictEqual(tasks.get("//#release:github-release"), {
      tags: ["work:release"],
      cache: false,
    });

    assert.match(workflowRaw, /workflow_dispatch:/u);
    assert.match(workflowRaw, /npm_publish_mode:/u);
    assert.match(
      workflowRaw,
      /concurrency:\s*\n\s*group:\s*product-release-\$\{\{\s*github\.repository\s*\}\}/u,
    );

    const jobs = extractTopLevelJobsFromReleaseWorkflow(workflowRaw);
    assert.deepStrictEqual(
      [...jobs.keys()],
      ["verify", "publish-npm", "publish-ghcr", "verify-public", "release"],
    );

    const verifyJob = jobs.get("verify")!;
    assert.match(verifyJob, /contents:\s*read/u);
    assert.match(verifyJob, /release-batch-artifact-id:/u);

    const publishNpmJob = jobs.get("publish-npm")!;
    assert.match(publishNpmJob, /needs:\s*verify/u);
    assert.match(publishNpmJob, /id-token:\s*write/u);

    const publishGhcrJob = jobs.get("publish-ghcr")!;
    assert.match(publishGhcrJob, /needs:\s*\[verify,\s*publish-npm\]/u);
    assert.match(publishGhcrJob, /packages:\s*write/u);

    const verifyPublicJob = jobs.get("verify-public")!;
    assert.match(
      verifyPublicJob,
      /needs:\s*\[verify,\s*publish-npm,\s*publish-ghcr\]/u,
    );
    assert.match(
      verifyPublicJob,
      /if:\s*github\.ref\s*==\s*format\('refs\/heads\/\{0\}',\s*github\.event\.repository\.default_branch\)/u,
    );
    assert.match(verifyPublicJob, /permissions:\s*\{\}/u);
    assert.ok(!/uses:\s*actions\/checkout@/u.test(verifyPublicJob));
    assert.match(
      verifyPublicJob,
      /git fetch --depth=1 "https:\/\/github\.com\/\$\{GITHUB_REPOSITORY\}\.git" "\$\{VERIFIED_COMMIT_SHA\}"/u,
    );
    assert.match(
      verifyPublicJob,
      /tonistiigi\/binfmt:qemu-v9\.2\.2 --install arm64/u,
    );
    assert.match(
      verifyPublicJob,
      /artifact-ids:\s*\$\{\{\s*needs\.verify\.outputs\.release-batch-artifact-id\s*\}\}/u,
    );
    assert.match(verifyPublicJob, /--platform-mode dual/u);
    assert.match(
      verifyPublicJob,
      /--compose-url "https:\/\/raw\.githubusercontent\.com\/\$\{\{\s*github\.repository\s*\}\}\/\$\{\{\s*needs\.verify\.outputs\.git-commit-sha\s*\}\}\/compose\.yaml"/u,
    );
    assert.match(verifyPublicJob, /overwrite:\s*true/u);
    assert.match(verifyPublicJob, /public-verification-receipt-artifact-id:/u);

    const releaseJob = jobs.get("release")!;
    assert.match(
      releaseJob,
      /needs:\s*\[verify,\s*publish-npm,\s*publish-ghcr,\s*verify-public\]/u,
    );
    assert.match(
      releaseJob,
      /if:\s*github\.ref\s*==\s*format\('refs\/heads\/\{0\}',\s*github\.event\.repository\.default_branch\)/u,
    );
    assert.match(releaseJob, /contents:\s*write/u);
    assert.match(
      releaseJob,
      /ref:\s*\$\{\{\s*needs\.verify\.outputs\.git-commit-sha\s*\}\}/u,
    );
    assert.match(releaseJob, /persist-credentials:\s*false/u);
    assert.match(
      releaseJob,
      /artifact-ids:\s*\$\{\{\s*needs\.verify\.outputs\.release-batch-artifact-id\s*\}\}/u,
    );
    assert.match(
      releaseJob,
      /artifact-ids:\s*\$\{\{\s*needs\.publish-npm\.outputs\.npm-receipt-artifact-id\s*\}\}/u,
    );
    assert.match(
      releaseJob,
      /artifact-ids:\s*\$\{\{\s*needs\.publish-ghcr\.outputs\.ghcr-receipt-artifact-id\s*\}\}/u,
    );
    assert.match(
      releaseJob,
      /artifact-ids:\s*\$\{\{\s*needs\.verify-public\.outputs\.public-verification-receipt-artifact-id\s*\}\}/u,
    );
    assert.match(releaseJob, /pnpm run release:github-release --/u);
    assert.match(
      releaseJob,
      /GITHUB_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/u,
    );
    assert.match(releaseJob, /overwrite:\s*true/u);
  });
});
