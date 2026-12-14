import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  access,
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
  ReleaseBatchError,
  type ReleaseBatchManifest,
  type ReleaseBatchNpmPackage,
} from "@star/tooling-config/release-batch";

import {
  deterministicGzip,
  normalizeOciArchive,
} from "../../scripts/release/oci-archive.ts";
import {
  OCI_INDEX_MEDIA_TYPE,
  OCI_MANIFEST_MEDIA_TYPE,
  OciRegistryClient,
} from "../../scripts/release/oci-registry-client.ts";
import { EXPECTED_HUB_OCI_LABELS } from "../../scripts/release/prepare-hub-images.ts";
import {
  GHCR_PUBLICATION_RECEIPT_FILENAME,
  publishGhcrBatch,
  PublishGhcrError,
  runPublishGhcrCli,
} from "../../scripts/release/publish-ghcr.ts";
import {
  NPM_PUBLICATION_RECEIPT_FILENAME,
  type NpmPublicationReceipt,
} from "../../scripts/release/publish-npm.ts";
import { ControlledOciRegistryServer } from "./support/controlled-oci-registry.ts";

const execFileAsync = promisify(execFile);
const REPO = "boringparts/star-hub";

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

async function createSyntheticTarball(options: {
  readonly outputPath: string;
  readonly packageName: string;
  readonly version: string;
  readonly marker: string;
}): Promise<void> {
  const stage = await mkdtemp(path.join(os.tmpdir(), "star-pub-ghcr-tgz-"));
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
  const stage = await mkdtemp(path.join(os.tmpdir(), "star-pub-ghcr-oci-"));
  try {
    const architecture = options.platform === "linux/arm64" ? "arm64" : "amd64";
    const expectedNodeArch = architecture === "arm64" ? "arm64" : "x64";
    const blobsDir = path.join(stage, "blobs", "sha256");
    await mkdir(blobsDir, { recursive: true });

    const layerOneRaw = Buffer.from(
      `base-layer-${architecture}-${options.marker}`,
      "utf8",
    );
    const layerTwoRaw = Buffer.from(
      `app-layer-${architecture}-${options.marker}`,
      "utf8",
    );
    const compressedLayers = [
      {
        uncompressedDigest: sha256Digest(layerOneRaw),
        compressedBytes: deterministicGzip(layerOneRaw),
      },
      {
        uncompressedDigest: sha256Digest(layerTwoRaw),
        compressedBytes: deterministicGzip(layerTwoRaw),
      },
    ].map((item) => ({
      ...item,
      digest: sha256Digest(item.compressedBytes),
    }));

    for (const layer of compressedLayers) {
      await writeFile(
        path.join(blobsDir, layer.digest.slice("sha256:".length)),
        layer.compressedBytes,
      );
    }

    const configBytes = Buffer.from(
      JSON.stringify({
        architecture,
        os: "linux",
        config: { Labels: EXPECTED_HUB_OCI_LABELS },
        rootfs: {
          type: "layers",
          diff_ids: compressedLayers.map((layer) => layer.uncompressedDigest),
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
        layers: compressedLayers.map((layer) => ({
          mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
          digest: layer.digest,
          size: layer.compressedBytes.byteLength,
        })),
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

async function createVerifiedDualBatchWithNpmReceipt(options: {
  readonly batchDir: string;
  readonly productVersion: string;
  readonly gitCommitSha?: string | undefined;
  readonly marker?: string | undefined;
  readonly runId?: string | undefined;
  readonly npmAction?: "published" | "reused" | undefined;
  readonly npmReceiptPath?: string | undefined;
}): Promise<{
  readonly manifest: ReleaseBatchManifest;
  readonly npmReceiptPath: string;
  readonly npmReceipt: NpmPublicationReceipt;
  readonly amd64: HubPlatformCandidate;
  readonly arm64: HubPlatformCandidate;
  readonly amd64ArchivePath: string;
  readonly arm64ArchivePath: string;
  readonly multiArchIndexDigest: string;
  readonly multiArchIndexBytes: Buffer;
}> {
  const gitCommitSha = options.gitCommitSha ?? "a".repeat(40);
  const marker = options.marker ?? `v-${options.productVersion}`;
  const batchId = generateReleaseBatchId({
    gitCommitSha,
    productVersion: options.productVersion,
    timestampMs: 1_797_254_646_000,
    nonce: "5678efab",
  });

  await mkdir(path.join(options.batchDir, "npm", "packages"), {
    recursive: true,
  });
  await mkdir(path.join(options.batchDir, "compose"), { recursive: true });

  const starRel = `npm/packages/boringparts-star-${options.productVersion}.tgz`;
  const hubRel = `npm/packages/boringparts-star-hub-${options.productVersion}.tgz`;
  const starTarballPath = path.join(options.batchDir, starRel);
  const starHubTarballPath = path.join(options.batchDir, hubRel);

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
      relativePath: hubRel,
      byteLength: hubDigests.byteLength,
      sha512Integrity: hubDigests.integrity,
      sha256: hubDigests.sha256,
    },
  ];

  const composeText =
    "services:\n  hub:\n    image: ${STAR_HUB_IMAGE:-ghcr.io/boringparts/star-hub:latest}\n";
  await writeFile(
    path.join(options.batchDir, HUB_COMPOSE_RELATIVE_PATH),
    composeText,
    "utf8",
  );
  const composeSha256 = sha256Digest(composeText);

  const amd64 = await createSyntheticOciArchive({
    batchDir: options.batchDir,
    platform: "linux/amd64",
    localTag: `star-hub-candidate:${gitCommitSha.slice(0, 16)}-amd64`,
    relativeArchivePath: "oci/star-hub-linux-amd64.oci.tar",
    marker,
  });
  const arm64 = await createSyntheticOciArchive({
    batchDir: options.batchDir,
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
      repository: "boringparts/star",
      ref: "refs/heads/main",
      runId: options.runId ?? "888999111",
      runAttempt: 1,
      artifactName: RELEASE_BATCH_ARTIFACT_NAME,
      artifactId: "333444555",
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

  await writeJsonAtomic(
    getReleaseBatchManifestPath(options.batchDir),
    manifest,
  );

  const npmAction = options.npmAction ?? "published";
  const npmReceiptPath =
    options.npmReceiptPath ??
    path.join(options.batchDir, NPM_PUBLICATION_RECEIPT_FILENAME);
  const npmReceipt: NpmPublicationReceipt = {
    schemaVersion: 1,
    status: "verified",
    batchId,
    gitCommitSha,
    productVersion: options.productVersion,
    mode: "oidc",
    registryUrl: "http://127.0.0.1:0",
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

  return {
    manifest,
    npmReceiptPath,
    npmReceipt,
    amd64,
    arm64,
    amd64ArchivePath: path.join(options.batchDir, amd64.relativeArchivePath),
    arm64ArchivePath: path.join(options.batchDir, arm64.relativeArchivePath),
    multiArchIndexDigest: multiArch.digest,
    multiArchIndexBytes: multiArch.bytes,
  };
}

async function seedCompleteRemoteVersion(options: {
  readonly registry: ControlledOciRegistryServer;
  readonly amd64ArchivePath: string;
  readonly arm64ArchivePath: string;
  readonly multiArchIndexBytes: Buffer;
  readonly tagReference: string;
  readonly alsoTagLatest?: boolean | undefined;
}): Promise<void> {
  await options.registry.seedFromOciArchive({
    repository: REPO,
    archivePath: options.amd64ArchivePath,
  });
  await options.registry.seedFromOciArchive({
    repository: REPO,
    archivePath: options.arm64ArchivePath,
  });
  options.registry.putManifestBytes({
    repository: REPO,
    reference: options.tagReference,
    mediaType: OCI_INDEX_MEDIA_TYPE,
    bytes: options.multiArchIndexBytes,
  });
  if (options.alsoTagLatest === true) {
    options.registry.putManifestBytes({
      repository: REPO,
      reference: "latest",
      mediaType: OCI_INDEX_MEDIA_TYPE,
      bytes: options.multiArchIndexBytes,
    });
  }
}

void describe("GHCR dual-architecture publication and recovery state machine", () => {
  void it("1. pushes dual-arch .oci.tar archives losslessly, sets latest, verifies anonymous pullability, and emits secret-free receipt", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-ghcr-1-"));
    const registry = await ControlledOciRegistryServer.start({
      username: "release-actor-secret",
      password: "ghp_super_secret_token_001",
      defaultVisibility: "public",
    });
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatchWithNpmReceipt({
      batchDir,
      productVersion: "0.1.0",
      marker: "initial-dual-push",
    });
    const receiptPath = path.join(
      tempRoot,
      "out",
      GHCR_PUBLICATION_RECEIPT_FILENAME,
    );
    const streams = captureStreams();

    const result = await publishGhcrBatch({
      batchDir,
      npmReceiptPath: batch.npmReceiptPath,
      receiptPath,
      expectedBatchId: batch.manifest.batchId,
      expectedGitCommitSha: batch.manifest.gitCommitSha,
      expectedProductVersion: "0.1.0",
      registryBaseUrl: registry.url,
      env: {
        GITHUB_ACTOR: "release-actor-secret",
        GITHUB_TOKEN: "ghp_super_secret_token_001",
      },
      stdout: streams.stdout,
      stderr: streams.stderr,
    });

    assert.equal(result.receipt.schemaVersion, 1);
    assert.equal(result.receipt.status, "verified");
    assert.equal(result.receipt.batchId, batch.manifest.batchId);
    assert.equal(result.receipt.gitCommitSha, batch.manifest.gitCommitSha);
    assert.equal(result.receipt.productVersion, "0.1.0");
    assert.equal(
      result.receipt.imageRepository,
      "ghcr.io/boringparts/star-hub",
    );
    assert.equal(result.receipt.action, "published");
    assert.equal(
      result.receipt.multiArchIndexDigest,
      batch.multiArchIndexDigest,
    );
    assert.equal(result.receipt.latestTagUpdated, true);
    assert.equal(result.receipt.remoteLatestDigest, batch.multiArchIndexDigest);
    assert.equal(result.receipt.anonymousPullVerified, true);
    assert.deepStrictEqual(
      result.receipt.platforms.map((p) => ({
        platform: p.platform,
        imageId: p.imageId,
        platformManifestDigest: p.platformManifestDigest,
      })),
      [
        {
          platform: "linux/amd64",
          imageId: batch.amd64.imageId,
          platformManifestDigest: batch.amd64.platformManifestDigest,
        },
        {
          platform: "linux/arm64",
          imageId: batch.arm64.imageId,
          platformManifestDigest: batch.arm64.platformManifestDigest,
        },
      ],
    );

    // Zero-credential external OCI client independently confirms exact digests on both :0.1.0 and :latest.
    const anonClient = new OciRegistryClient({
      registryBaseUrl: registry.url,
      credentials: undefined,
    });
    for (const ref of ["0.1.0", "latest"] as const) {
      const pulled = await anonClient.verifyAnonymousPull({
        repository: REPO,
        reference: ref,
        expectedIndexDigest: batch.multiArchIndexDigest,
        expectedPlatforms: [
          {
            platform: "linux/amd64",
            platformManifestDigest: batch.amd64.platformManifestDigest,
            imageId: batch.amd64.imageId,
          },
          {
            platform: "linux/arm64",
            platformManifestDigest: batch.arm64.platformManifestDigest,
            imageId: batch.arm64.imageId,
          },
        ],
      });
      assert.equal(pulled.indexDigest, batch.multiArchIndexDigest);
      assert.equal(pulled.platforms.length, 2);
    }

    const receiptRaw = await readFile(receiptPath, "utf8");
    const combinedLogs = `${streams.readStdout()}\n${streams.readStderr()}`;
    for (const secret of [
      "ghp_super_secret_token_001",
      "release-actor-secret",
    ]) {
      assert.ok(!receiptRaw.includes(secret));
      assert.ok(!combinedLogs.includes(secret));
    }
  });

  void it("2. blocks with GHCR_PRECONDITION_FAILED and zero pushes when npm receipt is missing, failed, unverified, or cross-batch mismatched", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-ghcr-2-"));
    const registry = await ControlledOciRegistryServer.start({
      defaultVisibility: "public",
    });
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatchWithNpmReceipt({
      batchDir,
      productVersion: "0.1.0",
      marker: "precondition-checks",
    });
    const receiptPath = path.join(tempRoot, GHCR_PUBLICATION_RECEIPT_FILENAME);
    const env = {
      GITHUB_ACTOR: "ci-actor",
      GITHUB_TOKEN: "ci-secret-token",
    };

    // Case A: Missing npm receipt.
    await assert.rejects(
      () =>
        publishGhcrBatch({
          batchDir,
          npmReceiptPath: path.join(tempRoot, "missing-npm-receipt.json"),
          receiptPath,
          registryBaseUrl: registry.url,
          env,
        }),
      (err: unknown) =>
        err instanceof PublishGhcrError &&
        err.code === "GHCR_PRECONDITION_FAILED",
    );

    // Case B: npm receipt status !== "verified" / package verified !== true / mismatched batchId.
    const invalidVariants: Array<{
      readonly label: string;
      readonly mutate: (receipt: NpmPublicationReceipt) => unknown;
    }> = [
      {
        label: "status-failed",
        mutate: (r) => ({ ...r, status: "failed" }),
      },
      {
        label: "package-not-verified",
        mutate: (r) => ({
          ...r,
          packages: r.packages.map((pkg, idx) =>
            idx === 1 ? { ...pkg, verified: false } : pkg,
          ),
        }),
      },
      {
        label: "missing-second-package",
        mutate: (r) => ({
          ...r,
          packages: [r.packages[0]],
        }),
      },
      {
        label: "cross-batch-id",
        mutate: (r) => ({
          ...r,
          batchId: "batch-other-0.1.0-1111111111111-deadbeef",
        }),
      },
      {
        label: "commit-mismatch",
        mutate: (r) => ({
          ...r,
          gitCommitSha: "b".repeat(40),
        }),
      },
      {
        label: "version-mismatch",
        mutate: (r) => ({
          ...r,
          productVersion: "0.2.0",
        }),
      },
      {
        label: "digest-mismatch",
        mutate: (r) => ({
          ...r,
          packages: r.packages.map((pkg, idx) =>
            idx === 0 ? { ...pkg, integrity: "sha512-tampered==" } : pkg,
          ),
        }),
      },
    ];

    for (const variant of invalidVariants) {
      const badReceiptPath = path.join(
        tempRoot,
        `npm-receipt-${variant.label}.json`,
      );
      await writeJsonAtomic(badReceiptPath, variant.mutate(batch.npmReceipt));
      await assert.rejects(
        () =>
          publishGhcrBatch({
            batchDir,
            npmReceiptPath: badReceiptPath,
            receiptPath,
            registryBaseUrl: registry.url,
            env,
          }),
        (err: unknown) =>
          err instanceof PublishGhcrError &&
          err.code === "GHCR_PRECONDITION_FAILED",
        `Expected GHCR_PRECONDITION_FAILED for variant ${variant.label}`,
      );
    }

    // Case C: Missing GHCR credentials.
    await assert.rejects(
      () =>
        publishGhcrBatch({
          batchDir,
          npmReceiptPath: batch.npmReceiptPath,
          receiptPath,
          registryBaseUrl: registry.url,
          env: {},
        }),
      (err: unknown) =>
        err instanceof PublishGhcrError &&
        err.code === "GHCR_PRECONDITION_FAILED",
    );

    assert.equal(registry.requests.length, 0);
    assert.equal(await fileExists(receiptPath), false);
  });

  void it("3. accepts valid zero-upload npm receipt (action: 'reused') and skips missing irrelevant npm tarballs", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-ghcr-3-"));
    const registry = await ControlledOciRegistryServer.start({
      defaultVisibility: "public",
    });
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatchWithNpmReceipt({
      batchDir,
      productVersion: "0.1.0",
      marker: "npm-reused",
      npmAction: "reused",
    });

    // Delete both irrelevant .tgz tarballs on disk; GHCR publication only needs verified npm receipt and .oci.tar archives.
    for (const pkg of batch.manifest.npmPackages) {
      await rm(path.join(batchDir, pkg.relativePath));
    }

    const receiptPath = path.join(tempRoot, GHCR_PUBLICATION_RECEIPT_FILENAME);
    const result = await publishGhcrBatch({
      batchDir,
      npmReceiptPath: batch.npmReceiptPath,
      receiptPath,
      registryBaseUrl: registry.url,
      env: {
        GITHUB_ACTOR: "ci-actor",
        GITHUB_TOKEN: "ci-secret-token",
      },
    });

    assert.equal(result.receipt.status, "verified");
    assert.equal(result.receipt.action, "published");
    assert.equal(result.receipt.anonymousPullVerified, true);
    assert.equal(await fileExists(receiptPath), true);
  });

  void it("4. stops with CANDIDATE_ARTIFACT_MISSING and zero pushes when either platform .oci.tar is missing and remote tag is absent", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-ghcr-4-"));
    const registry = await ControlledOciRegistryServer.start({
      defaultVisibility: "public",
    });
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    for (const missingPlatform of ["linux/amd64", "linux/arm64"] as const) {
      const batchDir = path.join(
        tempRoot,
        `batch-missing-${missingPlatform.replace("/", "-")}`,
      );
      const batch = await createVerifiedDualBatchWithNpmReceipt({
        batchDir,
        productVersion: "0.1.0",
        marker: `missing-${missingPlatform}`,
      });
      await rm(
        missingPlatform === "linux/amd64"
          ? batch.amd64ArchivePath
          : batch.arm64ArchivePath,
      );

      registry.clearRequests();
      const receiptPath = path.join(
        tempRoot,
        `receipt-${missingPlatform.replace("/", "-")}.json`,
      );
      let caught: unknown;
      try {
        await publishGhcrBatch({
          batchDir,
          npmReceiptPath: batch.npmReceiptPath,
          receiptPath,
          registryBaseUrl: registry.url,
          env: {
            GITHUB_ACTOR: "ci-actor",
            GITHUB_TOKEN: "ci-secret-token",
          },
        });
      } catch (error) {
        caught = error;
      }

      assert.ok(caught instanceof PublishGhcrError);
      assert.equal(caught.code, "CANDIDATE_ARTIFACT_MISSING");
      assert.match(caught.message, new RegExp(missingPlatform, "u"));
      assert.deepStrictEqual(caught.details?.missingPlatforms, [
        missingPlatform,
      ]);
      assert.equal(
        registry.requests.some(
          (req) => req.method === "POST" || req.method === "PUT",
        ),
        false,
      );
      assert.equal(await fileExists(receiptPath), false);
    }
  });

  void it("5. resumes partial upload by reusing existing blobs and platform manifest via HEAD/GET and uploading only missing items", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-ghcr-5-"));
    const registry = await ControlledOciRegistryServer.start({
      defaultVisibility: "public",
    });
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatchWithNpmReceipt({
      batchDir,
      productVersion: "0.1.0",
      marker: "resume-partial",
    });

    // Seed complete linux/amd64 (config, layers, platform manifest) without creating 0.1.0 index tag.
    const seededAmd64 = await registry.seedFromOciArchive({
      repository: REPO,
      archivePath: batch.amd64ArchivePath,
    });
    // Also seed only the config blob of linux/arm64 (missing its layers + manifest) to verify blob-level resume.
    const arm64UnpackDir = path.join(tempRoot, "arm64-unpack");
    await mkdir(arm64UnpackDir, { recursive: true });
    await execFileAsync("tar", [
      "-xf",
      batch.arm64ArchivePath,
      "-C",
      arm64UnpackDir,
    ]);
    const arm64ConfigBytes = await readFile(
      path.join(
        arm64UnpackDir,
        "blobs",
        "sha256",
        batch.arm64.imageId.slice("sha256:".length),
      ),
    );
    registry.putBlobBytes(REPO, arm64ConfigBytes);

    registry.clearRequests();
    const receiptPath = path.join(tempRoot, GHCR_PUBLICATION_RECEIPT_FILENAME);
    const result = await publishGhcrBatch({
      batchDir,
      npmReceiptPath: batch.npmReceiptPath,
      receiptPath,
      registryBaseUrl: registry.url,
      env: {
        GITHUB_ACTOR: "ci-actor",
        GITHUB_TOKEN: "ci-secret-token",
      },
    });

    assert.equal(result.receipt.action, "published");
    assert.equal(result.receipt.latestTagUpdated, true);
    assert.equal(result.receipt.anonymousPullVerified, true);

    const putBlobUrls = registry.requests
      .filter(
        (req) =>
          req.method === "PUT" && req.pathname.includes("/blobs/uploads/"),
      )
      .map((req) => req.url);
    // Neither amd64 blobs nor pre-seeded arm64 config blob should have been re-uploaded.
    for (const reusedDigest of [
      seededAmd64.configDigest,
      ...seededAmd64.layerDigests,
      batch.arm64.imageId,
    ]) {
      assert.equal(
        putBlobUrls.some((url) =>
          url.includes(encodeURIComponent(reusedDigest)),
        ),
        false,
        `Reused blob ${reusedDigest} must not be re-uploaded`,
      );
      assert.equal(
        registry.requests.some(
          (req) =>
            req.method === "HEAD" &&
            req.pathname ===
              `/v2/${REPO}/blobs/${encodeURIComponent(reusedDigest)}`,
        ),
        true,
        `Expected HEAD check for reused blob ${reusedDigest}`,
      );
    }

    // Already-present amd64 platform manifest was not re-PUT; missing arm64 manifest, 0.1.0 index, and latest were PUT.
    const putManifestPaths = registry.requests
      .filter(
        (req) => req.method === "PUT" && req.pathname.includes("/manifests/"),
      )
      .map((req) => req.pathname);
    assert.equal(
      putManifestPaths.includes(
        `/v2/${REPO}/manifests/${encodeURIComponent(batch.amd64.platformManifestDigest)}`,
      ),
      false,
    );
    assert.equal(
      putManifestPaths.includes(
        `/v2/${REPO}/manifests/${encodeURIComponent(batch.arm64.platformManifestDigest)}`,
      ),
      true,
    );
    assert.equal(
      putManifestPaths.includes(`/v2/${REPO}/manifests/0.1.0`),
      true,
    );
    assert.equal(
      putManifestPaths.includes(`/v2/${REPO}/manifests/latest`),
      true,
    );
  });

  void it("6. skips re-uploading matching version even without local .oci.tar archives and repairs missing/stale latest", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-ghcr-6-"));
    const registry = await ControlledOciRegistryServer.start({
      defaultVisibility: "public",
    });
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    // Subcase A: Exact version + latest both already match remotely, local .oci.tar deleted -> zero writes, action: "reused".
    const batchDirA = path.join(tempRoot, "batch-a");
    const batchA = await createVerifiedDualBatchWithNpmReceipt({
      batchDir: batchDirA,
      productVersion: "0.1.0",
      marker: "rerun-complete",
    });
    await seedCompleteRemoteVersion({
      registry,
      amd64ArchivePath: batchA.amd64ArchivePath,
      arm64ArchivePath: batchA.arm64ArchivePath,
      multiArchIndexBytes: batchA.multiArchIndexBytes,
      tagReference: "0.1.0",
      alsoTagLatest: true,
    });
    await rm(batchA.amd64ArchivePath);
    await rm(batchA.arm64ArchivePath);

    registry.clearRequests();
    const receiptPathA = path.join(tempRoot, "receipt-a.json");
    const resA = await publishGhcrBatch({
      batchDir: batchDirA,
      npmReceiptPath: batchA.npmReceiptPath,
      receiptPath: receiptPathA,
      registryBaseUrl: registry.url,
      env: {
        GITHUB_ACTOR: "ci-actor",
        GITHUB_TOKEN: "ci-secret-token",
      },
    });
    assert.equal(resA.receipt.action, "reused");
    assert.equal(resA.receipt.latestTagUpdated, false);
    assert.equal(resA.receipt.remoteLatestDigest, batchA.multiArchIndexDigest);
    assert.equal(
      registry.requests.some(
        (req) => req.method === "POST" || req.method === "PUT",
      ),
      false,
    );

    // Subcase B: Exact version 0.2.0 matches remotely without local .oci.tar, while :latest still lags at 0.1.0 -> repairs :latest only.
    const batchDirB = path.join(tempRoot, "batch-b");
    const batchB = await createVerifiedDualBatchWithNpmReceipt({
      batchDir: batchDirB,
      productVersion: "0.2.0",
      marker: "rerun-stale-latest",
    });
    await seedCompleteRemoteVersion({
      registry,
      amd64ArchivePath: batchB.amd64ArchivePath,
      arm64ArchivePath: batchB.arm64ArchivePath,
      multiArchIndexBytes: batchB.multiArchIndexBytes,
      tagReference: "0.2.0",
      alsoTagLatest: false,
    });
    await rm(batchB.amd64ArchivePath);
    await rm(batchB.arm64ArchivePath);

    registry.clearRequests();
    const receiptPathB = path.join(tempRoot, "receipt-b.json");
    const resB = await publishGhcrBatch({
      batchDir: batchDirB,
      npmReceiptPath: batchB.npmReceiptPath,
      receiptPath: receiptPathB,
      registryBaseUrl: registry.url,
      env: {
        GITHUB_ACTOR: "ci-actor",
        GITHUB_TOKEN: "ci-secret-token",
      },
    });
    assert.equal(resB.receipt.action, "reused");
    assert.equal(resB.receipt.latestTagUpdated, true);
    assert.equal(resB.receipt.remoteLatestDigest, batchB.multiArchIndexDigest);
    assert.equal(resB.receipt.anonymousPullVerified, true);
    assert.deepStrictEqual(
      registry.requests
        .filter(
          (req) =>
            req.authScheme === "bearer" &&
            (req.method === "POST" || req.method === "PUT"),
        )
        .map((req) => `${req.method} ${req.pathname}`),
      [`PUT /v2/${REPO}/manifests/latest`],
    );
    assert.equal(
      registry.getStoredManifest(REPO, "latest")?.digest,
      batchB.multiArchIndexDigest,
    );
  });

  void it("7. stops immediately with GHCR_DIGEST_CONFLICT without overwriting on index conflict, platform manifest conflict, or missing arm64 platform", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-ghcr-7-"));
    t.after(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatchWithNpmReceipt({
      batchDir,
      productVersion: "0.1.0",
      marker: "target-batch",
    });
    const otherBatchDir = path.join(tempRoot, "other-batch");
    const otherBatch = await createVerifiedDualBatchWithNpmReceipt({
      batchDir: otherBatchDir,
      productVersion: "0.1.0",
      marker: "rebuilt-different-content",
    });
    const env = {
      GITHUB_ACTOR: "ci-actor",
      GITHUB_TOKEN: "ci-secret-token",
    };

    // Case A: Remote multi-arch index has conflicting digest.
    {
      const registry = await ControlledOciRegistryServer.start({
        defaultVisibility: "public",
      });
      try {
        await seedCompleteRemoteVersion({
          registry,
          amd64ArchivePath: otherBatch.amd64ArchivePath,
          arm64ArchivePath: otherBatch.arm64ArchivePath,
          multiArchIndexBytes: otherBatch.multiArchIndexBytes,
          tagReference: "0.1.0",
          alsoTagLatest: true,
        });
        registry.clearRequests();
        const receiptPath = path.join(tempRoot, "conflict-a.json");
        await assert.rejects(
          () =>
            publishGhcrBatch({
              batchDir,
              npmReceiptPath: batch.npmReceiptPath,
              receiptPath,
              registryBaseUrl: registry.url,
              env,
            }),
          (err: unknown) =>
            err instanceof PublishGhcrError &&
            err.code === "GHCR_DIGEST_CONFLICT",
        );
        assert.equal(
          registry.requests.some(
            (req) => req.method === "POST" || req.method === "PUT",
          ),
          false,
        );
        assert.equal(
          registry.getStoredManifest(REPO, "0.1.0")?.digest,
          otherBatch.multiArchIndexDigest,
        );
        assert.equal(await fileExists(receiptPath), false);
      } finally {
        await registry.close();
      }
    }

    // Case B: Remote 0.1.0 is single-platform manifest OR its platform manifest bytes conflict.
    {
      const registry = await ControlledOciRegistryServer.start({
        defaultVisibility: "public",
      });
      try {
        await registry.seedFromOciArchive({
          repository: REPO,
          archivePath: batch.amd64ArchivePath,
          tagReference: "0.1.0",
        });
        const preservedDigest = registry.getStoredManifest(
          REPO,
          "0.1.0",
        )!.digest;
        registry.clearRequests();
        const receiptPath = path.join(tempRoot, "conflict-b1.json");
        await assert.rejects(
          () =>
            publishGhcrBatch({
              batchDir,
              npmReceiptPath: batch.npmReceiptPath,
              receiptPath,
              registryBaseUrl: registry.url,
              env,
            }),
          (err: unknown) =>
            err instanceof PublishGhcrError &&
            err.code === "GHCR_DIGEST_CONFLICT",
        );
        assert.equal(
          registry.getStoredManifest(REPO, "0.1.0")?.digest,
          preservedDigest,
        );
        assert.equal(
          registry.requests.some(
            (req) => req.method === "POST" || req.method === "PUT",
          ),
          false,
        );
      } finally {
        await registry.close();
      }

      // Also test remote matching index whose platform manifest endpoint serves conflicting manifest bytes.
      const registry2 = await ControlledOciRegistryServer.start({
        defaultVisibility: "public",
      });
      try {
        await seedCompleteRemoteVersion({
          registry: registry2,
          amd64ArchivePath: batch.amd64ArchivePath,
          arm64ArchivePath: batch.arm64ArchivePath,
          multiArchIndexBytes: batch.multiArchIndexBytes,
          tagReference: "0.1.0",
          alsoTagLatest: true,
        });
        const conflictingPlatformManifest = JSON.stringify({
          schemaVersion: 2,
          mediaType: OCI_MANIFEST_MEDIA_TYPE,
          config: {
            mediaType: "application/vnd.oci.image.config.v1+json",
            digest: otherBatch.amd64.imageId,
            size: 100,
          },
          layers: [],
        });
        registry2.addFault({
          method: "GET",
          pathExact: `/v2/${REPO}/manifests/${encodeURIComponent(batch.amd64.platformManifestDigest)}`,
          statusCode: 200,
          body: conflictingPlatformManifest,
          headers: {
            "content-type": OCI_MANIFEST_MEDIA_TYPE,
            "docker-content-digest": sha256Digest(conflictingPlatformManifest),
          },
          remainingHits: 1,
        });
        registry2.clearRequests();
        await assert.rejects(
          () =>
            publishGhcrBatch({
              batchDir,
              npmReceiptPath: batch.npmReceiptPath,
              receiptPath: path.join(tempRoot, "conflict-b2.json"),
              registryBaseUrl: registry2.url,
              env,
            }),
          (err: unknown) =>
            err instanceof PublishGhcrError &&
            err.code === "GHCR_DIGEST_CONFLICT",
        );
        assert.equal(
          registry2.requests.some(
            (req) => req.method === "POST" || req.method === "PUT",
          ),
          false,
        );
      } finally {
        await registry2.close();
      }
    }

    // Case C: Remote 0.1.0 is an index missing linux/arm64.
    {
      const registry = await ControlledOciRegistryServer.start({
        defaultVisibility: "public",
      });
      try {
        await registry.seedFromOciArchive({
          repository: REPO,
          archivePath: batch.amd64ArchivePath,
        });
        const amd64OnlyIndex = Buffer.from(
          JSON.stringify({
            schemaVersion: 2,
            mediaType: OCI_INDEX_MEDIA_TYPE,
            manifests: [
              {
                mediaType: OCI_MANIFEST_MEDIA_TYPE,
                digest: batch.amd64.platformManifestDigest,
                size: batch.amd64.platformManifestByteLength,
                platform: { os: "linux", architecture: "amd64" },
              },
            ],
          }),
          "utf8",
        );
        const amd64OnlyDigest = registry.putManifestBytes({
          repository: REPO,
          reference: "0.1.0",
          mediaType: OCI_INDEX_MEDIA_TYPE,
          bytes: amd64OnlyIndex,
        });
        registry.clearRequests();
        let caught: unknown;
        try {
          await publishGhcrBatch({
            batchDir,
            npmReceiptPath: batch.npmReceiptPath,
            receiptPath: path.join(tempRoot, "conflict-c.json"),
            registryBaseUrl: registry.url,
            env,
          });
        } catch (error) {
          caught = error;
        }
        assert.ok(caught instanceof PublishGhcrError);
        assert.equal(caught.code, "GHCR_DIGEST_CONFLICT");
        assert.match(caught.message, /linux\/arm64/u);
        assert.equal(
          registry.getStoredManifest(REPO, "0.1.0")?.digest,
          amd64OnlyDigest,
        );
        assert.equal(
          registry.requests.some(
            (req) => req.method === "POST" || req.method === "PUT",
          ),
          false,
        );
      } finally {
        await registry.close();
      }
    }
  });

  void it("8. reports GHCR_PACKAGE_NOT_PUBLIC on private 401/403 anonymous pull while keeping pushed content, then reuses with zero re-uploads once made public", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-ghcr-8-"));
    t.after(async () => {
      await rm(tempRoot, { recursive: true, force: true });
    });

    for (const privateCode of [401, 403] as const) {
      const registry = await ControlledOciRegistryServer.start({
        defaultVisibility: "private",
        defaultPrivateStatusCode: privateCode,
      });
      try {
        const batchDir = path.join(tempRoot, `batch-${String(privateCode)}`);
        const batch = await createVerifiedDualBatchWithNpmReceipt({
          batchDir,
          productVersion: "0.1.0",
          marker: `private-${String(privateCode)}`,
          runId: "55443322",
        });
        const receiptPath = path.join(
          tempRoot,
          `receipt-${String(privateCode)}.json`,
        );
        const env = {
          GITHUB_ACTOR: "ci-actor",
          GITHUB_TOKEN: "ci-secret-token",
        };

        let caught: unknown;
        try {
          await publishGhcrBatch({
            batchDir,
            npmReceiptPath: batch.npmReceiptPath,
            receiptPath,
            registryBaseUrl: registry.url,
            env,
          });
        } catch (error) {
          caught = error;
        }

        assert.ok(caught instanceof PublishGhcrError);
        assert.equal(caught.code, "GHCR_PACKAGE_NOT_PUBLIC");
        assert.match(caught.message, /boringparts\/star-hub/u);
        assert.match(caught.message, /Public/u);
        assert.match(caught.message, /Re-run failed jobs/u);
        assert.match(caught.message, /55443322/u);
        assert.equal(await fileExists(receiptPath), false);

        // Pushed content remains preserved on the registry.
        assert.equal(
          registry.getStoredManifest(REPO, "0.1.0")?.digest,
          batch.multiArchIndexDigest,
        );
        assert.equal(
          registry.getStoredManifest(REPO, "latest")?.digest,
          batch.multiArchIndexDigest,
        );

        // Maintainer switches package visibility to Public and reruns failed job -> zero re-uploads.
        registry.setRepositoryVisibility(REPO, "public");
        registry.clearRequests();
        const rerunResult = await publishGhcrBatch({
          batchDir,
          npmReceiptPath: batch.npmReceiptPath,
          receiptPath,
          registryBaseUrl: registry.url,
          env,
        });

        assert.equal(rerunResult.receipt.action, "reused");
        assert.equal(rerunResult.receipt.latestTagUpdated, false);
        assert.equal(rerunResult.receipt.anonymousPullVerified, true);
        assert.equal(
          rerunResult.receipt.multiArchIndexDigest,
          batch.multiArchIndexDigest,
        );
        assert.equal(
          registry.requests.some(
            (req) => req.method === "POST" || req.method === "PUT",
          ),
          false,
        );
        assert.equal(await fileExists(receiptPath), true);
      } finally {
        await registry.close();
      }
    }
  });

  void it("9. backports an older version (0.1.1 while 0.2.0 and latest=0.2.0 exist) without regressing latest", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-ghcr-9-"));
    const registry = await ControlledOciRegistryServer.start({
      defaultVisibility: "public",
    });
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const newerBatchDir = path.join(tempRoot, "batch-0.2.0");
    const newerBatch = await createVerifiedDualBatchWithNpmReceipt({
      batchDir: newerBatchDir,
      productVersion: "0.2.0",
      marker: "newer-0.2.0",
    });
    await seedCompleteRemoteVersion({
      registry,
      amd64ArchivePath: newerBatch.amd64ArchivePath,
      arm64ArchivePath: newerBatch.arm64ArchivePath,
      multiArchIndexBytes: newerBatch.multiArchIndexBytes,
      tagReference: "0.2.0",
      alsoTagLatest: true,
    });

    const backportBatchDir = path.join(tempRoot, "batch-0.1.1");
    const backportBatch = await createVerifiedDualBatchWithNpmReceipt({
      batchDir: backportBatchDir,
      productVersion: "0.1.1",
      marker: "backport-0.1.1",
    });
    const receiptPath = path.join(tempRoot, GHCR_PUBLICATION_RECEIPT_FILENAME);
    const env = {
      GITHUB_ACTOR: "ci-actor",
      GITHUB_TOKEN: "ci-secret-token",
    };

    registry.clearRequests();
    const res = await publishGhcrBatch({
      batchDir: backportBatchDir,
      npmReceiptPath: backportBatch.npmReceiptPath,
      receiptPath,
      registryBaseUrl: registry.url,
      env,
    });

    assert.equal(res.receipt.action, "published");
    assert.equal(res.receipt.productVersion, "0.1.1");
    assert.equal(res.receipt.latestTagUpdated, false);
    assert.equal(
      res.receipt.remoteLatestDigest,
      newerBatch.multiArchIndexDigest,
    );
    assert.equal(res.receipt.anonymousPullVerified, true);
    assert.equal(
      registry.getStoredManifest(REPO, "0.1.1")?.digest,
      backportBatch.multiArchIndexDigest,
    );
    assert.equal(
      registry.getStoredManifest(REPO, "latest")?.digest,
      newerBatch.multiArchIndexDigest,
    );
    assert.equal(
      registry.requests.some(
        (req) =>
          req.method === "PUT" &&
          req.pathname === `/v2/${REPO}/manifests/latest`,
      ),
      false,
    );

    // Rerunning the same backport also reuses 0.1.1 and keeps latest=0.2.0 intact.
    registry.clearRequests();
    const rerunRes = await publishGhcrBatch({
      batchDir: backportBatchDir,
      npmReceiptPath: backportBatch.npmReceiptPath,
      receiptPath,
      registryBaseUrl: registry.url,
      env,
    });
    assert.equal(rerunRes.receipt.action, "reused");
    assert.equal(rerunRes.receipt.latestTagUpdated, false);
    assert.equal(
      rerunRes.receipt.remoteLatestDigest,
      newerBatch.multiArchIndexDigest,
    );
    assert.equal(
      registry.requests.some(
        (req) => req.method === "POST" || req.method === "PUT",
      ),
      false,
    );
  });

  void it("10. aborts immediately with GHCR_QUERY_UNCERTAIN and zero pushes on 500, 403, bad credentials, and query timeout", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-ghcr-10-"));
    const registry = await ControlledOciRegistryServer.start({
      defaultVisibility: "public",
    });
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatchWithNpmReceipt({
      batchDir,
      productVersion: "0.1.0",
      marker: "query-uncertain",
    });
    const receiptPath = path.join(tempRoot, GHCR_PUBLICATION_RECEIPT_FILENAME);
    const validEnv = {
      GITHUB_ACTOR: "ci-actor",
      GITHUB_TOKEN: "ci-secret-token",
    };

    const faults = [
      {
        label: "500 on manifests/0.1.0",
        env: validEnv,
        timeoutMs: 2_000,
        fault: {
          method: "GET",
          pathExact: `/v2/${REPO}/manifests/0.1.0`,
          statusCode: 500,
          remainingHits: 1,
        },
      },
      {
        label: "403 on manifests/0.1.0",
        env: validEnv,
        timeoutMs: 2_000,
        fault: {
          method: "GET",
          pathExact: `/v2/${REPO}/manifests/0.1.0`,
          statusCode: 403,
          remainingHits: 1,
        },
      },
      {
        label: "500 on tags/list",
        env: validEnv,
        timeoutMs: 2_000,
        fault: {
          method: "GET",
          pathExact: `/v2/${REPO}/tags/list`,
          statusCode: 500,
          remainingHits: 1,
        },
      },
      {
        label: "timeout on manifests/0.1.0",
        env: validEnv,
        timeoutMs: 100,
        fault: {
          method: "GET",
          pathExact: `/v2/${REPO}/manifests/0.1.0`,
          statusCode: 200,
          delayMs: 500,
          remainingHits: 1,
        },
      },
      {
        label: "401 bad credentials",
        env: {
          GITHUB_ACTOR: "ci-actor",
          GITHUB_TOKEN: "wrong-token",
        },
        timeoutMs: 2_000,
        fault: undefined,
      },
    ] as const;

    for (const scenario of faults) {
      registry.clearFaults();
      registry.clearRequests();
      if (scenario.fault !== undefined) {
        registry.addFault(scenario.fault);
      }
      await assert.rejects(
        () =>
          publishGhcrBatch({
            batchDir,
            npmReceiptPath: batch.npmReceiptPath,
            receiptPath,
            registryBaseUrl: registry.url,
            timeoutMs: scenario.timeoutMs,
            env: scenario.env,
          }),
        (err: unknown) =>
          err instanceof PublishGhcrError &&
          err.code === "GHCR_QUERY_UNCERTAIN",
        `Expected GHCR_QUERY_UNCERTAIN for ${scenario.label}`,
      );
      assert.equal(
        registry.requests.some(
          (req) => req.method === "POST" || req.method === "PUT",
        ),
        false,
        `Unexpected write request during ${scenario.label}`,
      );
      assert.equal(await fileExists(receiptPath), false);
    }
  });

  void it("11. aborts immediately with BATCH_ARTIFACT_INTEGRITY_MISMATCH when an .oci.tar on disk is tampered", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-ghcr-11-"));
    const registry = await ControlledOciRegistryServer.start({
      defaultVisibility: "public",
    });
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatchWithNpmReceipt({
      batchDir,
      productVersion: "0.1.0",
      marker: "tampered-oci",
    });

    // Flip 1 byte while keeping archive byteLength identical.
    const ociBytes = Buffer.from(await readFile(batch.arm64ArchivePath));
    ociBytes[ociBytes.byteLength - 1] =
      (ociBytes[ociBytes.byteLength - 1]! ^ 0x01) & 0xff;
    await writeFile(batch.arm64ArchivePath, ociBytes);

    const receiptPath = path.join(tempRoot, GHCR_PUBLICATION_RECEIPT_FILENAME);
    await assert.rejects(
      () =>
        publishGhcrBatch({
          batchDir,
          npmReceiptPath: batch.npmReceiptPath,
          receiptPath,
          registryBaseUrl: registry.url,
          env: {
            GITHUB_ACTOR: "ci-actor",
            GITHUB_TOKEN: "ci-secret-token",
          },
        }),
      (err: unknown) =>
        err instanceof ReleaseBatchError &&
        err.code === "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
    );
    assert.equal(registry.requests.length, 0);
    assert.equal(await fileExists(receiptPath), false);
  });

  void it("executes CLI entrypoint runPublishGhcrCli with pnpm '--' forwarding, --json output, and usage error handling", async (t) => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-pub-ghcr-cli-"),
    );
    const registry = await ControlledOciRegistryServer.start({
      username: "cli-actor",
      password: "cli-secret-password-999",
      defaultVisibility: "public",
    });
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatchWithNpmReceipt({
      batchDir,
      productVersion: "0.1.0",
      marker: "cli-runner",
    });
    const receiptPath = path.join(tempRoot, "cli-ghcr-receipt.json");
    const streams = captureStreams();

    const exitCode = await runPublishGhcrCli(
      [
        "--",
        "--batch-dir",
        batchDir,
        "--npm-receipt",
        batch.npmReceiptPath,
        "--expected-batch-id",
        batch.manifest.batchId,
        "--expected-commit-sha",
        batch.manifest.gitCommitSha,
        "--expected-version",
        "0.1.0",
        "--registry",
        registry.url,
        "--receipt-out",
        receiptPath,
        "--json",
      ],
      { stdout: streams.stdout, stderr: streams.stderr },
      {
        env: {
          GITHUB_ACTOR: "cli-actor",
          GITHUB_TOKEN: "cli-secret-password-999",
        },
      },
    );

    assert.equal(exitCode, 0, streams.readStderr());
    const output = parseJsonRecord(streams.readStdout());
    assert.equal(output.receiptPath, receiptPath);
    const receiptRaw = await readFile(receiptPath, "utf8");
    const receipt = parseJsonRecord(receiptRaw);
    assert.equal(receipt.status, "verified");
    assert.equal(receipt.multiArchIndexDigest, batch.multiArchIndexDigest);
    assert.ok(!receiptRaw.includes("cli-secret-password-999"));
    assert.ok(!streams.readStdout().includes("cli-secret-password-999"));
    assert.ok(!streams.readStderr().includes("cli-secret-password-999"));

    // Invalid CLI flag -> exit code 2.
    const invalidStreams = captureStreams();
    const invalidExit = await runPublishGhcrCli(["--bogus-flag"], {
      stdout: invalidStreams.stdout,
      stderr: invalidStreams.stderr,
    });
    assert.equal(invalidExit, 2);

    // Precondition failure via CLI -> exit code 1.
    const failStreams = captureStreams();
    const failExit = await runPublishGhcrCli(
      [
        "--batch-dir",
        batchDir,
        "--npm-receipt",
        path.join(tempRoot, "absent.json"),
        "--registry",
        registry.url,
      ],
      { stdout: failStreams.stdout, stderr: failStreams.stderr },
      {
        env: {
          GITHUB_ACTOR: "cli-actor",
          GITHUB_TOKEN: "cli-secret-password-999",
        },
      },
    );
    assert.equal(failExit, 1);
    assert.match(failStreams.readStderr(), /GHCR_PRECONDITION_FAILED/u);
  });
});
