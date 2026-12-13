import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import net from "node:net";
import os from "node:os";

export type S4HubMode = "e2e" | "live";

export type S4ContainerRuntimeEvidence = {
  readonly containerId: string;
  readonly idOutput: string;
  readonly pid1CommandLine: string;
  readonly dataDirListing: string;
  readonly sqliteExists: boolean;
  readonly inspectUser: string;
  readonly healthStatus: string;
};

export type StartedS4HubCompose = {
  readonly projectName: string;
  readonly imageTag: string;
  readonly hubImageId: string;
  readonly bindHost: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly ingestToken: string;
  readonly readToken: string;
  readonly getContainerId: () => string;
  readonly inspectRuntimeEvidence: () => Promise<S4ContainerRuntimeEvidence>;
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
): Promise<CommandOutput> {
  return await new Promise<CommandOutput>((resolve, reject) => {
    const child = spawn("docker", [...args], {
      cwd: process.cwd(),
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
 * Builds and starts an isolated Hub Docker Compose stack from the root
 * `compose.yaml` + `Dockerfile` using a unique project name, free host port,
 * named `/data` volume, and distinct ingest/read tokens.
 */
export async function startIsolatedHubCompose(options: {
  readonly mode: S4HubMode;
  readonly readyTimeoutMs?: number;
  readonly buildTimeoutMs?: number;
}): Promise<StartedS4HubCompose> {
  const suffix = `${String(process.pid)}-${randomBytes(3).toString("hex")}`;
  const projectName = `star-s4-${options.mode}-${suffix}`;
  const imageTag = `star-hub:${projectName}`;
  const ingestToken = `s4-ingest-${randomBytes(18).toString("hex")}`;
  const readToken = `s4-read-${randomBytes(18).toString("hex")}`;
  const secrets = [ingestToken, readToken];
  const bindHost = await resolveComposeBindHost();
  const buildTimeoutMs = options.buildTimeoutMs ?? 300_000;
  const readyTimeoutMs = options.readyTimeoutMs ?? 45_000;

  let activePort = await allocateCandidatePort(bindHost);
  let activeContainerId = "";
  let hubImageId = "";
  let cleanedUp = false;

  const makeComposeEnv = (
    port: number,
  ): Record<string, string | undefined> => ({
    ...process.env,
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
  ): Promise<CommandOutput> =>
    await runDockerCommand(
      ["compose", "-p", projectName, ...args],
      makeComposeEnv(port),
      timeoutMs,
    );

  const captureDiagnostics = async (reason: string): Promise<string> => {
    const [psOut, logsOut, inspectOut] = await Promise.all([
      runCompose(["ps", "-a"], activePort, 15_000).catch((error: unknown) => ({
        exitCode: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      })),
      runCompose(
        ["logs", "--no-color", "--tail=200"],
        activePort,
        15_000,
      ).catch((error: unknown) => ({
        exitCode: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      })),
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
    await runCompose(
      ["down", "-v", "--remove-orphans"],
      activePort,
      45_000,
    ).catch(() => undefined);
    await runDockerCommand(
      ["image", "rm", "-f", imageTag],
      process.env,
      20_000,
    ).catch(() => undefined);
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
    const buildResult = await runCompose(
      ["build", "hub"],
      activePort,
      buildTimeoutMs,
    );
    if (buildResult.exitCode !== 0) {
      throw new Error(
        redactSecrets(
          `docker compose build failed:\n${buildResult.stdout}\n${buildResult.stderr}`,
          secrets,
        ),
      );
    }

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
    hubImageId = inspectImageRes.stdout.trim();
    if (!hubImageId.startsWith("sha256:")) {
      throw new Error(
        `Unexpected docker image ID for ${imageTag}: '${hubImageId}'`,
      );
    }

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
        ["up", "-d", "--no-build"],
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
      const upResult = await runCompose(["up", "-d", "--no-build"]);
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
