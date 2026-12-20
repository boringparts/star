import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, readFile, rename, stat } from "node:fs/promises";
import path from "node:path";

import {
  archiveExportRecordSchema,
  type ArchiveExportRecord,
  type ArchiveExportRecordType,
} from "@star/protocol";

export type TicketGraphWriteDeduplicationExpectation = {
  readonly ticketGraphId: string;
  readonly writeTurnId: string;
  readonly expectedTicketChangesCount: number;
  readonly minTurnObservationsCount?: number;
  readonly expectedUsageLedgerCount?: number;
  readonly requireSparseCostUnknown?: boolean;
  readonly excludedTurnIds?: readonly string[];
  readonly excludedSessionIds?: readonly string[];
  readonly excludedTicketIdsFromWriteTurn?: readonly string[];
};

export type OfflineExportVerificationResult = {
  readonly movedExportDir: string;
  readonly archivePath: string;
  readonly recordsCount: number;
  readonly recordCountsByType: Readonly<Record<string, number>>;
  readonly sessionIds: readonly string[];
  readonly turnIds: readonly string[];
  readonly toolCallKeys: readonly string[];
  readonly gapRecordsCount: number;
  readonly verifiedAttachments: ReadonlyArray<{
    readonly attachmentId: string;
    readonly relativeExportPath: string;
    readonly byteLength: number;
    readonly sha256: string;
    readonly originalName?: string;
  }>;
  readonly records: readonly ArchiveExportRecord[];
};

/**
 * Moves a `star-hub export` or `star-hub tickets export` (with or without
 * `--include-write-turns`) bundle directory to an isolated location
 * detached from the source repository and node state dir, validates every line
 * of `archive.jsonl` against `archiveExportRecordSchema`, verifies unique
 * original identifiers (keying tool calls by `(sessionId, toolCallId)` so
 * identical IDs across sessions stay distinct), checks reference closure, and
 * verifies inline attachment bytes and SHA-256 digests on disk.
 */
export async function moveAndVerifyOfflineArchiveExport(options: {
  readonly exportDir: string;
  readonly movedExportDir: string;
  readonly allowEmpty?: boolean;
  readonly expectedSessionIds?: readonly string[];
  readonly expectedTurnIds?: readonly string[];
  readonly expectedAttachmentContents?: ReadonlyMap<string, Buffer>;
  readonly forbiddenRecordTypes?: readonly ArchiveExportRecordType[];
  readonly allowedRecordTypes?: readonly ArchiveExportRecordType[];
  readonly expectedTicketGraphDeduplication?: TicketGraphWriteDeduplicationExpectation;
}): Promise<OfflineExportVerificationResult> {
  await rename(options.exportDir, options.movedExportDir);

  const archivePath = path.join(options.movedExportDir, "archive.jsonl");
  const rawJsonl = await readFile(archivePath, "utf8");
  const lines = rawJsonl
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (!options.allowEmpty) {
    assert.ok(lines.length > 0, "Exported archive.jsonl must not be empty");
  }

  const records = lines.map((line, index) => {
    const parsed = JSON.parse(line) as unknown;
    const validated = archiveExportRecordSchema.safeParse(parsed);
    assert.ok(
      validated.success,
      `Line ${String(index + 1)} failed archiveExportRecordSchema validation: ${validated.success ? "" : validated.error.message}`,
    );
    return validated.data;
  });

  const allowedSet =
    options.allowedRecordTypes !== undefined
      ? new Set(options.allowedRecordTypes)
      : undefined;
  const forbiddenSet =
    options.forbiddenRecordTypes !== undefined
      ? new Set(options.forbiddenRecordTypes)
      : undefined;

  const recordCountsByType: Record<string, number> = {};
  const seenSessions = new Set<string>();
  const seenSessionContextIds = new Set<string>();
  const seenTurns = new Set<string>();
  const seenTurnContextIds = new Set<string>();
  const seenToolCallKeys = new Set<string>();
  const seenFactIds = new Set<string>();
  const seenChangeIds = new Set<string>();
  const seenTicketObservationFactIds = new Set<string>();
  const seenEntryIds = new Set<string>();
  const seenLedgerIds = new Set<string>();
  const seenSnapshotIds = new Set<string>();
  const verifiedAttachments: Array<{
    readonly attachmentId: string;
    readonly relativeExportPath: string;
    readonly byteLength: number;
    readonly sha256: string;
    readonly originalName?: string;
  }> = [];
  let gapRecordsCount = 0;

  for (const record of records) {
    recordCountsByType[record.recordType] =
      (recordCountsByType[record.recordType] ?? 0) + 1;
    if (allowedSet !== undefined) {
      assert.ok(
        allowedSet.has(record.recordType),
        `Unexpected recordType '${record.recordType}' in archive.jsonl`,
      );
    }
    if (forbiddenSet !== undefined) {
      assert.equal(
        forbiddenSet.has(record.recordType),
        false,
        `Forbidden recordType '${record.recordType}' appeared in archive.jsonl`,
      );
    }

    if ("factId" in record) {
      assert.equal(
        seenFactIds.has(record.factId),
        false,
        `Duplicate factId '${record.factId}' in archive.jsonl`,
      );
      seenFactIds.add(record.factId);
    }
    if ("sessionId" in record) {
      seenSessions.add(record.sessionId);
    }
    if ("turnId" in record && record.turnId !== undefined) {
      seenTurns.add(record.turnId);
    }

    if (record.recordType === "session") {
      assert.equal(
        seenSessionContextIds.has(record.sessionId),
        false,
        `Duplicate session context record '${record.sessionId}' in archive.jsonl`,
      );
      seenSessionContextIds.add(record.sessionId);
    }
    if (record.recordType === "turn") {
      assert.equal(
        seenTurnContextIds.has(record.turnId),
        false,
        `Duplicate turn context record '${record.turnId}' in archive.jsonl`,
      );
      seenTurnContextIds.add(record.turnId);
    }
    if (record.recordType === "tool_call") {
      // Tool call IDs are only unique within a single session, never globally.
      const toolKey = `${record.sessionId}\0${record.toolCallId}`;
      assert.equal(
        seenToolCallKeys.has(toolKey),
        false,
        `Duplicate (sessionId, toolCallId) pair '${record.sessionId}:${record.toolCallId}' in archive.jsonl`,
      );
      seenToolCallKeys.add(toolKey);
    }
    if (record.recordType === "ticket_graph_observation") {
      seenTicketObservationFactIds.add(record.factId);
    }
    if (record.recordType === "ticket_change") {
      assert.equal(
        seenChangeIds.has(record.changeId),
        false,
        `Duplicate changeId '${record.changeId}' in archive.jsonl`,
      );
      seenChangeIds.add(record.changeId);
    }
    if (record.recordType === "usage_ledger") {
      assert.equal(
        seenLedgerIds.has(record.ledgerId),
        false,
        `Duplicate ledgerId '${record.ledgerId}' in archive.jsonl`,
      );
      seenLedgerIds.add(record.ledgerId);
    }
    if (record.recordType === "quota_snapshot") {
      assert.equal(
        seenSnapshotIds.has(record.snapshotId),
        false,
        `Duplicate snapshotId '${record.snapshotId}' in archive.jsonl`,
      );
      seenSnapshotIds.add(record.snapshotId);
    }
    if (record.recordType === "transcript_entry") {
      assert.equal(
        seenEntryIds.has(record.entryId),
        false,
        `Duplicate entryId '${record.entryId}' in archive.jsonl`,
      );
      seenEntryIds.add(record.entryId);
      assert.equal(
        "usageLedger" in record,
        false,
        `transcript_entry '${record.entryId}' must not embed usageLedger`,
      );

      if (
        record.kind === "gap" ||
        record.completeness === "missing_gap" ||
        record.completeness === "truncated_by_harness"
      ) {
        gapRecordsCount += 1;
      }

      if (record.attachment !== undefined) {
        if (record.attachment.delivery === "inline_bytes") {
          assert.ok(
            record.attachment.relativeExportPath !== undefined &&
              !path.isAbsolute(record.attachment.relativeExportPath),
            `Inline attachment ${record.attachment.attachmentId} must have a relativeExportPath, got ${String(record.attachment.relativeExportPath)}`,
          );
          const resolvedAttachmentPath = path.resolve(
            options.movedExportDir,
            record.attachment.relativeExportPath,
          );
          assert.ok(
            resolvedAttachmentPath.startsWith(
              `${path.resolve(options.movedExportDir)}${path.sep}`,
            ),
            `Attachment path escaped export directory: ${resolvedAttachmentPath}`,
          );
          await access(resolvedAttachmentPath);
          const fileStat = await stat(resolvedAttachmentPath);
          const actualBytes = await readFile(resolvedAttachmentPath);
          const actualSha256 = createHash("sha256")
            .update(actualBytes)
            .digest("hex");

          assert.equal(
            actualBytes.byteLength,
            fileStat.size,
            "Attachment file byte size mismatch",
          );
          if (record.attachment.byteLength !== undefined) {
            assert.equal(
              actualBytes.byteLength,
              record.attachment.byteLength,
              `Attachment ${record.attachment.attachmentId} byteLength mismatch`,
            );
          }
          if (record.attachment.sha256 !== undefined) {
            assert.equal(
              actualSha256,
              record.attachment.sha256,
              `Attachment ${record.attachment.attachmentId} SHA-256 mismatch`,
            );
          }
          const expectedBytes =
            options.expectedAttachmentContents?.get(
              record.attachment.originalName ?? "",
            ) ??
            options.expectedAttachmentContents?.get(
              record.attachment.attachmentId,
            );
          if (expectedBytes !== undefined) {
            assert.equal(
              Buffer.compare(actualBytes, expectedBytes),
              0,
              `Attachment ${record.attachment.attachmentId} bytes differ from delivered sample`,
            );
          }

          verifiedAttachments.push({
            attachmentId: record.attachment.attachmentId,
            relativeExportPath: record.attachment.relativeExportPath,
            byteLength: actualBytes.byteLength,
            sha256: actualSha256,
            ...(record.attachment.originalName !== undefined
              ? { originalName: record.attachment.originalName }
              : {}),
          });
        }
      }
    }
  }

  // Reference closure across ticket observations, context records, and facts.
  for (const record of records) {
    if (record.recordType === "ticket_change") {
      assert.ok(
        seenTicketObservationFactIds.has(record.observationFactId),
        `ticket_change '${record.changeId}' references missing observationFactId '${record.observationFactId}'`,
      );
    }
    if (
      seenTurnContextIds.size > 0 &&
      (record.recordType === "turn_observation" ||
        record.recordType === "tool_call" ||
        record.recordType === "tool_call_observation" ||
        record.recordType === "usage_ledger")
    ) {
      assert.ok(
        seenTurnContextIds.has(record.turnId),
        `${record.recordType} references missing turn context '${record.turnId}'`,
      );
    }
    if (
      seenSessionContextIds.size > 0 &&
      (record.recordType === "turn" ||
        record.recordType === "turn_observation" ||
        record.recordType === "tool_call" ||
        record.recordType === "tool_call_observation" ||
        record.recordType === "usage_ledger")
    ) {
      assert.ok(
        seenSessionContextIds.has(record.sessionId),
        `${record.recordType} references missing session context '${record.sessionId}'`,
      );
    }
  }

  for (const expectedSid of options.expectedSessionIds ?? []) {
    assert.ok(
      seenSessions.has(expectedSid),
      `Exported archive.jsonl missing expected sessionId ${expectedSid}`,
    );
  }
  for (const expectedTid of options.expectedTurnIds ?? []) {
    assert.ok(
      seenTurns.has(expectedTid),
      `Exported archive.jsonl missing expected turnId ${expectedTid}`,
    );
  }

  if (options.expectedTicketGraphDeduplication !== undefined) {
    const exp = options.expectedTicketGraphDeduplication;
    const minObs = exp.minTurnObservationsCount ?? 2;
    const expectedLedgers = exp.expectedUsageLedgerCount ?? 1;

    const writeChanges = records.filter(
      (
        r,
      ): r is Extract<
        ArchiveExportRecord,
        { readonly recordType: "ticket_change" }
      > =>
        r.recordType === "ticket_change" &&
        r.ticketGraphId === exp.ticketGraphId &&
        r.ticketChangeOrigin?.turnId === exp.writeTurnId &&
        r.fileState === "written",
    );
    assert.equal(
      writeChanges.length,
      exp.expectedTicketChangesCount,
      `Expected ${String(exp.expectedTicketChangesCount)} written ticket_change records for turn '${exp.writeTurnId}', got ${String(writeChanges.length)}`,
    );

    const writeTurns = records.filter(
      (r): r is Extract<ArchiveExportRecord, { readonly recordType: "turn" }> =>
        r.recordType === "turn" && r.turnId === exp.writeTurnId,
    );
    assert.equal(
      writeTurns.length,
      1,
      `Expected exactly 1 deduplicated turn record for '${exp.writeTurnId}', got ${String(writeTurns.length)}`,
    );

    const writeTurnObs = records.filter(
      (
        r,
      ): r is Extract<
        ArchiveExportRecord,
        { readonly recordType: "turn_observation" }
      > => r.recordType === "turn_observation" && r.turnId === exp.writeTurnId,
    );
    assert.ok(
      writeTurnObs.length >= minObs,
      `Expected >= ${String(minObs)} turn_observation records for '${exp.writeTurnId}', got ${String(writeTurnObs.length)}`,
    );
    const obsStatuses = new Set(writeTurnObs.map((r) => r.status));
    assert.ok(
      obsStatuses.has("running") && obsStatuses.has("completed"),
      `Expected running and completed turn_observation records for '${exp.writeTurnId}', got ${[...obsStatuses].join(", ")}`,
    );

    const writeLedgers = records.filter(
      (
        r,
      ): r is Extract<
        ArchiveExportRecord,
        { readonly recordType: "usage_ledger" }
      > => r.recordType === "usage_ledger" && r.turnId === exp.writeTurnId,
    );
    assert.equal(
      writeLedgers.length,
      expectedLedgers,
      `Expected exactly ${String(expectedLedgers)} deduplicated usage_ledger record(s) for '${exp.writeTurnId}', got ${String(writeLedgers.length)}`,
    );
    if (exp.requireSparseCostUnknown) {
      assert.equal(
        writeLedgers[0]?.cost,
        undefined,
        "Expected sparse usage_ledger with unknown cost to stay undefined",
      );
    }

    for (const excludedTid of exp.excludedTurnIds ?? []) {
      assert.equal(
        seenTurns.has(excludedTid),
        false,
        `Excluded turn '${excludedTid}' must not appear in ticket-graph export`,
      );
    }
    for (const excludedSid of exp.excludedSessionIds ?? []) {
      assert.equal(
        seenSessions.has(excludedSid),
        false,
        `Excluded session '${excludedSid}' must not appear in ticket-graph export`,
      );
    }
    for (const excludedTicketId of exp.excludedTicketIdsFromWriteTurn ?? []) {
      assert.equal(
        writeChanges.some((c) => c.ticketId === excludedTicketId),
        false,
        `Ticket '${excludedTicketId}' must not appear as written by turn '${exp.writeTurnId}'`,
      );
    }
  }

  return {
    movedExportDir: options.movedExportDir,
    archivePath,
    recordsCount: records.length,
    recordCountsByType,
    sessionIds: [...seenSessions],
    turnIds: [...seenTurns],
    toolCallKeys: [...seenToolCallKeys],
    gapRecordsCount,
    verifiedAttachments,
    records,
  };
}

/**
 * Convenience alias preserved for callers checking execution-window exports
 * with required `sessionIds`.
 */
export async function moveAndVerifyOfflineExport(options: {
  readonly exportDir: string;
  readonly movedExportDir: string;
  readonly expectedSessionIds: readonly string[];
  readonly expectedAttachmentContents?: ReadonlyMap<string, Buffer>;
}): Promise<OfflineExportVerificationResult> {
  return await moveAndVerifyOfflineArchiveExport(options);
}
