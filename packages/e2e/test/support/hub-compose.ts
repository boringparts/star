import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import {
  readVerifiedHubCandidates,
  selectHubCandidateForPlatform,
  type HubNodeArch,
  type HubPlatform,
  type HubPlatformCandidate,
  type HubVerifyPlatformMode,
  type VerifiedHubCandidates,
  type VerifiedHubPlatformCandidate,
} from "@star/tooling-config/hub-candidates";

export type HubRunMode = "e2e" | "live";

export type ComposePortSummary = {
  readonly hostIp: string;
  readonly target: number;
  readonly published: string;
};

export type ComposeVolumeSummary = {
  readonly type: string;
  readonly source: string;
  readonly target: string;
};

export type ComposeConfigSummary = {
  readonly image: string;
  readonly hasBuild: boolean;
  readonly ports: readonly ComposePortSummary[];
  readonly volumes: readonly ComposeVolumeSummary[];
  readonly declaredVolumes: readonly string[];
  readonly hasHealthcheck: boolean;
  readonly healthcheckTest: readonly string[];
  readonly environmentKeys: readonly string[];
};

export type IsolatedComposeWorkspace = {
  readonly composeDir: string;
  readonly composePath: string;
  readonly cleanup: () => Promise<void>;
};

export type HubDockerCommandOutput = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type HubDockerCommandRunner = (
  args: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
  timeoutMs?: number,
  cwd?: string,
) => Promise<HubDockerCommandOutput>;

export type HubRuntimeIdentityCheckResult = {
  readonly instance: string;
  readonly containerId: string;
  readonly expectedImageId: string;
  readonly observedImageId: string;
  readonly expectedPlatform: HubPlatform;
  readonly expectedNodeArch: HubNodeArch;
  readonly observedPlatform: string;
  readonly observedNodeArch: string;
  readonly expectedServiceName: "@star/api";
  readonly observedServiceName: string;
  readonly expectedServiceVersion: string;
  readonly observedServiceVersion: string;
  readonly platformManifestDigest: string;
  readonly localTag: string;
  readonly verifiedAt: string;
};

export type DualHubInstanceAssignment = {
  readonly platformMode: HubVerifyPlatformMode;
  readonly hubA: VerifiedHubPlatformCandidate;
  readonly hubB: VerifiedHubPlatformCandidate;
};

export type DualHubInstanceIdentityEntry = {
  readonly candidate: HubPlatformCandidate;
  readonly identity: HubRuntimeIdentityCheckResult;
};

export type ContainerRuntimeEvidence = {
  readonly containerId: string;
  readonly idOutput: string;
  readonly pid1CommandLine: string;
  readonly dataDirListing: string;
  readonly sqliteExists: boolean;
  readonly inspectUser: string;
  readonly healthStatus: string;
};

export type RunningHub = {
  readonly instanceName: string;
  readonly projectName: string;
  readonly composeDir: string;
  readonly composePath: string;
  readonly defaultConfig: ComposeConfigSummary;
  readonly candidate: HubPlatformCandidate;
  readonly productVersion: string;
  readonly imageTag: string;
  readonly hubImageId: string;
  readonly platformManifestDigest: string;
  readonly bindHost: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly ingestToken: string;
  readonly readToken: string;
  readonly getContainerId: () => string;
  readonly getRuntimeIdentityChecks: () => {
    readonly startup: HubRuntimeIdentityCheckResult;
    readonly afterRestart?: HubRuntimeIdentityCheckResult;
  };
  readonly inspectRuntimeEvidence: () => Promise<ContainerRuntimeEvidence>;
  readonly stopGracefully: (timeoutSeconds?: number) => Promise<{
    readonly status: string;
    readonly exitCode: number;
    readonly oomKilled: boolean;
  }>;
  readonly restart: () => Promise<void>;
  readonly waitForReady: (timeoutMs?: number) => Promise<void>;
  readonly captureDiagnostics: (reason: string) => Promise<string>;
  readonly cleanup: () => Promise<void>;
};

type ComposePsEntry = {
  readonly ID?: string;
  readonly State?: string;
  readonly Health?: string;
  readonly Service?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toComposePsEntry(value: unknown): ComposePsEntry {
  if (!isRecord(value)) {
    return {};
  }
  return {
    ...(typeof value.ID === "string" ? { ID: value.ID } : {}),
    ...(typeof value.State === "string" ? { State: value.State } : {}),
    ...(typeof value.Health === "string" ? { Health: value.Health } : {}),
    ...(typeof value.Service === "string" ? { Service: value.Service } : {}),
  };
}

/** Executes a Docker CLI invocation with captured output and timeout protection. */
export async function runDockerCommand(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  timeoutMs = 180_000,
  cwd = process.cwd(),
): Promise<HubDockerCommandOutput> {
  return await new Promise<HubDockerCommandOutput>((resolve, reject) => {
    const child = spawn("docker", [...args], {
      cwd,
      env,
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
            `docker ${args.join(" ")} timed out after ${String(timeoutMs)}ms\n${stderr}`,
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

/** Inspects the Docker daemon image ID (`sha256:...`) for a local image tag. */
export async function inspectDockerImageId(
  imageTag: string,
  runDocker: HubDockerCommandRunner = runDockerCommand,
): Promise<string> {
  const inspectImageRes = await runDocker(
    ["image", "inspect", "--format", "{{.Id}}", imageTag],
    process.env,
    15_000,
  );
  if (inspectImageRes.exitCode !== 0) {
    throw new Error(
      `docker image inspect failed for ${imageTag}:\n${inspectImageRes.stderr}`,
    );
  }
  const hubImageId = inspectImageRes.stdout.trim();
  if (!hubImageId.startsWith("sha256:")) {
    throw new Error(
      `Unexpected docker image ID for ${imageTag}: '${hubImageId}'`,
    );
  }
  return hubImageId;
}

/** Checks whether a Docker image tag currently exists in the local daemon. */
export async function dockerImageExists(
  imageTag: string,
  runDocker: HubDockerCommandRunner = runDockerCommand,
): Promise<boolean> {
  const res = await runDocker(
    ["image", "inspect", "--format", "{{.Id}}", imageTag],
    process.env,
    10_000,
  );
  return res.exitCode === 0;
}

/**
 * Verifies a running Hub container against its expected candidate `imageId`,
 * Linux OS platform, Node CPU architecture, and `@star/api` package version.
 * Throws a diagnostic error naming the specific instance, expected values, and
 * observed values on any mismatch or probe failure.
 */
export async function verifyHubContainerIdentity(options: {
  readonly instanceName: string;
  readonly containerId: string;
  readonly candidate: HubPlatformCandidate;
  readonly expectedProductVersion: string;
  readonly runDocker?: HubDockerCommandRunner | undefined;
}): Promise<HubRuntimeIdentityCheckResult> {
  const runDocker = options.runDocker ?? runDockerCommand;
  const { instanceName, containerId, candidate, expectedProductVersion } =
    options;

  if (containerId.trim().length === 0) {
    throw new Error(
      `Hub instance '${instanceName}' runtime identity check failed: missing running container ID (expected imageId=${candidate.imageId}, platform=${candidate.platform}, arch=${candidate.expectedNodeArch}, version=${expectedProductVersion}).`,
    );
  }

  const inspectImageRes = await runDocker(
    ["inspect", "--format", "{{.Image}}", containerId],
    process.env,
    15_000,
  );
  if (inspectImageRes.exitCode !== 0) {
    throw new Error(
      `Hub instance '${instanceName}' runtime identity check failed: docker inspect failed for container '${containerId}' (expected imageId=${candidate.imageId}): ${inspectImageRes.stderr.trim() || inspectImageRes.stdout.trim()}`,
    );
  }
  const observedImageId = inspectImageRes.stdout.trim();
  if (observedImageId !== candidate.imageId) {
    throw new Error(
      `Hub instance '${instanceName}' image ID mismatch: expected '${candidate.imageId}' (platform=${candidate.platform}, manifest=${candidate.platformManifestDigest}), observed '${observedImageId}'.`,
    );
  }

  const execRes = await runDocker(
    [
      "exec",
      containerId,
      "node",
      "-e",
      'const p = require("./package.json"); process.stdout.write(JSON.stringify({ platform: process.platform, arch: process.arch, name: p.name, version: p.version }));',
    ],
    process.env,
    30_000,
  );
  if (execRes.exitCode !== 0) {
    throw new Error(
      `Hub instance '${instanceName}' runtime probe failed: docker exec failed for container '${containerId}' (expected platform=linux, arch=${candidate.expectedNodeArch}, package=@star/api@${expectedProductVersion}): ${execRes.stderr.trim() || execRes.stdout.trim()}`,
    );
  }

  let probe: unknown;
  try {
    probe = JSON.parse(execRes.stdout) as unknown;
  } catch (error) {
    throw new Error(
      `Hub instance '${instanceName}' runtime probe returned invalid JSON from container '${containerId}' (expected platform=linux, arch=${candidate.expectedNodeArch}, package=@star/api@${expectedProductVersion}): ${error instanceof Error ? error.message : String(error)}; raw='${execRes.stdout}'`,
      { cause: error },
    );
  }
  if (!isRecord(probe)) {
    throw new Error(
      `Hub instance '${instanceName}' runtime probe returned non-object payload from container '${containerId}': '${execRes.stdout}'.`,
    );
  }

  const observedPlatform =
    typeof probe.platform === "string"
      ? probe.platform
      : String(probe.platform);
  const observedNodeArch =
    typeof probe.arch === "string" ? probe.arch : String(probe.arch);
  const observedServiceName =
    typeof probe.name === "string" ? probe.name : String(probe.name);
  const observedServiceVersion =
    typeof probe.version === "string" ? probe.version : String(probe.version);

  if (observedPlatform !== "linux") {
    throw new Error(
      `Hub instance '${instanceName}' OS platform mismatch: expected 'linux', observed '${observedPlatform}'.`,
    );
  }
  if (observedNodeArch !== candidate.expectedNodeArch) {
    throw new Error(
      `Hub instance '${instanceName}' Node architecture mismatch for '${candidate.platform}': expected '${candidate.expectedNodeArch}', observed '${observedNodeArch}'.`,
    );
  }
  if (observedServiceName !== "@star/api") {
    throw new Error(
      `Hub instance '${instanceName}' service package name mismatch: expected '@star/api', observed '${observedServiceName}'.`,
    );
  }
  if (observedServiceVersion !== expectedProductVersion) {
    throw new Error(
      `Hub instance '${instanceName}' service version mismatch: expected '${expectedProductVersion}', observed '${observedServiceVersion}'.`,
    );
  }

  return {
    instance: instanceName,
    containerId,
    expectedImageId: candidate.imageId,
    observedImageId,
    expectedPlatform: candidate.platform,
    expectedNodeArch: candidate.expectedNodeArch,
    observedPlatform,
    observedNodeArch,
    expectedServiceName: "@star/api",
    observedServiceName,
    expectedServiceVersion: expectedProductVersion,
    observedServiceVersion,
    platformManifestDigest: candidate.platformManifestDigest,
    localTag: candidate.localTag,
    verifiedAt: new Date().toISOString(),
  };
}

/**
 * Assigns Hub candidate images to `hubA` and `hubB`. In `native` mode both
 * instances share the host platform candidate; in `dual` mode `hubA` is forced
 * to `linux/amd64` and `hubB` is forced to `linux/arm64` with distinct digests
 * and a multi-arch OCI index digest.
 */
export function allocateDualHubInstanceCandidates(
  candidates: VerifiedHubCandidates,
): DualHubInstanceAssignment {
  if (candidates.platformMode === "native") {
    const nativeCandidate = selectHubCandidateForPlatform(candidates);
    return {
      platformMode: "native",
      hubA: nativeCandidate,
      hubB: nativeCandidate,
    };
  }

  const multiArchIndexDigest =
    candidates.multiArchIndexDigest ?? candidates.manifest.multiArchIndexDigest;
  if (multiArchIndexDigest === undefined) {
    throw new Error(
      "Dual-platform Hub allocation failed: hub-candidates.json is missing required multiArchIndexDigest.",
    );
  }

  const hubA = candidates.platforms.find(
    (entry) => entry.platform === "linux/amd64",
  );
  if (hubA === undefined) {
    throw new Error(
      `Dual-platform Hub allocation failed for instance 'hubA': missing required 'linux/amd64' candidate in hub-candidates.json (available: ${candidates.platforms.map((entry) => entry.platform).join(", ") || "none"}).`,
    );
  }

  const hubB = candidates.platforms.find(
    (entry) => entry.platform === "linux/arm64",
  );
  if (hubB === undefined) {
    throw new Error(
      `Dual-platform Hub allocation failed for instance 'hubB': missing required 'linux/arm64' candidate in hub-candidates.json (available: ${candidates.platforms.map((entry) => entry.platform).join(", ") || "none"}).`,
    );
  }

  if (hubA.imageId === hubB.imageId) {
    throw new Error(
      `Dual-platform Hub allocation failed: instances 'hubA' (linux/amd64) and 'hubB' (linux/arm64) must not share identical imageId '${hubA.imageId}'.`,
    );
  }
  if (hubA.platformManifestDigest === hubB.platformManifestDigest) {
    throw new Error(
      `Dual-platform Hub allocation failed: instances 'hubA' (linux/amd64) and 'hubB' (linux/arm64) must not share identical platformManifestDigest '${hubA.platformManifestDigest}'.`,
    );
  }

  return {
    platformMode: "dual",
    hubA,
    hubB,
  };
}

/**
 * Verifies startup or post-restart runtime identity checks across both `hubA` and
 * `hubB`, enforcing distinct `linux/amd64` (`x64`) and `linux/arm64` (`arm64`)
 * execution and distinct image/manifest digests in `dual` mode.
 */
export function verifyDualHubInstanceIdentities(options: {
  readonly platformMode: HubVerifyPlatformMode;
  readonly expectedProductVersion: string;
  readonly hubA: DualHubInstanceIdentityEntry;
  readonly hubB: DualHubInstanceIdentityEntry;
}): {
  readonly hubA: HubRuntimeIdentityCheckResult;
  readonly hubB: HubRuntimeIdentityCheckResult;
} {
  for (const [label, entry] of [
    ["hubA", options.hubA],
    ["hubB", options.hubB],
  ] as const) {
    const { candidate, identity } = entry;
    if (identity.instance !== label) {
      throw new Error(
        `Hub instance '${label}' identity record mismatch: expected instance '${label}', got '${identity.instance}'.`,
      );
    }
    if (identity.expectedPlatform !== candidate.platform) {
      throw new Error(
        `Hub instance '${label}' platform assignment mismatch: expected '${candidate.platform}', recorded '${identity.expectedPlatform}'.`,
      );
    }
    if (identity.observedPlatform !== "linux") {
      throw new Error(
        `Hub instance '${label}' (${candidate.platform}) OS platform mismatch: expected 'linux', observed '${identity.observedPlatform}'.`,
      );
    }
    if (identity.observedNodeArch !== candidate.expectedNodeArch) {
      throw new Error(
        `Hub instance '${label}' (${candidate.platform}) runtime architecture mismatch: expected '${candidate.expectedNodeArch}', observed '${identity.observedNodeArch}'.`,
      );
    }
    if (identity.observedImageId !== candidate.imageId) {
      throw new Error(
        `Hub instance '${label}' (${candidate.platform}) image ID mismatch: expected '${candidate.imageId}', observed '${identity.observedImageId}'.`,
      );
    }
    if (identity.platformManifestDigest !== candidate.platformManifestDigest) {
      throw new Error(
        `Hub instance '${label}' (${candidate.platform}) platform manifest digest mismatch: expected '${candidate.platformManifestDigest}', recorded '${identity.platformManifestDigest}'.`,
      );
    }
    if (identity.observedServiceVersion !== options.expectedProductVersion) {
      throw new Error(
        `Hub instance '${label}' (${candidate.platform}) service version mismatch: expected '${options.expectedProductVersion}', observed '${identity.observedServiceVersion}'.`,
      );
    }
  }

  if (options.platformMode === "dual") {
    if (options.hubA.candidate.platform !== "linux/amd64") {
      throw new Error(
        `Dual-platform verification requires instance 'hubA' to run 'linux/amd64', got '${options.hubA.candidate.platform}'.`,
      );
    }
    if (options.hubB.candidate.platform !== "linux/arm64") {
      throw new Error(
        `Dual-platform verification requires instance 'hubB' to run 'linux/arm64', got '${options.hubB.candidate.platform}'.`,
      );
    }
    if (
      options.hubA.identity.observedNodeArch ===
      options.hubB.identity.observedNodeArch
    ) {
      throw new Error(
        `Dual-platform Hub runtime verification failed: instances 'hubA' (${options.hubA.candidate.platform}) and 'hubB' (${options.hubB.candidate.platform}) must run distinct CPU architectures, but both observed '${options.hubA.identity.observedNodeArch}'.`,
      );
    }
    if (
      options.hubA.identity.observedNodeArch !== "x64" ||
      options.hubB.identity.observedNodeArch !== "arm64"
    ) {
      throw new Error(
        `Dual-platform Hub runtime verification failed: expected hubA='x64' (linux/amd64) and hubB='arm64' (linux/arm64), observed hubA='${options.hubA.identity.observedNodeArch}' and hubB='${options.hubB.identity.observedNodeArch}'.`,
      );
    }
    if (
      options.hubA.identity.observedImageId ===
      options.hubB.identity.observedImageId
    ) {
      throw new Error(
        `Dual-platform Hub runtime verification failed: instances 'hubA' (linux/amd64) and 'hubB' (linux/arm64) ran identical imageId '${options.hubA.identity.observedImageId}'.`,
      );
    }
    if (
      options.hubA.identity.platformManifestDigest ===
      options.hubB.identity.platformManifestDigest
    ) {
      throw new Error(
        `Dual-platform Hub runtime verification failed: instances 'hubA' (linux/amd64) and 'hubB' (linux/arm64) reported identical platformManifestDigest '${options.hubA.identity.platformManifestDigest}'.`,
      );
    }
  }

  return {
    hubA: options.hubA.identity,
    hubB: options.hubB.identity,
  };
}

/**
 * Builds a `Record` of environment variables for standalone `compose.yaml` invocations
 * with all `STAR_HUB_*` and `DOCKER_DEFAULT_PLATFORM` overrides cleared unless
 * explicitly specified in `overrides`.
 */
export function makeStandaloneComposeEnv(
  overrides: Readonly<Record<string, string | undefined>> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.STAR_HUB_IMAGE;
  delete env.STAR_HUB_BIND_HOST;
  delete env.STAR_HUB_PORT;
  delete env.STAR_HUB_DB_PATH;
  delete env.STAR_HUB_INGEST_TOKEN;
  delete env.STAR_HUB_READ_TOKEN;
  delete env.DOCKER_DEFAULT_PLATFORM;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

/**
 * Copies the verified candidate `compose/compose.yaml` into a fresh empty
 * temporary directory outside the repository workspace (with no source code,
 * `Dockerfile`, or `node_modules`).
 */
export async function prepareIsolatedComposeWorkspace(options?: {
  readonly sourceComposePath?: string | undefined;
  readonly batchDir?: string | undefined;
  readonly prefix?: string | undefined;
}): Promise<IsolatedComposeWorkspace> {
  const prefix = options?.prefix ?? "star-hub-compose-";
  const sourceComposePath =
    options?.sourceComposePath ??
    (await readVerifiedHubCandidates(options?.batchDir)).composePath;
  const composeDir = await mkdtemp(path.join(os.tmpdir(), prefix));
  const composePath = path.join(composeDir, "compose.yaml");
  try {
    await copyFile(sourceComposePath, composePath);
    return {
      composeDir,
      composePath,
      cleanup: async () => {
        await rm(composeDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(composeDir, { recursive: true, force: true }).catch(
      () => undefined,
    );
    throw error;
  }
}

/**
 * Runs `docker compose -f <composePath> -p <projectName> config --format json`
 * inside the isolated Compose directory and extracts normalized service facts.
 */
export async function inspectComposeConfig(options: {
  readonly composePath: string;
  readonly projectName: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<ComposeConfigSummary> {
  const composeDir = path.dirname(options.composePath);
  const configResult = await runDockerCommand(
    [
      "compose",
      "-f",
      options.composePath,
      "-p",
      options.projectName,
      "config",
      "--format",
      "json",
    ],
    options.env ?? makeStandaloneComposeEnv(),
    30_000,
    composeDir,
  );
  if (configResult.exitCode !== 0) {
    throw new Error(
      `docker compose config failed:\n${configResult.stdout}\n${configResult.stderr}`,
    );
  }

  const parsed: unknown = JSON.parse(configResult.stdout);
  assert.ok(
    isRecord(parsed),
    "Expected JSON object from docker compose config",
  );
  const services = isRecord(parsed.services) ? parsed.services : undefined;
  assert.ok(services !== undefined, "Missing services in compose config");
  const hub = isRecord(services.hub) ? services.hub : undefined;
  assert.ok(hub !== undefined, "Missing services.hub in compose config");

  const image = typeof hub.image === "string" ? hub.image : "";
  const hasBuild =
    "build" in hub && hub.build !== undefined && hub.build !== null;

  const ports: ComposePortSummary[] = [];
  if (Array.isArray(hub.ports)) {
    for (const entry of hub.ports) {
      if (isRecord(entry)) {
        ports.push({
          hostIp: typeof entry.host_ip === "string" ? entry.host_ip : "",
          target: typeof entry.target === "number" ? entry.target : 0,
          published:
            typeof entry.published === "string" ||
            typeof entry.published === "number"
              ? String(entry.published)
              : "",
        });
      }
    }
  }

  const volumes: ComposeVolumeSummary[] = [];
  if (Array.isArray(hub.volumes)) {
    for (const entry of hub.volumes) {
      if (isRecord(entry)) {
        volumes.push({
          type: typeof entry.type === "string" ? entry.type : "",
          source: typeof entry.source === "string" ? entry.source : "",
          target: typeof entry.target === "string" ? entry.target : "",
        });
      }
    }
  }

  const declaredVolumes = isRecord(parsed.volumes)
    ? Object.keys(parsed.volumes)
    : [];
  const healthcheck = isRecord(hub.healthcheck) ? hub.healthcheck : undefined;
  const healthcheckTest =
    healthcheck !== undefined && Array.isArray(healthcheck.test)
      ? healthcheck.test.filter(
          (item): item is string => typeof item === "string",
        )
      : [];
  const environmentKeys = isRecord(hub.environment)
    ? Object.keys(hub.environment)
    : [];

  return {
    image,
    hasBuild,
    ports,
    volumes,
    declaredVolumes,
    hasHealthcheck: healthcheck !== undefined,
    healthcheckTest,
    environmentKeys,
  };
}

/**
 * Asserts the standalone deployment defaults required of root `compose.yaml`
 * when no `STAR_HUB_*` environment variables are provided.
 */
export function assertStandaloneComposeDefaults(
  config: ComposeConfigSummary,
): void {
  assert.equal(
    config.image,
    "ghcr.io/boringparts/star-hub:latest",
    `Expected default compose image ghcr.io/boringparts/star-hub:latest, got '${config.image}'`,
  );
  assert.equal(
    config.hasBuild,
    false,
    "Standalone compose.yaml must not declare a build block",
  );
  assert.ok(
    config.ports.some(
      (port) =>
        port.hostIp === "127.0.0.1" &&
        port.target === 4310 &&
        port.published === "4310",
    ),
    `Expected default loopback port binding 127.0.0.1:4310->4310, got ${JSON.stringify(config.ports)}`,
  );
  assert.ok(
    config.volumes.some(
      (volume) =>
        volume.type === "volume" &&
        volume.source === "hub_data" &&
        volume.target === "/data",
    ),
    `Expected persistent volume hub_data:/data, got ${JSON.stringify(config.volumes)}`,
  );
  assert.ok(
    config.declaredVolumes.includes("hub_data"),
    `Expected top-level declared volume hub_data, got ${JSON.stringify(config.declaredVolumes)}`,
  );
  assert.equal(
    config.hasHealthcheck,
    true,
    "Expected healthcheck configuration on services.hub",
  );
  assert.ok(
    config.healthcheckTest.join(" ").includes("/healthz"),
    `Expected /healthz probe in compose healthcheck, got ${JSON.stringify(config.healthcheckTest)}`,
  );
  for (const requiredEnv of [
    "STAR_HUB_INGEST_TOKEN",
    "STAR_HUB_READ_TOKEN",
    "STAR_HUB_DB_PATH",
  ]) {
    assert.ok(
      config.environmentKeys.includes(requiredEnv),
      `Expected ${requiredEnv} in services.hub.environment`,
    );
  }
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let redacted = text;
  for (const secret of secrets) {
    if (secret.length > 0) {
      redacted = redacted.replaceAll(secret, "[REDACTED]");
    }
  }
  return redacted;
}

async function resolveComposeBindHost(): Promise<string> {
  const override = process.env.STAR_TEST_HUB_BIND_HOST?.trim();
  if (override !== undefined && override.length > 0) {
    return override;
  }

  // Inside a DevContainer using host docker.sock (DooD), published host ports bind on the Docker
  // bridge gateway rather than the devcontainer loopback namespace.
  if (existsSync("/.dockerenv")) {
    const hostname = process.env.HOSTNAME?.trim() || os.hostname();
    if (hostname.length > 0) {
      const inspected = await runDockerCommand(
        [
          "inspect",
          hostname,
          "--format",
          "{{range .NetworkSettings.Networks}}{{.Gateway}}\n{{end}}",
        ],
        process.env,
        10_000,
      );
      if (inspected.exitCode === 0) {
        const gateway = inspected.stdout
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .find((line) => line.length > 0);
        if (gateway !== undefined) {
          return gateway;
        }
      }
    }
  }

  return "127.0.0.1";
}

async function allocateCandidatePort(bindHost: string): Promise<number> {
  if (bindHost !== "127.0.0.1") {
    return 41_000 + Math.floor(Math.random() * 18_000);
  }
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => {
          reject(new Error("Failed to allocate ephemeral TCP port."));
        });
        return;
      }
      const allocatedPort = address.port;
      server.close((error) => {
        if (error !== undefined) {
          reject(error);
          return;
        }
        resolve(allocatedPort);
      });
    });
  });
}

function parseComposePsJson(rawOutput: string): ComposePsEntry[] {
  const trimmed = rawOutput.trim();
  if (trimmed.length === 0) {
    return [];
  }
  if (trimmed.startsWith("[")) {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed.map(toComposePsEntry) : [];
  }
  return trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => toComposePsEntry(JSON.parse(line)));
}

function sanitizeProjectSegment(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_-]+/gu, "-");
}

/**
 * Starts an isolated Hub Docker Compose stack by copying the verified candidate
 * `compose/compose.yaml` into a fresh empty temporary directory, overriding
 * `STAR_HUB_IMAGE` with the prepared local candidate (`--pull never --no-build`),
 * and verifying running container image ID, architecture, and `@star/api` version.
 *
 * Cleanup tears down only this Compose project and its temp directory and never
 * removes the shared candidate Docker image.
 */
export async function startIsolatedHubCompose(options: {
  readonly mode: HubRunMode;
  readonly instanceName?: string | undefined;
  readonly candidate?: HubPlatformCandidate | undefined;
  readonly productVersion?: string | undefined;
  readonly sourceComposePath?: string | undefined;
  readonly batchDir?: string | undefined;
  readonly ingestToken?: string | undefined;
  readonly readToken?: string | undefined;
  readonly readyTimeoutMs?: number | undefined;
}): Promise<RunningHub> {
  const suffix = `${String(process.pid)}-${randomBytes(3).toString("hex")}`;
  const instanceName = options.instanceName ?? `hub-${options.mode}-${suffix}`;
  const projectName = `star-hub-${options.mode}-${sanitizeProjectSegment(instanceName)}-${suffix}`;
  const ingestToken =
    options.ingestToken ?? `hub-ingest-${randomBytes(18).toString("hex")}`;
  const readToken =
    options.readToken ?? `hub-read-${randomBytes(18).toString("hex")}`;
  const secrets = [ingestToken, readToken];
  const bindHost = await resolveComposeBindHost();

  let candidate: HubPlatformCandidate;
  let productVersion: string;
  let sourceComposePath: string;
  if (
    options.candidate !== undefined &&
    options.productVersion !== undefined &&
    options.sourceComposePath !== undefined
  ) {
    candidate = options.candidate;
    productVersion = options.productVersion;
    sourceComposePath = options.sourceComposePath;
  } else {
    const verified = await readVerifiedHubCandidates(options.batchDir);
    candidate = options.candidate ?? selectHubCandidateForPlatform(verified);
    productVersion = options.productVersion ?? verified.productVersion;
    sourceComposePath = options.sourceComposePath ?? verified.composePath;
  }

  const readyTimeoutMs =
    options.readyTimeoutMs ??
    (candidate.expectedNodeArch !== process.arch ? 90_000 : 45_000);

  let composeWorkspace: IsolatedComposeWorkspace | undefined;
  let defaultConfig: ComposeConfigSummary | undefined;
  let activePort = await allocateCandidatePort(bindHost);
  let activeContainerId = "";
  let startupIdentityCheck: HubRuntimeIdentityCheckResult | undefined;
  let afterRestartIdentityCheck: HubRuntimeIdentityCheckResult | undefined;
  let cleanedUp = false;

  const makeComposeEnv = (port: number): Record<string, string | undefined> =>
    makeStandaloneComposeEnv({
      STAR_HUB_IMAGE: candidate.localTag,
      STAR_HUB_BIND_HOST: bindHost,
      STAR_HUB_PORT: String(port),
      STAR_HUB_INGEST_TOKEN: ingestToken,
      STAR_HUB_READ_TOKEN: readToken,
      DOCKER_DEFAULT_PLATFORM: candidate.platform,
    });

  const runCompose = async (
    args: readonly string[],
    port = activePort,
    timeoutMs = 60_000,
  ): Promise<HubDockerCommandOutput> => {
    assert.ok(
      composeWorkspace !== undefined,
      "Expected isolated Compose workspace to be initialized",
    );
    return await runDockerCommand(
      [
        "compose",
        "-f",
        composeWorkspace.composePath,
        "-p",
        projectName,
        ...args,
      ],
      makeComposeEnv(port),
      timeoutMs,
      composeWorkspace.composeDir,
    );
  };

  const captureDiagnostics = async (reason: string): Promise<string> => {
    const [psOut, logsOut, inspectOut] = await Promise.all([
      composeWorkspace !== undefined
        ? runCompose(["ps", "-a"], activePort, 15_000).catch(
            (error: unknown) => ({
              exitCode: 1,
              stdout: "",
              stderr: error instanceof Error ? error.message : String(error),
            }),
          )
        : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }),
      composeWorkspace !== undefined
        ? runCompose(
            ["logs", "--no-color", "--tail=200"],
            activePort,
            15_000,
          ).catch((error: unknown) => ({
            exitCode: 1,
            stdout: "",
            stderr: error instanceof Error ? error.message : String(error),
          }))
        : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }),
      activeContainerId.length > 0
        ? runDockerCommand(
            ["inspect", activeContainerId],
            process.env,
            15_000,
          ).catch((error: unknown) => ({
            exitCode: 1,
            stdout: "",
            stderr: error instanceof Error ? error.message : String(error),
          }))
        : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }),
    ]);

    return redactSecrets(
      [
        `=== Hub Compose Diagnostics (${instanceName} / ${projectName}): ${reason} ===`,
        `baseUrl=http://${bindHost}:${String(activePort)} containerId=${activeContainerId || "<none>"} platform=${candidate.platform} expectedNodeArch=${candidate.expectedNodeArch} expectedImage=${candidate.localTag} (${candidate.imageId})`,
        `--- compose ps ---\n${psOut.stdout}\n${psOut.stderr}`,
        `--- compose logs ---\n${logsOut.stdout}\n${logsOut.stderr}`,
        `--- docker inspect ---\n${inspectOut.stdout}\n${inspectOut.stderr}`,
      ].join("\n"),
      secrets,
    );
  };

  const cleanup = async (): Promise<void> => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    if (composeWorkspace !== undefined) {
      await runCompose(
        ["down", "-v", "--remove-orphans"],
        activePort,
        45_000,
      ).catch(() => undefined);
      await composeWorkspace.cleanup().catch(() => undefined);
    }
  };

  const waitForReady = async (timeoutMs = readyTimeoutMs): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    let lastHealthStatus = "unknown";
    let lastHttpError = "not probed yet";

    while (Date.now() < deadline) {
      const psResult = await runCompose(["ps", "--format", "json"]);
      if (psResult.exitCode === 0) {
        const entries = parseComposePsJson(psResult.stdout);
        const hubEntry = entries[0];
        if (hubEntry?.ID !== undefined && hubEntry.ID.length > 0) {
          activeContainerId = hubEntry.ID;
        }
        lastHealthStatus = hubEntry?.Health ?? hubEntry?.State ?? "missing";
      }

      if (lastHealthStatus === "healthy") {
        try {
          const response = await fetch(
            `http://${bindHost}:${String(activePort)}/healthz`,
            { signal: AbortSignal.timeout(2_500) },
          );
          if (response.status === 200) {
            const rawPayload: unknown = await response.json();
            if (isRecord(rawPayload) && rawPayload.status === "ok") {
              return;
            }
            lastHttpError = `Unexpected /healthz payload: ${JSON.stringify(rawPayload)}`;
          } else {
            lastHttpError = `HTTP ${String(response.status)}`;
          }
        } catch (error) {
          lastHttpError =
            error instanceof Error ? error.message : String(error);
        }
      }

      await new Promise((resolve) => {
        setTimeout(resolve, 350);
      });
    }

    const diagnostics = await captureDiagnostics(
      `Timed out waiting for healthy Hub (dockerHealth=${lastHealthStatus}, http=${lastHttpError})`,
    );
    throw new Error(diagnostics);
  };

  try {
    const inspectImageRes = await runDockerCommand(
      [
        "image",
        "inspect",
        "--format",
        "{{.Id}}|{{.Os}}/{{.Architecture}}",
        candidate.localTag,
      ],
      process.env,
      15_000,
    );
    if (inspectImageRes.exitCode !== 0) {
      throw new Error(
        `docker image inspect failed for ${candidate.localTag}:\n${inspectImageRes.stderr}`,
      );
    }
    const [loadedImageId = "", loadedImagePlatform = ""] =
      inspectImageRes.stdout.trim().split("|");
    if (loadedImageId !== candidate.imageId) {
      throw new Error(
        `Hub instance '${instanceName}' local Docker tag '${candidate.localTag}' ID mismatch before startup: expected '${candidate.imageId}', observed '${loadedImageId}'.`,
      );
    }
    if (loadedImagePlatform !== candidate.platform) {
      throw new Error(
        `Hub instance '${instanceName}' local Docker tag '${candidate.localTag}' platform mismatch before startup: expected '${candidate.platform}', observed '${loadedImagePlatform}'.`,
      );
    }

    composeWorkspace = await prepareIsolatedComposeWorkspace({
      sourceComposePath,
      prefix: "star-hub-compose-",
    });
    defaultConfig = await inspectComposeConfig({
      composePath: composeWorkspace.composePath,
      projectName,
      env: makeStandaloneComposeEnv(),
    });
    assertStandaloneComposeDefaults(defaultConfig);

    let started = false;
    let lastStartError = "";
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) {
        await runCompose(["down", "-v", "--remove-orphans"]).catch(
          () => undefined,
        );
        activePort = await allocateCandidatePort(bindHost);
      }
      const upResult = await runCompose(
        ["up", "-d", "--pull", "never", "--no-build"],
        activePort,
        60_000,
      );
      if (upResult.exitCode === 0) {
        started = true;
        break;
      }
      lastStartError = `${upResult.stdout}\n${upResult.stderr}`;
      if (
        !/port is already allocated|address already in use/iu.test(
          lastStartError,
        )
      ) {
        break;
      }
    }

    if (!started) {
      const diagnostics = await captureDiagnostics(
        `docker compose up failed:\n${lastStartError}`,
      );
      throw new Error(diagnostics);
    }

    await waitForReady(readyTimeoutMs);
    startupIdentityCheck = await verifyHubContainerIdentity({
      instanceName,
      containerId: activeContainerId,
      candidate,
      expectedProductVersion: productVersion,
    });
  } catch (error) {
    await cleanup();
    throw error;
  }

  return {
    instanceName,
    projectName,
    composeDir: composeWorkspace.composeDir,
    composePath: composeWorkspace.composePath,
    defaultConfig,
    candidate,
    productVersion,
    imageTag: candidate.localTag,
    hubImageId: candidate.imageId,
    platformManifestDigest: candidate.platformManifestDigest,
    bindHost,
    port: activePort,
    baseUrl: `http://${bindHost}:${String(activePort)}`,
    ingestToken,
    readToken,
    getContainerId: () => activeContainerId,
    getRuntimeIdentityChecks: () => ({
      startup: startupIdentityCheck,
      ...(afterRestartIdentityCheck !== undefined
        ? { afterRestart: afterRestartIdentityCheck }
        : {}),
    }),
    inspectRuntimeEvidence: async () => {
      assert.ok(
        activeContainerId.length > 0,
        "Expected running Hub container ID",
      );
      const [idRes, pid1Res, dataRes, inspectRes] = await Promise.all([
        runDockerCommand(["exec", activeContainerId, "id"]),
        runDockerCommand([
          "exec",
          activeContainerId,
          "node",
          "-e",
          "const fs = require('node:fs'); process.stdout.write(fs.readFileSync('/proc/1/cmdline', 'utf8').replace(/\\0/g, ' ').trim());",
        ]),
        runDockerCommand(["exec", activeContainerId, "ls", "-la", "/data"]),
        runDockerCommand([
          "inspect",
          "--format",
          "{{.Config.User}}|{{.State.Health.Status}}",
          activeContainerId,
        ]),
      ]);
      assert.equal(idRes.exitCode, 0, idRes.stderr);
      assert.equal(pid1Res.exitCode, 0, pid1Res.stderr);
      assert.equal(dataRes.exitCode, 0, dataRes.stderr);
      assert.equal(inspectRes.exitCode, 0, inspectRes.stderr);

      const [inspectUser = "", healthStatus = ""] = inspectRes.stdout
        .trim()
        .split("|");

      return {
        containerId: activeContainerId,
        idOutput: idRes.stdout.trim(),
        pid1CommandLine: pid1Res.stdout.trim(),
        dataDirListing: dataRes.stdout.trim(),
        sqliteExists: dataRes.stdout.includes("hub.sqlite"),
        inspectUser,
        healthStatus,
      };
    },
    stopGracefully: async (timeoutSeconds = 15) => {
      assert.ok(
        activeContainerId.length > 0,
        "Expected running Hub container ID",
      );
      const stopResult = await runCompose(
        ["stop", "-t", String(timeoutSeconds)],
        activePort,
        (timeoutSeconds + 15) * 1_000,
      );
      if (stopResult.exitCode !== 0) {
        const diagnostics = await captureDiagnostics(
          `docker compose stop failed:\n${stopResult.stderr}`,
        );
        throw new Error(diagnostics);
      }
      const inspectOut = await runDockerCommand([
        "inspect",
        "--format",
        "{{.State.Status}}|{{.State.ExitCode}}|{{.State.OOMKilled}}",
        activeContainerId,
      ]);
      assert.equal(inspectOut.exitCode, 0, inspectOut.stderr);
      const [status = "", rawExitCode = "1", rawOom = "false"] =
        inspectOut.stdout.trim().split("|");
      return {
        status,
        exitCode: Number(rawExitCode),
        oomKilled: rawOom === "true",
      };
    },
    restart: async () => {
      const upResult = await runCompose([
        "up",
        "-d",
        "--pull",
        "never",
        "--no-build",
      ]);
      if (upResult.exitCode !== 0) {
        const diagnostics = await captureDiagnostics(
          `docker compose restart (up -d) failed:\n${upResult.stderr}`,
        );
        throw new Error(diagnostics);
      }
      await waitForReady(readyTimeoutMs);
      afterRestartIdentityCheck = await verifyHubContainerIdentity({
        instanceName,
        containerId: activeContainerId,
        candidate,
        expectedProductVersion: productVersion,
      });
    },
    waitForReady,
    captureDiagnostics,
    cleanup,
  };
}
