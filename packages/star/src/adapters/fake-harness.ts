import { existsSync } from "node:fs";
import path from "node:path";

import {
  observedTargetSchema,
  quotaWindowSchema,
  tokenUsageSchema,
  toolCallStatusSchema,
  transcriptCompletenessSchema,
  transcriptEntryKindSchema,
  transcriptEntryRoleSchema,
  turnErrorSchema,
  usageCostSchema,
  type CatalogModel,
  type HarnessHealth,
  type QuotaSnapshot,
} from "@star/protocol";
import { z } from "zod";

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
  HarnessStreamEvent,
  HarnessTurnOutcome,
  HarnessTurnRequest,
  HarnessWorkerEvictionResult,
  HarnessWorkerHandle,
  HarnessWorkerPoolStats,
} from "./types.ts";

const fakeInitializeResultSchema = z.object({
  harnessVersion: z.string().optional(),
  authenticated: z.boolean().optional(),
  authError: z.string().optional(),
  supportsQuota: z.boolean().optional(),
  models: z
    .array(
      z.object({
        model: z.string(),
        provider: z.string().optional(),
        displayName: z.string().optional(),
        supportedEfforts: z.array(z.string()).optional(),
        defaultEffort: z.string().optional(),
        enabled: z.boolean().optional(),
      }),
    )
    .optional(),
});

const fakeQuotaResultSchema = z.object({
  observedAt: z.string().optional(),
  authError: z.string().optional(),
  rateLimitError: z.string().optional(),
  windows: z.array(quotaWindowSchema),
});

const fakeSessionStartResultSchema = z.object({
  nativeSessionId: z.string(),
});

const transcriptItemEventSchema = z.object({
  kind: z.literal("transcript_item"),
  harnessVersion: z.string().optional(),
  itemKind: transcriptEntryKindSchema,
  role: transcriptEntryRoleSchema,
  observedAt: z.string().optional(),
  nativeType: z.string().optional(),
  nativeItemId: z.string().optional(),
  toolCallId: z.string().optional(),
  parentToolCallId: z.string().optional(),
  contentText: z.string().optional(),
  completeness: transcriptCompletenessSchema,
  omittedBytes: z.number().int().positive().optional(),
  summary: z.string().optional(),
  attachment: z
    .object({
      attachmentId: z.string().optional(),
      delivery: z.enum(["inline_bytes", "external_reference"]),
      mediaType: z.string().optional(),
      originalName: z.string().optional(),
      bytesBase64: z.string().optional(),
      externalUri: z.string().optional(),
    })
    .optional(),
  nativePayload: z.unknown().optional(),
  extraFields: z.record(z.string(), z.unknown()).optional(),
});

const toolCallEventSchema = z.object({
  kind: z.literal("tool_call"),
  harnessVersion: z.string().optional(),
  toolCallId: z.string(),
  parentToolCallId: z.string().optional(),
  nativeType: z.string().optional(),
  nativeItemId: z.string().optional(),
  toolName: z.string(),
  status: toolCallStatusSchema,
  observedAt: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  completeness: transcriptCompletenessSchema,
  omittedBytes: z.number().int().positive().optional(),
  summary: z.string().optional(),
  inputPayload: z.unknown().optional(),
  outputPayload: z.unknown().optional(),
  outputText: z.string().optional(),
  nativePayload: z.unknown().optional(),
});

const usageEventSchema = z.object({
  kind: z.literal("usage"),
  harnessVersion: z.string().optional(),
  observedAt: z.string(),
  provider: z.string().optional(),
  model: z.string().optional(),
  nativeStepId: z.string().optional(),
  tokens: tokenUsageSchema.optional(),
  usageIncomplete: z.boolean().optional(),
  cost: usageCostSchema.optional(),
  nativeUsage: z.unknown().optional(),
});

const turnCompletedParamsSchema = z.object({
  turnId: z.string(),
  status: z.enum(["completed", "interrupted", "failed", "lost"]),
  observedTarget: observedTargetSchema.optional(),
  resultText: z.string().optional(),
  error: turnErrorSchema.optional(),
  nativeContextRecoverable: z.boolean().optional(),
  hasTranscriptGap: z.boolean().optional(),
});

const turnNotificationHeaderSchema = z.object({
  turnId: z.string(),
});

function resolveCommandSpec(
  scriptOrCommand: string,
  daemonEnv: Readonly<Record<string, string | undefined>>,
):
  | {
      readonly kind: "ok";
      readonly command: string;
      readonly args: readonly string[];
    }
  | { readonly kind: "not_found"; readonly message: string }
  | { readonly kind: "spawn_failed"; readonly message: string } {
  const isPathLike =
    scriptOrCommand.includes("/") ||
    scriptOrCommand.includes("\\") ||
    /\.(?:ts|mts|js|mjs|cjs)$/iu.test(scriptOrCommand);

  if (isPathLike) {
    const resolvedPath = path.resolve(scriptOrCommand);
    if (!existsSync(resolvedPath)) {
      return {
        kind: "spawn_failed",
        message: `Test harness script does not exist: ${resolvedPath}`,
      };
    }
    if (/\.(?:ts|mts|js|mjs|cjs)$/iu.test(resolvedPath)) {
      return {
        kind: "ok",
        command: process.execPath,
        args: ["--disable-warning=ExperimentalWarning", resolvedPath],
      };
    }
    return {
      kind: "ok",
      command: resolvedPath,
      args: [],
    };
  }

  const found = resolveExecutableOnPath(scriptOrCommand, daemonEnv.PATH);
  if (found === undefined) {
    return {
      kind: "not_found",
      message: `Command '${scriptOrCommand}' not found on daemon PATH.`,
    };
  }
  return { kind: "ok", command: found, args: [] };
}

export class FakeHarnessAdapter implements HarnessAdapter {
  readonly harness = "fake";
  readonly #scriptOrCommand: string;
  readonly #daemonEnv: Readonly<Record<string, string | undefined>>;
  readonly #pool: StdioWorkerPool;
  readonly #onBackgroundQuotaSnapshot:
    | ((snapshot: Omit<QuotaSnapshot, "snapshotId" | "nodeId">) => void)
    | undefined;
  readonly #inflightQuotaClients = new Set<JsonRpcStdioClient>();
  readonly #inflightQuotaPromises = new Set<Promise<unknown>>();
  #shuttingDown = false;
  #lastQuotaRefreshMs = 0;
  readonly #activeTurnsByWorker = new WeakMap<
    PooledWorker,
    Map<
      string,
      {
        readonly tracingEnabled: boolean;
        readonly onEvent: (event: HarnessStreamEvent) => void;
      }
    >
  >();

  constructor(options: {
    readonly scriptOrCommand: string;
    readonly daemonEnv: Readonly<Record<string, string | undefined>>;
    readonly pool: StdioWorkerPool;
    readonly onBackgroundQuotaSnapshot?: (
      snapshot: Omit<QuotaSnapshot, "snapshotId" | "nodeId">,
    ) => void;
  }) {
    this.#scriptOrCommand = options.scriptOrCommand;
    this.#daemonEnv = options.daemonEnv;
    this.#pool = options.pool;
    this.#onBackgroundQuotaSnapshot = options.onBackgroundQuotaSnapshot;
  }

  async probe(cwd: string): Promise<HarnessProbeOutcome> {
    const observedAt = new Date().toISOString();
    const spec = resolveCommandSpec(this.#scriptOrCommand, this.#daemonEnv);
    if (spec.kind !== "ok") {
      return {
        health: {
          harness: this.harness,
          status: spec.kind,
          command: this.#scriptOrCommand,
          message: spec.message,
          observedAt,
        },
        models: [],
      };
    }

    const client = new JsonRpcStdioClient({
      command: spec.command,
      args: spec.args,
      cwd,
      env: buildManagedHarnessEnv(this.#daemonEnv),
    });

    try {
      const initRaw = await client.request("initialize", { cwd });
      const init = fakeInitializeResultSchema.parse(initRaw);
      if (init.authenticated === false || init.authError !== undefined) {
        const health: HarnessHealth = {
          harness: this.harness,
          status: "auth_failed",
          command: spec.command,
          ...(init.harnessVersion !== undefined
            ? { version: init.harnessVersion }
            : {}),
          message: init.authError ?? "Authentication failed.",
          observedAt,
        };
        return { health, models: [] };
      }

      const models: CatalogModel[] = (init.models ?? []).map((entry) => ({
        harness: this.harness,
        model: entry.model,
        ...(entry.provider !== undefined ? { provider: entry.provider } : {}),
        ...(entry.displayName !== undefined
          ? { displayName: entry.displayName }
          : {}),
        supportedEfforts: [...(entry.supportedEfforts ?? [])],
        ...(entry.defaultEffort !== undefined
          ? { defaultEffort: entry.defaultEffort }
          : {}),
        enabled: entry.enabled ?? true,
        observedAt,
      }));

      if (init.supportsQuota === true && !this.#shuttingDown) {
        const nowMs = Date.now();
        if (nowMs - this.#lastQuotaRefreshMs >= 30_000) {
          this.#lastQuotaRefreshMs = nowMs;
          void this.probeQuota()
            .then((snapshot) => {
              if (snapshot !== undefined && !this.#shuttingDown) {
                this.#onBackgroundQuotaSnapshot?.(snapshot);
              }
            })
            .catch(() => undefined);
        }
      }

      return {
        health: {
          harness: this.harness,
          status: "ready",
          command: spec.command,
          ...(init.harnessVersion !== undefined
            ? { version: init.harnessVersion }
            : {}),
          observedAt,
        },
        models,
      };
    } catch (error) {
      const status =
        error instanceof JsonRpcProtocolError && error.code === "PROTOCOL_ERROR"
          ? "protocol_error"
          : "spawn_failed";
      return {
        health: {
          harness: this.harness,
          status,
          command: spec.command,
          message: error instanceof Error ? error.message : String(error),
          observedAt,
        },
        models: [],
      };
    } finally {
      await client.terminate();
    }
  }

  async probeQuota(): Promise<
    Omit<QuotaSnapshot, "snapshotId" | "nodeId"> | undefined
  > {
    if (this.#shuttingDown) {
      return undefined;
    }
    this.#lastQuotaRefreshMs = Date.now();
    const spec = resolveCommandSpec(this.#scriptOrCommand, this.#daemonEnv);
    if (spec.kind !== "ok") {
      return undefined;
    }
    const client = new JsonRpcStdioClient({
      command: spec.command,
      args: spec.args,
      cwd: resolvePooledWorkerCwd(this.#daemonEnv, process.cwd()),
      env: buildManagedHarnessEnv(this.#daemonEnv),
    });
    this.#inflightQuotaClients.add(client);
    const run = (async (): Promise<
      Omit<QuotaSnapshot, "snapshotId" | "nodeId"> | undefined
    > => {
      try {
        const initRaw = await client.request("initialize", {
          cwd: process.cwd(),
        });
        const init = fakeInitializeResultSchema.parse(initRaw);
        if (init.supportsQuota !== true || this.#shuttingDown) {
          return undefined;
        }
        const quotaRaw = await client.request("quota/read", {}, 15_000);
        if (this.#shuttingDown) {
          return undefined;
        }
        const parsed = fakeQuotaResultSchema.parse(quotaRaw);
        return {
          harness: this.harness,
          observedAt: parsed.observedAt ?? new Date().toISOString(),
          ...(parsed.authError !== undefined
            ? { authError: parsed.authError }
            : {}),
          ...(parsed.rateLimitError !== undefined
            ? { rateLimitError: parsed.rateLimitError }
            : {}),
          windows: parsed.windows,
        };
      } catch {
        return undefined;
      } finally {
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

  async runTurn(
    request: HarnessTurnRequest,
    onEvent: (event: HarnessStreamEvent) => void,
    onWorkerAttached?: (worker: HarnessWorkerHandle) => void,
    onTurnDispatched?: (worker: HarnessWorkerHandle) => void,
  ): Promise<HarnessTurnOutcome> {
    const spec = resolveCommandSpec(this.#scriptOrCommand, this.#daemonEnv);
    if (spec.kind !== "ok") {
      return {
        status: "failed",
        error: {
          code: spec.kind,
          message: spec.message,
        },
        nativeContextRecoverable: request.nativeSessionId !== undefined,
      };
    }

    let acquired: { readonly worker: PooledWorker; readonly cacheHit: boolean };
    try {
      acquired = await this.#pool.acquireWorker({
        harness: this.harness,
        sessionId: request.sessionId,
        turnId: request.turnId,
        spawnWorker: async () => {
          const client = new JsonRpcStdioClient({
            command: spec.command,
            args: spec.args,
            cwd: resolvePooledWorkerCwd(this.#daemonEnv, request.cwd),
            env: buildManagedHarnessEnv(this.#daemonEnv),
          });
          try {
            const initRaw = await client.request("initialize", {
              cwd: request.cwd,
            });
            const init = fakeInitializeResultSchema.parse(initRaw);
            if (init.authenticated === false || init.authError !== undefined) {
              await client.terminate();
              throw new JsonRpcProtocolError(
                "RPC_ERROR",
                init.authError ?? "Authentication failed.",
                401,
              );
            }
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
      const errCode =
        error instanceof JsonRpcProtocolError && error.rpcCode === 401
          ? "auth_failed"
          : "spawn_failed";
      return {
        status: "failed",
        error: {
          code: errCode,
          message: error instanceof Error ? error.message : String(error),
        },
        nativeContextRecoverable: request.nativeSessionId !== undefined,
      };
    }

    const { worker } = acquired;
    let workerTurns = this.#activeTurnsByWorker.get(worker);
    if (workerTurns === undefined) {
      workerTurns = new Map();
      this.#activeTurnsByWorker.set(worker, workerTurns);
    }
    workerTurns.set(request.turnId, {
      tracingEnabled: request.tracingEnabled,
      onEvent,
    });
    const workerHandle = StdioWorkerPool.toWorkerHandle(worker);
    onWorkerAttached?.(workerHandle);
    if (request.tracingEnabled) {
      onEvent({
        kind: "trace",
        phase: "worker_acquired",
        detail: `cacheHit=${String(acquired.cacheHit)} pid=${String(worker.client.pid)}`,
      });
    }

    try {
      let nativeSessionId = worker.nativeSessionIds.get(request.sessionId);
      if (nativeSessionId === undefined) {
        if (request.nativeSessionId !== undefined) {
          let resumedRaw: unknown;
          try {
            resumedRaw = await worker.client.request("session/resume", {
              sessionId: request.sessionId,
              nativeSessionId: request.nativeSessionId,
              cwd: request.cwd,
              model: request.target.model,
            });
          } catch (error) {
            const recoverable =
              error instanceof JsonRpcProtocolError &&
              (error.code === "PROCESS_EXITED" ||
                error.message.toLowerCase().includes("timed out"));
            return {
              status: "failed",
              observedTarget: {
                ...(worker.harnessVersion !== undefined
                  ? { harnessVersion: worker.harnessVersion }
                  : {}),
                nativeSessionId: request.nativeSessionId,
              },
              error: {
                code:
                  error instanceof JsonRpcProtocolError && error.rpcCode === 401
                    ? "auth_failed"
                    : "harness_error",
                message: error instanceof Error ? error.message : String(error),
              },
              nativeContextRecoverable: recoverable,
            };
          }
          const resumed = fakeSessionStartResultSchema.parse(resumedRaw);
          nativeSessionId = resumed.nativeSessionId;
          if (nativeSessionId !== request.nativeSessionId) {
            return {
              status: "failed",
              observedTarget: {
                ...(worker.harnessVersion !== undefined
                  ? { harnessVersion: worker.harnessVersion }
                  : {}),
                nativeSessionId: request.nativeSessionId,
              },
              error: {
                code: "harness_error",
                message: `Harness returned mismatched nativeSessionId '${nativeSessionId}' when resuming '${request.nativeSessionId}'.`,
              },
              nativeContextRecoverable: false,
            };
          }
        } else {
          const startedRaw = await worker.client.request("session/start", {
            sessionId: request.sessionId,
            cwd: request.cwd,
            model: request.target.model,
          });
          const started = fakeSessionStartResultSchema.parse(startedRaw);
          nativeSessionId = started.nativeSessionId;
        }
        worker.nativeSessionIds.set(request.sessionId, nativeSessionId);
      }
      if (
        worker.harnessVersion !== undefined ||
        nativeSessionId !== undefined
      ) {
        onEvent({
          kind: "observed_target",
          observedTarget: {
            ...(worker.harnessVersion !== undefined
              ? { harnessVersion: worker.harnessVersion }
              : {}),
            ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
          },
        });
      }

      return await new Promise<HarnessTurnOutcome>((resolve) => {
        let settled = false;

        const finish = (outcome: HarnessTurnOutcome) => {
          if (settled) return;
          settled = true;
          offNotify();
          offExit();
          resolve(outcome);
        };

        const offNotify = worker.client.onNotification((notification) => {
          if (
            typeof notification.params === "object" &&
            notification.params !== null &&
            (notification.params as { readonly isReplay?: unknown })
              .isReplay === true
          ) {
            return;
          }
          const header = turnNotificationHeaderSchema.safeParse(
            notification.params,
          );
          if (!header.success || header.data.turnId !== request.turnId) {
            return;
          }

          if (request.tracingEnabled) {
            onEvent({
              kind: "trace",
              phase: "rpc_notification",
              detail: notification.method,
            });
          }

          if (notification.method === "turn/observed") {
            const parsed = z
              .object({ observedTarget: observedTargetSchema.optional() })
              .safeParse(notification.params);
            if (parsed.success && parsed.data.observedTarget !== undefined) {
              onEvent({
                kind: "observed_target",
                observedTarget: parsed.data.observedTarget,
              });
            }
          } else if (notification.method === "item/event") {
            const parsed = z
              .object({ event: transcriptItemEventSchema })
              .safeParse(notification.params);
            if (parsed.success) {
              onEvent(parsed.data.event);
            }
          } else if (notification.method === "tool/event") {
            const parsed = z
              .object({ event: toolCallEventSchema })
              .safeParse(notification.params);
            if (parsed.success) {
              onEvent(parsed.data.event);
            }
          } else if (notification.method === "turn/usage") {
            const parsed = z
              .object({ event: usageEventSchema })
              .safeParse(notification.params);
            if (parsed.success) {
              onEvent(parsed.data.event);
            }
          } else if (notification.method === "turn/completed") {
            const completed = turnCompletedParamsSchema.parse(
              notification.params,
            );
            finish({
              status: completed.status,
              ...(completed.observedTarget !== undefined
                ? { observedTarget: completed.observedTarget }
                : {}),
              ...(completed.resultText !== undefined
                ? { resultText: completed.resultText }
                : {}),
              ...(completed.error !== undefined
                ? { error: completed.error }
                : {}),
              nativeContextRecoverable:
                completed.nativeContextRecoverable ?? true,
              ...(completed.hasTranscriptGap !== undefined
                ? { hasTranscriptGap: completed.hasTranscriptGap }
                : {}),
            });
          }
        });

        const offExit = worker.client.onExit(() => {
          void worker.client.terminate().then(() => {
            finish({
              status: "lost",
              error: {
                code: "process_crashed",
                message:
                  "Managed harness process exited unexpectedly before reporting turn completion.",
              },
              nativeContextRecoverable: request.nativeSessionId !== undefined,
              hasTranscriptGap: true,
            });
          });
        });

        void worker.client
          .request("turn/start", {
            sessionId: request.sessionId,
            nativeSessionId,
            turnId: request.turnId,
            model: request.target.model,
            ...(request.target.effort !== undefined
              ? { effort: request.target.effort }
              : {}),
            prompt: request.prompt,
            cwd: request.cwd,
          })
          .then(() => {
            onTurnDispatched?.(workerHandle);
          })
          .catch((error: unknown) => {
            const code =
              error instanceof JsonRpcProtocolError && error.rpcCode === 401
                ? "auth_failed"
                : error instanceof JsonRpcProtocolError && error.rpcCode === 429
                  ? "rate_limited"
                  : "harness_error";
            finish({
              status: "failed",
              error: {
                code,
                message: error instanceof Error ? error.message : String(error),
              },
              nativeContextRecoverable:
                request.nativeSessionId !== undefined && code !== "auth_failed",
            });
          });
      });
    } catch (error) {
      const errCode =
        error instanceof JsonRpcProtocolError && error.rpcCode === 401
          ? "auth_failed"
          : "harness_error";
      return {
        status: "failed",
        error: {
          code: errCode,
          message: error instanceof Error ? error.message : String(error),
        },
        nativeContextRecoverable: request.nativeSessionId !== undefined,
      };
    } finally {
      workerTurns.delete(request.turnId);
      this.#pool.finishTurn(worker, request.turnId);
    }
  }

  async interruptTurn(turnId: string): Promise<void> {
    const worker = this.#pool.findWorkerForActiveTurn(turnId);
    if (worker === undefined || !worker.client.isAlive) {
      return;
    }
    try {
      await worker.client.request("turn/interrupt", { turnId }, 5000);
      const turnCtx = this.#activeTurnsByWorker.get(worker)?.get(turnId);
      if (turnCtx?.tracingEnabled) {
        turnCtx.onEvent({
          kind: "trace",
          phase: "turn_interrupt_receipt",
          detail: turnId,
        });
      }
    } catch {
      // Interrupt receipt failure does not immediately settle the turn; turn waits for terminal proof.
    }
  }

  async closeSession(sessionId: string): Promise<void> {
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

  async shutdown(): Promise<void> {
    this.#shuttingDown = true;
    await Promise.allSettled([
      ...[...this.#inflightQuotaClients].map(
        async (client) => await client.terminate(),
      ),
      ...this.#inflightQuotaPromises,
      this.#pool.shutdownHarness(this.harness),
    ]);
  }
}
