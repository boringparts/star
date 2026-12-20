import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import type { ManagedWorkerProcess } from "@star/protocol";

import type {
  HarnessWorkerEvictionResult,
  HarnessWorkerHandle,
  HarnessWorkerPoolStats,
} from "./types.ts";

export type JsonRpcNotification = {
  readonly method: string;
  readonly params: unknown;
};

export type JsonRpcServerRequest = {
  readonly id: string | number;
  readonly method: string;
  readonly params: unknown;
};

export type JsonRpcSpawnOptions = {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
};

type PendingRequest = {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  requestWritten: boolean;
};

export type JsonRpcRequestOptions = {
  readonly timeoutMs?: number | undefined;
  readonly keepPendingOnTimeout?: boolean | undefined;
  readonly onTimeout?: ((error: JsonRpcProtocolError) => void) | undefined;
};

const maxStderrRingBytes = 65_536;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class JsonRpcProtocolError extends Error {
  readonly code:
    | "SPAWN_FAILED"
    | "PROTOCOL_ERROR"
    | "PROCESS_EXITED"
    | "RPC_ERROR"
    | "REQUEST_TIMEOUT";
  readonly rpcCode?: number;
  readonly requestWritten?: boolean | undefined;

  constructor(
    code:
      | "SPAWN_FAILED"
      | "PROTOCOL_ERROR"
      | "PROCESS_EXITED"
      | "RPC_ERROR"
      | "REQUEST_TIMEOUT",
    message: string,
    rpcCode?: number,
    requestWritten?: boolean,
  ) {
    super(message);
    this.name = "JsonRpcProtocolError";
    this.code = code;
    if (rpcCode !== undefined) {
      this.rpcCode = rpcCode;
    }
    if (requestWritten !== undefined) {
      this.requestWritten = requestWritten;
    }
  }
}

/**
 * Stdio NDJSON JSON-RPC 2.0 client that owns a child process in an isolated
 * process group, drains `stderr` continuously into a bounded ring buffer, and
 * enforces deterministic process-group teardown.
 */
export class JsonRpcStdioClient {
  readonly #child: ChildProcessByStdio<Writable, Readable, Readable>;
  readonly #pending = new Map<number, PendingRequest>();
  readonly #notificationListeners = new Set<
    (notification: JsonRpcNotification) => void
  >();
  #serverRequestHandler:
    | ((request: JsonRpcServerRequest) => unknown)
    | undefined;
  readonly #exitListeners = new Set<
    (info: {
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }) => void
  >();
  readonly #protocolErrorListeners = new Set<
    (error: JsonRpcProtocolError) => void
  >();
  readonly pgid: number | undefined;

  #nextId = 1;
  #stdoutBuffer = "";
  #stderrRing = "";
  #lineQueue: string[] = [];
  #drainPromise: Promise<void> | undefined;
  #closed = false;
  #exitDispatched = false;
  #leaderExitFallbackTimer: ReturnType<typeof setTimeout> | undefined;
  #spawnError: Error | undefined;
  #exitInfo:
    | { readonly code: number | null; readonly signal: NodeJS.Signals | null }
    | undefined;
  readonly #closePromise: Promise<void>;

  constructor(options: JsonRpcSpawnOptions) {
    this.#child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: { ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.pgid =
      process.platform !== "win32" && this.#child.pid !== undefined
        ? this.#child.pid
        : undefined;

    this.#child.stdin.on("error", () => {
      // Closed/broken stdin pipes are reported through child exit or request write callbacks.
    });

    this.#child.stderr.setEncoding("utf8");
    this.#child.stderr.on("data", (chunk: string) => {
      this.#stderrRing += chunk;
      if (this.#stderrRing.length > maxStderrRingBytes) {
        this.#stderrRing = this.#stderrRing.slice(-maxStderrRingBytes);
      }
    });

    this.#child.stdout.setEncoding("utf8");
    this.#child.stdout.on("data", (chunk: string) => {
      this.#handleStdoutChunk(chunk);
    });

    const finalizeExit = (
      code: number | null,
      signal: NodeJS.Signals | null,
      resolveClose: () => void,
    ) => {
      if (this.#leaderExitFallbackTimer !== undefined) {
        clearTimeout(this.#leaderExitFallbackTimer);
        this.#leaderExitFallbackTimer = undefined;
      }
      if (this.#exitDispatched) {
        resolveClose();
        return;
      }
      this.#exitDispatched = true;
      this.#closed = true;
      this.#exitInfo = { code, signal };
      this.#rejectAllPending(
        new JsonRpcProtocolError(
          "PROCESS_EXITED",
          `Child process exited (code=${String(code)}, signal=${String(signal)})${this.#stderrRing ? `: ${this.#stderrRing.trim()}` : ""}`,
        ),
      );
      for (const listener of this.#exitListeners) {
        try {
          listener({ code, signal });
        } catch {
          // Ignore listener errors during process exit teardown.
        }
      }
      resolveClose();
    };

    this.#closePromise = new Promise((resolve) => {
      this.#child.once("error", (error) => {
        if (this.#leaderExitFallbackTimer !== undefined) {
          clearTimeout(this.#leaderExitFallbackTimer);
          this.#leaderExitFallbackTimer = undefined;
        }
        this.#spawnError = error;
        this.#closed = true;
        this.#exitDispatched = true;
        this.#rejectAllPending(
          new JsonRpcProtocolError(
            "SPAWN_FAILED",
            `Failed to spawn child process: ${error.message}`,
            undefined,
            false,
          ),
        );
        void (this.#drainPromise ?? Promise.resolve())
          .catch(() => {})
          .then(() => {
            resolve();
          });
      });

      this.#child.once("exit", (code, signal) => {
        // Wait briefly for `close` so buffered stdout drains before rejecting pending calls;
        // if an orphan descendant keeps stdout/stderr open, surface exit after 200ms.
        if (!this.#closed && this.#leaderExitFallbackTimer === undefined) {
          this.#leaderExitFallbackTimer = setTimeout(() => {
            this.#leaderExitFallbackTimer = undefined;
            void (async () => {
              if (this.#drainPromise !== undefined) {
                await this.#drainPromise.catch(() => {});
              }
              finalizeExit(code, signal, resolve);
            })();
          }, 200);
          this.#leaderExitFallbackTimer.unref();
        }
      });

      this.#child.once("close", (code, signal) => {
        if (this.#leaderExitFallbackTimer !== undefined) {
          clearTimeout(this.#leaderExitFallbackTimer);
          this.#leaderExitFallbackTimer = undefined;
        }
        void (async () => {
          if (this.#drainPromise !== undefined) {
            await this.#drainPromise.catch(() => {});
          }
          finalizeExit(code, signal, resolve);
        })();
      });
    });
  }

  get pid(): number | undefined {
    return this.#child.pid;
  }

  get isAlive(): boolean {
    return (
      !this.#closed &&
      this.#spawnError === undefined &&
      this.#child.exitCode === null &&
      this.#child.signalCode === null
    );
  }

  get stderrTail(): string {
    return this.#stderrRing;
  }

  get exitInfo():
    | { readonly code: number | null; readonly signal: NodeJS.Signals | null }
    | undefined {
    return this.#exitInfo;
  }

  onNotification(
    listener: (notification: JsonRpcNotification) => void,
  ): () => void {
    this.#notificationListeners.add(listener);
    return () => {
      this.#notificationListeners.delete(listener);
    };
  }

  onServerRequest(
    handler: (request: JsonRpcServerRequest) => unknown,
  ): () => void {
    this.#serverRequestHandler = handler;
    return () => {
      if (this.#serverRequestHandler === handler) {
        this.#serverRequestHandler = undefined;
      }
    };
  }

  onExit(
    listener: (info: {
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }) => void,
  ): () => void {
    if (this.#exitInfo !== undefined) {
      listener(this.#exitInfo);
      return () => {};
    }
    this.#exitListeners.add(listener);
    return () => {
      this.#exitListeners.delete(listener);
    };
  }

  onProtocolError(listener: (error: JsonRpcProtocolError) => void): () => void {
    this.#protocolErrorListeners.add(listener);
    return () => {
      this.#protocolErrorListeners.delete(listener);
    };
  }

  async request(
    method: string,
    params: unknown,
    timeoutOrOptions: number | JsonRpcRequestOptions = 15_000,
  ): Promise<unknown> {
    const options =
      typeof timeoutOrOptions === "number"
        ? { timeoutMs: timeoutOrOptions }
        : timeoutOrOptions;
    const timeoutMs = options.timeoutMs ?? 15_000;
    const keepPendingOnTimeout = options.keepPendingOnTimeout === true;

    if (this.#spawnError !== undefined) {
      throw new JsonRpcProtocolError(
        "SPAWN_FAILED",
        this.#spawnError.message,
        undefined,
        false,
      );
    }
    if (
      this.#closed ||
      this.#child.exitCode !== null ||
      this.#child.signalCode !== null ||
      this.#child.stdin.destroyed ||
      this.#child.stdin.writableEnded ||
      !this.#child.stdin.writable
    ) {
      throw new JsonRpcProtocolError(
        "PROCESS_EXITED",
        "Cannot send JSON-RPC request to exited process.",
        undefined,
        false,
      );
    }

    const id = this.#nextId;
    this.#nextId += 1;
    const envelope =
      params === undefined
        ? { jsonrpc: "2.0", id, method }
        : { jsonrpc: "2.0", id, method, params };
    const payload = `${JSON.stringify(envelope)}\n`;

    return await new Promise<unknown>((resolve, reject) => {
      const rejectWriteFailure = (
        message: string,
        requestWritten: boolean,
      ): void => {
        const pending = this.#pending.get(id);
        if (pending !== undefined) {
          if (pending.timer !== undefined) {
            clearTimeout(pending.timer);
          }
          this.#pending.delete(id);
          pending.reject(
            new JsonRpcProtocolError(
              "PROCESS_EXITED",
              message,
              undefined,
              requestWritten,
            ),
          );
        }
      };

      const timer = setTimeout(() => {
        const pending = this.#pending.get(id);
        if (pending === undefined) {
          return;
        }
        pending.timer = undefined;
        const timeoutError = new JsonRpcProtocolError(
          "REQUEST_TIMEOUT",
          `JSON-RPC request ${method} timed out after ${String(timeoutMs)}ms`,
          undefined,
          pending.requestWritten,
        );
        if (keepPendingOnTimeout) {
          options.onTimeout?.(timeoutError);
          return;
        }
        this.#pending.delete(id);
        reject(timeoutError);
      }, timeoutMs);

      const pendingEntry: PendingRequest = {
        resolve,
        reject,
        timer,
        requestWritten: true,
      };
      this.#pending.set(id, pendingEntry);

      try {
        this.#child.stdin.write(payload, (error) => {
          if (error !== undefined && error !== null) {
            rejectWriteFailure(error.message, true);
          }
        });
      } catch (error) {
        rejectWriteFailure(
          error instanceof Error ? error.message : String(error),
          true,
        );
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.#closed || this.#spawnError !== undefined) {
      return;
    }
    const envelope =
      params === undefined
        ? { jsonrpc: "2.0", method }
        : { jsonrpc: "2.0", method, params };
    const payload = `${JSON.stringify(envelope)}\n`;
    try {
      this.#child.stdin.write(payload);
    } catch {
      // Ignore broken-pipe writes; exit handler settles active calls.
    }
  }

  #writeServerReply(
    id: string | number,
    reply:
      | { readonly ok: true; readonly result: unknown }
      | { readonly ok: false; readonly code: number; readonly message: string },
  ): void {
    if (this.#closed || this.#spawnError !== undefined) {
      return;
    }
    const body = reply.ok
      ? { jsonrpc: "2.0", id, result: reply.result ?? null }
      : {
          jsonrpc: "2.0",
          id,
          error: { code: reply.code, message: reply.message },
        };
    try {
      this.#child.stdin.write(`${JSON.stringify(body)}\n`);
    } catch {
      // Ignore broken-pipe writes on terminating children.
    }
  }

  async terminate(): Promise<void> {
    if (this.#closed) {
      await this.#closePromise;
      return;
    }

    try {
      this.#child.stdin.end();
    } catch {
      // Ignore write-end close failures on already terminating child.
    }

    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const graceDone = await Promise.race([
      this.#closePromise.then(() => true),
      new Promise<boolean>((resolve) => {
        graceTimer = setTimeout(() => resolve(false), 300);
      }),
    ]);
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer);
    }
    if (graceDone) {
      return;
    }

    this.#signalProcessGroup("SIGTERM");
    let termTimer: ReturnType<typeof setTimeout> | undefined;
    const termDone = await Promise.race([
      this.#closePromise.then(() => true),
      new Promise<boolean>((resolve) => {
        termTimer = setTimeout(() => resolve(false), 1500);
      }),
    ]);
    if (termTimer !== undefined) {
      clearTimeout(termTimer);
    }
    if (termDone) {
      return;
    }

    this.#signalProcessGroup("SIGKILL");
    await this.#closePromise;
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
      this.#child.kill(signal);
    } catch {
      // Ignore already exited child.
    }
  }

  #handleStdoutChunk(chunk: string): void {
    this.#stdoutBuffer += chunk;
    while (true) {
      const idx = this.#stdoutBuffer.indexOf("\n");
      if (idx === -1) {
        break;
      }
      const line = this.#stdoutBuffer.slice(0, idx).trim();
      this.#stdoutBuffer = this.#stdoutBuffer.slice(idx + 1);
      if (line.length > 0) {
        this.#lineQueue.push(line);
      }
    }
    if (this.#lineQueue.length > 0 && this.#drainPromise === undefined) {
      this.#drainPromise = this.#drainLineQueue().finally(() => {
        this.#drainPromise = undefined;
      });
    }
  }

  async #drainLineQueue(): Promise<void> {
    while (this.#lineQueue.length > 0) {
      const line = this.#lineQueue.shift()!;
      let resolvedPending = false;
      try {
        resolvedPending = this.#dispatchStdoutLine(line);
      } catch {
        // Isolate listener/parse exceptions so remaining lines and close teardown never deadlock.
      }
      // Let awaiters on an RPC response run before any subsequent notification
      // coalesced into the same OS pipe read.
      if (resolvedPending && this.#lineQueue.length > 0) {
        await Promise.resolve();
      }
    }
  }

  #dispatchStdoutLine(line: string): boolean {
    let message: unknown;
    try {
      message = JSON.parse(line) as unknown;
    } catch {
      const protocolError = new JsonRpcProtocolError(
        "PROTOCOL_ERROR",
        `Invalid JSON-RPC line from child stdout: ${line.slice(0, 120)}`,
      );
      this.#rejectAllPending(protocolError);
      for (const listener of this.#protocolErrorListeners) {
        try {
          listener(protocolError);
        } catch {
          // Isolate protocol error listener failures.
        }
      }
      return false;
    }

    if (!isObjectRecord(message)) {
      return false;
    }
    if (
      typeof message.method === "string" &&
      (typeof message.id === "number" || typeof message.id === "string")
    ) {
      const requestId = message.id;
      const handler = this.#serverRequestHandler;
      if (handler === undefined) {
        this.#writeServerReply(requestId, {
          ok: false,
          code: -32601,
          message: `Unsupported server request '${message.method}' in headless client.`,
        });
      } else {
        void Promise.resolve(
          handler({
            id: requestId,
            method: message.method,
            params: message.params,
          }),
        ).then(
          (result) => {
            this.#writeServerReply(requestId, { ok: true, result });
          },
          (error: unknown) => {
            this.#writeServerReply(requestId, {
              ok: false,
              code: -32000,
              message: error instanceof Error ? error.message : String(error),
            });
          },
        );
      }
      return false;
    }
    if (typeof message.id === "number") {
      const pending = this.#pending.get(message.id);
      if (pending === undefined) {
        return false;
      }
      if (pending.timer !== undefined) {
        clearTimeout(pending.timer);
      }
      this.#pending.delete(message.id);

      if (isObjectRecord(message.error)) {
        const msg =
          typeof message.error.message === "string"
            ? message.error.message
            : "JSON-RPC error response";
        const codeNum =
          typeof message.error.code === "number"
            ? message.error.code
            : undefined;
        pending.reject(
          new JsonRpcProtocolError(
            "RPC_ERROR",
            msg,
            codeNum,
            pending.requestWritten,
          ),
        );
      } else {
        pending.resolve(message.result);
      }
      return true;
    }
    if (typeof message.method === "string") {
      for (const listener of this.#notificationListeners) {
        try {
          listener({ method: message.method, params: message.params });
        } catch {
          // Isolate notification handler errors per listener.
        }
      }
    }
    return false;
  }

  #rejectAllPending(error: Error): void {
    for (const [id, pending] of this.#pending) {
      if (pending.timer !== undefined) {
        clearTimeout(pending.timer);
      }
      this.#pending.delete(id);
      const contextualError =
        error instanceof JsonRpcProtocolError &&
        error.requestWritten === undefined
          ? new JsonRpcProtocolError(
              error.code,
              error.message,
              error.rpcCode,
              pending.requestWritten,
            )
          : error;
      pending.reject(contextualError);
    }
  }
}

export type ForceStopPoolWorkerResult =
  | { readonly kind: "not_found" }
  | {
      readonly kind: "shared_refused";
      readonly blockingTurnIds: readonly string[];
    }
  | { readonly kind: "stopped"; readonly confirmed: boolean };

function isSignalTargetAlive(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { readonly code?: unknown }).code
        : undefined;
    return code !== "ESRCH";
  }
}

export type PooledWorker = {
  readonly workerId: string;
  readonly harness: string;
  readonly harnessVersion?: string;
  readonly exclusiveSessionId?: string | undefined;
  readonly onWorkerClosed?: ((workerId: string) => void) | undefined;
  readonly client: JsonRpcStdioClient;
  readonly openSessionIds: Set<string>;
  readonly nativeSessionIds: Map<string, string>;
  readonly activeTurnIds: Set<string>;
  draining: boolean;
  closedNotified: boolean;
  idleSince: string | undefined;
};

/**
 * Manages resident stdio worker processes per harness inside the adapter layer,
 * tracking hits, misses, evictions, and clean teardown when sessions close.
 */
export class StdioWorkerPool {
  readonly #workers: PooledWorker[] = [];
  readonly #latestWorkerIdBySession = new Map<string, string>();
  readonly #hitsByHarness = new Map<string, number>();
  readonly #missesByHarness = new Map<string, number>();
  readonly #evictionsByHarness = new Map<string, number>();
  readonly #inflightSpawns = new Set<Promise<PooledWorker>>();
  readonly #inflightConcurrentSpawns = new Map<string, Promise<PooledWorker>>();
  #shuttingDown = false;
  #hits = 0;
  #misses = 0;
  #evictions = 0;
  #workerSeq = 0;

  #invalidateOtherWorkersForSession(
    sessionId: string,
    activeWorker: PooledWorker,
  ): void {
    for (const other of this.#workers) {
      if (other === activeWorker) {
        continue;
      }
      other.nativeSessionIds.delete(sessionId);
      other.openSessionIds.delete(sessionId);
    }
  }

  #notifyWorkerClosed(worker: PooledWorker): void {
    if (!worker.closedNotified) {
      worker.closedNotified = true;
      worker.onWorkerClosed?.(worker.workerId);
    }
  }

  #clearLatestWorkerReferences(workerId: string): void {
    for (const [sessionId, mappedWorkerId] of this.#latestWorkerIdBySession) {
      if (mappedWorkerId === workerId) {
        this.#latestWorkerIdBySession.delete(sessionId);
      }
    }
  }

  static toWorkerHandle(worker: PooledWorker): HarnessWorkerHandle {
    return {
      workerId: worker.workerId,
      harness: worker.harness,
      ...(worker.harnessVersion !== undefined
        ? { harnessVersion: worker.harnessVersion }
        : {}),
      ...(worker.client.pid !== undefined ? { pid: worker.client.pid } : {}),
      ...(worker.client.pgid !== undefined ? { pgid: worker.client.pgid } : {}),
    };
  }

  get stats(): HarnessWorkerPoolStats {
    const managedProcesses: ManagedWorkerProcess[] = [];
    for (const worker of this.#workers) {
      if (
        worker.draining ||
        !worker.client.isAlive ||
        worker.client.pid === undefined
      ) {
        continue;
      }
      managedProcesses.push({
        pid: worker.client.pid,
        harness: worker.harness,
        activeSessions: worker.openSessionIds.size,
        ...(worker.idleSince !== undefined && worker.activeTurnIds.size === 0
          ? { idleSince: worker.idleSince }
          : {}),
      });
    }
    return {
      hits: this.#hits,
      misses: this.#misses,
      evictions: this.#evictions,
      managedProcesses,
    };
  }

  statsForHarness(harness: string): HarnessWorkerPoolStats {
    const managedProcesses = this.stats.managedProcesses.filter(
      (proc) => proc.harness === harness,
    );
    return {
      hits: this.#hitsByHarness.get(harness) ?? 0,
      misses: this.#missesByHarness.get(harness) ?? 0,
      evictions: this.#evictionsByHarness.get(harness) ?? 0,
      managedProcesses,
    };
  }

  managedProcessTargetsForHarness(
    harness: string,
  ): readonly { readonly pid: number; readonly pgid?: number }[] {
    const targets: { readonly pid: number; readonly pgid?: number }[] = [];
    for (const worker of this.#workers) {
      if (
        worker.harness !== harness ||
        !worker.client.isAlive ||
        worker.client.pid === undefined
      ) {
        continue;
      }
      targets.push({
        pid: worker.client.pid,
        ...(worker.client.pgid !== undefined
          ? { pgid: worker.client.pgid }
          : {}),
      });
    }
    return targets;
  }

  async acquireWorker(options: {
    readonly harness: string;
    readonly sessionId: string;
    readonly turnId: string;
    readonly exclusiveSessionId?: string | undefined;
    readonly allowMultiplexIfSessionOwned?: boolean | undefined;
    readonly allowConcurrentSessions?: boolean | undefined;
    readonly onWorkerClosed?: ((workerId: string) => void) | undefined;
    readonly spawnWorker: (workerId: string) => Promise<{
      readonly client: JsonRpcStdioClient;
      readonly harnessVersion?: string;
    }>;
  }): Promise<{ readonly worker: PooledWorker; readonly cacheHit: boolean }> {
    if (this.#shuttingDown) {
      throw new Error("Worker pool is shutting down.");
    }

    const exclusiveSessionId = options.exclusiveSessionId;
    const shareConcurrent =
      options.allowConcurrentSessions === true &&
      exclusiveSessionId === undefined;

    const findReusableWorker = (): PooledWorker | undefined => {
      const preferredWorkerId = this.#latestWorkerIdBySession.get(
        options.sessionId,
      );
      const preferred =
        preferredWorkerId !== undefined
          ? this.#workers.find(
              (candidate) =>
                candidate.workerId === preferredWorkerId &&
                candidate.harness === options.harness &&
                candidate.exclusiveSessionId === exclusiveSessionId &&
                !candidate.draining &&
                candidate.client.isAlive &&
                (candidate.activeTurnIds.size === 0 ||
                  shareConcurrent ||
                  (options.allowMultiplexIfSessionOwned === true &&
                    candidate.nativeSessionIds.has(options.sessionId))),
            )
          : undefined;
      return (
        preferred ??
        this.#workers.find(
          (candidate) =>
            candidate.harness === options.harness &&
            candidate.exclusiveSessionId === exclusiveSessionId &&
            !candidate.draining &&
            candidate.client.isAlive &&
            (candidate.activeTurnIds.size === 0 || shareConcurrent),
        )
      );
    };

    const attachReuse = (
      existing: PooledWorker,
    ): { readonly worker: PooledWorker; readonly cacheHit: boolean } => {
      this.#hits += 1;
      this.#hitsByHarness.set(
        options.harness,
        (this.#hitsByHarness.get(options.harness) ?? 0) + 1,
      );
      existing.activeTurnIds.add(options.turnId);
      existing.idleSince = undefined;
      existing.openSessionIds.add(options.sessionId);
      this.#latestWorkerIdBySession.set(options.sessionId, existing.workerId);
      this.#invalidateOtherWorkersForSession(options.sessionId, existing);
      return { worker: existing, cacheHit: true };
    };

    const existing = findReusableWorker();
    if (existing !== undefined) {
      return attachReuse(existing);
    }

    if (shareConcurrent) {
      const inflight = this.#inflightConcurrentSpawns.get(options.harness);
      if (inflight !== undefined) {
        try {
          const spawned = await inflight;
          if (
            !this.#shuttingDown &&
            !spawned.draining &&
            spawned.client.isAlive &&
            spawned.exclusiveSessionId === undefined
          ) {
            return attachReuse(spawned);
          }
        } catch {
          // Concurrent spawn failed; fall through to re-check or attempt a fresh spawn.
        }
        const retryExisting = findReusableWorker();
        if (retryExisting !== undefined) {
          return attachReuse(retryExisting);
        }
      }
    }

    this.#misses += 1;
    this.#missesByHarness.set(
      options.harness,
      (this.#missesByHarness.get(options.harness) ?? 0) + 1,
    );
    this.#workerSeq += 1;
    const workerId = `wrk_${String(this.#workerSeq)}`;
    // Register the whole spawn+attach promise so shutdownAll awaits in-flight spawns and terminates any late child before returning.
    const spawnTask = (async (): Promise<PooledWorker> => {
      let spawned: {
        readonly client: JsonRpcStdioClient;
        readonly harnessVersion?: string;
      };
      try {
        spawned = await options.spawnWorker(workerId);
      } catch (error) {
        options.onWorkerClosed?.(workerId);
        throw error;
      }
      if (this.#shuttingDown) {
        await spawned.client.terminate();
        options.onWorkerClosed?.(workerId);
        throw new Error("Worker pool is shutting down.");
      }

      const worker: PooledWorker = {
        workerId,
        harness: options.harness,
        ...(spawned.harnessVersion !== undefined
          ? { harnessVersion: spawned.harnessVersion }
          : {}),
        ...(exclusiveSessionId !== undefined ? { exclusiveSessionId } : {}),
        ...(options.onWorkerClosed !== undefined
          ? { onWorkerClosed: options.onWorkerClosed }
          : {}),
        client: spawned.client,
        openSessionIds: new Set([options.sessionId]),
        nativeSessionIds: new Map(),
        activeTurnIds: new Set([options.turnId]),
        draining: false,
        closedNotified: false,
        idleSince: undefined,
      };
      this.#workers.push(worker);
      this.#latestWorkerIdBySession.set(options.sessionId, worker.workerId);
      this.#invalidateOtherWorkersForSession(options.sessionId, worker);

      spawned.client.onExit(() => {
        this.#clearLatestWorkerReferences(worker.workerId);
        this.#notifyWorkerClosed(worker);
        const idx = this.#workers.indexOf(worker);
        if (idx !== -1 && worker.activeTurnIds.size === 0) {
          this.#workers.splice(idx, 1);
        }
      });

      return worker;
    })();
    this.#inflightSpawns.add(spawnTask);
    if (shareConcurrent) {
      this.#inflightConcurrentSpawns.set(options.harness, spawnTask);
    }
    try {
      const worker = await spawnTask;
      return { worker, cacheHit: false };
    } finally {
      this.#inflightSpawns.delete(spawnTask);
      if (
        shareConcurrent &&
        this.#inflightConcurrentSpawns.get(options.harness) === spawnTask
      ) {
        this.#inflightConcurrentSpawns.delete(options.harness);
      }
    }
  }

  finishTurn(worker: PooledWorker, turnId: string): void {
    worker.activeTurnIds.delete(turnId);
    if (worker.activeTurnIds.size === 0) {
      worker.idleSince = new Date().toISOString();
    }
    if (!worker.client.isAlive) {
      this.#clearLatestWorkerReferences(worker.workerId);
      const idx = this.#workers.indexOf(worker);
      if (idx !== -1) {
        this.#workers.splice(idx, 1);
      }
    }
  }

  findWorkerForActiveTurn(turnId: string): PooledWorker | undefined {
    return this.#workers.find(
      (worker) =>
        worker.activeTurnIds.has(turnId) &&
        !worker.draining &&
        worker.client.isAlive,
    );
  }

  /**
   * Atomically checks that `turnId` owns its pooled worker exclusively (no other
   * active turns share it), removes the worker from the borrowable pool before
   * yielding, and waits for confirmed process/process-group exit.
   */
  async tryClaimAndTerminateForTurn(
    turnId: string,
  ): Promise<ForceStopPoolWorkerResult> {
    const worker = this.#workers.find((entry) =>
      entry.activeTurnIds.has(turnId),
    );
    if (worker === undefined) {
      return { kind: "not_found" };
    }
    const blockingTurnIds = [...worker.activeTurnIds].filter(
      (id) => id !== turnId,
    );
    if (blockingTurnIds.length > 0) {
      return { kind: "shared_refused", blockingTurnIds };
    }

    worker.draining = true;
    this.#clearLatestWorkerReferences(worker.workerId);
    const idx = this.#workers.indexOf(worker);
    if (idx !== -1) {
      this.#workers.splice(idx, 1);
    }

    const pid = worker.client.pid;
    const pgid = worker.client.pgid;
    await worker.client.terminate();
    this.#notifyWorkerClosed(worker);

    const deadline = Date.now() + 400;
    if (process.platform !== "win32" && pgid !== undefined && pgid > 0) {
      while (Date.now() < deadline && isSignalTargetAlive(-pgid)) {
        try {
          process.kill(-pgid, "SIGKILL");
        } catch {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }

    const pidDead = pid === undefined || pid <= 0 || !isSignalTargetAlive(pid);
    const pgidDead =
      process.platform === "win32" ||
      pgid === undefined ||
      pgid <= 0 ||
      !isSignalTargetAlive(-pgid);
    return {
      kind: "stopped",
      confirmed: !worker.client.isAlive && pidDead && pgidDead,
    };
  }

  async releaseSession(sessionId: string, harness?: string): Promise<void> {
    if (harness === undefined) {
      this.#latestWorkerIdBySession.delete(sessionId);
    } else {
      const preferredId = this.#latestWorkerIdBySession.get(sessionId);
      const preferredWorker = this.#workers.find(
        (worker) => worker.workerId === preferredId,
      );
      if (preferredWorker?.harness === harness) {
        this.#latestWorkerIdBySession.delete(sessionId);
      }
    }
    const toTerminate: PooledWorker[] = [];
    for (const worker of this.#workers) {
      if (harness !== undefined && worker.harness !== harness) {
        continue;
      }
      if (worker.openSessionIds.delete(sessionId)) {
        worker.nativeSessionIds.delete(sessionId);
        if (
          !worker.draining &&
          worker.openSessionIds.size === 0 &&
          worker.activeTurnIds.size === 0
        ) {
          worker.draining = true;
          this.#clearLatestWorkerReferences(worker.workerId);
          toTerminate.push(worker);
        }
      }
    }

    for (const worker of toTerminate) {
      const idx = this.#workers.indexOf(worker);
      if (idx !== -1) {
        this.#workers.splice(idx, 1);
      }
    }
    for (const worker of toTerminate) {
      await worker.client.terminate();
      this.#notifyWorkerClosed(worker);
    }
  }

  #isWorkerEvictionEligible(
    worker: PooledWorker,
    harness: string | undefined,
    maxIdleMs: number | undefined,
    now: number,
  ): boolean {
    if (worker.draining) {
      return false;
    }
    if (harness !== undefined && worker.harness !== harness) {
      return false;
    }
    if (worker.activeTurnIds.size > 0) {
      return false;
    }
    if (worker.openSessionIds.size === 0) {
      if (maxIdleMs === undefined) {
        return true;
      }
      const idleSinceMs =
        worker.idleSince !== undefined ? Date.parse(worker.idleSince) : now;
      return Number.isNaN(idleSinceMs) || now - idleSinceMs >= maxIdleMs;
    }
    if (maxIdleMs === undefined || worker.idleSince === undefined) {
      return false;
    }
    const idleSinceMs = Date.parse(worker.idleSince);
    return !Number.isNaN(idleSinceMs) && now - idleSinceMs >= maxIdleMs;
  }

  async evictIdleWorkers(options?: {
    readonly harness?: string | undefined;
    readonly maxIdleMs?: number | undefined;
  }): Promise<HarnessWorkerEvictionResult> {
    const harness = options?.harness;
    const maxIdleMs = options?.maxIdleMs;
    const evictedPids: number[] = [];
    let evictedCount = 0;
    const candidates = [...this.#workers];
    for (const worker of candidates) {
      // Re-verify zero occupancy and idle threshold after each await so workers reused mid-GC are never killed.
      if (!this.#workers.includes(worker)) {
        continue;
      }
      if (
        !this.#isWorkerEvictionEligible(worker, harness, maxIdleMs, Date.now())
      ) {
        continue;
      }
      worker.draining = true;
      const pid = worker.client.pid;
      if (pid !== undefined) {
        evictedPids.push(pid);
      }
      this.#clearLatestWorkerReferences(worker.workerId);
      const idx = this.#workers.indexOf(worker);
      if (idx !== -1) {
        this.#workers.splice(idx, 1);
      }
      this.#evictions += 1;
      this.#evictionsByHarness.set(
        worker.harness,
        (this.#evictionsByHarness.get(worker.harness) ?? 0) + 1,
      );
      evictedCount += 1;
      await worker.client.terminate();
      this.#notifyWorkerClosed(worker);
    }
    return {
      evictedCount,
      evictedPids,
    };
  }

  async shutdownHarness(harness: string): Promise<void> {
    const remaining: PooledWorker[] = [];
    const target: PooledWorker[] = [];
    for (const worker of this.#workers) {
      if (worker.harness === harness) {
        worker.draining = true;
        this.#clearLatestWorkerReferences(worker.workerId);
        target.push(worker);
      } else {
        remaining.push(worker);
      }
    }
    this.#workers.splice(0, this.#workers.length, ...remaining);
    await Promise.all(
      target.map(async (worker) => {
        await worker.client.terminate();
        this.#notifyWorkerClosed(worker);
      }),
    );
  }

  async shutdownAll(): Promise<void> {
    this.#shuttingDown = true;
    this.#latestWorkerIdBySession.clear();
    while (this.#workers.length > 0 || this.#inflightSpawns.size > 0) {
      const all = this.#workers.splice(0, this.#workers.length);
      if (all.length > 0) {
        await Promise.all(
          all.map(async (worker) => {
            await worker.client.terminate();
            this.#notifyWorkerClosed(worker);
          }),
        );
      }
      if (this.#inflightSpawns.size > 0) {
        await Promise.allSettled(this.#inflightSpawns);
      }
    }
  }
}
