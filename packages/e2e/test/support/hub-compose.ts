import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

type HubImage = {
  tag: string;
  platform: "linux/amd64" | "linux/arm64";
  version: string;
  composePath: string;
};

export type HubImages = Awaited<ReturnType<typeof buildHubImages>>;

// Concurrent callers share one attempt. A failed attempt leaves unfinished work for the next call.
function retryableCleanup(remove: () => Promise<void>) {
  let result: Promise<void> | undefined;
  return () => {
    result ??= remove().catch((error: unknown) => {
      result = undefined;
      throw error;
    });
    return result;
  };
}

export async function buildHubImages() {
  const mode = process.env.STAR_VERIFY_PLATFORMS ?? "native";
  assert.ok(
    mode === "native" || mode === "dual",
    `Invalid STAR_VERIFY_PLATFORMS: ${mode}`,
  );
  const { stdout: arch } = await exec("docker", [
    "info",
    "--format",
    "{{.Architecture}}",
  ]);
  const native = arch.trim();
  assert.match(native, /^(amd64|x86_64|arm64|aarch64)$/u);
  const { stdout } = await exec("pnpm", [
    "--filter",
    "@star/api",
    "exec",
    "node",
    "-p",
    'require("./package.json").version',
  ]);
  const dir = await mkdtemp(path.join(os.tmpdir(), "star-hub-images-"));
  const tags = new Set<string>();
  const cleanup = retryableCleanup(async () => {
    const failures: unknown[] = [];
    for (const tag of tags) {
      try {
        const removed = await runDockerCommand(["image", "rm", tag]);
        assert.equal(removed.exitCode, 0, removed.stderr || removed.stdout);
        tags.delete(tag);
      } catch (error) {
        failures.push(error);
      }
    }
    await rm(dir, { recursive: true, force: true });
    if (failures.length > 0) {
      throw new AggregateError(failures, failures.map(String).join("\n"));
    }
  });
  async function build(platform: HubImage["platform"]): Promise<HubImage> {
    const tag = `star-hub:test-${randomBytes(8).toString("hex")}`;
    await exec(
      "pnpm",
      [
        "--workspace-root",
        "run",
        "prepare:hub-test",
        "--platform",
        platform,
        "--tag",
        tag,
      ],
      {
        env: { ...process.env, STAR_TEST_HUB_DIR: dir },
        timeout: 600_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    tags.add(tag);
    return {
      tag,
      platform,
      version: stdout.trim(),
      composePath: path.join(dir, "compose.yaml"),
    };
  }
  try {
    const first = await build(
      mode === "dual" || native === "x86_64" || native === "amd64"
        ? "linux/amd64"
        : "linux/arm64",
    );
    const second = mode === "dual" ? await build("linux/arm64") : first;
    return { first, second, cleanup };
  } catch (error) {
    await cleanup().catch((cleanupError: unknown) => {
      throw new AggregateError(
        [error, cleanupError],
        `${String(error)}. Cleanup failed. ${String(cleanupError)}`,
      );
    });
    throw error;
  }
}

type HubDockerCommandOutput = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

function runDockerCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  timeout = 60_000,
  cwd = process.cwd(),
): Promise<HubDockerCommandOutput> {
  return new Promise((resolve, reject) => {
    execFile(
      "docker",
      args,
      { env, timeout, cwd, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          reject(error);
          return;
        }
        resolve({ exitCode: error ? Number(error.code) : 0, stdout, stderr });
      },
    );
  });
}

export function makeStandaloneComposeEnv(
  overrides: NodeJS.ProcessEnv = {},
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (key.startsWith("STAR_HUB_") || key === "DOCKER_DEFAULT_PLATFORM")
      delete env[key];
  }
  return { ...env, ...overrides };
}

export type HubRunMode = "e2e" | "live";

export type IsolatedComposeWorkspace = {
  readonly composeDir: string;
  readonly composePath: string;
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
  readonly composeDir: string;
  readonly imageTag: string;
  readonly hubImageId: string;
  readonly nodeArch: string;
  readonly platformManifestDigest: string | null;
  readonly port: number;
  readonly baseUrl: string;
  readonly ingestToken: string;
  readonly readToken: string;
  readonly inspectRuntimeEvidence: () => Promise<ContainerRuntimeEvidence>;
  readonly stopGracefully: (timeoutSeconds?: number) => Promise<{
    readonly status: string;
    readonly exitCode: number;
    readonly oomKilled: boolean;
  }>;
  readonly restart: () => Promise<void>;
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

export async function prepareIsolatedComposeWorkspace(
  sourceComposePath: string,
): Promise<IsolatedComposeWorkspace> {
  const composeDir = await mkdtemp(path.join(os.tmpdir(), "star-hub-compose-"));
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

export async function startIsolatedHubCompose(options: {
  readonly mode: HubRunMode;
  readonly instanceName?: string | undefined;
  readonly image: HubImage;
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

  const { image } = options;
  const nodeArch = image.platform === "linux/amd64" ? "x64" : "arm64";
  const readyTimeoutMs =
    options.readyTimeoutMs ?? (nodeArch === process.arch ? 45_000 : 90_000);
  let activePort = await allocateCandidatePort(bindHost);
  const composeWorkspace = await prepareIsolatedComposeWorkspace(
    image.composePath,
  );
  let activeContainerId = "";

  const makeComposeEnv = (port: number): Record<string, string | undefined> =>
    makeStandaloneComposeEnv({
      STAR_HUB_IMAGE: image.tag,
      STAR_HUB_BIND_HOST: bindHost,
      STAR_HUB_PORT: String(port),
      STAR_HUB_INGEST_TOKEN: ingestToken,
      STAR_HUB_READ_TOKEN: readToken,
      DOCKER_DEFAULT_PLATFORM: image.platform,
    });

  const runCompose = async (
    args: readonly string[],
    port = activePort,
    timeoutMs = 60_000,
  ): Promise<HubDockerCommandOutput> => {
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
    const failed = (error: unknown) => ({
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    });
    const [psOut, logsOut, inspectOut] = await Promise.all([
      runCompose(["ps", "-a"], activePort, 15_000).catch(failed),
      runCompose(
        ["logs", "--no-color", "--tail=200"],
        activePort,
        15_000,
      ).catch(failed),
      activeContainerId
        ? runDockerCommand(
            ["inspect", activeContainerId],
            process.env,
            15_000,
          ).catch(failed)
        : { stdout: "", stderr: "" },
    ]);

    return redactSecrets(
      [
        `=== Hub Compose Diagnostics (${instanceName} / ${projectName}): ${reason} ===`,
        `baseUrl=http://${bindHost}:${String(activePort)} containerId=${activeContainerId || "<none>"} platform=${image.platform} expectedNodeArch=${nodeArch} expectedImage=${image.tag}`,
        `--- compose ps ---\n${psOut.stdout}\n${psOut.stderr}`,
        `--- compose logs ---\n${logsOut.stdout}\n${logsOut.stderr}`,
        `--- docker inspect ---\n${inspectOut.stdout}\n${inspectOut.stderr}`,
      ].join("\n"),
      secrets,
    );
  };

  let composeDown = false;
  const cleanup = retryableCleanup(async () => {
    if (!composeDown) {
      const result = await runCompose(
        ["down", "-v", "--remove-orphans"],
        activePort,
        45_000,
      );
      assert.equal(
        result.exitCode,
        0,
        redactSecrets(result.stderr || result.stdout, secrets),
      );
      composeDown = true;
    }
    await composeWorkspace.cleanup();
  });

  const waitForReady = async (): Promise<void> => {
    const deadline = Date.now() + readyTimeoutMs;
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

  const verifyRuntime = async () => {
    const { stdout } = await exec(
      "docker",
      [
        "exec",
        activeContainerId,
        "node",
        "-p",
        'JSON.stringify([process.platform, process.arch, require("./package.json").name, require("./package.json").version])',
      ],
      { timeout: 30_000 },
    );
    assert.deepEqual(
      JSON.parse(stdout),
      ["linux", nodeArch, "@star/api", image.version],
      `${instanceName}: expected @star/api@${image.version} on ${image.platform}, got ${stdout.trim()}`,
    );
    console.log(
      `${instanceName} running @star/api@${image.version} on ${image.platform} (${nodeArch})`,
    );
  };
  let hubImageId: string;
  let platformManifestDigest: string | null;
  try {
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

    await waitForReady();
    await verifyRuntime();
    const { stdout } = await exec("docker", ["inspect", activeContainerId], {
      timeout: 15_000,
    });
    const [container] = JSON.parse(stdout) as {
      Image: string;
      ImageManifestDescriptor?: { Digest: string };
    }[];
    assert.ok(container);
    hubImageId = container.Image;
    platformManifestDigest = container.ImageManifestDescriptor?.Digest ?? null;
  } catch (error) {
    await cleanup().catch((cleanupError: unknown) => {
      throw new AggregateError(
        [error, cleanupError],
        `${String(error)}. Cleanup failed. ${String(cleanupError)}`,
      );
    });
    throw error;
  }

  return {
    composeDir: composeWorkspace.composeDir,
    imageTag: image.tag,
    hubImageId,
    nodeArch,
    platformManifestDigest,
    port: activePort,
    baseUrl: `http://${bindHost}:${String(activePort)}`,
    ingestToken,
    readToken,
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
        sqliteExists: dataRes.stdout.includes("hub-v3.sqlite"),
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
      await waitForReady();
      await verifyRuntime();
    },
    captureDiagnostics,
    cleanup,
  };
}
