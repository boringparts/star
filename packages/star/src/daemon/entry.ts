import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { createAdaptorServer } from "@hono/node-server";
import {
  LOCAL_IPC_PROTOCOL_VERSION,
  type DaemonOwnerRecord,
} from "@star/protocol";

import { stripParentAgentPollution } from "../shared/env.ts";
import {
  ensureNodeIdentityAnchor,
  ensurePersistedNodeId,
  generateDefaultNodeId,
  readNodeConfig,
  readNodeIdentityAnchor,
  validateNodeNameEnv,
  writeJsonFile0600Atomic,
  writeTextFile0600Atomic,
} from "../shared/node-config.ts";
import { probeOwnerSocket } from "../shared/owner-probe.ts";
import { ensureCanonicalDirectory, resolveStarPaths } from "../shared/paths.ts";
import {
  assertSupportedStateDirGeneration,
  StateGenerationError,
} from "../shared/state-generation.ts";
import { StarStorage } from "../storage/sqlite.ts";
import { createDaemonApp } from "./app.ts";
import { DaemonCoordinator, type OwnerWriteStats } from "./coordinator.ts";

const require = createRequire(import.meta.url);

function readDaemonPackageVersion(): string {
  const pkg: unknown = require("../../package.json");
  if (
    typeof pkg !== "object" ||
    pkg === null ||
    !("version" in pkg) ||
    typeof pkg.version !== "string" ||
    pkg.version.trim().length === 0
  ) {
    throw new Error("Invalid @boringparts/star package.json version.");
  }
  return pkg.version.trim();
}

function parseMinFreeDiskBytes(
  env: Readonly<Record<string, string | undefined>>,
): number | undefined {
  const raw = env.STAR_MIN_FREE_BYTES ?? env.STAR_MIN_FREE_DISK_BYTES;
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

async function closeHttpServerWithDrain(
  server: ReturnType<typeof createAdaptorServer>,
  forceCloseAfterMs = 1000,
): Promise<void> {
  if (!server.listening) {
    return;
  }
  await new Promise<void>((resolve) => {
    let finished = false;
    const done = () => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(forceTimer);
      resolve();
    };
    const forceTimer = setTimeout(() => {
      if (
        "closeAllConnections" in server &&
        typeof server.closeAllConnections === "function"
      ) {
        server.closeAllConnections();
      }
      done();
    }, forceCloseAfterMs);
    forceTimer.unref();
    server.close(() => done());
    if (
      "closeIdleConnections" in server &&
      typeof server.closeIdleConnections === "function"
    ) {
      server.closeIdleConnections();
    }
  });
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const record = error as { readonly code?: unknown; readonly cause?: unknown };
  if (typeof record.code === "string") {
    return record.code;
  }
  if (typeof record.cause === "object" && record.cause !== null) {
    const nested = (record.cause as { readonly code?: unknown }).code;
    if (typeof nested === "string") {
      return nested;
    }
  }
  return undefined;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return getErrnoCode(error) === "EPERM";
  }
}

function readLockPid(lockPath: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || !("pid" in parsed)) {
      return undefined;
    }
    const pid = parsed.pid;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0
      ? pid
      : undefined;
  } catch {
    return undefined;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

type BusinessEndpointProbe =
  | { readonly status: "available" }
  | { readonly status: "stale" }
  | {
      readonly status: "occupied";
      readonly code:
        | "SOCKET_OWNED_BY_OTHER_NODE"
        | "SOCKET_OCCUPIED_NON_STAR"
        | "PROTOCOL_INCOMPATIBLE";
      readonly message: string;
      readonly details?: Readonly<Record<string, unknown>>;
    };

async function probeBusinessEndpoint(
  ipcEndpoint: string,
  expectedStateDirRealpathHash: string,
  timeoutMs = 600,
): Promise<BusinessEndpointProbe> {
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: BusinessEndpointProbe) => {
      if (!settled) {
        settled = true;
        resolve(outcome);
      }
    };

    const req = http.request(
      {
        socketPath: ipcEndpoint,
        method: "GET",
        path: "/healthz",
        headers: { host: "star.local" },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => {
          clearTimeout(timer);
          if (res.statusCode === 200) {
            try {
              const json = JSON.parse(body) as Record<string, unknown>;
              if (json.status === "ok") {
                if (typeof json.protocolVersion !== "number") {
                  finish({
                    status: "occupied",
                    code: "PROTOCOL_INCOMPATIBLE",
                    message: `IPC endpoint '${ipcEndpoint}' is running an older incompatible star daemon (missing protocolVersion); refusing to replace or delete socket.`,
                    details: {
                      ipcEndpoint,
                      pid: json.pid,
                      nodeId: json.nodeId,
                    },
                  });
                  return;
                }
                if (json.protocolVersion !== LOCAL_IPC_PROTOCOL_VERSION) {
                  finish({
                    status: "occupied",
                    code: "PROTOCOL_INCOMPATIBLE",
                    message: `IPC endpoint '${ipcEndpoint}' uses protocolVersion=${String(json.protocolVersion)} (expected ${String(LOCAL_IPC_PROTOCOL_VERSION)}); refusing to replace or delete socket.`,
                    details: {
                      ipcEndpoint,
                      pid: json.pid,
                      nodeId: json.nodeId,
                      protocolVersion: json.protocolVersion,
                    },
                  });
                  return;
                }
                if (
                  typeof json.stateDirRealpathHash === "string" &&
                  json.stateDirRealpathHash !== expectedStateDirRealpathHash
                ) {
                  const ownerNodeLabel =
                    typeof json.nodeId === "string" ? json.nodeId : "unknown";
                  const ownerPidLabel =
                    typeof json.pid === "number" ? String(json.pid) : "unknown";
                  finish({
                    status: "occupied",
                    code: "SOCKET_OWNED_BY_OTHER_NODE",
                    message: `IPC endpoint '${ipcEndpoint}' is already owned by another star node (nodeId='${ownerNodeLabel}', pid=${ownerPidLabel}); refusing to delete or reuse it.`,
                    details: {
                      ipcEndpoint,
                      ownerPid: json.pid,
                      ownerNodeId: json.nodeId,
                      ownerDaemonInstanceId: json.daemonInstanceId,
                      ownerStateDirRealpathHash: json.stateDirRealpathHash,
                    },
                  });
                  return;
                }
                finish({
                  status: "occupied",
                  code: "SOCKET_OWNED_BY_OTHER_NODE",
                  message: `IPC endpoint '${ipcEndpoint}' already has an active daemon listener; refusing to delete it.`,
                  details: {
                    ipcEndpoint,
                    ownerPid: json.pid,
                    ownerNodeId: json.nodeId,
                  },
                });
                return;
              }
            } catch {
              // Fall through to non-star occupied.
            }
          }
          finish({
            status: "occupied",
            code: "SOCKET_OCCUPIED_NON_STAR",
            message: `IPC endpoint '${ipcEndpoint}' is occupied by another active process (HTTP ${String(res.statusCode ?? 0)}); refusing to remove it.`,
            details: { ipcEndpoint },
          });
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish({
        status: "occupied",
        code: "SOCKET_OCCUPIED_NON_STAR",
        message: `IPC endpoint '${ipcEndpoint}' accepted a connection without replying within ${String(timeoutMs)}ms; refusing to remove active socket.`,
        details: { ipcEndpoint },
      });
    }, timeoutMs);

    req.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      const code = getErrnoCode(error);
      if (code === "ENOENT") {
        finish({ status: "available" });
        return;
      }
      if (code === "ECONNREFUSED") {
        finish({ status: "stale" });
        return;
      }
      finish({
        status: "occupied",
        code: "SOCKET_OCCUPIED_NON_STAR",
        message: `IPC endpoint '${ipcEndpoint}' is occupied by a non-star listener (${code ?? error.message}); refusing to remove it.`,
        details: { ipcEndpoint, errorCode: code },
      });
    });

    req.end();
  });
}

function reportFatalStartupError(
  env: Readonly<Record<string, string | undefined>>,
  payload: {
    readonly code: string;
    readonly category:
      | "invalid_argument"
      | "node_conflict"
      | "transport_failed";
    readonly message: string;
    readonly details?: Readonly<Record<string, unknown>>;
  },
): void {
  const errorFilePath = env.STAR_STARTUP_ERROR_PATH;
  if (errorFilePath !== undefined && errorFilePath.length > 0) {
    try {
      writeTextFile0600Atomic(
        errorFilePath,
        JSON.stringify(payload),
        "startup error file",
      );
    } catch {
      // Best-effort diagnostic handoff to spawning client.
    }
  }
  process.stderr.write(`[${payload.code}] ${payload.message}\n`);
  process.exitCode = 1;
}

async function runDaemon(): Promise<void> {
  const daemonEnv = stripParentAgentPollution(process.env);
  const envNodeNameValidation = validateNodeNameEnv(daemonEnv);
  if (!envNodeNameValidation.ok) {
    reportFatalStartupError(daemonEnv, {
      code: envNodeNameValidation.code,
      category: "invalid_argument",
      message: envNodeNameValidation.message,
    });
    return;
  }
  const requestedEnvNodeName = envNodeNameValidation.nodeName;

  let paths: ReturnType<typeof resolveStarPaths>;
  let realStateDir: string;
  try {
    paths = resolveStarPaths(daemonEnv, homedir());
    assertSupportedStateDirGeneration(paths.stateDirRealpath, {
      worktreesDir: paths.worktreesDir,
    });
    realStateDir = ensureCanonicalDirectory(paths.stateDirRealpath, 0o700);
  } catch (error) {
    if (error instanceof StateGenerationError) {
      reportFatalStartupError(daemonEnv, {
        code: error.code,
        category: error.category,
        message: error.message,
        details: error.details,
      });
      return;
    }
    reportFatalStartupError(daemonEnv, {
      code: "INVALID_STATE_DIR",
      category: "invalid_argument",
      message: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  if (process.platform !== "win32") {
    mkdirSync(path.dirname(paths.ownerSocketPath), {
      recursive: true,
      mode: 0o700,
    });
    mkdirSync(path.dirname(paths.ipcEndpoint), {
      recursive: true,
      mode: 0o700,
    });
  }

  const initialAnchor = readNodeIdentityAnchor(realStateDir);
  if (initialAnchor.kind === "corrupt") {
    reportFatalStartupError(daemonEnv, {
      code: "NODE_IDENTITY_CONFLICT",
      category: "node_conflict",
      message: initialAnchor.error,
      details: {
        stateDirRealpath: realStateDir,
        recommendedAction: `Inspect or repair '${initialAnchor.anchorPath}' before starting the daemon.`,
      },
    });
    return;
  }

  const initialDiskConfig = readNodeConfig(
    realStateDir,
    initialAnchor.kind === "ok"
      ? { expectedNodeId: initialAnchor.identity.nodeId }
      : undefined,
  );
  const preKnownNodeId =
    initialAnchor.kind === "ok"
      ? initialAnchor.identity.nodeId
      : !existsSync(paths.dbPath) && initialDiskConfig.kind === "ok"
        ? initialDiskConfig.config.nodeId
        : undefined;
  if (
    preKnownNodeId !== undefined &&
    requestedEnvNodeName !== undefined &&
    preKnownNodeId !== requestedEnvNodeName
  ) {
    const recommendedAction = `Unset STAR_NODE_NAME or set STAR_NODE_NAME='${preKnownNodeId}' to match the initialized node identity.`;
    reportFatalStartupError(daemonEnv, {
      code: "NODE_IDENTITY_CONFLICT",
      category: "node_conflict",
      message: `Node at '${realStateDir}' is already initialized with nodeId '${preKnownNodeId}'; refusing conflicting STAR_NODE_NAME '${requestedEnvNodeName}'. ${recommendedAction}`,
      details: {
        persistedNodeId: preKnownNodeId,
        requestedNodeId: requestedEnvNodeName,
        stateDirRealpath: realStateDir,
        recommendedAction,
      },
    });
    return;
  }

  const daemonInstanceId = `dmn_${randomBytes(8).toString("hex")}`;
  const startedAt = new Date().toISOString();

  let ownerServer: net.Server | undefined;
  let boundOwnerSocket = false;
  let ownerRecordWritten = false;
  let ownerRecord: DaemonOwnerRecord = {
    pid: process.pid,
    ...(preKnownNodeId !== undefined ? { nodeId: preKnownNodeId } : {}),
    daemonInstanceId,
    ipcEndpoint: paths.ipcEndpoint,
    stateDirRealpath: realStateDir,
    stateDirRealpathHash: paths.stateDirRealpathHash,
    protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
    startedAt,
    shuttingDown: false,
  };
  const activeOwnerSockets = new Set<net.Socket>();
  const ownerWriteStats: OwnerWriteStats = { ownerWriteFailuresCount: 0 };

  let storage: StarStorage | undefined;
  let coordinator: DaemonCoordinator | undefined;
  let app: ReturnType<typeof createDaemonApp> | undefined;
  let boundBusinessSocket = false;
  let boundSocketIno: number | undefined;
  let shuttingDown = false;
  let cleanupStarted = false;

  let readyResolve!: () => void;
  let readyReject!: (error: unknown) => void;
  const readyPromise = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  readyPromise.catch(() => {
    // Prevent unhandled rejection when startup aborts before any request arrives.
  });

  const server = createAdaptorServer({
    fetch: async (request, env) => {
      await readyPromise;
      return await app!.fetch(request, env);
    },
  });

  const unlinkOwnSocket = () => {
    if (!boundBusinessSocket || process.platform === "win32") {
      return;
    }
    try {
      if (boundSocketIno !== undefined) {
        const currentStat = statSync(paths.ipcEndpoint);
        if (currentStat.ino !== boundSocketIno) {
          // Another daemon already replaced the endpoint; never unlink its socket.
          return;
        }
      }
      rmSync(paths.ipcEndpoint, { force: true });
    } catch {
      // Already removed.
    }
  };

  const writeOwnerRecordToSocket = (socket: net.Socket) => {
    if (socket.destroyed) {
      return;
    }
    const payload: DaemonOwnerRecord = {
      ...ownerRecord,
      shuttingDown: shuttingDown || (coordinator?.isShuttingDown ?? false),
    };
    socket.end(`${JSON.stringify(payload)}\n`);
  };

  const cleanupAndDrain = async () => {
    if (cleanupStarted) {
      return;
    }
    cleanupStarted = true;
    shuttingDown = true;
    coordinator?.markShuttingDown();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);

    if (coordinator !== undefined) {
      await coordinator.beginControlledShutdown();
    }
    await closeHttpServerWithDrain(server);
    unlinkOwnSocket();

    if (coordinator !== undefined) {
      await coordinator.shutdown();
    } else if (storage !== undefined) {
      storage.close();
    }

    if (ownerRecordWritten) {
      rmSync(paths.ownerRecordPath, { force: true });
    }

    // Release state-dir owner lock only after SQLite and business IPC are completely closed.
    for (const sock of activeOwnerSockets) {
      sock.destroy();
    }
    activeOwnerSockets.clear();
    if (ownerServer !== undefined) {
      await new Promise<void>((resolve) => {
        if (!ownerServer!.listening) {
          resolve();
          return;
        }
        ownerServer!.close(() => resolve());
      });
    }
    if (boundOwnerSocket && process.platform !== "win32") {
      rmSync(paths.ownerSocketPath, { force: true });
    }
  };

  const onSignal = () => {
    void cleanupAndDrain();
  };

  // Step 1: Acquire the state-directory lifetime owner socket under short startup lock.
  const lockDeadline = Date.now() + 8_000;
  let lockBackoffMs = 20;
  let acquiredOwnerLock = false;

  while (Date.now() < lockDeadline) {
    let lockFd: number | undefined;
    try {
      lockFd = openSync(paths.startupLockPath, "wx", 0o600);
      writeFileSync(
        lockFd,
        JSON.stringify({
          pid: process.pid,
          createdAt: new Date().toISOString(),
        }),
        "utf8",
      );
      closeSync(lockFd);
      lockFd = undefined;
    } catch (error) {
      if (lockFd !== undefined) {
        try {
          closeSync(lockFd);
        } catch {
          // Ignore close error.
        }
      }
      if (getErrnoCode(error) === "EEXIST") {
        let holderPid = readLockPid(paths.startupLockPath);
        if (holderPid === undefined) {
          await sleep(15);
          holderPid = readLockPid(paths.startupLockPath);
        }
        if (holderPid !== undefined && !isProcessAlive(holderPid)) {
          rmSync(paths.startupLockPath, { force: true });
          continue;
        }
        await sleep(lockBackoffMs);
        lockBackoffMs = Math.min(lockBackoffMs * 1.5, 100);
        continue;
      }
      throw error;
    }

    let waitingForDrainingOwner = false;
    try {
      const existingOwner = await probeOwnerSocket(paths.ownerSocketPath, 800);
      if (existingOwner.alive) {
        const rec = existingOwner.record;
        if (
          rec !== undefined &&
          rec.shuttingDown &&
          rec.ipcEndpoint === paths.ipcEndpoint
        ) {
          waitingForDrainingOwner = true;
        } else if (rec === undefined || rec.ipcEndpoint === paths.ipcEndpoint) {
          // Same endpoint and stateDir already managed by a concurrent/existing daemon: exit quietly.
          return;
        } else {
          const nodeDesc =
            rec.nodeId !== undefined ? `nodeId='${rec.nodeId}', ` : "";
          reportFatalStartupError(daemonEnv, {
            code: "STATE_DIR_ALREADY_MANAGED",
            category: "node_conflict",
            message: `State directory '${realStateDir}' is already managed by daemon pid ${String(rec.pid)} (${nodeDesc}instance='${rec.daemonInstanceId}') on IPC endpoint '${rec.ipcEndpoint}'; refusing to start a second daemon on '${paths.ipcEndpoint}'.`,
            details: {
              pid: rec.pid,
              ...(rec.nodeId !== undefined ? { nodeId: rec.nodeId } : {}),
              daemonInstanceId: rec.daemonInstanceId,
              ownerIpcEndpoint: rec.ipcEndpoint,
              requestedIpcEndpoint: paths.ipcEndpoint,
              stateDirRealpath: realStateDir,
              stateDirRealpathHash: paths.stateDirRealpathHash,
            },
          });
          return;
        }
      }

      if (!waitingForDrainingOwner) {
        if (process.platform !== "win32") {
          rmSync(paths.ownerSocketPath, { force: true });
        }
        const candidateServer = net.createServer((socket) => {
          activeOwnerSockets.add(socket);
          // A probe can time out and leave before the daemon accepts its connection.
          socket.once("error", (error: NodeJS.ErrnoException) => {
            ownerWriteStats.ownerWriteFailuresCount++;
            ownerWriteStats.lastOwnerWriteErrorCode = error.code ?? "UNKNOWN";
            socket.destroy();
          });
          socket.once("close", () => {
            activeOwnerSockets.delete(socket);
          });
          writeOwnerRecordToSocket(socket);
        });

        await new Promise<void>((resolve, reject) => {
          candidateServer.once("error", reject);
          candidateServer.listen(paths.ownerSocketPath, () => {
            candidateServer.off("error", reject);
            resolve();
          });
        });
        if (process.platform !== "win32") {
          chmodSync(paths.ownerSocketPath, 0o600);
        }
        ownerServer = candidateServer;
        boundOwnerSocket = true;
        acquiredOwnerLock = true;
      }
    } finally {
      rmSync(paths.startupLockPath, { force: true });
    }

    if (acquiredOwnerLock) {
      break;
    }
    await sleep(40);
  }

  if (!acquiredOwnerLock) {
    reportFatalStartupError(daemonEnv, {
      code: "DAEMON_STARTUP_TIMEOUT",
      category: "transport_failed",
      message: `Timed out waiting to acquire state-directory owner lock for '${realStateDir}'.`,
    });
    return;
  }

  // Step 2: Verify business IPC endpoint is free without ever unlinking an active socket.
  const endpointProbe = await probeBusinessEndpoint(
    paths.ipcEndpoint,
    paths.stateDirRealpathHash,
  );
  if (endpointProbe.status === "occupied") {
    reportFatalStartupError(daemonEnv, {
      code: endpointProbe.code,
      category: "node_conflict",
      message: endpointProbe.message,
      ...(endpointProbe.details !== undefined
        ? { details: endpointProbe.details }
        : {}),
    });
    await cleanupAndDrain();
    return;
  }
  if (endpointProbe.status === "stale" && process.platform !== "win32") {
    rmSync(paths.ipcEndpoint, { force: true });
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const onListenError = (error: NodeJS.ErrnoException) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onListenError);
        resolve();
      };
      server.once("error", onListenError);
      server.once("listening", onListening);
      server.listen(paths.ipcEndpoint);
    });
    boundBusinessSocket = true;
    if (process.platform !== "win32") {
      chmodSync(paths.ipcEndpoint, 0o600);
      try {
        boundSocketIno = statSync(paths.ipcEndpoint).ino;
      } catch {
        boundSocketIno = undefined;
      }
    }
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "EADDRINUSE") {
      reportFatalStartupError(daemonEnv, {
        code: "SOCKET_OWNED_BY_OTHER_NODE",
        category: "node_conflict",
        message: `IPC endpoint '${paths.ipcEndpoint}' became occupied while starting; refusing to remove active socket.`,
        details: { ipcEndpoint: paths.ipcEndpoint },
      });
    } else {
      reportFatalStartupError(daemonEnv, {
        code: "DAEMON_LISTEN_FAILED",
        category: "transport_failed",
        message: `Failed listening on IPC endpoint '${paths.ipcEndpoint}': ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    await cleanupAndDrain();
    return;
  }

  // Step 3: Initialize storage, enforce immutable nodeId, reconcile, and publish owner record.
  try {
    const dbStart = performance.now();
    const minFreeDiskBytes = parseMinFreeDiskBytes(daemonEnv);
    const preferredNodeId =
      initialAnchor.kind === "ok"
        ? initialAnchor.identity.nodeId
        : initialDiskConfig.kind === "ok" &&
            initialDiskConfig.config.nodeId !== undefined
          ? initialDiskConfig.config.nodeId
          : (requestedEnvNodeName ?? generateDefaultNodeId());

    const daemonVersion = readDaemonPackageVersion();
    storage = new StarStorage({
      dbPath: paths.dbPath,
      stateDir: realStateDir,
      nodeId: preferredNodeId,
      daemonInstanceId,
      daemonVersion,
      ...(minFreeDiskBytes !== undefined ? { minFreeDiskBytes } : {}),
    });

    if (
      initialAnchor.kind === "ok" &&
      storage.wasNodeInitializedBeforeOpen &&
      storage.nodeId !== initialAnchor.identity.nodeId
    ) {
      const recommendedAction = `Inspect '${initialAnchor.anchorPath}' and SQLite metadata before starting the daemon.`;
      reportFatalStartupError(daemonEnv, {
        code: "NODE_IDENTITY_CONFLICT",
        category: "node_conflict",
        message: `Node identity anchor at '${initialAnchor.anchorPath}' specifies '${initialAnchor.identity.nodeId}', which conflicts with initialized storage nodeId '${storage.nodeId}'. ${recommendedAction}`,
        details: {
          persistedNodeId: storage.nodeId,
          requestedNodeId: initialAnchor.identity.nodeId,
          stateDirRealpath: realStateDir,
          recommendedAction,
        },
      });
      await cleanupAndDrain();
      return;
    }

    if (
      requestedEnvNodeName !== undefined &&
      storage.wasNodeInitializedBeforeOpen &&
      storage.nodeId !== requestedEnvNodeName
    ) {
      const recommendedAction = `Unset STAR_NODE_NAME or set STAR_NODE_NAME='${storage.nodeId}' to match the initialized node identity.`;
      reportFatalStartupError(daemonEnv, {
        code: "NODE_IDENTITY_CONFLICT",
        category: "node_conflict",
        message: `Node at '${realStateDir}' is already initialized with nodeId '${storage.nodeId}'; refusing conflicting STAR_NODE_NAME '${requestedEnvNodeName}'. ${recommendedAction}`,
        details: {
          persistedNodeId: storage.nodeId,
          requestedNodeId: requestedEnvNodeName,
          stateDirRealpath: realStateDir,
          recommendedAction,
        },
      });
      await cleanupAndDrain();
      return;
    }

    const anchorAfterInit = ensureNodeIdentityAnchor(
      realStateDir,
      storage.nodeId,
    );
    if (anchorAfterInit.kind === "corrupt") {
      reportFatalStartupError(daemonEnv, {
        code: "NODE_IDENTITY_CONFLICT",
        category: "node_conflict",
        message: anchorAfterInit.error,
        details: {
          persistedNodeId: storage.nodeId,
          stateDirRealpath: realStateDir,
        },
      });
      await cleanupAndDrain();
      return;
    }

    const configAfterSync = ensurePersistedNodeId(realStateDir, storage.nodeId);

    const dbInitMs = Number((performance.now() - dbStart).toFixed(2));

    let persistedHub: {
      readonly url: string;
      readonly ingestToken: string;
    } | null = null;
    let persistedPaused = false;
    let loadedConfigDigest: string | undefined;
    if (configAfterSync.kind === "ok") {
      loadedConfigDigest = configAfterSync.digest;
      persistedPaused = configAfterSync.config.paused;
      if (configAfterSync.config.hub !== null) {
        persistedHub = {
          url: configAfterSync.config.hub.url,
          ingestToken: configAfterSync.config.hub.ingestToken,
        };
      }
    }

    coordinator = new DaemonCoordinator({
      storage,
      daemonEnv,
      dbInitMs,
      ownerWriteStats,
      daemonInstanceId,
      configState: configAfterSync.kind === "corrupt" ? "corrupt" : "ok",
      ...(configAfterSync.kind === "corrupt"
        ? { configError: configAfterSync.error }
        : {}),
      ...(loadedConfigDigest !== undefined ? { loadedConfigDigest } : {}),
      persistedHub,
      persistedPaused,
      enableBackgroundTelemetry: true,
    });
    app = createDaemonApp(coordinator, {
      onStopAccepted: () => {
        shuttingDown = true;
      },
      onShutdownRequested: () => {
        setImmediate(() => {
          void cleanupAndDrain();
        });
      },
    });

    ownerRecord = {
      ...ownerRecord,
      nodeId: storage.nodeId,
    };

    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    await coordinator.reconcileTurnsOnStartup();
    if (shuttingDown) {
      readyResolve();
      return;
    }

    writeJsonFile0600Atomic(
      paths.ownerRecordPath,
      ownerRecord,
      "daemon owner record",
    );
    ownerRecordWritten = true;
    writeTextFile0600Atomic(
      paths.endpointRecordPath,
      `${paths.ipcEndpoint}\n`,
      "daemon endpoint record",
    );
    readyResolve();
  } catch (error) {
    reportFatalStartupError(daemonEnv, {
      code: "DAEMON_INIT_FAILED",
      category: "transport_failed",
      message: error instanceof Error ? error.message : String(error),
    });
    readyReject(error);
    await cleanupAndDrain();
  }
}

await runDaemon();
