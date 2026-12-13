import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import type { HubIngestBatchRequest } from "@star/protocol";

import { HubStorage } from "../src/storage.ts";

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function makeTempDbPath(): { readonly dir: string; readonly dbPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "star-hub-storage-test-"));
  return { dir, dbPath: path.join(dir, "nested", "hub.sqlite") };
}

void describe("HubStorage SQLite archive engine", () => {
  void it(
    "enforces blob-before-index confirmation, lossless gzip roundtrip, idempotency, and 409 conflicts",
    { timeout: 15_000 },
    () => {
      const { dir, dbPath } = makeTempDbPath();
      const storage = new HubStorage({ dbPath });
      try {
        const now = "2026-12-13T04:00:00.000Z";
        const largeText = "compressible-transcript-line\n".repeat(400);
        const largeBuf = Buffer.from(largeText, "utf8");
        const largeHash = sha256Hex(largeBuf);

        const attBytes = Buffer.from(
          "binary-header-\u0000\u00ff-" + "A".repeat(4096),
          "binary",
        );
        const attHash = sha256Hex(attBytes);

        // 1. Index-only batch without blobs must leave entries unconfirmed.
        const missingBatch: HubIngestBatchRequest = {
          nodeId: "node-1",
          sentAt: now,
          blobs: [],
          attachments: [
            {
              attachmentId: "att_1",
              sessionId: "ses_1",
              turnId: "trn_1",
              delivery: "inline_bytes",
              mediaType: "application/octet-stream",
              originalName: "payload.bin",
              byteLength: attBytes.byteLength,
              sha256: attHash,
              blobHash: attHash,
            },
          ],
          sessions: [],
          turns: [],
          transcriptEntries: [
            {
              factHash: sha256Hex("ent_text_1"),
              entry: {
                entryId: "ent_text_1",
                sessionId: "ses_1",
                sequence: 1,
                turnId: "trn_1",
                observedAt: now,
                source: "harness",
                harness: "opencode",
                harnessVersion: "2.4.5",
                kind: "assistant_message",
                role: "final",
                contentBlobHash: largeHash,
                byteLength: largeBuf.byteLength,
                completeness: "complete",
              },
            },
            {
              factHash: sha256Hex("ent_att_1"),
              entry: {
                entryId: "ent_att_1",
                sessionId: "ses_1",
                sequence: 2,
                turnId: "trn_1",
                observedAt: now,
                source: "harness",
                harness: "opencode",
                harnessVersion: "2.4.5",
                kind: "attachment",
                role: "standalone",
                contentBlobHash: attHash,
                byteLength: attBytes.byteLength,
                completeness: "complete",
                attachment: {
                  attachmentId: "att_1",
                  delivery: "inline_bytes",
                  mediaType: "application/octet-stream",
                  originalName: "payload.bin",
                  byteLength: attBytes.byteLength,
                  sha256: attHash,
                },
              },
            },
          ],
          toolCalls: [],
          milestones: [],
          usageLedger: [],
          quotaSnapshots: [],
        };

        const missingOutcome = storage.ingestBatch(missingBatch);
        if (!missingOutcome.ok) {
          assert.fail(missingOutcome.message);
        }
        assert.equal(missingOutcome.ack.acked.length, 0);
        assert.equal(missingOutcome.ack.conflicts.length, 0);
        assert.deepStrictEqual(missingOutcome.ack.unconfirmed, [
          {
            factKind: "attachment",
            factId: "att_1",
            reason: "MISSING_BLOB_OR_ATTACHMENT",
          },
          {
            factKind: "transcript_entry",
            factId: "ent_text_1",
            reason: "MISSING_BLOB_OR_ATTACHMENT",
          },
          {
            factKind: "transcript_entry",
            factId: "ent_att_1",
            reason: "MISSING_BLOB_OR_ATTACHMENT",
          },
        ]);
        assert.equal(storage.getTranscriptRecord("ent_text_1"), undefined);
        assert.equal(storage.getAttachmentContent("att_1"), undefined);

        // 2. Retry with blobs delivered -> confirms all and compresses large payloads.
        const fullOutcome = storage.ingestBatch({
          ...missingBatch,
          blobs: [
            {
              blobHash: largeHash,
              byteLength: largeBuf.byteLength,
              encoding: "base64",
              contentBase64: largeBuf.toString("base64"),
            },
            {
              blobHash: attHash,
              byteLength: attBytes.byteLength,
              encoding: "base64",
              contentBase64: attBytes.toString("base64"),
            },
          ],
        });
        if (!fullOutcome.ok) {
          assert.fail(fullOutcome.message);
        }
        assert.equal(fullOutcome.ack.unconfirmed.length, 0);
        assert.equal(fullOutcome.ack.conflicts.length, 0);
        assert.equal(fullOutcome.ack.acked.length, 5);

        const rec = storage.getTranscriptRecord("ent_text_1");
        assert.equal(rec?.contentText, largeText);
        const att = storage.getAttachmentContent("att_1");
        assert.ok(att?.bytes !== undefined);
        assert.equal(Buffer.compare(Buffer.from(att.bytes), attBytes), 0);

        const diag = storage.getDiagnostics();
        assert.equal(
          diag.storage.blobBytes,
          largeBuf.byteLength + attBytes.byteLength,
        );
        assert.ok(
          (diag.storage.compressedBlobBytes ?? Infinity) <
            diag.storage.blobBytes,
          "Expected gzip compression to shrink stored blob bytes",
        );

        // 3. Idempotent replay with same factHash succeeds.
        const replayOutcome = storage.ingestBatch({
          ...missingBatch,
          blobs: [
            {
              blobHash: largeHash,
              byteLength: largeBuf.byteLength,
              encoding: "base64",
              contentBase64: largeBuf.toString("base64"),
            },
          ],
        });
        if (!replayOutcome.ok) {
          assert.fail(replayOutcome.message);
        }
        assert.equal(replayOutcome.ack.conflicts.length, 0);
        assert.equal(replayOutcome.ack.unconfirmed.length, 0);

        // 4. Conflicting immutable transcript_entry returns conflict and keeps original intact.
        const conflictOutcome = storage.ingestBatch({
          ...missingBatch,
          blobs: [],
          attachments: [],
          transcriptEntries: [
            {
              factHash: sha256Hex("tampered"),
              entry: {
                ...missingBatch.transcriptEntries[0]!.entry,
                summary: "tampered summary",
              },
            },
          ],
        });
        if (!conflictOutcome.ok) {
          assert.fail(conflictOutcome.message);
        }
        assert.equal(conflictOutcome.ack.conflicts.length, 1);
        assert.equal(conflictOutcome.ack.conflicts[0]?.factId, "ent_text_1");
        assert.equal(
          storage.getTranscriptRecord("ent_text_1")?.summary,
          undefined,
        );
      } finally {
        storage.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
