import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, readFile, rename, stat } from "node:fs/promises";
import path from "node:path";

import { hubExportRecordSchema, type HubExportRecord } from "@star/protocol";

export type OfflineExportVerificationResult = {
  readonly movedExportDir: string;
  readonly transcriptPath: string;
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
  readonly records: readonly HubExportRecord[];
};

/**
 * Moves a `star-hub export` bundle directory to a brand-new location, proving
 * every reference is self-contained and relative, and verifies JSONL validity,
 * per-session sequence ordering, gap markers, and exact attachment bytes.
 */
export async function moveAndVerifyOfflineExport(options: {
  readonly exportDir: string;
  readonly movedExportDir: string;
  readonly expectedSessionIds: readonly string[];
  readonly expectedAttachmentContents?: ReadonlyMap<string, Buffer>;
}): Promise<OfflineExportVerificationResult> {
  await rename(options.exportDir, options.movedExportDir);

  const transcriptPath = path.join(options.movedExportDir, "transcript.jsonl");
  const rawJsonl = await readFile(transcriptPath, "utf8");
  const lines = rawJsonl
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  assert.ok(lines.length > 0, "Exported transcript.jsonl must not be empty");

  const records = lines.map((line, index) => {
    const parsed = JSON.parse(line) as unknown;
    const validated = hubExportRecordSchema.safeParse(parsed);
    assert.ok(
      validated.success,
      `Line ${String(index + 1)} failed HubExportRecordSchema validation: ${validated.success ? "" : validated.error.message}`,
    );
    return validated.data;
  });

  // Assert monotonic per-session sequence ordering across the entire export.
  const lastSeqBySession = new Map<string, number>();
  const seenSessions = new Set<string>();
  const seenTurns = new Set<string>();
  const verifiedAttachments: Array<{
    readonly attachmentId: string;
    readonly relativeExportPath: string;
    readonly byteLength: number;
    readonly sha256: string;
    readonly originalName?: string;
  }> = [];
  let gapRecordsCount = 0;

  for (const record of records) {
    seenSessions.add(record.sessionId);
    if (record.turnId !== undefined) {
      seenTurns.add(record.turnId);
    }

    const prevSeq = lastSeqBySession.get(record.sessionId) ?? 0;
    assert.ok(
      record.sequence > prevSeq,
      `Expected strictly increasing sequence for ${record.sessionId}: prev=${String(prevSeq)}, current=${String(record.sequence)}`,
    );
    lastSeqBySession.set(record.sessionId, record.sequence);

    if (
      record.kind === "gap" ||
      record.completeness === "missing_gap" ||
      record.completeness === "truncated_by_harness"
    ) {
      gapRecordsCount++;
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

  for (const expectedSid of options.expectedSessionIds) {
    assert.ok(
      seenSessions.has(expectedSid),
      `Exported transcript.jsonl missing expected sessionId ${expectedSid}`,
    );
  }

  return {
    movedExportDir: options.movedExportDir,
    transcriptPath,
    recordsCount: records.length,
    sessionIds: [...seenSessions],
    turnIds: [...seenTurns],
    gapRecordsCount,
    verifiedAttachments,
    records,
  };
}
