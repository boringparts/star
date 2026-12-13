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
  const raw = env.STAR_MIN_FREE_DISK_BYTES;
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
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

  const dbStart = performance.now();
  const minFreeDiskBytes = parseMinFreeDiskBytes(daemonEnv);
  const preferredNodeId =
    daemonEnv.STAR_NODE_NAME?.trim() ||
    path.basename(process.cwd()) ||
    "local-node";

  const storage = new StarStorage({
    dbPath: paths.dbPath,
    stateDir: paths.stateDir,
    nodeId: preferredNodeId,
    ...(minFreeDiskBytes !== undefined ? { minFreeDiskBytes } : {}),
  });
  storage.reconcileInflightTurnsOnStartup();
  const dbInitMs = Number((performance.now() - dbStart).toFixed(2));

  const coordinator = new DaemonCoordinator({
    storage,
    daemonEnv,
    dbInitMs,
  });
  const app = createDaemonApp(coordinator);
  const server = createAdaptorServer({ fetch: app.fetch });

  let boundBySelf = false;
  let shuttingDown = false;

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
    await coordinator.shutdown();
  };

  const onSignal = () => {
    void cleanupAndDrain();
  };

  server.once("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      // Another daemon already owns the active IPC endpoint; exit quietly without deleting it.
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      void coordinator.shutdown();
      return;
    }
    process.exitCode = 1;
    void cleanupAndDrain();
  });

  server.once("listening", () => {
    boundBySelf = true;
    writeFileSync(paths.endpointRecordPath, `${paths.ipcEndpoint}\n`, "utf8");
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  });

  server.listen(paths.ipcEndpoint);
}

await runDaemon();
