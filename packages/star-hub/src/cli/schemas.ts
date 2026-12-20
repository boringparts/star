import {
  agentSessionSummaryStatusSchema,
  archiveExportOutputSchema,
  entryIdSchema,
  factIdSchema,
  harnessSchema,
  hubDiagnosticsSchema,
  hubDispatchedPageResponseSchema,
  hubExecutionEventsPageResponseSchema,
  hubGraphTicketsPageResponseSchema,
  hubModelsResponseSchema,
  hubNodeDetailResponseSchema,
  hubNodesResponseSchema,
  hubOriginTicketChangesPageResponseSchema,
  hubQuotasResponseSchema,
  hubSessionDetailResponseSchema,
  hubSessionHistoryPageResponseSchema,
  hubSessionsResponseSchema,
  hubTicketGraphsPageResponseSchema,
  hubTicketHistoryPageResponseSchema,
  hubTicketObservationDetailResponseSchema,
  hubTicketObservationsPageResponseSchema,
  hubToolCallHistoryPageResponseSchema,
  hubTurnDetailResponseSchema,
  hubTurnHistoryPageResponseSchema,
  isoTimestampSchema,
  ledgerPageResponseSchema,
  MAX_MILESTONE_AFTER_SEQ,
  MAX_MILESTONES_TAIL,
  milestoneEventSchema,
  modelSchema,
  nodeIdSchema,
  providerSchema,
  sessionIdSchema,
  ticketGraphIdSchema,
  ticketIdSchema,
  ticketObservationOperationSchema,
  toolCallDetailResponseSchema,
  toolCallIdSchema,
  toolsPageResponseSchema,
  transcriptPageResponseSchema,
  transcriptRecordSchema,
  turnIdSchema,
  turnsPageResponseSchema,
  urlSafeIdSchema,
  attachmentIdSchema,
} from "@star/protocol";
import { z } from "zod";

const positiveIntStringSchema = z
  .string()
  .regex(/^[1-9]\d*$/u, "Must be a positive integer.");

const connectionInputShape = {
  hubUrl: z.string().trim().min(1).optional(),
  token: z.string().trim().min(1).optional(),
};

export const nodesInputSchema = z.object({
  node: nodeIdSchema.optional(),
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const nodeDetailInputSchema = z.object({
  nodeId: nodeIdSchema,
  ...connectionInputShape,
});

export const modelsInputSchema = z.object({
  node: nodeIdSchema.optional(),
  harness: harnessSchema.optional(),
  provider: providerSchema.optional(),
  model: modelSchema.optional(),
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const quotasInputSchema = z.object({
  node: nodeIdSchema.optional(),
  harness: harnessSchema.optional(),
  from: isoTimestampSchema.optional(),
  to: isoTimestampSchema.optional(),
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const sessionsInputSchema = z.object({
  node: nodeIdSchema.optional(),
  status: agentSessionSummaryStatusSchema.optional(),
  harness: harnessSchema.optional(),
  provider: providerSchema.optional(),
  model: modelSchema.optional(),
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const turnsInputSchema = z.object({
  sessionId: sessionIdSchema,
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const sessionDetailInputSchema = z.object({
  sessionId: sessionIdSchema,
  ...connectionInputShape,
});

export const sessionHistoryInputSchema = z.object({
  sessionId: sessionIdSchema,
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const turnDetailInputSchema = z.object({
  turnId: turnIdSchema,
  ...connectionInputShape,
});

export const turnHistoryInputSchema = z.object({
  turnId: turnIdSchema,
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const dispatchedInputSchema = z.object({
  id: urlSafeIdSchema,
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const ledgerInputSchema = z.object({
  id: urlSafeIdSchema,
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const logsInputSchema = z.object({
  id: urlSafeIdSchema,
  tail: z
    .string()
    .regex(/^[1-9]\d*$/u, "Must be a positive integer.")
    .refine(
      (value) => {
        const parsed = Number(value);
        return (
          Number.isSafeInteger(parsed) &&
          parsed >= 1 &&
          parsed <= MAX_MILESTONES_TAIL
        );
      },
      `Must be an integer between 1 and ${String(MAX_MILESTONES_TAIL)}.`,
    )
    .optional(),
  afterSeq: z
    .string()
    .regex(/^\d+$/u, "Must be a non-negative integer.")
    .refine((value) => {
      const parsed = Number(value);
      return (
        Number.isSafeInteger(parsed) &&
        parsed >= 0 &&
        parsed <= MAX_MILESTONE_AFTER_SEQ
      );
    }, "Must be a non-negative safe integer.")
    .optional(),
  ...connectionInputShape,
});

export const milestoneRecordSchema = milestoneEventSchema;
export const toolsInputSchema = z.object({
  id: urlSafeIdSchema,
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const toolInputSchema = z.object({
  id: urlSafeIdSchema,
  toolCallId: toolCallIdSchema,
  ...connectionInputShape,
});

export const toolHistoryInputSchema = z.object({
  id: urlSafeIdSchema,
  toolCallId: toolCallIdSchema,
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const transcriptInputSchema = z.object({
  id: urlSafeIdSchema,
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const entryDetailInputSchema = z.object({
  entryId: entryIdSchema,
  ...connectionInputShape,
});

export const attachmentDownloadInputSchema = z.object({
  attachmentId: attachmentIdSchema,
  out: z.string().trim().min(1),
  ...connectionInputShape,
});

export const diagnosticsInputSchema = z.object({
  ...connectionInputShape,
});

export const executionEventsInputSchema = z.object({
  node: nodeIdSchema.optional(),
  session: sessionIdSchema.optional(),
  turn: turnIdSchema.optional(),
  from: isoTimestampSchema.optional(),
  to: isoTimestampSchema.optional(),
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const exportInputSchema = z.object({
  out: z.string().trim().min(1),
  node: nodeIdSchema.optional(),
  session: sessionIdSchema.optional(),
  turn: turnIdSchema.optional(),
  from: isoTimestampSchema.optional(),
  to: isoTimestampSchema.optional(),
  strict: z.boolean().default(false),
  ...connectionInputShape,
});

export const nodesOutputSchema = hubNodesResponseSchema;
export const nodeDetailOutputSchema = hubNodeDetailResponseSchema;
export const modelsOutputSchema = hubModelsResponseSchema;
export const quotasOutputSchema = hubQuotasResponseSchema;
export const sessionsOutputSchema = hubSessionsResponseSchema;
export const turnsOutputSchema = turnsPageResponseSchema;
export const sessionDetailOutputSchema = hubSessionDetailResponseSchema;
export const sessionHistoryOutputSchema = hubSessionHistoryPageResponseSchema;
export const turnDetailOutputSchema = hubTurnDetailResponseSchema;
export const turnHistoryOutputSchema = hubTurnHistoryPageResponseSchema;
export const dispatchedOutputSchema = hubDispatchedPageResponseSchema;
export const ledgerOutputSchema = ledgerPageResponseSchema;
export const toolsOutputSchema = toolsPageResponseSchema;
export const toolOutputSchema = toolCallDetailResponseSchema;
export const toolHistoryOutputSchema = hubToolCallHistoryPageResponseSchema;
export const transcriptOutputSchema = transcriptPageResponseSchema;
export const entryDetailOutputSchema = transcriptRecordSchema;
export const diagnosticsOutputSchema = hubDiagnosticsSchema;

export const attachmentDownloadOutputSchema = z.object({
  attachmentId: attachmentIdSchema,
  outPath: z.string().min(1),
  byteLength: z.number().int().nonnegative(),
  sha256: z.string().min(1),
});

export const executionEventsOutputSchema = hubExecutionEventsPageResponseSchema;
export const exportOutputSchema = archiveExportOutputSchema;

export const hubFailurePayloadSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  statusCode: z.number().int().positive().optional(),
});

export const notFoundFailurePayloadSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  message: z.string().min(1),
});

export const ticketsGraphsInputSchema = z.object({
  node: nodeIdSchema.optional(),
  graph: ticketGraphIdSchema.optional(),
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const ticketsListInputSchema = z.object({
  ticketGraphId: ticketGraphIdSchema,
  node: nodeIdSchema.optional(),
  replica: z.string().min(1).optional(),
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const ticketsHistoryInputSchema = z.object({
  ticketGraphId: ticketGraphIdSchema,
  ticketId: ticketIdSchema,
  node: nodeIdSchema.optional(),
  replica: z.string().min(1).optional(),
  includeContent: z.boolean().default(false),
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const ticketsObservationsInputSchema = z.object({
  graph: ticketGraphIdSchema.optional(),
  ticket: ticketIdSchema.optional(),
  node: nodeIdSchema.optional(),
  replica: z.string().min(1).optional(),
  operation: ticketObservationOperationSchema.optional(),
  from: isoTimestampSchema.optional(),
  to: isoTimestampSchema.optional(),
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const ticketsObservationDetailInputSchema = z.object({
  factId: factIdSchema,
  includeContent: z.boolean().default(false),
  ...connectionInputShape,
});

export const ticketsExportInputSchema = z.object({
  out: z.string().trim().min(1),
  node: nodeIdSchema.optional(),
  graph: ticketGraphIdSchema.optional(),
  from: isoTimestampSchema.optional(),
  to: isoTimestampSchema.optional(),
  strict: z.boolean().default(false),
  ...connectionInputShape,
});

export const ticketsExportGraphInputSchema = z.object({
  ticketGraphId: ticketGraphIdSchema,
  out: z.string().trim().min(1),
  strict: z.boolean().default(false),
  ...connectionInputShape,
});

export const ticketsGraphsOutputSchema = hubTicketGraphsPageResponseSchema;
export const ticketsListOutputSchema = hubGraphTicketsPageResponseSchema;
export const ticketsHistoryOutputSchema = hubTicketHistoryPageResponseSchema;
export const ticketsObservationsOutputSchema =
  hubTicketObservationsPageResponseSchema;
export const ticketsObservationDetailOutputSchema =
  hubTicketObservationDetailResponseSchema;
export const ticketsExportOutputSchema = archiveExportOutputSchema;
export const ticketsExportGraphOutputSchema = archiveExportOutputSchema;

export const ticketChangesInputSchema = z.object({
  id: urlSafeIdSchema,
  includeContent: z.boolean().default(false),
  cursor: z.string().min(1).optional(),
  limit: positiveIntStringSchema.optional(),
  ...connectionInputShape,
});

export const ticketChangesOutputSchema =
  hubOriginTicketChangesPageResponseSchema;
