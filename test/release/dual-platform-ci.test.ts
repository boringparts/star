import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";
import {
  buildMultiArchOciIndex,
  HUB_CANDIDATES_MANIFEST_FILENAME,
  HUB_COMPOSE_RELATIVE_PATH,
  HUB_IMAGE_REPOSITORY,
  HUB_SERVICE_PACKAGE_NAME,
  HubCandidatesError,
  readVerifiedHubCandidates,
  resolveWorktreeRoot,
  sha256Digest,
  writeJsonAtomic,
  type HubCandidatesManifest,
  type HubPlatformCandidate,
} from "@star/tooling-config/hub-candidates";

import {
  deterministicGzip,
  inspectOciArchive,
  type CommandRunner,
} from "../../scripts/release/oci-archive.ts";
import {
  EXPECTED_HUB_OCI_LABELS,
  prepareHubCandidates,
} from "../../scripts/release/prepare-hub-images.ts";
import {
  SetupVerificationError,
  setupVerificationEnv,
} from "../../scripts/setup-verification-env.ts";

const execFileAsync = promisify(execFile);

function makeErrnoError(message: string, code: string): Error {
  const err: Error & { code?: string } = new Error(message);
  err.code = code;
  return err;
}

function makeSetupRunner(overrides?: {
  readonly codexStdout?: string;
  readonly opencodeStdout?: string;
  readonly mcodeMissing?: boolean;
  readonly buildxStdout?: string;
}): CommandRunner {
  return async (command, args) => {
    if (command === "codex" && args[0] === "--version") {
      return {
        exitCode: 0,
        stdout:
          overrides?.codexStdout ??
          `codex-cli ${pinnedHarnessVersions.codex.version}\n`,
        stderr: "",
      };
    }
    if (command === "opencode" && args[0] === "--version") {
      return {
        exitCode: 0,
        stdout:
          overrides?.opencodeStdout ??
          `opencode v${pinnedHarnessVersions.opencode.version}\n`,
        stderr: "",
      };
    }
    if (command === "mcode" && args[0] === "--version") {
      if (overrides?.mcodeMissing) {
        throw makeErrnoError("spawn mcode ENOENT", "ENOENT");
      }
      return {
        exitCode: 0,
        stdout: `${pinnedHarnessVersions.mcode.version}\n`,
        stderr: "",
      };
    }
    if (command === "agy" && args[0] === "--version") {
      return {
        exitCode: 0,
        stdout: `${pinnedHarnessVersions.agy.version}\n`,
        stderr: "",
      };
    }
    if (command === "docker" && args[0] === "--version") {
      return { exitCode: 0, stdout: "Docker version 29.10.1\n", stderr: "" };
    }
    if (
      command === "docker" &&
      args[0] === "compose" &&
      args[1] === "version"
    ) {
      return {
        exitCode: 0,
        stdout: "Docker Compose version v5.8.1\n",
        stderr: "",
      };
    }
    if (command === "docker" && args[0] === "info") {
      return { exitCode: 0, stdout: "linux/x86_64\n", stderr: "" };
    }
    if (command === "docker" && args[0] === "buildx" && args[1] === "inspect") {
      return {
        exitCode: 0,
        stdout:
          overrides?.buildxStdout ??
          "Name: star-ci-builder\nDriver: docker-container\nStatus: running\nPlatforms: linux/amd64, linux/arm64\n",
        stderr: "",
      };
    }
    throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
  };
}

async function buildSyntheticOciTar(options: {
  readonly outputPath: string;
  readonly architecture: "amd64" | "arm64";
  readonly customLayerTag?: string;
}): Promise<{
  readonly configDigest: string;
}> {
  const stage = await mkdtemp(path.join(os.tmpdir(), "star-dual-oci-"));
  try {
    const blobsDir = path.join(stage, "blobs", "sha256");
    await mkdir(blobsDir, { recursive: true });

    const layerPayload = Buffer.from(
      `hub-layer-${options.architecture}-${options.customLayerTag ?? "default"}`,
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
        architecture: options.architecture,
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
        mediaType: "application/vnd.oci.image.manifest.v1+json",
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
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: [
          {
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            digest: manifestDigest,
            size: manifestBytes.byteLength,
            platform: {
              os: "linux",
              architecture: options.architecture,
            },
          },
        ],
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
      "oci-layout",
      "index.json",
      "manifest.json",
      "blobs",
    ]).catch(async () => {
      // Raw OCI tar from buildx --output type=oci does not require manifest.json.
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
        "oci-layout",
        "index.json",
        "blobs",
      ]);
    });

    return { configDigest };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

void describe("Dual-platform CI verification environment and Hub candidates", () => {
  void it("setupVerificationEnv skips installation when all 4 pinned harnesses match and verifies Docker + dual Buildx/QEMU binfmt", async () => {
    const commands: string[] = [];
    const runner: CommandRunner = async (command, args) => {
      commands.push(`${command} ${args.join(" ")}`);
      if (command === "codex" && args[0] === "--version") {
        return {
          exitCode: 0,
          stdout: `codex-cli ${pinnedHarnessVersions.codex.version}\n`,
          stderr: "",
        };
      }
      if (command === "opencode" && args[0] === "--version") {
        return {
          exitCode: 0,
          stdout: `opencode v${pinnedHarnessVersions.opencode.version}\n`,
          stderr: "",
        };
      }
      if (command === "mcode" && args[0] === "--version") {
        return {
          exitCode: 0,
          stdout: `${pinnedHarnessVersions.mcode.version}\n`,
          stderr: "",
        };
      }
      if (command === "agy" && args[0] === "--version") {
        return {
          exitCode: 0,
          stdout: `${pinnedHarnessVersions.agy.version}\n`,
          stderr: "",
        };
      }
      if (command === "docker" && args[0] === "--version") {
        return { exitCode: 0, stdout: "Docker version 29.10.1\n", stderr: "" };
      }
      if (
        command === "docker" &&
        args[0] === "compose" &&
        args[1] === "version"
      ) {
        return {
          exitCode: 0,
          stdout: "Docker Compose version v5.8.1\n",
          stderr: "",
        };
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
          stdout:
            "Name: star-ci-builder\nDriver: docker-container\nNodes:\nName: star-ci-builder0\nStatus: running\nPlatforms: linux/amd64, linux/amd64/v2, linux/arm64\n",
          stderr: "",
        };
      }
      throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
    };

    let downloadCalls = 0;
    const result = await setupVerificationEnv({
      verifyPlatforms: "dual",
      env: { PATH: "/usr/local/bin:/usr/bin" },
      runCommand: runner,
      downloadBytes: async () => {
        downloadCalls += 1;
        return new Uint8Array();
      },
      readTextFile: async (filePath) => {
        assert.equal(filePath, "/proc/sys/fs/binfmt_misc/qemu-aarch64");
        return "enabled\ninterpreter /usr/bin/qemu-aarch64\nflags: POCF\n";
      },
    });

    assert.equal(result.platformMode, "dual");
    assert.equal(result.hostPlatform, "linux/amd64");
    assert.equal(downloadCalls, 0);
    assert.equal(
      commands.some((cmd) => cmd.startsWith("npm install")),
      false,
    );
    assert.equal(result.harnesses.codex.skippedInstall, true);
    assert.equal(result.harnesses.opencode.skippedInstall, true);
    assert.equal(result.harnesses.mcode.skippedInstall, true);
    assert.equal(result.harnesses.agy.skippedInstall, true);
    assert.equal(result.dualPlatform?.buildxDriver, "docker-container");
    assert.equal(result.dualPlatform?.foreignPlatform, "linux/arm64");
  });

  void it("setupVerificationEnv installs missing harnesses into NPM_CONFIG_PREFIX and rejects checksum mismatch, missing/mismatched harnesses, missing arm64 builder, and missing QEMU binfmt", async () => {
    const tempDir = await mkdtemp(
      path.join(os.tmpdir(), "star-setup-env-test-"),
    );
    try {
      const npmPrefix = path.join(tempDir, "npm-global");
      const binDir = path.join(npmPrefix, "bin");
      await mkdir(binDir, { recursive: true });

      const fakeTarPayloadDir = path.join(tempDir, "agy-payload");
      await mkdir(fakeTarPayloadDir, { recursive: true });
      const agyBinaryPath = path.join(
        fakeTarPayloadDir,
        pinnedHarnessVersions.agy.archiveBinaryName,
      );
      await writeFile(
        agyBinaryPath,
        `#!/bin/sh\necho "${pinnedHarnessVersions.agy.version}"\n`,
        "utf8",
      );
      await chmod(agyBinaryPath, 0o755);
      const fakeAgyTarGz = path.join(tempDir, "agy.tar.gz");
      await execFileAsync("tar", [
        "-czf",
        fakeAgyTarGz,
        "-C",
        fakeTarPayloadDir,
        pinnedHarnessVersions.agy.archiveBinaryName,
      ]);
      const fakeAgyBytes = await readFile(fakeAgyTarGz);
      const fakeAgySha512 = createHash("sha512")
        .update(fakeAgyBytes)
        .digest("hex");

      // Tampered agy archive must fail with HARNESS_CHECKSUM_MISMATCH before extracting.
      await assert.rejects(
        () =>
          setupVerificationEnv({
            verifyPlatforms: "native",
            npmPrefix,
            env: { PATH: "/usr/bin" },
            downloadBytes: async () => fakeAgyBytes,
            runCommand: async (command, args) => {
              if (command === "npm") {
                return { exitCode: 0, stdout: "", stderr: "" };
              }
              if (args[0] === "--version") {
                if (command === "codex") {
                  return {
                    exitCode: 0,
                    stdout: `codex-cli ${pinnedHarnessVersions.codex.version}\n`,
                    stderr: "",
                  };
                }
                if (command === "opencode") {
                  return {
                    exitCode: 0,
                    stdout: `opencode v${pinnedHarnessVersions.opencode.version}\n`,
                    stderr: "",
                  };
                }
                if (command === "mcode") {
                  return {
                    exitCode: 0,
                    stdout: `${pinnedHarnessVersions.mcode.version}\n`,
                    stderr: "",
                  };
                }
                return { exitCode: 127, stdout: "", stderr: "not found" };
              }
              throw new Error(`Unexpected command: ${command}`);
            },
          }),
        (err: unknown) =>
          err instanceof SetupVerificationError &&
          err.code === "HARNESS_CHECKSUM_MISMATCH" &&
          fakeAgySha512 !== pinnedHarnessVersions.agy.linuxAmd64Sha512,
      );

      // Missing npm harnesses are installed into NPM_CONFIG_PREFIX and then verified.
      let npmInstalledPackages: readonly string[] = [];
      let installEnvPath = "";
      let installPrefixSeen = "";
      let npmInstalled = false;
      const installedResult = await setupVerificationEnv({
        verifyPlatforms: "native",
        npmPrefix,
        env: { PATH: "/usr/bin" },
        runCommand: async (command, args, opts) => {
          if (command === "npm" && args[0] === "install") {
            npmInstalled = true;
            npmInstalledPackages = args.slice(3);
            installEnvPath = opts?.env?.PATH ?? "";
            installPrefixSeen = opts?.env?.NPM_CONFIG_PREFIX ?? "";
            return { exitCode: 0, stdout: "added 3 packages\n", stderr: "" };
          }
          if (command === "agy" && args[0] === "--version") {
            return {
              exitCode: 0,
              stdout: `${pinnedHarnessVersions.agy.version}\n`,
              stderr: "",
            };
          }
          if (args[0] === "--version" && !npmInstalled) {
            return { exitCode: 127, stdout: "", stderr: "not found" };
          }
          return await makeSetupRunner()(command, args, opts);
        },
      });
      assert.equal(npmInstalled, true);
      assert.equal(installPrefixSeen, npmPrefix);
      const expectedNodeDir = path.dirname(
        await realpath(process.execPath).catch(() =>
          path.resolve(process.execPath),
        ),
      );
      const installPathEntries = installEnvPath.split(path.delimiter);
      assert.equal(installPathEntries[0], expectedNodeDir);
      assert.equal(installPathEntries.includes(binDir), true);
      assert.deepStrictEqual(npmInstalledPackages, [
        `${pinnedHarnessVersions.codex.npmPackage}@${pinnedHarnessVersions.codex.version}`,
        `${pinnedHarnessVersions.opencode.npmPackage}@${pinnedHarnessVersions.opencode.version}`,
        `${pinnedHarnessVersions.mcode.npmPackage}@${pinnedHarnessVersions.mcode.version}`,
      ]);
      assert.equal(installedResult.harnesses.codex.skippedInstall, false);
      assert.equal(installedResult.harnesses.opencode.skippedInstall, false);
      assert.equal(installedResult.harnesses.mcode.skippedInstall, false);
      assert.equal(installedResult.harnesses.agy.skippedInstall, true);

      // Missing harness in verify-only mode fails explicitly with HARNESS_MISSING.
      await assert.rejects(
        () =>
          setupVerificationEnv({
            installMissing: false,
            verifyPlatforms: "native",
            runCommand: makeSetupRunner({ mcodeMissing: true }),
          }),
        (err: unknown) =>
          err instanceof SetupVerificationError &&
          err.code === "HARNESS_MISSING" &&
          err.message.includes("mcode"),
      );

      // Version mismatches fail explicitly with HARNESS_VERSION_MISMATCH.
      await assert.rejects(
        () =>
          setupVerificationEnv({
            installMissing: false,
            verifyPlatforms: "native",
            runCommand: makeSetupRunner({ codexStdout: "codex-cli 0.176.0\n" }),
          }),
        (err: unknown) =>
          err instanceof SetupVerificationError &&
          err.code === "HARNESS_VERSION_MISMATCH" &&
          err.message.includes("codex") &&
          err.message.includes("0.176.0"),
      );
      await assert.rejects(
        () =>
          setupVerificationEnv({
            installMissing: false,
            verifyPlatforms: "native",
            runCommand: makeSetupRunner({
              opencodeStdout: "opencode v2.4.4\n",
            }),
          }),
        (err: unknown) =>
          err instanceof SetupVerificationError &&
          err.code === "HARNESS_VERSION_MISMATCH" &&
          err.message.includes("opencode") &&
          err.message.includes("2.4.4"),
      );

      // Dual mode missing arm64 platform in Buildx builder fails with DUAL_PLATFORM_BUILDER_UNAVAILABLE.
      await assert.rejects(
        () =>
          setupVerificationEnv({
            installMissing: false,
            verifyPlatforms: "dual",
            runCommand: makeSetupRunner({
              buildxStdout:
                "Name: default\nDriver: docker\nStatus: running\nPlatforms: linux/amd64, linux/386\n",
            }),
            readTextFile: async () => "enabled\n",
          }),
        (err: unknown) =>
          err instanceof SetupVerificationError &&
          err.code === "DUAL_PLATFORM_BUILDER_UNAVAILABLE" &&
          err.message.includes("linux/arm64"),
      );

      // Dual mode missing or disabled QEMU binfmt_misc fails with PLATFORM_RUNTIME_UNAVAILABLE.
      await assert.rejects(
        () =>
          setupVerificationEnv({
            installMissing: false,
            verifyPlatforms: "dual",
            runCommand: makeSetupRunner(),
            readTextFile: async () => {
              throw makeErrnoError("ENOENT", "ENOENT");
            },
          }),
        (err: unknown) =>
          err instanceof SetupVerificationError &&
          err.code === "PLATFORM_RUNTIME_UNAVAILABLE" &&
          err.message.includes("linux/arm64"),
      );

      await assert.rejects(
        () =>
          setupVerificationEnv({
            installMissing: false,
            verifyPlatforms: "dual",
            runCommand: makeSetupRunner(),
            readTextFile: async () =>
              "disabled\ninterpreter /usr/bin/qemu-aarch64\n",
          }),
        (err: unknown) =>
          err instanceof SetupVerificationError &&
          err.code === "PLATFORM_RUNTIME_UNAVAILABLE" &&
          err.message.includes("linux/arm64"),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  void it("setupVerificationEnv prepends nodeExecPath dir for npm install -g and wraps installed mcode symlink to pin its Node ABI", async () => {
    const tempDir = await mkdtemp(
      path.join(os.tmpdir(), "star-mcode-abi-wrap-"),
    );
    try {
      const poisonNodeDir = path.join(tempDir, "node-24-poison");
      const pinnedNodeDir = path.join(tempDir, "node-26 pinned");
      const npmPrefix = path.join(tempDir, "npm-global");
      const npmBinDir = path.join(npmPrefix, "bin");
      const mcodeEntryDir = path.join(
        npmPrefix,
        "lib/node_modules/@minimax-ai/code/bin",
      );
      await mkdir(poisonNodeDir, { recursive: true });
      await mkdir(pinnedNodeDir, { recursive: true });
      await mkdir(npmBinDir, { recursive: true });
      await mkdir(mcodeEntryDir, { recursive: true });

      const poisonNodePath = path.join(poisonNodeDir, "node");
      await writeFile(
        poisonNodePath,
        "#!/bin/sh\necho 'WRONG NODE ABI' >&2\nexit 99\n",
        "utf8",
      );
      await chmod(poisonNodePath, 0o755);

      const pinnedNodePath = path.join(pinnedNodeDir, "node");
      await writeFile(
        pinnedNodePath,
        `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$@"\n`,
        "utf8",
      );
      await chmod(pinnedNodePath, 0o755);

      const mcodeEntryPath = path.join(mcodeEntryDir, "mcode.js");
      await writeFile(
        mcodeEntryPath,
        `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(pinnedHarnessVersions.mcode.version)} + "\\n");\n`,
        "utf8",
      );
      await chmod(mcodeEntryPath, 0o755);

      const mcodeBinPath = path.join(npmBinDir, "mcode");
      const realMcodeEntryPath = await realpath(mcodeEntryPath);
      const resolvedNpmPrefix = await realpath(npmPrefix);

      let installEnvPath = "";
      let mcodeInstalled = false;
      const result = await setupVerificationEnv({
        verifyPlatforms: "native",
        npmPrefix: resolvedNpmPrefix,
        nodeExecPath: pinnedNodePath,
        // Put poisonNodeDir first and pinnedNodeDir later to prove pinnedNodeDir is forced to index 0.
        env: {
          PATH: [poisonNodeDir, pinnedNodeDir, "/usr/bin"].join(path.delimiter),
        },
        runCommand: async (command, args, opts) => {
          if (command === "npm" && args[0] === "install") {
            installEnvPath = opts?.env?.PATH ?? "";
            await symlink(
              "../lib/node_modules/@minimax-ai/code/bin/mcode.js",
              mcodeBinPath,
            );
            mcodeInstalled = true;
            return { exitCode: 0, stdout: "added 1 package\n", stderr: "" };
          }
          if (command === "mcode" && args[0] === "--version") {
            if (!mcodeInstalled) {
              throw makeErrnoError("spawn mcode ENOENT", "ENOENT");
            }
            // Execute the wrapped mcode binary under a poisoned PATH containing only Node 24.
            const { stdout, stderr } = await execFileAsync(
              mcodeBinPath,
              ["--version"],
              {
                env: { PATH: poisonNodeDir },
              },
            );
            return { exitCode: 0, stdout, stderr };
          }
          return await makeSetupRunner()(command, args, opts);
        },
      });

      assert.equal(result.harnesses.mcode.skippedInstall, false);
      assert.equal(
        result.harnesses.mcode.observedOutput,
        pinnedHarnessVersions.mcode.version,
      );
      const installPathParts = installEnvPath.split(path.delimiter);
      assert.equal(installPathParts[0], path.resolve(pinnedNodeDir));
      assert.equal(installPathParts[1], path.join(resolvedNpmPrefix, "bin"));

      const wrapperStat = await lstat(mcodeBinPath);
      assert.equal(wrapperStat.isSymbolicLink(), false);
      assert.equal(wrapperStat.isFile(), true);
      assert.notEqual(wrapperStat.mode & 0o111, 0);

      const wrapperBody = await readFile(mcodeBinPath, "utf8");
      assert.equal(
        wrapperBody,
        [
          "#!/bin/sh",
          `exec '${path.resolve(pinnedNodePath)}' '${realMcodeEntryPath}' "$@"`,
          "",
        ].join("\n"),
      );

      // Existing non-installed mcode (e.g. standalone system launcher) must never be overwritten.
      const standaloneDir = path.join(tempDir, "standalone-prefix");
      const standaloneBinDir = path.join(standaloneDir, "bin");
      await mkdir(standaloneBinDir, { recursive: true });
      const standaloneMcodePath = path.join(standaloneBinDir, "mcode");
      const standaloneTarget = path.join(standaloneDir, "real-mcode.sh");
      await writeFile(standaloneTarget, "#!/bin/sh\necho 0.8.8\n", "utf8");
      await chmod(standaloneTarget, 0o755);
      await symlink(standaloneTarget, standaloneMcodePath);

      const existingResult = await setupVerificationEnv({
        verifyPlatforms: "native",
        npmPrefix: standaloneDir,
        nodeExecPath: pinnedNodePath,
        env: { PATH: "/usr/bin" },
        runCommand: makeSetupRunner(),
      });
      assert.equal(existingResult.harnesses.mcode.skippedInstall, true);
      const existingStat = await lstat(standaloneMcodePath);
      assert.equal(existingStat.isSymbolicLink(), true);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  void it("prepareHubCandidates dual mode produces distinct .oci.tar archives, deterministic multiArchIndexDigest, and verifies runtime probes without host mutation", async () => {
    const tempDir = await mkdtemp(
      path.join(os.tmpdir(), "star-dual-prep-test-"),
    );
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

      const rawAmd64Tar = path.join(tempDir, "raw-amd64.tar");
      const rawArm64Tar = path.join(tempDir, "raw-arm64.tar");
      const amd64Synth = await buildSyntheticOciTar({
        outputPath: rawAmd64Tar,
        architecture: "amd64",
      });
      const arm64Synth = await buildSyntheticOciTar({
        outputPath: rawArm64Tar,
        architecture: "arm64",
      });

      const recordedCommands: string[] = [];
      let buildxStdout =
        "Name: star-ci-builder\nDriver: docker-container\nStatus: running\nPlatforms: linux/amd64, linux/arm64\n";
      let arm64ProbeOverride: {
        readonly exitCode: number;
        readonly stdout: string;
        readonly stderr: string;
      } | null = null;
      let duplicateArm64AsAmd64 = false;

      const controlledRunner: CommandRunner = async (
        command,
        args,
        options,
      ) => {
        recordedCommands.push(`${command} ${args.join(" ")}`);
        if (command === "git" && args[0] === "rev-parse") {
          return { exitCode: 0, stdout: `${"c".repeat(40)}\n`, stderr: "" };
        }
        if (
          command === "docker" &&
          args[0] === "buildx" &&
          args[1] === "inspect"
        ) {
          return { exitCode: 0, stdout: buildxStdout, stderr: "" };
        }
        if (
          command === "docker" &&
          args[0] === "buildx" &&
          args[1] === "build"
        ) {
          const platformIdx = args.indexOf("--platform");
          const platform = args[platformIdx + 1];
          const outputIdx = args.indexOf("--output");
          const outputSpec = args[outputIdx + 1] ?? "";
          const destTar = outputSpec.replace(/^type=oci,dest=/u, "");
          const sourceTar =
            platform === "linux/arm64" && !duplicateArm64AsAmd64
              ? rawArm64Tar
              : rawAmd64Tar;
          await writeFile(destTar, await readFile(sourceTar));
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
          const tag = args.at(-1) ?? "";
          if (tag.endsWith("-arm64")) {
            return {
              exitCode: 0,
              stdout: `${arm64Synth.configDigest}|linux/arm64|https://github.com/boringparts/star|MIT\n`,
              stderr: "",
            };
          }
          return {
            exitCode: 0,
            stdout: `${amd64Synth.configDigest}|linux/amd64|https://github.com/boringparts/star|MIT\n`,
            stderr: "",
          };
        }
        if (command === "docker" && args[0] === "run") {
          const platformIdx = args.indexOf("--platform");
          const platform = args[platformIdx + 1];
          if (platform === "linux/arm64") {
            if (arm64ProbeOverride !== null) {
              return arm64ProbeOverride;
            }
            return { exitCode: 0, stdout: "arm64", stderr: "" };
          }
          return { exitCode: 0, stdout: "x64", stderr: "" };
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
        verifyPlatforms: "dual",
        env: {},
        runCommand: controlledRunner,
      });

      assert.equal(verified.platformMode, "dual");
      assert.equal(verified.platforms.length, 2);
      const amd64Candidate = verified.platforms[0]!;
      const arm64Candidate = verified.platforms[1]!;
      assert.equal(amd64Candidate.platform, "linux/amd64");
      assert.equal(amd64Candidate.expectedNodeArch, "x64");
      assert.equal(
        amd64Candidate.relativeArchivePath,
        "oci/star-hub-linux-amd64.oci.tar",
      );
      assert.equal(arm64Candidate.platform, "linux/arm64");
      assert.equal(arm64Candidate.expectedNodeArch, "arm64");
      assert.equal(
        arm64Candidate.relativeArchivePath,
        "oci/star-hub-linux-arm64.oci.tar",
      );
      assert.notEqual(amd64Candidate.imageId, arm64Candidate.imageId);
      assert.notEqual(
        amd64Candidate.platformManifestDigest,
        arm64Candidate.platformManifestDigest,
      );
      assert.notEqual(
        amd64Candidate.archiveSha256,
        arm64Candidate.archiveSha256,
      );

      const expectedIndex = buildMultiArchOciIndex(verified.platforms);
      assert.equal(
        expectedIndex.index.manifests[0]?.platform.architecture,
        "amd64",
      );
      assert.equal(
        expectedIndex.index.manifests[1]?.platform.architecture,
        "arm64",
      );
      assert.equal(verified.multiArchIndexDigest, expectedIndex.digest);
      assert.equal(verified.multiArchIndexByteLength, expectedIndex.byteLength);

      assert.equal(
        recordedCommands.some(
          (cmd) =>
            cmd.includes("buildx create") ||
            cmd.includes("binfmt") ||
            cmd.includes("image rm"),
        ),
        false,
      );

      // Negative 1: missing arm64 platform on active Buildx builder -> DUAL_PLATFORM_BUILDER_UNAVAILABLE.
      buildxStdout =
        "Name: default\nDriver: docker\nStatus: running\nPlatforms: linux/amd64, linux/386\n";
      await assert.rejects(
        () =>
          prepareHubCandidates({
            workspaceRoot: workspaceDir,
            batchDir,
            verifyPlatforms: "dual",
            env: {},
            runCommand: controlledRunner,
          }),
        /DUAL_PLATFORM_BUILDER_UNAVAILABLE.*linux\/arm64/u,
      );

      // Negative 2: missing amd64 platform on active Buildx builder -> DUAL_PLATFORM_BUILDER_UNAVAILABLE.
      buildxStdout =
        "Name: arm-only\nDriver: docker-container\nStatus: running\nPlatforms: linux/arm64\n";
      await assert.rejects(
        () =>
          prepareHubCandidates({
            workspaceRoot: workspaceDir,
            batchDir,
            verifyPlatforms: "dual",
            env: {},
            runCommand: controlledRunner,
          }),
        /DUAL_PLATFORM_BUILDER_UNAVAILABLE.*linux\/amd64/u,
      );

      // Restore valid dual builder; simulate arm64 container runtime failure -> PLATFORM_RUNTIME_UNAVAILABLE.
      buildxStdout =
        "Name: star-ci-builder\nDriver: docker-container\nStatus: running\nPlatforms: linux/amd64, linux/arm64\n";
      arm64ProbeOverride = {
        exitCode: 126,
        stdout: "",
        stderr: "exec /usr/local/bin/node: exec format error",
      };
      await assert.rejects(
        () =>
          prepareHubCandidates({
            workspaceRoot: workspaceDir,
            batchDir,
            verifyPlatforms: "dual",
            env: {},
            runCommand: controlledRunner,
          }),
        /PLATFORM_RUNTIME_UNAVAILABLE.*linux\/arm64/u,
      );

      // Negative 3: arm64 runtime probe returning x64 also fails with PLATFORM_RUNTIME_UNAVAILABLE.
      arm64ProbeOverride = { exitCode: 0, stdout: "x64", stderr: "" };
      await assert.rejects(
        () =>
          prepareHubCandidates({
            workspaceRoot: workspaceDir,
            batchDir,
            verifyPlatforms: "dual",
            env: {},
            runCommand: controlledRunner,
          }),
        /PLATFORM_RUNTIME_UNAVAILABLE.*linux\/arm64.*expected 'arm64'.*observed 'x64'/u,
      );
      arm64ProbeOverride = null;

      // Negative 4: reusing the same imageId across both platforms fails explicitly.
      duplicateArm64AsAmd64 = true;
      const collisionRunner: CommandRunner = async (command, args, options) => {
        if (
          command === "docker" &&
          args[0] === "image" &&
          args[1] === "inspect"
        ) {
          return {
            exitCode: 0,
            stdout: `${amd64Synth.configDigest}|linux/arm64|https://github.com/boringparts/star|MIT\n`,
            stderr: "",
          };
        }
        return await controlledRunner(command, args, options);
      };
      await assert.rejects(
        () =>
          prepareHubCandidates({
            workspaceRoot: workspaceDir,
            batchDir,
            verifyPlatforms: "dual",
            env: {},
            runCommand: async (command, args, options) => {
              if (
                command === "docker" &&
                args[0] === "image" &&
                args[1] === "inspect"
              ) {
                const tag = args.at(-1) ?? "";
                const plat = tag.endsWith("-arm64")
                  ? "linux/arm64"
                  : "linux/amd64";
                return {
                  exitCode: 0,
                  stdout: `${amd64Synth.configDigest}|${plat}|https://github.com/boringparts/star|MIT\n`,
                  stderr: "",
                };
              }
              if (
                command === "tar" ||
                command === "docker" ||
                command === "git"
              ) {
                return await collisionRunner(command, args, options);
              }
              throw new Error(`Unexpected command: ${command}`);
            },
          }),
        (err: unknown) => err instanceof Error && err.message.includes("image"),
      );
      duplicateArm64AsAmd64 = false;

      // Positive (Docker 29 containerd dual mode): docker load returns Loaded image: ... with
      // containerd platformManifestDigest returned by docker image inspect, keeping canonical
      // config imageId in hub-candidates.json while still rejecting drifted digests.
      const containerdBatchDir = path.join(tempDir, "batch-containerd-dual");
      const loadedManifestByTag = new Map<string, string>();
      const containerdDualCommands: string[] = [];
      const containerdVerified = await prepareHubCandidates({
        workspaceRoot: workspaceDir,
        batchDir: containerdBatchDir,
        verifyPlatforms: "dual",
        env: {},
        runCommand: async (command, args, options) => {
          containerdDualCommands.push(`${command} ${args.join(" ")}`);
          if (command === "docker" && args[0] === "load") {
            const archivePath = args[args.indexOf("-i") + 1]!;
            const inspected = await inspectOciArchive({ archivePath });
            loadedManifestByTag.set(
              inspected.indexRefName,
              inspected.platformManifestDigest,
            );
            assert.equal(
              inspected.indexContainerdImageName,
              `docker.io/library/${inspected.indexRefName}`,
            );
            return {
              exitCode: 0,
              stdout: `Loaded image: ${inspected.indexContainerdImageName}\n`,
              stderr: "",
            };
          }
          if (
            command === "docker" &&
            args[0] === "image" &&
            args[1] === "inspect"
          ) {
            const tag = args.at(-1) ?? "";
            const manifestDigest = loadedManifestByTag.get(tag) ?? "";
            const plat = tag.endsWith("-arm64") ? "linux/arm64" : "linux/amd64";
            return {
              exitCode: 0,
              stdout: `${manifestDigest}|${plat}|https://github.com/boringparts/star|MIT\n`,
              stderr: "",
            };
          }
          return await controlledRunner(command, args, options);
        },
      });
      assert.equal(containerdVerified.platforms.length, 2);
      assert.equal(
        containerdVerified.platforms[0]?.imageId,
        amd64Synth.configDigest,
      );
      assert.equal(
        containerdVerified.platforms[1]?.imageId,
        arm64Synth.configDigest,
      );
      assert.equal(
        containerdDualCommands.some((cmd) => cmd.startsWith("docker tag")),
        false,
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  void it("readVerifiedHubCandidates enforces dual completeness and resolveWorktreeRoot falls back to startDir outside git", async () => {
    const tempDir = await mkdtemp(
      path.join(os.tmpdir(), "star-dual-manifest-test-"),
    );
    try {
      const nonGitDir = path.join(tempDir, "non-git-dir");
      await mkdir(nonGitDir, { recursive: true });
      assert.equal(resolveWorktreeRoot({ cwd: nonGitDir }), nonGitDir);

      const batchDir = path.join(tempDir, "batch");
      const composePath = path.join(batchDir, HUB_COMPOSE_RELATIVE_PATH);
      await mkdir(path.dirname(composePath), { recursive: true });
      const composeBytes = Buffer.from("services:\n  hub:\n    image: x\n");
      await writeFile(composePath, composeBytes);

      const amd64ArchivePath = path.join(
        batchDir,
        "oci/star-hub-linux-amd64.oci.tar",
      );
      const arm64ArchivePath = path.join(
        batchDir,
        "oci/star-hub-linux-arm64.oci.tar",
      );
      await mkdir(path.dirname(amd64ArchivePath), { recursive: true });
      const amd64Bytes = Buffer.from("amd64-archive");
      const arm64Bytes = Buffer.from("arm64-archive");
      await writeFile(amd64ArchivePath, amd64Bytes);
      await writeFile(arm64ArchivePath, arm64Bytes);

      const amd64Candidate: HubPlatformCandidate = {
        platform: "linux/amd64",
        os: "linux",
        architecture: "amd64",
        expectedNodeArch: "x64",
        relativeArchivePath: "oci/star-hub-linux-amd64.oci.tar",
        archiveByteLength: amd64Bytes.byteLength,
        archiveSha256: sha256Digest(amd64Bytes),
        localTag: "star-hub-candidate:1234567890abcdef-amd64",
        imageId: `sha256:${"1".repeat(64)}`,
        platformManifestDigest: `sha256:${"2".repeat(64)}`,
        platformManifestByteLength: 512,
      };
      const arm64Candidate: HubPlatformCandidate = {
        platform: "linux/arm64",
        os: "linux",
        architecture: "arm64",
        expectedNodeArch: "arm64",
        relativeArchivePath: "oci/star-hub-linux-arm64.oci.tar",
        archiveByteLength: arm64Bytes.byteLength,
        archiveSha256: sha256Digest(arm64Bytes),
        localTag: "star-hub-candidate:1234567890abcdef-arm64",
        imageId: `sha256:${"3".repeat(64)}`,
        platformManifestDigest: `sha256:${"4".repeat(64)}`,
        platformManifestByteLength: 512,
      };

      const index = buildMultiArchOciIndex([amd64Candidate, arm64Candidate]);
      const baseManifest: HubCandidatesManifest = {
        schemaVersion: 1,
        createdAt: new Date().toISOString(),
        platformMode: "dual",
        productVersion: "0.1.0",
        servicePackageName: HUB_SERVICE_PACKAGE_NAME,
        imageRepository: HUB_IMAGE_REPOSITORY,
        compose: {
          relativePath: HUB_COMPOSE_RELATIVE_PATH,
          sha256: sha256Digest(composeBytes),
        },
        multiArchIndexDigest: index.digest,
        multiArchIndexByteLength: index.byteLength,
        platforms: [amd64Candidate, arm64Candidate],
      };

      const manifestPath = path.join(
        batchDir,
        HUB_CANDIDATES_MANIFEST_FILENAME,
      );
      await writeJsonAtomic(manifestPath, baseManifest);
      const valid = await readVerifiedHubCandidates(batchDir, {
        expectedPlatformMode: "dual",
        expectedVersion: "0.1.0",
      });
      assert.equal(valid.platforms.length, 2);
      assert.equal(valid.multiArchIndexDigest, index.digest);

      // Missing arm64 in dual mode -> HUB_CANDIDATES_INVALID.
      await writeJsonAtomic(manifestPath, {
        ...baseManifest,
        platforms: [amd64Candidate],
      });
      await assert.rejects(
        () => readVerifiedHubCandidates(batchDir),
        (err: unknown) =>
          err instanceof HubCandidatesError &&
          err.code === "HUB_CANDIDATES_INVALID" &&
          err.message.includes("linux/arm64"),
      );

      // Missing multiArchIndexDigest in dual mode -> HUB_CANDIDATES_INVALID.
      const withoutIndexDigest = { ...baseManifest };
      delete (withoutIndexDigest as { multiArchIndexDigest?: string })
        .multiArchIndexDigest;
      await writeJsonAtomic(manifestPath, withoutIndexDigest);
      await assert.rejects(
        () => readVerifiedHubCandidates(batchDir),
        (err: unknown) =>
          err instanceof HubCandidatesError &&
          err.code === "HUB_CANDIDATES_INVALID" &&
          err.message.includes("multiArchIndexDigest"),
      );

      // Duplicate imageId across amd64 and arm64 in dual mode -> HUB_CANDIDATES_INVALID.
      await writeJsonAtomic(manifestPath, {
        ...baseManifest,
        platforms: [
          amd64Candidate,
          { ...arm64Candidate, imageId: amd64Candidate.imageId },
        ],
      });
      await assert.rejects(
        () => readVerifiedHubCandidates(batchDir),
        (err: unknown) =>
          err instanceof HubCandidatesError &&
          err.code === "HUB_CANDIDATES_INVALID" &&
          err.message.includes("imageId"),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
