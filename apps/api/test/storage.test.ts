import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { HubStorage } from "../src/storage.ts";
import {
  buildTestBatch,
  type TestBatchInput,
} from "./support/archive-facts.ts";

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
        const missingBatch: TestBatchInput = {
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

        const missingOutcome = storage.ingestBatch(
          buildTestBatch(missingBatch),
        );
        if (!missingOutcome.ok) {
          assert.fail(missingOutcome.message);
        }
        assert.equal(missingOutcome.ack.acked.length, 0);
        assert.equal(missingOutcome.ack.conflicts.length, 0);
        assert.deepStrictEqual(
          missingOutcome.ack.unconfirmed.map((u) => ({
            factType: u.factType,
            reason: u.reason,
            missingId: u.missingId,
          })),
          [
            {
              factType: "attachment",
              reason: "MISSING_BLOB",
              missingId: attHash,
            },
            {
              factType: "transcript_entry",
              reason: "MISSING_BLOB",
              missingId: largeHash,
            },
            {
              factType: "transcript_entry",
              reason: "MISSING_BLOB",
              missingId: attHash,
            },
          ],
        );
        assert.equal(storage.getTranscriptRecord("ent_text_1"), undefined);
        assert.equal(storage.getAttachmentContent("att_1"), undefined);

        // 2. Retry with blobs delivered -> confirms all and compresses large payloads.
        const fullOutcome = storage.ingestBatch(
          buildTestBatch({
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
          }),
        );
        if (!fullOutcome.ok) {
          assert.fail(fullOutcome.message);
        }
        assert.equal(fullOutcome.ack.unconfirmed.length, 0);
        assert.equal(fullOutcome.ack.conflicts.length, 0);
        assert.equal(fullOutcome.ack.ackedBlobs.length, 2);
        assert.equal(fullOutcome.ack.acked.length, 3);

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

        // 3. Idempotent replay with same factId/contentSha256 succeeds.
        const replayOutcome = storage.ingestBatch(
          buildTestBatch({
            ...missingBatch,
            blobs: [
              {
                blobHash: largeHash,
                byteLength: largeBuf.byteLength,
                encoding: "base64",
                contentBase64: largeBuf.toString("base64"),
              },
            ],
          }),
        );
        if (!replayOutcome.ok) {
          assert.fail(replayOutcome.message);
        }
        assert.equal(replayOutcome.ack.conflicts.length, 0);
        assert.equal(replayOutcome.ack.unconfirmed.length, 0);

        // 4. Conflicting immutable transcript_entry returns conflict and keeps original intact.
        const conflictOutcome = storage.ingestBatch(
          buildTestBatch({
            ...missingBatch,
            blobs: [],
            attachments: [],
            transcriptEntries: [
              {
                factHash: sha256Hex("tampered"),
                entry: {
                  ...missingBatch.transcriptEntries![0]!.entry,
                  summary: "tampered summary",
                },
              },
            ],
          }),
        );
        if (!conflictOutcome.ok) {
          assert.fail(conflictOutcome.message);
        }
        assert.equal(conflictOutcome.ack.conflicts.length, 1);
        assert.equal(
          conflictOutcome.ack.conflicts[0]?.factType,
          "transcript_entry",
        );
        assert.equal(
          conflictOutcome.ack.conflicts[0]?.reason,
          "OBJECT_INVARIANT_CONFLICT",
        );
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

  void it(
    "detects tampered immutable facts under distinct factIds, accepts replayed merged terminal turns/toolCalls, and isolates conflicts per fact via SAVEPOINT",
    { timeout: 15_000 },
    () => {
      const { dir, dbPath } = makeTempDbPath();
      const storage = new HubStorage({ dbPath });
      try {
        const t0 = "2026-12-13T04:00:00.000Z";
        const t1 = "2026-12-13T04:00:10.000Z";
        const target = { harness: "codex", model: "gpt-5-codex" };
        const workspace = {
          mode: "inherit" as const,
          requestedCwd: "/tmp/ws",
          effectiveCwd: "/tmp/ws",
          keepWorktree: false,
          worktreeRetained: false,
        };

        // 1. Forged identical client factHash on tampered immutable entries must still conflict (409).
        const initialImmutable = storage.ingestBatch(
          buildTestBatch({
            nodeId: "node-1",
            sentAt: t0,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: "same-session-hash",
                session: {
                  sessionId: "ses_imm",
                  nodeId: "node-1",
                  lifecycle: "open",
                  summaryStatus: "running",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 1,
                  latestTurnId: "trn_imm",
                  latestTurnStatus: "running",
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
            ],
            turns: [
              {
                factHash: "h_trn_running",
                turn: {
                  turnId: "trn_imm",
                  sessionId: "ses_imm",
                  turnSeq: 1,
                  status: "running",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  observedTarget: {
                    harnessVersion: "0.177.0",
                    nativeSessionId: "thr_1",
                  },
                  promptText: "Hello",
                  replyDeliveryStatus: "pending",
                  hasTranscriptGap: false,
                  startedAt: t0,
                },
              },
            ],
            transcriptEntries: [
              {
                factHash: "same-client-hash",
                entry: {
                  entryId: "ent_c1",
                  sessionId: "ses_imm",
                  sequence: 1,
                  turnId: "trn_imm",
                  observedAt: t0,
                  source: "harness",
                  harness: "codex",
                  kind: "user_prompt",
                  role: "standalone",
                  contentText: "Original prompt",
                  byteLength: 15,
                  completeness: "complete",
                },
              },
            ],
            toolCalls: [
              {
                factHash: "h_tc_started",
                toolCall: {
                  toolCallId: "tc_imm",
                  sessionId: "ses_imm",
                  turnId: "trn_imm",
                  toolName: "exec_command",
                  status: "started",
                  startedAt: t0,
                  inputEntryId: "ent_c1",
                  completeness: "unknown",
                },
              },
            ],
            milestones: [
              {
                factHash: "same-mil-hash",
                milestone: {
                  milestoneId: "mil_c1",
                  sessionId: "ses_imm",
                  sequence: 1,
                  turnId: "trn_imm",
                  kind: "turn.accepted",
                  observedAt: t0,
                  summary: "Original milestone",
                },
              },
            ],
            usageLedger: [
              {
                factHash: "same-ldg-hash",
                entry: {
                  ledgerId: "ldg_c1",
                  nodeId: "node-1",
                  sessionId: "ses_imm",
                  turnId: "trn_imm",
                  harness: "codex",
                  observedAt: t0,
                  tokens: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
                },
              },
            ],
            quotaSnapshots: [],
          }),
        );
        assert.equal(initialImmutable.ok, true);
        if (initialImmutable.ok) {
          assert.equal(initialImmutable.ack.conflicts.length, 0);
        }

        // Replaying identical immutable entries with a different client factHash succeeds.
        const replayDiffHash = storage.ingestBatch(
          buildTestBatch({
            nodeId: "node-1",
            sentAt: t0,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [],
            transcriptEntries: [
              {
                factHash: "different-client-hash",
                entry: {
                  entryId: "ent_c1",
                  sessionId: "ses_imm",
                  sequence: 1,
                  turnId: "trn_imm",
                  observedAt: t0,
                  source: "harness",
                  harness: "codex",
                  kind: "user_prompt",
                  role: "standalone",
                  contentText: "Original prompt",
                  byteLength: 15,
                  completeness: "complete",
                },
              },
            ],
            toolCalls: [],
            milestones: [
              {
                factHash: "different-mil-hash",
                milestone: {
                  milestoneId: "mil_c1",
                  sessionId: "ses_imm",
                  sequence: 1,
                  turnId: "trn_imm",
                  kind: "turn.accepted",
                  observedAt: t0,
                  summary: "Original milestone",
                },
              },
            ],
            usageLedger: [
              {
                factHash: "different-ldg-hash",
                entry: {
                  ledgerId: "ldg_c1",
                  nodeId: "node-1",
                  sessionId: "ses_imm",
                  turnId: "trn_imm",
                  harness: "codex",
                  observedAt: t0,
                  tokens: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
                },
              },
            ],
            quotaSnapshots: [],
          }),
        );
        assert.equal(replayDiffHash.ok, true);
        if (replayDiffHash.ok) {
          assert.equal(replayDiffHash.ack.conflicts.length, 0);
          assert.equal(replayDiffHash.ack.acked.length, 3);
        }

        // Tampering immutable facts while valid sibling session is in the same batch isolates conflicts per fact!
        const forgedConflict = storage.ingestBatch(
          buildTestBatch({
            nodeId: "node-1",
            sentAt: t1,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: "h_ses_new_should_rollback",
                session: {
                  sessionId: "ses_should_rollback",
                  nodeId: "node-1",
                  lifecycle: "open",
                  summaryStatus: "created",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 0,
                  createdAt: t1,
                  updatedAt: t1,
                },
              },
            ],
            turns: [],
            transcriptEntries: [
              {
                factHash: "same-client-hash",
                entry: {
                  entryId: "ent_c1",
                  sessionId: "ses_imm",
                  sequence: 1,
                  turnId: "trn_imm",
                  observedAt: t0,
                  source: "harness",
                  harness: "codex",
                  kind: "user_prompt",
                  role: "standalone",
                  contentText: "TAMPERED DIFFERENT PROMPT",
                  byteLength: 15,
                  completeness: "missing_gap",
                },
              },
            ],
            toolCalls: [],
            milestones: [
              {
                factHash: "same-mil-hash",
                milestone: {
                  milestoneId: "mil_c1",
                  sessionId: "ses_imm",
                  sequence: 1,
                  turnId: "trn_imm",
                  kind: "turn.accepted",
                  observedAt: t0,
                  summary: "TAMPERED milestone",
                },
              },
            ],
            usageLedger: [
              {
                factHash: "same-ldg-hash",
                entry: {
                  ledgerId: "ldg_c1",
                  nodeId: "node-1",
                  sessionId: "ses_imm",
                  turnId: "trn_imm",
                  harness: "codex",
                  observedAt: t0,
                  tokens: {
                    inputTokens: 999,
                    outputTokens: 5,
                    totalTokens: 1004,
                  },
                },
              },
            ],
            quotaSnapshots: [],
          }),
        );
        assert.equal(forgedConflict.ok, true);
        if (forgedConflict.ok) {
          // Valid sibling session commits independently while the 3 conflicting facts are rejected.
          assert.equal(forgedConflict.ack.acked.length, 1);
          assert.equal(forgedConflict.ack.acked[0]?.factType, "session_state");
          assert.equal(forgedConflict.ack.unconfirmed.length, 0);
          assert.equal(forgedConflict.ack.conflicts.length, 3);
        }
        assert.equal(
          storage.getTranscriptRecord("ent_c1")?.contentText,
          "Original prompt",
        );
        assert.ok(
          storage.getSessionDetail("ses_should_rollback") !== undefined,
        );
        assert.equal(storage.getNodeDetail("node-1")?.lastHeartbeatAt, t1);

        // 2. Settle turn and toolCall via delta, then replay full-row terminal snapshot with a new factHash.
        const settleDelta = storage.ingestBatch(
          buildTestBatch({
            nodeId: "node-1",
            sentAt: t1,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [
              {
                factHash: "h_trn_completed_delta",
                turn: {
                  turnId: "trn_imm",
                  sessionId: "ses_imm",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  resultText: "World",
                  replyDeliveryStatus: "delivered",
                  hasTranscriptGap: false,
                  startedAt: t0,
                  endedAt: t1,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [
              {
                factHash: "h_tc_completed_delta",
                toolCall: {
                  toolCallId: "tc_imm",
                  sessionId: "ses_imm",
                  turnId: "trn_imm",
                  toolName: "exec_command",
                  status: "completed",
                  startedAt: t0,
                  endedAt: t1,
                  durationMs: 100,
                  completeness: "complete",
                },
              },
            ],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        );
        assert.equal(settleDelta.ok, true);
        if (settleDelta.ok) {
          assert.equal(settleDelta.ack.conflicts.length, 0);
        }

        const projectedTurn = storage.getTurnDetail("trn_imm")!.turn;
        const toolDetailImm = storage.getTurnToolCallDetail(
          "trn_imm",
          "tc_imm",
        );
        assert.equal(toolDetailImm.kind, "ok");
        const { childToolCallIds: _ignoredImm, ...projectedToolCall } =
          toolDetailImm.detail.toolCall;
        assert.equal(projectedTurn.promptText, "Hello");
        assert.equal(projectedTurn.resultText, "World");
        assert.equal(projectedTurn.observedTarget?.nativeSessionId, "thr_1");
        assert.equal(projectedToolCall.inputEntryId, "ent_c1");

        const fullSnapshotReplay = storage.ingestBatch(
          buildTestBatch({
            nodeId: "node-1",
            sentAt: t1,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [
              {
                factHash: "h_trn_completed_full_snapshot",
                turn: projectedTurn,
              },
            ],
            transcriptEntries: [],
            toolCalls: [
              {
                factHash: "h_tc_completed_full_snapshot",
                toolCall: projectedToolCall,
              },
            ],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        );
        assert.equal(fullSnapshotReplay.ok, true);
        if (fullSnapshotReplay.ok) {
          assert.equal(fullSnapshotReplay.ack.conflicts.length, 0);
          assert.equal(fullSnapshotReplay.ack.acked.length, 2);
        }

        // 3. Duplicate (session_id, turn_seq) with different turnId conflicts and rolls back.
        const dupSeqOutcome = storage.ingestBatch(
          buildTestBatch({
            nodeId: "node-1",
            sentAt: t1,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [
              {
                factHash: "h_trn_dup_seq",
                turn: {
                  turnId: "trn_dup_seq",
                  sessionId: "ses_imm",
                  turnSeq: 1,
                  status: "running",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "pending",
                  hasTranscriptGap: false,
                  startedAt: t1,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        );
        assert.equal(dupSeqOutcome.ok, true);
        if (dupSeqOutcome.ok) {
          assert.equal(dupSeqOutcome.ack.conflicts.length, 1);
          assert.equal(
            dupSeqOutcome.ack.conflicts[0]?.factType,
            "turn_observation",
          );
          assert.equal(
            dupSeqOutcome.ack.conflicts[0]?.reason,
            "OBJECT_INVARIANT_CONFLICT",
          );
          assert.equal(dupSeqOutcome.ack.acked.length, 0);
        }
        assert.equal(storage.getTurnDetail("trn_dup_seq"), undefined);

        // 4. Cross-node ownership conflict with child record returns 409 conflict (not ok: false / 400).
        const crossNodeOutcome = storage.ingestBatch(
          buildTestBatch({
            nodeId: "node-other",
            sentAt: t1,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: "h_cross_ses",
                session: {
                  sessionId: "ses_imm",
                  nodeId: "node-other",
                  lifecycle: "open",
                  summaryStatus: "running",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 1,
                  createdAt: t0,
                  updatedAt: t1,
                },
              },
            ],
            turns: [
              {
                factHash: "h_cross_trn",
                turn: {
                  turnId: "trn_cross_pollute",
                  sessionId: "ses_imm",
                  turnSeq: 2,
                  status: "running",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "pending",
                  hasTranscriptGap: false,
                  startedAt: t1,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        );
        assert.equal(crossNodeOutcome.ok, true);
        if (crossNodeOutcome.ok) {
          assert.ok(crossNodeOutcome.ack.conflicts.length >= 1);
          assert.equal(crossNodeOutcome.ack.acked.length, 0);
        }
        assert.equal(storage.getNodeDetail("node-other")?.sessionsCount, 0);
        assert.equal(storage.getTurnDetail("trn_cross_pollute"), undefined);
      } finally {
        storage.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  void it(
    "skips blob decompression for out-of-window rows while advancing batch keyset sequence in iterateExecutionExportRecords",
    { timeout: 15_000 },
    () => {
      const { dir, dbPath } = makeTempDbPath();
      const storage = new HubStorage({ dbPath });
      const tOut = "2026-12-13T08:00:00.000Z";
      const tIn = "2026-12-13T09:00:00.000Z";
      const outText = "out-of-window-compressible-payload-".repeat(20);
      const outBuf = Buffer.from(outText, "utf8");
      const outHash = sha256Hex(outBuf);
      const inText = "in-window-payload";
      const inBuf = Buffer.from(inText, "utf8");
      const inHash = sha256Hex(inBuf);
      const target = { harness: "codex", model: "gpt-5-codex" };
      const workspace = {
        mode: "inherit" as const,
        requestedCwd: "/tmp/ws-exp",
        effectiveCwd: "/tmp/ws-exp",
        keepWorktree: false,
        worktreeRetained: false,
      };

      try {
        const outEntries = Array.from({ length: 105 }, (_, idx) => {
          const seq = idx + 1;
          const entryId = `ent_skip_${String(seq).padStart(3, "0")}`;
          return {
            factHash: sha256Hex(entryId),
            entry: {
              entryId,
              sessionId: "ses_skip",
              sequence: seq,
              turnId: "trn_skip",
              observedAt: tOut,
              source: "harness" as const,
              harness: "codex",
              kind: "assistant_message" as const,
              role: "standalone" as const,
              contentBlobHash: outHash,
              byteLength: outBuf.byteLength,
              completeness: "complete" as const,
            },
          };
        });

        const ingest = storage.ingestBatch(
          buildTestBatch({
            nodeId: "node-skip",
            sentAt: tIn,
            blobs: [
              {
                blobHash: outHash,
                byteLength: outBuf.byteLength,
                encoding: "base64",
                contentBase64: outBuf.toString("base64"),
              },
              {
                blobHash: inHash,
                byteLength: inBuf.byteLength,
                encoding: "base64",
                contentBase64: inBuf.toString("base64"),
              },
            ],
            attachments: [],
            sessions: [
              {
                factHash: sha256Hex("ses_skip"),
                session: {
                  sessionId: "ses_skip",
                  nodeId: "node-skip",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_skip",
                  latestTurnStatus: "completed",
                  createdAt: tOut,
                  updatedAt: tIn,
                },
              },
            ],
            turns: [
              {
                factHash: sha256Hex("trn_skip"),
                turn: {
                  turnId: "trn_skip",
                  sessionId: "ses_skip",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "no_reply_body",
                  hasTranscriptGap: false,
                  startedAt: tOut,
                  endedAt: tIn,
                },
              },
            ],
            transcriptEntries: [
              ...outEntries,
              {
                factHash: sha256Hex("ent_keep_in_window"),
                entry: {
                  entryId: "ent_keep_in_window",
                  sessionId: "ses_skip",
                  sequence: 106,
                  turnId: "trn_skip",
                  observedAt: tIn,
                  source: "harness",
                  harness: "codex",
                  kind: "assistant_message",
                  role: "final",
                  contentBlobHash: inHash,
                  byteLength: inBuf.byteLength,
                  completeness: "complete",
                },
              },
            ],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        );
        assert.equal(ingest.ok, true);
        storage.close();

        // Tamper with ONLY the out-of-window blob in SQLite; export within [tIn, tIn] must not touch it.
        const rawDb = new DatabaseSync(dbPath);
        try {
          rawDb
            .prepare("UPDATE hub_blobs SET content = ? WHERE blob_hash = ?")
            .run(Buffer.from("corrupted-out-of-window-bytes"), outHash);
        } finally {
          rawDb.close();
        }

        const reopened = new HubStorage({ dbPath });
        try {
          const exported = [
            ...reopened.iterateExecutionExportRecords({ from: tIn, to: tIn }),
          ].filter((r) => r.recordType === "transcript_entry");
          assert.deepStrictEqual(
            exported.map((r) => r.entryId),
            ["ent_keep_in_window"],
          );
          assert.equal(exported[0]?.contentText, inText);
        } finally {
          reopened.close();
        }
      } finally {
        storage.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  void it(
    "allows active tool_call enrichment across sync batches and post-terminal parentToolCallId backfill while rejecting tampered settled fields",
    { timeout: 15_000 },
    () => {
      const { dir, dbPath } = makeTempDbPath();
      const storage = new HubStorage({ dbPath });
      try {
        const t0 = "2026-12-13T10:00:00.000Z";
        const t1 = "2026-12-13T10:00:01.000Z";
        const target = { harness: "opencode", model: "opencode-go/minimax-m4" };
        const workspace = {
          mode: "inherit" as const,
          requestedCwd: "/tmp/ws-tc",
          effectiveCwd: "/tmp/ws-tc",
          keepWorktree: false,
          worktreeRetained: false,
        };

        const activeStep = storage.ingestBatch(
          buildTestBatch({
            nodeId: "node-tc",
            sentAt: t0,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: "h_ses_tc",
                session: {
                  sessionId: "ses_tc",
                  nodeId: "node-tc",
                  lifecycle: "open",
                  summaryStatus: "running",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 1,
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
            ],
            turns: [
              {
                factHash: "h_trn_tc",
                turn: {
                  turnId: "trn_tc",
                  sessionId: "ses_tc",
                  turnSeq: 1,
                  status: "running",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "pending",
                  hasTranscriptGap: false,
                  startedAt: t0,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [
              {
                factHash: "h_tc_1",
                toolCall: {
                  toolCallId: "tc_refine",
                  sessionId: "ses_tc",
                  turnId: "trn_tc",
                  toolName: "tool",
                  status: "in_progress",
                  startedAt: t0,
                  inputEntryId: "ent_in_placeholder",
                  outputEntryId: "ent_out_progress",
                  completeness: "unknown",
                },
              },
            ],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        );
        assert.equal(activeStep.ok, true);
        if (activeStep.ok) {
          assert.equal(activeStep.ack.conflicts.length, 0);
        }

        const settleStep = storage.ingestBatch(
          buildTestBatch({
            nodeId: "node-tc",
            sentAt: t1,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [],
            transcriptEntries: [],
            toolCalls: [
              {
                factHash: "h_tc_2",
                toolCall: {
                  toolCallId: "tc_refine",
                  sessionId: "ses_tc",
                  turnId: "trn_tc",
                  toolName: "read",
                  status: "completed",
                  startedAt: t0,
                  endedAt: t1,
                  durationMs: 120,
                  inputEntryId: "ent_in_real",
                  outputEntryId: "ent_out_final",
                  completeness: "complete",
                },
              },
            ],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        );
        assert.equal(settleStep.ok, true);
        if (settleStep.ok) {
          assert.equal(settleStep.ack.conflicts.length, 0);
        }

        const parentBackfill = storage.ingestBatch(
          buildTestBatch({
            nodeId: "node-tc",
            sentAt: t1,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [],
            transcriptEntries: [],
            toolCalls: [
              {
                factHash: "h_tc_3",
                toolCall: {
                  toolCallId: "tc_refine",
                  sessionId: "ses_tc",
                  turnId: "trn_tc",
                  parentToolCallId: "tc_parent",
                  toolName: "read",
                  status: "completed",
                  startedAt: t0,
                  endedAt: t1,
                  durationMs: 120,
                  inputEntryId: "ent_in_real",
                  outputEntryId: "ent_out_final",
                  completeness: "complete",
                },
              },
            ],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        );
        assert.equal(parentBackfill.ok, true);
        if (parentBackfill.ok) {
          assert.equal(parentBackfill.ack.conflicts.length, 0);
        }

        const refinedDetail = storage.getTurnToolCallDetail(
          "trn_tc",
          "tc_refine",
        );
        assert.equal(refinedDetail.kind, "ok");
        const refined = refinedDetail.detail.toolCall;
        assert.equal(refined.toolName, "read");
        assert.equal(refined.inputEntryId, "ent_in_real");
        assert.equal(refined.outputEntryId, "ent_out_final");
        assert.equal(refined.parentToolCallId, "tc_parent");

        // Post-terminal mutation of toolName/outputEntryId must conflict cleanly.
        const postTerminalTamper = storage.ingestBatch(
          buildTestBatch({
            nodeId: "node-tc",
            sentAt: t1,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [],
            transcriptEntries: [],
            toolCalls: [
              {
                factHash: "h_tc_tamper",
                toolCall: {
                  toolCallId: "tc_refine",
                  sessionId: "ses_tc",
                  turnId: "trn_tc",
                  parentToolCallId: "tc_parent",
                  toolName: "bash",
                  status: "completed",
                  startedAt: t0,
                  endedAt: t1,
                  durationMs: 120,
                  inputEntryId: "ent_in_real",
                  outputEntryId: "ent_out_tampered",
                  completeness: "complete",
                },
              },
            ],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        );
        assert.equal(postTerminalTamper.ok, true);
        if (postTerminalTamper.ok) {
          assert.equal(postTerminalTamper.ack.conflicts.length, 1);
          assert.equal(
            postTerminalTamper.ack.conflicts[0]?.factType,
            "tool_call_observation",
          );
          assert.equal(
            postTerminalTamper.ack.conflicts[0]?.reason,
            "OBJECT_INVARIANT_CONFLICT",
          );
        }
      } finally {
        storage.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  void it("does not leak hub_blobs.encoding across text entries and attachments with identical SHA-256", () => {
    const { dir, dbPath } = makeTempDbPath();
    const storage = new HubStorage({ dbPath });
    try {
      const t0 = "2026-12-14T01:00:00.000Z";
      const t1 = "2026-12-14T01:01:00.000Z";
      const payloadA = "SHARED_PAYLOAD_TEXT";
      const bufA = Buffer.from(payloadA, "utf8");
      const hashA = sha256Hex(bufA);
      const payloadB = "initial prompt";
      const bufB = Buffer.from(payloadB, "utf8");
      const hashB = sha256Hex(bufB);
      const captionDistinct = "Explicit hub attachment caption";
      const captionBuf = Buffer.from(captionDistinct, "utf8");
      const captionHash = sha256Hex(captionBuf);
      const target = { harness: "codex", model: "gpt-5-codex" };
      const workspace = {
        mode: "inherit" as const,
        requestedCwd: "/tmp/ws-col",
        effectiveCwd: "/tmp/ws-col",
        keepWorktree: false,
        worktreeRetained: false,
      };

      // Batch 1: turn 1 with promptText = payloadB creates hashB with encoding='utf8' in hub_blobs,
      // plus binary attachment with payloadA creates hashA with encoding='binary' in hub_blobs.
      const batch1 = storage.ingestBatch(
        buildTestBatch({
          nodeId: "node-col",
          sentAt: t0,
          blobs: [
            {
              blobHash: hashA,
              byteLength: bufA.byteLength,
              encoding: "base64",
              contentBase64: bufA.toString("base64"),
            },
          ],
          attachments: [
            {
              attachmentId: "att_hub_a",
              sessionId: "ses_hub_col",
              turnId: "trn_hub_col",
              delivery: "inline_bytes",
              originalName: "a.txt",
              byteLength: bufA.byteLength,
              sha256: hashA,
              blobHash: hashA,
            },
          ],
          sessions: [
            {
              factHash: sha256Hex("ses_hub_col"),
              session: {
                sessionId: "ses_hub_col",
                nodeId: "node-col",
                lifecycle: "open",
                summaryStatus: "idle",
                executionTarget: target,
                effortSelection: "harness_default",
                workspace,
                archiveMode: "hub",
                nativeContextRecoverable: true,
                turnCount: 1,
                latestTurnId: "trn_hub_col",
                latestTurnStatus: "completed",
                createdAt: t0,
                updatedAt: t0,
              },
            },
          ],
          turns: [
            {
              factHash: sha256Hex("trn_hub_col"),
              turn: {
                turnId: "trn_hub_col",
                sessionId: "ses_hub_col",
                turnSeq: 1,
                status: "completed",
                requestedTarget: target,
                effortSelection: "harness_default",
                promptText: payloadB,
                resultText: payloadA,
                replyDeliveryStatus: "delivered",
                hasTranscriptGap: false,
                startedAt: t0,
                endedAt: t1,
              },
            },
          ],
          transcriptEntries: [
            {
              factHash: sha256Hex("ent_hub_att_a"),
              entry: {
                entryId: "ent_hub_att_a",
                sessionId: "ses_hub_col",
                sequence: 1,
                turnId: "trn_hub_col",
                observedAt: t0,
                source: "harness",
                harness: "codex",
                kind: "attachment",
                role: "standalone",
                byteLength: bufA.byteLength,
                completeness: "complete",
                attachment: {
                  attachmentId: "att_hub_a",
                  delivery: "inline_bytes",
                  originalName: "a.txt",
                  byteLength: bufA.byteLength,
                  sha256: hashA,
                },
              },
            },
            {
              factHash: sha256Hex("ent_hub_text_a"),
              entry: {
                entryId: "ent_hub_text_a",
                sessionId: "ses_hub_col",
                sequence: 2,
                turnId: "trn_hub_col",
                observedAt: t0,
                source: "harness",
                harness: "codex",
                kind: "assistant_message",
                role: "final",
                contentBlobHash: hashA,
                byteLength: bufA.byteLength,
                completeness: "complete",
              },
            },
          ],
          toolCalls: [],
          milestones: [],
          usageLedger: [],
          quotaSnapshots: [],
        }),
      );
      assert.equal(batch1.ok, true);
      if (batch1.ok) {
        assert.equal(batch1.ack.unconfirmed.length, 0);
        assert.equal(batch1.ack.conflicts.length, 0);
      }

      // Batch 2: hashB already exists in hub_blobs with encoding='utf8' from turn.promptText!
      // Both modern (no contentBlobHash) and legacy (contentBlobHash: hashB, no contentText)
      // attachments must NOT fabricate contentText; attachments WITH explicit contentText must keep it.
      const batch2 = storage.ingestBatch(
        buildTestBatch({
          nodeId: "node-col",
          sentAt: t1,
          blobs: [
            {
              blobHash: hashB,
              byteLength: bufB.byteLength,
              encoding: "base64",
              contentBase64: bufB.toString("base64"),
            },
            {
              blobHash: captionHash,
              byteLength: captionBuf.byteLength,
              encoding: "base64",
              contentBase64: captionBuf.toString("base64"),
            },
          ],
          attachments: [
            {
              attachmentId: "att_hub_b_modern",
              sessionId: "ses_hub_col",
              turnId: "trn_hub_col",
              delivery: "inline_bytes",
              originalName: "b-modern.bin",
              byteLength: bufB.byteLength,
              sha256: hashB,
              blobHash: hashB,
            },
            {
              attachmentId: "att_hub_b_legacy",
              sessionId: "ses_hub_col",
              turnId: "trn_hub_col",
              delivery: "inline_bytes",
              originalName: "b-legacy.bin",
              byteLength: bufB.byteLength,
              sha256: hashB,
              blobHash: hashB,
            },
            {
              attachmentId: "att_hub_exp_dist",
              sessionId: "ses_hub_col",
              turnId: "trn_hub_col",
              delivery: "inline_bytes",
              originalName: "exp-dist.bin",
              byteLength: bufB.byteLength,
              sha256: hashB,
              blobHash: hashB,
            },
            {
              attachmentId: "att_hub_exp_same",
              sessionId: "ses_hub_col",
              turnId: "trn_hub_col",
              delivery: "inline_bytes",
              originalName: "exp-same.txt",
              byteLength: bufA.byteLength,
              sha256: hashA,
              blobHash: hashA,
            },
          ],
          sessions: [],
          turns: [],
          transcriptEntries: [
            {
              factHash: sha256Hex("ent_hub_att_b_modern"),
              entry: {
                entryId: "ent_hub_att_b_modern",
                sessionId: "ses_hub_col",
                sequence: 3,
                turnId: "trn_hub_col",
                observedAt: t1,
                source: "harness",
                harness: "codex",
                kind: "attachment",
                role: "standalone",
                byteLength: bufB.byteLength,
                completeness: "complete",
                attachment: {
                  attachmentId: "att_hub_b_modern",
                  delivery: "inline_bytes",
                  originalName: "b-modern.bin",
                  byteLength: bufB.byteLength,
                  sha256: hashB,
                },
              },
            },
            {
              factHash: sha256Hex("ent_hub_att_b_legacy"),
              entry: {
                entryId: "ent_hub_att_b_legacy",
                sessionId: "ses_hub_col",
                sequence: 4,
                turnId: "trn_hub_col",
                observedAt: t1,
                source: "harness",
                harness: "codex",
                kind: "attachment",
                role: "standalone",
                contentBlobHash: hashB,
                byteLength: bufB.byteLength,
                completeness: "complete",
                attachment: {
                  attachmentId: "att_hub_b_legacy",
                  delivery: "inline_bytes",
                  originalName: "b-legacy.bin",
                  byteLength: bufB.byteLength,
                  sha256: hashB,
                },
              },
            },
            {
              factHash: sha256Hex("ent_hub_att_exp_dist"),
              entry: {
                entryId: "ent_hub_att_exp_dist",
                sessionId: "ses_hub_col",
                sequence: 5,
                turnId: "trn_hub_col",
                observedAt: t1,
                source: "harness",
                harness: "codex",
                kind: "attachment",
                role: "standalone",
                contentBlobHash: captionHash,
                contentText: captionDistinct,
                byteLength: bufB.byteLength,
                completeness: "complete",
                attachment: {
                  attachmentId: "att_hub_exp_dist",
                  delivery: "inline_bytes",
                  originalName: "exp-dist.bin",
                  byteLength: bufB.byteLength,
                  sha256: hashB,
                },
              },
            },
            {
              factHash: sha256Hex("ent_hub_att_exp_same"),
              entry: {
                entryId: "ent_hub_att_exp_same",
                sessionId: "ses_hub_col",
                sequence: 6,
                turnId: "trn_hub_col",
                observedAt: t1,
                source: "harness",
                harness: "codex",
                kind: "attachment",
                role: "standalone",
                contentBlobHash: hashA,
                contentText: payloadA,
                byteLength: bufA.byteLength,
                completeness: "complete",
                attachment: {
                  attachmentId: "att_hub_exp_same",
                  delivery: "inline_bytes",
                  originalName: "exp-same.txt",
                  byteLength: bufA.byteLength,
                  sha256: hashA,
                },
              },
            },
          ],
          toolCalls: [],
          milestones: [],
          usageLedger: [],
          quotaSnapshots: [],
        }),
      );
      assert.equal(batch2.ok, true);
      if (batch2.ok) {
        assert.equal(batch2.ack.unconfirmed.length, 0);
        assert.equal(batch2.ack.conflicts.length, 0);
      }

      assert.equal(
        storage.getTranscriptRecord("ent_hub_att_a")?.contentText,
        undefined,
      );
      assert.equal(
        storage.getTranscriptRecord("ent_hub_text_a")?.contentText,
        payloadA,
      );
      assert.equal(
        storage.getTranscriptRecord("ent_hub_att_b_modern")?.contentText,
        undefined,
      );
      assert.equal(
        storage.getTranscriptRecord("ent_hub_att_b_legacy")?.contentText,
        undefined,
      );
      assert.equal(
        storage.getTranscriptRecord("ent_hub_att_exp_dist")?.contentText,
        captionDistinct,
      );
      assert.equal(
        storage.getTranscriptRecord("ent_hub_att_exp_same")?.contentText,
        payloadA,
      );

      const exported = [
        ...storage.iterateExecutionExportRecords({ sessionId: "ses_hub_col" }),
      ].filter((r) => r.recordType === "transcript_entry");
      const byId = new Map(exported.map((r) => [r.entryId, r]));
      assert.equal(byId.get("ent_hub_att_a")?.contentText, undefined);
      assert.equal(byId.get("ent_hub_text_a")?.contentText, payloadA);
      assert.equal(byId.get("ent_hub_att_b_modern")?.contentText, undefined);
      assert.equal(byId.get("ent_hub_att_b_legacy")?.contentText, undefined);
      assert.equal(
        byId.get("ent_hub_att_exp_dist")?.contentText,
        captionDistinct,
      );
      assert.equal(byId.get("ent_hub_att_exp_same")?.contentText, payloadA);
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("queries archived milestones by session or turn with afterSeq-before-tail, default 50 tail, and ascending batch pagination", () => {
    const { dir, dbPath } = makeTempDbPath();
    const storage = new HubStorage({ dbPath });
    try {
      const t0 = "2026-12-16T00:00:00.000Z";
      const milestones: NonNullable<TestBatchInput["milestones"]>[number][] = [
        {
          factHash: sha256Hex("mil_s_created"),
          milestone: {
            milestoneId: "mil_s_created",
            sessionId: "ses_mil_1",
            sequence: 1,
            kind: "session.created",
            observedAt: t0,
            summary: "Session created",
          },
        },
      ];
      for (let seq = 2; seq <= 1005; seq += 1) {
        const turnId = seq <= 500 ? "trn_mil_1" : "trn_mil_2";
        milestones.push({
          factHash: sha256Hex(`mil_s_${String(seq)}`),
          milestone: {
            milestoneId: `mil_s_${String(seq)}`,
            sessionId: "ses_mil_1",
            sequence: seq,
            turnId,
            kind: "message.completed",
            observedAt: t0,
            summary: `Milestone ${String(seq)}`,
          },
        });
      }
      milestones.push({
        factHash: sha256Hex("mil_s_closed"),
        milestone: {
          milestoneId: "mil_s_closed",
          sessionId: "ses_mil_1",
          sequence: 1006,
          kind: "session.closed",
          observedAt: t0,
          summary: "Session closed",
        },
      });

      const ingested = storage.ingestBatch(
        buildTestBatch({
          nodeId: "node-mil-1",
          sentAt: t0,
          blobs: [],
          attachments: [],
          sessions: [
            {
              factHash: sha256Hex("ses_mil_1"),
              session: {
                sessionId: "ses_mil_1",
                nodeId: "node-mil-1",
                lifecycle: "closed",
                summaryStatus: "closed",
                executionTarget: { harness: "mcode", model: "acme/model" },
                effortSelection: "harness_default",
                workspace: {
                  mode: "inherit",
                  requestedCwd: "/tmp/w",
                  effectiveCwd: "/tmp/w",
                  keepWorktree: false,
                  worktreeRetained: false,
                },
                archiveMode: "hub",
                archiveHubUrl: "http://127.0.0.1:4310",
                nativeContextRecoverable: true,
                turnCount: 2,
                latestTurnId: "trn_mil_2",
                latestTurnStatus: "completed",
                createdAt: t0,
                updatedAt: t0,
                closedAt: t0,
              },
            },
            {
              factHash: sha256Hex("ses_mil_empty"),
              session: {
                sessionId: "ses_mil_empty",
                nodeId: "node-mil-1",
                lifecycle: "open",
                summaryStatus: "created",
                executionTarget: { harness: "mcode", model: "acme/model" },
                effortSelection: "harness_default",
                workspace: {
                  mode: "inherit",
                  requestedCwd: "/tmp/w",
                  effectiveCwd: "/tmp/w",
                  keepWorktree: false,
                  worktreeRetained: false,
                },
                archiveMode: "hub",
                archiveHubUrl: "http://127.0.0.1:4310",
                nativeContextRecoverable: true,
                turnCount: 0,
                createdAt: t0,
                updatedAt: t0,
              },
            },
          ],
          turns: [
            {
              factHash: sha256Hex("trn_mil_1"),
              turn: {
                turnId: "trn_mil_1",
                sessionId: "ses_mil_1",
                turnSeq: 1,
                status: "completed",
                requestedTarget: { harness: "mcode", model: "acme/model" },
                effortSelection: "harness_default",
                replyDeliveryStatus: "no_reply_body",
                hasTranscriptGap: false,
                startedAt: t0,
                endedAt: t0,
              },
            },
            {
              factHash: sha256Hex("trn_mil_2"),
              turn: {
                turnId: "trn_mil_2",
                sessionId: "ses_mil_1",
                turnSeq: 2,
                status: "completed",
                requestedTarget: { harness: "mcode", model: "acme/model" },
                effortSelection: "harness_default",
                replyDeliveryStatus: "no_reply_body",
                hasTranscriptGap: false,
                startedAt: t0,
                endedAt: t0,
              },
            },
          ],
          transcriptEntries: [],
          toolCalls: [],
          milestones,
          usageLedger: [],
          quotaSnapshots: [],
        }),
      );
      assert.equal(ingested.ok, true);

      assert.equal(storage.getSessionMilestones("ses_missing", {}), undefined);
      assert.equal(storage.getTurnMilestones("trn_missing", {}), undefined);

      // Default omits tail & afterSeq -> latest 50 ascending, including session.closed (turnId undefined).
      const defaultSession = storage.getSessionMilestones("ses_mil_1", {});
      assert.ok(defaultSession !== undefined);
      assert.equal(defaultSession.milestones.length, 50);
      assert.equal(defaultSession.milestones[0]?.sequence, 957);
      assert.equal(defaultSession.milestones.at(-1)?.sequence, 1006);
      assert.equal(defaultSession.milestones.at(-1)?.kind, "session.closed");
      assert.equal(defaultSession.milestones.at(-1)?.turnId, undefined);
      assert.equal(defaultSession.hasMore, false);

      // afterSeq without tail streams >1000 items across batches in ascending order without truncation at 50.
      const batch1 = storage.getSessionMilestones("ses_mil_1", { afterSeq: 0 });
      assert.ok(batch1 !== undefined);
      assert.equal(batch1.milestones.length, 1000);
      assert.equal(batch1.milestones[0]?.sequence, 1);
      assert.equal(batch1.milestones[0]?.kind, "session.created");
      assert.equal(batch1.milestones.at(-1)?.sequence, 1000);
      assert.equal(batch1.hasMore, true);
      assert.equal(batch1.nextAfterSeq, 1000);

      const batch2 = storage.getSessionMilestones("ses_mil_1", {
        afterSeq: batch1.nextAfterSeq,
      });
      assert.ok(batch2 !== undefined);
      assert.deepStrictEqual(
        batch2.milestones.map((m) => m.sequence),
        [1001, 1002, 1003, 1004, 1005, 1006],
      );
      assert.equal(batch2.hasMore, false);
      assert.equal(batch2.nextAfterSeq, undefined);

      // Turn-scoped query strictly excludes session-level (turnId IS NULL) and other turns.
      const turn1 = storage.getTurnMilestones("trn_mil_1", { afterSeq: 0 });
      assert.ok(turn1 !== undefined);
      assert.equal(turn1.sessionId, "ses_mil_1");
      assert.equal(turn1.turnId, "trn_mil_1");
      assert.equal(turn1.milestones.length, 499);
      assert.equal(turn1.milestones[0]?.sequence, 2);
      assert.equal(turn1.milestones.at(-1)?.sequence, 500);
      assert.equal(
        turn1.milestones.every((m) => m.turnId === "trn_mil_1"),
        true,
      );

      // afterSeq is applied BEFORE tail.
      const turn1Tail = storage.getTurnMilestones("trn_mil_1", {
        afterSeq: 495,
        tail: 3,
      });
      assert.ok(turn1Tail !== undefined);
      assert.deepStrictEqual(
        turn1Tail.milestones.map((m) => m.sequence),
        [498, 499, 500],
      );

      // Existing session with 0 milestones returns empty array cleanly.
      const emptySession = storage.getSessionMilestones("ses_mil_empty", {});
      assert.deepStrictEqual(emptySession, {
        sessionId: "ses_mil_empty",
        milestones: [],
        hasMore: false,
      });

      assert.throws(
        () => storage.getSessionMilestones("ses_mil_1", { tail: 0 }),
        RangeError,
      );
      assert.throws(
        () => storage.getSessionMilestones("ses_mil_1", { afterSeq: -1 }),
        RangeError,
      );
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
