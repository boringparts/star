import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, readFile, rename, stat } from "node:fs/promises";
import path from "node:path";

import {
  archiveExportRecordSchema,
  type ArchiveExportRecord,
} from "@star/protocol";

export type OfflineExportVerificationResult = {
  readonly movedExportDir: string;
  readonly archivePath: string;
  readonly recordsCount: number;
  readonly sessionIds: readonly string[];
  readonly turnIds: readonly string[];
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
 * Moves a `star-hub export` bundle directory to a brand-new location, proving
 * every reference is self-contained and relative, and verifies v2
 * `archive.jsonl` schema validity, per-entity uniqueness, gap markers, and
 * exact inline attachment bytes.
 */
export async function moveAndVerifyOfflineExport(options: {
  readonly exportDir: string;
  readonly movedExportDir: string;
  readonly expectedSessionIds: readonly string[];
  readonly expectedAttachmentContents?: ReadonlyMap<string, Buffer>;
}): Promise<OfflineExportVerificationResult> {
  await rename(options.exportDir, options.movedExportDir);

  const archivePath = path.join(options.movedExportDir, "archive.jsonl");
  const rawJsonl = await readFile(archivePath, "utf8");
  const lines = rawJsonl
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  assert.ok(lines.length > 0, "Exported archive.jsonl must not be empty");

  const records = lines.map((line, index) => {
    const parsed = JSON.parse(line) as unknown;
    const validated = archiveExportRecordSchema.safeParse(parsed);
    assert.ok(
      validated.success,
      `Line ${String(index + 1)} failed archiveExportRecordSchema validation: ${validated.success ? "" : validated.error.message}`,
    );
    return validated.data;
  });

  const seenSessions = new Set<string>();
  const seenTurns = new Set<string>();
  const seenFactIds = new Set<string>();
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

  for (const expectedSid of options.expectedSessionIds) {
    assert.ok(
      seenSessions.has(expectedSid),
      `Exported archive.jsonl missing expected sessionId ${expectedSid}`,
    );
  }

  return {
    movedExportDir: options.movedExportDir,
    archivePath,
    recordsCount: records.length,
    sessionIds: [...seenSessions],
    turnIds: [...seenTurns],
    gapRecordsCount,
    verifiedAttachments,
    records,
  };
}
