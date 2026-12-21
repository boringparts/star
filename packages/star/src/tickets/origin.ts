import { lstatSync, readFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";

import {
  archiveModeSchema,
  archiveNoticeSchema,
  sessionIdSchema,
  turnIdSchema,
  type ArchiveMode,
} from "@star/protocol";
import { z } from "zod";

import {
  buildCallerArchiveIntent,
  buildManagedCallerHeaders,
  inspectManagedCallerEnv,
} from "../shared/env.ts";
import { resolveStarPaths } from "../shared/paths.ts";
import { StarTicketsError } from "./errors.ts";
import type { ResolvedObservationArchiveMeta } from "./history-store.ts";

const IPC_PROBE_TIMEOUT_MS = 1500;
const MAX_ENDPOINT_RECORD_BYTES = 1024;
const MAX_ORIGIN_RESPONSE_BYTES = 64 * 1024;

const resolvedWriteOriginResponseSchema = z.discriminatedUnion("resolved", [
  z.object({
    resolved: z.literal(false),
  }),
  z.object({
    resolved: z.literal(true),
    origin: z.object({
      sessionId: sessionIdSchema,
      turnId: turnIdSchema.optional(),
      archiveMode: archiveModeSchema,
      archiveHubUrl: z.string().min(1).optional(),
    }),
  }),
]);

const resolvedTicketArchiveResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    archiveMode: archiveModeSchema,
    archiveHubUrl: z.string().min(1).optional(),
    archiveNotice: archiveNoticeSchema.optional(),
  }),
  z.object({
    ok: z.literal(false),
    code: z.string().min(1),
    message: z.string().min(1),
  }),
]);

export type TicketWriteOrigin = {
  readonly originSessionId: string;
  readonly originTurnId?: string | undefined;
  readonly originArchiveMode: ArchiveMode;
  readonly originArchiveHubUrl?: string | undefined;
};

type IpcProbeResponse =
  | {
      readonly kind: "response";
      readonly statusCode: number;
      readonly body: string;
    }
  | {
      readonly kind: "unreachable";
    }
  | {
      readonly kind: "failed";
    };

function getErrnoCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

function isUnreachableSocketError(error: unknown): boolean {
  const code = getErrnoCode(error);
  return code === "ENOENT" || code === "ECONNREFUSED" || code === "ENOTSOCK";
}

function readDaemonEndpointRecord(
  stateDirRealpath: string,
): string | undefined {
  const endpointPath = path.join(stateDirRealpath, "daemon.endpoint");
  try {
    const stat = lstatSync(endpointPath);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size === 0 ||
      stat.size > MAX_ENDPOINT_RECORD_BYTES
    ) {
      return undefined;
    }
    const raw = readFileSync(endpointPath, "utf8").trim();
    if (raw.length === 0 || /[\0\r\n]/u.test(raw)) {
      return undefined;
    }
    return raw;
  } catch {
    return undefined;
  }
}

function resolveCandidateDaemonSockets(
  env: Readonly<Record<string, string | undefined>>,
  targetStateDir: string,
): string[] {
  const home = env.HOME ?? homedir();
  const baseEnv: Record<string, string | undefined> = {
    ...env,
    STAR_STATE_DIR: targetStateDir,
  };
  const candidates: string[] = [];
  const addCandidate = (value: string | undefined): void => {
    if (
      value !== undefined &&
      value.length > 0 &&
      !candidates.includes(value)
    ) {
      candidates.push(value);
    }
  };

  try {
    const paths = resolveStarPaths(baseEnv, home);
    const hasExplicitSocket =
      (baseEnv.STAR_SOCKET_PATH?.trim().length ?? 0) > 0;
    if (hasExplicitSocket) {
      addCandidate(paths.ipcEndpoint);
      addCandidate(readDaemonEndpointRecord(paths.stateDirRealpath));
    } else {
      addCandidate(readDaemonEndpointRecord(paths.stateDirRealpath));
      addCandidate(paths.ipcEndpoint);
    }
  } catch {
    // An invalid STAR_SOCKET_PATH should not hide a valid daemon.endpoint record.
    try {
      const envWithoutSocket = { ...baseEnv };
      delete envWithoutSocket.STAR_SOCKET_PATH;
      const paths = resolveStarPaths(envWithoutSocket, home);
      addCandidate(readDaemonEndpointRecord(paths.stateDirRealpath));
    } catch {
      return candidates;
    }
  }
  return candidates;
}

function sendIpcRequest(options: {
  readonly socketPath: string;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | undefined;
  readonly readBody: boolean;
}): Promise<IpcProbeResponse> {
  return new Promise<IpcProbeResponse>((resolve) => {
    let settled = false;
    const finish = (outcome: IpcProbeResponse): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(outcome);
    };

    const reqHeaders: Record<string, string> = {
      host: "star.local",
      ...options.headers,
    };
    if (options.body !== undefined) {
      reqHeaders["content-length"] = String(
        Buffer.byteLength(options.body, "utf8"),
      );
    }

    let req: http.ClientRequest;
    try {
      req = http.request(
        {
          socketPath: options.socketPath,
          method: options.method,
          path: options.path,
          headers: reqHeaders,
          timeout: IPC_PROBE_TIMEOUT_MS,
        },
        (res) => {
          const statusCode = res.statusCode ?? 0;
          if (!options.readBody) {
            res.resume();
            finish({ kind: "response", statusCode, body: "" });
            return;
          }
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on("data", (chunk: Buffer | string) => {
            const buf =
              typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
            totalBytes += buf.byteLength;
            if (totalBytes > MAX_ORIGIN_RESPONSE_BYTES) {
              res.destroy();
              finish({ kind: "failed" });
              return;
            }
            chunks.push(buf);
          });
          res.once("end", () => {
            finish({
              kind: "response",
              statusCode,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
          res.once("error", () => {
            finish({ kind: "failed" });
          });
        },
      );
    } catch (error) {
      finish(
        isUnreachableSocketError(error)
          ? { kind: "unreachable" }
          : { kind: "failed" },
      );
      return;
    }

    req.once("timeout", () => {
      req.destroy();
      finish({ kind: "failed" });
    });
    req.once("error", (error: unknown) => {
      finish(
        isUnreachableSocketError(error)
          ? { kind: "unreachable" }
          : { kind: "failed" },
      );
    });

    if (options.body !== undefined) {
      req.end(options.body, "utf8");
    } else {
      req.end();
    }
  });
}

async function probeRunningDaemon(
  candidates: readonly string[],
  request: Omit<Parameters<typeof sendIpcRequest>[0], "socketPath">,
): Promise<IpcProbeResponse> {
  for (const socketPath of candidates) {
    const outcome = await sendIpcRequest({ ...request, socketPath });
    if (outcome.kind !== "unreachable") {
      return outcome;
    }
  }
  return { kind: "unreachable" };
}

/**
 * Passively queries the launching daemon for the caller's own ticket-write
 * origin without starting a daemon, mutating any file, or guessing from timing,
 * directory, process, or prompt content.
 */
export async function resolveManagedWriteOrigin(
  env: Readonly<Record<string, string | undefined>>,
  fallbackStateDirRealpath: string,
): Promise<TicketWriteOrigin | undefined> {
  const managedEnv = inspectManagedCallerEnv(env);
  if (
    !managedEnv.isManaged ||
    (managedEnv.callerToken === undefined &&
      managedEnv.workerToken === undefined)
  ) {
    return undefined;
  }

  // Prefer the launching daemon's state dir when it differs from ticket history storage.
  const targetStateDir = managedEnv.stateDir ?? fallbackStateDirRealpath;
  const candidates = resolveCandidateDaemonSockets(env, targetStateDir);
  if (candidates.length === 0) {
    return undefined;
  }

  const outcome = await probeRunningDaemon(candidates, {
    method: "POST",
    path: "/v1/managed/resolve-write-origin",
    headers: {
      ...buildManagedCallerHeaders(managedEnv),
      "content-type": "application/json",
    },
    body: "{}",
    readBody: true,
  });
  if (outcome.kind !== "response" || outcome.statusCode !== 200) {
    return undefined;
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(outcome.body);
  } catch {
    return undefined;
  }
  const parsed = resolvedWriteOriginResponseSchema.safeParse(rawJson);
  if (!parsed.success || !parsed.data.resolved) {
    return undefined;
  }

  return {
    originSessionId: parsed.data.origin.sessionId,
    ...(parsed.data.origin.turnId !== undefined
      ? { originTurnId: parsed.data.origin.turnId }
      : {}),
    originArchiveMode: parsed.data.origin.archiveMode,
    ...(parsed.data.origin.archiveHubUrl !== undefined
      ? { originArchiveHubUrl: parsed.data.origin.archiveHubUrl }
      : {}),
  };
}

/**
 * Passively asks a running daemon for `stateDirRealpath` to resolve the
 * effective reporting destination for a ticket operation without creating
 * directories, starting a daemon, or forwarding raw tokens. Returns `undefined`
 * when no daemon is reachable so callers fall back to passive disk/env checks.
 */
export async function resolveTicketArchiveMetaFromDaemon(
  env: Readonly<Record<string, string | undefined>>,
  stateDirRealpath: string,
): Promise<ResolvedObservationArchiveMeta | undefined> {
  const candidates = resolveCandidateDaemonSockets(env, stateDirRealpath);
  if (candidates.length === 0) {
    return undefined;
  }

  const managedEnv = inspectManagedCallerEnv(env);
  let sameStateDirAsManaged = false;
  if (managedEnv.isManaged) {
    if (managedEnv.stateDir === undefined) {
      sameStateDirAsManaged = true;
    } else {
      try {
        const home = env.HOME ?? homedir();
        const managedStateDir = resolveStarPaths(
          { ...env, STAR_STATE_DIR: managedEnv.stateDir },
          home,
        ).stateDirRealpath;
        sameStateDirAsManaged = managedStateDir === stateDirRealpath;
      } catch {
        sameStateDirAsManaged = false;
      }
    }
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(sameStateDirAsManaged ? buildManagedCallerHeaders(managedEnv) : {}),
  };
  const callerArchiveIntent = buildCallerArchiveIntent(env);

  const outcome = await probeRunningDaemon(candidates, {
    method: "POST",
    path: "/v1/tickets/resolve-archive",
    headers,
    body: JSON.stringify({ callerArchiveIntent }),
    readBody: true,
  });
  if (outcome.kind === "unreachable") {
    return undefined;
  }
  if (outcome.kind !== "response" || outcome.statusCode !== 200) {
    return {
      archiveMode: "local_only",
      archiveConflictReason: "DAEMON_ARCHIVE_RESOLVE_FAILED",
      archiveError:
        "Could not align archive settings with the running daemon; saved locally without queuing for upload.",
    };
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(outcome.body);
  } catch {
    return {
      archiveMode: "local_only",
      archiveConflictReason: "DAEMON_ARCHIVE_RESOLVE_FAILED",
      archiveError:
        "Running daemon returned an invalid archive resolution response; saved locally without queuing for upload.",
    };
  }

  const parsed = resolvedTicketArchiveResponseSchema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      archiveMode: "local_only",
      archiveConflictReason: "DAEMON_ARCHIVE_RESOLVE_FAILED",
      archiveError:
        "Running daemon returned an invalid archive resolution response; saved locally without queuing for upload.",
    };
  }

  if (!parsed.data.ok) {
    return {
      archiveMode: "local_only",
      archiveConflictReason: parsed.data.code,
      archiveError: parsed.data.message,
    };
  }

  return {
    archiveMode: parsed.data.archiveMode,
    ...(parsed.data.archiveHubUrl !== undefined
      ? { archiveHubUrl: parsed.data.archiveHubUrl }
      : {}),
    ...(parsed.data.archiveNotice !== undefined
      ? {
          archiveConflictReason: parsed.data.archiveNotice.code,
          archiveNotice: parsed.data.archiveNotice,
        }
      : {}),
  };
}

/**
 * Enforces that managed callers cannot reverse-lookup ticket history by turnId
 * unless the running daemon confirms the caller's session has
 * `allowNestedDispatch` enabled. Fails closed when verification is unavailable.
 */
export async function assertManagedTurnHistoryAuthorized(
  env: Readonly<Record<string, string | undefined>>,
  resolveFallbackStateDir: () => string,
): Promise<void> {
  const managedEnv = inspectManagedCallerEnv(env);
  if (!managedEnv.isManaged) {
    return;
  }
  if (!managedEnv.hasDaemonCredentials) {
    throw new StarTicketsError({
      category: "managed_forbidden",
      code: "MANAGED_RECURSION_FORBIDDEN",
      message:
        "Managed callers without nested dispatch authorization are forbidden from querying ticket history by turnId.",
    });
  }

  const targetStateDir = managedEnv.stateDir ?? resolveFallbackStateDir();
  const candidates = resolveCandidateDaemonSockets(env, targetStateDir);
  if (candidates.length === 0) {
    throw new StarTicketsError({
      category: "managed_forbidden",
      code: "MANAGED_RECURSION_FORBIDDEN",
      message:
        "Cannot verify nested dispatch authorization for managed turn history lookup.",
    });
  }

  const outcome = await probeRunningDaemon(candidates, {
    method: "GET",
    path: "/v1/sessions?allRepos=true&limit=1",
    headers: buildManagedCallerHeaders(managedEnv),
    readBody: false,
  });
  if (outcome.kind !== "response" || outcome.statusCode !== 200) {
    throw new StarTicketsError({
      category: "managed_forbidden",
      code: "MANAGED_RECURSION_FORBIDDEN",
      message:
        "Managed caller is not authorized to query ticket history by turnId (requires an open session with allowNestedDispatch enabled).",
    });
  }
}
