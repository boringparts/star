import { spawn } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

import {
  computeFileSha256,
  parseDockerInfoPlatform,
  platformToExpectedArch,
  sha256Digest,
  type HubNodeArch,
  type HubPlatform,
  type HubPlatformCandidate,
} from "@star/tooling-config/hub-candidates";

export type CommandResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options?: {
    readonly cwd?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly timeoutMs?: number | undefined;
  },
) => Promise<CommandResult>;

export type NormalizedOciArchiveResult = {
  readonly platform: HubPlatform;
  readonly localTag: string;
  readonly imageId: string;
  readonly platformManifestDigest: string;
  readonly platformManifestByteLength: number;
  readonly archiveByteLength: number;
  readonly archiveSha256: string;
  readonly layerDigests: readonly string[];
};

export type InspectedOciArchive = {
  readonly ociLayoutVersion: string;
  readonly indexPlatform: HubPlatform;
  readonly indexRefName: string;
  readonly indexContainerdImageName: string;
  readonly imageId: string;
  readonly platformManifestDigest: string;
  readonly platformManifestByteLength: number;
  readonly layers: readonly {
    readonly mediaType: string;
    readonly digest: string;
    readonly size: number;
    readonly isGzip: boolean;
  }[];
  readonly dockerManifestRepoTags: readonly string[];
  readonly dockerManifestConfigPath: string;
  readonly dockerManifestLayers: readonly string[];
};

const EXPECTED_OCI_LAYOUT_VERSION = "1.0.0";
const OCI_INDEX_MEDIA_TYPES = new Set([
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
]);
const OCI_MANIFEST_MEDIA_TYPE = "application/vnd.oci.image.manifest.v1+json";
const OCI_CONFIG_MEDIA_TYPE = "application/vnd.oci.image.config.v1+json";
const OCI_LAYER_GZIP_MEDIA_TYPE = "application/vnd.oci.image.layer.v1.tar+gzip";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSha256Hex(digest: string, label: string): string {
  const match = /^sha256:([0-9a-f]{64})$/u.exec(digest);
  if (match?.[1] === undefined) {
    throw new Error(`Invalid SHA-256 digest for ${label}: '${digest}'.`);
  }
  return match[1];
}

function isGzipBuffer(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * Normalizes a Docker image reference into the canonical `io.containerd.image.name`
 * annotation required by Docker 29's `containerd` image store during `docker load`.
 */
export function toContainerdImageName(ref: string): string {
  const trimmed = ref.trim();
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex === -1) {
    return `docker.io/library/${trimmed}`;
  }
  const firstSegment = trimmed.slice(0, slashIndex);
  if (
    !firstSegment.includes(".") &&
    !firstSegment.includes(":") &&
    firstSegment !== "localhost"
  ) {
    return `docker.io/${trimmed}`;
  }
  return trimmed;
}

/**
 * Compresses bytes with deterministic gzip framing by zeroing header MTIME bytes
 * (`4..7`) so identical layer contents yield identical compressed digests.
 */
export function deterministicGzip(bytes: Uint8Array): Buffer {
  const compressed = gzipSync(bytes, { level: 6 });
  if (compressed.byteLength >= 8) {
    compressed[4] = 0;
    compressed[5] = 0;
    compressed[6] = 0;
    compressed[7] = 0;
  }
  return compressed;
}

/** Default subprocess runner capturing stdout/stderr with explicit timeout guard. */
export async function defaultCommandRunner(
  command: string,
  args: readonly string[],
  options?: {
    readonly cwd?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly timeoutMs?: number | undefined;
  },
): Promise<CommandResult> {
  const timeoutMs = options?.timeoutMs ?? 600_000;
  return await new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options?.cwd ?? process.cwd(),
      env: options?.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (timedOut) {
        reject(
          new Error(
            `${command} ${args.join(" ")} timed out after ${String(timeoutMs)}ms\n${stderr}`,
          ),
        );
        return;
      }
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
      });
    });
  });
}

async function runChecked(
  runCommand: CommandRunner,
  command: string,
  args: readonly string[],
  options?: {
    readonly cwd?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly timeoutMs?: number | undefined;
  },
): Promise<CommandResult> {
  const result = await runCommand(command, args, options);
  if (result.exitCode !== 0) {
    throw new Error(
      `Command '${command} ${args.join(" ")}' failed (exit ${String(result.exitCode)}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result;
}

/**
 * Probes the active Docker daemon OS and architecture via `docker info` without
 * modifying Buildx, QEMU, or host `binfmt_misc` configuration.
 */
export async function detectDockerHostPlatform(options?: {
  readonly runCommand?: CommandRunner | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): Promise<HubPlatform> {
  const runCommand = options?.runCommand ?? defaultCommandRunner;
  const result = await runChecked(
    runCommand,
    "docker",
    ["info", "--format", "{{.OSType}}/{{.Architecture}}"],
    {
      cwd: options?.cwd,
      env: options?.env,
      timeoutMs: 30_000,
    },
  );
  return parseDockerInfoPlatform(result.stdout);
}

export type BuildxBuilderInspection = {
  readonly driver: string;
  readonly running: boolean;
  readonly statuses: readonly string[];
  readonly platforms: readonly string[];
  readonly allPlatforms: readonly string[];
  readonly rawOutput: string;
};

/**
 * Parses `docker buildx inspect` output into driver, node run statuses, and
 * supported target platforms across running builder nodes.
 */
export function parseBuildxInspectOutput(
  rawOutput: string,
): BuildxBuilderInspection {
  const driverMatch = /^\s*Driver:\s*(\S+)/imu.exec(rawOutput);
  if (driverMatch?.[1] === undefined) {
    throw new Error(
      `Unable to determine Buildx driver from 'docker buildx inspect':\n${rawOutput}`,
    );
  }

  const statuses: string[] = [];
  const runningPlatforms = new Set<string>();
  const allPlatforms = new Set<string>();
  let currentStatus: string | undefined;

  for (const line of rawOutput.split(/\r?\n/u)) {
    const statusMatch = /^\s*Status:\s*(\S+)/iu.exec(line);
    if (statusMatch?.[1] !== undefined) {
      currentStatus = statusMatch[1].trim().toLowerCase();
      statuses.push(currentStatus);
      continue;
    }

    const platformsMatch = /^\s*Platforms:\s*(.*)$/iu.exec(line);
    if (platformsMatch?.[1] !== undefined) {
      const tokens = platformsMatch[1]
        .split(",")
        .map((entry) => entry.trim().toLowerCase())
        .filter((entry) => entry.length > 0);
      for (const token of tokens) {
        allPlatforms.add(token);
        if (currentStatus === "running") {
          runningPlatforms.add(token);
        }
      }
    }
  }

  return {
    driver: driverMatch[1].toLowerCase(),
    running: statuses.includes("running"),
    statuses,
    platforms: [...runningPlatforms],
    allPlatforms: [...allPlatforms],
    rawOutput,
  };
}

/**
 * Inspects the active Buildx builder without creating or modifying any builder
 * configuration or host `binfmt_misc` entries.
 */
export async function inspectBuildxBuilder(options?: {
  readonly runCommand?: CommandRunner | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): Promise<BuildxBuilderInspection> {
  const runCommand = options?.runCommand ?? defaultCommandRunner;
  const result = await runChecked(runCommand, "docker", ["buildx", "inspect"], {
    cwd: options?.cwd,
    env: options?.env,
    timeoutMs: 30_000,
  });
  return parseBuildxInspectOutput(result.stdout);
}

/**
 * Reads the currently selected Buildx builder driver (`docker`, `docker-container`, etc.)
 * without creating or altering any builder instance.
 */
export async function detectBuildxDriver(options?: {
  readonly runCommand?: CommandRunner | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): Promise<string> {
  const inspection = await inspectBuildxBuilder(options);
  return inspection.driver;
}

/**
 * Verifies the active Buildx builder is running and supports both `linux/amd64`
 * and `linux/arm64` without mutating host Docker/Buildx state.
 */
export async function assertDualPlatformBuildxBuilder(options?: {
  readonly runCommand?: CommandRunner | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): Promise<BuildxBuilderInspection> {
  let inspection: BuildxBuilderInspection;
  try {
    inspection = await inspectBuildxBuilder(options);
  } catch (error) {
    throw new Error(
      `[DUAL_PLATFORM_BUILDER_UNAVAILABLE] Failed to inspect active Docker Buildx builder for dual-platform verification: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const requiredPlatforms: readonly HubPlatform[] = [
    "linux/amd64",
    "linux/arm64",
  ];
  const missingPlatforms = requiredPlatforms.filter(
    (platform) => !inspection.platforms.includes(platform),
  );
  if (!inspection.running || missingPlatforms.length > 0) {
    throw new Error(
      `[DUAL_PLATFORM_BUILDER_UNAVAILABLE] Active Docker Buildx builder (driver='${inspection.driver}', statuses=[${inspection.statuses.join(", ") || "none"}]) cannot build all required dual platforms (${requiredPlatforms.join(", ")}): missing [${missingPlatforms.join(", ") || "running builder node"}]; observed running platforms=[${inspection.platforms.join(", ") || "none"}].`,
    );
  }

  return inspection;
}

/**
 * Executes a minimal `--pull=never --platform <platform>` container probe to
 * prove the host container runtime can actually execute Node on the target CPU
 * architecture (`linux/amd64` -> `x64`, `linux/arm64` -> `arm64`).
 */
export async function probeHubCandidateRuntime(options: {
  readonly platform: HubPlatform;
  readonly localTag: string;
  readonly expectedNodeArch: HubNodeArch;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly runCommand?: CommandRunner | undefined;
}): Promise<HubNodeArch> {
  const runCommand = options.runCommand ?? defaultCommandRunner;
  const result = await runCommand(
    "docker",
    [
      "run",
      "--rm",
      "--pull=never",
      "--platform",
      options.platform,
      options.localTag,
      "node",
      "-e",
      "process.stdout.write(process.arch)",
    ],
    {
      cwd: options.cwd,
      env: options.env,
      timeoutMs: 60_000,
    },
  );
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new Error(
      `[PLATFORM_RUNTIME_UNAVAILABLE] Container runtime probe failed for platform '${options.platform}' (image '${options.localTag}', exit ${String(result.exitCode)}): ${detail}`,
    );
  }
  const observedArch = result.stdout.trim();
  if (observedArch !== options.expectedNodeArch) {
    throw new Error(
      `[PLATFORM_RUNTIME_UNAVAILABLE] Container runtime architecture mismatch for platform '${options.platform}' (image '${options.localTag}'): expected '${options.expectedNodeArch}', observed '${observedArch}'.`,
    );
  }
  return options.expectedNodeArch;
}

function selectManifestDescriptor(
  manifests: unknown,
  platform: HubPlatform,
): Record<string, unknown> {
  if (!Array.isArray(manifests) || manifests.length === 0) {
    throw new Error("OCI index contains no manifest descriptors.");
  }
  const { os: targetOs, architecture: targetArch } =
    platformToExpectedArch(platform);
  const matching = manifests.find((entry) => {
    if (!isRecord(entry) || !isRecord(entry.platform)) {
      return false;
    }
    return (
      entry.platform.os === targetOs &&
      entry.platform.architecture === targetArch
    );
  });
  if (isRecord(matching)) {
    return matching;
  }
  if (manifests.length === 1 && isRecord(manifests[0])) {
    return manifests[0];
  }
  throw new Error(
    `OCI index has no descriptor matching platform '${platform}'.`,
  );
}

async function resolvePlatformManifestFromUnpackedOci(
  unpackDir: string,
  platform: HubPlatform,
): Promise<Record<string, unknown>> {
  const indexRaw = await readFile(path.join(unpackDir, "index.json"), "utf8");
  const indexJson: unknown = JSON.parse(indexRaw);
  if (!isRecord(indexJson)) {
    throw new Error("OCI index.json must be an object.");
  }

  let descriptor = selectManifestDescriptor(indexJson.manifests, platform);
  for (let depth = 0; depth < 3; depth++) {
    const digest = descriptor.digest;
    if (typeof digest !== "string") {
      throw new Error("OCI manifest descriptor missing digest.");
    }
    const hex = parseSha256Hex(digest, "index descriptor");
    const blobPath = path.join(unpackDir, "blobs", "sha256", hex);
    const blobBytes = await readFile(blobPath);
    const actualDigest = sha256Digest(blobBytes);
    if (actualDigest !== digest) {
      throw new Error(
        `OCI blob digest mismatch at '${blobPath}': expected ${digest}, got ${actualDigest}.`,
      );
    }
    const parsed: unknown = JSON.parse(blobBytes.toString("utf8"));
    if (!isRecord(parsed)) {
      throw new Error(`OCI blob '${digest}' is not a JSON object.`);
    }

    const mediaType =
      typeof descriptor.mediaType === "string"
        ? descriptor.mediaType
        : typeof parsed.mediaType === "string"
          ? parsed.mediaType
          : "";
    if (OCI_INDEX_MEDIA_TYPES.has(mediaType)) {
      descriptor = selectManifestDescriptor(parsed.manifests, platform);
      continue;
    }
    return parsed;
  }

  throw new Error(
    `Exceeded maximum OCI index nesting depth while resolving '${platform}'.`,
  );
}

/**
 * Normalizes a raw `docker buildx --output type=oci` or `docker save` archive into
 * a deterministic, uncompressed POSIX `.oci.tar` archive (with gzip-compressed image
 * layer blobs) compatible with both OCI Image Layout (`oci-layout`, `index.json`,
 * `blobs/sha256/*`) and Docker `manifest.json`.
 */
export async function normalizeOciArchive(options: {
  readonly rawTarPath: string;
  readonly outputArchivePath: string;
  readonly platform: HubPlatform;
  readonly localTag: string;
  readonly workDir?: string | undefined;
  readonly expectedOciLabels?: Readonly<Record<string, string>> | undefined;
  readonly runCommand?: CommandRunner | undefined;
}): Promise<NormalizedOciArchiveResult> {
  const runCommand = options.runCommand ?? defaultCommandRunner;
  const ownWorkDir = options.workDir === undefined;
  const workDir =
    options.workDir ??
    (await mkdtemp(path.join(os.tmpdir(), "star-oci-normalize-")));
  const unpackDir = path.join(workDir, "unpack");
  const stageDir = path.join(workDir, "stage");
  const expectedArch = platformToExpectedArch(options.platform);

  try {
    await mkdir(unpackDir, { recursive: true });
    await mkdir(path.join(stageDir, "blobs", "sha256"), { recursive: true });
    await mkdir(path.dirname(options.outputArchivePath), { recursive: true });

    await runChecked(runCommand, "tar", [
      "-xf",
      options.rawTarPath,
      "-C",
      unpackDir,
    ]);

    const ociLayoutRaw = await readFile(
      path.join(unpackDir, "oci-layout"),
      "utf8",
    );
    const ociLayout: unknown = JSON.parse(ociLayoutRaw);
    if (
      !isRecord(ociLayout) ||
      ociLayout.imageLayoutVersion !== EXPECTED_OCI_LAYOUT_VERSION
    ) {
      throw new Error(
        `Unexpected oci-layout content: '${ociLayoutRaw.trim()}'.`,
      );
    }

    const rawManifest = await resolvePlatformManifestFromUnpackedOci(
      unpackDir,
      options.platform,
    );
    if (
      !isRecord(rawManifest.config) ||
      typeof rawManifest.config.digest !== "string"
    ) {
      throw new Error("Raw OCI manifest missing config.digest.");
    }
    if (!Array.isArray(rawManifest.layers) || rawManifest.layers.length === 0) {
      throw new Error("Raw OCI manifest contains no layers.");
    }

    const configDigest = rawManifest.config.digest;
    const configHex = parseSha256Hex(configDigest, "config");
    const configBytes = await readFile(
      path.join(unpackDir, "blobs", "sha256", configHex),
    );
    const imageId = sha256Digest(configBytes);
    if (imageId !== configDigest) {
      throw new Error(
        `OCI config digest mismatch: manifest recorded ${configDigest}, computed ${imageId}.`,
      );
    }

    const configJson: unknown = JSON.parse(configBytes.toString("utf8"));
    if (!isRecord(configJson)) {
      throw new Error("OCI image config must be a JSON object.");
    }
    if (
      configJson.os !== expectedArch.os ||
      configJson.architecture !== expectedArch.architecture
    ) {
      throw new Error(
        `OCI image config platform mismatch: expected ${expectedArch.os}/${expectedArch.architecture}, got ${String(configJson.os)}/${String(configJson.architecture)}.`,
      );
    }
    if (options.expectedOciLabels !== undefined) {
      const innerConfig = isRecord(configJson.config)
        ? configJson.config
        : undefined;
      const labels =
        innerConfig !== undefined && isRecord(innerConfig.Labels)
          ? innerConfig.Labels
          : {};
      for (const [labelKey, expectedValue] of Object.entries(
        options.expectedOciLabels,
      )) {
        if (labels[labelKey] !== expectedValue) {
          throw new Error(
            `Missing or mismatched OCI label '${labelKey}': expected '${expectedValue}', got '${String(labels[labelKey])}'.`,
          );
        }
      }
    }

    await writeFile(
      path.join(stageDir, "blobs", "sha256", configHex),
      configBytes,
    );

    const normalizedLayers: Array<{
      readonly mediaType: string;
      readonly digest: string;
      readonly size: number;
    }> = [];
    const dockerLayers: string[] = [];
    const dockerLayerSources: Record<
      string,
      {
        readonly mediaType: string;
        readonly size: number;
        readonly digest: string;
      }
    > = {};

    for (const [index, layerEntry] of rawManifest.layers.entries()) {
      if (
        !isRecord(layerEntry) ||
        typeof layerEntry.digest !== "string" ||
        typeof layerEntry.mediaType !== "string"
      ) {
        throw new Error(
          `Raw OCI manifest layers[${String(index)}] missing digest or mediaType.`,
        );
      }
      const rawLayerHex = parseSha256Hex(
        layerEntry.digest,
        `layers[${String(index)}]`,
      );
      const rawLayerBytes = await readFile(
        path.join(unpackDir, "blobs", "sha256", rawLayerHex),
      );
      const actualRawDigest = sha256Digest(rawLayerBytes);
      if (actualRawDigest !== layerEntry.digest) {
        throw new Error(
          `Layer blob digest mismatch for layers[${String(index)}]: expected ${layerEntry.digest}, got ${actualRawDigest}.`,
        );
      }

      const alreadyCompressed =
        isGzipBuffer(rawLayerBytes) &&
        (layerEntry.mediaType.endsWith("+gzip") ||
          layerEntry.mediaType.endsWith(".gzip"));
      const compressedBytes = alreadyCompressed
        ? rawLayerBytes
        : deterministicGzip(rawLayerBytes);
      const compressedDigest = sha256Digest(compressedBytes);
      const compressedHex = parseSha256Hex(
        compressedDigest,
        `compressed layers[${String(index)}]`,
      );

      await writeFile(
        path.join(stageDir, "blobs", "sha256", compressedHex),
        compressedBytes,
      );

      const relativeLayerPath = `blobs/sha256/${compressedHex}`;
      normalizedLayers.push({
        mediaType: OCI_LAYER_GZIP_MEDIA_TYPE,
        digest: compressedDigest,
        size: compressedBytes.byteLength,
      });
      dockerLayers.push(relativeLayerPath);
      dockerLayerSources[compressedDigest] = {
        mediaType: OCI_LAYER_GZIP_MEDIA_TYPE,
        size: compressedBytes.byteLength,
        digest: compressedDigest,
      };
    }

    const canonicalManifest = {
      schemaVersion: 2,
      mediaType: OCI_MANIFEST_MEDIA_TYPE,
      config: {
        mediaType: OCI_CONFIG_MEDIA_TYPE,
        digest: imageId,
        size: configBytes.byteLength,
      },
      layers: normalizedLayers,
    };
    const manifestBytes = Buffer.from(
      JSON.stringify(canonicalManifest),
      "utf8",
    );
    const platformManifestDigest = sha256Digest(manifestBytes);
    const platformManifestHex = parseSha256Hex(
      platformManifestDigest,
      "platform manifest",
    );
    await writeFile(
      path.join(stageDir, "blobs", "sha256", platformManifestHex),
      manifestBytes,
    );

    await writeFile(
      path.join(stageDir, "oci-layout"),
      JSON.stringify({ imageLayoutVersion: EXPECTED_OCI_LAYOUT_VERSION }),
      "utf8",
    );
    await writeFile(
      path.join(stageDir, "index.json"),
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: [
          {
            mediaType: OCI_MANIFEST_MEDIA_TYPE,
            digest: platformManifestDigest,
            size: manifestBytes.byteLength,
            platform: {
              os: expectedArch.os,
              architecture: expectedArch.architecture,
            },
            annotations: {
              "io.containerd.image.name": toContainerdImageName(
                options.localTag,
              ),
              "org.opencontainers.image.ref.name": options.localTag,
            },
          },
        ],
      }),
      "utf8",
    );
    await writeFile(
      path.join(stageDir, "manifest.json"),
      JSON.stringify([
        {
          Config: `blobs/sha256/${configHex}`,
          RepoTags: [options.localTag],
          Layers: dockerLayers,
          LayerSources: dockerLayerSources,
        },
      ]),
      "utf8",
    );

    const tmpArchivePath = `${options.outputArchivePath}.tmp.${String(process.pid)}.${String(Date.now())}`;
    await runChecked(runCommand, "tar", [
      "--sort=name",
      "--mtime=@0",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "-cf",
      tmpArchivePath,
      "-C",
      stageDir,
      "oci-layout",
      "index.json",
      "manifest.json",
      "blobs",
    ]);
    await rename(tmpArchivePath, options.outputArchivePath);

    const archiveFileDigest = await computeFileSha256(
      options.outputArchivePath,
    );
    return {
      platform: options.platform,
      localTag: options.localTag,
      imageId,
      platformManifestDigest,
      platformManifestByteLength: manifestBytes.byteLength,
      archiveByteLength: archiveFileDigest.byteLength,
      archiveSha256: archiveFileDigest.sha256,
      layerDigests: normalizedLayers.map((layer) => layer.digest),
    };
  } finally {
    if (ownWorkDir) {
      await rm(workDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }
}

/**
 * Extracts and verifies the internal structure, OCI manifest digest, config image ID,
 * gzipped layers, and Docker `manifest.json` inside a packaged `.oci.tar` archive.
 */
export async function inspectOciArchive(options: {
  readonly archivePath: string;
  readonly runCommand?: CommandRunner | undefined;
}): Promise<InspectedOciArchive> {
  const runCommand = options.runCommand ?? defaultCommandRunner;
  const extractDir = await mkdtemp(path.join(os.tmpdir(), "star-oci-inspect-"));
  try {
    await runChecked(runCommand, "tar", [
      "-xf",
      options.archivePath,
      "-C",
      extractDir,
    ]);

    const ociLayout: unknown = JSON.parse(
      await readFile(path.join(extractDir, "oci-layout"), "utf8"),
    );
    if (
      !isRecord(ociLayout) ||
      typeof ociLayout.imageLayoutVersion !== "string"
    ) {
      throw new Error("Missing or invalid oci-layout in archive.");
    }

    const indexJson: unknown = JSON.parse(
      await readFile(path.join(extractDir, "index.json"), "utf8"),
    );
    if (
      !isRecord(indexJson) ||
      !Array.isArray(indexJson.manifests) ||
      indexJson.manifests.length !== 1 ||
      !isRecord(indexJson.manifests[0])
    ) {
      throw new Error("Expected single-platform descriptor in index.json.");
    }
    const indexDesc = indexJson.manifests[0];
    if (
      !isRecord(indexDesc.platform) ||
      typeof indexDesc.platform.os !== "string" ||
      typeof indexDesc.platform.architecture !== "string" ||
      typeof indexDesc.digest !== "string"
    ) {
      throw new Error("Invalid index.json platform descriptor.");
    }
    const indexPlatform = parseDockerInfoPlatform(
      `${indexDesc.platform.os}/${indexDesc.platform.architecture}`,
    );
    const indexAnnotations = isRecord(indexDesc.annotations)
      ? indexDesc.annotations
      : {};
    const indexRefName =
      typeof indexAnnotations["org.opencontainers.image.ref.name"] === "string"
        ? indexAnnotations["org.opencontainers.image.ref.name"]
        : "";
    const indexContainerdImageName =
      typeof indexAnnotations["io.containerd.image.name"] === "string"
        ? indexAnnotations["io.containerd.image.name"]
        : "";

    const manifestHex = parseSha256Hex(indexDesc.digest, "index.json digest");
    const manifestBytes = await readFile(
      path.join(extractDir, "blobs", "sha256", manifestHex),
    );
    const actualManifestDigest = sha256Digest(manifestBytes);
    if (actualManifestDigest !== indexDesc.digest) {
      throw new Error(
        `Manifest digest mismatch: index.json=${indexDesc.digest}, actual=${actualManifestDigest}.`,
      );
    }
    const manifestJson: unknown = JSON.parse(manifestBytes.toString("utf8"));
    if (
      !isRecord(manifestJson) ||
      !isRecord(manifestJson.config) ||
      typeof manifestJson.config.digest !== "string" ||
      !Array.isArray(manifestJson.layers)
    ) {
      throw new Error("Invalid OCI manifest payload in archive.");
    }

    const configHex = parseSha256Hex(manifestJson.config.digest, "config");
    const configBytes = await readFile(
      path.join(extractDir, "blobs", "sha256", configHex),
    );
    const imageId = sha256Digest(configBytes);
    if (imageId !== manifestJson.config.digest) {
      throw new Error(
        `Config digest mismatch: manifest=${manifestJson.config.digest}, actual=${imageId}.`,
      );
    }

    const layers: Array<{
      readonly mediaType: string;
      readonly digest: string;
      readonly size: number;
      readonly isGzip: boolean;
    }> = [];
    for (const [index, layer] of manifestJson.layers.entries()) {
      if (
        !isRecord(layer) ||
        typeof layer.digest !== "string" ||
        typeof layer.mediaType !== "string" ||
        typeof layer.size !== "number"
      ) {
        throw new Error(`Invalid layer[${String(index)}] in OCI manifest.`);
      }
      const hex = parseSha256Hex(layer.digest, `layer[${String(index)}]`);
      const bytes = await readFile(
        path.join(extractDir, "blobs", "sha256", hex),
      );
      const actualDigest = sha256Digest(bytes);
      if (actualDigest !== layer.digest || bytes.byteLength !== layer.size) {
        throw new Error(
          `Layer[${String(index)}] integrity mismatch inside archive.`,
        );
      }
      layers.push({
        mediaType: layer.mediaType,
        digest: layer.digest,
        size: layer.size,
        isGzip: isGzipBuffer(bytes),
      });
    }

    const dockerManifest: unknown = JSON.parse(
      await readFile(path.join(extractDir, "manifest.json"), "utf8"),
    );
    if (
      !Array.isArray(dockerManifest) ||
      dockerManifest.length !== 1 ||
      !isRecord(dockerManifest[0])
    ) {
      throw new Error("Invalid Docker manifest.json in archive.");
    }
    const entry = dockerManifest[0];
    const dockerManifestRepoTags = Array.isArray(entry.RepoTags)
      ? entry.RepoTags.filter((tag): tag is string => typeof tag === "string")
      : [];
    const dockerManifestConfigPath =
      typeof entry.Config === "string" ? entry.Config : "";
    const dockerManifestLayers = Array.isArray(entry.Layers)
      ? entry.Layers.filter((item): item is string => typeof item === "string")
      : [];

    return {
      ociLayoutVersion: ociLayout.imageLayoutVersion,
      indexPlatform,
      indexRefName,
      indexContainerdImageName,
      imageId,
      platformManifestDigest: actualManifestDigest,
      platformManifestByteLength: manifestBytes.byteLength,
      layers,
      dockerManifestRepoTags,
      dockerManifestConfigPath,
      dockerManifestLayers,
    };
  } finally {
    await rm(extractDir, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

/**
 * Builds the Hub production image from the root `Dockerfile`, packages it into a
 * dual-compatible `.oci.tar`, loads it into the local Docker daemon via `docker load`,
 * and verifies image digest (`imageId` on overlay2 or `platformManifestDigest` on
 * containerd), platform, and OCI metadata labels.
 */
export async function buildAndLoadNativeHubArchive(options: {
  readonly workspaceRoot: string;
  readonly dockerfilePath?: string | undefined;
  readonly platform: HubPlatform;
  readonly localTag: string;
  readonly batchDir: string;
  readonly relativeArchivePath: string;
  readonly expectedOciLabels?: Readonly<Record<string, string>> | undefined;
  readonly runCommand?: CommandRunner | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): Promise<HubPlatformCandidate> {
  const runCommand = options.runCommand ?? defaultCommandRunner;
  const dockerfilePath =
    options.dockerfilePath ?? path.join(options.workspaceRoot, "Dockerfile");
  const outputArchivePath = path.resolve(
    options.batchDir,
    options.relativeArchivePath,
  );
  const archInfo = platformToExpectedArch(options.platform);
  const stagingRoot = await mkdtemp(
    path.join(os.tmpdir(), "star-hub-oci-build-"),
  );
  const rawTarPath = path.join(stagingRoot, "raw.oci.tar");

  try {
    const driver = await detectBuildxDriver({
      runCommand,
      cwd: options.workspaceRoot,
      env: options.env,
    });

    if (driver === "docker") {
      await runChecked(
        runCommand,
        "docker",
        [
          "buildx",
          "build",
          "--platform",
          options.platform,
          "--provenance=false",
          "--sbom=false",
          "-t",
          options.localTag,
          "--load",
          "-f",
          dockerfilePath,
          options.workspaceRoot,
        ],
        {
          cwd: options.workspaceRoot,
          env: options.env,
          timeoutMs: 600_000,
        },
      );
      await runChecked(
        runCommand,
        "docker",
        ["save", "-o", rawTarPath, options.localTag],
        {
          cwd: options.workspaceRoot,
          env: options.env,
          timeoutMs: 300_000,
        },
      );
    } else {
      await runChecked(
        runCommand,
        "docker",
        [
          "buildx",
          "build",
          "--platform",
          options.platform,
          "--provenance=false",
          "--sbom=false",
          "--output",
          `type=oci,dest=${rawTarPath}`,
          "-f",
          dockerfilePath,
          options.workspaceRoot,
        ],
        {
          cwd: options.workspaceRoot,
          env: options.env,
          timeoutMs: 600_000,
        },
      );
    }

    const normalized = await normalizeOciArchive({
      rawTarPath,
      outputArchivePath,
      platform: options.platform,
      localTag: options.localTag,
      workDir: path.join(stagingRoot, "normalize"),
      expectedOciLabels: options.expectedOciLabels,
      runCommand,
    });

    const loadResult = await runChecked(
      runCommand,
      "docker",
      ["load", "-i", outputArchivePath],
      {
        cwd: options.workspaceRoot,
        env: options.env,
        timeoutMs: 300_000,
      },
    );

    const loadedIdMatch = /Loaded image ID:\s*(sha256:[0-9a-f]{64})/iu.exec(
      loadResult.stdout,
    );
    const escapedLocalTag = options.localTag.replace(
      /[.*+?^${}()|[\]\\]/gu,
      "\\$&",
    );
    const hasLoadedImageTag = new RegExp(
      `Loaded image:.*${escapedLocalTag}`,
      "iu",
    ).test(loadResult.stdout);
    if (loadedIdMatch?.[1] !== undefined && !hasLoadedImageTag) {
      await runChecked(
        runCommand,
        "docker",
        ["tag", loadedIdMatch[1], options.localTag],
        {
          cwd: options.workspaceRoot,
          env: options.env,
          timeoutMs: 30_000,
        },
      );
    }

    const inspectResult = await runChecked(
      runCommand,
      "docker",
      [
        "image",
        "inspect",
        "--format",
        '{{.Id}}|{{.Os}}/{{.Architecture}}|{{index .Config.Labels "org.opencontainers.image.source"}}|{{index .Config.Labels "org.opencontainers.image.licenses"}}',
        options.localTag,
      ],
      {
        cwd: options.workspaceRoot,
        env: options.env,
        timeoutMs: 30_000,
      },
    );

    const [
      loadedImageId = "",
      loadedPlatform = "",
      loadedSourceLabel = "",
      loadedLicenseLabel = "",
    ] = inspectResult.stdout.trim().split("|");

    if (
      loadedImageId !== normalized.imageId &&
      loadedImageId !== normalized.platformManifestDigest
    ) {
      throw new Error(
        `Loaded Docker image ID mismatch for '${options.localTag}': expected ${normalized.imageId} (or platform manifest ${normalized.platformManifestDigest}), observed '${loadedImageId}'.`,
      );
    }
    if (loadedPlatform !== "/" && loadedPlatform !== options.platform) {
      throw new Error(
        `Loaded Docker image platform mismatch for '${options.localTag}': expected ${options.platform}, observed '${loadedPlatform}'.`,
      );
    }
    if (options.expectedOciLabels !== undefined) {
      const expectedSource =
        options.expectedOciLabels["org.opencontainers.image.source"];
      const expectedLicense =
        options.expectedOciLabels["org.opencontainers.image.licenses"];
      if (
        expectedSource !== undefined &&
        loadedSourceLabel !== expectedSource
      ) {
        throw new Error(
          `Loaded Docker image source label mismatch for '${options.localTag}': expected '${expectedSource}', observed '${loadedSourceLabel}'.`,
        );
      }
      if (
        expectedLicense !== undefined &&
        loadedLicenseLabel !== expectedLicense
      ) {
        throw new Error(
          `Loaded Docker image licenses label mismatch for '${options.localTag}': expected '${expectedLicense}', observed '${loadedLicenseLabel}'.`,
        );
      }
    }

    return {
      platform: options.platform,
      os: archInfo.os,
      architecture: archInfo.architecture,
      expectedNodeArch: archInfo.expectedNodeArch,
      relativeArchivePath: options.relativeArchivePath,
      archiveByteLength: normalized.archiveByteLength,
      archiveSha256: normalized.archiveSha256,
      localTag: options.localTag,
      imageId: normalized.imageId,
      platformManifestDigest: normalized.platformManifestDigest,
      platformManifestByteLength: normalized.platformManifestByteLength,
    };
  } finally {
    await rm(stagingRoot, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

/**
 * Copies a source file to `destinationPath` via a sibling temp file and rename.
 */
export async function copyFileAtomic(
  sourcePath: string,
  destinationPath: string,
): Promise<void> {
  await mkdir(path.dirname(destinationPath), { recursive: true });
  const tempPath = `${destinationPath}.tmp.${String(process.pid)}.${String(Date.now())}`;
  await copyFile(sourcePath, tempPath);
  await rename(tempPath, destinationPath);
}
