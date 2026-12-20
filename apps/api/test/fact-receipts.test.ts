import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import {
  computeArchiveFactContentSha256,
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubIngestBatchAckSchema,
  type ArchiveFact,
} from "@star/protocol";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function makeTempDbPath(): { readonly dir: string; readonly dbPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "star-hub-fact-receipts-"));
  return { dir, dbPath: path.join(dir, "hub-v2.sqlite") };
}

function makeFact(
  input:
    | Omit<Extract<ArchiveFact, { factType: "session_state" }>, "contentSha256">
    | Omit<
        Extract<ArchiveFact, { factType: "turn_observation" }>,
        "contentSha256"
      >
    | Omit<
        Extract<ArchiveFact, { factType: "transcript_entry" }>,
        "contentSha256"
      >
    | Omit<Extract<ArchiveFact, { factType: "attachment" }>, "contentSha256">,
): ArchiveFact {
  return {
    ...input,
    contentSha256: computeArchiveFactContentSha256(input),
  };
}

void describe("Hub v2 ArchiveFact per-fact receipts and isolation", () => {
  void it("persists hub_facts and hub_turn_observations, handles replay idempotency, isolates single-fact conflicts, and prevents out-of-order regression", async () => {
    const { dir, dbPath } = makeTempDbPath();
    const ingestToken = "ingest-secret-token";
    const readToken = "read-secret-token";
    let storage = new HubStorage({ dbPath });
    let app = createHubApp({ storage, ingestToken, readToken });
    try {
      const t0 = "2026-12-20T01:00:00.000Z";
      const t1 = "2026-12-20T01:00:05.000Z";
      const t2 = "2026-12-20T01:00:10.000Z";
      const target = { harness: "codex", model: "gpt-5-codex" };
      const workspace = {
        mode: "inherit" as const,
        requestedCwd: "/tmp/ws",
        effectiveCwd: "/tmp/ws",
        keepWorktree: false,
        worktreeRetained: false,
      };

      const sesFact = makeFact({
        factId: "fct_000000000000000000000101",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: t0,
        subject: { sessionId: "ses_r1" },
        payload: {
          sessionId: "ses_r1",
          nodeId: "node-a",
          lifecycle: "open",
          summaryStatus: "running",
          executionTarget: target,
          effortSelection: "harness_default",
          workspace,
          archiveMode: "hub",
          allowNestedDispatch: false,
          nativeContextRecoverable: false,
          turnCount: 1,
          latestTurnId: "trn_r1",
          latestTurnStatus: "running",
          createdAt: t0,
          updatedAt: t0,
        },
      });
      // Completed arrives before running (out of order).
      const turnCompletedFact = makeFact({
        factId: "fct_000000000000000000000102",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t1,
        subject: { sessionId: "ses_r1", turnId: "trn_r1" },
        payload: {
          turnId: "trn_r1",
          sessionId: "ses_r1",
          turnSeq: 1,
          status: "completed",
          replyDeliveryStatus: "delivered",
          requestedTarget: target,
          effortSelection: "harness_default",
          resultText: "final answer",
          hasTranscriptGap: false,
          startedAt: t0,
          endedAt: t1,
        },
      });
      const turnRunningLateFact = makeFact({
        factId: "fct_000000000000000000000103",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t0,
        subject: { sessionId: "ses_r1", turnId: "trn_r1" },
        payload: {
          turnId: "trn_r1",
          sessionId: "ses_r1",
          turnSeq: 1,
          status: "running",
          replyDeliveryStatus: "pending",
          requestedTarget: target,
          effortSelection: "harness_default",
          promptText: "original prompt",
          hasTranscriptGap: false,
          startedAt: t0,
        },
      });

      const firstRes = await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ingestToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-a",
          sentAt: t1,
          blobs: [],
          facts: [sesFact, turnCompletedFact, turnRunningLateFact],
        }),
      });
      assert.equal(firstRes.status, 200);
      assert.equal(
        firstRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const firstAck = hubIngestBatchAckSchema.parse(await firstRes.json());
      assert.deepStrictEqual(firstAck.conflicts, []);
      assert.deepStrictEqual(firstAck.unconfirmed, []);
      assert.deepStrictEqual(
        firstAck.acked.map((a) => ({
          factId: a.factId,
          factType: a.factType,
          contentSha256: a.contentSha256,
          disposition: a.disposition,
        })),
        [
          {
            factId: sesFact.factId,
            factType: "session_state",
            contentSha256: sesFact.contentSha256,
            disposition: "stored",
          },
          {
            factId: turnCompletedFact.factId,
            factType: "turn_observation",
            contentSha256: turnCompletedFact.contentSha256,
            disposition: "stored",
          },
          {
            factId: turnRunningLateFact.factId,
            factType: "turn_observation",
            contentSha256: turnRunningLateFact.contentSha256,
            disposition: "stored",
          },
        ],
      );

      // Restart Hub and replay identical facts -> single copy kept, duplicate_same_content returned.
      storage.close();
      storage = new HubStorage({ dbPath });
      app = createHubApp({ storage, ingestToken, readToken });

      const replayRes = await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ingestToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-a",
          sentAt: t2,
          blobs: [],
          facts: [turnCompletedFact, turnRunningLateFact],
        }),
      });
      assert.equal(replayRes.status, 200);
      const replayAck = hubIngestBatchAckSchema.parse(await replayRes.json());
      assert.deepStrictEqual(
        replayAck.acked.map((a) => a.disposition),
        ["duplicate_same_content", "duplicate_same_content"],
      );

      // Read-only query via public read endpoint verifies completed state did not regress and prompt backfilled.
      const turnDetailRes = await app.request("/api/v2/turns/trn_r1", {
        headers: { authorization: `Bearer ${readToken}` },
      });
      assert.equal(turnDetailRes.status, 200);
      const turnDetail = (await turnDetailRes.json()) as {
        readonly turn: {
          readonly status: string;
          readonly promptText?: string;
          readonly resultText?: string;
        };
      };
      assert.equal(turnDetail.turn.status, "completed");
      assert.equal(turnDetail.turn.promptText, "original prompt");
      assert.equal(turnDetail.turn.resultText, "final answer");

      // Ingest token cannot query, modify, or delete archived history; read token cannot ingest.
      for (const readPath of [
        "/api/v2/turns/trn_r1",
        "/api/v2/sessions/ses_r1",
        "/api/v2/diagnostics",
        "/api/v2/execution-events",
        "/api/v2/export/execution",
      ]) {
        const forbiddenRead = await app.request(readPath, {
          headers: { authorization: `Bearer ${ingestToken}` },
        });
        assert.equal(forbiddenRead.status, 403);
        assert.equal(
          forbiddenRead.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
          HUB_ARCHIVE_PROTOCOL_VERSION,
        );
      }
      for (const [method, mutationPath] of [
        ["PUT", "/api/v2/turns/trn_r1"],
        ["DELETE", "/api/v2/turns/trn_r1"],
        ["DELETE", "/api/v2/sessions/ses_r1"],
      ] as const) {
        const mutationRes = await app.request(mutationPath, {
          method,
          headers: { authorization: `Bearer ${ingestToken}` },
        });
        assert.equal(mutationRes.status, 404);
        assert.equal(
          mutationRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
          HUB_ARCHIVE_PROTOCOL_VERSION,
        );
      }
      const forbiddenIngest = await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${readToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-a",
          sentAt: t2,
          blobs: [],
          facts: [],
        }),
      });
      assert.equal(forbiddenIngest.status, 403);
      assert.equal(
        forbiddenIngest.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );

      // Mixed batch: 1 same-factId different-content conflict, 1 checksum mismatch,
      // 1 object-invariant conflict (different terminal turn status), 1 missing-blob fact,
      // and 1 valid sibling transcript_entry -> 409 with valid sibling committed & acked!
      const conflictingReplayFact = makeFact({
        factId: turnCompletedFact.factId,
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t1,
        subject: { sessionId: "ses_r1", turnId: "trn_r1" },
        payload: {
          turnId: "trn_r1",
          sessionId: "ses_r1",
          turnSeq: 1,
          status: "failed",
          replyDeliveryStatus: "unknown",
          requestedTarget: target,
          effortSelection: "harness_default",
          error: { code: "harness_error", message: "tampered" },
          hasTranscriptGap: false,
          startedAt: t0,
          endedAt: t1,
        },
      });
      const checksumMismatchFact: ArchiveFact = {
        factId: "fct_000000000000000000000104",
        factType: "transcript_entry",
        nodeId: "node-a",
        observedAt: t1,
        contentSha256: sha256Hex("wrong-digest"),
        subject: { sessionId: "ses_r1", turnId: "trn_r1", entryId: "ent_bad" },
        payload: {
          entryId: "ent_bad",
          sessionId: "ses_r1",
          sequence: 1,
          turnId: "trn_r1",
          observedAt: t1,
          source: "harness",
          kind: "assistant_message",
          role: "final",
          byteLength: 0,
          completeness: "empty",
        },
      };
      const invariantConflictFact = makeFact({
        factId: "fct_000000000000000000000105",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t2,
        subject: { sessionId: "ses_r1", turnId: "trn_r1" },
        payload: {
          turnId: "trn_r1",
          sessionId: "ses_r1",
          turnSeq: 1,
          status: "failed",
          replyDeliveryStatus: "unknown",
          requestedTarget: target,
          effortSelection: "harness_default",
          error: { code: "harness_error", message: "conflicting terminal" },
          hasTranscriptGap: false,
          startedAt: t0,
          endedAt: t2,
        },
      });
      const missingBlobHash = sha256Hex("missing-blob-bytes");
      const unconfirmedFact = makeFact({
        factId: "fct_000000000000000000000106",
        factType: "transcript_entry",
        nodeId: "node-a",
        observedAt: t1,
        subject: { sessionId: "ses_r1", turnId: "trn_r1", entryId: "ent_miss" },
        payload: {
          entryId: "ent_miss",
          sessionId: "ses_r1",
          sequence: 2,
          turnId: "trn_r1",
          observedAt: t1,
          source: "harness",
          kind: "assistant_message",
          role: "final",
          contentBlobHash: missingBlobHash,
          byteLength: 18,
          completeness: "complete",
        },
      });
      const validSiblingFact = makeFact({
        factId: "fct_000000000000000000000107",
        factType: "transcript_entry",
        nodeId: "node-a",
        observedAt: t1,
        subject: { sessionId: "ses_r1", turnId: "trn_r1", entryId: "ent_ok" },
        payload: {
          entryId: "ent_ok",
          sessionId: "ses_r1",
          sequence: 3,
          turnId: "trn_r1",
          observedAt: t1,
          source: "harness",
          kind: "assistant_message",
          role: "final",
          contentText: "persisted despite sibling conflicts",
          byteLength: 35,
          completeness: "complete",
        },
      });

      const mixedRes = await app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ingestToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-a",
          sentAt: t2,
          blobs: [],
          facts: [
            conflictingReplayFact,
            checksumMismatchFact,
            invariantConflictFact,
            unconfirmedFact,
            validSiblingFact,
          ],
        }),
      });
      assert.equal(mixedRes.status, 409);
      assert.equal(
        mixedRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const mixedAck = hubIngestBatchAckSchema.parse(await mixedRes.json());
      assert.deepStrictEqual(mixedAck.acked, [
        {
          factId: validSiblingFact.factId,
          factType: "transcript_entry",
          contentSha256: validSiblingFact.contentSha256,
          disposition: "stored",
        },
      ]);
      assert.deepStrictEqual(mixedAck.unconfirmed, [
        {
          factId: unconfirmedFact.factId,
          factType: "transcript_entry",
          reason: "MISSING_BLOB",
          missingId: missingBlobHash,
        },
      ]);
      assert.deepStrictEqual(
        mixedAck.conflicts.map((c) => ({ factId: c.factId, reason: c.reason })),
        [
          {
            factId: conflictingReplayFact.factId,
            reason: "FACT_ID_CONTENT_CONFLICT",
          },
          {
            factId: invariantConflictFact.factId,
            reason: "OBJECT_INVARIANT_CONFLICT",
          },
          {
            factId: checksumMismatchFact.factId,
            reason: "FACT_CHECKSUM_MISMATCH",
          },
        ],
      );

      // Verify valid sibling persisted and original turn observations remained intact.
      const siblingRead = await app.request(
        "/api/v2/transcript-entries/ent_ok",
        {
          headers: { authorization: `Bearer ${readToken}` },
        },
      );
      assert.equal(siblingRead.status, 200);
      assert.equal(
        ((await siblingRead.json()) as { contentText?: string }).contentText,
        "persisted despite sibling conflicts",
      );

      const probe = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const obsRows = probe
          .prepare(
            "SELECT fact_id, turn_id, status, content_sha256 FROM hub_turn_observations WHERE turn_id = ? ORDER BY observed_at_ms ASC, fact_id ASC",
          )
          .all("trn_r1") as {
          fact_id: string;
          turn_id: string;
          status: string;
          content_sha256: string;
        }[];
        assert.deepStrictEqual(
          obsRows.map((row) => ({ ...row })),
          [
            {
              fact_id: turnRunningLateFact.factId,
              turn_id: "trn_r1",
              status: "running",
              content_sha256: turnRunningLateFact.contentSha256,
            },
            {
              fact_id: turnCompletedFact.factId,
              turn_id: "trn_r1",
              status: "completed",
              content_sha256: turnCompletedFact.contentSha256,
            },
          ],
        );
        const factIds = (
          probe
            .prepare("SELECT fact_id FROM hub_facts ORDER BY fact_id ASC")
            .all() as { fact_id: string }[]
        ).map((row) => row.fact_id);
        assert.deepStrictEqual(factIds, [
          sesFact.factId,
          turnCompletedFact.factId,
          turnRunningLateFact.factId,
          validSiblingFact.factId,
        ]);
      } finally {
        probe.close();
      }
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
