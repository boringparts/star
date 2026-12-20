import {
  archiveFactSchema,
  canonicalSha256,
  canonicalizeValue,
  computeArchiveFactContentSha256,
  type AgentSession,
  type ArchiveFact,
  type ArchiveFactType,
  type DaemonDiagnostics,
  type HubIngestAttachment,
  type HubIngestBatchRequest,
  type HubIngestBlob,
  type MilestoneEvent,
  type ObservedTarget,
  type QuotaSnapshot,
  type RawCatalog,
  type ToolCall,
  type TranscriptRecord,
  type Turn,
  type UsageLedgerEntry,
} from "@star/protocol";

export type TestSessionInput = Omit<AgentSession, "allowNestedDispatch"> & {
  readonly allowNestedDispatch?: boolean;
};

export type TestBatchInput = {
  readonly nodeId: string;
  readonly sentAt: string;
  readonly blobs?: readonly HubIngestBlob[];
  readonly attachments?: readonly HubIngestAttachment[];
  readonly sessions?: readonly {
    readonly factId?: string;
    readonly factHash?: string;
    readonly observedAt?: string;
    readonly session: TestSessionInput;
  }[];
  readonly turns?: readonly {
    readonly factId?: string;
    readonly factHash?: string;
    readonly observedAt?: string;
    readonly turn: Turn;
    readonly observedTarget?: ObservedTarget;
  }[];
  readonly transcriptEntries?: readonly {
    readonly factId?: string;
    readonly factHash?: string;
    readonly observedAt?: string;
    readonly entry: TranscriptRecord;
  }[];
  readonly toolCalls?: readonly {
    readonly factId?: string;
    readonly factHash?: string;
    readonly observedAt?: string;
    readonly toolCall: ToolCall;
  }[];
  readonly milestones?: readonly {
    readonly factId?: string;
    readonly factHash?: string;
    readonly observedAt?: string;
    readonly milestone: MilestoneEvent;
  }[];
  readonly usageLedger?: readonly {
    readonly factId?: string;
    readonly factHash?: string;
    readonly observedAt?: string;
    readonly entry: UsageLedgerEntry;
  }[];
  readonly quotaSnapshots?: readonly QuotaSnapshot[];
  readonly extraFacts?: readonly ArchiveFact[];
  readonly catalog?: RawCatalog;
  readonly diagnostics?: DaemonDiagnostics;
};

export function makeArchiveFact(options: {
  readonly factId?: string | undefined;
  readonly factType: ArchiveFactType;
  readonly nodeId: string;
  readonly observedAt: string;
  readonly subject: Record<string, unknown>;
  readonly payload: Record<string, unknown>;
}): ArchiveFact {
  const subject = canonicalizeValue(options.subject) as Record<string, unknown>;
  const payload = canonicalizeValue(options.payload) as Record<string, unknown>;
  const factId =
    options.factId ??
    `fct_${canonicalSha256({
      factType: options.factType,
      nodeId: options.nodeId,
      observedAt: options.observedAt,
      subject,
      payload,
    }).slice(0, 24)}`;
  const placeholderSha256 =
    "0000000000000000000000000000000000000000000000000000000000000000";
  const normalized = archiveFactSchema.parse({
    factId,
    factType: options.factType,
    nodeId: options.nodeId,
    observedAt: options.observedAt,
    contentSha256: placeholderSha256,
    subject,
    payload,
  });
  const contentSha256 = computeArchiveFactContentSha256({
    factId: normalized.factId,
    factType: normalized.factType,
    nodeId: normalized.nodeId,
    observedAt: normalized.observedAt,
    subject: normalized.subject,
    payload: normalized.payload,
  });
  return {
    ...normalized,
    contentSha256,
  };
}

function mergeObserved(
  left: ObservedTarget | undefined,
  right: ObservedTarget | undefined,
): ObservedTarget | undefined {
  if (left === undefined && right === undefined) {
    return undefined;
  }
  return { ...left, ...right };
}

export function buildTestBatch(input: TestBatchInput): HubIngestBatchRequest {
  const facts: ArchiveFact[] = [];
  for (const att of input.attachments ?? []) {
    facts.push(
      makeArchiveFact({
        factType: "attachment",
        nodeId: input.nodeId,
        observedAt: input.sentAt,
        subject: {
          sessionId: att.sessionId,
          ...(att.turnId !== undefined ? { turnId: att.turnId } : {}),
          attachmentId: att.attachmentId,
        },
        payload: att,
      }),
    );
  }
  for (const item of input.sessions ?? []) {
    facts.push(
      makeArchiveFact({
        factId: item.factId,
        factType: "session_state",
        nodeId: input.nodeId,
        observedAt: item.observedAt ?? item.session.updatedAt,
        subject: { sessionId: item.session.sessionId },
        payload: item.session,
      }),
    );
  }
  for (const item of input.turns ?? []) {
    const mergedObserved = mergeObserved(
      item.turn.observedTarget,
      item.observedTarget,
    );
    const turn: Turn = {
      ...item.turn,
      ...(mergedObserved !== undefined
        ? { observedTarget: mergedObserved }
        : {}),
    };
    facts.push(
      makeArchiveFact({
        factId: item.factId,
        factType: "turn_observation",
        nodeId: input.nodeId,
        observedAt: item.observedAt ?? turn.endedAt ?? turn.startedAt,
        subject: { sessionId: turn.sessionId, turnId: turn.turnId },
        payload: turn,
      }),
    );
  }
  for (const item of input.toolCalls ?? []) {
    facts.push(
      makeArchiveFact({
        factId: item.factId,
        factType: "tool_call_observation",
        nodeId: input.nodeId,
        observedAt:
          item.observedAt ?? item.toolCall.endedAt ?? item.toolCall.startedAt,
        subject: {
          sessionId: item.toolCall.sessionId,
          turnId: item.toolCall.turnId,
          toolCallId: item.toolCall.toolCallId,
        },
        payload: item.toolCall,
      }),
    );
  }
  for (const item of input.transcriptEntries ?? []) {
    facts.push(
      makeArchiveFact({
        factId: item.factId,
        factType: "transcript_entry",
        nodeId: input.nodeId,
        observedAt: item.observedAt ?? item.entry.observedAt,
        subject: {
          sessionId: item.entry.sessionId,
          ...(item.entry.turnId !== undefined
            ? { turnId: item.entry.turnId }
            : {}),
          entryId: item.entry.entryId,
        },
        payload: item.entry,
      }),
    );
  }
  for (const item of input.milestones ?? []) {
    facts.push(
      makeArchiveFact({
        factId: item.factId,
        factType: "milestone",
        nodeId: input.nodeId,
        observedAt: item.observedAt ?? item.milestone.observedAt,
        subject: {
          sessionId: item.milestone.sessionId,
          ...(item.milestone.turnId !== undefined
            ? { turnId: item.milestone.turnId }
            : {}),
          milestoneId: item.milestone.milestoneId,
        },
        payload: item.milestone,
      }),
    );
  }
  for (const item of input.usageLedger ?? []) {
    facts.push(
      makeArchiveFact({
        factId: item.factId,
        factType: "usage_ledger",
        nodeId: input.nodeId,
        observedAt: item.observedAt ?? item.entry.observedAt,
        subject: {
          sessionId: item.entry.sessionId,
          turnId: item.entry.turnId,
          ledgerId: item.entry.ledgerId,
        },
        payload: item.entry,
      }),
    );
  }
  for (const snap of input.quotaSnapshots ?? []) {
    facts.push(
      makeArchiveFact({
        factType: "quota_snapshot",
        nodeId: input.nodeId,
        observedAt: snap.observedAt,
        subject: {
          snapshotId: snap.snapshotId,
          harness: snap.harness,
        },
        payload: snap,
      }),
    );
  }
  if (input.extraFacts !== undefined) {
    facts.push(...input.extraFacts);
  }

  return {
    nodeId: input.nodeId,
    sentAt: input.sentAt,
    blobs: [...(input.blobs ?? [])],
    facts,
    ...(input.catalog !== undefined || input.diagnostics !== undefined
      ? {
          telemetry: {
            sentAt: input.sentAt,
            ...(input.catalog !== undefined ? { catalog: input.catalog } : {}),
            ...(input.diagnostics !== undefined
              ? { diagnostics: input.diagnostics }
              : {}),
          },
        }
      : {}),
  };
}
