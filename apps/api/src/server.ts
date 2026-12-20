import { serve } from "@hono/node-server";

import { createHubApp } from "./runtime.ts";
import { HubStorage, HubStorageError } from "./storage.ts";

const DEFAULT_PORT = 4310;
const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_DB_PATH = "/data/hub-v3.sqlite";
const SHUTDOWN_FORCE_CLOSE_MS = 1500;

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_PORT;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid PORT environment variable: '${raw}'.`);
  }
  return parsed;
}

function readRequiredToken(name: string): string {
  const value = process.env[name]?.trim();
  if (value === undefined || value.length === 0) {
    throw new Error(`Missing required environment variable: ${name}.`);
  }
  return value;
}

function formatAdvertisedHost(host: string): string {
  const resolved = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return resolved.includes(":") ? `[${resolved}]` : resolved;
}

function startHubServer(): void {
  const port = parsePort(process.env.PORT);
  const host = process.env.HOST?.trim() || DEFAULT_HOST;
  const dbPath = process.env.STAR_HUB_DB_PATH?.trim() || DEFAULT_DB_PATH;
  const ingestToken = readRequiredToken("STAR_HUB_INGEST_TOKEN");
  const readToken = readRequiredToken("STAR_HUB_READ_TOKEN");

  if (ingestToken === readToken) {
    throw new Error(
      "STAR_HUB_INGEST_TOKEN and STAR_HUB_READ_TOKEN must be distinct.",
    );
  }

  const storage = new HubStorage({ dbPath });
  const app = createHubApp({ storage, ingestToken, readToken });

  let shuttingDown = false;
  const server = serve(
    {
      fetch: app.fetch,
      port,
      hostname: host,
    },
    (info) => {
      console.log(
        `Hub API listening on http://${formatAdvertisedHost(host)}:${String(info.port)}`,
      );
    },
  );

  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);

    const forceTimer = setTimeout(() => {
      if ("closeAllConnections" in server) {
        server.closeAllConnections();
      }
    }, SHUTDOWN_FORCE_CLOSE_MS);
    forceTimer.unref();

    server.close(() => {
      clearTimeout(forceTimer);
      storage.close();
    });
    if ("closeIdleConnections" in server) {
      server.closeIdleConnections();
    }
  };

  const onSignal = () => {
    shutdown();
  };

  server.once("error", (error) => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    console.error(
      `Hub API server error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
    storage.close();
  });

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}

try {
  startHubServer();
} catch (error) {
  const prefix = error instanceof HubStorageError ? `[${error.code}] ` : "";
  console.error(
    `Failed to start Hub API: ${prefix}${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
