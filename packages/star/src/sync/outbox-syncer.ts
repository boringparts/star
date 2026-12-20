import type { HubApi } from "@star/api/rpc";
import {
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubIngestBatchAckSchema,
  verifyHubArchiveProtocolHeader,
  type DaemonDiagnostics,
  type HubIngestBatchAck,
  type HubOutboxAuthSource,
  type HubOutboxAuthState,
  type QuotaSnapshot,
  type RawCatalog,
} from "@star/protocol";
import { hc } from "hono/client";

import {
  formatMissingHubTokenError,
  normalizeHubUrl,
  type ResolvedArchiveConfig,
} from "../shared/env.ts";
import type { OutboxBatchPayload, StarStorage } from "../storage/sqlite.ts";

export type OutboxTelemetryPayload = {
  readonly catalog?: RawCatalog;
  readonly diagnostics?: DaemonDiagnostics;
  readonly quotaSnapshots?: readonly QuotaSnapshot[];
};

export type ResolvedHubAuth = {
  readonly token: string | null;
  readonly source: HubOutboxAuthSource;
};

export type HubAuthResolver = (hubUrl: string) => ResolvedHubAuth;

export type OutboxSyncerOptions = {
  readonly storage: StarStorage;
  readonly getArchiveConfig: () => ResolvedArchiveConfig;
  readonly resolveHubAuth?: HubAuthResolver;
  readonly getTargetHubUrl?: () => string | undefined;
  readonly isPaused?: () => boolean;
  readonly getTelemetry?: () => Promise<OutboxTelemetryPayload | undefined>;
  readonly getTelemetrySnapshot?: () => OutboxTelemetryPayload | undefined;
  readonly warmTelemetry?: () => Promise<void>;
  readonly fetchImpl?: typeof fetch;
  readonly heartbeatIntervalMs?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly requestTimeoutMs?: number;
  readonly batchMaxItems?: number;
  readonly batchMaxBlobBytes?: number;
  readonly onBatchSynced?: (result: {
    readonly targetHubUrl: string;
    readonly ackedCount: number;
  }) => void;
};

type SingleHubRetryState = {
  readonly targetHubUrl: string;
  consecutiveFailures: number;
  nextAttemptAtMs: number;
  lastError?: string;
};

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Strips the active ingest token and all of its non-empty line substrings before
 * persisting or returning Hub sync errors, so low-level HTTP/header errors never
 * leak credentials into SQLite or diagnostics.
 */
function redactIngestToken(text: string, ingestToken: string): string {
  if (text.length === 0 || ingestToken.length === 0) {
    return text;
  }
  const candidates = new Set<string>();
  const addCandidate = (value: string): void => {
    if (value.length > 0) {
      candidates.add(value);
    }
  };
  addCandidate(ingestToken);
  addCandidate(ingestToken.trim());
  addCandidate(ingestToken.replace(/\r\n/gu, "\n"));
  for (const line of ingestToken.split(/\r\n|\r|\n/u)) {
    addCandidate(line);
    addCandidate(line.trim());
  }
  const ordered = [...candidates].toSorted((a, b) => b.length - a.length);
  if (ordered.length === 0) {
    return text;
  }
  const pattern = new RegExp(ordered.map(escapeRegExp).join("|"), "gu");
  return text.replace(pattern, "[REDACTED]");
}

function canonicalizeHubKey(hubUrl: string): string {
  const normalized = normalizeHubUrl(hubUrl);
  return normalized.ok ? normalized.hubUrl : hubUrl.trim();
}

const defaultMissingAuthResolver: HubAuthResolver = () => ({
  token: null,
  source: "none",
});

/**
 * Asynchronous single-hub Outbox batch syncer consuming `@star/api/rpc` via Hono's
 * type-safe `hc<HubApi>` client without adding any runtime `@star/api` dependency.
 */
export class OutboxSyncer {
  readonly #storage: StarStorage;
  readonly #getArchiveConfig: () => ResolvedArchiveConfig;
  readonly #resolveHubAuth: HubAuthResolver;
  readonly #getTargetHubUrl: (() => string | undefined) | undefined;
  readonly #isPaused: (() => boolean) | undefined;
  readonly #getTelemetry:
    | (() => Promise<OutboxTelemetryPayload | undefined>)
    | undefined;
  readonly #getTelemetrySnapshot:
    | (() => OutboxTelemetryPayload | undefined)
    | undefined;
  readonly #warmTelemetry: (() => Promise<void>) | undefined;
  readonly #fetch: typeof fetch;
  readonly #heartbeatIntervalMs: number;
  readonly #retryBaseDelayMs: number;
  readonly #retryMaxDelayMs: number;
  readonly #requestTimeoutMs: number;
  readonly #batchMaxItems: number;
  readonly #batchMaxBlobBytes: number;
  readonly #onBatchSynced:
    | ((result: {
        readonly targetHubUrl: string;
        readonly ackedCount: number;
      }) => void)
    | undefined;

  #retryState: SingleHubRetryState | undefined;
  #missingTokenRecordedForHub: string | undefined;
  readonly #stopController = new AbortController();

  #stopped = false;
  #started = false;
  #telemetryDirty = false;
  #lastTelemetrySentAtMs = 0;
  #telemetryWarmed = false;
  #warmingTelemetry = false;
  #rekickRequested = false;
  #inflightPass: Promise<void> | undefined;
  #wakeTimer: ReturnType<typeof setTimeout> | undefined;
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: OutboxSyncerOptions) {
    this.#storage = options.storage;
    this.#getArchiveConfig = options.getArchiveConfig;
    this.#resolveHubAuth = options.resolveHubAuth ?? defaultMissingAuthResolver;
    this.#getTargetHubUrl = options.getTargetHubUrl;
    this.#isPaused = options.isPaused;
    this.#getTelemetry = options.getTelemetry;
    this.#getTelemetrySnapshot = options.getTelemetrySnapshot;
    this.#warmTelemetry = options.warmTelemetry;
    this.#fetch = options.fetchImpl ?? globalThis.fetch;
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    this.#retryBaseDelayMs = options.retryBaseDelayMs ?? 250;
    this.#retryMaxDelayMs = options.retryMaxDelayMs ?? 10_000;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.#batchMaxItems = options.batchMaxItems ?? 200;
    this.#batchMaxBlobBytes = options.batchMaxBlobBytes ?? 4 * 1024 * 1024;
    this.#onBatchSynced = options.onBatchSynced;
  }

  #resolveNormalizedAuth(hubUrl: string): {
    readonly token: string | null;
    readonly source: HubOutboxAuthSource;
  } {
    const resolved = this.#resolveHubAuth(canonicalizeHubKey(hubUrl));
    const trimmed = resolved.token?.trim();
    if (trimmed === undefined || trimmed.length === 0) {
      return { token: null, source: "none" };
    }
    return { token: trimmed, source: resolved.source };
  }

  #isSuspended(): boolean {
    if (this.#isConfigCorrupt()) {
      return true;
    }
    return this.#isPaused?.() === true;
  }

  #getEffectiveTargetHubUrl(): string | undefined {
    if (this.#isSuspended()) {
      return undefined;
    }
    if (this.#getTargetHubUrl !== undefined) {
      const url = this.#getTargetHubUrl();
      return url !== undefined ? canonicalizeHubKey(url) : undefined;
    }
    const archive = this.#getArchiveConfig();
    return archive.ok && archive.archiveMode === "hub"
      ? canonicalizeHubKey(archive.archiveHubUrl)
      : undefined;
  }

  #isConfigCorrupt(): boolean {
    const archive = this.#getArchiveConfig();
    return !archive.ok && archive.code === "NODE_CONFIG_CORRUPT";
  }

  start(): void {
    if (this.#stopped || this.#started) {
      return;
    }
    this.#started = true;
    this.#heartbeatTimer = setInterval(() => {
      if (this.#stopped || this.#isSuspended()) {
        return;
      }
      if (this.#getEffectiveTargetHubUrl() !== undefined) {
        this.#telemetryDirty = true;
        this.#scheduleWake(0);
      }
    }, this.#heartbeatIntervalMs);
    this.#heartbeatTimer.unref();

    if (this.#isSuspended()) {
      return;
    }
    if (this.#getEffectiveTargetHubUrl() !== undefined) {
      this.#telemetryDirty = true;
      this.#scheduleWake(0);
    }
  }

  /** Cancels any pending wake timer without discarding queued outbox entries. */
  pause(): void {
    this.#rekickRequested = false;
    if (this.#wakeTimer !== undefined) {
      clearTimeout(this.#wakeTimer);
      this.#wakeTimer = undefined;
    }
  }

  kick(options?: { readonly telemetryDirty?: boolean }): void {
    if (this.#stopped || this.#isSuspended()) {
      return;
    }
    if (options?.telemetryDirty === true) {
      this.#telemetryDirty = true;
    }
    if (this.#inflightPass !== undefined) {
      this.#rekickRequested = true;
      return;
    }
    this.#scheduleWake(0);
  }

  /**
   * Clears cached auth-pause and error backoff state when the active Hub
   * destination or credential changes, then schedules an immediate flush if active.
   */
  notifyAuthUpdated(): void {
    this.#retryState = undefined;
    this.#missingTokenRecordedForHub = undefined;
    if (this.#stopped || this.#isSuspended()) {
      return;
    }
    const targetHubUrl = this.#getEffectiveTargetHubUrl();
    if (
      targetHubUrl !== undefined &&
      this.#resolveNormalizedAuth(targetHubUrl).token !== null
    ) {
      this.#storage.clearMissingTokenState(targetHubUrl);
    }
    this.kick();
  }

  async flushOnce(options?: {
    readonly includeTelemetry?: boolean;
    readonly respectBackoff?: boolean;
  }): Promise<void> {
    if (this.#stopped) {
      return;
    }
    while (this.#inflightPass !== undefined) {
      await this.#inflightPass;
    }
    if (this.#stopped) {
      return;
    }

    const pass = this.#runFlushPass({
      includeTelemetry: options?.includeTelemetry ?? false,
      respectBackoff: options?.respectBackoff ?? false,
    });
    this.#inflightPass = pass;
    try {
      await pass;
    } finally {
      if (this.#inflightPass === pass) {
        this.#inflightPass = undefined;
      }
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#stopController.abort();
    if (this.#wakeTimer !== undefined) {
      clearTimeout(this.#wakeTimer);
      this.#wakeTimer = undefined;
    }
    if (this.#heartbeatTimer !== undefined) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = undefined;
    }
    if (this.#inflightPass !== undefined) {
      await Promise.allSettled([this.#inflightPass]);
    }
  }

  #scheduleWake(delayMs: number): void {
    if (this.#stopped) {
      return;
    }
    if (this.#wakeTimer !== undefined) {
      clearTimeout(this.#wakeTimer);
    }
    this.#wakeTimer = setTimeout(() => {
      this.#wakeTimer = undefined;
      void this.#runScheduledTick();
    }, delayMs);
    this.#wakeTimer.unref();
  }

  async #runScheduledTick(): Promise<void> {
    if (this.#stopped) {
      return;
    }
    try {
      await this.flushOnce({
        includeTelemetry:
          this.#telemetryDirty ||
          Date.now() - this.#lastTelemetrySentAtMs >= this.#heartbeatIntervalMs,
        respectBackoff: true,
      });
    } catch {
      // Errors are captured in storage and retry state for the configured Hub.
    }

    if (this.#stopped || this.#isSuspended()) {
      return;
    }
    if (this.#rekickRequested) {
      this.#rekickRequested = false;
      this.#scheduleWake(0);
      return;
    }

    const targetHubUrl = this.#getEffectiveTargetHubUrl();
    if (
      targetHubUrl === undefined ||
      this.#resolveNormalizedAuth(targetHubUrl).token === null ||
      !this.#storage.hasPendingOutboxForHub(targetHubUrl)
    ) {
      return;
    }
    const nowMs = Date.now();
    const nextAt =
      this.#retryState?.targetHubUrl === targetHubUrl
        ? this.#retryState.nextAttemptAtMs
        : nowMs;
    this.#scheduleWake(Math.max(10, nextAt - nowMs));
  }

  #recordMissingToken(targetHubUrl: string, forceWrite: boolean): void {
    if (this.#retryState?.targetHubUrl === targetHubUrl) {
      this.#retryState = undefined;
    }
    if (!forceWrite && this.#missingTokenRecordedForHub === targetHubUrl) {
      return;
    }
    this.#missingTokenRecordedForHub = targetHubUrl;
    this.#storage.recordHubSyncError(
      targetHubUrl,
      formatMissingHubTokenError(targetHubUrl),
      { authState: "missing_token" },
    );
  }

  async #runFlushPass(options: {
    readonly includeTelemetry: boolean;
    readonly respectBackoff: boolean;
  }): Promise<void> {
    if (this.#isSuspended()) {
      // Suspend all outbox uploads, telemetry, and missing_token writes while
      // node configuration is corrupt or paused so existing outbox entries and
      // hub_sync_state rows remain intact until resumed or repaired.
      return;
    }
    const targetHubUrl = this.#getEffectiveTargetHubUrl();
    if (targetHubUrl === undefined) {
      return;
    }

    const auth = this.#resolveNormalizedAuth(targetHubUrl);
    if (auth.token === null) {
      this.#recordMissingToken(targetHubUrl, !options.respectBackoff);
      return;
    }
    if (this.#missingTokenRecordedForHub === targetHubUrl) {
      this.#missingTokenRecordedForHub = undefined;
    }
    this.#storage.clearMissingTokenState(targetHubUrl);

    if (
      options.respectBackoff &&
      this.#retryState?.targetHubUrl === targetHubUrl &&
      Date.now() < this.#retryState.nextAttemptAtMs
    ) {
      return;
    }

    let telemetry: OutboxTelemetryPayload | undefined;
    const telemetryWanted =
      options.includeTelemetry ||
      this.#telemetryDirty ||
      Date.now() - this.#lastTelemetrySentAtMs >= this.#heartbeatIntervalMs;
    if (telemetryWanted) {
      if (
        this.#warmTelemetry !== undefined &&
        !this.#telemetryWarmed &&
        !this.#warmingTelemetry
      ) {
        this.#warmingTelemetry = true;
        void this.#warmTelemetry()
          .then(() => {
            this.#telemetryWarmed = true;
            this.kick({ telemetryDirty: true });
          })
          .catch(() => undefined)
          .finally(() => {
            this.#warmingTelemetry = false;
          });
      }
      if (this.#getTelemetrySnapshot !== undefined) {
        try {
          telemetry = this.#getTelemetrySnapshot();
        } catch {
          telemetry = undefined;
        }
      } else if (this.#getTelemetry !== undefined) {
        try {
          telemetry = await this.#getTelemetry();
        } catch {
          telemetry = undefined;
        }
      }
    }

    await this.#flushSingleHub(targetHubUrl, telemetry);
  }

  async #flushSingleHub(
    targetHubUrl: string,
    telemetry: OutboxTelemetryPayload | undefined,
  ): Promise<void> {
    let pendingTelemetry = telemetry;
    let consecutiveStalls = 0;

    while (!this.#stopped && !this.#isSuspended()) {
      if (this.#getEffectiveTargetHubUrl() !== targetHubUrl) {
        return;
      }
      const auth = this.#resolveNormalizedAuth(targetHubUrl);
      if (auth.token === null) {
        this.#recordMissingToken(targetHubUrl, true);
        return;
      }
      if (this.#missingTokenRecordedForHub === targetHubUrl) {
        this.#missingTokenRecordedForHub = undefined;
      }
      this.#storage.clearMissingTokenState(targetHubUrl);

      const batch = this.#storage.readPendingOutboxBatch({
        targetHubUrl,
        maxItems: this.#batchMaxItems,
        maxBlobBytes: this.#batchMaxBlobBytes,
        ...(pendingTelemetry?.catalog !== undefined
          ? { catalog: pendingTelemetry.catalog }
          : {}),
        ...(pendingTelemetry?.diagnostics !== undefined
          ? { diagnostics: pendingTelemetry.diagnostics }
          : {}),
        ...(pendingTelemetry?.quotaSnapshots !== undefined
          ? { extraQuotaSnapshots: pendingTelemetry.quotaSnapshots }
          : {}),
      });

      if (batch === undefined) {
        return;
      }

      const hadTelemetryInBatch = pendingTelemetry !== undefined;
      const outcome = await this.#postBatch(targetHubUrl, batch, auth.token);
      if (outcome.kind === "stopped") {
        return;
      }
      if (outcome.kind === "transient_error") {
        if (this.#stopped || this.#stopController.signal.aborted) {
          return;
        }
        this.#recordFailure(
          targetHubUrl,
          outcome.message,
          outcome.authRejected ? "rejected" : "ok",
        );
        return;
      }

      const syncedAt = new Date().toISOString();
      if (hadTelemetryInBatch) {
        this.#telemetryDirty = false;
        this.#lastTelemetrySentAtMs = Date.now();
        pendingTelemetry = undefined;
      }

      if (outcome.kind === "conflict") {
        const applied = this.#storage.applyHubBatchAck({
          targetHubUrl,
          sentRows: batch.sentRows,
          ack: outcome.ack,
          syncedAt,
          hadTelemetry: hadTelemetryInBatch,
          conflictErrorMessage: outcome.message,
        });
        if (applied.deletedCount > 0) {
          this.#onBatchSynced?.({
            targetHubUrl,
            ackedCount: applied.deletedCount,
          });
        }
        if (applied.conflictsMarkedCount === 0 && applied.deletedCount === 0) {
          this.#recordFailure(targetHubUrl, outcome.message, "ok");
          return;
        }
        if (applied.conflictsMarkedCount > 0) {
          // Continue immediately to isolate and deliver remaining non-conflicting rows.
          continue;
        }
        this.#recordBackoffOnly(targetHubUrl, outcome.message);
        return;
      }

      // 200 OK with valid HubIngestBatchAck
      this.#clearBackoff(targetHubUrl);

      if (batch.sentRows.length === 0) {
        this.#storage.recordHubTelemetrySynced(targetHubUrl, syncedAt);
        return;
      }

      const applied = this.#storage.applyHubBatchAck({
        targetHubUrl,
        sentRows: batch.sentRows,
        ack: outcome.ack,
        syncedAt,
        hadTelemetry: hadTelemetryInBatch,
      });

      if (applied.deletedCount > 0) {
        this.#onBatchSynced?.({
          targetHubUrl,
          ackedCount: applied.deletedCount,
        });
      }

      // Stop spinning if nothing progressed or repeated unconfirmed stalls occur.
      if (
        applied.deletedCount === 0 &&
        applied.requeuedCount === 0 &&
        applied.conflictsMarkedCount === 0
      ) {
        this.#recordBackoffOnly(targetHubUrl);
        return;
      }
      if (
        applied.deletedCount === 0 ||
        (applied.unconfirmedCount > 0 &&
          applied.deletedCount <= applied.requeuedCount)
      ) {
        consecutiveStalls += 1;
        if (consecutiveStalls >= 2) {
          this.#recordBackoffOnly(targetHubUrl);
          return;
        }
      } else {
        consecutiveStalls = 0;
      }
    }
  }

  async #postBatch(
    targetHubUrl: string,
    batch: OutboxBatchPayload,
    ingestToken: string,
  ): Promise<
    | { readonly kind: "ok"; readonly ack: HubIngestBatchAck }
    | { readonly kind: "stopped" }
    | {
        readonly kind: "conflict";
        readonly message: string;
        readonly ack: HubIngestBatchAck;
      }
    | {
        readonly kind: "transient_error";
        readonly authRejected: boolean;
        readonly message: string;
      }
  > {
    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      timeoutController.abort(
        new Error(
          `Hub request timed out after ${String(this.#requestTimeoutMs)}ms`,
        ),
      );
    }, this.#requestTimeoutMs);
    timer.unref?.();

    const onStop = (): void => {
      timeoutController.abort(new Error("Outbox syncer stopped."));
    };
    this.#stopController.signal.addEventListener("abort", onStop, {
      once: true,
    });
    if (this.#stopController.signal.aborted) {
      clearTimeout(timer);
      this.#stopController.signal.removeEventListener("abort", onStop);
      return { kind: "stopped" };
    }

    try {
      // Bind authorization strictly to the resolved ingest token for the target Hub.
      const client = hc<HubApi>(targetHubUrl, {
        fetch: this.#fetch,
        headers: {
          authorization: `Bearer ${ingestToken}`,
          [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
        },
      });
      const response = await client.api.v2.ingest.batch.$post(
        { json: batch.request },
        { init: { signal: timeoutController.signal } },
      );

      const protocolCheck = verifyHubArchiveProtocolHeader(response.headers);
      if (!protocolCheck.ok) {
        await response.body?.cancel().catch(() => {});
        const sanitizedMessage = redactIngestToken(
          protocolCheck.message,
          ingestToken,
        );
        return {
          kind: "transient_error",
          authRejected: false,
          message: `Hub ingest HTTP ${String(response.status)} protocol incompatible (${protocolCheck.code}): ${sanitizedMessage}`,
        };
      }

      let parsedBody: unknown;
      const rawText = await response.text();
      if (rawText.length > 0) {
        try {
          parsedBody = JSON.parse(rawText);
        } catch {
          parsedBody = undefined;
        }
      }
      const sanitizedRawText = redactIngestToken(rawText, ingestToken);
      const sanitizedStatusText = redactIngestToken(
        response.statusText,
        ingestToken,
      );

      if (response.status === 409) {
        const ackParsed = hubIngestBatchAckSchema.safeParse(parsedBody);
        if (!ackParsed.success || ackParsed.data.conflicts.length === 0) {
          const detail = sanitizedRawText.slice(0, 200) || sanitizedStatusText;
          return {
            kind: "transient_error",
            authRejected: false,
            message: `Hub ingest HTTP 409 without structured conflicts: ${detail || "conflict details unavailable"}`,
          };
        }
        const detail = redactIngestToken(
          ackParsed.data.conflicts
            .map(
              (c) =>
                `${c.factType}:${c.factId} (${c.reason}${c.existingContentSha256 !== undefined ? `, existing=${c.existingContentSha256}` : ""}, incoming=${c.incomingContentSha256})`,
            )
            .join("; "),
          ingestToken,
        );
        return {
          kind: "conflict",
          message: `Hub rejected batch with 409 conflict: ${detail}`,
          ack: ackParsed.data,
        };
      }

      if (!response.ok) {
        return {
          kind: "transient_error",
          authRejected: response.status === 401 || response.status === 403,
          message: `Hub ingest HTTP ${String(response.status)}: ${sanitizedRawText.slice(0, 200) || sanitizedStatusText}`,
        };
      }

      const ackParsed = hubIngestBatchAckSchema.safeParse(parsedBody);
      if (!ackParsed.success) {
        return {
          kind: "transient_error",
          authRejected: false,
          message: "Hub returned malformed HubIngestBatchAck response.",
        };
      }
      return { kind: "ok", ack: ackParsed.data };
    } catch (error) {
      if (this.#stopped || this.#stopController.signal.aborted) {
        return { kind: "stopped" };
      }
      const sanitizedError = redactIngestToken(
        formatErrorMessage(error),
        ingestToken,
      );
      return {
        kind: "transient_error",
        authRejected: false,
        message: `Hub sync failed: ${sanitizedError}`,
      };
    } finally {
      clearTimeout(timer);
      this.#stopController.signal.removeEventListener("abort", onStop);
    }
  }

  #recordBackoffOnly(targetHubUrl: string, errorMessage?: string): void {
    const prev =
      this.#retryState?.targetHubUrl === targetHubUrl
        ? this.#retryState
        : undefined;
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
    const delay = Math.min(
      this.#retryMaxDelayMs,
      this.#retryBaseDelayMs * 2 ** Math.min(consecutiveFailures - 1, 10),
    );
    this.#retryState = {
      targetHubUrl,
      consecutiveFailures,
      nextAttemptAtMs: Date.now() + delay,
      ...(errorMessage !== undefined ? { lastError: errorMessage } : {}),
    };
  }

  #recordFailure(
    targetHubUrl: string,
    errorMessage: string,
    authState: HubOutboxAuthState,
  ): void {
    this.#recordBackoffOnly(targetHubUrl, errorMessage);
    this.#storage.recordHubSyncError(targetHubUrl, errorMessage, { authState });
  }

  #clearBackoff(targetHubUrl: string): void {
    if (this.#retryState?.targetHubUrl === targetHubUrl) {
      this.#retryState = undefined;
    }
  }
}
