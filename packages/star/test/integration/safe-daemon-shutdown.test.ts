import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  LOCAL_IPC_PROTOCOL_VERSION,
  type HubDiagnostics,
} from "@star/protocol";

import {
  createStarClient,
  isStarClientError,
  type MilestoneStreamFrame,
} from "../../src/client/index.ts";
import { createDaemonApp } from "../../src/daemon/app.ts";
import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { readNodeConfig } from "../../src/shared/node-config.ts";
import { resolveStarPaths } from "../../src/shared/paths.ts";
import { readLinuxProcessStartTicks } from "../../src/shared/process.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  packageRoot,
  runSourceCliCommand,
  spawnCliProcess,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

const cliPrefix = [
  "--disable-warning=ExperimentalWarning",
  "--conditions=source",
  path.join(packageRoot, "src", "cli.ts"),
];

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 10_000,
  stepMs = 30,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`Condition not met within ${String(timeoutMs)}ms`);
}

async function waitForPidExit(pid: number, timeoutMs = 6000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

async function runCliJson<T = Record<string, unknown>>(options: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string;
}): Promise<{
  readonly exitCode: number;
  readonly json: T | undefined;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const res = await spawnCliProcess({
    executable: process.execPath,
    prefix: cliPrefix,
    args: [...options.args, "--json"],
    cwd: options.cwd,
    env: options.env,
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
  });
  let parsed: T | undefined;
  const jsonPayload = res.stdout.trim().length > 0 ? res.stdout : res.stderr;
  if (jsonPayload.trim().length > 0) {
    try {
      parsed = JSON.parse(jsonPayload) as T;
    } catch {
      parsed = undefined;
    }
  }
  return {
    exitCode: res.exitCode,
    json: parsed,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

async function startUnixHttpMockServer(
  socketPath: string,
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ readonly close: () => Promise<void> }> {
  mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return {
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(socketPath, { force: true });
    },
  };
}

async function startBuiltHubWithToggleProxy(options: {
  readonly dbPath: string;
  readonly ingestToken: string;
  readonly readToken: string;
}): Promise<{
  readonly proxyUrl: string;
  readonly realHubUrl: string;
  readonly setIngestUnavailable: (unavailable: boolean) => void;
  readonly stop: () => Promise<void>;
}> {
  const entry = fileURLToPath(import.meta.resolve("@star/api/server"));
  const hubChild = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", entry],
    {
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        STAR_HUB_DB_PATH: options.dbPath,
        STAR_HUB_INGEST_TOKEN: options.ingestToken,
        STAR_HUB_READ_TOKEN: options.readToken,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let stderrBuf = "";
  hubChild.stderr?.setEncoding("utf8");
  hubChild.stderr?.on("data", (chunk: string) => {
    stderrBuf += chunk;
  });

  const realHubUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Hub startup timeout: ${stderrBuf}`));
    }, 15_000);
    if (hubChild.stdout === null) {
      clearTimeout(timer);
      reject(new Error("Missing Hub stdout"));
      return;
    }
    const rl = createInterface({ input: hubChild.stdout });
    rl.on("line", (line) => {
      const match = /Hub API listening on (https?:\/\/[^\s]+)/u.exec(line);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        rl.close();
        resolve(match[1]);
      }
    });
    hubChild.once("exit", (code) => {
      clearTimeout(timer);
      rl.close();
      reject(new Error(`Hub exited (${String(code)}): ${stderrBuf}`));
    });
  });

  const target = new URL(realHubUrl);
  let ingestUnavailable = false;
  const proxyServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (ingestUnavailable && req.url === "/api/v1/ingest/batch") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            code: "HUB_UNAVAILABLE",
            message: "Simulated outage",
          }),
        );
        return;
      }
      const proxyReq = http.request(
        {
          hostname: target.hostname,
          port: Number(target.port),
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
          proxyRes.pipe(res);
        },
      );
      proxyReq.on("error", () => {
        if (!res.destroyed) {
          res.writeHead(502);
          res.end();
        }
      });
      proxyReq.end(Buffer.concat(chunks));
    });
  });

  await new Promise<void>((resolve) => {
    proxyServer.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = proxyServer.address();
  assert.ok(addr !== null && typeof addr !== "string");

  return {
    proxyUrl: `http://127.0.0.1:${String(addr.port)}`,
    realHubUrl,
    setIngestUnavailable: (unavailable: boolean) => {
      ingestUnavailable = unavailable;
    },
    stop: async () => {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      hubChild.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        if (hubChild.exitCode !== null || hubChild.signalCode !== null) {
          resolve();
          return;
        }
        hubChild.once("exit", () => resolve());
      });
    },
  };
}

void describe("Safe daemon shutdown and restart integration", () => {
  void it(
    "handles stopped stop/restart without side effects, forbids --force and managed recursion, reloads valid config edits on restart, refuses corrupt config before stopping running daemon, and enforces protocol/ownership checks",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, { installMcode: true }, async (envCtx) => {
        // 1. Fresh uncreated state directory: `daemon stop` must passively succeed with zero filesystem side effects.
        const freshStateDir = path.join(envCtx.rootDir, "uninitialized-state");
        const freshSocket = path.join(
          path.dirname(envCtx.socketPath),
          "f.sock",
        );
        const freshEnv = {
          ...envCtx.env,
          STAR_STATE_DIR: freshStateDir,
          STAR_SOCKET_PATH: freshSocket,
        };
        const freshSdk = createStarClient({
          cwd: envCtx.repoDir,
          env: freshEnv,
        });
        const sdkStopped = await freshSdk.stopDaemon();
        assert.equal(sdkStopped.stopped, true);
        assert.equal(sdkStopped.alreadyStopped, true);
        assert.equal(sdkStopped.nodeId, undefined);
        assert.equal(existsSync(freshStateDir), false);

        const cliStopped = await runCliJson<{
          readonly kind: string;
          readonly variant: string;
          readonly data: {
            readonly stopped: boolean;
            readonly alreadyStopped: boolean;
          };
        }>({
          args: ["daemon", "stop"],
          cwd: envCtx.repoDir,
          env: freshEnv,
        });
        assert.equal(cliStopped.exitCode, 0);
        assert.equal(cliStopped.json?.kind, "data");
        assert.equal(cliStopped.json?.variant, "alreadyStopped");
        assert.equal(cliStopped.json?.data.alreadyStopped, true);
        assert.equal(existsSync(freshStateDir), false);

        // 2. Neither `daemon stop` nor `daemon restart` accepts `--force`.
        const forceStopRes = await runSourceCliCommand({
          args: ["daemon", "stop", "--force"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(forceStopRes.exitCode, 2);

        const forceRestartRes = await runSourceCliCommand({
          args: ["daemon", "restart", "--force"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(forceRestartRes.exitCode, 2);

        const stopHelp = await runSourceCliCommand({
          args: ["daemon", "stop", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(stopHelp.exitCode, 0);
        assert.equal(stopHelp.stdout.includes("--force"), false);

        // 3. Managed sub-agents are blocked from SDK & CLI stop/restart.
        assert.throws(
          () =>
            createStarClient({
              cwd: envCtx.repoDir,
              env: { ...envCtx.env, STAR_MANAGED: "1" },
            }),
          (err) =>
            isStarClientError(err) && err.category === "managed_forbidden",
        );
        const mutableManagedEnv: Record<string, string | undefined> = {
          ...envCtx.env,
        };
        const managedSdk = createStarClient({
          cwd: envCtx.repoDir,
          env: mutableManagedEnv,
        });
        mutableManagedEnv.STAR_MANAGED = "1";
        await assert.rejects(
          () => managedSdk.stopDaemon(),
          (err) =>
            isStarClientError(err) && err.category === "managed_forbidden",
        );
        await assert.rejects(
          () => managedSdk.restartDaemon(),
          (err) =>
            isStarClientError(err) && err.category === "managed_forbidden",
        );
        const managedCli = await runCliJson<{
          readonly kind: string;
          readonly variant: string;
          readonly data: { readonly code: string };
        }>({
          args: ["daemon", "stop"],
          cwd: envCtx.repoDir,
          env: { ...envCtx.env, STAR_MANAGED: "1" },
        });
        assert.equal(managedCli.exitCode, 1);
        assert.equal(managedCli.json?.variant, "managedForbidden");

        // 4. Stopped `daemon restart` starts the daemon cleanly and initializes nodeId.
        const coldRestart = await runCliJson<{
          readonly kind: string;
          readonly variant: string;
          readonly data: {
            readonly running: boolean;
            readonly alreadyRunning?: boolean;
            readonly pid: number;
            readonly daemonInstanceId: string;
            readonly nodeId: string;
            readonly config: {
              readonly configPath: string;
              readonly archiveMode: string;
            };
          };
        }>({
          args: ["daemon", "restart"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(coldRestart.exitCode, 0);
        assert.equal(coldRestart.json?.variant, "running");
        assert.equal(coldRestart.json?.data.alreadyRunning, false);
        const firstPid = coldRestart.json.data.pid;
        const firstInstanceId = coldRestart.json.data.daemonInstanceId;
        const nodeId = coldRestart.json.data.nodeId;
        const configPath = coldRestart.json.data.config.configPath;

        // 5. Manually edit valid config.json while running, then `daemon restart` picks it up under a new PID.
        writeFileSync(
          configPath,
          JSON.stringify(
            {
              schemaVersion: 1,
              nodeId,
              defaultHubUrl: "http://127.0.0.1:4411",
              hubs: {
                "http://127.0.0.1:4411": {
                  ingestToken: "tok_edited_valid",
                  updatedAt: "2026-12-14T00:00:00Z",
                },
              },
              updatedAt: "2026-12-14T00:00:00Z",
            },
            null,
            2,
          ),
          "utf8",
        );
        const preRestartStatus = await createStarClient({
          cwd: envCtx.repoDir,
          env: envCtx.env,
        }).getDaemonStatus();
        assert.equal(preRestartStatus.config.hasPendingConfigChanges, true);

        const hotRestart = await runCliJson<{
          readonly kind: string;
          readonly data: {
            readonly running: boolean;
            readonly pid: number;
            readonly daemonInstanceId: string;
            readonly config: {
              readonly archiveMode: string;
              readonly archiveHubUrl?: string;
              readonly hasPendingConfigChanges: boolean;
            };
          };
        }>({
          args: ["daemon", "restart"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(hotRestart.exitCode, 0);
        const secondPid = hotRestart.json!.data.pid;
        const secondInstanceId = hotRestart.json!.data.daemonInstanceId;
        assert.notEqual(secondPid, firstPid);
        assert.notEqual(secondInstanceId, firstInstanceId);
        assert.equal(await waitForPidExit(firstPid, 5000), true);
        assert.equal(hotRestart.json!.data.config.archiveMode, "hub");
        assert.equal(
          hotRestart.json!.data.config.archiveHubUrl,
          "http://127.0.0.1:4411",
        );
        assert.equal(
          hotRestart.json!.data.config.hasPendingConfigChanges,
          false,
        );

        // 5b. Corrupt or conflicting node-identity.json or conflicting STAR_NODE_NAME while running
        //     MUST reject before stopping the healthy daemon!
        const sdk = createStarClient({ cwd: envCtx.repoDir, env: envCtx.env });
        const identityAnchorPath = path.join(
          path.dirname(configPath),
          "node-identity.json",
        );
        const originalAnchorJson = readFileSync(identityAnchorPath, "utf8");
        try {
          const assertDaemonUntouched = async () => {
            const liveStatus = await sdk.getDaemonStatus();
            assert.equal(liveStatus.running, true);
            assert.equal(liveStatus.pid, secondPid);
            assert.equal(liveStatus.daemonInstanceId, secondInstanceId);
          };

          // Corrupt JSON
          writeFileSync(identityAnchorPath, "{corrupt-anchor", "utf8");
          await assert.rejects(
            () => sdk.restartDaemon(),
            (err) =>
              isStarClientError(err) &&
              err.category === "node_conflict" &&
              err.code === "NODE_IDENTITY_CONFLICT",
          );
          const corruptAnchorCli = await runCliJson<{
            readonly kind: string;
            readonly variant: string;
            readonly data: { readonly code: string };
          }>({
            args: ["daemon", "restart"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(corruptAnchorCli.exitCode, 1);
          assert.equal(corruptAnchorCli.json?.variant, "nodeConflict");
          assert.equal(
            corruptAnchorCli.json?.data.code,
            "NODE_IDENTITY_CONFLICT",
          );
          await assertDaemonUntouched();

          // Invalid schema
          writeFileSync(
            identityAnchorPath,
            JSON.stringify({ schemaVersion: 1 }),
            "utf8",
          );
          await assert.rejects(
            () => sdk.restartDaemon(),
            (err) =>
              isStarClientError(err) &&
              err.category === "node_conflict" &&
              err.code === "NODE_IDENTITY_CONFLICT",
          );
          await assertDaemonUntouched();

          // Symlinked node-identity.json
          const symlinkTarget = path.join(envCtx.rootDir, "fake-anchor.json");
          writeFileSync(symlinkTarget, originalAnchorJson, "utf8");
          rmSync(identityAnchorPath, { force: true });
          symlinkSync(symlinkTarget, identityAnchorPath);
          await assert.rejects(
            () => sdk.restartDaemon(),
            (err) =>
              isStarClientError(err) &&
              err.category === "node_conflict" &&
              err.code === "NODE_IDENTITY_CONFLICT",
          );
          await assertDaemonUntouched();

          // Conflicting nodeId inside node-identity.json
          rmSync(identityAnchorPath, { force: true });
          writeFileSync(
            identityAnchorPath,
            JSON.stringify(
              {
                schemaVersion: 1,
                nodeId: "conflicting-anchor-node",
                initializedAt: "2026-12-14T00:00:00Z",
              },
              null,
              2,
            ),
            "utf8",
          );
          await assert.rejects(
            () => sdk.restartDaemon(),
            (err) =>
              isStarClientError(err) &&
              err.category === "node_conflict" &&
              err.code === "NODE_IDENTITY_CONFLICT",
          );
          await assertDaemonUntouched();

          // Conflicting STAR_NODE_NAME passed on restart
          writeFileSync(identityAnchorPath, originalAnchorJson, "utf8");
          const conflictEnvSdk = createStarClient({
            cwd: envCtx.repoDir,
            env: { ...envCtx.env, STAR_NODE_NAME: "different-node-id" },
          });
          await assert.rejects(
            () => conflictEnvSdk.restartDaemon(),
            (err) =>
              isStarClientError(err) &&
              err.category === "node_conflict" &&
              err.code === "NODE_IDENTITY_CONFLICT",
          );
          await assertDaemonUntouched();
        } finally {
          rmSync(identityAnchorPath, { force: true });
          writeFileSync(identityAnchorPath, originalAnchorJson, "utf8");
        }

        // 6. Corrupt config.json while running -> restart MUST reject before stopping healthy daemon!
        writeFileSync(configPath, "{not valid json!!!", "utf8");
        await assert.rejects(
          () => sdk.restartDaemon(),
          (err) =>
            isStarClientError(err) &&
            err.category === "config_conflict" &&
            err.code === "NODE_CONFIG_CORRUPT",
        );
        const corruptRestartCli = await runCliJson<{
          readonly kind: string;
          readonly variant: string;
          readonly data: {
            readonly code: string;
            readonly configPath?: string;
          };
        }>({
          args: ["daemon", "restart"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(corruptRestartCli.exitCode, 1);
        assert.equal(corruptRestartCli.json?.variant, "configConflict");
        assert.equal(corruptRestartCli.json?.data.code, "NODE_CONFIG_CORRUPT");

        const preservedStatus = await sdk.getDaemonStatus();
        assert.equal(preservedStatus.running, true);
        assert.equal(preservedStatus.pid, secondPid);
        assert.equal(preservedStatus.daemonInstanceId, secondInstanceId);
        assert.equal(
          preservedStatus.config.archiveHubUrl,
          "http://127.0.0.1:4411",
        );

        // `daemon stop` still succeeds cleanly even when config.json was broken.
        const stopAfterCorrupt = await sdk.stopDaemon();
        assert.equal(stopAfterCorrupt.stopped, true);
        assert.equal(stopAfterCorrupt.pid, secondPid);
        assert.equal(await waitForPidExit(secondPid, 5000), true);

        // 7. Protocol incompatibility & node-mismatch listeners are refused without tampering with sockets.
        const conflictSockDir = mkdtempSync(path.join(tmpdir(), "sc-"));
        try {
          const protoSock = path.join(conflictSockDir, "proto.sock");
          const protoStateDir = path.join(envCtx.rootDir, "proto-state");
          const protoPaths = resolveStarPaths(
            { STAR_STATE_DIR: protoStateDir, STAR_SOCKET_PATH: protoSock },
            envCtx.env.HOME ?? envCtx.rootDir,
          );
          const protoServer = await startUnixHttpMockServer(
            protoSock,
            (_req, res) => {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  status: "ok",
                  protocolVersion: LOCAL_IPC_PROTOCOL_VERSION + 1,
                  pid: 4242,
                  nodeId: "other-node",
                  daemonInstanceId: "dmn_other",
                  stateDirRealpathHash: protoPaths.stateDirRealpathHash,
                }),
              );
            },
          );
          try {
            const protoSdk = createStarClient({
              cwd: envCtx.repoDir,
              env: {
                ...envCtx.env,
                STAR_STATE_DIR: protoStateDir,
                STAR_SOCKET_PATH: protoSock,
              },
            });
            await assert.rejects(
              () => protoSdk.stopDaemon(),
              (err) =>
                isStarClientError(err) && err.code === "PROTOCOL_INCOMPATIBLE",
            );
            assert.equal(existsSync(protoSock), true);
          } finally {
            await protoServer.close();
          }

          const foreignSock = path.join(conflictSockDir, "foreign.sock");
          const myStateDir = path.join(envCtx.rootDir, "my-state");
          const foreignServer = await startUnixHttpMockServer(
            foreignSock,
            (_req, res) => {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  status: "ok",
                  protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
                  pid: 4243,
                  nodeId: "foreign-node",
                  daemonInstanceId: "dmn_foreign",
                  stateDirRealpathHash: "ffffffffffffffffffffffffffffffff",
                }),
              );
            },
          );
          try {
            const foreignSdk = createStarClient({
              cwd: envCtx.repoDir,
              env: {
                ...envCtx.env,
                STAR_STATE_DIR: myStateDir,
                STAR_SOCKET_PATH: foreignSock,
              },
            });
            await assert.rejects(
              () => foreignSdk.stopDaemon(),
              (err) =>
                isStarClientError(err) &&
                err.code === "SOCKET_OWNED_BY_OTHER_NODE",
            );
            assert.equal(existsSync(foreignSock), true);
          } finally {
            await foreignServer.close();
          }
        } finally {
          rmSync(conflictSockDir, { recursive: true, force: true });
        }
      });
    },
  );

  void it(
    "blocks stop and restart while current daemon has running, stopping, or live unknown turns and allows them to complete intact before stopping",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(
        t,
        {
          installMcode: true,
          fakeConfig: {
            harnessVersion: "0.8.8",
            authenticated: true,
            models: [
              {
                model: "acme/shared-model",
                provider: "acme",
                displayName: "shared-model",
                supportedEfforts: ["low", "medium"],
                defaultEffort: "medium",
                enabled: true,
              },
            ],
          },
        },
        async (envCtx) => {
          const startedMarker = path.join(envCtx.rootDir, "turn-started.flag");
          const releaseMarker = path.join(envCtx.rootDir, "turn-release.flag");
          const writtenOutput = path.join(envCtx.repoDir, "blocked-done.txt");
          envCtx.writeFakeConfig({
            harnessVersion: "0.8.8",
            authenticated: true,
            models: [
              {
                model: "acme/shared-model",
                provider: "acme",
                displayName: "shared-model",
                supportedEfforts: ["low", "medium"],
                defaultEffort: "medium",
                enabled: true,
              },
            ],
            turns: [
              {
                matchPrompt: "hold-until-release",
                turnStartedFile: startedMarker,
                waitForFileBeforeTurnComplete: releaseMarker,
                ignoreInterrupt: true,
                writeFile: {
                  relativePath: "blocked-done.txt",
                  content: "completed after rejected stops\n",
                },
                resultText: "Finished cleanly after blocked stops",
              },
            ],
          });

          const sdk = createStarClient({
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          const invoked = await sdk.invoke({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            prompt: "hold-until-release",
          });
          await waitUntil(() => existsSync(startedMarker));

          // 1. `running` blocks both stop and restart cleanly.
          const runningStatus = await sdk.getDaemonStatus();
          assert.equal(runningStatus.runtime?.activeTurnsCount, 1);
          assert.equal(
            runningStatus.runtime?.stopBlockers.some(
              (b) =>
                b.turnId === invoked.turn.turnId &&
                b.status === "running" &&
                b.reason === "running_turn",
            ),
            true,
          );

          await assert.rejects(
            () => sdk.stopDaemon(),
            (err) => {
              if (!isStarClientError(err)) return false;
              assert.equal(err.code, "DAEMON_STOP_BLOCKED_ACTIVE_TURNS");
              const blockers = err.details?.blockingTurns as
                | readonly {
                    readonly turnId: string;
                    readonly reason?: string;
                    readonly status: string;
                  }[]
                | undefined;
              return (
                blockers?.some(
                  (b) =>
                    b.turnId === invoked.turn.turnId &&
                    b.status === "running" &&
                    b.reason === "running_turn",
                ) === true
              );
            },
          );

          const restartBlocked = await runCliJson<{
            readonly kind: string;
            readonly variant: string;
            readonly data: {
              readonly code: string;
              readonly blockingTurns?: readonly {
                readonly turnId: string;
                readonly reason?: string;
              }[];
            };
          }>({
            args: ["daemon", "restart"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(restartBlocked.exitCode, 1);
          assert.equal(restartBlocked.json?.variant, "blocked");
          assert.equal(
            restartBlocked.json?.data.code,
            "DAEMON_STOP_BLOCKED_ACTIVE_TURNS",
          );

          // 2. Interrupt with `ignoreInterrupt: true` keeps turn in `stopping` -> still blocks stop!
          await sdk.interrupt({
            sessionId: invoked.session.sessionId,
            turnId: invoked.turn.turnId,
          });
          await waitUntil(async () => {
            const ts = await sdk.getTurnStatus({ turnId: invoked.turn.turnId });
            return ts.turn.status === "stopping";
          });

          const stoppingCliRes = await runCliJson<{
            readonly variant: string;
            readonly data: {
              readonly code: string;
              readonly blockingTurns?: readonly {
                readonly turnId: string;
                readonly status: string;
                readonly reason?: string;
                readonly detail?: string;
              }[];
            };
          }>({
            args: ["daemon", "stop"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(stoppingCliRes.exitCode, 1);
          assert.equal(stoppingCliRes.json?.variant, "blocked");
          assert.equal(
            stoppingCliRes.json?.data.blockingTurns?.[0]?.status,
            "stopping",
          );
          assert.equal(
            stoppingCliRes.json?.data.blockingTurns?.[0]?.reason,
            "stopping_turn",
          );

          // Unblock turn -> finishes work untouched!
          writeFileSync(releaseMarker, "go", "utf8");
          const waitRes = await sdk.waitForTurns({
            ids: [invoked.turn.turnId],
            timeoutMs: 10_000,
          });
          assert.equal(waitRes.timedOut, false);
          assert.equal(existsSync(writtenOutput), true);
          assert.match(
            readFileSync(writtenOutput, "utf8"),
            /completed after rejected stops/,
          );

          // 3. Live `unknown` owned by current daemon (adapter stream disconnected while worker stays alive).
          const codexExitGate = path.join(
            envCtx.rootDir,
            "codex-unknown-exit.gate",
          );
          const mockCodexBin = path.join(envCtx.binDir, "codex");
          writeFileSync(
            mockCodexBin,
            `#!${process.execPath} --disable-warning=ExperimentalWarning
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.slice(2).includes("--version")) {
  process.stdout.write("codex-cli 0.177.0\\n");
  process.exit(0);
}
const exitGate = ${JSON.stringify(codexExitGate)};
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") return reply(msg.id, { userAgent: "star/0.177.0", codexHome: process.env.CODEX_HOME });
  if (msg.method === "account/read") return reply(msg.id, { account: null, requiresOpenaiAuth: false });
  if (msg.method === "config/read") return reply(msg.id, { config: { model_provider: "mock" }, origins: {} });
  if (msg.method === "model/list") {
    return reply(msg.id, {
      data: [{ id: "mock-model", model: "mock-model", displayName: "Mock", hidden: false, supportedReasoningEfforts: [{ reasoningEffort: "low" }], defaultReasoningEffort: "low" }],
      nextCursor: null,
    });
  }
  if (msg.method === "thread/start") {
    return reply(msg.id, {
      thread: { id: "thr_u_" + process.pid, cliVersion: "0.177.0", cwd: msg.params.cwd, modelProvider: "mock" },
      model: msg.params.model,
      modelProvider: "mock",
      reasoningEffort: "low",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      cwd: msg.params.cwd,
      sandbox: { type: "dangerFullAccess" },
    });
  }
  if (msg.method === "turn/start") {
    // Emit malformed stdout line to trigger adapter_stream_disconnected (unknown) while keeping process alive.
    process.stdout.write("<<<CORRUPT_PROTOCOL_LINE>>>\\n");
    const timer = setInterval(() => {
      if (existsSync(exitGate)) {
        clearInterval(timer);
        process.exit(0);
      }
    }, 30);
  }
});
`,
            "utf8",
          );
          chmodSync(mockCodexBin, 0o755);

          const unknownInvoke = await sdk.invoke({
            harness: "codex",
            model: "mock-model",
            workspace: "inherit",
            prompt: "trigger-live-unknown",
          });
          await waitUntil(async () => {
            const ts = await sdk.getTurnStatus({
              turnId: unknownInvoke.turn.turnId,
            });
            return ts.turn.status === "unknown";
          });

          await assert.rejects(
            () => sdk.stopDaemon(),
            (err) => {
              if (!isStarClientError(err)) return false;
              const blockers = err.details?.blockingTurns as
                | readonly {
                    readonly turnId: string;
                    readonly reason?: string;
                  }[]
                | undefined;
              return (
                err.code === "DAEMON_STOP_BLOCKED_ACTIVE_TURNS" &&
                blockers?.some(
                  (b) =>
                    b.turnId === unknownInvoke.turn.turnId &&
                    b.reason === "current_daemon_unknown_turn",
                ) === true
              );
            },
          );

          // Once the worker exits, stop re-verifies unknown turn -> lost -> stop succeeds!
          writeFileSync(codexExitGate, "exit", "utf8");
          await waitUntil(async () => {
            const ts = await sdk.getTurnStatus({
              turnId: unknownInvoke.turn.turnId,
            });
            return ts.turn.status === "lost";
          });

          const stopped = await sdk.stopDaemon();
          assert.equal(stopped.stopped, true);
          assert.equal(stopped.alreadyStopped, false);
        },
      );
    },
  );

  void it(
    "applies strict three-state shutdown evaluation for legacy unknown turns across missing metadata, active worker collisions, and disjoint detached process groups",
    { timeout: 60_000 },
    async (t) => {
      let disjointPid: number | undefined;
      try {
        await withIsolatedTestEnv(t, { installMcode: true }, async (envCtx) => {
          const sdk = createStarClient({
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });

          // Seed sessions: one inherit session we turn into a legacy unknown test target,
          // and one worktree session for testing preservation of disjoint legacy unknown worktree.
          const baseInvoke = await sdk.invoke({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "worktree",
            prompt: "legacy-worktree-seed",
          });
          const settledBase = await sdk.waitForTurns({
            ids: [baseInvoke.turn.turnId],
            timeoutMs: 10_000,
          });
          assert.equal(settledBase.timedOut, false);
          const worktreeSessionId = baseInvoke.session.sessionId;
          const worktreeTurnId = baseInvoke.turn.turnId;
          const worktreePath = baseInvoke.session.workspace.worktreePath!;
          assert.ok(existsSync(worktreePath));

          const activePoolSession = await sdk.invoke({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            prompt: "keep-pooled-worker-seed",
          });
          await sdk.waitForTurns({
            ids: [activePoolSession.turn.turnId],
            timeoutMs: 10_000,
          });

          await sdk.stopDaemon();

          const paths = resolveStarPaths(
            envCtx.env,
            envCtx.env.HOME ?? envCtx.rootDir,
          );
          const mutateTurn = (
            turnId: string,
            fields: {
              readonly ownerDaemonInstanceId: string | null;
              readonly workerPid: number | null;
              readonly workerPgid: number | null;
              readonly workerStartTicks: number | null;
            },
          ) => {
            const db = new DatabaseSync(paths.dbPath);
            try {
              // Clear native session/turn pointers so startup/runtime recovery
              // treats this turn strictly through worker process/group evidence.
              db.prepare(
                "UPDATE sessions SET observed_native_session_id = NULL WHERE session_id = ?",
              ).run(worktreeSessionId);
              db.prepare(
                `UPDATE turns
                    SET status = 'unknown',
                        ended_at = NULL,
                        dispatch_state = 'unacked',
                        native_turn_id = NULL,
                        unknown_reason = 'daemon_restarted',
                        unknown_detail = 'Simulated legacy unknown turn',
                        owner_daemon_instance_id = ?,
                        worker_pid = ?,
                        worker_pgid = ?,
                        worker_start_ticks = ?
                  WHERE turn_id = ?`,
              ).run(
                fields.ownerDaemonInstanceId,
                fields.workerPid,
                fields.workerPgid,
                fields.workerStartTicks,
                turnId,
              );
            } finally {
              db.close();
            }
          };

          // A. Impact unclear (missing worker_pid) -> blocks stop.
          mutateTurn(worktreeTurnId, {
            ownerDaemonInstanceId: "dmn_legacy_01",
            workerPid: null,
            workerPgid: null,
            workerStartTicks: null,
          });
          await sdk.startDaemon();
          await assert.rejects(
            () => sdk.stopDaemon(),
            (err) => {
              if (!isStarClientError(err)) return false;
              const blockers = err.details?.blockingTurns as
                | readonly {
                    readonly turnId: string;
                    readonly reason?: string;
                  }[]
                | undefined;
              return (
                err.code === "DAEMON_STOP_BLOCKED_UNKNOWN_TURNS" &&
                blockers?.some(
                  (b) =>
                    b.turnId === worktreeTurnId &&
                    b.reason === "legacy_unknown_impact_unclear",
                ) === true
              );
            },
          );
          await sdk.stopDaemon().catch(() => {});
          // Force settle back to stop cleanly before mutating again? Wait: kill daemon to edit cleanly when blocked:
          await envCtx.killDaemonForcefully();

          // Spawn double-forked detached process used for live legacy worker scenarios below.
          disjointPid = await new Promise<number>((resolve, reject) => {
            const helper = spawn(
              process.execPath,
              [
                "-e",
                [
                  'const { spawn } = require("node:child_process");',
                  'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 25000)"], { stdio: "ignore", detached: true });',
                  "child.unref();",
                  'process.stdout.write(String(child.pid) + "\\n");',
                ].join(" "),
              ],
              { stdio: ["ignore", "pipe", "ignore"] },
            );
            let out = "";
            helper.stdout.setEncoding("utf8");
            helper.stdout.on("data", (chunk: string) => {
              out += chunk;
            });
            helper.once("error", reject);
            helper.once("exit", () => {
              const pid = Number.parseInt(out.trim(), 10);
              if (Number.isSafeInteger(pid) && pid > 1) {
                resolve(pid);
              } else {
                reject(new Error(`Failed launching helper: ${out}`));
              }
            });
          });
          await new Promise((resolve) => setTimeout(resolve, 60));
          const disjointStartTicks =
            process.platform === "linux"
              ? (readLinuxProcessStartTicks(disjointPid) ?? null)
              : null;

          // B. Impact unclear (missing ownerDaemonInstanceId even with a live PID/PGID) -> blocks stop.
          mutateTurn(worktreeTurnId, {
            ownerDaemonInstanceId: null,
            workerPid: disjointPid,
            workerPgid: disjointPid,
            workerStartTicks: disjointStartTicks,
          });
          await sdk.startDaemon();
          await assert.rejects(
            () => sdk.stopDaemon(),
            (err) =>
              isStarClientError(err) &&
              err.code === "DAEMON_STOP_BLOCKED_UNKNOWN_TURNS" &&
              (
                err.details?.blockingTurns as readonly {
                  readonly reason?: string;
                }[]
              )?.[0]?.reason === "legacy_unknown_impact_unclear",
          );
          await envCtx.killDaemonForcefully();

          // C. May affect (collides with live pooled managed worker PID under current daemon) -> blocks stop.
          // First start cleanly without unknown blocker by marking worktreeTurnId temporarily completed,
          // warm a pooled mcode worker on activePoolSession, then inject its live PID into worktreeTurnId.
          {
            const db = new DatabaseSync(paths.dbPath);
            try {
              db.prepare(
                "UPDATE turns SET status = 'completed', ended_at = '2026-12-14T00:00:00Z' WHERE turn_id = ?",
              ).run(worktreeTurnId);
            } finally {
              db.close();
            }
          }
          await sdk.startDaemon();
          const warmupSend = await sdk.sendTurnAndWait({
            sessionId: activePoolSession.session.sessionId,
            prompt: "warm-pooled-worker",
          });
          assert.equal(warmupSend.wait.timedOut, false);
          const diag = await envCtx.readDiagnostics();
          const pooledWorkerPid = diag?.workerPool.managedProcesses[0]?.pid;
          assert.ok(pooledWorkerPid !== undefined && pooledWorkerPid > 1);
          const pooledStartTicks =
            process.platform === "linux"
              ? (readLinuxProcessStartTicks(pooledWorkerPid) ?? null)
              : null;

          // Inject collision with the live pooled worker while daemon is running (reverify sees PID alive -> stays unknown -> three-state sees overlap!).
          mutateTurn(worktreeTurnId, {
            ownerDaemonInstanceId: "dmn_legacy_old_overlap",
            workerPid: pooledWorkerPid,
            workerPgid: pooledWorkerPid,
            workerStartTicks: pooledStartTicks,
          });
          await assert.rejects(
            () => sdk.stopDaemon(),
            (err) => {
              if (!isStarClientError(err)) return false;
              const blockers = err.details?.blockingTurns as
                | readonly {
                    readonly turnId: string;
                    readonly reason?: string;
                  }[]
                | undefined;
              return (
                err.code === "DAEMON_STOP_BLOCKED_UNKNOWN_TURNS" &&
                blockers?.some(
                  (b) =>
                    b.turnId === worktreeTurnId &&
                    b.reason === "legacy_unknown_may_affect",
                ) === true
              );
            },
          );

          // Also clear collision via double-forked disjoint detached legacy worker -> MUST allow stop!
          mutateTurn(worktreeTurnId, {
            ownerDaemonInstanceId: "dmn_legacy_disjoint_03",
            workerPid: disjointPid,
            workerPgid: disjointPid,
            workerStartTicks: disjointStartTicks,
          });

          const statusWithDisjoint = await sdk.getDaemonStatus();
          assert.equal(statusWithDisjoint.runtime?.unknownTurnsCount, 1);
          assert.deepStrictEqual(statusWithDisjoint.runtime?.stopBlockers, []);

          const allowedStop = await sdk.stopDaemon();
          assert.equal(allowedStop.stopped, true);
          assert.equal(allowedStop.alreadyStopped, false);
          assert.deepStrictEqual(allowedStop.ignoredLegacyUnknownTurnIds, [
            worktreeTurnId,
          ]);
          assert.equal(
            allowedStop.ignoredLegacyUnknownTurns[0]?.ownerDaemonInstanceId,
            "dmn_legacy_disjoint_03",
          );
          assert.equal(
            allowedStop.ignoredLegacyUnknownTurns[0]?.workerPid,
            disjointPid,
          );

          // Verify SQLite kept status = 'unknown' and worktree remained intact!
          {
            const db = new DatabaseSync(paths.dbPath);
            try {
              const row = db
                .prepare("SELECT status FROM turns WHERE turn_id = ?")
                .get(worktreeTurnId) as { readonly status: string } | undefined;
              assert.equal(row?.status, "unknown");
            } finally {
              db.close();
            }
          }
          assert.equal(existsSync(worktreePath), true);

          // Restart while legacy disjoint worker is still alive -> session follow-up send stays protected!
          const restarted = await sdk.restartDaemon();
          assert.equal(restarted.running, true);
          await assert.rejects(
            () =>
              sdk.sendTurn({
                sessionId: worktreeSessionId,
                prompt: "blocked-while-legacy-unknown",
              }),
            (err) =>
              isStarClientError(err) && err.code === "ACTIVE_TURN_RUNNING",
          );

          // Terminate the disjoint process cleanly and re-verify convergence to lost.
          try {
            process.kill(-disjointPid, "SIGKILL");
          } catch {
            // Already exited.
          }
          await waitForPidExit(disjointPid, 3000);
          disjointPid = undefined;

          await waitUntil(async () => {
            const st = await sdk.getTurnStatus({ turnId: worktreeTurnId });
            return st.turn.status === "lost";
          });
          await sdk.stopDaemon();
        });
      } finally {
        if (disjointPid !== undefined) {
          try {
            process.kill(-disjointPid, "SIGKILL");
          } catch {
            // Ignore cleanup failure.
          }
        }
      }
    },
  );

  void it(
    "drains SSE log followers with daemon_stopping and lastSeq for seamless post-restart resume and eliminates stop vs dispatch/start races",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, { installMcode: true }, async (envCtx) => {
        const sdk = createStarClient({ cwd: envCtx.repoDir, env: envCtx.env });

        // 1. SSE idle `logs --follow` drain + seamless post-restart resume via `afterSeq`.
        const turn1 = await sdk.invokeAndWait({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "sse-turn-1",
        });
        assert.equal(turn1.wait.timedOut, false);
        const sessionId = turn1.session.sessionId;

        const firstStreamFrames: MilestoneStreamFrame[] = [];
        let readyFollowing!: () => void;
        const caughtUpPromise = new Promise<void>((resolve) => {
          readyFollowing = resolve;
        });

        const streamTask = (async () => {
          for await (const frame of sdk.subscribeMilestones({
            sessionId,
            afterSeq: 0,
            follow: true,
          })) {
            firstStreamFrames.push(frame);
            if (
              frame.kind === "milestone" &&
              frame.event.kind === "turn.status_changed" &&
              frame.event.turnId === turn1.turn.turnId
            ) {
              readyFollowing();
            }
          }
        })();

        await caughtUpPromise;

        const stopStartMs = performance.now();
        const stopped = await sdk.stopDaemon();
        const stopElapsedMs = performance.now() - stopStartMs;
        assert.equal(stopped.stopped, true);
        assert.ok(
          stopElapsedMs < 5000,
          `Expected idle SSE drain stop to complete rapidly, took ${String(stopElapsedMs)}ms`,
        );

        await streamTask;
        const lastControl = firstStreamFrames.at(-1);
        assert.ok(lastControl !== undefined && lastControl.kind === "control");
        assert.equal(lastControl.control.type, "daemon_stopping");
        const resumeAfterSeq = lastControl.control.lastSeq;
        assert.ok(resumeAfterSeq > 0);

        // Restart and resume milestone stream from `resumeAfterSeq`: zero missed frames!
        await sdk.startDaemon();
        const resumedFrames: MilestoneStreamFrame[] = [];
        const resumeStreamController = new AbortController();

        const resumedTask = (async () => {
          try {
            for await (const frame of sdk.subscribeMilestones(
              {
                sessionId,
                afterSeq: resumeAfterSeq,
                follow: true,
              },
              { signal: resumeStreamController.signal },
            )) {
              resumedFrames.push(frame);
              if (
                frame.kind === "milestone" &&
                frame.event.kind === "turn.status_changed"
              ) {
                resumeStreamController.abort();
              }
            }
          } catch (error) {
            if (!isStarClientError(error) || error.category !== "aborted") {
              throw error;
            }
          }
        })();

        const turn2 = await sdk.sendTurnAndWait({
          sessionId,
          prompt: "sse-turn-2",
        });
        assert.equal(turn2.wait.timedOut, false);
        await resumedTask;

        const postRestartMilestones = resumedFrames
          .filter(
            (
              f,
            ): f is Extract<
              MilestoneStreamFrame,
              { readonly kind: "milestone" }
            > => f.kind === "milestone",
          )
          .map((f) => f.event);
        assert.ok(postRestartMilestones.length >= 2);
        assert.equal(postRestartMilestones[0]?.sequence, resumeAfterSeq + 1);
        assert.ok(
          postRestartMilestones.some(
            (m) =>
              m.turnId === turn2.turn.turnId &&
              m.kind === "turn.status_changed",
          ),
        );

        // 1b. Real CLI `star logs <sessionId> --follow --json` child exits 0 with `daemon_stopping` on idle stop.
        const cliFollowProc = spawn(
          process.execPath,
          [...cliPrefix, "logs", sessionId, "--follow", "--json"],
          {
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let cliFollowStdout = "";
        let cliFollowStderr = "";
        cliFollowProc.stdout.setEncoding("utf8");
        cliFollowProc.stderr.setEncoding("utf8");
        cliFollowProc.stdout.on("data", (chunk: string) => {
          cliFollowStdout += chunk;
        });
        cliFollowProc.stderr.on("data", (chunk: string) => {
          cliFollowStderr += chunk;
        });
        const cliFollowExitPromise = new Promise<number>((resolve, reject) => {
          cliFollowProc.once("error", reject);
          cliFollowProc.once("close", (code) => resolve(code ?? 1));
        });

        await waitUntil(async () => {
          const diag = await envCtx.readDiagnostics();
          return (
            (diag?.activeLogSubscribers ?? 0) >= 1 &&
            cliFollowStdout.includes('"variant":"milestone"')
          );
        });

        const idleCliStop = await sdk.stopDaemon();
        assert.equal(idleCliStop.stopped, true);

        const cliFollowExitCode = await cliFollowExitPromise;
        assert.equal(cliFollowExitCode, 0, cliFollowStderr);
        assert.equal(cliFollowStderr, "");
        const cliFollowLines = cliFollowStdout
          .trim()
          .split(/\r?\n/u)
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                readonly kind?: string;
                readonly variant?: string;
                readonly data?: {
                  readonly type?: string;
                  readonly sessionId?: string;
                  readonly lastSeq?: number;
                };
              },
          );
        const cliStoppingControl = cliFollowLines.find(
          (line) => line.kind === "record" && line.variant === "control",
        );
        assert.equal(cliStoppingControl?.data?.type, "daemon_stopping");
        assert.equal(cliStoppingControl?.data?.sessionId, sessionId);
        assert.ok((cliStoppingControl?.data?.lastSeq ?? 0) > 0);
        assert.equal(cliFollowLines.at(-1)?.kind, "streamSuccess");

        // 2. Concurrent same-daemon `stop` vs burst of `invoke` dispatches:
        //    either an incoming invoke receives `DAEMON_SHUTTING_DOWN` (never interrupted mid-flight),
        //    or once accepted, `stop` rejects with `DAEMON_STOP_BLOCKED_ACTIVE_TURNS` and every accepted turn completes.
        const slowRelease = path.join(envCtx.rootDir, "race-release.flag");
        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              displayName: "shared-model",
              supportedEfforts: ["low", "medium"],
              defaultEffort: "medium",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPromptIncludes: "race-turn",
              waitForFileBeforeTurnComplete: slowRelease,
              resultText: "race survivor",
            },
          ],
        });

        for (let round = 0; round < 3; round += 1) {
          const startedDaemon = await sdk.startDaemon();
          const stopPromise = sdk.stopDaemon().then(
            (res) => ({ ok: true as const, res }),
            (err: unknown) => ({ ok: false as const, err }),
          );
          const dispatchPromises = [0, 1, 2].map(async (idx) => {
            if (idx > 0) {
              await new Promise((r) => setTimeout(r, idx * 2));
            }
            return await sdk
              .invoke({
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
                prompt: `race-turn-${String(round)}-${String(idx)}`,
              })
              .then(
                (res) => ({ ok: true as const, res }),
                (err: unknown) => ({ ok: false as const, err }),
              );
          });

          const [stopOutcome, ...dispatchOutcomes] = await Promise.all([
            stopPromise,
            ...dispatchPromises,
          ]);

          const acceptedDispatches = dispatchOutcomes.filter((d) => d.ok);
          const rejectedDispatches = dispatchOutcomes.filter((d) => !d.ok);

          for (const rej of rejectedDispatches) {
            assert.ok(
              isStarClientError(rej.err),
              `Expected StarClientError, got ${String(rej.err)}`,
            );
            assert.equal(rej.err.code, "DAEMON_SHUTTING_DOWN");
          }

          if (!stopOutcome.ok) {
            assert.ok(isStarClientError(stopOutcome.err));
            assert.equal(
              stopOutcome.err.code,
              "DAEMON_STOP_BLOCKED_ACTIVE_TURNS",
            );
            assert.ok(acceptedDispatches.length >= 1);
            const postStopStatus = await sdk.getDaemonStatus();
            assert.equal(postStopStatus.pid, startedDaemon.pid);
          }

          if (acceptedDispatches.length > 0) {
            writeFileSync(slowRelease, "go", "utf8");
            const waited = await sdk.waitForTurns({
              ids: acceptedDispatches.map((d) => d.res.turn.turnId),
              timeoutMs: 10_000,
            });
            assert.equal(waited.timedOut, false);
            for (const entry of waited.turns) {
              assert.equal(entry.status, "completed");
            }
            rmSync(slowRelease, { force: true });
          }
          await sdk.stopDaemon();
        }

        // 3. Concurrent `restartDaemon` + parallel `startDaemon` handoff -> single owner, zero errors, one live daemon.
        await sdk.startDaemon();
        const concurrentResults = await Promise.all([
          createStarClient({
            cwd: envCtx.repoDir,
            env: envCtx.env,
          }).restartDaemon(),
          createStarClient({
            cwd: envCtx.repoDir,
            env: envCtx.env,
          }).startDaemon(),
          createStarClient({
            cwd: envCtx.repoDir,
            env: envCtx.env,
          }).startDaemon(),
        ]);
        const uniqueNodeIds = new Set(concurrentResults.map((r) => r.nodeId));
        assert.equal(uniqueNodeIds.size, 1);
        const ownerRecordPath = resolveStarPaths(
          envCtx.env,
          envCtx.env.HOME ?? envCtx.rootDir,
        ).ownerRecordPath;
        assert.equal(existsSync(ownerRecordPath), true);
        await sdk.stopDaemon();
      });
    },
  );

  void it(
    "preserves open sessions, unacked outbox rows, and native context recoverability across restart, and supports restricted corrupt-config boot and recovery",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, { installMcode: true }, async (envCtx) => {
        const hubDbPath = path.join(envCtx.rootDir, "hub.sqlite");
        const sessionsFile = path.join(
          envCtx.rootDir,
          "fake-acp-sessions.json",
        );
        const ingestToken = "tok_ingest_restart";
        const readToken = "tok_read_restart";

        const hubProxy = await startBuiltHubWithToggleProxy({
          dbPath: hubDbPath,
          ingestToken,
          readToken,
        });

        try {
          // Force Hub outages initially so emitted session/turn/transcript facts queue in local `outbox`.
          hubProxy.setIngestUnavailable(true);

          envCtx.writeFakeConfig({
            harnessVersion: "0.8.8",
            authenticated: true,
            sessionsFile,
            models: [
              {
                model: "acme/shared-model",
                provider: "acme",
                displayName: "shared-model",
                supportedEfforts: ["low", "medium"],
                defaultEffort: "medium",
                enabled: true,
              },
            ],
            turns: [
              {
                matchPrompt: "context-turn-1",
                appendHistoryToResult: true,
                resultText: "ctx1-ok",
              },
              {
                matchPrompt: "context-turn-2",
                appendHistoryToResult: true,
                resultText: "ctx2-ok",
              },
              {
                matchPrompt: "fail-unrecoverable",
                failTurn: {
                  rpcCode: -32000,
                  message: "Fatal native context failure",
                  nativeContextRecoverable: false,
                },
              },
            ],
          });

          const setupRes = await runSourceCliCommand({
            args: [
              "setup",
              "--hub-url",
              hubProxy.proxyUrl,
              "--token-stdin",
              "--json",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdin: `${ingestToken}\n`,
          });
          assert.equal(setupRes.exitCode, 0);

          const sdk = createStarClient({
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });

          // Session A: recoverable open idle session (`nativeContextRecoverable === true`).
          const recoverableTurn1 = await sdk.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "worktree",
            prompt: "context-turn-1",
          });
          assert.equal(recoverableTurn1.wait.timedOut, false);
          assert.equal(recoverableTurn1.session.lifecycle, "open");
          assert.equal(recoverableTurn1.session.nativeContextRecoverable, true);
          const sessionAId = recoverableTurn1.session.sessionId;

          // Session B: non-recoverable failed turn 1 (`nativeContextRecoverable === false`).
          const unrecoverableTurn1 = await sdk.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            prompt: "fail-unrecoverable",
          });
          assert.equal(unrecoverableTurn1.wait.timedOut, false);
          assert.equal(unrecoverableTurn1.session.lifecycle, "open");
          assert.equal(
            unrecoverableTurn1.session.nativeContextRecoverable,
            false,
          );
          const sessionBId = unrecoverableTurn1.session.sessionId;

          const paths = resolveStarPaths(
            envCtx.env,
            envCtx.env.HOME ?? envCtx.rootDir,
          );
          const countPendingOutbox = () => {
            const db = new DatabaseSync(paths.dbPath);
            try {
              const row = db
                .prepare("SELECT COUNT(*) AS cnt FROM outbox")
                .get() as { readonly cnt: number };
              return row.cnt;
            } finally {
              db.close();
            }
          };

          const preStopPending = countPendingOutbox();
          assert.ok(
            preStopPending > 0,
            "Expected unacked outbox rows before stop",
          );

          // Gracefully stop daemon while outbox still has pending rows.
          const stopped = await sdk.stopDaemon();
          assert.equal(stopped.stopped, true);
          assert.equal(countPendingOutbox(), preStopPending);

          // Restore Hub availability before restart -> restart syncs all preserved pre-stop outbox rows!
          hubProxy.setIngestUnavailable(false);
          const restarted = await sdk.restartDaemon();
          assert.equal(restarted.running, true);

          await waitUntil(() => countPendingOutbox() === 0, 10_000, 50);

          const hubDiagRes = await fetch(
            `${hubProxy.realHubUrl}/api/v1/diagnostics`,
            {
              headers: { authorization: `Bearer ${readToken}` },
            },
          );
          assert.equal(hubDiagRes.status, 200);
          const hubDiag = (await hubDiagRes.json()) as HubDiagnostics;
          assert.ok(hubDiag.storage.sessionsCount >= 2);

          // Session A stays open and continues via recovered native context across restart.
          const sessionAAfterRestart = await sdk.getSessionStatus({
            sessionId: sessionAId,
          });
          assert.equal(sessionAAfterRestart.session.lifecycle, "open");
          assert.equal(
            sessionAAfterRestart.session.nativeContextRecoverable,
            true,
          );

          const continuedA = await sdk.sendTurnAndWait({
            sessionId: sessionAId,
            prompt: "context-turn-2",
          });
          assert.equal(continuedA.wait.timedOut, false);
          assert.equal(
            continuedA.turn.observedTarget?.nativeSessionId,
            recoverableTurn1.turn.observedTarget?.nativeSessionId,
          );
          const transcriptA = await sdk.getSessionTranscript({
            sessionId: sessionAId,
          });
          const assistantItemsA = transcriptA.items.filter(
            (e) =>
              e.turnId === continuedA.turn.turnId &&
              e.kind === "assistant_message",
          );
          assert.ok(assistantItemsA.length >= 1);
          const detailA = await sdk.getTranscriptEntry({
            entryId: assistantItemsA[0]!.entryId,
          });
          assert.ok(
            (detailA.contentText?.includes("context-turn-1") ?? false) &&
              (detailA.contentText?.includes("ctx2-ok") ?? false),
          );

          // Session B rejects follow-up send because `nativeContextRecoverable === false`.
          await assert.rejects(
            () =>
              sdk.sendTurn({
                sessionId: sessionBId,
                prompt: "context-turn-2",
              }),
            (err) =>
              isStarClientError(err) && err.code === "CONTEXT_UNRECOVERABLE",
          );

          // Cold start when config.json is corrupt -> restricted mode (`configState = "corrupt"`).
          await sdk.stopDaemon();
          const configPath = restarted.config.configPath;
          writeFileSync(configPath, "{corrupt json after stop", "utf8");
          assert.equal(readNodeConfig(paths.stateDirRealpath).kind, "corrupt");

          const corruptStarted = await sdk.startDaemon();
          assert.equal(corruptStarted.running, true);
          assert.equal(corruptStarted.config.configState, "corrupt");
          assert.ok((corruptStarted.config.configError?.length ?? 0) > 0);

          // Allowed in corrupt restricted mode: daemon status, existing session list/query/send/close, setup repair, daemon stop.
          const corruptStatus = await sdk.getDaemonStatus();
          assert.equal(corruptStatus.config.configState, "corrupt");
          const existingList = await sdk.listSessions({});
          assert.ok(existingList.items.some((s) => s.sessionId === sessionAId));
          const existingQuery = await sdk.getSessionStatus({
            sessionId: sessionAId,
          });
          assert.equal(existingQuery.session.sessionId, sessionAId);
          assert.equal(existingQuery.session.sessionId, sessionAId);

          // Blocked in corrupt restricted mode: default-archive new create/invoke!
          await assert.rejects(
            () =>
              sdk.createSession({
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
              }),
            (err) =>
              isStarClientError(err) &&
              err.category === "config_conflict" &&
              err.code === "NODE_CONFIG_CORRUPT",
          );
          await assert.rejects(
            () =>
              sdk.invoke({
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
                prompt: "blocked-by-corrupt-config",
              }),
            (err) =>
              isStarClientError(err) &&
              err.category === "config_conflict" &&
              err.code === "NODE_CONFIG_CORRUPT",
          );

          // Existing session send & close continue working safely in restricted mode.
          const restrictedSend = await sdk.sendTurnAndWait({
            sessionId: sessionAId,
            prompt: "context-turn-2",
          });
          assert.equal(restrictedSend.wait.timedOut, false);
          const closedA = await sdk.closeSession({ sessionId: sessionAId });
          assert.equal(closedA.session.lifecycle, "closed");

          // Repair via `star setup --no-hub` cleanly lifts restricted mode.
          const repaired = await runSourceCliCommand({
            args: ["setup", "--no-hub", "--json"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(repaired.exitCode, 0);
          const afterRepairStatus = await sdk.getDaemonStatus();
          assert.equal(afterRepairStatus.config.configState, "ok");

          const createdAfterRepair = await sdk.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
          });
          assert.equal(createdAfterRepair.session.lifecycle, "open");
          await sdk.closeSession({
            sessionId: createdAfterRepair.session.sessionId,
          });
          await sdk.closeSession({ sessionId: sessionBId });

          await sdk.stopDaemon();
        } finally {
          await hubProxy.stop();
        }
      });
    },
  );

  void it(
    "drains in-flight closeSession and invoke worktree cleanups before closing SQLite or releasing owner lock, and rejects mutations during shutdown with 503 DAEMON_SHUTTING_DOWN",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, { installMcode: true }, async (envCtx) => {
        const sdk = createStarClient({ cwd: envCtx.repoDir, env: envCtx.env });
        const paths = resolveStarPaths(
          envCtx.env,
          envCtx.env.HOME ?? envCtx.rootDir,
        );

        // Find real `git` before placing a test wrapper into `envCtx.binDir`.
        const realGitPath = execFileSync("which", ["git"], {
          env: envCtx.env,
          encoding: "utf8",
        }).trim();
        assert.ok(realGitPath.length > 0);

        const removeGateEnable = path.join(envCtx.rootDir, "git-rm.enable");
        const removeStartedFile = path.join(envCtx.rootDir, "git-rm.started");
        const removeReleaseFile = path.join(envCtx.rootDir, "git-rm.release");

        // 1. Counterexample A: slow `git worktree remove` (> 1s) during `closeSession` + concurrent `restartDaemon`.
        const wtSeed = await sdk.invokeAndWait({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "worktree",
          prompt: "close-drain-seed",
        });
        assert.equal(wtSeed.wait.timedOut, false);
        const wtSessionId = wtSeed.session.sessionId;
        const wtPath = wtSeed.session.workspace.worktreePath!;
        assert.equal(existsSync(wtPath), true);
        const oldStatusA = await sdk.getDaemonStatus();
        const oldPidA = oldStatusA.pid!;

        const gitWrapperPath = path.join(envCtx.binDir, "git");
        writeFileSync(
          gitWrapperPath,
          `#!${process.execPath}
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";

async function main() {
  const args = process.argv.slice(2);
  const enablePath = ${JSON.stringify(removeGateEnable)};
  const startedPath = ${JSON.stringify(removeStartedFile)};
  const releasePath = ${JSON.stringify(removeReleaseFile)};
  const realGit = ${JSON.stringify(realGitPath)};

  if (args.includes("worktree") && args.includes("remove") && existsSync(enablePath)) {
    writeFileSync(startedPath, args.join(" "), "utf8");
    const deadline = Date.now() + 10_000;
    while (!existsSync(releasePath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  const res = spawnSync(realGit, args, { stdio: "inherit" });
  process.exit(res.status ?? 1);
}

void main();
`,
          "utf8",
        );
        chmodSync(gitWrapperPath, 0o755);

        try {
          writeFileSync(removeGateEnable, "1", "utf8");

          const closePromise = sdk
            .closeSession({ sessionId: wtSessionId })
            .then(
              (res) => ({ ok: true as const, res }),
              (err: unknown) => ({ ok: false as const, err }),
            );

          await waitUntil(() => existsSync(removeStartedFile));

          let restartSettled = false;
          const restartPromise = sdk.restartDaemon().finally(() => {
            restartSettled = true;
          });

          // Wait strictly longer than closeHttpServerWithDrain's 1000ms timeout:
          // the old daemon MUST stay alive and keep ownerSocketPath held while closeSession drains.
          await new Promise((resolve) => setTimeout(resolve, 1350));
          assert.equal(restartSettled, false);
          assert.equal(isPidAlive(oldPidA), true);

          writeFileSync(removeReleaseFile, "go", "utf8");
          const restartedA = await restartPromise;
          await closePromise;

          assert.equal(restartedA.running, true);
          assert.notEqual(restartedA.pid, oldPidA);
          assert.equal(await waitForPidExit(oldPidA, 5000), true);
          assert.equal(existsSync(wtPath), false);

          const sessionAfterCloseDrain = await sdk.getSessionStatus({
            sessionId: wtSessionId,
          });
          assert.equal(sessionAfterCloseDrain.session.lifecycle, "closed");
          assert.equal(
            sessionAfterCloseDrain.session.workspace.worktreeRetained,
            false,
          );
        } finally {
          writeFileSync(removeReleaseFile, "go", "utf8");
          rmSync(removeGateEnable, { force: true });
          rmSync(removeStartedFile, { force: true });
          rmSync(removeReleaseFile, { force: true });
          rmSync(gitWrapperPath, { force: true });
        }

        // 2. Counterexample B: `invoke({ workspace: "worktree" })` inside slow `#validateTargetForDirectory` (> 1s)
        //    after temp worktree creation + concurrent `stopDaemon()` -> must finish `#reclaimWorktreeWithErrorNote`
        //    before releasing owner lock and exiting.
        const probeGateEnable = path.join(envCtx.rootDir, "probe-gate.enable");
        const probeStartedFile = path.join(
          envCtx.rootDir,
          "probe-gate.started",
        );
        const probeReleaseFile = path.join(
          envCtx.rootDir,
          "probe-gate.release",
        );
        const mockCodexBin = path.join(envCtx.binDir, "codex");
        writeFileSync(
          mockCodexBin,
          `#!${process.execPath} --disable-warning=ExperimentalWarning
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv.slice(2).includes("--version")) {
  process.stdout.write("codex-cli 0.177.0\\n");
  process.exit(0);
}

const worktreesDir = ${JSON.stringify(paths.worktreesDir)};
const enablePath = ${JSON.stringify(probeGateEnable)};
const startedPath = ${JSON.stringify(probeStartedFile)};
const releasePath = ${JSON.stringify(probeReleaseFile)};

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    return reply(msg.id, { userAgent: "star/0.177.0", codexHome: process.env.CODEX_HOME });
  }
  if (msg.method === "account/read") {
    return reply(msg.id, { account: null, requiresOpenaiAuth: false });
  }
  if (msg.method === "config/read") {
    return reply(msg.id, { config: { model_provider: "mock" }, origins: {} });
  }
  if (msg.method === "model/list") {
    if (process.cwd().startsWith(worktreesDir) && existsSync(enablePath)) {
      writeFileSync(startedPath, process.cwd(), "utf8");
      const deadline = Date.now() + 10_000;
      while (!existsSync(releasePath) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    return reply(msg.id, {
      data: [{
        id: "mock-model",
        model: "mock-model",
        displayName: "Mock",
        hidden: false,
        supportedReasoningEfforts: [{ reasoningEffort: "low" }],
        defaultReasoningEffort: "low",
      }],
      nextCursor: null,
    });
  }
});
`,
          "utf8",
        );
        chmodSync(mockCodexBin, 0o755);

        const daemonStatusB = await sdk.getDaemonStatus();
        const daemonPidB = daemonStatusB.pid!;
        const sessionCountBeforeInvoke = (await sdk.listSessions({})).items
          .length;

        try {
          writeFileSync(probeGateEnable, "1", "utf8");
          const invokePromise = sdk
            .invoke({
              harness: "codex",
              model: "mock-model",
              workspace: "worktree",
              prompt: "invoke-probe-drain",
            })
            .then(
              (res) => ({ ok: true as const, res }),
              (err: unknown) => ({ ok: false as const, err }),
            );

          await waitUntil(() => existsSync(probeStartedFile));
          const tempWorktreePath = readFileSync(
            probeStartedFile,
            "utf8",
          ).trim();
          assert.ok(tempWorktreePath.startsWith(paths.worktreesDir));
          assert.equal(existsSync(tempWorktreePath), true);

          let stopSettled = false;
          const stopPromise = sdk.stopDaemon().finally(() => {
            stopSettled = true;
          });

          // Must NOT finish stop / release ownerSocketPath while invoke probe & rollback are pending.
          await new Promise((resolve) => setTimeout(resolve, 1350));
          assert.equal(stopSettled, false);
          assert.equal(isPidAlive(daemonPidB), true);
          assert.equal(existsSync(paths.ownerSocketPath), true);

          writeFileSync(probeReleaseFile, "go", "utf8");
          const [stopResult, invokeResult] = await Promise.all([
            stopPromise,
            invokePromise,
          ]);

          assert.equal(stopResult.stopped, true);
          assert.equal(await waitForPidExit(daemonPidB, 5000), true);
          assert.equal(invokeResult.ok, false);
          assert.ok(isStarClientError(invokeResult.err));
          assert.equal(invokeResult.err.code, "DAEMON_SHUTTING_DOWN");
          assert.equal(existsSync(tempWorktreePath), false);
        } finally {
          writeFileSync(probeReleaseFile, "go", "utf8");
          rmSync(probeGateEnable, { force: true });
          rmSync(probeStartedFile, { force: true });
          rmSync(probeReleaseFile, { force: true });
        }

        await sdk.startDaemon();
        const sessionsAfterB = await sdk.listSessions({});
        assert.equal(sessionsAfterB.items.length, sessionCountBeforeInvoke);
        const gcAfterB = await sdk.gc();
        assert.deepStrictEqual(gcAfterB.removedWorktreePaths, []);
        const worktreeListOut = execFileSync(
          realGitPath,
          ["worktree", "list", "--porcelain"],
          { cwd: envCtx.repoDir, encoding: "utf8" },
        );
        assert.equal(worktreeListOut.split("worktree ").length - 1, 1);
        await sdk.stopDaemon();

        // 3. Verify all mutating endpoints reject with HTTP 503 DAEMON_SHUTTING_DOWN once stopping begins.
        const directStorage = new StarStorage({
          dbPath: paths.dbPath,
          stateDir: paths.stateDirRealpath,
          nodeId: oldStatusA.nodeId ?? "test-node",
        });
        const directCoordinator = new DaemonCoordinator({
          storage: directStorage,
          daemonEnv: envCtx.env,
          dbInitMs: 0,
        });
        const directApp = createDaemonApp(directCoordinator);
        try {
          const stopOutcome = await directCoordinator.requestControlledStop();
          assert.equal(stopOutcome.ok, true);
          assert.equal(directCoordinator.isShuttingDown, true);

          const rejectCases: readonly {
            readonly path: string;
            readonly body: Record<string, unknown>;
          }[] = [
            {
              path: `/v1/sessions/${wtSessionId}/close`,
              body: {},
            },
            {
              path: "/v1/gc",
              body: {},
            },
            {
              path: "/v1/config/apply",
              body: {},
            },
            {
              path: "/v1/sessions",
              body: {
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
                cwd: envCtx.repoDir,
              },
            },
            {
              path: `/v1/sessions/${wtSessionId}/turns`,
              body: { prompt: "rejected-during-stop" },
            },
            {
              path: "/v1/sessions/invoke",
              body: {
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
                cwd: envCtx.repoDir,
                prompt: "rejected-during-stop",
              },
            },
          ];

          for (const entry of rejectCases) {
            const res = await directApp.request(entry.path, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(entry.body),
            });
            assert.equal(res.status, 503, `Expected 503 for ${entry.path}`);
            const errJson = (await res.json()) as { readonly code: string };
            assert.equal(errJson.code, "DAEMON_SHUTTING_DOWN", entry.path);
          }
        } finally {
          await directCoordinator.shutdown();
        }
      });
    },
  );
});
