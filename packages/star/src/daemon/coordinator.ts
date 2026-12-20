import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import {
  isTerminalTurnStatus,
  knownHarnessValues,
  LOCAL_IPC_PROTOCOL_VERSION,
  type AgentSession,
  type CatalogModel,
  type CloseReceipt,
  type CloseRequest,
  type ConfigApplyRequest,
  type ConfigApplyResponse,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type DaemonDiagnostics,
  type DaemonErrorBody,
  type DaemonStatusResult,
  type DaemonStopBlocker,
  type DaemonStopHttpResponse,
  type DoctorCallerEnvInput,
  type DoctorHarnessesSummary,
  type DoctorOverallStatus,
  type DoctorResponse,
  type DoctorSnapshotStatus,
  type DoctorStorageSummary,
  type ExecutionTarget,
  type GcRequest,
  type GcResponse,
  type HarnessHealth,
  type HubOutboxSyncStatus,
  type HubWorkSummary,
  type IgnoredLegacyUnknownTurn,
  type InterruptRequest,
  type InterruptResponse,
  type InvokeRequest,
  type InvokeResponse,
  type LedgerPageResponse,
  type MilestoneEvent,
  type ModelsResponse,
  type ObservationGap,
  type ObservedTarget,
  type PaginationQuery,
  type PortableExportRecord,
  type QuotaRefreshOutcome,
  type QuotaResponse,
  type QuotaSnapshot,
  type RawCatalog,
  type ReclaimedWorktreeEntry,
  type RetainedWorktreeEntry,
  type SendTurnRequest,
  type SendTurnResponse,
  type SessionListQuery,
  type SessionListResponse,
  type SessionStatusResponse,
  type TargetDivergence,
  type ToolCallDetailResponse,
  type ToolsPageResponse,
  type TranscriptAttachmentRef,
  type TranscriptPageQuery,
  type TranscriptPageResponse,
  type TranscriptRecord,
  type Turn,
  type TurnsPageResponse,
  type TurnStatusResponse,
  type TurnUnknownReason,
  type WaitRequest,
  type WaitResponse,
  type Workspace,
  type WorkspaceMode,
  type WorktreeReclamationEvidence,
  type WorktreeRetentionReason,
} from "@star/protocol";
import type { CallerArchiveIntent } from "@star/protocol";

import {
  createAgyAdapter,
  createMcodeAdapter,
} from "../adapters/acp-adapter.ts";
import { CodexAdapter } from "../adapters/codex-adapter.ts";
import { StdioWorkerPool } from "../adapters/jsonrpc-stdio.ts";
import { OpenCodeAdapter } from "../adapters/opencode-adapter.ts";
import { probeCatalog, probeSingleHarness } from "../adapters/probe.ts";
import type {
  HarnessAdapter,
  HarnessProbeOutcome,
  HarnessQuotaProbeOutcome,
  HarnessStreamEvent,
} from "../adapters/types.ts";
import {
  createAbortError,
  isAbortError,
  throwIfAborted,
} from "../shared/abort.ts";
import {
  formatMissingHubTokenError,
  isValidIngestToken,
  MANAGED_CALLER_HEADER,
  MANAGED_TOKEN_HEADER,
  MANAGED_WORKER_TOKEN_HEADER,
  normalizeHubUrl,
  resolveArchiveConfig,
  resolveEffectiveHubAuthStatus,
  validateIngestToken,
  type ResolvedArchiveConfig,
} from "../shared/env.ts";
import {
  buildDoctorConfigReport,
  buildHubSwitchBlockedDetails,
  findHubSwitchBlocker,
  fingerprintToken,
  formatHubSwitchBlockedMessage,
  hasPendingHubWork,
  inspectCallerArchiveEnv,
  readNodeConfig,
  readNodeIdentityAnchor,
  selectHubPauseSummary,
  summarizeDaemonConfig,
  writePersistedDiagnosticsSnapshotAtomic,
  type EffectiveArchiveSnapshot,
} from "../shared/node-config.ts";
import {
  canonicalizePath,
  findManagedWorktreeRoot,
  resolveCanonicalPathWithoutCreate,
  resolveStarPaths,
  sha256Hex,
} from "../shared/paths.ts";
import { inspectWorktreesDirOwnership } from "../shared/worktree-owner.ts";
import {
  inspectWorkerProcessExecution,
  isDiskFullError,
  isLiveManagedWorkerAssessment,
  type DispatchOriginRecordInput,
  type QuotaSnapshotOriginScope,
  type SettleTurnInput,
  StarStorage,
  type SessionArchiveSyncStatus,
  type TurnOwnershipInfo,
} from "../storage/sqlite.ts";
import {
  OutboxSyncer,
  type HubAuthResolver,
  type OutboxTelemetryPayload,
  type ResolvedHubAuth,
} from "../sync/outbox-syncer.ts";
import {
  ensureWorktreesDirOwnership,
  prepareWorkspace,
  pruneRepoWorktreesBestEffort,
  reclaimOrphanWorktrees,
  reclaimWorktreeIfSafe,
  type ReclaimWorktreeResult,
  type WorktreesDirOwnershipContext,
} from "../worktree/manager.ts";
import {
  resolveExistingDirectory,
  resolveMainRepoRoot,
} from "../worktree/repo-root.ts";
import {
  resolveSessionArchiveIntent,
  type SessionArchiveIntentResolution,
} from "./archive-intent.ts";
import {
  buildIdempotencyConflictError,
  computeCreateRequestFingerprint,
  computeInvokeRequestFingerprint,
  computeSendRequestFingerprint,
} from "./dispatch-receipts.ts";
import {
  evaluateDaemonStopSafety,
  type DaemonStopSafetyDecision,
  type ManagedProcessTarget,
} from "./stop-safety.ts";

export type CoordinatorHttpError = {
  readonly status: 404 | 409 | 422 | 503 | 507;
  readonly body: {
    readonly code: string;
    readonly message: string;
    readonly existingSessionId?: string;
    readonly existingTurnId?: string;
    readonly blockingTurns?: readonly DaemonStopBlocker[];
    readonly ignoredLegacyUnknownTurnIds?: readonly string[];
    readonly ignoredLegacyUnknownTurns?: readonly IgnoredLegacyUnknownTurn[];
  };
};

export type DaemonStopOutcome =
  | {
      readonly ok: true;
      readonly status: 200;
      readonly body: DaemonStopHttpResponse;
    }
  | {
      readonly ok: false;
      readonly error: CoordinatorHttpError;
    };

export type InvokeOutcome =
  | {
      readonly ok: true;
      readonly status: 200 | 201;
      readonly body: InvokeResponse;
    }
  | { readonly ok: false; readonly error: CoordinatorHttpError };

export type CreateOutcome =
  | {
      readonly ok: true;
      readonly status: 200 | 201;
      readonly body: CreateSessionResponse;
    }
  | { readonly ok: false; readonly error: CoordinatorHttpError };

export type SendOutcome =
  | {
      readonly ok: true;
      readonly status: 200 | 201;
      readonly body: SendTurnResponse;
    }
  | { readonly ok: false; readonly error: CoordinatorHttpError };

export type CloseOutcome =
  | { readonly ok: true; readonly body: CloseReceipt }
  | { readonly ok: false; readonly error: CoordinatorHttpError };

export type GcOutcome =
  | { readonly ok: true; readonly body: GcResponse }
  | { readonly ok: false; readonly error: CoordinatorHttpError };

export type ListSessionsOutcome =
  | { readonly ok: true; readonly body: SessionListResponse }
  | {
      readonly ok: false;
      readonly error: {
        readonly status: 400 | 422;
        readonly body: { readonly code: string; readonly message: string };
      };
    };

async function terminateProcessGroupWithConfirmation(options: {
  readonly pid: number | undefined;
  readonly pgid: number | undefined;
  readonly startTicks?: number | undefined;
}): Promise<boolean> {
  const { pid, pgid, startTicks } = options;
  if (pid === undefined || pid <= 0 || pid === process.pid) {
    return false;
  }

  const initialAssessment = inspectWorkerProcessExecution({
    pid,
    pgid,
    startTicks,
  });
  if (initialAssessment.state === "stopped") {
    return true;
  }
  if (
    initialAssessment.reason !== "worker_process_alive" &&
    initialAssessment.reason !== "worker_group_alive"
  ) {
    // Refuse to signal an unverified legacy PID, reused PID without live group, or EPERM process.
    return false;
  }

  const sendSignal = (sig: NodeJS.Signals, signalMainPid: boolean) => {
    if (process.platform !== "win32" && pgid !== undefined && pgid > 0) {
      try {
        process.kill(-pgid, sig);
      } catch {
        // Group may already be gone.
      }
    }
    if (signalMainPid) {
      try {
        process.kill(pid, sig);
      } catch {
        // Process may already be gone.
      }
    }
  };

  const isConfirmedStopped = () =>
    inspectWorkerProcessExecution({ pid, pgid, startTicks }).state ===
    "stopped";

  const waitUntilExited = async (timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (isConfirmedStopped()) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return isConfirmedStopped();
  };

  sendSignal("SIGTERM", initialAssessment.reason === "worker_process_alive");
  if (await waitUntilExited(600)) {
    return true;
  }
  // Re-verify process identity right before SIGKILL so OS PID reuse mid-exit is never signaled.
  const preKillAssessment = inspectWorkerProcessExecution({
    pid,
    pgid,
    startTicks,
  });
  if (preKillAssessment.state === "stopped") {
    return true;
  }
  if (
    preKillAssessment.reason !== "worker_process_alive" &&
    preKillAssessment.reason !== "worker_group_alive"
  ) {
    return false;
  }
  sendSignal("SIGKILL", preKillAssessment.reason === "worker_process_alive");
  return await waitUntilExited(800);
}

function isWaitBlockedByUnknown(state: {
  readonly satisfied: boolean;
  readonly mode: "all" | "any";
  readonly unknownTurnIds: readonly string[];
  readonly hasPendingRunning: boolean;
}): boolean {
  if (state.satisfied || state.unknownTurnIds.length === 0) {
    return false;
  }
  if (state.mode === "all") {
    return true;
  }
  return !state.hasPendingRunning;
}

function buildWaitBody(
  state: WaitResponse & { readonly hasPendingRunning: boolean },
  timedOut = false,
): WaitResponse {
  return {
    satisfied: state.satisfied,
    mode: state.mode,
    turns: state.turns,
    unknownTurnIds: state.unknownTurnIds,
    ...(state.unknownReasons !== undefined
      ? { unknownReasons: state.unknownReasons }
      : {}),
    pendingTurnIds: state.pendingTurnIds,
    blockedByUnknown: state.blockedByUnknown,
    timedOut,
    ...(state.archiveSyncBySessionId !== undefined
      ? { archiveSyncBySessionId: state.archiveSyncBySessionId }
      : {}),
  };
}

function recordRuntimeObservationGap(
  gaps: ObservationGap[],
  next: ObservationGap,
): void {
  const existingIdx = gaps.findIndex(
    (g) => g.scope === next.scope && g.code === next.code,
  );
  if (existingIdx < 0) {
    gaps.push(next);
    return;
  }
  const prev = gaps[existingIdx]!;
  if (next.omittedBytes !== undefined || prev.omittedBytes !== undefined) {
    gaps[existingIdx] = {
      scope: prev.scope,
      code: prev.code,
      message: prev.message,
      omittedBytes: (prev.omittedBytes ?? 0) + (next.omittedBytes ?? 0),
    };
  }
}

function shouldReturnWaitImmediately(
  state: WaitResponse & { readonly hasPendingRunning: boolean },
): boolean {
  return state.satisfied || state.blockedByUnknown || !state.hasPendingRunning;
}

type TurnWaiter = {
  readonly check: () => void;
  readonly forceFinish: () => void;
};

type RecordedToolInputState = {
  readonly entryId: string;
  readonly serialized: string;
  readonly isPlaceholder: boolean;
};

function mergeObservedTarget(
  prev: ObservedTarget | undefined,
  next: ObservedTarget,
): ObservedTarget {
  const harnessVersion = next.harnessVersion ?? prev?.harnessVersion;
  const provider = next.provider ?? prev?.provider;
  const model = next.model ?? prev?.model;
  const effort = next.effort ?? prev?.effort;
  const nativeSessionId = next.nativeSessionId ?? prev?.nativeSessionId;
  return {
    ...(harnessVersion !== undefined ? { harnessVersion } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
  };
}

function summarizeTranscriptItem(item: {
  readonly itemKind: string;
  readonly summary?: string;
  readonly contentText?: string;
  readonly completeness: string;
  readonly byteLength: number;
}): string {
  if (item.summary !== undefined && item.summary.length > 0) {
    return item.summary;
  }
  const previewLen = item.byteLength;
  return `${item.itemKind} (${String(previewLen)} bytes, ${item.completeness})`;
}

function detectTargetDivergence(
  requested: ExecutionTarget,
  observed: ObservedTarget | undefined,
): TargetDivergence | undefined {
  if (observed === undefined) {
    return undefined;
  }
  const modelDiverged =
    observed.model !== undefined && observed.model !== requested.model;
  const effortDiverged =
    requested.effort !== undefined &&
    observed.effort !== undefined &&
    observed.effort !== requested.effort;
  if (!modelDiverged && !effortDiverged) {
    return undefined;
  }
  const reason =
    modelDiverged && effortDiverged
      ? "model_and_effort_changed"
      : modelDiverged
        ? "model_changed"
        : "effort_changed";
  return {
    requested,
    observed,
    reason,
  };
}

function formatTargetDivergenceSummary(divergence: TargetDivergence): string {
  const reqEffort =
    divergence.requested.effort !== undefined
      ? ` (effort=${divergence.requested.effort})`
      : "";
  const obsProvider =
    divergence.observed.provider !== undefined
      ? `[${divergence.observed.provider}] `
      : "";
  const obsModel = divergence.observed.model ?? divergence.requested.model;
  const obsEffort =
    divergence.observed.effort !== undefined
      ? ` (effort=${divergence.observed.effort})`
      : "";
  return `Harness diverged from requested target ${divergence.requested.model}${reqEffort}: observed ${obsProvider}${obsModel}${obsEffort}`.slice(
    0,
    490,
  );
}

/**
 * Single-node daemon coordinator managing harness probing, worker pool lifecycle,
 * SQLite persistence, milestone pub/sub, and wait/interrupt coordination.
 */
export class DaemonCoordinator {
  readonly #storage: StarStorage;
  readonly #daemonEnv: Readonly<Record<string, string | undefined>>;
  readonly #daemonInstanceId: string;
  readonly #stateDir: string;
  readonly #stateDirRealpath: string;
  readonly #stateDirRealpathHash: string;
  readonly #worktreesDir: string;
  readonly #ipcEndpoint: string;
  readonly #ownerSocketPath: string;
  #configState: "ok" | "corrupt";
  #configError: string | undefined;
  #loadedConfigDigest: string | null;
  #persistedHub: { readonly url: string; readonly ingestToken: string } | null;
  #persistedPaused: boolean;
  #ephemeralDefaultSuppressed = false;
  readonly #defaultIdleWorkerMaxAgeMs: number;
  readonly #pool: StdioWorkerPool;
  readonly #adapters = new Map<string, HarnessAdapter>();
  readonly #startedAt: string;
  readonly #tracingEnabled: boolean;
  readonly #traceEvents: {
    readonly at: string;
    readonly phase: string;
    readonly detail?: string;
  }[] = [];
  readonly #phaseTimingsMs: Record<string, number> = {};
  readonly #milestoneWakeups = new Map<string, Set<() => void>>();
  readonly #activeMilestoneStreams = new Set<{
    readonly wake: () => void;
    readonly done: Promise<void>;
  }>();
  readonly #turnWaiters = new Map<string, Set<TurnWaiter>>();
  readonly #activeTurnWaits = new Set<Promise<void>>();
  readonly #pendingInterruptTurnIds = new Set<string>();
  readonly #inflightTurnPromises = new Set<Promise<void>>();
  readonly #inflightTurnPromiseByTurnId = new Map<string, Promise<void>>();
  readonly #sessionLocks = new Map<string, Promise<void>>();
  readonly #requestIdLocks = new Map<string, Promise<void>>();
  readonly #gcLocks = new Map<string, Promise<void>>();
  readonly #worktreePathLocks = new Map<string, Promise<void>>();
  readonly #inFlightWorktreeRefs = new Map<string, number>();
  readonly #reverifyLocksByTurnId = new Map<string, Promise<void>>();
  readonly #inFlightMutations = new Set<Promise<void>>();
  readonly #inFlightStorageOps = new Set<Promise<void>>();
  readonly #closingSessionIds = new Set<string>();
  readonly #creatingSessionIds = new Set<string>();
  readonly #creatingSessionHubUrls = new Map<string, string>();
  readonly #ephemeralHubTokens = new Map<string, string>();
  readonly #resolvePersistedHubAuth: HubAuthResolver | undefined;
  readonly #syncer: OutboxSyncer;
  readonly #quotaRefreshIntervalMs: number;
  #quotaRefreshInFlight: Promise<void> | undefined;
  #quotaRefreshTimer: ReturnType<typeof setInterval> | undefined;
  #stopEvaluationChain: Promise<void> = Promise.resolve();
  #acceptedStopResponse: DaemonStopHttpResponse | undefined;

  readonly #sessionCallerTokens = new Map<string, string>();
  readonly #callerTokenBySession = new Map<string, string>();
  readonly #managedWorkers = new Map<
    string,
    {
      readonly workerId: string;
      readonly harness: string;
      readonly exclusiveSessionId?: string;
      readonly everServedSessionIds: Set<string>;
    }
  >();
  readonly #workerTokenByWorkerId = new Map<string, string>();

  readonly #cachedCatalogByCwd = new Map<
    string,
    {
      readonly entries: Map<
        string,
        {
          readonly outcome: HarnessProbeOutcome;
          readonly revision: number;
          readonly monitored: boolean;
        }
      >;
      observedAt: string;
      hasFullSnapshot: boolean;
    }
  >();
  readonly #telemetryCatalogByCwd = new Map<string, RawCatalog>();
  #nodeReportedCwd: string | undefined;
  #nodeReportedAt: string | undefined;
  #shuttingDown = false;

  constructor(options: {
    readonly storage: StarStorage;
    readonly daemonEnv: Readonly<Record<string, string | undefined>>;
    readonly dbInitMs: number;
    readonly daemonInstanceId?: string | undefined;
    readonly enableBackgroundTelemetry?: boolean | undefined;
    readonly configState?: "ok" | "corrupt" | undefined;
    readonly configError?: string | undefined;
    readonly loadedConfigDigest?: string | null | undefined;
    readonly persistedHub?:
      | { readonly url: string; readonly ingestToken: string }
      | null
      | undefined;
    readonly persistedPaused?: boolean | undefined;
    readonly resolvePersistedHubAuth?: HubAuthResolver | undefined;
    readonly dispatchAckTimeoutMs?: number | undefined;
    readonly sseDisconnectGraceMs?: number | undefined;
    readonly acpPromptTimeoutMs?: number | undefined;
  }) {
    this.#storage = options.storage;
    this.#daemonEnv = options.daemonEnv;
    this.#daemonInstanceId =
      options.daemonInstanceId ?? options.storage.daemonInstanceId;
    const paths = resolveStarPaths(options.daemonEnv, homedir());
    this.#stateDir = paths.stateDir;
    this.#stateDirRealpath = resolveCanonicalPathWithoutCreate(
      options.storage.stateDir,
    );
    this.#stateDirRealpathHash = sha256Hex(this.#stateDirRealpath);
    this.#worktreesDir = paths.worktreesDir;
    this.#ipcEndpoint = paths.ipcEndpoint;
    this.#ownerSocketPath = paths.ownerSocketPath;

    if (options.configState !== undefined) {
      this.#configState = options.configState;
      this.#configError = options.configError;
      this.#loadedConfigDigest = options.loadedConfigDigest ?? null;
      this.#persistedHub = options.persistedHub ?? null;
      this.#persistedPaused = options.persistedPaused ?? false;
    } else {
      const diskConfig = readNodeConfig(this.#stateDirRealpath, {
        expectedNodeId: options.storage.nodeId,
      });
      if (diskConfig.kind === "corrupt") {
        this.#configState = "corrupt";
        this.#configError = diskConfig.error;
        this.#loadedConfigDigest = null;
        this.#persistedHub = null;
        this.#persistedPaused = false;
      } else if (diskConfig.kind === "ok") {
        this.#configState = "ok";
        this.#configError = undefined;
        this.#loadedConfigDigest = diskConfig.digest;
        this.#persistedHub =
          diskConfig.config.hub !== null
            ? {
                url: diskConfig.config.hub.url,
                ingestToken: diskConfig.config.hub.ingestToken,
              }
            : null;
        this.#persistedPaused = diskConfig.config.paused;
      } else {
        this.#configState = "ok";
        this.#configError = undefined;
        this.#loadedConfigDigest = null;
        this.#persistedHub = null;
        this.#persistedPaused = false;
      }
    }
    if (this.#persistedPaused) {
      this.#ephemeralDefaultSuppressed = true;
    }

    this.#resolvePersistedHubAuth = options.resolvePersistedHubAuth;
    if (this.#configState === "ok") {
      this.#loadStartupEphemeralTokenFromEnv();
    }
    const rawTtl = Number.parseInt(
      options.daemonEnv.STAR_IDLE_WORKER_TTL_MS ?? "",
      10,
    );
    this.#defaultIdleWorkerMaxAgeMs =
      Number.isFinite(rawTtl) && rawTtl >= 0 ? rawTtl : 15 * 60 * 1000;
    this.#startedAt = new Date().toISOString();
    this.#tracingEnabled =
      options.daemonEnv.STAR_TRACE === "1" ||
      options.daemonEnv.STAR_TRACE === "true";
    this.#phaseTimingsMs.dbInitMs = options.dbInitMs;
    this.#pool = new StdioWorkerPool();
    const managedWorkerCallbacks = this.#createManagedWorkerCallbacks();

    this.#adapters.set(
      "codex",
      new CodexAdapter({
        daemonEnv: options.daemonEnv,
        pool: this.#pool,
        managedWorkerCallbacks,
        ...(options.dispatchAckTimeoutMs !== undefined
          ? { dispatchAckTimeoutMs: options.dispatchAckTimeoutMs }
          : {}),
      }),
    );

    this.#adapters.set(
      "opencode",
      new OpenCodeAdapter({
        daemonEnv: options.daemonEnv,
        managedWorkerCallbacks,
        ...(options.dispatchAckTimeoutMs !== undefined
          ? { dispatchAckTimeoutMs: options.dispatchAckTimeoutMs }
          : {}),
        ...(options.sseDisconnectGraceMs !== undefined
          ? { sseDisconnectGraceMs: options.sseDisconnectGraceMs }
          : {}),
      }),
    );

    this.#adapters.set(
      "agy",
      createAgyAdapter({
        daemonEnv: options.daemonEnv,
        pool: this.#pool,
        managedWorkerCallbacks,
        ...(options.dispatchAckTimeoutMs !== undefined
          ? { dispatchAckTimeoutMs: options.dispatchAckTimeoutMs }
          : {}),
        ...(options.acpPromptTimeoutMs !== undefined
          ? { promptTimeoutMs: options.acpPromptTimeoutMs }
          : {}),
        onBackgroundQuotaSnapshot: (snapshot) => {
          if (this.#shuttingDown) {
            return;
          }
          const hasProbeError =
            snapshot.rateLimitError !== undefined ||
            snapshot.authError !== undefined;
          if (snapshot.windows.length > 0) {
            const saved = this.#saveQuotaSnapshotSafely(snapshot, {
              originScope: "node_probe",
            });
            if (saved === undefined) {
              return;
            }
            if (!hasProbeError) {
              this.#recordHarnessQuotaStateSafely({
                harness: snapshot.harness,
                lastRefreshAt: snapshot.observedAt,
                lastRefreshOutcome: "updated",
              });
              return;
            }
          }
          if (hasProbeError) {
            this.#recordHarnessQuotaStateSafely({
              harness: snapshot.harness,
              lastRefreshAt: snapshot.observedAt,
              lastRefreshOutcome: "probe_failed",
              lastRefreshError:
                snapshot.rateLimitError ??
                snapshot.authError ??
                "Quota probe failed.",
            });
          }
        },
      }),
    );

    this.#adapters.set(
      "mcode",
      createMcodeAdapter({
        daemonEnv: options.daemonEnv,
        pool: this.#pool,
        managedWorkerCallbacks,
        ...(options.dispatchAckTimeoutMs !== undefined
          ? { dispatchAckTimeoutMs: options.dispatchAckTimeoutMs }
          : {}),
        ...(options.acpPromptTimeoutMs !== undefined
          ? { promptTimeoutMs: options.acpPromptTimeoutMs }
          : {}),
      }),
    );

    const syncIntervalRaw = Number.parseInt(
      options.daemonEnv.STAR_HUB_SYNC_INTERVAL_MS ?? "",
      10,
    );
    const hasCustomSyncInterval =
      Number.isFinite(syncIntervalRaw) && syncIntervalRaw >= 50;
    const heartbeatIntervalMs = hasCustomSyncInterval
      ? syncIntervalRaw
      : 15_000;
    const retryBaseDelayMs = Math.min(250, heartbeatIntervalMs);
    const retryMaxDelayMs = hasCustomSyncInterval
      ? Math.min(10_000, Math.max(heartbeatIntervalMs * 2, 250))
      : 10_000;

    const quotaIntervalRaw = Number.parseInt(
      options.daemonEnv.STAR_QUOTA_REFRESH_INTERVAL_MS ?? "",
      10,
    );
    this.#quotaRefreshIntervalMs =
      Number.isFinite(quotaIntervalRaw) && quotaIntervalRaw >= 50
        ? quotaIntervalRaw
        : 5 * 60 * 1000;

    this.#syncer = new OutboxSyncer({
      storage: this.#storage,
      getArchiveConfig: () => this.getArchiveConfig(),
      getTargetHubUrl: () => {
        const archive = this.getArchiveConfig();
        return archive.ok && archive.archiveMode === "hub"
          ? archive.archiveHubUrl
          : undefined;
      },
      isPaused: () => this.#persistedPaused,
      resolveHubAuth: (hubUrl) => this.resolveHubAuth(hubUrl),
      getTelemetrySnapshot: () => this.#collectCachedSyncTelemetry(),
      warmTelemetry: async () => {
        this.#ensurePeriodicQuotaRefreshTimer();
        const warmDir = resolveExistingDirectory(process.cwd());
        const warmCwd =
          warmDir !== undefined ? canonicalizePath(warmDir) : undefined;
        await Promise.allSettled([
          warmCwd !== undefined
            ? probeCatalog({
                nodeId: this.#storage.nodeId,
                cwd: warmCwd,
                refresh: false,
                daemonEnv: this.#daemonEnv,
                adapters: this.#adapters,
              }).then((catalog) => {
                let withCwd: RawCatalog = {
                  ...catalog,
                  observedCwd: warmCwd,
                };
                const cachedEntries =
                  this.#cachedCatalogByCwd.get(warmCwd)?.entries;
                if (cachedEntries !== undefined && cachedEntries.size > 0) {
                  const newerEntries = [...cachedEntries.entries()].filter(
                    ([, entry]) =>
                      entry.outcome.health.observedAt > withCwd.observedAt,
                  );
                  if (newerEntries.length > 0) {
                    const replaced = new Set(newerEntries.map(([h]) => h));
                    const latestObservedAt = newerEntries.reduce(
                      (acc, [, entry]) =>
                        entry.outcome.health.observedAt > acc
                          ? entry.outcome.health.observedAt
                          : acc,
                      withCwd.observedAt,
                    );
                    withCwd = {
                      ...withCwd,
                      observedAt: latestObservedAt,
                      harnesses: [
                        ...withCwd.harnesses.filter(
                          (h) => !replaced.has(h.harness),
                        ),
                        ...newerEntries.map(
                          ([, entry]) => entry.outcome.health,
                        ),
                      ],
                      models: [
                        ...withCwd.models.filter(
                          (m) => !replaced.has(m.harness),
                        ),
                        ...newerEntries.flatMap(
                          ([, entry]) => entry.outcome.models,
                        ),
                      ],
                    };
                  }
                }
                this.#telemetryCatalogByCwd.set(warmCwd, withCwd);
                this.#nodeReportedCwd = warmCwd;
                this.#nodeReportedAt = withCwd.observedAt;
              })
            : Promise.resolve(),
          this.#refreshQuotaSnapshotsInBackground(),
        ]);
      },
      heartbeatIntervalMs,
      retryBaseDelayMs,
      retryMaxDelayMs,
      onBatchSynced: () => {
        this.#recordTrace("hub_sync", "batch_acked");
      },
    });
    this.#storage.setOnOutboxEnqueued(() => {
      if (
        !this.#shuttingDown &&
        this.#configState === "ok" &&
        !this.#persistedPaused
      ) {
        const archive = this.getArchiveConfig();
        this.#syncer.kick({
          telemetryDirty: archive.ok && archive.archiveMode === "hub",
        });
      }
    });
    if (this.#configState === "ok") {
      this.#reconcileStaleMissingTokenStates(this.getArchiveConfig());
      this.#syncer.start();
    }
    if (options.enableBackgroundTelemetry === true) {
      this.startBackgroundTelemetry();
    }
  }

  #loadStartupEphemeralTokenFromEnv(): void {
    const initialArchive = resolveArchiveConfig(this.#daemonEnv);
    const initialToken = this.#daemonEnv.STAR_HUB_INGEST_TOKEN;
    if (
      initialArchive.ok &&
      initialArchive.archiveMode === "hub" &&
      initialToken !== undefined &&
      isValidIngestToken(initialToken)
    ) {
      // Keep startup env tokens strictly in process memory; never persist them.
      this.#ephemeralHubTokens.set(initialArchive.archiveHubUrl, initialToken);
    }
  }

  #reconcileStaleMissingTokenStates(archive: ResolvedArchiveConfig): void {
    const targetHubUrl =
      archive.ok && archive.archiveMode === "hub"
        ? archive.archiveHubUrl
        : undefined;
    const ctx = this.#storage.getHubSyncContext(targetHubUrl);
    if (ctx === undefined || ctx.status.authState !== "missing_token") {
      return;
    }
    const isActive =
      !this.#persistedPaused &&
      targetHubUrl !== undefined &&
      ctx.status.hubUrl === targetHubUrl;
    const requiresAuth =
      !this.#persistedPaused &&
      (isActive ||
        ctx.status.pendingCount > 0 ||
        ctx.hasDeferred ||
        ctx.hasOpenSession);
    if (
      this.resolveHubAuth(ctx.status.hubUrl).token !== null ||
      !requiresAuth
    ) {
      this.#storage.clearMissingTokenState(ctx.status.hubUrl);
    }
  }

  /**
   * Starts non-blocking background quota warmup and periodic refresh for the
   * daemon without blocking session creation or turn dispatch.
   */
  startBackgroundTelemetry(): void {
    if (this.#shuttingDown) {
      return;
    }
    this.#ensurePeriodicQuotaRefreshTimer();
    void this.#refreshQuotaSnapshotsInBackground();
  }

  #ensurePeriodicQuotaRefreshTimer(): void {
    if (this.#shuttingDown || this.#quotaRefreshTimer !== undefined) {
      return;
    }
    this.#quotaRefreshTimer = setInterval(() => {
      if (!this.#shuttingDown) {
        void this.#refreshQuotaSnapshotsInBackground();
      }
    }, this.#quotaRefreshIntervalMs);
    this.#quotaRefreshTimer.unref();
  }

  async #probeAndStoreAllQuotas(options?: {
    readonly refresh?: boolean;
    readonly harness?: string;
    readonly signal?: AbortSignal;
  }): Promise<void> {
    throwIfAborted(options?.signal);
    if (this.#shuttingDown) {
      return;
    }
    const targetAdapters = [...this.#adapters.entries()].filter(
      ([harness]) =>
        options?.harness === undefined || harness === options.harness,
    );
    const probeResults = await Promise.all(
      targetAdapters.map(
        async ([harness, adapter]): Promise<{
          readonly harness: string;
          readonly outcome?: HarnessQuotaProbeOutcome;
        }> => {
          throwIfAborted(options?.signal);
          if (this.#shuttingDown) {
            return { harness };
          }
          try {
            if (adapter.probeQuotaDetailed !== undefined) {
              const outcome = await adapter.probeQuotaDetailed({
                ...(options?.refresh !== undefined
                  ? { refresh: options.refresh }
                  : {}),
                ...(options?.signal !== undefined
                  ? { signal: options.signal }
                  : {}),
              });
              return { harness, outcome };
            }
            if (adapter.probeQuota === undefined) {
              return { harness };
            }
            const observedAt = new Date().toISOString();
            const snapshot = await adapter.probeQuota({
              ...(options?.refresh !== undefined
                ? { refresh: options.refresh }
                : {}),
              ...(options?.signal !== undefined
                ? { signal: options.signal }
                : {}),
            });
            if (snapshot === undefined) {
              return {
                harness,
                outcome: { status: "no_data", observedAt },
              };
            }
            if (
              snapshot.rateLimitError !== undefined ||
              snapshot.authError !== undefined
            ) {
              return {
                harness,
                outcome: {
                  status: "probe_failed",
                  observedAt: snapshot.observedAt,
                  error:
                    snapshot.rateLimitError ??
                    snapshot.authError ??
                    "Quota probe failed.",
                  snapshot,
                },
              };
            }
            if (snapshot.windows.length === 0) {
              return {
                harness,
                outcome: { status: "no_data", observedAt },
              };
            }
            return {
              harness,
              outcome: {
                status: "updated",
                observedAt: snapshot.observedAt,
                snapshot,
              },
            };
          } catch (error) {
            if (options?.signal?.aborted || isAbortError(error)) {
              throw createAbortError();
            }
            return {
              harness,
              outcome: {
                status: "probe_failed",
                observedAt: new Date().toISOString(),
                error: error instanceof Error ? error.message : String(error),
              },
            };
          }
        },
      ),
    );
    throwIfAborted(options?.signal);
    if (this.#shuttingDown) {
      return;
    }
    let savedAny = false;
    for (const entry of probeResults) {
      if (entry.outcome === undefined || this.#shuttingDown) {
        continue;
      }
      if (
        entry.outcome.status === "updated" &&
        entry.outcome.snapshot.windows.length > 0
      ) {
        const saved = this.#saveQuotaSnapshotSafely(entry.outcome.snapshot, {
          originScope: "node_probe",
        });
        if (saved !== undefined) {
          savedAny = true;
          this.#recordHarnessQuotaStateSafely({
            harness: entry.harness,
            lastRefreshAt: entry.outcome.observedAt,
            lastRefreshOutcome: "updated",
          });
        }
      } else if (entry.outcome.status === "probe_failed") {
        // Probe failures without valid windows must only update harness_quota_state,
        // avoiding empty `windows: []` rows in quota_snapshots and outbox.
        if (
          entry.outcome.snapshot !== undefined &&
          entry.outcome.snapshot.windows.length > 0
        ) {
          const saved = this.#saveQuotaSnapshotSafely(entry.outcome.snapshot, {
            originScope: "node_probe",
          });
          if (saved !== undefined) {
            savedAny = true;
          }
        }
        this.#recordHarnessQuotaStateSafely({
          harness: entry.harness,
          lastRefreshAt: entry.outcome.observedAt,
          lastRefreshOutcome: "probe_failed",
          lastRefreshError: entry.outcome.error,
        });
      } else {
        // Presence-only harnesses (or empty snapshots without errors) record
        // no_data without overwriting preserved rate-limit errors or watermarks.
        this.#recordHarnessQuotaStateSafely({
          harness: entry.harness,
          lastRefreshAt: entry.outcome.observedAt,
          lastRefreshOutcome: "no_data",
        });
      }
    }
    const archive = this.getArchiveConfig();
    const targetHubUrl =
      archive.ok && archive.archiveMode === "hub"
        ? archive.archiveHubUrl
        : undefined;
    if (savedAny && targetHubUrl !== undefined && !this.#shuttingDown) {
      this.#syncer.kick({ telemetryDirty: true });
    }
  }

  #saveQuotaSnapshotSafely(
    snapshot: Omit<QuotaSnapshot, "snapshotId" | "nodeId">,
    options?: {
      readonly originScope?: QuotaSnapshotOriginScope;
      readonly targetHubUrl?: string;
      readonly resolveNodeDefaultHub?: boolean;
    },
  ): QuotaSnapshot | undefined {
    const originScope = options?.originScope ?? "node_probe";
    let targetHubUrl =
      originScope === "local_only_turn" ? undefined : options?.targetHubUrl;
    if (
      originScope !== "local_only_turn" &&
      targetHubUrl === undefined &&
      options?.resolveNodeDefaultHub !== false
    ) {
      const archive = this.getArchiveConfig();
      if (archive.ok && archive.archiveMode === "hub") {
        targetHubUrl = archive.archiveHubUrl;
      }
    }
    try {
      return this.#storage.saveQuotaSnapshot(snapshot, {
        originScope,
        ...(targetHubUrl !== undefined ? { targetHubUrl } : {}),
      });
    } catch (error) {
      if (!isDiskFullError(error)) {
        throw error;
      }
      return undefined;
    }
  }

  #recordHarnessQuotaStateSafely(options: {
    readonly harness: string;
    readonly lastRefreshAt: string;
    readonly lastRefreshOutcome: QuotaRefreshOutcome;
    readonly lastRefreshError?: string;
  }): void {
    try {
      this.#storage.recordHarnessQuotaState(options);
    } catch (error) {
      if (!isDiskFullError(error)) {
        throw error;
      }
    }
  }

  #appendMilestoneSafely(
    options: Parameters<StarStorage["appendMilestone"]>[0],
  ): void {
    try {
      this.#storage.appendMilestone(options);
      this.#notifySessionMilestones(options.sessionId);
    } catch (error) {
      if (!isDiskFullError(error)) {
        throw error;
      }
    }
  }

  #recordAndEmitDivergence(
    sessionId: string,
    turnId: string,
    divergence: TargetDivergence,
    turnRuntime: {
      lastReportedDivergenceKey: string | undefined;
    },
  ): void {
    const divergenceKey = [
      divergence.reason ?? "",
      divergence.observed.provider ?? "",
      divergence.observed.model ?? "",
      divergence.observed.effort ?? "",
    ].join("|");
    if (turnRuntime.lastReportedDivergenceKey === divergenceKey) {
      return;
    }
    turnRuntime.lastReportedDivergenceKey = divergenceKey;
    this.#recordTrace(
      "target_divergence",
      `requested=${divergence.requested.model}/${divergence.requested.effort ?? "default"} observed=${divergence.observed.model ?? "unset"}/${divergence.observed.effort ?? "unset"}`,
    );
    this.#appendMilestoneSafely({
      sessionId,
      turnId,
      kind: "target_diverged",
      observedAt: new Date().toISOString(),
      summary: formatTargetDivergenceSummary(divergence),
    });
  }

  #upsertToolCallSafely(
    input: Parameters<StarStorage["upsertToolCall"]>[0],
    turnRuntime: {
      hasTranscriptGap: boolean;
      observationGaps: ObservationGap[];
    },
    alreadyRecordedGap: boolean,
    observedAt: string,
  ): boolean {
    try {
      this.#storage.upsertToolCall(input);
      return true;
    } catch (error) {
      if (!isDiskFullError(error)) {
        throw error;
      }
      turnRuntime.hasTranscriptGap = true;
      const message = `Tool call '${input.toolName}' metadata omitted after disk write failure.`;
      recordRuntimeObservationGap(turnRuntime.observationGaps, {
        scope: "transcript",
        code: "tool_call_write_failed",
        message,
      });
      if (!alreadyRecordedGap) {
        this.#storage.recordDeferredCapacityGap({
          sessionId: input.sessionId,
          turnId: input.turnId,
          observedAt,
          summary: message,
        });
      }
      return false;
    }
  }

  async #refreshQuotaSnapshotsInBackground(): Promise<void> {
    if (this.#shuttingDown) {
      return;
    }
    if (this.#quotaRefreshInFlight !== undefined) {
      await this.#quotaRefreshInFlight;
      return;
    }
    const task = this.#probeAndStoreAllQuotas()
      .catch(() => {
        // Background quota observation must never throw unhandled errors.
      })
      .finally(() => {
        if (this.#quotaRefreshInFlight === task) {
          this.#quotaRefreshInFlight = undefined;
        }
      });
    this.#quotaRefreshInFlight = task;
    await task;
  }

  #collectCachedSyncTelemetry(): OutboxTelemetryPayload {
    const existingDir = resolveExistingDirectory(process.cwd());
    const resolvedCwd =
      existingDir !== undefined
        ? canonicalizePath(existingDir)
        : canonicalizePath(process.cwd());
    const dirCache = this.#cachedCatalogByCwd.get(resolvedCwd);
    const telemetryCatalog = this.#telemetryCatalogByCwd.get(resolvedCwd);

    let catalog: RawCatalog | undefined;
    if (dirCache !== undefined && dirCache.hasFullSnapshot) {
      const harnesses: HarnessHealth[] = [];
      const models: CatalogModel[] = [];
      for (const cached of dirCache.entries.values()) {
        harnesses.push(cached.outcome.health);
        models.push(...cached.outcome.models);
      }
      catalog = {
        nodeId: this.#storage.nodeId,
        observedAt: dirCache.observedAt,
        observedCwd: resolvedCwd,
        harnesses,
        models,
      };
    } else if (telemetryCatalog !== undefined) {
      catalog = telemetryCatalog;
    }
    if (catalog !== undefined) {
      this.#nodeReportedCwd = catalog.observedCwd ?? resolvedCwd;
      this.#nodeReportedAt = catalog.observedAt;
    }

    const diagnostics = this.#buildDiagnostics(
      catalog ?? {
        nodeId: this.#storage.nodeId,
        observedAt: new Date().toISOString(),
        observedCwd: resolvedCwd,
        harnesses: [],
        models: [],
      },
    );
    const quotaSnapshots = this.#storage.getLatestQuotaSnapshots({
      originScopes: ["node_probe"],
    });
    return {
      ...(catalog !== undefined ? { catalog } : {}),
      diagnostics,
      quotaSnapshots,
    };
  }

  #buildDiagnostics(catalog: RawCatalog): DaemonDiagnostics {
    const storageStats = this.#storage.getStorageAndOutboxStats();
    let hits = 0;
    let misses = 0;
    let evictions = 0;
    const managedProcesses: DaemonDiagnostics["workerPool"]["managedProcesses"][number][] =
      [];
    for (const adapter of this.#adapters.values()) {
      const adapterStats = adapter.getWorkerPoolStats?.();
      if (adapterStats === undefined) {
        continue;
      }
      hits += adapterStats.hits;
      misses += adapterStats.misses;
      evictions += adapterStats.evictions;
      managedProcesses.push(...adapterStats.managedProcesses);
    }
    const archive = this.getArchiveConfig();
    const configuredHubUrl =
      archive.ok && archive.archiveMode === "hub"
        ? archive.archiveHubUrl
        : undefined;
    const syncCtx = this.#storage.getHubSyncContext(configuredHubUrl);
    let sync: HubOutboxSyncStatus | undefined;
    if (syncCtx !== undefined) {
      const entry = syncCtx.status;
      const isActive =
        !this.#persistedPaused &&
        configuredHubUrl !== undefined &&
        entry.hubUrl === configuredHubUrl;
      const auth = this.resolveHubAuth(entry.hubUrl);
      const authAvailable = auth.token !== null;
      const requiresAuth =
        !this.#persistedPaused &&
        (isActive ||
          entry.pendingCount > 0 ||
          syncCtx.hasDeferred ||
          syncCtx.hasOpenSession);
      const resolvedAuth = resolveEffectiveHubAuthStatus({
        hubUrl: entry.hubUrl,
        storedAuthState: entry.authState,
        storedHubError: syncCtx.hubSyncError,
        authAvailable,
        requiresAuth,
      });
      const effectiveError = syncCtx.conflictError ?? resolvedAuth.hubError;
      const { lastSyncError: _ignoredLastSyncError, ...entryBase } = entry;
      sync = {
        ...entryBase,
        authState: resolvedAuth.authState,
        authAvailable,
        authSource: auth.source,
        ...(effectiveError !== undefined
          ? { lastSyncError: effectiveError }
          : {}),
      };
    } else if (configuredHubUrl !== undefined) {
      const auth = this.resolveHubAuth(configuredHubUrl);
      const authAvailable = auth.token !== null;
      sync = {
        hubUrl: configuredHubUrl,
        authState: authAvailable ? "ok" : "missing_token",
        authAvailable,
        authSource: auth.source,
        pendingCount: 0,
        pendingBytes: 0,
        ackedCount: 0,
        ...(!authAvailable
          ? {
              lastSyncError: formatMissingHubTokenError(configuredHubUrl),
            }
          : {}),
      };
    }

    const scopedLastFactAckAt =
      sync !== undefined
        ? sync.lastFactAckAt
        : storageStats.outbox.lastFactAckAt;
    const scopedLastHeartbeatAt =
      sync !== undefined
        ? sync.lastHeartbeatAt
        : storageStats.outbox.lastHeartbeatAt;
    const scopedLastSyncAt =
      sync !== undefined ? sync.lastSyncAt : storageStats.outbox.lastSyncAt;
    const scopedLastSyncError =
      sync !== undefined
        ? sync.lastSyncError
        : storageStats.outbox.lastSyncError;
    const lastSyncError = !archive.ok
      ? scopedLastSyncError !== undefined
        ? `${archive.message}; ${scopedLastSyncError}`
        : archive.message
      : scopedLastSyncError;

    return {
      nodeId: this.#storage.nodeId,
      pid: process.pid,
      startedAt: this.#startedAt,
      observedAt: new Date().toISOString(),
      ...(catalog.observedCwd !== undefined
        ? { observedCwd: catalog.observedCwd }
        : {}),
      tracingEnabled: this.#tracingEnabled,
      traceEventCount: this.#traceEvents.length,
      activeLogSubscribers: this.activeLogSubscribersCount,
      workerPool: {
        hits,
        misses,
        evictions,
        managedProcesses,
      },
      phaseTimingsMs: { ...this.#phaseTimingsMs },
      storage: storageStats.storage,
      outbox: {
        pendingCount: storageStats.outbox.pendingCount,
        pendingBytes: storageStats.outbox.pendingBytes,
        ackedCount: storageStats.outbox.ackedCount,
        ...(configuredHubUrl !== undefined ? { configuredHubUrl } : {}),
        paused: this.#persistedPaused,
        ...(scopedLastFactAckAt !== undefined
          ? { lastFactAckAt: scopedLastFactAckAt }
          : {}),
        ...(scopedLastHeartbeatAt !== undefined
          ? { lastHeartbeatAt: scopedLastHeartbeatAt }
          : {}),
        ...(scopedLastSyncAt !== undefined
          ? { lastSyncAt: scopedLastSyncAt }
          : {}),
        ...(lastSyncError !== undefined ? { lastSyncError } : {}),
        ...(sync !== undefined ? { sync } : {}),
      },
      harnesses: [...catalog.harnesses],
      transcriptGapsCount: storageStats.transcriptGapsCount,
    };
  }

  get nodeId(): string {
    return this.#storage.nodeId;
  }

  get daemonInstanceId(): string {
    return this.#daemonInstanceId;
  }

  get stateDirRealpathHash(): string {
    return this.#stateDirRealpathHash;
  }

  get configState(): "ok" | "corrupt" {
    return this.#configState;
  }

  get isShuttingDown(): boolean {
    return this.#shuttingDown;
  }

  /** Immediately rejects new mutations and marks `/healthz` as shutting down. */
  markShuttingDown(): void {
    this.#shuttingDown = true;
  }

  #worktreesOwnership(): WorktreesDirOwnershipContext {
    return {
      stateDir: this.#storage.stateDir,
      nodeId: this.#storage.nodeId,
      isKnownSessionWorktreePath: (candidatePath) =>
        this.#storage.isKnownWorktreePath(candidatePath),
    };
  }

  async #reclaimWorktreeOnCreateFailure(
    sessionId: string,
    workspace: Workspace,
  ): Promise<ReclaimWorktreeResult | undefined> {
    if (workspace.mode !== "worktree" || workspace.worktreePath === undefined) {
      return undefined;
    }
    return await this.#withWorktreePathLock(
      workspace.worktreePath,
      async () =>
        await reclaimWorktreeIfSafe({
          sessionId,
          workspace,
          forceKeepWorktree: false,
          worktreesDir: this.#worktreesDir,
          ownership: this.#worktreesOwnership(),
        }),
    );
  }

  async #reclaimWorktreeWithErrorNote(
    sessionId: string,
    workspace: Workspace,
    baseError: CoordinatorHttpError,
  ): Promise<CoordinatorHttpError> {
    const cleanup = await this.#reclaimWorktreeOnCreateFailure(
      sessionId,
      workspace,
    );
    if (cleanup?.worktreeRetained && cleanup.retentionDetail !== undefined) {
      return {
        ...baseError,
        body: {
          ...baseError.body,
          message: `${baseError.body.message} ${cleanup.retentionDetail}`,
        },
      };
    }
    return baseError;
  }

  getArchiveConfig(): ResolvedArchiveConfig {
    if (this.#configState === "corrupt") {
      return {
        ok: false,
        code: "NODE_CONFIG_CORRUPT",
        message:
          this.#configError ??
          "Node configuration file is corrupt; repair it with `star setup`.",
      };
    }
    if (this.#persistedPaused) {
      return {
        ok: true,
        archiveMode: "local_only",
      };
    }
    if (this.#persistedHub !== null) {
      return {
        ok: true,
        archiveMode: "hub",
        archiveHubUrl: this.#persistedHub.url,
      };
    }
    if (this.#ephemeralDefaultSuppressed) {
      return {
        ok: true,
        archiveMode: "local_only",
      };
    }
    return resolveArchiveConfig(this.#daemonEnv);
  }

  /**
   * Returns a read-only snapshot of the currently active in-memory archive
   * destination for runtime diagnostics and reuse.
   */
  getEffectiveArchiveSnapshot(): EffectiveArchiveSnapshot {
    const configPath = path.join(this.#stateDirRealpath, "config.json");
    const effectiveArchive = this.getArchiveConfig();
    const effectiveSource: "persisted" | "ephemeral_env" | "none" =
      !this.#persistedPaused && this.#persistedHub !== null
        ? "persisted"
        : effectiveArchive.ok && effectiveArchive.archiveMode === "hub"
          ? "ephemeral_env"
          : "none";

    return {
      nodeId: this.#storage.nodeId,
      daemonInstanceId: this.#daemonInstanceId,
      configState: this.#configState,
      ...(this.#configError !== undefined
        ? { configError: this.#configError }
        : {}),
      configPath,
      ...(this.#loadedConfigDigest !== null
        ? { configDigest: this.#loadedConfigDigest }
        : {}),
      archiveMode:
        effectiveArchive.ok && effectiveArchive.archiveMode === "hub"
          ? "hub"
          : "local_only",
      ...(effectiveArchive.ok && effectiveArchive.archiveMode === "hub"
        ? { archiveHubUrl: effectiveArchive.archiveHubUrl }
        : {}),
      paused: this.#persistedPaused,
      effectiveSource,
    };
  }

  #resolveArchiveIntentForRequest(input: {
    readonly callerArchiveIntent?: CallerArchiveIntent | undefined;
    readonly allowUnsetCallerForEphemeralEnv?: boolean | undefined;
  }): SessionArchiveIntentResolution {
    const disk = readNodeConfig(this.#stateDirRealpath, {
      expectedNodeId: this.#storage.nodeId,
    });
    const configState: "ok" | "missing" | "corrupt" =
      disk.kind === "corrupt"
        ? "corrupt"
        : disk.kind === "ok"
          ? "ok"
          : this.#configState === "corrupt"
            ? "corrupt"
            : "missing";
    const configError =
      disk.kind === "corrupt" ? disk.error : this.#configError;
    const hasPendingConfigChanges =
      disk.kind === "ok"
        ? disk.digest !== this.#loadedConfigDigest
        : disk.kind === "missing"
          ? this.#loadedConfigDigest !== null
          : false;

    const envArchive = resolveArchiveConfig(this.#daemonEnv);
    let effectiveSource: "none" | "persisted" | "ephemeral_env" = "none";
    let effectiveHubUrl: string | undefined;
    let effectiveTokenFingerprint: string | undefined;
    let daemonArchiveError: string | undefined;
    let daemonArchiveErrorCode:
      | "INVALID_HUB_URL"
      | "INVALID_HUB_INGEST_TOKEN"
      | "INCOMPLETE_HUB_ENV_PAIR"
      | "NODE_CONFIG_CORRUPT"
      | undefined;

    if (this.#persistedPaused) {
      effectiveSource = "none";
    } else if (this.#persistedHub !== null) {
      effectiveSource = "persisted";
      effectiveHubUrl = this.#persistedHub.url;
      if (this.#persistedHub.ingestToken.length > 0) {
        effectiveTokenFingerprint = fingerprintToken(
          this.#persistedHub.ingestToken,
        );
      }
    } else if (!this.#ephemeralDefaultSuppressed) {
      if (!envArchive.ok) {
        daemonArchiveError = envArchive.message;
        daemonArchiveErrorCode = envArchive.code;
      } else if (envArchive.archiveMode === "hub") {
        effectiveSource = "ephemeral_env";
        effectiveHubUrl = envArchive.archiveHubUrl;
        const ephToken = this.#ephemeralHubTokens.get(effectiveHubUrl);
        if (ephToken !== undefined && ephToken.length > 0) {
          effectiveTokenFingerprint = fingerprintToken(ephToken);
        }
      }
    }

    return resolveSessionArchiveIntent({
      ...(input.callerArchiveIntent !== undefined
        ? { callerArchiveIntent: input.callerArchiveIntent }
        : {}),
      ...(input.allowUnsetCallerForEphemeralEnv !== undefined
        ? {
            allowUnsetCallerForEphemeralEnv:
              input.allowUnsetCallerForEphemeralEnv,
          }
        : {}),
      daemon: {
        configState,
        ...(configError !== undefined ? { configError } : {}),
        hasPendingConfigChanges,
        effectiveSource,
        ...(effectiveHubUrl !== undefined ? { effectiveHubUrl } : {}),
        ...(effectiveTokenFingerprint !== undefined
          ? { effectiveTokenFingerprint }
          : {}),
        ...(daemonArchiveError !== undefined ? { daemonArchiveError } : {}),
        ...(daemonArchiveErrorCode !== undefined
          ? { daemonArchiveErrorCode }
          : {}),
      },
    });
  }

  /**
   * Resolves the authoritative reporting destination for a local ticket write
   * against the running daemon without exposing tokens. Verified managed callers
   * whose `STAR_HUB_*` environment was stripped inherit the daemon's active
   * ephemeral environment Hub rather than triggering a caller-mismatch conflict.
   */
  resolveArchiveIntent(input: {
    readonly callerArchiveIntent?: CallerArchiveIntent | undefined;
    readonly headers?: Headers | undefined;
  }): SessionArchiveIntentResolution {
    const caller = input.callerArchiveIntent;
    const callerHasEnv =
      caller?.hubUrlPresent === true || caller?.ingestTokenPresent === true;
    const isVerifiedManagedCaller =
      !callerHasEnv &&
      input.headers !== undefined &&
      this.resolveManagedWriteOrigin(input.headers).resolved;
    const resolution = this.#resolveArchiveIntentForRequest({
      callerArchiveIntent: caller,
      allowUnsetCallerForEphemeralEnv: isVerifiedManagedCaller,
    });
    if (
      !resolution.ok &&
      resolution.code === "INCOMPLETE_HUB_ENV_PAIR" &&
      caller?.hubUrlPresent === true &&
      caller.hubUrl !== undefined &&
      caller.hubUrl !== "<invalid>" &&
      !caller.ingestTokenPresent
    ) {
      // Match offline ticket resolution: a valid caller URL differing from an
      // active or paused node reporting destination is a destination conflict
      // even when the caller omitted STAR_HUB_INGEST_TOKEN.
      const normalizedCaller = normalizeHubUrl(caller.hubUrl);
      if (normalizedCaller.ok) {
        const disk = readNodeConfig(this.#stateDirRealpath, {
          expectedNodeId: this.#storage.nodeId,
        });
        const hasPendingConfigChanges =
          disk.kind === "ok"
            ? disk.digest !== this.#loadedConfigDigest
            : disk.kind === "missing"
              ? this.#loadedConfigDigest !== null
              : false;
        if (disk.kind !== "corrupt" && !hasPendingConfigChanges) {
          if (this.#persistedPaused) {
            return {
              ok: true,
              archiveMode: "local_only",
              archiveNotice: {
                code: "ARCHIVE_DESTINATION_CONFLICT",
                queued: false,
                callerHubUrl: normalizedCaller.hubUrl,
                message: `Archive destination conflict: caller STAR_HUB_INGEST_URL (${normalizedCaller.hubUrl}) conflicts with paused node reporting configuration. Continuing in local-only mode; this ticket operation was not queued and will not be backfilled when configuration later matches.`,
              },
            };
          }
          const envArchive = resolveArchiveConfig(this.#daemonEnv);
          const effectiveHubUrl =
            this.#persistedHub?.url ??
            (!this.#ephemeralDefaultSuppressed &&
            envArchive.ok &&
            envArchive.archiveMode === "hub"
              ? envArchive.archiveHubUrl
              : undefined);
          if (
            effectiveHubUrl !== undefined &&
            normalizedCaller.hubUrl !== effectiveHubUrl
          ) {
            return {
              ok: true,
              archiveMode: "local_only",
              archiveNotice: {
                code: "ARCHIVE_DESTINATION_CONFLICT",
                queued: false,
                callerHubUrl: normalizedCaller.hubUrl,
                nodeHubUrl: effectiveHubUrl,
                message: `Archive destination conflict: caller STAR_HUB_INGEST_URL (${normalizedCaller.hubUrl}) conflicts with node reporting Hub (${effectiveHubUrl}). Continuing in local-only mode; this ticket operation was not queued and will not be backfilled when configuration later matches.`,
              },
            };
          }
        }
      }
    }
    return resolution;
  }

  /**
   * Returns unfinished archival work grouped by original Hub URL, combining
   * persisted SQLite rows, in-memory deferred items, and in-flight hub session creations.
   */
  getHubWorkSummaries(): readonly HubWorkSummary[] {
    const byHub = new Map<
      string,
      {
        pendingOutboxCount: number;
        openSessionIds: Set<string>;
        pendingWorktreeSessionIds: Set<string>;
      }
    >();
    const ensureHub = (hubUrl: string) => {
      let entry = byHub.get(hubUrl);
      if (entry === undefined) {
        entry = {
          pendingOutboxCount: 0,
          openSessionIds: new Set(),
          pendingWorktreeSessionIds: new Set(),
        };
        byHub.set(hubUrl, entry);
      }
      return entry;
    };

    for (const summary of this.#storage.getHubWorkSummaries()) {
      const entry = ensureHub(summary.hubUrl);
      entry.pendingOutboxCount += summary.pendingOutboxCount;
      for (const sid of summary.openSessionIds) {
        entry.openSessionIds.add(sid);
      }
      for (const sid of summary.pendingWorktreeSessionIds) {
        entry.pendingWorktreeSessionIds.add(sid);
      }
    }

    for (const [sessionId, hubUrl] of this.#creatingSessionHubUrls) {
      ensureHub(hubUrl).openSessionIds.add(sessionId);
    }

    const result: HubWorkSummary[] = [];
    for (const [hubUrl, entry] of [...byHub.entries()].toSorted(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const openSessionIds = [...entry.openSessionIds].toSorted();
      const pendingWorktreeSessionIds = [
        ...entry.pendingWorktreeSessionIds,
      ].toSorted();
      if (
        entry.pendingOutboxCount > 0 ||
        openSessionIds.length > 0 ||
        pendingWorktreeSessionIds.length > 0
      ) {
        result.push({
          hubUrl,
          pendingOutboxCount: entry.pendingOutboxCount,
          openSessionIds,
          pendingWorktreeSessionIds,
        });
      }
    }
    return result;
  }

  /**
   * Validates and hot-reloads `${stateDirRealpath}/config.json` into memory
   * without restarting the daemon or interrupting running sessions/turns.
   * On corrupt/missing disk configuration or blocked Hub switch, preserves
   * existing in-memory settings and leaves disk untouched.
   */
  applyPersistedConfig(request?: ConfigApplyRequest):
    | { readonly ok: true; readonly body: ConfigApplyResponse }
    | {
        readonly ok: false;
        readonly error: {
          readonly status: 409 | 503;
          readonly body: {
            readonly code:
              | "NODE_CONFIG_CORRUPT"
              | "NODE_CONFIG_MISSING"
              | "HUB_SWITCH_BLOCKED"
              | "DAEMON_SHUTTING_DOWN";
            readonly message: string;
            readonly lockedHubUrl?: string;
            readonly requestedHubUrl?: string;
            readonly pendingOutboxCount?: number;
            readonly openSessionIds?: readonly string[];
            readonly pendingWorktreeSessionIds?: readonly string[];
          };
        };
      } {
    if (this.#shuttingDown) {
      return { ok: false, error: this.#shuttingDownError() };
    }
    const diskConfig = readNodeConfig(this.#stateDirRealpath, {
      expectedNodeId: this.#storage.nodeId,
    });
    if (diskConfig.kind === "corrupt") {
      return {
        ok: false,
        error: {
          status: 409,
          body: {
            code: "NODE_CONFIG_CORRUPT",
            message: diskConfig.error,
          },
        },
      };
    }
    if (diskConfig.kind === "missing") {
      return {
        ok: false,
        error: {
          status: 409,
          body: {
            code: "NODE_CONFIG_MISSING",
            message: `Node configuration file does not exist at '${diskConfig.configPath}'; run \`star setup\` first.`,
          },
        },
      };
    }

    const persistedConfig = diskConfig.config;
    const previousHub = this.#persistedHub;
    const previousPaused = this.#persistedPaused;
    const workSummaries = this.getHubWorkSummaries();
    const nextHubCandidate =
      persistedConfig.hub !== null
        ? {
            url: persistedConfig.hub.url,
            ingestToken: persistedConfig.hub.ingestToken,
          }
        : null;

    if (nextHubCandidate !== null) {
      const blocker = findHubSwitchBlocker(
        workSummaries,
        nextHubCandidate.url,
        previousHub?.url,
      );
      if (blocker !== undefined) {
        return {
          ok: false,
          error: {
            status: 409,
            body: {
              code: "HUB_SWITCH_BLOCKED",
              message: formatHubSwitchBlockedMessage(
                blocker,
                nextHubCandidate.url,
              ),
              ...(buildHubSwitchBlockedDetails(
                blocker,
                nextHubCandidate.url,
              ) as {
                readonly lockedHubUrl: string;
                readonly requestedHubUrl: string;
                readonly pendingOutboxCount: number;
                readonly openSessionIds: readonly string[];
                readonly pendingWorktreeSessionIds: readonly string[];
              }),
            },
          },
        };
      }
    }

    // Retain the previous in-memory Hub lock while paused if unfinished work
    // still exists for that Hub and disk config cleared `hub` (e.g. corrupt recovery or race).
    const nextHub =
      persistedConfig.paused &&
      nextHubCandidate === null &&
      previousHub !== null &&
      workSummaries.some(
        (summary) =>
          summary.hubUrl === previousHub.url && hasPendingHubWork(summary),
      )
        ? previousHub
        : nextHubCandidate;

    const wasConfigCorrupt = this.#configState === "corrupt";
    this.#configState = "ok";
    this.#configError = undefined;
    this.#loadedConfigDigest = diskConfig.digest;
    this.#persistedHub = nextHub;
    this.#persistedPaused = persistedConfig.paused;

    if (persistedConfig.paused) {
      this.#ephemeralDefaultSuppressed = true;
    } else if (nextHub !== null) {
      this.#ephemeralDefaultSuppressed = false;
    } else if (request?.clearEphemeralDefault === true) {
      this.#ephemeralDefaultSuppressed = true;
    } else {
      this.#ephemeralDefaultSuppressed = false;
      this.#loadStartupEphemeralTokenFromEnv();
    }

    const effectiveArchive = this.getArchiveConfig();
    this.#reconcileStaleMissingTokenStates(effectiveArchive);

    if (this.#persistedPaused) {
      this.#syncer.pause();
    } else {
      if (wasConfigCorrupt) {
        this.#syncer.start();
      }
      const authOrTargetChanged =
        previousPaused ||
        previousHub?.url !== nextHub?.url ||
        previousHub?.ingestToken !== nextHub?.ingestToken;
      if (authOrTargetChanged || nextHub !== null) {
        this.#syncer.notifyAuthUpdated();
      }
      this.#syncer.kick({
        telemetryDirty:
          effectiveArchive.ok && effectiveArchive.archiveMode === "hub",
      });
    }

    const effectiveSource: "persisted" | "ephemeral_env" | "none" =
      !this.#persistedPaused && this.#persistedHub !== null
        ? "persisted"
        : effectiveArchive.ok && effectiveArchive.archiveMode === "hub"
          ? "ephemeral_env"
          : "none";

    const pauseSummary = this.#persistedPaused
      ? selectHubPauseSummary(workSummaries, this.#persistedHub?.url)
      : undefined;

    return {
      ok: true,
      body: {
        applied: true,
        nodeId: this.#storage.nodeId,
        daemonInstanceId: this.#daemonInstanceId,
        pid: process.pid,
        configPath: diskConfig.configPath,
        configDigest: diskConfig.digest,
        archiveMode:
          effectiveArchive.ok && effectiveArchive.archiveMode === "hub"
            ? "hub"
            : "local_only",
        ...(effectiveArchive.ok && effectiveArchive.archiveMode === "hub"
          ? { archiveHubUrl: effectiveArchive.archiveHubUrl }
          : {}),
        effectiveSource,
        paused: this.#persistedPaused,
        ...(pauseSummary !== undefined
          ? {
              ...(pauseSummary.retainedHubUrl !== undefined
                ? { retainedHubUrl: pauseSummary.retainedHubUrl }
                : {}),
              pendingOutboxCount: pauseSummary.pendingOutboxCount,
              activeArchivedSessionIds: [
                ...pauseSummary.activeArchivedSessionIds,
              ],
              retainedArchivedWorktreeSessionIds: [
                ...pauseSummary.retainedArchivedWorktreeSessionIds,
              ],
            }
          : {}),
      },
    };
  }

  #collectManagedProcessTargets(): readonly ManagedProcessTarget[] {
    const targets: ManagedProcessTarget[] = [];
    for (const adapter of this.#adapters.values()) {
      const adapterTargets = adapter.getManagedProcessTargets?.();
      if (adapterTargets !== undefined) {
        targets.push(...adapterTargets);
        continue;
      }
      const stats = adapter.getWorkerPoolStats?.();
      if (stats !== undefined) {
        for (const proc of stats.managedProcesses) {
          targets.push({ pid: proc.pid });
        }
      }
    }
    return targets;
  }

  #evaluateStopSafety(): DaemonStopSafetyDecision {
    return evaluateDaemonStopSafety({
      turns: this.#storage.listTurnsPendingStartupReconciliation(),
      currentDaemonInstanceId: this.#daemonInstanceId,
      activeInMemoryTurnIds: new Set(this.#inflightTurnPromiseByTurnId.keys()),
      processEnv: {
        managedProcesses: this.#collectManagedProcessTargets(),
      },
    });
  }

  /**
   * Atomically verifies stop safety (after re-verifying unknown turns) and marks
   * the daemon shutting down in the same synchronous turn when allowed so no
   * concurrently arriving dispatch can be accepted after stop approval.
   */
  async requestControlledStop(): Promise<DaemonStopOutcome> {
    const run = async (): Promise<DaemonStopOutcome> => {
      if (this.#shuttingDown) {
        if (this.#acceptedStopResponse !== undefined) {
          return {
            ok: true,
            status: 200,
            body: this.#acceptedStopResponse,
          };
        }
        return { ok: false, error: this.#shuttingDownError() };
      }

      await this.reverifyUnknownTurns();

      if (this.#shuttingDown) {
        if (this.#acceptedStopResponse !== undefined) {
          return {
            ok: true,
            status: 200,
            body: this.#acceptedStopResponse,
          };
        }
        return { ok: false, error: this.#shuttingDownError() };
      }

      const decision = this.#evaluateStopSafety();
      if (!decision.allowed) {
        const countLabel = String(decision.blockingTurns.length);
        const message =
          decision.errorCode === "DAEMON_STOP_BLOCKED_ACTIVE_TURNS"
            ? `Cannot stop daemon while ${countLabel} active or pending turn(s) remain under the current daemon.`
            : `Cannot stop daemon while ${countLabel} legacy unknown turn(s) have unclear or potentially overlapping process groups.`;
        return {
          ok: false,
          error: {
            status: 409,
            body: {
              code: decision.errorCode,
              message,
              blockingTurns: [...decision.blockingTurns],
              ...(decision.ignoredLegacyUnknownTurnIds.length > 0
                ? {
                    ignoredLegacyUnknownTurnIds: [
                      ...decision.ignoredLegacyUnknownTurnIds,
                    ],
                    ignoredLegacyUnknownTurns: [
                      ...decision.ignoredLegacyUnknownTurns,
                    ],
                  }
                : {}),
            },
          },
        };
      }

      this.markShuttingDown();
      const body: DaemonStopHttpResponse = {
        stopping: true,
        pid: process.pid,
        daemonInstanceId: this.#daemonInstanceId,
        nodeId: this.#storage.nodeId,
        ignoredLegacyUnknownTurnIds: [...decision.ignoredLegacyUnknownTurnIds],
        ignoredLegacyUnknownTurns: [...decision.ignoredLegacyUnknownTurns],
      };
      this.#acceptedStopResponse = body;
      return {
        ok: true,
        status: 200,
        body,
      };
    };

    const next = this.#stopEvaluationChain.then(run, run);
    this.#stopEvaluationChain = next.then(
      () => undefined,
      () => undefined,
    );
    return await next;
  }

  /**
   * Requests an asynchronous outbox flush without exposing or modifying any
   * session or Hub configuration state.
   */
  wakeOutboxSyncer(): void {
    if (
      this.#shuttingDown ||
      this.#configState !== "ok" ||
      this.#persistedPaused
    ) {
      return;
    }
    const archive = this.getArchiveConfig();
    if (archive.ok && archive.archiveMode === "hub") {
      this.#syncer.kick({ telemetryDirty: true });
    }
  }

  /**
   * Passively returns daemon identity, effective configuration summary, and
   * active/unknown runtime counts without probing harnesses or mutating state.
   */
  getDaemonStatus(): DaemonStatusResult {
    const counts = this.#storage.getDaemonRuntimeCounts();
    const safety = this.#evaluateStopSafety();
    let managedWorkersCount = 0;
    for (const adapter of this.#adapters.values()) {
      const stats = adapter.getWorkerPoolStats?.();
      if (stats !== undefined) {
        managedWorkersCount += stats.managedProcesses.length;
      }
    }
    const baseSummary = summarizeDaemonConfig({
      stateDirRealpath: this.#stateDirRealpath,
      env: this.#daemonEnv,
      expectedNodeId: this.#storage.nodeId,
      loadedDigest: this.#loadedConfigDigest,
    });
    const effectiveArchive = this.getArchiveConfig();
    const effectiveSource: "persisted" | "ephemeral_env" | "none" =
      !this.#persistedPaused && this.#persistedHub !== null
        ? "persisted"
        : effectiveArchive.ok && effectiveArchive.archiveMode === "hub"
          ? "ephemeral_env"
          : "none";

    const {
      archiveHubUrl: _ignoredBaseHubUrl,
      archiveConfigError: _ignoredBaseConfigError,
      paused: _ignoredBasePaused,
      ...baseSummaryWithoutArchive
    } = baseSummary;

    return {
      status: "running",
      running: true,
      protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
      pid: process.pid,
      daemonInstanceId: this.#daemonInstanceId,
      nodeId: this.#storage.nodeId,
      shuttingDown: this.#shuttingDown,
      stateDir: this.#stateDir,
      stateDirRealpath: this.#stateDirRealpath,
      stateDirRealpathHash: this.#stateDirRealpathHash,
      worktreesDir: this.#worktreesDir,
      ipcEndpoint: this.#ipcEndpoint,
      ownerSocketPath: this.#ownerSocketPath,
      config: {
        ...baseSummaryWithoutArchive,
        ...(this.#configState === "corrupt"
          ? {
              configState: "corrupt" as const,
              ...(this.#configError !== undefined
                ? { configError: this.#configError }
                : {}),
            }
          : {}),
        archiveMode:
          effectiveArchive.ok && effectiveArchive.archiveMode === "hub"
            ? "hub"
            : "local_only",
        ...(effectiveArchive.ok && effectiveArchive.archiveMode === "hub"
          ? { archiveHubUrl: effectiveArchive.archiveHubUrl }
          : {}),
        paused: this.#persistedPaused,
        ...(!effectiveArchive.ok
          ? { archiveConfigError: effectiveArchive.message }
          : {}),
        effectiveSource,
      },
      runtime: {
        startedAt: this.#startedAt,
        openSessionsCount: counts.openSessionsCount,
        activeTurnsCount: counts.activeTurnsCount,
        unknownTurnsCount: counts.unknownTurnsCount,
        activeLogSubscribers: this.activeLogSubscribersCount,
        managedWorkersCount,
        stopBlockers: [...safety.blockingTurns],
      },
    };
  }

  /**
   * Resolves the ingest credential for a destination Hub URL (`persisted` first
   * when configured, falling back to in-memory `ephemeral` env tokens).
   */
  resolveHubAuth(hubUrl: string): ResolvedHubAuth {
    if (this.#configState === "corrupt") {
      return { token: null, source: "none" };
    }
    const normalized = normalizeHubUrl(hubUrl);
    const key = normalized.ok ? normalized.hubUrl : hubUrl.trim();
    const injected = this.#resolvePersistedHubAuth?.(key);
    if (
      injected !== undefined &&
      injected.token !== null &&
      injected.token.trim().length > 0
    ) {
      return { token: injected.token.trim(), source: injected.source };
    }
    const persisted =
      this.#persistedHub !== null && this.#persistedHub.url === key
        ? this.#persistedHub.ingestToken
        : undefined;
    if (persisted !== undefined && persisted.trim().length > 0) {
      return { token: persisted.trim(), source: "persisted" };
    }
    const ephemeral = this.#ephemeralHubTokens.get(key);
    if (ephemeral !== undefined && ephemeral.length > 0) {
      return { token: ephemeral, source: "ephemeral" };
    }
    return { token: null, source: "none" };
  }

  /** Registers or updates an in-memory ephemeral ingest token for a Hub URL. */
  setEphemeralHubToken(hubUrl: string, token: string): void {
    const normalized = normalizeHubUrl(hubUrl);
    if (!normalized.ok) {
      throw new Error(normalized.message);
    }
    if (token.length === 0) {
      this.#ephemeralHubTokens.delete(normalized.hubUrl);
    } else {
      const validated = validateIngestToken(token);
      if (!validated.ok) {
        throw new Error(validated.message);
      }
      this.#ephemeralHubTokens.set(normalized.hubUrl, validated.token);
    }
    if (!this.#shuttingDown && this.#configState === "ok") {
      this.#syncer.notifyAuthUpdated();
    }
  }

  get activeLogSubscribersCount(): number {
    let count = 0;
    for (const wakeups of this.#milestoneWakeups.values()) {
      count += wakeups.size;
    }
    return count;
  }

  #recordTrace(phase: string, detail?: string): void {
    if (!this.#tracingEnabled) {
      return;
    }
    this.#traceEvents.push({
      at: new Date().toISOString(),
      phase,
      ...(detail !== undefined ? { detail } : {}),
    });
    if (this.#traceEvents.length > 500) {
      this.#traceEvents.shift();
    }
  }

  #notifySessionMilestones(sessionId: string): void {
    const wakeups = this.#milestoneWakeups.get(sessionId);
    if (wakeups !== undefined) {
      for (const wake of wakeups) {
        wake();
      }
    }
  }

  #notifyTurnWaiters(turnId: string): void {
    const waiters = this.#turnWaiters.get(turnId);
    if (waiters !== undefined) {
      for (const waiter of Array.from(waiters)) {
        waiter.check();
      }
    }
  }

  #forceFinishTurnWaiters(): void {
    const waitersToFinish = new Set<TurnWaiter>();
    for (const waiters of this.#turnWaiters.values()) {
      for (const waiter of waiters) {
        waitersToFinish.add(waiter);
      }
    }
    for (const waiter of waitersToFinish) {
      waiter.forceFinish();
    }
  }

  #markTurnUncertainSafely(options: {
    readonly turnId: string;
    readonly unknownReason: TurnUnknownReason;
    readonly unknownDetail: string;
    readonly observedAt?: string | undefined;
    readonly notifyWaiters?: boolean | undefined;
  }): void {
    try {
      const marked = this.#storage.markTurnDispatchUncertain({
        turnId: options.turnId,
        unknownReason: options.unknownReason,
        unknownDetail: options.unknownDetail,
        ...(options.observedAt !== undefined
          ? { observedAt: options.observedAt }
          : {}),
      });
      if (marked?.changed && marked.milestone !== undefined) {
        this.#notifySessionMilestones(marked.session.sessionId);
      }
      if (options.notifyWaiters === true) {
        this.#notifyTurnWaiters(options.turnId);
      }
    } catch (error) {
      if (!isDiskFullError(error)) {
        throw error;
      }
    }
  }

  #readCachedDirectoryCatalog(resolvedCwd: string): RawCatalog | undefined {
    const dirCache = this.#cachedCatalogByCwd.get(resolvedCwd);
    if (dirCache === undefined || !dirCache.hasFullSnapshot) {
      return undefined;
    }
    const harnesses: HarnessHealth[] = [];
    const models: CatalogModel[] = [];
    for (const cached of dirCache.entries.values()) {
      harnesses.push(cached.outcome.health);
      models.push(...cached.outcome.models);
    }
    return {
      nodeId: this.#storage.nodeId,
      observedAt: dirCache.observedAt,
      observedCwd: resolvedCwd,
      harnesses,
      models,
    };
  }

  async #probeModelsForResolvedCwd(options: {
    readonly resolvedCwd: string;
    readonly refresh: boolean;
    readonly harness?: string | undefined;
    readonly signal?: AbortSignal;
  }): Promise<RawCatalog> {
    throwIfAborted(options.signal);
    const start = performance.now();
    const isFullProbe = options.harness === undefined;
    const harnessNames: string[] =
      options.harness !== undefined
        ? [options.harness]
        : [...knownHarnessValues];
    if (options.harness === undefined) {
      for (const extra of this.#adapters.keys()) {
        if (!harnessNames.includes(extra)) {
          harnessNames.push(extra);
        }
      }
    }

    const existingDirCache = this.#cachedCatalogByCwd.get(options.resolvedCwd);
    // Stage probed updates separately so scoped queries merge cleanly into
    // existing directory snapshots without clobbering sibling harnesses or
    // promoting a partial cache into a full snapshot.
    const updatedEntries = new Map<
      string,
      | {
          readonly outcome: HarnessProbeOutcome;
          readonly revision: number;
          readonly monitored: boolean;
        }
      | undefined
    >();

    let anyReprobed = false;
    const outcomes = await Promise.all(
      harnessNames.map(async (harness) => {
        throwIfAborted(options.signal);
        const adapter = this.#adapters.get(harness);
        const monitored = adapter?.isCatalogMonitored?.() ?? true;
        const rev = adapter?.getCatalogRevision?.() ?? 0;
        const cached = existingDirCache?.entries.get(harness);
        if (
          !options.refresh &&
          monitored &&
          cached !== undefined &&
          cached.monitored &&
          cached.revision === rev
        ) {
          return cached.outcome;
        }
        const outcome = await probeSingleHarness({
          harness,
          cwd: options.resolvedCwd,
          refresh: options.refresh,
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          daemonEnv: this.#daemonEnv,
          adapters: this.#adapters,
        });
        throwIfAborted(options.signal);
        if (outcome === undefined) {
          if (isFullProbe) {
            updatedEntries.set(harness, undefined);
            return undefined;
          }
          return {
            health: {
              harness,
              status: "not_found",
              message: `Unknown harness '${harness}'; no adapter is registered.`,
              observedAt: new Date().toISOString(),
            },
            models: [],
          } satisfies HarnessProbeOutcome;
        }
        anyReprobed = true;
        const postMonitored = adapter?.isCatalogMonitored?.() ?? true;
        // Retain the latest probed outcome for background Hub telemetry even
        // when the adapter released its ephemeral lease, while marking
        // `monitored` so subsequent getModelsChecked() calls still re-probe live.
        updatedEntries.set(harness, {
          outcome,
          revision: adapter?.getCatalogRevision?.() ?? 0,
          monitored: postMonitored,
        });

        return outcome;
      }),
    );
    throwIfAborted(options.signal);

    const latestCache = this.#cachedCatalogByCwd.get(options.resolvedCwd);
    const observedAt =
      anyReprobed || latestCache === undefined
        ? new Date().toISOString()
        : latestCache.observedAt;

    if (
      latestCache === undefined
        ? updatedEntries.size > 0 || isFullProbe
        : anyReprobed || (isFullProbe && !latestCache.hasFullSnapshot)
    ) {
      const mergedEntries = new Map(latestCache?.entries);
      for (const [harness, entry] of updatedEntries.entries()) {
        if (entry === undefined) {
          mergedEntries.delete(harness);
        } else {
          mergedEntries.set(harness, entry);
        }
      }
      this.#cachedCatalogByCwd.set(options.resolvedCwd, {
        entries: mergedEntries,
        observedAt,
        hasFullSnapshot: (latestCache?.hasFullSnapshot ?? false) || isFullProbe,
      });
    }

    if (updatedEntries.size > 0) {
      const existingTelemetry = this.#telemetryCatalogByCwd.get(
        options.resolvedCwd,
      );
      if (existingTelemetry !== undefined) {
        const replacedHarnesses = new Set(updatedEntries.keys());
        const refreshedEntries = [...updatedEntries.values()].filter(
          (entry): entry is NonNullable<typeof entry> => entry !== undefined,
        );
        const nextHarnesses = [
          ...existingTelemetry.harnesses.filter(
            (h) => !replacedHarnesses.has(h.harness),
          ),
          ...refreshedEntries.map((entry) => entry.outcome.health),
        ];
        const nextModels = [
          ...existingTelemetry.models.filter(
            (m) => !replacedHarnesses.has(m.harness),
          ),
          ...refreshedEntries.flatMap((entry) => entry.outcome.models),
        ];
        this.#telemetryCatalogByCwd.set(options.resolvedCwd, {
          ...existingTelemetry,
          observedAt,
          harnesses: nextHarnesses,
          models: nextModels,
        });
      }
    }

    const harnesses: HarnessHealth[] = [];
    const models: CatalogModel[] = [];
    for (const outcome of outcomes) {
      if (outcome === undefined) {
        continue;
      }
      harnesses.push(outcome.health);
      models.push(...outcome.models);
    }

    const catalog: RawCatalog = {
      nodeId: this.#storage.nodeId,
      observedAt,
      observedCwd: options.resolvedCwd,
      harnesses,
      models,
    };
    this.#phaseTimingsMs.lastCatalogProbeMs = Number(
      (performance.now() - start).toFixed(2),
    );
    this.#recordTrace(
      "catalog_probe",
      `harnesses=${String(catalog.harnesses.length)}`,
    );
    return catalog;
  }

  async getModelsChecked(options: {
    readonly cwd: string;
    readonly refresh: boolean;
    readonly harness?: string | undefined;
    readonly signal?: AbortSignal;
  }): Promise<
    | { readonly ok: true; readonly data: ModelsResponse }
    | { readonly ok: false; readonly error: CoordinatorHttpError }
  > {
    const existingDir = resolveExistingDirectory(options.cwd);
    if (existingDir === undefined) {
      return {
        ok: false,
        error: {
          status: 422,
          body: {
            code: "INVALID_CWD",
            message: `Working directory does not exist or is not a directory: ${options.cwd}`,
          },
        },
      };
    }
    const resolvedCwd = canonicalizePath(existingDir);
    const catalog = await this.#probeModelsForResolvedCwd({
      resolvedCwd,
      refresh: options.refresh,
      ...(options.harness !== undefined ? { harness: options.harness } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    const archive = this.getArchiveConfig();
    return {
      ok: true,
      data: {
        ...catalog,
        observedCwd: resolvedCwd,
        ...(this.#nodeReportedCwd !== undefined
          ? { nodeReportedCwd: this.#nodeReportedCwd }
          : {}),
        ...(this.#nodeReportedAt !== undefined
          ? { nodeReportedAt: this.#nodeReportedAt }
          : {}),
        archiveMode:
          archive.ok && archive.archiveMode === "hub" ? "hub" : "local_only",
        ...(archive.ok && archive.archiveMode === "hub"
          ? { archiveHubUrl: archive.archiveHubUrl }
          : {}),
        ...(!archive.ok ? { archiveConfigError: archive.message } : {}),
      },
    };
  }

  async getDiagnostics(options?: {
    readonly cwd?: string;
    readonly refreshHarnesses?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<DaemonDiagnostics> {
    const rawCwd = options?.cwd ?? process.cwd();
    const existingDir = resolveExistingDirectory(rawCwd);
    const resolvedCwd =
      existingDir !== undefined ? canonicalizePath(existingDir) : rawCwd;
    const catalog =
      options?.refreshHarnesses === true && existingDir !== undefined
        ? await this.#probeModelsForResolvedCwd({
            resolvedCwd,
            refresh: true,
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
          })
        : (this.#readCachedDirectoryCatalog(resolvedCwd) ?? {
            nodeId: this.#storage.nodeId,
            observedAt: new Date().toISOString(),
            observedCwd: resolvedCwd,
            harnesses: [],
            models: [],
          });
    return this.#buildDiagnostics(catalog);
  }

  async doctorChecked(options: {
    readonly cwd?: string;
    readonly refresh?: boolean;
    readonly callerEnv?: DoctorCallerEnvInput;
    readonly signal?: AbortSignal;
  }): Promise<
    | { readonly ok: true; readonly data: DoctorResponse }
    | { readonly ok: false; readonly error: CoordinatorHttpError }
  > {
    throwIfAborted(options.signal);
    const rawCwd = options.cwd ?? process.cwd();
    const existingDir = resolveExistingDirectory(rawCwd);
    if (existingDir === undefined) {
      return {
        ok: false,
        error: {
          status: 422,
          body: {
            code: "INVALID_CWD",
            message: `Working directory does not exist or is not a directory: ${rawCwd}`,
          },
        },
      };
    }
    const observedCwd = canonicalizePath(existingDir);
    const refresh = options.refresh ?? true;

    let catalog: RawCatalog;
    let snapshotAvailable: boolean;
    let snapshotStatus: DoctorSnapshotStatus;
    let snapshotMessage: string | undefined;
    if (refresh) {
      void this.#refreshQuotaSnapshotsInBackground();
      catalog = await this.#probeModelsForResolvedCwd({
        resolvedCwd: observedCwd,
        refresh: true,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      snapshotAvailable = true;
      snapshotStatus = "live";
    } else {
      const cached = this.#readCachedDirectoryCatalog(observedCwd);
      if (cached !== undefined) {
        catalog = cached;
        snapshotAvailable = true;
        snapshotStatus = "cached";
      } else {
        const hasPartialScopedCache =
          this.#cachedCatalogByCwd.get(observedCwd) !== undefined;
        catalog = {
          nodeId: this.#storage.nodeId,
          observedAt: new Date().toISOString(),
          observedCwd,
          harnesses: [],
          models: [],
        };
        snapshotAvailable = false;
        snapshotStatus = "missing_cold_cache";
        snapshotMessage = hasPartialScopedCache
          ? "Harnesses have not been probed as a full catalog snapshot for this directory yet (only a scoped harness cache exists); run 'star doctor' to probe all harnesses."
          : "Harnesses have not been probed for this directory yet (no cached harness snapshot available); run 'star doctor' to probe harnesses.";
      }
    }

    const diagnostics = this.#buildDiagnostics(catalog);
    if (refresh && existsSync(this.#stateDirRealpath)) {
      try {
        writePersistedDiagnosticsSnapshotAtomic(this.#stateDirRealpath, {
          diagnostics,
          observedCwd,
          observedAt: catalog.observedAt,
          ...(this.#nodeReportedCwd !== undefined
            ? { nodeReportedCwd: this.#nodeReportedCwd }
            : {}),
          ...(this.#nodeReportedAt !== undefined
            ? { nodeReportedAt: this.#nodeReportedAt }
            : {}),
        });
      } catch (error) {
        if (!isDiskFullError(error)) {
          // Best-effort offline cache persist should not break live doctor response.
        }
      }
    }

    const worktreeOwnership = inspectWorktreesDirOwnership({
      worktreesDir: this.#worktreesDir,
      ownership: this.#worktreesOwnership(),
    });
    const diskConfig = readNodeConfig(this.#stateDirRealpath, {
      expectedNodeId: this.#storage.nodeId,
    });
    const identityAnchor = readNodeIdentityAnchor(this.#stateDirRealpath);
    const effective = this.getEffectiveArchiveSnapshot();
    const hasPendingConfigChanges =
      diskConfig.kind === "ok"
        ? diskConfig.digest !== this.#loadedConfigDigest
        : diskConfig.kind === "corrupt"
          ? true
          : this.#loadedConfigDigest !== null;
    const configuredHubUrl = diagnostics.outbox.configuredHubUrl;
    const configuredAuth =
      configuredHubUrl !== undefined
        ? this.resolveHubAuth(configuredHubUrl)
        : undefined;
    const effectiveIngestTokenFingerprint =
      configuredAuth?.token !== null && configuredAuth?.token !== undefined
        ? fingerprintToken(configuredAuth.token)
        : undefined;
    const configResult = buildDoctorConfigReport({
      diskConfig,
      identityAnchor,
      callerEnv: options.callerEnv ?? inspectCallerArchiveEnv(this.#daemonEnv),
      effective: {
        source: effective.effectiveSource,
        archiveMode: effective.archiveMode,
        ...(effective.archiveHubUrl !== undefined
          ? { archiveHubUrl: effective.archiveHubUrl }
          : {}),
        paused: effective.paused,
        digest: this.#loadedConfigDigest,
      },
      effectiveNodeId: this.#storage.nodeId,
      ...(effectiveIngestTokenFingerprint !== undefined
        ? { effectiveIngestTokenFingerprint }
        : {}),
      hasPendingConfigChanges,
    });

    const totalCount = catalog.harnesses.length;
    const readyCount = catalog.harnesses.filter(
      (item) => item.status === "ready",
    ).length;
    const unavailableCount = totalCount - readyCount;
    const allReady =
      snapshotAvailable && totalCount > 0 && readyCount === totalCount;
    const anyReady = snapshotAvailable && readyCount > 0;
    const archiveConfig = this.getArchiveConfig();
    const hasBlockingError =
      diagnostics.storage.capacityBlocked ||
      worktreeOwnership.status === "conflict" ||
      this.#configState === "corrupt" ||
      diskConfig.kind === "corrupt" ||
      identityAnchor.kind === "corrupt" ||
      !archiveConfig.ok ||
      (snapshotAvailable && readyCount === 0);
    const canDispatch =
      anyReady &&
      !diagnostics.storage.capacityBlocked &&
      worktreeOwnership.status !== "conflict" &&
      this.#configState !== "corrupt" &&
      diskConfig.kind !== "corrupt" &&
      identityAnchor.kind !== "corrupt" &&
      archiveConfig.ok;
    const harnessesSummary: DoctorHarnessesSummary = {
      probeTriggered: refresh,
      snapshotAvailable,
      totalCount,
      readyCount,
      unavailableCount,
      allReady,
      anyReady,
      canDispatch,
      harnesses: [...catalog.harnesses],
    };

    const dbPath = path.join(this.#stateDirRealpath, "star.sqlite");
    const storageCheck: DoctorStorageSummary = {
      dbPath,
      dbExists: existsSync(dbPath),
      dbBytes: diagnostics.storage.dbBytes,
      blobBytes: diagnostics.storage.blobBytes,
      ...(diagnostics.storage.availableDiskBytes !== undefined
        ? { availableDiskBytes: diagnostics.storage.availableDiskBytes }
        : {}),
      capacityBlocked: diagnostics.storage.capacityBlocked,
      worktreesDir: this.#worktreesDir,
      worktreeOwnershipStatus: worktreeOwnership.status,
      ...(worktreeOwnership.status === "conflict"
        ? { worktreeOwnershipError: worktreeOwnership.message }
        : {}),
      configPermissionsTooBroad: configResult.configPermissionsTooBroad,
      ...(configResult.configPermissionsMode !== undefined
        ? { configPermissionsMode: configResult.configPermissionsMode }
        : {}),
      identityPermissionsTooBroad: configResult.identityPermissionsTooBroad,
      ...(configResult.identityPermissionsMode !== undefined
        ? { identityPermissionsMode: configResult.identityPermissionsMode }
        : {}),
      warnings: configResult.warnings,
    };

    const overallStatus: DoctorOverallStatus = hasBlockingError
      ? "unhealthy"
      : !snapshotAvailable
        ? "unknown"
        : unavailableCount > 0 ||
            configResult.warnings.length > 0 ||
            hasPendingConfigChanges ||
            configResult.configReport.callerEnv.differsFromEffective
          ? "degraded"
          : "ready";
    const ok = overallStatus === "ready" || overallStatus === "degraded";

    return {
      ok: true,
      data: {
        ok,
        overallStatus,
        daemonRunning: true,
        snapshotAvailable,
        snapshotStatus,
        ...(snapshotMessage !== undefined ? { snapshotMessage } : {}),
        observedCwd,
        observedAt: catalog.observedAt,
        ...(this.#nodeReportedCwd !== undefined
          ? { nodeReportedCwd: this.#nodeReportedCwd }
          : {}),
        ...(this.#nodeReportedAt !== undefined
          ? { nodeReportedAt: this.#nodeReportedAt }
          : {}),
        node: {
          nodeId: this.#storage.nodeId,
          daemonRunning: true,
          pid: process.pid,
          daemonInstanceId: this.#daemonInstanceId,
          startedAt: this.#startedAt,
          shuttingDown: this.#shuttingDown,
          stateDirRealpath: this.#stateDirRealpath,
          worktreesDir: this.#worktreesDir,
        },
        harnessesSummary,
        storageCheck,
        configReport: configResult.configReport,
        archiveSummary: {
          ...(configuredHubUrl !== undefined
            ? { hubUrl: configuredHubUrl }
            : diagnostics.outbox.sync !== undefined
              ? { hubUrl: diagnostics.outbox.sync.hubUrl }
              : {}),
          paused: this.#persistedPaused,
          ...(diagnostics.outbox.sync !== undefined
            ? { sync: diagnostics.outbox.sync }
            : {}),
          scopeNote:
            "sync reflects single-hub pending archive queue delivery and node heartbeat contact; turn outcomes are scoped per turn.",
        },
        diagnostics,
      },
    };
  }

  async getQuota(options: {
    readonly refresh: boolean;
    readonly harness?: string;
    readonly signal?: AbortSignal;
  }): Promise<QuotaResponse> {
    throwIfAborted(options.signal);
    if (options.refresh) {
      await this.#probeAndStoreAllQuotas({
        refresh: true,
        ...(options.harness !== undefined ? { harness: options.harness } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
    }
    const knownHarnesses = [
      ...new Set([...knownHarnessValues, ...this.#adapters.keys()]),
    ];
    return {
      nodeId: this.#storage.nodeId,
      observedAt: new Date().toISOString(),
      refreshed: options.refresh,
      snapshots: [
        ...this.#storage.getLatestQuotaSnapshots(
          options.harness !== undefined
            ? { harness: options.harness }
            : undefined,
        ),
      ],
      harnessStates: [
        ...this.#storage.listHarnessQuotaStates({
          ...(options.harness !== undefined
            ? { harness: options.harness }
            : {}),
          knownHarnesses,
        }),
      ],
    };
  }

  async #trackAsyncOperation<T>(
    tracker: Set<Promise<void>>,
    fn: () => Promise<T>,
  ): Promise<T> {
    const run = fn();
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    tracker.add(settled);
    try {
      return await run;
    } finally {
      tracker.delete(settled);
    }
  }

  async #trackMutation<T>(fn: () => Promise<T>): Promise<T> {
    return await this.#trackAsyncOperation(this.#inFlightMutations, fn);
  }

  async #trackStorageOp<T>(fn: () => Promise<T>): Promise<T> {
    return await this.#trackAsyncOperation(this.#inFlightStorageOps, fn);
  }

  async #withKeyedLock<T>(
    locks: Map<string, Promise<void>>,
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    locks.set(key, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(key) === chained) {
        locks.delete(key);
      }
    }
  }

  async #withSessionLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.#withKeyedLock(this.#sessionLocks, sessionId, fn);
  }

  async #withRequestIdLock<T>(
    requestId: string | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (requestId === undefined) {
      return fn();
    }
    return this.#withKeyedLock(this.#requestIdLocks, requestId, fn);
  }
  async #withWorktreePathLock<T>(
    worktreePath: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const lockKey = canonicalizePath(worktreePath);
    const previous = this.#worktreePathLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.#worktreePathLocks.set(lockKey, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.#worktreePathLocks.get(lockKey) === chained) {
        this.#worktreePathLocks.delete(lockKey);
      }
    }
  }

  #getInFlightWorktreeRefCount(worktreePath: string): number {
    return this.#inFlightWorktreeRefs.get(canonicalizePath(worktreePath)) ?? 0;
  }

  #acquireInFlightWorktreeRef(worktreePath: string): () => void {
    const lockKey = canonicalizePath(worktreePath);
    this.#inFlightWorktreeRefs.set(
      lockKey,
      (this.#inFlightWorktreeRefs.get(lockKey) ?? 0) + 1,
    );
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = (this.#inFlightWorktreeRefs.get(lockKey) ?? 1) - 1;
      if (next <= 0) {
        this.#inFlightWorktreeRefs.delete(lockKey);
      } else {
        this.#inFlightWorktreeRefs.set(lockKey, next);
      }
    };
  }

  async #acquireInheritedWorktreeAndCheckCapacity(options: {
    readonly workspace: WorkspaceMode;
    readonly requestedCwd: string;
    readonly effectiveCwd: string;
    readonly harness: string;
    readonly model: string;
    readonly effort?: string | undefined;
    readonly skipTargetValidation?: boolean | undefined;
  }): Promise<
    | {
        readonly ok: true;
        readonly inheritedWorktreePath: string | undefined;
        readonly releaseRef?: () => void;
      }
    | { readonly ok: false; readonly error: CoordinatorHttpError }
  > {
    const inheritedRoot =
      options.workspace === "inherit"
        ? findManagedWorktreeRoot(options.effectiveCwd, this.#worktreesDir)
        : undefined;
    let effectiveInheritedRoot = inheritedRoot;
    let releaseRef: (() => void) | undefined;

    if (inheritedRoot !== undefined) {
      const precheck = await this.#withWorktreePathLock(
        inheritedRoot,
        async (): Promise<
          | { readonly ok: true; readonly decoupled: boolean }
          | {
              readonly ok: false;
              readonly reason:
                | "missing"
                | "reclaimed_missing"
                | "reclaimed_present";
              readonly creatorSessionId?: string;
            }
        > => {
          const existingManaged =
            this.#storage.getManagedWorktreeByPath(inheritedRoot);
          if (resolveExistingDirectory(options.effectiveCwd) === undefined) {
            return existingManaged?.state === "reclaimed"
              ? {
                  ok: false,
                  reason: "reclaimed_missing",
                  creatorSessionId: existingManaged.creatorSessionId,
                }
              : { ok: false, reason: "missing" };
          }
          if (existingManaged?.state === "reclaimed") {
            return {
              ok: false,
              reason: "reclaimed_present",
              creatorSessionId: existingManaged.creatorSessionId,
            };
          }
          if (existingManaged?.state === "retained_final") {
            return { ok: true, decoupled: true };
          }
          releaseRef = this.#acquireInFlightWorktreeRef(inheritedRoot);
          return { ok: true, decoupled: false };
        },
      );
      if (!precheck.ok) {
        if (precheck.reason === "reclaimed_present") {
          return {
            ok: false,
            error: {
              status: 409,
              body: {
                code: "WORKTREE_RECLAIMED",
                message: `Managed worktree '${inheritedRoot}' for session '${precheck.creatorSessionId ?? "unknown"}' has already been reclaimed.`,
              },
            },
          };
        }
        return {
          ok: false,
          error: {
            status: 422,
            body: {
              code: "INVALID_CWD",
              message:
                precheck.reason === "reclaimed_missing"
                  ? `Managed worktree '${inheritedRoot}' for session '${precheck.creatorSessionId ?? "unknown"}' has already been reclaimed; working directory does not exist: ${options.requestedCwd}`
                  : `Working directory does not exist or is not a directory: ${options.requestedCwd}`,
            },
          },
        };
      }
      if (precheck.decoupled) {
        effectiveInheritedRoot = undefined;
      }
    }

    let handedOff = false;
    try {
      if (!options.skipTargetValidation) {
        const validTarget = await this.#validateTargetForDirectory({
          harness: options.harness,
          model: options.model,
          effort: options.effort,
          cwd: options.effectiveCwd,
        });
        if (!validTarget.ok) {
          return validTarget;
        }
      }

      const disk = this.#storage.checkDiskCapacity();
      if (disk.capacityBlocked && disk.availableDiskBytes !== undefined) {
        return {
          ok: false,
          error: {
            status: 507,
            body: {
              code: "CAPACITY_EXCEEDED",
              message: `Insufficient free disk space (${String(disk.availableDiskBytes)} bytes available).`,
            },
          },
        };
      }

      handedOff = true;
      return {
        ok: true,
        inheritedWorktreePath: effectiveInheritedRoot,
        ...(releaseRef !== undefined ? { releaseRef } : {}),
      };
    } finally {
      if (!handedOff) {
        releaseRef?.();
      }
    }
  }

  async #reclaimWorktreeIfUnusedAndSafe(options: {
    readonly sessionId: string;
    readonly workspace: Workspace;
    readonly forceKeepWorktree: boolean;
    readonly excludeSessionId?: string;
  }): Promise<ReclaimWorktreeResult & { readonly deferred?: boolean }> {
    const wtPath = options.workspace.worktreePath;
    if (options.workspace.mode !== "worktree" || wtPath === undefined) {
      return await reclaimWorktreeIfSafe({
        sessionId: options.sessionId,
        workspace: options.workspace,
        forceKeepWorktree: options.forceKeepWorktree,
        worktreesDir: this.#worktreesDir,
        ownership: this.#worktreesOwnership(),
      });
    }

    return await this.#withWorktreePathLock(wtPath, async () => {
      const inFlightRefs = this.#getInFlightWorktreeRefCount(wtPath);
      const activeUsers = this.#storage.listActiveWorktreeUsers({
        worktreePath: wtPath,
        worktreesDir: this.#worktreesDir,
        ...(options.excludeSessionId !== undefined
          ? { excludeSessionId: options.excludeSessionId }
          : {}),
      });
      if (inFlightRefs > 0 || activeUsers.length > 0) {
        const keep =
          options.forceKeepWorktree || options.workspace.keepWorktree;
        const userSummary = activeUsers.map((u) => u.sessionId).join(", ");
        const detail =
          activeUsers.length > 0
            ? `Retained worktree at '${wtPath}': still in use by active session(s) ${userSummary}.`
            : `Retained worktree at '${wtPath}': a new inherit session is currently being created in it.`;
        return {
          worktreeRetained: true,
          removed: false,
          deferred: true,
          ...(options.workspace.reclamation !== undefined
            ? { reclamation: options.workspace.reclamation }
            : {}),
          retentionReason: keep ? "explicit_keep" : "shared_in_use",
          retentionDetail: detail,
        };
      }

      return await reclaimWorktreeIfSafe({
        sessionId: options.sessionId,
        workspace: options.workspace,
        forceKeepWorktree: options.forceKeepWorktree,
        worktreesDir: this.#worktreesDir,
        ownership: this.#worktreesOwnership(),
      });
    });
  }

  async #reconcileInheritedOwnerWorktreeAfterUserClose(
    inheritedWorktreePath: string,
    options?: { readonly propagateKeepWorktree?: boolean },
  ): Promise<
    | {
        readonly worktreeRetained: boolean;
        readonly worktreePath?: string;
        readonly worktreeRetainedReason?: WorktreeRetentionReason;
        readonly worktreeRetainedDetail?: string;
        readonly preservedGitRef?: string;
        readonly reclamation?: WorktreeReclamationEvidence;
      }
    | undefined
  > {
    const owner = this.#storage.findWorktreeOwnerSession(inheritedWorktreePath);
    if (owner === undefined) {
      return undefined;
    }

    return await this.#withSessionLock(owner.sessionId, async () => {
      let currentOwner = this.#storage.getSession(owner.sessionId);
      if (currentOwner === undefined) {
        return undefined;
      }
      if (
        options?.propagateKeepWorktree === true &&
        !currentOwner.workspace.keepWorktree &&
        currentOwner.workspace.worktreeRetained
      ) {
        const updated = this.#storage.updateSessionWorkspace(
          currentOwner.sessionId,
          { keepWorktree: true },
        );
        if (updated !== undefined) {
          currentOwner = updated;
        }
      }

      const wtPath = currentOwner.workspace.worktreePath;
      if (wtPath === undefined) {
        return undefined;
      }

      if (
        currentOwner.lifecycle === "open" ||
        this.#closingSessionIds.has(currentOwner.sessionId) ||
        this.#storage.getActiveTurnForSession(currentOwner.sessionId) !==
          undefined
      ) {
        if (currentOwner.workspace.worktreeRetained && existsSync(wtPath)) {
          const keep = currentOwner.workspace.keepWorktree;
          return {
            worktreeRetained: true,
            worktreePath: wtPath,
            worktreeRetainedReason: keep ? "explicit_keep" : "active_session",
            worktreeRetainedDetail: keep
              ? `Retained worktree at '${wtPath}': keepWorktree is enabled while owner session '${currentOwner.sessionId}' is still active.`
              : `Retained worktree at '${wtPath}': owner session '${currentOwner.sessionId}' is still open or has an active/unconfirmed turn.`,
            ...(currentOwner.workspace.reclamation !== undefined
              ? {
                  reclamation: currentOwner.workspace.reclamation,
                  preservedGitRef:
                    currentOwner.workspace.reclamation.preservedGitRef,
                }
              : {}),
          };
        }
        return {
          worktreeRetained: false,
          ...(currentOwner.workspace.reclamation !== undefined
            ? {
                reclamation: currentOwner.workspace.reclamation,
                preservedGitRef:
                  currentOwner.workspace.reclamation.preservedGitRef,
              }
            : {}),
        };
      }

      if (!currentOwner.workspace.worktreeRetained) {
        return {
          worktreeRetained: false,
          ...(currentOwner.workspace.reclamation !== undefined
            ? {
                reclamation: currentOwner.workspace.reclamation,
                preservedGitRef:
                  currentOwner.workspace.reclamation.preservedGitRef,
              }
            : {}),
        };
      }

      const reclaim = await this.#reclaimWorktreeIfUnusedAndSafe({
        sessionId: currentOwner.sessionId,
        workspace: currentOwner.workspace,
        forceKeepWorktree: false,
      });
      const updatedOwner = this.#storage.updateSessionWorkspace(
        currentOwner.sessionId,
        {
          worktreeRetained: reclaim.worktreeRetained,
          retentionReason: reclaim.worktreeRetained
            ? (reclaim.retentionReason ?? null)
            : null,
          retentionDetail: reclaim.worktreeRetained
            ? (reclaim.retentionDetail ?? null)
            : null,
          ...(reclaim.reclamation !== undefined
            ? { reclamation: reclaim.reclamation }
            : {}),
          allowRetainedFinal: reclaim.deferred !== true,
          emitWorktreeReclamation: reclaim.deferred !== true,
        },
      );
      const effectiveReclamation =
        reclaim.reclamation ?? updatedOwner?.workspace.reclamation;
      return {
        worktreeRetained: reclaim.worktreeRetained,
        ...(reclaim.worktreeRetained ? { worktreePath: wtPath } : {}),
        ...(reclaim.worktreeRetained && reclaim.retentionReason !== undefined
          ? { worktreeRetainedReason: reclaim.retentionReason }
          : {}),
        ...(reclaim.worktreeRetained && reclaim.retentionDetail !== undefined
          ? { worktreeRetainedDetail: reclaim.retentionDetail }
          : {}),
        ...(effectiveReclamation !== undefined
          ? {
              reclamation: effectiveReclamation,
              preservedGitRef: effectiveReclamation.preservedGitRef,
            }
          : {}),
      };
    });
  }

  async #recoverTurnOutcomeSafely(
    ownership: TurnOwnershipInfo,
  ): Promise<Omit<SettleTurnInput, "turnId"> | undefined> {
    if (this.#shuttingDown) {
      return undefined;
    }
    const adapter = this.#adapters.get(ownership.requestedHarness);
    if (adapter?.recoverTurnOutcome === undefined) {
      return undefined;
    }
    const session = this.#storage.getSession(ownership.sessionId);
    const nativeSessionId =
      ownership.nativeSessionId ?? session?.observedTarget?.nativeSessionId;
    if (nativeSessionId === undefined) {
      return undefined;
    }
    try {
      const recovered = await adapter.recoverTurnOutcome({
        sessionId: ownership.sessionId,
        turnId: ownership.turnId,
        turnSeq: ownership.turnSeq,
        nativeSessionId,
        ...(ownership.nativeTurnId !== undefined
          ? { nativeTurnId: ownership.nativeTurnId }
          : {}),
        ...(ownership.promptText !== undefined
          ? { promptText: ownership.promptText }
          : {}),
        cwd: session?.workspace.effectiveCwd ?? ".",
      });
      if (recovered === undefined || recovered.status === "unknown") {
        return undefined;
      }
      return {
        status: recovered.status,
        ...(recovered.observedTarget !== undefined
          ? { observedTarget: recovered.observedTarget }
          : {}),
        ...(recovered.resultText !== undefined
          ? { resultText: recovered.resultText }
          : {}),
        ...(recovered.error !== undefined ? { error: recovered.error } : {}),
        nativeContextRecoverable: recovered.nativeContextRecoverable,
        ...(recovered.hasTranscriptGap === true
          ? { hasTranscriptGap: true }
          : {}),
      };
    } catch {
      return undefined;
    }
  }

  async #reconcileSingleTurn(
    ownership: TurnOwnershipInfo,
    mode: "startup" | "runtime",
  ): Promise<Turn | undefined> {
    if (this.#shuttingDown) {
      return undefined;
    }
    return await this.#trackStorageOp(async () => {
      return await this.#withKeyedLock(
        this.#reverifyLocksByTurnId,
        ownership.turnId,
        async () => {
          if (
            this.#shuttingDown ||
            this.#inflightTurnPromiseByTurnId.has(ownership.turnId)
          ) {
            return undefined;
          }
          const latest = this.#storage.getTurnOwnership(ownership.turnId);
          if (latest === undefined || isTerminalTurnStatus(latest.status)) {
            return undefined;
          }
          if (mode === "runtime" && latest.status !== "unknown") {
            return undefined;
          }
          const assessment = inspectWorkerProcessExecution({
            pid: latest.workerPid,
            pgid: latest.workerPgid,
            startTicks: latest.workerStartTicks,
            startedAt: latest.workerStartedAt,
          });
          const recoveredOutcome = isLiveManagedWorkerAssessment(assessment)
            ? undefined
            : await this.#recoverTurnOutcomeSafely(latest);
          if (this.#shuttingDown) {
            return undefined;
          }
          const result =
            mode === "startup"
              ? this.#storage.reconcileStartupTurn(
                  latest.turnId,
                  recoveredOutcome,
                )
              : this.#storage.reverifyTurn(latest.turnId, recoveredOutcome);
          if (result === undefined || !result.changed) {
            return undefined;
          }
          if (result.milestone !== undefined) {
            this.#notifySessionMilestones(result.milestone.sessionId);
          }
          this.#notifyTurnWaiters(latest.turnId);
          return result.turn;
        },
      );
    });
  }

  /**
   * Reconciles legacy `running`, `stopping`, and pre-existing `unknown` turns
   * at daemon startup by checking worker process/group liveness first and
   * attempting harness recovery only when no live managed process is observed.
   */
  async reconcileTurnsOnStartup(): Promise<readonly Turn[]> {
    const pending = this.#storage.listTurnsPendingStartupReconciliation();
    const updated: Turn[] = [];
    for (const ownership of pending) {
      const reconciled = await this.#reconcileSingleTurn(ownership, "startup");
      if (reconciled !== undefined) {
        updated.push(reconciled);
      }
    }
    return updated;
  }

  async #refuseIfSharedWorker(options: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly pid: number | undefined;
    readonly pgid: number | undefined;
    readonly messagePrefix: string;
  }): Promise<
    { readonly ok: false; readonly error: CoordinatorHttpError } | undefined
  > {
    if (options.pid === undefined && options.pgid === undefined) {
      return undefined;
    }
    let sharedDbTurns = this.#storage.listOtherNonTerminalTurnsForWorkerProcess(
      options.turnId,
      options.pid,
      options.pgid,
    );
    const unknownTurnIds = sharedDbTurns
      .filter((item) => item.status === "unknown")
      .map((item) => item.turnId);
    if (unknownTurnIds.length > 0) {
      // Re-verify associated unknown rows before refusing force-close so dead
      // predecessors whose numeric PID was reused by the OS do not block.
      await this.reverifyUnknownTurns(unknownTurnIds);
      sharedDbTurns = this.#storage.listOtherNonTerminalTurnsForWorkerProcess(
        options.turnId,
        options.pid,
        options.pgid,
      );
    }
    if (sharedDbTurns.length === 0) {
      return undefined;
    }
    return {
      ok: false,
      error: {
        status: 409,
        body: {
          code: "SHARED_WORKER_FORCE_CLOSE_REFUSED",
          message: `${options.messagePrefix} ${sharedDbTurns.map((item) => item.turnId).join(", ")}; retaining session and worktree.`,
          existingSessionId: options.sessionId,
          existingTurnId: options.turnId,
        },
      },
    };
  }

  /**
   * Re-verifies targeted `unknown` turns (or all `unknown` turns when omitted)
   * without sending stop signals, closing sessions, or re-dispatching work.
   */
  async reverifyUnknownTurns(
    turnIds?: readonly string[],
  ): Promise<readonly Turn[]> {
    const candidates: TurnOwnershipInfo[] = [];
    if (turnIds === undefined) {
      for (const ownership of this.#storage.listUnknownTurnOwnerships()) {
        if (!this.#inflightTurnPromiseByTurnId.has(ownership.turnId)) {
          candidates.push(ownership);
        }
      }
    } else {
      const seen = new Set<string>();
      for (const turnId of turnIds) {
        if (seen.has(turnId) || this.#inflightTurnPromiseByTurnId.has(turnId)) {
          continue;
        }
        seen.add(turnId);
        const ownership = this.#storage.getTurnOwnership(turnId);
        if (ownership !== undefined && ownership.status === "unknown") {
          candidates.push(ownership);
        }
      }
    }

    const updated: Turn[] = [];
    for (const ownership of candidates) {
      const reconciled = await this.#reconcileSingleTurn(ownership, "runtime");
      if (reconciled !== undefined) {
        updated.push(reconciled);
      }
    }
    return updated;
  }

  async #validateTargetForDirectory(options: {
    readonly harness: string;
    readonly model: string;
    readonly effort?: string | undefined;
    readonly cwd: string;
  }): Promise<
    | { readonly ok: true }
    | { readonly ok: false; readonly error: CoordinatorHttpError }
  > {
    const probeOutcome = await probeSingleHarness({
      harness: options.harness,
      cwd: options.cwd,
      refresh: true,
      daemonEnv: this.#daemonEnv,
      adapters: this.#adapters,
    });
    if (probeOutcome === undefined) {
      return {
        ok: false,
        error: {
          status: 422,
          body: {
            code: "HARNESS_NOT_FOUND",
            message: `Unknown harness '${options.harness}'.`,
          },
        },
      };
    }
    const { health } = probeOutcome;
    if (health.status !== "ready") {
      const code =
        health.status === "not_found"
          ? "HARNESS_NOT_FOUND"
          : health.status === "spawn_failed"
            ? "HARNESS_SPAWN_FAILED"
            : health.status === "auth_failed"
              ? "HARNESS_AUTH_FAILED"
              : "HARNESS_PROTOCOL_ERROR";
      return {
        ok: false,
        error: {
          status: 422,
          body: {
            code,
            message:
              health.message ??
              `Harness '${options.harness}' is not ready (status: ${health.status}).`,
          },
        },
      };
    }

    const modelEntry = probeOutcome.models.find(
      (m) =>
        m.harness === options.harness && m.model === options.model && m.enabled,
    );
    if (modelEntry === undefined) {
      return {
        ok: false,
        error: {
          status: 422,
          body: {
            code: "MODEL_NOT_FOUND",
            message: `Model '${options.model}' is not available on harness '${options.harness}'.`,
          },
        },
      };
    }

    if (
      options.effort !== undefined &&
      !modelEntry.supportedEfforts.includes(options.effort)
    ) {
      return {
        ok: false,
        error: {
          status: 422,
          body: {
            code: "EFFORT_UNSUPPORTED",
            message: `Effort '${options.effort}' is not supported for '${options.model}' on '${options.harness}'.`,
          },
        },
      };
    }

    return { ok: true };
  }

  #missingCwdError(
    workspace: WorkspaceMode,
    cwd: string,
  ): CoordinatorHttpError {
    if (workspace === "inherit") {
      const inheritedRoot = findManagedWorktreeRoot(cwd, this.#worktreesDir);
      const existingManaged =
        inheritedRoot !== undefined
          ? this.#storage.getManagedWorktreeByPath(inheritedRoot)
          : undefined;
      if (existingManaged?.state === "reclaimed") {
        return {
          status: 422,
          body: {
            code: "INVALID_CWD",
            message: `Managed worktree '${inheritedRoot}' for session '${existingManaged.creatorSessionId}' has already been reclaimed; working directory does not exist: ${cwd}`,
          },
        };
      }
    }
    return {
      status: 422,
      body: {
        code: "INVALID_CWD",
        message: `Working directory does not exist or is not a directory: ${cwd}`,
      },
    };
  }

  #shuttingDownError() {
    return {
      status: 503 as const,
      body: {
        code: "DAEMON_SHUTTING_DOWN" as const,
        message: "Daemon is shutting down and not accepting new work.",
      },
    };
  }

  async createSession(
    input: CreateSessionRequest,
    context?: {
      readonly dispatchOrigin?: DispatchOriginRecordInput | undefined;
    },
  ): Promise<CreateOutcome> {
    if (this.#shuttingDown) {
      return { ok: false, error: this.#shuttingDownError() };
    }
    return await this.#trackMutation(async () => {
      if (this.#shuttingDown) {
        return { ok: false, error: this.#shuttingDownError() };
      }
      const requestId = input.requestId?.trim();
      return await this.#withRequestIdLock(requestId, async () => {
        if (this.#shuttingDown) {
          return { ok: false, error: this.#shuttingDownError() };
        }

        // Check existing idempotency before filesystem, archive-config, or target checks
        // so retries succeed even if the original directory moved or node config changed.
        const requestHash = computeCreateRequestFingerprint({
          harness: input.harness,
          model: input.model,
          effort: input.effort,
          workspace: input.workspace,
          cwd: input.cwd,
          allowNestedDispatch: input.allowNestedDispatch,
        });

        if (requestId !== undefined) {
          const earlyCheck = this.#storage.lookupCreateIfRecorded(
            requestId,
            requestHash,
          );
          if (earlyCheck !== undefined) {
            if (earlyCheck.kind === "replay") {
              return {
                ok: true,
                status: 200,
                body: {
                  session: earlyCheck.session,
                  idempotentReplay: true,
                  reused: true,
                },
              };
            }
            return {
              ok: false,
              error: buildIdempotencyConflictError({
                existingSessionId: earlyCheck.existingSessionId,
                existingTurnId: earlyCheck.existingTurnId,
              }),
            };
          }
        }

        const effectiveCwd = resolveExistingDirectory(input.cwd);
        if (effectiveCwd === undefined) {
          return {
            ok: false,
            error: this.#missingCwdError(input.workspace, input.cwd),
          };
        }

        const archiveResolution = this.#resolveArchiveIntentForRequest({
          callerArchiveIntent: input.callerArchiveIntent,
        });
        if (!archiveResolution.ok) {
          return {
            ok: false,
            error: {
              status: 409,
              body: {
                code: archiveResolution.code,
                message: archiveResolution.message,
              },
            },
          };
        }

        const sessionId = this.#storage.allocateSessionId();
        if (
          archiveResolution.archiveMode === "hub" &&
          archiveResolution.archiveHubUrl !== undefined
        ) {
          this.#creatingSessionHubUrls.set(
            sessionId,
            archiveResolution.archiveHubUrl,
          );
        }
        try {
          const preparedGuard =
            await this.#acquireInheritedWorktreeAndCheckCapacity({
              workspace: input.workspace,
              requestedCwd: input.cwd,
              effectiveCwd,
              harness: input.harness,
              model: input.model,
              effort: input.effort,
            });
          if (!preparedGuard.ok) {
            return preparedGuard;
          }
          if (this.#shuttingDown) {
            preparedGuard.releaseRef?.();
            return { ok: false, error: this.#shuttingDownError() };
          }
          const inheritedWorktreePath = preparedGuard.inheritedWorktreePath;

          this.#creatingSessionIds.add(sessionId);
          let preparedWorkspace: Workspace | undefined;
          let committedSession = false;
          try {
            const ownership = this.#worktreesOwnership();
            const prepared = await prepareWorkspace({
              mode: input.workspace,
              requestedCwd: input.cwd,
              sessionId,
              worktreesDir: this.#worktreesDir,
              ownership,
            });
            if (!prepared.ok) {
              return {
                ok: false,
                error: {
                  status:
                    prepared.code === "WORKTREES_DIR_OWNED_BY_OTHER_NODE" ||
                    prepared.code === "LEGACY_STATE_DIR_UNSUPPORTED"
                      ? 409
                      : 422,
                  body: {
                    code: prepared.code,
                    message: prepared.message,
                  },
                },
              };
            }
            preparedWorkspace = prepared.workspace;

            if (this.#shuttingDown) {
              return {
                ok: false,
                error: await this.#reclaimWorktreeWithErrorNote(
                  sessionId,
                  prepared.workspace,
                  this.#shuttingDownError(),
                ),
              };
            }

            const effortSelection =
              input.effort !== undefined
                ? ("explicit" as const)
                : ("harness_default" as const);
            const acceptInDb = () => {
              if (this.#shuttingDown) {
                return { kind: "shutting_down" as const };
              }
              return this.#storage.acceptCreate({
                sessionId,
                ...(requestId !== undefined ? { requestId } : {}),
                requestHash,
                requestedTarget: {
                  harness: input.harness,
                  model: input.model,
                  ...(input.effort !== undefined
                    ? { effort: input.effort }
                    : {}),
                },
                effortSelection,
                workspace: prepared.workspace,
                ...(inheritedWorktreePath !== undefined
                  ? { inheritedWorktreePath }
                  : {}),
                ...(input.allowNestedDispatch !== undefined
                  ? { allowNestedDispatch: input.allowNestedDispatch }
                  : {}),
                ...(context?.dispatchOrigin !== undefined
                  ? { dispatchOrigin: context.dispatchOrigin }
                  : {}),
                archiveMode: archiveResolution.archiveMode,
                ...(archiveResolution.archiveMode === "hub" &&
                archiveResolution.archiveHubUrl !== undefined
                  ? { archiveHubUrl: archiveResolution.archiveHubUrl }
                  : {}),
              });
            };

            const accepted =
              inheritedWorktreePath !== undefined
                ? await this.#withWorktreePathLock(
                    inheritedWorktreePath,
                    async () => acceptInDb(),
                  )
                : acceptInDb();

            if (accepted.kind !== "accepted") {
              if (accepted.kind === "shutting_down") {
                return {
                  ok: false,
                  error: await this.#reclaimWorktreeWithErrorNote(
                    sessionId,
                    prepared.workspace,
                    this.#shuttingDownError(),
                  ),
                };
              }
              const cleanup = await this.#reclaimWorktreeOnCreateFailure(
                sessionId,
                prepared.workspace,
              );
              const retentionNote =
                cleanup?.worktreeRetained &&
                cleanup.retentionDetail !== undefined
                  ? ` ${cleanup.retentionDetail}`
                  : "";
              if (accepted.kind === "insufficient_disk") {
                return {
                  ok: false,
                  error: {
                    status: 507,
                    body: {
                      code: "CAPACITY_EXCEEDED",
                      message: `Insufficient free disk space (${String(accepted.availableDiskBytes)} bytes available).${retentionNote}`,
                    },
                  },
                };
              }
              if (accepted.kind === "conflict") {
                return {
                  ok: false,
                  error: buildIdempotencyConflictError({
                    existingSessionId: accepted.existingSessionId,
                    existingTurnId: accepted.existingTurnId,
                    retentionNote,
                  }),
                };
              }
              return {
                ok: true,
                status: 200,
                body: {
                  session: accepted.session,
                  idempotentReplay: true,
                  reused: true,
                },
              };
            }
            committedSession = true;

            this.#notifySessionMilestones(accepted.session.sessionId);

            return {
              ok: true,
              status: 201,
              body: {
                session: accepted.session,
                idempotentReplay: false,
                reused: false,
                archiveSync: this.#resolveSessionArchiveSyncStatus(
                  accepted.session,
                ),
                ...(archiveResolution.archiveNotice !== undefined
                  ? { archiveNotice: archiveResolution.archiveNotice }
                  : {}),
              },
            };
          } catch (error) {
            if (!committedSession && preparedWorkspace !== undefined) {
              try {
                await this.#reclaimWorktreeOnCreateFailure(
                  sessionId,
                  preparedWorkspace,
                );
              } catch {
                // Preserve the original failure while attempting best-effort safe cleanup.
              }
            }
            throw error;
          } finally {
            this.#creatingSessionIds.delete(sessionId);
            preparedGuard.releaseRef?.();
          }
        } finally {
          this.#creatingSessionHubUrls.delete(sessionId);
        }
      });
    });
  }

  async sendTurn(
    sessionId: string,
    input: SendTurnRequest,
    context?: {
      readonly dispatchOrigin?: DispatchOriginRecordInput | undefined;
    },
  ): Promise<SendOutcome> {
    if (this.#shuttingDown) {
      return { ok: false, error: this.#shuttingDownError() };
    }
    return await this.#trackMutation(async () => {
      if (this.#shuttingDown) {
        return { ok: false, error: this.#shuttingDownError() };
      }
      const requestId = input.requestId?.trim();
      return await this.#withSessionLock(sessionId, async () => {
        if (this.#shuttingDown) {
          return { ok: false, error: this.#shuttingDownError() };
        }
        const requestHash = computeSendRequestFingerprint(sessionId, {
          prompt: input.prompt,
        });

        if (requestId !== undefined) {
          const earlyCheck = this.#storage.lookupSendIfRecorded(
            sessionId,
            requestId,
            requestHash,
          );
          if (earlyCheck !== undefined) {
            if (earlyCheck.kind === "replay") {
              return {
                ok: true,
                status: 200,
                body: {
                  session: earlyCheck.session,
                  turn: earlyCheck.turn,
                  idempotentReplay: true,
                  reused: true,
                },
              };
            }
            return {
              ok: false,
              error: buildIdempotencyConflictError({
                existingSessionId: earlyCheck.existingSessionId,
                existingTurnId: earlyCheck.existingTurnId,
              }),
            };
          }
        }

        let existing = this.#storage.getSession(sessionId);
        if (existing === undefined) {
          return {
            ok: false,
            error: {
              status: 404,
              body: {
                code: "SESSION_NOT_FOUND",
                message: `Session '${sessionId}' not found.`,
              },
            },
          };
        }
        if (existing.lifecycle !== "open") {
          return {
            ok: false,
            error: {
              status: 409,
              body: {
                code: "SESSION_CLOSED",
                message: `Session '${sessionId}' is already '${existing.lifecycle}'.`,
                existingSessionId: sessionId,
              },
            },
          };
        }

        let activeTurn = this.#storage.getActiveTurnForSession(sessionId);
        if (activeTurn?.status === "unknown") {
          await this.reverifyUnknownTurns([activeTurn.turnId]);
          activeTurn = this.#storage.getActiveTurnForSession(sessionId);
          const refreshed = this.#storage.getSession(sessionId);
          if (refreshed !== undefined) {
            existing = refreshed;
          }
          if (existing.lifecycle !== "open") {
            return {
              ok: false,
              error: {
                status: 409,
                body: {
                  code: "SESSION_CLOSED",
                  message: `Session '${sessionId}' is already '${existing.lifecycle}'.`,
                  existingSessionId: sessionId,
                },
              },
            };
          }
        }
        if (activeTurn !== undefined) {
          const ownership =
            activeTurn.status === "unknown"
              ? this.#storage.getTurnOwnership(activeTurn.turnId)
              : undefined;
          return {
            ok: false,
            error: {
              status: 409,
              body: {
                code: "ACTIVE_TURN_RUNNING",
                message:
                  ownership?.unknownDetail !== undefined
                    ? `Session '${sessionId}' has active turn '${activeTurn.turnId}' (${activeTurn.status}): ${ownership.unknownDetail}`
                    : `Session '${sessionId}' already has active turn '${activeTurn.turnId}' (${activeTurn.status}).`,
                existingSessionId: sessionId,
                existingTurnId: activeTurn.turnId,
              },
            },
          };
        }

        const existingCwd = resolveExistingDirectory(
          existing.workspace.effectiveCwd,
        );
        if (existingCwd === undefined) {
          return {
            ok: false,
            error: {
              status: 422,
              body: {
                code: "WORKSPACE_UNAVAILABLE",
                message: `Session '${sessionId}' workspace directory does not exist: ${existing.workspace.effectiveCwd}`,
              },
            },
          };
        }

        if (existing.turnCount === 0) {
          // First turn validates strictly against the target fixed at `create`,
          // preserving the session's frozen archiveMode / archiveHubUrl even if
          // node STAR_HUB_INGEST_URL later changes or becomes invalid.
          const validTarget = await this.#validateTargetForDirectory({
            harness: existing.executionTarget.harness,
            model: existing.executionTarget.model,
            effort: existing.executionTarget.effort,
            cwd: existingCwd,
          });
          if (!validTarget.ok) {
            return validTarget;
          }
        } else if (
          !existing.nativeContextRecoverable ||
          existing.observedTarget?.nativeSessionId === undefined
        ) {
          return {
            ok: false,
            error: {
              status: 409,
              body: {
                code: "CONTEXT_UNRECOVERABLE",
                message: `Session '${sessionId}' has no recoverable native harness context after prior failure.`,
                existingSessionId: sessionId,
              },
            },
          };
        }

        if (this.#shuttingDown) {
          return { ok: false, error: this.#shuttingDownError() };
        }

        const accepted = this.#storage.acceptSend({
          sessionId,
          ...(requestId !== undefined ? { requestId } : {}),
          requestHash,
          prompt: input.prompt,
          ...(context?.dispatchOrigin !== undefined
            ? { dispatchOrigin: context.dispatchOrigin }
            : {}),
        });

        if (accepted.kind === "not_found") {
          return {
            ok: false,
            error: {
              status: 404,
              body: {
                code: "SESSION_NOT_FOUND",
                message: `Session '${sessionId}' not found.`,
              },
            },
          };
        }
        if (accepted.kind === "closed") {
          return {
            ok: false,
            error: {
              status: 409,
              body: {
                code: "SESSION_CLOSED",
                message: `Session '${sessionId}' is already '${accepted.lifecycle}'.`,
                existingSessionId: sessionId,
              },
            },
          };
        }
        if (accepted.kind === "active_turn") {
          return {
            ok: false,
            error: {
              status: 409,
              body: {
                code: "ACTIVE_TURN_RUNNING",
                message: `Session '${sessionId}' already has active turn '${accepted.turnId}' (${accepted.status}).`,
                existingSessionId: sessionId,
                existingTurnId: accepted.turnId,
              },
            },
          };
        }
        if (accepted.kind === "context_unrecoverable") {
          return {
            ok: false,
            error: {
              status: 409,
              body: {
                code: "CONTEXT_UNRECOVERABLE",
                message: `Session '${sessionId}' has no recoverable native harness context after prior failure.`,
                existingSessionId: sessionId,
              },
            },
          };
        }
        if (accepted.kind === "insufficient_disk") {
          return {
            ok: false,
            error: {
              status: 507,
              body: {
                code: "CAPACITY_EXCEEDED",
                message: `Insufficient free disk space (${String(accepted.availableDiskBytes)} bytes available).`,
              },
            },
          };
        }
        if (accepted.kind === "conflict") {
          return {
            ok: false,
            error: buildIdempotencyConflictError({
              existingSessionId: accepted.existingSessionId,
              existingTurnId: accepted.existingTurnId,
            }),
          };
        }
        if (accepted.kind === "replay") {
          return {
            ok: true,
            status: 200,
            body: {
              session: accepted.session,
              turn: accepted.turn,
              idempotentReplay: true,
              reused: true,
              archiveSync: this.#resolveSessionArchiveSyncStatus(
                accepted.session,
              ),
            },
          };
        }

        this.#notifySessionMilestones(sessionId);

        this.#dispatchTurnAsync(accepted.session, accepted.turn, input.prompt);

        return {
          ok: true,
          status: 201,
          body: {
            session: accepted.session,
            turn: accepted.turn,
            idempotentReplay: false,
            reused: false,
            archiveSync: this.#resolveSessionArchiveSyncStatus(
              accepted.session,
            ),
          },
        };
      });
    });
  }

  async invoke(
    input: InvokeRequest,
    context?: {
      readonly dispatchOrigin?: DispatchOriginRecordInput | undefined;
    },
  ): Promise<InvokeOutcome> {
    if (this.#shuttingDown) {
      return { ok: false, error: this.#shuttingDownError() };
    }
    return await this.#trackMutation(async () => {
      if (this.#shuttingDown) {
        return { ok: false, error: this.#shuttingDownError() };
      }
      const start = performance.now();
      const requestId = input.requestId?.trim();

      return await this.#withRequestIdLock(requestId, async () => {
        if (this.#shuttingDown) {
          return { ok: false, error: this.#shuttingDownError() };
        }

        // Check existing idempotency before directory, archive-config, or target checks
        // so retries succeed even if the original directory moved or node config changed.
        const requestHash = computeInvokeRequestFingerprint({
          harness: input.harness,
          model: input.model,
          effort: input.effort,
          workspace: input.workspace,
          cwd: input.cwd,
          prompt: input.prompt,
          allowNestedDispatch: input.allowNestedDispatch,
        });

        const effortSelection =
          input.effort !== undefined
            ? ("explicit" as const)
            : ("harness_default" as const);

        if (requestId !== undefined) {
          const earlyCheck = this.#storage.acceptInvokeIfAlreadyRecorded(
            requestId,
            requestHash,
          );
          if (earlyCheck !== undefined) {
            if (earlyCheck.kind === "replay") {
              return {
                ok: true,
                status: 200,
                body: {
                  session: earlyCheck.session,
                  turn: earlyCheck.turn,
                  idempotentReplay: true,
                  reused: true,
                },
              };
            }
            return {
              ok: false,
              error: buildIdempotencyConflictError({
                existingSessionId: earlyCheck.existingSessionId,
                existingTurnId: earlyCheck.existingTurnId,
              }),
            };
          }
        }

        const effectiveCwd = resolveExistingDirectory(input.cwd);
        if (effectiveCwd === undefined) {
          return {
            ok: false,
            error: this.#missingCwdError(input.workspace, input.cwd),
          };
        }

        const archiveResolution = this.#resolveArchiveIntentForRequest({
          callerArchiveIntent: input.callerArchiveIntent,
        });
        if (!archiveResolution.ok) {
          return {
            ok: false,
            error: {
              status: 409,
              body: {
                code: archiveResolution.code,
                message: archiveResolution.message,
              },
            },
          };
        }

        const sessionId = this.#storage.allocateSessionId();
        if (
          archiveResolution.archiveMode === "hub" &&
          archiveResolution.archiveHubUrl !== undefined
        ) {
          this.#creatingSessionHubUrls.set(
            sessionId,
            archiveResolution.archiveHubUrl,
          );
        }
        try {
          // Defer target validation until `prepareWorkspace` resolves the actual execution
          // directory (`worktree` checkout or `inherit` cwd), while still acquiring any
          // inherited-worktree reference and verifying disk capacity upfront.
          const preparedGuard =
            await this.#acquireInheritedWorktreeAndCheckCapacity({
              workspace: input.workspace,
              requestedCwd: input.cwd,
              effectiveCwd,
              harness: input.harness,
              model: input.model,
              effort: input.effort,
              skipTargetValidation: true,
            });
          if (!preparedGuard.ok) {
            return preparedGuard;
          }
          if (this.#shuttingDown) {
            preparedGuard.releaseRef?.();
            return { ok: false, error: this.#shuttingDownError() };
          }
          const inheritedWorktreePath = preparedGuard.inheritedWorktreePath;

          this.#creatingSessionIds.add(sessionId);
          let preparedWorkspace: Workspace | undefined;
          let committedSession = false;
          try {
            const ownership = this.#worktreesOwnership();
            const prepared = await prepareWorkspace({
              mode: input.workspace,
              requestedCwd: input.cwd,
              sessionId,
              worktreesDir: this.#worktreesDir,
              ownership,
            });
            if (!prepared.ok) {
              return {
                ok: false,
                error: {
                  status:
                    prepared.code === "WORKTREES_DIR_OWNED_BY_OTHER_NODE" ||
                    prepared.code === "LEGACY_STATE_DIR_UNSUPPORTED"
                      ? 409
                      : 422,
                  body: {
                    code: prepared.code,
                    message: prepared.message,
                  },
                },
              };
            }
            preparedWorkspace = prepared.workspace;

            if (this.#shuttingDown) {
              return {
                ok: false,
                error: await this.#reclaimWorktreeWithErrorNote(
                  sessionId,
                  prepared.workspace,
                  this.#shuttingDownError(),
                ),
              };
            }

            // Verify the execution target against the actual execution directory
            // (checked-out worktree for `worktree` mode, caller cwd for `inherit`),
            // rolling back the clean temporary worktree if validation fails.
            const validTarget = await this.#validateTargetForDirectory({
              harness: input.harness,
              model: input.model,
              effort: input.effort,
              cwd: prepared.workspace.effectiveCwd,
            });
            if (!validTarget.ok) {
              return {
                ok: false,
                error: await this.#reclaimWorktreeWithErrorNote(
                  sessionId,
                  prepared.workspace,
                  validTarget.error,
                ),
              };
            }

            if (this.#shuttingDown) {
              return {
                ok: false,
                error: await this.#reclaimWorktreeWithErrorNote(
                  sessionId,
                  prepared.workspace,
                  this.#shuttingDownError(),
                ),
              };
            }

            const acceptInDb = () => {
              if (this.#shuttingDown) {
                return { kind: "shutting_down" as const };
              }
              return this.#storage.acceptInvoke({
                sessionId,
                ...(requestId !== undefined ? { requestId } : {}),
                requestHash,
                requestedTarget: {
                  harness: input.harness,
                  model: input.model,
                  ...(input.effort !== undefined
                    ? { effort: input.effort }
                    : {}),
                },
                effortSelection,
                workspace: prepared.workspace,
                ...(inheritedWorktreePath !== undefined
                  ? { inheritedWorktreePath }
                  : {}),
                prompt: input.prompt,
                ...(input.allowNestedDispatch !== undefined
                  ? { allowNestedDispatch: input.allowNestedDispatch }
                  : {}),
                ...(context?.dispatchOrigin !== undefined
                  ? { dispatchOrigin: context.dispatchOrigin }
                  : {}),
                archiveMode: archiveResolution.archiveMode,
                ...(archiveResolution.archiveMode === "hub" &&
                archiveResolution.archiveHubUrl !== undefined
                  ? { archiveHubUrl: archiveResolution.archiveHubUrl }
                  : {}),
              });
            };

            const accepted =
              inheritedWorktreePath !== undefined
                ? await this.#withWorktreePathLock(
                    inheritedWorktreePath,
                    async () => acceptInDb(),
                  )
                : acceptInDb();

            this.#phaseTimingsMs.lastInvokeAcceptMs = Number(
              (performance.now() - start).toFixed(2),
            );
            this.#recordTrace("invoke_accept", accepted.kind);

            if (accepted.kind === "shutting_down") {
              return {
                ok: false,
                error: await this.#reclaimWorktreeWithErrorNote(
                  sessionId,
                  prepared.workspace,
                  this.#shuttingDownError(),
                ),
              };
            }

            const cleanup =
              accepted.kind !== "accepted"
                ? await this.#reclaimWorktreeOnCreateFailure(
                    sessionId,
                    prepared.workspace,
                  )
                : undefined;
            const retentionNote =
              cleanup?.worktreeRetained && cleanup.retentionDetail !== undefined
                ? ` ${cleanup.retentionDetail}`
                : "";

            if (accepted.kind === "insufficient_disk") {
              return {
                ok: false,
                error: {
                  status: 507,
                  body: {
                    code: "CAPACITY_EXCEEDED",
                    message: `Insufficient free disk space (${String(accepted.availableDiskBytes)} bytes available).${retentionNote}`,
                  },
                },
              };
            }
            if (accepted.kind === "conflict") {
              return {
                ok: false,
                error: buildIdempotencyConflictError({
                  existingSessionId: accepted.existingSessionId,
                  existingTurnId: accepted.existingTurnId,
                  retentionNote,
                }),
              };
            }
            if (accepted.kind === "replay") {
              return {
                ok: true,
                status: 200,
                body: {
                  session: accepted.session,
                  turn: accepted.turn,
                  idempotentReplay: true,
                  reused: true,
                  archiveSync: this.#resolveSessionArchiveSyncStatus(
                    accepted.session,
                  ),
                },
              };
            }
            committedSession = true;

            this.#notifySessionMilestones(accepted.session.sessionId);

            // Dispatch asynchronously so HTTP 201 returns immediately with durable IDs.
            this.#dispatchTurnAsync(
              accepted.session,
              accepted.turn,
              input.prompt,
            );

            return {
              ok: true,
              status: 201,
              body: {
                session: accepted.session,
                turn: accepted.turn,
                idempotentReplay: false,
                reused: false,
                archiveSync: this.#resolveSessionArchiveSyncStatus(
                  accepted.session,
                ),
                ...(archiveResolution.archiveNotice !== undefined
                  ? { archiveNotice: archiveResolution.archiveNotice }
                  : {}),
              },
            };
          } catch (error) {
            if (!committedSession && preparedWorkspace !== undefined) {
              try {
                await this.#reclaimWorktreeOnCreateFailure(
                  sessionId,
                  preparedWorkspace,
                );
              } catch {
                // Preserve the original failure while attempting best-effort safe cleanup.
              }
            }
            throw error;
          } finally {
            this.#creatingSessionIds.delete(sessionId);
            preparedGuard.releaseRef?.();
          }
        } finally {
          this.#creatingSessionHubUrls.delete(sessionId);
        }
      });
    });
  }

  #dispatchTurnAsync(session: AgentSession, turn: Turn, prompt: string): void {
    const adapter = this.#adapters.get(session.executionTarget.harness);
    if (adapter === undefined) {
      const settled = this.#storage.settleTurn({
        turnId: turn.turnId,
        status: "failed",
        error: {
          code: "not_found",
          message: `No runtime adapter registered for harness '${session.executionTarget.harness}'.`,
        },
        nativeContextRecoverable: false,
      });
      if (settled.milestone !== undefined) {
        this.#notifySessionMilestones(session.sessionId);
      }
      this.#notifyTurnWaiters(turn.turnId);
      return;
    }

    const turnStart = performance.now();
    const toolInputEntries = new Map<string, RecordedToolInputState>();
    const toolStartedAt = new Map<string, number>();
    const turnRuntime: {
      observedTarget: ObservedTarget | undefined;
      confirmedDivergence: TargetDivergence | undefined;
      lastReportedDivergenceKey: string | undefined;
      workerHarnessVersion: string | undefined;
      latestQuotaSnapshotId: string | undefined;
      hasTranscriptGap: boolean;
      observationGaps: ObservationGap[];
      dispatchConfirmed: boolean;
      dispatchUncertain: boolean;
    } = {
      observedTarget: undefined,
      confirmedDivergence: undefined,
      lastReportedDivergenceKey: undefined,
      workerHarnessVersion: undefined,
      latestQuotaSnapshotId: undefined,
      hasTranscriptGap: false,
      observationGaps: [],
      dispatchConfirmed: false,
      dispatchUncertain: false,
    };

    const managedCallerEnv = session.allowNestedDispatch
      ? {
          sessionId: session.sessionId,
          callerToken: this.#getOrIssueSessionCallerToken(session.sessionId),
        }
      : undefined;

    const promise = adapter
      .runTurn(
        {
          sessionId: session.sessionId,
          turnId: turn.turnId,
          ...(session.observedTarget?.nativeSessionId !== undefined
            ? { nativeSessionId: session.observedTarget.nativeSessionId }
            : {}),
          target: session.executionTarget,
          prompt,
          cwd: session.workspace.effectiveCwd,
          tracingEnabled: this.#tracingEnabled,
          allowNestedDispatch: session.allowNestedDispatch,
          ...(managedCallerEnv !== undefined ? { managedCallerEnv } : {}),
        },
        (event: HarnessStreamEvent) => {
          this.#handleHarnessEvent(
            session,
            turn,
            event,
            toolInputEntries,
            toolStartedAt,
            turnRuntime,
          );
        },
        (worker) => {
          turnRuntime.workerHarnessVersion = worker.harnessVersion;
          if (worker.harnessVersion !== undefined) {
            const handshakeTarget: ObservedTarget = {
              harnessVersion: worker.harnessVersion,
            };
            turnRuntime.observedTarget = mergeObservedTarget(
              turnRuntime.observedTarget,
              handshakeTarget,
            );
            try {
              this.#storage.updateObservedTarget(
                session.sessionId,
                turn.turnId,
                handshakeTarget,
              );
            } catch (error) {
              if (!isDiskFullError(error)) {
                throw error;
              }
            }
          }
          if (worker.pid !== undefined) {
            try {
              this.#storage.attachTurnWorkerProcess(
                turn.turnId,
                worker.pid,
                worker.pgid,
              );
            } catch (error) {
              if (!isDiskFullError(error)) {
                throw error;
              }
            }
          }
        },
        (_worker, dispatchInfo) => {
          turnRuntime.dispatchConfirmed = true;
          try {
            this.#storage.markTurnDispatchConfirmed(
              turn.turnId,
              dispatchInfo?.nativeTurnId,
            );
          } catch (error) {
            if (!isDiskFullError(error)) {
              throw error;
            }
          }
          if (this.#pendingInterruptTurnIds.has(turn.turnId)) {
            void adapter.interruptTurn(turn.turnId);
          }
        },
        () => {
          if (this.#pendingInterruptTurnIds.has(turn.turnId)) {
            void adapter.interruptTurn(turn.turnId);
          }
        },
      )
      .then(async (outcome) => {
        this.#pendingInterruptTurnIds.delete(turn.turnId);
        const settledObserved =
          outcome.observedTarget !== undefined
            ? turnRuntime.observedTarget !== undefined
              ? mergeObservedTarget(
                  turnRuntime.observedTarget,
                  outcome.observedTarget,
                )
              : outcome.observedTarget
            : turnRuntime.observedTarget;
        const finalDivergence =
          detectTargetDivergence(turn.requestedTarget, settledObserved) ??
          turnRuntime.confirmedDivergence;
        if (finalDivergence !== undefined) {
          this.#recordAndEmitDivergence(
            session.sessionId,
            turn.turnId,
            finalDivergence,
            turnRuntime,
          );
        }

        const persistObserved = () => {
          const target = settledObserved ?? finalDivergence?.observed;
          if (target === undefined) {
            return;
          }
          try {
            this.#storage.updateObservedTarget(
              session.sessionId,
              turn.turnId,
              target,
              finalDivergence,
            );
          } catch (error) {
            if (!isDiskFullError(error)) {
              throw error;
            }
          }
        };

        if (outcome.status === "unknown") {
          persistObserved();
          this.#markTurnUncertainSafely({
            turnId: turn.turnId,
            unknownReason:
              outcome.unknownReason ?? "adapter_stream_disconnected",
            unknownDetail:
              outcome.unknownDetail ??
              outcome.error?.message ??
              "Harness observation lost before turn completion was confirmed.",
          });
          const ownership = this.#storage.getTurnOwnership(turn.turnId);
          if (!this.#shuttingDown && ownership !== undefined) {
            const assessment = inspectWorkerProcessExecution({
              pid: ownership.workerPid,
              pgid: ownership.workerPgid,
              startTicks: ownership.workerStartTicks,
              startedAt: ownership.workerStartedAt,
            });
            if (assessment.state === "stopped") {
              const recoveredOutcome =
                await this.#recoverTurnOutcomeSafely(ownership);
              const reverified = this.#storage.reverifyTurn(
                turn.turnId,
                recoveredOutcome,
              );
              if (reverified?.changed && reverified.milestone !== undefined) {
                this.#notifySessionMilestones(session.sessionId);
              }
            }
          }
          this.#phaseTimingsMs.lastTurnExecutionMs = Number(
            (performance.now() - turnStart).toFixed(2),
          );
          this.#notifyTurnWaiters(turn.turnId);
          return;
        }

        let settlementInput: SettleTurnInput = {
          turnId: turn.turnId,
          status: outcome.status,
          ...(settledObserved !== undefined
            ? { observedTarget: settledObserved }
            : {}),
          ...(finalDivergence !== undefined
            ? { targetDivergence: finalDivergence }
            : {}),
          ...(outcome.resultText !== undefined
            ? { resultText: outcome.resultText }
            : {}),
          ...(outcome.error !== undefined ? { error: outcome.error } : {}),
          nativeContextRecoverable: outcome.nativeContextRecoverable,
          ...(outcome.hasTranscriptGap === true || turnRuntime.hasTranscriptGap
            ? { hasTranscriptGap: true }
            : {}),
          ...(turnRuntime.observationGaps.length > 0
            ? { observationGaps: turnRuntime.observationGaps }
            : {}),
        };

        if (outcome.status === "lost" && !this.#shuttingDown) {
          const ownership = this.#storage.getTurnOwnership(turn.turnId);
          if (ownership !== undefined) {
            const assessment = inspectWorkerProcessExecution({
              pid: ownership.workerPid,
              pgid: ownership.workerPgid,
              startTicks: ownership.workerStartTicks,
              startedAt: ownership.workerStartedAt,
            });
            if (isLiveManagedWorkerAssessment(assessment)) {
              persistObserved();
              this.#markTurnUncertainSafely({
                turnId: turn.turnId,
                unknownReason: "adapter_stream_disconnected",
                unknownDetail: outcome.error?.message ?? assessment.detail,
              });
              this.#phaseTimingsMs.lastTurnExecutionMs = Number(
                (performance.now() - turnStart).toFixed(2),
              );
              this.#notifyTurnWaiters(turn.turnId);
              return;
            }
            if (turnRuntime.dispatchUncertain) {
              const recoveredOutcome =
                await this.#recoverTurnOutcomeSafely(ownership);
              if (recoveredOutcome !== undefined) {
                const mergedObserved =
                  recoveredOutcome.observedTarget ?? settledObserved;
                settlementInput = {
                  ...recoveredOutcome,
                  turnId: turn.turnId,
                  ...(mergedObserved !== undefined
                    ? { observedTarget: mergedObserved }
                    : {}),
                  ...(finalDivergence !== undefined
                    ? { targetDivergence: finalDivergence }
                    : {}),
                  ...(recoveredOutcome.hasTranscriptGap === true ||
                  outcome.hasTranscriptGap === true ||
                  turnRuntime.hasTranscriptGap
                    ? { hasTranscriptGap: true }
                    : {}),
                  ...(turnRuntime.observationGaps.length > 0
                    ? { observationGaps: turnRuntime.observationGaps }
                    : {}),
                };
              }
            }
          }
        }

        const settled = this.#storage.settleTurn(settlementInput);
        if (settled.milestone !== undefined) {
          this.#notifySessionMilestones(session.sessionId);
        }
        this.#phaseTimingsMs.lastTurnExecutionMs = Number(
          (performance.now() - turnStart).toFixed(2),
        );
        this.#notifyTurnWaiters(turn.turnId);
      })
      .catch(async (error: unknown) => {
        this.#pendingInterruptTurnIds.delete(turn.turnId);
        const settledObserved = turnRuntime.observedTarget;
        const finalDivergence =
          detectTargetDivergence(turn.requestedTarget, settledObserved) ??
          turnRuntime.confirmedDivergence;
        if (finalDivergence !== undefined) {
          this.#recordAndEmitDivergence(
            session.sessionId,
            turn.turnId,
            finalDivergence,
            turnRuntime,
          );
        }
        const message = error instanceof Error ? error.message : String(error);
        const ownership = this.#storage.getTurnOwnership(turn.turnId);
        if (!this.#shuttingDown && ownership !== undefined) {
          const assessment = inspectWorkerProcessExecution({
            pid: ownership.workerPid,
            pgid: ownership.workerPgid,
            startTicks: ownership.workerStartTicks,
            startedAt: ownership.workerStartedAt,
          });
          if (
            turnRuntime.dispatchUncertain ||
            isLiveManagedWorkerAssessment(assessment)
          ) {
            const target = settledObserved ?? finalDivergence?.observed;
            if (target !== undefined) {
              try {
                this.#storage.updateObservedTarget(
                  session.sessionId,
                  turn.turnId,
                  target,
                  finalDivergence,
                );
              } catch (targetErr) {
                if (!isDiskFullError(targetErr)) {
                  throw targetErr;
                }
              }
            }
            this.#markTurnUncertainSafely({
              turnId: turn.turnId,
              unknownReason:
                ownership.unknownReason ?? "adapter_stream_disconnected",
              unknownDetail: message,
              notifyWaiters: true,
            });
            return;
          }
        }
        const settled = this.#storage.settleTurn({
          turnId: turn.turnId,
          status: "failed",
          ...(settledObserved !== undefined
            ? { observedTarget: settledObserved }
            : {}),
          ...(finalDivergence !== undefined
            ? { targetDivergence: finalDivergence }
            : {}),
          error: {
            code: "unknown",
            message,
          },
          nativeContextRecoverable: false,
          ...(turnRuntime.hasTranscriptGap ? { hasTranscriptGap: true } : {}),
          ...(turnRuntime.observationGaps.length > 0
            ? { observationGaps: turnRuntime.observationGaps }
            : {}),
        });
        if (settled.milestone !== undefined) {
          this.#notifySessionMilestones(session.sessionId);
        }
        this.#notifyTurnWaiters(turn.turnId);
      })
      .finally(() => {
        this.#inflightTurnPromises.delete(promise);
        this.#inflightTurnPromiseByTurnId.delete(turn.turnId);
      });
    this.#inflightTurnPromises.add(promise);
    this.#inflightTurnPromiseByTurnId.set(turn.turnId, promise);
  }

  #handleHarnessEvent(
    session: AgentSession,
    turn: Turn,
    event: HarnessStreamEvent,
    toolInputEntries: Map<string, RecordedToolInputState>,
    toolStartedAt: Map<string, number>,
    turnRuntime: {
      observedTarget: ObservedTarget | undefined;
      confirmedDivergence: TargetDivergence | undefined;
      lastReportedDivergenceKey: string | undefined;
      workerHarnessVersion: string | undefined;
      latestQuotaSnapshotId: string | undefined;
      hasTranscriptGap: boolean;
      observationGaps: ObservationGap[];
      dispatchConfirmed: boolean;
      dispatchUncertain: boolean;
    },
  ): void {
    if (event.kind === "trace") {
      this.#recordTrace(event.phase, event.detail);
      return;
    }

    if (event.kind === "quota_snapshot") {
      const isLocalOnlySession = session.archiveMode === "local_only";
      const saved = this.#saveQuotaSnapshotSafely(event.snapshot, {
        originScope: isLocalOnlySession
          ? "local_only_turn"
          : "archiveable_turn",
        ...(!isLocalOnlySession && session.archiveHubUrl !== undefined
          ? { targetHubUrl: session.archiveHubUrl }
          : {}),
        resolveNodeDefaultHub: false,
      });
      if (saved !== undefined) {
        turnRuntime.latestQuotaSnapshotId = saved.snapshotId;
      }
      return;
    }

    if (event.kind === "dispatch_uncertain") {
      turnRuntime.dispatchUncertain = true;
      turnRuntime.hasTranscriptGap = true;
      recordRuntimeObservationGap(turnRuntime.observationGaps, {
        scope: "transcript",
        code: "dispatch_uncertain",
        message: event.detail,
      });
      this.#markTurnUncertainSafely({
        turnId: turn.turnId,
        unknownReason: event.reason,
        unknownDetail: event.detail,
        observedAt: event.observedAt,
        notifyWaiters: true,
      });
      return;
    }

    if (event.kind === "observed_target") {
      turnRuntime.observedTarget = mergeObservedTarget(
        turnRuntime.observedTarget,
        event.observedTarget,
      );
      try {
        this.#storage.updateObservedTarget(
          session.sessionId,
          turn.turnId,
          event.observedTarget,
        );
      } catch (error) {
        if (!isDiskFullError(error)) {
          throw error;
        }
      }
      this.#recordTrace(
        "observed_target",
        event.observedTarget.model ?? event.observedTarget.harnessVersion,
      );
      return;
    }

    if (
      !turnRuntime.dispatchConfirmed &&
      (event.kind !== "transcript_item" || event.itemKind !== "gap")
    ) {
      turnRuntime.dispatchConfirmed = true;
      try {
        this.#storage.markTurnDispatchConfirmed(turn.turnId);
      } catch (error) {
        if (!isDiskFullError(error)) {
          throw error;
        }
      }
    }

    const resolvedHarnessVersion =
      event.harnessVersion ??
      turnRuntime.observedTarget?.harnessVersion ??
      turnRuntime.workerHarnessVersion;

    if (event.kind === "usage") {
      const quotaSnapshotId =
        turnRuntime.latestQuotaSnapshotId ??
        this.#storage.getLatestQuotaSnapshotForHarness(
          session.executionTarget.harness,
          {
            originScopes:
              session.archiveMode === "local_only"
                ? ["local_only_turn", "node_probe"]
                : ["node_probe"],
          },
        )?.snapshotId;
      try {
        this.#storage.appendUsageLedger({
          sessionId: session.sessionId,
          turnId: turn.turnId,
          harness: session.executionTarget.harness,
          ...(resolvedHarnessVersion !== undefined
            ? { harnessVersion: resolvedHarnessVersion }
            : {}),
          ...(event.provider !== undefined ? { provider: event.provider } : {}),
          ...(event.model !== undefined ? { model: event.model } : {}),
          ...(event.nativeStepId !== undefined
            ? { nativeStepId: event.nativeStepId }
            : {}),
          observedAt: event.observedAt,
          ...(event.tokens !== undefined ? { tokens: event.tokens } : {}),
          ...(event.usageIncomplete !== undefined
            ? { usageIncomplete: event.usageIncomplete }
            : {}),
          ...(event.cost !== undefined ? { cost: event.cost } : {}),
          ...(quotaSnapshotId !== undefined ? { quotaSnapshotId } : {}),
          ...(event.nativeUsage !== undefined
            ? { nativeUsage: event.nativeUsage }
            : {}),
        });
      } catch (error) {
        if (!isDiskFullError(error)) {
          throw error;
        }
        turnRuntime.hasTranscriptGap = true;
        recordRuntimeObservationGap(turnRuntime.observationGaps, {
          scope: "usage",
          code: "usage_write_failed",
          message:
            "Native usage ledger entry omitted after disk write failure.",
        });
        this.#storage.recordDeferredCapacityGap({
          sessionId: session.sessionId,
          turnId: turn.turnId,
          observedAt: event.observedAt,
          summary:
            "Native usage ledger entry omitted after disk write failure.",
        });
        return;
      }
      this.#appendMilestoneSafely({
        sessionId: session.sessionId,
        turnId: turn.turnId,
        kind: "turn.usage_recorded",
        observedAt: event.observedAt,
        summary: `Native usage recorded for turn ${String(turn.turnSeq)}`,
      });
      return;
    }

    if (event.kind === "tool_call") {
      if (event.parentLinkOnly === true) {
        this.#upsertToolCallSafely(
          {
            sessionId: session.sessionId,
            turnId: turn.turnId,
            toolCallId: event.toolCallId,
            ...(event.parentToolCallId !== undefined
              ? { parentToolCallId: event.parentToolCallId }
              : {}),
            toolName: event.toolName,
            status: event.status,
            completeness: event.completeness,
          },
          turnRuntime,
          false,
          event.observedAt ?? new Date().toISOString(),
        );
        return;
      }

      const nowMs = Date.now();
      const observedAt = event.observedAt ?? new Date().toISOString();
      const isEndStatus =
        event.status === "completed" ||
        event.status === "failed" ||
        event.status === "interrupted";

      let toolHadGap = false;
      const appendToolPayloadEntry = (
        payload: unknown,
        phase: "input" | "output",
      ): string | undefined => {
        const text =
          phase === "output" && event.outputText !== undefined
            ? event.outputText
            : JSON.stringify(payload);
        if (text === undefined) {
          return undefined;
        }
        const role =
          phase === "output" &&
          event.outputText !== undefined &&
          event.nativeItemId !== undefined &&
          isEndStatus
            ? "final"
            : "standalone";
        const summary =
          phase === "input" &&
          (event.outputPayload !== undefined || event.outputText !== undefined)
            ? `${event.toolName} input`
            : event.summary;
        const entryCompleteness =
          phase === "input"
            ? (event.inputCompleteness ??
              (event.outputPayload !== undefined ||
              event.outputText !== undefined
                ? "complete"
                : event.completeness))
            : event.completeness;
        const entryOmittedBytes =
          phase === "output" ? event.omittedBytes : undefined;
        const appended = this.#storage.appendTranscriptEntry({
          sessionId: session.sessionId,
          turnId: turn.turnId,
          observedAt,
          source: "harness",
          harness: session.executionTarget.harness,
          ...(resolvedHarnessVersion !== undefined
            ? { harnessVersion: resolvedHarnessVersion }
            : {}),
          kind: "tool_call",
          ...(event.nativeType !== undefined
            ? { nativeType: event.nativeType }
            : {}),
          ...(event.nativeItemId !== undefined
            ? { nativeItemId: event.nativeItemId }
            : {}),
          toolCallId: event.toolCallId,
          ...(event.parentToolCallId !== undefined
            ? { parentToolCallId: event.parentToolCallId }
            : {}),
          role,
          contentText: text,
          completeness: entryCompleteness,
          ...(entryOmittedBytes !== undefined
            ? { omittedBytes: entryOmittedBytes }
            : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(event.nativePayload !== undefined
            ? { nativePayload: event.nativePayload }
            : {}),
        });
        if (appended.degradedToGap) {
          toolHadGap = true;
          turnRuntime.hasTranscriptGap = true;
          return undefined;
        }
        return appended.entryId;
      };

      const prevInput = toolInputEntries.get(event.toolCallId);
      let inputEntryId = prevInput?.entryId;
      let wroteInput = false;
      if (event.inputPayload !== undefined) {
        const serializedInput = JSON.stringify(event.inputPayload) ?? "";
        const shouldRecordInput =
          prevInput === undefined ||
          (serializedInput !== prevInput.serialized &&
            (prevInput.isPlaceholder || event.allowInputUpdate === true));
        if (shouldRecordInput) {
          const nextInputEntryId = appendToolPayloadEntry(
            event.inputPayload,
            "input",
          );
          if (nextInputEntryId !== undefined) {
            inputEntryId = nextInputEntryId;
            wroteInput = true;
            toolInputEntries.set(event.toolCallId, {
              entryId: nextInputEntryId,
              serialized: serializedInput,
              isPlaceholder: serializedInput === "{}",
            });
          }
        }
      }

      const outputEntryId =
        event.outputPayload !== undefined || event.outputText !== undefined
          ? appendToolPayloadEntry(
              event.outputPayload ?? event.outputText,
              "output",
            )
          : undefined;
      const wroteOutput = outputEntryId !== undefined;

      if (!wroteInput && !wroteOutput && event.nativePayload !== undefined) {
        const metaAppended = this.#storage.appendTranscriptEntry({
          sessionId: session.sessionId,
          turnId: turn.turnId,
          observedAt,
          source: "harness",
          harness: session.executionTarget.harness,
          ...(resolvedHarnessVersion !== undefined
            ? { harnessVersion: resolvedHarnessVersion }
            : {}),
          kind: "tool_call",
          ...(event.nativeType !== undefined
            ? { nativeType: event.nativeType }
            : {}),
          ...(event.nativeItemId !== undefined
            ? { nativeItemId: event.nativeItemId }
            : {}),
          toolCallId: event.toolCallId,
          ...(event.parentToolCallId !== undefined
            ? { parentToolCallId: event.parentToolCallId }
            : {}),
          role: "standalone",
          completeness: event.completeness,
          summary: event.summary ?? `${event.toolName} ${event.status}`,
          nativePayload: event.nativePayload,
        });
        if (metaAppended.degradedToGap) {
          toolHadGap = true;
          turnRuntime.hasTranscriptGap = true;
        }
      }

      if (event.status === "started") {
        toolStartedAt.set(event.toolCallId, nowMs);
      }
      const startMs = toolStartedAt.get(event.toolCallId);
      const durationMs =
        event.durationMs ??
        (startMs !== undefined && isEndStatus
          ? Math.max(0, nowMs - startMs)
          : undefined);

      const effectiveToolCompleteness = toolHadGap
        ? ("missing_gap" as const)
        : event.completeness;
      this.#upsertToolCallSafely(
        {
          sessionId: session.sessionId,
          turnId: turn.turnId,
          toolCallId: event.toolCallId,
          ...(event.parentToolCallId !== undefined
            ? { parentToolCallId: event.parentToolCallId }
            : {}),
          toolName: event.toolName,
          status: event.status,
          ...(event.status === "started" ? { startedAt: observedAt } : {}),
          ...(isEndStatus ? { endedAt: observedAt } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(inputEntryId !== undefined ? { inputEntryId } : {}),
          ...(outputEntryId !== undefined ? { outputEntryId } : {}),
          completeness: effectiveToolCompleteness,
        },
        turnRuntime,
        toolHadGap,
        observedAt,
      );

      if (event.status === "started") {
        this.#appendMilestoneSafely({
          sessionId: session.sessionId,
          turnId: turn.turnId,
          kind: "tool.started",
          observedAt,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          summary: `Tool ${event.toolName} started`,
        });
      } else if (isEndStatus) {
        const outputLen =
          event.outputText !== undefined
            ? Buffer.byteLength(event.outputText, "utf8")
            : event.outputPayload !== undefined
              ? Buffer.byteLength(JSON.stringify(event.outputPayload), "utf8")
              : undefined;
        this.#appendMilestoneSafely({
          sessionId: session.sessionId,
          turnId: turn.turnId,
          kind: "tool.ended",
          observedAt,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          completeness: effectiveToolCompleteness,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(outputLen !== undefined ? { byteLength: outputLen } : {}),
          summary: `Tool ${event.toolName} ${event.status} (${effectiveToolCompleteness})`,
        });
      }
      if (toolHadGap) {
        const message = `Tool ${event.toolName} output omitted due to insufficient storage capacity`;
        recordRuntimeObservationGap(turnRuntime.observationGaps, {
          scope: "transcript",
          code: "transcript_capacity_gap",
          message,
          ...(event.omittedBytes !== undefined
            ? { omittedBytes: event.omittedBytes }
            : {}),
        });
        this.#appendMilestoneSafely({
          sessionId: session.sessionId,
          turnId: turn.turnId,
          kind: "transcript.gap_detected",
          observedAt,
          completeness: "missing_gap",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          summary: message,
        });
      }
      return;
    }

    // transcript_item
    const observedAt = event.observedAt ?? new Date().toISOString();
    const attachmentBytes =
      event.attachment?.delivery === "inline_bytes" &&
      event.attachment.bytesBase64 !== undefined
        ? Buffer.from(event.attachment.bytesBase64, "base64")
        : undefined;

    const appended = this.#storage.appendTranscriptEntry({
      sessionId: session.sessionId,
      turnId: turn.turnId,
      observedAt,
      source: "harness",
      harness: session.executionTarget.harness,
      ...(resolvedHarnessVersion !== undefined
        ? { harnessVersion: resolvedHarnessVersion }
        : {}),
      kind: event.itemKind,
      ...(event.nativeType !== undefined
        ? { nativeType: event.nativeType }
        : {}),
      ...(event.nativeItemId !== undefined
        ? { nativeItemId: event.nativeItemId }
        : {}),
      ...(event.toolCallId !== undefined
        ? { toolCallId: event.toolCallId }
        : {}),
      ...(event.parentToolCallId !== undefined
        ? { parentToolCallId: event.parentToolCallId }
        : {}),
      role: event.role,
      ...(event.contentText !== undefined
        ? { contentText: event.contentText }
        : {}),
      completeness: event.completeness,
      ...(event.omittedBytes !== undefined
        ? { omittedBytes: event.omittedBytes }
        : {}),
      ...(event.summary !== undefined ? { summary: event.summary } : {}),
      ...(event.nativePayload !== undefined
        ? { nativePayload: event.nativePayload }
        : {}),
      ...(event.extraFields !== undefined
        ? { extraFields: event.extraFields }
        : {}),
      ...(event.attachment !== undefined
        ? {
            attachment: {
              ...(event.attachment.attachmentId !== undefined
                ? { attachmentId: event.attachment.attachmentId }
                : {}),
              delivery: event.attachment.delivery,
              ...(event.attachment.mediaType !== undefined
                ? { mediaType: event.attachment.mediaType }
                : {}),
              ...(event.attachment.originalName !== undefined
                ? { originalName: event.attachment.originalName }
                : {}),
              ...(attachmentBytes !== undefined
                ? { bytes: attachmentBytes }
                : {}),
              ...(event.attachment.externalUri !== undefined
                ? { externalUri: event.attachment.externalUri }
                : {}),
            },
          }
        : {}),
    });

    if (
      event.itemKind === "native_other" &&
      event.extraFields?.targetDivergence === true
    ) {
      const divergence = detectTargetDivergence(
        turn.requestedTarget,
        turnRuntime.observedTarget,
      );
      if (divergence !== undefined) {
        turnRuntime.confirmedDivergence = divergence;
        try {
          this.#storage.updateObservedTarget(
            session.sessionId,
            turn.turnId,
            turnRuntime.observedTarget ?? divergence.observed,
            divergence,
          );
        } catch (error) {
          if (!isDiskFullError(error)) {
            throw error;
          }
        }
        this.#recordAndEmitDivergence(
          session.sessionId,
          turn.turnId,
          divergence,
          turnRuntime,
        );
      }
    }

    if (event.itemKind === "gap" || appended.degradedToGap) {
      turnRuntime.hasTranscriptGap = true;
      const message = appended.degradedToGap
        ? "Transcript content omitted due to insufficient storage capacity"
        : (event.summary ?? "Transcript gap detected");
      const omittedBytes =
        event.omittedBytes ??
        (appended.degradedToGap && event.contentText !== undefined
          ? Buffer.byteLength(event.contentText, "utf8")
          : undefined);
      recordRuntimeObservationGap(turnRuntime.observationGaps, {
        scope: "transcript",
        code: appended.degradedToGap
          ? "transcript_capacity_gap"
          : "transcript_gap",
        message,
        ...(omittedBytes !== undefined && omittedBytes > 0
          ? { omittedBytes }
          : {}),
      });
      this.#appendMilestoneSafely({
        sessionId: session.sessionId,
        turnId: turn.turnId,
        kind: "transcript.gap_detected",
        observedAt,
        completeness: "missing_gap",
        summary: message,
      });
    } else if (
      event.itemKind === "assistant_message" &&
      (event.role === "final" || event.role === "standalone")
    ) {
      const byteLength =
        event.contentText !== undefined
          ? Buffer.byteLength(event.contentText, "utf8")
          : 0;
      this.#appendMilestoneSafely({
        sessionId: session.sessionId,
        turnId: turn.turnId,
        kind: "message.completed",
        observedAt,
        byteLength,
        completeness: event.completeness,
        summary: summarizeTranscriptItem({
          itemKind: event.itemKind,
          ...(event.summary !== undefined ? { summary: event.summary } : {}),
          completeness: event.completeness,
          byteLength,
        }),
      });
    }
  }

  async listSessions(query: SessionListQuery): Promise<ListSessionsOutcome> {
    const allRepos = query.allRepos === "true";
    const effectiveIncludeClosed =
      query.includeClosed === "true" ||
      query.status === "closed" ||
      query.status === "aborted";

    if (allRepos && query.cwd !== undefined) {
      return {
        ok: false,
        error: {
          status: 400,
          body: {
            code: "CONFLICTING_OPTIONS",
            message: "`cwd` cannot be combined with `allRepos=true`.",
          },
        },
      };
    }

    let resolvedCwd: string | undefined;
    if (!allRepos) {
      if (query.cwd === undefined) {
        return {
          ok: false,
          error: {
            status: 400,
            body: {
              code: "INVALID_ARGUMENT",
              message: "`cwd` is required unless `allRepos=true`.",
            },
          },
        };
      }
      resolvedCwd = resolveExistingDirectory(query.cwd);
      if (resolvedCwd === undefined) {
        return {
          ok: false,
          error: {
            status: 422,
            body: {
              code: "INVALID_CWD",
              message: `Working directory does not exist or is not a directory: ${query.cwd}`,
            },
          },
        };
      }
    }

    const repoRoot =
      !allRepos && resolvedCwd !== undefined
        ? await resolveMainRepoRoot(resolvedCwd)
        : undefined;

    const unknownOwnerships = this.#storage.listUnknownTurnOwnerships();
    if (unknownOwnerships.length > 0) {
      await this.reverifyUnknownTurns(
        unknownOwnerships.map((ownership) => ownership.turnId),
      );
    }

    const listQuery = {
      ...(repoRoot !== undefined ? { repoRoot } : {}),
      ...(resolvedCwd !== undefined ? { requestedCwd: resolvedCwd } : {}),
      allRepos,
      includeClosed: effectiveIncludeClosed,
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.harness !== undefined ? { harness: query.harness } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
    };
    const page = this.#storage.listSessionsPage(listQuery);
    if (!page.ok) {
      return {
        ok: false,
        error: {
          status: 400,
          body: { code: page.code, message: page.message },
        },
      };
    }

    return {
      ok: true,
      body: {
        items: [...page.items],
        ...(page.nextCursor !== undefined
          ? { nextCursor: page.nextCursor }
          : {}),
      },
    };
  }

  /**
   * Lists paginated turn summaries for `sessionId`, re-verifying any live `unknown`
   * turn ownership in that session before reading the SQLite page.
   */
  async listTurns(
    sessionId: string,
    query: PaginationQuery,
  ): Promise<
    | { readonly ok: true; readonly body: TurnsPageResponse }
    | {
        readonly ok: false;
        readonly error: {
          readonly status: 400 | 404;
          readonly body: DaemonErrorBody;
        };
      }
  > {
    if (this.#storage.getSessionHeader(sessionId) === undefined) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "SESSION_NOT_FOUND",
            message: `Session '${sessionId}' not found.`,
          },
        },
      };
    }
    const unknownTurn =
      this.#storage.getUnknownTurnOwnershipForSession(sessionId);
    if (unknownTurn !== undefined) {
      await this.reverifyUnknownTurns([unknownTurn.turnId]);
    }
    const page = this.#storage.listTurnsPage({
      sessionId,
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
    });
    if (!page.ok) {
      return {
        ok: false,
        error: {
          status: page.status,
          body: { code: page.code, message: page.message },
        },
      };
    }
    const session = this.#storage.getSession(sessionId);
    return {
      ok: true,
      body: {
        sessionId: page.sessionId,
        items: [...page.items],
        ...(page.nextCursor !== undefined
          ? { nextCursor: page.nextCursor }
          : {}),
        ...(session !== undefined
          ? { archiveSync: this.#resolveSessionArchiveSyncStatus(session) }
          : {}),
      },
    };
  }

  async getSessionStatusLive(
    sessionId: string,
  ): Promise<SessionStatusResponse | undefined> {
    let existing = this.#storage.getSession(sessionId);
    if (existing === undefined) {
      return undefined;
    }
    const unknownTurn =
      this.#storage.getUnknownTurnOwnershipForSession(sessionId);
    if (unknownTurn !== undefined) {
      await this.reverifyUnknownTurns([unknownTurn.turnId]);
      existing = this.#storage.getSession(sessionId);
      if (existing === undefined) {
        return undefined;
      }
    }
    const status = this.#storage.getSessionStatus(sessionId);
    if (status === undefined) {
      return undefined;
    }
    return {
      kind: "session",
      session: status.session,
      workspaceScope: "session",
      ...(status.latestTurn !== undefined
        ? { latestTurn: status.latestTurn }
        : {}),
      ...this.#buildUnknownMetadata(status.latestTurn),
      toolCallsCount: status.toolCallsCount,
      transcriptGapsCount: status.transcriptGapsCount,
      archiveSync: this.#resolveSessionArchiveSyncStatus(status.session),
    };
  }

  async getTurnStatusLive(
    turnId: string,
  ): Promise<TurnStatusResponse | undefined> {
    let existingTurn = this.#storage.getTurn(turnId);
    if (existingTurn === undefined) {
      return undefined;
    }
    if (existingTurn.status === "unknown") {
      await this.reverifyUnknownTurns([turnId]);
      existingTurn = this.#storage.getTurn(turnId);
      if (existingTurn === undefined) {
        return undefined;
      }
    }
    const existingSession = this.#storage.getSession(existingTurn.sessionId);
    if (existingSession === undefined) {
      return undefined;
    }
    const status = this.#storage.getTurnStatus(turnId);
    if (status === undefined) {
      return undefined;
    }
    return {
      kind: "turn",
      session: status.session,
      workspaceScope: "session",
      turn: status.turn,
      ...this.#buildUnknownMetadata(status.turn),
      toolCallsCount: status.toolCallsCount,
      archiveSync: this.#resolveSessionArchiveSyncStatus(status.session),
    };
  }

  #resolveSessionArchiveSyncStatus(
    session: AgentSession,
  ): SessionArchiveSyncStatus {
    if (session.archiveMode !== "hub" || session.archiveHubUrl === undefined) {
      return this.#storage.getSessionArchiveSyncStatus(session.sessionId);
    }
    const auth = this.resolveHubAuth(session.archiveHubUrl);
    return this.#storage.getSessionArchiveSyncStatus(session.sessionId, {
      authAvailable: auth.token !== null,
    });
  }

  #buildUnknownMetadata(turn: Turn | undefined): {
    readonly unknownReason?: TurnUnknownReason;
    readonly unknownDetail?: string;
  } {
    if (turn === undefined || turn.status !== "unknown") {
      return {};
    }
    const ownership = this.#storage.getTurnOwnership(turn.turnId);
    if (ownership === undefined) {
      return {};
    }
    return {
      ...(ownership.unknownReason !== undefined
        ? { unknownReason: ownership.unknownReason }
        : {}),
      ...(ownership.unknownDetail !== undefined
        ? { unknownDetail: ownership.unknownDetail }
        : {}),
    };
  }

  listSessionTranscriptChecked(
    sessionId: string,
    query: TranscriptPageQuery,
  ):
    | { readonly ok: true; readonly body: TranscriptPageResponse }
    | {
        readonly ok: false;
        readonly error: {
          readonly status: 400 | 404 | 409;
          readonly body: DaemonErrorBody;
        };
      } {
    if (this.#storage.getSession(sessionId) === undefined) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "SESSION_NOT_FOUND",
            message: `Session '${sessionId}' not found.`,
          },
        },
      };
    }
    if (query.turnId !== undefined) {
      const turn = this.#storage.getTurn(query.turnId);
      if (turn === undefined) {
        return {
          ok: false,
          error: {
            status: 404,
            body: {
              code: "TURN_NOT_FOUND",
              message: `Turn '${query.turnId}' not found.`,
            },
          },
        };
      }
      if (turn.sessionId !== sessionId) {
        return {
          ok: false,
          error: {
            status: 409,
            body: {
              code: "TURN_SESSION_MISMATCH",
              message: `Turn '${query.turnId}' belongs to session '${turn.sessionId}', not '${sessionId}'.`,
              existingSessionId: turn.sessionId,
              existingTurnId: query.turnId,
            },
          },
        };
      }
    }
    const result = this.#storage.listTranscriptPage({
      scope: query.turnId !== undefined ? "turn" : "session",
      sessionId,
      ...(query.turnId !== undefined ? { turnId: query.turnId } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
    });
    if (!result.ok) {
      return {
        ok: false,
        error: {
          status: 400,
          body: {
            code: result.code,
            message: result.message,
          },
        },
      };
    }
    return { ok: true, body: result.page };
  }

  listTurnTranscriptChecked(
    turnId: string,
    query: PaginationQuery,
  ):
    | { readonly ok: true; readonly body: TranscriptPageResponse }
    | {
        readonly ok: false;
        readonly error: {
          readonly status: 400 | 404;
          readonly body: DaemonErrorBody;
        };
      } {
    const turn = this.#storage.getTurn(turnId);
    if (turn === undefined) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "TURN_NOT_FOUND",
            message: `Turn '${turnId}' not found.`,
          },
        },
      };
    }
    const result = this.#storage.listTranscriptPage({
      scope: "turn",
      sessionId: turn.sessionId,
      turnId,
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
    });
    if (!result.ok) {
      return {
        ok: false,
        error: {
          status: 400,
          body: {
            code: result.code,
            message: result.message,
          },
        },
      };
    }
    return { ok: true, body: result.page };
  }

  listSessionToolCallsChecked(
    sessionId: string,
    query: PaginationQuery,
  ):
    | { readonly ok: true; readonly body: ToolsPageResponse }
    | {
        readonly ok: false;
        readonly error: {
          readonly status: 400 | 404;
          readonly body: DaemonErrorBody;
        };
      } {
    if (this.#storage.getSession(sessionId) === undefined) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "SESSION_NOT_FOUND",
            message: `Session '${sessionId}' not found.`,
          },
        },
      };
    }
    const result = this.#storage.listToolCallsPage({
      scope: "session",
      sessionId,
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
    });
    if (!result.ok) {
      return {
        ok: false,
        error: {
          status: 400,
          body: {
            code: result.code,
            message: result.message,
          },
        },
      };
    }
    return { ok: true, body: result.page };
  }

  listTurnToolCallsChecked(
    turnId: string,
    query: PaginationQuery,
  ):
    | { readonly ok: true; readonly body: ToolsPageResponse }
    | {
        readonly ok: false;
        readonly error: {
          readonly status: 400 | 404;
          readonly body: DaemonErrorBody;
        };
      } {
    const turn = this.#storage.getTurn(turnId);
    if (turn === undefined) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "TURN_NOT_FOUND",
            message: `Turn '${turnId}' not found.`,
          },
        },
      };
    }
    const result = this.#storage.listToolCallsPage({
      scope: "turn",
      sessionId: turn.sessionId,
      turnId,
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
    });
    if (!result.ok) {
      return {
        ok: false,
        error: {
          status: 400,
          body: {
            code: result.code,
            message: result.message,
          },
        },
      };
    }
    return { ok: true, body: result.page };
  }

  getSessionToolCallDetailChecked(
    sessionId: string,
    toolCallId: string,
  ):
    | { readonly ok: true; readonly body: ToolCallDetailResponse }
    | {
        readonly ok: false;
        readonly error: {
          readonly status: 404;
          readonly body: DaemonErrorBody;
        };
      } {
    if (this.#storage.getSession(sessionId) === undefined) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "SESSION_NOT_FOUND",
            message: `Session '${sessionId}' not found.`,
          },
        },
      };
    }
    const outcome = this.#storage.getToolCallDetail({
      sessionId,
      toolCallId,
    });
    if (outcome.kind !== "ok") {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "TOOL_CALL_NOT_FOUND",
            message: `Tool call '${toolCallId}' not found in session '${sessionId}'.`,
            sessionId,
            toolCallId,
          },
        },
      };
    }
    return { ok: true, body: outcome.detail };
  }

  getTurnToolCallDetailChecked(
    turnId: string,
    toolCallId: string,
  ):
    | { readonly ok: true; readonly body: ToolCallDetailResponse }
    | {
        readonly ok: false;
        readonly error: {
          readonly status: 404 | 409;
          readonly body: DaemonErrorBody;
        };
      } {
    const turn = this.#storage.getTurn(turnId);
    if (turn === undefined) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "TURN_NOT_FOUND",
            message: `Turn '${turnId}' not found.`,
          },
        },
      };
    }
    const outcome = this.#storage.getToolCallDetail({
      sessionId: turn.sessionId,
      turnId,
      toolCallId,
    });
    if (outcome.kind === "tool_call_not_found") {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "TOOL_CALL_NOT_FOUND",
            message: `Tool call '${toolCallId}' not found in turn '${turnId}'.`,
            sessionId: turn.sessionId,
            turnId,
            toolCallId,
          },
        },
      };
    }
    if (outcome.kind === "turn_mismatch") {
      return {
        ok: false,
        error: {
          status: 409,
          body: {
            code: "TOOL_CALL_TURN_MISMATCH",
            message: `Tool call '${toolCallId}' belongs to turn '${outcome.actualTurnId}', not '${turnId}'.`,
            sessionId: outcome.sessionId,
            existingTurnId: outcome.actualTurnId,
            turnId,
            toolCallId,
          },
        },
      };
    }
    return { ok: true, body: outcome.detail };
  }

  getTranscriptRecordChecked(
    entryId: string,
    sessionId?: string,
  ):
    | { readonly ok: true; readonly body: TranscriptRecord }
    | {
        readonly ok: false;
        readonly error: {
          readonly status: 404 | 409;
          readonly body: DaemonErrorBody;
        };
      } {
    if (
      sessionId !== undefined &&
      this.#storage.getSession(sessionId) === undefined
    ) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "SESSION_NOT_FOUND",
            message: `Session '${sessionId}' not found.`,
          },
        },
      };
    }
    const record = this.#storage.getTranscriptRecord(entryId);
    if (record === undefined) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "TRANSCRIPT_ENTRY_NOT_FOUND",
            message: `Transcript entry '${entryId}' not found.`,
          },
        },
      };
    }
    if (sessionId !== undefined && record.sessionId !== sessionId) {
      return {
        ok: false,
        error: {
          status: 409,
          body: {
            code: "ENTRY_SESSION_MISMATCH",
            message: `Transcript entry '${entryId}' belongs to session '${record.sessionId}', not '${sessionId}'.`,
            existingSessionId: record.sessionId,
          },
        },
      };
    }
    return { ok: true, body: record };
  }

  getAttachmentContentChecked(
    attachmentId: string,
    sessionId?: string,
  ):
    | {
        readonly ok: true;
        readonly found: {
          readonly sessionId: string;
          readonly turnId?: string;
          readonly attachment: TranscriptAttachmentRef;
          readonly bytes?: Uint8Array;
        };
      }
    | {
        readonly ok: false;
        readonly error: {
          readonly status: 404 | 409;
          readonly body: DaemonErrorBody;
        };
      } {
    if (
      sessionId !== undefined &&
      this.#storage.getSession(sessionId) === undefined
    ) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "SESSION_NOT_FOUND",
            message: `Session '${sessionId}' not found.`,
          },
        },
      };
    }
    const found = this.#storage.getAttachmentContent(attachmentId);
    if (found === undefined) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "ATTACHMENT_NOT_FOUND",
            message: `Attachment '${attachmentId}' not found.`,
          },
        },
      };
    }
    if (sessionId !== undefined && found.sessionId !== sessionId) {
      return {
        ok: false,
        error: {
          status: 409,
          body: {
            code: "ATTACHMENT_SESSION_MISMATCH",
            message: `Attachment '${attachmentId}' belongs to session '${found.sessionId}', not '${sessionId}'.`,
            existingSessionId: found.sessionId,
          },
        },
      };
    }
    return { ok: true, found };
  }

  listSessionLedgerChecked(
    sessionId: string,
    query: PaginationQuery,
  ):
    | { readonly ok: true; readonly body: LedgerPageResponse }
    | {
        readonly ok: false;
        readonly error: {
          readonly status: 400 | 404;
          readonly body: DaemonErrorBody;
        };
      } {
    if (this.#storage.getSession(sessionId) === undefined) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "SESSION_NOT_FOUND",
            message: `Session '${sessionId}' not found.`,
          },
        },
      };
    }
    const result = this.#storage.listUsageLedgerPage({
      scope: "session",
      sessionId,
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
    });
    if (!result.ok) {
      return {
        ok: false,
        error: {
          status: 400,
          body: {
            code: result.code,
            message: result.message,
          },
        },
      };
    }
    return { ok: true, body: result.page };
  }

  listTurnLedgerChecked(
    turnId: string,
    query: PaginationQuery,
  ):
    | { readonly ok: true; readonly body: LedgerPageResponse }
    | {
        readonly ok: false;
        readonly error: {
          readonly status: 400 | 404;
          readonly body: DaemonErrorBody;
        };
      } {
    const turn = this.#storage.getTurn(turnId);
    if (turn === undefined) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "TURN_NOT_FOUND",
            message: `Turn '${turnId}' not found.`,
          },
        },
      };
    }
    const result = this.#storage.listUsageLedgerPage({
      scope: "turn",
      sessionId: turn.sessionId,
      turnId,
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
    });
    if (!result.ok) {
      return {
        ok: false,
        error: {
          status: 400,
          body: {
            code: result.code,
            message: result.message,
          },
        },
      };
    }
    return { ok: true, body: result.page };
  }

  /**
   * Re-verifies any unknown turn ownership for `sessionId` and returns an
   * iterator of locally stored portable export records.
   */
  async prepareSessionExport(sessionId: string): Promise<
    | {
        readonly ok: true;
        readonly records: Generator<PortableExportRecord, void, void>;
      }
    | {
        readonly ok: false;
        readonly error: {
          readonly status: 404;
          readonly body: DaemonErrorBody;
        };
      }
  > {
    if (this.#storage.getSession(sessionId) === undefined) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "SESSION_NOT_FOUND",
            message: `Session '${sessionId}' not found.`,
          },
        },
      };
    }

    const unknownTurn =
      this.#storage.getUnknownTurnOwnershipForSession(sessionId);
    if (unknownTurn !== undefined) {
      await this.reverifyUnknownTurns([unknownTurn.turnId]);
      if (this.#storage.getSession(sessionId) === undefined) {
        return {
          ok: false,
          error: {
            status: 404,
            body: {
              code: "SESSION_NOT_FOUND",
              message: `Session '${sessionId}' not found.`,
            },
          },
        };
      }
    }

    return {
      ok: true,
      records: this.#storage.iterateSessionExportRecords(sessionId),
    };
  }

  getActiveWaiterTurnIds(): readonly string[] {
    const active: string[] = [];
    for (const [turnId, waiters] of this.#turnWaiters.entries()) {
      if (waiters.size > 0) {
        active.push(turnId);
      }
    }
    return active;
  }

  async waitForTurns(
    input: WaitRequest,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly body: WaitResponse }
    | { readonly ok: false; readonly error: CoordinatorHttpError }
  > {
    const resolvedTurnIds: string[] = [];
    const seen = new Set<string>();
    const addResolved = (turnId: string) => {
      if (!seen.has(turnId)) {
        seen.add(turnId);
        resolvedTurnIds.push(turnId);
      }
    };
    for (const target of input.targets) {
      const directTurn = this.#storage.getTurnHeader(target);
      if (directTurn !== undefined) {
        addResolved(directTurn.turnId);
        continue;
      }
      const sessionHeader = this.#storage.getSessionHeader(target);
      if (sessionHeader !== undefined) {
        const latestTurn = this.#storage.getLatestTurnForSession(
          sessionHeader.sessionId,
        );
        if (latestTurn !== undefined) {
          addResolved(latestTurn.turnId);
          continue;
        }
        return {
          ok: false,
          error: {
            status: 409,
            body: {
              code: "NO_TURNS_IN_SESSION",
              message: `Session '${sessionHeader.sessionId}' has no turns to wait for.`,
              existingSessionId: sessionHeader.sessionId,
            },
          },
        };
      }
      return {
        ok: false,
        error: {
          status: 404,
          body: target.startsWith("ses_")
            ? {
                code: "SESSION_NOT_FOUND",
                message: `Session '${target}' not found.`,
              }
            : target.startsWith("trn_")
              ? {
                  code: "TURN_NOT_FOUND",
                  message: `Turn '${target}' not found.`,
                }
              : {
                  code: "TURN_OR_SESSION_NOT_FOUND",
                  message: `No turn or session found for target '${target}'.`,
                },
        },
      };
    }

    const evaluate = (): WaitResponse & {
      readonly hasPendingRunning: boolean;
    } => {
      const turns = this.#storage.getTurnsForIds(resolvedTurnIds);
      const terminalCount = turns.filter((t) =>
        isTerminalTurnStatus(t.status),
      ).length;
      const unknownTurnIds = turns
        .filter((t) => t.status === "unknown")
        .map((t) => t.turnId);
      const unknownReasons: Record<string, string> = {};
      for (const turnId of unknownTurnIds) {
        const ownership = this.#storage.getTurnOwnership(turnId);
        const reasonText = ownership?.unknownDetail ?? ownership?.unknownReason;
        if (reasonText !== undefined) {
          unknownReasons[turnId] = reasonText;
        }
      }
      const pendingTurnIds = turns
        .filter((t) => t.status === "running" || t.status === "stopping")
        .map((t) => t.turnId);
      const hasPendingRunning = pendingTurnIds.length > 0;

      const satisfied =
        input.mode === "all"
          ? terminalCount === turns.length
          : terminalCount > 0;
      const blockedByUnknown = isWaitBlockedByUnknown({
        satisfied,
        mode: input.mode,
        unknownTurnIds,
        hasPendingRunning,
      });
      const archiveSyncBySessionId: Record<string, SessionArchiveSyncStatus> =
        {};
      for (const turn of turns) {
        if (archiveSyncBySessionId[turn.sessionId] !== undefined) {
          continue;
        }
        const session = this.#storage.getSession(turn.sessionId);
        if (session !== undefined) {
          archiveSyncBySessionId[turn.sessionId] =
            this.#resolveSessionArchiveSyncStatus(session);
        }
      }

      return {
        satisfied,
        mode: input.mode,
        turns: [...turns],
        unknownTurnIds,
        ...(Object.keys(unknownReasons).length > 0 ? { unknownReasons } : {}),
        pendingTurnIds,
        blockedByUnknown,
        timedOut: false,
        ...(Object.keys(archiveSyncBySessionId).length > 0
          ? { archiveSyncBySessionId }
          : {}),
        hasPendingRunning,
      };
    };

    const reverifiedUnknownIds = new Set<string>();
    const deadline = Date.now() + (input.timeoutMs ?? 60_000);

    let resolveWaitTracking!: () => void;
    const trackedWait = new Promise<void>((resolve) => {
      resolveWaitTracking = resolve;
    });
    this.#activeTurnWaits.add(trackedWait);

    try {
      while (true) {
        if (signal?.aborted || this.#shuttingDown) {
          return {
            ok: true,
            body: buildWaitBody(evaluate(), false),
          };
        }

        const unverifiedUnknowns = this.#storage
          .getTurnsForIds(resolvedTurnIds)
          .filter(
            (t) =>
              t.status === "unknown" && !reverifiedUnknownIds.has(t.turnId),
          )
          .map((t) => t.turnId);
        if (unverifiedUnknowns.length > 0) {
          for (const id of unverifiedUnknowns) {
            reverifiedUnknownIds.add(id);
          }
          await this.reverifyUnknownTurns(unverifiedUnknowns);
        }

        const currentState = evaluate();
        if (shouldReturnWaitImmediately(currentState)) {
          return {
            ok: true,
            body: buildWaitBody(currentState, false),
          };
        }

        if (signal?.aborted || this.#shuttingDown) {
          return {
            ok: true,
            body: buildWaitBody(currentState, false),
          };
        }

        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          return {
            ok: true,
            body: buildWaitBody(currentState, true),
          };
        }

        let didTimeout = false;
        await new Promise<void>((resolve) => {
          let done = false;
          const cleanups: (() => void)[] = [];

          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", finish);
            for (const fn of cleanups) {
              fn();
            }
            resolve();
          };

          const check = () => {
            if (signal?.aborted || this.#shuttingDown) {
              finish();
              return;
            }
            const state = evaluate();
            if (shouldReturnWaitImmediately(state)) {
              finish();
            }
          };

          const timer = setTimeout(() => {
            didTimeout = true;
            finish();
          }, remainingMs);
          timer.unref();
          signal?.addEventListener("abort", finish, { once: true });

          const waiter: TurnWaiter = {
            check,
            forceFinish: finish,
          };

          for (const turnId of resolvedTurnIds) {
            let set = this.#turnWaiters.get(turnId);
            if (set === undefined) {
              set = new Set();
              this.#turnWaiters.set(turnId, set);
            }
            set.add(waiter);
            cleanups.push(() => {
              set.delete(waiter);
              if (set.size === 0) {
                this.#turnWaiters.delete(turnId);
              }
            });
          }

          if (signal?.aborted || this.#shuttingDown) {
            finish();
            return;
          }

          // Re-check after registering listeners to eliminate missed wakeups.
          check();
        });

        if (signal?.aborted || this.#shuttingDown) {
          return {
            ok: true,
            body: buildWaitBody(evaluate(), false),
          };
        }

        if (didTimeout) {
          const afterTimeout = evaluate();
          const hasUnverifiedUnknown = afterTimeout.unknownTurnIds.some(
            (id) => !reverifiedUnknownIds.has(id),
          );
          if (!hasUnverifiedUnknown) {
            if (shouldReturnWaitImmediately(afterTimeout)) {
              return {
                ok: true,
                body: buildWaitBody(afterTimeout, false),
              };
            }
            return {
              ok: true,
              body: buildWaitBody(afterTimeout, true),
            };
          }
        }
      }
    } finally {
      this.#activeTurnWaits.delete(trackedWait);
      resolveWaitTracking();
    }
  }

  async interrupt(request: InterruptRequest): Promise<
    | { readonly ok: true; readonly body: InterruptResponse }
    | {
        readonly ok: false;
        readonly error: {
          readonly status: 400 | CoordinatorHttpError["status"];
          readonly body: CoordinatorHttpError["body"];
        };
      }
  > {
    if (
      request.id !== undefined &&
      request.sessionId !== undefined &&
      request.id !== request.sessionId
    ) {
      return {
        ok: false,
        error: {
          status: 400,
          body: {
            code: "INVALID_ARGUMENT",
            message: "Cannot combine differing 'id' and 'sessionId' values.",
          },
        },
      };
    }

    if (
      request.id === undefined &&
      request.sessionId === undefined &&
      request.turnId === undefined
    ) {
      return {
        ok: false,
        error: {
          status: 400,
          body: {
            code: "INVALID_ARGUMENT",
            message: "Specify 'id', 'sessionId', or 'turnId'.",
          },
        },
      };
    }

    // When turnId is paired with sessionId or generic id, verify both exist and match in the kernel.
    if (request.turnId !== undefined) {
      let matchedSession: AgentSession | undefined;
      let matchedTurn: Turn | undefined;

      if (request.sessionId !== undefined) {
        matchedSession = this.#storage.getSession(request.sessionId);
        if (matchedSession === undefined) {
          return {
            ok: false,
            error: {
              status: 404,
              body: {
                code: "SESSION_NOT_FOUND",
                message: `Session '${request.sessionId}' not found.`,
              },
            },
          };
        }
      } else if (request.id !== undefined) {
        matchedSession = this.#storage.getSession(request.id);
        matchedTurn =
          matchedSession === undefined
            ? this.#storage.getTurn(request.id)
            : undefined;
        if (matchedSession === undefined && matchedTurn === undefined) {
          return {
            ok: false,
            error: {
              status: 404,
              body: {
                code: "TURN_OR_SESSION_NOT_FOUND",
                message: `No turn or session found for '${request.id}'.`,
              },
            },
          };
        }
      }

      if (matchedSession !== undefined || matchedTurn !== undefined) {
        const turn = this.#storage.getTurn(request.turnId);
        if (turn === undefined) {
          return {
            ok: false,
            error: {
              status: 404,
              body: {
                code: "TURN_NOT_FOUND",
                message: `Turn '${request.turnId}' not found.`,
              },
            },
          };
        }
        if (
          matchedSession !== undefined &&
          turn.sessionId !== matchedSession.sessionId
        ) {
          return {
            ok: false,
            error: {
              status: 409,
              body: {
                code: "TURN_SESSION_MISMATCH",
                message: `Turn '${turn.turnId}' belongs to session '${turn.sessionId}', not '${matchedSession.sessionId}'.`,
                existingSessionId: matchedSession.sessionId,
              },
            },
          };
        }
        if (matchedTurn !== undefined && matchedTurn.turnId !== turn.turnId) {
          return {
            ok: false,
            error: {
              status: 409,
              body: {
                code: "TARGET_MISMATCH",
                message: `Target turn '${matchedTurn.turnId}' does not match turn '${turn.turnId}'.`,
                existingTurnId: turn.turnId,
              },
            },
          };
        }
      }
      return this.interruptTurn(request.turnId);
    }

    if (request.sessionId !== undefined) {
      return this.interruptSession(request.sessionId);
    }

    return this.interruptByTarget(request.id ?? "");
  }

  async interruptSession(
    sessionId: string,
  ): Promise<
    | { readonly ok: true; readonly body: InterruptResponse }
    | { readonly ok: false; readonly error: CoordinatorHttpError }
  > {
    const session = this.#storage.getSession(sessionId);
    if (session === undefined) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "SESSION_NOT_FOUND",
            message: `Session '${sessionId}' not found.`,
          },
        },
      };
    }
    const activeTurn = this.#storage.getActiveTurnForSession(session.sessionId);
    const pinnedTurn =
      activeTurn ?? this.#storage.getLatestTurnForSession(session.sessionId);
    if (pinnedTurn === undefined) {
      return {
        ok: false,
        error: {
          status: 409,
          body: {
            code: "NO_ACTIVE_TURN",
            message: `Session '${session.sessionId}' has no turns to interrupt.`,
            existingSessionId: session.sessionId,
          },
        },
      };
    }
    return this.interruptTurn(pinnedTurn.turnId);
  }

  async interruptByTarget(
    targetId: string,
  ): Promise<
    | { readonly ok: true; readonly body: InterruptResponse }
    | { readonly ok: false; readonly error: CoordinatorHttpError }
  > {
    const directTurn = this.#storage.getTurn(targetId);
    if (directTurn !== undefined) {
      return this.interruptTurn(directTurn.turnId);
    }
    const session = this.#storage.getSession(targetId);
    if (session === undefined) {
      return {
        ok: false,
        error: {
          status: 404,
          body: {
            code: "TURN_OR_SESSION_NOT_FOUND",
            message: `No turn or session found for '${targetId}'.`,
          },
        },
      };
    }
    return this.interruptSession(session.sessionId);
  }

  async interruptTurn(
    turnId: string,
  ): Promise<
    | { readonly ok: true; readonly body: InterruptResponse }
    | { readonly ok: false; readonly error: CoordinatorHttpError }
  > {
    return await this.#trackStorageOp(async () => {
      let before = this.#storage.getTurn(turnId);
      if (before === undefined) {
        return {
          ok: false,
          error: {
            status: 404,
            body: {
              code: "TURN_NOT_FOUND",
              message: `Turn '${turnId}' not found.`,
            },
          },
        };
      }

      if (before.status === "unknown") {
        await this.reverifyUnknownTurns([turnId]);
        before = this.#storage.getTurn(turnId) ?? before;
        if (
          before.status === "unknown" &&
          this.#inflightTurnPromiseByTurnId.has(turnId)
        ) {
          this.#pendingInterruptTurnIds.add(turnId);
          const adapter = this.#adapters.get(before.requestedTarget.harness);
          if (adapter !== undefined) {
            await adapter.interruptTurn(turnId);
          }
          before = this.#storage.getTurn(turnId) ?? before;
        }
        return {
          ok: true,
          body: {
            turnId: before.turnId,
            sessionId: before.sessionId,
            status: before.status,
          },
        };
      }

      if (isTerminalTurnStatus(before.status)) {
        return {
          ok: true,
          body: {
            turnId: before.turnId,
            sessionId: before.sessionId,
            status: before.status,
          },
        };
      }

      const updated = this.#storage.markTurnStopping(turnId) ?? before;
      if (
        isTerminalTurnStatus(updated.status) ||
        updated.status === "unknown"
      ) {
        return {
          ok: true,
          body: {
            turnId: updated.turnId,
            sessionId: updated.sessionId,
            status: updated.status,
          },
        };
      }

      this.#pendingInterruptTurnIds.add(turnId);
      if (before.status === "running" && updated.status === "stopping") {
        this.#notifySessionMilestones(updated.sessionId);
      }

      const adapter = this.#adapters.get(before.requestedTarget.harness);
      if (adapter !== undefined) {
        await adapter.interruptTurn(turnId);
      }

      const latest = this.#storage.getTurn(turnId) ?? updated;
      return {
        ok: true,
        body: {
          turnId: latest.turnId,
          sessionId: latest.sessionId,
          status: latest.status,
        },
      };
    });
  }

  getMilestones(
    sessionId: string,
    options: {
      readonly turnId?: string;
      readonly tail?: number;
      readonly afterSeq?: number;
    },
  ): readonly MilestoneEvent[] | undefined {
    if (this.#storage.getSessionHeader(sessionId) === undefined) {
      return undefined;
    }
    return this.#storage.getMilestones(sessionId, options);
  }

  getSession(sessionId: string): AgentSession | undefined {
    return this.#storage.getSession(sessionId);
  }

  getSessionHeader(sessionId: string) {
    return this.#storage.getSessionHeader(sessionId);
  }

  getTurnHeader(turnId: string) {
    return this.#storage.getTurnHeader(turnId);
  }

  /**
   * Registers an unbuffered wakeup callback triggered whenever milestones for
   * `sessionId` are persisted in SQLite.
   */
  subscribeMilestoneWakeup(
    sessionId: string,
    onWakeup: () => void,
  ): () => void {
    let wakeups = this.#milestoneWakeups.get(sessionId);
    if (wakeups === undefined) {
      wakeups = new Set();
      this.#milestoneWakeups.set(sessionId, wakeups);
    }
    wakeups.add(onWakeup);
    return () => {
      wakeups.delete(onWakeup);
      if (wakeups.size === 0) {
        this.#milestoneWakeups.delete(sessionId);
      }
    };
  }

  /**
   * Registers an active live milestone SSE stream so controlled shutdown can
   * wake it immediately and wait for its `daemon_stopping` control frame flush.
   */
  registerMilestoneStream(
    sessionId: string,
    onWakeup: () => void,
    streamDone: Promise<void>,
  ): () => void {
    const unsubscribeWakeup = this.subscribeMilestoneWakeup(
      sessionId,
      onWakeup,
    );
    const entry = { wake: onWakeup, done: streamDone };
    this.#activeMilestoneStreams.add(entry);
    return () => {
      this.#activeMilestoneStreams.delete(entry);
      unsubscribeWakeup();
    };
  }

  /**
   * Transitions the coordinator into controlled shutdown, wakes all open
   * milestone subscribers and active turn waiters so they flush and return
   * cleanly, and waits up to `drainTimeoutMs` for them to finish.
   */
  async beginControlledShutdown(drainTimeoutMs = 1000): Promise<void> {
    this.#shuttingDown = true;
    const pendingStreams = [...this.#activeMilestoneStreams];
    for (const entry of pendingStreams) {
      entry.wake();
    }
    for (const wakeups of this.#milestoneWakeups.values()) {
      for (const wake of wakeups) {
        wake();
      }
    }
    this.#forceFinishTurnWaiters();
    const pendingWaits = [...this.#activeTurnWaits];
    if (pendingStreams.length === 0 && pendingWaits.length === 0) {
      return;
    }
    await Promise.race([
      Promise.allSettled([
        ...pendingStreams.map((entry) => entry.done),
        ...pendingWaits,
      ]),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, drainTimeoutMs);
        timer.unref();
      }),
    ]);
  }

  #createManagedWorkerCallbacks() {
    return {
      onWorkerCreated: (info: {
        readonly workerId: string;
        readonly harness: string;
        readonly exclusiveSessionId?: string | undefined;
      }) => {
        const workerToken = `wtok_${randomBytes(24).toString("base64url")}`;
        this.#managedWorkers.set(workerToken, {
          workerId: info.workerId,
          harness: info.harness,
          ...(info.exclusiveSessionId !== undefined
            ? { exclusiveSessionId: info.exclusiveSessionId }
            : {}),
          everServedSessionIds: new Set(),
        });
        this.#workerTokenByWorkerId.set(info.workerId, workerToken);
        return {
          workerToken,
          env: {
            STAR_MANAGED_STATE_DIR: this.#stateDirRealpath,
            STAR_MANAGED_WORKER_ID: info.workerId,
            STAR_MANAGED_WORKER_TOKEN: workerToken,
          },
        };
      },
      onWorkerAttached: (info: {
        readonly workerId: string;
        readonly harness: string;
        readonly sessionId: string;
      }) => {
        const workerToken = this.#workerTokenByWorkerId.get(info.workerId);
        if (workerToken === undefined) {
          return;
        }
        const worker = this.#managedWorkers.get(workerToken);
        if (worker !== undefined) {
          worker.everServedSessionIds.add(info.sessionId);
        }
      },
      onWorkerClosed: (workerId: string) => {
        const workerToken = this.#workerTokenByWorkerId.get(workerId);
        if (workerToken !== undefined) {
          this.#workerTokenByWorkerId.delete(workerId);
          this.#managedWorkers.delete(workerToken);
        }
      },
    };
  }

  #getOrIssueSessionCallerToken(sessionId: string): string {
    const existing = this.#callerTokenBySession.get(sessionId);
    if (existing !== undefined) {
      return existing;
    }
    const token = `ctok_${randomBytes(24).toString("base64url")}`;
    this.#callerTokenBySession.set(sessionId, token);
    this.#sessionCallerTokens.set(token, sessionId);
    return token;
  }

  #revokeSessionManagedAuth(sessionId: string): void {
    const callerToken = this.#callerTokenBySession.get(sessionId);
    if (callerToken !== undefined) {
      this.#callerTokenBySession.delete(sessionId);
      this.#sessionCallerTokens.delete(callerToken);
    }
  }

  #resolveManagedCallerSessionId(
    headers: Headers,
    options: { readonly allowSingleSessionFallback: boolean },
  ): string | undefined {
    const callerToken = headers.get(MANAGED_TOKEN_HEADER)?.trim();
    const workerToken = headers.get(MANAGED_WORKER_TOKEN_HEADER)?.trim();

    if (callerToken !== undefined && callerToken.length > 0) {
      const tokenSessionId = this.#sessionCallerTokens.get(callerToken);
      if (tokenSessionId === undefined) {
        return undefined;
      }
      if (workerToken !== undefined && workerToken.length > 0) {
        const worker = this.#managedWorkers.get(workerToken);
        if (
          worker === undefined ||
          worker.exclusiveSessionId !== tokenSessionId
        ) {
          return undefined;
        }
      }
      return tokenSessionId;
    }

    if (
      options.allowSingleSessionFallback &&
      workerToken !== undefined &&
      workerToken.length > 0
    ) {
      const worker = this.#managedWorkers.get(workerToken);
      if (worker === undefined) {
        return undefined;
      }
      if (worker.exclusiveSessionId !== undefined) {
        return worker.exclusiveSessionId;
      }
      if (worker.everServedSessionIds.size === 1) {
        return [...worker.everServedSessionIds][0];
      }
    }
    return undefined;
  }

  /**
   * Authorizes a managed caller for local session operations strictly from its
   * session-level caller token (and, when a worker token is also present, the
   * matching exclusive worker binding). Never falls back to single-session
   * heuristics or native harness session environment variables.
   */
  authorizeManagedCaller(headers: Headers):
    | {
        readonly ok: true;
        readonly dispatchOrigin: DispatchOriginRecordInput;
      }
    | {
        readonly ok: false;
        readonly message: string;
      } {
    const rawManaged = headers.get(MANAGED_CALLER_HEADER)?.trim().toLowerCase();
    const isMarked =
      rawManaged === "1" ||
      rawManaged === "true" ||
      (headers.get(MANAGED_TOKEN_HEADER)?.trim().length ?? 0) > 0 ||
      (headers.get(MANAGED_WORKER_TOKEN_HEADER)?.trim().length ?? 0) > 0;
    if (!isMarked) {
      return {
        ok: false,
        message: "Managed caller marker missing.",
      };
    }

    const sessionId = this.#resolveManagedCallerSessionId(headers, {
      allowSingleSessionFallback: false,
    });
    if (sessionId === undefined) {
      return {
        ok: false,
        message:
          "Cannot verify managed caller session identity for nested dispatch.",
      };
    }

    const session = this.#storage.getSession(sessionId);
    if (session === undefined || session.lifecycle !== "open") {
      return {
        ok: false,
        message: `Managed caller session '${sessionId}' is not open.`,
      };
    }
    if (!session.allowNestedDispatch) {
      return {
        ok: false,
        message: `Session '${sessionId}' is not authorized for nested Star dispatch.`,
      };
    }

    const activeTurnId =
      this.#storage.getRunningOrStoppingTurnIdForSession(sessionId);
    return {
      ok: true,
      dispatchOrigin: {
        sessionId,
        ...(activeTurnId !== undefined ? { turnId: activeTurnId } : {}),
        archiveMode: session.archiveMode,
        ...(session.archiveHubUrl !== undefined
          ? { archiveHubUrl: session.archiveHubUrl }
          : {}),
      },
    };
  }

  /**
   * Resolves only the caller's own ticket-write origin without requiring nested
   * dispatch authorization; permits single-session worker fallback until a
   * second session attaches to that worker.
   */
  resolveManagedWriteOrigin(headers: Headers):
    | { readonly resolved: false }
    | {
        readonly resolved: true;
        readonly origin: {
          readonly sessionId: string;
          readonly turnId?: string;
          readonly archiveMode: "local_only" | "hub";
          readonly archiveHubUrl?: string;
        };
      } {
    const sessionId = this.#resolveManagedCallerSessionId(headers, {
      allowSingleSessionFallback: true,
    });
    if (sessionId === undefined) {
      return { resolved: false };
    }
    const session = this.#storage.getSession(sessionId);
    if (session === undefined) {
      return { resolved: false };
    }
    const activeTurnId =
      this.#storage.getRunningOrStoppingTurnIdForSession(sessionId);
    return {
      resolved: true,
      origin: {
        sessionId,
        ...(activeTurnId !== undefined ? { turnId: activeTurnId } : {}),
        archiveMode: session.archiveMode,
        ...(session.archiveHubUrl !== undefined
          ? { archiveHubUrl: session.archiveHubUrl }
          : {}),
      },
    };
  }

  async #releaseSessionResources(session: AgentSession): Promise<void> {
    this.#revokeSessionManagedAuth(session.sessionId);
    const adapter = this.#adapters.get(session.executionTarget.harness);
    if (adapter?.closeSession !== undefined) {
      await adapter.closeSession(session.sessionId);
    } else {
      await this.#pool.releaseSession(session.sessionId);
    }
  }

  async closeSession(
    sessionId: string,
    options?: CloseRequest,
  ): Promise<CloseOutcome> {
    if (this.#shuttingDown) {
      return { ok: false, error: this.#shuttingDownError() };
    }
    return await this.#trackMutation(async () => {
      if (this.#shuttingDown) {
        return { ok: false, error: this.#shuttingDownError() };
      }
      let inheritedWorktreeToCheck: string | undefined;
      const outcome = await this.#withSessionLock(
        sessionId,
        async (): Promise<CloseOutcome> => {
          if (this.#shuttingDown) {
            return { ok: false, error: this.#shuttingDownError() };
          }
          this.#closingSessionIds.add(sessionId);
          try {
            const existingSession = this.#storage.getSession(sessionId);
            if (existingSession === undefined) {
              return {
                ok: false,
                error: {
                  status: 404,
                  body: {
                    code: "SESSION_NOT_FOUND",
                    message: `Session '${sessionId}' not found.`,
                  },
                },
              };
            }

            const creatorManaged =
              existingSession.workspace.mode === "worktree"
                ? this.#storage.getManagedWorktreeByCreator(sessionId)
                : undefined;
            if (
              existingSession.lifecycle !== "open" &&
              (!existingSession.workspace.worktreeRetained ||
                creatorManaged?.state === "retained_final" ||
                creatorManaged?.state === "reclaimed")
            ) {
              if (existingSession.workspace.mode === "inherit") {
                inheritedWorktreeToCheck =
                  this.#storage.getSessionInheritedWorktreePath(
                    sessionId,
                    this.#worktreesDir,
                  );
              }
              const retainedFinal = creatorManaged?.state === "retained_final";
              return {
                ok: true,
                body: {
                  session: existingSession,
                  worktreeRetained: retainedFinal,
                  ...(retainedFinal && creatorManaged !== undefined
                    ? {
                        worktreePath: creatorManaged.worktreePath,
                        worktreeRetainedReason:
                          creatorManaged.retentionReason ?? "explicit_keep",
                        ...(creatorManaged.retentionDetail !== undefined
                          ? {
                              worktreeRetainedDetail:
                                creatorManaged.retentionDetail,
                            }
                          : {}),
                      }
                    : {}),
                  ...(!retainedFinal &&
                  existingSession.workspace.reclamation !== undefined
                    ? {
                        preservedGitRef:
                          existingSession.workspace.reclamation.preservedGitRef,
                        reclamation: existingSession.workspace.reclamation,
                      }
                    : {}),
                },
              };
            }

            const force = options?.force === true;
            const keepWorktree =
              options?.keepWorktree === true ||
              existingSession.workspace.keepWorktree;
            let terminatedActiveTurn = false;
            let settleUnknownTurn = false;

            if (existingSession.lifecycle === "open") {
              let activeTurn = this.#storage.getActiveTurnForSession(sessionId);
              if (activeTurn?.status === "unknown") {
                await this.reverifyUnknownTurns([activeTurn.turnId]);
                activeTurn = this.#storage.getActiveTurnForSession(sessionId);
              }
              if (activeTurn !== undefined) {
                if (!force) {
                  const ownership =
                    activeTurn.status === "unknown"
                      ? this.#storage.getTurnOwnership(activeTurn.turnId)
                      : undefined;
                  return {
                    ok: false,
                    error: {
                      status: 409,
                      body: {
                        code: "ACTIVE_TURN_RUNNING",
                        message:
                          ownership?.unknownDetail !== undefined
                            ? `Session '${sessionId}' has active or unconfirmed turn '${activeTurn.turnId}' (${activeTurn.status}): ${ownership.unknownDetail}; wait for completion or pass --force.`
                            : `Session '${sessionId}' has active or unconfirmed turn '${activeTurn.turnId}' (${activeTurn.status}); wait for completion or pass --force.`,
                        existingSessionId: sessionId,
                        existingTurnId: activeTurn.turnId,
                      },
                    },
                  };
                }

                // Only orphan unknown turns without a live in-flight execution in this
                // daemon bypass adapter gentle cancel & pool draining; live in-flight
                // unknown turns follow the active branch so interruptTurn and
                // forceStopTurnWorker atomically drain and check active borrows.
                if (
                  activeTurn.status === "unknown" &&
                  !this.#inflightTurnPromiseByTurnId.has(activeTurn.turnId)
                ) {
                  const ownership = this.#storage.getTurnOwnership(
                    activeTurn.turnId,
                  );
                  const sharedRefusal =
                    ownership !== undefined
                      ? await this.#refuseIfSharedWorker({
                          sessionId,
                          turnId: activeTurn.turnId,
                          pid: ownership.workerPid,
                          pgid: ownership.workerPgid,
                          messagePrefix: `Cannot force-close session '${sessionId}' because unconfirmed turn '${activeTurn.turnId}' shares worker process PID ${String(ownership.workerPid ?? "unknown")} with turn(s):`,
                        })
                      : undefined;
                  if (sharedRefusal !== undefined) {
                    if (existingSession.workspace.worktreePath !== undefined) {
                      this.#storage.recordWorktreeRetentionAttempt({
                        sessionId,
                        retentionReason: "active_session",
                        retentionDetail: `Retained worktree at '${existingSession.workspace.worktreePath}': cannot confirm isolated stop of active or unconfirmed turn; worktree left intact.`,
                      });
                    }
                    return sharedRefusal;
                  }
                  const stopped = await terminateProcessGroupWithConfirmation({
                    pid: ownership?.workerPid,
                    pgid: ownership?.workerPgid,
                    startTicks: ownership?.workerStartTicks,
                  });
                  if (!stopped) {
                    if (existingSession.workspace.worktreePath !== undefined) {
                      this.#storage.recordWorktreeRetentionAttempt({
                        sessionId,
                        retentionReason: "active_session",
                        retentionDetail: `Retained worktree at '${existingSession.workspace.worktreePath}': cannot confirm stop of unconfirmed turn; worktree left intact.`,
                      });
                    }
                    return {
                      ok: false,
                      error: {
                        status: 409,
                        body: {
                          code: "ACTIVE_TURN_UNCONFIRMED",
                          message:
                            ownership?.unknownDetail !== undefined
                              ? `Cannot confirm stop of unknown turn '${activeTurn.turnId}' for session '${sessionId}' (${ownership.unknownDetail}); refusing aborted state and retaining worktree.`
                              : `Cannot confirm stop of unknown turn '${activeTurn.turnId}' for session '${sessionId}'; refusing aborted state and retaining worktree.`,
                          existingSessionId: sessionId,
                          existingTurnId: activeTurn.turnId,
                        },
                      },
                    };
                  }
                  const postKillInflight =
                    this.#inflightTurnPromiseByTurnId.get(activeTurn.turnId);
                  if (postKillInflight !== undefined) {
                    await Promise.race([
                      postKillInflight,
                      new Promise((resolve) => setTimeout(resolve, 800)),
                    ]);
                  }
                  settleUnknownTurn = true;
                  terminatedActiveTurn = true;
                } else {
                  await this.interruptTurn(activeTurn.turnId);
                  const inflight = this.#inflightTurnPromiseByTurnId.get(
                    activeTurn.turnId,
                  );
                  if (inflight !== undefined) {
                    await Promise.race([
                      inflight,
                      new Promise((resolve) => setTimeout(resolve, 1000)),
                    ]);
                  }

                  let afterGentle = this.#storage.getTurn(activeTurn.turnId);
                  if (
                    afterGentle !== undefined &&
                    !isTerminalTurnStatus(afterGentle.status)
                  ) {
                    const proc = this.#storage.getTurnWorkerProcess(
                      activeTurn.turnId,
                    );
                    const sharedRefusal =
                      proc !== undefined
                        ? await this.#refuseIfSharedWorker({
                            sessionId,
                            turnId: activeTurn.turnId,
                            pid: proc.pid,
                            pgid: proc.pgid,
                            messagePrefix: `Cannot force-close session '${sessionId}' because turn '${activeTurn.turnId}' shares its harness worker with active turn(s):`,
                          })
                        : undefined;
                    if (sharedRefusal !== undefined) {
                      if (
                        existingSession.workspace.worktreePath !== undefined
                      ) {
                        this.#storage.recordWorktreeRetentionAttempt({
                          sessionId,
                          retentionReason: "active_session",
                          retentionDetail: `Retained worktree at '${existingSession.workspace.worktreePath}': cannot confirm isolated stop of active or unconfirmed turn; worktree left intact.`,
                        });
                      }
                      return sharedRefusal;
                    }

                    const adapter = this.#adapters.get(
                      activeTurn.requestedTarget.harness,
                    );
                    let stopped = false;
                    if (adapter?.forceStopTurnWorker !== undefined) {
                      const stopOutcome = await adapter.forceStopTurnWorker(
                        activeTurn.turnId,
                      );
                      if (stopOutcome.kind === "shared_refused") {
                        if (
                          existingSession.workspace.worktreePath !== undefined
                        ) {
                          this.#storage.recordWorktreeRetentionAttempt({
                            sessionId,
                            retentionReason: "active_session",
                            retentionDetail: `Retained worktree at '${existingSession.workspace.worktreePath}': cannot confirm isolated stop of active or unconfirmed turn; worktree left intact.`,
                          });
                        }
                        const blockingSummary =
                          stopOutcome.blockingTurnIds.length > 0
                            ? `turn(s) ${stopOutcome.blockingTurnIds.join(", ")}`
                            : "a concurrent worker borrow";
                        return {
                          ok: false,
                          error: {
                            status: 409,
                            body: {
                              code: "SHARED_WORKER_FORCE_CLOSE_REFUSED",
                              message: `Cannot force-close session '${sessionId}' because the worker hosting turn '${activeTurn.turnId}' is shared with ${blockingSummary}; retaining session and worktree.`,
                              existingSessionId: sessionId,
                              existingTurnId: activeTurn.turnId,
                            },
                          },
                        };
                      }
                      if (stopOutcome.kind === "stopped") {
                        stopped = stopOutcome.confirmed;
                        const latestProc =
                          this.#storage.getTurnWorkerProcess(
                            activeTurn.turnId,
                          ) ?? proc;
                        if (!stopped && latestProc !== undefined) {
                          const fallbackRefusal =
                            await this.#refuseIfSharedWorker({
                              sessionId,
                              turnId: activeTurn.turnId,
                              pid: latestProc.pid,
                              pgid: latestProc.pgid,
                              messagePrefix: `Cannot force-close session '${sessionId}' because turn '${activeTurn.turnId}' shares its harness worker with active turn(s):`,
                            });
                          if (fallbackRefusal !== undefined) {
                            if (
                              existingSession.workspace.worktreePath !==
                              undefined
                            ) {
                              this.#storage.recordWorktreeRetentionAttempt({
                                sessionId,
                                retentionReason: "active_session",
                                retentionDetail: `Retained worktree at '${existingSession.workspace.worktreePath}': cannot confirm isolated stop of active or unconfirmed turn; worktree left intact.`,
                              });
                            }
                            return fallbackRefusal;
                          }
                          stopped = await terminateProcessGroupWithConfirmation(
                            {
                              pid: latestProc.pid,
                              pgid: latestProc.pgid,
                              startTicks: latestProc.startTicks,
                            },
                          );
                        }
                      }
                    } else {
                      const poolStop =
                        await this.#pool.tryClaimAndTerminateForTurn(
                          activeTurn.turnId,
                        );
                      if (poolStop.kind === "shared_refused") {
                        if (
                          existingSession.workspace.worktreePath !== undefined
                        ) {
                          this.#storage.recordWorktreeRetentionAttempt({
                            sessionId,
                            retentionReason: "active_session",
                            retentionDetail: `Retained worktree at '${existingSession.workspace.worktreePath}': cannot confirm isolated stop of active or unconfirmed turn; worktree left intact.`,
                          });
                        }
                        return {
                          ok: false,
                          error: {
                            status: 409,
                            body: {
                              code: "SHARED_WORKER_FORCE_CLOSE_REFUSED",
                              message: `Cannot force-close session '${sessionId}' because the worker hosting turn '${activeTurn.turnId}' is shared with turn(s) ${poolStop.blockingTurnIds.join(", ")}; retaining session and worktree.`,
                              existingSessionId: sessionId,
                              existingTurnId: activeTurn.turnId,
                            },
                          },
                        };
                      }
                      if (poolStop.kind === "stopped") {
                        stopped = poolStop.confirmed;
                      }
                    }

                    const postKillInflight =
                      this.#inflightTurnPromiseByTurnId.get(activeTurn.turnId);
                    if (postKillInflight !== undefined) {
                      await Promise.race([
                        postKillInflight,
                        new Promise((resolve) => setTimeout(resolve, 800)),
                      ]);
                    }
                    afterGentle = this.#storage.getTurn(activeTurn.turnId);
                    const latestProc =
                      this.#storage.getTurnWorkerProcess(activeTurn.turnId) ??
                      proc;
                    if (
                      afterGentle !== undefined &&
                      !isTerminalTurnStatus(afterGentle.status) &&
                      !stopped &&
                      latestProc !== undefined
                    ) {
                      const fallbackRefusal = await this.#refuseIfSharedWorker({
                        sessionId,
                        turnId: activeTurn.turnId,
                        pid: latestProc.pid,
                        pgid: latestProc.pgid,
                        messagePrefix: `Cannot force-close session '${sessionId}' because turn '${activeTurn.turnId}' shares its harness worker with active turn(s):`,
                      });
                      if (fallbackRefusal !== undefined) {
                        if (
                          existingSession.workspace.worktreePath !== undefined
                        ) {
                          this.#storage.recordWorktreeRetentionAttempt({
                            sessionId,
                            retentionReason: "active_session",
                            retentionDetail: `Retained worktree at '${existingSession.workspace.worktreePath}': cannot confirm isolated stop of active or unconfirmed turn; worktree left intact.`,
                          });
                        }
                        return fallbackRefusal;
                      }
                      stopped = await terminateProcessGroupWithConfirmation({
                        pid: latestProc.pid,
                        pgid: latestProc.pgid,
                        startTicks: latestProc.startTicks,
                      });
                    }
                    if (
                      afterGentle !== undefined &&
                      !isTerminalTurnStatus(afterGentle.status) &&
                      !stopped
                    ) {
                      if (
                        existingSession.workspace.worktreePath !== undefined
                      ) {
                        this.#storage.recordWorktreeRetentionAttempt({
                          sessionId,
                          retentionReason: "active_session",
                          retentionDetail: `Retained worktree at '${existingSession.workspace.worktreePath}': cannot confirm stop of active turn; worktree left intact.`,
                        });
                      }
                      return {
                        ok: false,
                        error: {
                          status: 409,
                          body: {
                            code: "ACTIVE_TURN_UNCONFIRMED",
                            message: `Failed to confirm termination of active turn '${activeTurn.turnId}' (${afterGentle.status}); retaining session and worktree.`,
                            existingSessionId: sessionId,
                            existingTurnId: activeTurn.turnId,
                          },
                        },
                      };
                    }
                    if (
                      afterGentle !== undefined &&
                      !isTerminalTurnStatus(afterGentle.status) &&
                      stopped
                    ) {
                      // Force-settle lingering active row when managed worker group is confirmed dead.
                      const forcedSettled = this.#storage.settleTurn({
                        turnId: activeTurn.turnId,
                        status: "lost",
                        error: {
                          code: "interrupted",
                          message:
                            "Active execution terminated by forced close.",
                        },
                        nativeContextRecoverable: false,
                      });
                      if (forcedSettled.milestone !== undefined) {
                        this.#notifySessionMilestones(sessionId);
                      }
                      this.#notifyTurnWaiters(activeTurn.turnId);
                      afterGentle = this.#storage.getTurn(activeTurn.turnId);
                    }
                  }

                  terminatedActiveTurn = afterGentle?.status !== "completed";
                }
              }
            }

            if (!terminatedActiveTurn && this.#shuttingDown) {
              return { ok: false, error: this.#shuttingDownError() };
            }

            const latestSession =
              this.#storage.getSession(sessionId) ?? existingSession;
            await this.#releaseSessionResources(latestSession);

            const reclaim = await this.#reclaimWorktreeIfUnusedAndSafe({
              sessionId,
              workspace: latestSession.workspace,
              forceKeepWorktree: keepWorktree,
              excludeSessionId: sessionId,
            });

            const targetLifecycle: "closed" | "aborted" =
              latestSession.lifecycle !== "open"
                ? latestSession.lifecycle
                : terminatedActiveTurn
                  ? "aborted"
                  : "closed";

            const finalized = this.#storage.finalizeCloseSession({
              sessionId,
              lifecycle: targetLifecycle,
              keepWorktree,
              worktreeRetained: reclaim.worktreeRetained,
              retentionReason: reclaim.worktreeRetained
                ? (reclaim.retentionReason ?? null)
                : null,
              retentionDetail: reclaim.worktreeRetained
                ? (reclaim.retentionDetail ?? null)
                : null,
              ...(reclaim.reclamation !== undefined
                ? { reclamation: reclaim.reclamation }
                : {}),
              settleUnknownTurn,
              allowRetainedFinal: reclaim.deferred !== true,
              emitWorktreeReclamation: reclaim.deferred !== true,
            });
            if (finalized.kind === "not_found") {
              return {
                ok: false,
                error: {
                  status: 404,
                  body: {
                    code: "SESSION_NOT_FOUND",
                    message: `Session '${sessionId}' not found.`,
                  },
                },
              };
            }

            if (finalized.session.workspace.mode === "inherit") {
              inheritedWorktreeToCheck =
                this.#storage.getSessionInheritedWorktreePath(
                  sessionId,
                  this.#worktreesDir,
                );
            }

            if (
              (finalized.turnMilestones?.length ?? 0) > 0 ||
              finalized.milestone !== undefined
            ) {
              this.#notifySessionMilestones(sessionId);
            }
            for (const tid of finalized.settledUnknownTurnIds ?? []) {
              this.#notifyTurnWaiters(tid);
            }
            const effectiveReclamation =
              finalized.session.workspace.reclamation ?? reclaim.reclamation;
            return {
              ok: true,
              body: {
                session: finalized.session,
                worktreeRetained: finalized.session.workspace.worktreeRetained,
                ...(finalized.session.workspace.worktreeRetained &&
                finalized.session.workspace.worktreePath !== undefined
                  ? { worktreePath: finalized.session.workspace.worktreePath }
                  : {}),
                ...(finalized.session.workspace.worktreeRetained &&
                reclaim.retentionReason !== undefined
                  ? { worktreeRetainedReason: reclaim.retentionReason }
                  : {}),
                ...(finalized.session.workspace.worktreeRetained &&
                reclaim.retentionDetail !== undefined
                  ? { worktreeRetainedDetail: reclaim.retentionDetail }
                  : {}),
                ...(effectiveReclamation !== undefined
                  ? {
                      preservedGitRef: effectiveReclamation.preservedGitRef,
                      reclamation: effectiveReclamation,
                    }
                  : {}),
              },
            };
          } finally {
            this.#closingSessionIds.delete(sessionId);
          }
        },
      );

      let finalOutcome = outcome;
      if (outcome.ok && inheritedWorktreeToCheck !== undefined) {
        const reconciled =
          await this.#reconcileInheritedOwnerWorktreeAfterUserClose(
            inheritedWorktreeToCheck,
            { propagateKeepWorktree: options?.keepWorktree === true },
          );
        if (reconciled !== undefined) {
          finalOutcome = {
            ok: true,
            body: {
              session: outcome.body.session,
              worktreeRetained: reconciled.worktreeRetained,
              ...(reconciled.worktreeRetained &&
              reconciled.worktreePath !== undefined
                ? { worktreePath: reconciled.worktreePath }
                : {}),
              ...(reconciled.worktreeRetained &&
              reconciled.worktreeRetainedReason !== undefined
                ? { worktreeRetainedReason: reconciled.worktreeRetainedReason }
                : {}),
              ...(reconciled.worktreeRetained &&
              reconciled.worktreeRetainedDetail !== undefined
                ? { worktreeRetainedDetail: reconciled.worktreeRetainedDetail }
                : {}),
              ...(reconciled.reclamation !== undefined
                ? {
                    preservedGitRef: reconciled.reclamation.preservedGitRef,
                    reclamation: reconciled.reclamation,
                  }
                : reconciled.preservedGitRef !== undefined
                  ? { preservedGitRef: reconciled.preservedGitRef }
                  : {}),
            },
          };
        }
      }

      return finalOutcome;
    });
  }

  async runGcOutcome(input?: GcRequest): Promise<GcOutcome> {
    if (this.#shuttingDown) {
      return { ok: false, error: this.#shuttingDownError() };
    }
    return await this.#trackMutation(async () => {
      return await this.#withKeyedLock(this.#gcLocks, "gc", async () => {
        if (this.#shuttingDown) {
          return { ok: false, error: this.#shuttingDownError() };
        }
        const ownership = this.#worktreesOwnership();
        const owned = ensureWorktreesDirOwnership({
          worktreesDir: this.#worktreesDir,
          ownership,
        });
        if (!owned.ok) {
          return {
            ok: false,
            error: {
              status: 409,
              body: {
                code: owned.code,
                message: owned.message,
              },
            },
          };
        }

        const maxIdleMs =
          input?.idleWorkerMaxAgeMs ?? this.#defaultIdleWorkerMaxAgeMs;
        let evictedWorkerCount = 0;
        const evictedWorkerPids: number[] = [];
        for (const adapter of this.#adapters.values()) {
          if (this.#shuttingDown) {
            break;
          }
          if (adapter.evictIdleWorkers !== undefined) {
            const res = await adapter.evictIdleWorkers(maxIdleMs);
            evictedWorkerCount += res.evictedCount;
            evictedWorkerPids.push(...res.evictedPids);
          }
        }
        if (!this.#shuttingDown) {
          const poolResult = await this.#pool.evictIdleWorkers({ maxIdleMs });
          evictedWorkerCount += poolResult.evictedCount;
          evictedWorkerPids.push(...poolResult.evictedPids);
        }

        const removedWorktreePaths: string[] = [];
        const retainedWorktreePaths: string[] = [];
        const retainedByPath = new Map<string, RetainedWorktreeEntry>();
        const recordRetained = (entry: RetainedWorktreeEntry) => {
          retainedWorktreePaths.push(entry.path);
          if (!retainedByPath.has(entry.path)) {
            retainedByPath.set(entry.path, entry);
          }
        };
        const preservedGitRefs: string[] = [];
        const reclaimedWorktrees: ReclaimedWorktreeEntry[] = [];

        const retainedSessions =
          this.#storage.listSessionsWithRetainedWorktrees();
        for (const sessionSnapshot of retainedSessions) {
          if (this.#shuttingDown) {
            break;
          }
          await this.#withSessionLock(sessionSnapshot.sessionId, async () => {
            if (this.#shuttingDown) {
              return;
            }
            let session = this.#storage.getSession(sessionSnapshot.sessionId);
            if (session === undefined) {
              return;
            }
            const wtPath = session.workspace.worktreePath;
            if (wtPath === undefined) {
              return;
            }
            let activeTurn = this.#storage.getActiveTurnForSession(
              session.sessionId,
            );
            if (activeTurn?.status === "unknown") {
              await this.reverifyUnknownTurns([activeTurn.turnId]);
              session = this.#storage.getSession(session.sessionId) ?? session;
              activeTurn = this.#storage.getActiveTurnForSession(
                session.sessionId,
              );
            }
            if (
              this.#closingSessionIds.has(session.sessionId) ||
              session.lifecycle === "open" ||
              activeTurn !== undefined
            ) {
              recordRetained({
                path: wtPath,
                reason: "active_session",
                detail: `Retained worktree at '${wtPath}': owner session '${session.sessionId}' is still open or has an active/unconfirmed turn.`,
                sessionId: session.sessionId,
              });
              return;
            }

            const managedWorktree = this.#storage.getManagedWorktreeByCreator(
              session.sessionId,
            );
            if (managedWorktree?.state === "retained_final") {
              if (existsSync(wtPath)) {
                recordRetained({
                  path: wtPath,
                  reason: managedWorktree.retentionReason ?? "explicit_keep",
                  detail:
                    managedWorktree.retentionDetail ??
                    `Retained worktree at '${wtPath}': keepWorktree is enabled.`,
                  sessionId: session.sessionId,
                });
              } else if (session.workspace.repoRoot !== undefined) {
                await pruneRepoWorktreesBestEffort(session.workspace.repoRoot);
              }
              return;
            }

            if (
              session.workspace.keepWorktree ||
              !session.workspace.worktreeRetained
            ) {
              if (session.workspace.worktreeRetained) {
                recordRetained({
                  path: wtPath,
                  reason: "explicit_keep",
                  detail: `Retained worktree at '${wtPath}': keepWorktree is enabled.`,
                  sessionId: session.sessionId,
                });
              }
              return;
            }

            if (this.#shuttingDown) {
              return;
            }

            await this.#releaseSessionResources(session);
            const reclaim = await this.#reclaimWorktreeIfUnusedAndSafe({
              sessionId: session.sessionId,
              workspace: session.workspace,
              forceKeepWorktree: false,
            });
            this.#storage.updateSessionWorkspace(session.sessionId, {
              worktreeRetained: reclaim.worktreeRetained,
              retentionReason: reclaim.worktreeRetained
                ? (reclaim.retentionReason ?? null)
                : null,
              retentionDetail: reclaim.worktreeRetained
                ? (reclaim.retentionDetail ?? null)
                : null,
              ...(reclaim.reclamation !== undefined
                ? { reclamation: reclaim.reclamation }
                : {}),
              emitWorktreeReclamation: reclaim.deferred !== true,
            });
            if (reclaim.removed) {
              removedWorktreePaths.push(wtPath);
              if (reclaim.reclamation !== undefined) {
                preservedGitRefs.push(reclaim.reclamation.preservedGitRef);
                reclaimedWorktrees.push({
                  sessionId: session.sessionId,
                  worktreePath: wtPath,
                  ...reclaim.reclamation,
                });
              }
            } else if (reclaim.worktreeRetained) {
              recordRetained({
                path: wtPath,
                reason: reclaim.retentionReason ?? "git_inspection_failed",
                detail:
                  reclaim.retentionDetail ??
                  `Retained worktree at '${wtPath}'.`,
                sessionId: session.sessionId,
              });
            }
          });
        }

        if (this.#shuttingDown) {
          if (
            evictedWorkerCount === 0 &&
            removedWorktreePaths.length === 0 &&
            retainedWorktreePaths.length === 0
          ) {
            return { ok: false, error: this.#shuttingDownError() };
          }
          return {
            ok: true,
            body: {
              nodeId: this.#storage.nodeId,
              observedAt: new Date().toISOString(),
              evictedWorkerCount,
              evictedWorkerPids: [...new Set(evictedWorkerPids)],
              removedWorktreePaths: [...new Set(removedWorktreePaths)],
              retainedWorktreePaths: [...new Set(retainedWorktreePaths)],
              retainedWorktrees: [...retainedByPath.values()],
              preservedGitRefs: [...new Set(preservedGitRefs)],
              reclaimedWorktrees,
            },
          };
        }

        const orphanSweep = await reclaimOrphanWorktrees({
          worktreesDir: this.#worktreesDir,
          ownership,
          withWorktreePathLock: (candidatePath, fn) =>
            this.#withWorktreePathLock(candidatePath, fn),
          isTrackedSession: (sessionId, candidatePath) =>
            this.#creatingSessionIds.has(sessionId) ||
            this.#closingSessionIds.has(sessionId) ||
            this.#storage.getSession(sessionId) !== undefined ||
            this.#storage.getManagedWorktreeByPath(candidatePath) !==
              undefined ||
            this.#getInFlightWorktreeRefCount(candidatePath) > 0 ||
            this.#storage.listActiveWorktreeUsers({
              worktreePath: candidatePath,
              worktreesDir: this.#worktreesDir,
            }).length > 0,
        });
        removedWorktreePaths.push(...orphanSweep.removedPaths);
        for (const entry of orphanSweep.retainedWorktrees) {
          recordRetained(entry);
        }
        for (const p of orphanSweep.retainedPaths) {
          if (!retainedByPath.has(p)) {
            recordRetained({
              path: p,
              reason: "git_inspection_failed",
              detail: `Retained worktree at '${p}'.`,
            });
          }
        }
        preservedGitRefs.push(...orphanSweep.preservedGitRefs);
        reclaimedWorktrees.push(...orphanSweep.reclaimedWorktrees);

        return {
          ok: true,
          body: {
            nodeId: this.#storage.nodeId,
            observedAt: new Date().toISOString(),
            evictedWorkerCount,
            evictedWorkerPids: [...new Set(evictedWorkerPids)],
            removedWorktreePaths: [...new Set(removedWorktreePaths)],
            retainedWorktreePaths: [...new Set(retainedWorktreePaths)],
            retainedWorktrees: [...retainedByPath.values()],
            preservedGitRefs: [...new Set(preservedGitRefs)],
            reclaimedWorktrees,
          },
        };
      });
    });
  }

  async shutdown(): Promise<void> {
    await this.beginControlledShutdown();
    if (this.#quotaRefreshTimer !== undefined) {
      clearInterval(this.#quotaRefreshTimer);
      this.#quotaRefreshTimer = undefined;
    }
    this.#milestoneWakeups.clear();
    this.#activeMilestoneStreams.clear();
    this.#forceFinishTurnWaiters();
    this.#turnWaiters.clear();
    while (this.#inFlightMutations.size > 0) {
      await Promise.allSettled(this.#inFlightMutations);
    }
    await Promise.all(
      [...this.#adapters.values()].map(async (adapter) => {
        await adapter.shutdown?.();
      }),
    );
    if (this.#quotaRefreshInFlight !== undefined) {
      await Promise.allSettled([this.#quotaRefreshInFlight]);
    }
    await this.#pool.shutdownAll();
    while (this.#inflightTurnPromises.size > 0) {
      await Promise.allSettled(this.#inflightTurnPromises);
    }
    await this.#pool.shutdownAll();
    while (this.#inFlightStorageOps.size > 0) {
      await Promise.allSettled(this.#inFlightStorageOps);
    }
    await this.#syncer.stop();
    if (this.#activeTurnWaits.size > 0) {
      await Promise.allSettled(this.#activeTurnWaits);
    }
    this.#storage.close();
  }
}
