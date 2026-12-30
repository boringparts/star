import net from "node:net";

import {
  daemonOwnerRecordSchema,
  type DaemonOwnerRecord,
} from "@star/protocol";

export type OwnerSocketProbeResult =
  | {
      readonly alive: true;
      readonly record?: DaemonOwnerRecord;
      readonly errorCode?: string;
    }
  | { readonly alive: false; readonly errorCode: "ENOENT" | "ECONNREFUSED" };

function getSocketErrnoCode(error: unknown): string | undefined {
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

/**
 * Passively probes the state-directory lifetime owner Unix socket / named pipe
 * without creating directories or unlinking files.
 */
export async function probeOwnerSocket(
  ownerSocketPath: string,
  timeoutMs = 800,
  signal?: AbortSignal,
): Promise<OwnerSocketProbeResult> {
  const deadline = performance.now() + timeoutMs;
  const result = await probeOnce(ownerSocketPath, timeoutMs, signal);
  // A draining daemon can reset queued probes as it releases the socket. Confirm
  // the handoff with a fresh connection before treating the directory as free.
  if (result.errorCode === "ECONNRESET" || result.errorCode === "EPIPE") {
    const remainingMs = deadline - performance.now();
    if (remainingMs > 0) {
      return await probeOnce(ownerSocketPath, remainingMs, signal);
    }
  }
  return result;
}

async function probeOnce(
  ownerSocketPath: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<OwnerSocketProbeResult> {
  if (signal?.aborted) {
    const reason = signal.reason;
    if (reason instanceof Error) {
      throw reason;
    }
    const err = new Error(
      typeof reason === "string" && reason.length > 0
        ? reason
        : "The operation was aborted.",
    );
    err.name = "AbortError";
    throw err;
  }

  return await new Promise<OwnerSocketProbeResult>((resolve, reject) => {
    const socket = net.connect(ownerSocketPath);
    let raw = "";
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      cleanup();
      if (!settled) {
        settled = true;
        socket.destroy();
        const reason = signal?.reason;
        if (reason instanceof Error) {
          reject(reason);
          return;
        }
        const err = new Error(
          typeof reason === "string" && reason.length > 0
            ? reason
            : "The operation was aborted.",
        );
        err.name = "AbortError";
        reject(err);
      }
    };

    const timer = setTimeout(() => {
      cleanup();
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve({ alive: true });
      }
    }, timeoutMs);

    signal?.addEventListener("abort", onAbort, { once: true });
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      raw += chunk;
    });
    socket.once("end", () => {
      cleanup();
      if (settled) {
        return;
      }
      settled = true;
      try {
        const parsed = daemonOwnerRecordSchema.safeParse(
          JSON.parse(raw.trim()),
        );
        resolve(
          parsed.success
            ? { alive: true, record: parsed.data }
            : { alive: true },
        );
      } catch {
        resolve({ alive: true });
      }
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      cleanup();
      if (settled) {
        return;
      }
      settled = true;
      const errorCode = getSocketErrnoCode(error);
      // Only a missing or stale socket permits takeover. A reset or denied probe
      // leaves ownership uncertain, just like a timeout.
      resolve(
        errorCode === "ENOENT" || errorCode === "ECONNREFUSED"
          ? { alive: false, errorCode }
          : { alive: true, ...(errorCode !== undefined ? { errorCode } : {}) },
      );
    });
  });
}
