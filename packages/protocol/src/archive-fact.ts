import { z } from "zod";

import {
  attachmentIdSchema,
  entryIdSchema,
  isoTimestampSchema,
  ledgerIdSchema,
  milestoneIdSchema,
  nodeIdSchema,
  sessionIdSchema,
  snapshotIdSchema,
  toolCallIdSchema,
  turnIdSchema,
  urlSafeIdSchema,
} from "./identifiers.ts";
import { milestoneEventSchema } from "./milestone.ts";
import { agentSessionSchema, turnSchema } from "./session.ts";
import { canonicalSha256 } from "./sha256.ts";
import { harnessSchema } from "./target.ts";
import {
  ticketGraphIdSchema,
  ticketGraphObservationFactPayloadSchema,
} from "./tickets.ts";
import {
  toolCallSchema,
  transcriptAttachmentRefSchema,
  transcriptRecordSchema,
} from "./transcript.ts";
import { quotaSnapshotSchema, usageLedgerEntrySchema } from "./usage.ts";
import {
  worktreeReclamationEvidenceSchema,
  worktreeRetentionReasonSchema,
} from "./workspace.ts";

/** HTTP response header carrying the Hub archive protocol generation. */
export const HUB_ARCHIVE_PROTOCOL_HEADER = "x-star-archive-protocol" as const;

/** Archive protocol generation served by Hub `/api/v2` endpoints. */
export const HUB_ARCHIVE_PROTOCOL_VERSION = "3" as const;

export type HubProtocolVerificationResult =
  | {
      readonly ok: true;
      readonly version: typeof HUB_ARCHIVE_PROTOCOL_VERSION;
    }
  | {
      readonly ok: false;
      readonly code: "HUB_PROTOCOL_MISSING" | "HUB_PROTOCOL_MISMATCH";
      readonly actualVersion?: string;
      readonly message: string;
    };

function readProtocolHeaderValue(
  headers: Headers | Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (headers instanceof Headers) {
    const value = headers.get(HUB_ARCHIVE_PROTOCOL_HEADER);
    return value === null ? undefined : value;
  }
  const matches: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    if (
      key.toLowerCase() === HUB_ARCHIVE_PROTOCOL_HEADER &&
      value !== undefined
    ) {
      matches.push(value);
    }
  }
  if (matches.length === 0) {
    return undefined;
  }
  return matches.join(", ");
}

/**
 * Verifies that a Hub HTTP response carries an exact `X-Star-Archive-Protocol: 3`
 * header before callers parse receipts, streams, or error bodies. Distinguishes
 * missing/empty headers from unsupported or multi-valued versions.
 */
export function verifyHubArchiveProtocolHeader(
  headers: Headers | Readonly<Record<string, string | undefined>>,
): HubProtocolVerificationResult {
  const raw = readProtocolHeaderValue(headers);
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: "HUB_PROTOCOL_MISSING",
      message: `Missing required 'X-Star-Archive-Protocol: ${HUB_ARCHIVE_PROTOCOL_VERSION}' response header. Verify the Hub URL and upgrade the Hub to archive protocol v${HUB_ARCHIVE_PROTOCOL_VERSION}.`,
    };
  }
  if (trimmed !== HUB_ARCHIVE_PROTOCOL_VERSION) {
    return {
      ok: false,
      code: "HUB_PROTOCOL_MISMATCH",
      actualVersion: trimmed,
      message: `Unsupported 'X-Star-Archive-Protocol' response header value '${trimmed}' (expected '${HUB_ARCHIVE_PROTOCOL_VERSION}'). Verify the Hub URL and upgrade the Hub to archive protocol v${HUB_ARCHIVE_PROTOCOL_VERSION}.`,
    };
  }
  return { ok: true, version: HUB_ARCHIVE_PROTOCOL_VERSION };
}

/** Stable identifier for a single append-only archive fact observation. */
export const factIdSchema = urlSafeIdSchema;
export type FactId = z.output<typeof factIdSchema>;

/** Lowercase 64-character hexadecimal SHA-256 content digest. */
export const sha256HexSchema = z
  .string()
  .regex(
    /^[0-9a-f]{64}$/u,
    "Expected lowercase 64-character hex SHA-256 digest.",
  );
export type Sha256Hex = z.output<typeof sha256HexSchema>;

/**
 * Active archive fact types currently emitted and persisted on the current Hub archive protocol.
 * Future tickets extend this enum alongside `archiveFactSchema`.
 */
export const archiveFactTypeValues = [
  "session_state",
  "worktree_reclamation",
  "turn_observation",
  "milestone",
  "transcript_entry",
  "tool_call_observation",
  "attachment",
  "usage_ledger",
  "quota_snapshot",
  "ticket_graph_observation",
] as const;

export const archiveFactTypeSchema = z.enum(archiveFactTypeValues);
export type ArchiveFactType = z.output<typeof archiveFactTypeSchema>;

export type ArchiveFactEnvelope<
  TType extends ArchiveFactType,
  TSubject extends Record<string, unknown>,
  TPayload extends Record<string, unknown>,
> = {
  readonly factId: FactId;
  readonly factType: TType;
  readonly nodeId: string;
  readonly observedAt: string;
  readonly contentSha256: Sha256Hex;
  readonly subject: TSubject;
  readonly payload: TPayload;
};

/**
 * Computes the deterministic SHA-256 digest over canonicalized core archive
 * fact fields shared by node outbox enqueue and Hub ingest verification.
 */
export function computeArchiveFactContentSha256(fact: {
  readonly factId: string;
  readonly factType: ArchiveFactType;
  readonly nodeId: string;
  readonly observedAt: string;
  readonly subject: unknown;
  readonly payload: unknown;
}): string {
  return canonicalSha256({
    factId: fact.factId,
    factType: fact.factType,
    nodeId: fact.nodeId,
    observedAt: fact.observedAt,
    subject: fact.subject,
    payload: fact.payload,
  });
}

export const hubIngestAttachmentSchema = z.strictObject({
  ...transcriptAttachmentRefSchema.shape,
  sessionId: sessionIdSchema,
  turnId: turnIdSchema.optional(),
  blobHash: sha256HexSchema.optional(),
});
export type HubIngestAttachment = z.output<typeof hubIngestAttachmentSchema>;

const archiveFactEnvelopeBaseShape = {
  factId: factIdSchema,
  nodeId: nodeIdSchema,
  observedAt: isoTimestampSchema,
  contentSha256: sha256HexSchema,
};

export const sessionStateFactSubjectSchema = z.strictObject({
  sessionId: sessionIdSchema,
});
export const sessionStateFactSchema = z.strictObject({
  ...archiveFactEnvelopeBaseShape,
  factType: z.literal("session_state"),
  subject: sessionStateFactSubjectSchema,
  payload: agentSessionSchema,
});

export const worktreeReclamationFactSubjectSchema = z.strictObject({
  sessionId: sessionIdSchema,
});

const worktreeReclamationFactBasePayloadShape = {
  worktreePath: z.string().min(1),
  repoRoot: z.string().min(1).optional(),
  baseCommit: z.string().min(1).optional(),
};

export const worktreeReclamationFactPayloadSchema = z
  .discriminatedUnion("outcome", [
    z.strictObject({
      ...worktreeReclamationFactBasePayloadShape,
      outcome: z.literal("reclaimed"),
      reclamation: worktreeReclamationEvidenceSchema,
    }),
    z.strictObject({
      ...worktreeReclamationFactBasePayloadShape,
      outcome: z.literal("retained"),
      retentionReason: worktreeRetentionReasonSchema,
      retentionDetail: z.string().min(1),
      final: z.boolean().optional(),
    }),
  ])
  .superRefine((payload, ctx) => {
    if (
      payload.outcome === "retained" &&
      payload.final === true &&
      payload.retentionReason !== "explicit_keep"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["retentionReason"],
        message:
          "Final retained worktree reclamation facts require retentionReason to be 'explicit_keep'.",
      });
    }
  });
export type WorktreeReclamationFactPayload = z.output<
  typeof worktreeReclamationFactPayloadSchema
>;

export const worktreeReclamationFactSchema = z.strictObject({
  ...archiveFactEnvelopeBaseShape,
  factType: z.literal("worktree_reclamation"),
  subject: worktreeReclamationFactSubjectSchema,
  payload: worktreeReclamationFactPayloadSchema,
});

// Archive protocol v3 carries the background link in the acceptance milestone.
export const turnObservationPayloadSchema = turnSchema
  .omit({ backgroundOfTurnId: true })
  .extend({
    promptBlobHash: sha256HexSchema.optional(),
    resultBlobHash: sha256HexSchema.optional(),
  });
export type TurnObservationPayload = z.output<
  typeof turnObservationPayloadSchema
>;

export const turnObservationFactSubjectSchema = z.strictObject({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
});
export const turnObservationFactSchema = z.strictObject({
  ...archiveFactEnvelopeBaseShape,
  factType: z.literal("turn_observation"),
  subject: turnObservationFactSubjectSchema,
  payload: turnObservationPayloadSchema,
});

export const milestoneFactSubjectSchema = z.strictObject({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema.optional(),
  milestoneId: milestoneIdSchema,
});
export const milestoneFactSchema = z.strictObject({
  ...archiveFactEnvelopeBaseShape,
  factType: z.literal("milestone"),
  subject: milestoneFactSubjectSchema,
  payload: milestoneEventSchema,
});

export const transcriptEntryFactSubjectSchema = z.strictObject({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema.optional(),
  entryId: entryIdSchema,
});
export const transcriptEntryFactSchema = z.strictObject({
  ...archiveFactEnvelopeBaseShape,
  factType: z.literal("transcript_entry"),
  subject: transcriptEntryFactSubjectSchema,
  payload: transcriptRecordSchema,
});

export const toolCallObservationFactSubjectSchema = z.strictObject({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  toolCallId: toolCallIdSchema,
});
export const toolCallObservationFactSchema = z.strictObject({
  ...archiveFactEnvelopeBaseShape,
  factType: z.literal("tool_call_observation"),
  subject: toolCallObservationFactSubjectSchema,
  payload: toolCallSchema,
});

export const attachmentFactSubjectSchema = z.strictObject({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema.optional(),
  attachmentId: attachmentIdSchema,
});
export const attachmentFactSchema = z.strictObject({
  ...archiveFactEnvelopeBaseShape,
  factType: z.literal("attachment"),
  subject: attachmentFactSubjectSchema,
  payload: hubIngestAttachmentSchema,
});

export const usageLedgerFactSubjectSchema = z.strictObject({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  ledgerId: ledgerIdSchema,
});
export const usageLedgerFactSchema = z.strictObject({
  ...archiveFactEnvelopeBaseShape,
  factType: z.literal("usage_ledger"),
  subject: usageLedgerFactSubjectSchema,
  payload: usageLedgerEntrySchema,
});

export const quotaSnapshotFactSubjectSchema = z.strictObject({
  snapshotId: snapshotIdSchema,
  harness: harnessSchema,
});
export const quotaSnapshotFactSchema = z.strictObject({
  ...archiveFactEnvelopeBaseShape,
  factType: z.literal("quota_snapshot"),
  subject: quotaSnapshotFactSubjectSchema,
  payload: quotaSnapshotSchema,
});

export const ticketGraphObservationFactSubjectSchema = z.strictObject({
  ticketGraphId: ticketGraphIdSchema,
});
export const ticketGraphObservationFactSchema = z.strictObject({
  ...archiveFactEnvelopeBaseShape,
  factType: z.literal("ticket_graph_observation"),
  subject: ticketGraphObservationFactSubjectSchema,
  payload: ticketGraphObservationFactPayloadSchema,
});

export const archiveFactSchema = z.discriminatedUnion("factType", [
  sessionStateFactSchema,
  worktreeReclamationFactSchema,
  turnObservationFactSchema,
  milestoneFactSchema,
  transcriptEntryFactSchema,
  toolCallObservationFactSchema,
  attachmentFactSchema,
  usageLedgerFactSchema,
  quotaSnapshotFactSchema,
  ticketGraphObservationFactSchema,
]);
export type ArchiveFact = z.output<typeof archiveFactSchema>;
