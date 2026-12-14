import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

export type BuiltHubCandidateImage = {
  readonly imageTag: string;
  readonly hubImageId: string;
  readonly cleanup: () => Promise<void>;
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
  readonly projectName: string;
  readonly composeDir: string;
  readonly composePath: string;
  readonly defaultConfig: ComposeConfigSummary;
  readonly imageTag: string;
  readonly hubImageId: string;
  readonly bindHost: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly ingestToken: string;
  readonly readToken: string;
  readonly getContainerId: () => string;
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

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);

// Track active container/instance references per local image tag so one instance's
// cleanup never deletes a shared candidate image still used by another instance.
const activeImageUsageCount = new Map<string, number>();
const imagesMarkedForRemoval = new Set<string>();

type CommandOutput = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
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

async function runDockerCommand(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  timeoutMs = 180_000,
  cwd = process.cwd(),
): Promise<CommandOutput> {
  return await new Promise<CommandOutput>((resolve, reject) => {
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

function acquireImageUsage(imageTag: string): void {
  activeImageUsageCount.set(
    imageTag,
    (activeImageUsageCount.get(imageTag) ?? 0) + 1,
  );
}

async function removeDockerImageIfUnused(imageTag: string): Promise<void> {
  const remaining = activeImageUsageCount.get(imageTag) ?? 0;
  if (remaining > 0 || !imagesMarkedForRemoval.has(imageTag)) {
    return;
  }
  imagesMarkedForRemoval.delete(imageTag);
  await runDockerCommand(
    ["image", "rm", "-f", imageTag],
    process.env,
    20_000,
  ).catch(() => undefined);
}

async function releaseImageUsage(imageTag: string): Promise<void> {
  const remaining = Math.max(0, (activeImageUsageCount.get(imageTag) ?? 0) - 1);
  if (remaining > 0) {
    activeImageUsageCount.set(imageTag, remaining);
    return;
  }
  activeImageUsageCount.delete(imageTag);
  await removeDockerImageIfUnused(imageTag);
}

async function requestImageRemoval(imageTag: string): Promise<void> {
  imagesMarkedForRemoval.add(imageTag);
  await removeDockerImageIfUnused(imageTag);
}

async function inspectDockerImageId(imageTag: string): Promise<string> {
  const inspectImageRes = await runDockerCommand(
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
export async function dockerImageExists(imageTag: string): Promise<boolean> {
  const res = await runDockerCommand(
    ["image", "inspect", "--format", "{{.Id}}", imageTag],
    process.env,
    10_000,
  );
  return res.exitCode === 0;
}

/**
 * Builds a `Record` of environment variables for standalone `compose.yaml` invocations
 * with all `STAR_HUB_*` overrides cleared unless explicitly specified in `overrides`.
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
 * Copies root `compose.yaml` into a fresh empty temporary directory outside the
 * repository workspace (with no source code, `Dockerfile`, or `node_modules`).
 */
export async function prepareIsolatedComposeWorkspace(
  prefix = "star-hub-compose-",
): Promise<IsolatedComposeWorkspace> {
  const composeDir = await mkdtemp(path.join(os.tmpdir(), prefix));
  const composePath = path.join(composeDir, "compose.yaml");
  try {
    // verule-ignore-next-code-line package-fs-boundary -- Copy root compose.yaml into an empty temp directory outside the repo to verify standalone deployment.
    await copyFile(path.join(repoRoot, "compose.yaml"), composePath);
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

/**
 * Builds a local Hub candidate image explicitly from the root `Dockerfile`
 * so multiple Compose stacks can share one build and defer image cleanup
 * until all active Hub instances have stopped.
 */
export async function buildHubCandidateImage(options?: {
  readonly imageTag?: string;
  readonly buildTimeoutMs?: number;
}): Promise<BuiltHubCandidateImage> {
  const imageTag =
    options?.imageTag ??
    `star-hub:candidate-${String(process.pid)}-${randomBytes(3).toString("hex")}`;
  const buildTimeoutMs = options?.buildTimeoutMs ?? 300_000;
  const dockerfilePath = path.join(repoRoot, "Dockerfile");

  const buildResult = await runDockerCommand(
    ["build", "-t", imageTag, "-f", dockerfilePath, repoRoot],
    process.env,
    buildTimeoutMs,
    repoRoot,
  );
  if (buildResult.exitCode !== 0) {
    throw new Error(
      `docker build failed for ${imageTag}:\n${buildResult.stdout}\n${buildResult.stderr}`,
    );
  }

  const hubImageId = await inspectDockerImageId(imageTag);
  let cleanedUp = false;

  return {
    imageTag,
    hubImageId,
    cleanup: async () => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      await requestImageRemoval(imageTag);
    },
  };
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

/**
 * Starts an isolated Hub Docker Compose stack by copying root `compose.yaml`
 * into an empty temporary directory outside the repo, validating its default
 * standalone resolution, and overriding `STAR_HUB_IMAGE` with a local
 * candidate image (`--pull never --no-build`).
 */
export async function startIsolatedHubCompose(options: {
  readonly mode: HubRunMode;
  readonly candidateImage?: BuiltHubCandidateImage;
  readonly imageTag?: string;
  readonly ingestToken?: string;
  readonly readToken?: string;
  readonly readyTimeoutMs?: number;
  readonly buildTimeoutMs?: number;
}): Promise<RunningHub> {
  if (options.candidateImage !== undefined && options.imageTag !== undefined) {
    throw new Error(
      "startIsolatedHubCompose accepts either candidateImage or imageTag, not both.",
    );
  }

  const suffix = `${String(process.pid)}-${randomBytes(3).toString("hex")}`;
  const projectName = `star-hub-${options.mode}-${suffix}`;
  const ingestToken =
    options.ingestToken ?? `hub-ingest-${randomBytes(18).toString("hex")}`;
  const readToken =
    options.readToken ?? `hub-read-${randomBytes(18).toString("hex")}`;
  const secrets = [ingestToken, readToken];
  const bindHost = await resolveComposeBindHost();
  const buildTimeoutMs = options.buildTimeoutMs ?? 300_000;
  const readyTimeoutMs = options.readyTimeoutMs ?? 45_000;

  let ownedCandidateImage: BuiltHubCandidateImage | undefined;
  let imageTag = "";
  let hubImageId = "";
  let imageUsageAcquired = false;
  let composeWorkspace: IsolatedComposeWorkspace | undefined;
  let defaultConfig: ComposeConfigSummary | undefined;
  let activePort = await allocateCandidatePort(bindHost);
  let activeContainerId = "";
  let cleanedUp = false;

  const makeComposeEnv = (port: number): Record<string, string | undefined> =>
    makeStandaloneComposeEnv({
      STAR_HUB_IMAGE: imageTag,
      STAR_HUB_BIND_HOST: bindHost,
      STAR_HUB_PORT: String(port),
      STAR_HUB_INGEST_TOKEN: ingestToken,
      STAR_HUB_READ_TOKEN: readToken,
    });

  const runCompose = async (
    args: readonly string[],
    port = activePort,
    timeoutMs = 60_000,
  ): Promise<CommandOutput> => {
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
        `=== Hub Compose Diagnostics (${projectName}): ${reason} ===`,
        `baseUrl=http://${bindHost}:${String(activePort)} containerId=${activeContainerId || "<none>"}`,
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
    if (imageUsageAcquired) {
      await releaseImageUsage(imageTag).catch(() => undefined);
    }
    if (ownedCandidateImage !== undefined) {
      await ownedCandidateImage.cleanup().catch(() => undefined);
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
    if (options.candidateImage !== undefined) {
      imageTag = options.candidateImage.imageTag;
      hubImageId = options.candidateImage.hubImageId;
      acquireImageUsage(imageTag);
      imageUsageAcquired = true;
    } else if (options.imageTag !== undefined) {
      imageTag = options.imageTag;
      acquireImageUsage(imageTag);
      imageUsageAcquired = true;
      hubImageId = await inspectDockerImageId(imageTag);
    } else {
      ownedCandidateImage = await buildHubCandidateImage({
        imageTag: `star-hub:${projectName}`,
        buildTimeoutMs,
      });
      imageTag = ownedCandidateImage.imageTag;
      hubImageId = ownedCandidateImage.hubImageId;
      acquireImageUsage(imageTag);
      imageUsageAcquired = true;
    }

    composeWorkspace =
      await prepareIsolatedComposeWorkspace("star-hub-compose-");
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
  } catch (error) {
    await cleanup();
    throw error;
  }

  return {
    projectName,
    composeDir: composeWorkspace.composeDir,
    composePath: composeWorkspace.composePath,
    defaultConfig,
    imageTag,
    hubImageId,
    bindHost,
    port: activePort,
    baseUrl: `http://${bindHost}:${String(activePort)}`,
    ingestToken,
    readToken,
    getContainerId: () => activeContainerId,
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
    },
    waitForReady,
    captureDiagnostics,
    cleanup,
  };
}
