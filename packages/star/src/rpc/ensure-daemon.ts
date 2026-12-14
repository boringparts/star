import { spawn } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { hc } from "hono/client";

import type { DaemonApi } from "../daemon/app.ts";
import { stripParentAgentPollution } from "../shared/env.ts";
import { resolveStarPaths } from "../shared/paths.ts";
import { createIpcFetch } from "./ipc-fetch.ts";

export type DaemonClient = ReturnType<typeof hc<DaemonApi>>;

type ProbeOutcome = {
  readonly healthy: boolean;
  readonly errorCode?: string;
  readonly httpStatus?: number;
  readonly timedOut?: boolean;
  readonly detail?: string;
};

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return getErrorCode(error) === "EPERM";
  }
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error(
    typeof reason === "string" && reason.length > 0
      ? reason
      : "The operation was aborted.",
  );
  error.name = "AbortError";
  return error;
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw toAbortError(signal.reason);
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(toAbortError(signal?.reason));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const err = error as { readonly code?: unknown; readonly cause?: unknown };
  if (typeof err.code === "string") {
    return err.code;
  }
  if (typeof err.cause === "object" && err.cause !== null) {
    const causeCode = (err.cause as { readonly code?: unknown }).code;
    if (typeof causeCode === "string") {
      return causeCode;
    }
  }
  return undefined;
}

function isConfirmedNoDaemon(probe: ProbeOutcome): boolean {
  return probe.errorCode === "ENOENT" || probe.errorCode === "ECONNREFUSED";
}

function formatProbeDiagnostic(probe: ProbeOutcome): string {
  if (probe.errorCode !== undefined) {
    return `code=${probe.errorCode}`;
  }
  if (probe.httpStatus !== undefined) {
    return `HTTP ${String(probe.httpStatus)}`;
  }
  if (probe.timedOut) {
    return "probe timed out";
  }
  return probe.detail ?? "unknown error";
}

async function probeHealthz(
  ipcFetch: typeof fetch,
  timeoutMs = 1500,
  signal?: AbortSignal,
): Promise<ProbeOutcome> {
  if (signal?.aborted) {
    return {
      healthy: false,
      detail: "The operation was aborted.",
      timedOut: true,
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onParentAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onParentAbort, { once: true });
  try {
    const client = hc<DaemonApi>("http://star.local", { fetch: ipcFetch });
    const response = await client.healthz.$get(undefined, {
      init: { signal: controller.signal },
    });
    if (response.status === 200) {
      return { healthy: true };
    }
    return {
      healthy: false,
      httpStatus: response.status,
      detail: `HTTP ${String(response.status)}`,
    };
  } catch (error) {
    if (signal?.aborted) {
      throw toAbortError(signal.reason);
    }
    const errorCode = getErrorCode(error);
    const timedOut = error instanceof Error && error.name === "AbortError";
    const detail = error instanceof Error ? error.message : String(error);
    return {
      healthy: false,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(timedOut ? { timedOut: true } : {}),
      detail,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }
}

function resolveDaemonSpawnArgs(): readonly string[] {
  const currentFile = fileURLToPath(import.meta.url);
  if (currentFile.endsWith(".ts")) {
    const srcEntry = fileURLToPath(
      new URL("../daemon/entry.ts", import.meta.url),
    );
    return [
      "--disable-warning=ExperimentalWarning",
      "--conditions=source",
      srcEntry,
    ];
  }
  const distEntry = fileURLToPath(
    new URL("../daemon/entry.js", import.meta.url),
  );
  return ["--disable-warning=ExperimentalWarning", distEntry];
}

function readLockPid(lockPath: string): number | undefined {
  try {
    const raw = readFileSync(lockPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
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

/**
 * Connects to the local `daemon` over IPC or spawns it once using an exclusive
 * startup lock, double-check health probe, and stale-socket cleanup.
 */
export async function ensureDaemonClient(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly probeTimeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly client: DaemonClient;
  readonly ipcEndpoint: string;
  readonly stateDir: string;
}> {
  if (options.signal?.aborted) {
    throw toAbortError(options.signal.reason);
  }
  const paths = resolveStarPaths(options.env, options.homeDir ?? homedir());
  const ipcFetch = createIpcFetch(paths.ipcEndpoint);
  const client = hc<DaemonApi>("http://star.local", { fetch: ipcFetch });
  const probeTimeoutMs = options.probeTimeoutMs ?? 1500;

  // Step 1: Lock-free fast path.
  const initialProbe = await probeHealthz(
    ipcFetch,
    probeTimeoutMs,
    options.signal,
  );
  if (initialProbe.healthy) {
    return { client, ipcEndpoint: paths.ipcEndpoint, stateDir: paths.stateDir };
  }

  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    mkdirSync(path.dirname(paths.ipcEndpoint), {
      recursive: true,
      mode: 0o700,
    });
  }

  // Step 2: Compete for startup mutex lock.
  const deadline = Date.now() + 10_000;
  let backoffMs = 20;

  while (Date.now() < deadline) {
    if (options.signal?.aborted) {
      throw toAbortError(options.signal.reason);
    }
    let lockFd: number | undefined;
    try {
      lockFd = openSync(paths.lockPath, "wx", 0o600);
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
      if (getErrorCode(error) === "EEXIST") {
        // Brief yield in case the lock creator hasn't finished writing its PID yet.
        let holderPid = readLockPid(paths.lockPath);
        if (holderPid === undefined) {
          await sleep(15, options.signal);
          holderPid = readLockPid(paths.lockPath);
        }
        if (holderPid !== undefined && !isProcessAlive(holderPid)) {
          rmSync(paths.lockPath, { force: true });
          continue;
        }
        const probeWhileWaiting = await probeHealthz(
          ipcFetch,
          Math.min(probeTimeoutMs, 500),
          options.signal,
        );
        if (probeWhileWaiting.healthy) {
          return {
            client,
            ipcEndpoint: paths.ipcEndpoint,
            stateDir: paths.stateDir,
          };
        }
        await sleep(backoffMs, options.signal);
        backoffMs = Math.min(backoffMs * 2, 200);
        continue;
      }
      throw error;
    }

    // Lock acquired: double-check health before touching socket or spawning.
    try {
      let lockedProbe = await probeHealthz(
        ipcFetch,
        probeTimeoutMs,
        options.signal,
      );
      if (lockedProbe.healthy) {
        return {
          client,
          ipcEndpoint: paths.ipcEndpoint,
          stateDir: paths.stateDir,
        };
      }

      if (!isConfirmedNoDaemon(lockedProbe)) {
        // Endpoint may belong to a busy active daemon; retry safely without deleting socket or spawning.
        for (const delayMs of [100, 200, 400]) {
          await sleep(delayMs, options.signal);
          lockedProbe = await probeHealthz(
            ipcFetch,
            probeTimeoutMs,
            options.signal,
          );
          if (lockedProbe.healthy) {
            return {
              client,
              ipcEndpoint: paths.ipcEndpoint,
              stateDir: paths.stateDir,
            };
          }
          if (isConfirmedNoDaemon(lockedProbe)) {
            break;
          }
        }

        if (!isConfirmedNoDaemon(lockedProbe)) {
          throw new Error(
            `Active daemon IPC endpoint '${paths.ipcEndpoint}' failed health probe (${formatProbeDiagnostic(lockedProbe)}) without ENOENT or ECONNREFUSED; refusing to remove endpoint or spawn a duplicate daemon.`,
          );
        }
      }

      if (
        lockedProbe.errorCode === "ECONNREFUSED" &&
        process.platform !== "win32"
      ) {
        rmSync(paths.ipcEndpoint, { force: true });
      }

      // Step 3: Spawn detached daemon process with sanitized environment.
      const daemonEnv = stripParentAgentPollution(options.env);
      const args = resolveDaemonSpawnArgs();
      let childExited = false;
      const child = spawn(process.execPath, [...args], {
        detached: true,
        stdio: "ignore",
        env: daemonEnv,
      });
      child.once("exit", () => {
        childExited = true;
      });
      child.unref();

      let pollMs = 20;
      const startDeadline = Date.now() + 6_000;
      while (Date.now() < startDeadline) {
        const ready = await probeHealthz(
          ipcFetch,
          Math.min(probeTimeoutMs, 500),
          options.signal,
        );
        if (ready.healthy) {
          return {
            client,
            ipcEndpoint: paths.ipcEndpoint,
            stateDir: paths.stateDir,
          };
        }
        if (childExited) {
          // One final check in case a racing daemon won bind and this child exited silently on EADDRINUSE.
          const raceCheck = await probeHealthz(
            ipcFetch,
            Math.min(probeTimeoutMs, 500),
            options.signal,
          );
          if (raceCheck.healthy) {
            return {
              client,
              ipcEndpoint: paths.ipcEndpoint,
              stateDir: paths.stateDir,
            };
          }
          break;
        }
        await sleep(pollMs, options.signal);
        pollMs = Math.min(pollMs * 1.5, 100);
      }

      throw new Error(
        `Daemon failed to become ready on IPC endpoint '${paths.ipcEndpoint}'.`,
      );
    } finally {
      rmSync(paths.lockPath, { force: true });
    }
  }

  throw new Error(
    `Timed out waiting for daemon startup lock at '${paths.lockPath}'.`,
  );
}
