import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  configApplyResponseSchema,
  daemonErrorBodySchema,
  daemonHealthResponseSchema,
  daemonStatusResultSchema,
  daemonStopHttpResponseSchema,
  hubWorkResponseSchema,
  LOCAL_IPC_PROTOCOL_VERSION,
  type ConfigApplyRequest,
  type ConfigApplyResponse,
  type DaemonHealthResponse,
  type DaemonOwnerRecord,
  type DaemonStatusResult,
  type DaemonStopResult,
  type HubWorkResponse,
} from "@star/protocol";
import { hc } from "hono/client";

import type { DaemonApi } from "../daemon/app.ts";
import { stripParentAgentPollution } from "../shared/env.ts";
import {
  readNodeConfig,
  readNodeIdentityAnchor,
  summarizeDaemonConfig,
  validateNodeNameEnv,
} from "../shared/node-config.ts";
import {
  probeOwnerSocket,
  type OwnerSocketProbeResult,
} from "../shared/owner-probe.ts";
import {
  ensureCanonicalDirectory,
  resolveStarPaths,
  type StarPaths,
} from "../shared/paths.ts";
import {
  assertSupportedStateDirGeneration,
  StateGenerationError,
} from "../shared/state-generation.ts";
import { createIpcFetch } from "./ipc-fetch.ts";

export type DaemonClient = ReturnType<typeof hc<DaemonApi>>;

export type DaemonRpcErrorCategory =
  | "invalid_argument"
  | "config_conflict"
  | "node_conflict"
  | "managed_forbidden"
  | "transport_failed"
  | "state_conflict"
  | "invalid_response";

/**
 * Typed error raised by the RPC handshake and daemon startup coordinator,
 * mapped cleanly by `StarClient` into `StarClientError`.
 */
export class DaemonRpcError extends Error {
  override readonly name = "DaemonRpcError";
  readonly category: DaemonRpcErrorCategory;
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly retryable: boolean;

  constructor(init: {
    readonly category: DaemonRpcErrorCategory;
    readonly code: string;
    readonly message: string;
    readonly details?: Readonly<Record<string, unknown>>;
    readonly retryable?: boolean;
    readonly cause?: unknown;
  }) {
    super(
      init.message,
      init.cause !== undefined ? { cause: init.cause } : undefined,
    );
    this.category = init.category;
    this.code = init.code;
    if (init.details !== undefined) {
      this.details = init.details;
    }
    this.retryable = init.retryable ?? init.category === "transport_failed";
  }
}

type HealthProbeOutcome =
  | { readonly kind: "healthy"; readonly health: DaemonHealthResponse }
  | { readonly kind: "shutting_down"; readonly health: DaemonHealthResponse }
  | {
      readonly kind: "not_listening";
      readonly errorCode: "ENOENT" | "ECONNREFUSED";
    }
  | {
      readonly kind: "unresponsive";
      readonly timedOut?: boolean;
      readonly httpStatus?: number;
      readonly detail: string;
    }
  | {
      readonly kind: "connection_reset";
      readonly errorCode?: string;
      readonly detail: string;
    }
  | {
      readonly kind: "occupied_non_star";
      readonly httpStatus?: number;
      readonly errorCode?: string;
      readonly detail: string;
    }
  | {
      readonly kind: "protocol_incompatible";
      readonly actualProtocolVersion?: unknown;
      readonly pid?: unknown;
      readonly nodeId?: unknown;
      readonly daemonInstanceId?: unknown;
    }
  | {
      readonly kind: "other_node";
      readonly health: DaemonHealthResponse;
    }
  | {
      readonly kind: "node_identity_conflict";
      readonly health: DaemonHealthResponse;
      readonly requestedNodeName: string;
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

function validateAndResolvePaths(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
}): {
  readonly paths: StarPaths;
  readonly requestedNodeName: string | undefined;
} {
  const nodeNameCheck = validateNodeNameEnv(options.env);
  if (!nodeNameCheck.ok) {
    const recommendedAction =
      "Unset STAR_NODE_NAME or set it to 1-128 characters from [A-Za-z0-9._-] (not '.' or '..').";
    throw new DaemonRpcError({
      category: "invalid_argument",
      code: nodeNameCheck.code,
      message: `${nodeNameCheck.message} ${recommendedAction}`,
      details: { recommendedAction },
      retryable: false,
    });
  }

  let paths: StarPaths;
  try {
    paths = resolveStarPaths(options.env, options.homeDir ?? homedir());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const isSocketPath = message.includes("STAR_SOCKET_PATH");
    const recommendedAction = isSocketPath
      ? "Provide a shorter STAR_SOCKET_PATH (at most 96 UTF-8 bytes) or unset STAR_SOCKET_PATH."
      : "Check STAR_STATE_DIR and ensure it resolves to a valid directory path.";
    throw new DaemonRpcError({
      category: "invalid_argument",
      code: isSocketPath ? "INVALID_SOCKET_PATH" : "INVALID_STATE_DIR",
      message,
      details: { recommendedAction },
      cause: error,
      retryable: false,
    });
  }

  try {
    const st = statSync(paths.stateDirRealpath);
    if (!st.isDirectory()) {
      const recommendedAction =
        "Point STAR_STATE_DIR to a directory path rather than an existing file.";
      throw new DaemonRpcError({
        category: "invalid_argument",
        code: "INVALID_STATE_DIR",
        message: `State directory path '${paths.stateDirRealpath}' exists and is not a directory. ${recommendedAction}`,
        details: {
          stateDirRealpath: paths.stateDirRealpath,
          recommendedAction,
        },
        retryable: false,
      });
    }
  } catch (error) {
    if (error instanceof DaemonRpcError) {
      throw error;
    }
    const code = getErrorCode(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      const recommendedAction =
        "Check filesystem permissions for STAR_STATE_DIR and retry.";
      throw new DaemonRpcError({
        category: "invalid_argument",
        code: "INVALID_STATE_DIR",
        message: `Cannot inspect state directory '${paths.stateDirRealpath}': ${error instanceof Error ? error.message : String(error)}`,
        details: {
          stateDirRealpath: paths.stateDirRealpath,
          recommendedAction,
        },
        cause: error,
        retryable: false,
      });
    }
  }

  return { paths, requestedNodeName: nodeNameCheck.nodeName };
}

async function probeEndpointHealth(options: {
  readonly ipcFetch: typeof fetch;
  readonly expectedStateDirRealpathHash: string;
  readonly requestedNodeName: string | undefined;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}): Promise<HealthProbeOutcome> {
  if (options.signal?.aborted) {
    throw toAbortError(options.signal.reason);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const onParentAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const client = hc<DaemonApi>("http://star.local", {
      fetch: options.ipcFetch,
    });
    const response = await client.healthz.$get(undefined, {
      init: { signal: controller.signal },
    });

    if (response.status >= 500) {
      return {
        kind: "unresponsive",
        httpStatus: response.status,
        detail: `HTTP ${String(response.status)}`,
      };
    }

    if (response.status !== 200) {
      return {
        kind: "occupied_non_star",
        httpStatus: response.status,
        detail: `HTTP ${String(response.status)}`,
      };
    }

    const rawText = await response.text();
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return {
        kind: "occupied_non_star",
        detail: "Non-JSON /healthz response",
      };
    }

    if (typeof parsedJson !== "object" || parsedJson === null) {
      return {
        kind: "occupied_non_star",
        detail: "Unexpected /healthz response type",
      };
    }

    const record = parsedJson as Record<string, unknown>;
    const looksLikeStarHealthz =
      record.status === "ok" &&
      (typeof record.pid === "number" ||
        typeof record.nodeId === "string" ||
        "protocolVersion" in record);

    if (!looksLikeStarHealthz) {
      return {
        kind: "occupied_non_star",
        detail: "Endpoint does not serve the star daemon /healthz contract",
      };
    }

    if (
      typeof record.protocolVersion !== "number" ||
      !Number.isInteger(record.protocolVersion) ||
      record.protocolVersion !== LOCAL_IPC_PROTOCOL_VERSION
    ) {
      return {
        kind: "protocol_incompatible",
        actualProtocolVersion: record.protocolVersion,
        pid: record.pid,
        nodeId: record.nodeId,
        daemonInstanceId: record.daemonInstanceId,
      };
    }

    const parsedHealth = daemonHealthResponseSchema.safeParse(record);
    if (!parsedHealth.success) {
      return {
        kind: "occupied_non_star",
        detail: `Malformed v2 /healthz response: ${parsedHealth.error.issues[0]?.message ?? "schema mismatch"}`,
      };
    }

    const health = parsedHealth.data;
    if (health.stateDirRealpathHash !== options.expectedStateDirRealpathHash) {
      return { kind: "other_node", health };
    }
    if (
      options.requestedNodeName !== undefined &&
      health.nodeId !== options.requestedNodeName
    ) {
      return {
        kind: "node_identity_conflict",
        health,
        requestedNodeName: options.requestedNodeName,
      };
    }
    if (health.shuttingDown) {
      return { kind: "shutting_down", health };
    }
    return { kind: "healthy", health };
  } catch (error) {
    if (options.signal?.aborted) {
      throw toAbortError(options.signal.reason);
    }
    const errorCode = getErrorCode(error);
    if (errorCode === "ENOENT" || errorCode === "ECONNREFUSED") {
      return { kind: "not_listening", errorCode };
    }
    const timedOut = error instanceof Error && error.name === "AbortError";
    const detail = error instanceof Error ? error.message : String(error);
    if (timedOut) {
      return { kind: "unresponsive", timedOut: true, detail };
    }
    if (errorCode === "ECONNRESET" || errorCode === "EPIPE") {
      return { kind: "connection_reset", errorCode, detail };
    }
    return {
      kind: "occupied_non_star",
      ...(errorCode !== undefined ? { errorCode } : {}),
      detail,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

function throwForIncompatibleHealthOutcome(
  outcome: Exclude<
    HealthProbeOutcome,
    | { readonly kind: "healthy" }
    | { readonly kind: "shutting_down" }
    | { readonly kind: "not_listening" }
  >,
  paths: StarPaths,
): never {
  if (outcome.kind === "protocol_incompatible") {
    const versionDesc =
      outcome.actualProtocolVersion === undefined
        ? "missing protocolVersion (legacy star daemon)"
        : typeof outcome.actualProtocolVersion === "number" ||
            typeof outcome.actualProtocolVersion === "string"
          ? `protocolVersion=${String(outcome.actualProtocolVersion)}`
          : "invalid protocolVersion";
    const pidLabel =
      typeof outcome.pid === "number" ? String(outcome.pid) : "unknown";
    const nodeLabel =
      typeof outcome.nodeId === "string" ? outcome.nodeId : "unknown";
    const targetDesc =
      typeof outcome.nodeId === "string" || typeof outcome.pid === "number"
        ? ` (pid=${pidLabel}, nodeId='${nodeLabel}')`
        : "";
    const recommendedAction = `Restart or stop the running daemon (for example with 'star daemon restart') or align client and daemon versions; refusing to auto-replace the running process.`;
    throw new DaemonRpcError({
      category: "node_conflict",
      code: "PROTOCOL_INCOMPATIBLE",
      message: `Daemon at '${paths.ipcEndpoint}'${targetDesc} uses an incompatible local IPC protocol (${versionDesc}, expected ${String(LOCAL_IPC_PROTOCOL_VERSION)}). ${recommendedAction}`,
      details: {
        status: "protocol_incompatible",
        expectedProtocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
        ...(outcome.actualProtocolVersion !== undefined
          ? { actualProtocolVersion: outcome.actualProtocolVersion }
          : {}),
        ...(typeof outcome.pid === "number" ? { pid: outcome.pid } : {}),
        ...(typeof outcome.nodeId === "string"
          ? { nodeId: outcome.nodeId }
          : {}),
        ...(typeof outcome.daemonInstanceId === "string"
          ? { daemonInstanceId: outcome.daemonInstanceId }
          : {}),
        ipcEndpoint: paths.ipcEndpoint,
        stateDir: paths.stateDir,
        stateDirRealpath: paths.stateDirRealpath,
        stateDirRealpathHash: paths.stateDirRealpathHash,
        recommendedAction,
      },
      retryable: false,
    });
  }

  if (outcome.kind === "other_node") {
    const recommendedAction =
      "Use a distinct STAR_SOCKET_PATH for this state directory or unset STAR_SOCKET_PATH to use the default per-state-directory endpoint.";
    throw new DaemonRpcError({
      category: "node_conflict",
      code: "SOCKET_OWNED_BY_OTHER_NODE",
      message: `IPC endpoint '${paths.ipcEndpoint}' is owned by another star node (nodeId='${outcome.health.nodeId}', pid=${String(outcome.health.pid)}). ${recommendedAction}`,
      details: {
        status: "address_in_use",
        reason: "other_node",
        ipcEndpoint: paths.ipcEndpoint,
        ownerPid: outcome.health.pid,
        ownerNodeId: outcome.health.nodeId,
        ownerDaemonInstanceId: outcome.health.daemonInstanceId,
        ownerStateDirRealpathHash: outcome.health.stateDirRealpathHash,
        expectedStateDirRealpathHash: paths.stateDirRealpathHash,
        recommendedAction,
      },
      retryable: false,
    });
  }

  if (outcome.kind === "node_identity_conflict") {
    const recommendedAction = `Unset STAR_NODE_NAME or set STAR_NODE_NAME='${outcome.health.nodeId}' to match the initialized node identity.`;
    throw new DaemonRpcError({
      category: "node_conflict",
      code: "NODE_IDENTITY_CONFLICT",
      message: `Node at '${paths.stateDirRealpath}' is initialized with nodeId '${outcome.health.nodeId}', which conflicts with STAR_NODE_NAME '${outcome.requestedNodeName}'. ${recommendedAction}`,
      details: {
        status: "node_conflict",
        persistedNodeId: outcome.health.nodeId,
        requestedNodeId: outcome.requestedNodeName,
        pid: outcome.health.pid,
        daemonInstanceId: outcome.health.daemonInstanceId,
        ipcEndpoint: paths.ipcEndpoint,
        stateDirRealpath: paths.stateDirRealpath,
        recommendedAction,
      },
      retryable: false,
    });
  }

  if (
    outcome.kind === "occupied_non_star" ||
    outcome.kind === "connection_reset"
  ) {
    const recommendedAction =
      "Choose a different STAR_SOCKET_PATH or stop the non-star process listening on that path.";
    throw new DaemonRpcError({
      category: "node_conflict",
      code: "SOCKET_OCCUPIED_NON_STAR",
      message: `Active IPC endpoint '${paths.ipcEndpoint}' is occupied by a non-star listener (${outcome.detail}); refusing to remove active endpoint. ${recommendedAction}`,
      details: {
        status: "address_in_use",
        reason: "non_star",
        ipcEndpoint: paths.ipcEndpoint,
        ...(outcome.errorCode !== undefined
          ? { errorCode: outcome.errorCode }
          : {}),
        ...(outcome.kind === "occupied_non_star" &&
        outcome.httpStatus !== undefined
          ? { httpStatus: outcome.httpStatus }
          : {}),
        recommendedAction,
      },
      retryable: false,
    });
  }

  const diagnostic =
    outcome.httpStatus !== undefined
      ? `HTTP ${String(outcome.httpStatus)}`
      : outcome.timedOut
        ? "probe timed out"
        : outcome.detail;
  const recommendedAction =
    "Check whether the running daemon is overloaded or wedged, and inspect its process state before intervening.";
  throw new DaemonRpcError({
    category: "transport_failed",
    code: "DAEMON_UNRESPONSIVE",
    message: `Active daemon IPC endpoint '${paths.ipcEndpoint}' failed health probe (${diagnostic}); refusing to remove endpoint or spawn a duplicate daemon.`,
    details: {
      status: "unresponsive",
      ipcEndpoint: paths.ipcEndpoint,
      stateDir: paths.stateDir,
      stateDirRealpath: paths.stateDirRealpath,
      ...(outcome.timedOut ? { timedOut: true } : {}),
      ...(outcome.httpStatus !== undefined
        ? { httpStatus: outcome.httpStatus }
        : {}),
      recommendedAction,
    },
    retryable: true,
  });
}

function throwForOwnerManagedElsewhere(
  ownerProbe: Extract<OwnerSocketProbeResult, { readonly alive: true }>,
  paths: StarPaths,
): never {
  const rec = ownerProbe.record;
  const nodeDesc = rec?.nodeId !== undefined ? `nodeId='${rec.nodeId}', ` : "";
  const endpointInfo =
    rec !== undefined
      ? `pid ${String(rec.pid)} (${nodeDesc}instance='${rec.daemonInstanceId}') on IPC endpoint '${rec.ipcEndpoint}'`
      : "an active daemon process";
  const recommendedAction =
    rec !== undefined
      ? `Connect using STAR_SOCKET_PATH='${rec.ipcEndpoint}' or unset STAR_SOCKET_PATH if targeting the default endpoint.`
      : "Wait for the active daemon to finish initializing or connect using its active STAR_SOCKET_PATH.";
  throw new DaemonRpcError({
    category: "node_conflict",
    code: "STATE_DIR_ALREADY_MANAGED",
    message: `State directory '${paths.stateDirRealpath}' is already managed by ${endpointInfo}, which differs from requested endpoint '${paths.ipcEndpoint}'. ${recommendedAction}`,
    details: {
      status: "node_conflict",
      ...(rec !== undefined
        ? {
            pid: rec.pid,
            ...(rec.nodeId !== undefined ? { nodeId: rec.nodeId } : {}),
            daemonInstanceId: rec.daemonInstanceId,
            ownerIpcEndpoint: rec.ipcEndpoint,
          }
        : {}),
      requestedIpcEndpoint: paths.ipcEndpoint,
      stateDir: paths.stateDir,
      stateDirRealpath: paths.stateDirRealpath,
      stateDirRealpathHash: paths.stateDirRealpathHash,
      recommendedAction,
    },
    retryable: false,
  });
}

function buildFallbackDaemonStatus(options: {
  readonly health: DaemonHealthResponse;
  readonly paths: StarPaths;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly alreadyRunning?: boolean;
}): DaemonStatusResult {
  return {
    status: "running",
    running: true,
    ...(options.alreadyRunning !== undefined
      ? { alreadyRunning: options.alreadyRunning }
      : {}),
    protocolVersion: options.health.protocolVersion,
    pid: options.health.pid,
    daemonInstanceId: options.health.daemonInstanceId,
    nodeId: options.health.nodeId,
    shuttingDown: options.health.shuttingDown,
    stateDir: options.paths.stateDir,
    stateDirRealpath: options.paths.stateDirRealpath,
    stateDirRealpathHash: options.paths.stateDirRealpathHash,
    worktreesDir: options.paths.worktreesDir,
    ipcEndpoint: options.paths.ipcEndpoint,
    ownerSocketPath: options.paths.ownerSocketPath,
    config: summarizeDaemonConfig({
      stateDirRealpath: options.paths.stateDirRealpath,
      env: options.env,
      expectedNodeId: options.health.nodeId,
    }),
  };
}

function buildStatusFromOwnerRecord(options: {
  readonly record: DaemonOwnerRecord;
  readonly paths: StarPaths;
  readonly env: Readonly<Record<string, string | undefined>>;
}): DaemonStatusResult {
  return {
    status: "running",
    running: true,
    protocolVersion: options.record.protocolVersion,
    pid: options.record.pid,
    daemonInstanceId: options.record.daemonInstanceId,
    nodeId: options.record.nodeId,
    shuttingDown: options.record.shuttingDown,
    stateDir: options.paths.stateDir,
    stateDirRealpath: options.paths.stateDirRealpath,
    stateDirRealpathHash: options.paths.stateDirRealpathHash,
    worktreesDir: options.paths.worktreesDir,
    ipcEndpoint: options.paths.ipcEndpoint,
    ownerSocketPath: options.paths.ownerSocketPath,
    config: summarizeDaemonConfig({
      stateDirRealpath: options.paths.stateDirRealpath,
      env: options.env,
      ...(options.record.nodeId !== undefined
        ? { expectedNodeId: options.record.nodeId }
        : {}),
    }),
  };
}

async function fetchRichDaemonStatus(options: {
  readonly ipcFetch: typeof fetch;
  readonly health: DaemonHealthResponse;
  readonly paths: StarPaths;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
  readonly alreadyRunning?: boolean;
}): Promise<DaemonStatusResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const onParentAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  try {
    const client = hc<DaemonApi>("http://star.local", {
      fetch: options.ipcFetch,
    });
    const res = await (() =>
      client.v1.daemon.status.$get(undefined, {
        init: { signal: controller.signal },
      }))().catch((error: unknown) => {
      if (options.signal?.aborted) {
        throw toAbortError(options.signal.reason);
      }
      const timedOut =
        controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError");
      if (timedOut) {
        const recommendedAction =
          "Check whether the running daemon is overloaded or wedged, and inspect its process state before intervening.";
        throw new DaemonRpcError({
          category: "transport_failed",
          code: "DAEMON_UNRESPONSIVE",
          message: `Daemon status request to '${options.paths.ipcEndpoint}' timed out after ${String(options.timeoutMs)}ms. ${recommendedAction}`,
          details: {
            status: "unresponsive",
            ipcEndpoint: options.paths.ipcEndpoint,
            stateDirRealpath: options.paths.stateDirRealpath,
            timedOut: true,
            recommendedAction,
          },
          cause: error,
          retryable: true,
        });
      }
      throw new DaemonRpcError({
        category: "transport_failed",
        code: "DAEMON_TRANSPORT_FAILED",
        message: `Failed requesting daemon status from '${options.paths.ipcEndpoint}': ${error instanceof Error ? error.message : String(error)}`,
        details: {
          ipcEndpoint: options.paths.ipcEndpoint,
          stateDirRealpath: options.paths.stateDirRealpath,
        },
        cause: error,
        retryable: true,
      });
    });

    const statusCode: number = res.status;
    if (statusCode === 404) {
      // Lightweight test stubs that only serve /healthz return HTTP 404 here.
      return buildFallbackDaemonStatus({
        health: options.health,
        paths: options.paths,
        env: options.env,
        ...(options.alreadyRunning !== undefined
          ? { alreadyRunning: options.alreadyRunning }
          : {}),
      });
    }

    if (statusCode >= 500) {
      const recommendedAction =
        "Check whether the running daemon is healthy or inspect daemon diagnostics before retrying.";
      throw new DaemonRpcError({
        category: "transport_failed",
        code: "DAEMON_UNRESPONSIVE",
        message: `Daemon at '${options.paths.ipcEndpoint}' returned HTTP ${String(statusCode)} from /v1/daemon/status. ${recommendedAction}`,
        details: {
          status: "unresponsive",
          ipcEndpoint: options.paths.ipcEndpoint,
          httpStatus: statusCode,
          recommendedAction,
        },
        retryable: true,
      });
    }

    if (statusCode !== 200) {
      throw new DaemonRpcError({
        category: "invalid_response",
        code: "INVALID_RESPONSE_SCHEMA",
        message: `Daemon at '${options.paths.ipcEndpoint}' returned unexpected HTTP ${String(statusCode)} from /v1/daemon/status.`,
        details: {
          ipcEndpoint: options.paths.ipcEndpoint,
          httpStatus: statusCode,
        },
        retryable: false,
      });
    }

    let rawJson: unknown;
    try {
      rawJson = await res.json();
    } catch (error) {
      if (options.signal?.aborted) {
        throw toAbortError(options.signal.reason);
      }
      if (controller.signal.aborted) {
        throw new DaemonRpcError({
          category: "transport_failed",
          code: "DAEMON_UNRESPONSIVE",
          message: `Daemon status response body from '${options.paths.ipcEndpoint}' timed out.`,
          details: {
            status: "unresponsive",
            ipcEndpoint: options.paths.ipcEndpoint,
            timedOut: true,
          },
          cause: error,
          retryable: true,
        });
      }
      throw new DaemonRpcError({
        category: "invalid_response",
        code: "INVALID_RESPONSE_JSON",
        message: `Daemon at '${options.paths.ipcEndpoint}' returned malformed JSON from /v1/daemon/status.`,
        details: { ipcEndpoint: options.paths.ipcEndpoint },
        cause: error,
        retryable: false,
      });
    }

    const parsed = daemonStatusResultSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new DaemonRpcError({
        category: "invalid_response",
        code: "INVALID_RESPONSE_SCHEMA",
        message: `Daemon status response from '${options.paths.ipcEndpoint}' failed schema validation: ${parsed.error.issues[0]?.message ?? "schema mismatch"}`,
        details: {
          ipcEndpoint: options.paths.ipcEndpoint,
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.map(String),
            message: issue.message,
          })),
        },
        retryable: false,
      });
    }

    return {
      ...parsed.data,
      stateDir: options.paths.stateDir,
      ipcEndpoint: options.paths.ipcEndpoint,
      ...(options.alreadyRunning !== undefined
        ? { alreadyRunning: options.alreadyRunning }
        : {}),
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

function createCorruptNodeIdentityError(options: {
  readonly anchorPath: string;
  readonly error: string;
  readonly stateDirRealpath: string;
  readonly ipcEndpoint: string;
  readonly message: string;
  readonly recommendedAction: string;
  readonly extraDetails?: Readonly<Record<string, unknown>>;
}): DaemonRpcError {
  return new DaemonRpcError({
    category: "node_conflict",
    code: "NODE_IDENTITY_CONFLICT",
    message: options.message,
    details: {
      status: "node_conflict",
      anchorPath: options.anchorPath,
      stateDirRealpath: options.stateDirRealpath,
      ipcEndpoint: options.ipcEndpoint,
      recommendedAction: options.recommendedAction,
      ...options.extraDetails,
    },
    retryable: false,
  });
}

function createConflictingNodeNameError(options: {
  readonly stateDirRealpath: string;
  readonly ipcEndpoint: string;
  readonly persistedNodeId: string;
  readonly requestedNodeName: string;
  readonly extraDetails?: Readonly<Record<string, unknown>>;
}): DaemonRpcError {
  const recommendedAction = `Unset STAR_NODE_NAME or set STAR_NODE_NAME='${options.persistedNodeId}' to match the initialized node identity.`;
  return new DaemonRpcError({
    category: "node_conflict",
    code: "NODE_IDENTITY_CONFLICT",
    message: `Node at '${options.stateDirRealpath}' is already initialized with nodeId '${options.persistedNodeId}'; refusing conflicting STAR_NODE_NAME '${options.requestedNodeName}'. ${recommendedAction}`,
    details: {
      status: "node_conflict",
      persistedNodeId: options.persistedNodeId,
      requestedNodeId: options.requestedNodeName,
      stateDirRealpath: options.stateDirRealpath,
      ipcEndpoint: options.ipcEndpoint,
      recommendedAction,
      ...options.extraDetails,
    },
    retryable: false,
  });
}

function assertStateDirSupportedOrThrow(paths: StarPaths): void {
  try {
    assertSupportedStateDirGeneration(paths.stateDirRealpath, {
      worktreesDir: paths.worktreesDir,
    });
  } catch (error) {
    if (error instanceof StateGenerationError) {
      throw new DaemonRpcError({
        category: error.category,
        code: error.code,
        message: error.message,
        details: error.details,
        retryable: false,
        cause: error,
      });
    }
    throw error;
  }
}

function resolveStoppedNodeIdentityOrThrow(options: {
  readonly paths: StarPaths;
  readonly requestedNodeName: string | undefined;
}): {
  readonly anchoredNodeId: string | undefined;
  readonly persistedNodeId: string | undefined;
} {
  assertStateDirSupportedOrThrow(options.paths);
  const anchor = readNodeIdentityAnchor(options.paths.stateDirRealpath);
  if (anchor.kind === "corrupt") {
    const recommendedAction = `Inspect or repair '${anchor.anchorPath}' before continuing.`;
    throw createCorruptNodeIdentityError({
      anchorPath: anchor.anchorPath,
      error: anchor.error,
      stateDirRealpath: options.paths.stateDirRealpath,
      ipcEndpoint: options.paths.ipcEndpoint,
      message: `${anchor.error} ${recommendedAction}`,
      recommendedAction,
    });
  }

  const anchoredNodeId =
    anchor.kind === "ok" ? anchor.identity.nodeId : undefined;
  const diskConfig = readNodeConfig(
    options.paths.stateDirRealpath,
    anchoredNodeId !== undefined
      ? { expectedNodeId: anchoredNodeId }
      : undefined,
  );
  const persistedNodeId =
    anchoredNodeId ??
    (diskConfig.kind === "ok" ? diskConfig.config.nodeId : undefined);

  if (
    persistedNodeId !== undefined &&
    options.requestedNodeName !== undefined &&
    persistedNodeId !== options.requestedNodeName
  ) {
    throw createConflictingNodeNameError({
      stateDirRealpath: options.paths.stateDirRealpath,
      ipcEndpoint: options.paths.ipcEndpoint,
      persistedNodeId,
      requestedNodeName: options.requestedNodeName,
    });
  }

  return { anchoredNodeId, persistedNodeId };
}

/**
 * Passively inspects whether the target state directory has already initialized a
 * durable node identity (`node-identity.json` or existing SQLite database), without
 * creating directories or opening SQLite.
 */
export function inspectNodeInitialization(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
}): {
  readonly paths: StarPaths;
  readonly initialized: boolean;
  readonly initializedNodeId: string | undefined;
} {
  const { paths } = validateAndResolvePaths(options);
  assertStateDirSupportedOrThrow(paths);
  const anchor = readNodeIdentityAnchor(paths.stateDirRealpath);
  if (anchor.kind === "corrupt") {
    const recommendedAction = `Inspect or repair '${anchor.anchorPath}' before continuing.`;
    throw new DaemonRpcError({
      category: "node_conflict",
      code: "NODE_IDENTITY_CONFLICT",
      message: `${anchor.error} ${recommendedAction}`,
      details: {
        status: "node_conflict",
        stateDirRealpath: paths.stateDirRealpath,
        ipcEndpoint: paths.ipcEndpoint,
        recommendedAction,
      },
      retryable: false,
    });
  }
  if (anchor.kind === "ok") {
    return {
      paths,
      initialized: true,
      initializedNodeId: anchor.identity.nodeId,
    };
  }
  if (existsSync(paths.dbPath)) {
    const diskConfig = readNodeConfig(paths.stateDirRealpath);
    return {
      paths,
      initialized: true,
      initializedNodeId:
        diskConfig.kind === "ok" ? diskConfig.config.nodeId : undefined,
    };
  }
  return {
    paths,
    initialized: false,
    initializedNodeId: undefined,
  };
}

/**
 * Passively inspects local daemon status, identity, and effective configuration
 * with zero filesystem writes, no daemon spawning, no SQLite initialization, and
 * no harness probing.
 */
export async function probeDaemonStatus(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly probeTimeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<DaemonStatusResult> {
  if (options.signal?.aborted) {
    throw toAbortError(options.signal.reason);
  }

  const { paths, requestedNodeName } = validateAndResolvePaths(options);
  const ipcFetch = createIpcFetch(paths.ipcEndpoint);
  const timeoutMs = options.probeTimeoutMs ?? 1500;

  let healthOutcome = await probeEndpointHealth({
    ipcFetch,
    expectedStateDirRealpathHash: paths.stateDirRealpathHash,
    requestedNodeName,
    timeoutMs,
    signal: options.signal,
  });

  if (healthOutcome.kind === "connection_reset") {
    const ownerDuringReset = await probeOwnerSocket(
      paths.ownerSocketPath,
      500,
      options.signal,
    );
    if (
      ownerDuringReset.alive &&
      ownerDuringReset.record?.shuttingDown &&
      ownerDuringReset.record.ipcEndpoint === paths.ipcEndpoint
    ) {
      return buildStatusFromOwnerRecord({
        record: ownerDuringReset.record,
        paths,
        env: options.env,
      });
    }
    // Retry once after a brief backoff so a transient Unix-socket EPIPE/ECONNRESET
    // against a live or just-exited Star daemon is not misclassified as a non-star listener.
    await sleep(30, options.signal);
    healthOutcome = await probeEndpointHealth({
      ipcFetch,
      expectedStateDirRealpathHash: paths.stateDirRealpathHash,
      requestedNodeName,
      timeoutMs,
      signal: options.signal,
    });
  }

  if (
    healthOutcome.kind === "healthy" ||
    healthOutcome.kind === "shutting_down"
  ) {
    return await fetchRichDaemonStatus({
      ipcFetch,
      health: healthOutcome.health,
      paths,
      env: options.env,
      timeoutMs,
      signal: options.signal,
    });
  }

  if (healthOutcome.kind !== "not_listening") {
    if (healthOutcome.kind === "connection_reset") {
      const ownerAfterRetry = await probeOwnerSocket(
        paths.ownerSocketPath,
        500,
        options.signal,
      );
      if (
        ownerAfterRetry.alive &&
        ownerAfterRetry.record?.shuttingDown &&
        ownerAfterRetry.record.ipcEndpoint === paths.ipcEndpoint
      ) {
        return buildStatusFromOwnerRecord({
          record: ownerAfterRetry.record,
          paths,
          env: options.env,
        });
      }
    }
    throwForIncompatibleHealthOutcome(healthOutcome, paths);
  }

  const ownerProbe = await probeOwnerSocket(
    paths.ownerSocketPath,
    500,
    options.signal,
  );
  if (ownerProbe.alive) {
    if (
      ownerProbe.record?.shuttingDown === true &&
      ownerProbe.record.ipcEndpoint === paths.ipcEndpoint
    ) {
      return buildStatusFromOwnerRecord({
        record: ownerProbe.record,
        paths,
        env: options.env,
      });
    }
    throwForOwnerManagedElsewhere(ownerProbe, paths);
  }

  const { anchoredNodeId, persistedNodeId } = resolveStoppedNodeIdentityOrThrow(
    {
      paths,
      requestedNodeName,
    },
  );

  return {
    status: "not_running",
    running: false,
    ...(persistedNodeId !== undefined ? { nodeId: persistedNodeId } : {}),
    stateDir: paths.stateDir,
    stateDirRealpath: paths.stateDirRealpath,
    stateDirRealpathHash: paths.stateDirRealpathHash,
    worktreesDir: paths.worktreesDir,
    ipcEndpoint: paths.ipcEndpoint,
    ownerSocketPath: paths.ownerSocketPath,
    config: summarizeDaemonConfig({
      stateDirRealpath: paths.stateDirRealpath,
      env: options.env,
      ...(anchoredNodeId !== undefined
        ? { expectedNodeId: anchoredNodeId }
        : {}),
    }),
  };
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

function readStartupErrorFile(
  errorFilePath: string,
): DaemonRpcError | undefined {
  try {
    const raw = readFileSync(errorFilePath, "utf8");
    const parsed = JSON.parse(raw) as {
      readonly category?: unknown;
      readonly code?: unknown;
      readonly message?: unknown;
      readonly details?: unknown;
    };
    if (
      typeof parsed.code === "string" &&
      typeof parsed.message === "string" &&
      (parsed.category === "invalid_argument" ||
        parsed.category === "node_conflict" ||
        parsed.category === "transport_failed" ||
        parsed.category === "state_conflict" ||
        parsed.category === "invalid_response")
    ) {
      return new DaemonRpcError({
        category: parsed.category,
        code: parsed.code,
        message: parsed.message,
        ...(typeof parsed.details === "object" && parsed.details !== null
          ? { details: parsed.details as Readonly<Record<string, unknown>> }
          : {}),
      });
    }
  } catch {
    // Missing or unreadable startup error file.
  }
  return undefined;
}

async function pollDaemonShutdownTransition(options: {
  readonly ipcFetch: typeof fetch;
  readonly paths: StarPaths;
  readonly requestedNodeName: string | undefined;
  readonly probeTimeoutMs: number;
  readonly waitTimeoutMs?: number;
  readonly targetDaemonInstanceId?: string | undefined;
  readonly stopOnHealthySameInstance: boolean;
  readonly signal?: AbortSignal | undefined;
}): Promise<
  | { readonly kind: "health"; readonly healthOutcome: HealthProbeOutcome }
  | { readonly kind: "replaced"; readonly daemonInstanceId: string }
> {
  const shutdownDeadline = Date.now() + (options.waitTimeoutMs ?? 15_000);
  while (Date.now() < shutdownDeadline) {
    const [healthOutcome, ownerProbe] = await Promise.all([
      probeEndpointHealth({
        ipcFetch: options.ipcFetch,
        expectedStateDirRealpathHash: options.paths.stateDirRealpathHash,
        requestedNodeName: options.requestedNodeName,
        timeoutMs: Math.min(options.probeTimeoutMs, 500),
        signal: options.signal,
      }),
      probeOwnerSocket(options.paths.ownerSocketPath, 500, options.signal),
    ]);
    if (healthOutcome.kind === "healthy") {
      const differentInstance =
        options.targetDaemonInstanceId !== undefined &&
        healthOutcome.health.daemonInstanceId !==
          options.targetDaemonInstanceId;
      if (options.stopOnHealthySameInstance || differentInstance) {
        return { kind: "health", healthOutcome };
      }
    }
    if (
      healthOutcome.kind !== "not_listening" &&
      healthOutcome.kind !== "shutting_down" &&
      healthOutcome.kind !== "connection_reset" &&
      healthOutcome.kind !== "healthy"
    ) {
      throwForIncompatibleHealthOutcome(healthOutcome, options.paths);
    }
    if (healthOutcome.kind === "not_listening" && !ownerProbe.alive) {
      return { kind: "health", healthOutcome };
    }
    if (ownerProbe.alive && ownerProbe.record !== undefined) {
      if (ownerProbe.record.ipcEndpoint !== options.paths.ipcEndpoint) {
        throwForOwnerManagedElsewhere(ownerProbe, options.paths);
      }
      if (
        !options.stopOnHealthySameInstance &&
        options.targetDaemonInstanceId !== undefined &&
        ownerProbe.record.daemonInstanceId !== options.targetDaemonInstanceId &&
        !ownerProbe.record.shuttingDown
      ) {
        return {
          kind: "replaced",
          daemonInstanceId: ownerProbe.record.daemonInstanceId,
        };
      }
    }
    await sleep(30, options.signal);
  }

  throw new DaemonRpcError({
    category: "state_conflict",
    code: "DAEMON_SHUTTING_DOWN",
    message: `Existing daemon for '${options.paths.stateDirRealpath}' is still shutting down; try again once shutdown completes.`,
    details: {
      stateDirRealpath: options.paths.stateDirRealpath,
      ipcEndpoint: options.paths.ipcEndpoint,
    },
    retryable: true,
  });
}

async function waitForShutdownHandoff(options: {
  readonly ipcFetch: typeof fetch;
  readonly paths: StarPaths;
  readonly requestedNodeName: string | undefined;
  readonly probeTimeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}): Promise<HealthProbeOutcome> {
  const res = await pollDaemonShutdownTransition({
    ...options,
    stopOnHealthySameInstance: true,
  });
  return res.kind === "health"
    ? res.healthOutcome
    : { kind: "not_listening", errorCode: "ENOENT" };
}

/**
 * Connects to the local `daemon` over IPC after validating protocol version and
 * node ownership, or spawns it once using an exclusive startup lock.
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
  readonly stateDirRealpath: string;
  readonly stateDirRealpathHash: string;
  readonly health: DaemonHealthResponse;
  readonly alreadyRunning: boolean;
}> {
  if (options.signal?.aborted) {
    throw toAbortError(options.signal.reason);
  }
  const { paths, requestedNodeName } = validateAndResolvePaths(options);
  const ipcFetch = createIpcFetch(paths.ipcEndpoint);
  const client = hc<DaemonApi>("http://star.local", { fetch: ipcFetch });
  const probeTimeoutMs = options.probeTimeoutMs ?? 1500;

  // Step 1: Lock-free fast path & early conflict detection before creating directories.
  const initialProbe = await probeEndpointHealth({
    ipcFetch,
    expectedStateDirRealpathHash: paths.stateDirRealpathHash,
    requestedNodeName,
    timeoutMs: probeTimeoutMs,
    signal: options.signal,
  });

  if (initialProbe.kind === "healthy") {
    return {
      client,
      ipcEndpoint: paths.ipcEndpoint,
      stateDir: paths.stateDir,
      stateDirRealpath: paths.stateDirRealpath,
      stateDirRealpathHash: paths.stateDirRealpathHash,
      health: initialProbe.health,
      alreadyRunning: true,
    };
  }

  if (
    initialProbe.kind === "protocol_incompatible" ||
    initialProbe.kind === "other_node" ||
    initialProbe.kind === "node_identity_conflict" ||
    initialProbe.kind === "occupied_non_star"
  ) {
    throwForIncompatibleHealthOutcome(initialProbe, paths);
  }

  if (initialProbe.kind === "not_listening") {
    const initialOwnerProbe = await probeOwnerSocket(
      paths.ownerSocketPath,
      500,
      options.signal,
    );
    if (initialOwnerProbe.alive) {
      const rec = initialOwnerProbe.record;
      if (rec === undefined || rec.ipcEndpoint !== paths.ipcEndpoint) {
        throwForOwnerManagedElsewhere(initialOwnerProbe, paths);
      }
      if (!rec.shuttingDown) {
        throwForOwnerManagedElsewhere(initialOwnerProbe, paths);
      }
    }
    resolveStoppedNodeIdentityOrThrow({
      paths,
      requestedNodeName,
    });
  }

  ensureCanonicalDirectory(paths.stateDirRealpath, 0o700);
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
        let holderPid = readLockPid(paths.lockPath);
        if (holderPid === undefined) {
          await sleep(15, options.signal);
          holderPid = readLockPid(paths.lockPath);
        }
        if (holderPid !== undefined && !isProcessAlive(holderPid)) {
          rmSync(paths.lockPath, { force: true });
          continue;
        }
        const probeWhileWaiting = await probeEndpointHealth({
          ipcFetch,
          expectedStateDirRealpathHash: paths.stateDirRealpathHash,
          requestedNodeName,
          timeoutMs: Math.min(probeTimeoutMs, 500),
          signal: options.signal,
        });
        if (probeWhileWaiting.kind === "healthy") {
          return {
            client,
            ipcEndpoint: paths.ipcEndpoint,
            stateDir: paths.stateDir,
            stateDirRealpath: paths.stateDirRealpath,
            stateDirRealpathHash: paths.stateDirRealpathHash,
            health: probeWhileWaiting.health,
            alreadyRunning: true,
          };
        }
        if (
          probeWhileWaiting.kind === "protocol_incompatible" ||
          probeWhileWaiting.kind === "other_node" ||
          probeWhileWaiting.kind === "node_identity_conflict" ||
          probeWhileWaiting.kind === "occupied_non_star"
        ) {
          throwForIncompatibleHealthOutcome(probeWhileWaiting, paths);
        }
        await sleep(backoffMs, options.signal);
        backoffMs = Math.min(backoffMs * 2, 200);
        continue;
      }
      throw error;
    }

    // Lock acquired: double-check health and owner lock before touching socket or spawning.
    try {
      let lockedProbe = await probeEndpointHealth({
        ipcFetch,
        expectedStateDirRealpathHash: paths.stateDirRealpathHash,
        requestedNodeName,
        timeoutMs: probeTimeoutMs,
        signal: options.signal,
      });

      if (lockedProbe.kind === "healthy") {
        return {
          client,
          ipcEndpoint: paths.ipcEndpoint,
          stateDir: paths.stateDir,
          stateDirRealpath: paths.stateDirRealpath,
          stateDirRealpathHash: paths.stateDirRealpathHash,
          health: lockedProbe.health,
          alreadyRunning: true,
        };
      }

      if (lockedProbe.kind === "shutting_down") {
        lockedProbe = await waitForShutdownHandoff({
          ipcFetch,
          paths,
          requestedNodeName,
          probeTimeoutMs,
          signal: options.signal,
        });
        if (lockedProbe.kind === "healthy") {
          return {
            client,
            ipcEndpoint: paths.ipcEndpoint,
            stateDir: paths.stateDir,
            stateDirRealpath: paths.stateDirRealpath,
            stateDirRealpathHash: paths.stateDirRealpathHash,
            health: lockedProbe.health,
            alreadyRunning: true,
          };
        }
      }

      if (
        lockedProbe.kind === "unresponsive" ||
        lockedProbe.kind === "connection_reset"
      ) {
        // Endpoint may belong to a busy or draining active daemon; retry safely without deleting socket.
        for (const delayMs of [100, 200, 400]) {
          await sleep(delayMs, options.signal);
          lockedProbe = await probeEndpointHealth({
            ipcFetch,
            expectedStateDirRealpathHash: paths.stateDirRealpathHash,
            requestedNodeName,
            timeoutMs: probeTimeoutMs,
            signal: options.signal,
          });
          if (lockedProbe.kind === "healthy") {
            return {
              client,
              ipcEndpoint: paths.ipcEndpoint,
              stateDir: paths.stateDir,
              stateDirRealpath: paths.stateDirRealpath,
              stateDirRealpathHash: paths.stateDirRealpathHash,
              health: lockedProbe.health,
              alreadyRunning: true,
            };
          }
          if (lockedProbe.kind === "shutting_down") {
            lockedProbe = await waitForShutdownHandoff({
              ipcFetch,
              paths,
              requestedNodeName,
              probeTimeoutMs,
              signal: options.signal,
            });
            if (lockedProbe.kind === "healthy") {
              return {
                client,
                ipcEndpoint: paths.ipcEndpoint,
                stateDir: paths.stateDir,
                stateDirRealpath: paths.stateDirRealpath,
                stateDirRealpathHash: paths.stateDirRealpathHash,
                health: lockedProbe.health,
                alreadyRunning: true,
              };
            }
          }
          if (lockedProbe.kind === "not_listening") {
            break;
          }
        }
      }

      if (lockedProbe.kind !== "not_listening") {
        if (lockedProbe.kind === "shutting_down") {
          throw new DaemonRpcError({
            category: "state_conflict",
            code: "DAEMON_SHUTTING_DOWN",
            message: `Existing daemon for '${paths.stateDirRealpath}' is still shutting down; try again once shutdown completes.`,
            details: {
              stateDirRealpath: paths.stateDirRealpath,
              ipcEndpoint: paths.ipcEndpoint,
            },
            retryable: true,
          });
        }
        throwForIncompatibleHealthOutcome(lockedProbe, paths);
      }

      // Confirm stateDir owner socket is also released (or wait out shutting_down handoff).
      let ownerProbe = await probeOwnerSocket(
        paths.ownerSocketPath,
        500,
        options.signal,
      );
      if (ownerProbe.alive) {
        if (
          ownerProbe.record?.shuttingDown === true &&
          ownerProbe.record.ipcEndpoint === paths.ipcEndpoint
        ) {
          const handoffOutcome = await waitForShutdownHandoff({
            ipcFetch,
            paths,
            requestedNodeName,
            probeTimeoutMs,
            signal: options.signal,
          });
          if (handoffOutcome.kind === "healthy") {
            return {
              client,
              ipcEndpoint: paths.ipcEndpoint,
              stateDir: paths.stateDir,
              stateDirRealpath: paths.stateDirRealpath,
              stateDirRealpathHash: paths.stateDirRealpathHash,
              health: handoffOutcome.health,
              alreadyRunning: true,
            };
          }
          ownerProbe = await probeOwnerSocket(
            paths.ownerSocketPath,
            500,
            options.signal,
          );
        }
        if (ownerProbe.alive) {
          throwForOwnerManagedElsewhere(ownerProbe, paths);
        }
      }

      if (
        lockedProbe.errorCode === "ECONNREFUSED" &&
        process.platform !== "win32"
      ) {
        rmSync(paths.ipcEndpoint, { force: true });
      }

      // Step 3: Spawn detached daemon process with sanitized environment.
      const startupErrorPath = path.join(
        paths.stateDirRealpath,
        `.startup-err-${String(process.pid)}-${randomBytes(4).toString("hex")}.json`,
      );
      const daemonEnv = {
        ...stripParentAgentPollution(options.env),
        STAR_STARTUP_ERROR_PATH: startupErrorPath,
      };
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

      try {
        let pollMs = 20;
        const startDeadline = Date.now() + 6_000;
        while (Date.now() < startDeadline) {
          const ready = await probeEndpointHealth({
            ipcFetch,
            expectedStateDirRealpathHash: paths.stateDirRealpathHash,
            requestedNodeName,
            timeoutMs: Math.min(probeTimeoutMs, 500),
            signal: options.signal,
          });
          if (ready.kind === "healthy") {
            return {
              client,
              ipcEndpoint: paths.ipcEndpoint,
              stateDir: paths.stateDir,
              stateDirRealpath: paths.stateDirRealpath,
              stateDirRealpathHash: paths.stateDirRealpathHash,
              health: ready.health,
              alreadyRunning: false,
            };
          }
          if (
            ready.kind === "protocol_incompatible" ||
            ready.kind === "other_node" ||
            ready.kind === "node_identity_conflict" ||
            ready.kind === "occupied_non_star"
          ) {
            throwForIncompatibleHealthOutcome(ready, paths);
          }
          if (childExited) {
            const startupErr = readStartupErrorFile(startupErrorPath);
            if (startupErr !== undefined) {
              throw startupErr;
            }
            const raceCheck = await probeEndpointHealth({
              ipcFetch,
              expectedStateDirRealpathHash: paths.stateDirRealpathHash,
              requestedNodeName,
              timeoutMs: Math.min(probeTimeoutMs, 500),
              signal: options.signal,
            });
            if (raceCheck.kind === "healthy") {
              return {
                client,
                ipcEndpoint: paths.ipcEndpoint,
                stateDir: paths.stateDir,
                stateDirRealpath: paths.stateDirRealpath,
                stateDirRealpathHash: paths.stateDirRealpathHash,
                health: raceCheck.health,
                alreadyRunning: true,
              };
            }
            break;
          }
          await sleep(pollMs, options.signal);
          pollMs = Math.min(pollMs * 1.5, 100);
        }

        const lateStartupErr = readStartupErrorFile(startupErrorPath);
        if (lateStartupErr !== undefined) {
          throw lateStartupErr;
        }
        throw new DaemonRpcError({
          category: "transport_failed",
          code: "DAEMON_START_FAILED",
          message: `Daemon failed to become ready on IPC endpoint '${paths.ipcEndpoint}'.`,
          details: {
            ipcEndpoint: paths.ipcEndpoint,
            stateDirRealpath: paths.stateDirRealpath,
          },
          retryable: true,
        });
      } finally {
        rmSync(startupErrorPath, { force: true });
      }
    } finally {
      rmSync(paths.lockPath, { force: true });
    }
  }

  throw new DaemonRpcError({
    category: "transport_failed",
    code: "DAEMON_LOCK_TIMEOUT",
    message: `Timed out waiting for daemon startup lock at '${paths.lockPath}'.`,
    details: { lockPath: paths.lockPath },
    retryable: true,
  });
}

/**
 * Connects strictly to an already-running compatible local daemon over IPC
 * without creating directories, reading node config, acquiring startup locks,
 * or spawning a daemon process. Used for managed callers so authorization is
 * verified exclusively by the active daemon.
 */
export async function connectExistingDaemonClient(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly defaultHeaders?: Readonly<Record<string, string>> | undefined;
  readonly homeDir?: string;
  readonly probeTimeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly client: DaemonClient;
  readonly ipcEndpoint: string;
  readonly stateDir: string;
  readonly stateDirRealpath: string;
  readonly stateDirRealpathHash: string;
  readonly health: DaemonHealthResponse;
  readonly alreadyRunning: true;
}> {
  if (options.signal?.aborted) {
    throw toAbortError(options.signal.reason);
  }
  const { paths, requestedNodeName } = validateAndResolvePaths(options);
  const ipcFetch = createIpcFetch(paths.ipcEndpoint, {
    defaultHeaders: options.defaultHeaders,
  });
  const client = hc<DaemonApi>("http://star.local", { fetch: ipcFetch });
  const probeTimeoutMs = options.probeTimeoutMs ?? 1500;
  const probe = await probeEndpointHealth({
    ipcFetch,
    expectedStateDirRealpathHash: paths.stateDirRealpathHash,
    requestedNodeName,
    timeoutMs: probeTimeoutMs,
    signal: options.signal,
  });
  if (probe.kind !== "healthy") {
    throw new DaemonRpcError({
      category: "managed_forbidden",
      code: "MANAGED_RECURSION_FORBIDDEN",
      message:
        "Managed caller authorization cannot be verified because no compatible running star daemon is available.",
      retryable: false,
    });
  }
  return {
    client,
    ipcEndpoint: paths.ipcEndpoint,
    stateDir: paths.stateDir,
    stateDirRealpath: paths.stateDirRealpath,
    stateDirRealpathHash: paths.stateDirRealpathHash,
    health: probe.health,
    alreadyRunning: true,
  };
}

/**
 * Builds an Hono RPC client pinned to an already-verified daemon IPC endpoint
 * without spawning or modifying any daemon state.
 */
export function createConnectedDaemonClient(
  ipcEndpoint: string,
  defaultHeaders?: Readonly<Record<string, string>>,
): DaemonClient {
  return hc<DaemonApi>("http://star.local", {
    fetch: createIpcFetch(ipcEndpoint, { defaultHeaders }),
  });
}

/**
 * Fetches rich `DaemonStatusResult` from an already-connected compatible daemon,
 * falling back to `/healthz` + local config summary when a lightweight mock omits
 * `/v1/daemon/status`.
 */
export async function fetchConnectedDaemonStatus(options: {
  readonly connection: Awaited<ReturnType<typeof ensureDaemonClient>>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly probeTimeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<DaemonStatusResult> {
  const paths = resolveStarPaths(options.env, homedir());
  const ipcFetch = createIpcFetch(options.connection.ipcEndpoint);
  return await fetchRichDaemonStatus({
    ipcFetch,
    health: options.connection.health,
    paths,
    env: options.env,
    timeoutMs: options.probeTimeoutMs ?? 1500,
    signal: options.signal,
    alreadyRunning: options.connection.alreadyRunning,
  });
}

/**
 * Reads unfinished archival work for the configured Hub from an already running daemon via
 * `GET /v1/config/hub-work` without modifying disk config or spawning a daemon.
 */
export async function fetchRunningDaemonHubWork(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly status?: DaemonStatusResult;
  readonly probeTimeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<
  | { readonly available: true; readonly response: HubWorkResponse }
  | {
      readonly available: false;
      readonly reason: "not_running";
      readonly status: DaemonStatusResult;
    }
> {
  if (options.signal?.aborted) {
    throw toAbortError(options.signal.reason);
  }
  const status = options.status ?? (await probeDaemonStatus(options));
  if (!status.running) {
    return { available: false, reason: "not_running", status };
  }

  const timeoutMs = options.probeTimeoutMs ?? 5000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onParentAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const ipcFetch = createIpcFetch(status.ipcEndpoint);
    const client = hc<DaemonApi>("http://star.local", { fetch: ipcFetch });
    const res = await client.v1.config["hub-work"]
      .$get(undefined, { init: { signal: controller.signal } })
      .catch((error: unknown) => {
        if (options.signal?.aborted) {
          throw toAbortError(options.signal.reason);
        }
        const timedOut =
          controller.signal.aborted ||
          (error instanceof Error && error.name === "AbortError");
        if (timedOut) {
          throw new DaemonRpcError({
            category: "transport_failed",
            code: "DAEMON_UNRESPONSIVE",
            message: `Timed out reading daemon hub work at '${status.ipcEndpoint}'.`,
            details: { ipcEndpoint: status.ipcEndpoint, timedOut: true },
            cause: error,
            retryable: true,
          });
        }
        throw new DaemonRpcError({
          category: "transport_failed",
          code: "DAEMON_TRANSPORT_FAILED",
          message: `Failed reading daemon hub work at '${status.ipcEndpoint}': ${error instanceof Error ? error.message : String(error)}`,
          details: { ipcEndpoint: status.ipcEndpoint },
          cause: error,
          retryable: true,
        });
      });

    if (!res.ok) {
      throw new DaemonRpcError({
        category: "invalid_response",
        code: "INVALID_DAEMON_RESPONSE",
        message: `Daemon returned HTTP ${String(res.status)} from GET /v1/config/hub-work.`,
        details: { status: res.status },
        retryable: false,
      });
    }

    const parsed = hubWorkResponseSchema.safeParse(await res.json());
    if (!parsed.success) {
      throw new DaemonRpcError({
        category: "invalid_response",
        code: "INVALID_DAEMON_RESPONSE",
        message: "Daemon returned a malformed /v1/config/hub-work payload.",
        details: { status: res.status },
        retryable: false,
      });
    }

    return { available: true, response: parsed.data };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Hot-applies the on-disk `${stateDirRealpath}/config.json` to an already
 * running daemon over `POST /v1/config/apply` without spawning a daemon.
 */
export async function applyRunningDaemonConfig(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly status?: DaemonStatusResult;
  readonly request?: ConfigApplyRequest;
  readonly probeTimeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<
  | { readonly applied: true; readonly response: ConfigApplyResponse }
  | {
      readonly applied: false;
      readonly reason: "not_running";
      readonly status: DaemonStatusResult;
    }
> {
  if (options.signal?.aborted) {
    throw toAbortError(options.signal.reason);
  }
  const status = options.status ?? (await probeDaemonStatus(options));
  if (!status.running) {
    return { applied: false, reason: "not_running", status };
  }

  const timeoutMs = options.probeTimeoutMs ?? 5000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onParentAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const ipcFetch = createIpcFetch(status.ipcEndpoint);
    const client = hc<DaemonApi>("http://star.local", { fetch: ipcFetch });
    const res = await client.v1.config.apply
      .$post(
        { json: options.request ?? {} },
        { init: { signal: controller.signal } },
      )
      .catch((error: unknown) => {
        if (options.signal?.aborted) {
          throw toAbortError(options.signal.reason);
        }
        const timedOut =
          controller.signal.aborted ||
          (error instanceof Error && error.name === "AbortError");
        if (timedOut) {
          throw new DaemonRpcError({
            category: "transport_failed",
            code: "DAEMON_UNRESPONSIVE",
            message: `Timed out waiting for daemon config apply at '${status.ipcEndpoint}'.`,
            details: { ipcEndpoint: status.ipcEndpoint, timedOut: true },
            cause: error,
            retryable: true,
          });
        }
        throw new DaemonRpcError({
          category: "transport_failed",
          code: "DAEMON_TRANSPORT_FAILED",
          message: `Failed sending config apply to daemon at '${status.ipcEndpoint}': ${error instanceof Error ? error.message : String(error)}`,
          details: { ipcEndpoint: status.ipcEndpoint },
          cause: error,
          retryable: true,
        });
      });

    const rawText = await res.text();
    let parsedJson: unknown;
    if (rawText.length > 0) {
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        parsedJson = undefined;
      }
    }

    if (!res.ok) {
      const errorObj =
        typeof parsedJson === "object" && parsedJson !== null
          ? (parsedJson as {
              readonly code?: unknown;
              readonly message?: unknown;
              readonly lockedHubUrl?: unknown;
              readonly requestedHubUrl?: unknown;
              readonly pendingOutboxCount?: unknown;
              readonly openSessionIds?: unknown;
              readonly pendingWorktreeSessionIds?: unknown;
            })
          : undefined;
      const code =
        typeof errorObj?.code === "string" ? errorObj.code : undefined;
      const message =
        typeof errorObj?.message === "string"
          ? errorObj.message
          : `Daemon rejected POST /v1/config/apply with HTTP ${String(res.status)}.`;

      if (
        res.status === 409 &&
        (code === "NODE_CONFIG_CORRUPT" ||
          code === "NODE_CONFIG_MISSING" ||
          code === "HUB_SWITCH_BLOCKED")
      ) {
        const blockerDetails =
          code === "HUB_SWITCH_BLOCKED"
            ? {
                ...(typeof errorObj?.lockedHubUrl === "string"
                  ? { lockedHubUrl: errorObj.lockedHubUrl }
                  : {}),
                ...(typeof errorObj?.requestedHubUrl === "string"
                  ? { requestedHubUrl: errorObj.requestedHubUrl }
                  : {}),
                ...(typeof errorObj?.pendingOutboxCount === "number"
                  ? { pendingOutboxCount: errorObj.pendingOutboxCount }
                  : {}),
                ...(Array.isArray(errorObj?.openSessionIds)
                  ? { openSessionIds: errorObj.openSessionIds }
                  : {}),
                ...(Array.isArray(errorObj?.pendingWorktreeSessionIds)
                  ? {
                      pendingWorktreeSessionIds:
                        errorObj.pendingWorktreeSessionIds,
                    }
                  : {}),
              }
            : {};
        throw new DaemonRpcError({
          category: "config_conflict",
          code,
          message,
          details: { status: res.status, ...blockerDetails },
          retryable: false,
        });
      }
      const statusCode: number = res.status;
      throw new DaemonRpcError({
        category: statusCode === 400 ? "invalid_argument" : "state_conflict",
        code: code ?? "CONFIG_APPLY_FAILED",
        message,
        details: { status: res.status },
        retryable: statusCode === 503 && code === "DAEMON_SHUTTING_DOWN",
      });
    }

    const parsed = configApplyResponseSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new DaemonRpcError({
        category: "invalid_response",
        code: "INVALID_DAEMON_RESPONSE",
        message: "Daemon returned a malformed /v1/config/apply payload.",
        details: { status: res.status },
        retryable: false,
      });
    }

    return { applied: true, response: parsed.data };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Checks whether a post-connect IPC transport error happened because the target
 * daemon entered or finished controlled shutdown (distinct from an ungraceful crash).
 */
export async function isDaemonShuttingDownAfterTransportError(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly expectedDaemonInstanceId?: string;
  readonly probeTimeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<boolean> {
  if (options.signal?.aborted) {
    return false;
  }
  try {
    const { paths, requestedNodeName } = validateAndResolvePaths(options);
    const ipcFetch = createIpcFetch(paths.ipcEndpoint);
    const timeoutMs = Math.min(options.probeTimeoutMs ?? 500, 500);
    const [healthOutcome, ownerProbe] = await Promise.all([
      probeEndpointHealth({
        ipcFetch,
        expectedStateDirRealpathHash: paths.stateDirRealpathHash,
        requestedNodeName,
        timeoutMs,
        signal: options.signal,
      }).catch(() => undefined),
      probeOwnerSocket(paths.ownerSocketPath, 500, options.signal).catch(
        () => undefined,
      ),
    ]);

    if (
      healthOutcome?.kind === "shutting_down" ||
      (ownerProbe?.alive === true &&
        ownerProbe.record?.shuttingDown === true &&
        ownerProbe.record.ipcEndpoint === paths.ipcEndpoint)
    ) {
      return true;
    }

    if (
      options.expectedDaemonInstanceId !== undefined &&
      ((healthOutcome?.kind === "healthy" &&
        healthOutcome.health.daemonInstanceId !==
          options.expectedDaemonInstanceId) ||
        (ownerProbe?.alive === true &&
          ownerProbe.record !== undefined &&
          ownerProbe.record.daemonInstanceId !==
            options.expectedDaemonInstanceId))
    ) {
      return true;
    }

    // Controlled shutdown unlinks daemon.owner.json before releasing the owner lock;
    // ungraceful SIGKILL leaves daemon.owner.json behind while the socket stops listening.
    if (
      (healthOutcome?.kind === "not_listening" ||
        healthOutcome?.kind === "connection_reset") &&
      ownerProbe?.alive === false &&
      !existsSync(paths.ownerRecordPath)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function buildAlreadyStoppedResult(options: {
  readonly paths: StarPaths;
  readonly persistedNodeId?: string | undefined;
}): DaemonStopResult {
  return {
    stopped: true,
    alreadyStopped: true,
    ...(options.persistedNodeId !== undefined
      ? { nodeId: options.persistedNodeId }
      : {}),
    stateDir: options.paths.stateDir,
    stateDirRealpath: options.paths.stateDirRealpath,
    stateDirRealpathHash: options.paths.stateDirRealpathHash,
    ipcEndpoint: options.paths.ipcEndpoint,
    ownerSocketPath: options.paths.ownerSocketPath,
    ignoredLegacyUnknownTurnIds: [],
    ignoredLegacyUnknownTurns: [],
  };
}

/**
 * Safely stops the local node daemon (waiting for full owner-lock handoff release)
 * or passively confirms it is already stopped without spawning any process or creating storage.
 */
export async function stopRunningDaemon(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly probeTimeoutMs?: number;
  readonly shutdownWaitTimeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<DaemonStopResult> {
  if (options.signal?.aborted) {
    throw toAbortError(options.signal.reason);
  }

  const { paths, requestedNodeName } = validateAndResolvePaths(options);
  const ipcFetch = createIpcFetch(paths.ipcEndpoint);
  const timeoutMs = options.probeTimeoutMs ?? 1500;
  const waitTimeoutMs = options.shutdownWaitTimeoutMs ?? 15_000;

  const healthOutcome = await probeEndpointHealth({
    ipcFetch,
    expectedStateDirRealpathHash: paths.stateDirRealpathHash,
    requestedNodeName,
    timeoutMs,
    signal: options.signal,
  });

  if (healthOutcome.kind === "shutting_down") {
    await pollDaemonShutdownTransition({
      ipcFetch,
      paths,
      requestedNodeName,
      probeTimeoutMs: timeoutMs,
      waitTimeoutMs,
      targetDaemonInstanceId: healthOutcome.health.daemonInstanceId,
      stopOnHealthySameInstance: false,
      signal: options.signal,
    });
    return {
      stopped: true,
      alreadyStopped: false,
      pid: healthOutcome.health.pid,
      daemonInstanceId: healthOutcome.health.daemonInstanceId,
      nodeId: healthOutcome.health.nodeId,
      stateDir: paths.stateDir,
      stateDirRealpath: paths.stateDirRealpath,
      stateDirRealpathHash: paths.stateDirRealpathHash,
      ipcEndpoint: paths.ipcEndpoint,
      ownerSocketPath: paths.ownerSocketPath,
      ignoredLegacyUnknownTurnIds: [],
      ignoredLegacyUnknownTurns: [],
    };
  }

  if (healthOutcome.kind !== "healthy") {
    const ownerProbe = await probeOwnerSocket(
      paths.ownerSocketPath,
      500,
      options.signal,
    );
    if (
      (healthOutcome.kind === "connection_reset" ||
        healthOutcome.kind === "not_listening") &&
      ownerProbe.alive &&
      ownerProbe.record?.shuttingDown === true &&
      ownerProbe.record.ipcEndpoint === paths.ipcEndpoint
    ) {
      await pollDaemonShutdownTransition({
        ipcFetch,
        paths,
        requestedNodeName,
        probeTimeoutMs: timeoutMs,
        waitTimeoutMs,
        targetDaemonInstanceId: ownerProbe.record.daemonInstanceId,
        stopOnHealthySameInstance: false,
        signal: options.signal,
      });
      return {
        stopped: true,
        alreadyStopped: false,
        pid: ownerProbe.record.pid,
        daemonInstanceId: ownerProbe.record.daemonInstanceId,
        nodeId: ownerProbe.record.nodeId,
        stateDir: paths.stateDir,
        stateDirRealpath: paths.stateDirRealpath,
        stateDirRealpathHash: paths.stateDirRealpathHash,
        ipcEndpoint: paths.ipcEndpoint,
        ownerSocketPath: paths.ownerSocketPath,
        ignoredLegacyUnknownTurnIds: [],
        ignoredLegacyUnknownTurns: [],
      };
    }

    if (healthOutcome.kind !== "not_listening") {
      throwForIncompatibleHealthOutcome(healthOutcome, paths);
    }

    if (ownerProbe.alive) {
      throwForOwnerManagedElsewhere(ownerProbe, paths);
    }

    const { persistedNodeId } = resolveStoppedNodeIdentityOrThrow({
      paths,
      requestedNodeName,
    });
    return buildAlreadyStoppedResult({ paths, persistedNodeId });
  }

  const controller = new AbortController();
  const stopRequestTimeoutMs = 10_000;
  const timer = setTimeout(() => controller.abort(), stopRequestTimeoutMs);
  const onParentAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    let res: Response;
    try {
      res = await ipcFetch("http://star.local/v1/daemon/stop", {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: "{}",
        signal: controller.signal,
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw toAbortError(options.signal.reason);
      }
      if (controller.signal.aborted) {
        throw new DaemonRpcError({
          category: "transport_failed",
          code: "DAEMON_UNRESPONSIVE",
          message: `Daemon stop request to '${paths.ipcEndpoint}' timed out after ${String(stopRequestTimeoutMs)}ms.`,
          details: {
            ipcEndpoint: paths.ipcEndpoint,
            pid: healthOutcome.health.pid,
            daemonInstanceId: healthOutcome.health.daemonInstanceId,
          },
          cause: error,
          retryable: true,
        });
      }
      const postProbe = await pollDaemonShutdownTransition({
        ipcFetch,
        paths,
        requestedNodeName,
        probeTimeoutMs: timeoutMs,
        waitTimeoutMs,
        targetDaemonInstanceId: healthOutcome.health.daemonInstanceId,
        stopOnHealthySameInstance: false,
        signal: options.signal,
      }).catch(() => undefined);
      if (postProbe !== undefined) {
        return {
          stopped: true,
          alreadyStopped: false,
          pid: healthOutcome.health.pid,
          daemonInstanceId: healthOutcome.health.daemonInstanceId,
          nodeId: healthOutcome.health.nodeId,
          stateDir: paths.stateDir,
          stateDirRealpath: paths.stateDirRealpath,
          stateDirRealpathHash: paths.stateDirRealpathHash,
          ipcEndpoint: paths.ipcEndpoint,
          ownerSocketPath: paths.ownerSocketPath,
          ignoredLegacyUnknownTurnIds: [],
          ignoredLegacyUnknownTurns: [],
        };
      }
      throw new DaemonRpcError({
        category: "transport_failed",
        code: "DAEMON_TRANSPORT_FAILED",
        message: `Failed sending stop request to daemon at '${paths.ipcEndpoint}': ${error instanceof Error ? error.message : String(error)}`,
        details: { ipcEndpoint: paths.ipcEndpoint },
        cause: error,
        retryable: true,
      });
    }

    const rawText = await res.text();
    let parsedJson: unknown;
    if (rawText.length > 0) {
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        parsedJson = undefined;
      }
    }

    if (!res.ok) {
      const parsedError = daemonErrorBodySchema.safeParse(parsedJson);
      const code = parsedError.success ? parsedError.data.code : undefined;
      const message = parsedError.success
        ? parsedError.data.message
        : `Daemon rejected POST /v1/daemon/stop with HTTP ${String(res.status)}.`;

      if (res.status === 503 && code === "DAEMON_SHUTTING_DOWN") {
        await pollDaemonShutdownTransition({
          ipcFetch,
          paths,
          requestedNodeName,
          probeTimeoutMs: timeoutMs,
          waitTimeoutMs,
          targetDaemonInstanceId: healthOutcome.health.daemonInstanceId,
          stopOnHealthySameInstance: false,
          signal: options.signal,
        });
        return {
          stopped: true,
          alreadyStopped: false,
          pid: healthOutcome.health.pid,
          daemonInstanceId: healthOutcome.health.daemonInstanceId,
          nodeId: healthOutcome.health.nodeId,
          stateDir: paths.stateDir,
          stateDirRealpath: paths.stateDirRealpath,
          stateDirRealpathHash: paths.stateDirRealpathHash,
          ipcEndpoint: paths.ipcEndpoint,
          ownerSocketPath: paths.ownerSocketPath,
          ignoredLegacyUnknownTurnIds: [],
          ignoredLegacyUnknownTurns: [],
        };
      }

      throw new DaemonRpcError({
        category: parsedError.success ? "state_conflict" : "invalid_response",
        code: code ?? "DAEMON_STOP_REJECTED",
        message,
        details: {
          status: res.status,
          pid: healthOutcome.health.pid,
          daemonInstanceId: healthOutcome.health.daemonInstanceId,
          nodeId: healthOutcome.health.nodeId,
          ipcEndpoint: paths.ipcEndpoint,
          ...(parsedError.success &&
          parsedError.data.blockingTurns !== undefined
            ? { blockingTurns: parsedError.data.blockingTurns }
            : {}),
          ...(parsedError.success &&
          parsedError.data.ignoredLegacyUnknownTurnIds !== undefined
            ? {
                ignoredLegacyUnknownTurnIds:
                  parsedError.data.ignoredLegacyUnknownTurnIds,
              }
            : {}),
          ...(parsedError.success &&
          parsedError.data.ignoredLegacyUnknownTurns !== undefined
            ? {
                ignoredLegacyUnknownTurns:
                  parsedError.data.ignoredLegacyUnknownTurns,
              }
            : {}),
        },
        retryable: false,
      });
    }

    const parsed = daemonStopHttpResponseSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new DaemonRpcError({
        category: "invalid_response",
        code: "INVALID_DAEMON_RESPONSE",
        message: "Daemon returned a malformed POST /v1/daemon/stop payload.",
        details: { status: res.status, ipcEndpoint: paths.ipcEndpoint },
        retryable: false,
      });
    }

    await pollDaemonShutdownTransition({
      ipcFetch,
      paths,
      requestedNodeName,
      probeTimeoutMs: timeoutMs,
      waitTimeoutMs,
      targetDaemonInstanceId: parsed.data.daemonInstanceId,
      stopOnHealthySameInstance: false,
      signal: options.signal,
    });

    return {
      stopped: true,
      alreadyStopped: false,
      pid: parsed.data.pid,
      daemonInstanceId: parsed.data.daemonInstanceId,
      nodeId: parsed.data.nodeId,
      stateDir: paths.stateDir,
      stateDirRealpath: paths.stateDirRealpath,
      stateDirRealpathHash: paths.stateDirRealpathHash,
      ipcEndpoint: paths.ipcEndpoint,
      ownerSocketPath: paths.ownerSocketPath,
      ignoredLegacyUnknownTurnIds: parsed.data.ignoredLegacyUnknownTurnIds,
      ignoredLegacyUnknownTurns: parsed.data.ignoredLegacyUnknownTurns,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Safely restarts the local node daemon: when stopped, starts it cleanly; when running,
 * pre-validates on-disk config.json before stopping so invalid configuration keeps the
 * original healthy daemon untouched.
 */
export async function restartDaemonRpc(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly probeTimeoutMs?: number;
  readonly shutdownWaitTimeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<DaemonStatusResult> {
  if (options.signal?.aborted) {
    throw toAbortError(options.signal.reason);
  }

  const initialStatus = await probeDaemonStatus({
    env: options.env,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.probeTimeoutMs !== undefined
      ? { probeTimeoutMs: options.probeTimeoutMs }
      : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });

  if (initialStatus.running) {
    const nodeNameCheck = validateNodeNameEnv(options.env);
    if (!nodeNameCheck.ok) {
      const recommendedAction =
        "Unset STAR_NODE_NAME or set it to 1-128 characters from [A-Za-z0-9._-] (not '.' or '..').";
      throw new DaemonRpcError({
        category: "invalid_argument",
        code: nodeNameCheck.code,
        message: `${nodeNameCheck.message} ${recommendedAction}`,
        details: { recommendedAction },
        retryable: false,
      });
    }
    const requestedNodeName = nodeNameCheck.nodeName;

    const anchor = readNodeIdentityAnchor(initialStatus.stateDirRealpath);
    if (anchor.kind === "corrupt") {
      const recommendedAction = `Inspect or repair '${anchor.anchorPath}' before restarting; running daemon was left untouched.`;
      throw createCorruptNodeIdentityError({
        anchorPath: anchor.anchorPath,
        error: anchor.error,
        stateDirRealpath: initialStatus.stateDirRealpath,
        ipcEndpoint: initialStatus.ipcEndpoint,
        message: `Refusing to restart running daemon because '${anchor.anchorPath}' is invalid or corrupt: ${anchor.error} ${recommendedAction}`,
        recommendedAction,
        extraDetails: {
          ...(anchor.corruptReason !== undefined
            ? { corruptReason: anchor.corruptReason }
            : {}),
          pid: initialStatus.pid,
          daemonInstanceId: initialStatus.daemonInstanceId,
          ...(initialStatus.nodeId !== undefined
            ? { nodeId: initialStatus.nodeId }
            : {}),
        },
      });
    }
    if (
      anchor.kind === "ok" &&
      initialStatus.nodeId !== undefined &&
      anchor.identity.nodeId !== initialStatus.nodeId
    ) {
      const recommendedAction = `Inspect '${anchor.anchorPath}' and restore nodeId '${initialStatus.nodeId}' before restarting; running daemon was left untouched.`;
      throw createCorruptNodeIdentityError({
        anchorPath: anchor.anchorPath,
        error: `Node identity anchor specifies '${anchor.identity.nodeId}', conflicting with running nodeId '${initialStatus.nodeId}'.`,
        stateDirRealpath: initialStatus.stateDirRealpath,
        ipcEndpoint: initialStatus.ipcEndpoint,
        message: `Refusing to restart running daemon because '${anchor.anchorPath}' specifies nodeId '${anchor.identity.nodeId}', which conflicts with running nodeId '${initialStatus.nodeId}'. ${recommendedAction}`,
        recommendedAction,
        extraDetails: {
          corruptReason: "node_id_conflict",
          persistedNodeId: initialStatus.nodeId,
          requestedNodeId: anchor.identity.nodeId,
          pid: initialStatus.pid,
          daemonInstanceId: initialStatus.daemonInstanceId,
        },
      });
    }

    const expectedNodeId =
      initialStatus.nodeId ??
      (anchor.kind === "ok" ? anchor.identity.nodeId : undefined);
    const diskConfig = readNodeConfig(
      initialStatus.stateDirRealpath,
      expectedNodeId !== undefined ? { expectedNodeId } : undefined,
    );
    if (diskConfig.kind === "corrupt") {
      throw new DaemonRpcError({
        category: "config_conflict",
        code: "NODE_CONFIG_CORRUPT",
        message: `Refusing to restart running daemon because '${diskConfig.configPath}' is invalid or corrupt: ${diskConfig.error} Fix '${diskConfig.configPath}' or run 'star setup' before restarting.`,
        details: {
          configPath: diskConfig.configPath,
          pid: initialStatus.pid,
          daemonInstanceId: initialStatus.daemonInstanceId,
          nodeId: initialStatus.nodeId,
          ipcEndpoint: initialStatus.ipcEndpoint,
          recommendedAction: `Fix '${diskConfig.configPath}' or run 'star setup' before restarting; running daemon was left untouched.`,
        },
        retryable: false,
      });
    }

    const effectiveNodeId =
      expectedNodeId ??
      (diskConfig.kind === "ok" ? diskConfig.config.nodeId : undefined);
    if (
      effectiveNodeId !== undefined &&
      requestedNodeName !== undefined &&
      requestedNodeName !== effectiveNodeId
    ) {
      throw createConflictingNodeNameError({
        stateDirRealpath: initialStatus.stateDirRealpath,
        ipcEndpoint: initialStatus.ipcEndpoint,
        persistedNodeId: effectiveNodeId,
        requestedNodeName,
        extraDetails: {
          pid: initialStatus.pid,
          daemonInstanceId: initialStatus.daemonInstanceId,
        },
      });
    }

    await stopRunningDaemon(options);
  }

  const connection = await ensureDaemonClient({
    env: options.env,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.probeTimeoutMs !== undefined
      ? { probeTimeoutMs: options.probeTimeoutMs }
      : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  return await fetchConnectedDaemonStatus({
    connection,
    env: options.env,
    ...(options.probeTimeoutMs !== undefined
      ? { probeTimeoutMs: options.probeTimeoutMs }
      : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
}
