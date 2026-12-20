import { createHash } from "node:crypto";

import {
  attachmentIdParamSchema,
  callerArchiveIntentSchema,
  closeRequestSchema,
  configApplyRequestSchema,
  createSessionRequestSchema,
  doctorRequestSchema,
  entryIdParamSchema,
  gcRequestSchema,
  interruptRequestSchema,
  invokeRequestSchema,
  isTerminalTurnStatus,
  LOCAL_IPC_PROTOCOL_VERSION,
  milestonesQuerySchema,
  modelsQuerySchema,
  paginationQuerySchema,
  quotaQuerySchema,
  sendTurnRequestSchema,
  sessionIdParamSchema,
  sessionIdSchema,
  sessionListQuerySchema,
  toolDetailQuerySchema,
  transcriptPageQuerySchema,
  turnIdParamSchema,
  waitRequestSchema,
  type MilestoneControlEvent,
  type MilestoneEvent,
  type MilestonesQuery,
} from "@star/protocol";
import { createNdjsonExportStream } from "@star/protocol/export-delivery";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";

import { isAbortError } from "../shared/abort.ts";
import {
  MANAGED_CALLER_HEADER,
  MANAGED_TOKEN_HEADER,
  MANAGED_WORKER_TOKEN_HEADER,
} from "../shared/env.ts";
import type { DispatchOriginRecordInput } from "../storage/sqlite.ts";
import type { DaemonCoordinator } from "./coordinator.ts";
import { zValidator } from "./z-validator.ts";

type DaemonAppEnv = {
  Variables: {
    managedDispatchOrigin: DispatchOriginRecordInput | undefined;
  };
};

const resolveTicketArchiveRequestSchema = z.strictObject({
  callerArchiveIntent: callerArchiveIntentSchema.optional(),
});

function isManagedRequestHeaders(headers: Headers): boolean {
  const rawManaged = headers.get(MANAGED_CALLER_HEADER)?.trim().toLowerCase();
  return (
    rawManaged === "1" ||
    rawManaged === "true" ||
    (headers.get(MANAGED_TOKEN_HEADER)?.trim().length ?? 0) > 0 ||
    (headers.get(MANAGED_WORKER_TOKEN_HEADER)?.trim().length ?? 0) > 0
  );
}

function createAttachmentByteStream(
  bytes: Uint8Array,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  const chunkSize = 64 * 1024;
  let offset = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkSize, bytes.byteLength);
      controller.enqueue(Uint8Array.from(bytes.subarray(offset, end)));
      offset = end;
    },
  });
}

function buildMilestonesQueryOptions(
  turnId: string | undefined,
  query: MilestonesQuery,
) {
  return {
    ...(turnId !== undefined ? { turnId } : {}),
    ...(query.afterSeq !== undefined ? { afterSeq: query.afterSeq } : {}),
    ...(query.tail !== undefined ? { tail: query.tail } : {}),
  };
}

function streamMilestonesSse(
  c: Context,
  coordinator: DaemonCoordinator,
  options: {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly query: MilestonesQuery;
  },
): Response {
  const { sessionId, turnId, query } = options;
  const initialQuery = buildMilestonesQueryOptions(turnId, query);

  return streamSSE(c, async (stream) => {
    let closed = false;
    let pendingWakeup = false;
    let wakeResolve: (() => void) | undefined;
    let resolveStreamDone!: () => void;
    const streamDone = new Promise<void>((resolve) => {
      resolveStreamDone = resolve;
    });

    const isDisconnected = (): boolean =>
      closed || stream.aborted || stream.closed || c.req.raw.signal.aborted;

    const wake = () => {
      pendingWakeup = true;
      if (wakeResolve !== undefined) {
        const fn = wakeResolve;
        wakeResolve = undefined;
        fn();
      }
    };

    const onAbort = () => {
      closed = true;
      wake();
    };
    let unregister: (() => void) | undefined;

    let cursorSeq = query.afterSeq ?? 0;

    const writeBatch = async (
      items: readonly MilestoneEvent[],
    ): Promise<boolean> => {
      for (const item of items) {
        if (isDisconnected()) {
          return false;
        }
        if (item.sequence <= cursorSeq) {
          continue;
        }
        await stream.writeSSE({
          id: String(item.sequence),
          event: "milestone",
          data: JSON.stringify(item),
        });
        cursorSeq = item.sequence;
      }
      return !isDisconnected();
    };

    const drainRemaining = async (): Promise<boolean> => {
      const batch =
        coordinator.getMilestones(sessionId, {
          ...(turnId !== undefined ? { turnId } : {}),
          afterSeq: cursorSeq,
        }) ?? [];
      return await writeBatch(batch);
    };

    const emitControl = async (
      type: MilestoneControlEvent["type"],
      reason: string,
    ): Promise<void> => {
      if (isDisconnected()) {
        return;
      }
      const payload: MilestoneControlEvent = {
        type,
        sessionId,
        ...(turnId !== undefined ? { turnId } : {}),
        lastSeq: cursorSeq,
        reason,
      };
      await stream.writeSSE({
        event: "control",
        data: JSON.stringify(payload),
      });
    };

    try {
      // Register the stream wakeup BEFORE reading initial milestones so writes
      // committed concurrently with the initial query are never missed.
      unregister = coordinator.registerMilestoneStream(
        sessionId,
        wake,
        streamDone,
      );
      stream.onAbort(onAbort);
      c.req.raw.signal.addEventListener("abort", onAbort, { once: true });

      const initial = coordinator.getMilestones(sessionId, initialQuery) ?? [];
      if (!(await writeBatch(initial))) {
        return;
      }

      const isTargetNaturallyEnded = (): boolean => {
        const sessionHeader = coordinator.getSessionHeader(sessionId);
        if (sessionHeader === undefined || sessionHeader.lifecycle !== "open") {
          return true;
        }
        if (turnId === undefined) {
          return false;
        }
        const turnHeader = coordinator.getTurnHeader(turnId);
        return (
          turnHeader === undefined || isTerminalTurnStatus(turnHeader.status)
        );
      };

      const flushAndCheckEnded = async (): Promise<boolean> => {
        if (!(await drainRemaining())) {
          return true;
        }
        if (isTargetNaturallyEnded()) {
          await drainRemaining();
          return true;
        }
        return false;
      };

      while (!isDisconnected()) {
        pendingWakeup = false;
        // Check natural terminal completion before `isShuttingDown` so an
        // already-ended turn or closed session never emits a redundant
        // `daemon_stopping` frame at the end of its milestone stream.
        if (await flushAndCheckEnded()) {
          return;
        }

        if (coordinator.isShuttingDown) {
          if (await flushAndCheckEnded()) {
            return;
          }
          await emitControl(
            "daemon_stopping",
            `Daemon is shutting down; resume with afterSeq=${String(cursorSeq)}.`,
          );
          return;
        }

        if (
          turnId !== undefined &&
          coordinator.getTurnHeader(turnId)?.status === "unknown"
        ) {
          if (await flushAndCheckEnded()) {
            return;
          }
          await emitControl(
            "turn_unknown",
            `Turn '${turnId}' state is unknown; resume with afterSeq=${String(cursorSeq)} if resolved later.`,
          );
          return;
        }

        if (pendingWakeup || isDisconnected() || coordinator.isShuttingDown) {
          continue;
        }

        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timer);
            if (wakeResolve === finish) {
              wakeResolve = undefined;
            }
            resolve();
          };
          const timer = setTimeout(finish, 15_000);
          timer.unref();
          wakeResolve = finish;
          if (pendingWakeup || isDisconnected() || coordinator.isShuttingDown) {
            finish();
          }
        });
      }
    } catch {
      // Handle stream errors inside the callback and return cleanly rather than
      // delegating to Hono's `onError`, which writes an extra un-sanitized raw
      // `e.message` error frame after `onError` runs.
      if (!isDisconnected()) {
        try {
          await stream.writeSSE({
            event: "error",
            data: JSON.stringify({
              code: "MILESTONE_STREAM_ERROR",
              message: "Daemon failed while reading or streaming milestones.",
            }),
          });
        } catch {
          // Ignore write failures if the transport disconnected concurrently.
        }
      }
    } finally {
      closed = true;
      c.req.raw.signal.removeEventListener("abort", onAbort);
      unregister?.();
      resolveStreamDone();
    }
  });
}

export type DaemonAppHooks = {
  readonly onStopAccepted?: (() => void) | undefined;
  readonly onShutdownRequested?: (() => void) | undefined;
};

/**
 * Constructs the chained Hono application for the local node `daemon` IPC API.
 * All routes validate payloads and return explicit literal HTTP status codes so
 * `hc<DaemonApi>` enforces exact client contracts at compile time.
 */
export function createDaemonApp(
  coordinator: DaemonCoordinator,
  hooks?: DaemonAppHooks,
) {
  return new Hono<DaemonAppEnv>()
    .use("*", async (c, next) => {
      const reqPath = c.req.path;
      if (
        reqPath === "/healthz" ||
        reqPath === "/v1/managed/resolve-write-origin" ||
        reqPath === "/v1/tickets/resolve-archive" ||
        reqPath === "/v1/outbox/wake"
      ) {
        await next();
        return undefined;
      }
      if (!reqPath.startsWith("/v1/") && reqPath !== "/diagnostics") {
        await next();
        return undefined;
      }
      const headers = c.req.raw.headers;
      if (!isManagedRequestHeaders(headers)) {
        await next();
        return undefined;
      }
      if (
        reqPath === "/diagnostics" ||
        reqPath === "/v1/daemon" ||
        reqPath.startsWith("/v1/daemon/") ||
        reqPath === "/v1/config" ||
        reqPath.startsWith("/v1/config/")
      ) {
        return c.json(
          {
            code: "MANAGED_RECURSION_FORBIDDEN",
            message:
              "Managed callers are forbidden from changing node configuration or controlling the daemon.",
          },
          403,
        );
      }
      const auth = coordinator.authorizeManagedCaller(headers);
      if (!auth.ok) {
        return c.json(
          {
            code: "MANAGED_RECURSION_FORBIDDEN",
            message: auth.message,
          },
          403,
        );
      }
      c.set("managedDispatchOrigin", auth.dispatchOrigin);
      await next();
      return undefined;
    })
    .get("/healthz", (c) =>
      c.json(
        {
          status: "ok" as const,
          protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
          pid: process.pid,
          nodeId: coordinator.nodeId,
          daemonInstanceId: coordinator.daemonInstanceId,
          stateDirRealpathHash: coordinator.stateDirRealpathHash,
          shuttingDown: coordinator.isShuttingDown,
          configState: coordinator.configState,
        },
        200,
      ),
    )
    .post("/v1/managed/resolve-write-origin", async (c) => {
      if (c.req.query("sessionId") !== undefined) {
        return c.json(
          {
            code: "VALIDATION_ERROR" as const,
            message:
              "resolve-write-origin does not accept an external sessionId parameter.",
          },
          400,
        );
      }
      const rawBody = await c.req.text();
      if (rawBody.trim().length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          return c.json(
            {
              code: "VALIDATION_ERROR" as const,
              message: "Invalid JSON body for resolve-write-origin.",
            },
            400,
          );
        }
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          Array.isArray(parsed) ||
          Object.keys(parsed).length > 0
        ) {
          return c.json(
            {
              code: "VALIDATION_ERROR" as const,
              message:
                "resolve-write-origin does not accept external parameters or sessionId.",
            },
            400,
          );
        }
      }
      return c.json(
        coordinator.resolveManagedWriteOrigin(c.req.raw.headers),
        200,
      );
    })
    .post(
      "/v1/tickets/resolve-archive",
      zValidator("json", resolveTicketArchiveRequestSchema),
      (c) => {
        const body = c.req.valid("json");
        const resolution = coordinator.resolveArchiveIntent({
          callerArchiveIntent: body.callerArchiveIntent,
          headers: c.req.raw.headers,
        });
        return c.json(resolution, 200);
      },
    )
    .post("/v1/outbox/wake", (c) => {
      coordinator.wakeOutboxSyncer();
      return c.json({ ok: true as const }, 200);
    })
    .get("/v1/daemon/status", (c) => c.json(coordinator.getDaemonStatus(), 200))
    .post("/v1/daemon/stop", async (c) => {
      const outcome = await coordinator.requestControlledStop();
      if (!outcome.ok) {
        return c.json(outcome.error.body, outcome.error.status);
      }
      hooks?.onStopAccepted?.();
      const response = c.json(outcome.body, 200);
      hooks?.onShutdownRequested?.();
      return response;
    })
    .get("/v1/config/hub-work", (c) =>
      c.json({ hubs: coordinator.getHubWorkSummaries() }, 200),
    )
    .post(
      "/v1/config/apply",
      zValidator("json", configApplyRequestSchema),
      (c) => {
        const body = c.req.valid("json");
        const outcome = coordinator.applyPersistedConfig(body);
        if (!outcome.ok) {
          return outcome.error.status === 503
            ? c.json(outcome.error.body, 503)
            : c.json(outcome.error.body, 409);
        }
        return c.json(outcome.body, 200);
      },
    )
    .get("/diagnostics", async (c) => {
      const diagnostics = await coordinator.getDiagnostics();
      return c.json(diagnostics, 200);
    })
    .post("/v1/doctor", zValidator("json", doctorRequestSchema), async (c) => {
      const body = c.req.valid("json");
      const outcome = await coordinator.doctorChecked({
        ...(body.cwd !== undefined ? { cwd: body.cwd } : {}),
        ...(body.refresh !== undefined ? { refresh: body.refresh } : {}),
        ...(body.callerEnv !== undefined ? { callerEnv: body.callerEnv } : {}),
        signal: c.req.raw.signal,
      });
      if (!outcome.ok) {
        switch (outcome.error.status) {
          case 422:
            return c.json(outcome.error.body, 422);
          case 404:
            return c.json(outcome.error.body, 404);
          case 409:
            return c.json(outcome.error.body, 409);
          case 503:
            return c.json(outcome.error.body, 503);
          case 507:
            return c.json(outcome.error.body, 507);
        }
      }
      return c.json(outcome.data, 200);
    })
    .get("/v1/models", zValidator("query", modelsQuerySchema), async (c) => {
      const query = c.req.valid("query");
      const outcome = await coordinator.getModelsChecked({
        cwd: query.cwd,
        refresh: query.refresh === "true",
        ...(query.harness !== undefined ? { harness: query.harness } : {}),
        signal: c.req.raw.signal,
      });
      if (!outcome.ok) {
        switch (outcome.error.status) {
          case 422:
            return c.json(outcome.error.body, 422);
          case 404:
            return c.json(outcome.error.body, 404);
          case 409:
            return c.json(outcome.error.body, 409);
          case 503:
            return c.json(outcome.error.body, 503);
          case 507:
            return c.json(outcome.error.body, 507);
        }
      }
      return c.json(outcome.data, 200);
    })
    .get("/v1/quota", zValidator("query", quotaQuerySchema), async (c) => {
      const query = c.req.valid("query");
      const quota = await coordinator.getQuota({
        refresh: query.refresh === "true",
        ...(query.harness !== undefined ? { harness: query.harness } : {}),
        signal: c.req.raw.signal,
      });
      return c.json(quota, 200);
    })
    .post(
      "/v1/sessions",
      zValidator("json", createSessionRequestSchema),
      async (c) => {
        const body = c.req.valid("json");
        const dispatchOrigin = c.get("managedDispatchOrigin");
        const outcome = await coordinator.createSession(
          body,
          dispatchOrigin !== undefined ? { dispatchOrigin } : undefined,
        );
        if (!outcome.ok) {
          switch (outcome.error.status) {
            case 409:
              return c.json(outcome.error.body, 409);
            case 422:
              return c.json(outcome.error.body, 422);
            case 503:
              return c.json(outcome.error.body, 503);
            case 507:
              return c.json(outcome.error.body, 507);
            case 404:
              return c.json(outcome.error.body, 404);
          }
        }
        return outcome.status === 200
          ? c.json(outcome.body, 200)
          : c.json(outcome.body, 201);
      },
    )
    .post(
      "/v1/sessions/:sessionId/turns",
      zValidator("param", sessionIdParamSchema),
      zValidator("json", sendTurnRequestSchema),
      async (c) => {
        const { sessionId } = c.req.valid("param");
        const body = c.req.valid("json");
        const dispatchOrigin = c.get("managedDispatchOrigin");
        const outcome = await coordinator.sendTurn(
          sessionId,
          body,
          dispatchOrigin !== undefined ? { dispatchOrigin } : undefined,
        );
        if (!outcome.ok) {
          switch (outcome.error.status) {
            case 409:
              return c.json(outcome.error.body, 409);
            case 422:
              return c.json(outcome.error.body, 422);
            case 503:
              return c.json(outcome.error.body, 503);
            case 507:
              return c.json(outcome.error.body, 507);
            case 404:
              return c.json(outcome.error.body, 404);
          }
        }
        return outcome.status === 200
          ? c.json(outcome.body, 200)
          : c.json(outcome.body, 201);
      },
    )
    .post(
      "/v1/sessions/invoke",
      zValidator("json", invokeRequestSchema),
      async (c) => {
        const body = c.req.valid("json");
        const dispatchOrigin = c.get("managedDispatchOrigin");
        const outcome = await coordinator.invoke(
          body,
          dispatchOrigin !== undefined ? { dispatchOrigin } : undefined,
        );
        if (!outcome.ok) {
          switch (outcome.error.status) {
            case 409:
              return c.json(outcome.error.body, 409);
            case 422:
              return c.json(outcome.error.body, 422);
            case 503:
              return c.json(outcome.error.body, 503);
            case 507:
              return c.json(outcome.error.body, 507);
            case 404:
              return c.json(outcome.error.body, 404);
          }
        }
        return outcome.status === 200
          ? c.json(outcome.body, 200)
          : c.json(outcome.body, 201);
      },
    )
    .get(
      "/v1/sessions",
      zValidator("query", sessionListQuerySchema),
      async (c) => {
        const query = c.req.valid("query");
        const outcome = await coordinator.listSessions(query);
        if (!outcome.ok) {
          return outcome.error.status === 400
            ? c.json(outcome.error.body, 400)
            : c.json(outcome.error.body, 422);
        }
        return c.json(outcome.body, 200);
      },
    )
    .get(
      "/v1/sessions/:sessionId/turns",
      zValidator("param", sessionIdParamSchema),
      zValidator("query", paginationQuerySchema),
      async (c) => {
        const { sessionId } = c.req.valid("param");
        const query = c.req.valid("query");
        const outcome = await coordinator.listTurns(sessionId, query);
        if (!outcome.ok) {
          return outcome.error.status === 404
            ? c.json(outcome.error.body, 404)
            : c.json(outcome.error.body, 400);
        }
        return c.json(outcome.body, 200);
      },
    )
    .get(
      "/v1/sessions/:sessionId/status",
      zValidator("param", sessionIdParamSchema),
      async (c) => {
        const { sessionId } = c.req.valid("param");
        const status = await coordinator.getSessionStatusLive(sessionId);
        if (status === undefined) {
          return c.json(
            {
              code: "SESSION_NOT_FOUND",
              message: `Session '${sessionId}' not found.`,
            },
            404,
          );
        }
        return c.json(status, 200);
      },
    )
    .get("/v1/turns/waiters", (c) =>
      c.json({ turnIds: coordinator.getActiveWaiterTurnIds() }, 200),
    )
    .get(
      "/v1/turns/:turnId/status",
      zValidator("param", turnIdParamSchema),
      async (c) => {
        const { turnId } = c.req.valid("param");
        const status = await coordinator.getTurnStatusLive(turnId);
        if (status === undefined) {
          return c.json(
            {
              code: "TURN_NOT_FOUND",
              message: `Turn '${turnId}' not found.`,
            },
            404,
          );
        }
        return c.json(status, 200);
      },
    )
    .post(
      "/v1/turns/wait",
      zValidator("json", waitRequestSchema),
      async (c) => {
        const body = c.req.valid("json");
        const outcome = await coordinator.waitForTurns(body, c.req.raw.signal);
        if (!outcome.ok) {
          switch (outcome.error.status) {
            case 409:
              return c.json(outcome.error.body, 409);
            case 422:
              return c.json(outcome.error.body, 422);
            case 507:
              return c.json(outcome.error.body, 507);
            default:
              return c.json(outcome.error.body, 404);
          }
        }
        return c.json(outcome.body, 200);
      },
    )
    .post(
      "/v1/interrupt",
      zValidator("json", interruptRequestSchema),
      async (c) => {
        const body = c.req.valid("json");
        const outcome = await coordinator.interrupt(body);
        if (!outcome.ok) {
          switch (outcome.error.status) {
            case 400:
              return c.json(outcome.error.body, 400);
            case 409:
              return c.json(outcome.error.body, 409);
            case 422:
              return c.json(outcome.error.body, 422);
            case 507:
              return c.json(outcome.error.body, 507);
            default:
              return c.json(outcome.error.body, 404);
          }
        }
        return c.json(outcome.body, 200);
      },
    )
    .post(
      "/v1/turns/:turnId/interrupt",
      zValidator("param", turnIdParamSchema),
      async (c) => {
        const { turnId } = c.req.valid("param");
        const outcome = await coordinator.interruptTurn(turnId);
        if (!outcome.ok) {
          return c.json(outcome.error.body, 404);
        }
        return c.json(outcome.body, 200);
      },
    )
    .post(
      "/v1/sessions/:sessionId/interrupt",
      zValidator("param", sessionIdParamSchema),
      async (c) => {
        const { sessionId } = c.req.valid("param");
        const outcome = await coordinator.interruptSession(sessionId);
        if (!outcome.ok) {
          return outcome.error.status === 409
            ? c.json(outcome.error.body, 409)
            : c.json(outcome.error.body, 404);
        }
        return c.json(outcome.body, 200);
      },
    )
    .get(
      "/v1/sessions/:sessionId/milestones",
      zValidator("param", sessionIdParamSchema),
      zValidator("query", milestonesQuerySchema),
      (c) => {
        const { sessionId } = c.req.valid("param");
        const query = c.req.valid("query");
        const sessionHeader = coordinator.getSessionHeader(sessionId);
        if (sessionHeader === undefined) {
          return c.json(
            {
              code: "SESSION_NOT_FOUND",
              message: `Session '${sessionId}' not found.`,
            },
            404,
          );
        }
        if (query.turnId !== undefined) {
          const turnHeader = coordinator.getTurnHeader(query.turnId);
          if (turnHeader === undefined) {
            return c.json(
              {
                code: "TURN_NOT_FOUND",
                message: `Turn '${query.turnId}' not found.`,
              },
              404,
            );
          }
          if (turnHeader.sessionId !== sessionId) {
            return c.json(
              {
                code: "TURN_SESSION_MISMATCH",
                message: `Turn '${query.turnId}' belongs to session '${turnHeader.sessionId}', not '${sessionId}'.`,
                existingSessionId: turnHeader.sessionId,
                existingTurnId: query.turnId,
              },
              409,
            );
          }
        }
        if (query.follow !== "true") {
          const items =
            coordinator.getMilestones(
              sessionId,
              buildMilestonesQueryOptions(query.turnId, query),
            ) ?? [];
          return c.json({ sessionId, items }, 200);
        }
        return streamMilestonesSse(c, coordinator, {
          sessionId,
          ...(query.turnId !== undefined ? { turnId: query.turnId } : {}),
          query,
        });
      },
    )
    .get(
      "/v1/turns/:turnId/milestones",
      zValidator("param", turnIdParamSchema),
      zValidator("query", milestonesQuerySchema),
      (c) => {
        const { turnId } = c.req.valid("param");
        const query = c.req.valid("query");
        if (query.turnId !== undefined && query.turnId !== turnId) {
          return c.json(
            {
              code: "TURN_SESSION_MISMATCH",
              message: `Path turn '${turnId}' does not match query turnId '${query.turnId}'.`,
              existingTurnId: turnId,
            },
            409,
          );
        }
        const turnHeader = coordinator.getTurnHeader(turnId);
        if (turnHeader === undefined) {
          return c.json(
            {
              code: "TURN_NOT_FOUND",
              message: `Turn '${turnId}' not found.`,
            },
            404,
          );
        }
        if (query.follow !== "true") {
          const items =
            coordinator.getMilestones(
              turnHeader.sessionId,
              buildMilestonesQueryOptions(turnId, query),
            ) ?? [];
          return c.json({ sessionId: turnHeader.sessionId, items }, 200);
        }
        return streamMilestonesSse(c, coordinator, {
          sessionId: turnHeader.sessionId,
          turnId,
          query,
        });
      },
    )
    .post(
      "/v1/sessions/:sessionId/close",
      zValidator("param", sessionIdParamSchema),
      zValidator("json", closeRequestSchema),
      async (c) => {
        const { sessionId } = c.req.valid("param");
        const body = c.req.valid("json");
        const outcome = await coordinator.closeSession(sessionId, body);
        if (!outcome.ok) {
          switch (outcome.error.status) {
            case 404:
              return c.json(outcome.error.body, 404);
            case 409:
              return c.json(outcome.error.body, 409);
            case 422:
              return c.json(outcome.error.body, 422);
            case 503:
              return c.json(outcome.error.body, 503);
            case 507:
              return c.json(outcome.error.body, 507);
          }
        }
        return c.json(outcome.body, 200);
      },
    )
    .post("/v1/gc", zValidator("json", gcRequestSchema), async (c) => {
      const body = c.req.valid("json");
      const outcome = await coordinator.runGcOutcome(body);
      if (!outcome.ok) {
        switch (outcome.error.status) {
          case 404:
            return c.json(outcome.error.body, 404);
          case 409:
            return c.json(outcome.error.body, 409);
          case 422:
            return c.json(outcome.error.body, 422);
          case 503:
            return c.json(outcome.error.body, 503);
          case 507:
            return c.json(outcome.error.body, 507);
        }
      }
      return c.json(outcome.body, 200);
    })
    .get(
      "/v1/sessions/:sessionId/tools",
      zValidator("param", sessionIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (c) => {
        const { sessionId } = c.req.valid("param");
        const query = c.req.valid("query");
        const outcome = coordinator.listSessionToolCallsChecked(
          sessionId,
          query,
        );
        if (!outcome.ok) {
          return outcome.error.status === 404
            ? c.json(outcome.error.body, 404)
            : c.json(outcome.error.body, 400);
        }
        return c.json(outcome.body, 200);
      },
    )
    .get(
      "/v1/turns/:turnId/tools",
      zValidator("param", turnIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (c) => {
        const { turnId } = c.req.valid("param");
        const query = c.req.valid("query");
        const outcome = coordinator.listTurnToolCallsChecked(turnId, query);
        if (!outcome.ok) {
          return outcome.error.status === 404
            ? c.json(outcome.error.body, 404)
            : c.json(outcome.error.body, 400);
        }
        return c.json(outcome.body, 200);
      },
    )
    .get(
      "/v1/sessions/:sessionId/tool",
      zValidator("param", sessionIdParamSchema),
      zValidator("query", toolDetailQuerySchema),
      (c) => {
        const { sessionId } = c.req.valid("param");
        const { toolCallId } = c.req.valid("query");
        const outcome = coordinator.getSessionToolCallDetailChecked(
          sessionId,
          toolCallId,
        );
        if (!outcome.ok) {
          return c.json(outcome.error.body, 404);
        }
        return c.json(outcome.body, 200);
      },
    )
    .get(
      "/v1/turns/:turnId/tool",
      zValidator("param", turnIdParamSchema),
      zValidator("query", toolDetailQuerySchema),
      (c) => {
        const { turnId } = c.req.valid("param");
        const { toolCallId } = c.req.valid("query");
        const outcome = coordinator.getTurnToolCallDetailChecked(
          turnId,
          toolCallId,
        );
        if (!outcome.ok) {
          return outcome.error.status === 404
            ? c.json(outcome.error.body, 404)
            : c.json(outcome.error.body, 409);
        }
        return c.json(outcome.body, 200);
      },
    )
    .get(
      "/v1/sessions/:sessionId/transcript",
      zValidator("param", sessionIdParamSchema),
      zValidator("query", transcriptPageQuerySchema),
      (c) => {
        const { sessionId } = c.req.valid("param");
        const query = c.req.valid("query");
        const outcome = coordinator.listSessionTranscriptChecked(
          sessionId,
          query,
        );
        if (!outcome.ok) {
          if (outcome.error.status === 404) {
            return c.json(outcome.error.body, 404);
          }
          if (outcome.error.status === 409) {
            return c.json(outcome.error.body, 409);
          }
          return c.json(outcome.error.body, 400);
        }
        return c.json(outcome.body, 200);
      },
    )
    .get(
      "/v1/turns/:turnId/transcript",
      zValidator("param", turnIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (c) => {
        const { turnId } = c.req.valid("param");
        const query = c.req.valid("query");
        const outcome = coordinator.listTurnTranscriptChecked(turnId, query);
        if (!outcome.ok) {
          return outcome.error.status === 404
            ? c.json(outcome.error.body, 404)
            : c.json(outcome.error.body, 400);
        }
        return c.json(outcome.body, 200);
      },
    )
    .get(
      "/v1/transcript-entries/:entryId",
      zValidator("param", entryIdParamSchema),
      (c) => {
        const { entryId } = c.req.valid("param");
        const rawSessionId =
          c.req.query("sessionId") ?? c.req.header("x-star-session-id");
        let requestedSessionId: string | undefined;
        if (rawSessionId !== undefined) {
          const parsedSession = sessionIdSchema.safeParse(rawSessionId);
          if (!parsedSession.success) {
            return c.json(
              {
                code: "VALIDATION_ERROR" as const,
                message: "Invalid sessionId parameter.",
                issues: parsedSession.error.issues.map((issue) => ({
                  path: ["sessionId"],
                  message: issue.message,
                })),
              },
              400,
            );
          }
          requestedSessionId = parsedSession.data;
        }
        const outcome = coordinator.getTranscriptRecordChecked(
          entryId,
          requestedSessionId,
        );
        if (!outcome.ok) {
          return outcome.error.status === 404
            ? c.json(outcome.error.body, 404)
            : c.json(outcome.error.body, 409);
        }
        return c.json(outcome.body, 200);
      },
    )
    .get(
      "/v1/attachments/:attachmentId",
      zValidator("param", attachmentIdParamSchema),
      (c) => {
        const { attachmentId } = c.req.valid("param");
        const rawSessionId =
          c.req.query("sessionId") ?? c.req.header("x-star-session-id");
        let requestedSessionId: string | undefined;
        if (rawSessionId !== undefined) {
          const parsedSession = sessionIdSchema.safeParse(rawSessionId);
          if (!parsedSession.success) {
            return c.json(
              {
                code: "VALIDATION_ERROR" as const,
                message: "Invalid sessionId parameter.",
                issues: parsedSession.error.issues.map((issue) => ({
                  path: ["sessionId"],
                  message: issue.message,
                })),
              },
              400,
            );
          }
          requestedSessionId = parsedSession.data;
        }
        const outcome = coordinator.getAttachmentContentChecked(
          attachmentId,
          requestedSessionId,
        );
        if (!outcome.ok) {
          return outcome.error.status === 404
            ? c.json(outcome.error.body, 404)
            : c.json(outcome.error.body, 409);
        }
        const { found } = outcome;
        if (found.attachment.delivery === "external_reference") {
          const targetDesc =
            found.attachment.externalUri !== undefined
              ? ` (${found.attachment.externalUri})`
              : "";
          return c.json(
            {
              code: "EXTERNAL_REFERENCE_ONLY",
              reason: "external_reference_no_local_bytes",
              message: `Attachment '${attachmentId}' is recorded as an external reference${targetDesc} without locally retained bytes and was not fetched.`,
              attachment: found.attachment,
              sessionId: found.sessionId,
              ...(found.turnId !== undefined ? { turnId: found.turnId } : {}),
            },
            422,
          );
        }
        if (found.bytes === undefined) {
          return c.json(
            {
              code: "ATTACHMENT_BYTES_MISSING",
              reason: "inline_bytes_missing",
              message: `Attachment '${attachmentId}' has inline metadata, but locally retained bytes are missing.`,
              attachment: found.attachment,
              sessionId: found.sessionId,
              ...(found.turnId !== undefined ? { turnId: found.turnId } : {}),
            },
            422,
          );
        }
        const sha256 =
          found.attachment.sha256 ??
          createHash("sha256").update(found.bytes).digest("hex");
        const headers: Record<string, string> = {
          "content-type":
            found.attachment.mediaType ?? "application/octet-stream",
          "content-length": String(found.bytes.byteLength),
          "x-content-sha256": sha256,
          "x-star-session-id": found.sessionId,
        };
        if (found.attachment.mediaType !== undefined) {
          headers["x-attachment-media-type"] = found.attachment.mediaType;
        }
        if (found.attachment.originalName !== undefined) {
          headers["x-attachment-original-name"] = encodeURIComponent(
            found.attachment.originalName,
          );
        }
        return c.body(createAttachmentByteStream(found.bytes), 200, headers);
      },
    )
    .get(
      "/v1/sessions/:sessionId/ledger",
      zValidator("param", sessionIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (c) => {
        const { sessionId } = c.req.valid("param");
        const query = c.req.valid("query");
        const outcome = coordinator.listSessionLedgerChecked(sessionId, query);
        if (!outcome.ok) {
          return outcome.error.status === 404
            ? c.json(outcome.error.body, 404)
            : c.json(outcome.error.body, 400);
        }
        return c.json(outcome.body, 200);
      },
    )
    .get(
      "/v1/turns/:turnId/ledger",
      zValidator("param", turnIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (c) => {
        const { turnId } = c.req.valid("param");
        const query = c.req.valid("query");
        const outcome = coordinator.listTurnLedgerChecked(turnId, query);
        if (!outcome.ok) {
          return outcome.error.status === 404
            ? c.json(outcome.error.body, 404)
            : c.json(outcome.error.body, 400);
        }
        return c.json(outcome.body, 200);
      },
    )
    .get(
      "/v1/sessions/:sessionId/export/jsonl",
      zValidator("param", sessionIdParamSchema),
      async (c) => {
        const { sessionId } = c.req.valid("param");
        const outcome = await coordinator.prepareSessionExport(sessionId);
        if (!outcome.ok) {
          return c.json(outcome.error.body, outcome.error.status);
        }
        return c.body(createNdjsonExportStream(outcome.records), 200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          "cache-control": "no-store",
        });
      },
    )
    .onError((error, c) => {
      if (isAbortError(error) || c.req.raw.signal.aborted) {
        return new Response(null, { status: 499 });
      }
      return c.json(
        {
          code: "INTERNAL_ERROR",
          message:
            error instanceof Error ? error.message : "Internal daemon error.",
        },
        500,
      );
    });
}

export type DaemonApi = ReturnType<typeof createDaemonApp>;
