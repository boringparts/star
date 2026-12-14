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
  const stage = await mkdtemp(
    path.join(os.tmpdir(), "star-product-release-tgz-"),
  );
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
  const stage = await mkdtemp(
    path.join(os.tmpdir(), "star-product-release-oci-"),
  );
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

void describe("product release notes, four-document gate, and GitHub Release state machine", () => {
  void it("1. creates single v<version> tag pinned to batch.gitCommitSha (even when branch moved to HEAD_NEW), sets make_latest='true', and writes secret-free summary", async (t) => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-product-release-case-"),
    );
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
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-product-release-case-"),
    );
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
    assert.ok(body.includes("**Release Batch**:"));
    assert.ok(body.includes("Manifest Digest"));
    assert.ok(body.includes("Image ID"));
    assert.ok(!body.includes("Verification Batch ID"));
    assert.ok(!body.includes("platformManifestDigest="));
    assert.ok(!body.includes("imageId="));
    assert.ok(body.includes(fixture.manifest.gitCommitSha));
    assert.ok(body.includes(fixture.manifest.batchId));
    assert.ok(body.includes(fixture.manifest.compose.sha256));
    assert.ok(
      body.includes('export STAR_HUB_INGEST_TOKEN="$(openssl rand -hex 24)"'),
    );
    assert.ok(
      body.includes('export STAR_HUB_READ_TOKEN="$(openssl rand -hex 24)"'),
    );
    assert.ok(body.includes(fixture.manifest.npmPackages[0]!.sha512Integrity));
    assert.ok(body.includes(fixture.manifest.npmPackages[1]!.sha512Integrity));
    assert.ok(body.includes(fixture.multiArchIndexDigest));
    assert.ok(body.includes(fixture.amd64.platformManifestDigest));
    assert.ok(body.includes(fixture.amd64.imageId));
    assert.ok(body.includes(fixture.arm64.platformManifestDigest));
    assert.ok(body.includes(fixture.arm64.imageId));
    assert.ok(
      body.includes(
        "follow the **Breaking Changes & Upgrade Order** guidance in the target release notes before upgrading nodes or Hub instances.",
      ),
    );
    assert.ok(!body.includes("guidance above"));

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
    assert.ok(
      inlineBreakingNotes.body.includes(
        "follow the **Breaking Changes & Upgrade Order** guidance above before upgrading nodes or Hub instances.",
      ),
    );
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
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-product-release-case-"),
    );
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
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-product-release-case-"),
    );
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
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-product-release-case-"),
    );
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
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-product-release-case-"),
    );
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
      (r) => ({
        ...r,
        packages: r.packages.map((p, idx) =>
          idx === 1 ? { ...p, remoteLatestTag: "0.0.9" } : p,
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
      (r) => ({
        ...r,
        platforms: r.platforms.map((p, idx) =>
          idx === 0 ? { ...p, os: "darwin" } : p,
        ),
      }),
      (r) => ({
        ...r,
        platforms: r.platforms.map((p, idx) =>
          idx === 0 ? { ...p, architecture: "arm64" } : p,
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
        npmPackages: r.npmPackages.map((p, idx) =>
          idx === 0 ? { ...p, latestDistTag: "0.0.9" } : p,
        ),
      }),
      (r) => ({
        ...r,
        ociRepository: "other-org/star-hub",
      }),
      (r) => ({
        ...r,
        oci: { ...r.oci, repository: "other-org/star-hub" },
      }),
      (r) => ({
        ...r,
        oci: { ...r.oci, latestMatchedVersion: "0.0.9" },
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
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-product-release-case-"),
    );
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
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-product-release-case-"),
    );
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
      {
        label: "missing-amd64-image-id-in-body",
        release: {
          tag_name: "v0.1.0",
          target_commitish: commitSha,
          body: validNotes.body.replace(
            fixture.amd64.imageId,
            `sha256:${"1".repeat(64)}`,
          ),
        },
      },
      {
        label: "missing-arm64-image-id-in-body",
        release: {
          tag_name: "v0.1.0",
          target_commitish: commitSha,
          body: validNotes.body.replace(
            fixture.arm64.imageId,
            `sha256:${"2".repeat(64)}`,
          ),
        },
      },
      {
        label: "missing-compose-sha256-in-body",
        release: {
          tag_name: "v0.1.0",
          target_commitish: commitSha,
          body: validNotes.body.replace(
            fixture.manifest.compose.sha256,
            `sha256:${"3".repeat(64)}`,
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
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-product-release-case-"),
    );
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
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-product-release-case-"),
    );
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
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-product-release-cli-"),
    );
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

  void it("12. preserves multi-paragraph Changeset bullets, sub-lists, fenced code blocks with blank/unindented lines, and @star/api end boundaries", async (t) => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-product-release-notes-"),
    );
    t.after(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    const multiParaStarChangelog = `# @boringparts/star

## 0.2.0

### Minor Changes

- abc1234: Summary line for multi-paragraph feature.

  Second paragraph under same bullet.

  - Sub-item 1
  - Sub-item 2
    - Nested sub-item 2a

  \`\`\`bash
  export STAR_HUB_INGEST_TOKEN="tok-a"

echo "unindented inside fence"
  \`\`\`

  \`\`\`\`markdown
  Example markdown block:

  \`\`\`json
  {"ok": true}
  \`\`\`
  \`\`\`\`

- def5678: Support tilde fences cleanly.

  ~~~yaml
  hub:
    port: 4310

    mode: standalone
  ~~~
`;

    const apiChangelogWithBoundaries = `# @star/api

## 0.2.0

### Minor Changes

- 5566778: Expose public health endpoint on @star/api.
- 6677889: Internal refactor of @star/api/routes and @star/api-internal handlers.
`;

    const fixture = await createCompleteFourDocumentFixture({
      rootDir: tempRoot,
      productVersion: "0.2.0",
      gitCommitSha: "f".repeat(40),
      marker: "markdown-fences",
      changelogs: {
        "@boringparts/star": multiParaStarChangelog,
        "@boringparts/star-hub":
          "## 0.2.0\n\n### Patch Changes\n\n- 9988776: Improve offline query formatting.\n",
        "@star/api": apiChangelogWithBoundaries,
      },
    });

    const notes = await generateProductReleaseNotes({
      batch: fixture.manifest,
      workspaceRoot: fixture.workspaceDir,
      repository: REPO_SLUG,
    });
    const body = notes.body;

    // Must not split indented sub-items or create `- -` doubled bullets.
    assert.ok(!/^\s*-\s+-\s+/mu.test(body));
    // Must not double 2-space continuation lines to 4 spaces.
    assert.ok(body.includes("\n  Second paragraph under same bullet.\n"));
    assert.ok(!body.includes("\n    Second paragraph under same bullet.\n"));
    assert.ok(body.includes("\n  - Sub-item 1\n"));
    assert.ok(!body.includes("\n    - Sub-item 1\n"));
    assert.ok(body.includes("\n    - Nested sub-item 2a\n"));

    // Must keep fenced code blocks intact with blank lines and unindented code lines.
    assert.ok(
      body.includes(
        '\n  ```bash\n  export STAR_HUB_INGEST_TOKEN="tok-a"\n\n  echo "unindented inside fence"\n  ```\n',
      ),
    );
    assert.ok(
      body.includes(
        '\n  ````markdown\n  Example markdown block:\n\n  ```json\n  {"ok": true}\n  ```\n  ````\n',
      ),
    );
    assert.ok(
      body.includes(
        "\n  ~~~yaml\n  hub:\n    port: 4310\n\n    mode: standalone\n  ~~~\n",
      ),
    );

    // `@star/api` maps cleanly while `@star/api/routes` and `@star/api-internal` are never corrupted.
    assert.ok(
      body.includes(
        "Expose public health endpoint on Hub Server (ghcr.io/boringparts/star-hub).",
      ),
    );
    assert.ok(
      !body.includes("Hub Server (ghcr.io/boringparts/star-hub)/routes"),
    );
    assert.ok(
      !body.includes("Hub Server (ghcr.io/boringparts/star-hub)-internal"),
    );
    assert.ok(!/@star\//u.test(body));

    // Also verify `@star/api/routes` in explicit migration guidance is rejected untouched rather than corrupted.
    await assert.rejects(
      () =>
        generateProductReleaseNotes({
          batch: fixture.manifest,
          changelogs: {
            "@boringparts/star":
              "## 0.2.0\n\n### Major Changes\n\n- BREAKING CHANGE: Drop v1 endpoint.\n",
            "@boringparts/star-hub":
              "## 0.2.0\n\n### Minor Changes\n\n- Update CLI.\n",
            "@star/api": "## 0.2.0\n\n### Minor Changes\n\n- Update server.\n",
          },
          migration: {
            impact: "Affects @star/api/routes callers.",
            upgradeOrder: "Upgrade Hub first.",
            migration: "Update client.",
          },
        }),
      (err: unknown) =>
        err instanceof ReleaseNotesError &&
        err.code === "RELEASE_NOTES_INVALID",
    );

    // Verify fenced code block inside `### Migration` retains blank lines and balanced fences.
    const migrationFenceNotes = await generateProductReleaseNotes({
      batch: fixture.manifest,
      changelogs: {
        "@boringparts/star": `## 0.2.0

### Breaking Changes

- BREAKING: Require distinct ingest and read tokens.

### Impact

Hub refuses to start without distinct tokens.

### Upgrade Order

Upgrade Hub Server first, then nodes.

### Migration

Set distinct environment variables before restarting:

\`\`\`bash
export STAR_HUB_INGEST_TOKEN="$(openssl rand -hex 24)"

export STAR_HUB_READ_TOKEN="$(openssl rand -hex 24)"
\`\`\`
`,
        "@boringparts/star-hub":
          "## 0.2.0\n\n### Minor Changes\n\n- Support token config.\n",
        "@star/api":
          "## 0.2.0\n\n### Minor Changes\n\n- Enforce token check.\n",
      },
    });
    assert.ok(
      migrationFenceNotes.body.includes(
        '```bash\nexport STAR_HUB_INGEST_TOKEN="$(openssl rand -hex 24)"\n\nexport STAR_HUB_READ_TOKEN="$(openssl rand -hex 24)"\n```',
      ),
    );
  });

  void it("13. ignores ordinary English 'breaking' words and negated non-breaking notes while enforcing migration guard on explicit breaking markers with compatible caveats", async (t) => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-product-release-breaking-"),
    );
    t.after(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    const fixture = await createCompleteFourDocumentFixture({
      rootDir: tempRoot,
      productVersion: "0.2.0",
      gitCommitSha: "9".repeat(40),
      marker: "breaking-detection",
    });

    // False-positive guard: ordinary English uses and explicit non-breaking phrasing do NOT trigger breaking mode.
    const nonBreakingNotes = await generateProductReleaseNotes({
      batch: fixture.manifest,
      changelogs: {
        "@boringparts/star": `## 0.2.0

### Patch Changes

- abc1234: Fix line breaking in CLI help output.
- def5678: Avoid breaking active sessions on reconnect.
- 1122334: Refactor parser (non-breaking change; backwards compatible).
- 2233445: Add optional output flag (not a breaking change).
- 3344556: Improve retry jitter with no breaking changes.

### Non-breaking Changes

- 4455667: Preserve legacy CLI aliases.
`,
        "@boringparts/star-hub":
          "## 0.2.0\n\n### Patch Changes\n\n- 5566778: Fix line breaking in archive table output.\n",
        "@star/api":
          "## 0.2.0\n\n### Patch Changes\n\n- 6677889: Avoid breaking active SSE streams on reload.\n",
      },
    });
    assert.equal(nonBreakingNotes.hasBreakingChanges, false);
    assert.equal(nonBreakingNotes.breakingDetails, undefined);
    assert.ok(
      !nonBreakingNotes.body.includes("## Breaking Changes & Upgrade Order"),
    );

    // False-negative guard: explicit breaking markers MUST NOT be suppressed by compatible caveats.
    const mustTriggerBreaking = [
      "- abc1234: BREAKING CHANGE: Remove v1 ingest endpoint (read endpoint remains backwards compatible).",
      "- abc1234: BREAKING: Drop legacy config file (read CLI remains backwards compatible).",
      "- abc1234: feat!: require dual-token Hub config (CLI local mode remains backwards compatible).",
      "- abc1234: fix(api)!: change ingest HTTP status code",
      "- abc1234: refactor!: remove deprecated export flag",
      "- abc1234: Session archive format is not backwards compatible with 0.1.x.",
      "- abc1234: Backward-incompatible change to daemon IPC.",
      "- abc1234: Introduce a breaking change in ingest payload (read endpoint has no breaking changes).",
    ];

    for (const bullet of mustTriggerBreaking) {
      await assert.rejects(
        () =>
          generateProductReleaseNotes({
            batch: fixture.manifest,
            changelogs: {
              "@boringparts/star": `## 0.2.0\n\n### Minor Changes\n\n${bullet}\n`,
              "@boringparts/star-hub":
                "## 0.2.0\n\n### Minor Changes\n\n- Update archive reader.\n",
              "@star/api":
                "## 0.2.0\n\n### Minor Changes\n\n- Update ingest validation.\n",
            },
          }),
        (err: unknown) =>
          err instanceof ReleaseNotesError &&
          err.code === "RELEASE_NOTES_MIGRATION_MISSING",
        `Expected RELEASE_NOTES_MIGRATION_MISSING for bullet: ${bullet}`,
      );
    }
  });

  void it("14. supports symmetric recovery when raw tarballs and OCI archives are absent while still validating compose and any present artifacts", async (t) => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-product-release-recovery-"),
    );
    const github = await ControlledGitHubApiServer.start();
    t.after(async () => {
      await github.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const commitSha = "5".repeat(40);
    github.seedCommit(REPO_SLUG, commitSha);
    const fixture = await createCompleteFourDocumentFixture({
      rootDir: tempRoot,
      productVersion: "0.1.0",
      gitCommitSha: commitSha,
      marker: "symmetric-recovery",
    });

    // Remove raw tarballs and OCI archives from batchDir while keeping compose/compose.yaml and receipts.
    await rm(path.join(fixture.batchDir, "npm"), {
      recursive: true,
      force: true,
    });
    await rm(path.join(fixture.batchDir, "oci"), {
      recursive: true,
      force: true,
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

    // If a raw tarball is present on disk and tampered, batch verification still rejects it before any GitHub API calls.
    const tamperedTarballPath = path.join(
      fixture.batchDir,
      fixture.manifest.npmPackages[0]!.relativePath,
    );
    await mkdir(path.dirname(tamperedTarballPath), { recursive: true });
    await writeFile(tamperedTarballPath, "corrupted-tarball", "utf8");
    github.clearRequests();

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
      "BATCH_RECEIPT_MISMATCH",
    );
    assert.equal(github.requests.length, 0);
  });

  void it("15. preserves breaking bullets mentioning @star/protocol without orphaned continuations and strips Changesets Updated dependencies blocks cleanly", async (t) => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-product-release-noise-fix-"),
    );
    t.after(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    const fixture = await createCompleteFourDocumentFixture({
      rootDir: tempRoot,
      productVersion: "0.2.0",
      gitCommitSha: "4".repeat(40),
      marker: "noise-fix",
    });

    // (a) A BREAKING CHANGE bullet mentioning `@star/protocol` MUST still trigger
    //     RELEASE_NOTES_MIGRATION_MISSING when guidance is absent, and must not orphan continuations.
    await assert.rejects(
      () =>
        generateProductReleaseNotes({
          batch: fixture.manifest,
          changelogs: {
            "@boringparts/star": `## 0.2.0

### Minor Changes

- abc1234: BREAKING CHANGE: Update @star/protocol session envelope layout.

  Older nodes using v1 envelopes cannot connect.
`,
            "@boringparts/star-hub":
              "## 0.2.0\n\n### Minor Changes\n\n- def5678: Support v2 session envelopes.\n",
            "@star/api":
              "## 0.2.0\n\n### Patch Changes\n\n- Updated dependencies [abc1234]\n  - @star/protocol@0.0.0\n  - @boringparts/star@0.2.0\n",
          },
        }),
      (err: unknown) =>
        err instanceof ReleaseNotesError &&
        err.code === "RELEASE_NOTES_MIGRATION_MISSING",
    );

    // When migration guidance is provided, the breaking bullet mentioning `@star/protocol`
    // renders cleanly without `@star/*` leakage or orphaned continuation lines, and
    // Changesets `Updated dependencies` blocks are stripped completely.
    const rendered = await generateProductReleaseNotes({
      batch: fixture.manifest,
      changelogs: {
        "@boringparts/star": `## 0.2.0

### Minor Changes

- abc1234: BREAKING CHANGE: Update @star/protocol session envelope layout.

  Older nodes using v1 envelopes cannot connect.
  - @star/protocol@0.0.0

  **Impact:** 0.1.x nodes cannot sync sessions to 0.2.0 Hub Server.
  **Upgrade Order:** Upgrade Hub Server first, then nodes.
  **Migration:** Restart node daemons after upgrading Hub Server.

### Patch Changes

- Updated dependencies [abc1234]
  - @star/protocol@0.0.0
  - @star/tooling-config@0.0.0
  - @boringparts/star-hub@0.2.0
`,
        "@boringparts/star-hub": `## 0.2.0

### Minor Changes

- def5678: Support v2 session envelopes.

### Patch Changes

- Updated dependencies [def5678]
  - @star/protocol@0.0.0
`,
        "@star/api": `## 0.2.0

### Patch Changes

- Updated dependencies [abc1234]
  - @star/protocol@0.0.0
`,
      },
    });

    assert.equal(rendered.hasBreakingChanges, true);
    assert.ok(!/@star\//u.test(rendered.body));
    assert.ok(!/Updated dependencies/iu.test(rendered.body));
    assert.ok(!rendered.body.includes("@0.0.0"));
    const whatsChangedSection = rendered.body.slice(
      rendered.body.indexOf("## What's Changed"),
      rendered.body.indexOf("## Installation & Deployment"),
    );
    assert.ok(!/@boringparts\/star-hub@0\.2\.0/u.test(whatsChangedSection));
    assert.ok(
      rendered.body.includes(
        "BREAKING CHANGE: Update internal protocol session envelope layout.",
      ),
    );
    assert.ok(
      rendered.body.includes(
        "  Older nodes using v1 envelopes cannot connect.",
      ),
    );
    // Ensure continuation is attached under the bullet rather than turned into a top-level bullet.
    assert.ok(
      !rendered.body.includes(
        "\n- Older nodes using v1 envelopes cannot connect.",
      ),
    );
  });
});
