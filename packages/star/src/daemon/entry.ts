import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { createAdaptorServer } from "@hono/node-server";

import { stripParentAgentPollution } from "../shared/env.ts";
import { resolveStarPaths } from "../shared/paths.ts";
import { StarStorage } from "../storage/sqlite.ts";
import { createDaemonApp } from "./app.ts";
import { DaemonCoordinator } from "./coordinator.ts";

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

function parseTestFreeBytesFile(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const raw = env.STAR_TEST_FREE_BYTES_FILE?.trim();
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

async function runDaemon(): Promise<void> {
  const daemonEnv = stripParentAgentPollution(process.env);
  const paths = resolveStarPaths(daemonEnv, homedir());
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    mkdirSync(path.dirname(paths.ipcEndpoint), {
      recursive: true,
      mode: 0o700,
    });
  }

  let storage: StarStorage | undefined;
  let coordinator: DaemonCoordinator | undefined;
  let app: ReturnType<typeof createDaemonApp> | undefined;
  let boundBySelf = false;
  let shuttingDown = false;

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

  const cleanupAndDrain = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    if (boundBySelf && process.platform !== "win32") {
      rmSync(paths.ipcEndpoint, { force: true });
    }
    if (coordinator !== undefined) {
      await coordinator.shutdown();
    } else if (storage !== undefined) {
      storage.close();
    }
  };

  const onSignal = () => {
    void cleanupAndDrain();
  };

  server.once("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      // Another daemon owns the IPC endpoint; exit quietly without touching SQLite or deleting the socket.
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      return;
    }
    process.exitCode = 1;
    readyReject(error);
    void cleanupAndDrain();
  });

  server.once("listening", () => {
    boundBySelf = true;
    try {
      // Open shared SQLite and reconcile only AFTER exclusively owning the IPC endpoint.
      const dbStart = performance.now();
      const minFreeDiskBytes = parseMinFreeDiskBytes(daemonEnv);
      const testFreeBytesFile = parseTestFreeBytesFile(daemonEnv);
      const preferredNodeId =
        daemonEnv.STAR_NODE_NAME?.trim() ||
        path.basename(process.cwd()) ||
        "local-node";

      storage = new StarStorage({
        dbPath: paths.dbPath,
        stateDir: paths.stateDir,
        nodeId: preferredNodeId,
        ...(minFreeDiskBytes !== undefined ? { minFreeDiskBytes } : {}),
        ...(testFreeBytesFile !== undefined ? { testFreeBytesFile } : {}),
      });
      storage.reconcileInflightTurnsOnStartup();
      const dbInitMs = Number((performance.now() - dbStart).toFixed(2));

      coordinator = new DaemonCoordinator({
        storage,
        daemonEnv,
        dbInitMs,
        enableBackgroundTelemetry: true,
      });
      app = createDaemonApp(coordinator);
      writeFileSync(paths.endpointRecordPath, `${paths.ipcEndpoint}\n`, "utf8");
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      readyResolve();
    } catch (error) {
      process.exitCode = 1;
      readyReject(error);
      void cleanupAndDrain();
    }
  });

  server.listen(paths.ipcEndpoint);
}

await runDaemon();
