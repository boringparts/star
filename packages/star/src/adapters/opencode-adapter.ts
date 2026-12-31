import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import type {
  HarnessHealthStatus,
  ObservedTarget,
  QuotaSnapshot,
  ToolCallStatus,
  TranscriptCompleteness,
  TurnError,
  TurnUnknownReason,
} from "@star/protocol";
import { z } from "zod";

import {
  createAbortError,
  isAbortError,
  raceWithAbort,
  throwIfAborted,
} from "../shared/abort.ts";
import { isProcessGroupAlive } from "../shared/process.ts";
import {
  buildManagedHarnessEnv,
  resolveExecutableOnPath,
  resolvePooledWorkerCwd,
} from "./env.ts";
import {
  assertOpenCodeV2CompatibleVersion,
  classifyOpenCodeStepCost,
  classifyOpenCodeStructuredError,
  extractOpenCodeToolContent,
  formatOpenCodeModelRef,
  mapOpenCodeModelsToCatalog,
  mapOpenCodeStepTokens,
  openCodeAssistantMessageSchema,
  openCodeInboxListResponseSchema,
  openCodeInterruptResponseSchema,
  openCodeJobInfoSchema,
  openCodeJobListResponseSchema,
  openCodeMessageListResponseSchema,
  openCodeModelListResponseSchema,
  openCodePluginListResponseSchema,
  openCodePromptResponseSchema,
  openCodeProviderListResponseSchema,
  openCodeServerInfoSchema,
  openCodeSessionInfoSchema,
  openCodeSessionResponseSchema,
  openCodeStructuredErrorSchema,
  openCodeTokenUsageSchema,
  openCodeUsageLimitsResponseSchema,
  parseOpenCodeModelRef,
  parseOpenCodeUsageLimits,
  sanitizeOpenCodeRawEvent,
  sanitizeOpenCodeToolPayload,
  sha256Text,
  type OpenCodeCatalogLookupEntry,
} from "./opencode-protocol.ts";
import type {
  ForceStopTurnWorkerResult,
  HarnessAdapter,
  HarnessProbeOutcome,
  HarnessQuotaProbeOutcome,
  HarnessStreamEvent,
  HarnessTurnOutcome,
  HarnessTurnRequest,
  HarnessWorkerEvictionResult,
  HarnessWorkerHandle,
  HarnessWorkerPoolStats,
  ManagedWorkerLifecycleCallbacks,
  SettledHarnessTurn,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_CATALOG_SETTLE_TIMEOUT_MS = 20_000;
const DEFAULT_DISPATCH_ACK_TIMEOUT_MS = 15_000;
const DEFAULT_SSE_DISCONNECT_GRACE_MS = 2_000;
const PROCESS_EXIT_GRACE_MS = 3000;
const STDERR_TAIL_LIMIT = 8192;

const CATALOG_REFRESH_EVENT_TYPES = new Set([
  "plugin.updated",
  "provider.updated",
  "model.updated",
  "integration.updated",
  "credential.updated",
  "credential.switched",
  "models-dev.refreshed",
  "config.updated",
]);

const openCodeServeBannerSchema = z.looseObject({
  url: z.string().url(),
});

function asPlainRecord(
  value: unknown,
): Readonly<Record<string, unknown>> | undefined {
  const parsed = z.record(z.string(), z.unknown()).safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

const rawSseEnvelopeSchema = z.looseObject({
  id: z.string().optional(),
  type: z.string(),
  location: z
    .looseObject({
      directory: z.string().optional(),
    })
    .optional(),
  data: z.unknown(),
});

export type OpenCodeAdapterOptions = {
  readonly daemonEnv: Readonly<Record<string, string | undefined>>;
  readonly commandName?: string | undefined;
  readonly catalogSettleTimeoutMs?: number | undefined;
  readonly dispatchAckTimeoutMs?: number | undefined;
  readonly sseDisconnectGraceMs?: number | undefined;
  readonly managedWorkerCallbacks?: ManagedWorkerLifecycleCallbacks | undefined;
};

type CachedWorkspaceCatalog = {
  readonly models: HarnessProbeOutcome["models"];
  readonly lookup: ReadonlyMap<string, OpenCodeCatalogLookupEntry>;
  readonly revision: number;
};

type ActiveOpenCodeTurn = {
  readonly request: HarnessTurnRequest;
  readonly onEvent: (event: HarnessStreamEvent) => void;
  readonly baselineMessageIds: Set<string>;
  readonly pendingShells: Set<string>;
  readonly deliveredShells: Set<string>;
  readonly shellByInbox: Map<string, string>;
  readonly background: boolean;
  readonly stepModels: Map<
    string,
    {
      readonly providerID: string;
      readonly id: string;
      readonly variant?: string;
    }
  >;
  readonly activeTools: Map<
    string,
    { readonly toolName: string; readonly nativeItemId: string }
  >;
  readonly settledToolIds: Set<string>;
  readonly finalizedPartHashes: Map<string, string>;
  readonly recordedStepUsageIds: Set<string>;
  readonly emittedDivergences: Set<string>;
  nativeSessionId: string;
  promptPosted: boolean;
  inboxID: string | undefined;
  inboxDelivered: boolean;
  executionStarted: boolean;
  hasStreamedTranscript: boolean;
  hasTranscriptGap: boolean;
  interruptRequested: boolean;
  shellCancellation: "checking" | SettledHarnessTurn | undefined;
  interruptCascadePromise: Promise<void> | undefined;
  interruptCascadePending: boolean;
  dispatchUncertain: boolean;
  unknownReason: TurnUnknownReason | undefined;
  unknownDetail: string | undefined;
  ackTimer: ReturnType<typeof setTimeout> | undefined;
  sseDisconnectTimer: ReturnType<typeof setTimeout> | undefined;
  promptAbortController: AbortController | undefined;
  resultText: string | undefined;
  observedTarget: ObservedTarget;
  readonly reportDispatched: () => void;
  readonly markDispatchUncertain: (
    reason: TurnUnknownReason,
    detail: string,
  ) => void;
  finish: (outcome: HarnessTurnOutcome) => void;
};

function observeRunningShell(
  turn: ActiveOpenCodeTurn,
  metadata: Readonly<Record<string, unknown>> | undefined,
): void {
  if (
    metadata?.status === "running" &&
    typeof metadata.shellID === "string" &&
    !turn.deliveredShells.has(metadata.shellID)
  ) {
    turn.pendingShells.add(metadata.shellID);
  }
}

export type OpenCodeLeaseTerminationInfo = {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly forcedKill: boolean;
};

function normalizeWorkspaceDir(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted === true) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

class OpenCodeHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function parseSseDataBlocks(buffer: string): {
  readonly events: readonly string[];
  readonly remainder: string;
} {
  const normalized = buffer.replaceAll("\r\n", "\n");
  const blocks = normalized.split("\n\n");
  const remainder = blocks.pop() ?? "";
  const events: string[] = [];
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      events.push(dataLines.join("\n"));
    }
  }
  return { events, remainder };
}

class OpenCodeServerLease {
  readonly workerId: string;
  readonly exclusiveSessionId?: string | undefined;
  readonly harness = "opencode";
  readonly harnessVersion: string;
  readonly command: string;
  readonly baseUrl: string;
  readonly authHeader: string;
  readonly child: ChildProcess;
  readonly pgid: number | undefined;
  readonly isMemoryDb: boolean;
  readonly openSessionIds = new Set<string>();
  readonly activeTurnIds = new Set<string>();
  readonly preDispatchInterruptTurnIds = new Set<string>();
  readonly activeTurnsByTurnId = new Map<string, ActiveOpenCodeTurn>();
  readonly ownedNativeSessionIds = new Set<string>();
  readonly childToRootSessionId = new Map<string, string>();
  readonly readyDirs = new Set<string>();
  readonly dirCatalogEventVersions = new Map<string, number>();

  idleSince: string | undefined = undefined;
  catalogEventVersion = 0;
  draining = false;
  terminating = false;
  closedNotified = false;

  #isAlive = true;
  #activeBorrows = 0;
  #forcedKillUsed = false;
  #exitInfo: OpenCodeLeaseTerminationInfo | undefined;
  #stderrTail = "";
  #sseController = new AbortController();
  #sseConnectedOnce = false;
  readonly #catalogWaiters = new Set<() => void>();
  readonly #exitWaiters = new Set<() => void>();
  readonly #onCatalogEvent: (dir: string | undefined) => void;
  readonly #onEventPayload: (
    envelope: z.output<typeof rawSseEnvelopeSchema>,
  ) => void;
  readonly #onSseDisconnected: () => void;
  readonly #onSseReconnected: () => Promise<void>;
  readonly #onExitCallback: () => void;
  readonly #sseReconnectAttemptTimeoutMs: number;

  private constructor(options: {
    readonly workerId: string;
    readonly exclusiveSessionId?: string | undefined;
    readonly harnessVersion: string;
    readonly command: string;
    readonly baseUrl: string;
    readonly authHeader: string;
    readonly child: ChildProcess;
    readonly pgid: number | undefined;
    readonly isMemoryDb: boolean;
    readonly sseReconnectAttemptTimeoutMs: number;
    readonly onCatalogEvent: (dir: string | undefined) => void;
    readonly onEventPayload: (
      envelope: z.output<typeof rawSseEnvelopeSchema>,
    ) => void;
    readonly onSseDisconnected: () => void;
    readonly onSseReconnected: () => Promise<void>;
    readonly onExitCallback: () => void;
  }) {
    this.workerId = options.workerId;
    this.exclusiveSessionId = options.exclusiveSessionId;
    this.harnessVersion = options.harnessVersion;
    this.command = options.command;
    this.baseUrl = options.baseUrl;
    this.authHeader = options.authHeader;
    this.child = options.child;
    this.pgid = options.pgid;
    this.isMemoryDb = options.isMemoryDb;
    this.#sseReconnectAttemptTimeoutMs = options.sseReconnectAttemptTimeoutMs;
    this.#onCatalogEvent = options.onCatalogEvent;
    this.#onEventPayload = options.onEventPayload;
    this.#onSseDisconnected = options.onSseDisconnected;
    this.#onSseReconnected = options.onSseReconnected;
    this.#onExitCallback = options.onExitCallback;

    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", (chunk: string) => {
      this.#stderrTail += chunk;
      if (this.#stderrTail.length > STDERR_TAIL_LIMIT) {
        this.#stderrTail = this.#stderrTail.slice(-STDERR_TAIL_LIMIT);
      }
    });

    this.child.once("exit", (code, signal) => {
      this.#isAlive = false;
      this.#exitInfo = {
        code,
        signal,
        forcedKill: this.#forcedKillUsed,
      };
      this.#sseController.abort();
      for (const wake of this.#catalogWaiters) {
        wake();
      }
      this.#catalogWaiters.clear();
      for (const wake of this.#exitWaiters) {
        wake();
      }
      this.#exitWaiters.clear();
      this.#onExitCallback();
    });
  }

  static async spawnNew(options: {
    readonly workerId: string;
    readonly exclusiveSessionId?: string | undefined;
    readonly command: string;
    readonly harnessVersion: string;
    readonly cwd: string;
    readonly daemonEnv: Readonly<Record<string, string | undefined>>;
    readonly managedEnv?: Readonly<Record<string, string>> | undefined;
    readonly sseReconnectAttemptTimeoutMs: number;
    readonly onCatalogEvent: (dir: string | undefined) => void;
    readonly onEventPayload: (
      envelope: z.output<typeof rawSseEnvelopeSchema>,
    ) => void;
    readonly onSseDisconnected: () => void;
    readonly onSseReconnected: () => Promise<void>;
    readonly onExitCallback: () => void;
  }): Promise<OpenCodeServerLease> {
    const password = randomBytes(24).toString("base64url");
    const env = buildManagedHarnessEnv(options.daemonEnv, options.managedEnv);
    env.OPENCODE_DISABLE_AUTOUPDATE = "1";
    env.OPENCODE_PASSWORD = password;
    const isMemoryDb = (env.OPENCODE_DB ?? "").trim() === ":memory:";

    const child = spawn(options.command, ["serve", "--stdio", "--port", "0"], {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const pgid =
      process.platform !== "win32" && child.pid !== undefined
        ? child.pid
        : undefined;
    child.stdin.on("error", () => {
      // Ignore broken-pipe writes if child crashes concurrently.
    });

    const earlyStderr: string[] = [];
    const captureEarlyStderr = (chunk: Buffer | string) => {
      earlyStderr.push(String(chunk));
    };
    child.stderr.on("data", captureEarlyStderr);

    const baseUrl = await new Promise<string>((resolve, reject) => {
      let settled = false;
      const rl = createInterface({ input: child.stdout });
      const fail = (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        rl.close();
        reject(error);
      };

      const timer = setTimeout(() => {
        fail(
          new Error(
            `Timed out waiting for opencode serve startup banner. stderr=${earlyStderr.join("")}`,
          ),
        );
      }, 15_000);

      rl.on("line", (line) => {
        if (!settled) {
          const trimmed = line.trim();
          if (trimmed.length === 0) {
            return;
          }
          try {
            const parsed = openCodeServeBannerSchema.parse(JSON.parse(trimmed));
            settled = true;
            clearTimeout(timer);
            rl.close();
            resolve(parsed.url.replace(/\/+$/u, ""));
          } catch (error) {
            fail(
              new Error(
                `Invalid opencode serve startup line '${trimmed}': ${error instanceof Error ? error.message : String(error)}`,
              ),
            );
          }
        }
      });

      child.once("error", (err) => fail(err));
      child.once("exit", (code, signal) => {
        fail(
          new Error(
            `opencode serve exited during startup (code=${String(code)}, signal=${String(signal)}). stderr=${earlyStderr.join("")}`,
          ),
        );
      });
    }).catch((error: unknown) => {
      try {
        child.stdin.end();
      } catch {
        // Ignore already closed stdin.
      }
      if (pgid !== undefined) {
        try {
          process.kill(-pgid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore exited child.
          }
        }
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore exited child.
        }
      }
      throw error;
    });

    child.stderr.off("data", captureEarlyStderr);

    const authHeader = `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;
    const lease = new OpenCodeServerLease({
      workerId: options.workerId,
      ...(options.exclusiveSessionId !== undefined
        ? { exclusiveSessionId: options.exclusiveSessionId }
        : {}),
      harnessVersion: options.harnessVersion,
      command: options.command,
      baseUrl,
      authHeader,
      child,
      pgid,
      isMemoryDb,
      sseReconnectAttemptTimeoutMs: options.sseReconnectAttemptTimeoutMs,
      onCatalogEvent: options.onCatalogEvent,
      onEventPayload: options.onEventPayload,
      onSseDisconnected: options.onSseDisconnected,
      onSseReconnected: options.onSseReconnected,
      onExitCallback: options.onExitCallback,
    });

    try {
      await lease.#startEventPump();
      const info = await lease.getJson("/api/info", openCodeServerInfoSchema);
      if (!info.version.startsWith("2.")) {
        throw new Error(
          `opencode serve reported incompatible server version '${info.version}'.`,
        );
      }
      // Drain subsequent plugin output on stdout/stderr once handshake finishes so pipe buffers never fill up.
      child.stdout.resume();
      child.stderr.resume();
      return lease;
    } catch (error) {
      await lease.terminate();
      throw error;
    }
  }

  get isAlive(): boolean {
    return (
      this.#isAlive &&
      !this.draining &&
      !this.terminating &&
      this.child.exitCode === null
    );
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get activeBorrows(): number {
    return this.#activeBorrows;
  }

  get exitInfo(): OpenCodeLeaseTerminationInfo | undefined {
    return this.#exitInfo;
  }

  acquireBorrow(): void {
    this.#activeBorrows += 1;
  }

  releaseBorrow(): void {
    if (this.#activeBorrows > 0) {
      this.#activeBorrows -= 1;
    }
  }

  get stderrTail(): string {
    return this.#stderrTail;
  }

  toWorkerHandle(): HarnessWorkerHandle {
    return {
      workerId: this.workerId,
      harness: this.harness,
      harnessVersion: this.harnessVersion,
      ...(this.child.pid !== undefined ? { pid: this.child.pid } : {}),
      ...(this.pgid !== undefined ? { pgid: this.pgid } : {}),
    };
  }

  notifyCatalogChanged(dir: string | undefined): void {
    this.catalogEventVersion += 1;
    if (dir !== undefined) {
      this.dirCatalogEventVersions.set(
        dir,
        (this.dirCatalogEventVersions.get(dir) ?? 0) + 1,
      );
    }
    this.#onCatalogEvent(dir);
    for (const wake of this.#catalogWaiters) {
      wake();
    }
    this.#catalogWaiters.clear();
  }

  waitForCatalogSignal(timeoutMs: number): Promise<void> {
    if (!this.isAlive || timeoutMs <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#catalogWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.#catalogWaiters.add(done);
    });
  }

  async #startEventPump(): Promise<void> {
    let initialConnectedResolve: (() => void) | undefined;
    let initialConnectedReject: ((err: Error) => void) | undefined;
    const initialConnected = new Promise<void>((resolve, reject) => {
      initialConnectedResolve = resolve;
      initialConnectedReject = reject;
    });

    void (async () => {
      while (this.#isAlive && !this.terminating) {
        const attemptController = new AbortController();
        const forwardAbort = () => attemptController.abort();
        if (this.#sseController.signal.aborted) {
          attemptController.abort();
        } else {
          this.#sseController.signal.addEventListener("abort", forwardAbort, {
            once: true,
          });
        }
        try {
          let attemptConnectTimer: ReturnType<typeof setTimeout> | undefined =
            this.#sseConnectedOnce
              ? setTimeout(() => {
                  attemptController.abort();
                }, this.#sseReconnectAttemptTimeoutMs)
              : undefined;
          let res: Response;
          try {
            res = await fetch(`${this.baseUrl}/api/event`, {
              headers: {
                authorization: this.authHeader,
                accept: "text/event-stream",
              },
              signal: attemptController.signal,
            });
          } finally {
            if (attemptConnectTimer !== undefined) {
              clearTimeout(attemptConnectTimer);
              attemptConnectTimer = undefined;
            }
          }
          if (!res.ok || res.body === null) {
            throw new OpenCodeHttpError(
              res.status,
              `Failed to subscribe /api/event (HTTP ${String(res.status)})`,
            );
          }
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          while (this.#isAlive && !this.terminating) {
            const { value, done } = await reader.read();
            if (done) {
              break;
            }
            buffer += decoder.decode(value, { stream: true });
            const parsed = parseSseDataBlocks(buffer);
            buffer = parsed.remainder;
            for (const rawData of parsed.events) {
              this.#handleRawSseData(rawData, initialConnectedResolve, () => {
                initialConnectedResolve = undefined;
              });
            }
          }
          if (this.#isAlive && !this.terminating) {
            this.#onSseDisconnected();
          }
        } catch (error) {
          if (this.terminating || !this.#isAlive) {
            initialConnectedReject?.(
              error instanceof Error ? error : new Error(String(error)),
            );
            initialConnectedReject = undefined;
            break;
          }
          if (!this.#sseConnectedOnce) {
            if (isAbortError(error)) {
              initialConnectedReject?.(
                error instanceof Error ? error : new Error(String(error)),
              );
              initialConnectedReject = undefined;
              break;
            }
            initialConnectedReject?.(
              error instanceof Error ? error : new Error(String(error)),
            );
            initialConnectedReject = undefined;
            break;
          }
          this.#onSseDisconnected();
        } finally {
          this.#sseController.signal.removeEventListener("abort", forwardAbort);
        }

        if (this.#isAlive && !this.terminating) {
          await abortableDelay(40, this.#sseController.signal);
        }
      }
    })();

    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      connectTimer = setTimeout(() => {
        reject(
          new Error("Timed out waiting for OpenCode SSE server.connected"),
        );
      }, 10_000);
    });
    try {
      await Promise.race([initialConnected, timeout]);
    } finally {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
      }
    }
  }

  #handleRawSseData(
    rawData: string,
    initialResolve: (() => void) | undefined,
    clearInitial: () => void,
  ): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawData);
    } catch {
      return;
    }
    const envelopeParsed = rawSseEnvelopeSchema.safeParse(parsedJson);
    if (!envelopeParsed.success) {
      return;
    }
    const envelope = envelopeParsed.data;
    if (envelope.type === "server.connected") {
      const wasReconnect = this.#sseConnectedOnce;
      this.#sseConnectedOnce = true;
      initialResolve?.();
      clearInitial();
      if (wasReconnect) {
        void this.#onSseReconnected();
      }
      return;
    }

    if (CATALOG_REFRESH_EVENT_TYPES.has(envelope.type)) {
      const dir =
        envelope.location?.directory !== undefined
          ? normalizeWorkspaceDir(envelope.location.directory)
          : undefined;
      this.notifyCatalogChanged(dir);
    }

    this.#onEventPayload(envelope);
  }

  async requestRaw(
    apiPath: string,
    init?: {
      readonly method?: "GET" | "POST" | "DELETE" | "PATCH" | "PUT";
      readonly query?: URLSearchParams;
      readonly body?: unknown;
      readonly timeoutMs?: number | null;
      readonly signal?: AbortSignal;
    },
  ): Promise<Response> {
    const queryStr = init?.query?.toString();
    const url = `${this.baseUrl}${apiPath}${queryStr !== undefined && queryStr.length > 0 ? `?${queryStr}` : ""}`;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (init?.signal !== undefined) {
      if (init.signal.aborted) {
        controller.abort();
      } else {
        init.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    const timer =
      init?.timeoutMs === null
        ? undefined
        : setTimeout(() => controller.abort(), init?.timeoutMs ?? 15_000);
    try {
      const res = await fetch(url, {
        method: init?.method ?? "GET",
        headers: {
          authorization: this.authHeader,
          ...(init?.body !== undefined
            ? { "content-type": "application/json" }
            : {}),
        },
        ...(init?.body !== undefined
          ? { body: JSON.stringify(init.body) }
          : {}),
        signal: controller.signal,
      });
      if (!res.ok) {
        const bodyText = await res.text().catch(() => "");
        throw new OpenCodeHttpError(
          res.status,
          `OpenCode ${init?.method ?? "GET"} ${apiPath} failed (HTTP ${String(res.status)}): ${bodyText || res.statusText}`,
        );
      }
      return res;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      init?.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async getJson<TSchema extends z.ZodType>(
    apiPath: string,
    schema: TSchema,
    query?: URLSearchParams,
    signal?: AbortSignal,
  ): Promise<z.output<TSchema>> {
    const res = await this.requestRaw(apiPath, {
      method: "GET",
      ...(query !== undefined ? { query } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    const json: unknown = await res.json();
    return schema.parse(json);
  }

  async postJson<TSchema extends z.ZodType>(
    apiPath: string,
    body: unknown,
    schema: TSchema,
    query?: URLSearchParams,
    options?: {
      readonly timeoutMs?: number | null;
      readonly signal?: AbortSignal;
    },
  ): Promise<z.output<TSchema>> {
    const res = await this.requestRaw(apiPath, {
      method: "POST",
      ...(query !== undefined ? { query } : {}),
      body,
      ...(options?.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    });
    const json: unknown = await res.json();
    return schema.parse(json);
  }

  #signalProcessGroup(signal: NodeJS.Signals): void {
    if (this.pgid !== undefined) {
      try {
        process.kill(-this.pgid, signal);
        return;
      } catch {
        // Fall back to direct child kill if process group already disappeared.
      }
    }
    try {
      this.child.kill(signal);
    } catch {
      // Ignore already exited child.
    }
  }

  async ensureProcessGroupStopped(): Promise<void> {
    if (process.platform === "win32" || this.pgid === undefined) {
      return;
    }
    if (!isProcessGroupAlive(this.pgid)) {
      return;
    }
    this.#signalProcessGroup("SIGTERM");
    const termDeadline = Date.now() + 300;
    while (Date.now() < termDeadline) {
      if (!isProcessGroupAlive(this.pgid)) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (isProcessGroupAlive(this.pgid)) {
      this.#forcedKillUsed = true;
      this.#signalProcessGroup("SIGKILL");
      const killDeadline = Date.now() + 1000;
      while (Date.now() < killDeadline) {
        if (!isProcessGroupAlive(this.pgid)) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }

  async terminate(): Promise<void> {
    if (this.terminating) {
      return;
    }
    this.terminating = true;
    this.#sseController.abort();

    if (this.child.exitCode === null) {
      const exited = new Promise<void>((resolve) => {
        this.child.once("exit", () => resolve());
        this.#exitWaiters.add(resolve);
      });
      // Release the stdin orphan-prevention lease first so `opencode serve --stdio` exits cleanly.
      try {
        this.child.stdin?.end();
      } catch {
        // Ignore already closed stdin.
      }

      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const settledCleanly = await Promise.race([
        exited.then(() => true),
        new Promise<boolean>((resolve) => {
          graceTimer = setTimeout(() => resolve(false), PROCESS_EXIT_GRACE_MS);
        }),
      ]);
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
      }
      if (!settledCleanly && this.child.exitCode === null) {
        this.#forcedKillUsed = true;
        this.#signalProcessGroup("SIGKILL");
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          exited,
          new Promise<void>((resolve) => {
            killTimer = setTimeout(resolve, 1000);
          }),
        ]);
        if (killTimer !== undefined) {
          clearTimeout(killTimer);
        }
      }
    }
    await this.ensureProcessGroupStopped();
    this.#isAlive = false;
  }
}

/**
 * Adapter driving OpenCode V2 (`opencode serve --stdio --port 0`) over
 * Basic-Auth HTTP and `/api/event` SSE, preserving provider-qualified model
 * identities, cold-start catalog readiness, durable gap detection, descendant
 * job interrupt cascading, and `opencode-go`-scoped quota snapshots.
 */
export class OpenCodeAdapter implements HarnessAdapter {
  readonly harness = "opencode";
  readonly #daemonEnv: Readonly<Record<string, string | undefined>>;
  readonly #commandName: string;
  readonly #catalogSettleTimeoutMs: number;
  readonly #dispatchAckTimeoutMs: number;
  readonly #sseDisconnectGraceMs: number;
  readonly #managedWorkerCallbacks?:
    | ManagedWorkerLifecycleCallbacks
    | undefined;

  readonly #sessionLeasesBySession = new Map<string, OpenCodeServerLease>();
  readonly #sessionSpawnInFlightBySession = new Map<
    string,
    Promise<OpenCodeServerLease>
  >();
  readonly #probeLeases = new Set<OpenCodeServerLease>();
  readonly #probeSpawns = new Set<Promise<OpenCodeServerLease>>();
  #shuttingDown = false;
  #workerSeq = 0;
  #hits = 0;
  #misses = 0;
  #evictions = 0;
  #catalogRevision = 0;
  #lastLeaseTermination: OpenCodeLeaseTerminationInfo | undefined;

  readonly #catalogCacheByDir = new Map<string, CachedWorkspaceCatalog>();
  readonly #modelHasCostByDirAndModel = new Map<string, boolean>();
  readonly #sessionIdsOpen = new Set<string>();
  readonly #inflightQuotaPromises = new Set<Promise<unknown>>();
  readonly #terminatingLeases = new Set<OpenCodeServerLease>();
  readonly #pendingInterruptsByStarSession = new Map<
    string,
    Set<Promise<void>>
  >();
  readonly #pendingInterruptsByNativeSession = new Map<
    string,
    Set<Promise<void>>
  >();

  constructor(options: OpenCodeAdapterOptions) {
    this.#daemonEnv = options.daemonEnv;
    this.#commandName = options.commandName ?? "opencode";
    this.#catalogSettleTimeoutMs =
      options.catalogSettleTimeoutMs ?? DEFAULT_CATALOG_SETTLE_TIMEOUT_MS;
    this.#dispatchAckTimeoutMs =
      options.dispatchAckTimeoutMs !== undefined &&
      Number.isSafeInteger(options.dispatchAckTimeoutMs) &&
      options.dispatchAckTimeoutMs > 0
        ? options.dispatchAckTimeoutMs
        : DEFAULT_DISPATCH_ACK_TIMEOUT_MS;
    this.#sseDisconnectGraceMs =
      options.sseDisconnectGraceMs !== undefined &&
      Number.isSafeInteger(options.sseDisconnectGraceMs) &&
      options.sseDisconnectGraceMs > 0
        ? options.sseDisconnectGraceMs
        : DEFAULT_SSE_DISCONNECT_GRACE_MS;
    this.#managedWorkerCallbacks = options.managedWorkerCallbacks;
  }

  #allActiveLeases(): OpenCodeServerLease[] {
    return [...this.#sessionLeasesBySession.values()];
  }

  #findLeaseForTurn(turnId: string): OpenCodeServerLease | undefined {
    for (const lease of this.#allActiveLeases()) {
      if (lease.activeTurnIds.has(turnId)) {
        return lease;
      }
    }
    return undefined;
  }

  #notifyLeaseClosed(lease: OpenCodeServerLease): void {
    if (!lease.closedNotified) {
      lease.closedNotified = true;
      this.#managedWorkerCallbacks?.onWorkerClosed?.(lease.workerId);
    }
  }

  getCatalogRevision(): number {
    return this.#catalogRevision;
  }

  isCatalogMonitored(): boolean {
    return false;
  }

  getLastLeaseTermination(): OpenCodeLeaseTerminationInfo | undefined {
    return this.#lastLeaseTermination;
  }

  #invalidateCatalogCache(): void {
    this.#catalogCacheByDir.clear();
    this.#catalogRevision += 1;
  }

  async #terminateAndRecord(lease: OpenCodeServerLease): Promise<void> {
    this.#terminatingLeases.add(lease);
    try {
      await lease.terminate();
    } finally {
      this.#terminatingLeases.delete(lease);
      this.#notifyLeaseClosed(lease);
    }
    if (lease.exitInfo !== undefined) {
      this.#lastLeaseTermination = lease.exitInfo;
    }
  }

  getWorkerPoolStats(): HarnessWorkerPoolStats {
    const managedProcesses = [];
    for (const lease of this.#allActiveLeases()) {
      if (lease.isAlive && lease.pid !== undefined) {
        managedProcesses.push({
          pid: lease.pid,
          harness: this.harness,
          activeSessions: lease.openSessionIds.size,
          ...(lease.idleSince !== undefined && lease.activeTurnIds.size === 0
            ? { idleSince: lease.idleSince }
            : {}),
        });
      }
    }
    return {
      hits: this.#hits,
      misses: this.#misses,
      evictions: this.#evictions,
      managedProcesses,
    };
  }

  getManagedProcessTargets(): readonly {
    readonly pid: number;
    readonly pgid?: number;
  }[] {
    const targets: { readonly pid: number; readonly pgid?: number }[] = [];
    const seen = new Set<number>();
    const leases = [
      ...this.#allActiveLeases(),
      ...this.#probeLeases,
      ...this.#terminatingLeases,
    ];
    for (const lease of leases) {
      if (lease.isAlive && lease.pid !== undefined && !seen.has(lease.pid)) {
        seen.add(lease.pid);
        targets.push({
          pid: lease.pid,
          ...(lease.pgid !== undefined ? { pgid: lease.pgid } : {}),
        });
      }
    }
    return targets;
  }

  async #preflightBinary(signal?: AbortSignal): Promise<
    | {
        readonly kind: "ok";
        readonly command: string;
        readonly version: string;
      }
    | {
        readonly kind: "error";
        readonly status: HarnessHealthStatus;
        readonly command?: string;
        readonly message: string;
      }
  > {
    throwIfAborted(signal);
    const command = resolveExecutableOnPath(
      this.#commandName,
      this.#daemonEnv.PATH,
    );
    if (command === undefined) {
      return {
        kind: "error",
        status: "not_found",
        command: this.#commandName,
        message: `Executable '${this.#commandName}' was not found on daemon PATH.`,
      };
    }

    try {
      const { stdout } = await execFileAsync(command, ["--version"], {
        env: buildManagedHarnessEnv(this.#daemonEnv),
        encoding: "utf8",
        timeout: 5000,
        ...(signal !== undefined ? { signal } : {}),
      });
      const parsed = assertOpenCodeV2CompatibleVersion(stdout);
      return {
        kind: "ok",
        command,
        version: parsed.version,
      };
    } catch (error) {
      if (signal?.aborted) {
        throw createAbortError();
      }
      const message = error instanceof Error ? error.message : String(error);
      const isVersionError =
        message.includes("Unsupported OpenCode version") ||
        message.includes("Unable to parse OpenCode version");
      return {
        kind: "error",
        status: isVersionError ? "protocol_error" : "spawn_failed",
        command,
        message,
      };
    }
  }

  async #acquireProbeLease(
    cwd: string,
    signal?: AbortSignal,
  ): Promise<OpenCodeServerLease> {
    throwIfAborted(signal);
    if (this.#shuttingDown) {
      throw new Error("OpenCode adapter is shutting down.");
    }

    const spawnPromise = (async () => {
      const preflight = await this.#preflightBinary(signal);
      if (preflight.kind !== "ok") {
        throw new OpenCodeHttpError(
          preflight.status === "not_found" ? 404 : 500,
          preflight.message,
        );
      }

      this.#workerSeq += 1;
      const workerId = `oc_probe_${String(this.#workerSeq)}`;
      let leaseRef: OpenCodeServerLease | undefined;
      const lease = await OpenCodeServerLease.spawnNew({
        workerId,
        command: preflight.command,
        harnessVersion: preflight.version,
        cwd: resolvePooledWorkerCwd(this.#daemonEnv, cwd),
        daemonEnv: this.#daemonEnv,
        sseReconnectAttemptTimeoutMs: Math.max(
          250,
          Math.min(10_000, this.#sseDisconnectGraceMs),
        ),
        onCatalogEvent: (dir) => {
          if (dir === undefined) {
            leaseRef?.readyDirs.clear();
          } else {
            leaseRef?.readyDirs.delete(normalizeWorkspaceDir(dir));
          }
        },
        onEventPayload: () => {},
        onSseDisconnected: () => {
          leaseRef?.readyDirs.clear();
        },
        onSseReconnected: async () => {},
        onExitCallback: () => {
          if (leaseRef !== undefined) {
            this.#handleLeaseExit(leaseRef);
          }
        },
      });
      leaseRef = lease;
      if (this.#shuttingDown) {
        await this.#terminateAndRecord(lease);
        throw new Error("OpenCode adapter is shutting down.");
      }
      this.#probeLeases.add(lease);
      return lease;
    })();

    this.#probeSpawns.add(spawnPromise);
    try {
      return await raceWithAbort(spawnPromise, signal);
    } finally {
      this.#probeSpawns.delete(spawnPromise);
    }
  }

  async #releaseProbeLease(lease: OpenCodeServerLease): Promise<void> {
    this.#probeLeases.delete(lease);
    await this.#terminateAndRecord(lease);
  }

  async #acquireSessionLease(
    sessionId: string,
    cwd: string,
    managedCallerEnv:
      | { readonly sessionId: string; readonly callerToken: string }
      | undefined,
    allowNestedDispatch: boolean,
    signal?: AbortSignal,
  ): Promise<{
    readonly lease: OpenCodeServerLease;
    readonly spawnedForCall: boolean;
    readonly cacheHit: boolean;
  }> {
    while (true) {
      throwIfAborted(signal);
      if (this.#shuttingDown) {
        throw new Error("OpenCode adapter is shutting down.");
      }

      const existing = this.#sessionLeasesBySession.get(sessionId);
      if (existing?.isAlive) {
        existing.acquireBorrow();
        this.#hits += 1;
        return { lease: existing, spawnedForCall: false, cacheHit: true };
      }

      const inflight = this.#sessionSpawnInFlightBySession.get(sessionId);
      if (inflight !== undefined) {
        await raceWithAbort(inflight, signal);
        continue;
      }

      const spawnPromise = (async () => {
        const preflight = await this.#preflightBinary();
        if (preflight.kind !== "ok") {
          throw new OpenCodeHttpError(
            preflight.status === "not_found" ? 404 : 500,
            preflight.message,
          );
        }

        this.#workerSeq += 1;
        const workerId = `oc_wrk_${String(this.#workerSeq)}`;
        const workerReg = this.#managedWorkerCallbacks?.onWorkerCreated?.({
          workerId,
          harness: this.harness,
          exclusiveSessionId: sessionId,
        });
        const extraManagedEnv: Record<string, string> = {
          ...workerReg?.env,
          ...(managedCallerEnv !== undefined
            ? {
                STAR_MANAGED_SESSION_ID: managedCallerEnv.sessionId,
                STAR_MANAGED_CALLER_TOKEN: managedCallerEnv.callerToken,
              }
            : {}),
          ...(allowNestedDispatch ? { STAR_MANAGED_NESTED_DISPATCH: "1" } : {}),
        };
        let leaseRef: OpenCodeServerLease | undefined;
        let lease: OpenCodeServerLease;
        try {
          lease = await OpenCodeServerLease.spawnNew({
            workerId,
            exclusiveSessionId: sessionId,
            command: preflight.command,
            harnessVersion: preflight.version,
            cwd: resolvePooledWorkerCwd(this.#daemonEnv, cwd),
            daemonEnv: this.#daemonEnv,
            managedEnv: extraManagedEnv,
            sseReconnectAttemptTimeoutMs: Math.max(
              250,
              Math.min(10_000, this.#sseDisconnectGraceMs),
            ),
            onCatalogEvent: (dir) => {
              this.#catalogRevision += 1;
              if (dir === undefined) {
                this.#catalogCacheByDir.clear();
                leaseRef?.readyDirs.clear();
              } else {
                const normalized = normalizeWorkspaceDir(dir);
                this.#catalogCacheByDir.delete(normalized);
                leaseRef?.readyDirs.delete(normalized);
              }
            },
            onEventPayload: (envelope) => {
              if (leaseRef !== undefined) {
                this.#handleSseEvent(leaseRef, envelope);
              }
            },
            onSseDisconnected: () => {
              if (leaseRef !== undefined) {
                leaseRef.readyDirs.clear();
                this.#invalidateCatalogCache();
                this.#markActiveTurnTranscriptGaps(leaseRef);
              }
            },
            onSseReconnected: async () => {
              if (leaseRef !== undefined) {
                await this.#reconcileActiveTurnsAfterReconnect(leaseRef);
              }
            },
            onExitCallback: () => {
              if (leaseRef !== undefined) {
                this.#handleLeaseExit(leaseRef);
              }
            },
          });
        } catch (error) {
          this.#managedWorkerCallbacks?.onWorkerClosed?.(workerId);
          throw error;
        }
        leaseRef = lease;
        if (this.#shuttingDown) {
          await this.#terminateAndRecord(lease);
          throw new Error("OpenCode adapter is shutting down.");
        }
        lease.acquireBorrow();
        this.#sessionLeasesBySession.set(sessionId, lease);
        this.#misses += 1;
        return lease;
      })();

      this.#sessionSpawnInFlightBySession.set(sessionId, spawnPromise);
      try {
        const lease = await spawnPromise;
        return { lease, spawnedForCall: true, cacheHit: false };
      } finally {
        if (
          this.#sessionSpawnInFlightBySession.get(sessionId) === spawnPromise
        ) {
          this.#sessionSpawnInFlightBySession.delete(sessionId);
        }
      }
    }
  }

  #handleLeaseExit(lease: OpenCodeServerLease): void {
    this.#notifyLeaseClosed(lease);
    if (lease.exclusiveSessionId !== undefined) {
      if (
        this.#sessionLeasesBySession.get(lease.exclusiveSessionId) === lease
      ) {
        this.#sessionLeasesBySession.delete(lease.exclusiveSessionId);
      }
    } else {
      this.#probeLeases.delete(lease);
    }
    if (lease.exitInfo !== undefined) {
      this.#lastLeaseTermination = lease.exitInfo;
    }
    const active = [...lease.activeTurnsByTurnId.values()];
    if (active.length === 0) {
      return;
    }
    const detail =
      lease.stderrTail.trim().length > 0
        ? ` (${lease.stderrTail.trim().slice(-400)})`
        : "";
    const settleActiveTurns = (groupStillAlive: boolean) => {
      if (lease.exitInfo !== undefined) {
        this.#lastLeaseTermination = lease.exitInfo;
      }
      for (const turn of active) {
        this.#closeDanglingTools(turn, "failed", "unknown");
        const recoverable = lease.isMemoryDb
          ? false
          : turn.request.nativeSessionId !== undefined ||
            turn.hasStreamedTranscript;
        if (groupStillAlive) {
          const msg = `OpenCode server exited unexpectedly while worker process group child processes remain active (pgid=${String(lease.pgid)})${detail}.`;
          turn.markDispatchUncertain("adapter_stream_disconnected", msg);
          turn.finish({
            status: "unknown",
            unknownReason: turn.unknownReason ?? "adapter_stream_disconnected",
            unknownDetail: turn.unknownDetail ?? msg,
            observedTarget: turn.observedTarget,
            error: {
              code: "process_crashed",
              message: msg,
            },
            nativeContextRecoverable: recoverable,
            hasTranscriptGap: true,
          });
          continue;
        }
        turn.finish({
          status: "lost",
          observedTarget: turn.observedTarget,
          error: {
            code: "process_crashed",
            message: `OpenCode server exited unexpectedly while turn '${turn.request.turnId}' was running${detail}.`,
          },
          nativeContextRecoverable: recoverable,
          hasTranscriptGap: true,
        });
      }
    };

    if (this.#shuttingDown || lease.terminating) {
      void lease.ensureProcessGroupStopped().then(() => {
        settleActiveTurns(false);
      });
      return;
    }

    const groupStillAlive =
      process.platform !== "win32" && isProcessGroupAlive(lease.pgid);
    settleActiveTurns(groupStillAlive);
  }

  async #fetchWorkspaceCatalogReady(
    lease: OpenCodeServerLease,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<CachedWorkspaceCatalog> {
    throwIfAborted(signal);
    const resolvedDir = normalizeWorkspaceDir(cwd);
    const query = new URLSearchParams();
    query.set("location[directory]", resolvedDir);
    const deadline = Date.now() + this.#catalogSettleTimeoutMs;

    while (true) {
      throwIfAborted(signal);
      if (!lease.isAlive) {
        throw new Error(
          `OpenCode server exited while waiting for workspace catalog '${resolvedDir}'.`,
        );
      }
      const eventRevBefore = lease.catalogEventVersion;
      const [pluginsRes, providersRes, modelsRes] = await Promise.all([
        lease.getJson(
          "/api/plugin",
          openCodePluginListResponseSchema,
          query,
          signal,
        ),
        lease.getJson(
          "/api/provider",
          openCodeProviderListResponseSchema,
          query,
          signal,
        ),
        lease.getJson(
          "/api/model",
          openCodeModelListResponseSchema,
          query,
          signal,
        ),
      ]);

      const plugins = pluginsRes.data;
      const allPluginsSettled =
        plugins.length > 0 &&
        plugins.every(
          (plugin) =>
            plugin.state.status === "active" ||
            plugin.state.status === "failed",
        );

      if (allPluginsSettled) {
        if (lease.catalogEventVersion !== eventRevBefore) {
          continue;
        }
        const mapped = mapOpenCodeModelsToCatalog({
          observedAt: new Date().toISOString(),
          models: modelsRes.data,
          providers: providersRes.data,
        });
        for (const [qualified, entry] of mapped.lookup) {
          this.#modelHasCostByDirAndModel.set(
            `${resolvedDir}\0${qualified}`,
            entry.hasCostTable,
          );
        }
        const cached: CachedWorkspaceCatalog = {
          models: mapped.models,
          lookup: mapped.lookup,
          revision: this.#catalogRevision,
        };
        lease.readyDirs.add(resolvedDir);
        this.#catalogCacheByDir.set(resolvedDir, cached);
        return cached;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `OpenCode workspace catalog for '${resolvedDir}' is not ready within timeout (plugins=${String(plugins.length)}).`,
        );
      }
      await raceWithAbort(
        lease.waitForCatalogSignal(Math.min(remaining, 1000)),
        signal,
      );
    }
  }

  async probe(
    cwd: string,
    options?: {
      readonly refresh?: boolean | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<HarnessProbeOutcome> {
    throwIfAborted(options?.signal);
    const observedAt = new Date().toISOString();
    const resolvedDir = normalizeWorkspaceDir(cwd);

    const preflight = await this.#preflightBinary(options?.signal);
    if (preflight.kind !== "ok") {
      return {
        health: {
          harness: this.harness,
          status: preflight.status,
          ...(preflight.command !== undefined
            ? { command: preflight.command }
            : {}),
          message: preflight.message,
          observedAt,
        },
        models: [],
      };
    }

    let lease: OpenCodeServerLease | undefined;
    try {
      lease = await this.#acquireProbeLease(resolvedDir, options?.signal);
      const catalog = await this.#fetchWorkspaceCatalogReady(
        lease,
        resolvedDir,
        options?.signal,
      );
      return {
        health: {
          harness: this.harness,
          status: "ready",
          version: lease.harnessVersion,
          command: lease.command,
          observedAt,
        },
        models: catalog.models,
      };
    } catch (error) {
      if (options?.signal?.aborted || isAbortError(error)) {
        throw createAbortError();
      }
      return {
        health: {
          harness: this.harness,
          status:
            error instanceof OpenCodeHttpError &&
            (error.status === 401 || error.status === 403)
              ? "auth_failed"
              : "protocol_error",
          version: preflight.version,
          command: preflight.command,
          message: error instanceof Error ? error.message : String(error),
          observedAt,
        },
        models: [],
      };
    } finally {
      if (lease !== undefined) {
        await this.#releaseProbeLease(lease);
      }
    }
  }

  async probeQuotaDetailed(options?: {
    readonly refresh?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<HarnessQuotaProbeOutcome> {
    throwIfAborted(options?.signal);
    const observedAt = new Date().toISOString();
    if (this.#shuttingDown) {
      return {
        status: "probe_failed",
        observedAt,
        error: "OpenCode adapter is shutting down.",
      };
    }
    const run = (async (): Promise<HarnessQuotaProbeOutcome> => {
      const preflight = await this.#preflightBinary(options?.signal);
      if (preflight.kind !== "ok") {
        return {
          status: "probe_failed",
          observedAt,
          error: preflight.message,
        };
      }
      if (this.#shuttingDown) {
        return {
          status: "probe_failed",
          observedAt,
          error: "OpenCode adapter is shutting down.",
        };
      }

      let lease: OpenCodeServerLease | undefined;
      try {
        lease = await this.#acquireProbeLease(
          this.#daemonEnv.HOME ?? "/",
          options?.signal,
        );
        const raw = await lease.getJson(
          "/api/experimental/usage/limits",
          openCodeUsageLimitsResponseSchema,
          undefined,
          options?.signal,
        );
        throwIfAborted(options?.signal);
        if (this.#shuttingDown) {
          return {
            status: "probe_failed",
            observedAt,
            error: "OpenCode adapter is shutting down.",
          };
        }
        const parsed = parseOpenCodeUsageLimits(raw.data, observedAt);
        if (parsed.windows.length === 0) {
          return {
            status: "no_data",
            observedAt,
          };
        }
        return {
          status: "updated",
          observedAt,
          snapshot: parsed,
        };
      } catch (error) {
        if (options?.signal?.aborted || isAbortError(error)) {
          throw createAbortError();
        }
        if (this.#shuttingDown) {
          return {
            status: "probe_failed",
            observedAt,
            error: "OpenCode adapter is shutting down.",
          };
        }
        const message = error instanceof Error ? error.message : String(error);
        if (
          error instanceof OpenCodeHttpError &&
          (error.status === 401 || error.status === 403)
        ) {
          return {
            status: "probe_failed",
            observedAt,
            error: message,
            snapshot: {
              harness: this.harness,
              observedAt,
              authError: message,
              windows: [],
            },
          };
        }
        if (error instanceof OpenCodeHttpError && error.status === 429) {
          return {
            status: "probe_failed",
            observedAt,
            error: message,
            snapshot: {
              harness: this.harness,
              observedAt,
              rateLimitError: message,
              windows: [],
            },
          };
        }
        return {
          status: "probe_failed",
          observedAt,
          error: message,
        };
      } finally {
        if (lease !== undefined) {
          await this.#releaseProbeLease(lease);
        }
      }
    })();

    this.#inflightQuotaPromises.add(run);
    try {
      return await run;
    } finally {
      this.#inflightQuotaPromises.delete(run);
    }
  }

  async probeQuota(options?: {
    readonly refresh?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<Omit<QuotaSnapshot, "snapshotId" | "nodeId"> | undefined> {
    const detailed = await this.probeQuotaDetailed(options);
    if (detailed.status === "updated") {
      return detailed.snapshot;
    }
    if (detailed.status === "probe_failed") {
      return detailed.snapshot;
    }
    return undefined;
  }

  async #awaitPendingInterrupts(
    starSessionId: string,
    nativeSessionId?: string,
  ): Promise<void> {
    while (true) {
      const pending: Promise<void>[] = [];
      const byStar = this.#pendingInterruptsByStarSession.get(starSessionId);
      if (byStar !== undefined) {
        pending.push(...byStar);
      }
      if (nativeSessionId !== undefined) {
        const byNative =
          this.#pendingInterruptsByNativeSession.get(nativeSessionId);
        if (byNative !== undefined) {
          pending.push(...byNative);
        }
      }
      if (pending.length === 0) {
        return;
      }
      await Promise.allSettled(pending);
    }
  }

  #trackInterruptCascade(
    starSessionId: string,
    nativeSessionId: string,
    promise: Promise<void>,
  ): void {
    let byStar = this.#pendingInterruptsByStarSession.get(starSessionId);
    if (byStar === undefined) {
      byStar = new Set();
      this.#pendingInterruptsByStarSession.set(starSessionId, byStar);
    }
    byStar.add(promise);

    let byNative = this.#pendingInterruptsByNativeSession.get(nativeSessionId);
    if (byNative === undefined) {
      byNative = new Set();
      this.#pendingInterruptsByNativeSession.set(nativeSessionId, byNative);
    }
    byNative.add(promise);

    void promise.finally(() => {
      byStar.delete(promise);
      if (byStar.size === 0) {
        this.#pendingInterruptsByStarSession.delete(starSessionId);
      }
      byNative.delete(promise);
      if (byNative.size === 0) {
        this.#pendingInterruptsByNativeSession.delete(nativeSessionId);
      }
    });
  }

  async #releaseLeaseIfIdle(lease: OpenCodeServerLease): Promise<void> {
    if (
      lease.draining ||
      lease.terminating ||
      lease.activeBorrows > 0 ||
      lease.openSessionIds.size > 0 ||
      lease.activeTurnIds.size > 0
    ) {
      return;
    }
    if (lease.exclusiveSessionId !== undefined) {
      if (
        this.#sessionLeasesBySession.get(lease.exclusiveSessionId) === lease
      ) {
        lease.draining = true;
        this.#sessionLeasesBySession.delete(lease.exclusiveSessionId);
        await this.#terminateAndRecord(lease);
      }
      return;
    }
  }

  #findActiveTurnBySession(
    lease: OpenCodeServerLease,
    nativeSessionId: string,
  ): ActiveOpenCodeTurn | undefined {
    for (const turn of lease.activeTurnsByTurnId.values()) {
      if (turn.nativeSessionId === nativeSessionId) {
        return turn;
      }
    }
    return undefined;
  }

  #recordTargetDivergenceIfNeeded(options: {
    readonly turn: ActiveOpenCodeTurn;
    readonly nativeType: string;
    readonly observedProviderID?: string | undefined;
    readonly observedModelId?: string | undefined;
    readonly observedVariant?: string | undefined;
    readonly nativePayload?: unknown;
  }): void {
    const { turn } = options;
    const requested = turn.request.target;
    const observedModel =
      options.observedProviderID !== undefined &&
      options.observedModelId !== undefined
        ? formatOpenCodeModelRef(
            options.observedProviderID,
            options.observedModelId,
          )
        : undefined;
    const modelDiverged =
      observedModel !== undefined && observedModel !== requested.model;
    const effortDiverged =
      requested.effort !== undefined &&
      options.observedVariant !== undefined &&
      options.observedVariant !== requested.effort;
    if (!modelDiverged && !effortDiverged) {
      return;
    }

    const dedupKey = `${options.nativeType}:${observedModel ?? ""}:${options.observedVariant ?? ""}`;
    if (turn.emittedDivergences.has(dedupKey)) {
      return;
    }
    turn.emittedDivergences.add(dedupKey);

    const summary = modelDiverged
      ? `Requested model '${requested.model}' diverged to '${observedModel}'`
      : `Requested effort '${requested.effort ?? ""}' diverged to '${options.observedVariant ?? ""}'`;
    turn.onEvent({
      kind: "transcript_item",
      harnessVersion: turn.observedTarget.harnessVersion,
      itemKind: "native_other",
      role: "standalone",
      observedAt: new Date().toISOString(),
      nativeType: options.nativeType,
      contentText: JSON.stringify({
        requestedTarget: requested,
        observedTarget: {
          ...(options.observedProviderID !== undefined
            ? { provider: options.observedProviderID }
            : {}),
          ...(observedModel !== undefined ? { model: observedModel } : {}),
          ...(options.observedVariant !== undefined
            ? { effort: options.observedVariant }
            : {}),
        },
      }),
      completeness: "complete",
      summary,
      extraFields: {
        targetDivergence: true,
        requestedModel: requested.model,
        ...(requested.effort !== undefined
          ? { requestedEffort: requested.effort }
          : {}),
        ...(observedModel !== undefined ? { observedModel } : {}),
        ...(options.observedVariant !== undefined
          ? { observedEffort: options.observedVariant }
          : {}),
      },
      ...(options.nativePayload !== undefined
        ? { nativePayload: sanitizeOpenCodeRawEvent(options.nativePayload) }
        : {}),
    });
    if (turn.request.tracingEnabled) {
      turn.onEvent({
        kind: "trace",
        phase: "opencode.target_divergence",
        detail: summary,
      });
    }
  }

  #closeDanglingTools(
    turn: ActiveOpenCodeTurn,
    status: "completed" | "failed" | "interrupted",
    completeness: TranscriptCompleteness,
  ): void {
    const observedAt = new Date().toISOString();
    for (const [toolCallId, meta] of turn.activeTools) {
      turn.onEvent({
        kind: "tool_call",
        harnessVersion: turn.observedTarget.harnessVersion,
        toolCallId,
        nativeType: "session.tool.ended",
        nativeItemId: meta.nativeItemId,
        toolName: meta.toolName,
        status,
        observedAt,
        completeness,
      });
    }
    turn.activeTools.clear();
  }

  #recordReconnectGap(
    lease: OpenCodeServerLease,
    turn: ActiveOpenCodeTurn,
  ): void {
    if (!turn.hasTranscriptGap) {
      turn.hasTranscriptGap = true;
      turn.hasStreamedTranscript = true;
      turn.onEvent({
        kind: "transcript_item",
        harnessVersion: lease.harnessVersion,
        itemKind: "gap",
        role: "gap",
        observedAt: new Date().toISOString(),
        completeness: "missing_gap",
        summary: "OpenCode SSE event stream disconnected during active turn.",
      });
    }
  }

  #markActiveTurnTranscriptGaps(lease: OpenCodeServerLease): void {
    for (const turn of lease.activeTurnsByTurnId.values()) {
      this.#recordReconnectGap(lease, turn);
      if (turn.sseDisconnectTimer === undefined) {
        turn.sseDisconnectTimer = setTimeout(() => {
          turn.sseDisconnectTimer = undefined;
          if (lease.activeTurnsByTurnId.get(turn.request.turnId) === turn) {
            turn.markDispatchUncertain(
              "adapter_stream_disconnected",
              "OpenCode SSE event stream disconnected and could not be re-established within grace window.",
            );
          }
        }, this.#sseDisconnectGraceMs);
        turn.sseDisconnectTimer.unref();
      }
    }
  }

  async #reconcileActiveTurnsAfterReconnect(
    lease: OpenCodeServerLease,
  ): Promise<void> {
    const isTurnStillActive = (turn: ActiveOpenCodeTurn): boolean =>
      lease.activeTurnsByTurnId.get(turn.request.turnId) === turn;

    const turns = [...lease.activeTurnsByTurnId.values()];
    for (const turn of turns) {
      if (turn.sseDisconnectTimer !== undefined) {
        clearTimeout(turn.sseDisconnectTimer);
        turn.sseDisconnectTimer = undefined;
      }
      if (!isTurnStillActive(turn)) {
        continue;
      }
      try {
        const [sessionRes, msgRes] = await Promise.all([
          lease.getJson(
            `/api/session/${encodeURIComponent(turn.nativeSessionId)}`,
            openCodeSessionResponseSchema,
          ),
          lease.getJson(
            `/api/session/${encodeURIComponent(turn.nativeSessionId)}/message`,
            openCodeMessageListResponseSchema,
          ),
        ]);

        if (!isTurnStillActive(turn)) {
          continue;
        }

        // OpenCode returns messages newest first and retains the last outcome
        // while waiting for a notification. Scope replay to the current prompt
        // or its shell wakeup, then apply each idle boundary in execution order.
        const history = msgRes.data.filter(
          (message) => !turn.baselineMessageIds.has(message.id),
        );
        // A queued follow-up may not have reached history yet. The old idle
        // marker and session outcome still describe the preceding execution.
        if (
          !turn.background &&
          turn.request.nativeSessionId !== undefined &&
          !history.some(
            (message) =>
              message.type === "user" || message.type === "assistant",
          )
        ) {
          turn.markDispatchUncertain(
            "adapter_stream_disconnected",
            "The current prompt is not yet visible in OpenCode history after reconnecting.",
          );
          continue;
        }
        const start = turn.background
          ? history.findLastIndex((message) => {
              if (message.type !== "synthetic") return false;
              const shellID = asPlainRecord(message.metadata)?.shellID;
              return (
                typeof shellID === "string" &&
                (turn.pendingShells.has(shellID) ||
                  turn.deliveredShells.has(shellID))
              );
            })
          : history.findIndex((message) => message.type === "user");
        if (turn.background && start < 0) {
          turn.markDispatchUncertain(
            "adapter_stream_disconnected",
            "Could not confirm delivery of the background shell notification after reconnecting.",
          );
          continue;
        }

        const messages = history
          .slice(0, start < 0 ? history.length : start + 1)
          .reverse();
        const time = asPlainRecord(sessionRes.data.time);
        const busy =
          typeof time?.busy === "number" &&
          (typeof time.idle !== "number" || time.busy > time.idle);
        let current = turn;
        let offset = 0;
        for (const [index, marker] of messages.entries()) {
          if (marker.type !== "idle" || typeof marker.outcome !== "string")
            continue;
          this.#replayExecution(
            lease,
            current,
            messages.slice(offset, index),
            marker.outcome,
          );
          // Only a synchronous handoff can own more messages from this snapshot.
          const next = this.#findActiveTurnBySession(
            lease,
            turn.nativeSessionId,
          );
          if (
            next === undefined ||
            next === current ||
            index + 1 === messages.length
          )
            break;
          current = next;
          this.#recordReconnectGap(lease, current);
          offset = index + 1;
        }
        if (isTurnStillActive(current) && messages.at(-1)?.type !== "idle") {
          // Older servers may only expose a session outcome. A continuation
          // requires its own idle marker so the parent cannot settle it.
          this.#replayExecution(
            lease,
            current,
            messages.slice(offset),
            current.background || busy ? undefined : sessionRes.data.outcome,
          );
        }
      } catch {
        // Keep waiting for further SSE events or server exit if reconnect probe races.
      }
    }
  }

  #replayExecution(
    lease: OpenCodeServerLease,
    turn: ActiveOpenCodeTurn,
    messages: z.output<typeof openCodeMessageListResponseSchema>["data"],
    outcome: string | null | undefined,
  ): void {
    const isTurnStillActive = (candidate: ActiveOpenCodeTurn): boolean =>
      lease.activeTurnsByTurnId.get(candidate.request.turnId) === candidate;
    const isTurnTerminal = outcome !== undefined && outcome !== null;
    const normalizedDir = normalizeWorkspaceDir(turn.request.cwd);

    for (const rawMsg of messages) {
      if (rawMsg.type === "synthetic") {
        const shellID = asPlainRecord(rawMsg.metadata)?.shellID;
        if (typeof shellID === "string" && turn.pendingShells.delete(shellID)) {
          turn.deliveredShells.add(shellID);
          turn.executionStarted = true;
          turn.inboxDelivered = true;
        }
      }
      if (!isTurnStillActive(turn)) {
        break;
      }
      if (rawMsg.type !== "assistant") {
        continue;
      }
      const parsedMsg = openCodeAssistantMessageSchema.safeParse(rawMsg);
      if (!parsedMsg.success) {
        continue;
      }
      const msg = parsedMsg.data;
      const isMsgFinished = msg.finish !== undefined;
      let textOrd = 0;
      let reasonOrd = 0;

      for (const part of msg.content) {
        if (!isTurnStillActive(turn)) {
          break;
        }
        if (part.type === "text") {
          const text = part.text ?? "";
          const itemId = `${msg.id}:text:${String(textOrd)}`;
          textOrd += 1;
          if (!isMsgFinished && !isTurnTerminal) {
            continue;
          }
          const hash = sha256Text(text);
          if (turn.finalizedPartHashes.get(itemId) !== hash) {
            turn.finalizedPartHashes.set(itemId, hash);
            turn.hasStreamedTranscript = true;
            if (text.length > 0) {
              turn.resultText = text;
            }
            const completeness: TranscriptCompleteness =
              outcome === "interrupted"
                ? "partial_interrupted"
                : !isMsgFinished ||
                    msg.finish === "error" ||
                    msg.finish === "unknown" ||
                    (isTurnTerminal && outcome !== "succeeded")
                  ? "unknown"
                  : msg.finish === "length"
                    ? "truncated_by_harness"
                    : text.length > 0
                      ? "complete"
                      : "empty";
            turn.onEvent({
              kind: "transcript_item",
              harnessVersion: lease.harnessVersion,
              itemKind: "assistant_message",
              role: isMsgFinished ? "final" : "standalone",
              observedAt: new Date().toISOString(),
              nativeType: "session.text.ended",
              nativeItemId: itemId,
              contentText: text,
              completeness,
              nativePayload: sanitizeOpenCodeRawEvent({
                reconciledAfterReconnect: true,
                ...(msg.finish !== undefined ? { finish: msg.finish } : {}),
                part,
              }),
            });
          }
        } else if (part.type === "reasoning") {
          const text = part.text ?? "";
          const itemId = `${msg.id}:reasoning:${String(reasonOrd)}`;
          reasonOrd += 1;
          if (!isMsgFinished && !isTurnTerminal) {
            continue;
          }
          const hash = sha256Text(text);
          if (turn.finalizedPartHashes.get(itemId) !== hash) {
            turn.finalizedPartHashes.set(itemId, hash);
            turn.hasStreamedTranscript = true;
            const completeness: TranscriptCompleteness =
              outcome === "interrupted"
                ? "partial_interrupted"
                : !isMsgFinished ||
                    msg.finish === "error" ||
                    msg.finish === "unknown" ||
                    (isTurnTerminal && outcome !== "succeeded")
                  ? "unknown"
                  : msg.finish === "length"
                    ? "truncated_by_harness"
                    : text.length > 0
                      ? "complete"
                      : "empty";
            turn.onEvent({
              kind: "transcript_item",
              harnessVersion: lease.harnessVersion,
              itemKind: "thought",
              role: isMsgFinished ? "final" : "standalone",
              observedAt: new Date().toISOString(),
              nativeType: "session.reasoning.ended",
              nativeItemId: itemId,
              contentText: text,
              completeness,
              nativePayload: sanitizeOpenCodeRawEvent({
                reconciledAfterReconnect: true,
                ...(msg.finish !== undefined ? { finish: msg.finish } : {}),
                part,
              }),
            });
          }
        } else if (part.type === "tool" && part.id !== undefined) {
          const toolCallId = part.id;
          const toolStateStatus = part.state?.status ?? part.status;
          observeRunningShell(turn, part.state?.metadata);
          const existingMeta = turn.activeTools.get(toolCallId);
          const toolName = part.name ?? existingMeta?.toolName ?? "tool";
          const nativeItemId =
            existingMeta?.nativeItemId ?? `${msg.id}:tool:${toolCallId}`;

          if (
            toolStateStatus === "running" &&
            !turn.activeTools.has(toolCallId) &&
            !turn.settledToolIds.has(toolCallId)
          ) {
            turn.executionStarted = true;
            turn.reportDispatched();
            turn.activeTools.set(toolCallId, { toolName, nativeItemId });
            turn.hasStreamedTranscript = true;
            turn.onEvent({
              kind: "tool_call",
              harnessVersion: lease.harnessVersion,
              toolCallId,
              nativeType: "session.tool.called",
              nativeItemId,
              toolName,
              status: "started",
              observedAt: new Date().toISOString(),
              completeness: "unknown",
              inputPayload: sanitizeOpenCodeToolPayload(
                part.state?.input ?? part.input ?? {},
              ),
              nativePayload: sanitizeOpenCodeRawEvent({
                reconciledAfterReconnect: true,
                part,
              }),
            });
          } else if (
            (toolStateStatus === "completed" || toolStateStatus === "error") &&
            !turn.settledToolIds.has(toolCallId)
          ) {
            const wasActive = turn.activeTools.has(toolCallId);
            turn.settledToolIds.add(toolCallId);
            turn.activeTools.delete(toolCallId);
            turn.hasStreamedTranscript = true;
            const isSuccess = toolStateStatus === "completed";
            const contentArr = Array.isArray(part.state?.content)
              ? part.state.content
              : [];
            const extracted = extractOpenCodeToolContent(contentArr);
            const outputText =
              extracted.outputText.length > 0
                ? extracted.outputText
                : (part.state?.error?.message ?? "");
            const inputObj = part.state?.input ?? part.input;

            if (!wasActive && inputObj !== undefined) {
              turn.onEvent({
                kind: "tool_call",
                harnessVersion: lease.harnessVersion,
                toolCallId,
                nativeType: "session.tool.called",
                nativeItemId,
                toolName,
                status: "started",
                observedAt: new Date().toISOString(),
                completeness: "complete",
                inputPayload: sanitizeOpenCodeToolPayload(inputObj),
              });
            }

            for (const [attIdx, att] of extracted.attachments.entries()) {
              turn.onEvent({
                kind: "transcript_item",
                harnessVersion: lease.harnessVersion,
                itemKind: "attachment",
                role: "standalone",
                observedAt: new Date().toISOString(),
                nativeType: isSuccess
                  ? "session.tool.success"
                  : "session.tool.failed",
                nativeItemId:
                  attIdx === 0
                    ? `${nativeItemId}:attachment`
                    : `${nativeItemId}:attachment:${String(attIdx)}`,
                toolCallId,
                completeness: "complete",
                attachment: att,
              });
            }

            turn.onEvent({
              kind: "tool_call",
              harnessVersion: lease.harnessVersion,
              toolCallId,
              nativeType: isSuccess
                ? "session.tool.success"
                : "session.tool.failed",
              nativeItemId,
              toolName,
              status: isSuccess ? "completed" : "failed",
              observedAt: new Date().toISOString(),
              completeness: "complete",
              ...(outputText.length > 0 ? { outputText } : {}),
              outputPayload: sanitizeOpenCodeToolPayload({
                content: contentArr,
                ...(part.state?.metadata !== undefined
                  ? { metadata: part.state.metadata }
                  : {}),
                ...(part.state?.error !== undefined
                  ? { error: part.state.error }
                  : {}),
              }),
              nativePayload: sanitizeOpenCodeRawEvent({
                reconciledAfterReconnect: true,
                part,
              }),
            });
          }
        }
      }

      if (
        isTurnStillActive(turn) &&
        msg.tokens !== undefined &&
        !turn.recordedStepUsageIds.has(msg.id) &&
        (isMsgFinished || isTurnTerminal)
      ) {
        turn.recordedStepUsageIds.add(msg.id);
        const providerID = msg.model?.providerID;
        const modelRefId = msg.model?.id;
        const qualifiedModel =
          providerID !== undefined && modelRefId !== undefined
            ? formatOpenCodeModelRef(providerID, modelRefId)
            : undefined;
        const hasCostTable =
          qualifiedModel !== undefined
            ? (this.#modelHasCostByDirAndModel.get(
                `${normalizedDir}\0${qualifiedModel}`,
              ) ?? false)
            : false;
        const cost = classifyOpenCodeStepCost({
          cost: msg.cost,
          modelHasCostTable: hasCostTable,
        });
        turn.onEvent({
          kind: "usage",
          harnessVersion: lease.harnessVersion,
          observedAt: new Date().toISOString(),
          ...(providerID !== undefined ? { provider: providerID } : {}),
          ...(qualifiedModel !== undefined ? { model: qualifiedModel } : {}),
          nativeStepId: msg.id,
          tokens: mapOpenCodeStepTokens(msg.tokens),
          ...(cost !== undefined ? { cost } : {}),
          ...(msg.error !== undefined ? { usageIncomplete: true } : {}),
        });
      }
    }

    if (!isTurnStillActive(turn)) return;
    if (isTurnTerminal) {
      turn.reportDispatched();
      if (outcome === "succeeded") {
        this.#closeDanglingTools(turn, "completed", "unknown");
        turn.finish({
          status: "completed",
          observedTarget: turn.observedTarget,
          ...(turn.resultText !== undefined
            ? { resultText: turn.resultText }
            : {}),
          nativeContextRecoverable: true,
          hasTranscriptGap: turn.hasTranscriptGap,
        });
      } else if (outcome === "interrupted") {
        this.#closeDanglingTools(turn, "interrupted", "partial_interrupted");
        turn.finish({
          status: "interrupted",
          observedTarget: turn.observedTarget,
          ...(turn.resultText !== undefined
            ? { resultText: turn.resultText }
            : {}),
          nativeContextRecoverable: true,
          hasTranscriptGap: turn.hasTranscriptGap,
        });
      } else if (outcome === "failed") {
        this.#closeDanglingTools(turn, "failed", "unknown");
        turn.finish({
          status: "failed",
          observedTarget: turn.observedTarget,
          error: {
            code: "harness_error",
            message: "OpenCode session failed during SSE disconnection.",
          },
          nativeContextRecoverable: true,
          hasTranscriptGap: turn.hasTranscriptGap,
        });
      } else {
        this.#closeDanglingTools(turn, "failed", "unknown");
        turn.finish({
          status: "failed",
          observedTarget: turn.observedTarget,
          ...(turn.resultText !== undefined
            ? { resultText: turn.resultText }
            : {}),
          error: {
            code: "harness_error",
            message: `OpenCode session reported unrecognized terminal outcome '${outcome}'.`,
            detail: `outcome=${outcome}`,
          },
          nativeContextRecoverable: true,
          hasTranscriptGap: turn.hasTranscriptGap,
        });
      }
    }
  }

  #handleSseEvent(
    lease: OpenCodeServerLease,
    envelope: z.output<typeof rawSseEnvelopeSchema>,
  ): void {
    const data = asPlainRecord(envelope.data) ?? {};
    const observedAt = new Date().toISOString();

    if (envelope.type === "session.created") {
      const id =
        typeof data.sessionID === "string" ? data.sessionID : undefined;
      const parentID =
        typeof data.parentID === "string" ? data.parentID : undefined;
      if (
        id !== undefined &&
        parentID !== undefined &&
        (lease.ownedNativeSessionIds.has(parentID) ||
          lease.childToRootSessionId.has(parentID))
      ) {
        const rootId = lease.childToRootSessionId.get(parentID) ?? parentID;
        lease.ownedNativeSessionIds.add(id);
        lease.childToRootSessionId.set(id, rootId);
      }
      return;
    }

    if (envelope.type === "experimental.job.updated") {
      const info = asPlainRecord(data.info);
      const sessionID =
        typeof info?.sessionID === "string" ? info.sessionID : undefined;
      if (sessionID !== undefined && info?.kind === "shell") {
        const active = this.#findActiveTurnBySession(lease, sessionID);
        if (active !== undefined) observeRunningShell(active, info);
      }
      const childSessionID =
        typeof info?.childSessionID === "string"
          ? info.childSessionID
          : undefined;
      if (
        sessionID !== undefined &&
        childSessionID !== undefined &&
        (lease.ownedNativeSessionIds.has(sessionID) ||
          lease.childToRootSessionId.has(sessionID))
      ) {
        const rootId = lease.childToRootSessionId.get(sessionID) ?? sessionID;
        lease.ownedNativeSessionIds.add(childSessionID);
        lease.childToRootSessionId.set(childSessionID, rootId);
      }
      return;
    }

    if (envelope.type === "permission.asked") {
      const permId = typeof data.id === "string" ? data.id : undefined;
      const sessionID =
        typeof data.sessionID === "string" ? data.sessionID : undefined;
      const action = typeof data.action === "string" ? data.action : "";
      if (
        permId !== undefined &&
        sessionID !== undefined &&
        lease.ownedNativeSessionIds.has(sessionID)
      ) {
        const decision = action === "question" ? "reject" : "once";
        void lease
          .requestRaw(
            `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(permId)}/reply`,
            {
              method: "POST",
              body:
                decision === "reject"
                  ? {
                      decision,
                      message:
                        "Interactive questions are disabled in non-interactive star runs.",
                    }
                  : { decision },
            },
          )
          .catch(() => {});
      }
      return;
    }

    if (envelope.type === "form.created") {
      const form = asPlainRecord(data.form);
      const formId = typeof form?.id === "string" ? form.id : undefined;
      const sessionID =
        typeof form?.sessionID === "string" ? form.sessionID : undefined;
      if (
        formId !== undefined &&
        sessionID !== undefined &&
        lease.ownedNativeSessionIds.has(sessionID)
      ) {
        const q = new URLSearchParams();
        q.set("message", "Interactive forms are disabled in star.");
        void lease
          .requestRaw(
            `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formId)}`,
            { method: "DELETE", query: q },
          )
          .catch(() => {});
      }
      return;
    }

    const sessionID =
      typeof data.sessionID === "string" ? data.sessionID : undefined;
    if (sessionID === undefined) {
      return;
    }
    const turn = this.#findActiveTurnBySession(lease, sessionID);
    if (turn === undefined) {
      return;
    }

    if (envelope.type === "session.inbox.enqueued") {
      const inboxID =
        typeof data.inboxID === "string" ? data.inboxID : undefined;
      const item = asPlainRecord(data.item);
      if (inboxID !== undefined && item?.type === "synthetic") {
        const payload = asPlainRecord(item.payload);
        const metadata = asPlainRecord(payload?.metadata);
        const shellID = metadata?.shellID;
        if (typeof shellID === "string" && turn.pendingShells.has(shellID)) {
          turn.shellByInbox.set(inboxID, shellID);
          turn.onEvent({
            kind: "transcript_item",
            harnessVersion: lease.harnessVersion,
            itemKind: "native_other",
            role: "standalone",
            observedAt,
            nativeType: envelope.type,
            nativeItemId: inboxID,
            summary: "Background shell notification",
            completeness: "complete",
            ...(typeof payload?.text === "string"
              ? { contentText: payload.text }
              : {}),
            nativePayload: sanitizeOpenCodeRawEvent(envelope),
          });
        }
      }
      if (
        turn.interruptRequested &&
        inboxID !== undefined &&
        item?.type === "synthetic"
      ) {
        void lease
          .requestRaw(
            `/api/session/${encodeURIComponent(sessionID)}/inbox/${encodeURIComponent(inboxID)}`,
            { method: "DELETE" },
          )
          .catch(() => {});
      }
      return;
    }

    if (envelope.type === "session.inbox.delivered") {
      const inboxID =
        typeof data.inboxID === "string" ? data.inboxID : undefined;
      // A job can finish before its notification reaches the model. Keep the
      // session occupied until that notification is consumed by an execution.
      const shellID =
        inboxID === undefined ? undefined : turn.shellByInbox.get(inboxID);
      if (inboxID !== undefined && shellID !== undefined) {
        turn.pendingShells.delete(shellID);
        turn.deliveredShells.add(shellID);
        turn.shellByInbox.delete(inboxID);
        turn.executionStarted = true;
        turn.inboxDelivered = true;
      }
      if (inboxID !== undefined && inboxID === turn.inboxID) {
        turn.inboxDelivered = true;
        turn.executionStarted = true;
        turn.reportDispatched();
      } else if (turn.interruptRequested) {
        void lease
          .requestRaw(
            `/api/session/${encodeURIComponent(sessionID)}/interrupt`,
            {
              method: "POST",
            },
          )
          .catch(() => {});
      }
      return;
    }

    if (envelope.type === "session.inbox.cancelled") {
      const inboxID =
        typeof data.inboxID === "string" ? data.inboxID : undefined;
      if (
        turn.promptPosted &&
        inboxID !== undefined &&
        inboxID === turn.inboxID &&
        !turn.executionStarted &&
        !turn.inboxDelivered &&
        turn.interruptRequested
      ) {
        turn.finish({
          status: "interrupted",
          observedTarget: turn.observedTarget,
          nativeContextRecoverable: true,
          ...(turn.hasTranscriptGap ? { hasTranscriptGap: true } : {}),
        });
      }
      return;
    }

    if (envelope.type === "session.execution.started") {
      if (turn.shellCancellation !== undefined)
        turn.shellCancellation = "checking";
      turn.executionStarted = true;
      turn.reportDispatched();
      return;
    }

    if (envelope.type === "session.step.started") {
      turn.executionStarted = true;
      turn.reportDispatched();
      const assistantMessageID =
        typeof data.assistantMessageID === "string"
          ? data.assistantMessageID
          : undefined;
      const modelRec = asPlainRecord(data.model);
      const providerID =
        typeof modelRec?.providerID === "string"
          ? modelRec.providerID
          : undefined;
      const modelId =
        typeof modelRec?.id === "string" ? modelRec.id : undefined;
      const variant =
        typeof modelRec?.variant === "string" ? modelRec.variant : undefined;

      if (
        assistantMessageID !== undefined &&
        providerID !== undefined &&
        modelId !== undefined
      ) {
        turn.stepModels.set(assistantMessageID, {
          providerID,
          id: modelId,
          ...(variant !== undefined ? { variant } : {}),
        });
        const qualifiedModel = formatOpenCodeModelRef(providerID, modelId);
        const stepObserved: ObservedTarget = {
          harnessVersion: lease.harnessVersion,
          provider: providerID,
          model: qualifiedModel,
          ...(variant !== undefined &&
          (turn.request.target.effort !== undefined || variant !== "default")
            ? { effort: variant }
            : {}),
          nativeSessionId: turn.nativeSessionId,
        };
        turn.observedTarget = {
          ...turn.observedTarget,
          ...stepObserved,
        };
        turn.onEvent({ kind: "observed_target", observedTarget: stepObserved });
        this.#recordTargetDivergenceIfNeeded({
          turn,
          nativeType: "session.step.started",
          observedProviderID: providerID,
          observedModelId: modelId,
          observedVariant: variant,
          nativePayload: envelope,
        });
      }
      return;
    }

    if (
      envelope.type === "session.reasoning.delta" ||
      envelope.type === "session.text.delta"
    ) {
      const assistantMessageID =
        typeof data.assistantMessageID === "string"
          ? data.assistantMessageID
          : undefined;
      const ordinal =
        typeof data.ordinal === "number" ? data.ordinal : undefined;
      const delta = typeof data.delta === "string" ? data.delta : undefined;
      if (
        assistantMessageID !== undefined &&
        ordinal !== undefined &&
        delta !== undefined
      ) {
        turn.executionStarted = true;
        turn.reportDispatched();
        const isReasoning = envelope.type === "session.reasoning.delta";
        const kindTag = isReasoning ? "reasoning" : "text";
        turn.hasStreamedTranscript = true;
        turn.onEvent({
          kind: "transcript_item",
          harnessVersion: lease.harnessVersion,
          itemKind: isReasoning ? "thought" : "assistant_message",
          role: "delta",
          observedAt,
          nativeType: envelope.type,
          nativeItemId: `${assistantMessageID}:${kindTag}:${String(ordinal)}`,
          contentText: delta,
          completeness: "unknown",
          nativePayload: sanitizeOpenCodeRawEvent(envelope),
        });
      }
      return;
    }

    if (
      envelope.type === "session.reasoning.ended" ||
      envelope.type === "session.text.ended"
    ) {
      const assistantMessageID =
        typeof data.assistantMessageID === "string"
          ? data.assistantMessageID
          : undefined;
      const ordinal =
        typeof data.ordinal === "number" ? data.ordinal : undefined;
      const text = typeof data.text === "string" ? data.text : "";
      if (assistantMessageID !== undefined && ordinal !== undefined) {
        turn.executionStarted = true;
        turn.reportDispatched();
        const isReasoning = envelope.type === "session.reasoning.ended";
        const kindTag = isReasoning ? "reasoning" : "text";
        const nativeItemId = `${assistantMessageID}:${kindTag}:${String(ordinal)}`;
        turn.finalizedPartHashes.set(nativeItemId, sha256Text(text));
        turn.hasStreamedTranscript = true;
        if (!isReasoning && text.length > 0) {
          turn.resultText = text;
        }
        turn.onEvent({
          kind: "transcript_item",
          harnessVersion: lease.harnessVersion,
          itemKind: isReasoning ? "thought" : "assistant_message",
          role: "final",
          observedAt,
          nativeType: envelope.type,
          nativeItemId,
          contentText: text,
          completeness: text.length > 0 ? "complete" : "empty",
          nativePayload: sanitizeOpenCodeRawEvent(envelope),
        });
      }
      return;
    }

    if (envelope.type === "session.tool.input.started") {
      const assistantMessageID =
        typeof data.assistantMessageID === "string"
          ? data.assistantMessageID
          : "step";
      const toolCallId = typeof data.id === "string" ? data.id : undefined;
      const toolName = typeof data.name === "string" ? data.name : "tool";
      if (toolCallId !== undefined) {
        turn.activeTools.set(toolCallId, {
          toolName,
          nativeItemId: `${assistantMessageID}:tool:${toolCallId}`,
        });
      }
      return;
    }

    if (envelope.type === "session.tool.input.delta") {
      const assistantMessageID =
        typeof data.assistantMessageID === "string"
          ? data.assistantMessageID
          : "step";
      const toolCallId = typeof data.id === "string" ? data.id : undefined;
      const delta = typeof data.delta === "string" ? data.delta : undefined;
      if (toolCallId !== undefined && delta !== undefined) {
        const meta = turn.activeTools.get(toolCallId);
        const baseItemId =
          meta?.nativeItemId ?? `${assistantMessageID}:tool:${toolCallId}`;
        turn.hasStreamedTranscript = true;
        turn.onEvent({
          kind: "transcript_item",
          harnessVersion: lease.harnessVersion,
          itemKind: "tool_call",
          role: "delta",
          observedAt,
          nativeType: envelope.type,
          nativeItemId: `${baseItemId}:input`,
          toolCallId,
          contentText: delta,
          completeness: "unknown",
          nativePayload: sanitizeOpenCodeRawEvent(envelope),
        });
      }
      return;
    }

    if (envelope.type === "session.tool.input.ended") {
      const assistantMessageID =
        typeof data.assistantMessageID === "string"
          ? data.assistantMessageID
          : "step";
      const toolCallId = typeof data.id === "string" ? data.id : undefined;
      const text = typeof data.text === "string" ? data.text : "";
      if (toolCallId !== undefined) {
        const meta = turn.activeTools.get(toolCallId);
        const baseItemId =
          meta?.nativeItemId ?? `${assistantMessageID}:tool:${toolCallId}`;
        turn.hasStreamedTranscript = true;
        turn.onEvent({
          kind: "transcript_item",
          harnessVersion: lease.harnessVersion,
          itemKind: "tool_call",
          role: "final",
          observedAt,
          nativeType: envelope.type,
          nativeItemId: `${baseItemId}:input`,
          toolCallId,
          contentText: text,
          completeness: text.length > 0 ? "complete" : "empty",
          nativePayload: sanitizeOpenCodeRawEvent(envelope),
        });
      }
      return;
    }

    if (envelope.type === "session.tool.called") {
      const assistantMessageID =
        typeof data.assistantMessageID === "string"
          ? data.assistantMessageID
          : "step";
      const toolCallId = typeof data.id === "string" ? data.id : undefined;
      if (toolCallId === undefined) {
        return;
      }
      const existingMeta = turn.activeTools.get(toolCallId);
      const toolName = existingMeta?.toolName ?? "tool";
      const nativeItemId =
        existingMeta?.nativeItemId ??
        `${assistantMessageID}:tool:${toolCallId}`;
      turn.executionStarted = true;
      turn.reportDispatched();
      turn.activeTools.set(toolCallId, { toolName, nativeItemId });
      turn.hasStreamedTranscript = true;
      turn.onEvent({
        kind: "tool_call",
        harnessVersion: lease.harnessVersion,
        toolCallId,
        nativeType: envelope.type,
        nativeItemId,
        toolName,
        status: "started",
        observedAt,
        completeness: "complete",
        inputPayload: sanitizeOpenCodeToolPayload(data.input ?? {}),
        nativePayload: sanitizeOpenCodeRawEvent(envelope),
      });
      return;
    }

    if (envelope.type === "session.tool.progress") {
      const assistantMessageID =
        typeof data.assistantMessageID === "string"
          ? data.assistantMessageID
          : "step";
      const toolCallId = typeof data.id === "string" ? data.id : undefined;
      if (toolCallId === undefined) {
        return;
      }
      const meta = turn.activeTools.get(toolCallId);
      const toolName = meta?.toolName ?? "tool";
      const nativeItemId =
        meta?.nativeItemId ?? `${assistantMessageID}:tool:${toolCallId}`;
      turn.onEvent({
        kind: "tool_call",
        harnessVersion: lease.harnessVersion,
        toolCallId,
        nativeType: envelope.type,
        nativeItemId,
        toolName,
        status: "in_progress" satisfies ToolCallStatus,
        observedAt,
        completeness: "complete",
        outputPayload: sanitizeOpenCodeToolPayload(data.metadata ?? {}),
        summary: `${toolName} progress`,
        nativePayload: sanitizeOpenCodeRawEvent(envelope),
      });
      return;
    }

    if (
      envelope.type === "session.tool.success" ||
      envelope.type === "session.tool.failed"
    ) {
      const assistantMessageID =
        typeof data.assistantMessageID === "string"
          ? data.assistantMessageID
          : "step";
      const toolCallId = typeof data.id === "string" ? data.id : undefined;
      if (toolCallId === undefined) {
        return;
      }
      const meta = turn.activeTools.get(toolCallId);
      turn.activeTools.delete(toolCallId);
      turn.settledToolIds.add(toolCallId);
      const toolName = meta?.toolName ?? "tool";
      const nativeItemId =
        meta?.nativeItemId ?? `${assistantMessageID}:tool:${toolCallId}`;
      const isSuccess = envelope.type === "session.tool.success";
      if (isSuccess) observeRunningShell(turn, asPlainRecord(data.metadata));
      const contentArr = Array.isArray(data.content) ? data.content : [];
      const extracted = extractOpenCodeToolContent(contentArr);
      const structuredErr = !isSuccess
        ? openCodeStructuredErrorSchema.safeParse(data.error)
        : undefined;
      const outputText =
        extracted.outputText.length > 0
          ? extracted.outputText
          : structuredErr?.success
            ? structuredErr.data.message
            : "";

      for (const [attIdx, att] of extracted.attachments.entries()) {
        turn.onEvent({
          kind: "transcript_item",
          harnessVersion: lease.harnessVersion,
          itemKind: "attachment",
          role: "standalone",
          observedAt,
          nativeType: envelope.type,
          nativeItemId:
            attIdx === 0
              ? `${nativeItemId}:attachment`
              : `${nativeItemId}:attachment:${String(attIdx)}`,
          toolCallId,
          completeness: "complete",
          attachment: att,
        });
      }

      turn.onEvent({
        kind: "tool_call",
        harnessVersion: lease.harnessVersion,
        toolCallId,
        nativeType: envelope.type,
        nativeItemId,
        toolName,
        status: isSuccess ? "completed" : "failed",
        observedAt,
        completeness: "complete",
        ...(outputText.length > 0 ? { outputText } : {}),
        outputPayload: sanitizeOpenCodeToolPayload({
          content: contentArr,
          ...(data.metadata !== undefined ? { metadata: data.metadata } : {}),
          ...(data.error !== undefined ? { error: data.error } : {}),
        }),
        nativePayload: sanitizeOpenCodeRawEvent(envelope),
      });
      return;
    }

    if (envelope.type === "session.retry.scheduled") {
      const parsedErr = openCodeStructuredErrorSchema.safeParse(data.error);
      const classified = parsedErr.success
        ? classifyOpenCodeStructuredError(parsedErr.data)
        : {
            code: "harness_error" as const,
            message: "OpenCode scheduled retry",
            isRateLimit: false,
          };
      const attemptNum = typeof data.attempt === "number" ? data.attempt : 1;
      turn.hasStreamedTranscript = true;
      turn.onEvent({
        kind: "transcript_item",
        harnessVersion: lease.harnessVersion,
        itemKind: "native_other",
        role: "standalone",
        observedAt,
        nativeType: "session.retry.scheduled",
        nativeItemId: envelope.id,
        contentText: classified.message,
        completeness: "complete",
        summary: `Retry attempt ${String(attemptNum)}: ${classified.message}`,
        nativePayload: sanitizeOpenCodeRawEvent(envelope),
        extraFields: {
          willRetry: true,
          attempt: attemptNum,
          ...(data.at !== undefined ? { retryAt: data.at } : {}),
          ...(classified.isRateLimit ? { rateLimited: true } : {}),
        },
      });
      return;
    }

    if (
      envelope.type === "session.step.ended" ||
      envelope.type === "session.step.failed"
    ) {
      const assistantMessageID =
        typeof data.assistantMessageID === "string"
          ? data.assistantMessageID
          : undefined;
      if (assistantMessageID === undefined) {
        return;
      }
      const stepModel = turn.stepModels.get(assistantMessageID);
      const providerID = stepModel?.providerID;
      const modelId = stepModel?.id;
      const qualifiedModel =
        providerID !== undefined && modelId !== undefined
          ? formatOpenCodeModelRef(providerID, modelId)
          : undefined;
      const hasCostTable =
        qualifiedModel !== undefined
          ? (this.#modelHasCostByDirAndModel.get(
              `${normalizeWorkspaceDir(turn.request.cwd)}\0${qualifiedModel}`,
            ) ?? false)
          : false;

      const tokensParsed = openCodeTokenUsageSchema.safeParse(data.tokens);
      const rawCost = typeof data.cost === "number" ? data.cost : undefined;
      const cost = classifyOpenCodeStepCost({
        cost: rawCost,
        modelHasCostTable: hasCostTable,
      });
      const isFailed = envelope.type === "session.step.failed";

      if (tokensParsed.success || cost !== undefined) {
        turn.recordedStepUsageIds.add(assistantMessageID);
        turn.onEvent({
          kind: "usage",
          harnessVersion: lease.harnessVersion,
          observedAt,
          ...(providerID !== undefined ? { provider: providerID } : {}),
          ...(qualifiedModel !== undefined ? { model: qualifiedModel } : {}),
          nativeStepId: assistantMessageID,
          ...(tokensParsed.success
            ? { tokens: mapOpenCodeStepTokens(tokensParsed.data) }
            : {}),
          ...(cost !== undefined ? { cost } : {}),
          ...(isFailed ? { usageIncomplete: true } : {}),
          nativeUsage: sanitizeOpenCodeRawEvent({
            tokens: data.tokens,
            cost: data.cost,
            ...(data.finish !== undefined ? { finish: data.finish } : {}),
          }),
        });
      }
      return;
    }

    if (
      envelope.type === "session.execution.succeeded" ||
      envelope.type === "session.execution.interrupted" ||
      envelope.type === "session.execution.failed"
    ) {
      if (!turn.executionStarted && !turn.inboxDelivered) {
        return;
      }
      if (envelope.type === "session.execution.succeeded") {
        turn.finish({
          status: "completed",
          observedTarget: turn.observedTarget,
          ...(turn.resultText !== undefined
            ? { resultText: turn.resultText }
            : {}),
          nativeContextRecoverable: true,
          ...(turn.hasTranscriptGap ? { hasTranscriptGap: true } : {}),
        });
        return;
      }
      if (envelope.type === "session.execution.interrupted") {
        this.#closeDanglingTools(turn, "interrupted", "partial_interrupted");
        turn.finish({
          status: "interrupted",
          observedTarget: turn.observedTarget,
          ...(turn.resultText !== undefined
            ? { resultText: turn.resultText }
            : {}),
          nativeContextRecoverable: true,
          ...(turn.hasTranscriptGap ? { hasTranscriptGap: true } : {}),
        });
        return;
      }
      const errParsed = openCodeStructuredErrorSchema.safeParse(data.error);
      const classified = errParsed.success
        ? classifyOpenCodeStructuredError(errParsed.data)
        : {
            code: "harness_error" as TurnError["code"],
            message: "OpenCode turn execution failed.",
            isRateLimit: false,
          };
      if (classified.isRateLimit) {
        turn.onEvent({
          kind: "quota_snapshot",
          snapshot: {
            harness: this.harness,
            observedAt,
            rateLimitError: classified.message,
            windows: [],
          },
        });
      }
      this.#closeDanglingTools(turn, "failed", "unknown");
      turn.finish({
        status: "failed",
        observedTarget: turn.observedTarget,
        ...(turn.resultText !== undefined
          ? { resultText: turn.resultText }
          : {}),
        error: {
          code: classified.code,
          message: classified.message,
        },
        nativeContextRecoverable: true,
        ...(turn.hasTranscriptGap ? { hasTranscriptGap: true } : {}),
      });
    }
  }

  async runTurn(
    request: HarnessTurnRequest,
    onEvent: (event: HarnessStreamEvent) => void,
    onWorkerAttached?: (worker: HarnessWorkerHandle) => void,
    onTurnDispatched?: (worker: HarnessWorkerHandle) => void,
    _onPromptSubmitted?: (worker: HarnessWorkerHandle) => void,
    onBackgroundTurn?: (outcome: SettledHarnessTurn) => string,
  ): Promise<HarnessTurnOutcome> {
    const resolvedDir = normalizeWorkspaceDir(request.cwd);
    const resumedFromNative = request.nativeSessionId !== undefined;
    const parsedRef = parseOpenCodeModelRef(request.target.model);
    if (parsedRef === undefined) {
      return {
        status: "failed",
        error: {
          code: "harness_error",
          message: `Invalid OpenCode model identifier '${request.target.model}'; expected '<providerID>/<id>'.`,
        },
        nativeContextRecoverable: resumedFromNative,
      };
    }

    await this.#awaitPendingInterrupts(
      request.sessionId,
      request.nativeSessionId,
    );

    let lease: OpenCodeServerLease;
    let cacheHit = false;
    try {
      const acquired = await this.#acquireSessionLease(
        request.sessionId,
        resolvedDir,
        request.managedCallerEnv,
        request.allowNestedDispatch === true,
      );
      lease = acquired.lease;
      cacheHit = acquired.cacheHit;
    } catch (error) {
      const code =
        error instanceof OpenCodeHttpError && error.status === 404
          ? "not_found"
          : error instanceof OpenCodeHttpError &&
              (error.status === 401 || error.status === 403)
            ? "auth_failed"
            : "spawn_failed";
      return {
        status: "failed",
        error: {
          code,
          message: error instanceof Error ? error.message : String(error),
        },
        nativeContextRecoverable: resumedFromNative,
      };
    }

    let activeTurnId = request.turnId;
    lease.activeTurnIds.add(activeTurnId);
    lease.idleSince = undefined;

    const workerHandle = lease.toWorkerHandle();
    onWorkerAttached?.(workerHandle);
    if (request.tracingEnabled) {
      onEvent({
        kind: "trace",
        phase: "worker_acquired",
        detail: `cacheHit=${String(cacheHit)} pid=${String(lease.pid ?? "unknown")}`,
      });
    }

    try {
      const cachedCatalog = this.#catalogCacheByDir.get(resolvedDir);
      let catalog =
        lease.readyDirs.has(resolvedDir) &&
        cachedCatalog !== undefined &&
        cachedCatalog.revision === this.#catalogRevision
          ? cachedCatalog
          : undefined;
      if (catalog === undefined) {
        catalog = await this.#fetchWorkspaceCatalogReady(lease, resolvedDir);
      }

      const modelEntry = catalog.lookup.get(request.target.model);
      if (modelEntry === undefined || !modelEntry.enabled) {
        return {
          status: "failed",
          observedTarget: { harnessVersion: lease.harnessVersion },
          error: {
            code: "harness_error",
            message: `Model '${request.target.model}' is not available or enabled in OpenCode workspace '${resolvedDir}'.`,
          },
          nativeContextRecoverable: resumedFromNative,
        };
      }

      if (
        request.target.effort !== undefined &&
        !modelEntry.supportedVariants.includes(request.target.effort)
      ) {
        return {
          status: "failed",
          observedTarget: { harnessVersion: lease.harnessVersion },
          error: {
            code: "harness_error",
            message: `Effort variant '${request.target.effort}' is not supported by '${request.target.model}' (supported: ${modelEntry.supportedVariants.join(", ") || "none"}).`,
          },
          nativeContextRecoverable: resumedFromNative,
        };
      }

      let sessionInfo: z.output<typeof openCodeSessionInfoSchema>;
      const baselineIds = new Set<string>();
      if (request.nativeSessionId !== undefined) {
        const res = await lease.getJson(
          `/api/session/${encodeURIComponent(request.nativeSessionId)}`,
          openCodeSessionResponseSchema,
        );
        sessionInfo = res.data;
        if (sessionInfo.id !== request.nativeSessionId) {
          return {
            status: "failed",
            observedTarget: {
              harnessVersion: lease.harnessVersion,
              nativeSessionId: request.nativeSessionId,
            },
            error: {
              code: "harness_error",
              message: `OpenCode session lookup returned unexpected session id '${sessionInfo.id}' instead of requested '${request.nativeSessionId}'.`,
            },
            nativeContextRecoverable: false,
          };
        }
        const prevMessages = await lease.getJson(
          `/api/session/${encodeURIComponent(request.nativeSessionId)}/message`,
          openCodeMessageListResponseSchema,
        );
        for (const msg of prevMessages.data) {
          baselineIds.add(msg.id);
        }
      } else {
        const created = await lease.postJson(
          "/api/session",
          {
            model: {
              providerID: modelEntry.providerID,
              id: modelEntry.id,
              ...(request.target.effort !== undefined
                ? { variant: request.target.effort }
                : {}),
            },
            location: { directory: resolvedDir },
            permissions: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "question", resource: "*", effect: "deny" },
            ],
          },
          openCodeSessionResponseSchema,
        );
        sessionInfo = created.data;
      }

      const nativeSessionId = sessionInfo.id;
      this.#sessionIdsOpen.add(request.sessionId);
      lease.openSessionIds.add(request.sessionId);
      lease.ownedNativeSessionIds.add(nativeSessionId);

      const sessionModelProvider = sessionInfo.model?.providerID;
      const sessionModelId = sessionInfo.model?.id;
      const sessionVariant = sessionInfo.model?.variant;
      const sessionQualifiedModel =
        sessionModelProvider !== undefined && sessionModelId !== undefined
          ? formatOpenCodeModelRef(sessionModelProvider, sessionModelId)
          : undefined;
      const initialObserved: ObservedTarget = {
        harnessVersion: lease.harnessVersion,
        ...(sessionModelProvider !== undefined
          ? { provider: sessionModelProvider }
          : {}),
        ...(sessionQualifiedModel !== undefined
          ? { model: sessionQualifiedModel }
          : {}),
        ...(sessionVariant !== undefined &&
        (request.target.effort !== undefined || sessionVariant !== "default")
          ? { effort: sessionVariant }
          : {}),
        nativeSessionId,
      };
      onEvent({ kind: "observed_target", observedTarget: initialObserved });

      return await new Promise<HarnessTurnOutcome>((resolve) => {
        const pendingShells = new Set<string>();
        const shellByInbox = new Map<string, string>();
        const createState = (
          current: HarnessTurnRequest,
          observed: ObservedTarget,
          background: boolean,
        ): ActiveOpenCodeTurn => {
          let settled = false;
          let dispatchReported = background;
          const reportDispatched = () => {
            if (dispatchReported) {
              return;
            }
            dispatchReported = true;
            onTurnDispatched?.(workerHandle);
          };
          const turnState: ActiveOpenCodeTurn = {
            request: current,
            pendingShells,
            deliveredShells: new Set(),
            shellByInbox,
            background,
            onEvent,
            baselineMessageIds: baselineIds,
            stepModels: new Map(),
            activeTools: new Map(),
            settledToolIds: new Set(),
            finalizedPartHashes: new Map(),
            recordedStepUsageIds: new Set(),
            emittedDivergences: new Set(),
            nativeSessionId,
            promptPosted: background,
            inboxID: undefined,
            inboxDelivered: false,
            executionStarted: false,
            hasStreamedTranscript: false,
            hasTranscriptGap: false,
            interruptRequested: lease.preDispatchInterruptTurnIds.delete(
              current.turnId,
            ),
            shellCancellation: undefined,
            interruptCascadePromise: undefined,
            interruptCascadePending: false,
            dispatchUncertain: false,
            unknownReason: undefined,
            unknownDetail: undefined,
            ackTimer: undefined,
            sseDisconnectTimer: undefined,
            promptAbortController: background
              ? undefined
              : new AbortController(),
            resultText: undefined,
            observedTarget: observed,
            reportDispatched,
            markDispatchUncertain: (reason, detail) => {
              if (settled) {
                return;
              }
              turnState.dispatchUncertain = true;
              turnState.hasTranscriptGap = true;
              turnState.hasStreamedTranscript = true;
              turnState.unknownReason ??= reason;
              turnState.unknownDetail ??= detail;
              onEvent({
                kind: "dispatch_uncertain",
                reason,
                detail,
                observedAt: new Date().toISOString(),
              });
            },
            finish: (outcome) => {
              if (settled) {
                return;
              }
              // Each cancelled shell may wake and interrupt a separate execution.
              // Keep the owner until the entire batch and its inbox are clear.
              if (
                outcome.status === "interrupted" &&
                turnState.shellCancellation !== undefined
              ) {
                turnState.shellCancellation = outcome;
                return;
              }
              let nextId: string | undefined;
              if (
                (outcome.status === "completed" ||
                  outcome.status === "failed") &&
                pendingShells.size > 0 &&
                onBackgroundTurn !== undefined
              ) {
                try {
                  nextId = onBackgroundTurn(outcome);
                } catch {
                  // Never route another execution into a turn whose handoff failed.
                  outcome = {
                    status: "unknown",
                    unknownReason: "adapter_stream_disconnected",
                    unknownDetail:
                      "Unable to persist the transition to background work. The session may still be active.",
                    observedTarget: turnState.observedTarget,
                    nativeContextRecoverable: outcome.nativeContextRecoverable,
                    hasTranscriptGap: true,
                  };
                }
              }
              settled = true;
              if (turnState.ackTimer !== undefined) {
                clearTimeout(turnState.ackTimer);
                turnState.ackTimer = undefined;
              }
              if (turnState.sseDisconnectTimer !== undefined) {
                clearTimeout(turnState.sseDisconnectTimer);
                turnState.sseDisconnectTimer = undefined;
              }
              turnState.promptAbortController?.abort();
              lease.activeTurnsByTurnId.delete(current.turnId);
              if (nextId !== undefined) {
                // Switch owners synchronously. The next SSE block can be in the
                // same read, and must never be handled as a newly posted prompt.
                for (const id of turnState.stepModels.keys())
                  baselineIds.add(id);
                for (const id of turnState.recordedStepUsageIds)
                  baselineIds.add(id);
                lease.activeTurnIds.delete(current.turnId);
                activeTurnId = nextId;
                lease.activeTurnIds.add(nextId);
                const next = createState(
                  { ...current, turnId: nextId, nativeSessionId, prompt: "" },
                  turnState.observedTarget,
                  true,
                );
                lease.activeTurnsByTurnId.set(nextId, next);
                return;
              }
              resolve(outcome);
            },
          };
          return turnState;
        };
        const turnState = createState(request, initialObserved, false);
        const initialSettled = () =>
          lease.activeTurnsByTurnId.get(request.turnId) !== turnState;

        if (
          sessionModelProvider !== undefined &&
          sessionModelId !== undefined
        ) {
          this.#recordTargetDivergenceIfNeeded({
            turn: turnState,
            nativeType: resumedFromNative ? "session.get" : "session.create",
            observedProviderID: sessionModelProvider,
            observedModelId: sessionModelId,
            observedVariant: sessionVariant,
            nativePayload: sessionInfo,
          });
        }

        lease.activeTurnsByTurnId.set(request.turnId, turnState);

        void this.#awaitPendingInterrupts(request.sessionId, nativeSessionId)
          .then(async () => {
            if (initialSettled()) {
              return;
            }
            turnState.ackTimer = setTimeout(() => {
              turnState.ackTimer = undefined;
              if (
                !initialSettled() &&
                !turnState.promptPosted &&
                !turnState.executionStarted &&
                !turnState.inboxDelivered
              ) {
                turnState.markDispatchUncertain(
                  "dispatch_ack_timeout",
                  "Timed out waiting for OpenCode prompt acknowledgement; keeping turn under observation.",
                );
              }
            }, this.#dispatchAckTimeoutMs);
            turnState.ackTimer.unref();

            const promptRes = await lease.postJson(
              `/api/session/${encodeURIComponent(nativeSessionId)}/prompt`,
              { text: request.prompt },
              openCodePromptResponseSchema,
              undefined,
              {
                timeoutMs: null,
                signal: turnState.promptAbortController!.signal,
              },
            );
            if (turnState.ackTimer !== undefined) {
              clearTimeout(turnState.ackTimer);
              turnState.ackTimer = undefined;
            }
            if (initialSettled()) {
              return;
            }
            turnState.inboxID = promptRes.data.id;
            turnState.promptPosted = true;
            turnState.reportDispatched();
            if (turnState.interruptRequested) {
              void this.#performInterruptCascade(lease, turnState);
            }
          })
          .catch(async (error: unknown) => {
            if (turnState.ackTimer !== undefined) {
              clearTimeout(turnState.ackTimer);
              turnState.ackTimer = undefined;
            }
            if (initialSettled()) {
              return;
            }
            if (
              !lease.isAlive ||
              lease.terminating ||
              lease.child.exitCode !== null
            ) {
              // Let #handleLeaseExit inspect process group and settle cleanly.
              return;
            }

            const message =
              error instanceof Error ? error.message : String(error);
            const isHttpError = error instanceof OpenCodeHttpError;
            const isExplicitClientReject =
              isHttpError && error.status >= 400 && error.status < 500;
            const errCode: TurnError["code"] =
              isHttpError && error.status === 404
                ? "not_found"
                : isHttpError && (error.status === 401 || error.status === 403)
                  ? "auth_failed"
                  : isHttpError && error.status === 429
                    ? "rate_limited"
                    : "harness_error";
            const is404 = isHttpError && error.status === 404;

            if (
              isExplicitClientReject &&
              !turnState.executionStarted &&
              !turnState.inboxDelivered &&
              !turnState.hasStreamedTranscript &&
              !turnState.dispatchUncertain
            ) {
              turnState.finish({
                status: "failed",
                observedTarget: turnState.observedTarget,
                error: {
                  code: errCode,
                  message,
                },
                nativeContextRecoverable: is404 ? false : resumedFromNative,
              });
              return;
            }

            // Explicit HTTP 500 with zero active session execution/inbox confirms prompt never queued.
            if (
              isHttpError &&
              error.status === 500 &&
              !turnState.executionStarted &&
              !turnState.inboxDelivered &&
              !turnState.hasStreamedTranscript &&
              !turnState.dispatchUncertain
            ) {
              try {
                const [sesCheck, inboxCheck] = await Promise.all([
                  lease.getJson(
                    `/api/session/${encodeURIComponent(nativeSessionId)}`,
                    openCodeSessionResponseSchema,
                  ),
                  lease.getJson(
                    `/api/session/${encodeURIComponent(nativeSessionId)}/inbox`,
                    openCodeInboxListResponseSchema,
                  ),
                ]);
                if (
                  !initialSettled() &&
                  !turnState.executionStarted &&
                  !turnState.inboxDelivered &&
                  sesCheck.data.outcome == null &&
                  inboxCheck.data.length === 0
                ) {
                  turnState.finish({
                    status: "failed",
                    observedTarget: turnState.observedTarget,
                    error: {
                      code: errCode,
                      message,
                    },
                    nativeContextRecoverable: resumedFromNative,
                  });
                  return;
                }
              } catch {
                // Probe failed while server stays alive: fall through to uncertain protection.
              }
            }

            if (initialSettled()) {
              return;
            }
            const reason: TurnUnknownReason =
              isAbortError(error) || (isHttpError && error.status === 504)
                ? "dispatch_ack_timeout"
                : "adapter_stream_disconnected";
            turnState.markDispatchUncertain(reason, message);
            // If session outcome already turned terminal while probing/SSE dropped, reconcile once.
            void this.#reconcileActiveTurnsAfterReconnect(lease);
          });
      });
    } catch (error) {
      const is404 = error instanceof OpenCodeHttpError && error.status === 404;
      const recoverable =
        !is404 && resumedFromNative && (lease.isAlive || !lease.isMemoryDb);
      return {
        status: "failed",
        observedTarget: { harnessVersion: lease.harnessVersion },
        error: {
          code: is404
            ? "not_found"
            : error instanceof OpenCodeHttpError &&
                (error.status === 401 || error.status === 403)
              ? "auth_failed"
              : "harness_error",
          message: error instanceof Error ? error.message : String(error),
        },
        nativeContextRecoverable: recoverable,
      };
    } finally {
      lease.preDispatchInterruptTurnIds.delete(request.turnId);
      lease.activeTurnsByTurnId.delete(activeTurnId);
      lease.activeTurnIds.delete(activeTurnId);
      lease.releaseBorrow();
      if (lease.activeTurnIds.size === 0) {
        lease.idleSince = new Date().toISOString();
      }
      await this.#releaseLeaseIfIdle(lease);
    }
  }

  async #withdrawInboxItems(
    lease: OpenCodeServerLease,
    nativeSessionId: string,
    preferInboxId?: string,
    shouldContinue?: () => boolean,
  ): Promise<
    | { readonly ok: true; readonly remainingCount: number }
    | { readonly ok: false; readonly error: string }
  > {
    if (shouldContinue !== undefined && !shouldContinue()) {
      return { ok: false, error: "Turn already settled" };
    }
    if (preferInboxId !== undefined) {
      await lease
        .requestRaw(
          `/api/session/${encodeURIComponent(nativeSessionId)}/inbox/${encodeURIComponent(preferInboxId)}`,
          { method: "DELETE" },
        )
        .catch(() => {});
    }
    if (shouldContinue !== undefined && !shouldContinue()) {
      return { ok: false, error: "Turn already settled" };
    }
    try {
      const inboxRes = await lease.getJson(
        `/api/session/${encodeURIComponent(nativeSessionId)}/inbox`,
        openCodeInboxListResponseSchema,
      );
      if (shouldContinue !== undefined && !shouldContinue()) {
        return { ok: false, error: "Turn already settled" };
      }
      let remaining = 0;
      for (const item of inboxRes.data) {
        if (shouldContinue !== undefined && !shouldContinue()) {
          return { ok: false, error: "Turn already settled" };
        }
        try {
          await lease.requestRaw(
            `/api/session/${encodeURIComponent(nativeSessionId)}/inbox/${encodeURIComponent(item.id)}`,
            { method: "DELETE" },
          );
        } catch {
          remaining += 1;
        }
      }
      return { ok: true, remainingCount: remaining };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async #performInterruptCascade(
    lease: OpenCodeServerLease,
    turn: ActiveOpenCodeTurn,
  ): Promise<void> {
    const isTurnActive = (): boolean =>
      lease.isAlive &&
      !lease.terminating &&
      lease.activeTurnsByTurnId.get(turn.request.turnId) === turn;

    if (!isTurnActive() || !turn.promptPosted) {
      return;
    }
    if (turn.interruptCascadePromise !== undefined) {
      turn.interruptCascadePending = true;
      await turn.interruptCascadePromise;
      return;
    }

    if (turn.background || turn.pendingShells.size > 0) {
      turn.shellCancellation ??= "checking";
    }
    const runner = (async () => {
      do {
        turn.interruptCascadePending = false;
        if (!isTurnActive()) {
          break;
        }
        const nativeSessionId = turn.nativeSessionId;

        // 1. Withdraw undelivered prompt & queued items before interrupting active work.
        await this.#withdrawInboxItems(
          lease,
          nativeSessionId,
          turn.inboxID,
          isTurnActive,
        );
        if (!isTurnActive()) {
          break;
        }

        // 2. Cascade interrupt/cancel across all running descendant jobs BEFORE interrupting
        // the parent so job cancellation's synthetic wakeup can be swept before parent idles.
        const jobQuery = new URLSearchParams();
        jobQuery.set("sessionID", nativeSessionId);
        jobQuery.set("descendants", "true");
        jobQuery.set("status", "running");
        let jobsOk = false;
        let jobsList: readonly z.output<typeof openCodeJobInfoSchema>[] = [];
        try {
          const jobsRes = await lease.getJson(
            "/api/experimental/job",
            openCodeJobListResponseSchema,
            jobQuery,
          );
          jobsOk = true;
          jobsList = jobsRes.data;
        } catch (error) {
          if (turn.request.tracingEnabled) {
            turn.onEvent({
              kind: "trace",
              phase: "turn_interrupt_job_query_failed",
              detail: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (!isTurnActive()) {
          break;
        }

        for (const job of jobsList) {
          if (!isTurnActive()) {
            break;
          }
          if (job.kind === "subagent" && job.childSessionID !== undefined) {
            await lease
              .requestRaw(
                `/api/session/${encodeURIComponent(job.childSessionID)}/interrupt`,
                { method: "POST" },
              )
              .catch(() => {});
            if (!isTurnActive()) {
              break;
            }
          }
          await lease
            .requestRaw(
              `/api/experimental/job/${encodeURIComponent(job.id)}/cancel`,
              { method: "POST" },
            )
            .catch(() => {});
          if (!isTurnActive()) {
            break;
          }
          if (job.kind === "shell" && job.shellID !== undefined) {
            await lease
              .requestRaw(`/api/shell/${encodeURIComponent(job.shellID)}`, {
                method: "DELETE",
              })
              .catch(() => {});
          }
        }
        if (!isTurnActive()) {
          break;
        }

        // 3. Sweep any synthetic `<background-result state="cancelled">` inbox items
        // enqueued by job cancellation, then interrupt the parent session cleanly.
        await this.#withdrawInboxItems(
          lease,
          nativeSessionId,
          undefined,
          isTurnActive,
        );
        if (!isTurnActive()) {
          break;
        }

        const interruptRes = await lease
          .postJson(
            `/api/session/${encodeURIComponent(nativeSessionId)}/interrupt`,
            {},
            openCodeInterruptResponseSchema,
          )
          .catch(() => undefined);
        if (!isTurnActive()) {
          break;
        }

        if (turn.request.tracingEnabled) {
          turn.onEvent({
            kind: "trace",
            phase: "turn_interrupt_receipt",
            detail: `${nativeSessionId} interrupted=${String(interruptRes?.interrupted ?? false)}`,
          });
        }

        // During the gap there may be no execution to interrupt. Re-check jobs
        // after cancelling them, before looking for any notification they queued.
        if (turn.shellCancellation !== undefined) {
          const remaining = await lease
            .getJson(
              "/api/experimental/job",
              openCodeJobListResponseSchema,
              jobQuery,
            )
            .catch(() => undefined);
          if (!isTurnActive()) break;
          jobsOk = remaining !== undefined;
          jobsList = remaining?.data ?? [];
        }

        // 4. Final sweep in case a late synthetic item raced with parent interrupt.
        const finalInbox = await this.#withdrawInboxItems(
          lease,
          nativeSessionId,
          undefined,
          isTurnActive,
        );
        if (!isTurnActive()) {
          break;
        }
        if (!finalInbox.ok && turn.request.tracingEnabled) {
          turn.onEvent({
            kind: "trace",
            phase: "turn_interrupt_inbox_query_failed",
            detail: finalInbox.error,
          });
        }

        if (
          !jobsOk ||
          jobsList.length !== 0 ||
          !finalInbox.ok ||
          finalInbox.remainingCount !== 0
        ) {
          continue;
        }
        const cancellation = turn.shellCancellation;
        turn.shellCancellation = undefined;
        if (cancellation !== undefined && cancellation !== "checking") {
          turn.finish({
            ...cancellation,
            ...(turn.hasTranscriptGap ? { hasTranscriptGap: true } : {}),
          });
          break;
        }
        // Without an interrupt event we need proof that no execution started.
        if (
          !turn.executionStarted &&
          !turn.inboxDelivered &&
          interruptRes?.interrupted === false
        ) {
          turn.finish({
            status: "interrupted",
            observedTarget: turn.observedTarget,
            nativeContextRecoverable: true,
            ...(turn.hasTranscriptGap ? { hasTranscriptGap: true } : {}),
          });
          break;
        }
      } while (turn.interruptCascadePending && isTurnActive());
    })().finally(() => {
      turn.interruptCascadePromise = undefined;
    });

    turn.interruptCascadePromise = runner;
    this.#trackInterruptCascade(
      turn.request.sessionId,
      turn.nativeSessionId,
      runner,
    );
    await runner;
  }

  async interruptTurn(turnId: string): Promise<void> {
    const lease = this.#findLeaseForTurn(turnId);
    if (lease === undefined || !lease.isAlive) {
      return;
    }
    const turn = lease.activeTurnsByTurnId.get(turnId);
    if (turn === undefined) {
      if (lease.activeTurnIds.has(turnId)) {
        lease.preDispatchInterruptTurnIds.add(turnId);
      }
      return;
    }
    turn.interruptRequested = true;
    if (!turn.promptPosted) {
      return;
    }
    await this.#performInterruptCascade(lease, turn);
  }

  async forceStopTurnWorker(
    turnId: string,
  ): Promise<ForceStopTurnWorkerResult> {
    const lease = this.#findLeaseForTurn(turnId);
    if (lease === undefined) {
      return { kind: "not_found" };
    }

    lease.draining = true;
    if (
      lease.exclusiveSessionId !== undefined &&
      this.#sessionLeasesBySession.get(lease.exclusiveSessionId) === lease
    ) {
      this.#sessionLeasesBySession.delete(lease.exclusiveSessionId);
    }
    await this.#terminateAndRecord(lease);

    const groupStopped =
      process.platform === "win32" ||
      lease.pgid === undefined ||
      !isProcessGroupAlive(lease.pgid);
    const processStopped =
      lease.child.exitCode !== null || lease.child.signalCode !== null;
    return {
      kind: "stopped",
      confirmed: groupStopped && processStopped,
    };
  }

  async closeSession(sessionId: string): Promise<void> {
    this.#sessionIdsOpen.delete(sessionId);
    const sessionLease = this.#sessionLeasesBySession.get(sessionId);
    if (sessionLease !== undefined) {
      sessionLease.openSessionIds.delete(sessionId);
      await this.#releaseLeaseIfIdle(sessionLease);
    }
  }

  async evictIdleWorkers(
    maxIdleMs?: number,
  ): Promise<HarnessWorkerEvictionResult> {
    const evictedPids: number[] = [];
    let evictedCount = 0;
    const now = Date.now();
    for (const lease of this.#allActiveLeases()) {
      if (
        lease.draining ||
        lease.terminating ||
        lease.activeBorrows > 0 ||
        lease.activeTurnIds.size > 0
      ) {
        continue;
      }
      let shouldEvict = false;
      if (lease.openSessionIds.size === 0) {
        if (maxIdleMs === undefined) {
          shouldEvict = true;
        } else {
          const idleSinceMs =
            lease.idleSince !== undefined ? Date.parse(lease.idleSince) : now;
          shouldEvict =
            Number.isNaN(idleSinceMs) || now - idleSinceMs >= maxIdleMs;
        }
      } else if (
        !lease.isMemoryDb &&
        maxIdleMs !== undefined &&
        lease.idleSince !== undefined
      ) {
        const idleSinceMs = Date.parse(lease.idleSince);
        shouldEvict =
          !Number.isNaN(idleSinceMs) && now - idleSinceMs >= maxIdleMs;
      }
      if (!shouldEvict) {
        continue;
      }
      lease.draining = true;
      const pid = lease.pid;
      this.#evictions += 1;
      if (
        lease.exclusiveSessionId !== undefined &&
        this.#sessionLeasesBySession.get(lease.exclusiveSessionId) === lease
      ) {
        this.#sessionLeasesBySession.delete(lease.exclusiveSessionId);
      }
      await this.#terminateAndRecord(lease);
      evictedCount += 1;
      if (pid !== undefined) {
        evictedPids.push(pid);
      }
    }
    return {
      evictedCount,
      evictedPids,
    };
  }

  async shutdown(): Promise<void> {
    this.#shuttingDown = true;
    this.#sessionIdsOpen.clear();
    this.#invalidateCatalogCache();
    while (
      this.#sessionLeasesBySession.size > 0 ||
      this.#sessionSpawnInFlightBySession.size > 0 ||
      this.#probeLeases.size > 0 ||
      this.#probeSpawns.size > 0
    ) {
      const leases = [...this.#allActiveLeases(), ...this.#probeLeases];
      this.#sessionLeasesBySession.clear();
      this.#probeLeases.clear();
      if (leases.length > 0) {
        await Promise.all(
          leases.map((lease) => this.#terminateAndRecord(lease)),
        );
      }
      const pendingSpawns = [
        ...this.#sessionSpawnInFlightBySession.values(),
        ...this.#probeSpawns,
      ];
      if (pendingSpawns.length > 0) {
        await Promise.allSettled(pendingSpawns);
      }
    }
    if (this.#inflightQuotaPromises.size > 0) {
      await Promise.allSettled(this.#inflightQuotaPromises);
    }
  }
}
