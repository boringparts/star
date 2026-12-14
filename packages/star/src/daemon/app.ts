import { createHash } from "node:crypto";

import {
  attachmentIdParamSchema,
  closeRequestSchema,
  createSessionRequestSchema,
  doctorRequestSchema,
  entryIdParamSchema,
  gcRequestSchema,
  invokeRequestSchema,
  milestonesQuerySchema,
  modelsQuerySchema,
  quotaQuerySchema,
  sendTurnRequestSchema,
  sessionIdParamSchema,
  sessionIdSchema,
  sessionListQuerySchema,
  sessionTranscriptQuerySchema,
  turnIdParamSchema,
  waitRequestSchema,
  type MilestoneEvent,
} from "@star/protocol";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";

import type { DaemonCoordinator } from "./coordinator.ts";
import { zValidator } from "./z-validator.ts";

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

/**
 * Constructs the chained Hono application for the local node `daemon` IPC API.
 * All routes validate payloads and return explicit literal HTTP status codes so
 * `hc<DaemonApi>` enforces exact client contracts at compile time.
 */
export function createDaemonApp(coordinator: DaemonCoordinator) {
  return new Hono()
    .get("/healthz", (c) =>
      c.json(
        {
          status: "ok" as const,
          pid: process.pid,
          nodeId: coordinator.nodeId,
        },
        200,
      ),
    )
    .get("/diagnostics", async (c) => {
      const diagnostics = await coordinator.getDiagnostics();
      return c.json(diagnostics, 200);
    })
    .post("/v1/doctor", zValidator("json", doctorRequestSchema), async (c) => {
      const body = c.req.valid("json");
      const result = await coordinator.doctor({
        ...(body.cwd !== undefined ? { cwd: body.cwd } : {}),
        ...(body.refresh !== undefined ? { refresh: body.refresh } : {}),
      });
      return c.json(result, 200);
    })
    .get("/v1/models", zValidator("query", modelsQuerySchema), async (c) => {
      const query = c.req.valid("query");
      const catalog = await coordinator.getModels({
        cwd: query.cwd,
        refresh: query.refresh === "true",
      });
      const archive = coordinator.getArchiveConfig();
      return c.json(
        {
          ...catalog,
          archiveMode:
            archive.ok && archive.archiveMode === "hub"
              ? ("hub" as const)
              : ("local_only" as const),
          ...(archive.ok && archive.archiveMode === "hub"
            ? { archiveHubUrl: archive.archiveHubUrl }
            : {}),
          ...(!archive.ok ? { archiveConfigError: archive.message } : {}),
        },
        200,
      );
    })
    .get("/v1/quota", zValidator("query", quotaQuerySchema), async (c) => {
      const query = c.req.valid("query");
      const quota = await coordinator.getQuota({
        refresh: query.refresh === "true",
      });
      return c.json(quota, 200);
    })
    .post(
      "/v1/sessions",
      zValidator("json", createSessionRequestSchema),
      async (c) => {
        const managedHeader = c.req.header("x-star-managed-caller");
        if (managedHeader === "1" || managedHeader === "true") {
          return c.json(
            {
              code: "MANAGED_RECURSION_FORBIDDEN",
              message:
                "Nested session creation from a star-managed session is not allowed.",
            },
            403,
          );
        }

        const body = c.req.valid("json");
        const outcome = await coordinator.createSession(body);
        if (!outcome.ok) {
          switch (outcome.error.status) {
            case 409:
              return c.json(outcome.error.body, 409);
            case 422:
              return c.json(outcome.error.body, 422);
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
        const managedHeader = c.req.header("x-star-managed-caller");
        if (managedHeader === "1" || managedHeader === "true") {
          return c.json(
            {
              code: "MANAGED_RECURSION_FORBIDDEN",
              message:
                "Nested turn dispatch from a star-managed session is not allowed.",
            },
            403,
          );
        }

        const { sessionId } = c.req.valid("param");
        const body = c.req.valid("json");
        const outcome = await coordinator.sendTurn(sessionId, body);
        if (!outcome.ok) {
          switch (outcome.error.status) {
            case 409:
              return c.json(outcome.error.body, 409);
            case 422:
              return c.json(outcome.error.body, 422);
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
        const managedHeader = c.req.header("x-star-managed-caller");
        if (managedHeader === "1" || managedHeader === "true") {
          return c.json(
            {
              code: "MANAGED_RECURSION_FORBIDDEN",
              message:
                "Nested invocation from a star-managed session is not allowed.",
            },
            403,
          );
        }

        const body = c.req.valid("json");
        const outcome = await coordinator.invoke(body);
        if (!outcome.ok) {
          switch (outcome.error.status) {
            case 409:
              return c.json(outcome.error.body, 409);
            case 422:
              return c.json(outcome.error.body, 422);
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
    .get(
      "/v1/sessions/:sessionId",
      zValidator("param", sessionIdParamSchema),
      async (c) => {
        const { sessionId } = c.req.valid("param");
        const detail = await coordinator.getSessionDetailLive(sessionId);
        if (detail === undefined) {
          return c.json(
            {
              code: "SESSION_NOT_FOUND",
              message: `Session '${sessionId}' not found.`,
            },
            404,
          );
        }
        return c.json(detail, 200);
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
    .get(
      "/v1/turns/:turnId",
      zValidator("param", turnIdParamSchema),
      async (c) => {
        const { turnId } = c.req.valid("param");
        const detail = await coordinator.getTurnDetailLive(turnId);
        if (detail === undefined) {
          return c.json(
            {
              code: "TURN_NOT_FOUND",
              message: `Turn '${turnId}' not found.`,
            },
            404,
          );
        }
        return c.json(detail, 200);
      },
    )
    .post(
      "/v1/turns/wait",
      zValidator("json", waitRequestSchema),
      async (c) => {
        const body = c.req.valid("json");
        const outcome = await coordinator.waitForTurns(body, c.req.raw.signal);
        if (!outcome.ok) {
          return c.json(outcome.error.body, 404);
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
        const outcome = await coordinator.interruptByTarget(sessionId);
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
        const session = coordinator.getSession(sessionId);
        if (session === undefined) {
          return c.json(
            {
              code: "SESSION_NOT_FOUND",
              message: `Session '${sessionId}' not found.`,
            },
            404,
          );
        }

        const milestoneQuery =
          query.afterSeq !== undefined
            ? { afterSeq: query.afterSeq }
            : { tail: query.tail ?? 50 };

        if (query.follow !== "true") {
          const items =
            coordinator.getMilestones(sessionId, milestoneQuery) ?? [];
          return c.json({ sessionId, items }, 200);
        }

        return streamSSE(c, async (stream) => {
          const queue: MilestoneEvent[] = [];
          let notifyQueue: (() => void) | undefined;
          let closed = false;

          const unsubscribe = coordinator.subscribeMilestones(
            sessionId,
            (event) => {
              queue.push(event);
              notifyQueue?.();
            },
          );

          stream.onAbort(() => {
            closed = true;
            unsubscribe();
            notifyQueue?.();
          });

          try {
            const initial =
              coordinator.getMilestones(sessionId, milestoneQuery) ?? [];

            let lastSeq = query.afterSeq ?? 0;
            for (const item of initial) {
              if (closed) break;
              if (item.sequence <= lastSeq) continue;
              await stream.writeSSE({
                id: String(item.sequence),
                event: "milestone",
                data: JSON.stringify(item),
              });
              lastSeq = item.sequence;
              if (item.kind === "session.closed") {
                return;
              }
            }

            if (session.lifecycle !== "open") {
              return;
            }

            const isClosed = () => closed;
            while (!isClosed()) {
              while (queue.length > 0 && !isClosed()) {
                const next = queue.shift()!;
                if (next.sequence <= lastSeq) continue;
                await stream.writeSSE({
                  id: String(next.sequence),
                  event: "milestone",
                  data: JSON.stringify(next),
                });
                lastSeq = next.sequence;
                if (next.kind === "session.closed") {
                  return;
                }
              }

              const currentSession = coordinator.getSession(sessionId);
              if (
                currentSession === undefined ||
                currentSession.lifecycle !== "open"
              ) {
                break;
              }

              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 15_000);
                notifyQueue = () => {
                  clearTimeout(timer);
                  notifyQueue = undefined;
                  resolve();
                };
              });
            }
          } finally {
            closed = true;
            unsubscribe();
          }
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
          return outcome.error.status === 404
            ? c.json(outcome.error.body, 404)
            : c.json(outcome.error.body, 409);
        }
        return c.json(outcome.body, 200);
      },
    )
    .post("/v1/gc", zValidator("json", gcRequestSchema), async (c) => {
      const body = c.req.valid("json");
      const outcome = await coordinator.runGcOutcome(body);
      if (!outcome.ok) {
        return c.json(outcome.error.body, 409);
      }
      return c.json(outcome.body, 200);
    })
    .get(
      "/v1/sessions/:sessionId/transcript",
      zValidator("param", sessionIdParamSchema),
      zValidator("query", sessionTranscriptQuerySchema),
      (c) => {
        const { sessionId } = c.req.valid("param");
        const { turnId } = c.req.valid("query");
        const outcome = coordinator.getSessionTranscriptChecked(
          sessionId,
          turnId,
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
      (c) => {
        const { sessionId } = c.req.valid("param");
        const ledger = coordinator.getSessionLedger(sessionId);
        if (ledger === undefined) {
          return c.json(
            {
              code: "SESSION_NOT_FOUND",
              message: `Session '${sessionId}' not found.`,
            },
            404,
          );
        }
        return c.json(ledger, 200);
      },
    );
}

export type DaemonApi = ReturnType<typeof createDaemonApp>;
