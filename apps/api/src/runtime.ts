import {
  attachmentIdParamSchema,
  entryIdParamSchema,
  factIdParamSchema,
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubExecutionWindowQuerySchema,
  hubExportExecutionQuerySchema,
  hubExportTicketsQuerySchema,
  hubGraphTicketsQuerySchema,
  hubIngestBatchRequestSchema,
  hubMilestonesQuerySchema,
  hubModelsQuerySchema,
  hubNodesQuerySchema,
  hubOriginTicketChangesQuerySchema,
  hubQuotasQuerySchema,
  hubSessionsQuerySchema,
  hubTicketGraphsQuerySchema,
  hubTicketHistoryQuerySchema,
  hubTicketObservationDetailQuerySchema,
  hubTicketObservationsQuerySchema,
  nodeIdParamSchema,
  paginationQuerySchema,
  sessionIdParamSchema,
  ticketGraphIdParamSchema,
  ticketGraphTicketParamSchema,
  toolDetailQuerySchema,
  toolHistoryQuerySchema,
  turnIdParamSchema,
} from "@star/protocol";
import { createNdjsonExportStream } from "@star/protocol/export-delivery";
import type { Context } from "hono";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";

import { createTokenAuthMiddleware } from "./auth.ts";
import { InvalidCursorError, type HubStorage } from "./storage.ts";
import { zValidator } from "./z-validator.ts";

export type HubAppOptions = {
  readonly storage: HubStorage;
  readonly ingestToken: string;
  readonly readToken: string;
};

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

function mapCursorErrorResponse(context: Context, error: unknown) {
  if (error instanceof InvalidCursorError) {
    return context.json(
      {
        code: "VALIDATION_ERROR" as const,
        message: error.message,
      },
      400,
    );
  }
  throw error;
}

function jsonWithCursorGuard<T>(context: Context, load: () => T) {
  try {
    return context.json(load(), 200);
  } catch (error) {
    return mapCursorErrorResponse(context, error);
  }
}

/**
 * Constructs the chained Hono application for the Hub HTTP archive API.
 * All routes validate payloads with Zod and return explicit literal HTTP
 * status codes so `@star/api/rpc` (`HubApi`) preserves strict `hc<HubApi>` types.
 */
export function createHubApp(options: HubAppOptions) {
  const { storage } = options;
  const ingestToken = options.ingestToken.trim();
  const readToken = options.readToken.trim();
  if (ingestToken.length === 0) {
    throw new Error("Hub ingestToken must be a non-empty string.");
  }
  if (readToken.length === 0) {
    throw new Error("Hub readToken must be a non-empty string.");
  }
  if (ingestToken === readToken) {
    throw new Error("Hub ingestToken and readToken must be distinct.");
  }

  const requireIngestAuth = createTokenAuthMiddleware({
    requiredRole: "ingest",
    ingestToken,
    readToken,
  });
  const requireReadAuth = createTokenAuthMiddleware({
    requiredRole: "read",
    ingestToken,
    readToken,
  });

  return new Hono()
    .use("*", async (context, next) => {
      await next();
      context.header(HUB_ARCHIVE_PROTOCOL_HEADER, HUB_ARCHIVE_PROTOCOL_VERSION);
    })
    .notFound((context) =>
      context.json(
        {
          code: "NOT_FOUND" as const,
          message: "Endpoint not found.",
        },
        404,
        {
          [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
        },
      ),
    )
    .onError((error, context) => {
      if (error instanceof HTTPException && error.status === 400) {
        return context.json(
          {
            code: "VALIDATION_ERROR" as const,
            message: error.message || "Malformed request.",
          },
          400,
          {
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          },
        );
      }
      return context.json(
        {
          code: "INTERNAL_ERROR" as const,
          message: "Internal server error.",
        },
        500,
        {
          [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
        },
      );
    })
    .get("/healthz", (context) => context.json({ status: "ok" as const }, 200))
    .post(
      "/api/v2/ingest/batch",
      requireIngestAuth,
      async (context, next) => {
        const requestProtocol = context.req.header(HUB_ARCHIVE_PROTOCOL_HEADER);
        if (
          requestProtocol !== undefined &&
          requestProtocol.trim() !== HUB_ARCHIVE_PROTOCOL_VERSION
        ) {
          return context.json(
            {
              code: "PROTOCOL_INCOMPATIBLE" as const,
              message: `Unsupported '${HUB_ARCHIVE_PROTOCOL_HEADER}' request header value '${requestProtocol.trim()}' (expected '${HUB_ARCHIVE_PROTOCOL_VERSION}'). Upgrade the node or send archive protocol v${HUB_ARCHIVE_PROTOCOL_VERSION}.`,
            },
            400,
          );
        }
        await next();
        return undefined;
      },
      zValidator("json", hubIngestBatchRequestSchema),
      (context) => {
        const body = context.req.valid("json");
        const outcome = storage.ingestBatch(body);
        if (!outcome.ok) {
          return context.json(
            {
              code: "VALIDATION_ERROR" as const,
              message: outcome.message,
            },
            400,
          );
        }
        if (outcome.ack.conflicts.length > 0) {
          return context.json(outcome.ack, 409);
        }
        return context.json(outcome.ack, 200);
      },
    )
    .get("/api/v2/diagnostics", requireReadAuth, (context) =>
      context.json(storage.getDiagnostics(), 200),
    )
    .get(
      "/api/v2/nodes",
      requireReadAuth,
      zValidator("query", hubNodesQuerySchema),
      (context) => {
        const query = context.req.valid("query");
        return jsonWithCursorGuard(context, () => storage.listNodes(query));
      },
    )
    .get(
      "/api/v2/models",
      requireReadAuth,
      zValidator("query", hubModelsQuerySchema),
      (context) => {
        const query = context.req.valid("query");
        return jsonWithCursorGuard(context, () => storage.listModels(query));
      },
    )
    .get(
      "/api/v2/quotas",
      requireReadAuth,
      zValidator("query", hubQuotasQuerySchema),
      (context) => {
        const query = context.req.valid("query");
        return jsonWithCursorGuard(context, () => storage.listQuotas(query));
      },
    )
    .get(
      "/api/v2/sessions",
      requireReadAuth,
      zValidator("query", hubSessionsQuerySchema),
      (context) => {
        const query = context.req.valid("query");
        return jsonWithCursorGuard(context, () => storage.listSessions(query));
      },
    )
    .get(
      "/api/v2/export/tickets",
      requireReadAuth,
      zValidator("query", hubExportTicketsQuerySchema),
      (context) => {
        const query = context.req.valid("query");
        const stream = createNdjsonExportStream(
          storage.iterateTicketExportRecords(query),
        );
        return context.body(stream, 200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          "cache-control": "no-store",
        });
      },
    )
    .get(
      "/api/v2/export/ticket-graph/:ticketGraphId",
      requireReadAuth,
      zValidator("param", ticketGraphIdParamSchema),
      (context) => {
        const { ticketGraphId } = context.req.valid("param");
        if (!storage.hasTicketGraph(ticketGraphId)) {
          return context.json(
            {
              code: "TICKET_GRAPH_NOT_FOUND",
              message: `Ticket graph '${ticketGraphId}' not found.`,
            },
            404,
          );
        }
        const stream = createNdjsonExportStream(
          storage.iterateTicketGraphExportRecords(ticketGraphId),
        );
        return context.body(stream, 200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          "cache-control": "no-store",
        });
      },
    )
    .get(
      "/api/v2/execution-events",
      requireReadAuth,
      zValidator("query", hubExecutionWindowQuerySchema),
      (context) => {
        const query = context.req.valid("query");
        return jsonWithCursorGuard(context, () =>
          storage.listExecutionEvents(query),
        );
      },
    )
    .get(
      "/api/v2/export/execution",
      requireReadAuth,
      zValidator("query", hubExportExecutionQuerySchema),
      (context) => {
        const query = context.req.valid("query");
        const stream = createNdjsonExportStream(
          storage.iterateExecutionExportRecords(query),
        );
        return context.body(stream, 200, {
          "content-type": "application/x-ndjson; charset=utf-8",
          "cache-control": "no-store",
        });
      },
    )
    .get(
      "/api/v2/nodes/:nodeId",
      requireReadAuth,
      zValidator("param", nodeIdParamSchema),
      (context) => {
        const { nodeId } = context.req.valid("param");
        const detail = storage.getNodeDetail(nodeId);
        if (detail === undefined) {
          return context.json(
            {
              code: "NODE_NOT_FOUND",
              message: `Node '${nodeId}' not found.`,
            },
            404,
          );
        }
        return context.json(detail, 200);
      },
    )
    .get(
      "/api/v2/sessions/:sessionId/history",
      requireReadAuth,
      zValidator("param", sessionIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (context) => {
        const { sessionId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const page = storage.listSessionHistory(sessionId, query);
          if (page === undefined) {
            return context.json(
              {
                code: "SESSION_NOT_FOUND",
                message: `Session '${sessionId}' not found.`,
              },
              404,
            );
          }
          return context.json(page, 200);
        } catch (error) {
          return mapCursorErrorResponse(context, error);
        }
      },
    )
    .get(
      "/api/v2/sessions/:sessionId/dispatched",
      requireReadAuth,
      zValidator("param", sessionIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (context) => {
        const { sessionId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const page = storage.listSessionDispatched(sessionId, query);
          if (page === undefined) {
            return context.json(
              {
                code: "SESSION_NOT_FOUND",
                message: `Session '${sessionId}' not found.`,
              },
              404,
            );
          }
          return context.json(page, 200);
        } catch (error) {
          return mapCursorErrorResponse(context, error);
        }
      },
    )
    .get(
      "/api/v2/sessions/:sessionId/turns",
      requireReadAuth,
      zValidator("param", sessionIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (context) => {
        const { sessionId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const page = storage.listTurns(sessionId, query);
          if (page === undefined) {
            return context.json(
              {
                code: "SESSION_NOT_FOUND",
                message: `Session '${sessionId}' not found.`,
              },
              404,
            );
          }
          return context.json(page, 200);
        } catch (error) {
          return mapCursorErrorResponse(context, error);
        }
      },
    )
    .get(
      "/api/v2/sessions/:sessionId",
      requireReadAuth,
      zValidator("param", sessionIdParamSchema),
      (context) => {
        const { sessionId } = context.req.valid("param");
        const detail = storage.getSessionDetail(sessionId);
        if (detail === undefined) {
          return context.json(
            {
              code: "SESSION_NOT_FOUND",
              message: `Session '${sessionId}' not found.`,
            },
            404,
          );
        }
        return context.json(detail, 200);
      },
    )
    .get(
      "/api/v2/turns/:turnId/history",
      requireReadAuth,
      zValidator("param", turnIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (context) => {
        const { turnId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const page = storage.listTurnHistory(turnId, query);
          if (page === undefined) {
            return context.json(
              {
                code: "TURN_NOT_FOUND",
                message: `Turn '${turnId}' not found.`,
              },
              404,
            );
          }
          return context.json(page, 200);
        } catch (error) {
          return mapCursorErrorResponse(context, error);
        }
      },
    )
    .get(
      "/api/v2/turns/:turnId/dispatched",
      requireReadAuth,
      zValidator("param", turnIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (context) => {
        const { turnId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const page = storage.listTurnDispatched(turnId, query);
          if (page === undefined) {
            return context.json(
              {
                code: "TURN_NOT_FOUND",
                message: `Turn '${turnId}' not found.`,
              },
              404,
            );
          }
          return context.json(page, 200);
        } catch (error) {
          return mapCursorErrorResponse(context, error);
        }
      },
    )
    .get(
      "/api/v2/turns/:turnId",
      requireReadAuth,
      zValidator("param", turnIdParamSchema),
      (context) => {
        const { turnId } = context.req.valid("param");
        const detail = storage.getTurnDetail(turnId);
        if (detail === undefined) {
          return context.json(
            {
              code: "TURN_NOT_FOUND",
              message: `Turn '${turnId}' not found.`,
            },
            404,
          );
        }
        return context.json(detail, 200);
      },
    )
    .get(
      "/api/v2/sessions/:sessionId/ledger",
      requireReadAuth,
      zValidator("param", sessionIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (context) => {
        const { sessionId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const page = storage.listSessionLedger(sessionId, query);
          if (page === undefined) {
            return context.json(
              {
                code: "SESSION_NOT_FOUND",
                message: `Session '${sessionId}' not found.`,
              },
              404,
            );
          }
          return context.json(page, 200);
        } catch (error) {
          if (error instanceof InvalidCursorError) {
            return context.json(
              {
                code: "VALIDATION_ERROR" as const,
                message: error.message,
              },
              400,
            );
          }
          throw error;
        }
      },
    )
    .get(
      "/api/v2/turns/:turnId/ledger",
      requireReadAuth,
      zValidator("param", turnIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (context) => {
        const { turnId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const page = storage.listTurnLedger(turnId, query);
          if (page === undefined) {
            return context.json(
              {
                code: "TURN_NOT_FOUND",
                message: `Turn '${turnId}' not found.`,
              },
              404,
            );
          }
          return context.json(page, 200);
        } catch (error) {
          if (error instanceof InvalidCursorError) {
            return context.json(
              {
                code: "VALIDATION_ERROR" as const,
                message: error.message,
              },
              400,
            );
          }
          throw error;
        }
      },
    )
    .get(
      "/api/v2/sessions/:sessionId/milestones",
      requireReadAuth,
      zValidator("param", sessionIdParamSchema),
      zValidator("query", hubMilestonesQuerySchema),
      (context) => {
        const { sessionId } = context.req.valid("param");
        const query = context.req.valid("query");
        const response = storage.getSessionMilestones(sessionId, query);
        if (response === undefined) {
          return context.json(
            {
              code: "SESSION_NOT_FOUND",
              message: `Session '${sessionId}' not found.`,
            },
            404,
          );
        }
        return context.json(response, 200);
      },
    )
    .get(
      "/api/v2/turns/:turnId/milestones",
      requireReadAuth,
      zValidator("param", turnIdParamSchema),
      zValidator("query", hubMilestonesQuerySchema),
      (context) => {
        const { turnId } = context.req.valid("param");
        const query = context.req.valid("query");
        const response = storage.getTurnMilestones(turnId, query);
        if (response === undefined) {
          return context.json(
            {
              code: "TURN_NOT_FOUND",
              message: `Turn '${turnId}' not found.`,
            },
            404,
          );
        }
        return context.json(response, 200);
      },
    )
    .get(
      "/api/v2/sessions/:sessionId/tools",
      requireReadAuth,
      zValidator("param", sessionIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (context) => {
        const { sessionId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const page = storage.listSessionToolCalls(sessionId, query);
          if (page === undefined) {
            return context.json(
              {
                code: "SESSION_NOT_FOUND",
                message: `Session '${sessionId}' not found.`,
              },
              404,
            );
          }
          return context.json(page, 200);
        } catch (error) {
          if (error instanceof InvalidCursorError) {
            return context.json(
              {
                code: "VALIDATION_ERROR" as const,
                message: error.message,
              },
              400,
            );
          }
          throw error;
        }
      },
    )
    .get(
      "/api/v2/turns/:turnId/tools",
      requireReadAuth,
      zValidator("param", turnIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (context) => {
        const { turnId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const page = storage.listTurnToolCalls(turnId, query);
          if (page === undefined) {
            return context.json(
              {
                code: "TURN_NOT_FOUND",
                message: `Turn '${turnId}' not found.`,
              },
              404,
            );
          }
          return context.json(page, 200);
        } catch (error) {
          if (error instanceof InvalidCursorError) {
            return context.json(
              {
                code: "VALIDATION_ERROR" as const,
                message: error.message,
              },
              400,
            );
          }
          throw error;
        }
      },
    )
    .get(
      "/api/v2/sessions/:sessionId/tool",
      requireReadAuth,
      zValidator("param", sessionIdParamSchema),
      zValidator("query", toolDetailQuerySchema),
      (context) => {
        const { sessionId } = context.req.valid("param");
        const { toolCallId } = context.req.valid("query");
        const outcome = storage.getSessionToolCallDetail(sessionId, toolCallId);
        if (outcome.kind === "session_not_found") {
          return context.json(
            {
              code: "SESSION_NOT_FOUND",
              message: `Session '${sessionId}' not found.`,
            },
            404,
          );
        }
        if (outcome.kind === "tool_call_not_found") {
          return context.json(
            {
              code: "TOOL_CALL_NOT_FOUND",
              message: `Tool call '${toolCallId}' not found in session '${sessionId}'.`,
            },
            404,
          );
        }
        if (outcome.kind !== "ok") {
          return context.json(
            {
              code: "TOOL_CALL_NOT_FOUND",
              message: `Tool call '${toolCallId}' not found in session '${sessionId}'.`,
            },
            404,
          );
        }
        return context.json(outcome.detail, 200);
      },
    )
    .get(
      "/api/v2/turns/:turnId/tool",
      requireReadAuth,
      zValidator("param", turnIdParamSchema),
      zValidator("query", toolDetailQuerySchema),
      (context) => {
        const { turnId } = context.req.valid("param");
        const { toolCallId } = context.req.valid("query");
        const outcome = storage.getTurnToolCallDetail(turnId, toolCallId);
        if (outcome.kind === "turn_not_found") {
          return context.json(
            {
              code: "TURN_NOT_FOUND",
              message: `Turn '${turnId}' not found.`,
            },
            404,
          );
        }
        if (outcome.kind === "tool_call_not_found") {
          return context.json(
            {
              code: "TOOL_CALL_NOT_FOUND",
              message: `Tool call '${toolCallId}' not found in turn '${turnId}'.`,
            },
            404,
          );
        }
        if (outcome.kind === "turn_mismatch") {
          return context.json(
            {
              code: "TOOL_CALL_TURN_MISMATCH",
              message: `Tool call '${toolCallId}' belongs to turn '${outcome.actualTurnId}', not '${turnId}'.`,
            },
            409,
          );
        }
        if (outcome.kind !== "ok") {
          return context.json(
            {
              code: "TURN_NOT_FOUND",
              message: `Turn '${turnId}' not found.`,
            },
            404,
          );
        }
        return context.json(outcome.detail, 200);
      },
    )
    .get(
      "/api/v2/sessions/:sessionId/tool/history",
      requireReadAuth,
      zValidator("param", sessionIdParamSchema),
      zValidator("query", toolHistoryQuerySchema),
      (context) => {
        const { sessionId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const outcome = storage.getSessionToolCallHistory(sessionId, query);
          if (outcome.kind === "session_not_found") {
            return context.json(
              {
                code: "SESSION_NOT_FOUND",
                message: `Session '${sessionId}' not found.`,
              },
              404,
            );
          }
          if (outcome.kind === "tool_call_not_found") {
            return context.json(
              {
                code: "TOOL_CALL_NOT_FOUND",
                message: `Tool call '${query.toolCallId}' not found in session '${sessionId}'.`,
              },
              404,
            );
          }
          if (outcome.kind !== "ok") {
            return context.json(
              {
                code: "TOOL_CALL_NOT_FOUND",
                message: `Tool call '${query.toolCallId}' not found in session '${sessionId}'.`,
              },
              404,
            );
          }
          return context.json(outcome.page, 200);
        } catch (error) {
          return mapCursorErrorResponse(context, error);
        }
      },
    )
    .get(
      "/api/v2/turns/:turnId/tool/history",
      requireReadAuth,
      zValidator("param", turnIdParamSchema),
      zValidator("query", toolHistoryQuerySchema),
      (context) => {
        const { turnId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const outcome = storage.getTurnToolCallHistory(turnId, query);
          if (outcome.kind === "turn_not_found") {
            return context.json(
              {
                code: "TURN_NOT_FOUND",
                message: `Turn '${turnId}' not found.`,
              },
              404,
            );
          }
          if (outcome.kind === "tool_call_not_found") {
            return context.json(
              {
                code: "TOOL_CALL_NOT_FOUND",
                message: `Tool call '${query.toolCallId}' not found in turn '${turnId}'.`,
              },
              404,
            );
          }
          if (outcome.kind === "turn_mismatch") {
            return context.json(
              {
                code: "TOOL_CALL_TURN_MISMATCH",
                message: `Tool call '${query.toolCallId}' belongs to turn '${outcome.actualTurnId}', not '${turnId}'.`,
              },
              409,
            );
          }
          if (outcome.kind !== "ok") {
            return context.json(
              {
                code: "TURN_NOT_FOUND",
                message: `Turn '${turnId}' not found.`,
              },
              404,
            );
          }
          return context.json(outcome.page, 200);
        } catch (error) {
          return mapCursorErrorResponse(context, error);
        }
      },
    )
    .get(
      "/api/v2/sessions/:sessionId/transcript",
      requireReadAuth,
      zValidator("param", sessionIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (context) => {
        const { sessionId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const page = storage.listSessionTranscript(sessionId, query);
          if (page === undefined) {
            return context.json(
              {
                code: "SESSION_NOT_FOUND",
                message: `Session '${sessionId}' not found.`,
              },
              404,
            );
          }
          return context.json(page, 200);
        } catch (error) {
          if (error instanceof InvalidCursorError) {
            return context.json(
              {
                code: "VALIDATION_ERROR" as const,
                message: error.message,
              },
              400,
            );
          }
          throw error;
        }
      },
    )
    .get(
      "/api/v2/turns/:turnId/transcript",
      requireReadAuth,
      zValidator("param", turnIdParamSchema),
      zValidator("query", paginationQuerySchema),
      (context) => {
        const { turnId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const page = storage.listTurnTranscript(turnId, query);
          if (page === undefined) {
            return context.json(
              {
                code: "TURN_NOT_FOUND",
                message: `Turn '${turnId}' not found.`,
              },
              404,
            );
          }
          return context.json(page, 200);
        } catch (error) {
          if (error instanceof InvalidCursorError) {
            return context.json(
              {
                code: "VALIDATION_ERROR" as const,
                message: error.message,
              },
              400,
            );
          }
          throw error;
        }
      },
    )
    .get(
      "/api/v2/transcript-entries/:entryId",
      requireReadAuth,
      zValidator("param", entryIdParamSchema),
      (context) => {
        const { entryId } = context.req.valid("param");
        const record = storage.getTranscriptRecord(entryId);
        if (record === undefined) {
          return context.json(
            {
              code: "TRANSCRIPT_ENTRY_NOT_FOUND",
              message: `Transcript entry '${entryId}' not found.`,
            },
            404,
          );
        }
        return context.json(record, 200);
      },
    )
    .get(
      "/api/v2/attachments/:attachmentId",
      requireReadAuth,
      zValidator("param", attachmentIdParamSchema),
      (context) => {
        const { attachmentId } = context.req.valid("param");
        const found = storage.getAttachmentContent(attachmentId);
        if (found === undefined) {
          return context.json(
            {
              code: "ATTACHMENT_NOT_FOUND",
              message: `Attachment '${attachmentId}' not found.`,
            },
            404,
          );
        }
        if (
          found.attachment.delivery === "external_reference" ||
          found.bytes === undefined
        ) {
          return context.json(
            {
              code: "EXTERNAL_REFERENCE_ONLY",
              message:
                "Attachment is recorded as an external reference without inline bytes.",
            },
            422,
          );
        }
        const headers: Record<string, string> = {
          "content-type":
            found.attachment.mediaType ?? "application/octet-stream",
          "content-length": String(found.bytes.byteLength),
        };
        if (found.attachment.sha256 !== undefined) {
          headers["x-content-sha256"] = found.attachment.sha256;
        }
        return context.body(
          createAttachmentByteStream(found.bytes),
          200,
          headers,
        );
      },
    )
    .get(
      "/api/v2/ticket-graphs",
      requireReadAuth,
      zValidator("query", hubTicketGraphsQuerySchema),
      (context) => {
        const query = context.req.valid("query");
        return jsonWithCursorGuard(context, () =>
          storage.listTicketGraphs(query),
        );
      },
    )
    .get(
      "/api/v2/ticket-graphs/:ticketGraphId/tickets",
      requireReadAuth,
      zValidator("param", ticketGraphIdParamSchema),
      zValidator("query", hubGraphTicketsQuerySchema),
      (context) => {
        const { ticketGraphId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const page = storage.listGraphTickets(ticketGraphId, query);
          if (page === undefined) {
            return context.json(
              {
                code: "TICKET_GRAPH_NOT_FOUND",
                message: `Ticket graph '${ticketGraphId}' not found.`,
              },
              404,
            );
          }
          return context.json(page, 200);
        } catch (error) {
          return mapCursorErrorResponse(context, error);
        }
      },
    )
    .get(
      "/api/v2/ticket-graphs/:ticketGraphId/tickets/:ticketId/history",
      requireReadAuth,
      zValidator("param", ticketGraphTicketParamSchema),
      zValidator("query", hubTicketHistoryQuerySchema),
      (context) => {
        const { ticketGraphId, ticketId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const page = storage.listTicketHistory(
            ticketGraphId,
            ticketId,
            query,
          );
          if (page === undefined) {
            return context.json(
              {
                code: "TICKET_NOT_FOUND",
                message: `Ticket '${ticketId}' in graph '${ticketGraphId}' not found.`,
              },
              404,
            );
          }
          return context.json(page, 200);
        } catch (error) {
          return mapCursorErrorResponse(context, error);
        }
      },
    )
    .get(
      "/api/v2/ticket-observations",
      requireReadAuth,
      zValidator("query", hubTicketObservationsQuerySchema),
      (context) => {
        const query = context.req.valid("query");
        return jsonWithCursorGuard(context, () =>
          storage.listTicketObservations(query),
        );
      },
    )
    .get(
      "/api/v2/ticket-observations/:factId",
      requireReadAuth,
      zValidator("param", factIdParamSchema),
      zValidator("query", hubTicketObservationDetailQuerySchema),
      (context) => {
        const { factId } = context.req.valid("param");
        const query = context.req.valid("query");
        const detail = storage.getTicketObservationDetail(factId, {
          includeContent: query.includeContent === "true",
        });
        if (detail === undefined) {
          return context.json(
            {
              code: "TICKET_OBSERVATION_NOT_FOUND",
              message: `Ticket observation '${factId}' not found.`,
            },
            404,
          );
        }
        return context.json(detail, 200);
      },
    )
    .get(
      "/api/v2/turns/:turnId/ticket-changes",
      requireReadAuth,
      zValidator("param", turnIdParamSchema),
      zValidator("query", hubOriginTicketChangesQuerySchema),
      (context) => {
        const { turnId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const page = storage.listOriginTicketChanges("turn", turnId, query);
          if (page === undefined) {
            return context.json(
              {
                code: "TURN_NOT_FOUND",
                message: `Turn '${turnId}' not found.`,
              },
              404,
            );
          }
          return context.json(page, 200);
        } catch (error) {
          return mapCursorErrorResponse(context, error);
        }
      },
    )
    .get(
      "/api/v2/sessions/:sessionId/ticket-changes",
      requireReadAuth,
      zValidator("param", sessionIdParamSchema),
      zValidator("query", hubOriginTicketChangesQuerySchema),
      (context) => {
        const { sessionId } = context.req.valid("param");
        const query = context.req.valid("query");
        try {
          const page = storage.listOriginTicketChanges(
            "session",
            sessionId,
            query,
          );
          if (page === undefined) {
            return context.json(
              {
                code: "SESSION_NOT_FOUND",
                message: `Session '${sessionId}' not found.`,
              },
              404,
            );
          }
          return context.json(page, 200);
        } catch (error) {
          return mapCursorErrorResponse(context, error);
        }
      },
    );
}

export type HubApp = ReturnType<typeof createHubApp>;
