import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import {
  computeWorktreeHash,
  HUB_CANDIDATES_MANIFEST_FILENAME,
  HUB_COMPOSE_RELATIVE_PATH,
  HUB_IMAGE_REPOSITORY,
  HUB_SERVICE_PACKAGE_NAME,
  HubCandidatesError,
  parseDockerInfoPlatform,
  platformToExpectedArch,
  readVerifiedHubCandidates,
  resolveReleaseBatchDir,
  resolveVerifyPlatformMode,
  sha256Digest,
  writeJsonAtomic,
  type HubCandidatesManifest,
} from "@star/tooling-config/hub-candidates";
import { resolveReleaseBatchDir as resolveNpmReleaseBatchDir } from "@star/tooling-config/npm-candidates";

import {
  buildAndLoadNativeHubArchive,
  deterministicGzip,
  inspectOciArchive,
  normalizeOciArchive,
  toContainerdImageName,
  type CommandRunner,
} from "../../scripts/release/oci-archive.ts";
import {
  EXPECTED_HUB_OCI_LABELS,
  prepareHubCandidates,
} from "../../scripts/release/prepare-hub-images.ts";

const execFileAsync = promisify(execFile);

async function buildSyntheticRawOciTar(options: {
  readonly outputPath: string;
  readonly architecture: "amd64" | "arm64";
  readonly precompressedGzipLayer: boolean;
  readonly wrapInNestedIndex?: boolean;
  readonly labels?: Readonly<Record<string, string>>;
}): Promise<{
  readonly expectedConfigDigest: string;
  readonly expectedPrecompressedLayerDigest?: string;
}> {
  const stage = await mkdtemp(path.join(os.tmpdir(), "star-synth-oci-"));
  try {
    const blobsDir = path.join(stage, "blobs", "sha256");
    await mkdir(blobsDir, { recursive: true });

    const layerPayload = Buffer.from(
      `synthetic-tar-layer-content-${options.architecture}`,
      "utf8",
    );
    const uncompressedDigest = sha256Digest(layerPayload);
    const storedLayerBytes = options.precompressedGzipLayer
      ? deterministicGzip(layerPayload)
      : layerPayload;
    const storedLayerDigest = sha256Digest(storedLayerBytes);
    const storedLayerHex = storedLayerDigest.slice("sha256:".length);
    await writeFile(path.join(blobsDir, storedLayerHex), storedLayerBytes);

    const configBytes = Buffer.from(
      JSON.stringify({
        architecture: options.architecture,
        os: "linux",
        config: {
          Labels: options.labels ?? EXPECTED_HUB_OCI_LABELS,
        },
        rootfs: {
          type: "layers",
          diff_ids: [uncompressedDigest],
        },
      }),
      "utf8",
    );
    const configDigest = sha256Digest(configBytes);
    const configHex = configDigest.slice("sha256:".length);
    await writeFile(path.join(blobsDir, configHex), configBytes);

    const manifestBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: {
          mediaType: "application/vnd.oci.image.config.v1+json",
          digest: configDigest,
          size: configBytes.byteLength,
        },
        layers: [
          {
            mediaType: options.precompressedGzipLayer
              ? "application/vnd.oci.image.layer.v1.tar+gzip"
              : "application/vnd.oci.image.layer.v1.tar",
            digest: storedLayerDigest,
            size: storedLayerBytes.byteLength,
          },
        ],
      }),
      "utf8",
    );
    const manifestDigest = sha256Digest(manifestBytes);
    const manifestHex = manifestDigest.slice("sha256:".length);
    await writeFile(path.join(blobsDir, manifestHex), manifestBytes);

    let indexManifests: unknown[] = [
      {
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        digest: manifestDigest,
        size: manifestBytes.byteLength,
        platform: {
          os: "linux",
          architecture: options.architecture,
        },
      },
    ];

    if (options.wrapInNestedIndex === true) {
      const nestedIndexBytes = Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: "application/vnd.oci.image.index.v1+json",
          manifests: indexManifests,
        }),
        "utf8",
      );
      const nestedIndexDigest = sha256Digest(nestedIndexBytes);
      await writeFile(
        path.join(blobsDir, nestedIndexDigest.slice("sha256:".length)),
        nestedIndexBytes,
      );
      indexManifests = [
        {
          mediaType: "application/vnd.oci.image.index.v1+json",
          digest: nestedIndexDigest,
          size: nestedIndexBytes.byteLength,
        },
      ];
    }

    await writeFile(
      path.join(stage, "oci-layout"),
      JSON.stringify({ imageLayoutVersion: "1.0.0" }),
      "utf8",
    );
    await writeFile(
      path.join(stage, "index.json"),
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: indexManifests,
      }),
      "utf8",
    );

    await mkdir(path.dirname(options.outputPath), { recursive: true });
    await execFileAsync("tar", [
      "--sort=name",
      "--mtime=@0",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "-cf",
      options.outputPath,
      "-C",
      stage,
      ".",
    ]);

    return {
      expectedConfigDigest: configDigest,
      ...(options.precompressedGzipLayer
        ? { expectedPrecompressedLayerDigest: storedLayerDigest }
        : {}),
    };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

void describe("Hub candidates contract and native OCI archive preparation", () => {
  void it("resolves worktree-isolated batch directories consistently across packages, symlinks, relative overrides, and honors STAR_RELEASE_BATCH_DIR", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const e2eDir = path.join(repoRoot, "packages/e2e");

    assert.equal(resolveReleaseBatchDir, resolveNpmReleaseBatchDir);

    const fromRoot = resolveReleaseBatchDir({ cwd: repoRoot, env: {} });
    const fromE2e = resolveReleaseBatchDir({ cwd: e2eDir, env: {} });
    assert.equal(fromRoot, fromE2e);
    assert.equal(
      path.basename(fromRoot),
      `star-release-batch-${computeWorktreeHash(repoRoot)}`,
    );

    const otherWorktree = resolveReleaseBatchDir({
      worktreeRoot: "/tmp/other-worktree",
      env: {},
    });
    assert.notEqual(otherWorktree, fromRoot);

    const overridden = resolveReleaseBatchDir({
      cwd: e2eDir,
      env: { STAR_RELEASE_BATCH_DIR: "/tmp/explicit-release-batch" },
    });
    assert.equal(overridden, "/tmp/explicit-release-batch");

    const relativeEnv = resolveReleaseBatchDir({
      cwd: e2eDir,
      env: { STAR_RELEASE_BATCH_DIR: "rel-batch" },
    });
    assert.equal(relativeEnv, path.join(e2eDir, "rel-batch"));

    const relativeExplicit = resolveReleaseBatchDir({
      cwd: e2eDir,
      batchDir: "explicit-rel",
      env: {},
    });
    assert.equal(relativeExplicit, path.join(e2eDir, "explicit-rel"));

    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "star-wt-symlink-"));
    try {
      const symlinkWorktree = path.join(tempRoot, "repo-link");
      await symlink(repoRoot, symlinkWorktree);
      assert.equal(
        resolveReleaseBatchDir({ cwd: symlinkWorktree, env: {} }),
        fromRoot,
      );
      assert.equal(
        resolveNpmReleaseBatchDir({ cwd: symlinkWorktree, env: {} }),
        fromRoot,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("maps supported Linux Docker daemon platforms and rejects unsupported platforms", () => {
    assert.equal(parseDockerInfoPlatform("linux/x86_64\n"), "linux/amd64");
    assert.equal(parseDockerInfoPlatform("linux/amd64"), "linux/amd64");
    assert.equal(parseDockerInfoPlatform("linux/aarch64"), "linux/arm64");
    assert.equal(parseDockerInfoPlatform("linux/arm64"), "linux/arm64");
    assert.deepStrictEqual(platformToExpectedArch("linux/amd64"), {
      os: "linux",
      architecture: "amd64",
      expectedNodeArch: "x64",
    });
    assert.deepStrictEqual(platformToExpectedArch("linux/arm64"), {
      os: "linux",
      architecture: "arm64",
      expectedNodeArch: "arm64",
    });

    assert.throws(
      () => parseDockerInfoPlatform("windows/amd64"),
      (err: unknown) => err instanceof HubCandidatesError,
    );
    assert.throws(
      () => parseDockerInfoPlatform("linux/s390x"),
      (err: unknown) => err instanceof HubCandidatesError,
    );

    const previousVerifyPlatforms = process.env.STAR_VERIFY_PLATFORMS;
    process.env.STAR_VERIFY_PLATFORMS = "dual";
    try {
      assert.equal(resolveVerifyPlatformMode(), "dual");
      assert.equal(resolveVerifyPlatformMode(undefined), "native");
      assert.equal(resolveVerifyPlatformMode(""), "native");
      assert.equal(resolveVerifyPlatformMode("native"), "native");
      assert.equal(resolveVerifyPlatformMode("dual"), "dual");
      assert.throws(
        () => resolveVerifyPlatformMode("arm64-only"),
        (err: unknown) =>
          err instanceof HubCandidatesError &&
          err.code === "HUB_CANDIDATE_MODE_MISMATCH",
      );
    } finally {
      if (previousVerifyPlatforms === undefined) {
        delete process.env.STAR_VERIFY_PLATFORMS;
      } else {
        process.env.STAR_VERIFY_PLATFORMS = previousVerifyPlatforms;
      }
    }
  });

  void it("normalizes raw uncompressed and precompressed OCI archives into deterministic dual-compatible .oci.tar files", async () => {
    const tempDir = await mkdtemp(
      path.join(os.tmpdir(), "star-oci-norm-test-"),
    );
    try {
      const rawUncompressedTar = path.join(tempDir, "raw-uncompressed.tar");
      const synth = await buildSyntheticRawOciTar({
        outputPath: rawUncompressedTar,
        architecture: "amd64",
        precompressedGzipLayer: false,
      });

      const outA = path.join(tempDir, "out-a.oci.tar");
      const outB = path.join(tempDir, "out-b.oci.tar");
      const localTag = "star-hub-candidate:1234567890abcdef-amd64";

      const resA = await normalizeOciArchive({
        rawTarPath: rawUncompressedTar,
        outputArchivePath: outA,
        platform: "linux/amd64",
        localTag,
        expectedOciLabels: EXPECTED_HUB_OCI_LABELS,
      });
      const resB = await normalizeOciArchive({
        rawTarPath: rawUncompressedTar,
        outputArchivePath: outB,
        platform: "linux/amd64",
        localTag,
        expectedOciLabels: EXPECTED_HUB_OCI_LABELS,
      });

      assert.equal(resA.imageId, synth.expectedConfigDigest);
      assert.notEqual(resA.platformManifestDigest, resA.imageId);
      assert.equal(resA.archiveSha256, resB.archiveSha256);
      assert.equal(resA.archiveByteLength, resB.archiveByteLength);
      assert.equal(
        Buffer.compare(await readFile(outA), await readFile(outB)),
        0,
      );

      const inspected = await inspectOciArchive({ archivePath: outA });
      assert.equal(inspected.ociLayoutVersion, "1.0.0");
      assert.equal(inspected.indexPlatform, "linux/amd64");
      assert.equal(inspected.indexRefName, localTag);
      assert.equal(
        inspected.indexContainerdImageName,
        `docker.io/library/${localTag}`,
      );
      assert.equal(inspected.imageId, synth.expectedConfigDigest);
      assert.equal(
        inspected.platformManifestDigest,
        resA.platformManifestDigest,
      );
      assert.deepStrictEqual(inspected.dockerManifestRepoTags, [localTag]);
      assert.equal(inspected.layers.length, 1);
      assert.equal(
        inspected.layers[0]?.mediaType,
        "application/vnd.oci.image.layer.v1.tar+gzip",
      );
      assert.equal(inspected.layers[0]?.isGzip, true);

      const { stdout: extractedIndexRaw } = await execFileAsync("tar", [
        "-xOf",
        outA,
        "index.json",
      ]);
      const extractedIndex: unknown = JSON.parse(extractedIndexRaw);
      assert.ok(
        typeof extractedIndex === "object" &&
          extractedIndex !== null &&
          "manifests" in extractedIndex &&
          Array.isArray(extractedIndex.manifests),
      );
      const firstDescriptor: unknown = extractedIndex.manifests[0];
      assert.ok(
        typeof firstDescriptor === "object" && firstDescriptor !== null,
      );
      assert.equal(
        "digest" in firstDescriptor ? firstDescriptor.digest : undefined,
        resA.platformManifestDigest,
      );
      assert.deepStrictEqual(
        "annotations" in firstDescriptor
          ? firstDescriptor.annotations
          : undefined,
        {
          "io.containerd.image.name": `docker.io/library/${localTag}`,
          "org.opencontainers.image.ref.name": localTag,
        },
      );

      assert.equal(
        toContainerdImageName("star-hub-candidate:8f40df4e6c03d4df-amd64"),
        "docker.io/library/star-hub-candidate:8f40df4e6c03d4df-amd64",
      );
      assert.equal(
        toContainerdImageName("boringparts/star-hub:0.1.0"),
        "docker.io/boringparts/star-hub:0.1.0",
      );
      assert.equal(
        toContainerdImageName("ghcr.io/boringparts/star-hub:0.1.0"),
        "ghcr.io/boringparts/star-hub:0.1.0",
      );
      assert.equal(
        toContainerdImageName("localhost:5000/star-hub:dev"),
        "localhost:5000/star-hub:dev",
      );
      assert.equal(
        toContainerdImageName("localhost/star-hub:dev"),
        "localhost/star-hub:dev",
      );

      const { stdout: archiveMembersRaw } = await execFileAsync("tar", [
        "-tf",
        outA,
      ]);
      const archiveMembers = archiveMembersRaw
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      assert.equal(
        archiveMembers.some((member) => member.startsWith("./")),
        false,
        `Archive members must not carry leading './': ${archiveMembers.join(", ")}`,
      );
      for (const requiredTopLevel of [
        "oci-layout",
        "index.json",
        "manifest.json",
      ]) {
        assert.ok(
          archiveMembers.includes(requiredTopLevel),
          `Expected '${requiredTopLevel}' in .oci.tar members`,
        );
      }
      assert.ok(
        archiveMembers.some((member) => member.startsWith("blobs/sha256/")),
        "Expected blobs/sha256/* members without leading './'",
      );

      // Verify precompressed nested OCI layout preserves layer digests verbatim.
      const rawCompressedTar = path.join(tempDir, "raw-compressed.tar");
      const synthGz = await buildSyntheticRawOciTar({
        outputPath: rawCompressedTar,
        architecture: "arm64",
        precompressedGzipLayer: true,
        wrapInNestedIndex: true,
      });
      const outArm = path.join(tempDir, "out-arm64.oci.tar");
      const resArm = await normalizeOciArchive({
        rawTarPath: rawCompressedTar,
        outputArchivePath: outArm,
        platform: "linux/arm64",
        localTag: "star-hub-candidate:1234567890abcdef-arm64",
        expectedOciLabels: EXPECTED_HUB_OCI_LABELS,
      });
      assert.equal(resArm.imageId, synthGz.expectedConfigDigest);
      assert.deepStrictEqual(resArm.layerDigests, [
        synthGz.expectedPrecompressedLayerDigest,
      ]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  void it("readVerifiedHubCandidates detects missing files, invalid digests, version mismatches, and tampered archives", async () => {
    const tempDir = await mkdtemp(
      path.join(os.tmpdir(), "star-hub-verify-test-"),
    );
    try {
      await assert.rejects(
        () => readVerifiedHubCandidates(tempDir),
        (err: unknown) =>
          err instanceof HubCandidatesError &&
          err.code === "HUB_CANDIDATES_MISSING",
      );

      const composePath = path.join(tempDir, HUB_COMPOSE_RELATIVE_PATH);
      await mkdir(path.dirname(composePath), { recursive: true });
      const composeBytes = Buffer.from("services:\n  hub:\n    image: x\n");
      await writeFile(composePath, composeBytes);

      const archiveRel = "oci/star-hub-linux-amd64.oci.tar";
      const archivePath = path.join(tempDir, archiveRel);
      const synth = await buildSyntheticRawOciTar({
        outputPath: path.join(tempDir, "raw.tar"),
        architecture: "amd64",
        precompressedGzipLayer: false,
      });
      const norm = await normalizeOciArchive({
        rawTarPath: path.join(tempDir, "raw.tar"),
        outputArchivePath: archivePath,
        platform: "linux/amd64",
        localTag: "star-hub-candidate:1111222233334444-amd64",
      });

      const validManifest: HubCandidatesManifest = {
        schemaVersion: 1,
        createdAt: new Date().toISOString(),
        gitCommitSha: "a".repeat(40),
        platformMode: "native",
        productVersion: "0.1.0",
        servicePackageName: HUB_SERVICE_PACKAGE_NAME,
        imageRepository: HUB_IMAGE_REPOSITORY,
        compose: {
          relativePath: HUB_COMPOSE_RELATIVE_PATH,
          sha256: sha256Digest(composeBytes),
        },
        platforms: [
          {
            platform: "linux/amd64",
            os: "linux",
            architecture: "amd64",
            expectedNodeArch: "x64",
            relativeArchivePath: archiveRel,
            archiveByteLength: norm.archiveByteLength,
            archiveSha256: norm.archiveSha256,
            localTag: norm.localTag,
            imageId: norm.imageId,
            platformManifestDigest: norm.platformManifestDigest,
            platformManifestByteLength: norm.platformManifestByteLength,
          },
        ],
      };

      const manifestPath = path.join(tempDir, HUB_CANDIDATES_MANIFEST_FILENAME);
      await writeJsonAtomic(manifestPath, validManifest);

      const verified = await readVerifiedHubCandidates(tempDir, {
        expectedVersion: "0.1.0",
        expectedPlatformMode: "native",
      });
      assert.equal(verified.productVersion, "0.1.0");
      assert.equal(verified.platforms[0]?.imageId, synth.expectedConfigDigest);

      await assert.rejects(
        () =>
          readVerifiedHubCandidates(tempDir, {
            expectedVersion: "0.2.0",
          }),
        (err: unknown) =>
          err instanceof HubCandidatesError &&
          err.code === "HUB_CANDIDATE_VERSION_MISMATCH",
      );

      // Reject equal imageId and platformManifestDigest or bad digest format.
      await writeJsonAtomic(manifestPath, {
        ...validManifest,
        platforms: [
          {
            ...validManifest.platforms[0]!,
            platformManifestDigest: validManifest.platforms[0]!.imageId,
          },
        ],
      });
      await assert.rejects(
        () => readVerifiedHubCandidates(tempDir),
        (err: unknown) =>
          err instanceof HubCandidatesError &&
          err.code === "HUB_CANDIDATES_INVALID",
      );

      // Restore valid manifest, then tamper with compose.yaml.
      await writeJsonAtomic(manifestPath, validManifest);
      await writeFile(composePath, "services:\n  hub:\n    image: tampered\n");
      await assert.rejects(
        () => readVerifiedHubCandidates(tempDir),
        (err: unknown) =>
          err instanceof HubCandidatesError &&
          err.code === "HUB_COMPOSE_INTEGRITY_MISMATCH",
      );

      // Restore compose.yaml, then tamper with a single byte of .oci.tar.
      await writeFile(composePath, composeBytes);
      const archiveBytes = Buffer.from(await readFile(archivePath));
      archiveBytes[archiveBytes.byteLength - 1] =
        (archiveBytes[archiveBytes.byteLength - 1]! + 1) % 256;
      await writeFile(archivePath, archiveBytes);
      await assert.rejects(
        () => readVerifiedHubCandidates(tempDir),
        (err: unknown) =>
          err instanceof HubCandidatesError &&
          err.code === "HUB_ARCHIVE_INTEGRITY_MISMATCH",
      );

      // Remove .oci.tar -> HUB_ARCHIVE_MISSING.
      await rm(archivePath);
      await assert.rejects(
        () => readVerifiedHubCandidates(tempDir),
        (err: unknown) =>
          err instanceof HubCandidatesError &&
          err.code === "HUB_ARCHIVE_MISSING",
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  void it("prepareHubCandidates probes native Docker without host mutation and fails on dual mode or inspect mismatches", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "star-prep-test-"));
    try {
      const workspaceDir = path.join(tempDir, "repo");
      const batchDir = path.join(tempDir, "batch");
      await mkdir(path.join(workspaceDir, "apps/api"), { recursive: true });
      await writeFile(
        path.join(workspaceDir, "apps/api/package.json"),
        JSON.stringify({ name: "@star/api", version: "0.1.0", private: true }),
      );
      await writeFile(
        path.join(workspaceDir, "compose.yaml"),
        "services:\n  hub:\n    image: ${STAR_HUB_IMAGE:-ghcr.io/boringparts/star-hub:latest}\n",
      );
      await writeFile(path.join(workspaceDir, "Dockerfile"), "FROM scratch\n");

      const rawArchiveSource = path.join(tempDir, "fixture-raw.tar");
      const synth = await buildSyntheticRawOciTar({
        outputPath: rawArchiveSource,
        architecture: "amd64",
        precompressedGzipLayer: false,
      });

      // Dual mode must fail preflight explicitly when Buildx lacks arm64 instead of downgrading to native.
      await assert.rejects(
        () =>
          prepareHubCandidates({
            workspaceRoot: workspaceDir,
            batchDir,
            verifyPlatforms: "dual",
            env: {},
            runCommand: async (command, args) => {
              if (
                command === "docker" &&
                args[0] === "buildx" &&
                args[1] === "inspect"
              ) {
                return {
                  exitCode: 0,
                  stdout:
                    "Name: default\nDriver: docker\nStatus: running\nPlatforms: linux/amd64, linux/386\n",
                  stderr: "",
                };
              }
              throw new Error(
                `Unexpected command: ${command} ${args.join(" ")}`,
              );
            },
          }),
        /DUAL_PLATFORM_BUILDER_UNAVAILABLE.*linux\/arm64/u,
      );

      const recordedCommands: string[] = [];
      let inspectOverride: string | undefined;

      const controlledRunner: CommandRunner = async (
        command,
        args,
        options,
      ) => {
        recordedCommands.push(`${command} ${args.join(" ")}`);
        if (command === "git" && args[0] === "rev-parse") {
          return { exitCode: 0, stdout: `${"b".repeat(40)}\n`, stderr: "" };
        }
        if (command === "docker" && args[0] === "info") {
          return { exitCode: 0, stdout: "linux/x86_64\n", stderr: "" };
        }
        if (
          command === "docker" &&
          args[0] === "buildx" &&
          args[1] === "inspect"
        ) {
          return {
            exitCode: 0,
            stdout: "Name: default\nDriver: docker\nStatus: running\n",
            stderr: "",
          };
        }
        if (
          command === "docker" &&
          args[0] === "buildx" &&
          args[1] === "build"
        ) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (command === "docker" && args[0] === "save") {
          const outIndex = args.indexOf("-o");
          const targetTar = args[outIndex + 1]!;
          await writeFile(targetTar, await readFile(rawArchiveSource));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (command === "docker" && args[0] === "load") {
          return { exitCode: 0, stdout: "Loaded image\n", stderr: "" };
        }
        if (
          command === "docker" &&
          args[0] === "image" &&
          args[1] === "inspect"
        ) {
          return {
            exitCode: 0,
            stdout:
              inspectOverride ??
              `${synth.expectedConfigDigest}|linux/amd64|https://github.com/boringparts/star|MIT\n`,
            stderr: "",
          };
        }
        if (command === "tar") {
          const { stdout, stderr } = await execFileAsync(command, [...args], {
            cwd: options?.cwd,
          });
          return { exitCode: 0, stdout, stderr };
        }
        throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
      };

      const verified = await prepareHubCandidates({
        workspaceRoot: workspaceDir,
        batchDir,
        env: {},
        runCommand: controlledRunner,
      });

      assert.equal(verified.productVersion, "0.1.0");
      assert.equal(verified.platformMode, "native");
      assert.equal(verified.platforms.length, 1);
      assert.equal(verified.platforms[0]?.imageId, synth.expectedConfigDigest);
      assert.equal(
        recordedCommands.some(
          (cmd) =>
            cmd.includes("buildx create") ||
            cmd.includes("binfmt") ||
            cmd.includes("image rm"),
        ),
        false,
        `prepareHubCandidates must never mutate host buildx/binfmt or remove images: ${recordedCommands.join("\n")}`,
      );

      // Negative: docker image inspect reports drifted Id after docker load.
      inspectOverride = `sha256:${"f".repeat(64)}|linux/amd64|https://github.com/boringparts/star|MIT\n`;
      await assert.rejects(
        () =>
          prepareHubCandidates({
            workspaceRoot: workspaceDir,
            batchDir,
            env: {},
            runCommand: controlledRunner,
          }),
        /Loaded Docker image ID mismatch/u,
      );

      // Negative: docker image inspect reports wrong platform after docker load.
      inspectOverride = `${synth.expectedConfigDigest}|linux/arm64|https://github.com/boringparts/star|MIT\n`;
      await assert.rejects(
        () =>
          prepareHubCandidates({
            workspaceRoot: workspaceDir,
            batchDir,
            env: {},
            runCommand: controlledRunner,
          }),
        /Loaded Docker image platform mismatch/u,
      );

      // Positive (Docker 29 containerd): docker load prints Loaded image ID -> defensive docker tag,
      // and docker image inspect returns platformManifestDigest (plus '/' fallback platform).
      const containerdCommands: string[] = [];
      let loadedArchiveManifestDigest = "";
      const containerdBatchDir = path.join(tempDir, "batch-containerd");
      const containerdCandidate = await buildAndLoadNativeHubArchive({
        workspaceRoot: workspaceDir,
        platform: "linux/amd64",
        localTag: "star-hub-candidate:8f40df4e6c03d4df-amd64",
        batchDir: containerdBatchDir,
        relativeArchivePath: "oci/star-hub-linux-amd64.oci.tar",
        expectedOciLabels: EXPECTED_HUB_OCI_LABELS,
        runCommand: async (command, args, options) => {
          containerdCommands.push(`${command} ${args.join(" ")}`);
          if (
            command === "docker" &&
            args[0] === "buildx" &&
            args[1] === "inspect"
          ) {
            return {
              exitCode: 0,
              stdout:
                "Name: containerd-builder\nDriver: docker-container\nStatus: running\n",
              stderr: "",
            };
          }
          if (
            command === "docker" &&
            args[0] === "buildx" &&
            args[1] === "build"
          ) {
            const outputIdx = args.indexOf("--output");
            const destTar = (args[outputIdx + 1] ?? "").replace(
              /^type=oci,dest=/u,
              "",
            );
            await writeFile(destTar, await readFile(rawArchiveSource));
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (command === "docker" && args[0] === "load") {
            const archivePath = args[args.indexOf("-i") + 1]!;
            const inspected = await inspectOciArchive({ archivePath });
            loadedArchiveManifestDigest = inspected.platformManifestDigest;
            return {
              exitCode: 0,
              stdout: `Loaded image ID: ${loadedArchiveManifestDigest}\n`,
              stderr: "",
            };
          }
          if (command === "docker" && args[0] === "tag") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (
            command === "docker" &&
            args[0] === "image" &&
            args[1] === "inspect"
          ) {
            return {
              exitCode: 0,
              stdout: `${loadedArchiveManifestDigest}|/|https://github.com/boringparts/star|MIT\n`,
              stderr: "",
            };
          }
          if (command === "tar") {
            const { stdout, stderr } = await execFileAsync(command, [...args], {
              cwd: options?.cwd,
            });
            return { exitCode: 0, stdout, stderr };
          }
          throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
        },
      });
      assert.equal(containerdCandidate.imageId, synth.expectedConfigDigest);
      assert.equal(
        containerdCandidate.platformManifestDigest,
        loadedArchiveManifestDigest,
      );
      assert.ok(
        containerdCommands.includes(
          `docker tag ${loadedArchiveManifestDigest} star-hub-candidate:8f40df4e6c03d4df-amd64`,
        ),
        `Expected defensive docker tag on Loaded image ID output, got:\n${containerdCommands.join("\n")}`,
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
