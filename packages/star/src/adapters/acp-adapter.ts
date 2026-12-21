import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import type {
  HarnessHealth,
  ObservedTarget,
  QuotaSnapshot,
  TurnError,
  TurnUnknownReason,
} from "@star/protocol";

import { createAbortError, throwIfAborted } from "../shared/abort.ts";
import { isProcessGroupAlive } from "../shared/process.ts";
import {
  ACP_PROTOCOL_VERSION,
  KNOWN_ACP_COMPLETED_STOP_REASONS,
  acpSessionCreateOrLoadResultSchema,
  acpSetConfigOptionResultSchema,
  assertAgyCompatibleVersion,
  assertMcodeCompatibleVersion,
  classifyAcpRpcAuthOrRecoverableError,
  extractAcpCatalogFromConfigOptions,
  extractAcpObservedTarget,
  findAcpConfigOption,
  mapAcpSessionUpdate,
  parseAcpInitializeResult,
  parseAgyUsageOutput,
  resolveAcpConfigPlan,
  resolveAcpEffortStep,
  resolveAcpPromptUsage,
  type AcpConfigOption,
  type AcpContextWindowUpdate,
  type AcpHarnessFlavor,
  type AcpInitializeInfo,
  type AcpToolCallState,
} from "./acp-protocol.ts";
import {
  buildManagedHarnessEnv,
  resolveExecutableOnPath,
  resolvePooledWorkerCwd,
} from "./env.ts";
import {
  JsonRpcProtocolError,
  JsonRpcStdioClient,
  type PooledWorker,
  StdioWorkerPool,
} from "./jsonrpc-stdio.ts";
import type {
  HarnessAdapter,
  HarnessProbeOutcome,
  HarnessQuotaProbeOutcome,
  HarnessStreamEvent,
  HarnessTurnDispatchInfo,
  HarnessTurnOutcome,
  HarnessTurnRequest,
  HarnessWorkerEvictionResult,
  HarnessWorkerHandle,
  HarnessWorkerPoolStats,
  ManagedWorkerLifecycleCallbacks,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const ACP_CONTROL_RPC_TIMEOUT_MS = 45_000;
const ACP_DISPATCH_ACK_TIMEOUT_MS = 15_000;
const ACP_PROMPT_RPC_TIMEOUT_MS = 60 * 60 * 1000;
const AGY_USAGE_TIMEOUT_MS = 20_000;
const DEFAULT_QUOTA_REFRESH_INTERVAL_MS = 180_000;

export type AcpAdapterOptions = {
  readonly harness: AcpHarnessFlavor;
  readonly commandName: "agy" | "mcode";
  readonly pool: StdioWorkerPool;
  readonly daemonEnv: NodeJS.ProcessEnv;
  readonly appDataDir?: string | undefined;
  readonly geminiDir?: string | undefined;
  readonly onBackgroundQuotaSnapshot?:
    | ((snapshot: Omit<QuotaSnapshot, "snapshotId" | "nodeId">) => void)
    | undefined;
  readonly quotaRefreshIntervalMs?: number | undefined;
  readonly sessionRestoreMethod?: "resume" | "load" | undefined;
  readonly controlRpcTimeoutMs?: number | undefined;
  readonly dispatchAckTimeoutMs?: number | undefined;
  readonly promptTimeoutMs?: number | undefined;
  readonly managedWorkerCallbacks?: ManagedWorkerLifecycleCallbacks | undefined;
};

type WaitForModelConfigResult =
  | {
      readonly status: "ready";
      readonly configOptions: readonly AcpConfigOption[];
    }
  | { readonly status: "timeout" }
  | { readonly status: "worker_exited" }
  | { readonly status: "interrupted" }
  | { readonly status: "aborted" };

function hasSelectableAcpModelOption(
  configOptions: readonly AcpConfigOption[] | undefined,
): configOptions is readonly AcpConfigOption[] {
  const modelOption = findAcpConfigOption(configOptions, "model");
  return modelOption?.options !== undefined && modelOption.options.length > 0;
}

/**
 * Waits until an ACP session advertises selectable model configOptions via
 * `config_option_update`, or stops on timeout, abort, interrupt, or worker exit.
 */
async function waitForSelectableModelConfig(options: {
  readonly timeoutMs: number;
  readonly getLatest: () => readonly AcpConfigOption[] | undefined;
  readonly isWorkerAlive: () => boolean;
  readonly setWake: (wake: () => void) => void;
  readonly clearWake: () => void;
  readonly isInterrupted?: () => boolean;
  readonly signal?: AbortSignal | undefined;
}): Promise<WaitForModelConfigResult> {
  const evaluate = (): WaitForModelConfigResult | undefined => {
    if (options.signal?.aborted) {
      return { status: "aborted" };
    }
    if (options.isInterrupted?.() === true) {
      return { status: "interrupted" };
    }
    const latest = options.getLatest();
    if (latest !== undefined && hasSelectableAcpModelOption(latest)) {
      return { status: "ready", configOptions: latest };
    }
    if (!options.isWorkerAlive()) {
      return { status: "worker_exited" };
    }
    return undefined;
  };

  const immediate = evaluate();
  if (immediate !== undefined) {
    return immediate;
  }

  return await new Promise<WaitForModelConfigResult>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: WaitForModelConfigResult) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      options.clearWake();
      options.signal?.removeEventListener("abort", check);
      resolve(result);
    };

    const check = () => {
      const next = evaluate();
      if (next !== undefined) {
        finish(next);
      }
    };

    options.setWake(check);
    options.signal?.addEventListener("abort", check, { once: true });
    timer = setTimeout(() => {
      finish(evaluate() ?? { status: "timeout" });
    }, options.timeoutMs);
    timer.unref();
    check();
  });
}

type CachedAcpSessionState = {
  nativeSessionId: string;
  cwd: string;
  catalogConfigOptions: readonly AcpConfigOption[];
  configuredConfigOptions?: readonly AcpConfigOption[] | undefined;
  promptEverDispatched: boolean;
};

type ActiveAcpTurnState = {
  readonly starTurnId: string;
  readonly starSessionId: string;
  nativeSessionId?: string | undefined;
  promptDispatched: boolean;
  settled: boolean;
  interruptRequested: boolean;
  cancelSent: boolean;
  onWakeWait?: (() => void) | undefined;
  sendCancel: () => void;
};

type WorkerMetadata = {
  readonly init: AcpInitializeInfo;
  readonly sessions: Map<string, CachedAcpSessionState>;
  readonly activeTurns: Map<string, ActiveAcpTurnState>;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Enforces `agy`'s requirement that `--app_data_dir` and `--gemini_dir` accept
 * relative subdirectory names only (absolute paths or traversals fail cleanly).
 */
function validateRelativeSubdirName(
  raw: string | undefined,
  flagName: string,
): string | undefined {
  const value = nonEmptyTrimmed(raw);
  if (value === undefined) {
    return undefined;
  }
  if (
    path.isAbsolute(value) ||
    value.includes("/") ||
    value.includes("\\") ||
    value === "." ||
    value === ".."
  ) {
    throw new Error(
      `agy ${flagName} only accepts a relative subdirectory name (received '${value}').`,
    );
  }
  return value;
}

function buildPermissionResponse(params: unknown): Record<string, unknown> {
  const rec = isPlainRecord(params) ? params : undefined;
  const options = Array.isArray(rec?.options) ? rec.options : [];
  let chosenOptionId: string | undefined;
  for (const kind of ["allow_always", "allow_once"]) {
    const match = options.find(
      (opt) =>
        isPlainRecord(opt) &&
        opt.kind === kind &&
        typeof opt.optionId === "string",
    );
    if (isPlainRecord(match) && typeof match.optionId === "string") {
      chosenOptionId = match.optionId;
      break;
    }
  }
  if (chosenOptionId === undefined && isPlainRecord(options[0])) {
    const firstId = nonEmptyTrimmed(options[0].optionId);
    if (firstId !== undefined) {
      chosenOptionId = firstId;
    }
  }
  if (chosenOptionId !== undefined) {
    return {
      outcome: {
        outcome: "selected",
        optionId: chosenOptionId,
      },
    };
  }
  return { outcome: { outcome: "cancelled" } };
}

function attachAcpServerRequestHandler(client: JsonRpcStdioClient): void {
  client.onServerRequest(async (req) => {
    if (req.method === "session/request_permission") {
      return buildPermissionResponse(req.params);
    }
    throw new JsonRpcProtocolError(
      "RPC_ERROR",
      `Unsupported ACP client method '${req.method}'.`,
      -32601,
    );
  });
}

/**
 * Unified ACP adapter driving resident `agy acp` and `mcode acp` workers across
 * multiple concurrent workspaces while isolating probe sessions and non-blocking quota refresh.
 */
export class AcpAdapter implements HarnessAdapter {
  readonly harness: string;
  readonly #flavor: AcpHarnessFlavor;
  readonly #commandName: "agy" | "mcode";
  readonly #pool: StdioWorkerPool;
  readonly #daemonEnv: NodeJS.ProcessEnv;
  readonly #appDataDir?: string | undefined;
  readonly #geminiDir?: string | undefined;
  readonly #onBackgroundQuotaSnapshot?:
    | ((snapshot: Omit<QuotaSnapshot, "snapshotId" | "nodeId">) => void)
    | undefined;
  readonly #quotaRefreshIntervalMs: number;
  readonly #sessionRestoreMethod: "resume" | "load";
  readonly #controlRpcTimeoutMs: number;
  readonly #dispatchAckTimeoutMs: number;
  readonly #promptTimeoutMs: number;
  readonly #managedWorkerCallbacks?:
    | ManagedWorkerLifecycleCallbacks
    | undefined;
  readonly #workerMeta = new WeakMap<PooledWorker, WorkerMetadata>();
  readonly #initByClient = new WeakMap<JsonRpcStdioClient, AcpInitializeInfo>();
  readonly #latestWorkerBySession = new Map<string, PooledWorker>();
  readonly #latestWorkerIdBySession = new Map<string, string>();
  readonly #inflightTurnsBySession = new Map<string, Promise<unknown>>();
  readonly #activeQuotaAbortControllers = new Set<AbortController>();
  readonly #activeQuotaPromises = new Set<Promise<unknown>>();
  readonly #activeQuotaChildPids = new Set<number>();
  #lastQuotaRefreshMs = 0;
  #quotaRefreshPromise: Promise<void> | undefined;
  #shuttingDown = false;

  constructor(options: AcpAdapterOptions) {
    this.harness = options.harness;
    this.#flavor = options.harness;
    this.#commandName = options.commandName;
    this.#pool = options.pool;
    this.#daemonEnv = options.daemonEnv;
    this.#onBackgroundQuotaSnapshot = options.onBackgroundQuotaSnapshot;
    this.#quotaRefreshIntervalMs =
      options.quotaRefreshIntervalMs ?? DEFAULT_QUOTA_REFRESH_INTERVAL_MS;
    this.#sessionRestoreMethod = options.sessionRestoreMethod ?? "resume";
    this.#controlRpcTimeoutMs =
      options.controlRpcTimeoutMs !== undefined &&
      Number.isSafeInteger(options.controlRpcTimeoutMs) &&
      options.controlRpcTimeoutMs > 0
        ? options.controlRpcTimeoutMs
        : ACP_CONTROL_RPC_TIMEOUT_MS;
    this.#dispatchAckTimeoutMs =
      options.dispatchAckTimeoutMs !== undefined &&
      Number.isSafeInteger(options.dispatchAckTimeoutMs) &&
      options.dispatchAckTimeoutMs > 0
        ? options.dispatchAckTimeoutMs
        : ACP_DISPATCH_ACK_TIMEOUT_MS;
    this.#managedWorkerCallbacks = options.managedWorkerCallbacks;
    this.#promptTimeoutMs =
      options.promptTimeoutMs !== undefined &&
      Number.isSafeInteger(options.promptTimeoutMs) &&
      options.promptTimeoutMs > 0
        ? options.promptTimeoutMs
        : ACP_PROMPT_RPC_TIMEOUT_MS;

    if (this.#flavor === "agy") {
      this.#appDataDir = validateRelativeSubdirName(
        options.appDataDir ??
          nonEmptyTrimmed(options.daemonEnv.STAR_AGY_APP_DATA_DIR),
        "--app_data_dir",
      );
      this.#geminiDir = validateRelativeSubdirName(
        options.geminiDir ??
          nonEmptyTrimmed(options.daemonEnv.STAR_AGY_GEMINI_DIR),
        "--gemini_dir",
      );
    }
  }

  buildSpawnArgs(): string[] {
    if (this.#flavor === "agy") {
      const args = [
        "acp",
        "--dangerously-skip-permissions",
        "--disable-telemetry",
      ];
      if (this.#appDataDir !== undefined) {
        args.push("--app_data_dir", this.#appDataDir);
      }
      if (this.#geminiDir !== undefined) {
        args.push("--gemini_dir", this.#geminiDir);
      }
      return args;
    }
    return ["acp"];
  }

  async #readVerifiedVersion(
    command: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<string> {
    throwIfAborted(signal);
    const { stdout } = await execFileAsync(command, ["--version"], {
      cwd,
      env: buildManagedHarnessEnv(this.#daemonEnv),
      timeout: this.#controlRpcTimeoutMs,
      maxBuffer: 1024 * 1024,
      ...(signal !== undefined ? { signal } : {}),
    });
    const parsed =
      this.#flavor === "agy"
        ? assertAgyCompatibleVersion(stdout)
        : assertMcodeCompatibleVersion(stdout);
    return parsed.version;
  }

  async #initializeClient(
    client: JsonRpcStdioClient,
    cliVersion?: string,
  ): Promise<AcpInitializeInfo> {
    attachAcpServerRequestHandler(client);
    const rawInit = await client.request(
      "initialize",
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "star", version: "1.0.0" },
      },
      this.#controlRpcTimeoutMs,
    );
    const parsed = parseAcpInitializeResult(rawInit);
    if (parsed.harnessVersion !== undefined || cliVersion === undefined) {
      return parsed;
    }
    return {
      ...parsed,
      harnessVersion: cliVersion,
    };
  }

  #getWorkerMeta(worker: PooledWorker): WorkerMetadata {
    const meta = this.#workerMeta.get(worker);
    if (meta === undefined) {
      throw new Error(`Missing ACP worker metadata for '${worker.workerId}'.`);
    }
    return meta;
  }

  #isQuotaBackgroundRefreshEnabled(): boolean {
    if (this.#flavor !== "agy" || this.#shuttingDown) {
      return false;
    }
    return nonEmptyTrimmed(this.#daemonEnv.STAR_DISABLE_AGY_QUOTA) !== "1";
  }

  async #fetchAgyQuotaDetailed(
    signal?: AbortSignal,
  ): Promise<HarnessQuotaProbeOutcome> {
    throwIfAborted(signal);
    const observedAt = new Date().toISOString();
    if (this.#flavor !== "agy" || this.#shuttingDown) {
      return {
        status: "probe_failed",
        observedAt,
        error: "Adapter is shutting down or does not support agy usage probe.",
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
    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    signal?.addEventListener("abort", forwardAbort, { once: true });
    this.#activeQuotaAbortControllers.add(controller);
    try {
      const { stdout: usageStdout } = await new Promise<{
        readonly stdout: string;
        readonly stderr: string;
      }>((resolve, reject) => {
        let settled = false;
        let childExited = false;
        let pendingOutcome:
          | {
              readonly ok: true;
              readonly stdout: string;
              readonly stderr: string;
            }
          | {
              readonly ok: false;
              readonly error: unknown;
              readonly stdout: string;
              readonly stderr: string;
            }
          | undefined;

        const finishIfReady = () => {
          if (settled || !childExited || pendingOutcome === undefined) {
            return;
          }
          settled = true;
          if (pendingOutcome.ok) {
            resolve({
              stdout: pendingOutcome.stdout,
              stderr: pendingOutcome.stderr,
            });
          } else {
            const err =
              pendingOutcome.error instanceof Error
                ? pendingOutcome.error
                : new Error(String(pendingOutcome.error));
            Object.assign(err, {
              stdout: pendingOutcome.stdout,
              stderr: pendingOutcome.stderr,
            });
            reject(err);
          }
        };

        const child = execFile(
          command,
          ["usage", "--json"],
          {
            cwd: resolvePooledWorkerCwd(
              this.#daemonEnv,
              this.#daemonEnv.HOME ?? "/",
            ),
            env: buildManagedHarnessEnv(this.#daemonEnv),
            timeout: AGY_USAGE_TIMEOUT_MS,
            maxBuffer: 2 * 1024 * 1024,
            signal: controller.signal,
          },
          (error, childStdout, childStderr) => {
            if (error !== null) {
              pendingOutcome = {
                ok: false,
                error,
                stdout: childStdout,
                stderr: childStderr,
              };
              // Node's execFile resolves AbortError immediately upon signalling SIGTERM;
              // wait briefly for the child to exit (escalating to SIGKILL if needed) so shutdown leaves zero processes.
              if (
                childExited ||
                child.exitCode !== null ||
                child.signalCode !== null
              ) {
                childExited = true;
                finishIfReady();
              } else {
                const escalate = setTimeout(() => {
                  try {
                    child.kill("SIGKILL");
                  } catch {
                    // Already gone.
                  }
                }, 400);
                escalate.unref();
                child.once("close", () => {
                  clearTimeout(escalate);
                });
              }
              return;
            }
            pendingOutcome = {
              ok: true,
              stdout: childStdout,
              stderr: childStderr,
            };
            finishIfReady();
          },
        );

        const childPid = child.pid;
        if (childPid !== undefined) {
          this.#activeQuotaChildPids.add(childPid);
        }

        child.once("close", () => {
          if (childPid !== undefined) {
            this.#activeQuotaChildPids.delete(childPid);
          }
          childExited = true;
          finishIfReady();
        });
      });
      throwIfAborted(signal);
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(usageStdout);
      } catch {
        return {
          status: "probe_failed",
          observedAt,
          error: "agy usage --json returned invalid JSON.",
        };
      }
      if (
        typeof rawJson !== "object" ||
        rawJson === null ||
        Array.isArray(rawJson)
      ) {
        return {
          status: "probe_failed",
          observedAt,
          error: "agy usage --json returned a non-object payload.",
        };
      }
      const parsed = parseAgyUsageOutput(usageStdout, observedAt);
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
      if (signal?.aborted) {
        throw createAbortError();
      }
      if (this.#shuttingDown || controller.signal.aborted) {
        return {
          status: "probe_failed",
          observedAt,
          error: "Adapter usage probe cancelled during shutdown.",
        };
      }
      const errObj = isPlainRecord(error) ? error : undefined;
      const stderr =
        typeof errObj?.stderr === "string" ? errObj.stderr.trim() : "";
      const stdout =
        typeof errObj?.stdout === "string" ? errObj.stdout.trim() : "";
      const message =
        stderr.length > 0
          ? stderr
          : stdout.length > 0
            ? stdout
            : error instanceof Error
              ? error.message
              : String(error);
      const kind = classifyAcpRpcAuthOrRecoverableError({ message });
      if (kind === "auth_failed" || kind === "rate_limited") {
        return {
          status: "probe_failed",
          observedAt,
          error: message,
          snapshot: {
            harness: this.harness,
            observedAt,
            ...(kind === "auth_failed"
              ? { authError: message }
              : { rateLimitError: message }),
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
      signal?.removeEventListener("abort", forwardAbort);
      this.#activeQuotaAbortControllers.delete(controller);
    }
  }

  async #fetchAgyQuota(): Promise<
    Omit<QuotaSnapshot, "snapshotId" | "nodeId"> | undefined
  > {
    const detailed = await this.#fetchAgyQuotaDetailed();
    return detailed.status === "updated" ? detailed.snapshot : undefined;
  }

  #trackQuotaPromise<T>(promise: Promise<T>): Promise<T> {
    this.#activeQuotaPromises.add(promise);
    return promise.finally(() => {
      this.#activeQuotaPromises.delete(promise);
    });
  }

  #emitQuotaErrorSnapshot(
    errCode: "auth_failed" | "rate_limited" | "not_found" | "harness_error",
    message: string,
    onEvent: (event: HarnessStreamEvent) => void,
  ): void {
    if (errCode !== "auth_failed" && errCode !== "rate_limited") {
      return;
    }
    onEvent({
      kind: "quota_snapshot",
      snapshot: {
        harness: this.harness,
        observedAt: new Date().toISOString(),
        ...(errCode === "auth_failed"
          ? { authError: message }
          : { rateLimitError: message }),
        windows: [],
      },
    });
  }

  #maybeTriggerBackgroundQuotaRefresh(): void {
    if (!this.#isQuotaBackgroundRefreshEnabled()) {
      return;
    }
    const now = Date.now();
    if (
      this.#quotaRefreshPromise !== undefined ||
      now - this.#lastQuotaRefreshMs < this.#quotaRefreshIntervalMs
    ) {
      return;
    }
    this.#lastQuotaRefreshMs = now;
    const task = this.#trackQuotaPromise(
      (async () => {
        const snapshot = await this.#fetchAgyQuota();
        if (
          snapshot !== undefined &&
          !this.#shuttingDown &&
          this.#onBackgroundQuotaSnapshot !== undefined
        ) {
          this.#onBackgroundQuotaSnapshot(snapshot);
        }
      })().catch(() => {
        // Background quota observation must never throw unhandled errors.
      }),
    ).finally(() => {
      if (this.#quotaRefreshPromise === task) {
        this.#quotaRefreshPromise = undefined;
      }
    });
    this.#quotaRefreshPromise = task;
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
          message: `Executable '${this.#commandName}' was not found on daemon PATH.`,
          observedAt,
        },
        models: [],
      };
    }

    let cliVersion: string;
    try {
      cliVersion = await this.#readVerifiedVersion(
        command,
        resolvePooledWorkerCwd(this.#daemonEnv, cwd),
        options?.signal,
      );
    } catch (error) {
      if (options?.signal?.aborted) {
        throw createAbortError();
      }
      const message = error instanceof Error ? error.message : String(error);
      const isVersionError = /Unsupported|Unable to parse/iu.test(message);
      return {
        health: {
          harness: this.harness,
          status: isVersionError ? "protocol_error" : "spawn_failed",
          command,
          message,
          observedAt,
        },
        models: [],
      };
    }

    throwIfAborted(options?.signal);
    const client = new JsonRpcStdioClient({
      command,
      args: this.buildSpawnArgs(),
      cwd: resolvePooledWorkerCwd(this.#daemonEnv, cwd),
      env: buildManagedHarnessEnv(this.#daemonEnv),
    });
    const onAbort = () => {
      void client.terminate();
    };
    options?.signal?.addEventListener("abort", onAbort, { once: true });

    let init: AcpInitializeInfo | undefined;
    let probeSessionId: string | undefined;
    const configUpdatesBySession = new Map<
      string,
      readonly AcpConfigOption[]
    >();
    const probeToolStates = new Map<string, AcpToolCallState>();
    let wakeConfigWait: (() => void) | undefined;
    // Register notification and exit handlers before `session/new` so early or
    // interleaved `config_option_update` frames are never dropped.
    const offNotif = client.onNotification((notif) => {
      if (notif.method !== "session/update") {
        return;
      }
      if (
        !isPlainRecord(notif.params) ||
        typeof notif.params.sessionId !== "string"
      ) {
        return;
      }
      const mapped = mapAcpSessionUpdate(notif.params, {
        harnessVersion: init?.harnessVersion ?? cliVersion,
        observedAt,
        toolStates: probeToolStates,
      });
      if (mapped.updatedConfigOptions !== undefined) {
        configUpdatesBySession.set(
          notif.params.sessionId,
          mapped.updatedConfigOptions,
        );
        if (
          probeSessionId !== undefined &&
          notif.params.sessionId === probeSessionId &&
          hasSelectableAcpModelOption(mapped.updatedConfigOptions)
        ) {
          wakeConfigWait?.();
        }
      }
    });
    const offExit = client.onExit(() => {
      wakeConfigWait?.();
    });

    try {
      init = await this.#initializeClient(client, cliVersion);
      throwIfAborted(options?.signal);
      const rawSession = await client.request(
        "session/new",
        { cwd, mcpServers: [] },
        this.#controlRpcTimeoutMs,
      );
      throwIfAborted(options?.signal);
      const created = acpSessionCreateOrLoadResultSchema.parse(rawSession);
      probeSessionId = created.sessionId;
      let baseConfig: readonly AcpConfigOption[] = created.configOptions ?? [];

      const bufferedConfig =
        probeSessionId !== undefined
          ? configUpdatesBySession.get(probeSessionId)
          : undefined;
      if (hasSelectableAcpModelOption(bufferedConfig)) {
        baseConfig = bufferedConfig;
      } else if (!hasSelectableAcpModelOption(baseConfig)) {
        if (probeSessionId === undefined) {
          return {
            health: {
              harness: this.harness,
              status: "protocol_error",
              command,
              version: init.harnessVersion ?? cliVersion,
              message: `Harness '${this.harness}' did not return a sessionId or selectable model configOptions from session/new.`,
              observedAt,
            },
            models: [],
          };
        }
        const waited = await waitForSelectableModelConfig({
          timeoutMs: this.#controlRpcTimeoutMs,
          getLatest: () => configUpdatesBySession.get(probeSessionId!),
          isWorkerAlive: () => client.isAlive,
          setWake: (wake) => {
            wakeConfigWait = wake;
          },
          clearWake: () => {
            wakeConfigWait = undefined;
          },
          signal: options?.signal,
        });
        if (waited.status === "aborted") {
          throw createAbortError();
        }
        if (waited.status !== "ready") {
          const message =
            waited.status === "worker_exited"
              ? `Harness '${this.harness}' exited before advertising selectable model configOptions.`
              : `Harness '${this.harness}' did not advertise selectable model configOptions within ${String(this.#controlRpcTimeoutMs)}ms.`;
          return {
            health: {
              harness: this.harness,
              status: "protocol_error",
              command,
              version: init.harnessVersion ?? cliVersion,
              message,
              observedAt,
            },
            models: [],
          };
        }
        baseConfig = waited.configOptions;
      }

      // Query per-model configOptions dynamically when model options omit embedded effort metadata (e.g. agy).
      const perModelConfigs = new Map<string, readonly AcpConfigOption[]>();
      const modelOption = findAcpConfigOption(baseConfig, "model");
      const hasEmbeddedEfforts =
        modelOption?.options?.some(
          (opt) => opt._meta?.["minimax-code/model"] !== undefined,
        ) ?? false;

      if (
        !hasEmbeddedEfforts &&
        probeSessionId !== undefined &&
        modelOption?.options !== undefined
      ) {
        if (modelOption.currentValue !== undefined) {
          perModelConfigs.set(modelOption.currentValue, baseConfig);
        }
        for (const opt of modelOption.options) {
          if (opt.value === modelOption.currentValue) {
            continue;
          }
          throwIfAborted(options?.signal);
          const rawUpdated = await client.request(
            "session/set_config_option",
            {
              sessionId: probeSessionId,
              configId: modelOption.id,
              value: opt.value,
            },
            this.#controlRpcTimeoutMs,
          );
          const updated = acpSetConfigOptionResultSchema.parse(rawUpdated);
          perModelConfigs.set(opt.value, updated.configOptions);
        }
      }

      const models = extractAcpCatalogFromConfigOptions(
        this.harness,
        baseConfig,
        perModelConfigs.size > 0 ? perModelConfigs : undefined,
        observedAt,
      );

      this.#maybeTriggerBackgroundQuotaRefresh();

      const version = init.harnessVersion ?? cliVersion;
      const health: HarnessHealth = {
        harness: this.harness,
        status: "ready",
        command,
        version,
        observedAt,
      };
      return { health, models };
    } catch (error) {
      if (options?.signal?.aborted) {
        throw createAbortError();
      }
      const rpcCode =
        error instanceof JsonRpcProtocolError ? error.rpcCode : undefined;
      const message = error instanceof Error ? error.message : String(error);
      const kind = classifyAcpRpcAuthOrRecoverableError({ rpcCode, message });
      const status =
        kind === "auth_failed"
          ? "auth_failed"
          : error instanceof JsonRpcProtocolError ||
              /Unsupported ACP protocolVersion/iu.test(message)
            ? "protocol_error"
            : "spawn_failed";
      return {
        health: {
          harness: this.harness,
          status,
          command,
          version: init?.harnessVersion ?? cliVersion,
          message,
          observedAt,
        },
        models: [],
      };
    } finally {
      offNotif();
      offExit();
      options?.signal?.removeEventListener("abort", onAbort);
      if (
        !options?.signal?.aborted &&
        init?.capabilities.supportsClose &&
        probeSessionId !== undefined
      ) {
        await client
          .request("session/close", { sessionId: probeSessionId }, 5_000)
          .catch(() => undefined);
      }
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
        error: "Adapter is shutting down.",
      };
    }
    if (this.#flavor === "mcode") {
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
      return {
        status: "no_data",
        observedAt,
      };
    }
    if (
      this.#flavor !== "agy" ||
      nonEmptyTrimmed(this.#daemonEnv.STAR_DISABLE_AGY_QUOTA) === "1"
    ) {
      return {
        status: "no_data",
        observedAt,
      };
    }
    this.#lastQuotaRefreshMs = Date.now();
    return await this.#trackQuotaPromise(
      this.#fetchAgyQuotaDetailed(options?.signal),
    );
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

  async runTurn(
    request: HarnessTurnRequest,
    onEvent: (event: HarnessStreamEvent) => void,
    onWorkerAttached?: (worker: HarnessWorkerHandle) => void,
    onTurnDispatched?: (
      worker: HarnessWorkerHandle,
      dispatchInfo?: HarnessTurnDispatchInfo,
    ) => void,
    onPromptSubmitted?: (worker: HarnessWorkerHandle) => void,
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

    if (this.#inflightTurnsBySession.has(request.sessionId)) {
      return {
        status: "failed",
        error: {
          code: "harness_error",
          message:
            "Previous ACP turn on this session is still settling; wait before dispatching a follow-up turn.",
        },
        nativeContextRecoverable: request.nativeSessionId !== undefined,
      };
    }

    let resolveSessionFlight!: () => void;
    const sessionFlightPromise = new Promise<void>((resolve) => {
      resolveSessionFlight = resolve;
    });
    this.#inflightTurnsBySession.set(request.sessionId, sessionFlightPromise);

    const exclusiveSessionId = request.sessionId;
    let acquired: { readonly worker: PooledWorker; readonly cacheHit: boolean };
    try {
      try {
        acquired = await this.#pool.acquireWorker({
          harness: this.harness,
          sessionId: request.sessionId,
          turnId: request.turnId,
          allowMultiplexIfSessionOwned: true,
          ...(this.#managedWorkerCallbacks?.onWorkerClosed !== undefined
            ? { onWorkerClosed: this.#managedWorkerCallbacks.onWorkerClosed }
            : {}),
          spawnWorker: async (workerId) => {
            const workerReg = this.#managedWorkerCallbacks?.onWorkerCreated?.({
              workerId,
              harness: this.harness,
              exclusiveSessionId,
            });
            const extraManagedEnv: Record<string, string> = {
              ...workerReg?.env,
              ...(request.managedCallerEnv !== undefined
                ? {
                    STAR_MANAGED_SESSION_ID: request.managedCallerEnv.sessionId,
                    STAR_MANAGED_CALLER_TOKEN:
                      request.managedCallerEnv.callerToken,
                  }
                : {}),
              ...(request.allowNestedDispatch === true
                ? { STAR_MANAGED_NESTED_DISPATCH: "1" }
                : {}),
            };
            const cliVersion = await this.#readVerifiedVersion(
              command,
              resolvePooledWorkerCwd(this.#daemonEnv, request.cwd),
            );
            const client = new JsonRpcStdioClient({
              command,
              args: this.buildSpawnArgs(),
              cwd: resolvePooledWorkerCwd(this.#daemonEnv, request.cwd),
              env: buildManagedHarnessEnv(this.#daemonEnv, extraManagedEnv),
            });
            try {
              const init = await this.#initializeClient(client, cliVersion);
              this.#initByClient.set(client, init);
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
      if (!this.#workerMeta.has(worker)) {
        const storedInit = this.#initByClient.get(worker.client);
        this.#workerMeta.set(worker, {
          init: storedInit ?? {
            protocolVersion: ACP_PROTOCOL_VERSION,
            ...(worker.harnessVersion !== undefined
              ? { harnessVersion: worker.harnessVersion }
              : {}),
            capabilities: {
              supportsResume: false,
              supportsClose: false,
              supportsLoadSession: false,
              supportsList: false,
              supportsFork: false,
            },
            raw: {},
          },
          sessions: new Map(),
          activeTurns: new Map(),
        });
      }

      const workerMeta = this.#getWorkerMeta(worker);
      const previousWorker = this.#latestWorkerBySession.get(request.sessionId);
      if (previousWorker !== undefined && previousWorker !== worker) {
        this.#workerMeta
          .get(previousWorker)
          ?.sessions.delete(request.sessionId);
        previousWorker.nativeSessionIds.delete(request.sessionId);
      }
      if (
        this.#latestWorkerIdBySession.get(request.sessionId) !== worker.workerId
      ) {
        workerMeta.sessions.delete(request.sessionId);
        worker.nativeSessionIds.delete(request.sessionId);
      }
      this.#latestWorkerIdBySession.set(request.sessionId, worker.workerId);
      this.#latestWorkerBySession.set(request.sessionId, worker);

      const workerHandle = StdioWorkerPool.toWorkerHandle(worker);

      const activeTurnState: ActiveAcpTurnState = {
        starTurnId: request.turnId,
        starSessionId: request.sessionId,
        promptDispatched: false,
        settled: false,
        interruptRequested: false,
        cancelSent: false,
        sendCancel: () => {
          if (
            activeTurnState.settled ||
            !activeTurnState.promptDispatched ||
            activeTurnState.cancelSent ||
            activeTurnState.nativeSessionId === undefined ||
            !worker.client.isAlive
          ) {
            return;
          }
          activeTurnState.cancelSent = true;
          worker.client.notify("session/cancel", {
            sessionId: activeTurnState.nativeSessionId,
          });
          if (request.tracingEnabled) {
            onEvent({
              kind: "trace",
              phase: "turn_interrupt_receipt",
              detail: activeTurnState.nativeSessionId,
            });
          }
        },
      };
      workerMeta.activeTurns.set(request.turnId, activeTurnState);
      onWorkerAttached?.(workerHandle);

      const harnessVersion = worker.harnessVersion;
      let resumeRejected = false;
      let sessionState = workerMeta.sessions.get(request.sessionId);
      if (sessionState !== undefined && sessionState.cwd !== request.cwd) {
        workerMeta.sessions.delete(request.sessionId);
        worker.nativeSessionIds.delete(request.sessionId);
        sessionState = undefined;
      }

      const assistantTexts: string[] = [];
      const toolStates = new Map<string, AcpToolCallState>();
      const emittedDivergences = new Set<string>();
      let hasStreamedTranscript = false;
      let allowTurnUpdates = false;
      let hasTranscriptGap = false;
      let latestContextUpdate: AcpContextWindowUpdate | undefined;
      let updatedConfigOptions: readonly AcpConfigOption[] | undefined;
      const configUpdatesBySession = new Map<
        string,
        readonly AcpConfigOption[]
      >();
      let wakeConfigWait: (() => void) | undefined;
      let currentTargetNativeSessionId: string | undefined =
        sessionState?.nativeSessionId ?? request.nativeSessionId;
      let dispatchReported = false;
      let dispatchUncertain = false;
      let unknownReason: TurnUnknownReason | undefined;
      let unknownDetail: string | undefined;
      let ackTimer: ReturnType<typeof setTimeout> | undefined;

      const clearAckTimer = () => {
        if (ackTimer !== undefined) {
          clearTimeout(ackTimer);
          ackTimer = undefined;
        }
      };

      const reportDispatched = () => {
        clearAckTimer();
        if (sessionState !== undefined) {
          sessionState.promptEverDispatched = true;
        }
        if (dispatchReported) {
          return;
        }
        dispatchReported = true;
        onTurnDispatched?.(workerHandle);
      };

      const markDispatchUncertain = (
        reason: TurnUnknownReason,
        detail: string,
      ) => {
        if (activeTurnState.settled) {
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

      const offNotif = worker.client.onNotification((notif) => {
        if (notif.method !== "session/update" || activeTurnState.settled) {
          return;
        }
        if (
          !isPlainRecord(notif.params) ||
          typeof notif.params.sessionId !== "string"
        ) {
          return;
        }
        if (
          currentTargetNativeSessionId !== undefined &&
          notif.params.sessionId !== currentTargetNativeSessionId
        ) {
          return;
        }
        const observedAt = new Date().toISOString();
        const mapped = mapAcpSessionUpdate(notif.params, {
          harnessVersion,
          observedAt,
          toolStates,
        });
        if (mapped.updatedConfigOptions !== undefined) {
          configUpdatesBySession.set(
            notif.params.sessionId,
            mapped.updatedConfigOptions,
          );
          if (currentTargetNativeSessionId !== undefined) {
            updatedConfigOptions = mapped.updatedConfigOptions;
            if (hasSelectableAcpModelOption(mapped.updatedConfigOptions)) {
              wakeConfigWait?.();
            }
          }
        }
        if (!allowTurnUpdates) {
          // Strictly ignore notifications arriving before `session/prompt` starts (e.g. resume replay).
          return;
        }
        reportDispatched();
        if (mapped.gapDetected === true) {
          hasTranscriptGap = true;
        }
        if (mapped.contextUpdate !== undefined) {
          latestContextUpdate = mapped.contextUpdate;
        }
        if (mapped.assistantTextDelta !== undefined) {
          assistantTexts.push(mapped.assistantTextDelta);
        }
        for (const ev of mapped.events) {
          hasStreamedTranscript = true;
          onEvent(ev);
        }
      });

      try {
        // 1. Establish or restore ACP session.
        if (sessionState === undefined) {
          if (request.nativeSessionId !== undefined) {
            const supportsResume = workerMeta.init.capabilities.supportsResume;
            const supportsLoadSession =
              workerMeta.init.capabilities.supportsLoadSession;
            // Automatically fall back to session/load when resume is absent (and vice versa)
            // because session/load replay updates are suppressed before session/prompt starts.
            const useLoadRestore =
              supportsLoadSession &&
              (this.#sessionRestoreMethod === "load" || !supportsResume);
            if (!useLoadRestore && !supportsResume) {
              return {
                status: "failed",
                observedTarget: {
                  ...(harnessVersion !== undefined ? { harnessVersion } : {}),
                  nativeSessionId: request.nativeSessionId,
                },
                error: {
                  code: "harness_error",
                  message: `Harness '${this.harness}' does not declare ACP session/resume or session/load capability required to restore session context.`,
                },
                nativeContextRecoverable: false,
              };
            }
            currentTargetNativeSessionId = request.nativeSessionId;
            const restoreMethod = useLoadRestore
              ? "session/load"
              : "session/resume";
            try {
              const rawResume = await worker.client.request(
                restoreMethod,
                {
                  sessionId: request.nativeSessionId,
                  cwd: request.cwd,
                  mcpServers: [],
                },
                this.#controlRpcTimeoutMs,
              );
              const resumed =
                acpSessionCreateOrLoadResultSchema.parse(rawResume);
              if (
                resumed.sessionId !== undefined &&
                resumed.sessionId !== request.nativeSessionId
              ) {
                return {
                  status: "failed",
                  observedTarget: {
                    ...(harnessVersion !== undefined ? { harnessVersion } : {}),
                    nativeSessionId: request.nativeSessionId,
                  },
                  error: {
                    code: "harness_error",
                    message: `ACP ${restoreMethod} returned unexpected session id '${resumed.sessionId}' instead of requested '${request.nativeSessionId}'.`,
                  },
                  nativeContextRecoverable: false,
                };
              }
              const cfg = resumed.configOptions ?? [];
              sessionState = {
                nativeSessionId: request.nativeSessionId,
                cwd: request.cwd,
                catalogConfigOptions: cfg,
                ...(hasSelectableAcpModelOption(cfg)
                  ? { configuredConfigOptions: cfg }
                  : {}),
                promptEverDispatched: true,
              };
            } catch (error) {
              const rpcCode =
                error instanceof JsonRpcProtocolError
                  ? error.rpcCode
                  : undefined;
              const message =
                error instanceof Error ? error.message : String(error);
              const kind = classifyAcpRpcAuthOrRecoverableError({
                rpcCode,
                message,
              });
              if (kind === "not_found" || rpcCode === -32601) {
                resumeRejected = true;
                return {
                  status: "failed",
                  observedTarget: {
                    ...(harnessVersion !== undefined ? { harnessVersion } : {}),
                    nativeSessionId: request.nativeSessionId,
                  },
                  error: {
                    code: kind === "not_found" ? "not_found" : "harness_error",
                    message,
                    ...(rpcCode !== undefined
                      ? { detail: `rpcCode=${String(rpcCode)}` }
                      : {}),
                  },
                  nativeContextRecoverable: false,
                };
              }
              throw error;
            }
          } else {
            const rawCreated = await worker.client.request(
              "session/new",
              {
                cwd: request.cwd,
                mcpServers: [],
              },
              this.#controlRpcTimeoutMs,
            );
            const created =
              acpSessionCreateOrLoadResultSchema.parse(rawCreated);
            if (created.sessionId === undefined) {
              throw new Error(
                `Harness '${this.harness}' did not return a sessionId from session/new.`,
              );
            }
            const cfg = created.configOptions ?? [];
            sessionState = {
              nativeSessionId: created.sessionId,
              cwd: request.cwd,
              catalogConfigOptions: cfg,
              ...(hasSelectableAcpModelOption(cfg)
                ? { configuredConfigOptions: cfg }
                : {}),
              promptEverDispatched: false,
            };
          }
          workerMeta.sessions.set(request.sessionId, sessionState);
          worker.nativeSessionIds.set(
            request.sessionId,
            sessionState.nativeSessionId,
          );
        }

        const turnNativeSessionId = sessionState.nativeSessionId;
        currentTargetNativeSessionId = turnNativeSessionId;
        activeTurnState.nativeSessionId = turnNativeSessionId;

        if (activeTurnState.interruptRequested) {
          return {
            status: "interrupted",
            observedTarget: {
              ...(harnessVersion !== undefined ? { harnessVersion } : {}),
              nativeSessionId: turnNativeSessionId,
            },
            error: {
              code: "interrupted",
              message: "Turn interrupted before prompt dispatch.",
            },
            nativeContextRecoverable: sessionState.promptEverDispatched,
          };
        }

        // 2. Apply and strictly validate model, permission mode, and optional effort.
        // Never let an incomplete configOptions snapshot shadow a selectable one.
        const bufferedConfig = configUpdatesBySession.get(turnNativeSessionId);
        let currentConfig =
          bufferedConfig !== undefined &&
          hasSelectableAcpModelOption(bufferedConfig)
            ? bufferedConfig
            : sessionState.configuredConfigOptions !== undefined &&
                hasSelectableAcpModelOption(
                  sessionState.configuredConfigOptions,
                )
              ? sessionState.configuredConfigOptions
              : hasSelectableAcpModelOption(sessionState.catalogConfigOptions)
                ? sessionState.catalogConfigOptions
                : (bufferedConfig ??
                  sessionState.configuredConfigOptions ??
                  sessionState.catalogConfigOptions);
        if (hasSelectableAcpModelOption(currentConfig)) {
          if (bufferedConfig === currentConfig) {
            sessionState.catalogConfigOptions = bufferedConfig;
          }
        } else {
          const offWaitExit = worker.client.onExit(() => {
            wakeConfigWait?.();
          });
          let waited: WaitForModelConfigResult;
          try {
            waited = await waitForSelectableModelConfig({
              timeoutMs: this.#controlRpcTimeoutMs,
              getLatest: () => configUpdatesBySession.get(turnNativeSessionId),
              isWorkerAlive: () => worker.client.isAlive,
              isInterrupted: () => activeTurnState.interruptRequested,
              setWake: (wake) => {
                wakeConfigWait = wake;
                activeTurnState.onWakeWait = wake;
              },
              clearWake: () => {
                wakeConfigWait = undefined;
                activeTurnState.onWakeWait = undefined;
              },
            });
          } finally {
            offWaitExit();
          }
          if (waited.status === "interrupted") {
            return {
              status: "interrupted",
              observedTarget: {
                ...(harnessVersion !== undefined ? { harnessVersion } : {}),
                nativeSessionId: turnNativeSessionId,
              },
              error: {
                code: "interrupted",
                message: "Turn interrupted before prompt dispatch.",
              },
              nativeContextRecoverable: sessionState.promptEverDispatched,
            };
          }
          if (waited.status !== "ready") {
            const message =
              waited.status === "worker_exited"
                ? `Managed ${this.#commandName} ACP worker exited before advertising selectable model configOptions.`
                : `Harness '${this.harness}' did not advertise selectable model configOptions via config_option_update within ${String(this.#controlRpcTimeoutMs)}ms.`;
            return {
              status: "failed",
              observedTarget: {
                ...(harnessVersion !== undefined ? { harnessVersion } : {}),
                nativeSessionId: turnNativeSessionId,
              },
              error: {
                code: "harness_error",
                message,
              },
              nativeContextRecoverable: sessionState.promptEverDispatched,
            };
          }
          currentConfig = waited.configOptions;
          sessionState.catalogConfigOptions = currentConfig;
        }
        const plan = resolveAcpConfigPlan({
          target: request.target,
          configOptions: currentConfig,
          desiredPermissionMode:
            this.#flavor === "mcode" ? "bypassPermissions" : undefined,
        });
        if (!plan.ok) {
          return {
            status: "failed",
            observedTarget: {
              ...(harnessVersion !== undefined ? { harnessVersion } : {}),
              nativeSessionId: turnNativeSessionId,
            },
            error: {
              code: "harness_error",
              message: plan.message,
            },
            nativeContextRecoverable: sessionState.promptEverDispatched,
          };
        }

        let latestSetConfig: readonly AcpConfigOption[] | undefined =
          plan.steps.length === 0 ? currentConfig : undefined;
        let activeConfigForEffort = currentConfig;

        for (const step of plan.steps) {
          const rawUpdated = await worker.client.request(
            "session/set_config_option",
            {
              sessionId: turnNativeSessionId,
              configId: step.configId,
              value: step.value,
            },
            this.#controlRpcTimeoutMs,
          );
          const parsed = acpSetConfigOptionResultSchema.parse(rawUpdated);
          latestSetConfig = parsed.configOptions;
          if (parsed.configOptions.length > 0) {
            activeConfigForEffort = parsed.configOptions;
            sessionState.catalogConfigOptions = parsed.configOptions;
          }
        }

        const effortStep = resolveAcpEffortStep({
          requestedEffort: request.target.effort,
          modelName: request.target.model,
          configOptions: activeConfigForEffort,
        });
        if (!effortStep.ok) {
          return {
            status: "failed",
            observedTarget: {
              ...(harnessVersion !== undefined ? { harnessVersion } : {}),
              nativeSessionId: turnNativeSessionId,
            },
            error: {
              code: "harness_error",
              message: effortStep.message,
            },
            nativeContextRecoverable: sessionState.promptEverDispatched,
          };
        }

        if (effortStep.step !== undefined) {
          const rawUpdated = await worker.client.request(
            "session/set_config_option",
            {
              sessionId: turnNativeSessionId,
              configId: effortStep.step.configId,
              value: effortStep.step.value,
            },
            this.#controlRpcTimeoutMs,
          );
          const parsed = acpSetConfigOptionResultSchema.parse(rawUpdated);
          latestSetConfig = parsed.configOptions;
          if (parsed.configOptions.length > 0) {
            sessionState.catalogConfigOptions = parsed.configOptions;
          }
        }

        sessionState.configuredConfigOptions = latestSetConfig;

        if (activeTurnState.interruptRequested) {
          return {
            status: "interrupted",
            observedTarget: {
              ...(harnessVersion !== undefined ? { harnessVersion } : {}),
              nativeSessionId: turnNativeSessionId,
            },
            error: {
              code: "interrupted",
              message: "Turn interrupted before prompt dispatch.",
            },
            nativeContextRecoverable: sessionState.promptEverDispatched,
          };
        }

        const preObserved = extractAcpObservedTarget({
          requestedTarget: request.target,
          catalogConfigOptions: sessionState.catalogConfigOptions,
          configuredConfigOptions: latestSetConfig,
          updatedConfigOptions,
          harnessVersion,
          nativeSessionId: turnNativeSessionId,
        });
        onEvent({
          kind: "observed_target",
          observedTarget: preObserved.observedTarget,
        });

        // 3. Dispatch `session/prompt` and settle via prompt response or worker crash.
        if (!worker.client.isAlive) {
          return {
            status: "failed",
            observedTarget: preObserved.observedTarget,
            error: {
              code: "harness_error",
              message: `Managed ${this.#commandName} ACP worker exited before session/prompt dispatch.`,
            },
            nativeContextRecoverable:
              request.nativeSessionId !== undefined ||
              sessionState.promptEverDispatched,
          };
        }
        allowTurnUpdates = true;
        updatedConfigOptions = undefined;
        activeTurnState.promptDispatched = true;

        const outcome = await new Promise<HarnessTurnOutcome>((resolve) => {
          let innerSettled = false;

          const closeDanglingTools = (
            status: "failed" | "interrupted",
            completeness: "partial_interrupted" | "unknown",
          ) => {
            const closedAt = new Date().toISOString();
            for (const toolState of toolStates.values()) {
              if (toolState.settled) {
                continue;
              }
              toolState.settled = true;
              onEvent({
                kind: "tool_call",
                ...(harnessVersion !== undefined ? { harnessVersion } : {}),
                toolCallId: toolState.toolCallId,
                ...(toolState.parentToolCallId !== undefined
                  ? { parentToolCallId: toolState.parentToolCallId }
                  : {}),
                nativeItemId: toolState.toolCallId,
                toolName: toolState.toolName,
                status,
                observedAt: closedAt,
                completeness,
                ...(toolState.outputText !== undefined
                  ? { outputText: toolState.outputText }
                  : {}),
              });
            }
          };

          const emitDivergenceAndFinalTarget = (
            promptResult: unknown,
          ): ObservedTarget => {
            const resolved = extractAcpObservedTarget({
              requestedTarget: request.target,
              catalogConfigOptions: sessionState!.catalogConfigOptions,
              configuredConfigOptions: latestSetConfig,
              updatedConfigOptions,
              promptResult,
              harnessVersion,
              nativeSessionId: turnNativeSessionId,
            });
            onEvent({
              kind: "observed_target",
              observedTarget: resolved.observedTarget,
            });
            if (resolved.diverged && resolved.summary !== undefined) {
              const divKey = `${resolved.observedTarget.model ?? ""}|${resolved.observedTarget.effort ?? ""}`;
              if (!emittedDivergences.has(divKey)) {
                emittedDivergences.add(divKey);
                hasStreamedTranscript = true;
                onEvent({
                  kind: "transcript_item",
                  ...(harnessVersion !== undefined ? { harnessVersion } : {}),
                  itemKind: "native_other",
                  role: "standalone",
                  observedAt: new Date().toISOString(),
                  nativeType: "acp.target_divergence",
                  contentText: JSON.stringify({
                    requestedTarget: request.target,
                    observedTarget: resolved.observedTarget,
                  }),
                  completeness: "complete",
                  summary: resolved.summary,
                  extraFields: {
                    targetDivergence: true,
                    requestedModel: request.target.model,
                    ...(request.target.effort !== undefined
                      ? { requestedEffort: request.target.effort }
                      : {}),
                    ...(resolved.observedTarget.model !== undefined
                      ? { observedModel: resolved.observedTarget.model }
                      : {}),
                    ...(resolved.observedTarget.effort !== undefined
                      ? { observedEffort: resolved.observedTarget.effort }
                      : {}),
                  },
                });
              }
            }
            return resolved.observedTarget;
          };

          let offProtocolError: () => void = () => {};
          let offExit: () => void = () => {};

          const settleOnce = (res: HarnessTurnOutcome) => {
            if (innerSettled) {
              return;
            }
            innerSettled = true;
            activeTurnState.settled = true;
            clearAckTimer();
            offProtocolError();
            offExit();
            resolve(res);
          };

          offProtocolError = worker.client.onProtocolError((protocolError) => {
            if (innerSettled) {
              return;
            }
            markDispatchUncertain(
              "adapter_stream_disconnected",
              protocolError.message,
            );
          });

          offExit = worker.client.onExit(() => {
            closeDanglingTools("failed", "unknown");
            const observed = extractAcpObservedTarget({
              requestedTarget: request.target,
              catalogConfigOptions: sessionState!.catalogConfigOptions,
              configuredConfigOptions: latestSetConfig,
              updatedConfigOptions,
              harnessVersion,
              nativeSessionId: turnNativeSessionId,
            }).observedTarget;
            const liveChildGroup =
              !this.#shuttingDown &&
              process.platform !== "win32" &&
              isProcessGroupAlive(worker.client.pgid);
            const message = liveChildGroup
              ? `Managed ${this.#commandName} ACP process exited unexpectedly while worker process group child processes remain active.`
              : `Managed ${this.#commandName} ACP process exited unexpectedly before settling turn.`;
            if (liveChildGroup) {
              markDispatchUncertain("adapter_stream_disconnected", message);
              void worker.client.terminate().then(() => {
                settleOnce({
                  status: "unknown",
                  unknownReason: unknownReason ?? "adapter_stream_disconnected",
                  unknownDetail: unknownDetail ?? message,
                  observedTarget: observed,
                  error: {
                    code: "process_crashed",
                    message,
                  },
                  nativeContextRecoverable:
                    request.nativeSessionId !== undefined,
                  hasTranscriptGap: true,
                });
              });
              return;
            }
            void worker.client.terminate().then(() => {
              settleOnce({
                status: "lost",
                observedTarget: observed,
                error: {
                  code: "process_crashed",
                  message,
                },
                nativeContextRecoverable: request.nativeSessionId !== undefined,
                hasTranscriptGap: true,
              });
            });
          });

          ackTimer = setTimeout(() => {
            ackTimer = undefined;
            if (
              innerSettled ||
              dispatchReported ||
              hasStreamedTranscript ||
              dispatchUncertain
            ) {
              return;
            }
            markDispatchUncertain(
              "dispatch_ack_timeout",
              `ACP session/prompt dispatch acknowledgement timed out after ${String(this.#dispatchAckTimeoutMs)}ms`,
            );
          }, this.#dispatchAckTimeoutMs);
          ackTimer.unref();

          const promptPromise = worker.client.request(
            "session/prompt",
            {
              sessionId: turnNativeSessionId,
              prompt: [{ type: "text", text: request.prompt }],
            },
            {
              timeoutMs: this.#promptTimeoutMs,
              keepPendingOnTimeout: true,
              onTimeout: (timeoutError) => {
                if (innerSettled || dispatchUncertain) {
                  return;
                }
                markDispatchUncertain(
                  dispatchReported
                    ? "adapter_stream_disconnected"
                    : "dispatch_ack_timeout",
                  timeoutError.message,
                );
              },
            },
          );
          onPromptSubmitted?.(workerHandle);
          if (activeTurnState.interruptRequested) {
            activeTurnState.sendCancel();
          }

          void promptPromise
            .then((rawResult) => {
              clearAckTimer();
              if (innerSettled) {
                return;
              }
              reportDispatched();
              const observed = emitDivergenceAndFinalTarget(rawResult);
              const resultRec = isPlainRecord(rawResult) ? rawResult : {};
              const stopReason = nonEmptyTrimmed(resultRec.stopReason);
              const usageInfo = resolveAcpPromptUsage({
                promptResult: rawResult,
                contextUpdate: latestContextUpdate,
              });
              if (usageInfo !== undefined) {
                onEvent({
                  kind: "usage",
                  ...(harnessVersion !== undefined ? { harnessVersion } : {}),
                  observedAt: new Date().toISOString(),
                  ...(observed.provider !== undefined
                    ? { provider: observed.provider }
                    : {}),
                  ...(observed.model !== undefined
                    ? { model: observed.model }
                    : {}),
                  tokens: usageInfo.tokens,
                  ...(usageInfo.usageIncomplete
                    ? { usageIncomplete: true }
                    : {}),
                  nativeUsage: usageInfo.nativeUsage,
                });
              }

              const resultText =
                assistantTexts.length > 0 ? assistantTexts.join("") : undefined;

              if (stopReason === "cancelled") {
                closeDanglingTools("interrupted", "partial_interrupted");
                settleOnce({
                  status: "interrupted",
                  observedTarget: observed,
                  ...(resultText !== undefined ? { resultText } : {}),
                  error: {
                    code: "interrupted",
                    message: "Turn interrupted.",
                  },
                  nativeContextRecoverable: true,
                });
                return;
              }

              closeDanglingTools("failed", "unknown");
              const resultMetaGap =
                isPlainRecord(resultRec._meta) &&
                resultRec._meta.transcriptGap === true;
              const effectiveGap = hasTranscriptGap || resultMetaGap;
              // Do not treat missing, error, or unrecognized stopReason values as completed.
              if (
                stopReason === undefined ||
                !KNOWN_ACP_COMPLETED_STOP_REASONS.has(stopReason)
              ) {
                const displayReason = stopReason ?? "<missing>";
                settleOnce({
                  status: "failed",
                  observedTarget: observed,
                  ...(resultText !== undefined ? { resultText } : {}),
                  ...(effectiveGap ? { hasTranscriptGap: true } : {}),
                  error: {
                    code: "harness_error",
                    message: `ACP session/prompt returned unrecognized or non-success stopReason '${displayReason}'.`,
                    ...(stopReason !== undefined
                      ? { detail: `stopReason=${stopReason}` }
                      : {}),
                  },
                  nativeContextRecoverable: true,
                });
                return;
              }
              settleOnce({
                status: "completed",
                observedTarget: observed,
                ...(resultText !== undefined ? { resultText } : {}),
                ...(effectiveGap ? { hasTranscriptGap: true } : {}),
                nativeContextRecoverable: true,
              });
            })
            .catch((error: unknown) => {
              clearAckTimer();
              if (innerSettled) {
                return;
              }
              const rpcCode =
                error instanceof JsonRpcProtocolError
                  ? error.rpcCode
                  : undefined;
              const message =
                error instanceof Error ? error.message : String(error);
              const errCode = classifyAcpRpcAuthOrRecoverableError({
                rpcCode,
                message,
              });
              const observed = emitDivergenceAndFinalTarget(undefined);
              this.#emitQuotaErrorSnapshot(errCode, message, onEvent);

              const wasCancelled =
                activeTurnState.interruptRequested &&
                (/cancel/iu.test(message) || rpcCode === -32800);
              if (wasCancelled) {
                closeDanglingTools("interrupted", "partial_interrupted");
                settleOnce({
                  status: "interrupted",
                  observedTarget: observed,
                  error: {
                    code: "interrupted",
                    message: "Turn interrupted.",
                  },
                  nativeContextRecoverable: true,
                  ...(hasStreamedTranscript ? { hasTranscriptGap: true } : {}),
                });
                return;
              }

              // Explicit JSON-RPC error from the prompt request confirms failure without orphan work.
              if (
                error instanceof JsonRpcProtocolError &&
                error.code === "RPC_ERROR"
              ) {
                closeDanglingTools("failed", "unknown");
                const mappedCode: TurnError["code"] =
                  errCode === "auth_failed"
                    ? "auth_failed"
                    : errCode === "rate_limited"
                      ? "rate_limited"
                      : errCode === "not_found"
                        ? "not_found"
                        : "harness_error";
                const promptRecoverable =
                  rpcCode !== -32002 &&
                  !(
                    mappedCode === "auth_failed" &&
                    request.nativeSessionId === undefined &&
                    !hasStreamedTranscript
                  );
                settleOnce({
                  status: "failed",
                  observedTarget: observed,
                  error: {
                    code: mappedCode,
                    message,
                    ...(rpcCode !== undefined
                      ? { detail: `rpcCode=${String(rpcCode)}` }
                      : {}),
                  },
                  nativeContextRecoverable: promptRecoverable,
                  ...(hasStreamedTranscript || hasTranscriptGap
                    ? { hasTranscriptGap: true }
                    : {}),
                });
                return;
              }

              // Proven not written to child stdin before exit/spawn failure -> settle as failed.
              if (
                error instanceof JsonRpcProtocolError &&
                error.requestWritten === false &&
                !hasStreamedTranscript &&
                !isProcessGroupAlive(worker.client.pgid)
              ) {
                closeDanglingTools("failed", "unknown");
                settleOnce({
                  status: "failed",
                  observedTarget: observed,
                  error: {
                    code: "harness_error",
                    message,
                  },
                  nativeContextRecoverable:
                    request.nativeSessionId !== undefined ||
                    sessionState!.promptEverDispatched,
                });
                return;
              }

              const isTimeout =
                error instanceof JsonRpcProtocolError &&
                error.code === "REQUEST_TIMEOUT";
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
                  message,
                );
                return;
              }

              // Worker exited after prompt write: let `offExit` evaluate -pgid liveness & settle.
            });
        });

        this.#maybeTriggerBackgroundQuotaRefresh();
        return outcome;
      } catch (error) {
        const rpcCode =
          error instanceof JsonRpcProtocolError ? error.rpcCode : undefined;
        const message = error instanceof Error ? error.message : String(error);
        const kind = classifyAcpRpcAuthOrRecoverableError({ rpcCode, message });
        this.#emitQuotaErrorSnapshot(kind, message, onEvent);
        return {
          status: "failed",
          observedTarget: {
            ...(harnessVersion !== undefined ? { harnessVersion } : {}),
            ...(currentTargetNativeSessionId !== undefined
              ? { nativeSessionId: currentTargetNativeSessionId }
              : {}),
          },
          error: {
            code: kind,
            message,
            ...(rpcCode !== undefined
              ? { detail: `rpcCode=${String(rpcCode)}` }
              : {}),
          },
          nativeContextRecoverable:
            !resumeRejected && (sessionState?.promptEverDispatched ?? false),
        };
      } finally {
        activeTurnState.settled = true;
        offNotif();
        workerMeta.activeTurns.delete(request.turnId);
        if (
          !worker.client.isAlive &&
          this.#latestWorkerBySession.get(request.sessionId) === worker
        ) {
          this.#latestWorkerBySession.delete(request.sessionId);
          this.#latestWorkerIdBySession.delete(request.sessionId);
        }
        this.#pool.finishTurn(worker, request.turnId);
      }
    } finally {
      this.#inflightTurnsBySession.delete(request.sessionId);
      resolveSessionFlight();
    }
  }

  async interruptTurn(turnId: string): Promise<void> {
    const worker = this.#pool.findWorkerForActiveTurn(turnId);
    if (worker === undefined) {
      return;
    }
    const state = this.#workerMeta.get(worker)?.activeTurns.get(turnId);
    if (state === undefined || state.settled) {
      return;
    }
    state.interruptRequested = true;
    state.onWakeWait?.();
    state.sendCancel();
  }

  async forceStopTurnWorker(turnId: string) {
    return await this.#pool.tryClaimAndTerminateForTurn(turnId);
  }

  async closeSession(sessionId: string): Promise<void> {
    const worker = this.#latestWorkerBySession.get(sessionId);
    this.#latestWorkerIdBySession.delete(sessionId);
    this.#latestWorkerBySession.delete(sessionId);
    if (worker !== undefined) {
      const meta = this.#workerMeta.get(worker);
      const cached = meta?.sessions.get(sessionId);
      meta?.sessions.delete(sessionId);
      if (
        cached !== undefined &&
        worker.client.isAlive &&
        meta?.init.capabilities.supportsClose
      ) {
        await worker.client
          .request(
            "session/close",
            { sessionId: cached.nativeSessionId },
            5_000,
          )
          .catch(() => undefined);
      }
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
    for (const pid of this.#activeQuotaChildPids) {
      targets.push({ pid });
    }
    return targets;
  }

  async shutdown(): Promise<void> {
    this.#shuttingDown = true;
    for (const controller of this.#activeQuotaAbortControllers) {
      controller.abort();
    }
    this.#latestWorkerIdBySession.clear();
    this.#latestWorkerBySession.clear();
    await Promise.all([
      this.#pool.shutdownHarness(this.harness),
      ...Array.from(this.#activeQuotaPromises, (p) => p.catch(() => undefined)),
    ]);
  }
}

export type AcpHarnessFactoryOptions = Omit<
  AcpAdapterOptions,
  "harness" | "commandName"
>;

export function createAgyAdapter(
  options: AcpHarnessFactoryOptions,
): AcpAdapter {
  return new AcpAdapter({
    ...options,
    harness: "agy",
    commandName: "agy",
  });
}

export function createMcodeAdapter(
  options: AcpHarnessFactoryOptions,
): AcpAdapter {
  return new AcpAdapter({
    ...options,
    harness: "mcode",
    commandName: "mcode",
  });
}
