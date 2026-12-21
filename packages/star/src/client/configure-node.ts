import { readFileSync, rmSync } from "node:fs";

import type { HubWorkSummary } from "@star/protocol";

import {
  applyRunningDaemonConfig,
  fetchRunningDaemonHubWork,
  inspectNodeInitialization,
  probeDaemonStatus,
} from "../rpc/ensure-daemon.ts";
import {
  buildHubSwitchBlockedDetails,
  findHubSwitchBlocker,
  formatHubSwitchBlockedMessage,
  hasPendingHubWork,
  normalizeHubUrl,
  readNodeConfig,
  selectHubPauseSummary,
  summarizeDaemonConfig,
  validateIngestToken,
  validateNodeIdFormat,
  writeNodeConfigAtomic,
  writeTextFile0600Atomic,
  type PersistedNodeConfig,
} from "../shared/node-config.ts";
import {
  assertSupportedStateDirGeneration,
  inspectHubWorkReadOnly,
  StateGenerationError,
} from "../shared/state-generation.ts";
import { isStarClientError, StarClientError } from "./errors.ts";
import type {
  NodeSetupInput,
  NodeSetupResult,
  RequestCallOptions,
} from "./types.ts";

interface ValidatedSetupOperation {
  readonly applyOnly: boolean;
  readonly nodeName: string | undefined;
  readonly hubUrl: string | undefined;
  readonly ingestToken: string | undefined;
  readonly noHub: boolean;
}

function validateNodeSetupInput(
  input: NodeSetupInput,
): ValidatedSetupOperation {
  const hasNodeName = input.nodeName !== undefined;
  const hasHubUrl = input.hubUrl !== undefined;
  const hasToken = input.ingestToken !== undefined;
  const noHub = input.noHub === true;
  const applyOnly = input.applyOnly === true;

  if (!applyOnly && !hasNodeName && !hasHubUrl && !hasToken && !noHub) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "EMPTY_SETUP_OPTIONS",
      message:
        "No setup action specified; provide nodeName, hubUrl/ingestToken, noHub, or applyOnly.",
      retryable: false,
    });
  }

  if (applyOnly && (hasNodeName || hasHubUrl || hasToken || noHub)) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "CONFLICTING_SETUP_OPTIONS",
      message:
        "applyOnly cannot be combined with configuration-modifying options.",
      retryable: false,
    });
  }

  if (noHub && (hasHubUrl || hasToken)) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "CONFLICTING_SETUP_OPTIONS",
      message: "noHub cannot be combined with hubUrl or ingestToken.",
      retryable: false,
    });
  }

  if (hasHubUrl !== hasToken) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "MISSING_HUB_AUTH_PAIR",
      message: "hubUrl and ingestToken must be provided together.",
      retryable: false,
    });
  }

  let validatedNodeName: string | undefined;
  if (hasNodeName) {
    const check = validateNodeIdFormat(input.nodeName ?? "");
    if (!check.ok) {
      throw new StarClientError({
        category: "invalid_argument",
        code: check.code,
        message: check.message,
        retryable: false,
      });
    }
    validatedNodeName = check.nodeId;
  }

  let canonicalHubUrl: string | undefined;
  if (hasHubUrl) {
    const check = normalizeHubUrl(input.hubUrl ?? "");
    if (!check.ok) {
      throw new StarClientError({
        category: "invalid_argument",
        code: "INVALID_HUB_URL",
        message: check.message,
        retryable: false,
      });
    }
    canonicalHubUrl = check.hubUrl;
  }

  let validatedToken: string | undefined;
  if (hasToken) {
    const check = validateIngestToken(input.ingestToken ?? "");
    if (!check.ok) {
      throw new StarClientError({
        category: "invalid_argument",
        code: check.code,
        message: check.message,
        retryable: false,
      });
    }
    validatedToken = check.token;
  }

  return {
    applyOnly,
    nodeName: validatedNodeName,
    hubUrl: canonicalHubUrl,
    ingestToken: validatedToken,
    noHub,
  };
}

const HUB_NO_BACKFILL_NOTE =
  "Existing local_only sessions and prior local ticket observations stay local and are not backfilled to the Hub.";

function pickBackfillNote(archiveMode: "hub" | "local_only"): {
  readonly backfillNote?: string;
} {
  return archiveMode === "hub" ? { backfillNote: HUB_NO_BACKFILL_NOTE } : {};
}

function pickPauseSummaryFields(source: {
  readonly retainedHubUrl?: string | undefined;
  readonly pendingOutboxCount?: number | undefined;
  readonly activeArchivedSessionIds?: readonly string[] | undefined;
  readonly retainedArchivedWorktreeSessionIds?: readonly string[] | undefined;
}): {
  readonly retainedHubUrl?: string;
  readonly pendingOutboxCount?: number;
  readonly activeArchivedSessionIds?: string[];
  readonly retainedArchivedWorktreeSessionIds?: string[];
} {
  return {
    ...(source.retainedHubUrl !== undefined
      ? { retainedHubUrl: source.retainedHubUrl }
      : {}),
    ...(source.pendingOutboxCount !== undefined
      ? { pendingOutboxCount: source.pendingOutboxCount }
      : {}),
    ...(source.activeArchivedSessionIds !== undefined
      ? { activeArchivedSessionIds: [...source.activeArchivedSessionIds] }
      : {}),
    ...(source.retainedArchivedWorktreeSessionIds !== undefined
      ? {
          retainedArchivedWorktreeSessionIds: [
            ...source.retainedArchivedWorktreeSessionIds,
          ],
        }
      : {}),
  };
}

function throwHubSwitchBlocked(options: {
  readonly blocker: HubWorkSummary;
  readonly requestedHubUrl: string;
  readonly configPath: string;
}): never {
  throw new StarClientError({
    category: "config_conflict",
    code: "HUB_SWITCH_BLOCKED",
    status: 409,
    message: formatHubSwitchBlockedMessage(
      options.blocker,
      options.requestedHubUrl,
    ),
    details: buildHubSwitchBlockedDetails(
      options.blocker,
      options.requestedHubUrl,
      {
        saved: false,
        appliedToDaemon: false,
        configPath: options.configPath,
      },
    ),
    retryable: false,
  });
}

function readPreviousConfigRaw(
  existingDisk: ReturnType<typeof readNodeConfig>,
):
  | { readonly exists: false; readonly configPath: string }
  | {
      readonly exists: true;
      readonly configPath: string;
      readonly raw: string;
    } {
  if (existingDisk.kind === "missing") {
    return { exists: false, configPath: existingDisk.configPath };
  }
  return {
    exists: true,
    configPath: existingDisk.configPath,
    raw: readFileSync(existingDisk.configPath, "utf8"),
  };
}

function restorePreviousConfigRaw(
  snapshot: ReturnType<typeof readPreviousConfigRaw>,
): void {
  try {
    if (snapshot.exists) {
      writeTextFile0600Atomic(snapshot.configPath, snapshot.raw, "node config");
    } else {
      rmSync(snapshot.configPath, { force: true });
    }
  } catch {
    // Best-effort rollback on racing HUB_SWITCH_BLOCKED rejection.
  }
}

/**
 * Validates, atomically persists, and (when running) hot-reloads node config
 * without ever spawning the daemon or creating SQLite state on cold setup.
 */
export async function executeConfigureNode(options: {
  readonly input: NodeSetupInput;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly callOptions?: RequestCallOptions | undefined;
  readonly mapRpcError: (
    error: unknown,
    signal?: AbortSignal,
  ) => StarClientError;
}): Promise<NodeSetupResult> {
  const op = validateNodeSetupInput(options.input);
  const signal = options.callOptions?.signal;

  const status = await probeDaemonStatus({
    env: options.env,
    ...(signal !== undefined ? { signal } : {}),
  }).catch((error: unknown) => {
    throw options.mapRpcError(error, signal);
  });

  try {
    assertSupportedStateDirGeneration(status.stateDirRealpath, {
      worktreesDir: status.worktreesDir,
    });
  } catch (error) {
    if (error instanceof StateGenerationError) {
      throw new StarClientError({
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

  if (op.applyOnly) {
    if (!status.running) {
      const disk = readNodeConfig(
        status.stateDirRealpath,
        status.nodeId !== undefined
          ? { expectedNodeId: status.nodeId }
          : undefined,
      );
      if (disk.kind === "missing") {
        throw new StarClientError({
          category: "config_conflict",
          code: "NODE_CONFIG_MISSING",
          message: `Node configuration file does not exist at '${disk.configPath}'; run \`star setup\` first.`,
          retryable: false,
        });
      }
      if (disk.kind === "corrupt") {
        throw new StarClientError({
          category: "config_conflict",
          code: "NODE_CONFIG_CORRUPT",
          message: disk.error,
          retryable: false,
        });
      }

      let initInfo: ReturnType<typeof inspectNodeInitialization>;
      try {
        initInfo = inspectNodeInitialization({ env: options.env });
      } catch (error) {
        throw options.mapRpcError(error, signal);
      }

      const summary = summarizeDaemonConfig({
        stateDirRealpath: status.stateDirRealpath,
        env: options.env,
        ...(initInfo.initializedNodeId !== undefined
          ? { expectedNodeId: initInfo.initializedNodeId }
          : {}),
      });

      const coldPauseSummary = disk.config.paused
        ? selectHubPauseSummary(
            inspectHubWorkReadOnly(status.stateDirRealpath),
            disk.config.hub?.url,
          )
        : undefined;

      return {
        action: "applied",
        saved: false,
        appliedToDaemon: false,
        daemonRunning: false,
        ...(initInfo.initialized && initInfo.initializedNodeId !== undefined
          ? { nodeId: initInfo.initializedNodeId }
          : disk.config.nodeId !== undefined
            ? { preConfiguredNodeId: disk.config.nodeId }
            : {}),
        configPath: disk.configPath,
        configDigest: disk.digest,
        archiveMode: summary.archiveMode,
        ...(summary.archiveHubUrl !== undefined
          ? { archiveHubUrl: summary.archiveHubUrl }
          : {}),
        effectiveSource: summary.effectiveSource,
        paused: disk.config.paused,
        ...(coldPauseSummary !== undefined
          ? pickPauseSummaryFields(coldPauseSummary)
          : {}),
        ...pickBackfillNote(summary.archiveMode),
      };
    }

    const applied = await applyRunningDaemonConfig({
      env: options.env,
      status,
      request: {
        clearEphemeralDefault: true,
      },
      ...(signal !== undefined ? { signal } : {}),
    }).catch((error: unknown) => {
      throw options.mapRpcError(error, signal);
    });

    if (!applied.applied) {
      throw new StarClientError({
        category: "transport_failed",
        code: "DAEMON_NOT_RUNNING",
        message: "Daemon stopped before configuration apply completed.",
        retryable: true,
      });
    }

    return {
      action: "applied",
      saved: false,
      appliedToDaemon: true,
      daemonRunning: true,
      nodeId: applied.response.nodeId,
      daemonInstanceId: applied.response.daemonInstanceId,
      pid: applied.response.pid,
      configPath: applied.response.configPath,
      configDigest: applied.response.configDigest,
      archiveMode: applied.response.archiveMode,
      ...(applied.response.archiveHubUrl !== undefined
        ? { archiveHubUrl: applied.response.archiveHubUrl }
        : {}),
      effectiveSource: applied.response.effectiveSource,
      paused: applied.response.paused,
      ...pickPauseSummaryFields(applied.response),
      ...pickBackfillNote(applied.response.archiveMode),
    };
  }

  let initInfo: ReturnType<typeof inspectNodeInitialization>;
  try {
    initInfo = inspectNodeInitialization({ env: options.env });
  } catch (error) {
    throw options.mapRpcError(error, signal);
  }

  const initialized = status.running || initInfo.initialized;
  const initializedNodeId = status.running
    ? (status.nodeId ?? initInfo.initializedNodeId)
    : initInfo.initializedNodeId;

  if (op.nodeName !== undefined && initialized) {
    if (initializedNodeId === undefined || op.nodeName !== initializedNodeId) {
      throw new StarClientError({
        category: "node_conflict",
        code: "NODE_ALREADY_INITIALIZED",
        message:
          initializedNodeId !== undefined
            ? `Node at '${status.stateDirRealpath}' is already initialized with nodeId '${initializedNodeId}'; refusing to change nodeId to '${op.nodeName}'.`
            : `Node at '${status.stateDirRealpath}' is already initialized; refusing to change nodeId to '${op.nodeName}'.`,
        details: {
          stateDirRealpath: status.stateDirRealpath,
          ...(initializedNodeId !== undefined
            ? { currentNodeId: initializedNodeId }
            : {}),
          requestedNodeId: op.nodeName,
        },
        retryable: false,
      });
    }
  }

  const existingDisk = readNodeConfig(
    status.stateDirRealpath,
    initializedNodeId !== undefined
      ? { expectedNodeId: initializedNodeId }
      : undefined,
  );
  const isRecoverableCorruptDisk =
    existingDisk.kind === "corrupt" &&
    (existingDisk.corruptReason === "invalid_json" ||
      existingDisk.corruptReason === "invalid_schema" ||
      existingDisk.corruptReason === "node_id_conflict");
  if (existingDisk.kind === "corrupt" && !isRecoverableCorruptDisk) {
    throw new StarClientError({
      category: "config_conflict",
      code: "NODE_CONFIG_CORRUPT",
      message: existingDisk.error,
      details: {
        saved: false,
        appliedToDaemon: false,
        configPath: existingDisk.configPath,
      },
      retryable: false,
    });
  }

  const nowIso = new Date().toISOString();
  const baseConfig: PersistedNodeConfig =
    existingDisk.kind === "ok"
      ? existingDisk.config
      : {
          schemaVersion: 3,
          hub: null,
          paused: false,
          updatedAt: nowIso,
        };

  const nextNodeId = initializedNodeId ?? op.nodeName ?? baseConfig.nodeId;
  let nextHub = baseConfig.hub;
  let nextPaused = baseConfig.paused;
  let coldWorkSummaries: readonly HubWorkSummary[] | undefined;

  if (!status.running) {
    if (op.hubUrl !== undefined || op.noHub) {
      coldWorkSummaries = inspectHubWorkReadOnly(status.stateDirRealpath);
    }
    if (op.hubUrl !== undefined) {
      const blocker = findHubSwitchBlocker(
        coldWorkSummaries ?? [],
        op.hubUrl,
        baseConfig.hub?.url,
      );
      if (blocker !== undefined) {
        throwHubSwitchBlocked({
          blocker,
          requestedHubUrl: op.hubUrl,
          configPath: existingDisk.configPath,
        });
      }
    }
  } else if (op.hubUrl !== undefined || op.noHub) {
    const hotWork = await fetchRunningDaemonHubWork({
      env: options.env,
      status,
      ...(signal !== undefined ? { signal } : {}),
    }).catch((error: unknown) => {
      throw options.mapRpcError(error, signal);
    });
    const hotSummaries = hotWork.available
      ? hotWork.response.hubs
      : inspectHubWorkReadOnly(status.stateDirRealpath);
    if (op.hubUrl !== undefined) {
      const blocker = findHubSwitchBlocker(
        hotSummaries,
        op.hubUrl,
        baseConfig.hub?.url,
      );
      if (blocker !== undefined) {
        throwHubSwitchBlocked({
          blocker,
          requestedHubUrl: op.hubUrl,
          configPath: existingDisk.configPath,
        });
      }
    } else if (op.noHub) {
      coldWorkSummaries = hotSummaries;
    }
  }

  if (op.noHub) {
    const retainCurrentHub =
      baseConfig.hub !== null &&
      (coldWorkSummaries ?? []).some(
        (summary) =>
          summary.hubUrl === baseConfig.hub?.url && hasPendingHubWork(summary),
      );
    nextHub = retainCurrentHub ? baseConfig.hub : null;
    nextPaused = true;
  } else if (op.hubUrl !== undefined && op.ingestToken !== undefined) {
    nextHub = {
      url: op.hubUrl,
      ingestToken: op.ingestToken,
      updatedAt: nowIso,
    };
    nextPaused = false;
  }

  const nextConfig: PersistedNodeConfig = {
    schemaVersion: 3,
    ...(nextNodeId !== undefined ? { nodeId: nextNodeId } : {}),
    hub: nextHub,
    paused: nextPaused,
    updatedAt: nowIso,
  };

  const previousRawSnapshot =
    status.running && (op.hubUrl !== undefined || op.noHub)
      ? readPreviousConfigRaw(existingDisk)
      : undefined;

  let saved: ReturnType<typeof writeNodeConfigAtomic>;
  try {
    saved = writeNodeConfigAtomic(status.stateDirRealpath, nextConfig);
  } catch (error) {
    if (isStarClientError(error)) {
      throw error;
    }
    throw new StarClientError({
      category: "config_conflict",
      code: "CONFIG_WRITE_FAILED",
      message: `Failed writing node configuration to '${existingDisk.configPath}': ${error instanceof Error ? error.message : String(error)}`,
      details: {
        saved: false,
        appliedToDaemon: false,
        configPath: existingDisk.configPath,
      },
      retryable: false,
      cause: error,
    });
  }

  if (!status.running) {
    const summary = summarizeDaemonConfig({
      stateDirRealpath: status.stateDirRealpath,
      env: options.env,
      ...(initializedNodeId !== undefined
        ? { expectedNodeId: initializedNodeId }
        : {}),
    });
    const pauseSummary = nextConfig.paused
      ? selectHubPauseSummary(
          coldWorkSummaries ?? inspectHubWorkReadOnly(status.stateDirRealpath),
          baseConfig.hub?.url,
        )
      : undefined;

    return {
      action: "configured",
      saved: true,
      appliedToDaemon: false,
      daemonRunning: false,
      ...(initialized && initializedNodeId !== undefined
        ? { nodeId: initializedNodeId }
        : nextConfig.nodeId !== undefined
          ? { preConfiguredNodeId: nextConfig.nodeId }
          : {}),
      configPath: saved.configPath,
      configDigest: saved.digest,
      archiveMode: summary.archiveMode,
      ...(summary.archiveHubUrl !== undefined
        ? { archiveHubUrl: summary.archiveHubUrl }
        : {}),
      effectiveSource: summary.effectiveSource,
      paused: nextConfig.paused,
      ...(pauseSummary !== undefined
        ? pickPauseSummaryFields(pauseSummary)
        : {}),
      ...pickBackfillNote(summary.archiveMode),
    };
  }

  try {
    let applied = await applyRunningDaemonConfig({
      env: options.env,
      status,
      request: {
        clearEphemeralDefault: op.noHub,
      },
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!applied.applied) {
      throw new StarClientError({
        category: "transport_failed",
        code: "DAEMON_NOT_RUNNING",
        message:
          "Configuration was saved to disk, but the daemon exited before hot-apply completed.",
        details: {
          saved: true,
          appliedToDaemon: false,
          configPath: saved.configPath,
          configDigest: saved.digest,
        },
        retryable: true,
      });
    }

    // Close the narrow race where a hub session started between GET /hub-work
    // and POST /config/apply during --no-hub: persist the retained Hub lock so
    // disk config stays aligned with daemon memory.
    if (
      op.noHub &&
      nextHub === null &&
      baseConfig.hub !== null &&
      applied.response.retainedHubUrl === baseConfig.hub.url
    ) {
      const alignedConfig: PersistedNodeConfig = {
        ...nextConfig,
        hub: baseConfig.hub,
      };
      saved = writeNodeConfigAtomic(status.stateDirRealpath, alignedConfig);
      const reapplied = await applyRunningDaemonConfig({
        env: options.env,
        status,
        request: {
          clearEphemeralDefault: true,
        },
        ...(signal !== undefined ? { signal } : {}),
      });
      if (reapplied.applied) {
        applied = reapplied;
      }
    }

    return {
      action: "configured",
      saved: true,
      appliedToDaemon: true,
      daemonRunning: true,
      nodeId: applied.response.nodeId,
      daemonInstanceId: applied.response.daemonInstanceId,
      pid: applied.response.pid,
      configPath: applied.response.configPath,
      configDigest: applied.response.configDigest,
      archiveMode: applied.response.archiveMode,
      ...(applied.response.archiveHubUrl !== undefined
        ? { archiveHubUrl: applied.response.archiveHubUrl }
        : {}),
      effectiveSource: applied.response.effectiveSource,
      paused: applied.response.paused,
      ...pickPauseSummaryFields(applied.response),
      ...pickBackfillNote(applied.response.archiveMode),
    };
  } catch (error) {
    const mapped = isStarClientError(error)
      ? error
      : options.mapRpcError(error, signal);
    if (
      mapped.code === "HUB_SWITCH_BLOCKED" &&
      previousRawSnapshot !== undefined
    ) {
      restorePreviousConfigRaw(previousRawSnapshot);
      throw new StarClientError({
        category: mapped.category,
        code: mapped.code,
        message: mapped.message,
        ...(mapped.status !== undefined ? { status: mapped.status } : {}),
        details: {
          ...mapped.details,
          saved: false,
          appliedToDaemon: false,
          configPath: saved.configPath,
        },
        retryable: false,
        cause: mapped,
      });
    }
    throw new StarClientError({
      category: mapped.category,
      code: mapped.code,
      message:
        mapped.details?.saved === true
          ? mapped.message
          : `Configuration was saved to '${saved.configPath}', but live reload failed: ${mapped.message}`,
      ...(mapped.status !== undefined ? { status: mapped.status } : {}),
      details: {
        ...mapped.details,
        saved: true,
        appliedToDaemon: false,
        configPath: saved.configPath,
        configDigest: saved.digest,
      },
      retryable: mapped.retryable,
      cause: mapped,
    });
  }
}
