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
  resolveReleaseBatchDir,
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
} from "../../scripts/release/oci-registry-client.ts";
import { EXPECTED_HUB_OCI_LABELS } from "../../scripts/release/prepare-hub-images.ts";
import {
  NPM_PUBLICATION_RECEIPT_FILENAME,
  publishNpmBatch,
  PublishNpmError,
  runPublishNpmCli,
  type NpmDistTagRunnerRequest,
  type NpmPublishRunnerRequest,
} from "../../scripts/release/publish-npm.ts";
import { ControlledNpmRegistryServer } from "./support/controlled-npm-registry.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function createSyntheticTarball(options: {
  readonly outputPath: string;
  readonly packageName: string;
  readonly version: string;
  readonly marker: string;
}): Promise<void> {
  const stage = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-tgz-"));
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
  const stage = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-oci-"));
  try {
    const architecture = options.platform === "linux/arm64" ? "arm64" : "amd64";
    const expectedNodeArch = architecture === "arm64" ? "arm64" : "x64";
    const blobsDir = path.join(stage, "blobs", "sha256");
    await mkdir(blobsDir, { recursive: true });

    const layerPayload = Buffer.from(
      `layer-${architecture}-${options.marker}`,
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
        config: { Labels: EXPECTED_HUB_OCI_LABELS },
        rootfs: { type: "layers", diff_ids: [uncompressedDigest] },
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

async function createVerifiedDualBatch(options: {
  readonly batchDir: string;
  readonly productVersion: string;
  readonly gitCommitSha?: string | undefined;
  readonly marker?: string | undefined;
  readonly runId?: string | undefined;
}): Promise<{
  readonly manifest: ReleaseBatchManifest;
  readonly starTarballPath: string;
  readonly starHubTarballPath: string;
}> {
  const gitCommitSha = options.gitCommitSha ?? "a".repeat(40);
  const marker = options.marker ?? `v-${options.productVersion}`;
  const batchId = generateReleaseBatchId({
    gitCommitSha,
    productVersion: options.productVersion,
    timestampMs: 1_797_254_646_000,
    nonce: "1234abcd",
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
      runId: options.runId ?? "777888999",
      runAttempt: 1,
      artifactName: RELEASE_BATCH_ARTIFACT_NAME,
      artifactId: "555666777",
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

  return { manifest, starTarballPath, starHubTarballPath };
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

void describe("npm publication and recovery state machine", () => {
  void it("1. publishes both packages in fixed order under oidc (--provenance, stripped tokens) and manual-local (no --provenance, silent OTP/token forwarding)", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-1-"));
    const oidcRegistry = await ControlledNpmRegistryServer.start();
    const manualRegistry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await oidcRegistry.close();
      await manualRegistry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const oidcBatchDir = path.join(tempRoot, "oidc-batch");
    const oidcBatch = await createVerifiedDualBatch({
      batchDir: oidcBatchDir,
      productVersion: "0.2.0",
      marker: "oidc-initial",
    });

    const oidcCalls: NpmPublishRunnerRequest[] = [];
    const oidcStreams = captureStreams();
    const oidcReceiptPath = path.join(
      tempRoot,
      "receipts",
      NPM_PUBLICATION_RECEIPT_FILENAME,
    );
    const oidcResult = await publishNpmBatch({
      batchDir: oidcBatchDir,
      mode: "oidc",
      expectedBatchId: oidcBatch.manifest.batchId,
      expectedGitCommitSha: oidcBatch.manifest.gitCommitSha,
      expectedProductVersion: "0.2.0",
      receiptPath: oidcReceiptPath,
      registryUrl: oidcRegistry.url,
      env: {
        PATH: process.env.PATH,
        NPM_TOKEN: "secret-npm-token-must-strip",
        NODE_AUTH_TOKEN: "secret-node-auth-token-must-strip",
        npm_config__authToken: "secret-npmrc-token-must-strip",
        npm_config_otp: "445566",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example/token",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-bearer-keep",
      },
      stdout: oidcStreams.stdout,
      stderr: oidcStreams.stderr,
      publishRunner: async (req) => {
        oidcCalls.push(req);
        await oidcRegistry.seedPackageVersion({
          name: req.packageName,
          version: req.version,
          tarballPath: req.tarballPath,
          distTags: { [req.tag]: req.version },
        });
      },
    });

    assert.deepStrictEqual(
      oidcCalls.map((call) => call.packageName),
      ["@boringparts/star", "@boringparts/star-hub"],
    );
    for (const call of oidcCalls) {
      assert.equal(call.tag, "latest");
      assert.equal(call.mode, "oidc");
      assert.ok(call.args.includes("--provenance"));
      assert.ok(call.args.includes("--access"));
      assert.ok(call.args.includes("public"));
      assert.equal(call.env.NPM_TOKEN, undefined);
      assert.equal(call.env.NODE_AUTH_TOKEN, undefined);
      assert.equal(call.env.npm_config__authToken, undefined);
      assert.equal(call.env.npm_config_otp, undefined);
      assert.equal(
        call.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
        "oidc-request-bearer-keep",
      );
    }
    assert.equal(oidcCalls[0]!.tarballPath, oidcBatch.starTarballPath);
    assert.equal(oidcCalls[1]!.tarballPath, oidcBatch.starHubTarballPath);

    assert.equal(oidcResult.receipt.batchId, oidcBatch.manifest.batchId);
    assert.equal(
      oidcResult.receipt.gitCommitSha,
      oidcBatch.manifest.gitCommitSha,
    );
    assert.equal(oidcResult.receipt.productVersion, "0.2.0");
    assert.equal(oidcResult.receipt.mode, "oidc");
    assert.equal(oidcResult.receipt.status, "verified");
    assert.deepStrictEqual(
      oidcResult.receipt.packages.map((pkg) => ({
        name: pkg.name,
        action: pkg.action,
        tagUsed: pkg.tagUsed,
        remoteLatestTag: pkg.remoteLatestTag,
        verified: pkg.verified,
      })),
      [
        {
          name: "@boringparts/star",
          action: "published",
          tagUsed: "latest",
          remoteLatestTag: "0.2.0",
          verified: true,
        },
        {
          name: "@boringparts/star-hub",
          action: "published",
          tagUsed: "latest",
          remoteLatestTag: "0.2.0",
          verified: true,
        },
      ],
    );

    const oidcReceiptRaw = await readFile(oidcReceiptPath, "utf8");
    assert.ok(!oidcReceiptRaw.includes("secret-npm-token-must-strip"));
    assert.ok(!oidcReceiptRaw.includes("secret-node-auth-token-must-strip"));
    assert.ok(
      !oidcStreams.readStdout().includes("secret-npm-token-must-strip"),
    );
    assert.ok(
      !oidcStreams.readStderr().includes("secret-node-auth-token-must-strip"),
    );

    const manualBatchDir = path.join(tempRoot, "manual-batch");
    const manualBatch = await createVerifiedDualBatch({
      batchDir: manualBatchDir,
      productVersion: "0.1.0",
      marker: "manual-initial",
    });

    const manualCalls: NpmPublishRunnerRequest[] = [];
    const manualStreams = captureStreams();
    const manualReceiptPath = path.join(
      tempRoot,
      "manual-receipt",
      NPM_PUBLICATION_RECEIPT_FILENAME,
    );
    const otpSecret = "839201";
    const localToken = "npm_local_session_secret_token";

    const manualResult = await publishNpmBatch({
      batchDir: manualBatchDir,
      mode: "manual-local",
      expectedBatchId: manualBatch.manifest.batchId,
      expectedGitCommitSha: manualBatch.manifest.gitCommitSha,
      expectedProductVersion: "0.1.0",
      receiptPath: manualReceiptPath,
      registryUrl: manualRegistry.url,
      otp: otpSecret,
      env: {
        PATH: process.env.PATH,
        NPM_TOKEN: localToken,
      },
      stdout: manualStreams.stdout,
      stderr: manualStreams.stderr,
      publishRunner: async (req) => {
        manualCalls.push(req);
        await manualRegistry.seedPackageVersion({
          name: req.packageName,
          version: req.version,
          tarballPath: req.tarballPath,
          distTags: { [req.tag]: req.version },
        });
      },
    });

    assert.deepStrictEqual(
      manualCalls.map((call) => call.packageName),
      ["@boringparts/star", "@boringparts/star-hub"],
    );
    for (const call of manualCalls) {
      assert.equal(call.mode, "manual-local");
      assert.equal(call.stdio, "inherit");
      assert.equal(call.args.includes("--provenance"), false);
      assert.equal(call.args.includes(otpSecret), false);
      assert.equal(call.env.NPM_TOKEN, localToken);
      assert.equal(call.env.npm_config_otp, otpSecret);
    }

    assert.equal(manualResult.receipt.mode, "manual-local");
    const manualReceiptRaw = await readFile(manualReceiptPath, "utf8");
    const combinedLogs = `${manualStreams.readStdout()}\n${manualStreams.readStderr()}`;
    assert.ok(!manualReceiptRaw.includes(otpSecret));
    assert.ok(!manualReceiptRaw.includes(localToken));
    assert.ok(!combinedLogs.includes(otpSecret));
    assert.ok(!combinedLogs.includes(localToken));
  });

  void it("2. blocks verify-only mode when packages are missing with MANUAL_NPM_UPLOAD_PENDING and exact local + npm trust guidance", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-2-"));
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatch({
      batchDir,
      productVersion: "0.1.0",
      runId: "9988776655",
    });
    const receiptPath = path.join(tempRoot, NPM_PUBLICATION_RECEIPT_FILENAME);
    let publishCount = 0;

    let caught: unknown;
    try {
      await publishNpmBatch({
        batchDir,
        mode: "verify-only",
        receiptPath,
        registryUrl: registry.url,
        runId: "9988776655",
        repository: "boringparts/star",
        publishRunner: async () => {
          publishCount += 1;
        },
      });
    } catch (error) {
      caught = error;
    }

    assert.ok(caught instanceof PublishNpmError);
    assert.equal(caught.code, "MANUAL_NPM_UPLOAD_PENDING");
    assert.equal(publishCount, 0);
    assert.equal(await fileExists(receiptPath), false);

    assert.match(caught.message, /9988776655/u);
    assert.match(caught.message, new RegExp(batch.manifest.batchId, "u"));
    assert.match(caught.message, /0\.1\.0/u);
    assert.match(caught.message, /gh run download 9988776655/u);
    assert.match(
      caught.message,
      /pnpm run release:publish-npm -- --batch-dir .* --mode manual-local/u,
    );
    assert.match(
      caught.message,
      /npm trust github @boringparts\/star --repo boringparts\/star --file release\.yml --env npm/u,
    );
    assert.match(
      caught.message,
      /npm trust github @boringparts\/star-hub --repo boringparts\/star --file release\.yml --env npm/u,
    );
    assert.match(caught.message, /48/u);
  });

  void it("3. recovers from partial publication by skipping matching @boringparts/star and uploading only missing @boringparts/star-hub", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-3-"));
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatch({
      batchDir,
      productVersion: "0.1.0",
      marker: "partial-recovery",
    });

    await registry.seedPackageVersion({
      name: "@boringparts/star",
      version: "0.1.0",
      tarballPath: batch.starTarballPath,
      distTags: { latest: "0.1.0" },
    });

    const publishCalls: NpmPublishRunnerRequest[] = [];
    const receiptPath = path.join(tempRoot, NPM_PUBLICATION_RECEIPT_FILENAME);
    const result = await publishNpmBatch({
      batchDir,
      mode: "manual-local",
      receiptPath,
      registryUrl: registry.url,
      publishRunner: async (req) => {
        publishCalls.push(req);
        await registry.seedPackageVersion({
          name: req.packageName,
          version: req.version,
          tarballPath: req.tarballPath,
          distTags: { [req.tag]: req.version },
        });
      },
    });

    assert.equal(publishCalls.length, 1);
    assert.equal(publishCalls[0]!.packageName, "@boringparts/star-hub");
    assert.equal(publishCalls[0]!.tarballPath, batch.starHubTarballPath);
    assert.equal(publishCalls[0]!.tag, "latest");

    assert.deepStrictEqual(
      result.receipt.packages.map((pkg) => ({
        name: pkg.name,
        action: pkg.action,
        integrity: pkg.integrity,
      })),
      [
        {
          name: "@boringparts/star",
          action: "reused",
          integrity: batch.manifest.npmPackages[0]!.sha512Integrity,
        },
        {
          name: "@boringparts/star-hub",
          action: "published",
          integrity: batch.manifest.npmPackages[1]!.sha512Integrity,
        },
      ],
    );
    assert.equal(await fileExists(receiptPath), true);
  });

  void it("4. succeeds with zero new uploads when both matching packages are already published (verify-only and oidc reruns)", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-4-"));
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatch({
      batchDir,
      productVersion: "0.1.0",
      marker: "zero-new-uploads",
    });

    await registry.seedPackageVersion({
      name: "@boringparts/star",
      version: "0.1.0",
      tarballPath: batch.starTarballPath,
      distTags: { latest: "0.1.0" },
    });
    await registry.seedPackageVersion({
      name: "@boringparts/star-hub",
      version: "0.1.0",
      tarballPath: batch.starHubTarballPath,
      distTags: { latest: "0.1.0" },
    });

    for (const mode of ["verify-only", "oidc"] as const) {
      let publishCount = 0;
      const receiptPath = path.join(tempRoot, `receipt-${mode}.json`);
      const result = await publishNpmBatch({
        batchDir,
        mode,
        receiptPath,
        registryUrl: registry.url,
        publishRunner: async () => {
          publishCount += 1;
        },
      });

      assert.equal(publishCount, 0);
      assert.equal(result.receipt.status, "verified");
      assert.equal(result.receipt.mode, mode);
      assert.deepStrictEqual(
        result.receipt.packages.map((pkg) => ({
          name: pkg.name,
          action: pkg.action,
          remoteLatestTag: pkg.remoteLatestTag,
        })),
        [
          {
            name: "@boringparts/star",
            action: "reused",
            remoteLatestTag: "0.1.0",
          },
          {
            name: "@boringparts/star-hub",
            action: "reused",
            remoteLatestTag: "0.1.0",
          },
        ],
      );
      assert.equal(await fileExists(receiptPath), true);
    }
  });

  void it("5. handles stale dist-tags.latest on matching versions: manual-local repairs it while oidc and verify-only fail with NPM_DIST_TAG_STALE", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-5-"));
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatch({
      batchDir,
      productVersion: "0.2.0",
      marker: "stale-latest",
    });

    // Seed older 0.1.0 as latest on @boringparts/star, and omit latest completely on @boringparts/star-hub.
    await registry.seedPackageVersion({
      name: "@boringparts/star",
      version: "0.1.0",
      tarballPath: batch.starTarballPath,
      distTags: { latest: "0.1.0" },
    });
    await registry.seedPackageVersion({
      name: "@boringparts/star",
      version: "0.2.0",
      tarballPath: batch.starTarballPath,
      distTags: { "release-0.2": "0.2.0" },
    });
    await registry.seedPackageVersion({
      name: "@boringparts/star-hub",
      version: "0.2.0",
      tarballPath: batch.starHubTarballPath,
      distTags: { "release-0.2": "0.2.0" },
    });

    const receiptPath = path.join(tempRoot, NPM_PUBLICATION_RECEIPT_FILENAME);
    for (const mode of ["oidc", "verify-only"] as const) {
      let distTagCalls = 0;
      await assert.rejects(
        () =>
          publishNpmBatch({
            batchDir,
            mode,
            receiptPath,
            registryUrl: registry.url,
            distTagRunner: async () => {
              distTagCalls += 1;
            },
          }),
        (err: unknown) =>
          err instanceof PublishNpmError && err.code === "NPM_DIST_TAG_STALE",
      );
      assert.equal(distTagCalls, 0);
      assert.equal(await fileExists(receiptPath), false);
    }

    const repairedTags: NpmDistTagRunnerRequest[] = [];
    const repaired = await publishNpmBatch({
      batchDir,
      mode: "manual-local",
      receiptPath,
      registryUrl: registry.url,
      distTagRunner: async (req) => {
        repairedTags.push(req);
        registry.setDistTag(req.packageName, req.tag, req.version);
      },
    });

    assert.deepStrictEqual(
      repairedTags.map((call) => call.args),
      [
        ["dist-tag", "add", "@boringparts/star@0.2.0", "latest"],
        ["dist-tag", "add", "@boringparts/star-hub@0.2.0", "latest"],
      ],
    );
    assert.deepStrictEqual(
      repaired.receipt.packages.map((pkg) => ({
        name: pkg.name,
        action: pkg.action,
        remoteLatestTag: pkg.remoteLatestTag,
      })),
      [
        {
          name: "@boringparts/star",
          action: "reused",
          remoteLatestTag: "0.2.0",
        },
        {
          name: "@boringparts/star-hub",
          action: "reused",
          remoteLatestTag: "0.2.0",
        },
      ],
    );
  });

  void it("6. backports an older release (0.1.1 while 0.2.0 is latest) using --tag release-0.1 and never regresses latest", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-6-"));
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const newerBatchDir = path.join(tempRoot, "newer-0.2.0");
    const newerBatch = await createVerifiedDualBatch({
      batchDir: newerBatchDir,
      productVersion: "0.2.0",
      marker: "newer-0.2.0",
    });
    await registry.seedPackageVersion({
      name: "@boringparts/star",
      version: "0.2.0",
      tarballPath: newerBatch.starTarballPath,
      distTags: { latest: "0.2.0" },
    });
    await registry.seedPackageVersion({
      name: "@boringparts/star-hub",
      version: "0.2.0",
      tarballPath: newerBatch.starHubTarballPath,
      distTags: { latest: "0.2.0" },
    });

    const backportBatchDir = path.join(tempRoot, "backport-0.1.1");
    await createVerifiedDualBatch({
      batchDir: backportBatchDir,
      productVersion: "0.1.1",
      marker: "backport-0.1.1",
    });

    const publishCalls: NpmPublishRunnerRequest[] = [];
    let distTagCalls = 0;
    const receiptPath = path.join(tempRoot, NPM_PUBLICATION_RECEIPT_FILENAME);
    const result = await publishNpmBatch({
      batchDir: backportBatchDir,
      mode: "oidc",
      receiptPath,
      registryUrl: registry.url,
      publishRunner: async (req) => {
        publishCalls.push(req);
        await registry.seedPackageVersion({
          name: req.packageName,
          version: req.version,
          tarballPath: req.tarballPath,
          distTags: { [req.tag]: req.version },
        });
      },
      distTagRunner: async () => {
        distTagCalls += 1;
      },
    });

    assert.equal(distTagCalls, 0);
    assert.deepStrictEqual(
      publishCalls.map((call) => ({
        name: call.packageName,
        tag: call.tag,
        hasLatestArg: call.args.includes("latest"),
      })),
      [
        {
          name: "@boringparts/star",
          tag: "release-0.1",
          hasLatestArg: false,
        },
        {
          name: "@boringparts/star-hub",
          tag: "release-0.1",
          hasLatestArg: false,
        },
      ],
    );
    assert.deepStrictEqual(
      result.receipt.packages.map((pkg) => ({
        name: pkg.name,
        tagUsed: pkg.tagUsed,
        remoteLatestTag: pkg.remoteLatestTag,
      })),
      [
        {
          name: "@boringparts/star",
          tagUsed: "release-0.1",
          remoteLatestTag: "0.2.0",
        },
        {
          name: "@boringparts/star-hub",
          tagUsed: "release-0.1",
          remoteLatestTag: "0.2.0",
        },
      ],
    );
  });

  void it("7. stops immediately with NPM_DIGEST_CONFLICT without uploading when same-version Packument integrity or tarball bytes differ", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-7-"));
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatch({
      batchDir,
      productVersion: "0.1.0",
      marker: "conflict-expected",
    });

    // Case A: Packument dist.integrity conflict on second package while first is missing.
    const otherTarballPath = path.join(tempRoot, "other-hub.tgz");
    await createSyntheticTarball({
      outputPath: otherTarballPath,
      packageName: "@boringparts/star-hub",
      version: "0.1.0",
      marker: "different-build-content",
    });
    await registry.seedPackageVersion({
      name: "@boringparts/star-hub",
      version: "0.1.0",
      tarballPath: otherTarballPath,
      distTags: { latest: "0.1.0" },
    });

    const receiptPath = path.join(tempRoot, NPM_PUBLICATION_RECEIPT_FILENAME);
    let publishCount = 0;
    await assert.rejects(
      () =>
        publishNpmBatch({
          batchDir,
          mode: "oidc",
          receiptPath,
          registryUrl: registry.url,
          publishRunner: async () => {
            publishCount += 1;
          },
        }),
      (err: unknown) =>
        err instanceof PublishNpmError && err.code === "NPM_DIGEST_CONFLICT",
    );
    assert.equal(publishCount, 0);
    assert.equal(await fileExists(receiptPath), false);

    // Case B: Packument dist.integrity matches manifest, but remote tarball bytes differ.
    registry.deletePackage("@boringparts/star-hub");
    await registry.seedPackageVersion({
      name: "@boringparts/star",
      version: "0.1.0",
      tarballPath: otherTarballPath,
      integrityOverride: batch.manifest.npmPackages[0]!.sha512Integrity,
      distTags: { latest: "0.1.0" },
    });
    await assert.rejects(
      () =>
        publishNpmBatch({
          batchDir,
          mode: "manual-local",
          receiptPath,
          registryUrl: registry.url,
          publishRunner: async () => {
            publishCount += 1;
          },
        }),
      (err: unknown) =>
        err instanceof PublishNpmError && err.code === "NPM_DIGEST_CONFLICT",
    );
    assert.equal(publishCount, 0);
    assert.equal(await fileExists(receiptPath), false);
  });

  void it("8. stops immediately with NPM_QUERY_UNCERTAIN without uploading on 403, 503, and timeout", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-8-"));
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    await createVerifiedDualBatch({
      batchDir,
      productVersion: "0.1.0",
      marker: "uncertain-queries",
    });
    const receiptPath = path.join(tempRoot, NPM_PUBLICATION_RECEIPT_FILENAME);

    for (const fault of [
      {
        pathExact: `/${encodeURIComponent("@boringparts/star-hub")}`,
        statusCode: 403,
        remainingHits: 1,
      },
      {
        pathExact: `/${encodeURIComponent("@boringparts/star")}`,
        statusCode: 503,
        remainingHits: 1,
      },
      {
        pathExact: `/${encodeURIComponent("@boringparts/star-hub")}`,
        statusCode: 200,
        delayMs: 500,
        remainingHits: 1,
      },
    ] as const) {
      registry.clearFaults();
      registry.addFault(fault);
      let publishCount = 0;
      await assert.rejects(
        () =>
          publishNpmBatch({
            batchDir,
            mode: "oidc",
            receiptPath,
            registryUrl: registry.url,
            timeoutMs: 100,
            publishRunner: async () => {
              publishCount += 1;
            },
          }),
        (err: unknown) =>
          err instanceof PublishNpmError && err.code === "NPM_QUERY_UNCERTAIN",
      );
      assert.equal(publishCount, 0);
      assert.equal(await fileExists(receiptPath), false);
    }
  });

  void it("9. stops immediately without uploading when a batch tarball is missing or tampered on disk", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-9-"));
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const tamperedBatchDir = path.join(tempRoot, "tampered-batch");
    const tamperedBatch = await createVerifiedDualBatch({
      batchDir: tamperedBatchDir,
      productVersion: "0.1.0",
      marker: "tampered",
    });
    const rawBytes = Buffer.from(
      await readFile(tamperedBatch.starHubTarballPath),
    );
    rawBytes[0] = (rawBytes[0]! ^ 0xff) & 0xff;
    await writeFile(tamperedBatch.starHubTarballPath, rawBytes);

    let publishCount = 0;
    const tamperedReceiptPath = path.join(tempRoot, "tampered-receipt.json");
    await assert.rejects(
      () =>
        publishNpmBatch({
          batchDir: tamperedBatchDir,
          mode: "oidc",
          receiptPath: tamperedReceiptPath,
          registryUrl: registry.url,
          publishRunner: async () => {
            publishCount += 1;
          },
        }),
      (err: unknown) =>
        err instanceof ReleaseBatchError &&
        err.code === "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
    );
    assert.equal(publishCount, 0);
    assert.equal(await fileExists(tamperedReceiptPath), false);

    const missingBatchDir = path.join(tempRoot, "missing-batch");
    const missingBatch = await createVerifiedDualBatch({
      batchDir: missingBatchDir,
      productVersion: "0.1.0",
      marker: "missing",
    });
    await rm(missingBatch.starTarballPath);

    const missingReceiptPath = path.join(tempRoot, "missing-receipt.json");
    let missingError: unknown;
    try {
      await publishNpmBatch({
        batchDir: missingBatchDir,
        mode: "oidc",
        receiptPath: missingReceiptPath,
        registryUrl: registry.url,
        publishRunner: async () => {
          publishCount += 1;
        },
      });
    } catch (error) {
      missingError = error;
    }
    assert.ok(missingError instanceof PublishNpmError);
    assert.equal(missingError.code, "CANDIDATE_ARTIFACT_MISSING");
    assert.match(missingError.message, /@boringparts\/star/u);
    assert.equal(publishCount, 0);
    assert.equal(await fileExists(missingReceiptPath), false);

    // Also verify TOCTOU disappearance right before second package upload -> CANDIDATE_ARTIFACT_MISSING.
    const toctouBatchDir = path.join(tempRoot, "toctou-batch");
    const toctouBatch = await createVerifiedDualBatch({
      batchDir: toctouBatchDir,
      productVersion: "0.1.0",
      marker: "toctou-missing",
    });
    const toctouCalls: string[] = [];
    await assert.rejects(
      () =>
        publishNpmBatch({
          batchDir: toctouBatchDir,
          mode: "oidc",
          receiptPath: missingReceiptPath,
          registryUrl: registry.url,
          publishRunner: async (req) => {
            toctouCalls.push(req.packageName);
            await rm(toctouBatch.starHubTarballPath);
          },
        }),
      (err: unknown) =>
        err instanceof PublishNpmError &&
        err.code === "CANDIDATE_ARTIFACT_MISSING",
    );
    assert.deepStrictEqual(toctouCalls, ["@boringparts/star"]);
    assert.equal(await fileExists(missingReceiptPath), false);
  });

  void it("10. fails without writing a receipt when post-publish public verification fails, and retries transient propagation lag", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-10-"));
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    await createVerifiedDualBatch({
      batchDir,
      productVersion: "0.1.0",
      marker: "post-verify-failure",
    });
    const receiptPath = path.join(tempRoot, NPM_PUBLICATION_RECEIPT_FILENAME);

    // Case A: Publish runner fails to propagate (version absent after retries) -> no receipt.
    await assert.rejects(
      () =>
        publishNpmBatch({
          batchDir,
          mode: "oidc",
          receiptPath,
          registryUrl: registry.url,
          postVerifyRetryDelaysMs: [5, 5],
          publishRunner: async () => {
            // Simulate publish command exit 0 whose artifact never becomes visible publicly.
          },
        }),
      (err: unknown) =>
        err instanceof PublishNpmError &&
        err.code === "NPM_POST_PUBLISH_VERIFICATION_FAILED",
    );
    assert.equal(await fileExists(receiptPath), false);

    // Case B: Publish uploads mismatched bytes -> post-verify catches NPM_DIGEST_CONFLICT and writes no receipt.
    const badTarball = path.join(tempRoot, "bad-star.tgz");
    await createSyntheticTarball({
      outputPath: badTarball,
      packageName: "@boringparts/star",
      version: "0.1.0",
      marker: "corrupted-upload",
    });
    await assert.rejects(
      () =>
        publishNpmBatch({
          batchDir,
          mode: "oidc",
          receiptPath,
          registryUrl: registry.url,
          postVerifyRetryDelaysMs: [5],
          publishRunner: async (req) => {
            await registry.seedPackageVersion({
              name: req.packageName,
              version: req.version,
              tarballPath:
                req.packageName === "@boringparts/star"
                  ? badTarball
                  : req.tarballPath,
              distTags: { [req.tag]: req.version },
            });
          },
        }),
      (err: unknown) =>
        err instanceof PublishNpmError && err.code === "NPM_DIGEST_CONFLICT",
    );
    assert.equal(await fileExists(receiptPath), false);

    // Case C: Stale dist-tags.latest after upload -> fails with NPM_DIST_TAG_STALE and writes no receipt.
    registry.deletePackage("@boringparts/star");
    registry.deletePackage("@boringparts/star-hub");
    await assert.rejects(
      () =>
        publishNpmBatch({
          batchDir,
          mode: "oidc",
          receiptPath,
          registryUrl: registry.url,
          postVerifyRetryDelaysMs: [5],
          publishRunner: async (req) => {
            await registry.seedPackageVersion({
              name: req.packageName,
              version: req.version,
              tarballPath: req.tarballPath,
              distTags: { "release-0.1": req.version },
            });
          },
        }),
      (err: unknown) =>
        err instanceof PublishNpmError && err.code === "NPM_DIST_TAG_STALE",
    );
    assert.equal(await fileExists(receiptPath), false);

    // Case D: Transient 503 during post-verify resolves on retry and writes valid receipt.
    registry.deletePackage("@boringparts/star");
    registry.deletePackage("@boringparts/star-hub");
    let sleepCalls = 0;
    const recovered = await publishNpmBatch({
      batchDir,
      mode: "oidc",
      receiptPath,
      registryUrl: registry.url,
      postVerifyRetryDelaysMs: [5, 10],
      sleepImpl: async () => {
        sleepCalls += 1;
      },
      publishRunner: async (req) => {
        await registry.seedPackageVersion({
          name: req.packageName,
          version: req.version,
          tarballPath: req.tarballPath,
          distTags: { [req.tag]: req.version },
        });
        if (req.packageName === "@boringparts/star-hub") {
          registry.addFault({
            pathExact: `/${encodeURIComponent("@boringparts/star-hub")}`,
            statusCode: 503,
            remainingHits: 1,
          });
        }
      },
    });

    assert.equal(sleepCalls, 1);
    assert.equal(recovered.receipt.status, "verified");
    assert.equal(await fileExists(receiptPath), true);

    // Case E: Backport post-verify rejects latest regression immediately without waiting out retries.
    const backportRegressBatchDir = path.join(tempRoot, "backport-regress");
    const backportRegressBatch = await createVerifiedDualBatch({
      batchDir: backportRegressBatchDir,
      productVersion: "0.1.1",
      marker: "backport-regress",
    });
    registry.deletePackage("@boringparts/star");
    registry.deletePackage("@boringparts/star-hub");
    await registry.seedPackageVersion({
      name: "@boringparts/star",
      version: "0.2.0",
      tarballPath: backportRegressBatch.starTarballPath,
      distTags: { latest: "0.2.0" },
    });
    await registry.seedPackageVersion({
      name: "@boringparts/star-hub",
      version: "0.2.0",
      tarballPath: backportRegressBatch.starHubTarballPath,
      distTags: { latest: "0.2.0" },
    });
    let regressSleeps = 0;
    await assert.rejects(
      () =>
        publishNpmBatch({
          batchDir: backportRegressBatchDir,
          mode: "oidc",
          receiptPath,
          registryUrl: registry.url,
          postVerifyRetryDelaysMs: [10_000],
          sleepImpl: async () => {
            regressSleeps += 1;
          },
          publishRunner: async (req) => {
            await registry.seedPackageVersion({
              name: req.packageName,
              version: req.version,
              tarballPath: req.tarballPath,
              distTags: { latest: req.version },
            });
          },
        }),
      (err: unknown) =>
        err instanceof PublishNpmError &&
        err.code === "NPM_POST_PUBLISH_VERIFICATION_FAILED",
    );
    assert.equal(regressSleeps, 0);
    assert.equal(await fileExists(receiptPath), false);
  });

  void it("rejects unverified/native workspace batches and mismatched expected batch/commit/version before querying npm", async (t) => {
    const tempRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-pub-npm-gate-"),
    );
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const activeBatchDir = resolveReleaseBatchDir({ cwd: REPO_ROOT });
    let publishCount = 0;
    await assert.rejects(
      () =>
        publishNpmBatch({
          batchDir: activeBatchDir,
          mode: "verify-only",
          receiptPath: path.join(tempRoot, "never-written.json"),
          registryUrl: registry.url,
          publishRunner: async () => {
            publishCount += 1;
          },
        }),
      (err: unknown) => err instanceof ReleaseBatchError,
    );

    const dualBatchDir = path.join(tempRoot, "dual-batch");
    const dualBatch = await createVerifiedDualBatch({
      batchDir: dualBatchDir,
      productVersion: "0.1.0",
      marker: "gate-mismatch",
    });
    for (const mismatch of [
      { expectedBatchId: "batch-wrong" },
      { expectedGitCommitSha: "b".repeat(40) },
      { expectedProductVersion: "0.2.0" },
    ] as const) {
      await assert.rejects(
        () =>
          publishNpmBatch({
            batchDir: dualBatchDir,
            mode: "oidc",
            ...mismatch,
            receiptPath: path.join(tempRoot, "never-written-2.json"),
            registryUrl: registry.url,
            publishRunner: async () => {
              publishCount += 1;
            },
          }),
        (err: unknown) => err instanceof ReleaseBatchError,
      );
    }

    assert.equal(publishCount, 0);
    assert.equal(registry.requests.length, 0);
    assert.equal(dualBatch.manifest.productVersion, "0.1.0");
  });

  void it("executes real npm publish subprocesses via runPublishNpmCli against ControlledNpmRegistryServer", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-cli-"));
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatch({
      batchDir,
      productVersion: "0.1.0",
      marker: "real-npm-cli",
    });

    const parsedRegistry = new URL(registry.url);
    const tempNpmrc = path.join(tempRoot, ".npmrc");
    await writeFile(
      tempNpmrc,
      `//${parsedRegistry.host}/:_authToken=controlled-local-token\n`,
      "utf8",
    );

    const receiptPath = path.join(tempRoot, "cli-receipt.json");
    const streams = captureStreams();
    const exitCode = await runPublishNpmCli(
      [
        "--mode",
        "manual-local",
        "--batch-dir",
        batchDir,
        "--expected-batch-id",
        batch.manifest.batchId,
        "--expected-commit-sha",
        batch.manifest.gitCommitSha,
        "--expected-version",
        "0.1.0",
        "--receipt-out",
        receiptPath,
        "--registry",
        registry.url,
        "--otp",
        "112233",
        "--json",
      ],
      { stdout: streams.stdout, stderr: streams.stderr },
      {
        env: {
          PATH: process.env.PATH,
          HOME: tempRoot,
          NPM_CONFIG_USERCONFIG: tempNpmrc,
          npm_config_userconfig: tempNpmrc,
          npm_config_offline: "false",
        },
      },
    );

    assert.equal(exitCode, 0, streams.readStderr());
    const outputJson = parseJsonRecord(streams.readStdout());
    assert.equal(outputJson.receiptPath, receiptPath);
    const receiptRaw = await readFile(receiptPath, "utf8");
    assert.ok(!receiptRaw.includes("112233"));
    assert.ok(!receiptRaw.includes("controlled-local-token"));
    assert.ok(!streams.readStdout().includes("112233"));
    assert.ok(!streams.readStderr().includes("112233"));

    const parsedReceipt = parseJsonRecord(receiptRaw);
    assert.equal(parsedReceipt.status, "verified");
    assert.equal(parsedReceipt.batchId, batch.manifest.batchId);
    assert.ok(
      registry.requests.some(
        (req) =>
          req.method === "PUT" &&
          decodeURIComponent(req.pathname.slice(1)) === "@boringparts/star",
      ),
    );
    assert.ok(
      registry.requests.some(
        (req) =>
          req.method === "PUT" &&
          decodeURIComponent(req.pathname.slice(1)) === "@boringparts/star-hub",
      ),
    );

    // Invalid CLI args -> exit code 2 without printing OTP.
    const invalidStreams = captureStreams();
    const invalidExit = await runPublishNpmCli(
      ["--mode", "oidc", "--otp", "654321"],
      { stdout: invalidStreams.stdout, stderr: invalidStreams.stderr },
    );
    assert.equal(invalidExit, 2);
    assert.ok(!invalidStreams.readStderr().includes("654321"));
  });

  void it("Scenario A: skips matching first package whose local tarball was deleted and uploads only the missing second package", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-a-"));
    const manualRegistry = await ControlledNpmRegistryServer.start();
    const oidcRegistry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await manualRegistry.close();
      await oidcRegistry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    for (const [mode, registry] of [
      ["manual-local", manualRegistry],
      ["oidc", oidcRegistry],
    ] as const) {
      const batchDir = path.join(tempRoot, `batch-${mode}`);
      const batch = await createVerifiedDualBatch({
        batchDir,
        productVersion: "0.1.0",
        marker: `scenario-a-partial-missing-tgz-${mode}`,
      });

      await registry.seedPackageVersion({
        name: "@boringparts/star",
        version: "0.1.0",
        tarballPath: batch.starTarballPath,
        distTags: { latest: "0.1.0" },
      });
      await rm(batch.starTarballPath);
      assert.equal(await fileExists(batch.starTarballPath), false);

      const publishCalls: NpmPublishRunnerRequest[] = [];
      const receiptPath = path.join(tempRoot, `receipt-${mode}.json`);
      const result = await publishNpmBatch({
        batchDir,
        mode,
        expectedBatchId: batch.manifest.batchId,
        expectedGitCommitSha: batch.manifest.gitCommitSha,
        expectedProductVersion: "0.1.0",
        receiptPath,
        registryUrl: registry.url,
        publishRunner: async (req) => {
          publishCalls.push(req);
          await registry.seedPackageVersion({
            name: req.packageName,
            version: req.version,
            tarballPath: req.tarballPath,
            distTags: { [req.tag]: req.version },
          });
        },
      });

      assert.equal(publishCalls.length, 1);
      assert.equal(publishCalls[0]!.packageName, "@boringparts/star-hub");
      assert.equal(publishCalls[0]!.tarballPath, batch.starHubTarballPath);
      assert.equal(result.receipt.status, "verified");
      assert.deepStrictEqual(
        result.receipt.packages.map((pkg) => ({
          name: pkg.name,
          action: pkg.action,
          integrity: pkg.integrity,
          remoteLatestTag: pkg.remoteLatestTag,
          verified: pkg.verified,
        })),
        [
          {
            name: "@boringparts/star",
            action: "reused",
            integrity: batch.manifest.npmPackages[0]!.sha512Integrity,
            remoteLatestTag: "0.1.0",
            verified: true,
          },
          {
            name: "@boringparts/star-hub",
            action: "published",
            integrity: batch.manifest.npmPackages[1]!.sha512Integrity,
            remoteLatestTag: "0.1.0",
            verified: true,
          },
        ],
      );
      assert.equal(await fileExists(receiptPath), true);
    }
  });

  void it("Scenario B: succeeds with zero uploads and writes valid receipts across oidc, manual-local, and verify-only when both matching packages lack local tarballs", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-b-"));
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatch({
      batchDir,
      productVersion: "0.1.0",
      marker: "scenario-b-both-missing-tgz",
    });

    await registry.seedPackageVersion({
      name: "@boringparts/star",
      version: "0.1.0",
      tarballPath: batch.starTarballPath,
      distTags: { latest: "0.1.0" },
    });
    await registry.seedPackageVersion({
      name: "@boringparts/star-hub",
      version: "0.1.0",
      tarballPath: batch.starHubTarballPath,
      distTags: { latest: "0.1.0" },
    });

    await rm(batch.starTarballPath);
    await rm(batch.starHubTarballPath);

    for (const mode of ["oidc", "manual-local", "verify-only"] as const) {
      let publishCount = 0;
      const receiptPath = path.join(tempRoot, `receipt-${mode}.json`);
      const result = await publishNpmBatch({
        batchDir,
        mode,
        expectedBatchId: batch.manifest.batchId,
        expectedGitCommitSha: batch.manifest.gitCommitSha,
        expectedProductVersion: "0.1.0",
        receiptPath,
        registryUrl: registry.url,
        publishRunner: async () => {
          publishCount += 1;
        },
      });

      assert.equal(publishCount, 0);
      assert.equal(result.receipt.status, "verified");
      assert.equal(result.receipt.mode, mode);
      assert.deepStrictEqual(
        result.receipt.packages.map((pkg) => ({
          name: pkg.name,
          action: pkg.action,
          integrity: pkg.integrity,
          sha256: pkg.sha256,
          byteLength: pkg.byteLength,
          remoteLatestTag: pkg.remoteLatestTag,
          verified: pkg.verified,
        })),
        [
          {
            name: "@boringparts/star",
            action: "reused",
            integrity: batch.manifest.npmPackages[0]!.sha512Integrity,
            sha256: batch.manifest.npmPackages[0]!.sha256,
            byteLength: batch.manifest.npmPackages[0]!.byteLength,
            remoteLatestTag: "0.1.0",
            verified: true,
          },
          {
            name: "@boringparts/star-hub",
            action: "reused",
            integrity: batch.manifest.npmPackages[1]!.sha512Integrity,
            sha256: batch.manifest.npmPackages[1]!.sha256,
            byteLength: batch.manifest.npmPackages[1]!.byteLength,
            remoteLatestTag: "0.1.0",
            verified: true,
          },
        ],
      );
      assert.equal(await fileExists(receiptPath), true);
    }
  });

  void it("Scenario C: blocks with CANDIDATE_ARTIFACT_MISSING before any upload or MANUAL_NPM_UPLOAD_PENDING when second missing package lacks local tarball", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-c-"));
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch");
    const batch = await createVerifiedDualBatch({
      batchDir,
      productVersion: "0.1.0",
      marker: "scenario-c-second-missing-before-upload",
      runId: "11223344",
    });

    await rm(batch.starHubTarballPath);
    assert.equal(await fileExists(batch.starTarballPath), true);
    assert.equal(await fileExists(batch.starHubTarballPath), false);

    for (const mode of ["oidc", "manual-local", "verify-only"] as const) {
      let publishCount = 0;
      const receiptPath = path.join(tempRoot, `receipt-${mode}.json`);
      let caught: unknown;
      try {
        await publishNpmBatch({
          batchDir,
          mode,
          receiptPath,
          registryUrl: registry.url,
          runId: "11223344",
          repository: "boringparts/star",
          publishRunner: async () => {
            publishCount += 1;
          },
        });
      } catch (error) {
        caught = error;
      }

      assert.ok(caught instanceof PublishNpmError);
      assert.equal(caught.code, "CANDIDATE_ARTIFACT_MISSING");
      assert.notEqual(caught.code, "MANUAL_NPM_UPLOAD_PENDING");
      assert.match(caught.message, /@boringparts\/star-hub/u);
      assert.deepStrictEqual(caught.details?.missingPackages, [
        "@boringparts/star-hub",
      ]);
      assert.equal(publishCount, 0);
      assert.equal(await fileExists(receiptPath), false);
    }
  });

  void it("Scenario D: rejects a 1-byte tampered local tarball with BATCH_ARTIFACT_INTEGRITY_MISMATCH even when remote registry already matches", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-d-"));
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const bothPresentBatchDir = path.join(tempRoot, "batch-both-present");
    const bothPresentBatch = await createVerifiedDualBatch({
      batchDir: bothPresentBatchDir,
      productVersion: "0.1.0",
      marker: "scenario-d-both-present",
    });
    await registry.seedPackageVersion({
      name: "@boringparts/star",
      version: "0.1.0",
      tarballPath: bothPresentBatch.starTarballPath,
      distTags: { latest: "0.1.0" },
    });
    await registry.seedPackageVersion({
      name: "@boringparts/star-hub",
      version: "0.1.0",
      tarballPath: bothPresentBatch.starHubTarballPath,
      distTags: { latest: "0.1.0" },
    });

    const firstTamperedBytes = Buffer.from(
      await readFile(bothPresentBatch.starTarballPath),
    );
    firstTamperedBytes[0] = (firstTamperedBytes[0]! ^ 0x01) & 0xff;
    await writeFile(bothPresentBatch.starTarballPath, firstTamperedBytes);

    for (const mode of ["oidc", "manual-local", "verify-only"] as const) {
      let publishCount = 0;
      const receiptPath = path.join(tempRoot, `receipt-both-${mode}.json`);
      registry.clearRequests();
      await assert.rejects(
        () =>
          publishNpmBatch({
            batchDir: bothPresentBatchDir,
            mode,
            receiptPath,
            registryUrl: registry.url,
            publishRunner: async () => {
              publishCount += 1;
            },
          }),
        (err: unknown) =>
          err instanceof ReleaseBatchError &&
          err.code === "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      );
      assert.equal(publishCount, 0);
      assert.equal(registry.requests.length, 0);
      assert.equal(await fileExists(receiptPath), false);
    }

    // Also cover mixed case: first package deleted, second package tampered 1 byte while both match remotely.
    const mixedBatchDir = path.join(tempRoot, "batch-mixed");
    const mixedBatch = await createVerifiedDualBatch({
      batchDir: mixedBatchDir,
      productVersion: "0.1.0",
      marker: "scenario-d-mixed-missing-and-tampered",
    });
    registry.deletePackage("@boringparts/star");
    registry.deletePackage("@boringparts/star-hub");
    await registry.seedPackageVersion({
      name: "@boringparts/star",
      version: "0.1.0",
      tarballPath: mixedBatch.starTarballPath,
      distTags: { latest: "0.1.0" },
    });
    await registry.seedPackageVersion({
      name: "@boringparts/star-hub",
      version: "0.1.0",
      tarballPath: mixedBatch.starHubTarballPath,
      distTags: { latest: "0.1.0" },
    });

    await rm(mixedBatch.starTarballPath);
    const secondTamperedBytes = Buffer.from(
      await readFile(mixedBatch.starHubTarballPath),
    );
    secondTamperedBytes[0] = (secondTamperedBytes[0]! ^ 0x01) & 0xff;
    await writeFile(mixedBatch.starHubTarballPath, secondTamperedBytes);

    for (const mode of ["oidc", "manual-local", "verify-only"] as const) {
      let publishCount = 0;
      const receiptPath = path.join(tempRoot, `receipt-mixed-${mode}.json`);
      registry.clearRequests();
      await assert.rejects(
        () =>
          publishNpmBatch({
            batchDir: mixedBatchDir,
            mode,
            receiptPath,
            registryUrl: registry.url,
            publishRunner: async () => {
              publishCount += 1;
            },
          }),
        (err: unknown) =>
          err instanceof ReleaseBatchError &&
          err.code === "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
      );
      assert.equal(publishCount, 0);
      assert.equal(registry.requests.length, 0);
      assert.equal(await fileExists(receiptPath), false);
    }
  });

  void it("Scenario E: succeeds when Hub .oci.tar archives are absent from batchDir while still rejecting tampered .oci.tar on disk", async (t) => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-pub-npm-e-"));
    const registry = await ControlledNpmRegistryServer.start();
    t.after(async () => {
      await registry.close();
      await rm(tempRoot, { recursive: true, force: true });
    });

    const batchDir = path.join(tempRoot, "batch-no-oci");
    const batch = await createVerifiedDualBatch({
      batchDir,
      productVersion: "0.1.0",
      marker: "scenario-e-missing-oci",
    });

    await registry.seedPackageVersion({
      name: "@boringparts/star",
      version: "0.1.0",
      tarballPath: batch.starTarballPath,
      distTags: { latest: "0.1.0" },
    });
    await registry.seedPackageVersion({
      name: "@boringparts/star-hub",
      version: "0.1.0",
      tarballPath: batch.starHubTarballPath,
      distTags: { latest: "0.1.0" },
    });

    // Remove both Hub .oci.tar archives AND local npm tarballs -> recovery succeeds cleanly.
    await rm(path.join(batchDir, "oci"), { recursive: true, force: true });
    await rm(path.join(batchDir, "npm"), { recursive: true, force: true });

    const receiptPath = path.join(tempRoot, "receipt-no-oci.json");
    let publishCount = 0;
    const result = await publishNpmBatch({
      batchDir,
      mode: "oidc",
      expectedBatchId: batch.manifest.batchId,
      expectedGitCommitSha: batch.manifest.gitCommitSha,
      expectedProductVersion: "0.1.0",
      receiptPath,
      registryUrl: registry.url,
      publishRunner: async () => {
        publishCount += 1;
      },
    });
    assert.equal(publishCount, 0);
    assert.equal(result.receipt.status, "verified");
    assert.equal(await fileExists(receiptPath), true);

    // If an .oci.tar is present on disk and tampered, publishNpmBatch still rejects it before querying npm.
    const ociPath = path.join(
      batchDir,
      batch.manifest.hub.platforms[0]!.relativeArchivePath,
    );
    await mkdir(path.dirname(ociPath), { recursive: true });
    await writeFile(ociPath, "corrupted-oci-archive", "utf8");
    registry.clearRequests();
    await assert.rejects(
      () =>
        publishNpmBatch({
          batchDir,
          mode: "oidc",
          receiptPath,
          registryUrl: registry.url,
          publishRunner: async () => {
            publishCount += 1;
          },
        }),
      (err: unknown) =>
        err instanceof ReleaseBatchError &&
        err.code === "BATCH_ARTIFACT_INTEGRITY_MISMATCH",
    );
    assert.equal(registry.requests.length, 0);
  });
});
