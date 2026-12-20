import { homedir, tmpdir } from "node:os";

import type {
  CatalogModel,
  ObservedTarget,
  QuotaSnapshot,
  TokenUsage,
  TurnError,
  TurnUnknownReason,
} from "@star/protocol";

import { createAbortError, throwIfAborted } from "../shared/abort.ts";
import { resolveExistingDirectory } from "../shared/paths.ts";
import { isProcessGroupAlive } from "../shared/process.ts";
import {
  codexAccountReadResultSchema,
  codexConfigReadResultSchema,
  codexInitializeResultSchema,
  codexModelListResultSchema,
  codexThreadEnvelopeSchema,
  codexTurnStartResultSchema,
  extractCodexTurnRecoveryOutcome,
  extractHarnessVersionFromUserAgent,
  isPlainRecord,
  mapCodexCompletedItem,
  mapCodexModelListToCatalog,
  mapCodexStartedItem,
  mapCodexTurnError,
  parseCodexRateLimitsToSnapshot,
  parseCodexTokenBreakdown,
  sumTokenUsages,
} from "./codex-protocol.ts";
import {
  buildManagedHarnessEnv,
  resolveExecutableOnPath,
  resolvePooledWorkerCwd,
} from "./env.ts";
import {
  JsonRpcProtocolError,
  JsonRpcStdioClient,
  StdioWorkerPool,
  type PooledWorker,
} from "./jsonrpc-stdio.ts";
import type {
  HarnessAdapter,
  HarnessProbeOutcome,
  HarnessQuotaProbeOutcome,
  HarnessStreamEvent,
  HarnessTurnDispatchInfo,
  HarnessTurnOutcome,
  HarnessTurnRecoveryRequest,
  HarnessTurnRequest,
  HarnessWorkerEvictionResult,
  HarnessWorkerHandle,
  HarnessWorkerPoolStats,
  ManagedWorkerLifecycleCallbacks,
} from "./types.ts";

export type CodexAdapterOptions = {
  readonly daemonEnv: Readonly<Record<string, string | undefined>>;
  readonly pool: StdioWorkerPool;
  readonly commandName?: string | undefined;
  readonly clientVersion?: string | undefined;
  readonly disableFeatures?: readonly string[] | undefined;
  readonly configOverrides?: readonly string[] | undefined;
  readonly allowMultiplexIfSessionOwned?: boolean | undefined;
  readonly dispatchAckTimeoutMs?: number | undefined;
  readonly managedWorkerCallbacks?: ManagedWorkerLifecycleCallbacks | undefined;
};

type ActiveCodexTurnState = {
  readonly starTurnId: string;
  threadId?: string | undefined;
  codexTurnId?: string | undefined;
  turnStarted: boolean;
  interruptRequested: boolean;
  interruptSent: boolean;
  retryAttempts: number;
  retryTimer?: ReturnType<typeof setTimeout> | undefined;
  settled: boolean;
  readonly onInterruptReceipt?:
    | ((codexTurnId: string | undefined) => void)
    | undefined;
};

type CachedThreadTarget = {
  readonly nativeSessionId: string;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
};

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveQuotaWorkingDirectory(
  daemonEnv: Readonly<Record<string, string | undefined>>,
): string {
  let processCwd: string | undefined;
  try {
    processCwd = process.cwd();
  } catch {
    processCwd = undefined;
  }
  const candidates = [
    daemonEnv.PWD,
    processCwd,
    daemonEnv.HOME,
    homedir(),
    tmpdir(),
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate.trim().length > 0) {
      const existing = resolveExistingDirectory(candidate);
      if (existing !== undefined) {
        return existing;
      }
    }
  }
  return "/";
}

function parseStringArrayEnv(
  raw: string | undefined,
  envKey: string,
): readonly string[] {
  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${envKey}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((item): item is string => typeof item === "string")
  ) {
    throw new Error(`Expected ${envKey} to be a JSON array of strings.`);
  }
  return parsed;
}

function classifyCodexFailureStatus(
  error: unknown,
  beforeHandshake: boolean,
): "spawn_failed" | "auth_failed" | "protocol_error" {
  if (error instanceof JsonRpcProtocolError) {
    if (error.code === "SPAWN_FAILED") {
      return "spawn_failed";
    }
    if (error.code === "PROCESS_EXITED" && beforeHandshake) {
      return "spawn_failed";
    }
    if (
      error.rpcCode === 401 ||
      /auth|unauthorized|sign in|login/iu.test(error.message)
    ) {
      return "auth_failed";
    }
    return "protocol_error";
  }
  return "protocol_error";
}

function classifyTurnRpcErrorCode(error: unknown): TurnError["code"] {
  if (error instanceof JsonRpcProtocolError) {
    if (
      error.rpcCode === 401 ||
      /auth|unauthorized|sign in|login/iu.test(error.message)
    ) {
      return "auth_failed";
    }
    if (error.rpcCode === 429 || /rate limit/iu.test(error.message)) {
      return "rate_limited";
    }
  }
  return "harness_error";
}

function appendStderrContext(message: string, stderrTail: string): string {
  const trimmed = stderrTail.trim();
  if (trimmed.length === 0) {
    return message;
  }
  return `${message} (stderr: ${trimmed.slice(-300)})`;
}

function extractNotificationScope(params: Record<string, unknown>): {
  readonly threadId?: string | undefined;
  readonly turnId?: string | undefined;
} {
  const threadId =
    typeof params.threadId === "string" ? params.threadId : undefined;
  let turnId: string | undefined;
  if (typeof params.turnId === "string") {
    turnId = params.turnId;
  } else if (isPlainRecord(params.turn) && typeof params.turn.id === "string") {
    turnId = params.turn.id;
  }
  return { threadId, turnId };
}

export class CodexAdapter implements HarnessAdapter {
  readonly harness = "codex";
  readonly #daemonEnv: Readonly<Record<string, string | undefined>>;
  readonly #pool: StdioWorkerPool;
  readonly #commandName: string;
  readonly #clientVersion: string;
  readonly #disableFeatures: readonly string[];
  readonly #configOverrides: readonly string[];
  readonly #allowMultiplexIfSessionOwned: boolean;
  readonly #dispatchAckTimeoutMs: number;
  readonly #managedWorkerCallbacks?:
    | ManagedWorkerLifecycleCallbacks
    | undefined;
  readonly #activeTurnsByWorker = new WeakMap<
    PooledWorker,
    Map<string, ActiveCodexTurnState>
  >();
  readonly #threadTargetsByWorker = new WeakMap<
    PooledWorker,
    Map<string, CachedThreadTarget>
  >();
  readonly #latestWorkerIdBySession = new Map<string, string>();
  readonly #latestWorkerBySession = new Map<string, PooledWorker>();
  readonly #inflightQuotaClients = new Set<JsonRpcStdioClient>();
  readonly #inflightQuotaPromises = new Set<Promise<unknown>>();
  #shuttingDown = false;

  constructor(options: CodexAdapterOptions) {
    this.#daemonEnv = options.daemonEnv;
    this.#pool = options.pool;
    this.#commandName = options.commandName ?? "codex";
    this.#clientVersion = options.clientVersion ?? "0.1.0";
    this.#disableFeatures =
      options.disableFeatures !== undefined
        ? [...options.disableFeatures]
        : parseStringArrayEnv(
            options.daemonEnv.STAR_CODEX_DISABLE_FEATURES,
            "STAR_CODEX_DISABLE_FEATURES",
          );
    this.#configOverrides =
      options.configOverrides !== undefined
        ? [...options.configOverrides]
        : parseStringArrayEnv(
            options.daemonEnv.STAR_CODEX_CONFIG_OVERRIDES,
            "STAR_CODEX_CONFIG_OVERRIDES",
          );
    this.#allowMultiplexIfSessionOwned =
      options.allowMultiplexIfSessionOwned ?? true;
    this.#dispatchAckTimeoutMs =
      options.dispatchAckTimeoutMs !== undefined &&
      Number.isSafeInteger(options.dispatchAckTimeoutMs) &&
      options.dispatchAckTimeoutMs > 0
        ? options.dispatchAckTimeoutMs
        : 15_000;
    this.#managedWorkerCallbacks = options.managedWorkerCallbacks;
  }

  /**
   * Builds `codex app-server` CLI arguments. Production paths pass no `-c`
   * overrides or feature disables by default and never emit `--full-auto`.
   */
  buildSpawnArgs(): string[] {
    const args = ["app-server", "--listen", "stdio://"];
    for (const feature of this.#disableFeatures) {
      const trimmed = feature.trim();
      if (trimmed.length > 0) {
        args.push("--disable", trimmed);
      }
    }
    for (const override of this.#configOverrides) {
      if (override.length > 0) {
        args.push("-c", override);
      }
    }
    return args;
  }

  #getWorkerTurnMap(worker: PooledWorker): Map<string, ActiveCodexTurnState> {
    let map = this.#activeTurnsByWorker.get(worker);
    if (map === undefined) {
      map = new Map();
      this.#activeTurnsByWorker.set(worker, map);
    }
    return map;
  }

  #getWorkerThreadMap(worker: PooledWorker): Map<string, CachedThreadTarget> {
    let map = this.#threadTargetsByWorker.get(worker);
    if (map === undefined) {
      map = new Map();
      this.#threadTargetsByWorker.set(worker, map);
    }
    return map;
  }

  async #initializeClient(client: JsonRpcStdioClient): Promise<{
    readonly harnessVersion: string | undefined;
    readonly codexHome: string | undefined;
  }> {
    const rawInit = await client.request("initialize", {
      clientInfo: {
        name: "star",
        title: "Star Coordinator",
        version: this.#clientVersion,
      },
      capabilities: {
        experimentalApi: true,
      },
    });
    const parsed = codexInitializeResultSchema.parse(rawInit);
    client.notify("initialized");
    return {
      harnessVersion: extractHarnessVersionFromUserAgent(parsed.userAgent),
      codexHome: parsed.codexHome,
    };
  }

  async #sendCodexInterrupt(
    worker: PooledWorker,
    state: ActiveCodexTurnState,
  ): Promise<void> {
    if (
      state.settled ||
      state.interruptSent ||
      !state.turnStarted ||
      state.threadId === undefined ||
      state.codexTurnId === undefined ||
      !worker.client.isAlive
    ) {
      return;
    }
    state.interruptSent = true;
    try {
      await worker.client.request(
        "turn/interrupt",
        {
          threadId: state.threadId,
          turnId: state.codexTurnId,
        },
        5000,
      );
      // Emit receipt even if a racing turn/completed already settled the turn while RPC was in flight.
      state.onInterruptReceipt?.(state.codexTurnId);
    } catch (error) {
      const retryableNoActiveTurn =
        !state.settled &&
        worker.client.isAlive &&
        error instanceof JsonRpcProtocolError &&
        error.rpcCode === -32600 &&
        /no active turn/iu.test(error.message) &&
        state.retryAttempts < 10;
      if (retryableNoActiveTurn) {
        state.interruptSent = false;
        state.retryAttempts += 1;
        if (state.retryTimer === undefined) {
          state.retryTimer = setTimeout(() => {
            state.retryTimer = undefined;
            void this.#sendCodexInterrupt(worker, state);
          }, 25);
        }
      }
      // Interrupt RPC receipt or error does not settle the turn; wait for turn/completed.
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
    const command = resolveExecutableOnPath(
      this.#commandName,
      this.#daemonEnv.PATH,
    );
    if (command === undefined) {
      return {
        health: {
          harness: this.harness,
          status: "not_found",
          command: this.#commandName,
          message: `Executable '${this.#commandName}' was not found on daemon PATH.`,
          observedAt,
        },
        models: [],
      };
    }

    const client = new JsonRpcStdioClient({
      command,
      args: this.buildSpawnArgs(),
      cwd,
      env: buildManagedHarnessEnv(this.#daemonEnv),
    });
    const onAbort = () => {
      void client.terminate();
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });

    let harnessVersion: string | undefined;
    let handshaken = false;
    try {
      const init = await this.#initializeClient(client);
      throwIfAborted(options?.signal);
      harnessVersion = init.harnessVersion;
      handshaken = true;

      const rawAccount = await client.request("account/read", {
        refreshToken: false,
      });
      throwIfAborted(options?.signal);
      const account = codexAccountReadResultSchema.parse(rawAccount);
      if (
        (account.account === null || account.account === undefined) &&
        account.requiresOpenaiAuth
      ) {
        return {
          health: {
            harness: this.harness,
            status: "auth_failed",
            command,
            ...(harnessVersion !== undefined
              ? { version: harnessVersion }
              : {}),
            message:
              "Codex CLI is not logged in and active provider requires OpenAI auth.",
            observedAt,
          },
          models: [],
        };
      }

      let activeProvider: string | undefined;
      try {
        const rawConfig = await client.request("config/read", {
          cwd,
          includeLayers: false,
        });
        const config = codexConfigReadResultSchema.parse(rawConfig);
        const provider = config.config?.model_provider?.trim();
        if (provider !== undefined && provider.length > 0) {
          activeProvider = provider;
        }
      } catch {
        // Optional provider metadata; catalog discovery still proceeds via model/list.
      }

      const allModels: CatalogModel[] = [];
      let cursor: string | undefined;
      do {
        throwIfAborted(options?.signal);
        const rawModels = await client.request("model/list", {
          includeHidden: false,
          limit: 100,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        const page = codexModelListResultSchema.parse(rawModels);
        allModels.push(
          ...mapCodexModelListToCatalog(page.data, {
            harness: this.harness,
            provider: activeProvider,
            observedAt,
          }),
        );
        const next = page.nextCursor?.trim();
        cursor = next !== undefined && next.length > 0 ? next : undefined;
      } while (cursor !== undefined);

      return {
        health: {
          harness: this.harness,
          status: "ready",
          command,
          ...(harnessVersion !== undefined ? { version: harnessVersion } : {}),
          observedAt,
        },
        models: allModels,
      };
    } catch (error) {
      if (options?.signal?.aborted) {
        throw createAbortError();
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      return {
        health: {
          harness: this.harness,
          status: classifyCodexFailureStatus(error, !handshaken),
          command,
          ...(harnessVersion !== undefined ? { version: harnessVersion } : {}),
          message: appendStderrContext(rawMessage, client.stderrTail),
          observedAt,
        },
        models: [],
      };
    } finally {
      options?.signal?.removeEventListener("abort", onAbort);
      await client.terminate();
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
        error: "Codex adapter is shutting down.",
      };
    }
    const command = resolveExecutableOnPath(
      this.#commandName,
      this.#daemonEnv.PATH,
    );
    if (command === undefined) {
      return {
        status: "probe_failed",
        observedAt,
        error: `Executable '${this.#commandName}' was not found on daemon PATH.`,
      };
    }

    const client = new JsonRpcStdioClient({
      command,
      args: this.buildSpawnArgs(),
      cwd: resolveQuotaWorkingDirectory(this.#daemonEnv),
      env: buildManagedHarnessEnv(this.#daemonEnv),
    });
    this.#inflightQuotaClients.add(client);
    const onAbort = () => {
      void client.terminate();
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });

    const run = (async (): Promise<HarnessQuotaProbeOutcome> => {
      try {
        await this.#initializeClient(client);
        throwIfAborted(options?.signal);
        const rawRateLimits = await client.request(
          "account/rateLimits/read",
          undefined,
        );
        throwIfAborted(options?.signal);
        if (this.#shuttingDown) {
          return {
            status: "probe_failed",
            observedAt,
            error: "Codex adapter is shutting down.",
          };
        }
        const parsed = parseCodexRateLimitsToSnapshot(
          rawRateLimits,
          observedAt,
        );
        if (parsed === undefined || parsed.windows.length === 0) {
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
        if (options?.signal?.aborted) {
          throw createAbortError();
        }
        if (this.#shuttingDown) {
          return {
            status: "probe_failed",
            observedAt,
            error: "Codex adapter is shutting down.",
          };
        }
        const message = error instanceof Error ? error.message : String(error);
        const isAuth =
          (error instanceof JsonRpcProtocolError && error.rpcCode === 401) ||
          /auth|unauthorized|sign in|login/iu.test(message);
        if (isAuth) {
          return {
            status: "probe_failed",
            observedAt,
            error: appendStderrContext(message, client.stderrTail),
            snapshot: {
              harness: this.harness,
              observedAt,
              authError: message,
              windows: [],
            },
          };
        }
        const isRateLimit =
          (error instanceof JsonRpcProtocolError && error.rpcCode === 429) ||
          /\b429\b|rate[-_ ]?limit|too many requests|quota exceeded/iu.test(
            message,
          );
        if (isRateLimit) {
          return {
            status: "probe_failed",
            observedAt,
            error: appendStderrContext(message, client.stderrTail),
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
          error: appendStderrContext(message, client.stderrTail),
        };
      } finally {
        options?.signal?.removeEventListener("abort", onAbort);
        this.#inflightQuotaClients.delete(client);
        await client.terminate();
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

  async recoverTurnOutcome(
    request: HarnessTurnRecoveryRequest,
  ): Promise<HarnessTurnOutcome | undefined> {
    if (this.#shuttingDown) {
      return undefined;
    }
    const command = resolveExecutableOnPath(
      this.#commandName,
      this.#daemonEnv.PATH,
    );
    if (command === undefined) {
      return undefined;
    }

    const cwd =
      resolveExistingDirectory(request.cwd) ??
      resolveQuotaWorkingDirectory(this.#daemonEnv);
    const client = new JsonRpcStdioClient({
      command,
      args: this.buildSpawnArgs(),
      cwd,
      env: buildManagedHarnessEnv(this.#daemonEnv),
    });
    this.#inflightQuotaClients.add(client);

    try {
      const init = await this.#initializeClient(client);
      if (this.#shuttingDown) {
        return undefined;
      }
      const rawThread = await client.request(
        "thread/read",
        {
          threadId: request.nativeSessionId,
          includeTurns: true,
        },
        5000,
      );
      if (this.#shuttingDown) {
        return undefined;
      }
      return extractCodexTurnRecoveryOutcome(rawThread, {
        nativeSessionId: request.nativeSessionId,
        nativeTurnId: request.nativeTurnId,
        turnSeq: request.turnSeq,
        promptText: request.promptText,
        harnessVersion: init.harnessVersion,
      });
    } catch {
      return undefined;
    } finally {
      this.#inflightQuotaClients.delete(client);
      await client.terminate();
    }
  }

  async runTurn(
    request: HarnessTurnRequest,
    onEvent: (event: HarnessStreamEvent) => void,
    onWorkerAttached?: (worker: HarnessWorkerHandle) => void,
    onTurnDispatched?: (
      worker: HarnessWorkerHandle,
      dispatchInfo?: HarnessTurnDispatchInfo,
    ) => void,
  ): Promise<HarnessTurnOutcome> {
    const command = resolveExecutableOnPath(
      this.#commandName,
      this.#daemonEnv.PATH,
    );
    if (command === undefined) {
      return {
        status: "failed",
        error: {
          code: "not_found",
          message: `Executable '${this.#commandName}' was not found on daemon PATH.`,
        },
        nativeContextRecoverable: false,
      };
    }

    const exclusiveSessionId =
      request.allowNestedDispatch === true ? request.sessionId : undefined;
    let acquired: { readonly worker: PooledWorker; readonly cacheHit: boolean };
    try {
      acquired = await this.#pool.acquireWorker({
        harness: this.harness,
        sessionId: request.sessionId,
        turnId: request.turnId,
        ...(exclusiveSessionId !== undefined ? { exclusiveSessionId } : {}),
        // Codex app-server holds process-scoped writer locks (`thread-writer-locks`) until exit,
        // so routing follow-up turns to the owning worker avoids `already has an active writer`.
        allowMultiplexIfSessionOwned: this.#allowMultiplexIfSessionOwned,
        ...(this.#managedWorkerCallbacks?.onWorkerClosed !== undefined
          ? { onWorkerClosed: this.#managedWorkerCallbacks.onWorkerClosed }
          : {}),
        spawnWorker: async (workerId) => {
          const workerReg = this.#managedWorkerCallbacks?.onWorkerCreated?.({
            workerId,
            harness: this.harness,
            ...(exclusiveSessionId !== undefined ? { exclusiveSessionId } : {}),
          });
          const extraManagedEnv: Record<string, string> = {
            ...workerReg?.env,
            ...(exclusiveSessionId !== undefined &&
            request.managedCallerEnv !== undefined
              ? {
                  STAR_MANAGED_SESSION_ID: request.managedCallerEnv.sessionId,
                  STAR_MANAGED_CALLER_TOKEN:
                    request.managedCallerEnv.callerToken,
                  STAR_MANAGED_NESTED_DISPATCH: "1",
                }
              : {}),
          };
          const client = new JsonRpcStdioClient({
            command,
            args: this.buildSpawnArgs(),
            cwd: resolvePooledWorkerCwd(this.#daemonEnv, request.cwd),
            env: buildManagedHarnessEnv(this.#daemonEnv, extraManagedEnv),
          });
          try {
            const init = await this.#initializeClient(client);
            return {
              client,
              ...(init.harnessVersion !== undefined
                ? { harnessVersion: init.harnessVersion }
                : {}),
            };
          } catch (error) {
            await client.terminate();
            throw error;
          }
        },
      });
    } catch (error) {
      return {
        status: "failed",
        error: {
          code: "spawn_failed",
          message: error instanceof Error ? error.message : String(error),
        },
        nativeContextRecoverable: request.nativeSessionId !== undefined,
      };
    }

    const { worker } = acquired;
    this.#managedWorkerCallbacks?.onWorkerAttached?.({
      workerId: worker.workerId,
      harness: this.harness,
      sessionId: request.sessionId,
    });
    const previousLatestWorker = this.#latestWorkerBySession.get(
      request.sessionId,
    );
    if (previousLatestWorker !== undefined && previousLatestWorker !== worker) {
      this.#threadTargetsByWorker
        .get(previousLatestWorker)
        ?.delete(request.sessionId);
      previousLatestWorker.nativeSessionIds.delete(request.sessionId);
    }
    if (
      this.#latestWorkerIdBySession.get(request.sessionId) !== worker.workerId
    ) {
      this.#threadTargetsByWorker.get(worker)?.delete(request.sessionId);
      worker.nativeSessionIds.delete(request.sessionId);
    }
    this.#latestWorkerIdBySession.set(request.sessionId, worker.workerId);
    this.#latestWorkerBySession.set(request.sessionId, worker);

    const workerTurns = this.#getWorkerTurnMap(worker);
    const activeTurnState: ActiveCodexTurnState = {
      starTurnId: request.turnId,
      turnStarted: false,
      interruptRequested: false,
      interruptSent: false,
      retryAttempts: 0,
      settled: false,
      onInterruptReceipt: (codexTurnId) => {
        if (request.tracingEnabled) {
          onEvent({
            kind: "trace",
            phase: "turn_interrupt_receipt",
            ...(codexTurnId !== undefined ? { detail: codexTurnId } : {}),
          });
        }
      },
    };
    workerTurns.set(request.turnId, activeTurnState);

    const workerHandle = StdioWorkerPool.toWorkerHandle(worker);
    onWorkerAttached?.(workerHandle);
    if (request.tracingEnabled) {
      onEvent({
        kind: "trace",
        phase: "worker_acquired",
        detail: `cacheHit=${String(acquired.cacheHit)} pid=${String(worker.client.pid)}`,
      });
    }

    let resumeRejected = false;
    try {
      const workerThreads = this.#getWorkerThreadMap(worker);
      const hasValidPoolThread = worker.nativeSessionIds.has(request.sessionId);
      if (!hasValidPoolThread) {
        workerThreads.delete(request.sessionId);
      }
      const cachedThread = hasValidPoolThread
        ? workerThreads.get(request.sessionId)
        : undefined;
      let nativeSessionId =
        cachedThread?.nativeSessionId ??
        worker.nativeSessionIds.get(request.sessionId);
      let harnessVersion = worker.harnessVersion;
      let provider = cachedThread?.provider;
      let resolvedModel = cachedThread?.model;
      let resolvedEffort = cachedThread?.effort;
      let resumedFromCold = false;

      if (nativeSessionId === undefined) {
        if (request.nativeSessionId !== undefined) {
          resumedFromCold = true;
          // Cold resume: perform thread/resume BEFORE attaching turn notification handlers
          // so any replayed historical thread/tokenUsage/updated stays excluded.
          let rawResume: unknown;
          try {
            rawResume = await worker.client.request("thread/resume", {
              threadId: request.nativeSessionId,
              cwd: request.cwd,
              model: request.target.model,
              approvalPolicy: "never",
              sandbox: "danger-full-access",
              excludeTurns: true,
            });
          } catch (error) {
            if (
              !(error instanceof JsonRpcProtocolError) ||
              (error.code !== "PROCESS_EXITED" &&
                error.code !== "REQUEST_TIMEOUT" &&
                !error.message.toLowerCase().includes("timed out"))
            ) {
              resumeRejected = true;
            }
            throw error;
          }
          const resumed = codexThreadEnvelopeSchema.parse(rawResume);
          if (resumed.thread.id !== request.nativeSessionId) {
            const resumedVersion = resumed.thread.cliVersion ?? harnessVersion;
            return {
              status: "failed",
              observedTarget: {
                ...(resumedVersion !== undefined
                  ? { harnessVersion: resumedVersion }
                  : {}),
                nativeSessionId: request.nativeSessionId,
              },
              error: {
                code: "harness_error",
                message: `Codex thread/resume returned unexpected thread id '${resumed.thread.id}' instead of requested '${request.nativeSessionId}'.`,
              },
              nativeContextRecoverable: false,
            };
          }
          nativeSessionId = resumed.thread.id;
          harnessVersion = resumed.thread.cliVersion ?? harnessVersion;
          provider =
            nonEmptyTrimmed(resumed.modelProvider) ??
            nonEmptyTrimmed(resumed.thread.modelProvider) ??
            provider;
          resolvedModel = nonEmptyTrimmed(resumed.model) ?? resolvedModel;
          resolvedEffort = nonEmptyTrimmed(resumed.reasoningEffort);
        } else {
          const rawStart = await worker.client.request("thread/start", {
            cwd: request.cwd,
            model: request.target.model,
            approvalPolicy: "never",
            sandbox: "danger-full-access",
          });
          const started = codexThreadEnvelopeSchema.parse(rawStart);
          nativeSessionId = started.thread.id;
          harnessVersion = started.thread.cliVersion ?? harnessVersion;
          provider =
            nonEmptyTrimmed(started.modelProvider) ??
            nonEmptyTrimmed(started.thread.modelProvider) ??
            provider;
          resolvedModel = nonEmptyTrimmed(started.model) ?? resolvedModel;
          resolvedEffort = nonEmptyTrimmed(started.reasoningEffort);
        }
        worker.nativeSessionIds.set(request.sessionId, nativeSessionId);
      }

      workerThreads.set(request.sessionId, {
        nativeSessionId,
        provider,
        model: resolvedModel,
        effort: resolvedEffort,
      });
      activeTurnState.threadId = nativeSessionId;

      const turnNativeSessionId = nativeSessionId;
      const buildObservedTarget = (): ObservedTarget => ({
        ...(harnessVersion !== undefined ? { harnessVersion } : {}),
        ...(provider !== undefined ? { provider } : {}),
        ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
        ...(resolvedEffort !== undefined ? { effort: resolvedEffort } : {}),
        nativeSessionId: turnNativeSessionId,
      });

      onEvent({
        kind: "observed_target",
        observedTarget: buildObservedTarget(),
      });

      if (!worker.client.isAlive) {
        return {
          status: "failed",
          observedTarget: buildObservedTarget(),
          error: {
            code: "harness_error",
            message:
              "Managed Codex app-server exited before turn/start dispatch.",
          },
          nativeContextRecoverable: true,
        };
      }

      return await new Promise<HarnessTurnOutcome>((resolve) => {
        let settled = false;
        let hasStreamedTranscript = false;
        let dispatchUncertain = false;
        let unknownReason: TurnUnknownReason | undefined;
        let unknownDetail: string | undefined;
        let dispatchReported = false;
        let streamingConfirmed = false;
        let lastNonRetryError: TurnError | undefined;
        let lastReroutedModel: string | undefined;
        let lastReportedDivergenceKey: string | undefined;
        const earlyQueue: {
          readonly method: string;
          readonly params: Record<string, unknown>;
        }[] = [];

        const summaryDeltaItemIds = new Set<string>();
        const thoughtDeltaItemIds = new Set<string>();
        const completedItemIds = new Set<string>();
        const activeTools = new Map<
          string,
          { readonly toolName: string; readonly nativeType?: string }
        >();
        const toolOutputChunks = new Map<string, string[]>();
        const finalAnswerTexts: string[] = [];
        const fallbackAssistantTexts: string[] = [];

        const emitTargetDivergence = (options: {
          readonly nativeType: string;
          readonly observedAt: string;
          readonly summary: string;
          readonly nativePayload?: unknown;
          readonly extraFields?: Readonly<Record<string, unknown>>;
        }) => {
          const currentObserved = buildObservedTarget();
          const divergenceKey = `${currentObserved.model ?? ""}|${currentObserved.effort ?? ""}`;
          if (
            options.nativeType !== "model/rerouted" &&
            lastReportedDivergenceKey === divergenceKey
          ) {
            return;
          }
          lastReportedDivergenceKey = divergenceKey;
          hasStreamedTranscript = true;
          onEvent({
            kind: "transcript_item",
            ...(harnessVersion !== undefined ? { harnessVersion } : {}),
            itemKind: "native_other",
            role: "standalone",
            observedAt: options.observedAt,
            nativeType: options.nativeType,
            contentText: JSON.stringify({
              requestedTarget: request.target,
              observedTarget: currentObserved,
              ...options.extraFields,
            }),
            completeness: "complete",
            summary: options.summary,
            extraFields: {
              targetDivergence: true,
              requestedModel: request.target.model,
              ...(request.target.effort !== undefined
                ? { requestedEffort: request.target.effort }
                : {}),
              ...(currentObserved.model !== undefined
                ? { observedModel: currentObserved.model }
                : {}),
              ...(currentObserved.effort !== undefined
                ? { observedEffort: currentObserved.effort }
                : {}),
              ...options.extraFields,
            },
            ...(options.nativePayload !== undefined
              ? { nativePayload: options.nativePayload }
              : {}),
          });
          if (request.tracingEnabled) {
            onEvent({
              kind: "trace",
              phase: "codex.target_divergence",
              detail: options.summary,
            });
          }
        };

        if (
          resolvedModel !== undefined &&
          resolvedModel !== request.target.model
        ) {
          emitTargetDivergence({
            nativeType: resumedFromCold ? "thread/resume" : "thread/start",
            observedAt: new Date().toISOString(),
            summary: `Requested model '${request.target.model}' replaced by '${resolvedModel}'`,
          });
        }

        const tokenSteps: {
          readonly breakdown: TokenUsage;
          readonly rawLast: unknown;
        }[] = [];
        let latestTotalUsage: unknown;
        let modelContextWindow: unknown;

        const closeDanglingTools = (
          status: "failed" | "interrupted",
          completeness: "unknown" | "partial_interrupted",
        ) => {
          const observedAt = new Date().toISOString();
          for (const [toolCallId, meta] of activeTools) {
            const partialChunks = toolOutputChunks.get(toolCallId);
            const partialText =
              partialChunks !== undefined && partialChunks.length > 0
                ? partialChunks.join("")
                : undefined;
            onEvent({
              kind: "tool_call",
              ...(harnessVersion !== undefined ? { harnessVersion } : {}),
              toolCallId,
              ...(meta.nativeType !== undefined
                ? { nativeType: meta.nativeType }
                : {}),
              nativeItemId: toolCallId,
              toolName: meta.toolName,
              status,
              observedAt,
              completeness,
              ...(partialText !== undefined
                ? {
                    outputText: partialText,
                    outputPayload: { aggregatedOutput: partialText },
                  }
                : {}),
            });
          }
          activeTools.clear();
        };

        const emitAccumulatedUsage = (usageIncomplete: boolean) => {
          if (tokenSteps.length === 0) {
            return;
          }
          const tokens = sumTokenUsages(tokenSteps.map((s) => s.breakdown));
          if (tokens === undefined) {
            return;
          }
          const currentCodexTurnId = activeTurnState.codexTurnId;
          onEvent({
            kind: "usage",
            ...(harnessVersion !== undefined ? { harnessVersion } : {}),
            observedAt: new Date().toISOString(),
            ...(provider !== undefined ? { provider } : {}),
            ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
            ...(currentCodexTurnId !== undefined
              ? { nativeStepId: currentCodexTurnId }
              : {}),
            tokens,
            ...(usageIncomplete ? { usageIncomplete: true } : {}),
            nativeUsage: {
              turnDelta: tokens,
              requestCount: tokenSteps.length,
              last: tokenSteps.at(-1)?.rawLast,
              ...(latestTotalUsage !== undefined
                ? { total: latestTotalUsage }
                : {}),
              ...(modelContextWindow !== undefined
                ? { modelContextWindow }
                : {}),
              steps: tokenSteps.map((s) => s.rawLast),
            },
          });
        };

        let offNotif: () => void = () => {};
        let offProtocolError: () => void = () => {};
        let offExit: () => void = () => {};

        const markDispatchUncertain = (
          reason: TurnUnknownReason,
          detail: string,
        ) => {
          if (settled) {
            return;
          }
          dispatchUncertain = true;
          unknownReason ??= reason;
          unknownDetail ??= detail;
          onEvent({
            kind: "dispatch_uncertain",
            reason,
            detail,
            observedAt: new Date().toISOString(),
          });
        };

        const reportDispatched = (nativeTurnId?: string) => {
          if (dispatchReported) {
            return;
          }
          dispatchReported = true;
          onTurnDispatched?.(
            workerHandle,
            nativeTurnId !== undefined ? { nativeTurnId } : undefined,
          );
        };

        const finish = (outcome: HarnessTurnOutcome) => {
          if (settled) {
            return;
          }
          settled = true;
          activeTurnState.settled = true;
          if (activeTurnState.retryTimer !== undefined) {
            clearTimeout(activeTurnState.retryTimer);
            activeTurnState.retryTimer = undefined;
          }
          offNotif();
          offProtocolError();
          offExit();
          resolve(outcome);
        };

        const processTurnNotification = (
          method: string,
          params: Record<string, unknown>,
        ) => {
          const observedAt = new Date().toISOString();

          if (method === "turn/started") {
            if (request.tracingEnabled) {
              onEvent({
                kind: "trace",
                phase: "codex.turn_started",
                ...(activeTurnState.codexTurnId !== undefined
                  ? { detail: activeTurnState.codexTurnId }
                  : {}),
              });
            }
            return;
          }

          if (method === "thread/settings/updated") {
            const settings = isPlainRecord(params.threadSettings)
              ? params.threadSettings
              : undefined;
            if (settings === undefined) {
              return;
            }
            const nextModel = nonEmptyTrimmed(settings.model);
            const nextProvider = nonEmptyTrimmed(settings.modelProvider);
            const nextEffort =
              "effort" in settings
                ? nonEmptyTrimmed(settings.effort)
                : resolvedEffort;

            if (nextModel !== undefined) {
              resolvedModel = nextModel;
            }
            if (nextProvider !== undefined) {
              provider = nextProvider;
            }
            resolvedEffort = nextEffort;

            workerThreads.set(request.sessionId, {
              nativeSessionId: turnNativeSessionId,
              provider,
              model: resolvedModel,
              effort: resolvedEffort,
            });
            onEvent({
              kind: "observed_target",
              observedTarget: buildObservedTarget(),
            });

            const modelDiverged =
              nextModel !== undefined && nextModel !== request.target.model;
            const effortDiverged =
              request.target.effort !== undefined &&
              nextEffort !== request.target.effort;
            if (
              (modelDiverged && nextModel !== lastReroutedModel) ||
              effortDiverged
            ) {
              emitTargetDivergence({
                nativeType: "thread/settings/updated",
                observedAt,
                summary: `Harness thread settings diverged from requested target (model=${resolvedModel ?? "unset"}, effort=${resolvedEffort ?? "unset"})`,
                nativePayload: params,
              });
            }
            return;
          }

          if (method === "model/rerouted") {
            const fromModel = nonEmptyTrimmed(params.fromModel);
            const toModel = nonEmptyTrimmed(params.toModel);
            const reason = nonEmptyTrimmed(params.reason);
            if (toModel !== undefined) {
              resolvedModel = toModel;
              lastReroutedModel = toModel;
            }
            onEvent({
              kind: "observed_target",
              observedTarget: buildObservedTarget(),
            });
            emitTargetDivergence({
              nativeType: "model/rerouted",
              observedAt,
              summary: `Harness rerouted model from '${fromModel ?? "unknown"}' to '${toModel ?? "unknown"}' (${reason ?? "unspecified"})`,
              nativePayload: params,
              extraFields: {
                ...(fromModel !== undefined ? { fromModel } : {}),
                ...(toModel !== undefined ? { toModel } : {}),
                ...(reason !== undefined ? { reason } : {}),
              },
            });
            return;
          }

          if (method === "item/started") {
            const mapped = mapCodexStartedItem(params.item, {
              harnessVersion,
              observedAt,
            });
            if (mapped.trackedTool !== undefined) {
              activeTools.set(mapped.trackedTool.toolCallId, {
                toolName: mapped.trackedTool.toolName,
                ...(mapped.trackedTool.nativeType !== undefined
                  ? { nativeType: mapped.trackedTool.nativeType }
                  : {}),
              });
            }
            if (mapped.event !== undefined) {
              hasStreamedTranscript = true;
              onEvent(mapped.event);
            }
            return;
          }

          if (method === "item/agentMessage/delta") {
            const itemId =
              typeof params.itemId === "string" ? params.itemId : undefined;
            const delta = typeof params.delta === "string" ? params.delta : "";
            hasStreamedTranscript = true;
            onEvent({
              kind: "transcript_item",
              ...(harnessVersion !== undefined ? { harnessVersion } : {}),
              itemKind: "assistant_message",
              role: "delta",
              observedAt,
              nativeType: "agentMessage",
              ...(itemId !== undefined ? { nativeItemId: itemId } : {}),
              contentText: delta,
              completeness: "unknown",
              nativePayload: params,
            });
            return;
          }

          if (method === "item/reasoning/summaryTextDelta") {
            const itemId =
              typeof params.itemId === "string" ? params.itemId : undefined;
            if (itemId !== undefined) {
              summaryDeltaItemIds.add(itemId);
            }
            const delta = typeof params.delta === "string" ? params.delta : "";
            hasStreamedTranscript = true;
            onEvent({
              kind: "transcript_item",
              ...(harnessVersion !== undefined ? { harnessVersion } : {}),
              itemKind: "thought_summary",
              role: "delta",
              observedAt,
              nativeType: "reasoning_summary",
              ...(itemId !== undefined ? { nativeItemId: itemId } : {}),
              contentText: delta,
              completeness: "unknown",
              ...(typeof params.summaryIndex === "number"
                ? { extraFields: { summaryIndex: params.summaryIndex } }
                : {}),
              nativePayload: params,
            });
            return;
          }

          if (method === "item/reasoning/textDelta") {
            const itemId =
              typeof params.itemId === "string" ? params.itemId : undefined;
            if (itemId !== undefined) {
              thoughtDeltaItemIds.add(itemId);
            }
            const delta = typeof params.delta === "string" ? params.delta : "";
            hasStreamedTranscript = true;
            onEvent({
              kind: "transcript_item",
              ...(harnessVersion !== undefined ? { harnessVersion } : {}),
              itemKind: "thought",
              role: "delta",
              observedAt,
              nativeType: "reasoning_thought",
              ...(itemId !== undefined ? { nativeItemId: itemId } : {}),
              contentText: delta,
              completeness: "unknown",
              ...(typeof params.contentIndex === "number"
                ? { extraFields: { contentIndex: params.contentIndex } }
                : {}),
              nativePayload: params,
            });
            return;
          }

          if (method === "item/plan/delta") {
            const itemId =
              typeof params.itemId === "string" ? params.itemId : undefined;
            const delta = typeof params.delta === "string" ? params.delta : "";
            hasStreamedTranscript = true;
            onEvent({
              kind: "transcript_item",
              ...(harnessVersion !== undefined ? { harnessVersion } : {}),
              itemKind: "plan",
              role: "delta",
              observedAt,
              nativeType: "plan",
              ...(itemId !== undefined ? { nativeItemId: itemId } : {}),
              contentText: delta,
              completeness: "unknown",
              nativePayload: params,
            });
            return;
          }

          if (method === "turn/plan/updated") {
            hasStreamedTranscript = true;
            onEvent({
              kind: "transcript_item",
              ...(harnessVersion !== undefined ? { harnessVersion } : {}),
              itemKind: "plan",
              role: "standalone",
              observedAt,
              nativeType: "turn/plan/updated",
              contentText: JSON.stringify({
                explanation: params.explanation ?? null,
                plan: params.plan ?? [],
              }),
              completeness: "complete",
              nativePayload: params,
            });
            return;
          }

          if (method === "item/commandExecution/outputDelta") {
            const itemId =
              typeof params.itemId === "string" ? params.itemId : undefined;
            const delta = typeof params.delta === "string" ? params.delta : "";
            if (itemId !== undefined && delta.length > 0) {
              let chunks = toolOutputChunks.get(itemId);
              if (chunks === undefined) {
                chunks = [];
                toolOutputChunks.set(itemId, chunks);
              }
              chunks.push(delta);
            }
            hasStreamedTranscript = true;
            onEvent({
              kind: "transcript_item",
              ...(harnessVersion !== undefined ? { harnessVersion } : {}),
              itemKind: "tool_call",
              role: "delta",
              observedAt,
              nativeType: "commandExecutionOutputDelta",
              ...(itemId !== undefined
                ? { nativeItemId: itemId, toolCallId: itemId }
                : {}),
              contentText: delta,
              completeness: "unknown",
              nativePayload: params,
            });
            return;
          }

          if (
            method === "item/fileChange/patchUpdated" ||
            method === "item/fileChange/outputDelta"
          ) {
            const itemId =
              typeof params.itemId === "string" ? params.itemId : undefined;
            const contentText =
              method === "item/fileChange/patchUpdated"
                ? JSON.stringify(params.changes ?? [])
                : typeof params.delta === "string"
                  ? params.delta
                  : "";
            hasStreamedTranscript = true;
            onEvent({
              kind: "transcript_item",
              ...(harnessVersion !== undefined ? { harnessVersion } : {}),
              itemKind: "patch",
              role: "delta",
              observedAt,
              nativeType: method,
              ...(itemId !== undefined ? { nativeItemId: itemId } : {}),
              contentText,
              completeness: "unknown",
              nativePayload: params,
            });
            return;
          }

          if (method === "turn/diff/updated") {
            hasStreamedTranscript = true;
            onEvent({
              kind: "transcript_item",
              ...(harnessVersion !== undefined ? { harnessVersion } : {}),
              itemKind: "patch",
              role: "standalone",
              observedAt,
              nativeType: "turn/diff/updated",
              contentText: typeof params.diff === "string" ? params.diff : "",
              completeness: "complete",
              nativePayload: params,
            });
            return;
          }

          if (method === "item/completed") {
            const rawItem = params.item;
            const itemId =
              isPlainRecord(rawItem) && typeof rawItem.id === "string"
                ? rawItem.id
                : undefined;
            if (itemId !== undefined) {
              completedItemIds.add(itemId);
              activeTools.delete(itemId);
              toolOutputChunks.delete(itemId);
            }
            const mapped = mapCodexCompletedItem(rawItem, {
              harnessVersion,
              observedAt,
              hasSummaryDelta:
                itemId !== undefined && summaryDeltaItemIds.has(itemId),
              hasThoughtDelta:
                itemId !== undefined && thoughtDeltaItemIds.has(itemId),
            });
            if (mapped.assistantText !== undefined) {
              fallbackAssistantTexts.push(mapped.assistantText);
              if (
                mapped.assistantPhase === "final_answer" ||
                mapped.assistantPhase === undefined
              ) {
                finalAnswerTexts.push(mapped.assistantText);
              }
            }
            for (const ev of mapped.events) {
              hasStreamedTranscript = true;
              onEvent(ev);
            }
            return;
          }

          if (method === "error") {
            const willRetry = params.willRetry === true;
            const rawErr = isPlainRecord(params.error)
              ? params.error
              : undefined;
            const errorMessage =
              typeof rawErr?.message === "string"
                ? rawErr.message
                : "Codex error notification";
            if (!willRetry) {
              lastNonRetryError = mapCodexTurnError(rawErr, errorMessage);
            }
            hasStreamedTranscript = true;
            onEvent({
              kind: "transcript_item",
              ...(harnessVersion !== undefined ? { harnessVersion } : {}),
              itemKind: "native_other",
              role: "standalone",
              observedAt,
              nativeType: "error",
              contentText: errorMessage,
              completeness: "complete",
              extraFields: {
                willRetry,
                ...rawErr,
              },
              nativePayload: params,
            });
            if (willRetry && request.tracingEnabled) {
              onEvent({
                kind: "trace",
                phase: "codex.error_will_retry",
                detail: errorMessage,
              });
            }
            return;
          }

          if (method === "thread/tokenUsage/updated") {
            const tokenUsage = isPlainRecord(params.tokenUsage)
              ? params.tokenUsage
              : undefined;
            if (tokenUsage === undefined) {
              return;
            }
            const lastBreakdown = parseCodexTokenBreakdown(tokenUsage.last);
            if (lastBreakdown !== undefined) {
              tokenSteps.push({
                breakdown: lastBreakdown,
                rawLast: tokenUsage.last,
              });
            }
            if (tokenUsage.total !== undefined) {
              latestTotalUsage = tokenUsage.total;
            }
            if (tokenUsage.modelContextWindow !== undefined) {
              modelContextWindow = tokenUsage.modelContextWindow;
            }
            return;
          }

          if (method === "turn/completed") {
            const turnObj = isPlainRecord(params.turn)
              ? params.turn
              : undefined;
            const rawTurnStatus =
              typeof turnObj?.status === "string" ? turnObj.status : undefined;
            const isCompleted = rawTurnStatus === "completed";
            const isInterrupted = rawTurnStatus === "interrupted";
            const isFailed = rawTurnStatus === "failed";
            const itemsView = turnObj?.itemsView;

            // Preserve any previously streamed items when itemsView is notLoaded;
            // only supplement missing final items if items array is populated.
            if (itemsView !== "notLoaded" && Array.isArray(turnObj?.items)) {
              for (const rawItem of turnObj.items) {
                const itemId =
                  isPlainRecord(rawItem) && typeof rawItem.id === "string"
                    ? rawItem.id
                    : undefined;
                if (itemId !== undefined && completedItemIds.has(itemId)) {
                  continue;
                }
                if (itemId !== undefined) {
                  completedItemIds.add(itemId);
                  activeTools.delete(itemId);
                  toolOutputChunks.delete(itemId);
                }
                const mapped = mapCodexCompletedItem(rawItem, {
                  harnessVersion,
                  observedAt,
                  hasSummaryDelta:
                    itemId !== undefined && summaryDeltaItemIds.has(itemId),
                  hasThoughtDelta:
                    itemId !== undefined && thoughtDeltaItemIds.has(itemId),
                });
                if (mapped.assistantText !== undefined) {
                  fallbackAssistantTexts.push(mapped.assistantText);
                  if (
                    mapped.assistantPhase === "final_answer" ||
                    mapped.assistantPhase === undefined
                  ) {
                    finalAnswerTexts.push(mapped.assistantText);
                  }
                }
                for (const ev of mapped.events) {
                  hasStreamedTranscript = true;
                  onEvent(ev);
                }
              }
            }

            if (activeTools.size > 0) {
              closeDanglingTools(
                isInterrupted ? "interrupted" : "failed",
                isInterrupted ? "partial_interrupted" : "unknown",
              );
            }

            emitAccumulatedUsage(!isCompleted);

            const resultText =
              finalAnswerTexts.length > 0
                ? finalAnswerTexts.join("\n\n")
                : fallbackAssistantTexts.length > 0
                  ? fallbackAssistantTexts.join("\n\n")
                  : undefined;

            const currentObservedTarget = buildObservedTarget();

            if (isCompleted) {
              finish({
                status: "completed",
                observedTarget: currentObservedTarget,
                ...(resultText !== undefined ? { resultText } : {}),
                nativeContextRecoverable: true,
              });
              return;
            }

            if (isInterrupted) {
              finish({
                status: "interrupted",
                observedTarget: currentObservedTarget,
                ...(resultText !== undefined ? { resultText } : {}),
                error: {
                  code: "interrupted",
                  message: "Turn interrupted.",
                },
                nativeContextRecoverable: true,
              });
              return;
            }

            if (isFailed) {
              finish({
                status: "failed",
                observedTarget: currentObservedTarget,
                ...(resultText !== undefined ? { resultText } : {}),
                error: mapCodexTurnError(turnObj?.error) ??
                  lastNonRetryError ?? {
                    code: "harness_error",
                    message: "Codex turn failed.",
                  },
                nativeContextRecoverable: true,
              });
              return;
            }

            const displayStatus = rawTurnStatus ?? "<missing>";
            finish({
              status: "failed",
              observedTarget: currentObservedTarget,
              ...(resultText !== undefined ? { resultText } : {}),
              error: {
                code: "harness_error",
                message: `Codex turn/completed reported unrecognized status '${displayStatus}'.`,
                ...(rawTurnStatus !== undefined
                  ? { detail: `turnStatus=${rawTurnStatus}` }
                  : {}),
              },
              nativeContextRecoverable: true,
            });
          }
        };

        const routeNotification = (
          method: string,
          params: Record<string, unknown>,
        ) => {
          const scope = extractNotificationScope(params);
          if (scope.threadId !== turnNativeSessionId) {
            return;
          }
          const currentCodexTurnId = activeTurnState.codexTurnId;
          if (
            scope.turnId !== undefined &&
            currentCodexTurnId !== undefined &&
            scope.turnId !== currentCodexTurnId
          ) {
            return;
          }
          if (
            !activeTurnState.turnStarted &&
            currentCodexTurnId !== undefined &&
            scope.turnId === currentCodexTurnId &&
            method !== "turn/completed"
          ) {
            activeTurnState.turnStarted = true;
            if (activeTurnState.interruptRequested) {
              void this.#sendCodexInterrupt(worker, activeTurnState);
            }
          }
          processTurnNotification(method, params);
        };

        offNotif = worker.client.onNotification((notif) => {
          if (settled) {
            return;
          }
          if (notif.method === "account/rateLimits/updated") {
            const snapshot = parseCodexRateLimitsToSnapshot(
              notif.params,
              new Date().toISOString(),
            );
            if (
              snapshot !== undefined &&
              (snapshot.windows.length > 0 ||
                snapshot.authError !== undefined ||
                snapshot.rateLimitError !== undefined)
            ) {
              onEvent({ kind: "quota_snapshot", snapshot });
            }
            return;
          }
          if (!isPlainRecord(notif.params)) {
            return;
          }
          if (activeTurnState.codexTurnId === undefined) {
            const scope = extractNotificationScope(notif.params);
            const isStreamingOrTurnSignal =
              notif.method === "turn/started" ||
              notif.method === "turn/completed" ||
              notif.method.startsWith("item/");
            const canRecoverTurnId =
              scope.threadId === turnNativeSessionId &&
              ((scope.turnId !== undefined &&
                (isStreamingOrTurnSignal || dispatchUncertain)) ||
                notif.method === "turn/completed");
            if (canRecoverTurnId) {
              const recoveredTurnId = scope.turnId ?? "turn-unacked";
              activeTurnState.codexTurnId = recoveredTurnId;
              if (notif.method !== "turn/completed") {
                streamingConfirmed = true;
              }
              reportDispatched(scope.turnId);
              for (const queued of earlyQueue.splice(0, earlyQueue.length)) {
                if (settled) {
                  break;
                }
                routeNotification(queued.method, queued.params);
              }
              if (!settled) {
                if (activeTurnState.interruptRequested) {
                  void this.#sendCodexInterrupt(worker, activeTurnState);
                }
                routeNotification(notif.method, notif.params);
              }
              return;
            }
            if (
              scope.threadId === turnNativeSessionId &&
              isStreamingOrTurnSignal
            ) {
              streamingConfirmed = true;
            }
            earlyQueue.push({ method: notif.method, params: notif.params });
            return;
          }
          routeNotification(notif.method, notif.params);
        });

        offProtocolError = worker.client.onProtocolError((protocolError) => {
          if (settled) {
            return;
          }
          markDispatchUncertain(
            "adapter_stream_disconnected",
            protocolError.message,
          );
        });

        offExit = worker.client.onExit(() => {
          closeDanglingTools("failed", "unknown");
          emitAccumulatedUsage(true);
          const liveChildGroup =
            !this.#shuttingDown &&
            process.platform !== "win32" &&
            isProcessGroupAlive(worker.client.pgid);
          const message = liveChildGroup
            ? "Managed Codex app-server exited unexpectedly while worker process group child processes remain active."
            : "Managed Codex app-server exited unexpectedly before reporting turn completion.";
          if (liveChildGroup) {
            markDispatchUncertain("adapter_stream_disconnected", message);
            void worker.client.terminate().then(() => {
              finish({
                status: "unknown",
                unknownReason: unknownReason ?? "adapter_stream_disconnected",
                unknownDetail: unknownDetail ?? message,
                observedTarget: buildObservedTarget(),
                error: {
                  code: "process_crashed",
                  message,
                },
                nativeContextRecoverable: request.nativeSessionId !== undefined,
                hasTranscriptGap: true,
              });
            });
            return;
          }
          void worker.client.terminate().then(() => {
            finish({
              status: "lost",
              observedTarget: buildObservedTarget(),
              error: {
                code: "process_crashed",
                message,
              },
              nativeContextRecoverable: request.nativeSessionId !== undefined,
              hasTranscriptGap: true,
            });
          });
        });

        const turnStartParams: Record<string, unknown> = {
          threadId: turnNativeSessionId,
          input: [{ type: "text", text: request.prompt }],
          cwd: request.cwd,
          model: request.target.model,
          approvalPolicy: "never",
          sandboxPolicy: { type: "dangerFullAccess" },
        };
        if (request.target.effort !== undefined) {
          turnStartParams.effort = request.target.effort;
        }

        void worker.client
          .request("turn/start", turnStartParams, {
            timeoutMs: this.#dispatchAckTimeoutMs,
            keepPendingOnTimeout: true,
            onTimeout: (timeoutError) => {
              if (
                settled ||
                dispatchReported ||
                streamingConfirmed ||
                activeTurnState.codexTurnId !== undefined ||
                activeTurnState.turnStarted ||
                hasStreamedTranscript
              ) {
                return;
              }
              markDispatchUncertain(
                "dispatch_ack_timeout",
                timeoutError.message,
              );
            },
          })
          .then((rawResult) => {
            if (settled) {
              return;
            }
            const started = codexTurnStartResultSchema.parse(rawResult);
            activeTurnState.codexTurnId = started.turn.id;

            for (const queued of earlyQueue.splice(0, earlyQueue.length)) {
              if (settled) {
                break;
              }
              routeNotification(queued.method, queued.params);
            }
            if (!settled && activeTurnState.interruptRequested) {
              void this.#sendCodexInterrupt(worker, activeTurnState);
            }
            reportDispatched(started.turn.id);
          })
          .catch((error: unknown) => {
            if (settled) {
              return;
            }
            // Explicit JSON-RPC rejection returned before turn execution started -> settle as failed.
            if (
              error instanceof JsonRpcProtocolError &&
              error.code === "RPC_ERROR"
            ) {
              finish({
                status: "failed",
                observedTarget: buildObservedTarget(),
                error: {
                  code: classifyTurnRpcErrorCode(error),
                  message: error.message,
                },
                nativeContextRecoverable: !hasStreamedTranscript,
                ...(hasStreamedTranscript ? { hasTranscriptGap: true } : {}),
              });
              return;
            }
            // If turn/start was never written and no process group work is running, failure is definite.
            if (
              error instanceof JsonRpcProtocolError &&
              error.requestWritten === false &&
              !hasStreamedTranscript &&
              !isProcessGroupAlive(worker.client.pgid)
            ) {
              finish({
                status: "failed",
                observedTarget: buildObservedTarget(),
                error: {
                  code: classifyTurnRpcErrorCode(error),
                  message: error.message,
                },
                nativeContextRecoverable: true,
              });
              return;
            }
            const isTimeout =
              error instanceof JsonRpcProtocolError &&
              error.code === "REQUEST_TIMEOUT";
            if (
              isTimeout &&
              (dispatchReported ||
                streamingConfirmed ||
                activeTurnState.codexTurnId !== undefined ||
                activeTurnState.turnStarted ||
                hasStreamedTranscript)
            ) {
              return;
            }
            if (
              isTimeout ||
              (error instanceof JsonRpcProtocolError &&
                error.code === "PROTOCOL_ERROR") ||
              worker.client.isAlive
            ) {
              markDispatchUncertain(
                isTimeout
                  ? "dispatch_ack_timeout"
                  : "adapter_stream_disconnected",
                error instanceof Error ? error.message : String(error),
              );
              return;
            }
            // Worker already dead after turn/start was written: let `offExit` determine `unknown` vs `lost`.
          });
      });
    } catch (error) {
      return {
        status: "failed",
        error: {
          code: classifyTurnRpcErrorCode(error),
          message: error instanceof Error ? error.message : String(error),
        },
        nativeContextRecoverable:
          request.nativeSessionId !== undefined && !resumeRejected,
      };
    } finally {
      activeTurnState.settled = true;
      if (activeTurnState.retryTimer !== undefined) {
        clearTimeout(activeTurnState.retryTimer);
        activeTurnState.retryTimer = undefined;
      }
      workerTurns.delete(request.turnId);
      if (
        !worker.client.isAlive &&
        this.#latestWorkerBySession.get(request.sessionId) === worker
      ) {
        this.#latestWorkerBySession.delete(request.sessionId);
        this.#latestWorkerIdBySession.delete(request.sessionId);
      }
      this.#pool.finishTurn(worker, request.turnId);
    }
  }

  async interruptTurn(turnId: string): Promise<void> {
    const worker = this.#pool.findWorkerForActiveTurn(turnId);
    if (worker === undefined) {
      return;
    }
    const state = this.#activeTurnsByWorker.get(worker)?.get(turnId);
    if (state === undefined) {
      return;
    }
    state.interruptRequested = true;
    await this.#sendCodexInterrupt(worker, state);
  }

  async forceStopTurnWorker(turnId: string) {
    return await this.#pool.tryClaimAndTerminateForTurn(turnId);
  }

  async closeSession(sessionId: string): Promise<void> {
    this.#latestWorkerIdBySession.delete(sessionId);
    const worker = this.#latestWorkerBySession.get(sessionId);
    if (worker !== undefined) {
      this.#threadTargetsByWorker.get(worker)?.delete(sessionId);
      this.#latestWorkerBySession.delete(sessionId);
    }
    await this.#pool.releaseSession(sessionId, this.harness);
  }

  async evictIdleWorkers(
    maxIdleMs?: number,
  ): Promise<HarnessWorkerEvictionResult> {
    return await this.#pool.evictIdleWorkers({
      harness: this.harness,
      maxIdleMs,
    });
  }

  getWorkerPoolStats(): HarnessWorkerPoolStats {
    return this.#pool.statsForHarness(this.harness);
  }

  getManagedProcessTargets(): readonly {
    readonly pid: number;
    readonly pgid?: number;
  }[] {
    const targets = [
      ...this.#pool.managedProcessTargetsForHarness(this.harness),
    ];
    for (const client of this.#inflightQuotaClients) {
      if (client.isAlive && client.pid !== undefined) {
        targets.push({
          pid: client.pid,
          ...(client.pgid !== undefined ? { pgid: client.pgid } : {}),
        });
      }
    }
    return targets;
  }

  async shutdown(): Promise<void> {
    this.#shuttingDown = true;
    this.#latestWorkerIdBySession.clear();
    this.#latestWorkerBySession.clear();
    await Promise.allSettled([
      ...[...this.#inflightQuotaClients].map(
        async (client) => await client.terminate(),
      ),
      ...this.#inflightQuotaPromises,
      this.#pool.shutdownHarness(this.harness),
    ]);
  }
}
